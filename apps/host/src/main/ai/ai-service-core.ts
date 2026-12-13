import { appendFile, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { totalmem } from 'node:os'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_LOCAL_EMBEDDING_MODEL_ID,
  DEFAULT_OLLAMA_BASE_URL,
  isValidLocalEmbeddingModelId,
  normalizeProviderInput,
  toPublicProvider,
  isLocalhostUrl,
  validateAiBaseUrl,
  validateOllamaBaseUrl,
  type AiDiscoveredModel,
  type AiEmbeddingMode,
  type AiEmbeddingTestResult,
  type AiProviderInput,
  type AiProviderProfile,
  type AiRoleAssignments,
  type AiServiceStatus,
  type AiTestResult,
  type AiUsagePurpose,
  type AiUsageRecord,
  type AiUsageSummary,
  type OllamaProbeResult
} from '../../shared/ai-service.ts'
import {
  createOllamaEmbeddings,
  probeOllama as probeOllamaService,
  testOllamaEmbedding
} from './ollama-embed.ts'
import {
  AiClientError,
  chatComplete,
  chatStream,
  chatStreamWithTools,
  createEmbeddings,
  listRemoteModels,
  testChatConnection,
  testEmbeddingConnection,
  testVisionConnection,
  type AiChatRequest,
  type AiChatResult,
  type AiEmbeddingResult,
  type AiRequestOptions,
  type AiToolChatRequest,
  type AiToolChatResult,
  type AiToolStreamEvent
} from './openai-compat.ts'

interface PersistedProvider {
  id: string
  name: string
  baseUrl: string
  model: string
  encryptedApiKey: string
  supportsVision: boolean
  timeoutMs: number
  presetId?: string
  sessionId?: string
  createdAt: number
  updatedAt: number
}

interface PersistedConfig {
  version: 1
  providers: PersistedProvider[]
  roles: AiRoleAssignments
}

export interface AiServiceDeps {
  configPath: string
  usageLogPath: string
  isEncryptionAvailable: () => boolean
  encrypt: (plain: string) => string
  decrypt: (cipher: string) => string
  fetchImpl?: typeof fetch
  getTotalMemoryBytes?: () => number
}

const DEFAULT_ROLES: AiRoleAssignments = {
  chatProviderId: null,
  visionProviderId: null,
  embeddingMode: 'local',
  localEmbeddingModelId: DEFAULT_LOCAL_EMBEDDING_MODEL_ID,
  ollamaEmbeddingBaseUrl: DEFAULT_OLLAMA_BASE_URL,
  ollamaEmbeddingModel: '',
  remoteEmbeddingProviderId: null
}

const MAX_RECENT_USAGE = 200

function clampTimeoutOverride(ms: number): number {
  return Math.min(900_000, Math.max(5_000, Math.round(ms)))
}

export class AiServiceCore {
  private readonly deps: AiServiceDeps
  private providers: AiProviderProfile[] = []
  private roles: AiRoleAssignments = { ...DEFAULT_ROLES }
  private usageRecords: AiUsageRecord[] = []
  private initialized = false
  private initPromise: Promise<void> | null = null
  private hasUnreadableEncryptedProviders = false
  private writeQueue: Promise<unknown> = Promise.resolve()
  private usageQueue: Promise<unknown> = Promise.resolve()

  constructor(deps: AiServiceDeps) {
    this.deps = deps
  }

  public async init(): Promise<void> {
    if (this.initialized) return
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.loadConfig()
        await this.loadUsage()
        this.initialized = true
      })().finally(() => {
        this.initPromise = null
      })
    }
    await this.initPromise
  }

  private async loadConfig(): Promise<void> {
    this.hasUnreadableEncryptedProviders = false
    try {
      const raw = await readFile(this.deps.configPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedConfig>
      if (parsed?.version !== 1 || !Array.isArray(parsed.providers)) return
      const loaded: AiProviderProfile[] = []
      for (const item of parsed.providers) {
        let decrypted = false
        try {
          const apiKey = item.encryptedApiKey ? this.deps.decrypt(item.encryptedApiKey) : ''
          decrypted = true
          const normalized = normalizeProviderInput({
            id: item.id,
            name: item.name,
            baseUrl: item.baseUrl,
            model: item.model,
            apiKey,
            supportsVision: Boolean(item.supportsVision),
            timeoutMs: item.timeoutMs,
            presetId: item.presetId,
            sessionId: item.sessionId
          })
          loaded.push({
            ...normalized,
            createdAt: Number(item.createdAt) || Date.now(),
            updatedAt: Number(item.updatedAt) || Date.now()
          })
        } catch {
          if (item?.encryptedApiKey && !decrypted) {
            this.hasUnreadableEncryptedProviders = true
          }
          // Skip unreadable entry rather than breaking all providers
        }
      }
      this.providers = loaded
      this.roles = this.sanitizeRoles(loaded, {
        ...DEFAULT_ROLES,
        ...(parsed.roles ?? {})
      })
    } catch (err: unknown) {
      if ((err as { code?: string })?.code !== 'ENOENT') {
        this.providers = []
        this.roles = { ...DEFAULT_ROLES }
      }
    }
  }

  private async loadUsage(): Promise<void> {
    try {
      const raw = await readFile(this.deps.usageLogPath, 'utf8')
      const lines = raw.split(/\r?\n/).filter(Boolean)
      const records: AiUsageRecord[] = []
      for (const line of lines.slice(-MAX_RECENT_USAGE)) {
        try {
          records.push(JSON.parse(line) as AiUsageRecord)
        } catch {
          // Ignore malformed line
        }
      }
      this.usageRecords = records
    } catch {
      this.usageRecords = []
    }
  }

  private sanitizeRoles(
    providers: readonly AiProviderProfile[],
    roles: AiRoleAssignments,
    options?: { strictOllamaUrl?: boolean }
  ): AiRoleAssignments {
    const byId = new Map(providers.map((p) => [p.id, p]))
    const chatProviderId =
      roles.chatProviderId && byId.has(roles.chatProviderId)
        ? roles.chatProviderId
        : (providers[0]?.id ?? null)
    const visionProvider = roles.visionProviderId ? byId.get(roles.visionProviderId) : undefined
    const visionProviderId = visionProvider && visionProvider.supportsVision ? visionProvider.id : null
    const remoteEmbeddingProviderId =
      roles.remoteEmbeddingProviderId && byId.has(roles.remoteEmbeddingProviderId)
        ? roles.remoteEmbeddingProviderId
        : null
    const embeddingMode: AiEmbeddingMode =
      roles.embeddingMode === 'local' || roles.embeddingMode === 'ollama' || roles.embeddingMode === 'remote'
        ? roles.embeddingMode
        : 'local'
    const localEmbeddingModelId = isValidLocalEmbeddingModelId(roles.localEmbeddingModelId)
      ? roles.localEmbeddingModelId
      : DEFAULT_LOCAL_EMBEDDING_MODEL_ID

    let ollamaEmbeddingBaseUrl = DEFAULT_OLLAMA_BASE_URL
    if (typeof roles.ollamaEmbeddingBaseUrl === 'string' && roles.ollamaEmbeddingBaseUrl.trim()) {
      try {
        ollamaEmbeddingBaseUrl = validateOllamaBaseUrl(roles.ollamaEmbeddingBaseUrl)
      } catch (err) {
        if (options?.strictOllamaUrl) throw err
        ollamaEmbeddingBaseUrl = DEFAULT_OLLAMA_BASE_URL
      }
    }

    const rawOllamaModel = typeof roles.ollamaEmbeddingModel === 'string' ? roles.ollamaEmbeddingModel.trim() : ''
    const ollamaEmbeddingModel =
      rawOllamaModel.length <= 160 && !/[\r\n]/.test(rawOllamaModel) ? rawOllamaModel : ''

    return {
      chatProviderId,
      visionProviderId,
      embeddingMode,
      localEmbeddingModelId,
      ollamaEmbeddingBaseUrl,
      ollamaEmbeddingModel,
      remoteEmbeddingProviderId
    }
  }

  private assertWritableConfig(): void {
    if (this.hasUnreadableEncryptedProviders) {
      throw new Error('存在无法解密的已保存配置，请先解锁系统凭据存储后再修改')
    }
  }

  private async persistConfig(providers: readonly AiProviderProfile[], roles: AiRoleAssignments): Promise<void> {
    if (providers.some((p) => p.apiKey.length > 0) && !this.deps.isEncryptionAvailable()) {
      throw new Error('系统安全加密存储不可用，无法保存 API Key')
    }
    const persisted: PersistedConfig = {
      version: 1,
      providers: providers.map((p) => ({
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        model: p.model,
        encryptedApiKey: p.apiKey ? this.deps.encrypt(p.apiKey) : '',
        supportsVision: p.supportsVision,
        timeoutMs: p.timeoutMs,
        presetId: p.presetId,
        sessionId: p.sessionId,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt
      })),
      roles: { ...roles }
    }
    await mkdir(dirname(this.deps.configPath), { recursive: true })
    const tempPath = `${this.deps.configPath}.${randomUUID()}.tmp`
    const handle = await open(tempPath, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(persisted, null, 2), 'utf8')
      await handle.sync()
      await handle.close()
      await rename(tempPath, this.deps.configPath)
    } finally {
      await handle.close().catch(() => {})
      await unlink(tempPath).catch(() => {})
    }
  }

  private async commitConfig(
    nextProviders: AiProviderProfile[],
    nextRoles: AiRoleAssignments,
    options?: { clearUnreadableFlag?: boolean; strictOllamaUrl?: boolean }
  ): Promise<void> {
    const sanitizedRoles = this.sanitizeRoles(nextProviders, nextRoles, {
      strictOllamaUrl: options?.strictOllamaUrl
    })
    await this.persistConfig(nextProviders, sanitizedRoles)
    this.providers = nextProviders
    this.roles = sanitizedRoles
    if (options?.clearUnreadableFlag) {
      this.hasUnreadableEncryptedProviders = false
    }
  }

  private serializeOn<T>(queueKey: 'writeQueue' | 'usageQueue', task: () => Promise<T>): Promise<T> {
    const next = this[queueKey].then(task, task)
    this[queueKey] = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private serializeWrite<T>(task: () => Promise<T>): Promise<T> {
    return this.serializeOn('writeQueue', task)
  }

  private serializeUsage<T>(task: () => Promise<T>): Promise<T> {
    return this.serializeOn('usageQueue', task)
  }

  private computeUsageSummary(): AiUsageSummary {
    const summary: AiUsageSummary = {
      totalCalls: this.usageRecords.length,
      successCalls: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0
    }
    for (const r of this.usageRecords) {
      if (r.success) summary.successCalls += 1
      summary.promptTokens += r.promptTokens
      summary.completionTokens += r.completionTokens
      summary.totalTokens += r.totalTokens
    }
    return summary
  }

  private async recordUsage(record: AiUsageRecord): Promise<void> {
    return this.serializeUsage(async () => {
      this.usageRecords.push(record)
      if (this.usageRecords.length > MAX_RECENT_USAGE) {
        this.usageRecords = this.usageRecords.slice(-MAX_RECENT_USAGE)
      }
      try {
        await mkdir(dirname(this.deps.usageLogPath), { recursive: true })
        await appendFile(this.deps.usageLogPath, `${JSON.stringify(record)}\n`, 'utf8')
      } catch {
        // Usage logging failure must not fail AI requests
      }
    })
  }

  public resolveChatProvider(): AiProviderProfile | null {
    if (!this.roles.chatProviderId) return null
    return this.providers.find((p) => p.id === this.roles.chatProviderId) ?? null
  }

  public resolveVisionProvider(): AiProviderProfile | null {
    if (this.roles.visionProviderId) {
      const explicit = this.providers.find((p) => p.id === this.roles.visionProviderId)
      return explicit && explicit.supportsVision ? explicit : null
    }
    const chat = this.resolveChatProvider()
    return chat && chat.supportsVision ? chat : null
  }

  public resolveRemoteEmbeddingProvider(): AiProviderProfile | null {
    if (this.roles.embeddingMode !== 'remote' || !this.roles.remoteEmbeddingProviderId) return null
    return this.providers.find((p) => p.id === this.roles.remoteEmbeddingProviderId) ?? null
  }

  public resolveOllamaEmbeddingConfig(): { baseUrl: string; model: string } | null {
    if (this.roles.embeddingMode !== 'ollama') return null
    const model = typeof this.roles.ollamaEmbeddingModel === 'string' ? this.roles.ollamaEmbeddingModel.trim() : ''
    if (!model) return null
    return {
      baseUrl: this.roles.ollamaEmbeddingBaseUrl || DEFAULT_OLLAMA_BASE_URL,
      model
    }
  }

  public async getStatus(): Promise<AiServiceStatus> {
    const getTotalMem = this.deps.getTotalMemoryBytes ?? totalmem
    return {
      providers: this.providers.map(toPublicProvider),
      roles: { ...this.roles },
      effectiveVisionProviderId: this.resolveVisionProvider()?.id ?? null,
      recentUsage: [...this.usageRecords].reverse(),
      usageSummary: this.computeUsageSummary(),
      encryptionAvailable: this.deps.isEncryptionAvailable(),
      systemTotalMemoryBytes: getTotalMem()
    }
  }

  public async saveProvider(input: AiProviderInput): Promise<AiServiceStatus> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('模型配置无效')
    }
    return this.serializeWrite(async () => {
      this.assertWritableConfig()
      if (!this.deps.isEncryptionAvailable()) {
        throw new Error('系统安全加密存储不可用，无法保存 API Key')
      }
      const existing = input.id ? this.providers.find((p) => p.id === input.id) : undefined
      const normalized = normalizeProviderInput(input, existing, () => `ai-${randomUUID().slice(0, 8)}`)
      const now = Date.now()
      const profile: AiProviderProfile = {
        ...normalized,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      }
      const nextProviders = existing
        ? this.providers.map((p) => (p.id === profile.id ? profile : p))
        : [...this.providers, profile]
      const nextRoles: AiRoleAssignments = {
        ...this.roles,
        chatProviderId: !existing && !this.roles.chatProviderId ? profile.id : this.roles.chatProviderId
      }
      await this.commitConfig(nextProviders, nextRoles)
      return this.getStatus()
    })
  }

  public async deleteProvider(providerId: string): Promise<AiServiceStatus> {
    return this.serializeWrite(async () => {
      this.assertWritableConfig()
      const nextProviders = this.providers.filter((p) => p.id !== providerId)
      await this.commitConfig(nextProviders, { ...this.roles })
      return this.getStatus()
    })
  }

  public async setRoleAssignments(roles: Partial<AiRoleAssignments>): Promise<AiServiceStatus> {
    return this.serializeWrite(async () => {
      this.assertWritableConfig()
      const nextRoles: AiRoleAssignments = {
        ...this.roles,
        ...roles
      }
      await this.commitConfig([...this.providers], nextRoles, {
        strictOllamaUrl: typeof roles.ollamaEmbeddingBaseUrl === 'string'
      })
      return this.getStatus()
    })
  }

  public async clearUsage(): Promise<AiServiceStatus> {
    return this.serializeUsage(async () => {
      await mkdir(dirname(this.deps.usageLogPath), { recursive: true })
      await writeFile(this.deps.usageLogPath, '', 'utf8')
      this.usageRecords = []
      return this.getStatus()
    })
  }

  /**
   * 拉取模型清单：支持已保存 provider 或编辑中的 draft（Key 仅用于本次请求，不落盘）。
   */
  public async listModels(input: { providerId?: string; draft?: AiProviderInput }): Promise<AiDiscoveredModel[]> {
    let baseUrl: string
    let apiKey: string
    let presetId: string | undefined
    let sessionId: string | undefined

    const draft = input?.draft
    if (draft && typeof draft === 'object') {
      baseUrl = validateAiBaseUrl(String(draft.baseUrl ?? ''))
      const stored = input?.providerId ? this.providers.find((p) => p.id === input.providerId) : undefined
      apiKey = typeof draft.apiKey === 'string' && draft.apiKey.trim() ? draft.apiKey.trim() : (stored?.apiKey ?? '')
      presetId = draft.presetId ?? stored?.presetId
      sessionId = draft.sessionId ?? stored?.sessionId
    } else {
      const provider = this.providers.find((p) => p.id === input?.providerId)
      if (!provider) throw new AiClientError('bad_request', '未找到该模型配置', { retryable: false })
      baseUrl = provider.baseUrl
      apiKey = provider.apiKey
      presetId = provider.presetId
      sessionId = provider.sessionId
    }
    if (!apiKey && !isLocalhostUrl(new URL(baseUrl))) throw new Error('请填写 API Key')

    return listRemoteModels(
      { baseUrl, apiKey, model: '', timeoutMs: 20000, presetId, sessionId },
      { fetchImpl: this.deps.fetchImpl }
    )
  }

  private getProviderOrThrow(providerId?: string, purpose?: AiUsagePurpose): AiProviderProfile {
    const provider = providerId
      ? this.providers.find((p) => p.id === providerId) ?? null
      : purpose === 'vision-ingest'
        ? this.resolveVisionProvider()
        : this.resolveChatProvider()
    if (!provider) {
      throw new AiClientError('bad_request', '请先在应用设置 → AI 服务中配置模型', { retryable: false })
    }
    return provider
  }

  private async runChatWithUsage(
    purpose: AiUsagePurpose,
    options: { providerId?: string } | undefined,
    run: (provider: AiProviderProfile) => Promise<AiChatResult>
  ): Promise<AiChatResult> {
    const provider = this.getProviderOrThrow(options?.providerId, purpose)
    const start = Date.now()
    try {
      const result = await run(provider)
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose,
        providerId: provider.id,
        model: result.model,
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
        latencyMs: Date.now() - start,
        success: true
      })
      return result
    } catch (err: unknown) {
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose,
        providerId: provider.id,
        model: provider.model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        latencyMs: Date.now() - start,
        success: false,
        errorKind: err instanceof AiClientError ? err.kind : 'network'
      })
      throw err
    }
  }

  public async chat(
    purpose: AiUsagePurpose,
    request: AiChatRequest,
    options?: { providerId?: string; signal?: AbortSignal; timeoutMsOverride?: number }
  ): Promise<AiChatResult> {
    return this.runChatWithUsage(purpose, options, (provider) =>
      chatComplete(
        options?.timeoutMsOverride ? { ...provider, timeoutMs: clampTimeoutOverride(options.timeoutMsOverride) } : provider,
        request,
        {
          signal: options?.signal,
          fetchImpl: this.deps.fetchImpl
        }
      )
    )
  }

  public async chatStream(
    purpose: AiUsagePurpose,
    request: AiChatRequest,
    onDelta: (delta: string) => void,
    options?: {
      providerId?: string
      signal?: AbortSignal
      timeoutMsOverride?: number
      onReasoning?: (delta: string) => void
    }
  ): Promise<AiChatResult> {
    return this.runChatWithUsage(purpose, options, (provider) =>
      chatStream(
        options?.timeoutMsOverride ? { ...provider, timeoutMs: clampTimeoutOverride(options.timeoutMsOverride) } : provider,
        request,
        onDelta,
        {
          signal: options?.signal,
          fetchImpl: this.deps.fetchImpl,
          onReasoning: options?.onReasoning
        }
      )
    )
  }

  public getActiveChatProviderInfo(providerId?: string): {
    id: string
    name: string
    baseUrl: string
    model: string
    supportsVision: boolean
  } | null {
    const provider = providerId
      ? this.providers.find((p) => p.id === providerId) ?? null
      : this.resolveChatProvider()
    if (!provider) return null
    return {
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      model: provider.model,
      supportsVision: provider.supportsVision
    }
  }

  public async chatStreamWithTools(
    purpose: AiUsagePurpose,
    request: AiToolChatRequest,
    onEvent: (event: AiToolStreamEvent) => void,
    options?: {
      providerId?: string
      signal?: AbortSignal
      timeoutMsOverride?: number
      retryDelaysMs?: number[]
    }
  ): Promise<AiToolChatResult> {
    const provider = this.getProviderOrThrow(options?.providerId, purpose)
    const start = Date.now()
    try {
      const result = await chatStreamWithTools(
        options?.timeoutMsOverride ? { ...provider, timeoutMs: clampTimeoutOverride(options.timeoutMsOverride) } : provider,
        request,
        onEvent,
        {
          signal: options?.signal,
          fetchImpl: this.deps.fetchImpl,
          retryDelaysMs: options?.retryDelaysMs
        }
      )
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose,
        providerId: provider.id,
        model: result.model,
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
        latencyMs: Date.now() - start,
        success: true
      })
      return result
    } catch (err: unknown) {
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose,
        providerId: provider.id,
        model: provider.model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        latencyMs: Date.now() - start,
        success: false,
        errorKind: err instanceof AiClientError ? err.kind : 'network'
      })
      throw err
    }
  }

  public async embed(
    texts: string[],
    options?: { signal?: AbortSignal; kind?: 'documents' | 'query' }
  ): Promise<AiEmbeddingResult> {
    if (this.roles.embeddingMode === 'ollama') {
      const cfg = this.resolveOllamaEmbeddingConfig()
      if (!cfg) {
        throw new AiClientError('bad_request', '未配置本机 Ollama 向量模型', { retryable: false })
      }
      const start = Date.now()
      try {
        const result = await createOllamaEmbeddings(cfg, texts, {
          kind: options?.kind,
          signal: options?.signal,
          fetchImpl: this.deps.fetchImpl
        })
        await this.recordUsage({
          id: randomUUID(),
          timestamp: Date.now(),
          purpose: 'embedding',
          providerId: 'ollama-local',
          model: result.model,
          promptTokens: result.usage.promptTokens,
          completionTokens: 0,
          totalTokens: result.usage.totalTokens,
          latencyMs: Date.now() - start,
          success: true
        })
        return result
      } catch (err: unknown) {
        await this.recordUsage({
          id: randomUUID(),
          timestamp: Date.now(),
          purpose: 'embedding',
          providerId: 'ollama-local',
          model: cfg.model,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          latencyMs: Date.now() - start,
          success: false,
          errorKind: err instanceof AiClientError ? err.kind : 'network'
        })
        throw err
      }
    }

    const provider = this.resolveRemoteEmbeddingProvider()
    if (!provider) {
      throw new AiClientError('bad_request', '未配置云端 Embedding 模型', { retryable: false })
    }
    const start = Date.now()
    try {
      const result = await createEmbeddings(provider, texts, {
        signal: options?.signal,
        fetchImpl: this.deps.fetchImpl
      })
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose: 'embedding',
        providerId: provider.id,
        model: result.model,
        promptTokens: result.usage.promptTokens,
        completionTokens: 0,
        totalTokens: result.usage.totalTokens,
        latencyMs: Date.now() - start,
        success: true
      })
      return result
    } catch (err: unknown) {
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose: 'embedding',
        providerId: provider.id,
        model: provider.model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        latencyMs: Date.now() - start,
        success: false,
        errorKind: err instanceof AiClientError ? err.kind : 'network'
      })
      throw err
    }
  }

  public async probeOllama(baseUrl?: string): Promise<OllamaProbeResult> {
    const targetUrl =
      typeof baseUrl === 'string' && baseUrl.trim()
        ? baseUrl.trim()
        : this.roles.ollamaEmbeddingBaseUrl || DEFAULT_OLLAMA_BASE_URL
    return probeOllamaService(targetUrl, { fetchImpl: this.deps.fetchImpl })
  }

  public async testEmbedding(input: {
    mode: 'ollama' | 'remote'
    baseUrl?: string
    model?: string
    providerId?: string
  }): Promise<AiEmbeddingTestResult> {
    if (input.mode === 'ollama') {
      const baseUrl =
        typeof input.baseUrl === 'string' && input.baseUrl.trim()
          ? input.baseUrl.trim()
          : this.roles.ollamaEmbeddingBaseUrl || DEFAULT_OLLAMA_BASE_URL
      const model =
        typeof input.model === 'string' && input.model.trim()
          ? input.model.trim()
          : this.roles.ollamaEmbeddingModel || ''
      const result = await testOllamaEmbedding(baseUrl, model, { fetchImpl: this.deps.fetchImpl })
      await this.recordUsage({
        id: randomUUID(),
        timestamp: Date.now(),
        purpose: 'test-embedding',
        providerId: 'ollama-local',
        model: result.model ?? model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        latencyMs: result.latencyMs,
        success: result.ok,
        errorKind: result.errorKind
      })
      return result
    }

    const targetId =
      typeof input.providerId === 'string' && input.providerId.trim()
        ? input.providerId.trim()
        : this.roles.remoteEmbeddingProviderId
    const provider = targetId ? this.providers.find((p) => p.id === targetId) : undefined
    if (!provider) {
      return { ok: false, latencyMs: 0, error: '未选择云端 Embedding 模型配置', errorKind: 'bad_request' }
    }
    const result = await testEmbeddingConnection(provider, { fetchImpl: this.deps.fetchImpl })
    await this.recordUsage({
      id: randomUUID(),
      timestamp: Date.now(),
      purpose: 'test-embedding',
      providerId: provider.id,
      model: result.model ?? provider.model,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      latencyMs: result.latencyMs,
      success: result.ok,
      errorKind: result.errorKind
    })
    return result
  }

  private async runConnectionTest(
    providerId: string,
    purpose: 'test-chat' | 'test-vision',
    testFn: (provider: AiProviderProfile, options?: AiRequestOptions) => Promise<AiTestResult>
  ): Promise<AiTestResult> {
    const provider = this.providers.find((p) => p.id === providerId)
    if (!provider) return { ok: false, latencyMs: 0, error: '未找到该模型配置', errorKind: 'bad_request' }
    const result = await testFn(provider, { fetchImpl: this.deps.fetchImpl })
    await this.recordUsage({
      id: randomUUID(),
      timestamp: Date.now(),
      purpose,
      providerId: provider.id,
      model: result.model ?? provider.model,
      promptTokens: result.usage?.promptTokens ?? 0,
      completionTokens: result.usage?.completionTokens ?? 0,
      totalTokens: result.usage?.totalTokens ?? 0,
      latencyMs: result.latencyMs,
      success: result.ok,
      errorKind: result.errorKind
    })
    return result
  }

  public async testConnection(providerId: string): Promise<AiTestResult> {
    return this.runConnectionTest(providerId, 'test-chat', testChatConnection)
  }

  public async testVision(providerId: string): Promise<AiTestResult> {
    return this.runConnectionTest(providerId, 'test-vision', testVisionConnection)
  }

  public exportForBackup(): { providers: AiProviderProfile[]; roles: AiRoleAssignments } {
    return {
      providers: this.providers.map((p) => ({ ...p })),
      roles: { ...this.roles }
    }
  }

  public async importFromBackup(
    data: { providers: AiProviderProfile[]; roles: AiRoleAssignments },
    mode: 'merge' | 'overwrite'
  ): Promise<void> {
    return this.serializeWrite(async () => {
      if (mode === 'merge') {
        this.assertWritableConfig()
      }
      if (!this.deps.isEncryptionAvailable()) {
        throw new Error('系统安全加密存储不可用，无法导入 AI 配置')
      }
      const incoming = (data.providers ?? []).map((p) => {
        const normalized = normalizeProviderInput(p, undefined, () => `ai-${randomUUID().slice(0, 8)}`)
        return {
          ...normalized,
          createdAt: Number(p.createdAt) || Date.now(),
          updatedAt: Number(p.updatedAt) || Date.now()
        }
      })
      let nextProviders: AiProviderProfile[]
      let nextRoles: AiRoleAssignments
      if (mode === 'overwrite') {
        nextProviders = incoming
        nextRoles = { ...DEFAULT_ROLES, ...(data.roles ?? {}) }
      } else {
        const byId = new Map(this.providers.map((p) => [p.id, p]))
        for (const item of incoming) {
          byId.set(item.id, item)
        }
        nextProviders = [...byId.values()]
        nextRoles = {
          ...this.roles,
          chatProviderId: this.roles.chatProviderId || data.roles?.chatProviderId || null
        }
      }
      await this.commitConfig(nextProviders, nextRoles, { clearUnreadableFlag: mode === 'overwrite' })
    })
  }
}
