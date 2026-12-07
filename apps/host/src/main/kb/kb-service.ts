import { app, BrowserWindow, dialog, globalShortcut, nativeImage, shell } from 'electron'
import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { KbConfig, KbJobRecord, KbPrivacy, KbSourceType } from '../../shared/kb.ts'
import { AiService } from '../ai/ai-service.ts'
import type { AiServiceCore } from '../ai/ai-service-core.ts'
import { PluginViewContainerManager } from '../container/plugin-view.ts'
import { ScreenshotService } from '../services/screenshot-service.ts'
import { systemClipboard } from '../services/system-clipboard.ts'
import { workspaceChild } from '../services/workspace-path.ts'
import { WorkspaceService } from '../services/workspace-service.ts'
import { CardWindowManager } from './card-window.ts'
import { extractKbIngestArgs, IngestArgBatcher } from './capture-core.ts'
import { detectImageMime, type ImageResizer } from './image-prep.ts'
import { KbJobManager } from './jobs.ts'
import { initKbDirectory, KbConfigStore } from './kb-config.ts'
import { KbIngestPipeline } from './kb-ingest-pipeline.ts'
import { syncContextMenuRegistry } from './shell-menu-core.ts'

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

/**
 * Host singleton orchestrating knowledge base initialization, global capture shortcuts,
 * Explorer context menu sync & `--kb-ingest` batching, cloud AI consent, and ingestion pipelines.
 */
export class KbService {
  private static instance: KbService | null = null
  private readonly configStore: KbConfigStore
  private readonly cardWindow = new CardWindowManager()
  private mainWindow: BrowserWindow | null = null
  private jobManager: KbJobManager | null = null
  private pipeline: KbIngestPipeline | null = null
  private argBatcher: IngestArgBatcher | null = null
  private initPromise: Promise<void> | null = null
  private initialized = false
  private started = false
  private disposed = false
  private registeredClipboardShortcut: string | null = null
  private registeredScreenshotShortcut: string | null = null
  private shortcutStatus = { clipboardOk: false, screenshotOk: false }
  private consentLock: Promise<boolean> | null = null
  private recentConsentDeclines = new Map<string, number>()

  private constructor() {
    this.configStore = new KbConfigStore({
      configPath: join(app.getPath('userData'), 'kb-config.json'),
      defaultRootDir: getDefaultKbRootDir()
    })
    WorkspaceService.getInstance().setScopeResolver('knowledge-base', () => this.configStore.getConfig().rootDir)
  }

  public static getInstance(): KbService {
    if (!KbService.instance) {
      KbService.instance = new KbService()
    }
    return KbService.instance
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
        this.pipeline = this.buildPipeline(aiCore)
        this.ensureBatcher()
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

  public dispose(): void {
    this.disposed = true
    this.unregisterShortcuts()
    this.argBatcher?.dispose()
    this.argBatcher = null
    this.cardWindow.dispose()
    this.started = false
  }
}
