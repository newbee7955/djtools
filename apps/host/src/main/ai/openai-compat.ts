import { validateAiBaseUrl, type AiEmbeddingTestResult, type AiTestResult } from '../../shared/ai-service.ts'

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
  /** 预设标识（如 opencode-go），用于按 provider 注入额外请求头 */
  presetId?: string
  /** 稳定会话 ID（opencode-go 要求每个会话一个稳定值） */
  sessionId?: string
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
  reasoning?: string
  model: string
  usage: AiTokenUsage
}

export interface AiChatStreamOptions extends AiRequestOptions {
  onReasoning?: (delta: string) => void
}

export interface AiToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface AiToolCall {
  id: string
  name: string
  argumentsJson: string
}

export type AiToolChatMessage =
  | {
      role: 'system' | 'user'
      content: string | AiMessageContentPart[]
    }
  | {
      role: 'assistant'
      content: string | null
      reasoning_content?: string
      tool_calls?: Array<{
        id: string
        type: 'function'
        function: {
          name: string
          arguments: string
        }
      }>
    }
  | {
      role: 'tool'
      tool_call_id: string
      content: string
    }

export interface AiToolChatRequest {
  messages: AiToolChatMessage[]
  tools?: AiToolDefinition[]
  toolChoice?: 'auto' | 'none'
  temperature?: number
  maxTokens?: number
}

export type AiToolStreamEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'tool-call'; call: AiToolCall }
  | { type: 'usage'; usage: AiTokenUsage }
  | { type: 'finish'; finishReason: 'stop' | 'tool_calls' | 'length' | 'unknown' }

export interface AiToolChatStreamOptions extends AiRequestOptions {
  retryDelaysMs?: number[]
}

export interface AiToolChatResult {
  content: string
  reasoning?: string
  toolCalls: AiToolCall[]
  finishReason: 'stop' | 'tool_calls' | 'length' | 'unknown'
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

const DATA_IMAGE_BASE64_RE = /^data:image\/[^;\s]+;base64,\S/i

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
    const hasImage = msg.content.some((part) => part?.type === 'image_url')
    if (hasImage && msg.role !== 'user') {
      throw new AiClientError('bad_request', '图片内容只能放在 user 消息中', { retryable: false })
    }
    return {
      ...msg,
      content: msg.content.map((part) => {
        if (part?.type !== 'image_url') return part
        const imageUrl = part.image_url
        if (
          !imageUrl ||
          typeof imageUrl !== 'object' ||
          typeof imageUrl.url !== 'string' ||
          !DATA_IMAGE_BASE64_RE.test(imageUrl.url)
        ) {
          throw new AiClientError('bad_request', '图片 URL 仅支持 data:image/<type>;base64,... 格式', { retryable: false })
        }
        return {
          type: 'image_url',
          image_url: {
            ...imageUrl,
            detail: imageUrl.detail ?? 'original'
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

function isOpenCodeGo(config: AiEndpointConfig): boolean {
  if (config.presetId === 'opencode-go') return true
  try {
    return new URL(config.baseUrl).hostname === 'opencode.ai'
  } catch {
    return false
  }
}

function buildHeaders(config: AiEndpointConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': `DJTools/${process.env.npm_package_version ?? '1.6.1'}`
  }
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`
  }
  if (isOpenCodeGo(config)) {
    // OpenCode Go 要求稳定的会话 ID，缺失会被网关直接拒绝
    headers['x-opencode-session'] = config.sessionId || 'djtools-video-analyzer'
  }
  return headers
}

export interface DiscoveredModel {
  id: string
  name: string
  vision: boolean
  contextLimit?: number
}

/**
 * 拉取 OpenAI 兼容服务的模型清单并归一化。
 * OpenCode Go 的目录混有多种协议，只有声明 chat-completions 的模型可用本客户端调用。
 */
export async function listRemoteModels(
  config: AiEndpointConfig,
  options?: AiRequestOptions
): Promise<DiscoveredModel[]> {
  const baseUrl = validateAiBaseUrl(config.baseUrl)
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const { signal, cleanup, isTimeout } = combineSignals(Math.min(config.timeoutMs, 30000), options?.signal)
  try {
    const res = await fetchFn(`${baseUrl}/models`, { method: 'GET', headers: buildHeaders(config), signal })
    if (!res.ok) throw await mapHttpError(res, config.apiKey, signal)
    const json = await readJsonBody(res, signal, '模型列表无法解析')
    const items: any[] = Array.isArray(json?.data) ? json.data : []
    const models: DiscoveredModel[] = []
    for (const item of items) {
      if (!item || typeof item.id !== 'string' || !item.id) continue
      const api = item.api
      if (api && typeof api === 'object' && !Array.isArray(api) && !api['chat-completions']) continue
      const modalities = item?.modalities?.input
      const vision =
        (Array.isArray(modalities) &&
          modalities.some((m: unknown) => typeof m === 'string' && (m === 'image' || m.startsWith('image/')))) ||
        item?.capabilities?.vision === true
      const contextLimit = Number(item?.limit?.context ?? item?.limit?.input) || undefined
      models.push({
        id: item.id,
        name: typeof item.name === 'string' && item.name ? item.name : item.id,
        vision,
        contextLimit
      })
    }
    return models
  } catch (err: unknown) {
    throw mapTransportError(err, config, isTimeout, options?.signal)
  } finally {
    cleanup()
  }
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

async function mapHttpError(res: Response, apiKey: string, signal: AbortSignal): Promise<AiClientError> {
  let detail = `HTTP ${res.status}`
  try {
    const text = await readResponseText(res, signal)
    let snippet = ''
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown }; message?: unknown }
      const msg = parsed?.error?.message || parsed?.message
      if (typeof msg === 'string' && msg.trim()) {
        snippet = scrubSecret(msg.trim(), apiKey).slice(0, 300)
      }
    } catch {
      // Fall back to raw response text below
    }
    if (!snippet && text.trim()) {
      snippet = scrubSecret(text.trim(), apiKey).slice(0, 300)
    }
    if (snippet) {
      detail = `${detail}: ${snippet}`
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

function mapTransportError(
  err: unknown,
  config: AiEndpointConfig,
  isTimeout: () => boolean,
  externalSignal?: AbortSignal
): AiClientError {
  if (err instanceof AiClientError) return err
  if (isTimeout()) {
    return new AiClientError('timeout', `请求超时（>${Math.round(config.timeoutMs / 1000)}秒）`, { retryable: true })
  }
  if (externalSignal?.aborted) {
    return new AiClientError('network', '请求已取消', { retryable: false })
  }
  const rawMsg = err instanceof Error ? err.message : String(err || '网络请求失败')
  const msg = scrubSecret(rawMsg, config.apiKey)
  return new AiClientError('network', `网络连接失败：${msg}`, { retryable: true })
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason ?? new Error('aborted')
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason ?? new Error('aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

async function readResponseText(res: Response, signal: AbortSignal): Promise<string> {
  if (!res.body) {
    throwIfAborted(signal)
    return await raceWithAbort(res.text(), signal)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let completed = false
  try {
    while (true) {
      throwIfAborted(signal)
      const { value, done } = await raceWithAbort(reader.read(), signal)
      if (done) break
      if (value) {
        text += decoder.decode(value, { stream: true })
      }
    }
    text += decoder.decode()
    completed = true
    return text
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {})
    }
    reader.releaseLock()
  }
}

async function readJsonBody(res: Response, signal: AbortSignal, invalidMessage: string): Promise<any> {
  const text = await readResponseText(res, signal)
  try {
    return JSON.parse(text)
  } catch {
    throw new AiClientError('invalid_response', invalidMessage, { retryable: false })
  }
}

async function executeRequest<T>(
  config: AiEndpointConfig,
  path: string,
  body: Record<string, unknown>,
  options: AiRequestOptions | undefined,
  consume: (res: Response, signal: AbortSignal) => Promise<T>
): Promise<T> {
  const baseUrl = validateAiBaseUrl(config.baseUrl)
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const { signal, cleanup, isTimeout } = combineSignals(config.timeoutMs, options?.signal)
  try {
    const res = await fetchFn(`${baseUrl}${path}`, {
      method: 'POST',
      headers: buildHeaders(config),
      body: JSON.stringify(body),
      signal
    })
    if (!res.ok) {
      throw await mapHttpError(res, config.apiKey, signal)
    }
    return await consume(res, signal)
  } catch (err: unknown) {
    throw mapTransportError(err, config, isTimeout, options?.signal)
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
  return await executeRequest(config, '/chat/completions', payload, options, async (res, signal) => {
    const json = await readJsonBody(res, signal, '模型返回的 JSON 无法解析')
    const content = json?.choices?.[0]?.message?.content
    if (typeof content !== 'string') {
      throw new AiClientError('invalid_response', '模型返回缺少消息内容', { retryable: false })
    }
    return {
      content,
      model: typeof json?.model === 'string' ? json.model : config.model,
      usage: parseUsage(json?.usage)
    }
  })
}

function mapStreamChunkError(rawError: unknown, apiKey: string): AiClientError {
  const errObj = rawError && typeof rawError === 'object' ? (rawError as Record<string, unknown>) : undefined
  const rawMsg =
    typeof rawError === 'string'
      ? rawError
      : typeof errObj?.message === 'string'
        ? errObj.message
        : (JSON.stringify(rawError) ?? '流式响应错误')
  const safeMsg = scrubSecret(rawMsg.trim(), apiKey).slice(0, 300) || '流式响应错误'
  const code = errObj?.code
  const status = typeof errObj?.status === 'number' ? errObj.status : typeof code === 'number' ? code : undefined
  const errType = typeof errObj?.type === 'string' ? errObj.type.toLowerCase() : ''
  const errCode = typeof code === 'string' ? code.toLowerCase() : ''
  const isBadRequest =
    (status !== undefined && status >= 400 && status < 500 && status !== 429) ||
    errType.includes('invalid_request') ||
    errType.includes('bad_request') ||
    errCode.includes('invalid_request') ||
    errCode === 'context_length_exceeded' ||
    errCode === 'content_filter'

  if (isBadRequest) {
    return new AiClientError('bad_request', `流式响应错误：${safeMsg}`, { status, retryable: false })
  }
  return new AiClientError('server', `流式响应错误：${safeMsg}`, { status, retryable: true })
}

export interface ThinkTagSplitter {
  push: (chunk: string) => void
  flush: () => void
  disable: () => void
}

const THINK_OPEN = '<think>'
const THINK_CLOSE = '</think>'

/**
 * 流式分离正文开头的 `<think>...</think>` 思考段，正常正文零延迟透传。
 */
export function createThinkTagSplitter(
  onContent: (delta: string) => void,
  onReasoning: (delta: string) => void
): ThinkTagSplitter {
  let state: 'init' | 'in_think' | 'content' = 'init'
  let buffer = ''
  let pendingLeadingNewline = false
  let pendingCr = false

  const emitBody = (text: string) => {
    if (!text) return
    let rest = text
    if (pendingLeadingNewline) {
      if (pendingCr) {
        pendingCr = false
        pendingLeadingNewline = false
        if (rest.startsWith('\n')) rest = rest.slice(1)
      } else if (rest.startsWith('\r\n')) {
        pendingLeadingNewline = false
        rest = rest.slice(2)
      } else if (rest === '\r') {
        pendingCr = true
        return
      } else if (rest.startsWith('\n')) {
        pendingLeadingNewline = false
        rest = rest.slice(1)
      } else {
        pendingLeadingNewline = false
      }
    }
    if (rest) onContent(rest)
  }

  const processInThink = () => {
    if (!buffer) return
    const lower = buffer.toLowerCase()
    const closeIdx = lower.indexOf(THINK_CLOSE)
    if (closeIdx !== -1) {
      const thought = buffer.slice(0, closeIdx)
      const rest = buffer.slice(closeIdx + THINK_CLOSE.length)
      buffer = ''
      if (thought) onReasoning(thought)
      state = 'content'
      pendingLeadingNewline = true
      emitBody(rest)
      return
    }
    const maxHold = Math.min(buffer.length, THINK_CLOSE.length - 1)
    let holdLen = 0
    for (let len = maxHold; len >= 1; len--) {
      if (lower.endsWith(THINK_CLOSE.slice(0, len))) {
        holdLen = len
        break
      }
    }
    const emitLen = buffer.length - holdLen
    if (emitLen > 0) {
      const head = buffer.slice(0, emitLen)
      buffer = buffer.slice(emitLen)
      onReasoning(head)
    }
  }

  return {
    push(chunk: string) {
      if (!chunk) return
      if (state === 'content') {
        emitBody(chunk)
        return
      }
      if (state === 'in_think') {
        buffer += chunk
        processInThink()
        return
      }
      buffer += chunk
      const trimmed = buffer.replace(/^\s+/, '')
      if (!trimmed) return
      const lowerTrimmed = trimmed.toLowerCase()
      if (trimmed.length < THINK_OPEN.length) {
        if (!THINK_OPEN.startsWith(lowerTrimmed)) {
          const raw = buffer
          buffer = ''
          state = 'content'
          emitBody(raw)
        }
        return
      }
      if (lowerTrimmed.startsWith(THINK_OPEN)) {
        buffer = trimmed.slice(THINK_OPEN.length)
        state = 'in_think'
        processInThink()
        return
      }
      const raw = buffer
      buffer = ''
      state = 'content'
      emitBody(raw)
    },
    disable() {
      if (state === 'init') {
        const raw = buffer
        buffer = ''
        state = 'content'
        if (raw) emitBody(raw)
      }
    },
    flush() {
      if (!buffer) return
      const raw = buffer
      buffer = ''
      if (state === 'in_think') {
        onReasoning(raw)
      } else {
        state = 'content'
        emitBody(raw)
      }
    }
  }
}

function extractReasoningDelta(deltaObj: Record<string, unknown> | undefined): string {
  if (!deltaObj) return ''
  for (const key of ['reasoning_content', 'reasoning', 'thinking'] as const) {
    const value = deltaObj[key]
    if (typeof value === 'string' && value.length > 0) {
      return value
    }
  }
  return ''
}

export async function chatStream(
  config: AiEndpointConfig,
  request: AiChatRequest,
  onDelta: (delta: string) => void,
  options?: AiChatStreamOptions
): Promise<AiChatResult> {
  const payload = buildChatPayload(config, request, true)
  return await executeRequest(config, '/chat/completions', payload, options, async (res, signal) => {
    if (!res.body) {
      throw new AiClientError('invalid_response', '模型未返回流式响应体', { retryable: false })
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let fullContent = ''
    let fullReasoning = ''
    let model = config.model
    let usage: AiTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }

    const emitContent = (text: string) => {
      if (!text) return
      fullContent += text
      onDelta(text)
    }
    const emitReasoning = (text: string) => {
      if (!text) return
      fullReasoning += text
      options?.onReasoning?.(text)
    }
    const thinkSplitter = options?.onReasoning ? createThinkTagSplitter(emitContent, emitReasoning) : null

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
      if (chunk?.error) {
        throw mapStreamChunkError(chunk.error, config.apiKey)
      }
      if (typeof chunk?.model === 'string') model = chunk.model
      if (chunk?.usage) usage = parseUsage(chunk.usage)
      const deltaObj = chunk?.choices?.[0]?.delta as Record<string, unknown> | undefined
      const reasoningDelta = extractReasoningDelta(deltaObj)
      if (reasoningDelta) {
        thinkSplitter?.disable()
        emitReasoning(reasoningDelta)
      }
      const contentDelta = deltaObj?.content
      if (typeof contentDelta === 'string' && contentDelta.length > 0) {
        if (thinkSplitter) {
          thinkSplitter.push(contentDelta)
        } else {
          emitContent(contentDelta)
        }
      }
    }

    let completed = false
    try {
      while (true) {
        throwIfAborted(signal)
        const { value, done } = await raceWithAbort(reader.read(), signal)
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const rawLine of lines) {
          throwIfAborted(signal)
          processLine(rawLine)
        }
      }
      buffer += decoder.decode()
      if (buffer.trim()) {
        throwIfAborted(signal)
        processLine(buffer)
      }
      thinkSplitter?.flush()
      completed = true
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => {})
      }
      reader.releaseLock()
    }

    return {
      content: fullContent,
      ...(fullReasoning ? { reasoning: fullReasoning } : {}),
      model,
      usage
    }
  })
}

function normalizeToolMessages(messages: AiToolChatMessage[]): AiToolChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new AiClientError('bad_request', '消息列表不能为空', { retryable: false })
  }
  return messages.map((msg) => {
    if (msg.role === 'user' || msg.role === 'system') {
      if (!Array.isArray(msg.content)) return msg
      const hasImage = msg.content.some((part) => part?.type === 'image_url')
      if (hasImage && msg.role !== 'user') {
        throw new AiClientError('bad_request', '图片内容只能放在 user 消息中', { retryable: false })
      }
      return {
        ...msg,
        content: msg.content.map((part) => {
          if (part?.type !== 'image_url') return part
          const imageUrl = part.image_url
          if (
            !imageUrl ||
            typeof imageUrl !== 'object' ||
            typeof imageUrl.url !== 'string' ||
            !DATA_IMAGE_BASE64_RE.test(imageUrl.url)
          ) {
            throw new AiClientError('bad_request', '图片 URL 仅支持 data:image/<type>;base64,... 格式', { retryable: false })
          }
          return {
            type: 'image_url',
            image_url: {
              ...imageUrl,
              detail: imageUrl.detail ?? 'original'
            }
          }
        })
      }
    }
    return msg
  })
}

function buildToolChatPayload(config: AiEndpointConfig, request: AiToolChatRequest): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: config.model,
    messages: normalizeToolMessages(request.messages),
    stream: true,
    stream_options: { include_usage: true }
  }
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    payload.tools = request.tools
    if (request.toolChoice) {
      payload.tool_choice = request.toolChoice
    }
  }
  if (typeof request.temperature === 'number') payload.temperature = request.temperature
  if (typeof request.maxTokens === 'number') payload.max_tokens = request.maxTokens
  return payload
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
    return Promise.resolve()
  }
  return raceWithAbort(new Promise<void>((resolve) => setTimeout(resolve, ms)), signal ?? new AbortController().signal)
}

export async function chatStreamWithTools(
  config: AiEndpointConfig,
  request: AiToolChatRequest,
  onEvent: (event: AiToolStreamEvent) => void,
  options?: AiToolChatStreamOptions
): Promise<AiToolChatResult> {
  const payload = buildToolChatPayload(config, request)
  const delays = options?.retryDelaysMs ?? [1000, 3000]
  const maxAttempts = delays.length + 1

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let hasEmitted = false
    try {
      return await executeRequest(config, '/chat/completions', payload, options, async (res, signal) => {
        if (!res.body) {
          throw new AiClientError('invalid_response', '模型未返回流式响应体', { retryable: false })
        }

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let fullContent = ''
        let fullReasoning = ''
        let model = config.model
        let usage: AiTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
        let finishReason: 'stop' | 'tool_calls' | 'length' | 'unknown' = 'unknown'

        const slots = new Map<number, AiToolCall>()
        const slotOrder: number[] = []
        let fallbackIdx = -1
        let lastFallbackId = ''

        const emit = (ev: AiToolStreamEvent) => {
          hasEmitted = true
          onEvent(ev)
        }
        const emitContent = (text: string) => {
          if (!text) return
          fullContent += text
          emit({ type: 'text-delta', text })
        }
        const emitReasoning = (text: string) => {
          if (!text) return
          fullReasoning += text
          emit({ type: 'reasoning-delta', text })
        }
        const thinkSplitter = createThinkTagSplitter(emitContent, emitReasoning)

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
          if (chunk?.error) {
            throw mapStreamChunkError(chunk.error, config.apiKey)
          }
          if (typeof chunk?.model === 'string') model = chunk.model
          if (chunk?.usage) usage = parseUsage(chunk.usage)

          const choice = chunk?.choices?.[0]
          if (typeof choice?.finish_reason === 'string') {
            if (choice.finish_reason === 'stop' || choice.finish_reason === 'tool_calls' || choice.finish_reason === 'length') {
              finishReason = choice.finish_reason
            }
          }

          const deltaObj = choice?.delta as Record<string, unknown> | undefined
          const reasoningDelta = extractReasoningDelta(deltaObj)
          if (reasoningDelta) {
            thinkSplitter.disable()
            emitReasoning(reasoningDelta)
          }
          const contentDelta = deltaObj?.content
          if (typeof contentDelta === 'string' && contentDelta.length > 0) {
            thinkSplitter.push(contentDelta)
          }

          const rawCalls = deltaObj?.tool_calls
          if (Array.isArray(rawCalls)) {
            for (const tc of rawCalls) {
              if (!tc || typeof tc !== 'object') continue
              let idx: number
              if (typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0) {
                idx = tc.index
              } else {
                const incomingId = typeof tc.id === 'string' ? tc.id.trim() : ''
                if (fallbackIdx < 0 || (incomingId && incomingId !== lastFallbackId)) {
                  fallbackIdx += 1
                  lastFallbackId = incomingId
                }
                idx = 10_000 + fallbackIdx
              }

              let slot = slots.get(idx)
              if (!slot) {
                slot = { id: `call_${slotOrder.length + 1}`, name: '', argumentsJson: '' }
                slots.set(idx, slot)
                slotOrder.push(idx)
              }
              if (typeof tc.id === 'string' && tc.id) {
                slot.id = tc.id
              }
              const fn = tc.function
              if (fn && typeof fn === 'object') {
                if (typeof fn.name === 'string' && fn.name) {
                  slot.name += fn.name
                }
                if (typeof fn.arguments === 'string' && fn.arguments) {
                  slot.argumentsJson += fn.arguments
                }
              }
            }
          }
        }

        let completed = false
        try {
          while (true) {
            throwIfAborted(signal)
            const { value, done } = await raceWithAbort(reader.read(), signal)
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            const lines = buffer.split(/\r?\n/)
            buffer = lines.pop() ?? ''
            for (const rawLine of lines) {
              throwIfAborted(signal)
              processLine(rawLine)
            }
          }
          buffer += decoder.decode()
          if (buffer.trim()) {
            throwIfAborted(signal)
            processLine(buffer)
          }
          thinkSplitter.flush()
          completed = true
        } finally {
          if (!completed) {
            await reader.cancel().catch(() => {})
          }
          reader.releaseLock()
        }

        const toolCalls = slotOrder.map((idx) => slots.get(idx)!).filter((c) => c.name.length > 0)
        if (toolCalls.length > 0 && finishReason === 'unknown') {
          finishReason = 'tool_calls'
        }
        for (const call of toolCalls) {
          emit({ type: 'tool-call', call })
        }
        emit({ type: 'usage', usage })
        emit({ type: 'finish', finishReason })

        return {
          content: fullContent,
          ...(fullReasoning ? { reasoning: fullReasoning } : {}),
          toolCalls,
          finishReason,
          model,
          usage
        }
      })
    } catch (err: unknown) {
      const canRetry =
        !hasEmitted &&
        attempt < maxAttempts - 1 &&
        !options?.signal?.aborted &&
        err instanceof AiClientError &&
        err.retryable
      if (!canRetry) {
        throw err
      }
      await sleepWithAbort(delays[attempt] ?? 0, options?.signal)
    }
  }
  throw new AiClientError('network', '模型请求重试耗尽', { retryable: false })
}

export async function createEmbeddings(
  config: AiEndpointConfig,
  texts: string[],
  options?: AiRequestOptions
): Promise<AiEmbeddingResult> {
  if (!Array.isArray(texts) || texts.length === 0) {
    return { vectors: [], model: config.model, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
  }
  return await executeRequest(
    config,
    '/embeddings',
    {
      model: config.model,
      input: texts
    },
    options,
    async (res, signal) => {
      const json = await readJsonBody(res, signal, 'Embedding 响应无法解析')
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
  )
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
      replyPreview: res.content.trim().slice(0, 60),
      usage: res.usage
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

export async function testEmbeddingConnection(
  config: AiEndpointConfig,
  options?: AiRequestOptions
): Promise<AiEmbeddingTestResult> {
  const start = Date.now()
  try {
    const res = await createEmbeddings(config, ['豆角知识库向量连接测试'], options)
    return {
      ok: true,
      latencyMs: Date.now() - start,
      model: res.model,
      dims: res.vectors[0]?.length ?? 0
    }
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : 'Embedding 连接测试失败'
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: scrubSecret(rawMsg, config.apiKey) || 'Embedding 连接测试失败',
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
      replyPreview: res.content.trim().slice(0, 80),
      usage: res.usage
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
