/**
 * 传输门面：持有设置与策略、绑定/解绑会话、向 IPC 与会话窗口暴露统一入口
 */

import path from 'node:path'
import { transferPolicy } from '../session-grant.ts'
import { ensureDir } from './transfer-fs.ts'
import { ClipboardBridge } from './clipboard-bridge.ts'
import { TransferSession, type FrameTransport, type TransferPolicy, type TransferState } from './transfer-session.ts'

export interface TransferSettings {
  receiveDir: string
  policy: TransferPolicy
}

export type TransferEvent =
  | { type: 'transfer-state'; state: TransferState }
  | { type: 'transfer-chat'; text: string }
  | { type: 'clipboard-applied'; kind: 'text' | 'image' | 'files' }

export interface TransferServiceOptions {
  receiveDir?: string
  stagingRoot?: string
  clipboard?: ClipboardBridge
}

function resolveDownloadsDir(): string {
  try {
    const electron = require('electron')
    const app = electron?.app
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('downloads'), '豆角远程传输')
    }
  } catch {}
  return path.join(process.cwd(), 'doujiao-transfer')
}

function resolveStagingRoot(): string {
  try {
    const electron = require('electron')
    const app = electron?.app
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), 'remote-transfer')
    }
  } catch {}
  return path.join(process.cwd(), '.doujiao-transfer-staging')
}

export class TransferService {
  private receiveDir: string
  private stagingRoot: string
  private policy = transferPolicy()
  private incomingGrant = transferPolicy()
  private outgoingGrant = transferPolicy()
  private sessionId = ''
  private clipboard: ClipboardBridge
  private session: TransferSession | null = null
  private listeners = new Set<(e: TransferEvent) => void>()
  /** 仅查看会话下禁止主动发送；未 attach 时先记住，attach 时下发给会话 */
  private outgoingAllowed = true

  private static instance: TransferService | null = null

  public static getInstance(): TransferService {
    if (!TransferService.instance) {
      TransferService.instance = new TransferService()
    }
    return TransferService.instance
  }

  constructor(options: TransferServiceOptions = {}) {
    this.receiveDir = options.receiveDir ?? resolveDownloadsDir()
    this.stagingRoot = options.stagingRoot ?? resolveStagingRoot()
    this.clipboard = options.clipboard ?? new ClipboardBridge()
  }

  public getSettings(): TransferSettings {
    return { receiveDir: this.receiveDir, policy: { receiveFiles: this.policy.receiveFiles, clipboard: { ...this.policy.clipboard } } }
  }

  public setReceiveDir(dir: string): void {
    this.receiveDir = dir
  }

  public getPolicy(): TransferPolicy {
    return { receiveFiles: this.policy.receiveFiles, clipboard: { ...this.policy.clipboard } }
  }

  public setPolicy(policy: TransferPolicy): void {
    this.policy = transferPolicy(policy, this.incomingGrant)
    this.session?.setPolicy(this.policy)
    this.session?.broadcastPolicy()
  }

  public onEvent(cb: (e: TransferEvent) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  public setOutgoingAllowed(allowed: boolean): void {
    this.outgoingAllowed = Boolean(allowed)
    this.session?.setOutgoingAllowed(this.outgoingAllowed)
  }

  public isOutgoingAllowed(): boolean {
    return this.session ? this.session.isOutgoingAllowed() : this.outgoingAllowed
  }

  public attach(transport: FrameTransport, sessionId: string, approvedIncoming?: TransferPolicy, approvedOutgoing?: TransferPolicy): TransferSession {
    const reconnect = this.sessionId === sessionId
    this.detach()
    this.sessionId = sessionId
    this.incomingGrant = transferPolicy(approvedIncoming)
    this.outgoingGrant = transferPolicy(approvedOutgoing)
    this.policy = reconnect ? transferPolicy(this.policy, this.incomingGrant) : transferPolicy(this.incomingGrant)
    const session = new TransferSession({
      transport,
      receiveDir: this.receiveDir,
      stagingDir: this.stagingRoot,
      clipboard: this.clipboard
    })
    session.setOutgoingPolicy(this.outgoingGrant)
    session.setPolicy(this.policy)
    // 重新 attach 时继承当前外发闸门（仅查看会话必须保持禁止发送）
    session.setOutgoingAllowed(this.outgoingAllowed)
    session.broadcastPolicy()
    session.onState((state) => this.emit({ type: 'transfer-state', state }))
    session.onChat((text) => this.emit({ type: 'transfer-chat', text }))
    session.onClipboardText(async (text) => {
      if (this.session !== session || !this.policy.clipboard.text) return
      if (await this.clipboard.writeText(text) && this.session === session) this.emit({ type: 'clipboard-applied', kind: 'text' })
    })
    session.onClipboardFiles(async (paths) => {
      if (this.session !== session || !this.policy.clipboard.file) return
      if (await this.clipboard.writeFiles(paths) && this.session === session) this.emit({ type: 'clipboard-applied', kind: 'files' })
    })
    session.onClipboardImage(async (png) => {
      if (this.session !== session || !this.policy.clipboard.image) return
      if (await this.clipboard.writeImage(png) && this.session === session) this.emit({ type: 'clipboard-applied', kind: 'image' })
    })
    this.session = session
    if (Object.values(this.outgoingGrant.clipboard).some(Boolean)) this.startClipboardWatcher(session)
    return session
  }

  public detach(): void {
    this.clipboard.stop()
    if (this.session) {
      this.session.dispose()
      this.session = null
    }
  }

  public getSession(): TransferSession | null {
    return this.session
  }

  public async sendPaths(paths: string[], expected = this.session): Promise<string> {
    if (!expected || this.session !== expected) throw new Error('远程文件传输会话已更改')
    if (!this.session) throw new Error('传输通道未建立（等待连接），暂时无法发送')
    // 收件目录是入站关注点，由真正需要它的接收路径按需创建，这里不再预建
    return expected.enqueueSend(paths)
  }

  public cancel(transferId: string): void {
    this.session?.cancel(transferId)
  }

  public async openReceiveFolder(): Promise<void> {
    await ensureDir(this.receiveDir)
    try {
      const electron = require('electron')
      await electron?.shell?.openPath?.(this.receiveDir)
    } catch {}
  }

  private startClipboardWatcher(session: TransferSession): void {
    this.clipboard.start((snap) => {
      // 轮询回调运行在 setInterval 内：任何异常都必须就地吞掉，绝不能逃逸成未捕获异常
      try {
        const policy = this.outgoingGrant
        if (snap.kind === 'text' && policy.clipboard.text && snap.text) {
          session.sendClipboardText(snap.text)
        } else if (snap.kind === 'image' && policy.clipboard.image && snap.png) {
          void session.sendClipboardImage(snap.png).catch((err) => {
            console.warn('[remote-assist] clipboard image send failed', err)
          })
        } else if (snap.kind === 'files' && policy.clipboard.file && snap.files) {
          void session.sendClipboardFiles(snap.files).catch((err) => {
            console.warn('[remote-assist] clipboard file send failed', err)
          })
        }
      } catch (err) {
        console.warn('[remote-assist] clipboard watcher failed', err)
      }
    }, this.outgoingGrant.clipboard)
  }

  private emit(event: TransferEvent): void {
    for (const cb of this.listeners) {
      try {
        cb(event)
      } catch (err) {
        console.warn('[remote-assist] transfer event listener threw', err)
      }
    }
  }
}
