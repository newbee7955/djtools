import { cpus } from 'node:os'
import type { LocalEmbeddingModelId } from '../../../shared/ai-service.ts'
import {
  BGE_MODEL_ID,
  getLocalEmbeddingModelSpec,
  type LocalEmbeddingModelSpec
} from '../embedding-models.ts'
import { l2Normalize } from './quantize.ts'
import { truncateToTokenBudget } from '../tokens.ts'

/** Minimal embedder contract consumed by the KB worker indexing and search pipelines. */
export interface EmbedderLike {
  readonly modelId: string
  readonly dims: number
  /** True when embedding is performed by a remote provider. */
  readonly isRemote?: boolean
  /** True when embedding sends data to an external cloud endpoint (private entries skipped). */
  readonly isCloud?: boolean
  syncDims?(dims: number): void
  embedDocuments(texts: string[]): Promise<Float32Array[]>
  embedQuery(query: string): Promise<Float32Array>
  dispose(): Promise<void>
}

export interface FeatureExtractionOutputLike {
  data: Float32Array | ArrayLike<number>
  dims?: number[]
}

export interface TokenizerLike {
  padding_side?: string
}

export type CallableTokenizerLike = ((text: string) => {
  input_ids?: { data?: ArrayLike<number | bigint> }
}) &
  TokenizerLike

export type FeatureExtractionRunner = ((
  texts: string | string[],
  options?: {
    pooling?: 'none' | 'mean' | 'cls' | 'first_token' | 'eos' | 'last_token'
    normalize?: boolean
  }
) => Promise<FeatureExtractionOutputLike>) & {
  tokenizer?: CallableTokenizerLike | TokenizerLike
  dispose?: () => Promise<void>
}

export type PipelineFactory = (
  modelsBaseDir: string,
  modelId: string,
  spec?: LocalEmbeddingModelSpec
) => Promise<FeatureExtractionRunner>

export interface LocalOnnxEmbedderOptions {
  modelsBaseDir: string
  modelId?: LocalEmbeddingModelId
  idleUnloadMs?: number
  batchSize?: number
  pipelineFactory?: PipelineFactory
}

export type LocalBgeEmbedderOptions = LocalOnnxEmbedderOptions

async function defaultPipelineFactory(
  modelsBaseDir: string,
  modelId: string,
  spec?: LocalEmbeddingModelSpec
): Promise<FeatureExtractionRunner> {
  const { env, pipeline } = await import('@huggingface/transformers')
  env.allowRemoteModels = false
  env.allowLocalModels = true
  env.localModelPath = modelsBaseDir
  env.useBrowserCache = false

  const resolvedSpec = spec ?? getLocalEmbeddingModelSpec(modelId)
  const sessionOptions = resolvedSpec.limitCpuThreads
    ? { intraOpNumThreads: Math.max(1, Math.min(4, Math.floor(cpus().length / 2))) }
    : undefined

  const extractor = await pipeline('feature-extraction', modelId, {
    dtype: 'q8',
    ...(sessionOptions ? { session_options: sessionOptions } : {})
  })
  return extractor as unknown as FeatureExtractionRunner
}

/**
 * Local quantized ONNX embedder backed by `@huggingface/transformers`.
 * Supports multiple built-in models (`bge-base-zh-v1.5`, `bge-m3`, `qwen3-embedding-0.6b`),
 * automatically configures pooling/padding/EOS/query-prefix, and unloads after idle timeout.
 */
export class LocalOnnxEmbedder implements EmbedderLike {
  readonly modelId: LocalEmbeddingModelId
  readonly dims: number
  readonly isRemote = false
  readonly isCloud = false

  private readonly spec: LocalEmbeddingModelSpec
  private readonly modelsBaseDir: string
  private readonly idleUnloadMs: number
  private readonly batchSize: number
  private readonly pipelineFactory: PipelineFactory

  private runner: FeatureExtractionRunner | null = null
  private deferredDisposeRunners: FeatureExtractionRunner[] = []
  private needsManualEos = false
  private loadingPromise: Promise<FeatureExtractionRunner> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private inFlight = 0
  private generation = 0

  constructor(options: LocalOnnxEmbedderOptions) {
    this.spec = getLocalEmbeddingModelSpec(options.modelId ?? BGE_MODEL_ID)
    this.modelId = this.spec.id
    this.dims = this.spec.dims
    this.modelsBaseDir = options.modelsBaseDir
    this.idleUnloadMs = options.idleUnloadMs ?? this.spec.idleUnloadMs
    this.batchSize = Math.max(1, options.batchSize ?? this.spec.batchSize)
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

  private async flushDeferredDisposals(): Promise<void> {
    if (this.inFlight > 0 || this.deferredDisposeRunners.length === 0) return
    const pending = this.deferredDisposeRunners.splice(0, this.deferredDisposeRunners.length)
    for (const runner of pending) {
      await runner.dispose?.().catch(() => {})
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

  private configureLoadedRunner(loaded: FeatureExtractionRunner): void {
    if (this.spec.paddingSide === 'left' && loaded.tokenizer) {
      loaded.tokenizer.padding_side = 'left'
    }

    this.needsManualEos = false
    if (
      this.spec.ensureEosTokenId !== undefined &&
      this.spec.ensureEosToken &&
      typeof loaded.tokenizer === 'function'
    ) {
      try {
        const probe = loaded.tokenizer('test')
        const data = probe?.input_ids?.data
        const len = data?.length ?? 0
        const lastId = len > 0 ? Number(data![len - 1]) : NaN
        if (lastId !== this.spec.ensureEosTokenId) {
          this.needsManualEos = true
        }
      } catch {
        this.needsManualEos = true
      }
    }
  }

  private prepareText(text: string, isQuery = false): string {
    const budget = isQuery
      ? Math.max(64, this.spec.maxInputTokens - 48)
      : this.spec.maxInputTokens
    const truncated = truncateToTokenBudget(text, budget)
    const content = isQuery && this.spec.queryPrefix ? `${this.spec.queryPrefix}${truncated}` : truncated
    if (this.needsManualEos && this.spec.ensureEosToken && !content.endsWith(this.spec.ensureEosToken)) {
      return `${content}${this.spec.ensureEosToken}`
    }
    return content
  }

  private async ensureRunner(): Promise<FeatureExtractionRunner> {
    if (this.runner) return this.runner
    if (this.loadingPromise) return this.loadingPromise

    const loadGeneration = this.generation
    const promise = (async () => {
      const loaded = await this.pipelineFactory(this.modelsBaseDir, this.modelId, this.spec)
      if (this.generation !== loadGeneration) {
        await loaded.dispose?.().catch(() => {})
        throw new Error('Embedder disposed during model load')
      }
      this.configureLoadedRunner(loaded)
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

  /** Embed document chunks without query prefix, returning L2-normalized vectors. */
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
        const batch = texts.slice(i, i + this.batchSize).map((t) => this.prepareText(t))
        const output = await runner(batch, { pooling: this.spec.pooling, normalize: true })
        if (this.generation !== callGeneration) {
          throw new Error('Embedder disposed during embedding')
        }
        vectors.push(...this.extractNormalizedRows(output, batch.length))
        if (i + this.batchSize < texts.length) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
        }
      }
      return vectors
    } finally {
      this.inFlight -= 1
      await this.flushDeferredDisposals()
      this.scheduleIdleUnload()
    }
  }

  /** Embed a search query with model-specific retrieval prefix, returning an L2-normalized vector. */
  async embedQuery(query: string): Promise<Float32Array> {
    const callGeneration = this.generation
    this.inFlight += 1
    this.clearIdleTimer()
    try {
      const runner = await this.ensureRunner()
      const prepared = this.prepareText(query, true)
      const output = await runner(prepared, { pooling: this.spec.pooling, normalize: true })
      if (this.generation !== callGeneration) {
        throw new Error('Embedder disposed during embedding')
      }
      return this.extractNormalizedRows(output, 1)[0]
    } finally {
      this.inFlight -= 1
      await this.flushDeferredDisposals()
      this.scheduleIdleUnload()
    }
  }

  /** Dispose the loaded ONNX pipeline (deferring native session release if inference is in flight). */
  async dispose(): Promise<void> {
    this.generation += 1
    this.clearIdleTimer()
    const current = this.runner
    this.runner = null
    this.needsManualEos = false
    this.loadingPromise = null
    if (current?.dispose) {
      if (this.inFlight > 0) {
        this.deferredDisposeRunners.push(current)
      } else {
        await current.dispose()
      }
    }
  }
}

/** Backward-compatible alias defaulting to `bge-base-zh-v1.5`. */
export class LocalBgeEmbedder extends LocalOnnxEmbedder {
  constructor(options: LocalBgeEmbedderOptions) {
    super({ modelId: BGE_MODEL_ID, ...options })
  }
}
