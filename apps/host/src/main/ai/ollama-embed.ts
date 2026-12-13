import {
  formatEmbeddingQueryForModel,
  RECOMMENDED_OLLAMA_EMBEDDING_MODELS,
  validateOllamaBaseUrl,
  type AiEmbeddingTestResult,
  type OllamaGpuStatus,
  type OllamaModelInfo,
  type OllamaProbeResult
} from '../../shared/ai-service.ts'
import { AiClientError, type AiEmbeddingResult } from './openai-compat.ts'

export const OLLAMA_EMBED_BATCH_SIZE = 16
export const OLLAMA_BATCH_TIMEOUT_MS = 45_000
export const OLLAMA_KEEP_ALIVE = '5m'

const EMBEDDING_MODEL_NAME_RE =
  /(?:embed|bge-|e5-|gte-|m3e|jina-embeddings|nomic-embed|mxbai-embed|snowflake-arctic-embed|all-minilm|paraphrase-multilingual)/i

const RECOMMENDED_ORDER = new Map<string, number>(
  RECOMMENDED_OLLAMA_EMBEDDING_MODELS.map((item, idx) => [item.model.toLowerCase(), idx])
)

function canonicalModelMatchKey(name: string): string {
  const trimmed = name.trim().toLowerCase()
  return trimmed.includes(':') ? trimmed : `${trimmed}:latest`
}

function modelMatchesName(candidate: string, target: string): boolean {
  const a = candidate.trim().toLowerCase()
  const b = target.trim().toLowerCase()
  return a === b || canonicalModelMatchKey(a) === canonicalModelMatchKey(b)
}

function isRecommendedOllamaEmbedding(name: string): number {
  const lower = name.trim().toLowerCase()
  if (RECOMMENDED_ORDER.has(lower)) return RECOMMENDED_ORDER.get(lower)!
  const withoutLatest = lower.endsWith(':latest') ? lower.slice(0, -7) : lower
  if (RECOMMENDED_ORDER.has(withoutLatest)) return RECOMMENDED_ORDER.get(withoutLatest)!
  return 999
}

export function classifyOllamaGpu(sizeBytes: number, sizeVramBytes: number): OllamaGpuStatus['accelerator'] {
  if (!Number.isFinite(sizeVramBytes) || sizeVramBytes < 0) return 'unknown'
  if (sizeVramBytes === 0) return 'cpu'
  if (Number.isFinite(sizeBytes) && sizeBytes > 0 && sizeVramBytes >= sizeBytes * 0.9) {
    return 'gpu'
  }
  return 'hybrid'
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let nextIdx = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const i = nextIdx
      nextIdx += 1
      if (i >= items.length) return
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}

async function fetchRunningPs(
  cleanBase: string,
  fetchFn: typeof fetch,
  timeoutMs = 2000
): Promise<Record<string, OllamaGpuStatus>> {
  const running: Record<string, OllamaGpuStatus> = {}
  try {
    const res = await fetchFn(`${cleanBase}/api/ps`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!res.ok) return running
    const json = (await res.json()) as {
      models?: Array<{ name?: string; model?: string; size?: number; size_vram?: number }>
    }
    if (!Array.isArray(json?.models)) return running
    for (const entry of json.models) {
      const name = typeof entry?.name === 'string' ? entry.name : typeof entry?.model === 'string' ? entry.model : ''
      if (!name) continue
      const sizeBytes = Number(entry.size ?? 0)
      const sizeVramBytes = Number(entry.size_vram ?? 0)
      running[name] = {
        loaded: true,
        sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
        sizeVramBytes: Number.isFinite(sizeVramBytes) ? sizeVramBytes : 0,
        accelerator: classifyOllamaGpu(sizeBytes, sizeVramBytes)
      }
    }
  } catch {
    // /api/ps is best-effort
  }
  return running
}

export function findRunningGpuStatus(
  running: Record<string, OllamaGpuStatus> | undefined,
  model: string
): OllamaGpuStatus | undefined {
  if (!running || !model) return undefined
  if (running[model]) return running[model]
  for (const [name, status] of Object.entries(running)) {
    if (modelMatchesName(name, model)) return status
  }
  return undefined
}

/**
 * Probe local Ollama service (`/api/tags`, `/api/show`, `/api/ps`).
 * Strictly rejects non-loopback URLs before performing any network I/O.
 */
export async function probeOllama(
  baseUrl: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<OllamaProbeResult> {
  let cleanBase: string
  try {
    cleanBase = validateOllamaBaseUrl(baseUrl)
  } catch (err) {
    return {
      online: false,
      baseUrl: String(baseUrl ?? '').trim(),
      models: [],
      error: err instanceof Error ? err.message : 'Ollama 地址无效'
    }
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const timeoutMs = options?.timeoutMs ?? 3000

  let tagsJson: {
    models?: Array<{
      name?: string
      model?: string
      size?: number
      digest?: string
      details?: { parameter_size?: string; quantization_level?: string }
    }>
  }

  try {
    const [tagsRes, running] = await Promise.all([
      fetchFn(`${cleanBase}/api/tags`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs)
      }),
      fetchRunningPs(cleanBase, fetchFn, Math.min(timeoutMs, 2000))
    ])

    if (!tagsRes.ok) {
      return {
        online: false,
        baseUrl: cleanBase,
        models: [],
        error: `Ollama 服务响应异常（HTTP ${tagsRes.status}）`
      }
    }

    tagsJson = (await tagsRes.json()) as typeof tagsJson
    const rawModels = Array.isArray(tagsJson?.models) ? tagsJson.models : []
    const capped = rawModels.slice(0, 20)

    const resolvedTop = await mapConcurrent(capped, 4, async (entry): Promise<OllamaModelInfo | null> => {
      const name = typeof entry?.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : typeof entry?.model === 'string'
          ? entry.model.trim()
          : ''
      if (!name) return null

      let isEmbedding = EMBEDDING_MODEL_NAME_RE.test(name)
      let parameterSize = entry?.details?.parameter_size
      let quantizationLevel = entry?.details?.quantization_level

      try {
        const showRes = await fetchFn(`${cleanBase}/api/show`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
          signal: AbortSignal.timeout(1500)
        })
        if (showRes.ok) {
          const showJson = (await showRes.json()) as {
            capabilities?: unknown
            details?: { parameter_size?: string; quantization_level?: string }
          }
          if (Array.isArray(showJson?.capabilities)) {
            isEmbedding = showJson.capabilities.some((cap) => String(cap).toLowerCase() === 'embedding')
          }
          if (!parameterSize && typeof showJson?.details?.parameter_size === 'string') {
            parameterSize = showJson.details.parameter_size
          }
          if (!quantizationLevel && typeof showJson?.details?.quantization_level === 'string') {
            quantizationLevel = showJson.details.quantization_level
          }
        }
      } catch {
        // Fallback to name heuristic when /api/show fails or times out
      }

      return {
        name,
        sizeBytes: Number.isFinite(Number(entry?.size)) ? Number(entry.size) : 0,
        digest: typeof entry?.digest === 'string' ? entry.digest : '',
        isEmbedding,
        ...(parameterSize ? { parameterSize } : {}),
        ...(quantizationLevel ? { quantizationLevel } : {})
      }
    })

    const remaining = rawModels.slice(20).map((entry): OllamaModelInfo | null => {
      const name = typeof entry?.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : typeof entry?.model === 'string'
          ? entry.model.trim()
          : ''
      if (!name) return null
      return {
        name,
        sizeBytes: Number.isFinite(Number(entry?.size)) ? Number(entry.size) : 0,
        digest: typeof entry?.digest === 'string' ? entry.digest : '',
        isEmbedding: EMBEDDING_MODEL_NAME_RE.test(name),
        ...(entry?.details?.parameter_size ? { parameterSize: entry.details.parameter_size } : {}),
        ...(entry?.details?.quantization_level ? { quantizationLevel: entry.details.quantization_level } : {})
      }
    })

    const models = [...resolvedTop, ...remaining].filter((m): m is OllamaModelInfo => m !== null)
    models.sort((a, b) => {
      const recA = isRecommendedOllamaEmbedding(a.name)
      const recB = isRecommendedOllamaEmbedding(b.name)
      if (recA !== recB) return recA - recB
      if (a.isEmbedding !== b.isEmbedding) return a.isEmbedding ? -1 : 1
      return a.name.localeCompare(b.name)
    })

    return {
      online: true,
      baseUrl: cleanBase,
      models,
      running
    }
  } catch (err) {
    return {
      online: false,
      baseUrl: cleanBase,
      models: [],
      error: err instanceof Error ? err.message : '无法连接本机 Ollama 服务'
    }
  }
}

/** Query `/api/tags` to check whether a model is installed and fetch its digest. */
export async function getOllamaModelDigest(
  baseUrl: string,
  model: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<{ online: boolean; installed: boolean; canonicalName: string; digest: string }> {
  const cleanBase = validateOllamaBaseUrl(baseUrl)
  const targetModel = model.trim()
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const res = await fetchFn(`${cleanBase}/api/tags`, {
    method: 'GET',
    signal: AbortSignal.timeout(options?.timeoutMs ?? 3000)
  })
  if (!res.ok) {
    return { online: false, installed: false, canonicalName: targetModel, digest: '' }
  }
  if (!targetModel) {
    return { online: true, installed: false, canonicalName: '', digest: '' }
  }
  const json = (await res.json()) as { models?: Array<{ name?: string; model?: string; digest?: string }> }
  const list = Array.isArray(json?.models) ? json.models : []
  const match = list.find((m) => {
    const name = typeof m?.name === 'string' ? m.name : typeof m?.model === 'string' ? m.model : ''
    return name ? modelMatchesName(name, targetModel) : false
  })
  if (!match) {
    return { online: true, installed: false, canonicalName: targetModel, digest: '' }
  }
  const canonicalName =
    (typeof match.name === 'string' && match.name.trim()) ||
    (typeof match.model === 'string' && match.model.trim()) ||
    targetModel
  return {
    online: true,
    installed: true,
    canonicalName,
    digest: typeof match.digest === 'string' ? match.digest : ''
  }
}

/** Query `/api/tags` and `/api/ps` for a single Ollama embedding model's install/digest/GPU state. */
export async function getOllamaModelRuntime(
  baseUrl: string,
  model: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<{
  online: boolean
  installed: boolean
  canonicalName: string
  digest: string
  gpu?: OllamaGpuStatus
  error?: string
}> {
  let cleanBase: string
  try {
    cleanBase = validateOllamaBaseUrl(baseUrl)
  } catch (err) {
    return {
      online: false,
      installed: false,
      canonicalName: model.trim(),
      digest: '',
      error: err instanceof Error ? err.message : 'Ollama 地址无效'
    }
  }

  const targetModel = model.trim()
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const timeoutMs = options?.timeoutMs ?? 2500

  try {
    const [digestRes, running] = await Promise.all([
      getOllamaModelDigest(cleanBase, targetModel, { fetchImpl: fetchFn, timeoutMs }),
      fetchRunningPs(cleanBase, fetchFn, Math.min(timeoutMs, 2000))
    ])
    const gpu = targetModel
      ? findRunningGpuStatus(running, digestRes.canonicalName || targetModel)
      : undefined
    return {
      online: digestRes.online,
      installed: digestRes.installed,
      canonicalName: digestRes.canonicalName,
      digest: digestRes.digest,
      ...(gpu ? { gpu } : {}),
      ...(!digestRes.online ? { error: 'Ollama 服务响应异常' } : {})
    }
  } catch (err) {
    return {
      online: false,
      installed: false,
      canonicalName: targetModel,
      digest: '',
      error: err instanceof Error ? err.message : '无法连接本机 Ollama 服务'
    }
  }
}

async function sendOllamaBatch(
  cleanBase: string,
  model: string,
  batch: string[],
  keepAlive: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
  externalSignal?: AbortSignal
): Promise<{ vectors: Float32Array[]; promptTokens: number; responseModel: string }> {
  if (externalSignal?.aborted) {
    throw new AiClientError('timeout', '请求已取消', { retryable: false })
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal

  let res: Response
  try {
    res = await fetchFn(`${cleanBase}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        input: batch,
        truncate: true,
        keep_alive: keepAlive
      }),
      signal
    })
  } catch (err) {
    if (timeoutSignal.aborted && !externalSignal?.aborted) {
      throw new AiClientError('timeout', `本机 Ollama 向量计算超时（${timeoutMs}ms）`, { retryable: true })
    }
    throw new AiClientError('network', err instanceof Error ? err.message : '无法连接本机 Ollama', {
      retryable: true
    })
  }

  // Fallback for very old Ollama versions that do not support /api/embed
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {})
    const v1Timeout = AbortSignal.timeout(timeoutMs)
    const v1Signal = externalSignal ? AbortSignal.any([externalSignal, v1Timeout]) : v1Timeout
    let v1Res: Response
    try {
      v1Res = await fetchFn(`${cleanBase}/v1/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: batch }),
        signal: v1Signal
      })
    } catch (err) {
      if (v1Timeout.aborted && !externalSignal?.aborted) {
        throw new AiClientError('timeout', `本机 Ollama 向量计算超时（${timeoutMs}ms）`, { retryable: true })
      }
      throw new AiClientError('network', err instanceof Error ? err.message : '无法连接本机 Ollama', {
        retryable: true
      })
    }
    if (!v1Res.ok) {
      const msg = await v1Res.text().catch(() => '')
      throw new AiClientError(
        v1Res.status >= 500 ? 'server' : 'bad_request',
        `Ollama Embedding 请求失败（HTTP ${v1Res.status}）${msg ? `: ${msg.slice(0, 120)}` : ''}`,
        { status: v1Res.status, retryable: v1Res.status >= 500 }
      )
    }
    const v1Json = (await v1Res.json()) as {
      model?: string
      data?: Array<{ index?: number; embedding?: number[] }>
      usage?: { prompt_tokens?: number }
    }
    if (!Array.isArray(v1Json?.data) || v1Json.data.length !== batch.length) {
      throw new AiClientError('invalid_response', 'Ollama Embedding 向量数量与输入不匹配', { retryable: false })
    }
    const sorted = [...v1Json.data].sort((a, b) => Number(a.index) - Number(b.index))
    const vectors = sorted.map((item) => {
      if (!Array.isArray(item?.embedding) || item.embedding.length === 0) {
        throw new AiClientError('invalid_response', 'Ollama Embedding 向量格式无效', { retryable: false })
      }
      return Float32Array.from(item.embedding)
    })
    return {
      vectors,
      promptTokens: Number(v1Json?.usage?.prompt_tokens ?? 0) || 0,
      responseModel: typeof v1Json?.model === 'string' ? v1Json.model : model
    }
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new AiClientError(
      res.status >= 500 ? 'server' : 'bad_request',
      `Ollama Embedding 请求失败（HTTP ${res.status}）${errText ? `: ${errText.slice(0, 140)}` : ''}`,
      { status: res.status, retryable: res.status >= 500 }
    )
  }

  const json = (await res.json()) as {
    model?: string
    embeddings?: number[][]
    prompt_eval_count?: number
  }
  if (!Array.isArray(json?.embeddings) || json.embeddings.length !== batch.length) {
    throw new AiClientError('invalid_response', 'Ollama /api/embed 返回向量数量与输入不匹配', {
      retryable: false
    })
  }
  const vectors = json.embeddings.map((vec) => {
    if (!Array.isArray(vec) || vec.length === 0) {
      throw new AiClientError('invalid_response', 'Ollama /api/embed 返回向量格式无效', { retryable: false })
    }
    return Float32Array.from(vec)
  })
  return {
    vectors,
    promptTokens: Number(json?.prompt_eval_count ?? 0) || 0,
    responseModel: typeof json?.model === 'string' ? json.model : model
  }
}

/**
 * Generate embeddings via local Ollama (`/api/embed` with `/v1/embeddings` fallback),
 * splitting large inputs into bounded batches with per-batch timeout and model-specific query prefixes.
 */
export async function createOllamaEmbeddings(
  config: { baseUrl: string; model: string; keepAlive?: string; timeoutMs?: number },
  texts: string[],
  options?: { kind?: 'documents' | 'query'; signal?: AbortSignal; fetchImpl?: typeof fetch }
): Promise<AiEmbeddingResult> {
  const cleanBase = validateOllamaBaseUrl(config.baseUrl)
  const model = typeof config.model === 'string' ? config.model.trim() : ''
  if (!model) {
    throw new AiClientError('bad_request', '请先选择或填写本机 Ollama 向量模型名称', { retryable: false })
  }
  if (!Array.isArray(texts) || texts.length === 0) {
    return {
      vectors: [],
      model,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    }
  }

  const prepared =
    options?.kind === 'query' ? texts.map((t) => formatEmbeddingQueryForModel(model, t)) : [...texts]
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const keepAlive = config.keepAlive ?? OLLAMA_KEEP_ALIVE
  const timeoutMs = config.timeoutMs ?? OLLAMA_BATCH_TIMEOUT_MS

  const vectors: Float32Array[] = []
  let promptTokens = 0
  let responseModel = model

  for (let i = 0; i < prepared.length; i += OLLAMA_EMBED_BATCH_SIZE) {
    const batch = prepared.slice(i, i + OLLAMA_EMBED_BATCH_SIZE)
    const batchRes = await sendOllamaBatch(
      cleanBase,
      model,
      batch,
      keepAlive,
      timeoutMs,
      fetchFn,
      options?.signal
    )
    vectors.push(...batchRes.vectors)
    promptTokens += batchRes.promptTokens
    if (batchRes.responseModel) responseModel = batchRes.responseModel
  }

  return {
    vectors,
    model: responseModel,
    usage: {
      promptTokens,
      completionTokens: 0,
      totalTokens: promptTokens
    }
  }
}

/**
 * Run a live embedding test against local Ollama and inspect `/api/ps` for GPU/VRAM status.
 */
export async function testOllamaEmbedding(
  baseUrl: string,
  model: string,
  options?: { fetchImpl?: typeof fetch }
): Promise<AiEmbeddingTestResult> {
  const start = Date.now()
  try {
    const cleanBase = validateOllamaBaseUrl(baseUrl)
    const fetchFn = options?.fetchImpl ?? globalThis.fetch
    const result = await createOllamaEmbeddings(
      { baseUrl: cleanBase, model, timeoutMs: 30_000 },
      ['豆角知识库向量连接测试'],
      { kind: 'query', fetchImpl: fetchFn }
    )
    const dims = result.vectors[0]?.length ?? 0
    const running = await fetchRunningPs(cleanBase, fetchFn, 2000)
    const gpu = findRunningGpuStatus(running, model) ?? {
      loaded: false,
      sizeBytes: 0,
      sizeVramBytes: 0,
      accelerator: 'unknown' as const
    }
    return {
      ok: true,
      latencyMs: Date.now() - start,
      model: result.model,
      dims,
      gpu
    }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : '本机 Ollama Embedding 测试失败',
      errorKind: err instanceof AiClientError ? err.kind : 'network'
    }
  }
}
