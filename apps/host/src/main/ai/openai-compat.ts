import { validateAiBaseUrl, type AiTestResult } from '../../shared/ai-service.ts'

export type AiErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'server'
  | 'timeout'
  | 'network'
  | 'bad_request'
  | 'invalid_response'

export class AiClientError extends Error {
  public readonly kind: AiErrorKind
  public readonly status?: number
  public readonly retryable: boolean

  constructor(kind: AiErrorKind, message: string, options?: { status?: number; retryable?: boolean }) {
    super(message)
    this.name = 'AiClientError'
    this.kind = kind
    this.status = options?.status
    this.retryable = options?.retryable ?? (kind === 'rate_limit' || kind === 'server' || kind === 'timeout' || kind === 'network')
  }
}

export interface AiEndpointConfig {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs: number
}

export type AiMessageContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'original' | 'low' | 'auto' } }

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string | AiMessageContentPart[]
}

export interface AiChatRequest {
  messages: AiChatMessage[]
  temperature?: number
  maxTokens?: number
  responseFormat?: 'text' | 'json_object'
}

export interface AiTokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface AiChatResult {
  content: string
  model: string
  usage: AiTokenUsage
}

export interface AiEmbeddingResult {
  vectors: Float32Array[]
  model: string
  usage: AiTokenUsage
}

export interface AiRequestOptions {
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

// Valid 1x1 red PNG for testing multimodal image_url support
const TEST_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function scrubSecret(text: string, secret: string): string {
  if (!secret) return text
  return text.split(secret).join('[REDACTED]')
}

function normalizeMessages(messages: AiChatMessage[]): AiChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new AiClientError('bad_request', '消息列表不能为空', { retryable: false })
  }
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) {
      return msg
    }
    const hasImage = msg.content.some((part) => part.type === 'image_url')
    if (hasImage && msg.role !== 'user') {
      throw new AiClientError('bad_request', '图片内容只能放在 user 消息中', { retryable: false })
    }
    return {
      ...msg,
      content: msg.content.map((part) => {
        if (part.type !== 'image_url') return part
        return {
          type: 'image_url',
          image_url: {
            ...part.image_url,
            detail: part.image_url.detail ?? 'original'
          }
        }
      })
    }
  })
}

function buildChatPayload(config: AiEndpointConfig, request: AiChatRequest, stream: boolean): Record<string, unknown> {
  const messages = normalizeMessages(request.messages)
  const payload: Record<string, unknown> = {
    model: config.model,
    messages,
    stream
  }
  if (stream) {
    payload.stream_options = { include_usage: true }
  }
  if (typeof request.temperature === 'number') payload.temperature = request.temperature
  if (typeof request.maxTokens === 'number') payload.max_tokens = request.maxTokens
  if (request.responseFormat === 'json_object') {
    payload.response_format = { type: 'json_object' }
  }
  return payload
}

function buildHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }
  return headers
}

function parseUsage(raw: unknown): AiTokenUsage {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined
  const promptTokens = Number(obj?.prompt_tokens ?? 0) || 0
  const completionTokens = Number(obj?.completion_tokens ?? 0) || 0
  const totalTokens = Number(obj?.total_tokens ?? promptTokens + completionTokens) || 0
  return { promptTokens, completionTokens, totalTokens }
}

function combineSignals(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void; isTimeout: () => boolean } {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('timeout'))
  }, timeoutMs)

  const onExternalAbort = () => controller.abort(external?.reason)
  if (external) {
    if (external.aborted) {
      clearTimeout(timer)
      controller.abort(external.reason)
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  return {
    signal: controller.signal,
    isTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onExternalAbort)
    }
  }
}

async function mapHttpError(res: Response, apiKey: string): Promise<AiClientError> {
  let detail = `HTTP ${res.status}`
  try {
    const text = await res.text()
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown }; message?: unknown }
      const msg = parsed?.error?.message || parsed?.message
      if (typeof msg === 'string' && msg.trim()) {
        detail = `${detail}: ${msg.trim().slice(0, 300)}`
      }
    } catch {
      if (text.trim()) detail = `${detail}: ${text.trim().slice(0, 300)}`
    }
  } catch {
    // Ignore body read failure
  }
  const safeDetail = scrubSecret(detail, apiKey)
  if (res.status === 401 || res.status === 403) {
    return new AiClientError('auth', `鉴权失败，请检查 API Key（${safeDetail}）`, { status: res.status, retryable: false })
  }
  if (res.status === 429) {
    return new AiClientError('rate_limit', `请求过于频繁或触发限流（${safeDetail}）`, { status: res.status, retryable: true })
  }
  if (res.status >= 500) {
    return new AiClientError('server', `模型服务暂不可用（${safeDetail}）`, { status: res.status, retryable: true })
  }
  return new AiClientError('bad_request', `请求参数被拒绝（${safeDetail}）`, { status: res.status, retryable: false })
}

async function sendRequest(
  config: AiEndpointConfig,
  path: string,
  body: Record<string, unknown>,
  options?: AiRequestOptions
): Promise<Response> {
  const baseUrl = validateAiBaseUrl(config.baseUrl)
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const { signal, cleanup, isTimeout } = combineSignals(config.timeoutMs, options?.signal)
  try {
    const res = await fetchFn(`${baseUrl}${path}`, {
      method: 'POST',
      headers: buildHeaders(config.apiKey),
      body: JSON.stringify(body),
      signal
    })
    if (!res.ok) {
      throw await mapHttpError(res, config.apiKey)
    }
    return res
  } catch (err: unknown) {
    if (err instanceof AiClientError) throw err
    if (isTimeout()) {
      throw new AiClientError('timeout', `请求超时（>${Math.round(config.timeoutMs / 1000)}秒）`, { retryable: true })
    }
    if (options?.signal?.aborted) {
      throw new AiClientError('network', '请求已取消', { retryable: false })
    }
    const rawMsg = err instanceof Error ? err.message : String(err || '网络请求失败')
    const msg = scrubSecret(rawMsg, config.apiKey)
    throw new AiClientError('network', `网络连接失败：${msg}`, { retryable: true })
  } finally {
    cleanup()
  }
}

export async function chatComplete(
  config: AiEndpointConfig,
  request: AiChatRequest,
  options?: AiRequestOptions
): Promise<AiChatResult> {
  const payload = buildChatPayload(config, request, false)
  const res = await sendRequest(config, '/chat/completions', payload, options)
  let json: any
  try {
    json = await res.json()
  } catch {
    throw new AiClientError('invalid_response', '模型返回的 JSON 无法解析', { retryable: false })
  }
  const content = json?.choices?.[0]?.message?.content
  if (typeof content !== 'string') {
    throw new AiClientError('invalid_response', '模型返回缺少消息内容', { retryable: false })
  }
  return {
    content,
    model: typeof json?.model === 'string' ? json.model : config.model,
    usage: parseUsage(json?.usage)
  }
}

export async function chatStream(
  config: AiEndpointConfig,
  request: AiChatRequest,
  onDelta: (delta: string) => void,
  options?: AiRequestOptions
): Promise<AiChatResult> {
  const payload = buildChatPayload(config, request, true)
  const res = await sendRequest(config, '/chat/completions', payload, options)
  if (!res.body) {
    throw new AiClientError('invalid_response', '模型未返回流式响应体', { retryable: false })
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let fullContent = ''
  let model = config.model
  let usage: AiTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }

  const processLine = (rawLine: string) => {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') return
    let chunk: any
    try {
      chunk = JSON.parse(data)
    } catch {
      throw new AiClientError('invalid_response', '流式响应包含非法 JSON', { retryable: false })
    }
    if (typeof chunk?.model === 'string') model = chunk.model
    if (chunk?.usage) usage = parseUsage(chunk.usage)
    const delta = chunk?.choices?.[0]?.delta?.content
    if (typeof delta === 'string' && delta.length > 0) {
      fullContent += delta
      onDelta(delta)
    }
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const rawLine of lines) {
        processLine(rawLine)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) {
      processLine(buffer)
    }
  } finally {
    reader.releaseLock()
  }

  return { content: fullContent, model, usage }
}

export async function createEmbeddings(
  config: AiEndpointConfig,
  texts: string[],
  options?: AiRequestOptions
): Promise<AiEmbeddingResult> {
  if (!Array.isArray(texts) || texts.length === 0) {
    return { vectors: [], model: config.model, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  }
  const res = await sendRequest(
    config,
    '/embeddings',
    {
      model: config.model,
      input: texts
    },
    options
  )
  let json: any
  try {
    json = await res.json()
  } catch {
    throw new AiClientError('invalid_response', 'Embedding 响应无法解析', { retryable: false })
  }
  if (!Array.isArray(json?.data) || json.data.length !== texts.length) {
    throw new AiClientError('invalid_response', 'Embedding 向量数量与输入不匹配', { retryable: false })
  }
  const sorted = [...json.data].sort((a, b) => Number(a.index) - Number(b.index))
  const vectors = sorted.map((item) => {
    if (!Array.isArray(item?.embedding) || item.embedding.length === 0) {
      throw new AiClientError('invalid_response', 'Embedding 向量格式无效', { retryable: false })
    }
    return Float32Array.from(item.embedding)
  })
  return {
    vectors,
    model: typeof json?.model === 'string' ? json.model : config.model,
    usage: parseUsage(json?.usage)
  }
}

export async function testChatConnection(
  config: AiEndpointConfig,
  options?: AiRequestOptions
): Promise<AiTestResult> {
  const start = Date.now()
  try {
    const res = await chatComplete(
      config,
      {
        messages: [{ role: 'user', content: '请只回复 OK' }],
        maxTokens: 16,
        temperature: 0
      },
      options
    )
    return {
      ok: true,
      latencyMs: Date.now() - start,
      model: res.model,
      replyPreview: res.content.trim().slice(0, 60)
    }
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : '连接测试失败'
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: scrubSecret(rawMsg, config.apiKey) || '连接测试失败',
      errorKind: err instanceof AiClientError ? err.kind : 'network'
    }
  }
}

export async function testVisionConnection(
  config: AiEndpointConfig,
  options?: AiRequestOptions
): Promise<AiTestResult> {
  const start = Date.now()
  try {
    const res = await chatComplete(
      config,
      {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '这是一张纯色测试图片，请用一句话说出它的颜色。' },
              {
                type: 'image_url',
                image_url: {
                  url: TEST_PNG_DATA_URL,
                  detail: 'original'
                }
              }
            ]
          }
        ],
        maxTokens: 32,
        temperature: 0
      },
      options
    )
    return {
      ok: true,
      latencyMs: Date.now() - start,
      model: res.model,
      replyPreview: res.content.trim().slice(0, 80)
    }
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : '图片输入测试失败'
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: scrubSecret(rawMsg, config.apiKey) || '图片输入测试失败',
      errorKind: err instanceof AiClientError ? err.kind : 'network'
    }
  }
}
