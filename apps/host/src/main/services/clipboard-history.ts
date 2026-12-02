import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ClipboardItem, ClipboardHistorySettings } from '@doujiao/plugin-sdk'

export type ClipboardContent = { type: 'text'; text: string } | {
  type: 'image'; bytes: Buffer; width?: number; height?: number; thumbnail?: Buffer
}
export interface ClipboardChange { sequence: number; foreground: string; owner: string }
export interface ChangeMonitor { stop(): void; current(sequence: number): Promise<boolean> }
export interface ClipboardDevice {
  watch(withApplications: boolean, changed: (change: ClipboardChange) => Promise<void>, failed: () => void): ChangeMonitor
  read(): ClipboardContent | null | Promise<ClipboardContent | null>
  thumbnail?(bytes: Buffer): Buffer | undefined
}

type Preferences = Pick<ClipboardHistorySettings, 'enabled' | 'pausedUntil' | 'retentionDays' | 'excludedApps'>
type StoredItem = Omit<ClipboardItem, 'dataUrl' | 'thumbnail'> & { blob?: string; mime?: string; preview?: string }
const defaults: Preferences = { enabled: false, pausedUntil: 0, retentionDays: 0, excludedApps: [] }
const day = 86_400_000
const digestPattern = /^[0-9a-f]{64}$/
const appName = (value: string) => value.split(/[\\/]/).pop()?.trim().toLowerCase() || ''
function preferences(input: Partial<Preferences>): Preferences {
  return {
    enabled: input.enabled === true,
    pausedUntil: Number.isSafeInteger(input.pausedUntil) && input.pausedUntil! > 0 ? input.pausedUntil! : 0,
    retentionDays: Number.isInteger(input.retentionDays) && input.retentionDays! >= 0 && input.retentionDays! <= 3650 ? input.retentionDays! : 0,
    excludedApps: Array.isArray(input.excludedApps) ? [...new Set(input.excludedApps.filter((s): s is string => typeof s === 'string' && s.length <= 260).map(appName).filter(Boolean))].slice(0, 128) : []
  }
}
function decodeImage(url: unknown): { bytes: Buffer; mime: string } | undefined {
  if (typeof url !== 'string') return
  const header = /^data:(image\/[\w.+-]+);base64,/i.exec(url)
  if (!header) return
  const bytes = Buffer.from(url.slice(header[0].length), 'base64')
  return bytes.length ? { bytes, mime: header[1].toLowerCase() } : undefined
}
function publicItem(item: StoredItem): ClipboardItem {
  const { blob: _blob, mime: _mime, preview: _preview, ...out } = item
  return out
}
async function atomicWrite(file: string, bytes: string | Buffer) {
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, bytes, { flag: 'wx' })
    await rename(temp, file)
  } finally { await rm(temp, { force: true }).catch(() => { }) }
}

export class ClipboardHistory extends EventEmitter {
  private items: StoredItem[] = []
  private settings = preferences(defaults)
  private monitor?: ChangeMonitor
  private generation = 0
  private seenSequence?: number
  private alarm?: NodeJS.Timeout
  private closed = false
  private unavailable = false
  private readonly index: string
  private readonly images: string
  private readonly ready: Promise<void>
  private tail = Promise.resolve()
  private readonly device: ClipboardDevice
  private pluginEnabled: boolean
  private readonly now: () => number

  constructor(directory: string, device: ClipboardDevice, pluginEnabled: boolean, now = Date.now) {
    super()
    this.index = join(directory, 'clipboard-history.json')
    this.images = join(directory, 'clipboard-images')
    this.device = device
    this.pluginEnabled = pluginEnabled
    this.now = now
    this.ready = this.load()
    void this.ready.catch(() => console.error('[剪贴板] 无法载入历史文件'))
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const task = this.tail.then(() => this.ready).then(action)
    this.tail = task.then(() => { }, () => { })
    return task
  }

  private async storeBlob(bytes: Buffer): Promise<string> {
    const digest = createHash('sha256').update(bytes).digest('hex')
    const file = join(this.images, digest)
    try { await access(file); return digest }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    await mkdir(this.images, { recursive: true })
    await atomicWrite(file, bytes)
    return digest
  }

  private async load(): Promise<void> {
    let data
    try { data = JSON.parse((await readFile(this.index, 'utf8')).replace(/^\uFEFF/, '')) }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    if (data?.version === 2) {
      this.settings = preferences(data.settings || {})
      this.items = (Array.isArray(data.items) ? data.items : []).filter((item: StoredItem) =>
        item && typeof item.id === 'string' && typeof item.text === 'string' && Number.isFinite(item.timestamp) &&
        (item.type === 'text' || (item.type === 'image' && digestPattern.test(item.blob || '') &&
          (!item.preview || digestPattern.test(item.preview)) && /^image\/[\w.+-]+$/i.test(item.mime || ''))))
    } else if (data !== undefined) {
      const rows = Array.isArray(data) ? data : data?.items
      if (!Array.isArray(rows)) throw Error('无法识别剪贴板历史格式')
      const migrated: StoredItem[] = []
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue
        const source = row.dataUrl || row.content || row.text
        const image = decodeImage(source) || decodeImage(row.thumbnail)
        const text = typeof row.text === 'string' && !row.text.startsWith('data:image/') ? row.text : ''
        const item: StoredItem = {
          id: typeof row.id === 'string' && row.id ? row.id : randomUUID(), type: image ? 'image' : 'text',
          text: image ? text || '[图片]' : text || String(row.content || ''), pinned: Boolean(row.pinned),
          timestamp: Number.isFinite(row.timestamp) ? row.timestamp : this.now(),
          charCount: 0, lineCount: 1
        }
        if (image) {
          item.blob = await this.storeBlob(image.bytes)
          item.mime = image.mime
          item.width = row.width; item.height = row.height
          const small = row.thumbnail && row.thumbnail !== source ? decodeImage(row.thumbnail) : undefined
          const thumbnail = this.device.thumbnail?.(small?.bytes || image.bytes)
          if (thumbnail) item.preview = await this.storeBlob(thumbnail)
          item.charCount = image.bytes.length
        } else {
          if (row.type === 'image' || !item.text.trim()) continue
          item.charCount = item.text.length
          item.lineCount = item.text.split(/\r?\n/).length
        }
        migrated.push(item)
      }
      await this.commit(migrated, this.settings)
    }
    await this.expire()
    await this.sweep()
    this.rewatch()
  }

  private async sweep() {
    const live = new Set(this.items.flatMap(item => [item.blob, item.preview]))
    let files: string[]
    try { files = await readdir(this.images) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e }
    for (const file of files) {
      if (digestPattern.test(file) && !live.has(file)) await rm(join(this.images, file), { force: true })
    }
  }

  private async commit(items: StoredItem[], settings = this.settings) {
    await atomicWrite(this.index, JSON.stringify({ version: 2, settings, items }))
    const old = this.items
    this.items = items
    this.settings = settings
    if (items !== old) {
      const stillUsed = new Set(items.flatMap(row => [row.blob, row.preview]))
      const removed = new Set(old.flatMap(row => [row.blob, row.preview]))
      for (const hash of removed) {
        if (hash && !stillUsed.has(hash)) await rm(join(this.images, hash), { force: true }).catch(() => { })
      }
    }
    this.armAlarm()
    this.emit('changed')
  }

  private async expire() {
    const now = this.now()
    const settings = this.settings.pausedUntil && this.settings.pausedUntil <= now
      ? { ...this.settings, pausedUntil: 0 } : this.settings
    const keep = settings.retentionDays ? this.items.filter(item => item.pinned || item.timestamp + settings.retentionDays * day > now) : this.items
    if (keep.length !== this.items.length || settings !== this.settings) await this.commit(keep, settings)
  }

  private armAlarm() {
    clearTimeout(this.alarm)
    if (this.closed) return
    const { pausedUntil, retentionDays } = this.settings
    let next = pausedUntil || Infinity
    if (retentionDays) for (const item of this.items) if (!item.pinned) next = Math.min(next, item.timestamp + retentionDays * day)
    if (next === Infinity) return
    this.alarm = setTimeout(() => {
      void this.enqueue(async () => {
        const paused = this.settings.pausedUntil
        await this.expire()
        if (paused && !this.settings.pausedUntil) this.rewatch()
        else this.armAlarm()
      }).catch(() => { })
    }, Math.max(1, Math.min(2_147_483_647, next - this.now())))
    this.alarm.unref()
  }

  private detach() {
    this.generation++
    this.monitor?.stop()
    this.monitor = undefined
    this.seenSequence = undefined
  }

  private rewatch() {
    this.detach()
    this.unavailable = false
    this.emit('settings-changed')
    this.armAlarm()
    // The alarm clears the persisted flag before reattaching, even if the write outlasted the pause.
    if (this.closed || !this.pluginEnabled || !this.settings.enabled || this.settings.pausedUntil !== 0) return
    const epoch = this.generation
    const failed = () => {
      if (epoch !== this.generation) return
      this.detach()
      this.unavailable = true
      this.emit('settings-changed')
      this.emit('changed')
    }
    try {
      this.monitor = this.device.watch(Boolean(this.settings.excludedApps.length), change => this.capture(change, epoch), failed)
    } catch { failed() }
  }

  private capture(change: ClipboardChange, epoch: number) {
    return this.enqueue(async () => {
      const monitor = this.monitor
      if (!monitor || epoch !== this.generation || this.seenSequence === change.sequence) return
      this.seenSequence = change.sequence
      const excluded = this.settings.excludedApps
      if (excluded.length && (!change.foreground || excluded.includes(appName(change.foreground)) || excluded.includes(appName(change.owner)))) return
      if (!(await monitor.current(change.sequence)) || epoch !== this.generation) return
      const content = await this.device.read()
      if (!content || !(await monitor.current(change.sequence)) || epoch !== this.generation) return
      let item: StoredItem
      if (content.type === 'image') {
        const blob = await this.storeBlob(content.bytes)
        const previous = this.items.find(row => row.blob === blob)
        item = previous ? { ...previous } : {
          id: randomUUID(), type: 'image', text: '[图片]', timestamp: 0, pinned: false, blob, mime: 'image/png',
          width: content.width, height: content.height, charCount: content.bytes.length, lineCount: 1,
          preview: content.thumbnail ? await this.storeBlob(content.thumbnail) : undefined
        }
      } else {
        const text = content.text
        if (!text.trim()) return
        const previous = this.items.find(row => row.type === 'text' && row.text === text)
        item = previous ? { ...previous } : { id: randomUUID(), type: 'text', text, pinned: false, timestamp: 0, charCount: text.length, lineCount: text.split(/\r?\n/).length }
      }
      if (epoch !== this.generation) return
      item.timestamp = this.now()
      const ordered = [item, ...this.items.filter(row => row.id !== item.id)]
      let slots = Math.max(0, 500 - ordered.filter(row => row.pinned).length)
      const keep = ordered.filter(row => {
        if (row.pinned) return true
        slots -= 1
        return slots >= 0
      })
      await this.commit(keep)
    })
  }

  private state(): ClipboardHistorySettings {
    return { ...this.settings, excludedApps: [...this.settings.excludedApps], watching: Boolean(this.monitor), unavailable: this.unavailable }
  }
  public getSettings() { return this.enqueue(async () => this.state()) }

  public configure(update: Partial<Pick<Preferences, 'enabled' | 'retentionDays' | 'excludedApps'>>) {
    return this.enqueue(async () => {
      if (!update || typeof update !== 'object' || Array.isArray(update) ||
        Object.keys(update).some(key => !['enabled', 'retentionDays', 'excludedApps'].includes(key)) ||
        (update.enabled !== undefined && typeof update.enabled !== 'boolean') ||
        (update.retentionDays !== undefined && (!Number.isInteger(update.retentionDays) || update.retentionDays < 0 || update.retentionDays > 3650)) ||
        (update.excludedApps !== undefined && (!Array.isArray(update.excludedApps) || update.excludedApps.length > 128 ||
          update.excludedApps.some(name => typeof name !== 'string' || !name.trim() || name.length > 260)))) {
        throw Error('剪贴板设置无效')
      }
      const settings = preferences({ ...this.settings, ...update, pausedUntil: update.enabled === false ? 0 : this.settings.pausedUntil })
      await this.commit(this.items, settings)
      await this.expire()
      this.rewatch()
      return this.state()
    })
  }

  public async backupPreferences() {
    const { retentionDays, excludedApps } = await this.getSettings()
    return { retentionDays, excludedApps }
  }
  public restorePreferences(input: Pick<Preferences, 'retentionDays' | 'excludedApps'>) {
    return this.configure({ retentionDays: input.retentionDays, excludedApps: input.excludedApps })
  }

  public pause(minutes: number) {
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 10080) return Promise.reject(Error('无效的暂停时长'))
    return this.enqueue(async () => {
      await this.commit(this.items, { ...this.settings, pausedUntil: minutes ? this.now() + Math.round(minutes * 60000) : 0 })
      this.rewatch()
      return this.state()
    })
  }

  public setPluginEnabled(enabled: boolean) {
    if (enabled === this.pluginEnabled) return this.ready
    this.pluginEnabled = enabled
    if (!enabled) this.detach()
    return this.enqueue(async () => { this.rewatch(); this.emit('changed') })
  }
  public async stop() {
    this.closed = true
    this.detach()
    clearTimeout(this.alarm)
    await this.ready
    await this.tail
  }

  private async imageUrl(hash: string, mime: string) {
    try { return 'data:' + mime + ';base64,' + (await readFile(join(this.images, hash))).toString('base64') }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e }
  }
  public getImage(id: string) {
    return this.enqueue(async () => {
      const item = this.items.find(row => row.id === id)
      return item?.blob ? await this.imageUrl(item.blob, item.mime!) : undefined
    })
  }

  public getMetadata() { return this.enqueue(async () => this.items.map(publicItem)) }
  private list(full: boolean) {
    return this.enqueue(async () => {
      const rows: ClipboardItem[] = []
      for (const item of this.items) {
        const row = publicItem(item)
        if (item.blob) {
          if (full) row.dataUrl = await this.imageUrl(item.blob, item.mime!)
          if (item.preview) row.thumbnail = await this.imageUrl(item.preview, 'image/png')
          else if (full || item.charCount < 65536) row.thumbnail = row.dataUrl || await this.imageUrl(item.blob, item.mime!)
        }
        rows.push(row)
      }
      return rows
    })
  }
  public getHistory() { return this.list(true) }
  public listPreviews() { return this.list(false) }
  public deleteItem(id: string) {
    return this.enqueue(async () => {
      const keep = this.items.filter(item => item.id !== id)
      if (keep.length === this.items.length) return false
      await this.commit(keep)
      return true
    })
  }
  public clearHistory() { return this.enqueue(async () => { await this.commit(this.items.filter(item => item.pinned)); return true }) }
  public togglePin(id: string) {
    return this.enqueue(async () => {
      if (!this.items.some(item => item.id === id)) return false
      await this.commit(this.items.map(row => row.id === id ? { ...row, pinned: !row.pinned } : row))
      await this.expire()
      return true
    })
  }
}
