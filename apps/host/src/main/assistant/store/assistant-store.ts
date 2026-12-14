import { mkdir, open, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type {
  AssistantConfig,
  ListRunsFilter,
  RunRecord,
  RunSummary,
  ScheduledTask,
  SessionRecord,
  SessionSummary,
  ToolCallingProbeStatus,
  UndoBatchRecord
} from '../../../shared/assistant.ts'

const MAX_MANUAL_RUNS = 200
const MAX_RUNS_PER_TASK = 50
const RUN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const LOG_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const MAX_LOGS_TOTAL_BYTES = 100 * 1024 * 1024

function defaultConfig(): AssistantConfig {
  return {
    version: 1,
    authorizedDirs: [],
    schedulerPaused: false,
    probeCache: {}
  }
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomUUID()}.tmp`
  const handle = await open(tmp, 'wx', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    await rename(tmp, filePath)
  } finally {
    await handle.close().catch(() => {})
    await unlink(tmp).catch(() => {})
  }
}

async function readJsonSafe<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw) as T
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return fallback
    throw err
  }
}

function toRunSummary(run: RunRecord): RunSummary {
  return {
    id: run.id,
    source: run.source,
    status: run.status,
    title: run.title,
    sessionId: run.sessionId,
    scenarioId: run.scenarioId,
    taskId: run.taskId,
    mode: run.mode,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    artifactCount: run.artifacts.length,
    hasPendingApproval: Boolean(run.pendingApproval),
    error: run.error
  }
}

function toSessionSummary(session: SessionRecord): SessionSummary {
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.workspaceDir ? { workspaceDir: session.workspaceDir } : {}),
    ...(session.workspaceDir && session.workspaceAccessMode
      ? { workspaceAccessMode: session.workspaceAccessMode }
      : {}),
    messageCount: session.messages.length,
    lastRunId: session.runIds[session.runIds.length - 1]
  }
}

export class AssistantStore {
  public readonly baseDir: string
  public readonly configPath: string
  public readonly sessionsDir: string
  public readonly sessionsIndexPath: string
  public readonly runsDir: string
  public readonly runsIndexPath: string
  public readonly tasksPath: string
  public readonly undoDir: string
  public readonly logsDir: string

  private config: AssistantConfig = defaultConfig()
  private sessionIndex: SessionSummary[] = []
  private runIndex: RunSummary[] = []
  private tasks: ScheduledTask[] = []
  private writeQueue: Promise<unknown> = Promise.resolve()
  private initialized = false

  constructor(baseDir: string) {
    this.baseDir = baseDir
    this.configPath = path.join(baseDir, 'config.json')
    this.sessionsDir = path.join(baseDir, 'sessions')
    this.sessionsIndexPath = path.join(this.sessionsDir, 'index.json')
    this.runsDir = path.join(baseDir, 'runs')
    this.runsIndexPath = path.join(this.runsDir, 'index.json')
    this.tasksPath = path.join(baseDir, 'tasks.json')
    this.undoDir = path.join(baseDir, 'undo')
    this.logsDir = path.join(baseDir, 'logs')
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  public async init(): Promise<void> {
    if (this.initialized) return
    await Promise.all([
      mkdir(this.baseDir, { recursive: true }),
      mkdir(this.sessionsDir, { recursive: true }),
      mkdir(this.runsDir, { recursive: true }),
      mkdir(this.undoDir, { recursive: true }),
      mkdir(this.logsDir, { recursive: true })
    ])

    const rawConfig = await readJsonSafe<Partial<AssistantConfig> | null>(this.configPath, null).catch(() => null)
    if (rawConfig && rawConfig.version === 1) {
      this.config = {
        version: 1,
        authorizedDirs: Array.isArray(rawConfig.authorizedDirs)
          ? rawConfig.authorizedDirs.filter((d): d is string => typeof d === 'string')
          : [],
        schedulerPaused: Boolean(rawConfig.schedulerPaused),
        probeCache: rawConfig.probeCache && typeof rawConfig.probeCache === 'object' ? rawConfig.probeCache : {}
      }
    }

    const rawSessions = await readJsonSafe<SessionSummary[]>(this.sessionsIndexPath, []).catch(() => [])
    this.sessionIndex = Array.isArray(rawSessions) ? rawSessions : []

    const rawRuns = await readJsonSafe<RunSummary[]>(this.runsIndexPath, []).catch(() => [])
    this.runIndex = Array.isArray(rawRuns) ? rawRuns : []

    const rawTasks = await readJsonSafe<{ version?: number; tasks?: ScheduledTask[] } | ScheduledTask[]>(
      this.tasksPath,
      []
    ).catch(() => [])
    if (Array.isArray(rawTasks)) {
      this.tasks = rawTasks
    } else if (rawTasks && Array.isArray(rawTasks.tasks)) {
      this.tasks = rawTasks.tasks
    } else {
      this.tasks = []
    }

    this.initialized = true
    await this.cleanupOldLogs().catch(() => {})
  }

  public getConfig(): AssistantConfig {
    return structuredClone(this.config)
  }

  public async updateConfig(mutator: (draft: AssistantConfig) => void): Promise<AssistantConfig> {
    return this.serialize(async () => {
      const next = structuredClone(this.config)
      mutator(next)
      await writeFileAtomic(this.configPath, JSON.stringify(next, null, 2))
      this.config = next
      return structuredClone(next)
    })
  }

  public getProbeCache(key: string): ToolCallingProbeStatus | null {
    return this.config.probeCache[key] ? structuredClone(this.config.probeCache[key]) : null
  }

  public async saveProbeCache(key: string, probe: ToolCallingProbeStatus): Promise<void> {
    await this.updateConfig((cfg) => {
      cfg.probeCache[key] = probe
    })
  }

  public listSessions(): SessionSummary[] {
    return [...this.sessionIndex].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  public async getSession(sessionId: string): Promise<SessionRecord | null> {
    if (!/^[a-zA-Z0-9_-]{4,80}$/.test(sessionId)) return null
    return await readJsonSafe<SessionRecord | null>(path.join(this.sessionsDir, `${sessionId}.json`), null).catch(
      () => null
    )
  }

  public async saveSession(session: SessionRecord): Promise<SessionRecord> {
    return this.serialize(async () => {
      const copy = structuredClone(session)
      await writeFileAtomic(path.join(this.sessionsDir, `${copy.id}.json`), JSON.stringify(copy, null, 2))
      const summary = toSessionSummary(copy)
      const idx = this.sessionIndex.findIndex((s) => s.id === copy.id)
      if (idx >= 0) this.sessionIndex[idx] = summary
      else this.sessionIndex.unshift(summary)
      this.sessionIndex.sort((a, b) => b.updatedAt - a.updatedAt)
      await writeFileAtomic(this.sessionsIndexPath, JSON.stringify(this.sessionIndex, null, 2))
      return copy
    })
  }

  public async deleteSession(sessionId: string): Promise<boolean> {
    return this.serialize(async () => {
      const idx = this.sessionIndex.findIndex((s) => s.id === sessionId)
      if (idx < 0) return false
      this.sessionIndex.splice(idx, 1)
      await writeFileAtomic(this.sessionsIndexPath, JSON.stringify(this.sessionIndex, null, 2))
      await unlink(path.join(this.sessionsDir, `${sessionId}.json`)).catch(() => {})
      return true
    })
  }

  public listRuns(filter?: ListRunsFilter): RunSummary[] {
    let items = [...this.runIndex].sort((a, b) => b.createdAt - a.createdAt)
    if (filter?.source) items = items.filter((r) => r.source === filter.source)
    if (filter?.status) items = items.filter((r) => r.status === filter.status)
    if (filter?.taskId) items = items.filter((r) => r.taskId === filter.taskId)
    const limit = filter?.limit && filter.limit > 0 ? Math.min(500, filter.limit) : 100
    return items.slice(0, limit)
  }

  public async getRun(runId: string): Promise<RunRecord | null> {
    if (!/^[a-zA-Z0-9_-]{4,80}$/.test(runId)) return null
    return await readJsonSafe<RunRecord | null>(path.join(this.runsDir, `${runId}.json`), null).catch(() => null)
  }

  public async saveRun(run: RunRecord, nowMs = Date.now()): Promise<RunRecord> {
    return this.serialize(async () => {
      const copy = structuredClone(run)
      await writeFileAtomic(path.join(this.runsDir, `${copy.id}.json`), JSON.stringify(copy, null, 2))
      const summary = toRunSummary(copy)
      const idx = this.runIndex.findIndex((r) => r.id === copy.id)
      if (idx >= 0) this.runIndex[idx] = summary
      else this.runIndex.unshift(summary)

      // 滚动清理：手动最多 200 条；每个定时任务最多 50 条；超过 30 天清理（未结束运行不删）
      this.runIndex.sort((a, b) => b.createdAt - a.createdAt)
      const kept: RunSummary[] = []
      const removedIds: string[] = []
      let manualCount = 0
      const taskCounts = new Map<string, number>()

      for (const item of this.runIndex) {
        const isActive = item.status === 'queued' || item.status === 'running' || item.status === 'awaiting_approval'
        if (isActive) {
          kept.push(item)
          continue
        }
        if (nowMs - item.createdAt > RUN_RETENTION_MS) {
          removedIds.push(item.id)
          continue
        }
        if (item.source === 'schedule' && item.taskId) {
          const cur = taskCounts.get(item.taskId) ?? 0
          if (cur >= MAX_RUNS_PER_TASK) {
            removedIds.push(item.id)
            continue
          }
          taskCounts.set(item.taskId, cur + 1)
          kept.push(item)
        } else {
          if (manualCount >= MAX_MANUAL_RUNS) {
            removedIds.push(item.id)
            continue
          }
          manualCount += 1
          kept.push(item)
        }
      }

      this.runIndex = kept
      await writeFileAtomic(this.runsIndexPath, JSON.stringify(this.runIndex, null, 2))
      for (const oldId of removedIds) {
        await unlink(path.join(this.runsDir, `${oldId}.json`)).catch(() => {})
      }
      return copy
    })
  }

  public listTasks(): ScheduledTask[] {
    return structuredClone(this.tasks)
  }

  public getTask(taskId: string): ScheduledTask | null {
    const found = this.tasks.find((t) => t.id === taskId)
    return found ? structuredClone(found) : null
  }

  public async saveTasks(tasks: ScheduledTask[]): Promise<void> {
    await this.serialize(async () => {
      const next = structuredClone(tasks)
      await writeFileAtomic(this.tasksPath, JSON.stringify({ version: 1, tasks: next }, null, 2))
      this.tasks = next
    })
  }

  public async saveUndoBatch(batch: UndoBatchRecord): Promise<void> {
    await this.serialize(async () => {
      await writeFileAtomic(path.join(this.undoDir, `${batch.batchId}.json`), JSON.stringify(batch, null, 2))
    })
  }

  public async getUndoBatch(batchId: string): Promise<UndoBatchRecord | null> {
    if (!/^[a-zA-Z0-9_-]{4,80}$/.test(batchId)) return null
    return await readJsonSafe<UndoBatchRecord | null>(path.join(this.undoDir, `${batchId}.json`), null).catch(
      () => null
    )
  }

  public async cleanupOldLogs(nowMs = Date.now()): Promise<void> {
    const entries = await readdir(this.logsDir, { withFileTypes: true }).catch(() => [])
    const files: Array<{ fullPath: string; mtimeMs: number; size: number }> = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const fullPath = path.join(this.logsDir, entry.name)
      const st = await stat(fullPath).catch(() => null)
      if (!st) continue
      if (nowMs - st.mtimeMs > LOG_RETENTION_MS) {
        await rm(fullPath, { force: true }).catch(() => {})
      } else {
        files.push({ fullPath, mtimeMs: st.mtimeMs, size: st.size })
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    let total = 0
    for (const file of files) {
      total += file.size
      if (total > MAX_LOGS_TOTAL_BYTES) {
        await rm(file.fullPath, { force: true }).catch(() => {})
      }
    }
  }
}
