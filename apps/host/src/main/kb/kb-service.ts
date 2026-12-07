import { app, BrowserWindow, dialog, globalShortcut, nativeImage, net, shell } from 'electron'
import { execFile } from 'node:child_process'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  KB_ENTRY_TYPES,
  KB_RESERVED_INBOX_SPACE,
  type KbAiStatus,
  type KbConfig,
  type KbConfigPatch,
  type KbDirectorySelectionResult,
  type KbEntryType,
  type KbIngestResult,
  type KbJobRecord,
  type KbMetaFile,
  type KbModelImportOptions,
  type KbModelImportResult,
  type KbModelStatus,
  type KbPendingEntry,
  type KbPrivacy,
  type KbProgressEvent,
  type KbReprocessResult,
  type KbSearchRequest,
  type KbSearchResponse,
  type KbSourceType,
  type KbSpaceConfig,
  type KbStatusResponse
} from '../../shared/kb.ts'
import { AiService } from '../ai/ai-service.ts'
import type { AiServiceCore } from '../ai/ai-service-core.ts'
import { PluginViewContainerManager } from '../container/plugin-view.ts'
import { ScreenshotService } from '../services/screenshot-service.ts'
import { systemClipboard } from '../services/system-clipboard.ts'
import { workspaceChild } from '../services/workspace-path.ts'
import { WorkspaceService } from '../services/workspace-service.ts'
import { CardWindowManager } from './card-window.ts'
import { extractKbIngestArgs, IngestArgBatcher } from './capture-core.ts'
import { BGE_DIMS, BGE_MODEL_ID, EmbeddingModelManager } from './embedding-models.ts'
import { parseEntryMarkdown } from './entry-writer.ts'
import { detectImageMime, type ImageResizer } from './image-prep.ts'
import { KbJobManager } from './jobs.ts'
import { initKbDirectory, KbConfigStore, validateSpaces } from './kb-config.ts'
import { KbIngestPipeline } from './kb-ingest-pipeline.ts'
import { syncContextMenuRegistry } from './shell-menu-core.ts'
import { KbWorkerClient, type KbReloadModelParams } from './worker-client.ts'

const execFileAsync = promisify(execFile)
const MAX_DATA_URL_LENGTH = 48 * 1024 * 1024
const CONSENT_DECLINE_COOLDOWN_MS = 10_000
const BATCH_INGEST_CONCURRENCY = 3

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

const MAX_PENDING_ENTRIES = 500
const MAX_PENDING_FILE_BYTES = 2 * 1024 * 1024
const VALID_SOURCE_TYPES = new Set<KbSourceType>(['screenshot', 'clipboard', 'file', 'mcp'])
const VALID_AI_STATUSES = new Set<KbAiStatus>(['done', 'pending', 'skipped'])

function toIngestResult(job: KbJobRecord): KbIngestResult {
  return {
    jobId: job.id,
    state: job.state,
    ...(job.writtenPath ? { writtenPath: job.writtenPath } : {})
  }
}

function buildPendingSnippet(body: string): string {
  const withoutSummary = body.replace(/^>\s*\*\*摘要\*\*：.*$/gm, '')
  const plain = withoutSummary
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.slice(0, 160)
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
  private readonly modelManager: EmbeddingModelManager
  private readonly cardWindow = new CardWindowManager()
  private mainWindow: BrowserWindow | null = null
  private aiCore: AiServiceCore | null = null
  private jobManager: KbJobManager | null = null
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
  private readonly progressListeners = new Set<(event: KbProgressEvent) => void>()
  private activeEmbeddingKey: string | null = null

  private constructor() {
    const userData = app.getPath('userData')
    this.configStore = new KbConfigStore({
      configPath: join(userData, 'kb-config.json'),
      defaultRootDir: getDefaultKbRootDir()
    })
    this.modelsBaseDir = join(userData, 'kb-embedding-models')
    this.modelManager = new EmbeddingModelManager(this.modelsBaseDir, {
      fetchImpl: (input, init) => net.fetch(input as any, init as any),
      onProgress: (status) => {
        this.emitProgress({ type: 'model', status })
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

  private ensureWorkerClient(): KbWorkerClient {
    if (!this.workerClient) {
      const client = new KbWorkerClient({
        remoteEmbed: async ({ texts }) => {
          const ai = await AiService.ready()
          const result = await ai.embed(texts)
          return result.vectors
        }
      })
      this.unsubscribeWorkerProgress = client.onProgress((status) => {
        this.emitProgress({ type: 'index', status })
      })
      this.workerClient = client
    }
    return this.workerClient
  }

  private async resolveWorkerEmbeddingConfig(): Promise<{
    key: string
    params: Required<Pick<KbReloadModelParams, 'modelsBaseDir' | 'embeddingMode' | 'embeddingModel' | 'dims'>>
  }> {
    const aiCore = this.aiCore ?? (await AiService.ready())
    const status = await aiCore.getStatus()
    if (status.roles.embeddingMode === 'remote') {
      const provider = aiCore.resolveRemoteEmbeddingProvider()
      if (provider) {
        return {
          key: `remote:${provider.id}:${provider.model}`,
          params: {
            modelsBaseDir: this.modelsBaseDir,
            embeddingMode: 'remote',
            embeddingModel: provider.model,
            dims: BGE_DIMS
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
    return {
      key: `local:${BGE_MODEL_ID}`,
      params: {
        modelsBaseDir: this.modelsBaseDir,
        embeddingMode: 'local',
        embeddingModel: BGE_MODEL_ID,
        dims: BGE_DIMS
      }
    }
  }

  private async startWorker(): Promise<void> {
    if (this.disposed) return
    const cfg = this.configStore.getConfig()
    const meta = await readKbMetaFile(cfg.rootDir)
    const { key, params } = await this.resolveWorkerEmbeddingConfig()
    this.activeEmbeddingKey = key
    const client = this.ensureWorkerClient()
    await client.start({
      rootDir: cfg.rootDir,
      kbId: meta?.kbId ?? '',
      modelsBaseDir: params.modelsBaseDir,
      embeddingMode: params.embeddingMode,
      embeddingModel: params.embeddingModel,
      dims: params.dims
    })
  }

  private async syncWorkerEmbeddingModel(force = false): Promise<void> {
    if (!this.workerClient || this.disposed) return
    const { key, params } = await this.resolveWorkerEmbeddingConfig()
    if (!force && key === this.activeEmbeddingKey) return
    this.activeEmbeddingKey = key
    await this.workerClient.reloadModel(params)
  }

  private buildPipeline(aiCore: AiServiceCore): KbIngestPipeline {
    const cfg = this.configStore.getConfig()
    this.jobManager = new KbJobManager(cfg.rootDir, {
      trashItem: (absPath) => shell.trashItem(absPath)
    })

    return new KbIngestPipeline({
      configStore: this.configStore,
      jobManager: this.jobManager,
      resizeImage: resizeWithNativeImage,
      ai: {
        chat: (purpose, request) => aiCore.chat(purpose, request),
        hasVisionProvider: () => aiCore.resolveVisionProvider() !== null,
        ensureCloudConsent: (opts) => this.ensureCloudConsent(aiCore, opts?.isImage === true)
      },
      confirmCard: (payload) => this.cardWindow.enqueueCard(payload),
      onEntryWritten: (relativePath) => {
        void this.workerClient?.enqueueFile(relativePath, 'ingest')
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
        onError: (err) => {
          console.error('[KbService] 右键批量收录执行失败:', err)
        }
      })
    }
    return this.argBatcher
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
        this.initialized = true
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

  public handleArgv(argv: string[]): void {
    const filePaths = extractKbIngestArgs(argv)
    if (filePaths.length === 0) return
    this.ensureBatcher().push(filePaths)
  }

  public async captureClipboard(): Promise<KbJobRecord[]> {
    await this.ensureInitialized()

    const fileCandidates = await readClipboardFilePaths()
    if (fileCandidates.length > 0) {
      const validFiles = await filterRegularFiles(fileCandidates)
      if (validFiles.length > 0) {
        return this.ingestFiles(validFiles)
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
      const job = await this.pipeline!.ingestText({
        text,
        sourceType: 'clipboard'
      })
      return [job]
    }

    return []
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
    return this.pipeline!.ingestFile(filePath, privacy)
  }

  public async ingestFiles(filePaths: string[], privacy?: KbPrivacy): Promise<KbJobRecord[]> {
    await this.ensureInitialized()
    if (filePaths.length === 0) return []
    const results: KbJobRecord[] = []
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
          console.warn(`[KbService] 收录文件失败 (${filePath}):`, err)
        }
      }
    })
    await Promise.all(workers)
    return results
  }

  public async ingestText(input: {
    text: string
    sourceType?: KbSourceType
    sourceName?: string
    privacy?: KbPrivacy
  }): Promise<KbJobRecord> {
    await this.ensureInitialized()
    return this.pipeline!.ingestText({
      text: input.text,
      sourceType: input.sourceType ?? 'clipboard',
      sourceName: input.sourceName,
      privacy: input.privacy
    })
  }

  public async ingestImageDataUrl(input: {
    dataUrl: string
    sourceType?: KbSourceType
    sourceName?: string
    privacy?: KbPrivacy
  }): Promise<KbJobRecord> {
    await this.ensureInitialized()
    const bytes = decodeImageDataUrl(input.dataUrl)
    return this.pipeline!.ingestImage({
      bytes,
      sourceType: input.sourceType ?? 'clipboard',
      sourceName: input.sourceName,
      privacy: input.privacy
    })
  }

  public async openEntry(relativePath: string, heading?: string): Promise<void> {
    await this.ensureInitialized()
    const cleanPath = typeof relativePath === 'string' ? relativePath.replace(/\\/g, '/').replace(/^\/+/, '').trim() : ''
    if (!cleanPath) return
    const currentCfg = this.configStore.getConfig()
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
    return this.ensureWorkerClient().search({
      query: request.query,
      filters: request.filters,
      limit: request.limit
    })
  }

  public async getStatus(): Promise<KbStatusResponse> {
    await this.ensureInitialized()
    await this.syncWorkerEmbeddingModel(false).catch(() => {})
    const config = this.configStore.getConfig()
    const index = await this.ensureWorkerClient().getStatus()
    const model = await this.modelManager.getStatus()
    const aiCore = this.aiCore ?? (await AiService.ready())
    const aiStatus = await aiCore.getStatus()
    return {
      config,
      index,
      model,
      embeddingMode: aiStatus.roles.embeddingMode,
      remoteEmbeddingConfigured: aiCore.resolveRemoteEmbeddingProvider() !== null,
      aiConfigured: aiCore.resolveChatProvider() !== null,
      visionConfigured: aiCore.resolveVisionProvider() !== null,
      shortcuts: this.getShortcutStatus()
    }
  }

  public async updateConfig(patch: KbConfigPatch): Promise<KbStatusResponse> {
    await this.ensureInitialized()
    const cleanPatch: Partial<KbConfig> = {}
    if (patch.spaces !== undefined) cleanPatch.spaces = patch.spaces
    if (patch.clipboardShortcut !== undefined) cleanPatch.clipboardShortcut = patch.clipboardShortcut
    if (patch.screenshotShortcut !== undefined) cleanPatch.screenshotShortcut = patch.screenshotShortcut
    if (patch.maxAttachmentBytes !== undefined) cleanPatch.maxAttachmentBytes = patch.maxAttachmentBytes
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

  private runDirectorySwitch<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.dirSwitchLock.then(fn, fn)
    this.dirSwitchLock = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private async switchRootDirectory(rootDir: string, spacesOverride?: KbSpaceConfig[]): Promise<void> {
    if (spacesOverride && spacesOverride.length > 0) {
      await this.configStore.updateConfig({ spaces: spacesOverride })
    }
    await this.configStore.setRootDirectory(rootDir)
    WorkspaceService.getInstance().setScopeResolver('knowledge-base', () => this.configStore.getConfig().rootDir)
    const aiCore = this.aiCore ?? (await AiService.ready())
    this.aiCore = aiCore
    this.pipeline = this.buildPipeline(aiCore)

    if (this.workerClient) {
      await this.workerClient.stop().catch(() => {})
    }
    await this.startWorker()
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
      return {
        canceled: false,
        rootDir: chosenDir,
        status: await this.getStatus()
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
      return {
        canceled: false,
        rootDir: chosenDir,
        status: await this.getStatus()
      }
    })
  }

  public async listJobs(limit = 100): Promise<KbJobRecord[]> {
    await this.ensureInitialized()
    return this.jobManager!.listJobs(limit)
  }

  public async listPendingEntries(): Promise<KbPendingEntry[]> {
    await this.ensureInitialized()
    const cfg = this.configStore.getConfig()
    const entries: Array<KbPendingEntry & { sortMs: number }> = []

    const walk = async (absDir: string, relDir: string): Promise<void> => {
      let dirEntries
      try {
        dirEntries = await readdir(absDir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of dirEntries) {
        if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue
        if (relDir === '' && /^assets$/i.test(ent.name)) continue

        const absPath = join(absDir, ent.name)
        const relPath = relDir ? `${relDir}/${ent.name}` : ent.name

        let st
        try {
          st = await lstat(absPath)
        } catch {
          continue
        }
        if (st.isSymbolicLink()) continue

        if (st.isDirectory()) {
          await walk(absPath, relPath)
        } else if (st.isFile() && ent.name.toLowerCase().endsWith('.md') && st.size <= MAX_PENDING_FILE_BYTES) {
          try {
            const markdown = await readFile(absPath, 'utf8')
            const { frontMatter, body } = parseEntryMarkdown(markdown)
            const aiObj =
              frontMatter.ai && typeof frontMatter.ai === 'object' && !Array.isArray(frontMatter.ai)
                ? (frontMatter.ai as Record<string, unknown>)
                : {}
            const rawAiStatus = typeof aiObj.status === 'string' ? aiObj.status : ''
            const aiStatus: KbAiStatus = VALID_AI_STATUSES.has(rawAiStatus as KbAiStatus)
              ? (rawAiStatus as KbAiStatus)
              : 'pending'
            const inInbox = relPath.startsWith(`${KB_RESERVED_INBOX_SPACE}/`)
            if (!inInbox && aiStatus !== 'pending') continue

            const relParts = relPath.split('/')
            const fileStem = ent.name.replace(/\.md$/i, '')
            const title =
              typeof frontMatter.title === 'string' && frontMatter.title.trim()
                ? frontMatter.title.trim()
                : fileStem
            const space =
              typeof frontMatter.space === 'string' && frontMatter.space.trim()
                ? frontMatter.space.trim()
                : relParts[0] || KB_RESERVED_INBOX_SPACE
            const category =
              typeof frontMatter.category === 'string'
                ? frontMatter.category.trim()
                : relParts.length > 2
                  ? relParts.slice(1, -1).join('/')
                  : ''
            const rawType = typeof frontMatter.type === 'string' ? frontMatter.type : ''
            const type: KbEntryType = (KB_ENTRY_TYPES as readonly string[]).includes(rawType)
              ? (rawType as KbEntryType)
              : 'knowledge'
            const tags = Array.isArray(frontMatter.tags)
              ? frontMatter.tags.map((t) => String(t).trim()).filter(Boolean)
              : []
            const privacy: KbPrivacy = frontMatter.privacy === 'private' ? 'private' : 'normal'
            const sourceObj =
              frontMatter.source && typeof frontMatter.source === 'object' && !Array.isArray(frontMatter.source)
                ? (frontMatter.source as Record<string, unknown>)
                : {}
            const rawSourceType = typeof sourceObj.type === 'string' ? sourceObj.type : ''
            const sourceType: KbSourceType = VALID_SOURCE_TYPES.has(rawSourceType as KbSourceType)
              ? (rawSourceType as KbSourceType)
              : 'file'
            const aiReason = typeof aiObj.reason === 'string' && aiObj.reason.trim() ? aiObj.reason.trim() : undefined
            const capturedAt =
              typeof frontMatter.capturedAt === 'string' && frontMatter.capturedAt.trim()
                ? frontMatter.capturedAt.trim()
                : new Date(st.mtimeMs).toISOString()
            const updatedAt =
              typeof frontMatter.updatedAt === 'string' && frontMatter.updatedAt.trim()
                ? frontMatter.updatedAt.trim()
                : new Date(st.mtimeMs).toISOString()
            const parsedTime = Date.parse(capturedAt)
            const sortMs = Number.isNaN(parsedTime) ? st.mtimeMs : parsedTime
            const snippet = buildPendingSnippet(body)

            entries.push({
              relativePath: relPath,
              title,
              space,
              category,
              type,
              tags,
              privacy,
              sourceType,
              aiStatus,
              ...(aiReason ? { aiReason } : {}),
              capturedAt,
              updatedAt,
              ...(snippet ? { snippet } : {}),
              sortMs
            })
          } catch {
            // Skip unreadable entry
          }
        }
      }
    }

    await walk(cfg.rootDir, '')
    entries.sort((a, b) => b.sortMs - a.sortMs)
    return entries.slice(0, MAX_PENDING_ENTRIES).map(({ sortMs: _sortMs, ...rest }) => rest)
  }

  public async reprocessEntry(relativePath: string): Promise<KbReprocessResult> {
    await this.ensureInitialized()
    const result = await this.pipeline!.reprocessPendingEntry(relativePath)
    if (result.updated && result.previousPath !== result.relativePath) {
      void this.workerClient?.enqueueFile(result.previousPath, 'ingest')
    }
    return result
  }

  public async undoJob(jobId: string): Promise<KbJobRecord> {
    await this.ensureInitialized()
    const job = await this.pipeline!.undoJob(jobId)
    if (job.state === 'reverted' && job.writtenPath) {
      void this.workerClient?.enqueueFile(job.writtenPath, 'ingest')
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
    await this.syncWorkerEmbeddingModel(false).catch(() => {})
    await this.ensureWorkerClient().rebuildAll()
  }

  public async pauseIndex(): Promise<void> {
    await this.ensureInitialized()
    await this.ensureWorkerClient().pause()
  }

  public async resumeIndex(): Promise<void> {
    await this.ensureInitialized()
    await this.ensureWorkerClient().resume()
  }

  public async downloadModel(): Promise<KbModelStatus> {
    await this.ensureInitialized()
    await this.modelManager.download()
    await this.syncWorkerEmbeddingModel(true).catch((err) => {
      console.warn('[KbService] 模型下载后重载索引模型失败:', err)
    })
    return this.modelManager.getStatus()
  }

  public cancelModelDownload(): void {
    this.modelManager.cancel()
  }

  public async importModel(options?: KbModelImportOptions): Promise<KbModelImportResult> {
    await this.ensureInitialized()
    let sourcePath = typeof options?.path === 'string' ? options.path.trim() : ''
    if (!sourcePath) {
      const parentWin = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : undefined
      const isDir = options?.mode === 'directory'
      const dialogOpts: Electron.OpenDialogOptions = {
        title: isDir ? '选择本地 Embedding 模型目录' : '选择本地 Embedding 模型压缩包 (.zip)',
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
    await this.modelManager.importLocal(sourcePath)
    await this.syncWorkerEmbeddingModel(true).catch((err) => {
      console.warn('[KbService] 模型导入后重载索引模型失败:', err)
    })
    return {
      canceled: false,
      status: await this.modelManager.getStatus()
    }
  }

  public dispose(): void {
    this.disposed = true
    this.unregisterShortcuts()
    this.argBatcher?.dispose()
    this.argBatcher = null
    this.cardWindow.dispose()
    this.modelManager.cancel()
    this.unsubscribeWorkerProgress?.()
    this.unsubscribeWorkerProgress = null
    if (this.workerClient) {
      const client = this.workerClient
      this.workerClient = null
      void client.dispose().catch(() => {})
    }
    this.started = false
    this.initialized = false
  }
}
