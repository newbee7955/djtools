import { systemClipboard } from './system-clipboard.ts'
import { app, nativeImage, type NativeImage } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { ClipboardHistory, type ClipboardContent, type ClipboardDevice } from './clipboard-history.ts'
import { watchClipboard } from './clipboard-monitor.ts'
import { PluginManager } from '../plugins/plugin-manager'

function thumbnail(image: NativeImage): Buffer | undefined {
  if (image.isEmpty()) return
  const { width, height } = image.getSize()
  const scale = Math.min(1, 144 / Math.max(width, height))
  return image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }).toPNG()
}

function electronClipboard(): ClipboardDevice {
  const clipboard = systemClipboard()
  async function read(): Promise<ClipboardContent | null> {
    const image = await clipboard.readImage()
    if (!image.isEmpty()) return { type: 'image', bytes: image.toPNG(), ...image.getSize(), thumbnail: thumbnail(image) }
    const text = await clipboard.readText()
    return text ? { type: 'text', text } : null
  }
  let polled: ClipboardContent | null = null
  return {
    read: () => process.platform === 'win32' ? read() : polled,
    thumbnail: bytes => thumbnail(nativeImage.createFromBuffer(bytes)),
    watch(withApps, changed, failed) {
      if (process.platform === 'win32') {
        const exe = 'doujiao-clipboard-observer.exe'
        const file = app.isPackaged ? join(process.resourcesPath, 'bin', exe) : join(app.getAppPath(), 'native', 'clipboard-observer', 'bin', exe)
        if (!existsSync(file)) throw Error('Windows 剪贴板监听助手缺失')
        return watchClipboard(file, withApps, changed, failed)
      }
      if (withApps) throw Error('当前平台不支持识别前台应用')
      let sequence = 0
      const fingerprint = (c: ClipboardContent | null) => c?.type === 'image' ? createHash('sha256').update(c.bytes).digest('hex') : c?.text
      let previous: string | undefined
      let stopped = false, busy = false, initial = true
      const poll = async () => {
        if (busy || stopped) return
        busy = true
        try {
          const content = await read()
          if (stopped) return
          const key = fingerprint(content)
          if (initial || key !== previous) {
            const notify = !initial
            initial = false
            previous = key
            polled = content
            if (notify) await changed({ sequence: ++sequence, foreground: '', owner: '' })
          }
        } catch { if (!stopped) failed() }
        finally { busy = false }
      }
      void poll()
      const timer = setInterval(() => void poll(), 900)
      timer.unref()
      return { stop: () => { stopped = true; clearInterval(timer); polled = null }, current: async n => !stopped && n === sequence }
    }
  }
}

export class ClipboardHistoryService extends ClipboardHistory {
  private static instance?: ClipboardHistoryService

  private constructor() {
    super(app.getPath('userData'), electronClipboard(), PluginManager.getInstance().isPluginAvailable('clipboard-history'))
  }
  public static getInstance() { return this.instance ??= new ClipboardHistoryService() }
  public static async shutdown() { await this.instance?.stop() }

  public override async configure(update: Parameters<ClipboardHistory['configure']>[0]) {
    if (update?.enabled === true) await this.setPluginEnabled(PluginManager.getInstance().isPluginAvailable('clipboard-history'))
    return super.configure(update)
  }

  public startWatching() { return this.setPluginEnabled(true) }
  public stopWatching() { return this.setPluginEnabled(false) }
  public async writeText(text: string): Promise<boolean> {
    try { await systemClipboard().writeText(text); return true } catch { return false }
  }
  public async writeImage(dataUrl: string): Promise<boolean> {
    try {
      const image = nativeImage.createFromDataURL(dataUrl)
      if (image.isEmpty()) return false
      await systemClipboard().writeImage(image)
      return true
    } catch { return false }
  }
}
