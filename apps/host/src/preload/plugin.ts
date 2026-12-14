import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { displayPairingCode, hidePairingCode } from './remote-pairing'
import type {
  DoujiaoSDK,
  ShelfConfig,
  NetworkRequestOptions,
  DownloadTaskRequest,
  DownloadProgressInfo,
  PluginLifecycle,
  PluginIntent,
  WorkspaceFileItem,
  ScreenRecordingEvent,
  ScreenRecordingOptions,
  RemoteAssistPermission,
  RemoteAssistEvent,
  DiskScanProgressEvent,
  DiskTaskProgressEvent,
  KbProgressEvent,
  AssistantEvent
} from '@doujiao/plugin-sdk'

let registeredLifecycle: PluginLifecycle | null = null
let nextListRequest = 0
const intentListeners = new Set<(intent: PluginIntent) => void>()
const bufferedIntents: PluginIntent[] = []

ipcRenderer.on('plugin:lifecycle:intent', (_event: Electron.IpcRendererEvent, intent: PluginIntent) => {
  if (intentListeners.size === 0) {
    bufferedIntents.push(intent)
    return
  }
  for (const listener of [...intentListeners]) {
    try {
      listener(intent)
    } catch (err) {
      console.error('[DoujiaoSDK] 插件 Intent 回调异常:', err)
    }
  }
})

// 从沙箱自定义协议 URL (如 doujiao-plugin://<plugin-id>/index.html) 动态解析宿主分配的真实 pluginId
const currentPluginId =
  typeof globalThis !== 'undefined' && (globalThis as any).window?.location?.hostname
    ? (globalThis as any).window.location.hostname
    : 'plugin-sandbox'

const sdk: DoujiaoSDK = {
  version: '2.0.0',
  pluginId: currentPluginId,

  getPathForFile: (file: File) => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        const path=webUtils.getPathForFile(file)
        return path ? ipcRenderer.sendSync('plugin:files:grant-drop',path) : ''
      }
    } catch {}
    return ''
  },

  workspace: {
    getDirectory: (scope?: string) => ipcRenderer.invoke('plugin:workspace:get-directory', scope),
    setDirectory: (directory: string, scope?: string) =>
      ipcRenderer.invoke('plugin:workspace:set-directory', directory, scope),
    selectDirectory: (defaultPath?: string) =>
      ipcRenderer.invoke('plugin:workspace:select-directory', defaultPath),
    listFiles: async (scope, extensions, subPath, recursive, onBatch) => {
      if (!onBatch) return ipcRenderer.invoke('plugin:workspace:list-files', scope, extensions, subPath, recursive)
      const id = ++nextListRequest
      const receive = (_event: Electron.IpcRendererEvent, request: number, files: WorkspaceFileItem[]) => {
        if (request === id) onBatch(files)
      }
      ipcRenderer.on('plugin:workspace:file-batch', receive)
      try {
        return await ipcRenderer.invoke('plugin:workspace:list-files', scope, extensions, subPath, recursive, id)
      } finally {
        ipcRenderer.removeListener('plugin:workspace:file-batch', receive)
      }
    },
    readPhotoPreview: relativePath => ipcRenderer.invoke('plugin:workspace:read-photo-preview', relativePath),
    readFile: (relativePath: string, scope?: string) =>
      ipcRenderer.invoke('plugin:workspace:read-file', relativePath, scope),
    writeFile: (relativePath: string, content: string, scope?: string) =>
      ipcRenderer.invoke('plugin:workspace:write-file', relativePath, content, scope),
    deleteFile: (relativePath: string, scope?: string) =>
      ipcRenderer.invoke('plugin:workspace:delete-file', relativePath, scope),
    trashFile: (relativePath: string, scope?: string) =>
      ipcRenderer.invoke('plugin:workspace:trash-file', relativePath, scope),
    showItemInFolder: (relativePath: string, scope?: string) =>
      ipcRenderer.invoke('plugin:workspace:show-in-folder', relativePath, scope),
    copyImage: (relativePath: string, scope?: string) =>
      ipcRenderer.invoke('plugin:workspace:copy-image', relativePath, scope),
    renameFile: (oldName: string, newName: string, scope?: string) =>
      ipcRenderer.invoke('plugin:workspace:rename-file', oldName, newName, scope),
    createDirectory: (relativePath: string, scope?: string) =>
      ipcRenderer.invoke('plugin:workspace:create-directory', relativePath, scope),
    openDirectory: (scope?: string) =>
      ipcRenderer.invoke('plugin:workspace:open-directory', scope),
    resetDirectory: (scope?: string) =>
      ipcRenderer.invoke('plugin:workspace:reset-directory', scope),
    saveFileAs: (content: string, defaultName?: string, extensions?: string[]) =>
      ipcRenderer.invoke('plugin:workspace:save-file-as', content, defaultName, extensions),
    selectFileToOpen: (extensions?: string[]) =>
      ipcRenderer.invoke('plugin:workspace:select-file-to-open', extensions),

    history: {
      saveSnapshot: (scope: string, relativePath: string, content: string, type?: 'auto' | 'milestone', label?: string) =>
        ipcRenderer.invoke('plugin:workspace:history:save', relativePath, content, type, label, scope),
      listSnapshots: (scope: string, relativePath: string) =>
        ipcRenderer.invoke('plugin:workspace:history:list', relativePath, scope),
      getSnapshot: (scope: string, relativePath: string, snapshotId: string) =>
        ipcRenderer.invoke('plugin:workspace:history:get', relativePath, snapshotId, scope),
      deleteSnapshot: (scope: string, relativePath: string, snapshotId: string) =>
        ipcRenderer.invoke('plugin:workspace:history:delete', relativePath, snapshotId, scope)
    },

    git: {
      getStatus: (scope: string) => ipcRenderer.invoke('plugin:workspace:git:status', scope),
      init: (scope: string) => ipcRenderer.invoke('plugin:workspace:git:init', scope),
      commit: (scope: string, message: string, files?: string[]) =>
        ipcRenderer.invoke('plugin:workspace:git:commit', message, files, scope),
      getLog: (scope: string, relativePath?: string, maxCount?: number) =>
        ipcRenderer.invoke('plugin:workspace:git:log', relativePath, maxCount, scope),
      showFile: (scope: string, commitHash: string, relativePath: string) =>
        ipcRenderer.invoke('plugin:workspace:git:show', commitHash, relativePath, scope),
      checkout: (scope: string, commitHash: string, relativePath: string) =>
        ipcRenderer.invoke('plugin:workspace:git:checkout', commitHash, relativePath, scope)
    }
  },

  network: {
    request: <T = any>(options: NetworkRequestOptions) => {
      return ipcRenderer.invoke('plugin:network:request', options) as Promise<{
        status: number;
        statusText: string;
        headers: Record<string, string>;
        data: T;
      }>
    }
  },

  download: {
    enqueue: (task: DownloadTaskRequest) => {
      return ipcRenderer.invoke('plugin:download:enqueue', task)
    },
    claim: (taskId: string) => {
      return ipcRenderer.invoke('plugin:download:claim', taskId)
    },
    onProgress: (callback: (info: DownloadProgressInfo) => void) => {
      const handler = (_: any, info: DownloadProgressInfo) => {
        try {
          callback(info)
        } catch (err) {
          console.error('[DoujiaoSDK] 进度监听执行错误:', err)
        }
      }
      ipcRenderer.on('plugin:download:progress', handler)
      // 返回取消订阅函数 (避免重复监听或内存泄漏)
      return () => {
        ipcRenderer.removeListener('plugin:download:progress', handler)
      }
    },
    openSaveDirectory: () => {
      return ipcRenderer.invoke('plugin:download:open-dir')
    }
  },

  auth: {
    requestLogin: (domain: string) => {
      return ipcRenderer.invoke('plugin:auth:request-login', domain)
    },
    getStatus: (domain: string) => {
      return ipcRenderer.invoke('plugin:auth:get-status', domain)
    }
  },

  media: {
    merge: (options: { videoPath: string; audioPath: string; outputPath: string }) => {
      return ipcRenderer.invoke('plugin:media:merge', options)
    },
    checkFFmpeg: () => {
      return ipcRenderer.invoke('plugin:media:check-ffmpeg')
    },
    convert: (options: any) => {
      return ipcRenderer.invoke('plugin:media:convert', options)
    },
    probe: (filePath: string) => {
      return ipcRenderer.invoke('plugin:media:probe', filePath)
    },
    cancelConvert: (taskId: string) => {
      return ipcRenderer.invoke('plugin:media:cancel', taskId)
    },
    showItemInFolder: (localPath: string) => {
      return ipcRenderer.invoke('plugin:media:show-in-folder', localPath)
    },
    openPath: (localPath: string) => {
      return ipcRenderer.invoke('plugin:media:open-path', localPath)
    },
    onProgress: (callback: (progress: any) => void) => {
      const handler = (_: any, progress: any) => {
        try {
          callback(progress)
        } catch (err) {
          console.error('[DoujiaoSDK] 媒体转码进度监听异常:', err)
        }
      }
      ipcRenderer.on('plugin:media:progress', handler)
      return () => {
        ipcRenderer.removeListener('plugin:media:progress', handler)
      }
    },
    extractFrames: (options: any) => {
      return ipcRenderer.invoke('plugin:media:extract-frames', options)
    },
    cancelExtractFrames: (taskId: string) => {
      return ipcRenderer.invoke('plugin:media:cancel-frames', taskId)
    },
    readFrame: (framePath: string) => {
      return ipcRenderer.invoke('plugin:media:read-frame', framePath)
    },
    extractSubtitle: (options: any) => {
      return ipcRenderer.invoke('plugin:media:extract-subtitle', options)
    },
    saveSheet: (options: any) => {
      return ipcRenderer.invoke('plugin:media:save-sheet', options)
    }
  },

  ai: {
    transcribe: (options: any) => {
      return ipcRenderer.invoke('plugin:media:transcribe', options)
    },
    cancelTranscribe: (taskId: string) => {
      return ipcRenderer.invoke('plugin:media:cancel-transcribe', taskId)
    },
    transcribeStatus: () => {
      return ipcRenderer.invoke('plugin:media:transcribe-status')
    },
    downloadModel: (modelId: string) => {
      return ipcRenderer.invoke('plugin:media:download-model', modelId)
    },
    installTranscribe: () => {
      return ipcRenderer.invoke('plugin:media:install-whisper')
    },
    importTranscribe: () => {
      return ipcRenderer.invoke('plugin:media:import-whisper')
    },
    whisperExclusion: () => {
      return ipcRenderer.invoke('plugin:media:whisper-exclusion')
    },
    openVcRedist: () => {
      return ipcRenderer.invoke('plugin:media:open-vcredist')
    },
    chatStream: (request: any) => {
      return ipcRenderer.invoke('plugin:ai:chat-stream', request)
    },
    cancelChat: (requestId: string) => {
      return ipcRenderer.invoke('plugin:ai:cancel-chat', requestId)
    },
    onAiProgress: (callback: (event: any) => void) => {
      const handler = (_: any, event: any) => {
        try {
          callback(event)
        } catch (err) {
          console.error('[DoujiaoSDK] AI 进度监听异常:', err)
        }
      }
      ipcRenderer.on('plugin:ai:progress', handler)
      return () => {
        ipcRenderer.removeListener('plugin:ai:progress', handler)
      }
    }
  },

  vision: {
    modelsStatus: () => {
      return ipcRenderer.invoke('plugin:vision:models-status')
    }
  },

  clipboard: {
    getSettings: () => ipcRenderer.invoke('plugin:clipboard:get-settings'),
    setSettings: (update: Partial<Pick<import('@doujiao/plugin-sdk').ClipboardHistorySettings,'enabled'|'retentionDays'|'excludedApps'>>) => ipcRenderer.invoke('plugin:clipboard:set-settings', update),
    pause: (minutes: number) => ipcRenderer.invoke('plugin:clipboard:pause', minutes),
    listPreviews: () => ipcRenderer.invoke('plugin:clipboard:list-previews'),
    getImage: (id: string) => ipcRenderer.invoke('plugin:clipboard:get-image', id),
    getHistory: () => ipcRenderer.invoke('plugin:clipboard:get-history'),
    writeText: (text: string) => ipcRenderer.invoke('plugin:clipboard:write-text', text),
    writeImage: (dataUrl: string) => ipcRenderer.invoke('plugin:clipboard:write-image', dataUrl),
    deleteItem: (id: string) => ipcRenderer.invoke('plugin:clipboard:delete', id),
    clearHistory: () => ipcRenderer.invoke('plugin:clipboard:clear'),
    togglePin: (id: string) => ipcRenderer.invoke('plugin:clipboard:toggle-pin', id),
    onChanged: (callback: (items:any[])=>void, previewsOnly=false) => {
      let active=true,sequence=0
      const receive=async()=>{
        const current=++sequence
        try {
          const items=await ipcRenderer.invoke(previewsOnly?'plugin:clipboard:list-previews':'plugin:clipboard:get-history')
          if(active&&sequence===current)callback(items)
        }catch{}
      }
      ipcRenderer.on('plugin:clipboard:changed',receive)
      void ipcRenderer.invoke('plugin:clipboard:subscribe').then(receive).catch(()=>{})
      return ()=>{active=false;ipcRenderer.removeListener('plugin:clipboard:changed',receive)}
    }
  },

  samba: {
    getProfiles: () => ipcRenderer.invoke('plugin:samba:get-profiles'),
    saveProfile: (profile: any) => ipcRenderer.invoke('plugin:samba:save-profile', profile),
    deleteProfile: (id: string) => ipcRenderer.invoke('plugin:samba:delete-profile', id),
    testConnection: (config: any) => ipcRenderer.invoke('plugin:samba:test-connection', config),
    connect: (profileId: string) => ipcRenderer.invoke('plugin:samba:connect', profileId),
    disconnect: (profileId: string) => ipcRenderer.invoke('plugin:samba:disconnect', profileId),
    listDirectory: (profileId: string, path: string) =>
      ipcRenderer.invoke('plugin:samba:list-directory', profileId, path),
    createDirectory: (profileId: string, path: string) =>
      ipcRenderer.invoke('plugin:samba:create-directory', profileId, path),
    deleteItem: (profileId: string, path: string, isDirectory: boolean) =>
      ipcRenderer.invoke('plugin:samba:delete-item', profileId, path, isDirectory),
    renameItem: (profileId: string, oldPath: string, newPath: string) =>
      ipcRenderer.invoke('plugin:samba:rename-item', profileId, oldPath, newPath),
    readFileText: (profileId: string, path: string, maxBytes?: number) =>
      ipcRenderer.invoke('plugin:samba:read-file-text', profileId, path, maxBytes),
    getThumbnail: (profileId: string, path: string, mimeType: string, size: number) =>
      ipcRenderer.invoke('plugin:samba:get-thumbnail', profileId, path, mimeType, size),
    uploadFile: (profileId: string, localFilePath: string, remoteDirectory: string) =>
      ipcRenderer.invoke('plugin:samba:upload-file', profileId, localFilePath, remoteDirectory),
    downloadFile: (profileId: string, remoteFilePath: string, localSavePath?: string) =>
      ipcRenderer.invoke('plugin:samba:download-file', profileId, remoteFilePath, localSavePath),
    getFileStreamUrl: (profileId: string, path: string) =>
      ipcRenderer.invoke('plugin:samba:get-stream-url', profileId, path),
    saveThumbnailCache: (profileId: string, path: string, size: number, dataUrl: string) =>
      ipcRenderer.invoke('plugin:samba:save-thumbnail-cache', profileId, path, size, dataUrl),
    selectLocalFile: () => ipcRenderer.invoke('plugin:samba:select-local-file'),
    selectLocalDirectory: () => ipcRenderer.invoke('plugin:samba:select-local-directory'),
    onTransferProgress: (callback: (progress: any) => void) => {
      const handler = (_: any, progress: any) => {
        try {
          callback(progress)
        } catch (err) {
          console.error('[DoujiaoSDK] Samba 传输进度回调异常:', err)
        }
      }
      ipcRenderer.on('plugin:samba:transfer-progress', handler)
      return () => {
        ipcRenderer.removeListener('plugin:samba:transfer-progress', handler)
      }
    }
  },

  objectStorage: {
    getProfiles: () => ipcRenderer.invoke('plugin:object-storage:get-profiles'),
    migrateProfiles:(profiles:any[])=>ipcRenderer.invoke('plugin:object-storage:migrate-profiles',profiles),
    testProfile:(profile:any,bucket?:string)=>ipcRenderer.invoke('plugin:object-storage:test-profile',profile,bucket),
    operate:(id:string,op:Record<string,unknown>)=>ipcRenderer.invoke('plugin:object-storage:operate',id,op),
    saveProfile: (profile: any) => ipcRenderer.invoke('plugin:object-storage:save-profile', profile),
    deleteProfile: (id: string) => ipcRenderer.invoke('plugin:object-storage:delete-profile', id),
    onProfilesUpdated: (callback: () => void) => {
      const handler = () => {
        try {
          callback()
        } catch (err) {
          console.error('[DoujiaoSDK] 对象存储配置更新回调异常:', err)
        }
      }
      ipcRenderer.on('plugin:object-storage:profiles-updated', handler)
      return () => {
        ipcRenderer.removeListener('plugin:object-storage:profiles-updated', handler)
      }
    }
  },

  lan: {
    startServer: (options?: any) => ipcRenderer.invoke('plugin:lan:start-server', options),
    stopServer: () => ipcRenderer.invoke('plugin:lan:stop-server'),
    getStatus: () => ipcRenderer.invoke('plugin:lan:get-status'),
    switchIp: (ip: string) => ipcRenderer.invoke('plugin:lan:switch-ip', ip),
    setAuthEnabled: (enabled: boolean) => ipcRenderer.invoke('plugin:lan:set-auth-enabled', enabled),
    refreshPin: () => ipcRenderer.invoke('plugin:lan:refresh-pin'),
    setAutoPinInQr: (enabled: boolean) => ipcRenderer.invoke('plugin:lan:set-auto-pin-in-qr', enabled),
    addShareFiles: (filePaths: string[]) => ipcRenderer.invoke('plugin:lan:add-share-files', filePaths),
    removeShareFile: (id: string) => ipcRenderer.invoke('plugin:lan:remove-share-file', id),
    getShareFiles: () => ipcRenderer.invoke('plugin:lan:get-share-files'),
    getReceivedFiles: () => ipcRenderer.invoke('plugin:lan:get-received-files'),
    deleteReceivedFile: (id: string) => ipcRenderer.invoke('plugin:lan:delete-received-file', id),
    openFile: (localPath: string) => ipcRenderer.invoke('plugin:lan:open-file', localPath),
    showItemInFolder: (localPath: string) => ipcRenderer.invoke('plugin:lan:show-item-in-folder', localPath),
    selectFilesToSend: () => ipcRenderer.invoke('plugin:lan:select-files-to-send'),
    selectSaveDirectory: () => ipcRenderer.invoke('plugin:lan:select-save-directory'),
    openSaveDirectory: () => ipcRenderer.invoke('plugin:lan:open-save-directory'),
    sendTextMessage: (text: string) => ipcRenderer.invoke('plugin:lan:send-text-message', text),
    getMessages: () => ipcRenderer.invoke('plugin:lan:get-messages'),
    clearMessages: () => ipcRenderer.invoke('plugin:lan:clear-messages'),
    onEvent: (callback: (event: any) => void) => {
      const handler = (_: any, event: any) => {
        try {
          callback(event)
        } catch (err) {
          console.error('[DoujiaoSDK] 局域网传输事件监听回调异常:', err)
        }
      }
      ipcRenderer.on('plugin:lan:event', handler)
      return () => {
        ipcRenderer.removeListener('plugin:lan:event', handler)
      }
    }
  },

  screen: {
    capture: (options?: any) => ipcRenderer.invoke('plugin:screen:capture', options),
    onCaptured: (callback: (result: any) => void) => {
      const handler = (_: any, res: any) => {
        try {
          callback(res)
        } catch (err) {
          console.error('[DoujiaoSDK] 屏幕截图监听回调异常:', err)
        }
      }
      ipcRenderer.on('plugin:screen:captured', handler)
      return () => {
        ipcRenderer.removeListener('plugin:screen:captured', handler)
      }
    },
    startRecording: (options: ScreenRecordingOptions) =>
      ipcRenderer.invoke('plugin:screen-recording:start', options),
    stopRecording: () => ipcRenderer.invoke('plugin:screen-recording:stop'),
    cancelRecording: () => ipcRenderer.invoke('plugin:screen-recording:cancel'),
    getRecordingStatus: () => ipcRenderer.invoke('plugin:screen-recording:status'),
    getRecordingSupport: () => ipcRenderer.invoke('plugin:screen-recording:support'),
    openRecording: (localPath: string) =>
      ipcRenderer.invoke('plugin:screen-recording:open', localPath),
    showRecordingInFolder: (localPath: string) =>
      ipcRenderer.invoke('plugin:screen-recording:show-in-folder', localPath),
    onRecordingEvent: (callback: (event: ScreenRecordingEvent) => void) => {
      const handler = (_: any, event: ScreenRecordingEvent) => {
        try {
          callback(event)
        } catch (err) {
          console.error('[DoujiaoSDK] 屏幕录制事件监听异常:', err)
        }
      }
      ipcRenderer.on('plugin:screen-recording:event', handler)
      return () => {
        ipcRenderer.removeListener('plugin:screen-recording:event', handler)
      }
    }
  },

  pin: {
    createPin: (options: any) => ipcRenderer.invoke('plugin:pin:create', options),
    closePin: (pinId: string) => ipcRenderer.invoke('plugin:pin:close', pinId),
    closeAllPins: () => ipcRenderer.invoke('plugin:pin:close-all'),
    getPinnedList: () => ipcRenderer.invoke('plugin:pin:list'),
    pinFromClipboard: () => ipcRenderer.invoke('plugin:pin:from-clipboard'),
    setPinOpacity: (pinId: string, opacity: number) =>
      ipcRenderer.invoke('plugin:pin:set-opacity', pinId, opacity),
    setPinScale: (pinId: string, scale: number) =>
      ipcRenderer.invoke('plugin:pin:set-scale', pinId, scale),
    setPinClickThrough: (pinId: string, clickThrough: boolean) =>
      ipcRenderer.invoke('plugin:pin:set-click-through', pinId, clickThrough),
    cancelAllClickThrough: () => ipcRenderer.invoke('plugin:pin:cancel-all-click-through'),
    getPinData: (pinId: string) => ipcRenderer.invoke('plugin:pin:get-data', pinId),
    movePin: (pinId: string, deltaX: number, deltaY: number) =>
      ipcRenderer.invoke('plugin:pin:move', pinId, deltaX, deltaY),
    resizePin: (pinId: string, width: number, height: number) =>
      ipcRenderer.invoke('plugin:pin:resize', pinId, width, height),
    copyImage: (dataUrl: string) => ipcRenderer.invoke('plugin:pin:copy-image', dataUrl),
    saveAs: (dataUrl: string, defaultName?: string) =>
      ipcRenderer.invoke('plugin:pin:save-as', dataUrl, defaultName),
    onPinsChanged: (callback: (pins: any[]) => void) => {
      const handler = (_: any, pins: any[]) => {
        try {
          callback(pins)
        } catch (err) {
          console.error('[DoujiaoSDK] 贴图状态变更监听异常:', err)
        }
      }
      ipcRenderer.on('plugin:pin:changed', handler)
      return () => {
        ipcRenderer.removeListener('plugin:pin:changed', handler)
      }
    }
  },

  shelf: {
    getItems: () => ipcRenderer.invoke('plugin:shelf:get-items'),
    addItem: (item: any) => ipcRenderer.invoke('plugin:shelf:add-item', item),
    removeItems: (ids: string[]) => ipcRenderer.invoke('plugin:shelf:remove-items', ids),
    clearShelf: () => ipcRenderer.invoke('plugin:shelf:clear'),
    startDrag: (filePaths: string[]) => {
      ipcRenderer.send('plugin:shelf:start-drag', filePaths)
      return Promise.resolve()
    },
    packToZip: (filePaths: string[], zipName?: string) =>
      ipcRenderer.invoke('plugin:shelf:pack-zip', filePaths, zipName),
    copyPaths: (filePaths: string[]) =>
      ipcRenderer.invoke('plugin:shelf:copy-paths', filePaths),
    toggleShelfWindow: (visible?: boolean) =>
      ipcRenderer.invoke('plugin:shelf:toggle-window', visible),
    openFile: (filePath: string) => ipcRenderer.invoke('plugin:shelf:open-file', filePath),
    showItemInFolder: (filePath: string) =>
      ipcRenderer.invoke('plugin:shelf:show-in-folder', filePath),
    selectFiles: () => ipcRenderer.invoke('plugin:shelf:select-files'),
    getConfig: () => ipcRenderer.invoke('plugin:shelf:get-config'),
    setConfig: (config: any) => ipcRenderer.invoke('plugin:shelf:set-config', config),
    onConfigChanged: (callback: (config: ShelfConfig) => void) => {
      const handler = (_: Electron.IpcRendererEvent, config: ShelfConfig) => callback(config)
      ipcRenderer.on('plugin:shelf:config-changed', handler)
      return () => { ipcRenderer.removeListener('plugin:shelf:config-changed', handler) }
    },
    setCollapsed: (collapsed: boolean) => ipcRenderer.invoke('plugin:shelf:set-collapsed', collapsed),
    isCollapsed: () => ipcRenderer.invoke('plugin:shelf:is-collapsed'),
    setTabY: (y: number) => ipcRenderer.invoke('plugin:shelf:set-tab-y', y),
    onCollapseChanged: (callback: (collapsed: boolean) => void) => {
      const handler = (_: any, collapsed: boolean) => {
        try {
          callback(collapsed)
        } catch (err) {
          console.error('[DoujiaoSDK] 折叠状态监听异常:', err)
        }
      }
      ipcRenderer.on('plugin:shelf:collapse-changed', handler)
      return () => {
        ipcRenderer.removeListener('plugin:shelf:collapse-changed', handler)
      }
    },
    pasteFromClipboard: () => ipcRenderer.invoke('plugin:shelf:paste-clipboard'),
    onShelfChanged: (callback: (items: any[]) => void) => {
      const handler = (_: any, items: any[]) => {
        try {
          callback(items)
        } catch (err) {
          console.error('[DoujiaoSDK] 暂存岛变更监听异常:', err)
        }
      }
      ipcRenderer.on('plugin:shelf:changed', handler)
      return () => {
        ipcRenderer.removeListener('plugin:shelf:changed', handler)
      }
    }
  },

  remoteAssist: {
    openAccountWindow: () => ipcRenderer.invoke('plugin:remote-assist:open-account'),
    getDeviceInfo: async () => {
      const info = await ipcRenderer.invoke('plugin:remote-assist:get-device-info')
      if (document.getElementById('local-pairing-code')) void displayPairingCode(false).catch(() => {})
      return info
    },
    setSignalingUrl: (url: string, clearSavedToken = false) => ipcRenderer.invoke('plugin:remote-assist:set-signaling-url', url, clearSavedToken),
    refreshSafetyCode: async () => { await displayPairingCode(true); return '' },
    setPreferredFps: (fps: number) => ipcRenderer.invoke('plugin:remote-assist:set-preferred-fps', fps),
    requestSession: (targetDeviceCode: string, permission: RemoteAssistPermission, safetyCode?: string) =>
      ipcRenderer.invoke('plugin:remote-assist:request-session', targetDeviceCode, permission, safetyCode),
    disconnect: (sessionId: string) =>
      ipcRenderer.invoke('plugin:remote-assist:disconnect', sessionId),
    transfer: {
      getSettings: () => ipcRenderer.invoke('plugin:remote-assist:transfer:get-settings'),
      setReceiveDir: () => ipcRenderer.invoke('plugin:remote-assist:transfer:set-receive-dir'),
      setPolicy: (policy: any) => ipcRenderer.invoke('plugin:remote-assist:transfer:set-policy', policy),
      sendPaths: (paths: string[]) => ipcRenderer.invoke('plugin:remote-assist:transfer:send-paths', paths),
      chooseAndSend: () => ipcRenderer.invoke('plugin:remote-assist:transfer:choose-and-send'),
      cancel: (transferId: string) => ipcRenderer.invoke('plugin:remote-assist:transfer:cancel', transferId),
      openReceiveFolder: () => ipcRenderer.invoke('plugin:remote-assist:transfer:open-receive-folder'),
      sendChat: (text: string) => ipcRenderer.invoke('plugin:remote-assist:transfer:send-chat', text)
    },
    onEvent: (callback: (event: RemoteAssistEvent) => void) => {
      const handler = (_: any, event: RemoteAssistEvent) => {
        if (event.type === 'session-state') {
          if (event.status.phase !== 'idle') hidePairingCode()
          else void displayPairingCode(false).catch(() => {})
        }
        try {
          callback(event)
        } catch (err) {
          console.error('[DoujiaoSDK] 远程协助事件监听异常:', err)
        }
      }
      ipcRenderer.on('plugin:remote-assist:event', handler)
      return () => {
        ipcRenderer.removeListener('plugin:remote-assist:event', handler)
      }
    }
  },

  diskCleaner: {
    getDriveOverview: () => ipcRenderer.invoke('plugin:disk-cleaner:get-drive-overview'),
    startScan: (options) => ipcRenderer.invoke('plugin:disk-cleaner:start-scan', options),
    cancelScan: () => ipcRenderer.invoke('plugin:disk-cleaner:cancel-scan'),
    cleanItems: (request) => ipcRenderer.invoke('plugin:disk-cleaner:clean-items', request),
    cleanElevated: (request) => ipcRenderer.invoke('plugin:disk-cleaner:clean-elevated', request),
    listMigrationCandidates: () => ipcRenderer.invoke('plugin:disk-cleaner:list-migration-candidates'),
    runMigration: (request) => ipcRenderer.invoke('plugin:disk-cleaner:run-migration', request),
    rollbackMigration: (request) => ipcRenderer.invoke('plugin:disk-cleaner:rollback-migration', request),
    cleanupMigrationBackup: (request) => ipcRenderer.invoke('plugin:disk-cleaner:cleanup-migration-backup', request),
    openInExplorer: (request) => ipcRenderer.invoke('plugin:disk-cleaner:open-in-explorer', request),
    openSystemSetting: (request) => ipcRenderer.invoke('plugin:disk-cleaner:open-system-setting', request),
    getHistory: () => ipcRenderer.invoke('plugin:disk-cleaner:get-history'),
    getRecoveryNotices: () => ipcRenderer.invoke('plugin:disk-cleaner:get-recovery-notices'),
    onScanProgress: (callback: (event: DiskScanProgressEvent) => void) => {
      const handler = (_: any, event: DiskScanProgressEvent) => {
        try {
          callback(event)
        } catch (err) {
          console.error('[DoujiaoSDK] C 盘扫描进度回调异常:', err)
        }
      }
      ipcRenderer.on('plugin:disk-cleaner:scan-progress', handler)
      return () => {
        ipcRenderer.removeListener('plugin:disk-cleaner:scan-progress', handler)
      }
    },
    onTaskProgress: (callback: (event: DiskTaskProgressEvent) => void) => {
      const handler = (_: any, event: DiskTaskProgressEvent) => {
        try {
          callback(event)
        } catch (err) {
          console.error('[DoujiaoSDK] C 盘任务进度回调异常:', err)
        }
      }
      ipcRenderer.on('plugin:disk-cleaner:task-progress', handler)
      return () => {
        ipcRenderer.removeListener('plugin:disk-cleaner:task-progress', handler)
      }
    }
  },

  kb: {
    ingestText: (request) => ipcRenderer.invoke('plugin:kb:ingest-text', request),
    ingestImage: (request) => ipcRenderer.invoke('plugin:kb:ingest-image', request),
    ingestFile: (request) => ipcRenderer.invoke('plugin:kb:ingest-file', request),
    search: (request) => ipcRenderer.invoke('plugin:kb:search', request),
    getStatus: () => ipcRenderer.invoke('plugin:kb:get-status'),
    updateConfig: (patch) => ipcRenderer.invoke('plugin:kb:update-config', patch),
    selectDirectory: () => ipcRenderer.invoke('plugin:kb:select-directory'),
    openExistingDirectory: () => ipcRenderer.invoke('plugin:kb:open-existing-directory'),
    listJobs: (limit, source) => ipcRenderer.invoke('plugin:kb:list-jobs', limit, source),
    listPendingEntries: () => ipcRenderer.invoke('plugin:kb:list-pending-entries'),
    reprocessEntry: (relativePath) => ipcRenderer.invoke('plugin:kb:reprocess-entry', relativePath),
    undoJob: (jobId) => ipcRenderer.invoke('plugin:kb:undo-job', jobId),
    openEntry: (relativePath, heading) => ipcRenderer.invoke('plugin:kb:open-entry', relativePath, heading),
    captureClipboard: () => ipcRenderer.invoke('plugin:kb:capture-clipboard'),
    captureScreenshot: () => ipcRenderer.invoke('plugin:kb:capture-screenshot'),
    rebuildIndex: () => ipcRenderer.invoke('plugin:kb:rebuild-index'),
    pauseIndex: () => ipcRenderer.invoke('plugin:kb:pause-index'),
    resumeIndex: () => ipcRenderer.invoke('plugin:kb:resume-index'),
    downloadModel: () => ipcRenderer.invoke('plugin:kb:download-model'),
    cancelModelDownload: () => ipcRenderer.invoke('plugin:kb:cancel-model-download'),
    importModel: (options) => ipcRenderer.invoke('plugin:kb:import-model', options),
    ask: (request) => ipcRenderer.invoke('plugin:kb:ask', request),
    cancelAsk: (requestId) => ipcRenderer.invoke('plugin:kb:cancel-ask', requestId),
    summarizeSearch: (request) => ipcRenderer.invoke('plugin:kb:summarize-search', request),
    listChats: () => ipcRenderer.invoke('plugin:kb:list-chats'),
    getChat: (sessionId) => ipcRenderer.invoke('plugin:kb:get-chat', sessionId),
    renameChat: (sessionId, title) => ipcRenderer.invoke('plugin:kb:rename-chat', sessionId, title),
    deleteChat: (sessionId) => ipcRenderer.invoke('plugin:kb:delete-chat', sessionId),
    promoteSummaryToChat: (input) => ipcRenderer.invoke('plugin:kb:promote-summary-chat', input),
    markSuperseded: (oldPath, newPath) => ipcRenderer.invoke('plugin:kb:mark-superseded', oldPath, newPath),
    getTimeline: (request) => ipcRenderer.invoke('plugin:kb:timeline', request),
    getTopicEvolution: (relativePath) => ipcRenderer.invoke('plugin:kb:topic-evolution', relativePath),
    listSourceStatuses: (force?: boolean) => ipcRenderer.invoke('plugin:kb:list-source-statuses', force === true),
    syncSourceEntry: (relativePath, options) => ipcRenderer.invoke('plugin:kb:sync-source', relativePath, options),
    syncSourceEntriesBatch: (relativePaths, options) =>
      ipcRenderer.invoke('plugin:kb:sync-sources-batch', relativePaths, options),
    openSourceFile: (relativePath) => ipcRenderer.invoke('plugin:kb:open-source-file', relativePath),
    revealSourceFile: (relativePath) => ipcRenderer.invoke('plugin:kb:reveal-source-file', relativePath),
    previewSourceRemap: () => ipcRenderer.invoke('plugin:kb:preview-source-remap'),
    applySourceRemap: (mappings) => ipcRenderer.invoke('plugin:kb:apply-source-remap', mappings),
    selectDirectoryForIngest: () => ipcRenderer.invoke('plugin:kb:select-directory-ingest'),
    scanDirectoryForIngest: (dirPath) => ipcRenderer.invoke('plugin:kb:scan-directory-ingest', dirPath),
    ingestDirectoryBatch: (request) => ipcRenderer.invoke('plugin:kb:ingest-directory-batch', request),
    getTaxonomy: () => ipcRenderer.invoke('plugin:kb:get-taxonomy'),
    renameCategory: (request) => ipcRenderer.invoke('plugin:kb:rename-category', request),
    renameTag: (request) => ipcRenderer.invoke('plugin:kb:rename-tag', request),
    agents: {
      list: () => ipcRenderer.invoke('plugin:kb:agent-list'),
      scan: () => ipcRenderer.invoke('plugin:kb:agent-scan'),
      settings: (input) => ipcRenderer.invoke('plugin:kb:agent-settings', input),
      chooseRoot: (kind, mode) => ipcRenderer.invoke('plugin:kb:agent-choose-root', kind, mode),
      parse: (refs, mode, modelToken) => ipcRenderer.invoke('plugin:kb:agent-parse', refs, mode, modelToken),
      review: (ref) => ipcRenderer.invoke('plugin:kb:agent-review', ref),
      undo: (ref) => ipcRenderer.invoke('plugin:kb:agent-undo', ref),
      publish: (items, privacy) => ipcRenderer.invoke('plugin:kb:agent-publish', items, privacy),
      ignore: (refs, mode) => ipcRenderer.invoke('plugin:kb:agent-ignore', refs, mode),
      cancel: () => ipcRenderer.invoke('plugin:kb:agent-cancel'),
      onProgress: (callback) => {
        const handler = (_: Electron.IpcRendererEvent, event: import('@doujiao/plugin-sdk').KbAgentProgress) => callback(event)
        ipcRenderer.on('plugin:kb:agent-progress', handler)
        return () => { ipcRenderer.removeListener('plugin:kb:agent-progress', handler) }
      }
    },
    connectors: {
      list: () => ipcRenderer.invoke('plugin:kb:connector-list'),
      save: (input) => ipcRenderer.invoke('plugin:kb:connector-save', input),
      remove: (id) => ipcRenderer.invoke('plugin:kb:connector-delete', id),
      test: (input) => ipcRenderer.invoke('plugin:kb:connector-test', input),
      remoteSpaces: (ref) => ipcRenderer.invoke('plugin:kb:connector-remote-spaces', ref),
      remoteProjects: (ref) => ipcRenderer.invoke('plugin:kb:connector-remote-projects', ref),
      importPreview: (connectorId) => ipcRenderer.invoke('plugin:kb:connector-import-preview', connectorId),
      importSelected: (connectorId, externalIds) =>
        ipcRenderer.invoke('plugin:kb:connector-import-selected', connectorId, externalIds),
      importUrl: (connectorId, urlOrKey) =>
        ipcRenderer.invoke('plugin:kb:connector-import-url', connectorId, urlOrKey),
      syncNow: (id) => ipcRenderer.invoke('plugin:kb:connector-sync', id),
      syncEntry: (relativePath) => ipcRenderer.invoke('plugin:kb:connector-sync-entry', relativePath),
      cancel: (id) => ipcRenderer.invoke('plugin:kb:connector-cancel', id),
      status: (id) => ipcRenderer.invoke('plugin:kb:connector-status', id),
      fullReconcile: (id) => ipcRenderer.invoke('plugin:kb:connector-full-reconcile', id),
      planSync: (connectorId) => ipcRenderer.invoke('plugin:kb:connector-plan', connectorId),
      executePlan: (connectorId, externalIds, missingIds) =>
        ipcRenderer.invoke('plugin:kb:connector-execute-plan', connectorId, externalIds, missingIds),
      onProgress: (callback) => {
        const handler = (_: any, event: any) => {
          try {
            callback(event)
          } catch (err) {
            console.error('[DoujiaoSDK] 连接器进度回调异常:', err)
          }
        }
        ipcRenderer.on('plugin:kb:connector-progress', handler)
        return () => {
          ipcRenderer.removeListener('plugin:kb:connector-progress', handler)
        }
      }
    },
    onProgress: (callback: (event: KbProgressEvent) => void) => {
      const handler = (_: any, event: KbProgressEvent) => {
        try {
          callback(event)
        } catch (err) {
          console.error('[DoujiaoSDK] 知识库进度回调异常:', err)
        }
      }
      ipcRenderer.on('plugin:kb:progress', handler)
      return () => {
        ipcRenderer.removeListener('plugin:kb:progress', handler)
      }
    }
  },

  assistant: {
    getStatus: () => ipcRenderer.invoke('plugin:assistant:get-status'),
    probeToolCalling: (providerId?: string) => ipcRenderer.invoke('plugin:assistant:probe-tool-calling', providerId),
    addAuthorizedDir: () => ipcRenderer.invoke('plugin:assistant:add-authorized-dir'),
    removeAuthorizedDir: (dirPath: string) => ipcRenderer.invoke('plugin:assistant:remove-authorized-dir', dirPath),
    pickWorkspaceDir: () => ipcRenderer.invoke('plugin:assistant:pick-workspace-dir'),
    listSessions: () => ipcRenderer.invoke('plugin:assistant:list-sessions'),
    createSession: (input) => ipcRenderer.invoke('plugin:assistant:create-session', input),
    updateSession: (input) => ipcRenderer.invoke('plugin:assistant:update-session', input),
    getSession: (sessionId: string) => ipcRenderer.invoke('plugin:assistant:get-session', sessionId),
    deleteSession: (sessionId: string) => ipcRenderer.invoke('plugin:assistant:delete-session', sessionId),
    sendMessage: (input) => ipcRenderer.invoke('plugin:assistant:send-message', input),
    promoteRunToSession: (runId: string) => ipcRenderer.invoke('plugin:assistant:promote-run-to-session', runId),
    listScenarios: () => ipcRenderer.invoke('plugin:assistant:list-scenarios'),
    runScenario: (input) => ipcRenderer.invoke('plugin:assistant:run-scenario', input),
    getRun: (runId: string) => ipcRenderer.invoke('plugin:assistant:get-run', runId),
    listRuns: (filter) => ipcRenderer.invoke('plugin:assistant:list-runs', filter),
    approveAction: (input) => ipcRenderer.invoke('plugin:assistant:approve-action', input),
    cancelRun: (runId: string) => ipcRenderer.invoke('plugin:assistant:cancel-run', runId),
    undoOrganize: (batchId: string) => ipcRenderer.invoke('plugin:assistant:undo-organize', batchId),
    listTasks: () => ipcRenderer.invoke('plugin:assistant:list-tasks'),
    saveTask: (input) => ipcRenderer.invoke('plugin:assistant:save-task', input),
    deleteTask: (taskId: string) => ipcRenderer.invoke('plugin:assistant:delete-task', taskId),
    toggleTask: (taskId: string, enabled: boolean) => ipcRenderer.invoke('plugin:assistant:toggle-task', taskId, enabled),
    runTaskNow: (taskId: string) => ipcRenderer.invoke('plugin:assistant:run-task-now', taskId),
    setSchedulerPaused: (paused: boolean) => ipcRenderer.invoke('plugin:assistant:set-scheduler-paused', paused),
    enableAutoStart: () => ipcRenderer.invoke('plugin:assistant:enable-auto-start'),
    openArtifact: (input) => ipcRenderer.invoke('plugin:assistant:open-artifact', input),
    onEvent: (callback: (event: AssistantEvent) => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: AssistantEvent) => {
        try {
          callback(event)
        } catch (err) {
          console.error('[DoujiaoSDK] 智能助手事件回调异常:', err)
        }
      }
      ipcRenderer.on('plugin:assistant:event', handler)
      return () => {
        ipcRenderer.removeListener('plugin:assistant:event', handler)
      }
    }
  },

  ui: {
    notify: (options) => {
      console.log(`[PluginToast] [${options.type || 'info'}] ${options.message}`)
    }
  },

  lifecycle: {
    setAlbumAnalysisActive: active => ipcRenderer.invoke('plugin:lifecycle:set-album-analysis-active', active),
    onShown: callback => {
      const handler = () => callback()
      ipcRenderer.on('plugin:lifecycle:shown', handler)
      return () => { ipcRenderer.removeListener('plugin:lifecycle:shown', handler) }
    },
    onIntent: (callback: (intent: PluginIntent) => void) => {
      intentListeners.add(callback)
      if (bufferedIntents.length > 0) {
        const queued = bufferedIntents.splice(0, bufferedIntents.length)
        for (const intent of queued) {
          try {
            callback(intent)
          } catch (err) {
            console.error('[DoujiaoSDK] 插件 Intent 回调异常:', err)
          }
        }
      }
      return () => {
        intentListeners.delete(callback)
      }
    },
    register: (hooks: PluginLifecycle) => {
      registeredLifecycle = hooks
      if (hooks.activate) {
        hooks.activate({ pluginId: currentPluginId, version: '2.0.0' })
      }
    }
  }
}

// 仅向沙箱暴露经过封装的受控 SDK，严禁暴露 ipcRenderer 和 Node 原始能力
contextBridge.exposeInMainWorld('doujiaoSDK', sdk)
