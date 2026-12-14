import { confirmRemoteAction, requestRemoteConsent } from '../container/remote-consent'
import { isValidDeviceCode, normalizePermission } from '../services/remote-assist/remote-assist-contract.ts'
import { normalizeSignalingUrl } from '../services/remote-assist/signaling-client.ts'
import { ipcMain, shell, session, dialog, type IpcMainInvokeEvent } from 'electron'
import { pluginHandler, authorizePlugin, canDeliver } from './plugin-sender'
import { grantFile, requireFile, mediaDestination, framesDestination, isFrameArtifact } from './file-grants'
import { join, dirname, basename } from 'node:path'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { requestWithPolicy, downloadPolicy, authorizeUrl, requestHeaders, requiresEndpointApproval } from '../network/plugin-request.ts'
import { storageOwner } from '../services/object-profile-vault.ts'
import { DirectorySelections, ownWorkspace } from '../services/workspace-path.ts'
import { requireLoginDomain } from './plugin-policy.ts'
import { PluginViewContainerManager } from '../container/plugin-view'
import { setAlbumAnalysisActive } from '../container/album-analysis'
import { DownloadTaskManager } from '../tasks/download-manager'
import {
  getDynamicTtwid,
  getDouyinCookie,
  getDouyinLoginStatus,
  openDouyinLoginWindow
} from '../auth/douyin-auth'
import { ClipboardHistoryService } from '../services/clipboard-service'
import { SambaService } from '../services/samba-service'
import { ObjectStorageService } from '../services/object-storage-service'
import { LanTransferService } from '../services/lan-transfer-service'
import { WorkspaceService } from '../services/workspace-service'
import { registerDiskCleanerIpc } from '../services/disk-cleaner/ipc'
import { registerAssistantIpc } from '../assistant/ipc'
import type {
  NetworkRequestOptions,
  DownloadTaskRequest,
  ScreenRecordingOptions
} from '@doujiao/plugin-sdk'

/**
 * 注册插件沙箱受控 IPC 通信桥
 * 强校验 event.sender 来源身份，彻底杜绝伪造 pluginId 越权
 */
let bridgeRegistered=false
export function registerPluginIpcBridge(): void {
  if(bridgeRegistered)return
  bridgeRegistered=true
  const containerManager = PluginViewContainerManager.getInstance()
  const taskManager = DownloadTaskManager.getInstance()

  const selections = new DirectorySelections()
  const clipboardSubscribers = new Map<Electron.WebContents, Electron.WebFrameMain>()
  const endpointApprovals = new WeakMap<Electron.WebFrameMain, Set<string>>()
  const mediaTasks = new Map<string, Electron.WebFrameMain>()
  const aiStreams = new Map<string, { controller: AbortController; frame: Electron.WebFrameMain }>()
  const handle = pluginHandler
  handle('plugin:lifecycle:set-album-analysis-active', (event, active: boolean) =>
    setAlbumAnalysisActive(event.sender, active))
  ipcMain.on('plugin:files:grant-drop',(event, file: string) => {
    try { authorizePlugin(event,'plugin:files:grant-drop'); event.returnValue=grantFile(event.sender,file) }
    catch { event.returnValue='' }
  })
  handle('plugin:network:request', async (event, options: NetworkRequestOptions) => {
    const plugin=authorizePlugin(event,'plugin:network:request')
    const target=new URL(options.url),origin=target.origin
    let approved:string|undefined
    if(requiresEndpointApproval(target,plugin.manifest.permissions) && (target.protocol==='https:' || (target.protocol==='http:' && plugin.id==='ocr-recognizer')) && event.senderFrame){
      const frame=event.senderFrame
      const approvals=endpointApprovals.get(frame)??new Set<string>()
      if(!approvals.has(origin)){
        const choice=await dialog.showMessageBox({type:'question',buttons:['取消','允许此服务'],defaultId:0,cancelId:0,message:plugin.id==='ocr-recognizer'?'向此 OCR 服务发送所选图片？':'允许此插件连接该服务？',detail:plugin.manifest.name+' · '+origin})
        if(choice.response!==1 || event.sender.isDestroyed() || event.sender.mainFrame!==frame)throw Error('网络服务未获授权')
        approvals.add(origin);endpointApprovals.set(frame,approvals)
      }
      approved=origin
    }
    const transport=session.fromPartition('plugin-http-'+plugin.id)
    return requestWithPolicy(options,plugin.manifest.permissions,{
      approvedEndpoint:approved,
      fetch:(url,init)=>transport.fetch(url,init),
      getLoginHeaders:async url=>{
        const cookies=await getDouyinCookie(url.href)
        const ttwid=await getDynamicTtwid()
        return {Cookie:[ttwid?'ttwid='+ttwid:'',cookies].filter(Boolean).join('; '),Referer:'https://www.douyin.com/'}
      }
    })
  })

  // 2. 隔离登录请求
  handle('plugin:auth:request-login', async (event, domain: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) {
      throw new Error('[Security] 未经授权的调用来源')
    }
    requireLoginDomain(authorizePlugin(event,'plugin:auth:request-login').manifest.permissions,domain)
    if (domain === 'douyin.com') {
      return await openDouyinLoginWindow()
    }
    return { success: false, message: `暂不支持该域名的登录: ${domain}` }
  })

  // 3. 登录状态查询
  handle('plugin:auth:get-status', async (event, domain: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) {
      throw new Error('[Security] 未经授权的调用来源')
    }
    requireLoginDomain(authorizePlugin(event,'plugin:auth:get-status').manifest.permissions,domain)
    if (domain === 'douyin.com') {
      return getDouyinLoginStatus()
    }
    return { loggedIn: false }
  })

  // 2. 受控推入下载任务
  handle('plugin:download:enqueue', async (event, taskReq: DownloadTaskRequest) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) {
      throw new Error('[Security] 未经授权的调用来源')
    }

    const grants=authorizePlugin(event,'plugin:download:enqueue').manifest.permissions
    const checked=downloadPolicy(taskReq,grants)
    const taskId = await taskManager.enqueue({...taskReq,filename:checked.filename,headers:requestHeaders(taskReq.headers)},pluginId, url=>{authorizeUrl(url,'GET',grants)})
    return { taskId }
  })

  // 3. 打开下载目录
  handle('plugin:download:open-dir', async (event) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    taskManager.openSaveDirectory()
  })

  // 5. 媒体处理：查询 FFmpeg 状态
  handle('plugin:media:check-ffmpeg', async (event) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const { FFmpegManager } = await import('../media/ffmpeg-manager')
    return await FFmpegManager.getInstance().getStatus()
  })

  // 6. 媒体处理：受控音视频混流 (需要 media.merge 权限)
  handle(
    'plugin:media:merge',
    async (
      event,
      options: { videoPath: string; audioPath: string; outputPath: string }
    ) => {
      const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
      if (!pluginId) throw new Error('[Security] 未经授权的调用来源')

      const { PluginManager } = await import('../plugins/plugin-manager')
      const plugin = PluginManager.getInstance().getPlugin(pluginId)
      const hasPermission = plugin?.manifest?.permissions?.some(
        (p: any) => p.capability === 'media.merge'
      )
      if (!hasPermission) {
        throw new Error(
          `[Security] 插件 ${pluginId} 未在 manifest.json 中声明 media.merge 权限，拒绝调用`
        )
      }

      const { FFmpegManager } = await import('../media/ffmpeg-manager')
      requireFile(event.sender,options.videoPath)
      requireFile(event.sender,options.audioPath)
      mediaDestination(options.videoPath,options.outputPath)
      const result=await FFmpegManager.getInstance().mergeMedia(
        options.videoPath,
        options.audioPath,
        options.outputPath
      )
      if(result.success)grantFile(event.sender,result.outputPath)
      return result
    }
  )

  // 6.1 媒体处理：受控多媒体转码与剪辑处理 (需要 media.convert 权限)
  handle('plugin:media:convert', async (event, options: any) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')

    const { PluginManager } = await import('../plugins/plugin-manager')
    const plugin = PluginManager.getInstance().getPlugin(pluginId)
    const hasPermission = plugin?.manifest?.permissions?.some(
      (p: any) => p.capability === 'media.convert' || p.capability === 'media.merge'
    )
    if (!hasPermission) {
      throw new Error(
        `[Security] 插件 ${pluginId} 未在 manifest.json 中声明 media.convert 权限，拒绝调用`
      )
    }

    const senderWebContents = event.sender
    const { FFmpegManager } = await import('../media/ffmpeg-manager')
    requireFile(event.sender,options.inputPath)
    mediaDestination(options.inputPath,options.outputPath)
    if(options.extraArgs || (options.scale!==undefined && !/^(-[12]|[1-9]\d{0,4}):(-[12]|[1-9]\d{0,4})$/.test(options.scale)))throw Error('转换参数无效')
    for(const key of ['videoCodec','audioCodec'])if(options[key]!==undefined && !['copy','none','aac','libx264','libx265','libmp3lame','flac','pcm_s16le','libvorbis'].includes(options[key]))throw Error('编解码器无效')
    for(const key of ['fps','startTime','duration','crf'])if(options[key]!==undefined && (!Number.isFinite(Number(options[key])) || Number(options[key])<0))throw Error('转换时长或帧率无效')
    for(const key of ['audioBitrate','videoBitrate'])if(options[key]!==undefined && !/^\d{1,6}[kKmM]?$/.test(options[key]))throw Error('码率无效')
    const frame=event.senderFrame!
    const result=await FFmpegManager.getInstance().convertMedia(options, (progress) => {
      mediaTasks.set(progress.taskId,frame)
      if (!senderWebContents.isDestroyed() && senderWebContents.mainFrame===frame && canDeliver(senderWebContents,'plugin:media:convert')) {
        senderWebContents.send('plugin:media:progress', progress)
      }
    })
    mediaTasks.delete(result.taskId)
    if(result.success && !event.sender.isDestroyed() && event.sender.mainFrame===frame)grantFile(event.sender,result.outputPath)
    return result
  })

  // 6.2 媒体处理：媒体元数据探测
  handle('plugin:media:probe', async (event, filePath: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')

    const { PluginManager } = await import('../plugins/plugin-manager')
    const plugin = PluginManager.getInstance().getPlugin(pluginId)
    const hasPermission = plugin?.manifest?.permissions?.some(
      (p: any) => p.capability === 'media.convert' || p.capability === 'media.merge'
    )
    if (!hasPermission) {
      throw new Error(
        `[Security] 插件 ${pluginId} 未在 manifest.json 中声明 media.convert 权限，拒绝调用`
      )
    }

    const { FFmpegManager } = await import('../media/ffmpeg-manager')
    return await FFmpegManager.getInstance().probeMedia(requireFile(event.sender,filePath))
  })

  // 6.3 媒体处理：取消转码任务
  handle('plugin:media:cancel', async (event, taskId: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const { FFmpegManager } = await import('../media/ffmpeg-manager')
    if(mediaTasks.get(taskId)!==event.senderFrame)throw Error('转换任务未获授权')
    return FFmpegManager.getInstance().cancelConvertTask(taskId)
  })

  // 6.4 媒体处理：在资源管理器中定位生成的文件
  handle('plugin:media:show-in-folder', async (event, localPath: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    shell.showItemInFolder(requireFile(event.sender,localPath))
    return true
  })

  // 6.5 媒体处理：调用系统默认播放器打开文件
  handle('plugin:media:open-path', async (event, localPath: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    await shell.openPath(requireFile(event.sender,localPath))
    return true
  })

  const framesOutDir = async (event: IpcMainInvokeEvent, pluginId: string, inputPath: string, outDir: string) => {
    const { WorkspaceService } = await import('../services/workspace-service')
    const root = WorkspaceService.getInstance().getDirectory(pluginId)
    const target = framesDestination(inputPath, outDir, [root, join(root, 'runs')])
    mkdirSync(target, { recursive: true })
    return target
  }

  const confirmDialog = async (event: IpcMainInvokeEvent, options: Electron.MessageBoxOptions) => {
    const { BrowserWindow, dialog } = await import('electron')
    const win = BrowserWindow.fromWebContents(event.sender)
    return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
  }

  const mediaProgressSink = (event: IpcMainInvokeEvent, channel: string) => {
    const sender = event.sender
    const frame = event.senderFrame!
    return (progress: any) => {
      if (progress?.taskId) {
        mediaTasks.set(progress.taskId, frame)
        if (progress.status === 'completed' || progress.status === 'failed' || progress.status === 'canceled') {
          mediaTasks.delete(progress.taskId)
        }
      }
      if (!sender.isDestroyed() && sender.mainFrame === frame && canDeliver(sender, channel)) {
        sender.send('plugin:media:progress', progress)
      }
    }
  }

  // 6.6 关键帧提取（media.frames）
  handle('plugin:media:extract-frames', async (event, options: any) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const inputPath = requireFile(event.sender, options.inputPath)
    const outDir = await framesOutDir(event, pluginId, inputPath, options.outDir)
    const { FFmpegManager } = await import('../media/ffmpeg-manager')
    const frame = event.senderFrame!
    const result = await FFmpegManager.getInstance().extractFrames(
      { ...options, inputPath, outDir },
      mediaProgressSink(event, 'plugin:media:extract-frames')
    )
    if (!event.sender.isDestroyed() && event.sender.mainFrame === frame) {
      for (const item of result.frames) grantFile(event.sender, join(outDir, item.file))
      const manifest = join(outDir, 'frames.json')
      if (existsSync(manifest)) grantFile(event.sender, manifest)
    }
    return result
  })

  // 6.7 取消取帧任务（仅限发起 frame 取消自己的任务）
  handle('plugin:media:cancel-frames', async (event, taskId: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    if (mediaTasks.get(taskId) !== event.senderFrame) throw Error('取帧任务未获授权')
    const { FFmpegManager } = await import('../media/ffmpeg-manager')
    return FFmpegManager.getInstance().cancelConvertTask(taskId)
  })

  // 6.8 读取单帧图片为 dataURL
  handle('plugin:media:read-frame', async (event, framePath: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const real = requireFile(event.sender, framePath)
    if (!real.toLowerCase().endsWith('.jpg') || !isFrameArtifact(real)) throw new Error('仅支持读取关键帧图片')
    const fs = await import('node:fs')
    const stat = fs.statSync(real)
    if (stat.size > 8 * 1024 * 1024) throw new Error('帧文件超过 8MB，请降低帧宽度')
    return { dataUrl: `data:image/jpeg;base64,${fs.readFileSync(real).toString('base64')}` }
  })

  // 6.8.1 保存分镜拼图图片到工作区（media.frames）：发送给 AI 前先落盘供用户核对
  handle('plugin:media:save-sheet', async (event, options: any) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const inputPath = requireFile(event.sender, options.inputPath)
    const name = basename(options.outPath)
    if (!/^sheet_\d+\.jpg$/i.test(name)) throw new Error('拼图文件名无效')
    const { WorkspaceService } = await import('../services/workspace-service')
    const root = WorkspaceService.getInstance().getDirectory(pluginId)
    const dir = framesDestination(inputPath, dirname(options.outPath), [root, join(root, 'runs')])
    const buffer = Buffer.from(String(options.dataUrl).slice('data:image/jpeg;base64,'.length), 'base64')
    if (buffer.length === 0 || buffer.length > 16 * 1024 * 1024) throw new Error('拼图图片大小无效')
    const outPath = join(dir, name)
    writeFileSync(outPath, buffer)
    grantFile(event.sender, outPath)
    return { outputPath: outPath }
  })

  // 6.9 内嵌字幕轨提取（media.subtitle）
  handle('plugin:media:extract-subtitle', async (event, options: any) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const inputPath = requireFile(event.sender, options.inputPath)
    const outDir = await framesOutDir(event, pluginId, inputPath, options.outDir)
    const { FFmpegManager } = await import('../media/ffmpeg-manager')
    const result = await FFmpegManager.getInstance().extractSubtitle({
      inputPath,
      outDir,
      streamIndex: options.streamIndex
    })
    const frame = event.senderFrame!
    if (!event.sender.isDestroyed() && event.sender.mainFrame === frame && existsSync(result.outputPath)) {
      grantFile(event.sender, result.outputPath)
    }
    return result
  })

  // 6.10 本地转写（media.transcribe）
  handle('plugin:media:transcribe', async (event, options: any) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const inputPath = requireFile(event.sender, options.inputPath)
    const outDir = await framesOutDir(event, pluginId, inputPath, options.outDir)
    const { WhisperManager } = await import('../media/whisper-manager')
    const frame = event.senderFrame!
    const result = await WhisperManager.getInstance().transcribe(
      { ...options, inputPath, outDir },
      mediaProgressSink(event, 'plugin:media:transcribe')
    )
    if (!event.sender.isDestroyed() && event.sender.mainFrame === frame) {
      for (const file of [result.transcriptPath, result.srtPath]) {
        if (file && existsSync(file)) grantFile(event.sender, file)
      }
    }
    return result
  })

  // 6.11 转写组件与模型状态
  handle('plugin:media:transcribe-status', async (event) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const { WhisperManager } = await import('../media/whisper-manager')
    const manager = WhisperManager.getInstance()
    const status = manager.getStatus()
    const missingRuntime = status.installed ? manager.checkRuntimeDependencies() : []
    const blocked = status.installed ? await manager.checkBlocked().catch(() => false) : false
    const avThirdParty = blocked && missingRuntime.length === 0 ? await manager.detectThirdPartyAv().catch(() => null) : null
    return {
      binaryInstalled: status.installed,
      models: status.models,
      busy: status.busy,
      blocked,
      binaryDir: status.binaryDir,
      baseDir: manager.getBaseDir(),
      avThirdParty: avThirdParty ?? undefined,
      missingRuntime
    }
  })

  // 6.12 下载转写模型（显式确认，不静默拉大文件）
  handle('plugin:media:download-model', async (event, modelId: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const { WHISPER_MODELS } = await import('../media/whisper-model')
    const spec = WHISPER_MODELS.find((item) => item.id === modelId)
    if (!spec) throw new Error('模型标识无效')
    const sizeMb = Math.round(spec.bytes / 1024 / 1024)
    const choice = await confirmDialog(event, {
      type: 'question',
      title: 'AI 视频分析',
      message: `下载本地转写模型「${spec.label}」？`,
      detail: `约 ${sizeMb} MB，只需下载一次。转写在本机完成，音频不会上传。`,
      noLink: true,
      buttons: ['下载', '取消'],
      defaultId: 0,
      cancelId: 1
    })
    if (choice.response !== 0) throw new Error('已取消下载')
    const { WhisperManager } = await import('../media/whisper-manager')
    const result = await WhisperManager.getInstance().downloadModel(
      modelId,
      mediaProgressSink(event, 'plugin:media:download-model')
    )
    return result
  })

  // 6.13 取消转写任务（仅限发起 frame 取消自己的任务）
  handle('plugin:media:cancel-transcribe', async (event, taskId: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    if (mediaTasks.get(taskId) !== event.senderFrame) throw Error('转写任务未获授权')
    const { WhisperManager } = await import('../media/whisper-manager')
    return WhisperManager.getInstance().cancel(taskId)
  })

  // 6.13.1 安装本地转写组件（显式确认，不允许静默拉取）
  handle('plugin:media:install-whisper', async (event) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const { WhisperManager } = await import('../media/whisper-manager')
    const manager = WhisperManager.getInstance()
    if (manager.getStatus().installed) return { installed: true }
    const choice = await confirmDialog(event, {
      type: 'question',
      title: 'AI 视频分析',
      message: '安装本地语音转写组件？',
      detail: '约 8 MB，只需安装一次。转写在本机完成，音频不会上传。网络受限时可改用「手动导入」。',
      noLink: true,
      buttons: ['安装', '取消'],
      defaultId: 0,
      cancelId: 1
    })
    if (choice.response !== 0) throw new Error('已取消安装')
    const status = await manager.installBinary(mediaProgressSink(event, 'plugin:media:install-whisper'))
    return { installed: status.installed }
  })

  // 6.13.2 手动导入 whisper-cli（网络受限环境的兜底）
  handle('plugin:media:import-whisper', async (event) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const { BrowserWindow, dialog } = await import('electron')
    const win = BrowserWindow.fromWebContents(event.sender)
    const picked = win
      ? await dialog.showOpenDialog(win, {
          title: '选择 whisper-cli 可执行文件',
          properties: ['openFile'],
          filters: [{ name: '可执行文件', extensions: ['exe'] }]
        })
      : await dialog.showOpenDialog({
          title: '选择 whisper-cli 可执行文件',
          properties: ['openFile'],
          filters: [{ name: '可执行文件', extensions: ['exe'] }]
        })
    if (picked.canceled || !picked.filePaths[0]) throw new Error('已取消导入')
    const { WhisperManager } = await import('../media/whisper-manager')
    const status = WhisperManager.getInstance().importCustomBinary(picked.filePaths[0])
    return { installed: status.installed }
  })

  // 6.13.3 修复转写组件被 Defender 拦截：经用户确认后以管理员权限把组件目录加入排除项
  handle('plugin:media:whisper-exclusion', async (event) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const { WhisperManager } = await import('../media/whisper-manager')
    const manager = WhisperManager.getInstance()
    const choice = await confirmDialog(event, {
      type: 'warning',
      title: 'AI 视频分析',
      message: '把转写组件目录加入 Windows Defender 排除项？',
      detail:
        '转写组件的一个 DLL 被 Defender 按信誉误拦（0xC0000022）。下一步将弹出管理员确认窗口，仅给下面这个目录添加排除项，系统其余防护不变：\n' +
        manager.getBaseDir(),
      noLink: true,
      buttons: ['添加排除项', '取消'],
      defaultId: 0,
      cancelId: 1
    })
    if (choice.response !== 0) throw new Error('已取消')
    const result = await manager.addDefenderExclusion()
    return result
  })

  // 6.13.4 打开微软官方 VC++ 运行库下载页（固定 URL，不接受插件传参）
  handle('plugin:media:open-vcredist', async (event) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    await shell.openExternal('https://aka.ms/vs/17/release/vc_redist.x64.exe')
    return true
  })

  // 6.14 AI 官方代发（ai.proxy，仅官方 video-analyzer）
  handle('plugin:ai:chat-stream', async (event, request: any) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const { AiService } = await import('../ai/ai-service')
    const aiCore = await AiService.ready()
    const hasImages =
      Array.isArray(request.messages) &&
      request.messages.some(
        (m: any) => Array.isArray(m?.content) && m.content.some((part: any) => part?.type === 'image_url')
      )
    const provider = hasImages
      ? aiCore.resolveVisionProvider()
      : (aiCore.resolveVisionProvider() ?? aiCore.resolveChatProvider())
    if (!provider) {
      throw new Error(
        hasImages
          ? '请先在「应用设置 → AI 服务」配置支持图片输入的视觉模型'
          : '请先在「应用设置 → AI 服务」配置 AI 模型'
      )
    }
    const sender = event.sender
    const frame = event.senderFrame!
    const existing = aiStreams.get(request.requestId)
    if (existing) {
      if (existing.frame !== frame) {
        throw new Error('AI 请求 ID 冲突')
      }
      try {
        existing.controller.abort(new Error('superseded'))
      } catch {
        // Ignore abort errors
      }
    }
    const controller = new AbortController()
    aiStreams.set(request.requestId, { controller, frame })
    const onDestroyed = () => {
      try {
        controller.abort(new Error('sender-destroyed'))
      } catch {
        // Ignore abort errors
      }
    }
    sender.once('destroyed', onDestroyed)
    const send = (payload: any) => {
      if (!sender.isDestroyed() && sender.mainFrame === frame && canDeliver(sender, 'plugin:ai:chat-stream')) {
        sender.send('plugin:ai:progress', payload)
      }
    }
    send({ requestId: request.requestId, kind: 'start' })
    try {
      // 视频报告是长生成任务（长转写+拼图+推理模型），默认 60 秒供应商超时会被掐断，单次放宽到 10 分钟
      const result = await aiCore.chatStream(
        'video-analyzer',
        { messages: request.messages },
        (delta: string) => {
          send({ requestId: request.requestId, kind: 'delta', delta })
        },
        {
          providerId: provider.id,
          signal: controller.signal,
          timeoutMsOverride: 600_000,
          onReasoning: (delta: string) => {
            send({ requestId: request.requestId, kind: 'reasoning', delta })
          }
        }
      )
      send({ requestId: request.requestId, kind: 'done' })
      return { accepted: true, content: result.content, reasoning: result.reasoning, usage: result.usage }
    } catch (error) {
      if (controller.signal.aborted) {
        send({ requestId: request.requestId, kind: 'canceled' })
      } else {
        send({ requestId: request.requestId, kind: 'error', error: (error as Error).message })
      }
      throw error
    } finally {
      if (!sender.isDestroyed()) {
        sender.off('destroyed', onDestroyed)
      }
      if (aiStreams.get(request.requestId)?.controller === controller) {
        aiStreams.delete(request.requestId)
      }
    }
  })

  // 6.14.1 取消进行中的 AI 流式请求
  handle('plugin:ai:cancel-chat', async (event, requestId: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const entry = aiStreams.get(requestId)
    if (!entry) return { canceled: false }
    if (entry.frame !== event.senderFrame) {
      throw new Error('AI 任务未获授权')
    }
    aiStreams.delete(requestId)
    try {
      entry.controller.abort(new Error('user-cancel'))
    } catch {
      // Ignore abort errors
    }
    return { canceled: true }
  })

  // 6.15 共享视觉模型池状态（vision.models）
  handle('plugin:vision:models-status', async (event) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const { albumModels } = await import('../services/album-model-host')
    const list = await albumModels().status()
    const vision = list.find((item: { id: string }) => item.id === 'vision')
    const ocr = list.find((item: { id: string }) => item.id === 'ocr')
    return {
      embedding: { installed: Boolean(vision?.ready), bytes: vision?.bytes },
      ocrLanguages: ocr?.ready ? ['chi_sim', 'eng'] : [],
      assetsUrl: `doujiao-plugin://${pluginId}/album-assets/`
    }
  })

  // 6.16 认领已完成的下载任务落盘路径
  handle('plugin:download:claim', async (event, taskId: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const savePath = taskManager.claim(taskId, pluginId)
    return { savePath: grantFile(event.sender, savePath) }
  })

  // 7. 监听下载进度（向当前沙箱转发本插件相关的任务进度）
  taskManager.subscribe((info,owner) => {
    const wc=containerManager.getPluginContents(owner)
    if(wc && canDeliver(wc,'plugin:download:enqueue'))wc.send('plugin:download:progress',info)
  })

  // 8. 剪贴板历史服务受控 IPC
  const clipboardService = ClipboardHistoryService.getInstance()

  handle('plugin:clipboard:get-settings', () => clipboardService.getSettings())
  handle('plugin:clipboard:set-settings', (_event, update) => clipboardService.configure(update))
  handle('plugin:clipboard:pause', (_event, minutes) => clipboardService.pause(minutes))
  handle('plugin:clipboard:list-previews', () => clipboardService.listPreviews())
  handle('plugin:clipboard:get-image', (_event, id) => clipboardService.getImage(id))

  handle('plugin:clipboard:get-history', async (event) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    return clipboardService.getHistory()
  })

  handle('plugin:clipboard:write-text', async (event, text: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    return clipboardService.writeText(text)
  })

  handle('plugin:clipboard:write-image', async (event, dataUrl: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    return clipboardService.writeImage(dataUrl)
  })

  handle('plugin:clipboard:delete', async (event, id: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    return clipboardService.deleteItem(id)
  })

  handle('plugin:clipboard:clear', async (event) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    return clipboardService.clearHistory()
  })

  handle('plugin:clipboard:toggle-pin', async (event, id: string) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    return clipboardService.togglePin(id)
  })

  handle('plugin:clipboard:subscribe',event=>{
    clipboardSubscribers.set(event.sender,event.senderFrame!)
    return true
  })
  clipboardService.on('changed', () => {
    for(const [wc,frame] of clipboardSubscribers){
      if(wc.isDestroyed() || wc.mainFrame!==frame || !canDeliver(wc,'plugin:clipboard:subscribe'))clipboardSubscribers.delete(wc)
      else wc.send('plugin:clipboard:changed')
    }
  })

  // ==========================================
  // 8. Samba 文件系统管理能力 (需要 samba.client 权限)
  // ==========================================
  const sambaService = SambaService.getInstance()

  const checkSambaPermission = async (senderId: number): Promise<string> => {
    const pluginId = containerManager.getPluginIdByWebContentsId(senderId)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const { PluginManager } = await import('../plugins/plugin-manager')
    const plugin = PluginManager.getInstance().getPlugin(pluginId)
    const hasPermission = plugin?.manifest?.permissions?.some(
      (p: any) => p.capability === 'samba.client'
    )
    if (!hasPermission) {
      throw new Error(`[Security] 插件 ${pluginId} 未在 manifest.json 中声明 samba.client 权限，拒绝调用`)
    }
    return pluginId
  }

  handle('plugin:samba:get-profiles', async (event) => {
    await checkSambaPermission(event.sender.id)
    return (await sambaService.getProfiles()).map(p=>{const {password,...config}=p.config;return {...p,config}})
  })

  handle('plugin:samba:save-profile', async (event, profile: any) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.saveEditorProfile(profile)
  })

  handle('plugin:samba:delete-profile', async (event, id: string) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.deleteProfile(id)
  })

  handle('plugin:samba:test-connection', async (event, config: any) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.testEditorConnection(config)
  })

  handle('plugin:samba:connect', async (event, profileId: string) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.connect(profileId)
  })

  handle('plugin:samba:disconnect', async (event, profileId: string) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.disconnect(profileId)
  })

  handle('plugin:samba:list-directory', async (event, profileId: string, path: string) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.listDirectory(profileId, path)
  })

  handle('plugin:samba:create-directory', async (event, profileId: string, path: string) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.createDirectory(profileId, path)
  })

  handle('plugin:samba:delete-item', async (event, profileId: string, path: string, isDirectory: boolean) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.deleteItem(profileId, path, isDirectory)
  })

  handle('plugin:samba:rename-item', async (event, profileId: string, oldPath: string, newPath: string) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.renameItem(profileId, oldPath, newPath)
  })

  handle('plugin:samba:read-file-text', async (event, profileId: string, path: string, maxBytes?: number) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.readFileText(profileId, path, maxBytes)
  })

  handle('plugin:samba:get-thumbnail', async (event, profileId: string, path: string, mimeType: string, size: number) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.getThumbnail(profileId, path, mimeType, size)
  })

  handle('plugin:samba:upload-file', async (event, profileId: string, localFilePath: string, remoteDirectory: string) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.uploadFile(profileId, requireFile(event.sender,localFilePath), remoteDirectory)
  })

  handle('plugin:samba:download-file', async (event, profileId: string, remoteFilePath: string, localSavePath?: string) => {
    await checkSambaPermission(event.sender.id)
    if(localSavePath){
      const path=await import('node:path')
      requireFile(event.sender,path.dirname(localSavePath))
      if(path.basename(localSavePath)!==path.win32.basename(remoteFilePath.replaceAll('/','\\')))throw Error('下载目标文件名无效')
    }
    return sambaService.downloadFile(profileId,remoteFilePath,localSavePath)
  })

  handle('plugin:samba:get-stream-url', async (event, profileId: string, path: string) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.getFileStreamUrl(profileId, path)
  })

  handle('plugin:samba:save-thumbnail-cache', async (event, profileId: string, path: string, size: number, dataUrl: string) => {
    await checkSambaPermission(event.sender.id)
    return sambaService.saveThumbnailCache(profileId, path, size, dataUrl)
  })

  handle('plugin:samba:select-local-file', async (event) => {
    await checkSambaPermission(event.sender.id)
    const r=await sambaService.selectLocalFile();if(r.filePath)grantFile(event.sender,r.filePath);return r
  })

  handle('plugin:samba:select-local-directory', async (event) => {
    await checkSambaPermission(event.sender.id)
    const choice=await sambaService.selectLocalDirectory()
    if(choice.directoryPath)grantFile(event.sender,choice.directoryPath)
    return choice
  })

  sambaService.onProgress((progress) => {
    for (const [, instance] of (containerManager as any).views.entries()) {
      if (instance.isAttached && canDeliver(instance.view.webContents,'plugin:samba:get-profiles')) {
        instance.view.webContents.send('plugin:samba:transfer-progress', progress)
      }
    }
  })

  // ==========================================
  // 8.1 对象存储配置管理能力
  // ==========================================
  const objStorageService = ObjectStorageService.getInstance()

  const ownerOf=(event:IpcMainInvokeEvent)=>storageOwner(containerManager.getPluginIdByWebContentsId(event.sender.id)??'')
  handle('plugin:object-storage:get-profiles',event=>objStorageService.list(ownerOf(event)))
  handle('plugin:object-storage:save-profile',(event,profile)=>objStorageService.save(ownerOf(event),profile))
  handle('plugin:object-storage:delete-profile',(event,id)=>objStorageService.remove(ownerOf(event),id))
  handle('plugin:object-storage:migrate-profiles',(event,items)=>objStorageService.migrate(ownerOf(event),items))
  handle('plugin:object-storage:test-profile',(event,input,bucket)=>objStorageService.test(ownerOf(event),input,bucket))
  handle('plugin:object-storage:operate',async(event,id,operation)=>{
    const owner=ownerOf(event)
    if(operation?.op==='uploadSelectedFile'){
      if(owner!=='object-storage')throw Error('相册为只读')
      return objStorageService.upload(id,{op:'putObject',bucket:operation.bucket,key:operation.key,contentType:operation.contentType},requireFile(event.sender,operation.path))
    }
    if(operation?.op==='openAlbum' && owner==='time-album'){
      const {openAlbumResources}=await import('../services/object-storage-resources')
      return openAlbumResources(event.sender,id,operation.bucket,operation.prefix??'')
    }
    if(operation?.op==='download'){
      if(owner!=='object-storage')throw Error('下载未获授权')
      authorizePlugin(event,'plugin:download:enqueue')
      const result=await objStorageService.operate(owner,id,{op:'presign',bucket:operation.bucket,key:operation.key,expires:3600})
      const target=new URL(result.url!)
      const name=String(operation.key).split('/').pop()!
      if(!name || name==='.' || name==='..')throw Error('下载文件名无效')
      const taskId=await taskManager.enqueue({url:target.href,filename:name},owner,url=>{if(url!==target.href)throw Error('对象重定向未获授权')})
      return {taskId}
    }
    return objStorageService.operate(owner,id,operation)
  })

  // ==========================================
  // 9. 局域网跨设备互传能力 (需要 lan.transfer 权限)
  // ==========================================
  const lanService = LanTransferService.getInstance()

  const checkLanPermission = async (senderId: number): Promise<string> => {
    const pluginId = containerManager.getPluginIdByWebContentsId(senderId)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    const { PluginManager } = await import('../plugins/plugin-manager')
    const plugin = PluginManager.getInstance().getPlugin(pluginId)
    const hasPermission = plugin?.manifest?.permissions?.some(
      (p: any) => p.capability === 'lan.transfer'
    )
    if (!hasPermission) {
      throw new Error(`[Security] 插件 ${pluginId} 未在 manifest.json 中声明 lan.transfer 权限，拒绝调用`)
    }
    return pluginId
  }

  handle('plugin:lan:start-server', async (event, options?: any) => {
    await checkLanPermission(event.sender.id)
    if(options?.saveDirectory)throw Error('请使用目录选择器更改收件目录')
    return lanService.startServer(options)
  })

  handle('plugin:lan:stop-server', async (event) => {
    await checkLanPermission(event.sender.id)
    return lanService.stopServer()
  })

  handle('plugin:lan:get-status', async (event) => {
    await checkLanPermission(event.sender.id)
    return lanService.getStatus()
  })

  handle('plugin:lan:switch-ip', async (event, ip: string) => {
    await checkLanPermission(event.sender.id)
    return lanService.switchIp(ip)
  })

  handle('plugin:lan:set-auth-enabled', async (event, enabled: boolean) => {
    await checkLanPermission(event.sender.id)
    return lanService.setAuthEnabled(enabled)
  })

  handle('plugin:lan:refresh-pin', async (event) => {
    await checkLanPermission(event.sender.id)
    return lanService.refreshPin()
  })

  handle('plugin:lan:set-auto-pin-in-qr', async (event, enabled: boolean) => {
    await checkLanPermission(event.sender.id)
    return lanService.setAutoPinInQr(enabled)
  })

  handle('plugin:lan:add-share-files', async (event, filePaths: string[]) => {
    await checkLanPermission(event.sender.id)
    return lanService.addShareFiles(filePaths.map(file=>requireFile(event.sender,file)))
  })

  handle('plugin:lan:remove-share-file', async (event, id: string) => {
    await checkLanPermission(event.sender.id)
    return lanService.removeShareFile(id)
  })

  handle('plugin:lan:get-share-files', async (event) => {
    await checkLanPermission(event.sender.id)
    return lanService.getShareFiles()
  })

  handle('plugin:lan:get-received-files', async (event) => {
    await checkLanPermission(event.sender.id)
    return lanService.getReceivedFiles()
  })

  handle('plugin:lan:delete-received-file', async (event, id: string) => {
    await checkLanPermission(event.sender.id)
    return lanService.deleteReceivedFile(id)
  })

  handle('plugin:lan:open-file', async (event, localPath: string) => {
    await checkLanPermission(event.sender.id)
    if(![...lanService.getShareFiles(),...lanService.getReceivedFiles()].some(f=>f.localPath===localPath))throw Error('文件不属于当前传输')
    return lanService.openFile(localPath)
  })

  handle('plugin:lan:show-item-in-folder', async (event, localPath: string) => {
    await checkLanPermission(event.sender.id)
    if(![...lanService.getShareFiles(),...lanService.getReceivedFiles()].some(f=>f.localPath===localPath))throw Error('文件不属于当前传输')
    return lanService.showItemInFolder(localPath)
  })

  handle('plugin:lan:select-files-to-send', async (event) => {
    await checkLanPermission(event.sender.id)
    const result=await lanService.selectFilesToSend();for(const file of result.filePaths)grantFile(event.sender,file);return result
  })

  handle('plugin:lan:select-save-directory', async (event) => {
    await checkLanPermission(event.sender.id)
    return lanService.selectSaveDirectory()
  })

  handle('plugin:lan:open-save-directory', async (event) => {
    await checkLanPermission(event.sender.id)
    return lanService.openSaveDirectory()
  })

  handle('plugin:lan:send-text-message', async (event, text: string) => {
    await checkLanPermission(event.sender.id)
    return lanService.sendTextMessage(text)
  })

  handle('plugin:lan:get-messages', async (event) => {
    await checkLanPermission(event.sender.id)
    return lanService.getMessages()
  })

  handle('plugin:lan:clear-messages', async (event) => {
    await checkLanPermission(event.sender.id)
    return lanService.clearMessages()
  })

  lanService.on('lan-event', (event) => {
    for (const [, instance] of (containerManager as any).views.entries()) {
      if (instance.isAttached && canDeliver(instance.view.webContents,'plugin:lan:get-status')) {
        instance.view.webContents.send('plugin:lan:event', event)
      }
    }
  })

  // ==========================================
  // 10. 本地工作目录与持久化文件管理 (独立外部存储，防卸载丢失)
  // ==========================================
  const workspaceService = WorkspaceService.getInstance()

  const getVerifiedScope = (senderId: number, requestedScope?: string): string => {
    const pluginId = containerManager.getPluginIdByWebContentsId(senderId)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源')
    return ownWorkspace(pluginId,requestedScope)
  }

  handle('plugin:workspace:get-directory', async (event, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.getDirectory(effectiveScope)
  })

  handle('plugin:workspace:set-directory', async (event, directory: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    const frame = event.senderFrame
    const selected = frame && await selections.consume(frame, effectiveScope, directory)
    if (!selected || event.sender.isDestroyed() || event.sender.mainFrame !== frame) throw Error('请先选择此目录')
    return workspaceService.setSelectedDirectory(effectiveScope, selected)
  })

  handle('plugin:workspace:select-directory', async (event, defaultPath?: string) => {
    const scope=getVerifiedScope(event.sender.id)
    const frame=event.senderFrame!
    selections.clear(frame)
    const selected=await workspaceService.selectDirectory(defaultPath)
    if (!selected.canceled && selected.directoryPath && !event.sender.isDestroyed() && event.sender.mainFrame === frame) {
      await selections.remember(frame, scope, selected.directoryPath)
    }
    return selected
  })

  handle('plugin:workspace:list-files', async (event, scope?: string, extensions?: string[], subPath?: string, recursive?: boolean, requestId?: number) => {
    const { sender, senderFrame } = event
    const effectiveScope = getVerifiedScope(sender.id, scope)
    return workspaceService.listFiles(effectiveScope, extensions, subPath, recursive, requestId === undefined ? undefined : files => {
      if (!sender.isDestroyed() && sender.mainFrame === senderFrame && canDeliver(sender, 'plugin:workspace:list-files')) {
        sender.send('plugin:workspace:file-batch', requestId, files)
      }
    })
  })

  handle('plugin:workspace:read-photo-preview', async (event, relativePath: string) => {
    getVerifiedScope(event.sender.id, 'time-album')
    return workspaceService.readPhotoPreview(relativePath)
  })

  handle('plugin:workspace:read-file', async (event, relativePath: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.readFile(effectiveScope, relativePath)
  })

  handle('plugin:workspace:write-file', async (event, relativePath: string, content: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.writeFile(effectiveScope, relativePath, content)
  })

  handle('plugin:workspace:delete-file', async (event, relativePath: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.deleteFile(effectiveScope, relativePath)
  })

  handle('plugin:workspace:trash-file', async (event, relativePath: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.trashFile(effectiveScope, relativePath)
  })

  handle('plugin:workspace:show-in-folder', async (event, relativePath: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.showItemInFolder(effectiveScope, relativePath)
  })

  handle('plugin:workspace:copy-image', async (event, relativePath: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.copyImage(effectiveScope, relativePath)
  })

  handle('plugin:workspace:rename-file', async (event, oldName: string, newName: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.renameFile(effectiveScope, oldName, newName)
  })

  handle('plugin:workspace:create-directory', async (event, relativePath: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.createDirectory(effectiveScope, relativePath)
  })

  handle('plugin:workspace:open-directory', async (event, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.openDirectory(effectiveScope)
  })

  handle('plugin:workspace:reset-directory', async (event, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.resetDirectory(effectiveScope)
  })

  handle(
    'plugin:workspace:save-file-as',
    async (event, content: string, defaultName?: string, extensions?: string[]) => {
      getVerifiedScope(event.sender.id)
      return workspaceService.saveFileAs(content, defaultName, extensions)
    }
  )

  handle('plugin:workspace:select-file-to-open', async (event, extensions?: string[]) => {
    getVerifiedScope(event.sender.id)
    return workspaceService.selectFileToOpen(extensions)
  })

  // 13. 工作区时间轴历史快照 (Local History)
  handle(
    'plugin:workspace:history:save',
    async (event, relativePath: string, content: string, type?: 'auto' | 'milestone', label?: string, scope?: string) => {
      const effectiveScope = getVerifiedScope(event.sender.id, scope)
      return workspaceService.saveSnapshot(effectiveScope, relativePath, content, type, label)
    }
  )

  handle('plugin:workspace:history:list', async (event, relativePath: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.listSnapshots(effectiveScope, relativePath)
  })

  handle('plugin:workspace:history:get', async (event, relativePath: string, snapshotId: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.getSnapshot(effectiveScope, relativePath, snapshotId)
  })

  handle('plugin:workspace:history:delete', async (event, relativePath: string, snapshotId: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.deleteSnapshot(effectiveScope, relativePath, snapshotId)
  })

  // 14. 工作区专业 Git 版本控制 (Git Version Control)
  handle('plugin:workspace:git:status', async (event, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.gitStatus(effectiveScope)
  })

  handle('plugin:workspace:git:init', async (event, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.gitInit(effectiveScope)
  })

  handle('plugin:workspace:git:commit', async (event, message: string, files?: string[], scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.gitCommit(effectiveScope, message, files)
  })

  handle('plugin:workspace:git:log', async (event, relativePath?: string, maxCount?: number, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.gitLog(effectiveScope, relativePath, maxCount)
  })

  handle('plugin:workspace:git:show', async (event, commitHash: string, relativePath: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.gitShowFile(effectiveScope, commitHash, relativePath)
  })

  handle('plugin:workspace:git:checkout', async (event, commitHash: string, relativePath: string, scope?: string) => {
    const effectiveScope = getVerifiedScope(event.sender.id, scope)
    return workspaceService.gitCheckout(effectiveScope, commitHash, relativePath)
  })

  // 15. 屏幕截图受控能力
  handle('plugin:screen:capture', async (event, options?: any) => {
    const pluginId = containerManager.getPluginIdByWebContentsId(event.sender.id)
    if (!pluginId) {
      throw new Error('[Security] 未经授权的调用来源：非沙箱插件容器')
    }
    const { ScreenshotService } = await import('../services/screenshot-service')
    return await ScreenshotService.getInstance().capture(options)
  })

  const checkScreenRecordingPermission = async (senderId: number): Promise<string> => {
    const pluginId = containerManager.getPluginIdByWebContentsId(senderId)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源：非沙箱插件容器')
    const { PluginManager } = await import('../plugins/plugin-manager')
    const plugin = PluginManager.getInstance().getPlugin(pluginId)
    const hasPermission = plugin?.manifest?.permissions?.some(
      (p: any) => p.capability === 'screen.record'
    )
    if (!hasPermission) {
      throw new Error(`[Security] 插件 ${pluginId} 未声明 screen.record 权限，拒绝调用`)
    }
    return pluginId
  }

  handle(
    'plugin:screen-recording:start',
    async (event, options: ScreenRecordingOptions) => {
      const pluginId = await checkScreenRecordingPermission(event.sender.id)
      const sender = event.sender,frame=event.senderFrame!
      const { ScreenRecordingService } = await import('../services/screen-recording-service')
      return ScreenRecordingService.getInstance().start(pluginId, options, (recordingEvent) => {
        if (!sender.isDestroyed() && sender.mainFrame===frame && canDeliver(sender,'plugin:screen-recording:start')) {
          sender.send('plugin:screen-recording:event', recordingEvent)
        }
      })
    }
  )

  handle('plugin:screen-recording:stop', async (event) => {
    const pluginId = await checkScreenRecordingPermission(event.sender.id)
    const { ScreenRecordingService } = await import('../services/screen-recording-service')
    return ScreenRecordingService.getInstance().stop(pluginId)
  })

  handle('plugin:screen-recording:cancel', async (event) => {
    const pluginId = await checkScreenRecordingPermission(event.sender.id)
    const { ScreenRecordingService } = await import('../services/screen-recording-service')
    return ScreenRecordingService.getInstance().cancel(pluginId)
  })

  handle('plugin:screen-recording:status', async (event) => {
    const pluginId = await checkScreenRecordingPermission(event.sender.id)
    const { ScreenRecordingService } = await import('../services/screen-recording-service')
    return ScreenRecordingService.getInstance().getStatus(pluginId)
  })

  handle('plugin:screen-recording:support', async (event) => {
    await checkScreenRecordingPermission(event.sender.id)
    const { ScreenRecordingService } = await import('../services/screen-recording-service')
    return ScreenRecordingService.getInstance().getSupport()
  })

  handle('plugin:screen-recording:open', async (event, localPath: string) => {
    const pluginId = await checkScreenRecordingPermission(event.sender.id)
    const { ScreenRecordingService } = await import('../services/screen-recording-service')
    return ScreenRecordingService.getInstance().openRecording(pluginId, localPath)
  })

  handle('plugin:screen-recording:show-in-folder', async (event, localPath: string) => {
    const pluginId = await checkScreenRecordingPermission(event.sender.id)
    const { ScreenRecordingService } = await import('../services/screen-recording-service')
    return ScreenRecordingService.getInstance().showInFolder(pluginId, localPath)
  })

  const checkRemoteAssistPermission = async (senderId: number, requestedControl = false): Promise<string> => {
    const pluginId = containerManager.getPluginIdByWebContentsId(senderId)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源：非沙箱插件容器')
    const { PluginManager } = await import('../plugins/plugin-manager')
    const plugin = PluginManager.getInstance().getPlugin(pluginId)
    const hasPermission = plugin?.manifest?.permissions?.some(
      (p: any) => (!requestedControl && p.capability === 'remote.desktop.view') || p.capability === 'remote.desktop.control'
    )
    if (!hasPermission || pluginId !== 'remote-assist') {
      throw new Error(`[Security] 插件 ${pluginId} 未声明 remote.desktop 权限，拒绝调用`)
    }
    return pluginId
  }

  const remoteAssistListeners = new Map<Electron.WebContents,Electron.WebFrameMain>()

  const ensureRemoteAssistForwarding = async () => {
    const { RemoteAssistService } = await import('../services/remote-assist/remote-assist-service')
    const service = RemoteAssistService.getInstance()
    service.onEvent((assistEvent) => {
      if (assistEvent.type === 'incoming-request') return
      for (const [wc,frame] of remoteAssistListeners) {
        if (!wc.isDestroyed() && wc.mainFrame===frame && canDeliver(wc,'plugin:remote-assist:get-device-info')) {
          wc.send('plugin:remote-assist:event', assistEvent)
        } else {
          remoteAssistListeners.delete(wc)
        }
      }

    })
  }
  ensureRemoteAssistForwarding().catch(console.error)

  handle('plugin:remote-assist:get-device-info', async (event) => {
    await checkRemoteAssistPermission(event.sender.id)
    remoteAssistListeners.set(event.sender,event.senderFrame!)
    const { RemoteAssistService } = await import('../services/remote-assist/remote-assist-service')
    const service = RemoteAssistService.getInstance()
    return service.getDeviceInfo()
  })

  handle('plugin:remote-assist:open-account', async (event) => {
    await checkRemoteAssistPermission(event.sender.id)
    const { openRemoteAccountWindow } = await import('../container/remote-account-window')
    const { BrowserWindow } = await import('electron')
    authorizePlugin(event,'plugin:remote-assist:open-account')
    await openRemoteAccountWindow(BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow())
  })

  handle('plugin:remote-assist:refresh-safety-code', async (event, refresh = true) => {
    await checkRemoteAssistPermission(event.sender.id)
    const { RemoteAssistService } = await import('../services/remote-assist/remote-assist-service')
    authorizePlugin(event, 'plugin:remote-assist:refresh-safety-code')
    return RemoteAssistService.getInstance().pairingDisplay(refresh === true)
  })

  handle('plugin:remote-assist:request-session', async (event, targetCode: string, permission: any, safetyCode?: string) => {
    const frame=event.senderFrame!
    const requested = normalizePermission(permission)
    await checkRemoteAssistPermission(event.sender.id, requested === 'control')
    if (!isValidDeviceCode(targetCode)) throw new Error('设备代码应为九位数字')
    const { BrowserWindow } = await import('electron')
    const grant = await requestRemoteConsent(BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow(), {
      peer: targetCode, permission: requested, shareDisplay: false
    })
    if (!grant || event.sender.isDestroyed() || event.sender.mainFrame!==frame) throw new Error('已取消连接')
    authorizePlugin(event,'plugin:remote-assist:request-session')
    await checkRemoteAssistPermission(event.sender.id, grant.permission === 'control')
    remoteAssistListeners.set(event.sender,frame)
    const { RemoteAssistService } = await import('../services/remote-assist/remote-assist-service')
    return RemoteAssistService.getInstance().requestSession(targetCode, grant.permission, safetyCode, grant)
  })

  handle('plugin:remote-assist:disconnect', async (event, sessionId: string) => {
    await checkRemoteAssistPermission(event.sender.id)
    const { RemoteAssistService } = await import('../services/remote-assist/remote-assist-service')
    return await RemoteAssistService.getInstance().disconnect('plugin-requested')
  })

  handle('plugin:remote-assist:set-signaling-url', async (event, url: string, clearSavedToken = false) => {
    await checkRemoteAssistPermission(event.sender.id)
    const { RemoteAssistService } = await import('../services/remote-assist/remote-assist-service')
    const { BrowserWindow } = await import('electron')
    const normalized = normalizeSignalingUrl(url)
    const target = new URL(normalized)
    if (!await confirmRemoteAction(BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow(), {
      heading: '更改信令服务器？', subject: target.host, action: '确认更改',
      detail: '此服务器将处理本机的远程协助请求。请确认地址可信。' + (clearSavedToken ? '同时会清除该地址已保存的令牌。' : '')
    })) return false
    authorizePlugin(event,'plugin:remote-assist:set-signaling-url')
    return RemoteAssistService.getInstance().setSignalingUrl(normalized, clearSavedToken)
  })

  handle('plugin:remote-assist:set-preferred-fps', async (event, fps: number) => {
    await checkRemoteAssistPermission(event.sender.id)
    const { RemoteAssistService } = await import('../services/remote-assist/remote-assist-service')
    return RemoteAssistService.getInstance().setPreferredFps(fps)
  })

  // ==========================================
  // 11. 远程协助文件传输与剪贴板同步 (需要 remote.file.transfer / remote.clipboard.sync 权限)
  // ==========================================
  const checkRemoteTransferPermission = async (senderId: number, capability: 'remote.file.transfer' | 'remote.clipboard.sync'): Promise<string> => {
    const pluginId = containerManager.getPluginIdByWebContentsId(senderId)
    if (!pluginId) throw new Error('[Security] 未经授权的调用来源：非沙箱插件容器')
    const { PluginManager } = await import('../plugins/plugin-manager')
    const plugin = PluginManager.getInstance().getPlugin(pluginId)
    const hasPermission = plugin?.manifest?.permissions?.some((p: any) => p.capability === capability)
    if (!hasPermission || pluginId !== 'remote-assist') throw new Error(`[Security] 插件 ${pluginId} 未声明 ${capability} 权限，拒绝调用`)
    return pluginId
  }

  // 传输与剪贴板事件转发到插件页
  const transferListeners = new Map<Electron.WebContents,Electron.WebFrameMain>()
  ;(async () => {
    const { TransferService } = await import('../services/remote-assist/transfer/transfer-service')
    TransferService.getInstance().onEvent((transferEvent) => {
      for (const [wc,frame] of transferListeners) {
        if (!wc.isDestroyed() && wc.mainFrame===frame && canDeliver(wc,'plugin:remote-assist:transfer:get-settings')) wc.send('plugin:remote-assist:event', transferEvent)
        else transferListeners.delete(wc)
      }
    })
  })().catch(console.error)

  handle('plugin:remote-assist:transfer:get-settings', async (event) => {
    await checkRemoteTransferPermission(event.sender.id, 'remote.file.transfer')
    transferListeners.set(event.sender,event.senderFrame!)
    const { TransferService } = await import('../services/remote-assist/transfer/transfer-service')
    return TransferService.getInstance().getSettings()
  })

  handle('plugin:remote-assist:transfer:set-receive-dir', async (event) => {
    await checkRemoteTransferPermission(event.sender.id, 'remote.file.transfer')
    const { TransferService } = await import('../services/remote-assist/transfer/transfer-service')
    const { dialog } = await import('electron')
    const choice = await dialog.showOpenDialog({ title: '选择远控文件接收目录', properties: ['openDirectory', 'createDirectory'] })
    if (choice.canceled || !choice.filePaths[0]) return false
    authorizePlugin(event,'plugin:remote-assist:transfer:set-receive-dir')
    TransferService.getInstance().setReceiveDir(choice.filePaths[0])
    return true
  })

  handle('plugin:remote-assist:transfer:set-policy', async (event, policy: any) => {
    await checkRemoteTransferPermission(event.sender.id, 'remote.clipboard.sync')
    const { TransferService } = await import('../services/remote-assist/transfer/transfer-service')
    TransferService.getInstance().setPolicy(policy)
    return true
  })

  handle('plugin:remote-assist:transfer:choose-and-send', async (event) => {
    await checkRemoteTransferPermission(event.sender.id, 'remote.file.transfer')
    const { RemoteAssistService } = await import('../services/remote-assist/remote-assist-service')
    const assist=RemoteAssistService.getInstance()
    const state=assist.getState()
    if (state.phase !== 'connected' || state.permission !== 'control') throw new Error('[Security] 仅查看会话不允许发送文件或消息')
    const { TransferService } = await import('../services/remote-assist/transfer/transfer-service')
    const transfer = TransferService.getInstance()
    const session = transfer.getSession()
    if (!session) throw new Error('远程文件传输通道未建立')
    const { dialog } = await import('electron')
    const { BrowserWindow } = await import('electron')
    const win = BrowserWindow.fromWebContents(event.sender)
    const result = await dialog.showOpenDialog(win ?? undefined as any, {
      title: '选择要发送的文件或文件夹',
      properties: ['openFile', 'openDirectory', 'multiSelections']
    })
    if (result.canceled || result.filePaths.length === 0) return null
    authorizePlugin(event,'plugin:remote-assist:transfer:choose-and-send')
    const current=assist.getState()
    if (current.sessionId!==state.sessionId || current.phase!=='connected' || current.permission!=='control') throw Error('远程协助会话已更改')
    return transfer.sendPaths(result.filePaths, session)
  })

  handle('plugin:remote-assist:transfer:send-paths', async (event, paths: string[]) => {
    await checkRemoteTransferPermission(event.sender.id, 'remote.file.transfer')
    throw new Error('请使用系统文件选择器选择要发送的文件')
  })

  handle('plugin:remote-assist:transfer:cancel', async (event, transferId: string) => {
    await checkRemoteTransferPermission(event.sender.id, 'remote.file.transfer')
    const { TransferService } = await import('../services/remote-assist/transfer/transfer-service')
    TransferService.getInstance().cancel(transferId)
    return true
  })

  handle('plugin:remote-assist:transfer:open-receive-folder', async (event) => {
    await checkRemoteTransferPermission(event.sender.id, 'remote.file.transfer')
    const { TransferService } = await import('../services/remote-assist/transfer/transfer-service')
    await TransferService.getInstance().openReceiveFolder()
    return true
  })

  handle('plugin:remote-assist:transfer:send-chat', async (event, text: string) => {
    await checkRemoteTransferPermission(event.sender.id, 'remote.file.transfer')
    const { RemoteAssistService } = await import('../services/remote-assist/remote-assist-service')
    const state = RemoteAssistService.getInstance().getState()
    if (state.phase !== 'connected' || state.permission !== 'control') {
      throw new Error('[Security] 仅查看会话不允许发送文件或消息')
    }
    const { TransferService } = await import('../services/remote-assist/transfer/transfer-service')
    TransferService.getInstance().getSession()?.sendChat(text)
    return true
  })

  // ==========================================
  // 12. 知识库受控收录与检索管理能力 (需要 knowledge.base 或 knowledge.base.ingest 权限)
  // ==========================================
  import('../kb/kb-service')
    .then(({ KbService }) => {
      KbService.getInstance().onProgress((kbEvent) => {
        const wc = containerManager.getPluginContents('knowledge-base')
        if (wc && canDeliver(wc, 'plugin:kb:get-status')) {
          wc.send('plugin:kb:progress', kbEvent)
        }
      })
      KbService.getInstance().onConnectorProgress((connectorEvent) => {
        const wc = containerManager.getPluginContents('knowledge-base')
        if (wc && canDeliver(wc, 'plugin:kb:get-status')) {
          wc.send('plugin:kb:connector-progress', connectorEvent)
        }
      })
      KbService.getInstance().onAgentProgress((progress) => {
        const wc = containerManager.getPluginContents('knowledge-base')
        if (wc && canDeliver(wc, 'plugin:kb:agent-list')) wc.send('plugin:kb:agent-progress', progress)
      })
    })
    .catch(console.error)

  handle(
    'plugin:kb:ingest-text',
    async (event, request: { text: string; sourceName?: string; privacy?: 'normal' | 'private' }) => {
      const plugin = authorizePlugin(event, 'plugin:kb:ingest-text')
      const { KbService } = await import('../kb/kb-service')
      const sourceType = plugin.id === 'clipboard-history' ? 'clipboard' : 'file'
      const job = await KbService.getInstance().ingestText({
        text: request.text,
        sourceType,
        sourceName: request.sourceName,
        privacy: request.privacy
      })
      return { jobId: job.id, state: job.state, writtenPath: job.writtenPath }
    }
  )

  handle(
    'plugin:kb:ingest-image',
    async (event, request: { dataUrl: string; sourceName?: string; privacy?: 'normal' | 'private' }) => {
      const plugin = authorizePlugin(event, 'plugin:kb:ingest-image')
      const { KbService } = await import('../kb/kb-service')
      const sourceType =
        plugin.id === 'screen-pin' ? 'screenshot' : plugin.id === 'clipboard-history' ? 'clipboard' : 'file'
      const job = await KbService.getInstance().ingestImageDataUrl({
        dataUrl: request.dataUrl,
        sourceType,
        sourceName: request.sourceName,
        privacy: request.privacy
      })
      return { jobId: job.id, state: job.state, writtenPath: job.writtenPath }
    }
  )

  handle('plugin:kb:ingest-file', async (event, request: { filePath: string; privacy?: 'normal' | 'private' }) => {
    authorizePlugin(event, 'plugin:kb:ingest-file')
    const grantedPath = requireFile(event.sender, request.filePath)
    const { KbService } = await import('../kb/kb-service')
    const job = await KbService.getInstance().ingestFile(grantedPath, request.privacy)
    return { jobId: job.id, state: job.state, writtenPath: job.writtenPath }
  })

  handle('plugin:kb:search', async (_event, request) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().search(request)
  })

  handle('plugin:kb:get-status', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().getStatus()
  })

  handle('plugin:kb:update-config', async (_event, patch) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().updateConfig(patch)
  })

  handle('plugin:kb:select-directory', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().selectDirectory()
  })

  handle('plugin:kb:open-existing-directory', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().openExistingDirectory()
  })

  handle('plugin:kb:list-jobs', async (_event, limit?: number, source?: 'agent' | 'confluence' | 'jira') => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().listJobs(limit, source)
  })

  handle('plugin:kb:list-pending-entries', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().listPendingEntries()
  })

  handle('plugin:kb:reprocess-entry', async (_event, relativePath: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().reprocessEntry(relativePath)
  })

  handle('plugin:kb:undo-job', async (_event, jobId: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().undoJob(jobId)
  })

  handle('plugin:kb:open-entry', async (_event, relativePath: string, heading?: string) => {
    const { KbService } = await import('../kb/kb-service')
    await KbService.getInstance().openEntry(relativePath, heading)
  })

  handle('plugin:kb:capture-clipboard', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().captureClipboardIngestResults()
  })

  handle('plugin:kb:capture-screenshot', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().captureScreenshotIngestResult()
  })

  handle('plugin:kb:rebuild-index', async () => {
    const { KbService } = await import('../kb/kb-service')
    await KbService.getInstance().rebuildIndex()
  })

  handle('plugin:kb:pause-index', async () => {
    const { KbService } = await import('../kb/kb-service')
    await KbService.getInstance().pauseIndex()
  })

  handle('plugin:kb:resume-index', async () => {
    const { KbService } = await import('../kb/kb-service')
    await KbService.getInstance().resumeIndex()
  })

  handle('plugin:kb:download-model', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().downloadModel()
  })

  handle('plugin:kb:cancel-model-download', async () => {
    const { KbService } = await import('../kb/kb-service')
    KbService.getInstance().cancelModelDownload()
  })

  handle(
    'plugin:kb:import-model',
    async (event, options?: { mode?: 'zip' | 'directory'; path?: string }) => {
      const grantedPath = options?.path ? requireFile(event.sender, options.path) : undefined
      const { KbService } = await import('../kb/kb-service')
      return KbService.getInstance().importModel({
        mode: options?.mode,
        path: grantedPath
      })
    }
  )

  handle('plugin:kb:ask', async (_event, request) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().ask(request)
  })

  handle('plugin:kb:cancel-ask', async (_event, requestId: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().cancelAsk(requestId)
  })

  handle('plugin:kb:summarize-search', async (_event, request) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().summarizeSearch(request)
  })

  handle('plugin:kb:list-chats', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().listChats()
  })

  handle('plugin:kb:get-chat', async (_event, sessionId: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().getChat(sessionId)
  })

  handle('plugin:kb:rename-chat', async (_event, sessionId: string, title: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().renameChat(sessionId, title)
  })

  handle('plugin:kb:delete-chat', async (_event, sessionId: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().deleteChat(sessionId)
  })

  handle('plugin:kb:promote-summary-chat', async (_event, input) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().promoteSummaryToChat(input)
  })

  handle('plugin:kb:mark-superseded', async (_event, oldPath: string, newPath: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().markSuperseded(oldPath, newPath)
  })

  handle('plugin:kb:timeline', async (_event, request) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().getTimeline(request)
  })

  handle('plugin:kb:topic-evolution', async (_event, relativePath: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().getTopicEvolution(relativePath)
  })

  handle('plugin:kb:list-source-statuses', async (_event, force?: boolean) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().listSourceStatuses(force === true)
  })

  handle('plugin:kb:sync-source', async (_event, relativePath: string, options) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().syncSourceEntry(relativePath, options)
  })

  handle('plugin:kb:sync-sources-batch', async (_event, relativePaths: string[], options) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().syncSourceEntriesBatch(relativePaths, options)
  })

  handle('plugin:kb:open-source-file', async (_event, relativePath: string) => {
    const { KbService } = await import('../kb/kb-service')
    await KbService.getInstance().openSourceFile(relativePath)
  })

  handle('plugin:kb:reveal-source-file', async (_event, relativePath: string) => {
    const { KbService } = await import('../kb/kb-service')
    await KbService.getInstance().revealSourceFile(relativePath)
  })

  handle('plugin:kb:preview-source-remap', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().previewSourceRemapFromDialog()
  })

  handle('plugin:kb:apply-source-remap', async (_event, mappings) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().applySourceRemap(mappings)
  })

  handle('plugin:kb:select-directory-ingest', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().selectDirectoryForIngest()
  })

  handle('plugin:kb:scan-directory-ingest', async (_event, dirPath: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().scanDirectoryForIngest(dirPath)
  })

  handle('plugin:kb:ingest-directory-batch', async (_event, request) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().ingestDirectoryBatch(request)
  })

  handle('plugin:kb:get-taxonomy', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().getTaxonomy()
  })

  handle('plugin:kb:rename-category', async (_event, request) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().renameCategory(request)
  })

  handle('plugin:kb:rename-tag', async (_event, request) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().renameTag(request)
  })

  const sessions = async () => (await import('../kb/kb-service')).KbService.getInstance().getAgentClient()
  handle('plugin:kb:agent-list', async () => (await sessions()).request('list'))
  handle('plugin:kb:agent-scan', async () => (await sessions()).request('scan'))
  handle('plugin:kb:agent-settings', async (_, input) => (await sessions()).request('settings', input))
  handle('plugin:kb:agent-parse', async (_, refs, mode, modelToken) => (await sessions()).request('parse', refs, mode, modelToken))
  handle('plugin:kb:agent-review', async (_, ref) => (await sessions()).request('review', ref))
  handle('plugin:kb:agent-undo', async (_, ref) => (await sessions()).request('undo', ref))
  handle('plugin:kb:agent-publish', async (_, items, privacy) => (await sessions()).request('publish', items, privacy))
  handle('plugin:kb:agent-ignore', async (_, refs, mode) => (await sessions()).request('ignore', refs, mode))
  handle('plugin:kb:agent-cancel', async () => (await sessions()).request('cancel'))
  handle('plugin:kb:agent-choose-root', async (_, kind, mode) => {
    const client = await sessions()
    if (mode === 'reset') return client.request('root', kind, null)
    const result = await dialog.showOpenDialog(mode === 'file'
      ? { title: '选择 ChatGPT 会话导出包', properties: ['openFile'], filters: [{name: 'ChatGPT 导出', extensions: ['zip', 'json']}] }
      : { title: '选择 ' + kind + ' 会话数据目录', properties: ['openDirectory'] })
    if (client !== await sessions()) throw Error('知识库已切换，请重新选择来源')
    return result.canceled || !result.filePaths[0] ? client.request('list') :
      client.request('root', kind, result.filePaths[0])
  })

  handle('plugin:kb:connector-list', async () => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().listConnectors()
  })

  handle('plugin:kb:connector-save', async (_event, input) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().saveConnector(input)
  })

  handle('plugin:kb:connector-delete', async (_event, id: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().deleteConnector(id)
  })

  handle('plugin:kb:connector-test', async (_event, input) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().testConnector(input)
  })

  handle('plugin:kb:connector-remote-spaces', async (_event, ref) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().listConnectorRemoteSpaces(ref)
  })

  handle('plugin:kb:connector-remote-projects', async (_event, ref) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().listConnectorRemoteProjects(ref)
  })

  handle('plugin:kb:connector-import-preview', async (_event, connectorId: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().getConnectorPreview(connectorId)
  })

  handle('plugin:kb:connector-import-selected', async (_event, connectorId: string, externalIds: string[]) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().importConnectorSelected(connectorId, externalIds)
  })

  handle('plugin:kb:connector-import-url', async (_event, connectorId: string, urlOrKey: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().importConnectorUrl(connectorId, urlOrKey)
  })

  handle('plugin:kb:connector-sync', async (_event, id: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().syncConnectorNow(id)
  })

  handle('plugin:kb:connector-sync-entry', async (_event, relativePath: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().syncSourceEntry(relativePath)
  })

  handle('plugin:kb:connector-cancel', async (_event, id: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().cancelConnectorSync(id)
  })

  handle('plugin:kb:connector-status', async (_event, id?: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().getConnectorStatuses(id)
  })

  handle('plugin:kb:connector-full-reconcile', async (_event, id: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().fullReconcileConnector(id)
  })

  handle('plugin:kb:connector-plan', async (_event, connectorId: string) => {
    const { KbService } = await import('../kb/kb-service')
    return KbService.getInstance().planConnectorSync(connectorId)
  })

  handle(
    'plugin:kb:connector-execute-plan',
    async (_event, connectorId: string, externalIds: string[], missingIds: string[]) => {
      const { KbService } = await import('../kb/kb-service')
      return KbService.getInstance().executeConnectorPlan(connectorId, externalIds, missingIds)
    }
  )

  registerDiskCleanerIpc()
  registerAssistantIpc()
}
