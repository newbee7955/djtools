import { randomUUID } from 'node:crypto'
import { isValidLocalEmbeddingModelId } from '../../../shared/ai-service.ts'
import { BGE_DIMS, BGE_MODEL_ID, EmbeddingModelManager } from '../embedding-models.ts'
import type {
  KbEmbeddingMode,
  KbHostEmbedReply,
  KbHostEmbedRequest,
  KbReloadModelParams,
  KbWorkerInitParams,
  KbWorkerProgressEvent,
  KbWorkerRpcRequest,
  KbWorkerRpcResponse
} from '../worker-client-core.ts'
import { LocalOnnxEmbedder, type EmbedderLike } from './embedder.ts'
import { l2Normalize } from './quantize.ts'
import type { KbSearchFilters } from './search.ts'
import { KbIndexCoordinator, type KbTaskPriority } from './watcher.ts'

export interface WorkerPortLike {
  postMessage(message: unknown): void
  on(event: 'message', listener: (messageEvent: { data: unknown }) => void): unknown
}

interface PendingHostEmbed {
  resolve: (vectors: Float32Array[]) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const HOST_EMBED_TIMEOUT_MS = 60_000

/**
 * Embedder proxy inside `kb-worker` that delegates remote embedding calls over `parentPort`
 * so the worker process itself never opens direct network connections.
 */
class HostBridgedEmbedder implements EmbedderLike {
  public readonly modelId: string
  public readonly isRemote: boolean
  public readonly isCloud: boolean
  public dims: number

  private readonly port: WorkerPortLike
  private readonly batchSize: number
  private readonly pending = new Map<string, PendingHostEmbed>()
  private disposed = false

  constructor(
    port: WorkerPortLike,
    modelId: string,
    dims: number,
    options?: { isCloud?: boolean; batchSize?: number }
  ) {
    this.port = port
    this.modelId = modelId
    this.dims = dims
    this.isCloud = options?.isCloud ?? true
    this.isRemote = this.isCloud
    this.batchSize = Math.max(1, options?.batchSize ?? (this.isCloud ? 32 : 16))
  }

  public syncDims(dims: number): void {
    if (dims > 0 && this.dims <= 0) {
      this.dims = dims
    }
  }

  public handleReply(reply: KbHostEmbedReply): void {
    const entry = this.pending.get(reply.reqId)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pending.delete(reply.reqId)

    if (reply.error) {
      entry.reject(new Error(reply.error))
      return
    }
    if (!Array.isArray(reply.vectors)) {
      entry.reject(new Error('Host embed reply missing vectors'))
      return
    }

    const normalized = reply.vectors.map((vec) => {
      const f32 = vec instanceof Float32Array ? new Float32Array(vec) : Float32Array.from(vec)
      return l2Normalize(f32)
    })
    if (normalized.length > 0) {
      const vecDims = normalized[0].length
      if (vecDims <= 0) {
        entry.reject(new Error('Host embed returned empty vector'))
        return
      }
      for (let i = 1; i < normalized.length; i += 1) {
        if (normalized[i].length !== vecDims) {
          entry.reject(new Error(`Host embed dimension mismatch: ${normalized[i].length} vs ${vecDims}`))
          return
        }
      }
      if (this.dims <= 0 || this.dims !== vecDims) {
        this.dims = vecDims
      }
    }
    entry.resolve(normalized)
  }

  public async embedDocuments(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return []
    if (texts.length <= this.batchSize) {
      return this.request('documents', texts)
    }
    const vectors: Float32Array[] = []
    for (let i = 0; i < texts.length; i += this.batchSize) {
      if (this.disposed) {
        throw new Error('HostBridgedEmbedder is disposed')
      }
      const slice = texts.slice(i, i + this.batchSize)
      const batchVectors = await this.request('documents', slice)
      vectors.push(...batchVectors)
    }
    return vectors
  }

  public async embedQuery(query: string): Promise<Float32Array> {
    const vectors = await this.request('query', [query])
    if (!vectors[0]) {
      throw new Error('Host embed returned empty query vector')
    }
    return vectors[0]
  }

  public async dispose(): Promise<void> {
    this.disposed = true
    for (const [reqId, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      this.pending.delete(reqId)
      entry.reject(new Error('HostBridgedEmbedder disposed'))
    }
  }

  private request(kind: 'documents' | 'query', texts: string[]): Promise<Float32Array[]> {
    if (this.disposed) {
      return Promise.reject(new Error('HostBridgedEmbedder is disposed'))
    }
    const reqId = randomUUID()
    return new Promise<Float32Array[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        reject(new Error(`Host embed request "${kind}" timed out after ${HOST_EMBED_TIMEOUT_MS}ms`))
      }, HOST_EMBED_TIMEOUT_MS)
      timer.unref?.()

      this.pending.set(reqId, { resolve, reject, timer })
      try {
        this.port.postMessage({
          event: 'host-embed',
          reqId,
          kind,
          texts
        } satisfies KbHostEmbedRequest)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(reqId)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }
}

/**
 * Runtime controller attached to Electron's `process.parentPort` (or a mock port in tests).
 */
export class KbWorkerRuntime {
  private readonly port: WorkerPortLike
  private coordinator: KbIndexCoordinator | null = null
  private embedder: EmbedderLike | null = null
  private bridgedEmbedder: HostBridgedEmbedder | null = null
  private lastInitParams: KbWorkerInitParams | null = null
  private unsubscribeProgress: (() => void) | null = null

  constructor(port: WorkerPortLike) {
    this.port = port
    this.port.on('message', (event) => {
      this.onMessage(event?.data)
    })
  }

  private onMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return

    const maybeReply = raw as Partial<KbHostEmbedReply>
    if (maybeReply.event === 'host-embed-reply' && typeof maybeReply.reqId === 'string') {
      this.bridgedEmbedder?.handleReply(maybeReply as KbHostEmbedReply)
      return
    }

    const req = raw as Partial<KbWorkerRpcRequest>
    if (typeof req.id === 'string' && typeof req.method === 'string') {
      void this.dispatchRpc(req as KbWorkerRpcRequest)
    }
  }

  private async dispatchRpc(req: KbWorkerRpcRequest): Promise<void> {
    try {
      const result = await this.handleMethod(req.method, req.params)
      this.port.postMessage({
        id: req.id,
        ok: true,
        result
      } satisfies KbWorkerRpcResponse)
    } catch (err) {
      this.port.postMessage({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      } satisfies KbWorkerRpcResponse)
    }
  }

  private async resolveEmbedder(params: {
    modelsBaseDir?: string
    embeddingMode?: KbEmbeddingMode
    embeddingModel?: string
    dims?: number
  }): Promise<EmbedderLike | null> {
    const mode = params.embeddingMode ?? (params.modelsBaseDir ? 'local' : 'none')

    if (mode === 'none') {
      return null
    }

    if (mode === 'ollama') {
      const bridge = new HostBridgedEmbedder(
        this.port,
        params.embeddingModel ?? 'ollama',
        params.dims ?? 0,
        { isCloud: false, batchSize: 16 }
      )
      this.bridgedEmbedder = bridge
      return bridge
    }

    if (mode === 'remote') {
      const bridge = new HostBridgedEmbedder(
        this.port,
        params.embeddingModel ?? 'remote',
        params.dims ?? 0,
        { isCloud: true, batchSize: 32 }
      )
      this.bridgedEmbedder = bridge
      return bridge
    }

    // Local mode: strictly check disk files only (never download inside kb-worker)
    if (!params.modelsBaseDir) {
      return null
    }
    const localModelId = isValidLocalEmbeddingModelId(params.embeddingModel)
      ? params.embeddingModel
      : BGE_MODEL_ID
    const manager = new EmbeddingModelManager(params.modelsBaseDir, { modelId: localModelId })
    const ready = await manager.isReady()
    if (!ready) {
      return null
    }
    return new LocalOnnxEmbedder({
      modelsBaseDir: params.modelsBaseDir,
      modelId: localModelId
    })
  }

  private async disposeEmbedder(): Promise<void> {
    this.bridgedEmbedder = null
    if (this.embedder) {
      const current = this.embedder
      this.embedder = null
      await current.dispose().catch(() => {})
    }
  }

  private async handleMethod(method: KbWorkerRpcRequest['method'], rawParams: unknown): Promise<unknown> {
    switch (method) {
      case 'init': {
        const params = (rawParams ?? {}) as KbWorkerInitParams
        if (!params.rootDir || typeof params.rootDir !== 'string') {
          throw new Error('kb-worker init requires rootDir')
        }

        if (this.coordinator) {
          this.unsubscribeProgress?.()
          this.unsubscribeProgress = null
          await this.coordinator.stop()
          this.coordinator = null
        }
        await this.disposeEmbedder()

        this.lastInitParams = { ...params }
        this.embedder = await this.resolveEmbedder(params)

        const coordinator = new KbIndexCoordinator({
          rootDir: params.rootDir,
          dbPath: params.dbPath,
          kbId: params.kbId,
          embedder: this.embedder,
          debounceMs: params.debounceMs,
          embeddingModel: params.embeddingModel ?? this.embedder?.modelId ?? BGE_MODEL_ID,
          dims: params.dims ?? this.embedder?.dims ?? BGE_DIMS
        })

        this.unsubscribeProgress = coordinator.onProgress((payload) => {
          this.port.postMessage({
            event: 'progress',
            payload
          } satisfies KbWorkerProgressEvent)
        })

        this.coordinator = coordinator
        await coordinator.start({ backgroundScan: true })
        return coordinator.getStatus()
      }

      case 'search': {
        const coordinator = this.requireCoordinator()
        const params = (rawParams ?? {}) as {
          query: string
          filters?: KbSearchFilters
          limit?: number
        }
        return coordinator.search({
          query: String(params.query ?? ''),
          filters: params.filters,
          limit: params.limit
        })
      }

      case 'enqueue': {
        const coordinator = this.requireCoordinator()
        const params = (rawParams ?? {}) as { relPath: string; priority?: KbTaskPriority; wait?: boolean }
        if (!params.relPath || typeof params.relPath !== 'string') {
          throw new Error('kb-worker enqueue requires relPath')
        }
        await coordinator.enqueue(params.relPath, params.priority ?? 'ingest', { wait: params.wait !== false })
        return { ok: true }
      }

      case 'delete-paths': {
        const coordinator = this.requireCoordinator()
        const params = (rawParams ?? {}) as { relPaths?: unknown }
        if (!Array.isArray(params.relPaths)) {
          throw new Error('kb-worker delete-paths requires relPaths array')
        }
        const relPaths = params.relPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        const deleted = coordinator.deletePaths(relPaths)
        return { ok: true, deleted }
      }

      case 'rebuild': {
        const coordinator = this.requireCoordinator()
        await coordinator.rebuildAll()
        return { ok: true }
      }

      case 'pause': {
        const coordinator = this.requireCoordinator()
        coordinator.pause()
        return coordinator.getStatus()
      }

      case 'resume': {
        const coordinator = this.requireCoordinator()
        coordinator.resume()
        return coordinator.getStatus()
      }

      case 'status': {
        if (!this.coordinator) {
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
        return this.coordinator.getStatus()
      }

      case 'list-pending': {
        const coordinator = this.requireCoordinator()
        const params = (rawParams ?? {}) as { limit?: number }
        return coordinator.listPendingDocuments(params.limit)
      }

      case 'get-adjacent-chunks': {
        const coordinator = this.requireCoordinator()
        const params = (rawParams ?? {}) as { pairs?: unknown }
        if (!Array.isArray(params.pairs)) {
          throw new Error('kb-worker get-adjacent-chunks requires pairs array')
        }
        const validPairs: Array<{ docId: number; ords: number[] }> = []
        for (const item of params.pairs) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new Error('kb-worker get-adjacent-chunks pair must be an object')
          }
          const pair = item as { docId?: unknown; ords?: unknown }
          if (typeof pair.docId !== 'number' || !Number.isInteger(pair.docId) || pair.docId <= 0) {
            throw new Error('kb-worker get-adjacent-chunks pair requires positive integer docId')
          }
          if (
            !Array.isArray(pair.ords) ||
            !pair.ords.every((o) => typeof o === 'number' && Number.isInteger(o) && o >= 0)
          ) {
            throw new Error('kb-worker get-adjacent-chunks pair requires non-negative integer ords array')
          }
          validPairs.push({ docId: pair.docId, ords: pair.ords })
        }
        return coordinator.getChunksByDocOrds(validPairs, { excludeSummary: true })
      }

      case 'list-docs': {
        const coordinator = this.requireCoordinator()
        return coordinator.listDocuments()
      }

      case 'get-docs-by-paths': {
        const coordinator = this.requireCoordinator()
        const params = (rawParams ?? {}) as { paths?: unknown }
        const paths = Array.isArray(params.paths)
          ? params.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).slice(0, 100)
          : []
        return coordinator.getDocumentsByPaths(paths)
      }

      case 'reload-model': {
        const coordinator = this.requireCoordinator()
        const params = (rawParams ?? {}) as KbReloadModelParams
        const nextMode = params.embeddingMode ?? this.lastInitParams?.embeddingMode
        const nextModel = params.embeddingModel ?? this.lastInitParams?.embeddingModel
        const sameTarget =
          nextMode === this.lastInitParams?.embeddingMode && nextModel === this.lastInitParams?.embeddingModel
        const merged = {
          modelsBaseDir: params.modelsBaseDir ?? this.lastInitParams?.modelsBaseDir,
          embeddingMode: nextMode,
          embeddingModel: nextModel,
          dims: params.dims !== undefined ? params.dims : sameTarget ? this.lastInitParams?.dims : undefined
        }
        if (this.lastInitParams) {
          this.lastInitParams = { ...this.lastInitParams, ...merged }
        }
        const prevEmbedder = this.embedder
        const prevBridged = this.bridgedEmbedder
        const nextEmbedder = await this.resolveEmbedder(merged)
        this.embedder = nextEmbedder
        await coordinator.setEmbedder(nextEmbedder)
        if (prevBridged && prevBridged !== this.bridgedEmbedder) {
          prevBridged.dispose()
        }
        if (prevEmbedder && prevEmbedder !== nextEmbedder) {
          await prevEmbedder.dispose().catch(() => {})
        }
        return coordinator.getStatus()
      }

      case 'shutdown': {
        this.unsubscribeProgress?.()
        this.unsubscribeProgress = null
        if (this.coordinator) {
          await this.coordinator.stop()
          this.coordinator = null
        }
        await this.disposeEmbedder()
        return { ok: true }
      }

      default:
        throw new Error(`Unsupported kb-worker method: ${String(method)}`)
    }
  }

  private requireCoordinator(): KbIndexCoordinator {
    if (!this.coordinator) {
      throw new Error('kb-worker is not initialized')
    }
    return this.coordinator
  }
}

// Attach automatically when running inside an Electron utilityProcess
const parentPort = (process as NodeJS.Process & { parentPort?: WorkerPortLike }).parentPort
if (parentPort) {
  new KbWorkerRuntime(parentPort)
}
