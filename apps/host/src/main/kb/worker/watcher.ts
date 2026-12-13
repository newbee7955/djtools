import { createHash } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { lstat, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  KB_ENTRY_TYPE_ID_RE,
  KB_SOURCE_TYPES,
  type KbAiStatus,
  type KbEntryStatus,
  type KbEntryType,
  type KbPrivacy,
  type KbSourceType
} from '../../../shared/kb.ts'
import { BGE_DIMS, BGE_MODEL_ID } from '../embedding-models.ts'
import { cleanAgentSource, parseEntryMarkdown } from '../entry-writer.ts'
import { chunkMarkdownEntry } from './chunker.ts'
import type { EmbedderLike } from './embedder.ts'
import { l2Normalize, quantizeInt8 } from './quantize.ts'
import { hybridSearch, type KbSearchFilters, type KbSearchResponse } from './search.ts'
import {
  KbIndexStore,
  type KbChunkRecord,
  type KbDocumentRecord,
  type QuantizedVector,
  type UpsertChunkInput,
  type VectorMemoryCache
} from './store.ts'
import { patchVectorCacheForDoc, removeDocFromVectorCache } from './vector-cache.ts'

export type KbTaskPriority = 'ingest' | 'edit' | 'rebuild'

export type KbIndexState = 'idle' | 'scanning' | 'indexing' | 'paused' | 'error'

export interface KbIndexProgress {
  state: KbIndexState
  processed: number
  total: number
  queued: number
  modelReady: boolean
  needsRebuild: boolean
  docCount: number
  chunkCount: number
  vectorCount: number
  /** Active embedding dims (0 when no embedder / FTS-only). */
  dims: number
  /** Estimated in-memory vector matrix bytes (vectorCount * dims, int8). */
  vectorBytes: number
  error?: string
}

export interface KbIndexCoordinatorOptions {
  rootDir: string
  dbPath?: string
  kbId?: string
  embedder?: EmbedderLike | null
  debounceMs?: number
  embeddingModel?: string
  dims?: number
  watchEnabled?: boolean
  onProgress?: (progress: KbIndexProgress) => void
}

export interface KbCoordinatorSearchParams {
  query: string
  filters?: KbSearchFilters
  limit?: number
}

interface DiskMarkdownFile {
  absPath: string
  mtimeMs: number
  size: number
}

interface QueuedTask {
  relPath: string
  priority: KbTaskPriority
  rank: number
  forceReembed: boolean
  seq: number
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>
}

const PRIORITY_RANK: Record<KbTaskPriority, number> = {
  ingest: 0,
  edit: 1,
  rebuild: 2
}

const DEFAULT_DEBOUNCE_MS = 2000
const VALID_SOURCE_TYPES = new Set<KbSourceType>(KB_SOURCE_TYPES)
const VALID_AI_STATUSES = new Set<KbAiStatus>(['done', 'pending', 'skipped'])

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function normalizeRelPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
}

function isIgnoredRelPath(relPath: string): boolean {
  if (!relPath) return true
  if (!relPath.toLowerCase().endsWith('.md')) return true
  const parts = relPath.split('/')
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
    return true
  }
  if (/^assets$/i.test(parts[0])) {
    return true
  }
  return false
}

function isIgnoredWatchPath(relPath: string): boolean {
  if (!relPath) return true
  const parts = relPath.split('/')
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
    return true
  }
  return /^assets$/i.test(parts[0])
}

function computeEffectiveUpdatedAt(fmUpdatedAt: unknown, mtimeMs: number): string {
  const mtimeIso = new Date(mtimeMs).toISOString()
  if (typeof fmUpdatedAt === 'string' && fmUpdatedAt.trim()) {
    const parsedFm = Date.parse(fmUpdatedAt.trim())
    if (!Number.isNaN(parsedFm) && parsedFm > mtimeMs) {
      return new Date(parsedFm).toISOString()
    }
  }
  return mtimeIso
}

function createEmptyVectorCache(dims: number): VectorMemoryCache {
  return {
    chunkIds: new Int32Array(0),
    docIds: new Int32Array(0),
    scales: new Float32Array(0),
    matrix: new Int8Array(0),
    dims,
    count: 0,
    capacity: 0
  }
}

/**
 * Pure-TS coordinator for incremental Markdown scanning, `fs.watch` debouncing,
 * priority-queued chunking/embedding with `textHash` vector reuse, FTS-only degradation,
 * and hybrid search over SQLite + int8 vector cache.
 */
export class KbIndexCoordinator {
  private readonly rootDir: string
  private readonly dbPath: string
  private readonly kbId: string
  private readonly debounceMs: number
  private readonly watchEnabled: boolean
  private readonly store: KbIndexStore

  private embedder: EmbedderLike | null
  private embeddingModel: string
  private dims: number
  private vectorCache: VectorMemoryCache

  private state: KbIndexState = 'idle'
  private paused = false
  private stopped = false
  private started = false
  private needsRebuildFlag = false
  private lastError: string | undefined

  private processedCount = 0
  private totalCount = 0
  private nextSeq = 1
  private inFlightRelPath: string | null = null

  private readonly queue = new Map<string, QueuedTask>()
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly progressListeners = new Set<(progress: KbIndexProgress) => void>()
  private readonly idleWaiters = new Set<() => void>()
  private queuePersistTimer: ReturnType<typeof setTimeout> | null = null

  private watcher: FSWatcher | null = null
  private watcherRestartTimer: ReturnType<typeof setTimeout> | null = null
  private directoryRescanTimer: ReturnType<typeof setTimeout> | null = null
  private readonly tombstones = new Map<string, number>()
  private pumpPromise: Promise<void> | null = null
  private scanPromise: Promise<void> | null = null
  private vectorCacheDirty = false
  private processedSinceCacheLoad = 0
  private hadNonFatalEmbedErrorInPump = false
  private rebuildHadEmbedError = false

  constructor(options: KbIndexCoordinatorOptions) {
    this.rootDir = path.resolve(options.rootDir)
    this.dbPath = options.dbPath ?? path.join(this.rootDir, '.kb', 'index.sqlite')
    this.kbId = options.kbId ?? ''
    this.embedder = options.embedder ?? null
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS)
    this.embeddingModel = options.embeddingModel ?? this.embedder?.modelId ?? BGE_MODEL_ID
    this.dims = options.dims ?? this.embedder?.dims ?? BGE_DIMS
    this.watchEnabled = options.watchEnabled ?? true
    this.store = new KbIndexStore(this.dbPath)
    this.vectorCache = createEmptyVectorCache(this.dims)
    if (options.onProgress) {
      this.progressListeners.add(options.onProgress)
    }
  }

  /** Expose underlying SQLite store for inspection/testing. */
  public getStore(): KbIndexStore {
    return this.store
  }

  /** Subscribe to progress snapshots; returns an unsubscribe function. */
  public onProgress(listener: (progress: KbIndexProgress) => void): () => void {
    this.progressListeners.add(listener)
    return () => {
      this.progressListeners.delete(listener)
    }
  }

  /** Open SQLite store, start optional `fs.watch`, and run startup incremental scan. */
  public async start(options?: { backgroundScan?: boolean }): Promise<void> {
    this.stopped = false
    if (!this.started) {
      this.store.open({
        embeddingModel: this.embeddingModel,
        dims: this.dims,
        kbId: this.kbId
      })
      if (this.embedder && this.dims <= 0) {
        const meta = this.store.getMeta()
        const metaDims = Number(meta.dims)
        if (meta.embeddingModel === this.embeddingModel && Number.isFinite(metaDims) && metaDims > 0) {
          this.dims = metaDims
          this.embedder.syncDims?.(metaDims)
        }
      }
      this.vectorCache = this.store.loadVectorCache(this.dims)
      this.vectorCacheDirty = false
      this.processedSinceCacheLoad = 0
      this.needsRebuildFlag = this.store.needsRebuild({
        embeddingModel: this.embeddingModel,
        dims: this.dims
      })
      this.started = true
      await this.restoreQueue()
    }

    if (this.watchEnabled && !this.watcher) {
      this.startWatcher()
    }

    if (options?.backgroundScan) {
      void this.scanAndSync({ wait: false }).catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err)
        this.state = 'error'
        this.emitProgress()
      })
      return
    }

    await this.scanAndSync({ wait: true })
  }

  /** Stop file watching, cancel pending debounce timers, drain active step, and close SQLite. */
  public async stop(): Promise<void> {
    this.stopped = true

    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer)
    }
    this.debounceTimers.clear()
    if (this.queuePersistTimer) {
      clearTimeout(this.queuePersistTimer)
      this.queuePersistTimer = null
    }
    if (this.watcherRestartTimer) {
      clearTimeout(this.watcherRestartTimer)
      this.watcherRestartTimer = null
    }
    if (this.directoryRescanTimer) {
      clearTimeout(this.directoryRescanTimer)
      this.directoryRescanTimer = null
    }

    if (this.watcher) {
      try {
        this.watcher.close()
      } catch {
        // Ignore close errors
      }
      this.watcher = null
    }

    // Persist remaining queue for crash-safe resume before resolving waiters
    await this.persistQueue().catch(() => {})

    for (const task of this.queue.values()) {
      for (const waiter of task.waiters) {
        waiter.resolve()
      }
    }
    this.queue.clear()

    if (this.scanPromise) {
      await this.scanPromise.catch(() => {})
    }
    if (this.pumpPromise) {
      await this.pumpPromise.catch(() => {})
    }

    this.resolveIdleWaiters()
    this.store.close()
    this.started = false
  }

  /** Swap or initialize the active embedder and backfill missing vectors if needed. */
  private clearMismatchedVectorsIfNeeded(): void {
    if (!this.started) return
    const meta = this.store.getMeta()
    const storedDims = Number(meta.dims) || 0
    const modelMismatch = Boolean(meta.embeddingModel) && meta.embeddingModel !== this.embeddingModel
    const dimsMismatch =
      this.dims > 0 &&
      ((storedDims > 0 && storedDims !== this.dims) ||
        (this.vectorCache.dims > 0 && this.vectorCache.dims !== this.dims))
    if (modelMismatch || dimsMismatch) {
      this.store.clearVectors()
      this.vectorCache = createEmptyVectorCache(this.dims)
      this.vectorCacheDirty = false
      this.processedSinceCacheLoad = 0
    }
  }

  public async setEmbedder(embedder: EmbedderLike | null): Promise<void> {
    this.embedder = embedder
    this.lastError = undefined
    if (embedder) {
      this.embeddingModel = embedder.modelId
      if (embedder.dims > 0) {
        this.dims = embedder.dims
      } else if (this.started) {
        const meta = this.store.getMeta()
        const metaDims = Number(meta.dims)
        if (meta.embeddingModel === embedder.modelId && Number.isFinite(metaDims) && metaDims > 0) {
          this.dims = metaDims
          embedder.syncDims?.(metaDims)
        } else {
          this.dims = 0
        }
      } else {
        this.dims = 0
      }
    } else {
      // Keep the last persisted model/dims while FTS-only; resetting to the
      // bge defaults here causes a spurious full re-embed when the remote
      // embedder is temporarily unavailable.
      const meta = this.started ? this.store.getMeta() : {}
      this.embeddingModel = meta.embeddingModel || BGE_MODEL_ID
      const metaDims = Number(meta.dims)
      this.dims = Number.isFinite(metaDims) && metaDims > 0 ? metaDims : BGE_DIMS
    }

    if (this.started && embedder) {
      this.clearMismatchedVectorsIfNeeded()
      if (this.store.needsRebuild({ embeddingModel: this.embeddingModel, dims: this.dims })) {
        await this.rebuildAll()
      } else {
        const missing = this.store.listDocumentsMissingVectors()
        for (const relPath of missing) {
          this.enqueueInternal(relPath, 'rebuild', false)
        }
        if (missing.length > 0) {
          this.kickPump()
        }
      }
    }

    this.emitProgress()
  }

  /** List indexed documents whose `ai_status` is `'pending'`. */
  public listPendingDocuments(limit = 500): KbDocumentRecord[] {
    return this.started ? this.store.listPendingDocuments(limit) : []
  }

  /** List all indexed documents ordered by `updated_at DESC`. */
  public listDocuments(): KbDocumentRecord[] {
    return this.started ? this.store.listAllDocuments() : []
  }

  /** Fetch documents by KB-relative paths without full table scan. */
  public getDocumentsByPaths(paths: string[]): KbDocumentRecord[] {
    if (!this.started || !Array.isArray(paths) || paths.length === 0) return []
    const map = this.store.getDocumentsByPaths(paths)
    return [...map.values()]
  }

  /** Fetch specific chunks by `(docId, ords)` pairs for RAG context expansion. */
  public getChunksByDocOrds(
    pairs: ReadonlyArray<{ docId: number; ords: ReadonlyArray<number> }>,
    options?: { excludeSummary?: boolean }
  ): KbChunkRecord[] {
    return this.started ? this.store.getChunksByDocAndOrds(pairs, options) : []
  }

  /** Fetch adjacent non-summary chunks (`ord - 1` and `ord + 1`) for one or more `(docId, ord)` pairs. */
  public getAdjacentChunks(
    pairs: ReadonlyArray<{ docId: number; ord: number; radius?: number }>
  ): KbChunkRecord[] {
    if (!this.started || !Array.isArray(pairs) || pairs.length === 0) return []
    const byDoc = new Map<number, Set<number>>()
    for (const pair of pairs) {
      if (!Number.isInteger(pair.docId) || pair.docId <= 0 || !Number.isInteger(pair.ord) || pair.ord < 0) continue
      const radius = Math.max(1, Math.min(3, Math.trunc(pair.radius ?? 1)))
      let set = byDoc.get(pair.docId)
      if (!set) {
        set = new Set<number>()
        byDoc.set(pair.docId, set)
      }
      for (let d = 1; d <= radius; d += 1) {
        if (pair.ord - d >= 0) set.add(pair.ord - d)
        set.add(pair.ord + d)
      }
    }
    return this.store.getChunksByDocAndOrds(
      [...byDoc.entries()].map(([docId, set]) => ({ docId, ords: [...set] })),
      { excludeSummary: true }
    )
  }

  /** Return the current indexing status and SQLite stats snapshot. */
  public getStatus(): KbIndexProgress {
    let docCount = 0
    let chunkCount = 0
    let vectorCount = 0
    if (this.started) {
      try {
        const stats = this.store.getStats()
        docCount = stats.documents
        chunkCount = stats.chunks
        vectorCount = stats.vectors
      } catch {
        // Store closed or unavailable
      }
    }
    const queued = this.queue.size + (this.inFlightRelPath ? 1 : 0)
    const dims = this.dims > 0 ? this.dims : this.vectorCache.dims
    return {
      state: this.state,
      processed: this.processedCount,
      total: this.totalCount,
      queued,
      modelReady: this.embedder !== null,
      needsRebuild: this.needsRebuildFlag,
      docCount,
      chunkCount,
      vectorCount,
      dims,
      vectorBytes: vectorCount * dims,
      ...(this.lastError ? { error: this.lastError } : {})
    }
  }

  /** Pause background `edit` and `rebuild` tasks (immediate `ingest` tasks still run). */
  public pause(): void {
    this.paused = true
    if (this.state !== 'error') {
      this.state = 'paused'
    }
    this.emitProgress()
  }

  /** Resume background indexing tasks. */
  public resume(): void {
    this.paused = false
    if (this.state === 'paused' || this.state === 'error') {
      this.lastError = undefined
      this.state = this.queue.size > 0 || this.inFlightRelPath ? 'indexing' : 'idle'
    }
    this.emitProgress()
    this.kickPump()
  }

  private isTombstoned(relPath: string): boolean {
    const at = this.tombstones.get(relPath)
    if (at === undefined) return false
    if (Date.now() - at > 60_000) {
      this.tombstones.delete(relPath)
      return false
    }
    return true
  }

  private markTombstone(relPath: string): void {
    if (this.tombstones.size > 2000) {
      const cutoff = Date.now() - 60_000
      for (const [key, at] of this.tombstones) {
        if (at < cutoff) this.tombstones.delete(key)
      }
    }
    this.tombstones.set(relPath, Date.now())
  }

  /** Enqueue a KB-relative `.md` file with priority `ingest` (0), `edit` (1), or `rebuild` (2). */
  public enqueue(
    relPath: string,
    priority: KbTaskPriority = 'ingest',
    options?: { wait?: boolean; forceReembed?: boolean }
  ): Promise<void> {
    if (this.stopped) return Promise.resolve()
    const normalized = normalizeRelPath(relPath)
    if (isIgnoredRelPath(normalized)) {
      return Promise.resolve()
    }
    this.tombstones.delete(normalized)

    // Cancel any pending watch debounce for the same path since an explicit enqueue supersedes it
    const pendingDebounce = this.debounceTimers.get(normalized)
    if (pendingDebounce) {
      clearTimeout(pendingDebounce)
      this.debounceTimers.delete(normalized)
    }

    const shouldWait =
      options?.wait !== undefined
        ? options.wait
        : priority === 'ingest' || !this.paused

    return new Promise<void>((resolve, reject) => {
      this.enqueueInternal(
        normalized,
        priority,
        options?.forceReembed ?? false,
        shouldWait ? { resolve, reject } : undefined
      )
      this.kickPump()
      if (!shouldWait) {
        resolve()
      }
    })
  }

  /** Explicitly delete one or more KB-relative document paths from SQLite and refresh the vector cache. */
  public deletePaths(relPaths: ReadonlyArray<string>): number {
    if (this.stopped || !this.started || !Array.isArray(relPaths) || relPaths.length === 0) {
      return 0
    }
    // Resolve docIds before delete for incremental cache eviction
    const docIdsToEvict: number[] = []
    for (const rawPath of relPaths) {
      if (typeof rawPath !== 'string') continue
      const normalized = normalizeRelPath(rawPath)
      if (!normalized || isIgnoredRelPath(normalized)) continue
      this.markTombstone(normalized)
      const existing = this.store.getDocumentByPath(normalized)
      if (existing) docIdsToEvict.push(existing.id)
    }
    let deletedCount = 0
    for (const rawPath of relPaths) {
      if (typeof rawPath !== 'string') continue
      const normalized = normalizeRelPath(rawPath)
      if (!normalized || isIgnoredRelPath(normalized)) continue
      const pendingDebounce = this.debounceTimers.get(normalized)
      if (pendingDebounce) {
        clearTimeout(pendingDebounce)
        this.debounceTimers.delete(normalized)
      }
      const queuedTask = this.queue.get(normalized)
      if (queuedTask) {
        this.queue.delete(normalized)
        for (const w of queuedTask.waiters) w.resolve()
      }
      if (this.store.deleteDocument(normalized)) {
        deletedCount += 1
      }
    }
    if (deletedCount > 0) {
      if (this.vectorCache.dims > 0 && docIdsToEvict.length > 0 && docIdsToEvict.length <= 100) {
        let next = this.vectorCache
        for (const docId of docIdsToEvict) {
          next = removeDocFromVectorCache(next, docId)
        }
        this.vectorCache = next
        this.vectorCacheDirty = false
        this.processedSinceCacheLoad = 0
      } else {
        this.vectorCache = this.store.loadVectorCache(this.dims)
        this.vectorCacheDirty = false
        this.processedSinceCacheLoad = 0
      }
      this.emitProgress()
    }
    return deletedCount
  }

  /** Scan all KB Markdown files and queue a full index rebuild. */
  public async rebuildAll(): Promise<void> {
    if (this.stopped) return
    this.needsRebuildFlag = true
    this.rebuildHadEmbedError = false
    this.lastError = undefined
    this.clearMismatchedVectorsIfNeeded()
    const diskFiles = await this.scanMarkdownFiles()

    // Remove stale DB entries no longer present on disk
    let deletedAny = false
    for (const stamp of this.store.listDocumentStamps()) {
      if (!diskFiles.has(stamp.path)) {
        if (this.store.deleteDocument(stamp.path)) {
          deletedAny = true
        }
      }
    }
    if (deletedAny) {
      this.vectorCache = this.store.loadVectorCache(this.dims)
    }

    for (const relPath of diskFiles.keys()) {
      this.enqueueInternal(relPath, 'rebuild', true)
    }

    if (this.queue.size > 0) {
      if (!this.paused) {
        this.state = 'indexing'
      }
      this.emitProgress()
      this.kickPump()
    } else {
      if (this.started) {
        this.store.markRebuilt({
          embeddingModel: this.embeddingModel,
          dims: this.dims,
          kbId: this.kbId
        })
      }
      this.needsRebuildFlag = false
      this.state = this.paused ? 'paused' : 'idle'
      this.emitProgress()
    }
  }

  /** Perform startup/on-demand incremental scan against `(mtimeMs, size)` and SHA-256 `contentHash`. */
  public async scanAndSync(options?: { wait?: boolean }): Promise<void> {
    if (this.stopped) return
    if (this.scanPromise) {
      await this.scanPromise
      if (options?.wait !== false && !this.paused) {
        await this.waitForIdle()
      }
      return
    }

    const run = (async () => {
      if (!this.paused) {
        this.state = 'scanning'
        this.emitProgress()
      }

      const diskFiles = await this.scanMarkdownFiles()
      if (this.stopped) return

      const stamps = this.store.listDocumentStamps()
      const stampMap = new Map(stamps.map((s) => [s.path, s]))

      let deletedAny = false
      for (const stamp of stamps) {
        if (!diskFiles.has(stamp.path)) {
          if (this.store.deleteDocument(stamp.path)) {
            deletedAny = true
          }
        }
      }
      if (deletedAny) {
        this.vectorCache = this.store.loadVectorCache(this.dims)
      }

      const needsRebuild =
        this.needsRebuildFlag ||
        this.store.needsRebuild({ embeddingModel: this.embeddingModel, dims: this.dims })
      this.needsRebuildFlag = needsRebuild
      if (needsRebuild) this.rebuildHadEmbedError = false

      const missingVectorSet = this.embedder
        ? new Set(this.store.listDocumentsMissingVectors())
        : new Set<string>()

      for (const [relPath, info] of diskFiles.entries()) {
        if (this.stopped) return
        const mtime = Math.round(info.mtimeMs)
        const stamp = stampMap.get(relPath)

        if (needsRebuild) {
          this.enqueueInternal(relPath, 'rebuild', true)
          continue
        }

        if (!stamp) {
          this.enqueueInternal(relPath, 'edit', false)
          continue
        }

        if (stamp.mtime === mtime && stamp.size === info.size) {
          if (this.embedder && missingVectorSet.has(relPath)) {
            this.enqueueInternal(relPath, 'rebuild', false)
          }
          continue
        }

        // Only read & hash file contents when (mtimeMs, size) changed
        let fileText: string
        try {
          fileText = await readFile(info.absPath, 'utf8')
        } catch {
          continue
        }
        const contentHash = sha256Hex(fileText)
        if (contentHash === stamp.contentHash && !(this.embedder && missingVectorSet.has(relPath))) {
          continue
        }

        this.enqueueInternal(relPath, 'edit', false)
      }

      // Backfill connector identity columns for remote docs indexed before they existed.
      try {
        const missingRemote = this.store.listDocumentsMissingRemoteColumns()
        if (missingRemote.length > 0) {
          const items: Array<{ path: string; connectorId: string; sourceRemoteId: string }> = []
          for (const relPath of missingRemote) {
            const info = diskFiles.get(relPath)
            if (!info) continue
            try {
              const text = await readFile(info.absPath, 'utf8')
              const { frontMatter } = parseEntryMarkdown(text)
              const src = (frontMatter as Record<string, unknown>).source as Record<string, unknown> | undefined
              const remote = src?.remote as Record<string, unknown> | undefined
              const connectorId = typeof remote?.connectorId === 'string' ? remote.connectorId.trim() : ''
              const ext = remote?.externalId
              const externalId = typeof ext === 'string' || typeof ext === 'number' ? String(ext).trim() : ''
              if (connectorId && externalId) items.push({ path: relPath, connectorId, sourceRemoteId: externalId })
            } catch {
              // skip unreadable entry
            }
          }
          if (items.length > 0) this.store.backfillRemoteColumns(items)
        }
      } catch {
        // backfill is best-effort; upserts keep columns current afterwards
      }

      if (this.queue.size > 0) {
        this.kickPump()
      } else {
        if (this.needsRebuildFlag && this.started && !this.rebuildHadEmbedError) {
          this.store.markRebuilt({
            embeddingModel: this.embeddingModel,
            dims: this.dims,
            kbId: this.kbId
          })
          this.needsRebuildFlag = false
          this.rebuildHadEmbedError = false
        }
        this.state = this.paused ? 'paused' : 'idle'
        this.emitProgress()
        this.resolveIdleWaiters()
      }
    })().finally(() => {
      if (this.scanPromise === run) {
        this.scanPromise = null
      }
    })

    this.scanPromise = run
    await run

    if (options?.wait !== false && !this.paused && !this.stopped) {
      await this.waitForIdle()
    }
  }

  /** Wait until all currently queued runnable tasks finish processing. */
  public async waitForIdle(): Promise<void> {
    if (this.scanPromise) {
      await this.scanPromise
    }
    if (!this.hasRunnableTasks() && !this.pumpPromise) {
      return
    }
    await new Promise<void>((resolve) => {
      this.idleWaiters.add(resolve)
    })
  }

  /** Run hybrid (vector + FTS5) or FTS-only search, degrading gracefully if query embedding fails. */
  public async search(params: KbCoordinatorSearchParams): Promise<KbSearchResponse> {
    if (this.vectorCacheDirty && this.started) {
      this.vectorCache = this.store.loadVectorCache(this.dims)
      this.vectorCacheDirty = false
      this.processedSinceCacheLoad = 0
    }
    let queryVector: Float32Array | null = null
    if (this.embedder && params.query.trim()) {
      try {
        queryVector = await this.embedder.embedQuery(params.query)
      } catch {
        queryVector = null
      }
    }
    return hybridSearch(this.store, this.vectorCache, {
      query: params.query,
      queryVector,
      filters: params.filters,
      limit: params.limit
    })
  }

  private emitProgress(): void {
    const snapshot = this.getStatus()
    for (const listener of this.progressListeners) {
      try {
        listener(snapshot)
      } catch {
        // Isolate listener failures
      }
    }
  }

  private resolveIdleWaiters(): void {
    if (this.idleWaiters.size === 0) return
    for (const resolve of this.idleWaiters) {
      resolve()
    }
    this.idleWaiters.clear()
  }

  private startWatcher(): void {
    try {
      const watcher = watch(this.rootDir, { recursive: true }, (_eventType, filename) => {
        if (this.stopped || !filename) return
        const relPath = normalizeRelPath(String(filename))
        if (!relPath || isIgnoredWatchPath(relPath)) return

        if (!relPath.toLowerCase().endsWith('.md')) {
          // Windows reports directory moves as a single directory-name event.
          // Schedule a debounced incremental scan so files inside the moved
          // folder are discovered even when no child events are emitted.
          this.scheduleDirectoryRescan()
          return
        }

        const prevTimer = this.debounceTimers.get(relPath)
        if (prevTimer) {
          clearTimeout(prevTimer)
        }
        const timer = setTimeout(() => {
          this.debounceTimers.delete(relPath)
          if (this.stopped) return
          void this.enqueue(relPath, 'edit', { wait: false }).catch((err) => {
            this.lastError = err instanceof Error ? err.message : String(err)
            this.emitProgress()
          })
        }, this.debounceMs)
        timer.unref?.()
        this.debounceTimers.set(relPath, timer)
      })

      watcher.on('error', (err) => {
        if (this.stopped) return
        this.lastError = err instanceof Error ? err.message : String(err)
        this.emitProgress()
        try {
          watcher.close()
        } catch {
          // Ignore close errors
        }
        if (this.watcher === watcher) this.watcher = null
        this.scheduleWatcherRestart()
      })

      this.watcher = watcher
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.emitProgress()
      this.scheduleWatcherRestart()
    }
  }

  private scheduleWatcherRestart(): void {
    if (this.stopped || this.watcherRestartTimer) return
    this.watcherRestartTimer = setTimeout(() => {
      this.watcherRestartTimer = null
      if (this.stopped || this.watcher) return
      this.startWatcher()
    }, 1000)
    this.watcherRestartTimer.unref?.()
  }

  private scheduleDirectoryRescan(): void {
    if (this.stopped || this.directoryRescanTimer) return
    this.directoryRescanTimer = setTimeout(() => {
      this.directoryRescanTimer = null
      if (this.stopped) return
      void this.scanAndSync({ wait: false }).catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err)
        this.emitProgress()
      })
    }, 1000)
    this.directoryRescanTimer.unref?.()
  }

  private async scanMarkdownFiles(): Promise<Map<string, DiskMarkdownFile>> {
    const result = new Map<string, DiskMarkdownFile>()

    const walk = async (absDir: string, relDir: string): Promise<void> => {
      if (this.stopped) return
      let entries
      try {
        entries = await readdir(absDir, { withFileTypes: true })
      } catch {
        return
      }

      for (const ent of entries) {
        if (this.stopped) return
        if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue
        if (relDir === '' && /^assets$/i.test(ent.name)) continue

        const absPath = path.join(absDir, ent.name)
        const relPath = relDir ? `${relDir}/${ent.name}` : ent.name

        let st
        try {
          st = await lstat(absPath)
        } catch {
          continue
        }
        if (st.isSymbolicLink()) continue

        if (st.isDirectory()) {
          await walk(absPath, relPath)
        } else if (st.isFile() && ent.name.toLowerCase().endsWith('.md')) {
          result.set(relPath, {
            absPath,
            mtimeMs: st.mtimeMs,
            size: st.size
          })
        }
      }
    }

    await walk(this.rootDir, '')
    return result
  }

  private queueFilePath(): string {
    return path.join(this.rootDir, '.kb', 'index-queue.json')
  }

  private scheduleQueuePersist(): void {
    if (this.queuePersistTimer) return
    this.queuePersistTimer = setTimeout(() => {
      this.queuePersistTimer = null
      void this.persistQueue().catch(() => {})
    }, 500)
    this.queuePersistTimer.unref?.()
  }

  private async persistQueue(): Promise<void> {
    try {
      const dir = path.join(this.rootDir, '.kb')
      await mkdir(dir, { recursive: true })
      if (this.queue.size === 0 && !this.inFlightRelPath) {
        await unlink(this.queueFilePath()).catch(() => {})
        return
      }
      const payload = [...this.queue.values()].map((t) => ({
        relPath: t.relPath,
        priority: t.priority,
        forceReembed: t.forceReembed,
      }))
      await writeFile(this.queueFilePath(), JSON.stringify({ v: 1, items: payload }), 'utf8')
    } catch {
      // Best effort: queue persistence must never block indexing
    }
  }

  private async restoreQueue(): Promise<void> {
    try {
      const raw = await readFile(this.queueFilePath(), 'utf8')
      const parsed = JSON.parse(raw) as { items?: Array<{ relPath?: string; priority?: KbTaskPriority; forceReembed?: boolean }> }
      if (!Array.isArray(parsed.items)) return
      for (const item of parsed.items.slice(0, 1000)) {
        if (!item || typeof item.relPath !== 'string' || !item.relPath.trim()) continue
        const rel = item.relPath.replace(/\\/g, '/').replace(/^\/+/, '')
        if (!rel || rel.includes('..')) continue
        const priority: KbTaskPriority = item.priority === 'ingest' || item.priority === 'edit' || item.priority === 'rebuild' ? item.priority : 'edit'
        this.enqueueInternal(rel, priority, Boolean(item.forceReembed))
      }
    } catch {
      // Missing or corrupt queue file: start fresh via scanAndSync
    }
  }

  private enqueueInternal(
    relPath: string,
    priority: KbTaskPriority,
    forceReembed: boolean,
    waiter?: { resolve: () => void; reject: (err: unknown) => void }
  ): void {
    const rank = PRIORITY_RANK[priority]
    const existing = this.queue.get(relPath)
    if (existing) {
      if (rank < existing.rank) {
        existing.rank = rank
        existing.priority = priority
      }
      if (forceReembed) {
        existing.forceReembed = true
      }
      if (waiter) {
        existing.waiters.push(waiter)
      }
      return
    }

    if (this.queue.size === 0 && !this.inFlightRelPath) {
      this.processedCount = 0
      this.totalCount = 0
    }
    this.totalCount += 1

    this.queue.set(relPath, {
      relPath,
      priority,
      rank,
      forceReembed,
      seq: this.nextSeq++,
      waiters: waiter ? [waiter] : []
    })
    this.scheduleQueuePersist()
  }

  private hasRunnableTasks(): boolean {
    if (this.queue.size === 0) return false
    if (!this.paused) return true
    for (const task of this.queue.values()) {
      if (task.rank === PRIORITY_RANK.ingest) return true
    }
    return false
  }

  private popNextRunnableTask(): QueuedTask | null {
    let best: QueuedTask | null = null
    for (const task of this.queue.values()) {
      if (this.paused && task.rank > PRIORITY_RANK.ingest) continue
      if (!best || task.rank < best.rank || (task.rank === best.rank && task.seq < best.seq)) {
        best = task
      }
    }
    if (best) {
      this.queue.delete(best.relPath)
    }
    return best
  }

  private kickPump(): void {
    if (this.stopped || this.pumpPromise || !this.hasRunnableTasks()) return
    const run = this.runPump().finally(() => {
      if (this.pumpPromise === run) {
        this.pumpPromise = null
      }
      if (!this.stopped && this.hasRunnableTasks()) {
        this.kickPump()
      } else {
        this.resolveIdleWaiters()
      }
    })
    this.pumpPromise = run
  }

  private async runPump(): Promise<void> {
    // Yield one microtask turn so callers like `await rebuildAll(); pause()` can pause deterministically
    await Promise.resolve()
    this.hadNonFatalEmbedErrorInPump = false

    while (!this.stopped) {
      const task = this.popNextRunnableTask()
      if (!task) break

      this.inFlightRelPath = task.relPath
      if (!this.paused || task.rank === PRIORITY_RANK.ingest) {
        this.state = this.paused ? 'paused' : 'indexing'
        this.emitProgress()
      }

      try {
        const res = await this.indexSingleFile(task.relPath, task.forceReembed)
        this.processedCount += 1
        if (res.embedError) {
          this.lastError = res.embedError
          this.hadNonFatalEmbedErrorInPump = true
          if (this.needsRebuildFlag) this.rebuildHadEmbedError = true
        } else if (res.embeddedOk) {
          this.lastError = undefined
          this.hadNonFatalEmbedErrorInPump = false
        } else if (!this.hadNonFatalEmbedErrorInPump) {
          this.lastError = undefined
        }

        if (res.vectorDirty) {
          // Incremental patch for single-doc changes; full reload only on dims change or batch threshold
          if (!res.dimsChanged && this.started && this.vectorCache.dims > 0) {
            try {
              if (res.deletedDocId) {
                this.vectorCache = removeDocFromVectorCache(this.vectorCache, res.deletedDocId)
                this.vectorCacheDirty = false
                this.processedSinceCacheLoad = 0
              } else if (res.docId) {
                const fresh = this.store.loadVectorsForDoc(res.docId)
                if (fresh.length > 0) {
                  this.vectorCache = patchVectorCacheForDoc(this.vectorCache, fresh)
                } else {
                  this.vectorCache = removeDocFromVectorCache(this.vectorCache, res.docId)
                }
                this.vectorCacheDirty = false
                this.processedSinceCacheLoad = 0
              } else {
                this.vectorCacheDirty = true
                this.processedSinceCacheLoad += 1
              }
            } catch {
              this.vectorCacheDirty = true
              this.processedSinceCacheLoad += 1
            }
          } else {
            this.vectorCacheDirty = true
            this.processedSinceCacheLoad += 1
          }
        }

        const shouldRefreshCache =
          res.dimsChanged ||
          (this.vectorCacheDirty && (this.processedSinceCacheLoad >= 25 || !this.hasRunnableTasks()))

        if (shouldRefreshCache && this.started) {
          this.vectorCache = this.store.loadVectorCache(this.dims)
          this.vectorCacheDirty = false
          this.processedSinceCacheLoad = 0
        }

        for (const w of task.waiters) w.resolve()
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err)
        for (const w of task.waiters) w.reject(err)
      } finally {
        this.inFlightRelPath = null
      }

      if (!this.stopped) {
        this.emitProgress()
      }
    }

    if (this.stopped) return

    if (this.queue.size === 0 && this.needsRebuildFlag && this.started && !this.rebuildHadEmbedError) {
      this.store.markRebuilt({
        embeddingModel: this.embeddingModel,
        dims: this.dims,
        kbId: this.kbId
      })
      this.needsRebuildFlag = false
      this.rebuildHadEmbedError = false
    }

    if (this.vectorCacheDirty && this.started) {
      this.vectorCache = this.store.loadVectorCache(this.dims)
      this.vectorCacheDirty = false
      this.processedSinceCacheLoad = 0
    }

    // Queue drained: clean up persisted queue file and compact FTS segments.
    if (this.queue.size === 0 && this.started) {
      void this.persistQueue().catch(() => {})
      this.store.optimize()
    }

    this.state = this.paused ? 'paused' : 'idle'
    this.emitProgress()
  }

  private async indexSingleFile(
    relPath: string,
    forceReembed: boolean
  ): Promise<{ embedError?: string; embeddedOk: boolean; vectorDirty: boolean; dimsChanged: boolean; docId?: number; deletedDocId?: number }> {
    if (this.stopped || isIgnoredRelPath(relPath)) {
      return { embeddedOk: false, vectorDirty: false, dimsChanged: false }
    }

    if (this.isTombstoned(relPath)) {
      return { embeddedOk: false, vectorDirty: false, dimsChanged: false }
    }

    const absPath = path.join(this.rootDir, ...relPath.split('/'))
    let st
    try {
      st = await lstat(absPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        const existing = this.store.getDocumentByPath(relPath)
        const deleted = this.store.deleteDocument(relPath)
        return { embeddedOk: false, vectorDirty: deleted, dimsChanged: false, ...(existing ? { deletedDocId: existing.id } : {}) }
      }
      throw err
    }

    if (st.isSymbolicLink() || !st.isFile()) {
      const existing = this.store.getDocumentByPath(relPath)
      const deleted = this.store.deleteDocument(relPath)
      return { embeddedOk: false, vectorDirty: deleted, dimsChanged: false, ...(existing ? { deletedDocId: existing.id } : {}) }
    }

    const markdown = await readFile(absPath, 'utf8')
    if (this.stopped) return { embeddedOk: false, vectorDirty: false, dimsChanged: false }
    if (this.isTombstoned(relPath)) {
      return { embeddedOk: false, vectorDirty: false, dimsChanged: false }
    }

    const contentHash = sha256Hex(markdown)
    const mtime = Math.round(st.mtimeMs)
    const size = st.size

    let frontMatter: Record<string, unknown> = {}
    try {
      frontMatter = parseEntryMarkdown(markdown).frontMatter
    } catch {
      frontMatter = {}
    }

    const relParts = relPath.split('/')
    const fileStem = path.basename(relPath, path.extname(relPath))
    const title =
      typeof frontMatter.title === 'string' && frontMatter.title.trim()
        ? frontMatter.title.trim()
        : fileStem
    const space =
      typeof frontMatter.space === 'string' && frontMatter.space.trim()
        ? frontMatter.space.trim()
        : relParts.length > 1
          ? relParts[0]
          : '收件箱'
    const category =
      typeof frontMatter.category === 'string'
        ? frontMatter.category.trim()
        : relParts.length > 2
          ? relParts.slice(1, -1).join('/')
          : ''

    const rawType = typeof frontMatter.type === 'string' ? frontMatter.type.trim().toLowerCase() : ''
    const type: KbEntryType = KB_ENTRY_TYPE_ID_RE.test(rawType) ? rawType : 'knowledge'
    const tags = Array.isArray(frontMatter.tags)
      ? frontMatter.tags.map((t) => String(t).trim()).filter(Boolean)
      : []
    const privacy: KbPrivacy = frontMatter.privacy === 'private' ? 'private' : 'normal'
    const status: KbEntryStatus = frontMatter.status === 'superseded' ? 'superseded' : 'active'
    const supersedes = Array.isArray(frontMatter.supersedes)
      ? frontMatter.supersedes.map((s) => String(s).trim()).filter(Boolean)
      : []
    const supersededBy =
      typeof frontMatter.supersededBy === 'string' && frontMatter.supersededBy.trim()
        ? frontMatter.supersededBy.trim()
        : null
    const related = Array.isArray(frontMatter.related)
      ? frontMatter.related.map((s) => String(s).trim()).filter(Boolean)
      : []

    const sourceObj =
      frontMatter.source && typeof frontMatter.source === 'object'
        ? (frontMatter.source as Record<string, unknown>)
        : {}
    const rawSourceType = typeof sourceObj.type === 'string' ? sourceObj.type : ''
    const agent = rawSourceType === 'agent' ? cleanAgentSource(sourceObj.agent) : undefined
    const sourceType: KbSourceType = VALID_SOURCE_TYPES.has(rawSourceType as KbSourceType)
      ? (rawSourceType as KbSourceType)
      : 'file'

    const remoteObj =
      sourceObj.remote && typeof sourceObj.remote === 'object' && !Array.isArray(sourceObj.remote)
        ? (sourceObj.remote as Record<string, unknown>)
        : {}
    const connectorId =
      typeof remoteObj.connectorId === 'string' && remoteObj.connectorId.trim()
        ? remoteObj.connectorId.trim().slice(0, 128)
        : null
    const sourceRemoteIdRaw = remoteObj.externalId
    const sourceRemoteId =
      typeof sourceRemoteIdRaw === 'string' || typeof sourceRemoteIdRaw === 'number'
        ? String(sourceRemoteIdRaw).trim().slice(0, 128) || null
        : null

    const aiObj =
      frontMatter.ai && typeof frontMatter.ai === 'object'
        ? (frontMatter.ai as Record<string, unknown>)
        : {}
    const rawAiStatus = typeof aiObj.status === 'string' ? aiObj.status : ''
    const aiStatus: KbAiStatus = VALID_AI_STATUSES.has(rawAiStatus as KbAiStatus)
      ? (rawAiStatus as KbAiStatus)
      : 'done'

    const mtimeIso = new Date(st.mtimeMs).toISOString()
    const capturedAt =
      typeof frontMatter.capturedAt === 'string' && frontMatter.capturedAt.trim()
        ? frontMatter.capturedAt.trim()
        : mtimeIso
    const updatedAt = computeEffectiveUpdatedAt(frontMatter.updatedAt, st.mtimeMs)

    const chunks = chunkMarkdownEntry({
      markdown,
      fallbackTitle: title,
      fallbackSpace: space,
      fallbackCategory: category
    })

    const activeEmbedder = this.embedder
    const isCloudEmbedder = activeEmbedder?.isCloud ?? (activeEmbedder?.isRemote === true)
    const skipRemotePrivateEmbedding =
      isCloudEmbedder &&
      (privacy === 'private' || (sourceType === 'agent' && (!agent || status !== 'active')))
    const reusableVectors =
      activeEmbedder && !forceReembed && !skipRemotePrivateEmbedding
        ? this.store.getReusableVectors(relPath)
        : new Map<string, QuantizedVector>()

    const chunkVectors: Array<QuantizedVector | null> = new Array(chunks.length).fill(null)
    let embedError: string | undefined
    let embeddedOk = false
    let dimsChanged = false
    let prevDimsOnChange = 0

    if (activeEmbedder && !skipRemotePrivateEmbedding) {
      const targetDims = activeEmbedder.dims > 0 ? activeEmbedder.dims : this.dims
      const missingIndices: number[] = []
      const missingTexts: string[] = []
      const seenMissingHash = new Map<string, number>()

      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]
        const reused = reusableVectors.get(chunk.textHash)
        if (reused && targetDims > 0 && reused.data.length === targetDims) {
          chunkVectors[i] = reused
        } else if (!seenMissingHash.has(chunk.textHash)) {
          seenMissingHash.set(chunk.textHash, missingTexts.length)
          missingIndices.push(i)
          missingTexts.push(chunk.embedText)
        }
      }

      if (missingTexts.length > 0) {
        try {
          const rawVectors = await activeEmbedder.embedDocuments(missingTexts)
          if (this.stopped) return { embeddedOk: false, vectorDirty: false, dimsChanged: false }
          if (this.embedder !== activeEmbedder) {
            this.enqueueInternal(relPath, 'rebuild', true)
            return { embeddedOk: false, vectorDirty: false, dimsChanged: false }
          }

          const actualDims = rawVectors[0]?.length ?? 0
          if (actualDims > 0 && actualDims !== this.dims) {
            prevDimsOnChange = this.dims
            this.dims = actualDims
            dimsChanged = true
            this.store.updateEmbeddingMeta({
              embeddingModel: this.embeddingModel,
              dims: actualDims,
              kbId: this.kbId
            })
            if (prevDimsOnChange > 0) {
              this.store.clearVectors()
              this.needsRebuildFlag = true
              for (let i = 0; i < chunkVectors.length; i += 1) {
                if (chunkVectors[i] && chunkVectors[i]!.data.length !== actualDims) {
                  chunkVectors[i] = null
                }
              }
            }
          }

          const quantizedMissing = rawVectors.map((vec) => quantizeInt8(l2Normalize(vec)))
          for (let i = 0; i < chunks.length; i += 1) {
            if (chunkVectors[i] !== null) continue
            const slot = seenMissingHash.get(chunks[i].textHash)
            if (slot !== undefined && quantizedMissing[slot]) {
              chunkVectors[i] = quantizedMissing[slot]
            }
          }
          void missingIndices
          embeddedOk = true
        } catch (err) {
          if (this.embedder !== activeEmbedder || this.stopped) {
            if (!this.stopped) {
              this.enqueueInternal(relPath, 'rebuild', true)
            }
            return { embeddedOk: false, vectorDirty: false, dimsChanged: false }
          }
          embedError = err instanceof Error ? err.message : String(err)
          this.lastError = embedError
          // Graceful FTS-only fallback for failed chunks
        }
      }
    }

    if (this.stopped) return { embeddedOk: false, vectorDirty: false, dimsChanged: false }
    if (this.isTombstoned(relPath)) {
      return { embeddedOk: false, vectorDirty: false, dimsChanged: false }
    }

    const upsertChunks: UpsertChunkInput[] = chunks.map((c, idx) => ({
      ord: c.ord,
      heading: c.heading,
      text: c.text,
      textHash: c.textHash,
      isSummary: c.isSummary,
      vector: chunkVectors[idx]
    }))

    const existedBefore = this.store.getDocumentByPath(relPath) !== null
    const docId = this.store.upsertDocument({
      path: relPath,
      contentHash,
      mtime,
      size,
      title,
      space,
      category,
      type,
      tags,
      privacy,
      status,
      supersedes,
      supersededBy,
      related,
      sourceType,
      capturedAt,
      updatedAt,
      aiStatus,
      sourceRemoteId,
      connectorId,
      agentKind: agent?.kind,
      agentOccurredAt: agent?.occurredAt,
      chunks: upsertChunks
    })

    if (skipRemotePrivateEmbedding) {
      // Never send private content to a remote embedding provider. Clear any
      // vectors created previously (e.g. by the local model) so a remote query
      // vector can never be compared against stale local vectors.
      this.store.clearVectorsForDocument(relPath)
    }

    if (prevDimsOnChange > 0 && dimsChanged) {
      for (const pendingRel of this.store.listDocumentsMissingVectors()) {
        this.enqueueInternal(pendingRel, 'rebuild', false)
      }
    }

    const vectorDirty =
      skipRemotePrivateEmbedding || existedBefore || dimsChanged || chunkVectors.some((v) => v !== null)
    return {
      ...(embedError ? { embedError } : {}),
      embeddedOk,
      vectorDirty,
      dimsChanged,
      docId
    }
  }
}
