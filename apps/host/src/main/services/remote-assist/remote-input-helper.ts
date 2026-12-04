/**
 * Windows 原生输入助手进程宿主包装器 (Remote Input Helper)
 * 通过继承的 stdin 管道与 doujiao-remote-input.exe 进行安全的 JSONL 通信
 */

import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import type { RemoteAssistInputEvent } from './remote-assist-contract.ts'

const __currentDir = typeof __dirname !== 'undefined'
  ? __dirname
  : path.dirname(fileURLToPath(import.meta.url))

export interface RemoteInputHelperOptions {
  helperPath?: string
  spawnHelper?: () => any
}

export class RemoteInputHelper {
  private helperPath: string
  private spawnHelper?: () => any
  private child: ChildProcess | null = null
  private sessionToken: string | null = null
  private started = false
  private finishHello?: (accepted: boolean) => void
  private emitter = new EventEmitter()
  private stdoutBuffer = ''
  private focusSeq?: number
  private focusTimer?: NodeJS.Timeout

  constructor(options: RemoteInputHelperOptions = {}) {
    this.spawnHelper = options.spawnHelper
    this.helperPath = options.helperPath || this.resolveDefaultHelperPath()
  }

  private resolveDefaultHelperPath(): string {
    const candidates = [
      // Production packaged path
      typeof process !== 'undefined' && (process as any).resourcesPath
        ? path.join((process as any).resourcesPath, 'bin', 'doujiao-remote-input.exe')
        : '',
      // From out/main or dist directory
      path.resolve(__currentDir, '../../native/remote-input-helper/bin/doujiao-remote-input.exe'),
      path.resolve(__currentDir, '../../native/remote-input-helper/build/Release/doujiao-remote-input.exe'),
      // From src/main/services/remote-assist
      path.resolve(__currentDir, '../../../native/remote-input-helper/bin/doujiao-remote-input.exe'),
      path.resolve(__currentDir, '../../../native/remote-input-helper/build/Release/doujiao-remote-input.exe'),
      // Relative from repo root cwd
      path.resolve(process.cwd(), 'apps/host/native/remote-input-helper/bin/doujiao-remote-input.exe'),
      path.resolve(process.cwd(), 'apps/host/native/remote-input-helper/build/Release/doujiao-remote-input.exe'),
      // Relative from apps/host cwd
      path.resolve(process.cwd(), 'native/remote-input-helper/bin/doujiao-remote-input.exe'),
      path.resolve(process.cwd(), 'native/remote-input-helper/build/Release/doujiao-remote-input.exe')
    ].filter(Boolean)

    for (const p of candidates) {
      if (fs.existsSync(p)) {
        return p
      }
    }
    return candidates[0] || 'doujiao-remote-input.exe'
  }

  public isStarted(): boolean {
    return this.started && this.child !== null
  }

  public async start(sessionToken: string): Promise<void> {
    if (this.child) {
      await this.stop()
    }

    if (this.spawnHelper) {
      this.child = this.spawnHelper()
    } else {
      if (!fs.existsSync(this.helperPath)) {
        throw new Error('找不到原生输入助手，无法启动键鼠控制')
      }
      this.child = spawn(this.helperPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    }

    if (!this.child) {
      throw new Error('Failed to spawn remote input helper process')
    }

    this.sessionToken = sessionToken
    this.stdoutBuffer = ''
    const child = this.child

    if (typeof child.stdin?.on === 'function') {
      child.stdin.on('error', () => {
        if (this.child !== child) return
        this.finishHello?.(false)
        if (this.started) {
          this.started = false
          this.emitter.emit('unavailable')
        }
      })
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.child === child) this.handleStdoutData(chunk)
    })

    const exited = () => {
      if (this.child !== child) return
      const wasReady = this.started
      this.finishHello?.(false)
      this.started = false
      this.child = null
      this.sessionToken = null
      if (wasReady) this.emitter.emit('unavailable')
    }
    child.on('exit', exited)
    child.on('error', exited)

    const acknowledged = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.finishHello?.(false), 3000)
      this.finishHello = (accepted) => {
        clearTimeout(timer)
        this.finishHello = undefined
        resolve(accepted)
      }
      if (!this.sendRaw({ type: 'hello', token: sessionToken })) this.finishHello(false)
    })
    if (!acknowledged || this.child !== child) {
      if (this.child === child) await this.stop()
      throw new Error('原生输入助手未确认本次会话')
    }
    this.started = true
  }

  private handleStdoutData(chunk: Buffer): void {
    this.stdoutBuffer += chunk.toString('utf8')
    const lines = this.stdoutBuffer.split('\n')
    this.stdoutBuffer = lines.pop() || ''

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const msg = JSON.parse(trimmed)
        if (msg.type === 'ack' && msg.op === 'hello') {
          this.finishHello?.(msg.success === true)
        } else if (msg.type === 'keyboard-focus' && this.started && this.focusSeq !== undefined &&
            msg.seq === this.focusSeq && typeof msg.editable === 'boolean') {
          this.cancelFocus()
          this.emitter.emit('keyboard-focus', msg.seq, msg.editable)
        } else if (msg.type === 'local-override' && this.started) {
          this.cancelFocus()
          this.emitter.emit('override', msg)
        }
      } catch {}
    }
  }

  private sendRaw(data: Record<string, any>): boolean {
    if (!this.child || !this.child.stdin || !this.child.stdin.write) {
      return false
    }
    try {
      this.child.stdin.write(JSON.stringify(data) + '\n')
      return true
    } catch { return false }
  }

  public send(event: RemoteAssistInputEvent): void {
    if (!this.started || !this.sessionToken) {
      throw new Error('Remote input helper is not started')
    }

    // Keep arbitrary IME text out of the native helper's simple JSONL field parser.
    const wire = event.type === 'text'
      ? { type:'text', seq:event.seq, utf16:Buffer.from(event.text,'utf16le').swap16().toString('hex') }
      : event
    if (!this.sendRaw({ ...wire, token: this.sessionToken })) throw new Error('原生输入通道已关闭')
    if (event.type === 'pointer-button') {
      this.cancelFocus()
      if (event.keyboardHint && !event.pressed && event.button === 'left') {
        const seq = this.focusSeq = event.seq
        // Let the window process the click without blocking input or polling the desktop.
        this.focusTimer = setTimeout(() => {
          if (this.started && this.focusSeq === seq) this.sendRaw({type:'query-focus',seq,token:this.sessionToken})
        }, 140)
        this.focusTimer.unref()
      }
    }
  }

  private cancelFocus(): void {
    clearTimeout(this.focusTimer)
    this.focusSeq = undefined
  }

  public onKeyboardFocus(callback: (seq:number, editable:boolean) => void): () => void {
    this.emitter.on('keyboard-focus', callback)
    return () => this.emitter.off('keyboard-focus', callback)
  }

  public setDisplay(point: {x:number; y:number} | null): void {
    this.cancelFocus()
    if (!this.started || !this.sessionToken) return
    this.sendRaw({type:'select-display',token:this.sessionToken,selected:!!point,px:point?.x,py:point?.y})
  }

  public setCursorHidden(hidden: boolean): void {
    if (!this.started || !this.sessionToken) return
    this.sendRaw({
      type: 'hide-cursor',
      token: this.sessionToken,
      hidden: Boolean(hidden)
    })
  }

  public async releaseAll(): Promise<void> {
    this.cancelFocus()
    if (!this.started || !this.sessionToken) return
    this.sendRaw({
      type: 'release-all',
      token: this.sessionToken
    })
  }

  public async stop(): Promise<void> {
    this.cancelFocus()
    if (!this.child) return
    this.started = false
    this.finishHello?.(false)

    if (this.sessionToken) {
      this.sendRaw({
        type: 'release-all',
        token: this.sessionToken
      })
      this.sendRaw({
        type: 'shutdown',
        token: this.sessionToken
      })
    }

    if (this.child?.stdin?.end) {
      try {
        this.child.stdin.end()
      } catch {}
    }

    // EOF lets the helper finish queued releases before it exits.
    const child = this.child
    if (child) {
      const timer = setTimeout(() => { try { child.kill() } catch {} }, 1000)
      timer.unref()
      child.once('exit', () => clearTimeout(timer))
    }

    this.started = false
    this.sessionToken = null
    this.child = null
  }

  public onOverride(callback: () => void): () => void {
    this.emitter.on('override', callback)
    return () => {
      this.emitter.removeListener('override', callback)
    }
  }

  public onUnavailable(callback: () => void): () => void {
    this.emitter.on('unavailable', callback)
    return () => this.emitter.off('unavailable', callback)
  }
}
