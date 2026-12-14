import { app, BrowserWindow, dialog, Notification, powerMonitor, shell, type WebContents } from 'electron'
import { readFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import type { AssistantEvent } from '../../shared/assistant.ts'
import { AiService } from '../ai/ai-service.ts'
import { getDouyinCookie, getDynamicTtwid } from '../auth/douyin-auth.ts'
import { PluginViewContainerManager } from '../container/plugin-view.ts'
import { canDeliver } from '../ipc/plugin-sender.ts'
import { KbService } from '../kb/kb-service.ts'
import { parseEntryMarkdown, normalizeParsedFrontMatter } from '../kb/entry-writer.ts'
import { getSharedHostToolsForAssistant } from '../mcp/host-ipc.ts'
import { FFmpegManager } from '../media/ffmpeg-manager.ts'
import { WhisperManager } from '../media/whisper-manager.ts'
import { YtDlpManager } from '../media/ytdlp-manager.ts'
import { PluginManager } from '../plugins/plugin-manager.ts'
import { ClipboardHistoryService } from '../services/clipboard-service.ts'
import { DiskCleanerService } from '../services/disk-cleaner/service.ts'
import { WorkspaceService } from '../services/workspace-service.ts'
import { DownloadTaskManager } from '../tasks/download-manager.ts'
import { AppTrayManager } from '../tray.ts'
import { OpenAiCompatDriver } from './kernel/openai-compat-driver.ts'
import { AssistantRuntime } from './runtime/assistant-runtime.ts'
import { assertSafePublicUrl, isBlockedIpAddress } from './safety/net-guard.ts'
import { AssistantStore } from './store/assistant-store.ts'
import { createFsTools } from './tools/fs-tools.ts'
import { createLinkageTools } from './tools/linkage-tools.ts'
import { createNetTools } from './tools/net-tools.ts'
import { createOfficeTools, OfficeWorkerClient } from './tools/office-tools.ts'
import { createPythonRunTool } from './tools/python-tool.ts'
import { AssistantToolRegistry } from './tools/registry.ts'
import { createShellExecTool } from './tools/shell-tool.ts'
import { createSystemDiagTools, PersistentReadOnlyPs } from './tools/system-diag.ts'
import { createVideoTools } from './tools/video-tools.ts'

export class AssistantService {
  private static instance: AssistantService | null = null

  private mainWindow: BrowserWindow | null = null
  private listeners = new Set<WebContents>()
  private store: AssistantStore | null = null
  private runtime: AssistantRuntime | null = null
  private psDiag: PersistentReadOnlyPs | null = null
  private officeWorker: OfficeWorkerClient | null = null
  private initPromise: Promise<void> | null = null
  private initialized = false

  private constructor() {}

  public static getInstance(): AssistantService {
    if (!AssistantService.instance) {
      AssistantService.instance = new AssistantService()
    }
    return AssistantService.instance
  }

  public registerListener(wc: WebContents): void {
    if (wc.isDestroyed()) return
    this.listeners.add(wc)
    wc.once('destroyed', () => {
      this.listeners.delete(wc)
    })
  }

  private broadcast(event: AssistantEvent): void {
    for (const wc of [...this.listeners]) {
      if (wc.isDestroyed()) {
        this.listeners.delete(wc)
        continue
      }
      if (canDeliver(wc, 'plugin:assistant:get-status')) {
        try {
          wc.send('plugin:assistant:event', event)
        } catch {
          // Ignore disposed listener
        }
      }
    }
  }

  public async init(mainWindow?: BrowserWindow | null): Promise<void> {
    if (mainWindow) this.mainWindow = mainWindow
    if (this.initialized) return
    if (this.initPromise) {
      await this.initPromise
      return
    }

    this.initPromise = (async () => {
      const userData = app.getPath('userData')
      const store = new AssistantStore(path.join(userData, 'assistant'))
      this.store = store

      const aiCore = await AiService.ready()
      const psDiag = new PersistentReadOnlyPs()
      this.psDiag = psDiag
      const officeWorker = new OfficeWorkerClient({
        workerPath: path.join(__dirname, 'assistantOfficeWorker.js')
      })
      this.officeWorker = officeWorker

      const registry = new AssistantToolRegistry({
        isPluginEnabled: (pluginId) => {
          if (pluginId === 'ai-assistant') return true
          return PluginManager.getInstance().isPluginAvailable(pluginId)
        }
      })

      // 1. 桥接已有 16 个 host-tools（仅向模型暴露 12 个，截图与 OCR 4 个保留给预制场景内部调用）
      const hiddenSharedHostTools = new Set([
        'screen_capture',
        'screen_capture_fullscreen',
        'image_import',
        'ocr_recognize'
      ])
      const sharedHostTools = getSharedHostToolsForAssistant(() =>
        WorkspaceService.getInstance().getDirectory('markdown-editor')
      )
      for (const tool of sharedHostTools) {
        registry.registerSharedHostTool(tool, {
          exposeToModel: !hiddenSharedHostTools.has(tool.name)
        })
      }

      // 2. 5 个系统只读诊断工具（仅限预制场景内部使用，不向大模型对话暴露）
      for (const tool of createSystemDiagTools(psDiag)) {
        registry.register({ ...tool, exposeToModel: false })
      }

      const protectedPaths = { userDataDir: userData }

      // 3. 1 个受控 Shell 执行工具 + 1 个受控 Python 执行工具
      let runtimeRef: AssistantRuntime | null = null
      registry.register(
        createShellExecTool({
          getAuthorizedDirs: () => store.getConfig().authorizedDirs,
          getLogsDir: () => store.logsDir,
          protectedPaths,
          nextSeq: () => runtimeRef?.nextShellSeq() ?? Date.now()
        })
      )
      registry.register(
        createPythonRunTool({
          getAuthorizedDirs: () => store.getConfig().authorizedDirs,
          getLogsDir: () => store.logsDir,
          protectedPaths,
          nextSeq: () => runtimeRef?.nextShellSeq() ?? Date.now()
        })
      )

      // 4. 6 个办公文档与整理工具（仅限预制场景内部使用，不向大模型对话暴露）
      for (const tool of createOfficeTools({
        workerClient: officeWorker,
        getAuthorizedDirs: () => store.getConfig().authorizedDirs,
        protectedPaths,
        saveUndoBatch: (batch) => store.saveUndoBatch(batch)
      })) {
        registry.register({ ...tool, exposeToModel: false })
      }

      // 5. 第一批核心新增工具：文件/压缩包（4）、网页与资源下载（2）、统一视频解析下载（2）
      const getDefaultDownloadDir = () => DownloadTaskManager.getInstance().getDownloadDir()
      for (const tool of createFsTools({
        getAuthorizedDirs: () => store.getConfig().authorizedDirs,
        protectedPaths,
        trashItem: (filePath) => shell.trashItem(filePath)
      })) {
        registry.register(tool)
      }
      for (const tool of createNetTools({
        getAuthorizedDirs: () => store.getConfig().authorizedDirs,
        getDefaultDownloadDir,
        protectedPaths
      })) {
        registry.register(tool)
      }
      for (const tool of createVideoTools({
        getAuthorizedDirs: () => store.getConfig().authorizedDirs,
        getDefaultDownloadDir,
        protectedPaths,
        getDouyinAuth: async () => ({
          cookie: await getDouyinCookie().catch(() => ''),
          ttwid: await getDynamicTtwid().catch(() => '')
        }),
        ensureYtDlp: (opts) => YtDlpManager.getInstance().ensureInstalled(opts),
        runYtDlp: (args, opts) => YtDlpManager.getInstance().run(args, opts),
        getFfmpegDir: async () => {
          const st = await FFmpegManager.getInstance().getStatus()
          return st.installed && st.path ? path.dirname(st.path) : undefined
        },
        enqueueHostDownload: async ({ url, audioUrl, filename, headers, signal, onProgress }) => {
          await assertSafePublicUrl(url)
          if (audioUrl) await assertSafePublicUrl(audioUrl)
          const dm = DownloadTaskManager.getInstance()
          const syncValidate = (raw: string) => {
            const u = new URL(raw)
            if (u.protocol !== 'https:' && u.protocol !== 'http:') {
              throw new Error(`不支持的下载协议: ${u.protocol}`)
            }
            if (u.username || u.password) {
              throw new Error('下载 URL 不允许包含凭据')
            }
            const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
            if (
              !host ||
              host === 'localhost' ||
              host.endsWith('.localhost') ||
              host.endsWith('.local') ||
              host.endsWith('.internal') ||
              host === 'metadata.google.internal'
            ) {
              throw new Error(`禁止下载本地或内网地址: ${host}`)
            }
            if (net.isIP(host) && isBlockedIpAddress(host)) {
              throw new Error(`禁止下载内网或保留 IP: ${host}`)
            }
          }
          return await new Promise<string>((resolve, reject) => {
            let taskId = ''
            let lastBucket = -1
            let settled = false
            const onAbort = () => {
              if (taskId) dm.cancel(taskId)
              if (!settled) {
                settled = true
                unsubscribe()
                signal?.removeEventListener('abort', onAbort)
                reject(new Error('视频下载已取消'))
              }
            }
            const unsubscribe = dm.subscribe((info, owner) => {
              if (!taskId || info.taskId !== taskId || owner !== 'ai-assistant' || settled) return
              const bucket = Math.floor((info.progress ?? 0) / 10)
              if (bucket !== lastBucket || info.status === 'merging') {
                lastBucket = bucket
                onProgress?.(`[download] ${info.filename}: ${info.progress ?? 0}% (${info.speed || ''})\n`)
              }
              if (info.status === 'completed') {
                settled = true
                unsubscribe()
                signal?.removeEventListener('abort', onAbort)
                try {
                  resolve(dm.claim(taskId, 'ai-assistant'))
                } catch (err) {
                  reject(err)
                }
              } else if (info.status === 'failed') {
                settled = true
                unsubscribe()
                signal?.removeEventListener('abort', onAbort)
                reject(new Error(info.error || '视频下载失败'))
              }
            })
            signal?.addEventListener('abort', onAbort, { once: true })
            dm.enqueue({ url, audioUrl, filename, headers }, 'ai-assistant', syncValidate)
              .then((id) => {
                taskId = id
                if (signal?.aborted) onAbort()
              })
              .catch((err) => {
                if (!settled) {
                  settled = true
                  unsubscribe()
                  signal?.removeEventListener('abort', onAbort)
                  reject(err)
                }
              })
          })
        }
      })) {
        registry.register(tool)
      }

      // 5. 4 个工具箱联动工具
      for (const tool of createLinkageTools({
        getAuthorizedDirs: () => store.getConfig().authorizedDirs,
        protectedPaths,
        checkWhisperReady: () => {
          const st = WhisperManager.getInstance().getStatus()
          const hasReadyModel = st.models.some((m) => m.installed)
          return {
            installed: st.installed,
            hasReadyModel,
            message: !st.installed
              ? '尚未安装 Whisper 语音转写引擎，请先在视频分析插件中安装'
              : !hasReadyModel
                ? '尚未下载 Whisper 语音转写模型'
                : undefined
          }
        },
        transcribe: async ({ inputPath, language, onProgress, signal }) => {
          const st = WhisperManager.getInstance().getStatus()
          const model = st.models.find((m) => m.installed) ?? st.models[0]
          const outDir = path.join(userData, 'assistant', 'logs', `whisper-${Date.now()}`)
          const res = await WhisperManager.getInstance().transcribe(
            {
              inputPath,
              outDir,
              modelId: (model?.modelId ?? 'small') as any,
              language: (language === 'en' ? 'en' : language === 'zh' ? 'zh' : 'auto') as any
            },
            (p) => onProgress?.(p.percent ?? 0)
          )
          if (signal?.aborted) throw new Error('转写已取消')
          const plainText =
            (res.transcriptPath ? await readFile(res.transcriptPath, 'utf8').catch(() => '') : '') ||
            res.segments.map((s) => s.text).join('\n')
          const srtText = res.srtPath ? await readFile(res.srtPath, 'utf8').catch(() => undefined) : undefined
          const lastSeg = res.segments[res.segments.length - 1]
          return {
            text: plainText,
            srt: srtText,
            durationSec: lastSeg ? lastSeg.end : undefined,
            engine: `whisper ${res.modelId}`
          }
        },
        scanDiskSpace: async () => {
          const overview = await DiskCleanerService.getInstance().getDriveOverview()
          return {
            drives: overview.drives.map((d) => ({
              drive: d.letter,
              totalBytes: d.totalBytes,
              freeBytes: d.freeBytes,
              usedPct: d.totalBytes > 0 ? Number((((d.totalBytes - d.freeBytes) / d.totalBytes) * 100).toFixed(1)) : 0,
              isSystemDrive: d.isSystemDrive
            }))
          }
        },
        recentSources: {
          listNotes: async (sinceMs) => {
            if (!PluginManager.getInstance().isPluginAvailable('notepad')) return []
            const ws = WorkspaceService.getInstance()
            const files = await ws.listFiles('notepad', ['.txt'], '', true).catch(() => [])
            const out: Array<{ path: string; updatedAt: number; content: string }> = []
            for (const f of files) {
              if (f.isDirectory || f.updatedAt < sinceMs) continue
              const content = await ws.readFile('notepad', f.relativePath).catch(() => '')
              if (content) out.push({ path: f.relativePath, updatedAt: f.updatedAt, content })
            }
            return out
          },
          listMarkdown: async (sinceMs) => {
            if (!PluginManager.getInstance().isPluginAvailable('markdown-editor')) return []
            const ws = WorkspaceService.getInstance()
            const files = await ws.listFiles('markdown-editor', ['.md'], '', true).catch(() => [])
            const out: Array<{ path: string; updatedAt: number; content: string }> = []
            for (const f of files) {
              if (f.isDirectory || f.updatedAt < sinceMs) continue
              const content = await ws.readFile('markdown-editor', f.relativePath).catch(() => '')
              if (content) out.push({ path: f.relativePath, updatedAt: f.updatedAt, content })
            }
            return out
          },
          listClipboard: async (sinceMs) => {
            if (!PluginManager.getInstance().isPluginAvailable('clipboard-history')) return []
            const list = await ClipboardHistoryService.getInstance().getMetadata()
            return list
              .filter((i) => i.type === 'text' && i.timestamp >= sinceMs && i.text)
              .map((i) => ({ id: i.id, text: i.text, timestamp: i.timestamp }))
          },
          listKbEntries: async (sinceMs) => {
            if (!PluginManager.getInstance().isPluginAvailable('knowledge-base')) return []
            const kb = KbService.getInstance()
            const rootDir = await kb.getReadyRootDir().catch(() => '')
            if (!rootDir) return []
            const hits = await kb
              .search({ query: '笔记 记录 总结 问题 方案', limit: 20, filters: { excludePrivate: true } })
              .catch(() => null)
            if (!hits) return []
            const out: Array<{ path: string; title: string; updatedAt: number; snippet: string; privacy?: string }> = []
            for (const item of hits.hits ?? []) {
              try {
                const raw = await readFile(path.join(rootDir, item.path), 'utf8')
                const parsed = parseEntryMarkdown(raw)
                const fm = normalizeParsedFrontMatter(parsed.frontMatter)
                if (fm.privacy === 'private') continue
                const updatedAt = Date.parse(fm.updatedAt || fm.capturedAt || '') || Date.now()
                if (updatedAt < sinceMs) continue
                out.push({
                  path: item.path,
                  title: fm.title || item.title,
                  updatedAt,
                  snippet: parsed.body.slice(0, 800),
                  privacy: fm.privacy
                })
              } catch {
                // Skip unreadable KB entry
              }
            }
            return out
          }
        },
        openPluginTarget: async (input) => {
          if (input.kind === 'folder' && input.path) {
            shell.showItemInFolder(input.path)
            return { opened: true }
          }
          if (input.kind === 'markdown' && input.path) {
            await PluginViewContainerManager.getInstance().showPlugin('markdown-editor', {
              type: 'open-file',
              root: 'markdown-editor',
              path: input.path
            })
            return { opened: true }
          }
          if (input.kind === 'kb' && input.path) {
            await PluginViewContainerManager.getInstance().showPlugin('knowledge-base', {
              type: 'open-file',
              root: 'knowledge-base',
              path: input.path
            })
            return { opened: true }
          }
          return { opened: false }
        }
      })) {
        registry.register(tool)
      }

      const runtime = new AssistantRuntime({
        store,
        registry,
        protectedPaths,
        getDefaultDownloadDir,
        getDriver: () => new OpenAiCompatDriver(aiCore, { timeoutMsOverride: 180_000 }),
        getActiveProvider: () => aiCore.getActiveChatProviderInfo(),
        pickAuthorizedDirectory: async (title?: string) => {
          const win = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : BrowserWindow.getFocusedWindow()
          if (!win) throw new Error('主窗口不可用')
          const selected = await dialog.showOpenDialog(win, {
            title: title || '选择智能助手办公授权目录',
            properties: ['openDirectory']
          })
          return selected.canceled ? null : selected.filePaths[0] ?? null
        },
        getAutoStartEnabled: () => AppTrayManager.getInstance().getAutoStart(),
        setAutoStartEnabled: (enabled) => {
          AppTrayManager.getInstance().updateAutoStart(enabled)
          return AppTrayManager.getInstance().getAutoStart()
        },
        isWhisperInstalled: () => WhisperManager.getInstance().getStatus().installed,
        isOnAcPower: () => {
          try {
            return !powerMonitor.isOnBatteryPower()
          } catch {
            return true
          }
        },
        openArtifactTarget: async ({ artifact, mode }) => {
          if (mode === 'reveal' && artifact.path) {
            if (artifact.kind === 'markdown' && !path.isAbsolute(artifact.path)) {
              WorkspaceService.getInstance().showItemInFolder('markdown-editor', artifact.path)
            } else if (artifact.kind === 'notepad' && !path.isAbsolute(artifact.path)) {
              WorkspaceService.getInstance().showItemInFolder('notepad', artifact.path)
            } else {
              shell.showItemInFolder(artifact.path)
            }
            return { opened: true }
          }
          if (artifact.kind === 'markdown' && artifact.path) {
            if (path.isAbsolute(artifact.path)) {
              await shell.openPath(artifact.path)
            } else {
              await PluginViewContainerManager.getInstance().showPlugin('markdown-editor', {
                type: 'open-file',
                root: 'markdown-editor',
                path: artifact.path
              })
            }
            return { opened: true }
          }
          if (artifact.kind === 'notepad') {
            await PluginViewContainerManager.getInstance().showPlugin('notepad')
            return { opened: true }
          }
          if (artifact.kind === 'kb') {
            await PluginViewContainerManager.getInstance().showPlugin('knowledge-base')
            return { opened: true }
          }
          if (artifact.path) {
            await shell.openPath(artifact.path)
            return { opened: true }
          }
          return { opened: false }
        },
        onEmitEvent: (event) => this.broadcast(event),
        onNotify: (n) => {
          if (!Notification.isSupported()) return
          const notif = new Notification({ title: n.title, body: n.body, silent: false })
          notif.on('click', () => {
            AppTrayManager.getInstance().showWindow()
            if (n.runId) {
              void PluginViewContainerManager.getInstance().showPlugin('ai-assistant', {
                type: 'open-run',
                runId: n.runId
              })
            } else {
              void PluginViewContainerManager.getInstance().showPlugin('ai-assistant')
            }
          })
          notif.show()
        },
        onTrayStateChange: (state) => {
          AppTrayManager.getInstance().updateAssistantState(state)
        }
      })

      runtimeRef = runtime
      this.runtime = runtime
      await runtime.init()
      this.initialized = true
    })().catch((err) => {
      this.initPromise = null
      throw err
    })

    await this.initPromise
  }

  public async ready(): Promise<AssistantRuntime> {
    if (!this.initialized) {
      await this.init(this.mainWindow)
    }
    if (!this.runtime) {
      throw new Error('智能助手服务未能初始化')
    }
    return this.runtime
  }

  public async setSchedulerPausedFromTray(paused: boolean): Promise<void> {
    const rt = await this.ready()
    await rt.setSchedulerPaused(paused)
  }

  public async stopAllFromTray(): Promise<void> {
    if (!this.runtime) return
    await this.runtime.stopAllRuns('通过系统托盘停止全部助手任务')
  }

  public async onSystemResume(): Promise<void> {
    await this.runtime?.onSystemResume()
  }

  public async onAcPowerRestored(): Promise<void> {
    await this.runtime?.onAcPowerRestored()
  }

  public async shutdown(): Promise<void> {
    await this.runtime?.shutdown()
    this.psDiag?.dispose()
    await this.officeWorker?.close().catch(() => {})
  }
}
