import { randomUUID } from 'node:crypto'
import type { KbSearchResponse } from './worker/search.ts'
import type { KbChunkRecord, KbDocumentRecord } from './worker/store.ts'
import type {
  KbCoordinatorSearchParams,
  KbIndexProgress,
  KbTaskPriority
} from './worker/watcher.ts'

export const CIRCUIT_BREAKER_ERROR_MESSAGE = '索引进程连续异常退出，已暂停后台索引'

export type KbEmbeddingMode = 'local' | 'ollama' | 'remote' | 'none'

export interface KbWorkerInitParams {
  rootDir: string
  dbPath?: string
  kbId?: string
  modelsBaseDir?: string
  embeddingMode?: KbEmbeddingMode
  embeddingModel?: string
  dims?: number
  debounceMs?: number
}

export interface KbReloadModelParams {
  modelsBaseDir?: string
  embeddingMode?: KbEmbeddingMode
  embeddingModel?: string
  dims?: number
}

export type KbWorkerMethod =
  | 'init'
  | 'search'
  | 'enqueue'
  | 'delete-paths'
  | 'rebuild'
  | 'pause'
  | 'resume'
  | 'status'
  | 'list-pending'
  | 'get-adjacent-chunks'
  | 'get-docs-by-paths'
  | 'list-docs'
  | 'reload-model'
  | 'shutdown'

export interface KbWorkerRpcRequest {
  id: string
  method: KbWorkerMethod
  params?: unknown
}

export interface KbWorkerRpcResponse {
  id: string
  ok: boolean
  result?: unknown
  error?: string
}

export interface KbWorkerProgressEvent {
  event: 'progress'
  payload: KbIndexProgress
}

export interface KbHostEmbedRequest {
  event: 'host-embed'
  reqId: string
  kind?: 'documents' | 'query'
  texts: string[]
}

export interface KbHostEmbedReply {
  event: 'host-embed-reply'
  reqId: string
  vectors?: Array<Float32Array | number[]>
  error?: string
}

export type KbWorkerInboundMessage =
  | KbWorkerRpcResponse
  | KbWorkerProgressEvent
  | KbHostEmbedRequest

export interface WorkerProcessLike {
  postMessage(message: unknown): void
  kill(): boolean
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  on(event: 'spawn', listener: () => void): unknown
  on(event: 'error', listener: (type: 'FatalError', location: string, report: string) => void): unknown
}

export type ForkWorkerProcessFn = (workerEntryPath: string) => WorkerProcessLike

export type RemoteEmbedBridgeFn = (request: {
  kind: 'documents' | 'query'
  texts: string[]
}) => Promise<Array<Float32Array | number[]>>

export interface KbWorkerClientCoreOptions {
  workerEntryPath: string
  forkProcess: ForkWorkerProcessFn
  remoteEmbed?: RemoteEmbedBridgeFn
  crashWindowMs?: number
  maxCrashesInWindow?: number
  baseBackoffMs?: number
  requestTimeoutMs?: number
  now?: () => number
}

interface PendingRpc {
  method: KbWorkerMethod
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

const DEFAULT_CRASH_WINDOW_MS = 5 * 60_000
const DEFAULT_MAX_CRASHES = 3
const DEFAULT_BASE_BACKOFF_MS = 1000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

function createDefaultProgress(): KbIndexProgress {
  return {
    state: 'idle',
    processed: 0,
    total: 0,
    queued: 0,
    modelReady: false,
    needsRebuild: false,
    docCount: 0,
    chunkCount: 0,
    vectorCount: 0,
    dims: 0,
    vectorBytes: 0
  }
}

/**
 * Pure-TS supervisor for the `kb-worker` child process:
 * handles RPC correlation, timeouts, host-bridged remote embeddings,
 * exponential crash backoff, and a 3-in-5m circuit breaker.
 */
export class KbWorkerClientCore {
  private readonly workerEntryPath: string
  private readonly forkProcess: ForkWorkerProcessFn
  private readonly remoteEmbed?: RemoteEmbedBridgeFn
  private readonly crashWindowMs: number
  private readonly maxCrashesInWindow: number
  private readonly baseBackoffMs: number
  private readonly requestTimeoutMs: number
  private readonly now: () => number

  private proc: WorkerProcessLike | null = null
  private initParams: KbWorkerInitParams | null = null
  private stopping = false
  private circuitBroken = false
  private crashTimestamps: number[] = []
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private spawnPromise: Promise<void> | null = null
  private lastProgress: KbIndexProgress = createDefaultProgress()

  private readonly pendingRpc = new Map<string, PendingRpc>()
  private readonly pendingEnqueues: Array<{ relPath: string; priority: KbTaskPriority }> = []
  private readonly progressListeners = new Set<(progress: KbIndexProgress) => void>()

  constructor(options: KbWorkerClientCoreOptions) {
    this.workerEntryPath = options.workerEntryPath
    this.forkProcess = options.forkProcess
    this.remoteEmbed = options.remoteEmbed
    this.crashWindowMs = options.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS
    this.maxCrashesInWindow = options.maxCrashesInWindow ?? DEFAULT_MAX_CRASHES
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.now = options.now ?? Date.now
  }

  /** Subscribe to worker progress events; returns an unsubscribe callback. */
  public onProgress(listener: (progress: KbIndexProgress) => void): () => void {
    this.progressListeners.add(listener)
    return () => {
      this.progressListeners.delete(listener)
    }
  }

  /** Return true if the circuit breaker has paused background indexing after repeated crashes. */
  public isCircuitBroken(): boolean {
    return this.circuitBroken
  }

  /** Return the latest cached progress snapshot. */
  public getLastProgress(): KbIndexProgress {
    return { ...this.lastProgress }
  }

  /** Fork the worker process and initialize the index coordinator. */
  public async start(initParams: KbWorkerInitParams): Promise<void> {
    this.initParams = { ...initParams }
    this.stopping = false
    this.circuitBroken = false
    this.crashTimestamps = []
    if (this.lastProgress.error === CIRCUIT_BREAKER_ERROR_MESSAGE) {
      this.lastProgress = createDefaultProgress()
    }
    this.clearRestartTimer()
    await this.spawnAndInit()
  }

  /** Gracefully shut down the worker process and clear all timers and pending RPCs. */
  public async stop(): Promise<void> {
    this.stopping = true
    this.clearRestartTimer()
    this.pendingEnqueues.length = 0
    this.rejectAllPending(new Error('kb-worker stopped'))

    const current = this.proc
    if (current) {
      try {
        await this.callRpcOn(current, 'shutdown', undefined, Math.min(2000, this.requestTimeoutMs))
      } catch {
        // Proceed to force kill if worker does not acknowledge shutdown promptly
      }
      try {
        current.kill()
      } catch {
        // Ignore kill error
      }
      if (this.proc === current) {
        this.proc = null
      }
    }

    this.rejectAllPending(new Error('kb-worker stopped'))
  }

  /** Alias for `stop()` to dispose timers, pending RPCs, and the worker process. */
  public dispose(): Promise<void> {
    return this.stop()
  }

  /** Execute a hybrid or FTS-only search query inside the worker. */
  public async search(params: KbCoordinatorSearchParams): Promise<KbSearchResponse> {
    if (this.circuitBroken) {
      throw new Error(CIRCUIT_BREAKER_ERROR_MESSAGE)
    }
    await this.ensureReady()
    return (await this.callRpc('search', params)) as KbSearchResponse
  }

  /** Enqueue a relative `.md` file for incremental indexing without blocking ingestion on worker failures. */
  public async enqueueFile(relPath: string, priority: KbTaskPriority = 'ingest'): Promise<void> {
    if (this.stopping || this.circuitBroken) {
      return
    }
    if (!this.proc || this.spawnPromise) {
      if (this.pendingEnqueues.length < 500) {
        this.pendingEnqueues.push({ relPath, priority })
      }
      return
    }
    try {
      await this.callRpc('enqueue', { relPath, priority })
    } catch {
      // Never block ingestion when worker is transiently restarting or unavailable
    }
  }

  /** Explicitly delete one or more KB-relative document paths from the worker SQLite index. */
  public async deletePaths(relPaths: string[]): Promise<number> {
    if (!Array.isArray(relPaths) || relPaths.length === 0 || this.stopping || this.circuitBroken || !this.proc) {
      return 0
    }
    try {
      const res = (await this.callRpc('delete-paths', { relPaths })) as { deleted?: number } | undefined
      return typeof res?.deleted === 'number' ? res.deleted : 0
    } catch {
      return 0
    }
  }

  /** Trigger a full index rebuild inside the worker. */
  public async rebuildAll(): Promise<void> {
    if (this.circuitBroken) {
      throw new Error(CIRCUIT_BREAKER_ERROR_MESSAGE)
    }
    await this.ensureReady()
    await this.callRpc('rebuild')
  }

  /** Pause background indexing in the worker. */
  public async pause(): Promise<void> {
    if (this.circuitBroken || !this.proc) {
      this.lastProgress = { ...this.lastProgress, state: this.circuitBroken ? 'error' : 'paused' }
      this.emitProgress(this.lastProgress)
      return
    }
    await this.callRpc('pause')
  }

  /** Resume background indexing (and reset circuit breaker if explicitly requested by the user). */
  public async resume(): Promise<void> {
    if (this.circuitBroken) {
      if (!this.initParams) {
        throw new Error('kb-worker has not been started')
      }
      this.circuitBroken = false
      this.crashTimestamps = []
      this.lastProgress = { ...this.lastProgress, state: 'idle', error: undefined }
      await this.spawnAndInit()
    } else {
      await this.ensureReady()
    }
    await this.callRpc('resume')
  }

  /** Query the current worker status snapshot (returns cached circuit-breaker error status when halted). */
  public async getStatus(): Promise<KbIndexProgress> {
    if (this.circuitBroken || !this.proc) {
      return { ...this.lastProgress }
    }
    try {
      const status = (await this.callRpc('status')) as KbIndexProgress
      this.lastProgress = { ...status }
      return status
    } catch {
      return { ...this.lastProgress }
    }
  }

  /** Query indexed documents with `ai_status === 'pending'`. */
  public async listPendingDocuments(limit = 500): Promise<KbDocumentRecord[]> {
    if (this.circuitBroken || !this.proc || this.stopping) {
      return []
    }
    try {
      return (await this.callRpc('list-pending', { limit })) as KbDocumentRecord[]
    } catch {
      return []
    }
  }

  /** Fetch non-summary chunks by `(docId, ords)` pairs for RAG adjacent-context expansion. */
  public async getAdjacentChunks(pairs: Array<{ docId: number; ords: number[] }>): Promise<KbChunkRecord[]> {
    if (!Array.isArray(pairs) || pairs.length === 0 || this.circuitBroken || !this.proc || this.stopping) {
      return []
    }
    try {
      return (await this.callRpc('get-adjacent-chunks', { pairs })) as KbChunkRecord[]
    } catch {
      return []
    }
  }

  /** List all indexed documents ordered by `updated_at DESC`. */
  public async listDocuments(): Promise<KbDocumentRecord[]> {
    if (this.circuitBroken || !this.proc || this.stopping) {
      return []
    }
    try {
      return (await this.callRpc('list-docs')) as KbDocumentRecord[]
    } catch {
      return []
    }
  }

  /** Fetch documents by KB-relative paths without full table scan. */
  public async getDocumentsByPaths(paths: string[]): Promise<KbDocumentRecord[]> {
    if (!Array.isArray(paths) || paths.length === 0 || this.circuitBroken || !this.proc || this.stopping) {
      return []
    }
    try {
      return (await this.callRpc('get-docs-by-paths', { paths })) as KbDocumentRecord[]
    } catch {
      return []
    }
  }

  /** Instruct the worker to reload its local or remote embedding configuration and backfill vectors. */
  public async reloadModel(params?: KbReloadModelParams): Promise<void> {
    if (this.initParams && params) {
      this.initParams = { ...this.initParams, ...params }
    }
    if (this.circuitBroken) {
      throw new Error(CIRCUIT_BREAKER_ERROR_MESSAGE)
    }
    await this.ensureReady()
    await this.callRpc('reload-model', params ?? {})
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private emitProgress(progress: KbIndexProgress): void {
    for (const listener of this.progressListeners) {
      try {
        listener({ ...progress })
      } catch {
        // Isolate listener exceptions
      }
    }
  }

  private async ensureReady(): Promise<void> {
    if (this.stopping) {
      throw new Error('kb-worker is stopped')
    }
    if (this.circuitBroken) {
      throw new Error(CIRCUIT_BREAKER_ERROR_MESSAGE)
    }
    if (this.proc && !this.spawnPromise) return
    if (this.spawnPromise) {
      await this.spawnPromise
      return
    }
    if (!this.initParams) {
      throw new Error('kb-worker has not been started')
    }
    await this.spawnAndInit()
  }

  private async spawnAndInit(): Promise<void> {
    if (this.spawnPromise) {
      return this.spawnPromise
    }
    if (!this.initParams) {
      throw new Error('kb-worker initParams missing')
    }

    const run = (async () => {
      this.rejectAllPending(new Error('kb-worker restarting'))
      if (this.proc) {
        const stale = this.proc
        this.proc = null
        try {
          stale.kill()
        } catch {
          // Ignore stale kill error
        }
      }

      const proc = this.forkProcess(this.workerEntryPath)
      this.proc = proc
      this.attachProcessListeners(proc)

      try {
        const initResult = (await this.callRpcOn(proc, 'init', this.initParams, this.requestTimeoutMs)) as
          | KbIndexProgress
          | undefined
        if (proc !== this.proc || this.stopping || this.circuitBroken) {
          if (this.proc === proc) {
            this.proc = null
          }
          try {
            proc.kill()
          } catch {
            // Ignore kill error
          }
          return
        }
        if (initResult && typeof initResult === 'object') {
          this.lastProgress = { ...this.lastProgress, ...initResult }
          this.emitProgress(this.lastProgress)
        }

        await this.flushPendingEnqueues()
      } catch (err) {
        if (this.proc === proc) {
          this.proc = null
        }
        try {
          proc.kill()
        } catch {
          // Ignore kill error
        }
        throw err
      }
    })().finally(() => {
      if (this.spawnPromise === run) {
        this.spawnPromise = null
      }
    })

    this.spawnPromise = run
    await run
  }

  private async flushPendingEnqueues(): Promise<void> {
    if (!this.proc || this.stopping || this.circuitBroken) return
    while (this.pendingEnqueues.length > 0 && this.proc && !this.stopping && !this.circuitBroken) {
      const next = this.pendingEnqueues.shift()!
      try {
        await this.callRpc('enqueue', { ...next, wait: false })
      } catch {
        // Best effort on queued background flush
      }
    }
  }

  private attachProcessListeners(proc: WorkerProcessLike): void {
    proc.on('message', (rawMessage) => {
      if (proc !== this.proc) return
      this.handleWorkerMessage(proc, rawMessage)
    })

    proc.on('exit', (code) => {
      if (proc !== this.proc) return
      this.proc = null
      this.rejectAllPending(new Error(`kb-worker exited with code ${code}`))
      if (!this.stopping) {
        this.handleUnexpectedCrash(code)
      }
    })

    proc.on('error', (_type, _location, report) => {
      if (proc !== this.proc) return
      this.lastProgress = {
        ...this.lastProgress,
        error: report || 'kb-worker fatal error'
      }
    })
  }

  private handleWorkerMessage(proc: WorkerProcessLike, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const msg = raw as Partial<KbWorkerInboundMessage>

    // 1. RPC response
    if (typeof (msg as KbWorkerRpcResponse).id === 'string') {
      const resp = msg as KbWorkerRpcResponse
      const pending = this.pendingRpc.get(resp.id)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pendingRpc.delete(resp.id)
      if (resp.ok) {
        pending.resolve(resp.result)
      } else {
        pending.reject(new Error(resp.error || `kb-worker RPC "${pending.method}" failed`))
      }
      return
    }

    // 2. Progress push event
    if ((msg as KbWorkerProgressEvent).event === 'progress') {
      const payload = (msg as KbWorkerProgressEvent).payload
      if (payload && typeof payload === 'object') {
        this.lastProgress = { ...payload }
        this.emitProgress(this.lastProgress)
      }
      return
    }

    // 3. Host-bridged remote embedding request
    if ((msg as KbHostEmbedRequest).event === 'host-embed') {
      const req = msg as KbHostEmbedRequest
      void this.handleHostEmbedRequest(proc, req)
    }
  }

  private async handleHostEmbedRequest(proc: WorkerProcessLike, req: KbHostEmbedRequest): Promise<void> {
    if (!this.remoteEmbed) {
      proc.postMessage({
        event: 'host-embed-reply',
        reqId: req.reqId,
        error: 'Host remote embedding bridge is not configured'
      } satisfies KbHostEmbedReply)
      return
    }

    try {
      const vectors = await this.remoteEmbed({
        kind: req.kind ?? 'documents',
        texts: Array.isArray(req.texts) ? req.texts : []
      })
      if (proc !== this.proc || this.stopping) return
      proc.postMessage({
        event: 'host-embed-reply',
        reqId: req.reqId,
        vectors
      } satisfies KbHostEmbedReply)
    } catch (err) {
      if (proc !== this.proc || this.stopping) return
      proc.postMessage({
        event: 'host-embed-reply',
        reqId: req.reqId,
        error: err instanceof Error ? err.message : String(err)
      } satisfies KbHostEmbedReply)
    }
  }

  private handleUnexpectedCrash(_code: number): void {
    const ts = this.now()
    this.crashTimestamps = this.crashTimestamps.filter((t) => ts - t <= this.crashWindowMs)
    this.crashTimestamps.push(ts)

    if (this.crashTimestamps.length >= this.maxCrashesInWindow) {
      this.circuitBroken = true
      this.clearRestartTimer()
      this.pendingEnqueues.length = 0
      this.lastProgress = {
        ...this.lastProgress,
        state: 'error',
        error: CIRCUIT_BREAKER_ERROR_MESSAGE
      }
      this.emitProgress(this.lastProgress)
      return
    }

    const attempt = Math.max(0, this.crashTimestamps.length - 1)
    const delayMs = this.baseBackoffMs * Math.pow(2, attempt)
    this.clearRestartTimer()
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.stopping || this.circuitBroken || !this.initParams) return
      void this.spawnAndInit().catch(() => {
        // Exit handler or next crash cycle will handle further retries / circuit breaking
      })
    }, delayMs)
    this.restartTimer.unref?.()
  }

  private callRpc(method: KbWorkerMethod, params?: unknown): Promise<unknown> {
    if (!this.proc) {
      return Promise.reject(new Error('kb-worker process is not running'))
    }
    return this.callRpcOn(this.proc, method, params, this.requestTimeoutMs)
  }

  private callRpcOn(
    proc: WorkerProcessLike,
    method: KbWorkerMethod,
    params: unknown,
    timeoutMs: number
  ): Promise<unknown> {
    const id = randomUUID()
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id)
        reject(new Error(`kb-worker RPC "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()

      this.pendingRpc.set(id, { method, resolve, reject, timer })
      try {
        proc.postMessage({ id, method, params } satisfies KbWorkerRpcRequest)
      } catch (err) {
        clearTimeout(timer)
        this.pendingRpc.delete(id)
        reject(err)
      }
    })
  }

  private rejectAllPending(reason: Error): void {
    for (const [id, entry] of this.pendingRpc.entries()) {
      clearTimeout(entry.timer)
      this.pendingRpc.delete(id)
      entry.reject(reason)
    }
  }
}
