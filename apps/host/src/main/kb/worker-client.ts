import { utilityProcess } from 'electron'
import { join } from 'node:path'
import type { KbSearchResponse } from './worker/search.ts'
import type { KbChunkRecord, KbDocumentRecord } from './worker/store.ts'
import type {
  KbCoordinatorSearchParams,
  KbIndexProgress,
  KbTaskPriority
} from './worker/watcher.ts'
import {
  CIRCUIT_BREAKER_ERROR_MESSAGE,
  KbWorkerClientCore,
  type KbReloadModelParams,
  type KbWorkerInitParams,
  type RemoteEmbedBridgeFn,
  type WorkerProcessLike
} from './worker-client-core.ts'

export { CIRCUIT_BREAKER_ERROR_MESSAGE, KbWorkerClientCore }
export type {
  KbEmbeddingMode,
  KbReloadModelParams,
  KbWorkerInitParams,
  RemoteEmbedBridgeFn,
  WorkerProcessLike
} from './worker-client-core.ts'

export interface KbWorkerClientOptions {
  workerEntryPath?: string
  remoteEmbed?: RemoteEmbedBridgeFn
  crashWindowMs?: number
  maxCrashesInWindow?: number
  baseBackoffMs?: number
  requestTimeoutMs?: number
}

/**
 * Electron `utilityProcess` supervisor wrapper for the knowledge base indexing worker (`kbWorker.js`).
 */
export class KbWorkerClient {
  private readonly core: KbWorkerClientCore

  constructor(options: KbWorkerClientOptions = {}) {
    const workerEntryPath = options.workerEntryPath ?? join(__dirname, 'kbWorker.js')
    this.core = new KbWorkerClientCore({
      workerEntryPath,
      forkProcess: (entryPath) =>
        utilityProcess.fork(entryPath, [], {
          serviceName: 'doujiao-kb-worker'
        }) as unknown as WorkerProcessLike,
      remoteEmbed: options.remoteEmbed,
      crashWindowMs: options.crashWindowMs,
      maxCrashesInWindow: options.maxCrashesInWindow,
      baseBackoffMs: options.baseBackoffMs,
      requestTimeoutMs: options.requestTimeoutMs
    })
  }

  /** Start `kb-worker` and initialize its `KbIndexCoordinator`. */
  public start(initParams: KbWorkerInitParams): Promise<void> {
    return this.core.start(initParams)
  }

  /** Shut down `kb-worker` gracefully. */
  public stop(): Promise<void> {
    return this.core.stop()
  }

  /** Alias for `stop()` to dispose the worker client. */
  public dispose(): Promise<void> {
    return this.core.dispose()
  }

  /** Run hybrid or FTS-only search inside `kb-worker`. */
  public search(params: KbCoordinatorSearchParams): Promise<KbSearchResponse> {
    return this.core.search(params)
  }

  /** Enqueue a relative `.md` file for indexing without blocking ingestion on worker errors. */
  public enqueueFile(relPath: string, priority: KbTaskPriority = 'ingest'): Promise<void> {
    return this.core.enqueueFile(relPath, priority)
  }

  /** Explicitly delete one or more KB-relative document paths from `kb-worker`. */
  public deletePaths(relPaths: string[]): Promise<number> {
    return this.core.deletePaths(relPaths)
  }

  /** Trigger a full index rebuild inside `kb-worker`. */
  public rebuildAll(): Promise<void> {
    return this.core.rebuildAll()
  }

  /** Pause background indexing in `kb-worker`. */
  public pause(): Promise<void> {
    return this.core.pause()
  }

  /** Resume background indexing (resets circuit breaker if tripped). */
  public resume(): Promise<void> {
    return this.core.resume()
  }

  /** Get current indexing progress snapshot from `kb-worker` (or cached status if halted). */
  public getStatus(): Promise<KbIndexProgress> {
    return this.core.getStatus()
  }

  /** Query indexed documents with `ai_status === 'pending'` from `kb-worker`. */
  public listPendingDocuments(limit = 500): Promise<KbDocumentRecord[]> {
    return this.core.listPendingDocuments(limit)
  }

  /** Fetch non-summary chunks by `(docId, ords)` pairs from `kb-worker`. */
  public getAdjacentChunks(pairs: Array<{ docId: number; ords: number[] }>): Promise<KbChunkRecord[]> {
    return this.core.getAdjacentChunks(pairs)
  }

  /** List all indexed documents from `kb-worker`. */
  public listDocuments(): Promise<KbDocumentRecord[]> {
    return this.core.listDocuments()
  }

  /** Fetch documents by paths without full table scan. */
  public getDocumentsByPaths(paths: string[]): Promise<KbDocumentRecord[]> {
    return this.core.getDocumentsByPaths(paths)
  }

  /** Reload embedding model configuration inside `kb-worker`. */
  public reloadModel(params?: KbReloadModelParams): Promise<void> {
    return this.core.reloadModel(params)
  }

  /** Subscribe to worker indexing progress events; returns an unsubscribe callback. */
  public onProgress(listener: (progress: KbIndexProgress) => void): () => void {
    return this.core.onProgress(listener)
  }

  /** Return true when repeated worker crashes tripped the 3-in-5m circuit breaker. */
  public isCircuitBroken(): boolean {
    return this.core.isCircuitBroken()
  }
}
