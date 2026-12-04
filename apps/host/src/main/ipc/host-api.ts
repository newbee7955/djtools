import { grantFile,requireFile } from './file-grants'
import { DirectorySelections } from '../services/workspace-path.ts'
import { trustedHost } from './plugin-sender'
import { hostWorkspaceScope,validateHostArguments } from './plugin-policy.ts'
import { ipcMain, BrowserWindow, dialog, shell, app } from 'electron'
import { existsSync } from 'fs'
import { dirname, join } from 'path'
import { PluginViewContainerManager } from '../container/plugin-view'
import { MoreMenuPopoverManager } from '../container/more-menu-popover'
import { ShelfManager } from '../container/shelf-manager'
import { DownloadTaskManager } from '../tasks/download-manager'
import { PluginManager } from '../plugins/plugin-manager'
import { getDouyinLoginStatus, openDouyinLoginWindow } from '../auth/douyin-auth'
import { ProxyManager, NetworkProxyConfig } from '../network/proxy-manager'
import { ConfigBackupService } from '../services/config-backup-service'
import { AppTrayManager } from '../tray'
import { albumModels } from '../services/album-model-host'
import type { AlbumGroup } from '../../shared/album-models'

export function registerHostIpc(mainWindow: BrowserWindow): void {
  const selections=new DirectorySelections()
  const handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => any) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel,(event,...args)=>{if(!trustedHost(event,mainWindow))throw Error('宿主请求未获授权');validateHostArguments(channel,args);return listener(event,...args)})
  }
  const containerManager = PluginViewContainerManager.getInstance()
  const moreMenuManager = MoreMenuPopoverManager.getInstance()
  moreMenuManager.init(mainWindow)
  const taskManager = DownloadTaskManager.getInstance()
  const pluginManager = PluginManager.getInstance()
  handle('host:album-models:status', () => albumModels().status())
  handle('host:album-models:action', async (_, action: string, id: AlbumGroup) => {
    const models = albumModels()
    if (action === 'pause') return models.pause(id)
    if (action === 'remove') return models.remove(id)
    if (action === 'download' || action === 'verify') return models.ensure(id, undefined, action === 'verify')
    throw Error('未知模型操作')
  })
  handle('host:album-models:import', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择相册模型离线包', properties: ['openFile'], filters: [{ name: '相册模型', extensions: ['zip'] }]
    })
    if (result.canceled || !result.filePaths[0]) return false
    await albumModels().importZip(result.filePaths[0])
    return true
  })

  function refreshPluginState(pluginId?: string) {
    if (pluginId === 'drop-shelf') ShelfManager.getInstance().syncAvailability()
    AppTrayManager.getInstance().rebuildContextMenu()
  }

  // 1. 切换视图：展示插件沙箱
  handle('host:plugins:show', async (_, pluginId: string) => {
    await containerManager.showPlugin(pluginId)
    return { success: true }
  })

  // 2. 切换视图：隐藏当前插件沙箱（返回市场或设置页）
  handle('host:plugins:hide', async () => {
    containerManager.hideCurrentPlugin()
    return { success: true }
  })

  // 2.1 动态同步侧边栏宽度 (折叠/展开适配)
  handle('host:view:set-sidebar-width', async (_, width: number) => {
    containerManager.setSidebarWidth(width)
    return { success: true }
  })

  // 2.2 动态同步右侧抽屉宽度 (下载管理抽屉展开/关闭适配)
  handle('host:view:set-right-drawer-width', async (_, width: number) => {
    containerManager.setRightDrawerWidth(width)
    return { success: true }
  })

  // 2.2.1 动态同步左侧“更多插件”悬浮菜单宽度 (已由悬浮层接管，保持兼容)
  handle('host:view:set-left-overlay-width', async (_, width: number) => {
    containerManager.setLeftOverlayWidth(width)
    return { success: true }
  })

  // 2.2.2 更多插件悬浮浮层控制 (不挤压 WebContentsView，真正悬浮在主视口上方)
  handle('host:more-menu:show', async (_, params: any) => {
    moreMenuManager.show(params)
    return { success: true }
  })

  handle('host:more-menu:hide', async () => {
    moreMenuManager.hide()
    return { success: true }
  })

  handle('host:more-menu:schedule-hide', async (_, delayMs?: number) => {
    moreMenuManager.scheduleHide(delayMs)
    return { success: true }
  })

  // 2.3 动态同步应用主体/主题外观至沙箱插件
  handle('host:view:set-theme', async (_, theme: string) => {
    containerManager.setTheme(theme)
    return { success: true }
  })

  // 3. 插件管理：获取所有插件（包含内置与已安装）
  handle('host:plugins:list', async () => {
    return pluginManager.listAllPlugins()
  })

  // 4. 插件管理：选择并安装本地 ZIP 插件包
  handle('host:plugins:install-zip', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择插件安装包 (ZIP)',
      filters: [{ name: 'Zip Archive', extensions: ['zip'] }],
      properties: ['openFile']
    })

    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true }
    }

    try {
      const result = await pluginManager.installFromZip(res.filePaths[0])
      if (result.pluginId) {
        containerManager.destroyPluginView(result.pluginId)
      }
      refreshPluginState(result.pluginId)
      return result
    } catch (err: any) {
      console.error('[HostApi] 安装插件失败:', err)
      return { success: false, error: err?.message || '安装失败' }
    }
  })

  // 5. 插件管理：卸载插件
  handle('host:plugins:uninstall', async (_, pluginId: string) => {
    containerManager.destroyPluginView(pluginId)
    const success = pluginManager.uninstallPlugin(pluginId)
    refreshPluginState(pluginId)
    return { success }
  })

  // 5.1 插件管理：启用 / 禁用插件
  handle(
    'host:plugins:toggle',
    async (_, { pluginId, enabled }: { pluginId: string; enabled: boolean }) => {
      try {
        if (!enabled) {
          containerManager.destroyPluginView(pluginId)
        }
        const res = pluginManager.togglePlugin(pluginId, enabled)
        refreshPluginState(pluginId)
        return res
      } catch (err: any) {
        console.error(`[HostApi] 切换插件状态失败 (${pluginId}):`, err)
        return { success: false, error: err?.message || '操作失败' }
      }
    }
  )

  // 6. 插件市场：拉取远端市场聚合清单 (支持强制刷新)
  handle('host:registry:fetch', async (_, forceRefresh?: boolean) => {
    const { RegistryClient } = await import('../plugins/registry-client')
    return await RegistryClient.getInstance().getMarketPlugins(forceRefresh)
  })

  // 7. 插件市场：一键下载、双重验签 (SHA-256 + Ed25519) 并事务安装
  handle(
    'host:registry:install',
    async (_, { pluginId, version }: { pluginId: string; version?: string }) => {
      try {
        containerManager.destroyPluginView(pluginId)
        const { RegistryClient } = await import('../plugins/registry-client')
        const res = await RegistryClient.getInstance().installFromRegistry(pluginId, version)
        refreshPluginState(pluginId)
        return res
      } catch (err: any) {
        console.error(`[HostApi] 市场安装插件 ${pluginId} 失败:`, err)
        return { success: false, error: err?.message || '安装失败' }
      }
    }
  )

  // 8. 自动更新：检查更新与权限变更差异 (Permission Diff)
  handle('host:updates:check', async () => {
    const { PluginAutoUpdater } = await import('../plugins/auto-updater')
    return await PluginAutoUpdater.getInstance().checkForUpdates()
  })

  // 9. 自动更新：应用更新
  handle(
    'host:updates:apply',
    async (_, { pluginId, version }: { pluginId: string; version?: string }) => {
      try {
        containerManager.destroyPluginView(pluginId)
        const { RegistryClient } = await import('../plugins/registry-client')
        const res = await RegistryClient.getInstance().installFromRegistry(pluginId, version)
        refreshPluginState(pluginId)
        return res
      } catch (err: any) {
        console.error(`[HostApi] 更新插件 ${pluginId} 失败:`, err)
        return { success: false, error: err?.message || '更新失败' }
      }
    }
  )

  // 10. 独立多媒体组件：FFmpeg 状态检测
  handle('host:ffmpeg:status', async () => {
    const { FFmpegManager } = await import('../media/ffmpeg-manager')
    return await FFmpegManager.getInstance().getStatus()
  })

  // 11. 独立多媒体组件：FFmpeg 一键安装/下载 (支持进度广播与严格状态校验)
  handle('host:ffmpeg:install', async () => {
    try {
      const { FFmpegManager } = await import('../media/ffmpeg-manager')
      const status = await FFmpegManager.getInstance().installFFmpeg((progress) => {
        if (!mainWindow.isDestroyed()) {
          mainWindow.webContents.send('host:ffmpeg:install-progress', progress)
        }
      })
      if (!status.installed) {
        return { success: false, error: status.error || '安装未完成，未检测到有效可执行文件' }
      }
      return { success: true, status }
    } catch (err: any) {
      return { success: false, error: err?.message || '安装失败' }
    }
  })

  // 12. 独立多媒体组件：手动选择本地现有 ffmpeg.exe 导入
  handle('host:ffmpeg:select-file', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地已有的 FFmpeg 可执行文件 (ffmpeg.exe)',
      filters: [
        {
          name: 'FFmpeg Executable',
          extensions: process.platform === 'win32' ? ['exe'] : ['*']
        }
      ],
      properties: ['openFile']
    })

    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true }
    }

    try {
      const { FFmpegManager } = await import('../media/ffmpeg-manager')
      const status = await FFmpegManager.getInstance().importCustomBinary(res.filePaths[0])
      return { success: true, status }
    } catch (err: any) {
      return { success: false, error: err?.message || '导入失败' }
    }
  })

  // 12.1 独立多媒体组件：在系统文件管理器中打开 FFmpeg 目录
  handle('host:ffmpeg:open-dir', async () => {
    try {
      const { FFmpegManager } = await import('../media/ffmpeg-manager')
      const status = await FFmpegManager.getInstance().getStatus()
      if (status.path && existsSync(status.path)) {
        shell.showItemInFolder(status.path)
      } else {
        const target = FFmpegManager.getInstance().getTargetExecutablePath()
        shell.openPath(dirname(target))
      }
      return { success: true }
    } catch (err: any) {
      return { success: false, error: err?.message }
    }
  })

  // 13. 抖音账号登录管理（宿主外壳层）
  handle('host:auth:douyin-status', async () => {
    return getDouyinLoginStatus()
  })

  handle('host:auth:douyin-login', async () => {
    return await openDouyinLoginWindow()
  })

  // 14. 获取所有下载任务列表
  handle('host:tasks:list', async () => {
    return taskManager.getAllTasks()
  })

  // 15. 取消下载任务
  handle('host:tasks:cancel', async (_, taskId: string) => {
    return taskManager.cancel(taskId)
  })

  // 16. 打开下载保存目录
  handle('host:tasks:open-dir', async () => {
    taskManager.openSaveDirectory()
  })

  // 17. 网络代理管理：获取当前代理状态与 GitHub 有效代理
  handle('host:proxy:get-status', async () => {
    return await ProxyManager.getInstance().getStatus()
  })

  // 18. 网络代理管理：保存并应用代理配置（系统代理 / 直连 / 自定义）
  handle('host:proxy:set-config', async (_, config: Partial<NetworkProxyConfig>) => {
    return await ProxyManager.getInstance().setConfig(config)
  })

  // 19. 网络代理管理：测试 GitHub 直连与连通性
  handle('host:proxy:test-github', async () => {
    return await ProxyManager.getInstance().testGitHubConnectivity()
  })

  // 20. 主程序版本、开机自启与更新管理
  handle('host:app:get-version', () => {
    return app.getVersion() || '0.2.1'
  })

  handle('host:app:get-auto-start', () => {
    return AppTrayManager.getInstance().getAutoStart()
  })

  handle('host:app:set-auto-start', (_, enable: boolean) => {
    AppTrayManager.getInstance().updateAutoStart(enable)
    return true
  })

  handle('host:app:open-external', async (_, url: string) => {
    if (typeof url === 'string' && (url.startsWith('http://') || url.startsWith('https://'))) {
      const { shell } = await import('electron')
      await shell.openExternal(url)
      return true
    }
    return false
  })

  handle('host:app-update:get-config', async () => {
    const { AppUpdateService } = await import('../services/app-update-service')
    return AppUpdateService.getInstance().getConfig()
  })

  handle('host:app-update:set-config', async (_, config: any) => {
    const { AppUpdateService } = await import('../services/app-update-service')
    return AppUpdateService.getInstance().setConfig(config)
  })

  handle('host:app-update:check', async () => {
    const { AppUpdateService } = await import('../services/app-update-service')
    return await AppUpdateService.getInstance().checkForUpdates()
  })

  handle('host:app-update:download', async () => {
    const { AppUpdateService } = await import('../services/app-update-service')
    return await AppUpdateService.getInstance().downloadUpdate((progress) => {
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send('host:app-update:progress', progress)
      }
    })
  })

  handle('host:app-update:install', async () => {
    const { AppUpdateService } = await import('../services/app-update-service')
    return await AppUpdateService.getInstance().installAndRestart()
  })

  // 21. 统一文件存储与工作目录管理 (用于设置中心)
  handle('host:workspace:get-all', async () => {
    const { WorkspaceService } = await import('../services/workspace-service')
    const ws = WorkspaceService.getInstance()
    return {
      downloads: taskManager.getDownloadDir(),
      notepad: ws.getDirectory('notepad'),
      markdown: ws.getDirectory('markdown-editor')
    }
  })

  handle('host:workspace:set-directory', async (event, { scope, dirPath }: { scope: string; dirPath: string }) => {
    scope=hostWorkspaceScope(scope)
    if (!event.senderFrame || !(await selections.consume(event.senderFrame, scope, dirPath)) || !trustedHost(event, mainWindow))
      throw Error('请先选择当前工作区目录')
    if (scope === 'downloads') {
      return taskManager.setDownloadDir(dirPath)
    }
    const { WorkspaceService } = await import('../services/workspace-service')
    return WorkspaceService.getInstance().setDirectory(scope, dirPath)
  })

  handle('host:workspace:select-directory', async (event, scope:string, defaultPath?: string) => {
    scope=hostWorkspaceScope(scope)
    const frame=event.senderFrame
    if(!frame)throw Error('宿主页面不可用')
    selections.clear(frame)
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择存储目录',
      defaultPath,
      properties: ['openDirectory', 'createDirectory']
    })
    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true }
    }
    if(!trustedHost(event,mainWindow))throw Error('页面已更改')
    await selections.remember(frame, scope, res.filePaths[0])
    return { canceled: false, directoryPath: res.filePaths[0] }
  })

  handle('host:workspace:reset-directory', async (_, scope: string) => {
    scope=hostWorkspaceScope(scope)
    if (scope === 'downloads') {
      return taskManager.setDownloadDir(join(app.getPath('downloads'), 'doujiao'))
    }
    const { WorkspaceService } = await import('../services/workspace-service')
    return WorkspaceService.getInstance().resetDirectory(scope)
  })

  handle('host:workspace:open-directory', async (_, scope: string) => {
    scope=hostWorkspaceScope(scope)
    if (scope === 'downloads') {
      taskManager.openSaveDirectory()
      return
    }
    const { WorkspaceService } = await import('../services/workspace-service')
    await WorkspaceService.getInstance().openDirectory(scope)
  })

  // 22. 窗口控制
  handle('host:window:minimize', () => mainWindow.minimize())
  handle('host:window:maximize', () => {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
    } else {
      mainWindow.maximize()
    }
  })
  handle('host:window:close', () => mainWindow.close())

  // 23. 全局配置备份与迁移 (导出 / 导入)
  handle(
    'host:config:export',
    async (
      _,
      {
        password,
        modules,
        appPrefs
      }: {
        password: string
        modules?: any
        appPrefs?: any
      }
    ) => {
      try {
        const now = new Date()
        const yyyymmdd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
        const res = await dialog.showSaveDialog(mainWindow, {
          title: '导出豆角全局配置文件',
          defaultPath: `doujiao-backup-${yyyymmdd}.djcfg`,
          filters: [{ name: '豆角加密配置文件 (*.djcfg)', extensions: ['djcfg'] }]
        })

        if (res.canceled || !res.filePath) {
          return { canceled: true }
        }

        const filePath = await ConfigBackupService.getInstance().exportToFile(
          res.filePath,
          password,
          modules,
          appPrefs
        )
        return { success: true, filePath }
      } catch (err: any) {
        console.error('[HostApi] 导出配置失败:', err)
        return { success: false, error: err.message || '导出失败' }
      }
    }
  )

  handle('host:config:select-import-file', async (event) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要导入的豆角配置文件',
      filters: [
        { name: '豆角配置文件 (*.djcfg, *.json)', extensions: ['djcfg', 'json'] },
        { name: '所有文件', extensions: ['*'] }
      ],
      properties: ['openFile']
    })

    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true }
    }
    if(!trustedHost(event,mainWindow))throw Error('页面已更改')
    return { canceled: false, filePath: grantFile(event.sender,res.filePaths[0]) }
  })

  handle(
    'host:config:inspect',
    async (event, { filePath, password }: { filePath: string; password?: string }) => {
      const {decryptedData,...summary}=await ConfigBackupService.getInstance().inspectBackupFile(requireFile(event.sender,filePath),password)
      return {...summary,passwordVerified:Boolean(decryptedData)}
    }
  )

  handle(
    'host:config:import',
    async (
      event,
      {
        filePath,
        password,
        options
      }: {
        filePath: string
        password: string
        options: any
      }
    ) => {
      return await ConfigBackupService.getInstance().importFromFile(requireFile(event.sender,filePath), password, options)
    }
  )
}

