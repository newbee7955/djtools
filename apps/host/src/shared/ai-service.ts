export const DEFAULT_AI_TIMEOUT_MS = 60_000
export const MIN_AI_TIMEOUT_MS = 5_000
export const MAX_AI_TIMEOUT_MS = 300_000

export type AiEmbeddingMode = 'local' | 'ollama' | 'remote'

export type LocalEmbeddingModelId = 'bge-base-zh-v1.5' | 'bge-m3' | 'qwen3-embedding-0.6b'

export const DEFAULT_LOCAL_EMBEDDING_MODEL_ID: LocalEmbeddingModelId = 'bge-base-zh-v1.5'
export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434'

export interface LocalEmbeddingModelOption {
  id: LocalEmbeddingModelId
  label: string
  dims: number
  approxSizeMb: number
  maxTokens: number
  minRecommendedRamGb: number
  description: string
}

export const LOCAL_EMBEDDING_MODEL_OPTIONS: readonly LocalEmbeddingModelOption[] = [
  {
    id: 'bge-base-zh-v1.5',
    label: 'bge-base-zh-v1.5（768d · 轻量默认 ~98MB）',
    dims: 768,
    approxSizeMb: 98,
    maxTokens: 512,
    minRecommendedRamGb: 0,
    description: '中文检索轻量均衡，下载快、内存占用低'
  },
  {
    id: 'bge-m3',
    label: 'bge-m3（1024d · 多语言与代码 ~570MB）',
    dims: 1024,
    approxSizeMb: 570,
    maxTokens: 8192,
    minRecommendedRamGb: 8,
    description: '中英混排、技术文档与跨语言召回表现优秀'
  },
  {
    id: 'qwen3-embedding-0.6b',
    label: 'Qwen3-Embedding-0.6B（1024d · 长上下文/代码强 ~585MB）',
    dims: 1024,
    approxSizeMb: 585,
    maxTokens: 32768,
    minRecommendedRamGb: 8,
    description: '综合语义、代码检索与长上下文理解最强'
  }
]

export interface RecommendedOllamaEmbeddingOption {
  model: string
  label: string
  pullCommand: string
  dims: number
}

export const RECOMMENDED_OLLAMA_EMBEDDING_MODELS: readonly RecommendedOllamaEmbeddingOption[] = [
  {
    model: 'bge-m3',
    label: 'bge-m3（1024d · 中英/代码均衡 · ~1.2GB）',
    pullCommand: 'ollama pull bge-m3',
    dims: 1024
  },
  {
    model: 'qwen3-embedding:0.6b',
    label: 'qwen3-embedding:0.6b（1024d · 长上下文/代码强 · ~640MB）',
    pullCommand: 'ollama pull qwen3-embedding:0.6b',
    dims: 1024
  }
]

export type AiUsagePurpose =
  | 'test-chat'
  | 'test-vision'
  | 'test-embedding'
  | 'classify'
  | 'vision-ingest'
  | 'relation'
  | 'rewrite'
  | 'ask'
  | 'embedding'
  | 'video-analyzer'
  | 'assistant'

export interface AiProviderProfile {
  id: string
  name: string
  baseUrl: string
  model: string
  apiKey: string
  supportsVision: boolean
  timeoutMs: number
  presetId?: string
  sessionId?: string
  createdAt: number
  updatedAt: number
}

export type PublicAiProviderProfile = Omit<AiProviderProfile, 'apiKey'> & {
  hasApiKey: boolean
  maskedApiKey: string
}

export interface AiProviderInput {
  id?: string
  name: string
  baseUrl: string
  model: string
  apiKey?: string
  supportsVision: boolean
  timeoutMs?: number
  presetId?: string
  sessionId?: string
}

export interface AiRoleAssignments {
  chatProviderId: string | null
  visionProviderId: string | null
  embeddingMode: AiEmbeddingMode
  localEmbeddingModelId?: LocalEmbeddingModelId
  ollamaEmbeddingBaseUrl?: string
  ollamaEmbeddingModel?: string
  remoteEmbeddingProviderId: string | null
}

export interface AiUsageRecord {
  id: string
  timestamp: number
  purpose: AiUsagePurpose
  providerId: string
  model: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  latencyMs: number
  success: boolean
  errorKind?: string
}

export interface AiUsageSummary {
  totalCalls: number
  successCalls: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface AiServiceStatus {
  providers: PublicAiProviderProfile[]
  roles: AiRoleAssignments
  effectiveVisionProviderId: string | null
  recentUsage: AiUsageRecord[]
  usageSummary: AiUsageSummary
  encryptionAvailable: boolean
  systemTotalMemoryBytes?: number
}

export interface OllamaModelInfo {
  name: string
  sizeBytes: number
  digest: string
  isEmbedding: boolean
  parameterSize?: string
  quantizationLevel?: string
}

export interface OllamaGpuStatus {
  loaded: boolean
  sizeBytes: number
  sizeVramBytes: number
  accelerator: 'gpu' | 'hybrid' | 'cpu' | 'unknown'
}

export interface OllamaProbeResult {
  online: boolean
  baseUrl: string
  models: OllamaModelInfo[]
  running?: Record<string, OllamaGpuStatus>
  error?: string
}

export interface AiEmbeddingTestResult {
  ok: boolean
  latencyMs: number
  model?: string
  dims?: number
  gpu?: OllamaGpuStatus
  error?: string
  errorKind?: string
}

export interface AiTestResult {
  ok: boolean
  latencyMs: number
  model?: string
  replyPreview?: string
  usage?: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
  }
  error?: string
  errorKind?: string
}

export interface AiProviderPreset {
  id: string
  label: string
  name: string
  baseUrl: string
  model: string
  supportsVision: boolean
}

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    id: 'deepseek-flash',
    label: 'DeepSeek-V4.1-Flash（对话 + 视觉）',
    name: 'DeepSeek-V4.1-Flash',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    supportsVision: true
  },
  {
    id: 'opencode-go',
    label: 'OpenCode Go 订阅（模型列表自动发现）',
    name: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    model: '',
    supportsVision: true
  },
  {
    id: 'openai-gpt4o-mini',
    label: 'OpenAI GPT-4o mini（对话 + 视觉）',
    name: 'OpenAI GPT-4o mini',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    supportsVision: true
  },
  {
    id: 'ollama-local',
    label: 'Ollama 本地服务',
    name: 'Ollama 本地模型',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
    supportsVision: false
  }
]

export interface AiDiscoveredModel {
  id: string
  name: string
  vision: boolean
  contextLimit?: number
}

export interface AiServiceHostAPI {
  aiServiceStatus: () => Promise<AiServiceStatus>
  aiServiceSaveProvider: (input: AiProviderInput) => Promise<AiServiceStatus>
  aiServiceDeleteProvider: (providerId: string) => Promise<AiServiceStatus>
  aiServiceSetRoles: (roles: Partial<AiRoleAssignments>) => Promise<AiServiceStatus>
  aiServiceTestConnection: (providerId: string) => Promise<AiTestResult>
  aiServiceTestVision: (providerId: string) => Promise<AiTestResult>
  aiServiceTestEmbedding: (input: {
    mode: 'ollama' | 'remote'
    baseUrl?: string
    model?: string
    providerId?: string
  }) => Promise<AiEmbeddingTestResult>
  aiServiceProbeOllama: (baseUrl?: string) => Promise<OllamaProbeResult>
  aiServiceClearUsage: () => Promise<AiServiceStatus>
  aiServiceListModels: (input: { providerId?: string; draft?: AiProviderInput }) => Promise<AiDiscoveredModel[]>
}

export function isLocalhostUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

export function validateAiBaseUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!trimmed || trimmed.length > 2048) {
    throw new Error('Base URL 无效')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Base URL 格式无效')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Base URL 不允许包含凭据')
  }
  if (parsed.search) {
    throw new Error('Base URL 不允许包含查询参数')
  }
  if (parsed.hash) {
    throw new Error('Base URL 不允许包含锚点')
  }
  if (parsed.protocol === 'https:') {
    // Allowed for all hosts
  } else if (parsed.protocol === 'http:' && isLocalhostUrl(parsed)) {
    // Allowed only for localhost / loopback
  } else {
    throw new Error('Base URL 必须使用 HTTPS（仅 localhost 允许 HTTP）')
  }
  return parsed.href.replace(/\/+$/, '')
}

export function validateOllamaBaseUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!trimmed || trimmed.length > 2048) {
    throw new Error('Ollama 地址无效')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Ollama 地址格式无效')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Ollama 地址不允许包含凭据')
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Ollama 地址不允许包含查询参数或锚点')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Ollama 地址仅支持 HTTP / HTTPS')
  }
  if (!isLocalhostUrl(parsed)) {
    throw new Error('本机 Ollama 地址仅支持 127.0.0.1 / localhost / [::1]')
  }
  let normalized = parsed.href.replace(/\/+$/, '')
  if (normalized.endsWith('/v1')) {
    normalized = normalized.slice(0, -3).replace(/\/+$/, '')
  }
  return normalized
}

export function isValidLocalEmbeddingModelId(value: unknown): value is LocalEmbeddingModelId {
  return value === 'bge-base-zh-v1.5' || value === 'bge-m3' || value === 'qwen3-embedding-0.6b'
}

export function formatEmbeddingQueryForModel(modelId: string, query: string): string {
  const lower = String(modelId ?? '').toLowerCase()
  if (lower.includes('qwen3-embedding')) {
    return `Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:${query}`
  }
  if (/^bge-(?:small|base|large)-zh/.test(lower) || lower.includes('bge-base-zh') || lower.includes('bge-small-zh') || lower.includes('bge-large-zh')) {
    return `为这个句子生成表示以用于检索相关文章：${query}`
  }
  return query
}

export function maskApiKey(apiKey: string): string {
  if (!apiKey) return ''
  if (apiKey.length <= 8) return '****'
  return `${apiKey.slice(0, 4)}****${apiKey.slice(-4)}`
}

export function toPublicProvider(profile: AiProviderProfile): PublicAiProviderProfile {
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl,
    model: profile.model,
    supportsVision: profile.supportsVision,
    timeoutMs: profile.timeoutMs,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    hasApiKey: profile.apiKey.length > 0,
    maskedApiKey: maskApiKey(profile.apiKey)
  }
}

export function normalizeProviderInput(
  input: AiProviderInput,
  existing?: AiProviderProfile,
  idGenerator: () => string = () => `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
): {
  id: string
  name: string
  baseUrl: string
  model: string
  apiKey: string
  supportsVision: boolean
  timeoutMs: number
  presetId?: string
  sessionId?: string
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('模型配置无效')
  }
  const id = existing?.id ?? (typeof input.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input.id) ? input.id : idGenerator())
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name || name.length > 100) {
    throw new Error('配置名称不能为空且不超过 100 字')
  }
  const baseUrl = validateAiBaseUrl(input.baseUrl)
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  if (!model || model.length > 160 || /[\r\n]/.test(model)) {
    throw new Error('模型 ID 无效')
  }
  const parsedUrl = new URL(baseUrl)
  const providedKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (/[\r\n]/.test(providedKey) || providedKey.length > 4096) {
    throw new Error('API Key 格式无效')
  }
  const apiKey = providedKey || existing?.apiKey || ''
  if (!apiKey && !isLocalhostUrl(parsedUrl)) {
    throw new Error('请填写 API Key')
  }
  const rawTimeout = input.timeoutMs ?? existing?.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(MAX_AI_TIMEOUT_MS, Math.max(MIN_AI_TIMEOUT_MS, Math.round(rawTimeout)))
    : DEFAULT_AI_TIMEOUT_MS

  const presetId =
    typeof input.presetId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input.presetId)
      ? input.presetId
      : existing?.presetId
  const sessionId =
    existing?.sessionId ||
    (typeof input.sessionId === 'string' && /^[A-Za-z0-9_-]{4,80}$/.test(input.sessionId) ? input.sessionId : undefined) ||
    (presetId === 'opencode-go'
      ? `djtools-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      : undefined)

  return {
    id,
    name,
    baseUrl,
    model,
    apiKey,
    supportsVision: Boolean(input.supportsVision),
    timeoutMs,
    presetId,
    sessionId
  }
}
