import { app, BrowserWindow, dialog, globalShortcut, nativeImage, net, Notification, safeStorage, shell } from 'electron'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import type { KbAgentProgress } from '@doujiao/plugin-sdk'
import { AgentClient } from './agents/client.ts'
import { summarizeAgentSessionPrompt } from './agents/summarize.ts'
import { lstat, readFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import {
  MAX_DIRECTORY_INGEST_FILES,
  MAX_INGEST_BATCH_FILES,
  type KbAskRequest,
  type KbAskResult,
  type KbCancelAskResult,
  type KbCategoryOrganizeResult,
  type KbChatSession,
  type KbChatSessionSummary,
  type KbConfig,
  type KbConfigPatch,
  type KbConnectorConfig,
  type KbConnectorInput,
  type KbConnectorPlanResult,
  type KbConnectorPreviewResult,
  type KbConnectorProgressEvent,
  type KbConnectorRemoteItem,
  type KbConnectorSyncState,
  type KbConnectorSyncResultSummary,
  type KbConnectorTestResult,
  type KbConnectorView,
  type KbDirectoryBatchIngestRequest,
  type KbDirectoryBatchIngestResult,
  type KbDirectoryScanResult,
  type KbDirectorySelectionResult,
  type KbDirectorySelectScanResult,
  type KbFileIngestMode,
  type KbIndexStatus,
  type KbIngestResult,
  type KbJobRecord,
  type KbMetaFile,
  type KbModelImportOptions,
  type KbModelImportResult,
  type KbModelStatus,
  type KbPendingEntry,
  type KbPrivacy,
  type KbProgressEvent,
  type KbPromoteSummaryInput,
  type KbRemapRootSelectionResult,
  type KbRenameCategoryRequest,
  type KbRenameTagRequest,
  type KbReprocessResult,
  type KbSearchHit,
  type KbSearchRequest,
  type KbSearchResponse,
  type KbSourceEntryStatus,
  type KbSourceRemapApplyResult,
  type KbSourceRemapMapping,
  type KbSourceSyncOptions,
  type KbSourceSyncResult,
  type KbSourceSyncState,
  type KbSourceType,
  type KbSpaceConfig,
  type KbStatusResponse,
  type KbSummarizeSearchRequest,
  type KbSummarizeSearchResult,
  type KbSupersedeResult,
  type KbTagOrganizeResult,
  type KbTaxonomyResponse,
  type KbTimelineRequest,
  type KbTimelineResponse,
  type KbTopicEvolutionResponse
} from '../../shared/kb.ts'
import {
  DEFAULT_LOCAL_EMBEDDING_MODEL_ID,
  DEFAULT_OLLAMA_BASE_URL,
  isValidLocalEmbeddingModelId,
  type LocalEmbeddingModelId,
  type OllamaGpuStatus
} from '../../shared/ai-service.ts'
import { AiService } from '../ai/ai-service.ts'
import type { AiServiceCore } from '../ai/ai-service-core.ts'
import { getOllamaModelRuntime } from '../ai/ollama-embed.ts'
import { PluginViewContainerManager } from '../container/plugin-view.ts'
import { ScreenshotService } from '../services/screenshot-service.ts'
import { systemClipboard } from '../services/system-clipboard.ts'
import { workspaceChild } from '../services/workspace-path.ts'
import { WorkspaceService } from '../services/workspace-service.ts'
import { CardWindowManager } from './card-window.ts'
import { extractKbIngestArgs, IngestArgBatcher } from './capture-core.ts'
import { KbChatStore } from './chat-store.ts'
import { scanDirectoryForKbIngest, validateSafeTargetDirectory } from './directory-ingest.ts'
import { BGE_DIMS, BGE_MODEL_ID, EmbeddingModelManager, getLocalEmbeddingModelSpec } from './embedding-models.ts'
import { normalizeParsedFrontMatter, parseEntryMarkdown } from './entry-writer.ts'
import { detectImageMime, type ImageResizer } from './image-prep.ts'
import { KbJobManager } from './jobs.ts'
import { initKbDirectory, KbConfigStore, validateSpaces, type KbBackupPayload } from './kb-config.ts'
import { KbIngestPipeline } from './kb-ingest-pipeline.ts'
import { collectPendingEntries } from './pending-entries.ts'
import {
  RAG_MIN_VECTOR_SCORE,
  askKnowledgeBaseStream,
  promoteSummaryToChat,
  summarizeSearchResultsStream,
  type RagAiClient
} from './rag.ts'
import { markEntrySuperseded } from './relations.ts'
import { syncContextMenuRegistry } from './shell-menu-core.ts'
import {
  applySourceRemap as applySourceRemapCore,
  detectCloudSyncWarning,
  previewSourceRemap as previewSourceRemapCore
} from './source-remap.ts'
import {
  scanSourceSyncStatuses,
  syncSourceEntriesBatch,
  syncSourceEntry,
  type KbSourceSyncDeps
} from './source-sync.ts'
import { buildKbTaxonomy, renameOrMergeCategory, renameOrMergeTag } from './taxonomy.ts'
import { buildGlobalTimeline, buildTopicEvolution } from './timeline.ts'
import { recentRecords, type DirectSource } from './recent-records.ts'
import { KbWorkerClient, type KbEmbeddingMode, type KbReloadModelParams } from './worker-client.ts'
import { KbConnectorStore, normalizeBaseUrl } from './connectors/connector-store.ts'
import { KbConnectorSyncService } from './connectors/connector-sync.ts'
import {
  ConnectorAuthError,
  ConnectorHttpError,
  KbConnectorHttpClient
} from './connectors/connector-http.ts'
import { KbConfluenceClient } from './connectors/confluence/client.ts'
import { KbJiraClient } from './connectors/jira/client.ts'
import { buildConfluenceCql, buildJiraJql } from './connectors/queries.ts'
import { parseConfluenceRef, parseJiraRef } from './connectors/url-forms.ts'
import {
  importRemoteEntry,
  scanLegacyRemoteEntries,
  scanRemoteEntries,
  type ExistingRemoteEntry
} from './connectors/connector-import.ts'

const execFileAsync = promisify(execFile)
const MAX_DATA_URL_LENGTH = 48 * 1024 * 1024
const MAX_CLIPBOARD_TEXT_BYTES = 2 * 1024 * 1024
const CONSENT_DECLINE_COOLDOWN_MS = 10_000
const EMBEDDING_CONSENT_DECLINE_COOLDOWN_MS = 5 * 60_000
const BATCH_INGEST_CONCURRENCY = 3
const OLLAMA_PROBE_CACHE_TTL_MS = 15_000
const MAX_ENTRY_PROBE_BYTES = 10 * 1024 * 1024
const SEARCH_QUICK_HASH_MAX_BYTES = 2 * 1024 * 1024
const APPROVED_INGEST_DIR_TTL_MS = 30 * 60 * 1000
const MAX_APPROVED_INGEST_DIRS = 50
const DANGEROUS_SOURCE_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.scr', '.msi', '.ps1', '.vbs', '.vbe', '.js', '.jse',
  '.wsf', '.wsh', '.lnk', '.reg', '.hta', '.cpl', '.jar', '.pif'
])

function isSafeStorageAvailable(): boolean {
  try {
    if (!safeStorage.isEncryptionAvailable()) return false
    if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') return false
    return true
  } catch {
    return false
  }
}

function normalizeApprovedDirKey(realDir: string): string {
  const cleaned = realDir.replace(/[\\/]+$/, '')
  const normalized = /^[a-zA-Z]:$/.test(cleaned) ? `${cleaned}\\` : cleaned || realDir
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

async function computeFileSha256Stream(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function normalizeRelEntryPath(relativePath: string): string {
  return typeof relativePath === 'string' ? relativePath.replace(/\\/g, '/').replace(/^\/+/, '').trim() : ''
}

function assertSafeKbEntryPath(rootDir: string, relativePath: string): { cleanRel: string; entryAbs: string } {
  const cleanRel = normalizeRelEntryPath(relativePath)
  if (!cleanRel) {
    throw new Error('知识库条目路径无效')
  }
  const parts = cleanRel.split('/').filter(Boolean)
  if (
    parts.length === 0 ||
    parts.some((seg) => seg === '.' || seg === '..' || seg.startsWith('.')) ||
    /^assets$/i.test(parts[0])
  ) {
    throw new Error('不允许访问内部目录或附件目录')
  }
  const entryAbs = workspaceChild(rootDir, cleanRel, false)
  return { cleanRel, entryAbs }
}

function getDefaultKbRootDir(): string {
  try {
    return join(app.getPath('documents'), '豆角知识库')
  } catch {
    return join(app.getPath('userData'), '豆角知识库')
  }
}

function isLocalhostHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

const resizeWithNativeImage: ImageResizer = async (bytes, maxEdge, mimeType) => {
  const img = nativeImage.createFromBuffer(bytes)
  if (img.isEmpty()) {
    return { bytes, mimeType }
  }
  const { width, height } = img.getSize()
  const longest = Math.max(width, height)
  if (longest <= maxEdge || longest <= 0) {
    return { bytes, mimeType }
  }
  const scale = maxEdge / longest
  const targetWidth = Math.max(1, Math.round(width * scale))
  const targetHeight = Math.max(1, Math.round(height * scale))
  const resized = img.resize({ width: targetWidth, height: targetHeight, quality: 'good' })
  if (mimeType === 'image/jpeg') {
    return { bytes: resized.toJPEG(90), mimeType: 'image/jpeg' }
  }
  return { bytes: resized.toPNG(), mimeType: 'image/png' }
}

async function readClipboardFilePaths(): Promise<string[]> {
  const paths: string[] = []
  try {
    const fileBuffer = await systemClipboard().readBuffer('FileNameW')
    if (fileBuffer && fileBuffer.length >= 2) {
      const decoded = fileBuffer
        .toString('ucs2')
        .split('\0')
        .map((s) => s.trim())
        .filter(Boolean)
      paths.push(...decoded)
    }
  } catch {
    // Ignore FileNameW probe failure
  }

  if (paths.length > 0 && process.platform === 'win32') {
    // Windows FileNameW only retains the first entry on multi-file copy; query FileDropList for the full list.
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; (Get-Clipboard -Format FileDropList).FullName'
        ],
        { encoding: 'utf8', timeout: 2000, windowsHide: true }
      )
      const dropPaths = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
      if (dropPaths.length > 0) {
        return dropPaths
      }
    } catch {
      // Fall back to FileNameW path(s)
    }
  }

  return paths
}

async function filterRegularFiles(candidates: string[]): Promise<string[]> {
  const valid: string[] = []
  for (const filePath of candidates) {
    try {
      const info = await lstat(filePath)
      if (!info.isSymbolicLink() && info.isFile()) {
        valid.push(filePath)
      }
    } catch {
      // Skip unreadable/non-existent paths
    }
  }
  return valid
}

function decodeImageDataUrl(dataUrl: string): Buffer {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/') || dataUrl.length > MAX_DATA_URL_LENGTH) {
    throw new Error('图片数据无效或超出大小限制')
  }
  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i)
  if (match) {
    const bytes = Buffer.from(match[2], 'base64')
    if (detectImageMime(bytes)) {
      return bytes
    }
  }
  const img = nativeImage.createFromDataURL(dataUrl)
  if (img.isEmpty()) {
    throw new Error('图片格式无效或已损坏')
  }
  const png = img.toPNG()
  if (!detectImageMime(png)) {
    throw new Error('不支持的图片格式（仅支持 PNG / JPEG / GIF / WebP）')
  }
  return png
}

function toIngestResult(job: KbJobRecord): KbIngestResult {
  return {
    jobId: job.id,
    state: job.state,
    ...(job.writtenPath ? { writtenPath: job.writtenPath } : {})
  }
}

async function readKbMetaFile(rootDir: string): Promise<KbMetaFile | null> {
  try {
    const raw = await readFile(join(rootDir, '.kb', 'kb.json'), 'utf8')
    const parsed = JSON.parse(raw) as Partial<KbMetaFile> | null
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.version === 1 &&
      typeof parsed.kbId === 'string' &&
      parsed.kbId.trim().length > 0
    ) {
      return parsed as KbMetaFile
    }
  } catch {
    // Missing or corrupt kb.json
  }
  return null
}

/**
 * Host singleton orchestrating knowledge base initialization, global capture shortcuts,
 * Explorer context menu sync & `--kb-ingest` batching, cloud AI consent, indexing worker,
 * embedding model management, and ingestion pipelines.
 */
export class KbService {
  private static instance: KbService | null = null
  private readonly configStore: KbConfigStore
  private readonly modelsBaseDir: string
  private readonly modelManagers = new Map<LocalEmbeddingModelId, EmbeddingModelManager>()
  private activeLocalModelId: LocalEmbeddingModelId = DEFAULT_LOCAL_EMBEDDING_MODEL_ID
  private ollamaRuntimeCache: {
    key: string
    at: number
    data: {
      online: boolean
      installed: boolean
      canonicalName: string
      digest: string
      gpu?: OllamaGpuStatus
      error?: string
    }
  } | null = null
  private readonly cardWindow = new CardWindowManager()
  private mainWindow: BrowserWindow | null = null
  private aiCore: AiServiceCore | null = null
  private jobManager: KbJobManager | null = null
  private chatStore: KbChatStore | null = null
  private pipeline: KbIngestPipeline | null = null
  private workerClient: KbWorkerClient | null = null
  private unsubscribeWorkerProgress: (() => void) | null = null
  private argBatcher: IngestArgBatcher | null = null
  private initPromise: Promise<void> | null = null
  private initialized = false
  private started = false
  private disposed = false
  private registeredClipboardShortcut: string | null = null
  private registeredScreenshotShortcut: string | null = null
  private shortcutStatus = { clipboardOk: false, screenshotOk: false }
  private consentLock: Promise<boolean> | null = null
  private dirSwitchLock: Promise<unknown> = Promise.resolve()
  private recentConsentDeclines = new Map<string, number>()
  private approvedIngestDirs = new Map<string, number>()
  private pendingDirectoryIngestDir: string | null = null
  private batchIngestInFlight = false
  private activeIngestCount = 0
  private readonly progressListeners = new Set<(event: KbProgressEvent) => void>()
  private readonly activeRagRequests = new Map<string, AbortController>()
  private activeEmbeddingKey: string | null = null
  private embeddingSyncQueue: Promise<void> = Promise.resolve()
  private workerEpoch = 0
  private workerStartPromise: Promise<void> | null = null
  private readonly pendingIndexPaths = new Set<string>()
  private sourceStatusesCache: { at: number; rootDir: string; data: import('../../shared/kb.ts').KbSourceEntryStatus[] } | null = null
  private readonly connectorStore: KbConnectorStore
  private readonly connectorSync: KbConnectorSyncService
  private connectorInitPromise: Promise<void> | null = null
  private connectorStoreReady = false
  private readonly connectorProgressListeners = new Set<(event: KbConnectorProgressEvent) => void>()
  private readonly agentProgressListeners = new Set<(event: KbAgentProgress) => void>()
  private agentClient?: AgentClient

  private constructor() {
    const userData = app.getPath('userData')
    this.configStore = new KbConfigStore({
      configPath: join(userData, 'kb-config.json'),
      defaultRootDir: getDefaultKbRootDir()
    })
    this.modelsBaseDir = join(userData, 'kb-embedding-models')
    this.connectorStore = new KbConnectorStore({
      configPath: join(userData, 'kb-connectors.json'),
      encrypt: (plain) => {
        if (!isSafeStorageAvailable()) throw new Error('安全凭据存储不可用，无法保存连接器凭据')
        return safeStorage.encryptString(plain).toString('base64')
      },
      decrypt: (cipher) => {
        if (!isSafeStorageAvailable()) throw new Error('安全凭据存储不可用')
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cipher)) throw new Error('密文格式无效')
        return safeStorage.decryptString(Buffer.from(cipher, 'base64'))
      }
    })
    this.connectorSync = new KbConnectorSyncService({
      store: this.connectorStore,
      rootDirProvider: () => this.configStore.getConfig().rootDir,
      httpFactory: (cfg, secret) => this.buildConnectorHttp(cfg, secret),
      maxAttachmentBytes: () => this.configStore.getConfig().maxAttachmentBytes,
      onEntryUpdated: (relativePath) => {
        this.enqueueIndex(relativePath)
      },
      onProgress: (event) => {
        for (const listener of this.connectorProgressListeners) {
          try {
            listener(event)
          } catch {
            // isolate subscriber exceptions
          }
        }
      },
      onReprocessAi: async (relativePath) => {
        const result = await this.reprocessEntry(relativePath)
        return result.updated
      }
    })
    WorkspaceService.getInstance().setScopeResolver('knowledge-base', () => this.configStore.getConfig().rootDir)
  }

  public static getInstance(): KbService {
    if (!KbService.instance) {
      KbService.instance = new KbService()
    }
    return KbService.instance
  }

  private emitProgress(event: KbProgressEvent): void {
    for (const listener of this.progressListeners) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber exceptions
      }
    }
  }

  public onProgress(listener: (event: KbProgressEvent) => void): () => void {
    this.progressListeners.add(listener)
    return () => {
      this.progressListeners.delete(listener)
    }
  }

  private async disposeWorkerClient(): Promise<void> {
    this.workerEpoch += 1
    this.unsubscribeWorkerProgress?.()
    this.unsubscribeWorkerProgress = null
    this.activeEmbeddingKey = null
    const client = this.workerClient
    this.workerClient = null
    if (client) {
      await client.stop().catch(() => {})
    }
  }

  private async ensureWorkerStarted(): Promise<KbWorkerClient> {
    if (this.disposed) {
      throw new Error('KbService is disposed')
    }
    if (!this.workerClient) {
      await this.startWorker()
    }
    if (!this.workerClient) {
      throw new Error('kb-worker 尚未就绪')
    }
    return this.workerClient
  }

  private getModelManager(modelId: LocalEmbeddingModelId = this.activeLocalModelId): EmbeddingModelManager {
    let mgr = this.modelManagers.get(modelId)
    if (!mgr) {
      mgr = new EmbeddingModelManager(this.modelsBaseDir, {
        modelId,
        fetchImpl: (input, init) => net.fetch(input as any, init as any),
        onProgress: (status) => {
          if (modelId === this.activeLocalModelId) {
            this.emitProgress({ type: 'model', status })
          }
        }
      })
      this.modelManagers.set(modelId, mgr)
    }
    return mgr
  }

  private async resolveActiveLocalModelId(): Promise<LocalEmbeddingModelId> {
    const aiCore = this.aiCore ?? (await AiService.ready())
    const status = await aiCore.getStatus()
    const id = isValidLocalEmbeddingModelId(status.roles.localEmbeddingModelId)
      ? status.roles.localEmbeddingModelId
      : DEFAULT_LOCAL_EMBEDDING_MODEL_ID
    this.activeLocalModelId = id
    return id
  }

  private async inspectOllamaRuntime(
    baseUrl: string,
    model: string,
    force = false
  ): Promise<{
    online: boolean
    installed: boolean
    canonicalName: string
    digest: string
    gpu?: OllamaGpuStatus
    error?: string
  }> {
    const key = `${baseUrl}|${model}`
    const now = Date.now()
    if (!force && this.ollamaRuntimeCache && this.ollamaRuntimeCache.key === key && now - this.ollamaRuntimeCache.at < OLLAMA_PROBE_CACHE_TTL_MS) {
      return this.ollamaRuntimeCache.data
    }
    const data = await getOllamaModelRuntime(baseUrl, model, {
      fetchImpl: (input, init) => net.fetch(input as any, init as any)
    })
    this.ollamaRuntimeCache = { key, at: now, data }
    return data
  }

  private async resolveWorkerEmbeddingConfig(): Promise<{
    key: string
    params: {
      modelsBaseDir: string
      embeddingMode: KbEmbeddingMode
      embeddingModel: string
      dims?: number
    }
  }> {
    const aiCore = this.aiCore ?? (await AiService.ready())
    const status = await aiCore.getStatus()
    if (status.roles.embeddingMode === 'ollama') {
      const ollamaCfg = aiCore.resolveOllamaEmbeddingConfig()
      if (!ollamaCfg) {
        return {
          key: 'none:ollama-unconfigured',
          params: {
            modelsBaseDir: this.modelsBaseDir,
            embeddingMode: 'none',
            embeddingModel: BGE_MODEL_ID,
            dims: BGE_DIMS
          }
        }
      }
      const runtime = await this.inspectOllamaRuntime(ollamaCfg.baseUrl, ollamaCfg.model)
      if (!runtime.online || !runtime.installed) {
        return {
          key: 'none:ollama-unavailable',
          params: {
            modelsBaseDir: this.modelsBaseDir,
            embeddingMode: 'none',
            embeddingModel: `ollama:${ollamaCfg.model}`,
            dims: 0
          }
        }
      }
      const digestShort = runtime.digest.replace(/^sha256:/, '').slice(0, 12)
      const modelKey = digestShort
        ? `ollama:${runtime.canonicalName}@${digestShort}`
        : `ollama:${runtime.canonicalName}`
      return {
        key: `ollama:${ollamaCfg.baseUrl}:${modelKey}`,
        params: {
          modelsBaseDir: this.modelsBaseDir,
          embeddingMode: 'ollama',
          embeddingModel: modelKey
        }
      }
    }
    if (status.roles.embeddingMode === 'remote') {
      const provider = aiCore.resolveRemoteEmbeddingProvider()
      if (provider) {
        return {
          key: `remote:${provider.id}:${provider.model}`,
          params: {
            modelsBaseDir: this.modelsBaseDir,
            embeddingMode: 'remote',
            embeddingModel: provider.model
          }
        }
      }
      return {
        key: 'none:remote-unconfigured',
        params: {
          modelsBaseDir: this.modelsBaseDir,
          embeddingMode: 'none',
          embeddingModel: BGE_MODEL_ID,
          dims: BGE_DIMS
        }
      }
    }
    const spec = getLocalEmbeddingModelSpec(status.roles.localEmbeddingModelId)
    this.activeLocalModelId = spec.id
    return {
      key: `local:${spec.id}`,
      params: {
        modelsBaseDir: this.modelsBaseDir,
        embeddingMode: 'local',
        embeddingModel: spec.id,
        dims: spec.dims
      }
    }
  }

  private async startWorker(): Promise<void> {
    if (this.disposed) return
    if (this.workerStartPromise) {
      return this.workerStartPromise
    }
    const run = (async () => {
      if (this.disposed || this.workerClient) return
      const epoch = this.workerEpoch
      const cfg = this.configStore.getConfig()
      const meta = await readKbMetaFile(cfg.rootDir)
      const resolved = await this.resolveWorkerEmbeddingConfig()
      let key = resolved.key
      let params = resolved.params
      if (params.embeddingMode === 'remote') {
        const aiCoreForConsent = await AiService.ready()
        if (!(await this.ensureRemoteEmbeddingConsent(aiCoreForConsent))) {
          key = 'none:remote-embedding-consent'
          params = {
            modelsBaseDir: this.modelsBaseDir,
            embeddingMode: 'none',
            embeddingModel: params.embeddingModel,
            dims: 0
          }
        }
      }
      if (this.disposed || epoch !== this.workerEpoch) return

      const client = new KbWorkerClient({
        requestTimeoutMs: 90_000,
        remoteEmbed: async ({ kind, texts }) => {
          const ai = await AiService.ready()
          const result = await ai.embed(texts, { kind })
          return result.vectors
        }
      })
      const unsubscribe = client.onProgress((status) => {
        this.emitProgress({ type: 'index', status })
      })
      try {
        await client.start({
          rootDir: cfg.rootDir,
          kbId: meta?.kbId ?? '',
          modelsBaseDir: params.modelsBaseDir,
          embeddingMode: params.embeddingMode,
          embeddingModel: params.embeddingModel,
          ...(params.dims !== undefined ? { dims: params.dims } : {})
        })
        if (this.disposed || epoch !== this.workerEpoch) {
          unsubscribe()
          await client.dispose().catch(() => {})
          return
        }
        this.workerClient = client
        this.unsubscribeWorkerProgress = unsubscribe
        this.activeEmbeddingKey = key
        this.flushPendingIndexPaths(client)
      } catch (err) {
        unsubscribe()
        this.activeEmbeddingKey = null
        await client.dispose().catch(() => {})
        throw err
      }
    })().finally(() => {
      if (this.workerStartPromise === run) {
        this.workerStartPromise = null
      }
    })

    this.workerStartPromise = run
    await run
  }

  private async syncWorkerEmbeddingModel(force = false): Promise<void> {
    const run = this.embeddingSyncQueue.then(
      () => this.runSyncWorkerEmbeddingModel(force),
      () => this.runSyncWorkerEmbeddingModel(force)
    )
    this.embeddingSyncQueue = run.catch(() => {})
    return run
  }

  private async runSyncWorkerEmbeddingModel(force = false): Promise<void> {
    if (this.disposed) return
    if (force) {
      this.ollamaRuntimeCache = null
    }
    if (!this.workerClient) {
      await this.startWorker()
      return
    }
    const { key, params } = await this.resolveWorkerEmbeddingConfig()
    if (!force && key === this.activeEmbeddingKey) return
    if (params.embeddingMode === 'remote') {
      const aiCoreForConsent = await AiService.ready()
      if (!(await this.ensureRemoteEmbeddingConsent(aiCoreForConsent))) return
    }
    const client = this.workerClient
    await client.reloadModel(params as KbReloadModelParams)
    if (this.workerClient === client && !this.disposed) {
      this.activeEmbeddingKey = key
    }
  }

  private enqueueIndex(relativePath: string): void {
    if (this.workerClient && !this.workerClient.isCircuitBroken()) {
      void this.workerClient.enqueueFile(relativePath, 'ingest')
    } else if (this.pendingIndexPaths.size < 5000) {
      this.pendingIndexPaths.add(relativePath)
    }
  }

  private flushPendingIndexPaths(client: KbWorkerClient): void {
    if (this.pendingIndexPaths.size === 0) return
    const pending = [...this.pendingIndexPaths]
    this.pendingIndexPaths.clear()
    for (const relPath of pending) {
      void client.enqueueFile(relPath, 'ingest')
    }
  }

  private buildPipeline(aiCore: AiServiceCore): KbIngestPipeline {
    const cfg = this.configStore.getConfig()
    this.jobManager = new KbJobManager(cfg.rootDir, {
      trashItem: (absPath) => shell.trashItem(absPath)
    })
    this.chatStore = new KbChatStore(cfg.rootDir)

    return new KbIngestPipeline({
      configStore: this.configStore,
      jobManager: this.jobManager,
      resizeImage: resizeWithNativeImage,
      ai: {
        chat: (purpose, request) => aiCore.chat(purpose, request),
        hasVisionProvider: () => aiCore.resolveVisionProvider() !== null,
        ensureCloudConsent: (opts) => this.ensureCloudConsent(aiCore, opts?.isImage === true)
      },
      searchForRelations: (req) => this.searchRaw(req),
      getRelationMinSimilarity: () => this.resolveRelationMinSimilarity(),
      confirmCard: (payload) => this.cardWindow.enqueueCard(payload),
      updateCard: (payload) => this.cardWindow.updateCard(payload),
      onEntryWritten: (relativePath) => {
        this.invalidateSourceStatusesCache()
        this.enqueueIndex(relativePath)
      },
      onEntriesChanged: (paths) => {
        this.invalidateSourceStatusesCache()
        for (const p of paths) this.enqueueIndex(p)
      },
      onOpenEntry: async (relativePath, heading) => {
        try {
          await this.openEntry(relativePath, heading)
        } catch (err) {
          console.warn('[KbService] 打开已有条目失败:', err)
        }
      }
    })
  }

  private requireChatStore(): KbChatStore {
    if (!this.chatStore) {
      this.chatStore = new KbChatStore(this.configStore.getConfig().rootDir)
    }
    return this.chatStore
  }

  /**
   * Resolve the RAG relevance-gate threshold for the active embedding backend.
   * Local bge int8 vectors are calibrated at 0.45; remote high-dim embeddings
   * baseline higher, so use a stricter gate. TODO: calibrate both against the
   * 50-query recall benchmark (kb-benchmark.test.mjs) with real user corpora.
   */
  private resolveRagMinScore(): number {
    if (this.activeEmbeddingKey?.startsWith('local:')) {
      const id = this.activeEmbeddingKey.slice('local:'.length)
      return getLocalEmbeddingModelSpec(id).ragMinVectorScore
    }
    if (this.activeEmbeddingKey?.startsWith('ollama:') || this.activeEmbeddingKey?.startsWith('remote:')) {
      return 0.5
    }
    return RAG_MIN_VECTOR_SCORE
  }

  private resolveRelationMinSimilarity(): number {
    if (this.activeEmbeddingKey?.startsWith('local:')) {
      const id = this.activeEmbeddingKey.slice('local:'.length)
      return getLocalEmbeddingModelSpec(id).relationMinSimilarity
    }
    if (this.activeEmbeddingKey?.startsWith('ollama:') || this.activeEmbeddingKey?.startsWith('remote:')) {
      return 0.68
    }
    return 0.65
  }

  private buildRagAiClient(aiCore: AiServiceCore): RagAiClient {    return {
      chat: (purpose, request, options) => aiCore.chat(purpose, request, options),
      chatStream: (purpose, request, onDelta, options) => aiCore.chatStream(purpose, request, onDelta, options)
    }
  }

  private buildSourceSyncDeps(aiCore: AiServiceCore): KbSourceSyncDeps {
    return {
      configStore: this.configStore,
      ai: {
        chat: (purpose, request) => aiCore.chat(purpose, request),
        hasVisionProvider: () => aiCore.resolveVisionProvider() !== null,
        ensureCloudConsent: (opts) => this.ensureCloudConsent(aiCore, opts?.isImage === true)
      },
      resizeImage: resizeWithNativeImage,
      onEntryUpdated: (relativePath) => {
        this.enqueueIndex(relativePath)
      }
    }
  }

  private abortAllRagRequests(): void {
    for (const controller of this.activeRagRequests.values()) {
      try {
        controller.abort()
      } catch {
        // Ignore abort errors
      }
    }
    this.activeRagRequests.clear()
  }

  private async searchRaw(request: KbSearchRequest): Promise<KbSearchResponse> {
    if (!this.workerClient) {
      return { mode: 'fts-only', hits: [], tookMs: 0 }
    }
    try {
      return await this.workerClient.search({
        query: request.query,
        filters: request.filters,
        limit: request.limit
      })
    } catch {
      return { mode: 'fts-only', hits: [], tookMs: 0 }
    }
  }

  private async enrichFileHitSource(
    rootDir: string,
    hit: KbSearchHit
  ): Promise<{ sourcePath?: string; sourceMode?: KbFileIngestMode; sourceSyncState?: KbSourceSyncState }> {
    try {
      const { entryAbs } = assertSafeKbEntryPath(rootDir, hit.path)
      const entryStat = await lstat(entryAbs)
      if (entryStat.isSymbolicLink() || !entryStat.isFile() || entryStat.size > MAX_ENTRY_PROBE_BYTES) {
        return {}
      }
      const md = await readFile(entryAbs, 'utf8')
      const { frontMatter: rawFm } = parseEntryMarkdown(md)
      const fm = normalizeParsedFrontMatter(rawFm)
      if (fm.source.type !== 'file') return {}
      const sourcePath = typeof fm.source.path === 'string' ? fm.source.path.trim() : ''
      if (!sourcePath) return {}

      const sourceMode: KbFileIngestMode =
        fm.source.mode === 'copy' || fm.source.mode === 'link' ? fm.source.mode : fm.attachment ? 'copy' : 'link'

      let sourceSyncState: KbSourceSyncState = 'missing'
      if (isAbsolute(sourcePath) && !/^(?:\\\\|\/\/)/.test(sourcePath)) {
        try {
          const srcStat = await lstat(sourcePath)
          if (!srcStat.isSymbolicLink() && srcStat.isFile()) {
            const currentMtime = Math.round(srcStat.mtimeMs)
            const currentSize = srcStat.size
            if (
              fm.source.mtime !== undefined &&
              currentMtime === fm.source.mtime &&
              fm.source.size !== undefined &&
              currentSize === fm.source.size
            ) {
              sourceSyncState = 'synced'
            } else if (
              fm.source.size !== undefined &&
              currentSize === fm.source.size &&
              currentSize <= SEARCH_QUICK_HASH_MAX_BYTES &&
              fm.source.sha256
            ) {
              const actualSha256 = await computeFileSha256Stream(sourcePath)
              sourceSyncState = actualSha256 === fm.source.sha256 ? 'synced' : 'modified'
            } else {
              sourceSyncState = 'modified'
            }
          }
        } catch {
          sourceSyncState = 'missing'
        }
      }

      return { sourcePath, sourceMode, sourceSyncState }
    } catch {
      return {}
    }
  }

  private async resolveVerifiedSourceFilePath(relativePath: string): Promise<string> {
    await this.ensureInitialized()
    const cfg = this.configStore.getConfig()
    const { entryAbs } = assertSafeKbEntryPath(cfg.rootDir, relativePath)

    let entryStat
    try {
      entryStat = await lstat(entryAbs)
    } catch {
      throw new Error('未找到对应的知识库条目')
    }
    if (entryStat.isSymbolicLink() || !entryStat.isFile() || entryStat.size > MAX_ENTRY_PROBE_BYTES) {
      throw new Error('知识库条目文件无效')
    }

    const md = await readFile(entryAbs, 'utf8')
    const { frontMatter: rawFm } = parseEntryMarkdown(md)
    const fm = normalizeParsedFrontMatter(rawFm)
    if (fm.source.type !== 'file' || typeof fm.source.path !== 'string' || !fm.source.path.trim()) {
      throw new Error('该条目未关联本地源文件')
    }

    const sourcePath = fm.source.path.trim()
    if (!isAbsolute(sourcePath) || /^(?:\\\\|\/\/)/.test(sourcePath)) {
      throw new Error('仅支持打开本地绝对路径的源文件')
    }
    let srcStat
    try {
      srcStat = await lstat(sourcePath)
    } catch {
      throw new Error('源文件不存在或无法访问')
    }
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
      throw new Error('源文件不存在或不是普通文件')
    }

    return sourcePath
  }

  private async ensureCloudConsent(aiCore: AiServiceCore, isImage: boolean): Promise<boolean> {
    const provider = isImage ? aiCore.resolveVisionProvider() : aiCore.resolveChatProvider()
    if (!provider) {
      // No provider configured yet: let classifyWithFallback mark entry pending instead of misreporting refusal.
      return true
    }
    if (isLocalhostHost(provider.baseUrl)) {
      return true
    }

    let origin: string
    try {
      origin = new URL(provider.baseUrl).origin
    } catch {
      return false
    }
    const modelKey = `${origin}|${provider.model}`
    if (this.configStore.hasCloudConsent(modelKey)) {
      return true
    }

    const runPrompt = async (): Promise<boolean> => {
      if (this.configStore.hasCloudConsent(modelKey)) {
        return true
      }
      const declinedAt = this.recentConsentDeclines.get(modelKey)
      if (declinedAt !== undefined && Date.now() - declinedAt < CONSENT_DECLINE_COOLDOWN_MS) {
        return false
      }

      const parentWin =
        this.mainWindow && !this.mainWindow.isDestroyed() && this.mainWindow.isVisible() ? this.mainWindow : undefined
      const options: Electron.MessageBoxOptions = {
        type: 'question',
        title: '首次启用云端 AI 整理',
        message: '是否允许将非私密收录内容发送至云端模型进行分类与总结？',
        detail: [
          `目标模型：${provider.name}（${provider.model}）`,
          `接口地址：${origin}`,
          '',
          '• 标记为「私密」或检测到密钥/令牌的内容绝不会发送到云端。',
          '• 随时可在知识库设置中关闭「AI 处理」。'
        ].join('\n'),
        buttons: ['暂不启用（放入收件箱）', '允许使用此模型'],
        defaultId: 1,
        cancelId: 0,
        noLink: true
      }
      const res = parentWin ? await dialog.showMessageBox(parentWin, options) : await dialog.showMessageBox(options)
      if (res.response === 1) {
        this.recentConsentDeclines.delete(modelKey)
        await this.configStore.recordCloudConsent(modelKey)
        return true
      }
      this.recentConsentDeclines.set(modelKey, Date.now())
      return false
    }

    const pending = (this.consentLock ?? Promise.resolve(false)).then(runPrompt, runPrompt)
    this.consentLock = pending
    try {
      return await pending
    } finally {
      if (this.consentLock === pending) {
        this.consentLock = null
      }
    }
  }

  private async ensureRemoteEmbeddingConsent(aiCore: AiServiceCore): Promise<boolean> {
    const provider = aiCore.resolveRemoteEmbeddingProvider()
    if (!provider) return false
    if (isLocalhostHost(provider.baseUrl)) return true

    let origin: string
    try {
      origin = new URL(provider.baseUrl).origin
    } catch {
      return false
    }
    const modelKey = `embedding|${origin}|${provider.model}`
    if (this.configStore.hasCloudConsent(modelKey)) return true

    const runPrompt = async (): Promise<boolean> => {
      if (this.configStore.hasCloudConsent(modelKey)) return true
      const declinedAt = this.recentConsentDeclines.get(modelKey)
      if (declinedAt !== undefined && Date.now() - declinedAt < EMBEDDING_CONSENT_DECLINE_COOLDOWN_MS) {
        return false
      }
      const parentWin =
        this.mainWindow && !this.mainWindow.isDestroyed() && this.mainWindow.isVisible() ? this.mainWindow : undefined
      const options: Electron.MessageBoxOptions = {
        type: 'question',
        title: '启用云端 Embedding',
        message: '是否允许将知识库文本发送到云端 Embedding 服务建立向量索引？',
        detail: [
          `目标模型：${provider.name}（${provider.model}）`,
          `接口地址：${origin}`,
          '',
          '• 私密条目不会发送到远程 Embedding，仅使用本地全文检索。',
          '• 可随时在「设置 → AI 服务」切回本地 bge 模型。'
        ].join('\n'),
        buttons: ['暂不启用（仅全文检索）', '允许使用此模型'],
        defaultId: 1,
        cancelId: 0,
        noLink: true
      }
      const res = parentWin ? await dialog.showMessageBox(parentWin, options) : await dialog.showMessageBox(options)
      if (res.response === 1) {
        this.recentConsentDeclines.delete(modelKey)
        await this.configStore.recordCloudConsent(modelKey)
        return true
      }
      this.recentConsentDeclines.set(modelKey, Date.now())
      return false
    }

    const pending = (this.consentLock ?? Promise.resolve(false)).then(runPrompt, runPrompt)
    this.consentLock = pending
    try {
      return await pending
    } finally {
      if (this.consentLock === pending) this.consentLock = null
    }
  }

  private pruneExpiredApprovedIngestDirs(now = Date.now()): void {
    for (const [key, expiresAt] of this.approvedIngestDirs.entries()) {
      if (expiresAt <= now) {
        this.approvedIngestDirs.delete(key)
      }
    }
  }

  private async approveIngestDirectory(dirPath: string): Promise<string> {
    const cfg = this.configStore.getConfig()
    const { realDir } = await validateSafeTargetDirectory(cfg.rootDir, dirPath)
    const key = normalizeApprovedDirKey(realDir)
    const now = Date.now()
    this.pruneExpiredApprovedIngestDirs(now)
    this.approvedIngestDirs.delete(key)
    while (this.approvedIngestDirs.size >= MAX_APPROVED_INGEST_DIRS) {
      const oldestKey = this.approvedIngestDirs.keys().next().value
      if (oldestKey === undefined) break
      this.approvedIngestDirs.delete(oldestKey)
    }
    this.approvedIngestDirs.set(key, now + APPROVED_INGEST_DIR_TTL_MS)
    return realDir
  }

  private async assertApprovedIngestDirectory(dirPath: string): Promise<string> {
    const cfg = this.configStore.getConfig()
    const { realDir } = await validateSafeTargetDirectory(cfg.rootDir, dirPath)
    const key = normalizeApprovedDirKey(realDir)
    const now = Date.now()
    this.pruneExpiredApprovedIngestDirs(now)
    const expiresAt = this.approvedIngestDirs.get(key)
    if (expiresAt === undefined || expiresAt <= now) {
      this.approvedIngestDirs.delete(key)
      throw new Error('该目录未获收录授权或授权已过期，请通过系统文件夹选择器或右键菜单重新选择')
    }
    return realDir
  }

  private async collectExistingContentHashes(): Promise<Map<string, string>> {
    if (!this.jobManager) {
      return new Map<string, string>()
    }
    return this.jobManager.getKnownHashes().catch(() => new Map<string, string>())
  }

  private async openDirectoryIngestModal(canonicalDir: string): Promise<void> {
    const win = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null
    if (!win) {
      this.pendingDirectoryIngestDir = canonicalDir
      return
    }
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()

    const deliver = async (): Promise<void> => {
      if (this.disposed || win.isDestroyed()) return
      if (!win.webContents.isDestroyed()) {
        win.webContents.send('host:navigate', 'knowledge-base')
      }
      await PluginViewContainerManager.getInstance().showPlugin('knowledge-base', {
        type: 'ingest-directory',
        dirPath: canonicalDir
      })
    }

    if (!win.webContents.isDestroyed() && win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', () => {
        void deliver().catch((err) => {
          console.warn('[KbService] 冷启动打开目录批量收录弹窗失败:', err)
        })
      })
      return
    }
    await deliver()
  }

  private ensureBatcher(): IngestArgBatcher {
    if (!this.argBatcher) {
      this.argBatcher = new IngestArgBatcher({
        onBatch: async (validPaths, rejected) => {
          if (rejected.length > 0) {
            console.warn('[KbService] 部分右键收录路径被忽略:', rejected)
          }
          if (validPaths.length > 0) {
            await this.ensureInitialized()
            if (this.disposed) return
            await this.ingestFiles(validPaths)
          }
        },
        onDirectories: async (validDirs) => {
          if (validDirs.length === 0) return
          await this.ensureInitialized()
          if (this.disposed) return
          for (const dirPath of validDirs) {
            try {
              const canonicalDir = await this.approveIngestDirectory(dirPath)
              if (this.disposed) return
              await this.openDirectoryIngestModal(canonicalDir)
              break
            } catch (err) {
              console.warn(`[KbService] 忽略无法收录的右键目录 (${dirPath}):`, err)
            }
          }
        },
        onError: (err) => {
          console.error('[KbService] 右键批量收录执行失败:', err)
        }
      })
    }
    return this.argBatcher
  }

  private async recoverInterruptedJobs(): Promise<void> {
    if (!this.jobManager) return
    const jobs = await this.jobManager.listResumableJobs()
    for (const job of jobs) {
      // A previous process died before a card decision / write completed.
      // Do not silently revive an old card; cancel the stale job and keep its
      // inbox payload for the retention window so the user can re-capture.
      await this.jobManager
        .updateJob(job.id, {
          state: 'canceled',
          error: '应用重启，未完成的收录任务已取消；请重新收录'
        })
        .catch(() => {})
    }
  }

  private async withActiveIngest<T>(fn: () => Promise<T>): Promise<T> {
    this.activeIngestCount += 1
    try {
      return await fn()
    } finally {
      this.activeIngestCount = Math.max(0, this.activeIngestCount - 1)
    }
  }

  private notifyIngestStarted(filePaths: readonly string[]): void {
    if (filePaths.length === 0 || !Notification.isSupported()) return
    try {
      const body =
        filePaths.length === 1
          ? `已收到「${basename(filePaths[0])}」，正在解析并整理，稍后弹出确认卡片…`
          : `已收到 ${filePaths.length} 个文件，正在解析并整理，稍后弹出确认卡片…`
      new Notification({ title: '豆角知识库', body, silent: true }).show()
    } catch {
      // Notifications are best-effort; never block ingestion.
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.configStore.init()
        const cfg = this.configStore.getConfig()
        try {
          await initKbDirectory(cfg.rootDir, cfg.spaces)
        } catch (err) {
          console.warn('[KbService] 初始化知识库目录失败，将在收录时重试:', err)
        }
        const aiCore = await AiService.ready()
        this.aiCore = aiCore
        this.pipeline = this.buildPipeline(aiCore)
        this.ensureBatcher()
        try {
          await this.startWorker()
        } catch (err) {
          console.warn('[KbService] 启动索引进程失败（将继续支持收录与配置）:', err)
        }
        await this.recoverInterruptedJobs().catch((err) => {
          console.warn('[KbService] 恢复中断收录任务失败:', err)
        })
        await this.ensureConnectorsReady().catch((err) => {
          console.warn('[KbService] 初始化连接器失败:', err)
        })
        this.connectorSync.start()
        this.initialized = true
        this.resumeAgentDiscovery()
      })().finally(() => {
        this.initPromise = null
      })
    }
    await this.initPromise
  }

  public async init(mainWindow: BrowserWindow): Promise<void> {
    this.disposed = false
    this.mainWindow = mainWindow
    await this.ensureInitialized()
    if (this.disposed) return
    if (!this.started) {
      this.started = true
      this.registerShortcuts()
      const cfg = this.configStore.getConfig()
      void syncContextMenuRegistry(cfg.contextMenuEnabled, app.getPath('exe')).catch((err) => {
        console.warn('[KbService] 同步资源管理器右键菜单失败:', err)
      })
      this.handleArgv(process.argv)
    }
    if (this.pendingDirectoryIngestDir) {
      const pendingDir = this.pendingDirectoryIngestDir
      this.pendingDirectoryIngestDir = null
      void this.openDirectoryIngestModal(pendingDir).catch((err) => {
        console.warn('[KbService] 处理冷启动待收录目录失败:', err)
      })
    }
  }

  public registerShortcuts(): { clipboardOk: boolean; screenshotOk: boolean } {
    this.unregisterShortcuts()
    const cfg = this.configStore.getConfig()
    let clipboardOk = false
    let screenshotOk = false

    const clipShortcut = cfg.clipboardShortcut.trim()
    if (clipShortcut) {
      try {
        clipboardOk = globalShortcut.register(clipShortcut, () => {
          void this.captureClipboard().catch((err) => {
            console.warn('[KbService] 快捷键收录剪贴板失败:', err)
          })
        })
        if (clipboardOk) {
          this.registeredClipboardShortcut = clipShortcut
        } else {
          console.warn(`[KbService] 注册剪贴板收录快捷键冲突或失败: ${clipShortcut}`)
        }
      } catch (err) {
        console.warn(`[KbService] 注册剪贴板收录快捷键异常 (${clipShortcut}):`, err)
      }
    }

    const shotShortcut = cfg.screenshotShortcut.trim()
    if (shotShortcut) {
      try {
        screenshotOk = globalShortcut.register(shotShortcut, () => {
          void this.captureScreenshot().catch((err) => {
            console.warn('[KbService] 快捷键截图收录失败:', err)
          })
        })
        if (screenshotOk) {
          this.registeredScreenshotShortcut = shotShortcut
        } else {
          console.warn(`[KbService] 注册截图收录快捷键冲突或失败: ${shotShortcut}`)
        }
      } catch (err) {
        console.warn(`[KbService] 注册截图收录快捷键异常 (${shotShortcut}):`, err)
      }
    }

    this.shortcutStatus = { clipboardOk, screenshotOk }
    return { ...this.shortcutStatus }
  }

  public unregisterShortcuts(): void {
    if (this.registeredClipboardShortcut) {
      try {
        globalShortcut.unregister(this.registeredClipboardShortcut)
      } catch {}
      this.registeredClipboardShortcut = null
    }
    if (this.registeredScreenshotShortcut) {
      try {
        globalShortcut.unregister(this.registeredScreenshotShortcut)
      } catch {}
      this.registeredScreenshotShortcut = null
    }
  }

  public getShortcutStatus(): { clipboardOk: boolean; screenshotOk: boolean } {
    return { ...this.shortcutStatus }
  }

  public getConfig(): KbConfig {
    return this.configStore.getConfig()
  }

  public getRootDir(): string {
    return this.configStore.getConfig().rootDir
  }

  public onAgentProgress(listener: (event: KbAgentProgress) => void): () => void {
    this.agentProgressListeners.add(listener)
    return () => { this.agentProgressListeners.delete(listener) }
  }

  private agentStorageDir(): string {
    const library = createHash('sha256').update(this.getRootDir()).digest('hex')
    return join(app.getPath('userData'), 'kb-agents', library)
  }

  private resumeAgentDiscovery(): void {
    if (!existsSync(join(this.agentStorageDir(), 'sources.json'))) return
    void this.getAgentClient().then(client => client.request('list')).catch(() => {
      console.warn('[KbService] 自动扫描会话失败，可从 AI 会话页重新扫描')
    })
  }

  public async getAgentClient(): Promise<AgentClient> {
    await this.ensureInitialized()
    if (this.disposed || !this.aiCore) throw Error('知识库尚未就绪')
    if (this.agentClient) return this.agentClient
    const ai = this.aiCore
    const rootDir = this.getRootDir()
    this.agentClient = new AgentClient({
      rootDir, storageDir: this.agentStorageDir(), workerPath: join(__dirname, 'kbAgentWorker.js'),
      progress: (event) => {
        for (const fn of this.agentProgressListeners) fn(event)
      },
      changed: (path) => {
        if (rootDir === this.getRootDir()) this.enqueueIndex(path)
      },
      model: () => {
        if (!this.configStore.getConfig().aiEnabled) return undefined
        const provider = ai.resolveChatProvider()
        return provider ? provider.name + ' · ' + provider.model : undefined
      },
      modelIdentity: () => {
        const p = ai.resolveChatProvider()
        return p ? JSON.stringify([p.id, p.baseUrl, p.model, p.name, p.presetId, p.sessionId]) : undefined
      },
      authorizeModel: () => this.ensureCloudConsent(ai, false),
      summarize: (prompt, signal, received) => summarizeAgentSessionPrompt(ai, prompt, signal, received)
    })
    return this.agentClient
  }

  public async getReadyRootDir(): Promise<string> {
    await this.ensureInitialized()
    return this.configStore.getConfig().rootDir
  }

  public handleArgv(argv: string[]): void {
    const filePaths = extractKbIngestArgs(argv)
    if (filePaths.length === 0) return
    this.ensureBatcher().push(filePaths)
  }

  public async captureClipboard(): Promise<KbJobRecord[]> {
    await this.ensureInitialized()
    this.activeIngestCount += 1
    try {
      const fileCandidates = await readClipboardFilePaths()
      if (fileCandidates.length > 0) {
        const validFiles = (await filterRegularFiles(fileCandidates)).slice(0, MAX_INGEST_BATCH_FILES)
        if (validFiles.length > 0) {
          return await this.ingestFiles(validFiles)
        }
      }

      const img = await systemClipboard().readImage()
      if (!img.isEmpty()) {
        const png = img.toPNG()
        if (png.byteLength > 0) {
          const job = await this.pipeline!.ingestImage({
            bytes: png,
            sourceType: 'clipboard',
            sourceName: 'clipboard.png'
          })
          return [job]
        }
      }

      const text = await systemClipboard().readText()
      if (text && text.trim()) {
        if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_TEXT_BYTES) {
          throw new Error('剪贴板文本超过 2MB 收录上限')
        }
        const job = await this.pipeline!.ingestText({
          text,
          sourceType: 'clipboard'
        })
        return [job]
      }

      return []
    } finally {
      this.activeIngestCount = Math.max(0, this.activeIngestCount - 1)
    }
  }

  public async captureScreenshot(): Promise<KbJobRecord | null> {
    await this.ensureInitialized()
    const result = await ScreenshotService.getInstance().capture({
      mode: 'snip',
      hideWindow: true,
      directResultOnly: true
    })
    if (!result.success || result.canceled || !result.dataUrl) {
      return null
    }
    return this.ingestImageDataUrl({
      dataUrl: result.dataUrl,
      sourceType: 'screenshot',
      sourceName: `screenshot-${Date.now()}.png`
    })
  }

  public async ingestFile(filePath: string, privacy?: KbPrivacy): Promise<KbJobRecord> {
    await this.ensureInitialized()
    this.notifyIngestStarted([filePath])
    return this.withActiveIngest(() => this.pipeline!.ingestFile(filePath, privacy))
  }

  public async ingestFiles(filePaths: string[], privacy?: KbPrivacy): Promise<KbJobRecord[]> {
    await this.ensureInitialized()
    if (filePaths.length === 0) return []
    this.notifyIngestStarted(filePaths)
    return this.withActiveIngest(async () => {
      const results: KbJobRecord[] = []
      const failures: Array<{ path: string; error: string }> = []
      let cursor = 0
      const workerCount = Math.min(BATCH_INGEST_CONCURRENCY, filePaths.length)
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < filePaths.length) {
          const idx = cursor
          cursor += 1
          const filePath = filePaths[idx]
          try {
            const job = await this.pipeline!.ingestFile(filePath, privacy)
            results.push(job)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            console.warn(`[KbService] 收录文件失败 (${filePath}):`, err)
            failures.push({ path: filePath, error: msg })
          }
        }
      })
      await Promise.all(workers)
      if (failures.length > 0 && !this.disposed) {
        const shown = failures.slice(0, 5).map((f) => `• ${f.path}\n  原因：${f.error}`)
        const more = failures.length > 5 ? `\n……等共 ${failures.length} 个文件` : ''
        const detail = `${shown.join('\n')}${more}`
        const parentWin = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : undefined
        const options: Electron.MessageBoxOptions = {
          type: 'warning',
          title: '部分文件收录失败',
          message: `${failures.length} 个文件未能收录到知识库`,
          detail: `${detail}\n\n常见原因：超过 100MB 解析上限、或为旧版 .ppt（仅支持 .pptx）等。可拆小文件或转为支持格式后重试。`,
          buttons: ['确定'],
          defaultId: 0,
          noLink: true,
        }
        try {
          if (parentWin) await dialog.showMessageBox(parentWin, options)
          else await dialog.showMessageBox(options)
        } catch {
          // Dialog must never break ingestion of successful files
        }
      }
      return results
    })
  }

  public async ingestText(input: {
    text: string
    sourceType?: KbSourceType
    sourceName?: string
    privacy?: KbPrivacy
    preferredTitle?: string
    preferredSpace?: string
  }): Promise<KbJobRecord> {
    await this.ensureInitialized()
    return this.withActiveIngest(() =>
      this.pipeline!.ingestText({
        text: input.text,
        sourceType: input.sourceType ?? 'clipboard',
        sourceName: input.sourceName,
        privacy: input.privacy,
        preferredTitle: input.preferredTitle,
        preferredSpace: input.preferredSpace
      })
    )
  }

  public async ingestImageDataUrl(input: {
    dataUrl: string
    sourceType?: KbSourceType
    sourceName?: string
    privacy?: KbPrivacy
  }): Promise<KbJobRecord> {
    await this.ensureInitialized()
    const bytes = decodeImageDataUrl(input.dataUrl)
    return this.withActiveIngest(() =>
      this.pipeline!.ingestImage({
        bytes,
        sourceType: input.sourceType ?? 'clipboard',
        sourceName: input.sourceName,
        privacy: input.privacy
      })
    )
  }

  public async openEntry(relativePath: string, heading?: string): Promise<void> {
    await this.ensureInitialized()
    const cleanPath = typeof relativePath === 'string' ? relativePath.replace(/\\/g, '/').replace(/^\/+/, '').trim() : ''
    if (!cleanPath) return
    const currentCfg = this.configStore.getConfig()
    assertSafeKbEntryPath(currentCfg.rootDir, cleanPath)
    workspaceChild(currentCfg.rootDir, cleanPath, false)

    const win = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null
    if (win) {
      if (win.isMinimized()) win.restore()
      if (!win.isVisible()) win.show()
      win.focus()
      if (!win.webContents.isDestroyed()) {
        win.webContents.send('host:navigate', 'markdown-editor')
      }
    }

    await PluginViewContainerManager.getInstance().showPlugin('markdown-editor', {
      type: 'open-file',
      root: 'knowledge-base',
      path: cleanPath,
      heading
    })
  }

  public async search(request: KbSearchRequest): Promise<KbSearchResponse> {
    await this.ensureInitialized()
    await this.syncWorkerEmbeddingModel(false).catch(() => {})
    let response: KbSearchResponse
    let client: KbWorkerClient | null = null
    try {
      client = await this.ensureWorkerStarted()
      response = await client.search({
        query: request.query,
        filters: request.filters,
        limit: request.limit
      })
    } catch (err) {
      // A directory switch/worker restart can race a user search; degrade to
      // an empty FTS-only response instead of throwing into the renderer.
      console.warn('[KbService] 搜索失败，已降级为空结果:', err)
      return { mode: 'fts-only', hits: [], tookMs: 0 }
    }
    if (response.hits.length === 0) {
      return response
    }

    const cfg = this.configStore.getConfig()
    const needsSupersededTitles = response.hits.some((h) => Boolean(h.supersededBy))
    let docByPath: Map<string, { title: string; privacy: KbPrivacy }> | null = null
    if (needsSupersededTitles) {
      const targetPaths = [
        ...new Set(
          response.hits.map((h) => h.supersededBy).filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        ),
      ].slice(0, 100)
      const docs = client ? await client.getDocumentsByPaths(targetPaths).catch(() => []) : []
      docByPath = new Map(
        docs.map((doc) => [normalizeRelEntryPath(doc.path), { title: doc.title, privacy: doc.privacy }])
      )
    }

    const excludePrivate = Boolean(request.filters?.excludePrivate)
    const enrichedHits = await Promise.all(
      response.hits.map(async (hit) => {
        let next: KbSearchHit = hit
        if (hit.supersededBy && docByPath) {
          const target = docByPath.get(normalizeRelEntryPath(hit.supersededBy))
          if (excludePrivate && (!target || target.privacy === 'private')) {
            next = { ...next, supersededBy: null }
            delete next.supersededByTitle
          } else if (target) {
            next = { ...next, supersededByTitle: target.title }
          }
        } else if (excludePrivate && hit.supersededBy) {
          next = { ...next, supersededBy: null }
          delete next.supersededByTitle
        }
        if (hit.sourceType === 'file') {
          const sourceInfo = await this.enrichFileHitSource(cfg.rootDir, hit)
          if (sourceInfo.sourcePath) {
            next = { ...next, ...sourceInfo }
          }
        }
        return next
      })
    )

    return {
      ...response,
      hits: enrichedHits
    }
  }

  public async ask(req: KbAskRequest): Promise<KbAskResult> {
    await this.ensureInitialized()
    const cfg = this.configStore.getConfig()
    const aiCore = this.aiCore ?? (await AiService.ready())
    const requestId = req.requestId?.trim() || randomUUID()
    const prevController = this.activeRagRequests.get(requestId)
    if (prevController) {
      try {
        prevController.abort()
      } catch {
        // Ignore abort errors
      }
    }
    const controller = new AbortController()
    this.activeRagRequests.set(requestId, controller)
    try {
      return await askKnowledgeBaseStream(
        {
          rootDir: cfg.rootDir,
          chatStore: this.requireChatStore(),
          ai: this.buildRagAiClient(aiCore),
          search: (searchReq) => this.search(searchReq),
          getAdjacentChunks: (pairs) =>
            this.workerClient ? this.workerClient.getAdjacentChunks(pairs) : Promise.resolve([]),
          ensureCloudConsent: () => this.ensureCloudConsent(aiCore, false),
          minVectorScore: this.resolveRagMinScore()
        },
        { ...req, requestId },
        (event) => {
          this.emitProgress({ type: 'rag', event })
        },
        controller.signal
      )
    } finally {
      if (this.activeRagRequests.get(requestId) === controller) {
        this.activeRagRequests.delete(requestId)
      }
    }
  }

  public cancelAsk(requestId: string): KbCancelAskResult {
    const key = typeof requestId === 'string' ? requestId.trim() : ''
    if (!key) return { canceled: false }
    const controller = this.activeRagRequests.get(key)
    if (!controller) return { canceled: false }
    this.activeRagRequests.delete(key)
    try {
      controller.abort()
    } catch {
      // Ignore abort errors
    }
    return { canceled: true }
  }

  public async summarizeSearch(req: KbSummarizeSearchRequest): Promise<KbSummarizeSearchResult> {
    await this.ensureInitialized()
    const cfg = this.configStore.getConfig()
    const aiCore = this.aiCore ?? (await AiService.ready())
    const requestId = req.requestId?.trim() || randomUUID()
    const prevController = this.activeRagRequests.get(requestId)
    if (prevController) {
      try {
        prevController.abort()
      } catch {
        // Ignore abort errors
      }
    }
    const controller = new AbortController()
    this.activeRagRequests.set(requestId, controller)
    try {
      return await summarizeSearchResultsStream(
        {
          rootDir: cfg.rootDir,
          ai: this.buildRagAiClient(aiCore),
          search: (searchReq) => this.search(searchReq),
          getAdjacentChunks: (pairs) =>
            this.workerClient ? this.workerClient.getAdjacentChunks(pairs) : Promise.resolve([]),
          ensureCloudConsent: () => this.ensureCloudConsent(aiCore, false)
        },
        { ...req, requestId },
        (event) => {
          this.emitProgress({ type: 'rag', event })
        },
        controller.signal
      )
    } finally {
      if (this.activeRagRequests.get(requestId) === controller) {
        this.activeRagRequests.delete(requestId)
      }
    }
  }

  public async promoteSummaryToChat(input: KbPromoteSummaryInput): Promise<KbChatSession> {
    await this.ensureInitialized()
    return promoteSummaryToChat(this.requireChatStore(), input)
  }

  public async listChats(): Promise<KbChatSessionSummary[]> {
    await this.ensureInitialized()
    return this.requireChatStore().listSessions()
  }

  public async getChat(sessionId: string): Promise<KbChatSession | null> {
    await this.ensureInitialized()
    return this.requireChatStore().getSession(sessionId)
  }

  public async renameChat(sessionId: string, title: string): Promise<KbChatSession> {
    await this.ensureInitialized()
    return this.requireChatStore().renameSession(sessionId, title)
  }

  public async deleteChat(sessionId: string): Promise<boolean> {
    await this.ensureInitialized()
    return this.requireChatStore().deleteSession(sessionId)
  }

  public async markSuperseded(oldPath: string, newPath: string): Promise<KbSupersedeResult> {
    await this.ensureInitialized()
    const cfg = this.configStore.getConfig()
    const res = await markEntrySuperseded(cfg.rootDir, oldPath, newPath)
    this.enqueueIndex(res.oldPath)
    this.enqueueIndex(res.newPath)
    return res
  }

  public async getTimeline(req?: KbTimelineRequest): Promise<KbTimelineResponse> {
    await this.ensureInitialized()
    const docs = this.workerClient ? await this.workerClient.listDocuments().catch(() => []) : []
    return buildGlobalTimeline(docs, req)
  }

  public async getTopicEvolution(relativePath: string): Promise<KbTopicEvolutionResponse> {
    await this.ensureInitialized()
    const docs = this.workerClient ? await this.workerClient.listDocuments().catch(() => []) : []
    return buildTopicEvolution(docs, relativePath)
  }

  public async getTaxonomy(): Promise<KbTaxonomyResponse> {
    await this.ensureInitialized()
    const docs = this.workerClient ? await this.workerClient.listDocuments().catch(() => []) : []
    return buildKbTaxonomy(docs, this.configStore.getConfig())
  }

  public async renameCategory(req: KbRenameCategoryRequest): Promise<KbCategoryOrganizeResult> {
    await this.ensureInitialized()
    return this.runDirectorySwitch(async () => {
      const cfg = this.configStore.getConfig()
      const result = await renameOrMergeCategory(cfg.rootDir, req, {
        onEntriesChanged: async ({ removedPaths, addedOrUpdatedPaths }) => {
          if (!this.workerClient) return
          if (removedPaths.length > 0) {
            await this.workerClient.deletePaths(removedPaths)
          }
          if (addedOrUpdatedPaths.length > 0) {
            for (const p of addedOrUpdatedPaths) this.enqueueIndex(p)
          }
        }
      })
      if (result.items.length > 0 && this.jobManager) {
        const movedMap = new Map<string, string>(
          result.items
            .filter((item) => item.oldPath !== item.newPath)
            .map((item) => [item.oldPath, item.newPath])
        )
        if (movedMap.size > 0) {
          await this.jobManager.remapEntryPaths(movedMap)
        }
      }
      return result
    })
  }

  public async renameTag(req: KbRenameTagRequest): Promise<KbTagOrganizeResult> {
    await this.ensureInitialized()
    return this.runDirectorySwitch(async () => {
      const cfg = this.configStore.getConfig()
      return renameOrMergeTag(cfg.rootDir, req, {
        onEntriesChanged: async (updatedPaths) => {
          if (updatedPaths.length === 0 || !this.workerClient) return
          for (const p of updatedPaths) this.enqueueIndex(p)
        }
      })
    })
  }

  public async listSourceStatuses(force = false): Promise<KbSourceEntryStatus[]> {
    await this.ensureInitialized()
    const rootDir = this.configStore.getConfig().rootDir
    const now = Date.now()
    if (!force && this.sourceStatusesCache && this.sourceStatusesCache.rootDir === rootDir && now - this.sourceStatusesCache.at < 5000) {
      return this.sourceStatusesCache.data
    }
    const data = await scanSourceSyncStatuses(rootDir)
    // Merge connector-backed entries (state derived from last sync, no per-entry network probes).
    try {
      const remoteEntries = await scanRemoteEntries(rootDir)
      const known = new Set(data.map((d) => d.relativePath))
      for (const entry of remoteEntries) {
        if (known.has(entry.relativePath)) continue
        const fm = entry.frontMatter
        const remote = fm.source.remote
        if (!remote || remote.detachedAt) continue
        data.push({
          relativePath: entry.relativePath,
          title: fm.title,
          space: fm.space,
          category: fm.category,
          sourcePath: remote.url || fm.source.path || '',
          sourceName: fm.source.name || fm.title,
          sourceMode: 'link',
          state: remote.deletedAt ? 'missing' : 'synced',
          privacy: fm.privacy,
          updatedAt: fm.updatedAt || fm.capturedAt
        })
      }
    } catch {
      // remote statuses are best-effort
    }
    this.sourceStatusesCache = { at: now, rootDir, data }
    return data
  }

  private invalidateSourceStatusesCache(): void {
    this.sourceStatusesCache = null
  }

  public async syncSourceEntry(relativePath: string, options?: KbSourceSyncOptions): Promise<KbSourceSyncResult> {
    await this.ensureInitialized()
    const remoteResult = await this.trySyncRemoteEntry(relativePath)
    if (remoteResult) {
      this.invalidateSourceStatusesCache()
      return remoteResult
    }
    const aiCore = this.aiCore ?? (await AiService.ready())
    const result = await syncSourceEntry(
      this.configStore.getConfig().rootDir,
      relativePath,
      this.buildSourceSyncDeps(aiCore),
      options
    )
    this.invalidateSourceStatusesCache()
    return result
  }

  public async syncSourceEntriesBatch(
    relativePaths: string[],
    options?: KbSourceSyncOptions
  ): Promise<KbSourceSyncResult[]> {
    await this.ensureInitialized()
    const unique = [...new Set((relativePaths ?? []).map((p) => String(p ?? '').replace(/\\/g, '/').trim()).filter(Boolean))]
    const resultsByPath = new Map<string, KbSourceSyncResult>()
    const filePaths: string[] = []
    for (const rel of unique) {
      const remoteResult = await this.trySyncRemoteEntry(rel)
      if (remoteResult) resultsByPath.set(remoteResult.relativePath, remoteResult)
      else filePaths.push(rel)
    }
    if (filePaths.length > 0) {
      const aiCore = this.aiCore ?? (await AiService.ready())
      const fileResults = await syncSourceEntriesBatch(
        this.configStore.getConfig().rootDir,
        filePaths,
        this.buildSourceSyncDeps(aiCore),
        options
      )
      for (const r of fileResults) resultsByPath.set(r.relativePath, r)
    }
    this.invalidateSourceStatusesCache()
    return unique.map(
      (rel) =>
        resultsByPath.get(rel) ?? {
          relativePath: rel,
          updated: false,
          state: 'missing' as KbSourceSyncState,
          error: '同步结果缺失'
        }
    )
  }

  // ==========================================================================
  // Connectors (Confluence / Jira read-only sync)
  // ==========================================================================

  public onConnectorProgress(listener: (event: KbConnectorProgressEvent) => void): () => void {
    this.connectorProgressListeners.add(listener)
    return () => {
      this.connectorProgressListeners.delete(listener)
    }
  }

  private async ensureConnectorsReady(): Promise<void> {
    if (this.connectorStoreReady) return
    if (!this.connectorInitPromise) {
      this.connectorInitPromise = (async () => {
        await this.connectorStore.init()
        await this.connectorSync.init()
        this.connectorStoreReady = true
      })()
    }
    try {
      await this.connectorInitPromise
    } finally {
      this.connectorInitPromise = null
    }
  }

  private buildConnectorHttp(config: KbConnectorConfig, secret?: string): KbConnectorHttpClient {
    let authHeader: string | undefined
    if (secret) {
      authHeader =
        config.auth.mode === 'pat'
          ? `Bearer ${secret}`
          : `Basic ${Buffer.from(`${config.auth.username ?? ''}:${secret}`, 'utf8').toString('base64')}`
    }
    return new KbConnectorHttpClient({
      baseUrl: config.baseUrl,
      provider: config.provider,
      authHeader,
      fetchImpl: (input, init) => net.fetch(input as any, init as any),
      requestIntervalMs: config.sync.requestIntervalMs,
      timeoutMs: 30_000
    })
  }

  /** Delegate to connector sync when the entry is remote-backed; null for local-file entries. */
  private async trySyncRemoteEntry(relativePath: string): Promise<KbSourceSyncResult | null> {
    try {
      await this.ensureConnectorsReady()
      const rootDir = this.configStore.getConfig().rootDir
      const normalized = String(relativePath ?? '').replace(/\\/g, '/').trim()
      if (!normalized || normalized.startsWith('.') || normalized.includes('..')) return null
      const absPath = workspaceChild(rootDir, normalized, false)
      const text = await readFile(absPath, 'utf8')
      const { frontMatter: rawFm } = parseEntryMarkdown(text)
      const fm = normalizeParsedFrontMatter(rawFm)
      if (!fm.source.remote || (fm.source.type !== 'confluence' && fm.source.type !== 'jira')) return null
      return this.connectorSync.syncEntry(normalized)
    } catch {
      return null
    }
  }

  public async listConnectors(): Promise<KbConnectorView[]> {
    await this.ensureConnectorsReady()
    return this.connectorStore.listViews()
  }

  public async saveConnector(input: KbConnectorInput): Promise<KbConnectorView> {
    await this.ensureConnectorsReady()
    return this.connectorStore.save(input)
  }

  public async deleteConnector(id: string): Promise<boolean> {
    await this.ensureConnectorsReady()
    const deleted = await this.connectorStore.delete(id)
    if (deleted) await this.connectorSync.forgetConnector(id).catch(() => {})
    return deleted
  }

  private resolveConnectorDraft(input: KbConnectorInput): { config: KbConnectorConfig; secret?: string } {
    const existing = input.id ? this.connectorStore.getConfig(input.id) : undefined
    const secret =
      (typeof input.auth?.secret === 'string' && input.auth.secret.trim() ? input.auth.secret.trim() : undefined) ??
      (input.id ? this.connectorStore.getSecret(input.id) : undefined)
    const base: KbConnectorConfig =
      existing ??
      ({
        id: input.id ?? 'draft',
        provider: input.provider,
        label: input.label ?? '',
        baseUrl: normalizeBaseUrl(input.baseUrl ?? ''),
        auth:
          input.auth?.mode === 'basic'
            ? { mode: 'basic', username: input.auth.username }
            : { mode: 'pat' },
        scope: input.scope ?? {},
        target: input.target,
        sync: input.sync,
        createdAt: '',
        updatedAt: ''
      } as KbConnectorConfig)
    const config: KbConnectorConfig = {
      ...base,
      provider: input.provider ?? base.provider,
      label: input.label?.trim() || base.label,
      baseUrl: input.baseUrl ? normalizeBaseUrl(input.baseUrl) : base.baseUrl,
      auth: input.auth?.mode
        ? input.auth.mode === 'basic'
          ? { mode: 'basic', username: input.auth.username ?? base.auth.username }
          : { mode: 'pat' }
        : base.auth,
      scope: input.scope ?? base.scope,
      target: input.target ?? base.target,
      sync: input.sync ?? base.sync
    }
    return { config, secret }
  }

  private requireConnectorConfig(connectorId: string): KbConnectorConfig {
    const config = this.connectorStore.getConfig(connectorId)
    if (!config) throw new Error('连接器不存在')
    return config
  }

  public async testConnector(input: KbConnectorInput): Promise<KbConnectorTestResult> {
    await this.ensureConnectorsReady()
    try {
      const { config, secret } = this.resolveConnectorDraft(input)
      const http = this.buildConnectorHttp(config, secret)
      const user =
        config.provider === 'confluence'
          ? (await new KbConfluenceClient(http, config.baseUrl).testConnection()).user
          : (await new KbJiraClient(http, config.baseUrl).testConnection()).user
      return { ok: true, ...(user ? { user } : {}) }
    } catch (err) {
      if (err instanceof ConnectorAuthError) {
        return { ok: false, error: '认证失败：请检查 PAT 是否有效，或改用账号密码（Basic Auth）' }
      }
      if (err instanceof ConnectorHttpError && err.status === undefined) {
        return { ok: false, error: '无法连接服务器：请确认服务地址可达、VPN 已连接，或检查内网代理设置' }
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  public async listConnectorRemoteSpaces(
    ref: { connectorId: string } | { draft: KbConnectorInput }
  ): Promise<KbConnectorRemoteItem[]> {
    await this.ensureConnectorsReady()
    const { config, secret } =
      'connectorId' in ref
        ? { config: this.requireConnectorConfig(ref.connectorId), secret: this.connectorStore.getSecret(ref.connectorId) }
        : this.resolveConnectorDraft(ref.draft)
    if (config.provider !== 'confluence') throw new Error('该连接器不是 Confluence 类型')
    const http = this.buildConnectorHttp(config, secret)
    return new KbConfluenceClient(http, config.baseUrl).listSpaces()
  }

  public async listConnectorRemoteProjects(
    ref: { connectorId: string } | { draft: KbConnectorInput }
  ): Promise<KbConnectorRemoteItem[]> {
    await this.ensureConnectorsReady()
    const { config, secret } =
      'connectorId' in ref
        ? { config: this.requireConnectorConfig(ref.connectorId), secret: this.connectorStore.getSecret(ref.connectorId) }
        : this.resolveConnectorDraft(ref.draft)
    if (config.provider !== 'jira') throw new Error('该连接器不是 Jira 类型')
    const http = this.buildConnectorHttp(config, secret)
    return new KbJiraClient(http, config.baseUrl).listProjects()
  }

  public async getConnectorPreview(connectorId: string): Promise<KbConnectorPreviewResult> {
    await this.ensureConnectorsReady()
    const config = this.requireConnectorConfig(connectorId)
    const rootDir = this.configStore.getConfig().rootDir
    const localMap = new Map<string, string>()
    const addLocal = (entry: ExistingRemoteEntry) => {
      const remote = entry.frontMatter.source.remote
      for (const key of [remote?.externalId, remote?.externalKey]) {
        if (key && !localMap.has(key)) localMap.set(key, entry.relativePath)
      }
    }
    for (const entry of await scanRemoteEntries(rootDir, connectorId)) addLocal(entry)
    for (const entry of await scanLegacyRemoteEntries(rootDir, {
      connectorId,
      provider: config.provider,
      baseUrl: config.baseUrl
    })) {
      addLocal(entry)
    }
    const http = this.buildConnectorHttp(config, this.connectorStore.getSecret(connectorId))
    const items: KbConnectorPreviewResult['items'] = []
    const LIMIT = 200
    let truncated = false

    if (config.provider === 'confluence') {
      const client = new KbConfluenceClient(http, config.baseUrl)
      for (const spaceKey of config.scope.spaceKeys ?? []) {
        let start = 0
        for (;;) {
          const page = await client.listPagesBySpace(spaceKey, { start, limit: 50 })
          for (const item of page.results) {
            if (items.length >= LIMIT) {
              truncated = true
              break
            }
            items.push({
              externalId: item.externalId,
              title: item.title,
              updatedAt: item.updatedAt,
              version: item.version,
              existingPath: localMap.get(item.externalId)
            })
          }
          if (truncated || page.results.length < 50) break
          start += 50
        }
        if (truncated) break
      }
      if (!truncated && (config.scope.pageIds ?? []).length > 0) {
        const subtree = await client.listSubtreeSummaries(config.scope.pageIds ?? [], LIMIT)
        const seenPreview = new Set(items.map((i) => i.externalId))
        for (const item of subtree) {
          if (seenPreview.has(item.externalId)) continue
          if (items.length >= LIMIT) {
            truncated = true
            break
          }
          items.push({
            externalId: item.externalId,
            title: item.title,
            updatedAt: item.updatedAt,
            version: item.version,
            existingPath: localMap.get(item.externalId)
          })
        }
      }
    } else {
      const client = new KbJiraClient(http, config.baseUrl)
      const jql = buildJiraJql({
        projectKeys: config.scope.projectKeys ?? [],
        labels: config.scope.labels,
        extra: config.scope.extraJql
      })
      let startAt = 0
      for (;;) {
        const page = await client.search(jql, { startAt, maxResults: 50 })
        for (const issue of page.issues) {
          if (items.length >= LIMIT) {
            truncated = true
            break
          }
          items.push({
            externalId: issue.externalId,
            title: `${issue.issueKey} ${issue.summary}`.trim(),
            updatedAt: issue.updatedAt,
            existingPath: localMap.get(issue.externalId)
          })
        }
        startAt += page.issues.length
        if (truncated || page.issues.length === 0 || startAt >= page.total) break
      }
    }
    return { items, truncated }
  }

  public async importConnectorSelected(
    connectorId: string,
    externalIds: string[]
  ): Promise<KbConnectorSyncResultSummary> {
    await this.ensureConnectorsReady()
    const config = this.requireConnectorConfig(connectorId)
    const rootDir = this.configStore.getConfig().rootDir
    const kbCfg = this.configStore.getConfig()
    const summary: KbConnectorSyncResultSummary = {
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      created: 0,
      updated: 0,
      unchanged: 0,
      missing: 0,
      failed: 0,
      errors: []
    }
    const unique = [...new Set((externalIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean))]
    const legacyByKey = new Map<string, ExistingRemoteEntry>()
    for (const entry of await scanLegacyRemoteEntries(rootDir, {
      connectorId,
      provider: config.provider,
      baseUrl: config.baseUrl
    })) {
      const remote = entry.frontMatter.source.remote
      if (!remote) continue
      if (!legacyByKey.has(remote.externalId)) legacyByKey.set(remote.externalId, entry)
      if (remote.externalKey && !legacyByKey.has(remote.externalKey)) legacyByKey.set(remote.externalKey, entry)
    }
    for (const externalId of unique) {
      try {
        const draft = await this.connectorSync.buildDraftForExternalId(config, externalId)
        const existing = legacyByKey.get(externalId)
        const result = await importRemoteEntry(rootDir, draft, {
          maxAttachmentBytes: kbCfg.maxAttachmentBytes,
          entryTypes: kbCfg.entryTypes,
          ...(existing ? { existing } : {})
        })
        if (result.action === 'created') summary.created += 1
        else if (result.action === 'updated') summary.updated += 1
        else if (result.action === 'unchanged') summary.unchanged += 1
        else {
          summary.failed += 1
          summary.errors.push({ externalId, message: '原文节已被用户手动修改，已跳过' })
        }
        if (result.action === 'created' || result.action === 'updated') {
          this.enqueueIndex(result.relativePath)
          this.invalidateSourceStatusesCache()
        }
      } catch (err) {
        summary.failed += 1
        summary.errors.push({ externalId, message: err instanceof Error ? err.message : String(err) })
      }
    }
    summary.finishedAt = new Date().toISOString()
    return summary
  }

  public async importConnectorUrl(connectorId: string, urlOrKey: string): Promise<{ jobId: string }> {
    await this.ensureConnectorsReady()
    const config = this.requireConnectorConfig(connectorId)
    const rootDir = this.configStore.getConfig().rootDir
    const kbCfg = this.configStore.getConfig()
    let externalId: string

    if (config.provider === 'confluence') {
      const ref = parseConfluenceRef(urlOrKey)
      if (!ref) throw new Error('无法识别的 Confluence 链接或页面 ID')
      if (ref.kind === 'pageId') {
        externalId = ref.pageId
      } else {
        const http = this.buildConnectorHttp(config, this.connectorStore.getSecret(connectorId))
        const page = await new KbConfluenceClient(http, config.baseUrl).getPageByTitle(ref.spaceKey, ref.title)
        if (!page) throw new Error('未找到对应页面（标题在该空间不存在或无权限）')
        externalId = page.externalId
      }
    } else {
      const ref = parseJiraRef(urlOrKey)
      if (!ref) throw new Error('无法识别的 Jira 链接或 Issue Key')
      if (ref.kind === 'jql') throw new Error('该链接是搜索查询，请使用「按范围导入」')
      externalId = ref.kind === 'issueKey' ? ref.issueKey : ref.issueId
    }

    const legacyExisting = (
      await scanLegacyRemoteEntries(rootDir, {
        connectorId,
        provider: config.provider,
        baseUrl: config.baseUrl
      })
    ).find((entry) => {
      const remote = entry.frontMatter.source.remote
      return remote?.externalId === externalId || remote?.externalKey === externalId
    })
    const draft = await this.connectorSync.buildDraftForExternalId(config, externalId)
    const result = await importRemoteEntry(rootDir, draft, {
      maxAttachmentBytes: kbCfg.maxAttachmentBytes,
      entryTypes: kbCfg.entryTypes,
      ...(legacyExisting ? { existing: legacyExisting } : {})
    })
    if (result.action === 'conflict') {
      throw new Error('该文档已收录且原文节被手动修改过，已跳过导入')
    }
    if (result.action === 'created' || result.action === 'updated') {
      this.enqueueIndex(result.relativePath)
      this.invalidateSourceStatusesCache()
    }
    return { jobId: randomUUID() }
  }

  public async syncConnectorNow(id: string): Promise<{ started: boolean }> {
    await this.ensureConnectorsReady()
    const config = this.requireConnectorConfig(id)
    if (this.connectorSync.getStatus(config).status === 'syncing') return { started: false }
    void this.connectorSync.syncConnector(id).catch((err) => {
      console.warn('[KbService] 连接器同步失败:', err)
    })
    return { started: true }
  }

  /** Dry-run diff for manual sync: enumerates the scope and classifies items without fetching bodies. */
  public async planConnectorSync(id: string): Promise<KbConnectorPlanResult> {
    await this.ensureConnectorsReady()
    this.requireConnectorConfig(id)
    return this.connectorSync.buildSyncPlan(id)
  }

  /** Execute a confirmed plan: sync only the selected ids (cursor not advanced) + mark selected missing. */
  public async executeConnectorPlan(
    id: string,
    externalIds: string[],
    missingIds: string[]
  ): Promise<KbConnectorSyncResultSummary> {
    await this.ensureConnectorsReady()
    this.requireConnectorConfig(id)
    const summary = await this.connectorSync.syncConnector(id, {
      full: true,
      onlyExternalIds: externalIds,
      markMissingExternalIds: missingIds
    })
    this.invalidateSourceStatusesCache()
    return summary
  }

  public async getConnectorStatuses(id?: string): Promise<KbConnectorSyncState[]> {
    await this.ensureConnectorsReady()
    const states = await this.connectorSync.getStates()
    return id ? states.filter((s) => s.connectorId === id) : states
  }

  public async fullReconcileConnector(id: string): Promise<{ started: boolean }> {
    await this.ensureConnectorsReady()
    const config = this.requireConnectorConfig(id)
    if (this.connectorSync.getStatus(config).status === 'syncing') return { started: false }
    void this.connectorSync.reconcile(id).catch((err) => {
      console.warn('[KbService] 连接器全量核对失败:', err)
    })
    return { started: true }
  }

  public cancelConnectorSync(id: string): boolean {
    return this.connectorSync.cancel(id)
  }

  /** Resolve the verified remote URL for connector-backed entries (origin must match its connector). */
  private async resolveRemoteSourceUrl(relativePath: string): Promise<string | null> {
    try {
      await this.ensureConnectorsReady()
      const rootDir = this.configStore.getConfig().rootDir
      const normalized = String(relativePath ?? '').replace(/\\/g, '/').trim()
      if (!normalized || normalized.startsWith('.') || normalized.includes('..')) return null
      const absPath = workspaceChild(rootDir, normalized, false)
      const text = await readFile(absPath, 'utf8')
      const { frontMatter: rawFm } = parseEntryMarkdown(text)
      const fm = normalizeParsedFrontMatter(rawFm)
      const remote = fm.source.remote
      if (!remote?.url) return null
      const config = this.connectorStore.getConfig(remote.connectorId)
      if (config) {
        const expectedOrigin = new URL(config.baseUrl).origin
        const actualOrigin = new URL(remote.url).origin
        if (actualOrigin !== expectedOrigin) {
          throw new Error('远程链接域名与连接器配置不符，已拒绝打开')
        }
      }
      return remote.url
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('远程链接域名')) throw err
      return null
    }
  }

  public async openSourceFile(relativePath: string): Promise<void> {
    const remoteUrl = await this.resolveRemoteSourceUrl(relativePath)
    if (remoteUrl) {
      await shell.openExternal(remoteUrl)
      return
    }
    const sourcePath = await this.resolveVerifiedSourceFilePath(relativePath)
    if (DANGEROUS_SOURCE_EXTENSIONS.has(extname(sourcePath).toLowerCase())) {
      throw new Error('出于安全原因，不能直接打开可执行类源文件；请使用「定位」在资源管理器中查看')
    }
    const errMsg = await shell.openPath(sourcePath)
    if (errMsg) {
      throw new Error(errMsg)
    }
  }

  public async revealSourceFile(relativePath: string): Promise<void> {
    const remoteUrl = await this.resolveRemoteSourceUrl(relativePath)
    if (remoteUrl) {
      await shell.openExternal(remoteUrl)
      return
    }
    const sourcePath = await this.resolveVerifiedSourceFilePath(relativePath)
    shell.showItemInFolder(sourcePath)
  }

  public async previewSourceRemapFromDialog(): Promise<KbRemapRootSelectionResult> {
    await this.ensureInitialized()
    const cfg = this.configStore.getConfig()
    const parentWin = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : undefined
    const options: Electron.OpenDialogOptions = {
      title: '选择源文件所在的新根目录',
      properties: ['openDirectory']
    }
    const selected = parentWin
      ? await dialog.showOpenDialog(parentWin, options)
      : await dialog.showOpenDialog(options)
    if (selected.canceled || !selected.filePaths[0]) {
      return { canceled: true }
    }
    const preview = await previewSourceRemapCore(cfg.rootDir, selected.filePaths[0])
    return {
      canceled: false,
      preview
    }
  }

  public async applySourceRemap(mappings: KbSourceRemapMapping[]): Promise<KbSourceRemapApplyResult> {
    await this.ensureInitialized()
    const cfg = this.configStore.getConfig()
    const result = await applySourceRemapCore(cfg.rootDir, mappings, {
      onEntryUpdated: (relativePath) => {
        this.enqueueIndex(relativePath)
      }
    })
    this.invalidateSourceStatusesCache()
    return result
  }

  public async selectDirectoryForIngest(): Promise<KbDirectorySelectScanResult> {
    await this.ensureInitialized()
    const parentWin = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : undefined
    const options: Electron.OpenDialogOptions = {
      title: '选择要批量收录到知识库的文件夹',
      properties: ['openDirectory']
    }
    const selected = parentWin
      ? await dialog.showOpenDialog(parentWin, options)
      : await dialog.showOpenDialog(options)
    if (selected.canceled || !selected.filePaths[0]) {
      return { canceled: true }
    }
    const canonicalDir = await this.approveIngestDirectory(selected.filePaths[0])
    const cfg = this.configStore.getConfig()
    const existingHashes = await this.collectExistingContentHashes()
    const scan = await scanDirectoryForKbIngest(cfg.rootDir, canonicalDir, { existingHashes })
    return {
      canceled: false,
      scan
    }
  }

  public async scanDirectoryForIngest(dirPath: string): Promise<KbDirectoryScanResult> {
    await this.ensureInitialized()
    const canonicalDir = await this.assertApprovedIngestDirectory(dirPath)
    const cfg = this.configStore.getConfig()
    const existingHashes = await this.collectExistingContentHashes()
    return scanDirectoryForKbIngest(cfg.rootDir, canonicalDir, { existingHashes })
  }

  public async ingestDirectoryBatch(req: KbDirectoryBatchIngestRequest): Promise<KbDirectoryBatchIngestResult> {
    await this.ensureInitialized()
    if (this.batchIngestInFlight) {
      throw new Error('已有目录批量收录任务正在进行中，请等待当前任务完成后再试')
    }
    const canonicalDir = await this.assertApprovedIngestDirectory(req.dirPath)
    if (
      !Array.isArray(req.filePaths) ||
      req.filePaths.length === 0 ||
      req.filePaths.length > MAX_DIRECTORY_INGEST_FILES ||
      !req.filePaths.every((p) => typeof p === 'string' && p.trim().length > 0 && p.length <= 500)
    ) {
      throw new Error(`批量收录文件列表无效（需要 1~${MAX_DIRECTORY_INGEST_FILES} 个有效文件路径）`)
    }
    this.batchIngestInFlight = true
    try {
      return await this.pipeline!.ingestFilesSilentBatch({
        dirPath: canonicalDir,
        filePaths: req.filePaths,
        preferredSpace: req.preferredSpace,
        fileIngestMode: req.fileIngestMode,
        skipDuplicates: req.skipDuplicates,
        onProgress: (progress) => {
          this.emitProgress({ type: 'batch-ingest', progress })
        }
      })
    } finally {
      this.batchIngestInFlight = false
    }
  }

  public async getStatus(): Promise<KbStatusResponse> {
    await this.ensureInitialized()
    let workerError: string | undefined
    try {
      await this.syncWorkerEmbeddingModel(false)
    } catch (err) {
      workerError = err instanceof Error ? err.message : String(err)
    }
    const config = this.configStore.getConfig()
    const index: KbIndexStatus = this.workerClient
      ? await this.workerClient.getStatus()
      : {
          state: workerError ? 'error' : 'idle',
          processed: 0,
          total: 0,
          queued: 0,
          modelReady: false,
          needsRebuild: false,
          docCount: 0,
          chunkCount: 0,
          vectorCount: 0,
          dims: 0,
          vectorBytes: 0,
          ...(workerError ? { error: workerError } : {})
        }
    const aiCore = this.aiCore ?? (await AiService.ready())
    const aiStatus = await aiCore.getStatus()
    const localModelId = isValidLocalEmbeddingModelId(aiStatus.roles.localEmbeddingModelId)
      ? aiStatus.roles.localEmbeddingModelId
      : DEFAULT_LOCAL_EMBEDDING_MODEL_ID
    this.activeLocalModelId = localModelId
    const model = await this.getModelManager(localModelId).getStatus()
    const cloudSyncWarning = detectCloudSyncWarning(config.rootDir)

    let embeddingBackend: 'onnx' | 'ollama' | 'cloud' = 'onnx'
    let embeddingModelId: string = localModelId
    let embeddingModelLabel: string = getLocalEmbeddingModelSpec(localModelId).label
    let embeddingDims = getLocalEmbeddingModelSpec(localModelId).dims
    let remoteEmbeddingConfigured = false
    let ollamaEmbedding: KbStatusResponse['ollamaEmbedding']

    if (aiStatus.roles.embeddingMode === 'ollama') {
      embeddingBackend = 'ollama'
      const baseUrl = aiStatus.roles.ollamaEmbeddingBaseUrl || DEFAULT_OLLAMA_BASE_URL
      const configuredModel = aiStatus.roles.ollamaEmbeddingModel?.trim() || ''
      embeddingModelId = configuredModel
      embeddingModelLabel = configuredModel ? `Ollama · ${configuredModel}` : '本机 Ollama（未选择模型）'
      embeddingDims = index.dims
      if (!configuredModel) {
        const probe = await this.inspectOllamaRuntime(baseUrl, '')
        ollamaEmbedding = {
          configured: false,
          online: probe.online,
          baseUrl,
          model: '',
          error: probe.online
            ? '尚未选择本机 Ollama 向量模型'
            : probe.error || '未检测到运行中的本机 Ollama 服务'
        }
      } else {
        const runtime = await this.inspectOllamaRuntime(baseUrl, configuredModel)
        remoteEmbeddingConfigured = runtime.online && runtime.installed
        ollamaEmbedding = {
          configured: true,
          online: runtime.online,
          baseUrl,
          model: runtime.installed ? runtime.canonicalName : configuredModel,
          ...(runtime.gpu ? { gpu: runtime.gpu } : {}),
          ...(!runtime.online
            ? { error: runtime.error || '未检测到运行中的本机 Ollama 服务' }
            : !runtime.installed
              ? { error: `本机 Ollama 尚未安装模型 ${configuredModel}` }
              : {})
        }
      }
    } else if (aiStatus.roles.embeddingMode === 'remote') {
      embeddingBackend = 'cloud'
      const provider = aiCore.resolveRemoteEmbeddingProvider()
      remoteEmbeddingConfigured = provider !== null
      embeddingModelId = provider?.model ?? ''
      embeddingModelLabel = provider ? `${provider.name} (${provider.model})` : '云端 Embedding（未配置）'
      embeddingDims = index.dims
    }

    return {
      config,
      index,
      model,
      embeddingMode: aiStatus.roles.embeddingMode === 'local' ? 'local' : 'remote',
      embeddingBackend,
      embeddingModelId,
      embeddingModelLabel,
      embeddingDims,
      ...(ollamaEmbedding ? { ollamaEmbedding } : {}),
      ...(aiStatus.systemTotalMemoryBytes !== undefined
        ? { systemTotalMemoryBytes: aiStatus.systemTotalMemoryBytes }
        : {}),
      remoteEmbeddingConfigured,
      aiConfigured: aiCore.resolveChatProvider() !== null,
      visionConfigured: aiCore.resolveVisionProvider() !== null,
      shortcuts: this.getShortcutStatus(),
      ...(cloudSyncWarning ? { cloudSyncWarning } : {})
    }
  }

  public async updateConfig(patch: KbConfigPatch): Promise<KbStatusResponse> {
    await this.ensureInitialized()
    const cleanPatch: Partial<KbConfig> = {}
    if (patch.spaces !== undefined) cleanPatch.spaces = patch.spaces
    if (patch.entryTypes !== undefined) cleanPatch.entryTypes = patch.entryTypes
    if (patch.clipboardShortcut !== undefined) cleanPatch.clipboardShortcut = patch.clipboardShortcut
    if (patch.screenshotShortcut !== undefined) cleanPatch.screenshotShortcut = patch.screenshotShortcut
    if (patch.maxAttachmentBytes !== undefined) cleanPatch.maxAttachmentBytes = patch.maxAttachmentBytes
    if (patch.fileIngestMode !== undefined) cleanPatch.fileIngestMode = patch.fileIngestMode
    if (patch.aiEnabled !== undefined) cleanPatch.aiEnabled = patch.aiEnabled
    if (patch.contextMenuEnabled !== undefined) cleanPatch.contextMenuEnabled = patch.contextMenuEnabled

    const updated = await this.configStore.updateConfig(cleanPatch)
    if (cleanPatch.spaces !== undefined) {
      await initKbDirectory(updated.rootDir, updated.spaces)
    }
    if (cleanPatch.clipboardShortcut !== undefined || cleanPatch.screenshotShortcut !== undefined) {
      this.registerShortcuts()
    }
    if (cleanPatch.contextMenuEnabled !== undefined) {
      await syncContextMenuRegistry(updated.contextMenuEnabled, app.getPath('exe')).catch((err) => {
        console.warn('[KbService] 同步资源管理器右键菜单失败:', err)
      })
    }
    return this.getStatus()
  }

  public async exportConfigForBackup(): Promise<KbBackupPayload> {
    await this.configStore.init()
    const payload = this.configStore.exportForBackup()
    try {
      await this.ensureConnectorsReady()
      const connectors = this.connectorStore.exportForBackup()
      if (connectors.length > 0) payload.kbConnectors = connectors
    } catch {
      // connector configs are optional in backups
    }
    return payload
  }

  public async importConfigFromBackup(
    payload: KbBackupPayload,
    mode: 'merge' | 'overwrite'
  ): Promise<KbConfig> {
    return this.runDirectorySwitch(async () => {
      if (this.batchIngestInFlight || this.activeIngestCount > 0) {
        throw new Error('收录任务进行中，请等待完成后再导入配置')
      }
      await this.configStore.init()
      const prevRootDir = this.configStore.getConfig().rootDir
      const updated = await this.configStore.importFromBackup(payload, mode)

      // Connector configs ride along with the knowledge-base module (never credentials).
      if (Array.isArray(payload.kbConnectors) && payload.kbConnectors.length > 0) {
        try {
          await this.ensureConnectorsReady()
          await this.connectorStore.importFromBackup(payload.kbConnectors)
        } catch (err) {
          console.warn('[KbService] 导入连接器备份配置失败:', err)
        }
      }

      WorkspaceService.getInstance().setScopeResolver('knowledge-base', () => this.configStore.getConfig().rootDir)

      if (this.started) {
        try {
          this.registerShortcuts()
        } catch (err) {
          console.warn('[KbService] 导入备份后重新注册快捷键失败:', err)
        }
      }

      await syncContextMenuRegistry(updated.contextMenuEnabled, app.getPath('exe')).catch((err) => {
        console.warn('[KbService] 导入备份后同步资源管理器右键菜单失败:', err)
      })

      if (this.initialized && !this.disposed) {
        let dirReady = false
        try {
          const stat = await lstat(updated.rootDir)
          if (!stat.isSymbolicLink() && stat.isDirectory()) {
            await initKbDirectory(updated.rootDir, updated.spaces)
            dirReady = true
          }
        } catch {
          // On a new machine the backed-up rootDir may not exist yet; keep config without crashing.
          dirReady = false
        }

        if (updated.rootDir !== prevRootDir) {
          this.approvedIngestDirs.clear()
          this.abortAllRagRequests()
          this.cardWindow.cancelAll()
          this.sourceStatusesCache = null
          this.pendingIndexPaths.clear()
          const aiCore = this.aiCore ?? (await AiService.ready())
          this.aiCore = aiCore
          this.pipeline = this.buildPipeline(aiCore)
          await this.disposeWorkerClient()
          if (dirReady) {
            await this.startWorker().catch((err) => {
              console.warn('[KbService] 导入备份后重启索引进程失败:', err)
            })
          }
        }
      }

      return updated
    })
  }

  private runDirectorySwitch<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.dirSwitchLock.then(fn, fn)
    this.dirSwitchLock = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private async switchRootDirectory(rootDir: string, spacesOverride?: KbSpaceConfig[]): Promise<void> {
    if (this.agentClient?.busy) throw Error('请先完成或停止正在运行的 AI 会话任务')
    if (this.batchIngestInFlight) {
      throw new Error('目录批量收录进行中，请等待完成后再切换知识库')
    }
    if (this.activeIngestCount > 0) {
      throw new Error('仍有收录任务正在处理，请等待完成后再切换知识库')
    }
    this.approvedIngestDirs.clear()
    this.abortAllRagRequests()
    this.cardWindow.cancelAll()
    this.sourceStatusesCache = null
    this.pendingIndexPaths.clear()
    await this.agentClient?.close()
    this.agentClient = undefined
    await this.configStore.setRootDirectory(rootDir, spacesOverride)
    WorkspaceService.getInstance().setScopeResolver('knowledge-base', () => this.configStore.getConfig().rootDir)
    const aiCore = this.aiCore ?? (await AiService.ready())
    this.aiCore = aiCore
    this.pipeline = this.buildPipeline(aiCore)

    await this.disposeWorkerClient()
    await this.startWorker()

    this.connectorSync.stop()
    await this.connectorSync.init().catch(() => {})
    this.connectorSync.start()
    this.resumeAgentDiscovery()
  }

  public async selectDirectory(): Promise<KbDirectorySelectionResult> {
    await this.ensureInitialized()
    return this.runDirectorySwitch(async () => {
      const currentCfg = this.configStore.getConfig()
      const parentWin = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : undefined
      const options: Electron.OpenDialogOptions = {
        title: '选择知识库存储目录',
        defaultPath: currentCfg.rootDir,
        properties: ['openDirectory', 'createDirectory']
      }
      const res = parentWin
        ? await dialog.showOpenDialog(parentWin, options)
        : await dialog.showOpenDialog(options)
      if (res.canceled || !res.filePaths[0]) {
        return { canceled: true }
      }
      const chosenDir = res.filePaths[0]
      await this.switchRootDirectory(chosenDir)
      const status = await this.getStatus()
      let brokenSourceCount: number | undefined
      try {
        const statuses = await scanSourceSyncStatuses(chosenDir)
        brokenSourceCount = statuses.filter((s) => s.state === 'missing').length
      } catch {
        // Best-effort probe; never fail directory switch
      }
      return {
        canceled: false,
        rootDir: chosenDir,
        status,
        ...(brokenSourceCount !== undefined ? { brokenSourceCount } : {}),
        ...(status.cloudSyncWarning ? { cloudSyncWarning: status.cloudSyncWarning } : {})
      }
    })
  }

  public async openExistingDirectory(): Promise<KbDirectorySelectionResult> {
    await this.ensureInitialized()
    return this.runDirectorySwitch(async () => {
      const currentCfg = this.configStore.getConfig()
      const parentWin = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : undefined
      const options: Electron.OpenDialogOptions = {
        title: '打开已有知识库目录',
        defaultPath: currentCfg.rootDir,
        properties: ['openDirectory']
      }
      const res = parentWin
        ? await dialog.showOpenDialog(parentWin, options)
        : await dialog.showOpenDialog(options)
      if (res.canceled || !res.filePaths[0]) {
        return { canceled: true }
      }
      const chosenDir = res.filePaths[0]
      const meta = await readKbMetaFile(chosenDir)
      if (!meta) {
        throw new Error('所选目录不是有效的豆角知识库目录（缺少或损坏的 .kb/kb.json）')
      }
      let validMetaSpaces: KbSpaceConfig[] | undefined
      if (Array.isArray(meta.spaces) && meta.spaces.length > 0) {
        try {
          validMetaSpaces = validateSpaces(meta.spaces)
        } catch {
          validMetaSpaces = undefined
        }
      }
      await this.switchRootDirectory(chosenDir, validMetaSpaces)
      const status = await this.getStatus()
      let brokenSourceCount: number | undefined
      try {
        const statuses = await scanSourceSyncStatuses(chosenDir)
        brokenSourceCount = statuses.filter((s) => s.state === 'missing').length
      } catch {
        // Best-effort probe; never fail directory switch
      }
      return {
        canceled: false,
        rootDir: chosenDir,
        status,
        ...(brokenSourceCount !== undefined ? { brokenSourceCount } : {}),
        ...(status.cloudSyncWarning ? { cloudSyncWarning: status.cloudSyncWarning } : {})
      }
    })
  }

  public async listJobs(limit = 100, source?: DirectSource): Promise<KbJobRecord[]> {
    await this.ensureInitialized()
    const [jobs, documents] = await Promise.all([
      this.jobManager!.listJobs(limit),
      this.workerClient?.listDocuments().catch(() => []) ?? []
    ])
    return recentRecords(jobs, documents, limit, source)
  }

  public async listPendingEntries(): Promise<KbPendingEntry[]> {
    await this.ensureInitialized()
    const cfg = this.configStore.getConfig()
    const indexedPending = this.workerClient
      ? await this.workerClient.listPendingDocuments().catch(() => [])
      : []
    return collectPendingEntries({
      rootDir: cfg.rootDir,
      indexedPendingPaths: indexedPending.map((doc) => doc.path)
    })
  }

  public async reprocessEntry(relativePath: string): Promise<KbReprocessResult> {
    await this.ensureInitialized()
    const result = await this.withActiveIngest(() => this.pipeline!.reprocessPendingEntry(relativePath))
    if (result.updated && result.previousPath !== result.relativePath) {
      this.enqueueIndex(result.previousPath)
    }
    return result
  }

  public async undoJob(jobId: string): Promise<KbJobRecord> {
    await this.ensureInitialized()
    const job = await this.pipeline!.undoJob(jobId)
    if (job.state === 'reverted' && job.writtenPath) {
      if (job.writtenPath) this.enqueueIndex(job.writtenPath)
    }
    return job
  }

  public async captureClipboardIngestResults(): Promise<KbIngestResult[]> {
    const jobs = await this.captureClipboard()
    return jobs.map(toIngestResult)
  }

  public async captureScreenshotIngestResult(): Promise<KbIngestResult | null> {
    const job = await this.captureScreenshot()
    return job ? toIngestResult(job) : null
  }

  public async rebuildIndex(): Promise<void> {
    await this.ensureInitialized()
    this.ollamaRuntimeCache = null
    await this.syncWorkerEmbeddingModel(false).catch(() => {})
    const client = await this.ensureWorkerStarted()
    await client.rebuildAll()
  }

  public async pauseIndex(): Promise<void> {
    await this.ensureInitialized()
    const client = await this.ensureWorkerStarted()
    await client.pause()
  }

  public async resumeIndex(): Promise<void> {
    await this.ensureInitialized()
    const client = await this.ensureWorkerStarted()
    await client.resume()
    this.flushPendingIndexPaths(client)
  }

  public async downloadModel(): Promise<KbModelStatus> {
    await this.ensureInitialized()
    const modelId = await this.resolveActiveLocalModelId()
    const mgr = this.getModelManager(modelId)
    await mgr.download()
    await this.syncWorkerEmbeddingModel(true).catch((err) => {
      console.warn('[KbService] 模型下载后重载索引模型失败:', err)
    })
    return mgr.getStatus()
  }

  public cancelModelDownload(): void {
    this.getModelManager(this.activeLocalModelId).cancel()
  }

  public async importModel(options?: KbModelImportOptions): Promise<KbModelImportResult> {
    await this.ensureInitialized()
    const modelId = await this.resolveActiveLocalModelId()
    const mgr = this.getModelManager(modelId)
    let sourcePath = typeof options?.path === 'string' ? options.path.trim() : ''
    if (!sourcePath) {
      const parentWin = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : undefined
      const isDir = options?.mode === 'directory'
      const dialogOpts: Electron.OpenDialogOptions = {
        title: isDir ? `选择 ${modelId} 本地模型目录` : `选择 ${modelId} 模型压缩包 (.zip)`,
        properties: isDir ? ['openDirectory'] : ['openFile'],
        ...(isDir ? {} : { filters: [{ name: '模型离线包 (ZIP)', extensions: ['zip'] }] })
      }
      const res = parentWin
        ? await dialog.showOpenDialog(parentWin, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts)
      if (res.canceled || !res.filePaths[0]) {
        return { canceled: true }
      }
      sourcePath = res.filePaths[0]
    }
    await mgr.importLocal(sourcePath)
    await this.syncWorkerEmbeddingModel(true).catch((err) => {
      console.warn('[KbService] 模型导入后重载索引模型失败:', err)
    })
    return {
      canceled: false,
      status: await mgr.getStatus()
    }
  }

  public dispose(): void {
    this.disposed = true
    void this.agentClient?.close()
    this.agentClient = undefined
    this.agentProgressListeners.clear()
    this.workerEpoch += 1
    this.approvedIngestDirs.clear()
    this.pendingIndexPaths.clear()
    this.activeIngestCount = 0
    this.abortAllRagRequests()
    this.connectorSync.stop()
    this.unregisterShortcuts()
    this.argBatcher?.dispose()
    this.argBatcher = null
    this.cardWindow.dispose()
    for (const mgr of this.modelManagers.values()) {
      mgr.cancel()
    }
    this.unsubscribeWorkerProgress?.()
    this.unsubscribeWorkerProgress = null
    this.activeEmbeddingKey = null
    if (this.workerClient) {
      const client = this.workerClient
      this.workerClient = null
      void client.dispose().catch(() => {})
    }
    this.started = false
    this.initialized = false
  }
}
