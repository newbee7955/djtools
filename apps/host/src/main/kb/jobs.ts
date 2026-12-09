import { mkdir, open, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { KbJobRecord, KbPrivacy, KbSourceType } from '../../shared/kb.ts'
import { restoreRelationSnapshots } from './relations.ts'
import { validateEditableEntryPath } from './entry-writer.ts'

const TERMINAL_STATES = new Set(['written', 'indexed', 'failed', 'canceled', 'reverted'])
const PRE_CONFIRM_UNDOABLE_STATES = new Set(['captured', 'extracted', 'classified', 'awaiting_confirm'])
const RETRY_BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000]
const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000
const JOB_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const JOB_PRUNE_INTERVAL_MS = 60 * 60 * 1000
const JOB_ID_RE = /^[A-Za-z0-9_-]{4,64}$/

type HashEntry = { path: string; title: string }

async function atomicWriteBytes(targetPath: string, bytes: Buffer): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true })
  const tempPath = `${targetPath}.${randomUUID()}.tmp`
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    await rename(tempPath, targetPath)
  } finally {
    await handle.close().catch(() => {})
    await unlink(tempPath).catch(() => {})
  }
}

async function atomicWriteJson(targetPath: string, data: unknown): Promise<void> {
  await atomicWriteBytes(targetPath, Buffer.from(JSON.stringify(data, null, 2), 'utf8'))
}

function assertValidJobId(jobId: string): string {
  if (!JOB_ID_RE.test(jobId)) throw new Error('无效的任务 ID')
  return jobId
}

/** External side-effect dependencies required by `KbJobManager`. */
export interface KbJobManagerDeps {
  trashItem: (absPath: string) => Promise<void>
  onEntriesChanged?: (relativePaths: string[]) => void | Promise<void>
}

/**
 * Durable job store managing ingest lifecycle state, `.kb/inbox` payloads,
 * serialized SHA-256 deduplication in `.kb/hashes.json`, retry backoff, and 24-hour undo.
 */
export class KbJobManager {
  private readonly rootDir: string
  private readonly deps: KbJobManagerDeps
  private hashQueue: Promise<unknown> = Promise.resolve()
  private readonly jobQueues = new Map<string, Promise<unknown>>()
  private hashCache: { mtimeMs: number; size: number; map: Record<string, HashEntry> } | null = null
  private lastPruneAt = 0

  constructor(rootDir: string, deps: KbJobManagerDeps) {
    this.rootDir = rootDir
    this.deps = deps
  }

  private jobPath(jobId: string): string {
    return path.join(this.rootDir, '.kb', 'jobs', `${assertValidJobId(jobId)}.json`)
  }

  private inboxDir(jobId: string): string {
    return path.join(this.rootDir, '.kb', 'inbox', assertValidJobId(jobId))
  }

  private hashesPath(): string {
    return path.join(this.rootDir, '.kb', 'hashes.json')
  }

  private serializeHash<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.hashQueue.then(fn, fn)
    this.hashQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private serializeJob<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    const validId = assertValidJobId(jobId)
    const prev = this.jobQueues.get(validId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.then(
      () => {
        if (this.jobQueues.get(validId) === tail) {
          this.jobQueues.delete(validId)
        }
      },
      () => {
        if (this.jobQueues.get(validId) === tail) {
          this.jobQueues.delete(validId)
        }
      }
    )
    this.jobQueues.set(validId, tail)
    return next
  }

  private async readJobRaw(jobId: string): Promise<KbJobRecord | null> {
    const filePath = this.jobPath(jobId)
    try {
      return JSON.parse(await readFile(filePath, 'utf8')) as KbJobRecord
    } catch {
      return null
    }
  }

  private async applyJobPatch(current: KbJobRecord, patch: Partial<KbJobRecord>): Promise<KbJobRecord> {
    const next: KbJobRecord = {
      ...current,
      ...patch,
      id: current.id,
      updatedAt: Date.now()
    }
    await atomicWriteJson(this.jobPath(current.id), next)
    return next
  }

  private async readHashesMap(): Promise<Record<string, HashEntry>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.hashesPath(), 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      return parsed as Record<string, HashEntry>
    } catch {
      return {}
    }
  }

  private async readHashesMapCached(): Promise<Record<string, HashEntry>> {
    const filePath = this.hashesPath()
    try {
      const info = await stat(filePath)
      if (this.hashCache && this.hashCache.mtimeMs === info.mtimeMs && this.hashCache.size === info.size) {
        return this.hashCache.map
      }
      const map = await this.readHashesMap()
      this.hashCache = { mtimeMs: info.mtimeMs, size: info.size, map }
      return map
    } catch {
      this.hashCache = null
      return {}
    }
  }

  private invalidateHashCache(): void {
    this.hashCache = null
  }

  /** Create and persist a new ingest job in `captured` state, optionally storing its raw inbox payload. */
  public async createJob(input: {
    sourceType: KbSourceType
    sourceName?: string
    sourcePath?: string
    sourceSize?: number
    isImage: boolean
    mimeType?: string
    privacy: KbPrivacy
    payloadBytes?: Buffer
    payloadExt?: string
  }): Promise<KbJobRecord> {
    const id = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
    const now = Date.now()
    let inboxPayloadFile: string | undefined

    if (input.payloadBytes !== undefined) {
      const dir = this.inboxDir(id)
      const safeExt = (input.payloadExt ?? '.bin').replace(/[^A-Za-z0-9.]/g, '').slice(0, 12) || '.bin'
      inboxPayloadFile = `payload${safeExt}`
      await atomicWriteBytes(path.join(dir, inboxPayloadFile), input.payloadBytes)
    }

    const record: KbJobRecord = {
      id,
      state: 'captured',
      sourceType: input.sourceType,
      sourceName: input.sourceName,
      sourcePath: input.sourcePath,
      sourceSize: input.sourceSize,
      isImage: input.isImage,
      mimeType: input.mimeType,
      inboxPayloadFile,
      privacy: input.privacy,
      retryCount: 0,
      createdAt: now,
      updatedAt: now
    }
    try {
      await atomicWriteJson(this.jobPath(id), record)
    } catch (error) {
      if (inboxPayloadFile) {
        await this.cleanupInboxPayload(id)
      }
      throw error
    }
    return record
  }

  /** Load a single job record by ID, or return `null` when missing or unreadable. */
  public async getJob(jobId: string): Promise<KbJobRecord | null> {
    assertValidJobId(jobId)
    return this.readJobRaw(jobId)
  }

  /** Atomically patch and persist an existing job record. */
  public async updateJob(jobId: string, patch: Partial<KbJobRecord>): Promise<KbJobRecord> {
    return this.serializeJob(jobId, async () => {
      const current = await this.readJobRaw(jobId)
      if (!current) throw new Error(`任务不存在：${jobId}`)
      return this.applyJobPatch(current, patch)
    })
  }

  /** Read the stored raw payload bytes from `.kb/inbox/<jobId>/`. */
  public async readInboxPayload(jobId: string): Promise<Buffer> {
    const job = await this.readJobRaw(jobId)
    const file = job?.inboxPayloadFile
    if (!file || file.includes('/') || file.includes('\\') || file === '.' || file === '..') {
      throw new Error('任务原始载荷不存在')
    }
    return readFile(path.join(this.inboxDir(jobId), file))
  }

  /** Best-effort removal of a job's `.kb/inbox/<jobId>/` directory. */
  public async cleanupInboxPayload(jobId: string): Promise<void> {
    await rm(this.inboxDir(jobId), { recursive: true, force: true }).catch(() => {})
  }

  private async loadSortedJobs(): Promise<KbJobRecord[]> {
    const dir = path.join(this.rootDir, '.kb', 'jobs')
    let files: string[]
    try {
      files = await readdir(dir)
    } catch {
      return []
    }
    const jobs: KbJobRecord[] = []
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      try {
        jobs.push(JSON.parse(await readFile(path.join(dir, file), 'utf8')) as KbJobRecord)
      } catch {
        // Ignore corrupt job file
      }
    }
    return jobs.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Remove terminal job records older than the retention window, plus their inbox payloads. */
  public async pruneTerminalJobs(now = Date.now()): Promise<void> {
    const dir = path.join(this.rootDir, '.kb', 'jobs')
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue
      const jobId = ent.name.slice(0, -5)
      if (!JOB_ID_RE.test(jobId)) continue
      const filePath = path.join(dir, ent.name)
      try {
        const info = await stat(filePath)
        if (now - info.mtimeMs < JOB_RETENTION_MS) continue
        const job = JSON.parse(await readFile(filePath, 'utf8')) as KbJobRecord
        if (!TERMINAL_STATES.has(job.state)) continue
        await this.cleanupInboxPayload(jobId)
        await unlink(filePath)
      } catch {
        // Ignore unreadable/locked records; they will be retried later.
      }
    }
  }

  /** List recent persisted jobs without parsing every historical job file. */
  public async listJobs(limit = 100): Promise<KbJobRecord[]> {
    const safeLimit = Math.max(0, Math.min(1000, Math.trunc(limit)))
    if (safeLimit === 0) return []
    if (Date.now() - this.lastPruneAt > JOB_PRUNE_INTERVAL_MS) {
      this.lastPruneAt = Date.now()
      await this.pruneTerminalJobs().catch(() => {})
    }

    const dir = path.join(this.rootDir, '.kb', 'jobs')
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }

    const candidates: Array<{ jobId: string; filePath: string; mtimeMs: number }> = []
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue
      const jobId = ent.name.slice(0, -5)
      if (!JOB_ID_RE.test(jobId)) continue
      const filePath = path.join(dir, ent.name)
      try {
        const info = await stat(filePath)
        candidates.push({ jobId, filePath, mtimeMs: info.mtimeMs })
      } catch {
        // Skip unreadable file
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.jobId.localeCompare(a.jobId))

    const jobs: KbJobRecord[] = []
    for (const candidate of candidates) {
      if (jobs.length >= safeLimit) break
      try {
        const raw = JSON.parse(await readFile(candidate.filePath, 'utf8')) as KbJobRecord
        jobs.push(raw)
      } catch {
        // Ignore corrupt job file
      }
    }
    return jobs
  }

  /** Return all non-terminal jobs that should be inspected or resumed on startup. */
  public async listResumableJobs(): Promise<KbJobRecord[]> {
    const all = await this.loadSortedJobs()
    return all.filter((j) => !TERMINAL_STATES.has(j.state)).slice(0, 500)
  }

  /** Return the exponential retry delay in milliseconds, or `null` when retries are exhausted. */
  public computeNextRetryDelayMs(retryCount: number): number | null {
    return retryCount >= 0 && retryCount < RETRY_BACKOFF_MS.length ? RETRY_BACKOFF_MS[retryCount] : null
  }

  /** Record a failed attempt with exponential backoff, or transition to `failed` once retries are exhausted. */
  public async scheduleRetry(jobId: string, errorMessage?: string): Promise<KbJobRecord> {
    return this.serializeJob(jobId, async () => {
      const current = await this.readJobRaw(jobId)
      if (!current) throw new Error(`任务不存在：${jobId}`)
      const delay = this.computeNextRetryDelayMs(current.retryCount)
      const error = errorMessage ?? current.error
      if (delay === null) {
        return this.applyJobPatch(current, {
          state: 'failed',
          nextRetryAt: undefined,
          error
        })
      }
      return this.applyJobPatch(current, {
        retryCount: current.retryCount + 1,
        nextRetryAt: Date.now() + delay,
        error
      })
    })
  }

  /** Look up an existing entry by source content SHA-256 hash. */
  public async findDuplicateBySha256(sha256: string): Promise<HashEntry | null> {
    return this.serializeHash(async () => {
      const map = await this.readHashesMapCached()
      return Object.hasOwn(map, sha256) ? map[sha256] : null
    })
  }

  /** Return a snapshot map of known source SHA-256 hashes (lowercased) to their KB-relative entry paths. */
  public async getKnownHashes(): Promise<Map<string, string>> {
    return this.serializeHash(async () => {
      const map = await this.readHashesMapCached()
      const known = new Map<string, string>()
      for (const [sha256, entry] of Object.entries(map)) {
        const cleanSha = typeof sha256 === 'string' ? sha256.trim().toLowerCase() : ''
        const cleanPath = entry && typeof entry.path === 'string' ? entry.path.trim() : ''
        if (cleanSha && cleanPath) {
          known.set(cleanSha, cleanPath)
        }
      }
      return known
    })
  }

  /** Register a content SHA-256 hash mapping to its written KB entry path and title. */
  public async registerContentHash(sha256: string, relPath: string, title: string): Promise<void> {
    return this.serializeHash(async () => {
      const map = await this.readHashesMap()
      map[sha256] = { path: relPath, title }
      await atomicWriteJson(this.hashesPath(), map)
      this.invalidateHashCache()
    })
  }

  /** Remove a content SHA-256 hash mapping from `.kb/hashes.json` when it still points to `expectedPath` (if supplied). */
  public async unregisterContentHash(sha256: string, expectedPath?: string): Promise<void> {
    return this.serializeHash(async () => {
      const map = await this.readHashesMap()
      if (!Object.hasOwn(map, sha256)) return
      if (expectedPath !== undefined && map[sha256]?.path !== expectedPath) return
      delete map[sha256]
      await atomicWriteJson(this.hashesPath(), map)
      this.invalidateHashCache()
    })
  }

  /**
   * Remap moved KB-relative entry paths across `.kb/hashes.json` and `.kb/jobs/*.json`
   * after a category rename or merge so duplicate detection and 24-hour undo stay valid.
   */
  public async remapEntryPaths(movedMap: ReadonlyMap<string, string>): Promise<void> {
    if (!movedMap || movedMap.size === 0) return
    const lookup = new Map<string, string>()
    for (const [oldPath, newPath] of movedMap.entries()) {
      const cleanOld = typeof oldPath === 'string' ? oldPath.replace(/\\/g, '/').trim() : ''
      const cleanNew = typeof newPath === 'string' ? newPath.replace(/\\/g, '/').trim() : ''
      if (cleanOld && cleanNew && cleanOld !== cleanNew) {
        lookup.set(cleanOld, cleanNew)
      }
    }
    if (lookup.size === 0) return

    await this.serializeHash(async () => {
      const map = await this.readHashesMap()
      let changed = false
      for (const [sha, entry] of Object.entries(map)) {
        const currentPath = typeof entry?.path === 'string' ? entry.path.replace(/\\/g, '/').trim() : ''
        const mapped = currentPath ? lookup.get(currentPath) : undefined
        if (mapped && mapped !== entry.path) {
          map[sha] = { ...entry, path: mapped }
          changed = true
        }
      }
      if (changed) {
        await atomicWriteJson(this.hashesPath(), map)
        this.invalidateHashCache()
      }
    })

    const jobsDir = path.join(this.rootDir, '.kb', 'jobs')
    let files: string[]
    try {
      files = await readdir(jobsDir)
    } catch {
      return
    }

    for (const file of files) {
      if (!file.endsWith('.json')) continue
      const jobId = file.slice(0, -5)
      if (!JOB_ID_RE.test(jobId)) continue
      await this.serializeJob(jobId, async () => {
        const current = await this.readJobRaw(jobId)
        if (!current) return
        let changed = false
        const patch: Partial<KbJobRecord> = {}

        if (typeof current.writtenPath === 'string' && current.writtenPath.trim()) {
          const norm = current.writtenPath.replace(/\\/g, '/').trim()
          const mapped = lookup.get(norm)
          if (mapped && mapped !== current.writtenPath) {
            patch.writtenPath = mapped
            changed = true
          }
        }

        if (typeof current.mergedIntoPath === 'string' && current.mergedIntoPath.trim()) {
          const norm = current.mergedIntoPath.replace(/\\/g, '/').trim()
          const mapped = lookup.get(norm)
          if (mapped && mapped !== current.mergedIntoPath) {
            patch.mergedIntoPath = mapped
            changed = true
          }
        }

        if (Array.isArray(current.relationSnapshots) && current.relationSnapshots.length > 0) {
          let snapsChanged = false
          const nextSnaps = current.relationSnapshots.map((snap) => {
            const norm = typeof snap?.relativePath === 'string' ? snap.relativePath.replace(/\\/g, '/').trim() : ''
            const mapped = norm ? lookup.get(norm) : undefined
            if (mapped && mapped !== snap.relativePath) {
              snapsChanged = true
              return { ...snap, relativePath: mapped }
            }
            return snap
          })
          if (snapsChanged) {
            patch.relationSnapshots = nextSnaps
            changed = true
          }
        }

        if (changed) {
          await this.applyJobPatch(current, patch)
        }
      })
    }
  }

  /**
   * Cancel a job during the confirmation window or revert a saved entry within 24 hours
   * by trashing its written Markdown file and removing its deduplication hash.
   */
  public async undoJob(jobId: string): Promise<KbJobRecord> {
    return this.serializeJob(jobId, async () => {
      const job = await this.readJobRaw(jobId)
      if (!job) throw new Error(`任务不存在：${jobId}`)

      if (PRE_CONFIRM_UNDOABLE_STATES.has(job.state)) {
        await this.cleanupInboxPayload(jobId)
        return this.applyJobPatch(job, { state: 'canceled' })
      }

      if (job.state === 'written' || job.state === 'indexed') {
        if (!job.writtenAt || Date.now() - job.writtenAt > UNDO_WINDOW_MS) {
          throw new Error('已超过 24 小时撤销窗口')
        }
        if (job.writtenPath && !job.mergedIntoPath) {
          const abs = validateEditableEntryPath(this.rootDir, job.writtenPath).absPath
          if (existsSync(abs)) {
            await this.deps.trashItem(abs)
          }
          // If the user already deleted the entry manually, continue: the job
          // still needs its hash/snapshot cleanup and terminal state.
        }
        if (job.relationSnapshots && job.relationSnapshots.length > 0) {
          const restored = await restoreRelationSnapshots(this.rootDir, job.relationSnapshots)
          if (restored.length > 0) {
            await this.deps.onEntriesChanged?.(restored)
          }
        }
        if (job.contentSha256 && !job.mergedIntoPath) {
          await this.unregisterContentHash(job.contentSha256, job.writtenPath)
        }
        await this.cleanupInboxPayload(jobId)
        return this.applyJobPatch(job, { state: 'reverted' })
      }

      throw new Error(`当前状态不可撤销：${job.state}`)
    })
  }
}
