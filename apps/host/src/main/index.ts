import { requestRemoteConsent, cancelRemoteConsent } from './container/remote-consent'
import { app, BrowserWindow, globalShortcut, powerMonitor, screen } from 'electron'
import { join } from 'path'
import { execSync } from 'child_process'
import log from 'electron-log'
import { is } from '@electron-toolkit/utils'
import { registerPluginScheme, registerPluginProtocol } from './protocol'
import { setupSecurityGuards } from './security'
import { PluginViewContainerManager } from './container/plugin-view'
import { PinManager } from './container/pin-manager'
import { ShelfManager } from './container/shelf-manager'
import { registerPluginIpcBridge } from './ipc/bridge'
import { registerHostIpc } from './ipc/host-api'
import { ProxyManager } from './network/proxy-manager'
import { AppTrayManager } from './tray'
import { registerAiToolsIpc, startAiToolsRuntime, stopAiToolsRuntime } from './mcp/host-ipc'
import { registerAiServiceIpc } from './ai/ai-settings-ipc'
import { extractKbIngestArgs } from './kb/capture-core'
import { KbService } from './kb/kb-service'

// Windows 控制台编码加固：自动将终端代码页切换为 UTF-8 (65001)，仅在开发模式下生效
if (process.platform === 'win32' && is.dev) {
  try {
    execSync('chcp 65001>nul 2>&1')
  } catch {}
  process.env.LANG = 'zh_CN.UTF-8'
  process.env.LC_ALL = 'zh_CN.UTF-8'
}


// 支持通过命令行参数 --profile=<name> 或环境变量 DOUJIAO_PROFILE 指定独立 profile，支持单机多开联调
const profileArg = process.argv.find((arg) => arg.startsWith('--profile='))
const customProfile = profileArg ? profileArg.split('=')[1] : process.env.DOUJIAO_PROFILE

if (customProfile) {
  const appName = `doujiao-${customProfile}`
  app.setName(appName)
  try {
    const appData = app.getPath('appData')
    app.setPath('userData', join(appData, appName))
  } catch {}
} else {
  // 统一设定应用名称，确保 userData 目录一致为 %APPDATA%/doujiao
  app.setName('doujiao')
}

// 初始化结构化日志系统 (自动接管 console.log 并以 UTF-8 记录到 %APPDATA%/doujiao/logs/main.log)
try {
  log.initialize()
  Object.assign(console, log.functions)
} catch {}

// 0. 单实例互斥锁：防止多开冲突及底层 Chromium GPU/Disk Cache 文件锁定冲突 (0x5 ACCESS_DENIED)
const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  console.log('[Host] 检测到已有实例正在运行，自动退出当前重复进程并唤醒主窗口')
  app.quit()
  process.exit(0)
}

let mainWindow: BrowserWindow | null = null
let mainWindowHasOpened = false

// 在 app.whenReady() 之前立即注册多开监听，避免冷启动批量右键 --kb-ingest 时丢失后续实例参数
app.on('second-instance', (_event, commandLine) => {
  if (extractKbIngestArgs(commandLine).length > 0) {
    KbService.getInstance().handleArgv(commandLine)
    return
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
})

// 1. 必须在 app ready 之前声明自定义协议特权
registerPluginScheme()

function createWindow(): BrowserWindow {
  const trayManager = AppTrayManager.getInstance()
  const iconPath = trayManager.getTrayIconPath()

  const win = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    frame: false,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    backgroundColor: '#0f172a',
    icon: iconPath,
    webPreferences: {
      sandbox: true,               // 加固：开启沙箱
      contextIsolation: true,      // 加固：上下文隔离
      nodeIntegration: false,      // 禁用 Node 原生直接注入
      preload: join(__dirname, '../preload/index.cjs'),
      webSecurity: true,
      spellcheck: false
    }
  })

  // 挂载主窗口安全拦截
  setupSecurityGuards(win.webContents, false)

  const isSilentStart = process.argv.includes('--hidden')

  win.on('ready-to-show', () => {
    if (!isSilentStart) {
      win.show()
    } else {
      console.log('[Host] 开机自启或静默模式启动，主窗口常驻系统托盘')
    }
  })

  // 拦截关闭事件：默认最小化到系统托盘，除非用户明确点击退出
  win.on('close', (event) => {
    if (!AppTrayManager.getInstance().getIsQuitting()) {
      event.preventDefault()
      win.hide()
    }
  })

  // 初始化插件沙箱容器与 IPC
  const containerManager = PluginViewContainerManager.getInstance()
  containerManager.init(win)

  // 工作台首次加载就会读取状态，必须先注册贴图和暂存岛的 IPC。
  PinManager.getInstance().init(win)
  ShelfManager.getInstance().init(win)

  registerHostIpc(win)
  registerAiToolsIpc(win)
  registerAiServiceIpc(win)
  registerPluginIpcBridge()

  // 加载宿主 Shell 界面
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  win.on('closed', () => {
    containerManager.destroyAll()
    mainWindow = null
  })

  return win
}

app.whenReady().then(async () => {
  // 0. 设置 Windows AppUserModelId，确保任务栏窗口与快捷方式正确关联并展示高清图标
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.doujiao.app')
  }

  // 1. 初始化并应用网络代理策略（默认跟随系统代理，可关闭直连或自定义）
  await ProxyManager.getInstance().init()

  // 2. 在 app ready 之后注册自定义协议处理器 (protocol.handle 依赖默认 session)
  registerPluginProtocol()
  const {migrateLegacyStorageOrigins}=await import('./services/object-storage-resources')
  await migrateLegacyStorageOrigins()
  const {upgradeInstalledBundles}=await import('./plugins/bundled-install')
  await upgradeInstalledBundles()

  // 先接好宿主授权与紧急断开，再让插件桥或页面使用远程协助。
  globalShortcut.register('CommandOrControl+Alt+Shift+Esc', async () => {
    const { RemoteAssistService } = await import('./services/remote-assist/remote-assist-service')
    await RemoteAssistService.getInstance().disconnect('emergency-shortcut')
  })

  const { RemoteAssistService } = await import('./services/remote-assist/remote-assist-service')
  const { RemoteControlIndicator } = await import('./container/remote-control-indicator')
  const { RemoteAssistSessionWindow } = await import('./container/remote-assist-session-window')
  const accountService=RemoteAssistService.getInstance()
  accountService.setAccountIndicator((peer,control,sessionId)=>RemoteControlIndicator.getInstance().showForAccount(peer,control,()=>{
    if(accountService.isAccountSession(sessionId))accountService.stopAccountAccess('indicator-stopped')
  }))
  for(const event of ['lock-screen','unlock-screen','suspend','resume'] as const) powerMonitor.on(event as 'lock-screen',()=>accountService.accountPowerEvent(event))
  screen.on('display-removed',(_event,display)=>accountService.removedAccountDisplay(String(display.id)))
  let activeSessionWindow: any = null

  RemoteAssistService.getInstance().onEvent((event) => {
    if (event.type === 'incoming-request') {
      AppTrayManager.getInstance().showWindow()
      void requestRemoteConsent(mainWindow, {
        peer: event.fromDisplayName + ' (' + event.fromDeviceCode + ')',
        permission: event.permission, shareDisplay: true, paired: event.safetyCodeMatched === true
      }).then(grant => RemoteAssistService.getInstance().respondToSession(event.requestId, grant?.permission ?? 'deny', grant ?? undefined))
        .catch(() => RemoteAssistService.getInstance().respondToSession(event.requestId, 'deny'))
    }

    if (event.type === 'session-state') {
      const status = event.status
      if (status.phase === 'idle') cancelRemoteConsent()
      const isActive = status.phase === 'connecting' || status.phase === 'connected'
      AppTrayManager.getInstance().updateRemoteAssistState(isActive)

      if (isActive && !activeSessionWindow) {
        const grant = RemoteAssistService.getInstance().getSessionGrant(status.sessionId)
        if (!grant || (status.role === 'controlled' && !grant.approvedDisplayId)) {
          void RemoteAssistService.getInstance().disconnect('consent-required')
          return
        }
        activeSessionWindow = new RemoteAssistSessionWindow({
          role: status.role,
          sessionId: status.sessionId,
          permission: status.permission,
          peerDeviceCode: status.peerDeviceCode,
          approvedDisplayId: grant.approvedDisplayId,
          transferPolicy: grant.incoming,
          outgoingTransferPolicy: grant.outgoing,
          iceServers: RemoteAssistService.getInstance().getIceServers(),
          service: RemoteAssistService.getInstance(),
          onDestroy: closed => {
            if(activeSessionWindow===closed) activeSessionWindow = null
          }
        })

        if (status.role === 'controlled' && !accountService.isAccountSession(status.sessionId)) {
          try {
            RemoteControlIndicator.getInstance().show(
              status.peerDeviceCode,
              status.permission === 'control',
              () => RemoteAssistService.getInstance().disconnect('indicator-clicked')
            )
          } catch (e) {
            console.error('[RemoteControlIndicator] 显示浮条异常:', e)
          }
        }
      } else if (status.phase === 'idle') {
        if (activeSessionWindow) {
          activeSessionWindow.destroy()
          activeSessionWindow = null
        }
        try {
          RemoteControlIndicator.getInstance().hide()
        } catch (e) {
          console.error('[RemoteControlIndicator] 隐藏浮条异常:', e)
        }
      }
    }

    if (event.type === 'session-ended') {
      if (activeSessionWindow) {
        activeSessionWindow.destroy()
        activeSessionWindow = null
      }
      try {
        RemoteControlIndicator.getInstance().hide()
      } catch {}
    }
  })

  mainWindow = createWindow()
  mainWindowHasOpened = true
  AppTrayManager.getInstance().init(mainWindow)

  const { ScreenshotService } = await import('./services/screenshot-service')
  ScreenshotService.getInstance().init(mainWindow)
  await startAiToolsRuntime()
  const { ScreenRecordingService } = await import('./services/screen-recording-service')
  ScreenRecordingService.getInstance().init(mainWindow)
  const { DiskCleanerService } = await import('./services/disk-cleaner/service')
  void DiskCleanerService.getInstance().recoverOnStartup()
  void KbService.getInstance().init(mainWindow).catch((err) => {
    console.error('[Host] 初始化知识库服务失败:', err)
  })
  const { AssistantService } = await import('./assistant/service')
  void AssistantService.getInstance().init(mainWindow).catch((err) => {
    console.error('[Host] 初始化智能助手服务失败:', err)
  })
  powerMonitor.on('resume', () => {
    void AssistantService.getInstance().onSystemResume().catch(() => {})
  })
  powerMonitor.on('on-ac', () => {
    void AssistantService.getInstance().onAcPowerRestored().catch(() => {})
  })

  // 5. 启动主程序静默更新检测（延时 4 秒，不阻塞首屏）
  const { AppUpdateService } = await import('./services/app-update-service')
  AppUpdateService.getInstance().startAutoCheck((info) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('host:app-update:available', info)
    }
  })

  app.on('activate', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    } else if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  // Storage migration closes its temporary windows before the first shell opens.
  if (mainWindowHasOpened && process.platform !== 'darwin') {
    app.quit()
  }
})

let shutdown: Promise<void> | undefined
let readyToQuit = false
app.on('before-quit', (event) => {
  if (readyToQuit) return
  event.preventDefault()
  if (shutdown) return shutdown
  AppTrayManager.getInstance().setQuitting(true)
  shutdown = (async () => {
    cancelRemoteConsent()
    PinManager.getInstance().unregisterShortcuts()
    PinManager.getInstance().closeAllPins()
    ShelfManager.getInstance().shutdown()
    KbService.getInstance().dispose()
    globalShortcut.unregister('CommandOrControl+Alt+Shift+Esc')
    await Promise.allSettled([
      stopAiToolsRuntime(),
      import('./services/clipboard-service').then(m => m.ClipboardHistoryService.shutdown()),
      import('./services/screenshot-service').then(m => m.ScreenshotService.getInstance().unregisterGlobalShortcuts()),
      import('./services/screen-recording-service').then(m => m.ScreenRecordingService.getInstance().shutdown()),
      import('./services/disk-cleaner/service').then(m => m.DiskCleanerService.getInstance().shutdown()),
      import('./assistant/service').then(m => m.AssistantService.getInstance().shutdown()),
      import('./services/remote-assist/remote-assist-service').then(m => m.RemoteAssistService.getInstance().disconnect('app-quit'))
    ])
    PluginViewContainerManager.getInstance().destroyAll()
    AppTrayManager.getInstance().destroy()
  })().finally(() => {
    readyToQuit = true
    app.quit()
  })
  return shutdown
})
