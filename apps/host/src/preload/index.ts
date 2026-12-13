import { contextBridge, ipcRenderer } from 'electron'
import type { AiServiceHostAPI } from '../shared/ai-service'
import type { AiToolsHostAPI } from '../shared/ai-tools-runtime'
import type { AlbumModelAPI } from '../shared/album-models'

// Buffer early `host:navigate` messages emitted during cold start before renderer subscribes
let bufferedNavigateTab: string | null = null
const navigateListeners = new Set<(tab: string) => void>()
ipcRenderer.on('host:navigate', (_event, tab: unknown) => {
  if (typeof tab !== 'string' || !tab) return
  if (navigateListeners.size === 0) {
    bufferedNavigateTab = tab
    return
  }
  for (const listener of Array.from(navigateListeners)) {
    try {
      listener(tab)
    } catch {
      // Isolate listener errors
    }
  }
})

// 仅向宿主外壳渲染页面暴露特权管理 API
const aiToolsAPI: AiToolsHostAPI = {
  aiToolsStatus: () => ipcRenderer.invoke('host:ai-tools:status'),
  aiToolsSetEnabled: (enabled: boolean) => ipcRenderer.invoke('host:ai-tools:set-enabled', enabled),
  aiToolsSetToolEnabled: (name: string, enabled: boolean) => ipcRenderer.invoke('host:ai-tools:set-tool-enabled', name, enabled),
  aiToolsSelectDirectory: () => ipcRenderer.invoke('host:ai-tools:select-directory'),
  aiToolsConnectionConfig: () => ipcRenderer.invoke('host:ai-tools:connection-config'),
  aiToolsRotateToken: () => ipcRenderer.invoke('host:ai-tools:rotate-token'),
  aiToolsPrepareOcr: () => ipcRenderer.invoke('host:ai-tools:prepare-ocr'),
  aiToolsExecute: (name: string, args: Record<string, unknown>) => ipcRenderer.invoke('host:ai-tools:execute', name, args),
  aiToolsClearCalls: () => ipcRenderer.invoke('host:ai-tools:clear-calls'),
}
const albumModelsAPI: AlbumModelAPI = {
  albumModelStatus: () => ipcRenderer.invoke('host:album-models:status'),
  albumModelAction: (action, id) => ipcRenderer.invoke('host:album-models:action', action, id),
  albumModelImport: () => ipcRenderer.invoke('host:album-models:import')
}
const aiServiceAPI: AiServiceHostAPI = {
  aiServiceStatus: () => ipcRenderer.invoke('host:ai-service:status'),
  aiServiceSaveProvider: (input) => ipcRenderer.invoke('host:ai-service:save-provider', input),
  aiServiceDeleteProvider: (providerId) => ipcRenderer.invoke('host:ai-service:delete-provider', providerId),
  aiServiceSetRoles: (roles) => ipcRenderer.invoke('host:ai-service:set-roles', roles),
  aiServiceTestConnection: (providerId) => ipcRenderer.invoke('host:ai-service:test-connection', providerId),
  aiServiceTestVision: (providerId) => ipcRenderer.invoke('host:ai-service:test-vision', providerId),
  aiServiceTestEmbedding: (input) => ipcRenderer.invoke('host:ai-service:test-embedding', input),
  aiServiceProbeOllama: (baseUrl) => ipcRenderer.invoke('host:ai-service:probe-ollama', baseUrl),
  aiServiceListModels: (input) => ipcRenderer.invoke('host:ai-service:list-models', input),
  aiServiceClearUsage: () => ipcRenderer.invoke('host:ai-service:clear-usage')
}
const hostAPI = {
  ...albumModelsAPI,
  ...aiToolsAPI,
  ...aiServiceAPI,
  // 插件容器切换与管理
  showPlugin: (pluginId: string) => ipcRenderer.invoke('host:plugins:show', pluginId),
  hidePlugin: () => ipcRenderer.invoke('host:plugins:hide'),
  setSidebarWidth: (width: number) => ipcRenderer.invoke('host:view:set-sidebar-width', width),
  setRightDrawerWidth: (width: number) => ipcRenderer.invoke('host:view:set-right-drawer-width', width),
  setLeftOverlayWidth: (width: number) => ipcRenderer.invoke('host:view:set-left-overlay-width', width),
  showMoreMenuPopover: (params: { top: number; left: number; plugins: any[]; activeTab: string; theme: string }) =>
    ipcRenderer.invoke('host:more-menu:show', params),
  hideMoreMenuPopover: () => ipcRenderer.invoke('host:more-menu:hide'),
  scheduleHideMoreMenuPopover: (delayMs?: number) =>
    ipcRenderer.invoke('host:more-menu:schedule-hide', delayMs),
  onMoreMenuAction: (callback: (action: string, data: any) => void) => {
    const handler = (_: any, action: string, data: any) => callback(action, data)
    ipcRenderer.on('host:more-menu:action', handler)
    return () => {
      ipcRenderer.removeListener('host:more-menu:action', handler)
    }
  },
  setTheme: (theme: string) => ipcRenderer.invoke('host:view:set-theme', theme),
  listPlugins: () => ipcRenderer.invoke('host:plugins:list'),
  installPluginZip: () => ipcRenderer.invoke('host:plugins:install-zip'),
  uninstallPlugin: (pluginId: string) => ipcRenderer.invoke('host:plugins:uninstall', pluginId),
  togglePlugin: (pluginId: string, enabled: boolean) =>
    ipcRenderer.invoke('host:plugins:toggle', { pluginId, enabled }),

  // 市场与远端安装
  fetchMarketPlugins: (forceRefresh?: boolean) =>
    ipcRenderer.invoke('host:registry:fetch', forceRefresh),
  installMarketPlugin: (pluginId: string, version?: string) =>
    ipcRenderer.invoke('host:registry:install', { pluginId, version }),

  // 自动更新与权限差异审计
  checkPluginUpdates: () => ipcRenderer.invoke('host:updates:check'),
  applyPluginUpdate: (pluginId: string, version?: string) =>
    ipcRenderer.invoke('host:updates:apply', { pluginId, version }),

  // 独立多媒体组件 FFmpeg 管理
  getFFmpegStatus: () => ipcRenderer.invoke('host:ffmpeg:status'),
  installFFmpeg: () => ipcRenderer.invoke('host:ffmpeg:install'),
  selectFFmpegFile: () => ipcRenderer.invoke('host:ffmpeg:select-file'),
  openFFmpegDir: () => ipcRenderer.invoke('host:ffmpeg:open-dir'),
  onFFmpegInstallProgress: (callback: (progress: any) => void) => {
    const handler = (_: any, p: any) => callback(p)
    ipcRenderer.on('host:ffmpeg:install-progress', handler)
    return () => {
      ipcRenderer.removeListener('host:ffmpeg:install-progress', handler)
    }
  },

  // 网络代理与 GitHub 连通性管理
  getProxyStatus: () => ipcRenderer.invoke('host:proxy:get-status'),
  setProxyConfig: (config: any) => ipcRenderer.invoke('host:proxy:set-config', config),
  testGitHubConnectivity: () => ipcRenderer.invoke('host:proxy:test-github'),

  // 抖音鉴权管理
  getDouyinStatus: () => ipcRenderer.invoke('host:auth:douyin-status'),
  loginDouyin: () => ipcRenderer.invoke('host:auth:douyin-login'),

  // 任务管理
  listTasks: () => ipcRenderer.invoke('host:tasks:list'),
  cancelTask: (taskId: string) => ipcRenderer.invoke('host:tasks:cancel', taskId),
  openDownloadDir: () => ipcRenderer.invoke('host:tasks:open-dir'),

  // 主程序版本、开机自启与更新管理
  getHostVersion: () => ipcRenderer.invoke('host:app:get-version'),
  openExternal: (url: string) => ipcRenderer.invoke('host:app:open-external', url),
  getAutoStart: () => ipcRenderer.invoke('host:app:get-auto-start'),
  setAutoStart: (enable: boolean) => ipcRenderer.invoke('host:app:set-auto-start', enable),
  getAppUpdateConfig: () => ipcRenderer.invoke('host:app-update:get-config'),
  setAppUpdateConfig: (config: any) => ipcRenderer.invoke('host:app-update:set-config', config),
  checkAppUpdate: () => ipcRenderer.invoke('host:app-update:check'),
  downloadAppUpdate: () => ipcRenderer.invoke('host:app-update:download'),
  installAppUpdate: () => ipcRenderer.invoke('host:app-update:install'),
  onAppUpdateProgress: (callback: (progress: any) => void) => {
    const handler = (_: any, p: any) => callback(p)
    ipcRenderer.on('host:app-update:progress', handler)
    return () => {
      ipcRenderer.removeListener('host:app-update:progress', handler)
    }
  },
  onAppUpdateAvailable: (callback: (info: any) => void) => {
    const handler = (_: any, info: any) => callback(info)
    ipcRenderer.on('host:app-update:available', handler)
    return () => {
      ipcRenderer.removeListener('host:app-update:available', handler)
    }
  },

  // 文件存储与工作目录管理 (用于设置中心)
  getWorkspaceDirectories: () => ipcRenderer.invoke('host:workspace:get-all'),
  setWorkspaceDirectory: (scope: string, dirPath: string) =>
    ipcRenderer.invoke('host:workspace:set-directory', { scope, dirPath }),
  selectWorkspaceDirectory: (scope:string, defaultPath?: string) =>
    ipcRenderer.invoke('host:workspace:select-directory', scope, defaultPath),
  resetWorkspaceDirectory: (scope: string) =>
    ipcRenderer.invoke('host:workspace:reset-directory', scope),
  openWorkspaceDirectory: (scope: string) =>
    ipcRenderer.invoke('host:workspace:open-directory', scope),

  // 导航监听（支持冷启动缓冲重放）
  onNavigate: (callback: (tab: string) => void) => {
    navigateListeners.add(callback)
    if (bufferedNavigateTab !== null) {
      const pending = bufferedNavigateTab
      bufferedNavigateTab = null
      queueMicrotask(() => {
        if (navigateListeners.has(callback)) {
          callback(pending)
        }
      })
    }
    return () => {
      navigateListeners.delete(callback)
    }
  },

  // 窗口控制
  minimize: () => ipcRenderer.invoke('host:window:minimize'),
  maximize: () => ipcRenderer.invoke('host:window:maximize'),
  close: () => ipcRenderer.invoke('host:window:close'),

  // 贴图与暂存岛控制
  pinFromClipboard: () => ipcRenderer.invoke('plugin:pin:from-clipboard'),
  toggleShelf: (visible?: boolean) => ipcRenderer.invoke('plugin:shelf:toggle-window', visible),

  // 全局配置备份与迁移
  exportConfig: (params: { password: string; modules?: any; appPrefs?: any }) =>
    ipcRenderer.invoke('host:config:export', params),
  selectImportFile: () => ipcRenderer.invoke('host:config:select-import-file'),
  inspectBackup: (params: { filePath: string; password?: string }) =>
    ipcRenderer.invoke('host:config:inspect', params),
  importConfig: (params: { filePath: string; password: string; options: any }) =>
    ipcRenderer.invoke('host:config:import', params)
}

contextBridge.exposeInMainWorld('hostAPI', hostAPI)

declare global {
  interface Window {
    hostAPI: typeof hostAPI
  }
}
