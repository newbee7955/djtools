import { BGE_DIMS, BGE_MODEL_ID, BGE_QUERY_PREFIX } from '../embedding-models.ts'
import { l2Normalize } from './quantize.ts'

const DEFAULT_IDLE_UNLOAD_MS = 5 * 60_000
const DEFAULT_BATCH_SIZE = 32

/** Minimal embedder contract consumed by the KB worker indexing and search pipelines. */
export interface EmbedderLike {
  readonly modelId: string
  readonly dims: number
  /** True when embedding is performed by a remote provider. */
  readonly isRemote?: boolean
  syncDims?(dims: number): void
  embedDocuments(texts: string[]): Promise<Float32Array[]>
  embedQuery(query: string): Promise<Float32Array>
  dispose(): Promise<void>
}

export interface FeatureExtractionOutputLike {
  data: Float32Array | ArrayLike<number>
  dims?: number[]
}

export type FeatureExtractionRunner = ((
  texts: string | string[],
  options?: {
    pooling?: 'none' | 'mean' | 'cls' | 'first_token' | 'eos' | 'last_token'
    normalize?: boolean
  }
) => Promise<FeatureExtractionOutputLike>) & {
  dispose?: () => Promise<void>
}

export type PipelineFactory = (modelsBaseDir: string, modelId: string) => Promise<FeatureExtractionRunner>

export interface LocalBgeEmbedderOptions {
  modelsBaseDir: string
  idleUnloadMs?: number
  batchSize?: number
  pipelineFactory?: PipelineFactory
}

async function defaultPipelineFactory(modelsBaseDir: string, modelId: string): Promise<FeatureExtractionRunner> {
  const { env, pipeline } = await import('@huggingface/transformers')
  env.allowRemoteModels = false
  env.allowLocalModels = true
  env.localModelPath = modelsBaseDir
  env.useBrowserCache = false
  const extractor = await pipeline('feature-extraction', modelId, { dtype: 'q8' })
  return extractor as unknown as FeatureExtractionRunner
}

/**
 * Local quantized `bge-base-zh-v1.5` embedder backed by `@huggingface/transformers`.
 * Lazily loads the ONNX pipeline on first use and automatically unloads after idle timeout.
 */
export class LocalBgeEmbedder implements EmbedderLike {
  readonly modelId = BGE_MODEL_ID
  readonly dims = BGE_DIMS
  readonly isRemote = false

  private readonly modelsBaseDir: string
  private readonly idleUnloadMs: number
  private readonly batchSize: number
  private readonly pipelineFactory: PipelineFactory

  private runner: FeatureExtractionRunner | null = null
  private loadingPromise: Promise<FeatureExtractionRunner> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private inFlight = 0
  private generation = 0

  constructor(options: LocalBgeEmbedderOptions) {
    this.modelsBaseDir = options.modelsBaseDir
    this.idleUnloadMs = options.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE)
    this.pipelineFactory = options.pipelineFactory ?? defaultPipelineFactory
  }

  /** Return true when the underlying inference pipeline is currently loaded in memory. */
  isLoaded(): boolean {
    return this.runner !== null
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleUnload(): void {
    this.clearIdleTimer()
    if (this.idleUnloadMs <= 0 || this.inFlight > 0 || !this.runner) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.inFlight === 0) {
        void this.dispose()
      }
    }, this.idleUnloadMs)
    this.idleTimer.unref?.()
  }

  private async ensureRunner(): Promise<FeatureExtractionRunner> {
    if (this.runner) return this.runner
    if (this.loadingPromise) return this.loadingPromise

    const loadGeneration = this.generation
    const promise = (async () => {
      const loaded = await this.pipelineFactory(this.modelsBaseDir, this.modelId)
      if (this.generation !== loadGeneration) {
        await loaded.dispose?.().catch(() => {})
        throw new Error('Embedder disposed during model load')
      }
      this.runner = loaded
      return loaded
    })().finally(() => {
      if (this.loadingPromise === promise) {
        this.loadingPromise = null
      }
    })

    this.loadingPromise = promise
    return promise
  }

  private extractNormalizedRows(output: FeatureExtractionOutputLike, count: number): Float32Array[] {
    const expectedLen = count * this.dims
    if (!output?.data || output.data.length !== expectedLen) {
      const actual = output?.data?.length ?? 0
      throw new Error(`Embedding 输出维度异常：期望 ${expectedLen}，实际 ${actual}`)
    }

    const rows: Float32Array[] = []
    const isFloat32 = output.data instanceof Float32Array
    for (let i = 0; i < count; i += 1) {
      const start = i * this.dims
      const raw = new Float32Array(this.dims)
      if (isFloat32) {
        raw.set((output.data as Float32Array).subarray(start, start + this.dims))
      } else {
        for (let j = 0; j < this.dims; j += 1) {
          raw[j] = output.data[start + j]
        }
      }
      rows.push(l2Normalize(raw))
    }
    return rows
  }

  /** Embed document chunks without query prefix, returning L2-normalized 768-dim vectors. */
  async embedDocuments(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return []

    const callGeneration = this.generation
    this.inFlight += 1
    this.clearIdleTimer()
    try {
      const runner = await this.ensureRunner()
      const vectors: Float32Array[] = []
      for (let i = 0; i < texts.length; i += this.batchSize) {
        if (this.generation !== callGeneration) {
          throw new Error('Embedder disposed during embedding')
        }
        const batch = texts.slice(i, i + this.batchSize)
        const output = await runner(batch, { pooling: 'cls', normalize: true })
        if (this.generation !== callGeneration) {
          throw new Error('Embedder disposed during embedding')
        }
        vectors.push(...this.extractNormalizedRows(output, batch.length))
      }
      return vectors
    } finally {
      this.inFlight -= 1
      this.scheduleIdleUnload()
    }
  }

  /** Embed a search query with BGE retrieval prefix, returning an L2-normalized 768-dim vector. */
  async embedQuery(query: string): Promise<Float32Array> {
    const callGeneration = this.generation
    this.inFlight += 1
    this.clearIdleTimer()
    try {
      const runner = await this.ensureRunner()
      const prefixed = `${BGE_QUERY_PREFIX}${query}`
      const output = await runner(prefixed, { pooling: 'cls', normalize: true })
      if (this.generation !== callGeneration) {
        throw new Error('Embedder disposed during embedding')
      }
      return this.extractNormalizedRows(output, 1)[0]
    } finally {
      this.inFlight -= 1
      this.scheduleIdleUnload()
    }
  }

  /** Dispose the loaded ONNX pipeline and cancel any pending idle unload timer. */
  async dispose(): Promise<void> {
    this.generation += 1
    this.clearIdleTimer()
    const current = this.runner
    this.runner = null
    this.loadingPromise = null
    if (current?.dispose) {
      await current.dispose()
    }
  }
}
