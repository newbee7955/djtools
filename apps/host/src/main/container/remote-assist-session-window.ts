/**
 * 远程协助可信会话窗口管理器 (Remote Assist Session Window)
 * 运行在独立的 'persist:remote-assist' 分区沙箱中，严格隔离宿主主进程与普通插件环境
 */

import { app, BrowserWindow, dialog, screen, ipcMain, type IpcMainEvent } from 'electron'
import fs from 'node:fs'
import { resolveDisplayGrant } from '../services/remote-assist/display-grant.ts'
import path from 'node:path'
import type { RemoteAssistRole, RemoteAssistPermission, RemoteAssistSignalEnvelope } from '../services/remote-assist/remote-assist-contract.ts'
import { isValidDeviceCode, normalizePermission } from '../services/remote-assist/remote-assist-contract.ts'
import type { RemoteAssistService } from '../services/remote-assist/remote-assist-service.ts'
import { DisplayMediaController } from '../services/remote-assist/display-media-controller.ts'
import { TransferService } from '../services/remote-assist/transfer/transfer-service.ts'
import type { TransferSession, FrameTransport, TransferPolicy } from '../services/remote-assist/transfer/transfer-session.ts'
import { DxgiCapturerHelper } from '../services/remote-assist/dxgi-capturer-helper.ts'
import { lowLatencyPlayout } from '../services/remote-assist/playout-mode.ts'
export interface SessionWindowOptions {
  role: RemoteAssistRole
  sessionId: string
  permission: RemoteAssistPermission
  peerDeviceCode: string
  safetyCode?: string
  iceServers?: any[]
  approvedDisplayId?: string
  transferPolicy?: TransferPolicy
  outgoingTransferPolicy?: TransferPolicy
  service: RemoteAssistService
  onDestroy?: (window:RemoteAssistSessionWindow) => void
}

/**
 * 把 TransferSession 的帧桥接到会话窗口渲染进程的 `doujiao-data` DataChannel。
 * 帧的实际发送/接收由渲染进程完成（见窗口脚本的 wireDataChannel），
 * 主进程只负责中转并维护通道就绪状态与背压水位。
 */
class RendererFrameTransport implements FrameTransport {
  private open = false
  private buffered = 0
  private inFlight = 0
  private mtu = 16384
  private interactiveUntil = 0
  private listeners = new Set<() => void>()
  maxMessageSize(): number { return this.mtu }
  isInteracting(): boolean { return Date.now() < this.interactiveUntil }
  markInteraction(): void { this.interactiveUntil = Date.now() + 250 }
  onBufferChange(cb:()=>void):()=>void { this.listeners.add(cb); return () => this.listeners.delete(cb) }
  private changed(): void { for (const cb of [...this.listeners]) cb() }
  private frameCallbacks: Array<(bytes: Uint8Array) => void> = []
  constructor(private readonly getWindow: () => BrowserWindow | null) {}
  send(bytes: Uint8Array): void {
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    if (!this.open || bytes.length > this.mtu) throw new Error('传输通道不可用或消息超过协商尺寸')
    this.inFlight += bytes.length
    win.webContents.send('remote-assist:transfer:outgoing-chunk', Buffer.from(bytes))
  }
  bufferedAmount(): number { return this.buffered + this.inFlight }
  isOpen(): boolean { return this.open }
  onFrame(cb: (bytes: Uint8Array) => void): void { this.frameCallbacks.push(cb) }
  notifyReady(maxSize:number): void {
    this.open = true
    this.mtu = Number.isSafeInteger(maxSize) && maxSize > 0 ? Math.min(maxSize,524288) : 16384
  }
  notifyClosed(): void { this.open = false; this.buffered = this.inFlight = 0; this.changed() }
  updateBuffered(n:number,accepted:number): void {
    this.buffered = Number.isFinite(n) ? Math.max(n,0) : 0
    this.inFlight = Math.max(0,this.inFlight - (Number.isFinite(accepted) ? accepted : 0))
    this.changed()
  }
  dispatch(bytes: Uint8Array): void { for (const cb of this.frameCallbacks) cb(bytes) }
  /**
   * 丢弃所有已注册的帧回调。重复 `ready` 时为防止旧（已 dispose 但回调未摘除）的
   * TransferSession 与新会话同时收到入站帧，必须在 attach 新会话前清空回调表。
   * 注意：不改变 FrameTransport 导出接口（onFrame 仍返回 void）。
   */
  resetFrameCallbacks(): void { this.frameCallbacks = [] }
}

export class RemoteAssistSessionWindow {
  private static displayMediaController: DisplayMediaController | null = null
  private window: BrowserWindow | null = null
  private options: SessionWindowOptions
  private isDestroyed = false
  private isDomReady = false
  private pendingSignals: any[] = []
  private unsubWebRtc: (() => void) | null = null
  private unsubKeyboard?: () => void
  private cleanupDisplay?: () => void
  private stopWatchingScreens?: () => void
  private dxgiStarting: Promise<void> | null = null
  private frameInFlight = false
  private ipcOnBindings: Array<{ channel: string; handler: (event: IpcMainEvent, ...args: any[]) => void }> = []
  private transferTransport: RendererFrameTransport | null = null
  private transferSession: TransferSession | null = null
  private transferAttachedSessionId: string | null = null
  private unsubTransfer: (() => void) | null = null
  private dxgiCapturer: DxgiCapturerHelper | null = null

  constructor(options: SessionWindowOptions) {
    this.options = options
    if (!RemoteAssistSessionWindow.displayMediaController) {
      RemoteAssistSessionWindow.displayMediaController = new DisplayMediaController('persist:remote-assist')
    }
    this.createWindow()
    this.setupIpc()
  }

  private resolvePreloadPath(): string {
    const candidates = [
      path.join(__dirname, '../preload/remoteAssistSession.cjs'),
      path.join(__dirname, '../../preload/remoteAssistSession.cjs'),
      path.resolve(__dirname, '../../../../out/preload/remoteAssistSession.cjs')
    ]
    for (const c of candidates) {
      try {
        if (require('fs').existsSync(c)) return c
      } catch {}
    }
    return candidates[0]
  }

  private createWindow(): void {
    const isController = this.options.role === 'controller'

    this.window = new BrowserWindow({
      width: isController ? 1280 : 400,
      height: isController ? 768 : 300,
      show: isController,
      title: `豆角远程协助 - ${isController ? '控制远程设备' : '受控会话'}`,
      backgroundColor: '#1e1e1e',
      autoHideMenuBar: true,
      webPreferences: {
        partition: 'persist:remote-assist',
        preload: this.resolvePreloadPath(),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    })

    this.window.webContents.once('dom-ready', () => {
      this.isDomReady = true
      this.flushPendingSignals()
    })

    const contents = this.window.webContents
    const id = isController ? undefined : this.options.approvedDisplayId
    this.cleanupDisplay = RemoteAssistSessionWindow.displayMediaController!.register(contents,id)
    const grant = this.displayGrant()
    if (!isController) {
      this.options.service.setInputDisplay(grant?.point ?? null)
      const revoked = (_event: unknown, display:Electron.Display) => {
        if (!this.ownsSession() || this.isDestroyed || String(display.id) !== id) return
        this.cleanupDisplay?.()
        this.options.service.setInputDisplay(null)
        void this.dxgiCapturer?.stop()
        void this.options.service.disconnect('approved-display-changed')
      }
      screen.on('display-removed',revoked)
      screen.on('display-metrics-changed',revoked)
      this.stopWatchingScreens = () => {
        screen.removeListener('display-removed',revoked)
        screen.removeListener('display-metrics-changed',revoked)
      }
    }
    contents.setWindowOpenHandler(() => ({action:'deny'}))
    contents.on('will-frame-navigate', event => event.preventDefault())
    const page = 'remote-assist/index.html'
    const loaded = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
      ? this.window.loadURL(new URL(page,process.env.ELECTRON_RENDERER_URL).href)
      : this.window.loadFile(path.join(__dirname,'../renderer',page))
    void loaded.catch(() => { if (!this.isDestroyed && this.ownsSession()) void this.options.service.disconnect('session-ui-failed') })

    this.window.on('closed', () => {
      if (this.isDestroyed) return
      this.window = null
      this.destroy()
      if (this.ownsSession()) void this.options.service.disconnect('window-closed')
    })
  }

  private flushPendingSignals(): void {
    if (!this.window || this.window.isDestroyed() || !this.isDomReady) return
    while (this.pendingSignals.length > 0) {
      const sig = this.pendingSignals.shift()
      this.window.webContents.send('remote-assist:session:signal', sig)
    }
  }

  private displayGrant() {
    if (this.options.role !== 'controlled') return null
    return resolveDisplayGrant(this.options.approvedDisplayId,screen.getAllDisplays(),p=>screen.dipToScreenPoint(p))
  }

  private ownsSession():boolean { return this.options.service.getState().sessionId === this.options.sessionId }

  private isFromThisWindow(event: {sender:Electron.WebContents; senderFrame:Electron.WebFrameMain | null}): boolean {
    return Boolean(!this.isDestroyed && this.ownsSession() && this.window && !this.window.isDestroyed() && event.sender === this.window.webContents &&
      event.senderFrame && event.senderFrame === this.window.webContents.mainFrame)
  }

  private setupIpc(): void {
    // 仅查看（view-only）会话：禁止主动发送文件与聊天，并把闸门下发给 TransferService
    const canSend = this.options.permission === 'control'
    if (canSend && this.options.role === 'controlled') {
      this.unsubKeyboard = this.options.service.onKeyboardFocus?.(this.options.sessionId, (seq, editable) => {
        const grant = this.displayGrant()
        if (!grant || !this.window || this.window.isDestroyed() || this.isDestroyed) return
        this.window.webContents.send('remote-assist:session:input', {
          kind:'control', action:'keyboard-focus', displayId:grant.displayId, seq, editable
        })
      })
    }
    // 监听服务层从远端接收到的 WebRTC 信令，转发给会话窗口渲染进程
    this.unsubWebRtc = this.options.service.onWebRtcSignal((envelope: RemoteAssistSignalEnvelope) => {
      const sig = {
        type: envelope.type,
        from: envelope.from,
        ...(envelope.payload || {})
      }
      this.sendSignal(sig)
    })

    // 绑定按窗口隔离的 IPC：仅接受来自本会话窗口 webContents 的消息，
    // 并在销毁时用 removeListener 精确解绑，避免多窗口互相覆盖监听器
    const bind = (channel: string, handler: (event: IpcMainEvent, ...args: any[]) => void) => {
      const wrapped = (event: IpcMainEvent, ...args: any[]) => {
        if (!this.isFromThisWindow(event)) return
        handler(event, ...args)
      }
      ipcMain.on(channel, wrapped)
      this.ipcOnBindings.push({ channel, handler: wrapped })
    }

    bind('remote-assist:session:signal', (_event, sig: any) => {
      if (sig && ['offer','answer','ice-candidate'].includes(sig.type)) {
        this.options.service.sendWebRtcSignal(sig.type, sig)
      }
    })

    bind('remote-assist:session:input', (_event, inputEvent: any) => {
      try {
        if (!this.displayGrant()) return
        this.transferTransport?.markInteraction()
        this.options.service.handleRemoteInput({
          ...inputEvent,
          sessionId: this.options.sessionId
        })
      } catch (err) {
        console.warn('[RemoteAssistSessionWindow] 忽略无效远程输入:', err)
      }
    })

    bind('remote-assist:session:hide-cursor', (_event, hidden: boolean) => {
      if (this.options.role === 'controlled' && canSend) this.options.service.setRemoteCursorHidden(Boolean(hidden))
    })

    bind('remote-assist:session:release-input', (_event, seq:number) => {
      if (this.options.role === 'controlled' && canSend) this.options.service.releaseRemoteInput(seq)
    })
    bind('remote-assist:session:disconnect', (_event, reason?: string) => {
      this.options.service.disconnect(reason || 'window-closed')
    })

    bind('remote-assist:session:connected', () => {
      this.options.service.setConnected()
    })

    bind('remote-assist:session:stats', (_event, stats: any) => {
      this.options.service.updateConnectionStats(stats)
    })

    bind('remote-assist:session:set-preferred-fps', (_event, fps: number) => {
      this.options.service.setPreferredFps(fps)
    })

    // 传输/聊天：把会话窗口的 `doujiao-data` DataChannel 桥接到 TransferService
    const transport = new RendererFrameTransport(() => this.window)
    this.transferTransport = transport

    bind('remote-assist:transfer:ready', (_event, maxSize:number) => {
      transport.notifyReady(maxSize)
      // 重复 `ready` 幂等：同一会话已 attach 则直接复用，避免在同一个 transport 上
      // 叠加出多个 TransferSession（旧会话虽已 dispose，但其 onFrame 回调仍在表内，
      // 会导致入站帧被重复派发到已处置会话）。仅当会话标识变化时才重新 attach。
      if (this.transferSession && this.transferAttachedSessionId === this.options.sessionId) return
      // attach 新会话前清空旧回调，确保只有最新会话接收入站帧
      transport.resetFrameCallbacks()
      this.transferSession = TransferService.getInstance().attach(transport, this.options.sessionId,
        this.options.transferPolicy, this.options.outgoingTransferPolicy)
      TransferService.getInstance().setOutgoingAllowed(canSend)
      this.transferAttachedSessionId = this.options.sessionId
    })
    bind('remote-assist:transfer:closed', () => {
      transport.notifyClosed()
      if (this.transferSession && TransferService.getInstance().getSession() === this.transferSession) {
        this.options.transferPolicy = this.transferSession.getPolicy()
        TransferService.getInstance().detach()
      }
      this.transferSession = null
      this.transferAttachedSessionId = null
      transport.resetFrameCallbacks()
    })
    bind('remote-assist:transfer:incoming-chunk', (_event, bytes: Uint8Array) => transport.dispatch(new Uint8Array(bytes)))
    bind('remote-assist:transfer:backpressure', (_event, n:number, accepted:number) => transport.updateBuffered(n,accepted))
    bind('remote-assist:transfer:interaction', () => transport.markInteraction())
    bind('remote-assist:transfer:chat-from-window', (_event, text: string) => {
      if (!canSend) {
        console.warn('[RemoteAssistSessionWindow] 仅查看会话禁止发送聊天消息')
        return
      }
      this.transferSession?.sendChat(text)
    })
    bind('remote-assist:transfer:request-send', () => {
      if (!canSend) {
        console.warn('[RemoteAssistSessionWindow] 仅查看会话禁止发送文件')
        return
      }
      void this.pickAndSendFiles()
    })
    // 打开接收文件夹：会话窗口不是插件容器，plugin: 前缀的通道会被拒绝，
    // 因此改用会话作用域通道（bind 已带 isFromThisWindow 发送方校验）
    bind('remote-assist:transfer:open-receive-folder', () => {
      void TransferService.getInstance().openReceiveFolder().catch((err) => {
        console.warn('[RemoteAssistSessionWindow] 打开接收文件夹失败:', err)
      })
    })

    this.unsubTransfer = TransferService.getInstance().onEvent((event) => {
      const win = this.window
      if (!win || win.isDestroyed()) return
      if (event.type === 'transfer-state') win.webContents.send('remote-assist:transfer:state', event.state)
      else if (event.type === 'transfer-chat') win.webContents.send('remote-assist:transfer:chat', event.text)
      else if (event.type === 'clipboard-applied') win.webContents.send('remote-assist:transfer:clipboard-applied', event.kind)
    })

    const ipc = this.window!.webContents.ipc
    ipc.handle('remote-assist:session:get-info', event => {
      if (!this.isFromThisWindow(event)) return null
      const policy = this.options.transferPolicy?.clipboard
      const outgoing = this.options.outgoingTransferPolicy?.clipboard
      return {
        sessionId:this.options.sessionId, isController:this.options.role==='controller',
        permission:normalizePermission(this.options.permission),
        peerDeviceCode:isValidDeviceCode(this.options.peerDeviceCode) ? this.options.peerDeviceCode : '未知设备',
        displayId:this.displayGrant()?.displayId,
        clipboardEnabled:[policy,outgoing].some(p => p?.text || p?.image || p?.file),
        canSendFiles:canSend && this.options.outgoingTransferPolicy?.receiveFiles === true,
        iceMode:['relay-only','direct-only'].includes(process.env.DOUJIAO_REMOTE_ICE_MODE || '') ? process.env.DOUJIAO_REMOTE_ICE_MODE : 'auto',
        preferredFps: this.options.service.getPreferredFps(),
         playoutMode: lowLatencyPlayout(app.commandLine.getSwitchValue('force-fieldtrials')) ? 'low-delay' : 'adaptive',
        iceServers:this.options.iceServers?.length ? this.options.iceServers : [
          {urls:'stun:stun.miwifi.com:3478'}, {urls:'stun:stun.chat.bilibili.com:3478'}, {urls:'stun:stun.cloudflare.com:3478'}
        ]
      }
    })
    ipc.handle('remote-assist:session:arm-display',event => {
      return this.isFromThisWindow(event) && !!this.displayGrant() &&
        RemoteAssistSessionWindow.displayMediaController!.arm(event.sender)
    })
    ipc.handle('remote-assist:session:dxgi-frame',async (event,profile) => {
      const grant = this.displayGrant()
      if (!this.isFromThisWindow(event) || !grant || process.platform !== 'win32' || this.frameInFlight) return null
      this.frameInFlight=true
      try {
        if (!this.dxgiCapturer) {
          this.dxgiCapturer = new DxgiCapturerHelper()
          this.dxgiStarting = this.dxgiCapturer.start(grant.point)
        }
        await this.dxgiStarting
        return await this.dxgiCapturer!.readFrame(profile)
      } catch { await this.dxgiCapturer?.stop(); return null }
      finally { this.frameInFlight=false }
    })
    bind('remote-assist:session:stop-dxgi',()=>{void this.dxgiCapturer?.stop()})
  }

  /**
   * 弹出系统文件选择框并把选中的路径交给 TransferService 发送。
   * 选好后同时回传渲染进程用于 UI 反馈（preload 的 onPickResult）。
   */
  private async pickAndSendFiles(): Promise<void> {
    const win = this.window
    const session = this.transferSession
    try {
      if (!win || win.isDestroyed() || !this.transferTransport?.isOpen() || !session) throw new Error('传输通道未建立（等待连接），暂时无法发送')
      if (this.options.outgoingTransferPolicy?.receiveFiles !== true) throw new Error('本次会话未授权发送文件')
      const options: Electron.OpenDialogOptions = {
        title: '选择要发送的文件',
        properties: ['openFile', 'multiSelections']
      }
      const result = await dialog.showOpenDialog(win, options)
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) return
      if (win.isDestroyed() || this.window !== win || this.transferSession !== session) return
      await TransferService.getInstance().sendPaths(result.filePaths, session)
      if (!win.isDestroyed()) win.webContents.send('host:transfer:pick-files', result.filePaths)
    } catch (err) {
      console.warn('[RemoteAssistSessionWindow] 选择/发送文件失败:', err)
      // 把失败原因回传会话窗口，让 UI 有可见反馈（而非仅 console.warn 后"点了没反应"）
      const message = String(err && (err as any).message ? (err as any).message : err)
      if (win && !win.isDestroyed()) {
        win.webContents.send('remote-assist:transfer:error', message)
      }
    }
  }

  public sendSignal(envelope: any): void {
    if (!this.window || this.window.isDestroyed()) return
    if (!this.isDomReady) {
      this.pendingSignals.push(envelope)
      return
    }
    this.window.webContents.send('remote-assist:session:signal', envelope)
  }

  public destroy(): void {
    if (this.isDestroyed) return
    this.isDestroyed = true

    this.options.onDestroy?.(this)
    this.unsubKeyboard?.()
    this.unsubKeyboard = undefined

    if (this.unsubWebRtc) {
      this.unsubWebRtc()
      this.unsubWebRtc = null
    }

    for (const { channel, handler } of this.ipcOnBindings) {
      ipcMain.removeListener(channel, handler)
    }
    this.ipcOnBindings = []

    if (this.unsubTransfer) {
      this.unsubTransfer()
      this.unsubTransfer = null
    }
    if (this.transferSession) {
      const transfers=TransferService.getInstance()
      if (transfers.getSession()===this.transferSession) transfers.detach()
      this.transferSession = null
      this.transferAttachedSessionId = null
    }
    this.transferTransport = null

    this.cleanupDisplay?.()
    this.stopWatchingScreens?.()
    if (this.options.role === 'controlled' && this.ownsSession()) this.options.service.setInputDisplay(null)
    void this.dxgiCapturer?.stop()

    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy()
      this.window = null
    }

  }
}
