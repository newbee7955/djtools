import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import yauzl from 'yauzl'
import type { AlbumGroup, AlbumModelStatus } from '../../shared/album-models.ts'

interface Asset { group: AlbumGroup; name: string; size: number; sha256: string; urls: string[] }
const release = 'https://github.com/newbee7955/djtools/releases/download/v1.3.2/'
const groups = { vision: '智能搜图', ocr: '照片文字识别' }
export const albumAssets: Asset[] = [
  { group: 'vision', name: 'visual.litertlm', size: 387710976,
    sha256: '92dcbea108899e5d6e30d919b0744f90d9967e80c67a4ab5503ac16d54f62eb0',
    urls: [release + 'visual.litertlm', 'https://huggingface.co/litert-community/embeddinggemma-2-text-vision-440m-litert-lm/resolve/main/embeddinggemma-2-text-vision-440m.litertlm'] },
  { group: 'ocr', name: 'chi_sim.traineddata.gz', size: 1718768,
    sha256: 'b8a23f10c7de500891eb458a8adc9cc58ab7f242f08b7d149f5e9aea4ad5db7c',
    urls: [release + 'chi_sim.traineddata.gz', 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/chi_sim@1.0.0/4.0.0_best_int/chi_sim.traineddata.gz'] },
  { group: 'ocr', name: 'eng.traineddata.gz', size: 2952873,
    sha256: '45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91',
    urls: [release + 'eng.traineddata.gz', 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int/eng.traineddata.gz'] }
]

async function info(path: string) {
  try { return await lstat(path) }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
}
async function matches(path: string, asset: Asset) {
  const stat = await info(path)
  if (!stat?.isFile() || stat.size !== asset.size) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex') === asset.sha256
}

export class AlbumModels {
  private directory: string
  private legacy: string
  private fetcher: typeof fetch
  private assets: Asset[]
  private active = new Map<AlbumGroup, { controller: AbortController; job: Promise<void> }>()
  private errors = new Map<AlbumGroup, string>()
  private checked = new Map<string, { stamp: string; result: Promise<boolean> }>()
  private importing = false

  constructor(directory: string, legacy: string, fetcher: typeof fetch, assets = albumAssets) {
    this.directory = directory
    this.legacy = legacy
    this.fetcher = fetcher
    this.assets = assets
  }

  private files(id: AlbumGroup) {
    if (id !== 'vision' && id !== 'ocr') throw Error('未知相册模型')
    return this.assets.filter(a => a.group === id)
  }

  private part(a: Asset) { return join(this.directory, a.name + '.part') }

  private async ready(a: Asset) {
    const path = join(this.directory, a.name)
    const s = await info(path)
    if (!s?.isFile() || s.size !== a.size) return false
    const stamp = [s.ino, s.ctimeMs, s.mtimeMs, s.size].join(':')
    if (this.checked.get(a.name)?.stamp !== stamp) {
      const result = matches(path, a).catch(() => false)
      this.checked.set(a.name, { stamp, result })
    }
    return this.checked.get(a.name)!.result
  }

  async status(): Promise<AlbumModelStatus[]> {
    return Promise.all((['vision', 'ocr'] as const).map(async id => {
      const files = this.files(id)
      let bytes = 0, ready = true
      for (const a of files) {
        if (await this.ready(a)) bytes += a.size
        else {
          ready = false
          bytes += Math.min(a.size, (await info(this.part(a)))?.size ?? 0)
        }
      }
      return { id, name: groups[id], total: files.reduce((n, a) => n + a.size, 0),
        bytes, ready, busy: this.active.has(id) || this.importing, error: this.errors.get(id) }
    }))
  }

  ensure(id: AlbumGroup, approve?: () => Promise<boolean>, verify = false): Promise<void> {
    const running = this.active.get(id)
    if (running) return running.job
    if (this.importing) return Promise.reject(Error('正在导入离线包'))
    const files = this.files(id)
    if (verify) for (const a of files) this.checked.delete(a.name)
    this.errors.delete(id)
    const controller = new AbortController()
    const job = this.prepare(files, controller.signal, approve).catch(err => {
      const message = controller.signal.aborted ? '已暂停，可继续下载' :
        err instanceof Error && err.message === '已取消下载' ? err.message : '模型准备失败，请检查网络和磁盘空间，或导入离线包'
      this.errors.set(id, message)
      throw Error(message)
    }).finally(() => this.active.delete(id))
    this.active.set(id, { job, controller })
    return job
  }

  pause(id: AlbumGroup) { this.active.get(id)?.controller.abort() }

  async remove(id: AlbumGroup) {
    const files = this.files(id)
    if (this.active.has(id) || this.importing) throw Error('请先暂停下载')
    await mkdir(this.directory, { recursive: true })
    // Never silently restore a deleted model from a leftover installation directory.
    await writeFile(join(this.directory, id + '.removed'), '')
    for (const a of files) {
      await rm(join(this.directory, a.name), { force: true })
      await rm(this.part(a), { force: true })
      this.checked.delete(a.name)
    }
    this.errors.delete(id)
  }

  private async prepare(files: Asset[], signal: AbortSignal, approve?: () => Promise<boolean>) {
    await mkdir(this.directory, { recursive: true })
    let approved = !approve
    for (const a of files) {
      signal.throwIfAborted()
      if (await this.ready(a)) continue
      const legacy = join(this.legacy, a.name)
      if (!await info(join(this.directory, a.group + '.removed')) && await matches(legacy, a)) {
        await copyFile(legacy, this.part(a))
      }
      if (await matches(this.part(a), a)) { await this.activate(a); continue }
      if (!approved && !await approve!()) throw Error('已取消下载')
      approved = true
      for (const url of a.urls) {
        signal.throwIfAborted()
        try {
          await this.download(a, url, signal)
          await this.activate(a)
          break
        } catch (e) {
          if (signal.aborted || url === a.urls.at(-1)) throw e
        }
      }
    }
  }

  private async activate(a: Asset) {
    await rename(this.part(a), join(this.directory, a.name))
    this.checked.delete(a.name)
  }

  private async download(a: Asset, url: string, signal: AbortSignal) {
    const path = this.part(a)
    const part = await info(path)
    if (part && (!part.isFile() || part.size >= a.size)) await rm(path)
    let offset = part?.isFile() && part.size < a.size ? part.size : 0
    const idle = new AbortController()
    const timeout = setTimeout(() => idle.abort(), 45000)
    const combined = AbortSignal.any([signal, idle.signal])
    try {
      const res = await this.fetcher(url, { signal: combined, credentials: 'omit',
        headers: offset ? { Range: 'bytes=' + offset + '-' } : {} })
      if (res.status === 200) offset = 0
      else if (res.status !== 206 || res.headers.get('content-range') !== 'bytes ' + offset + '-' + (a.size - 1) + '/' + a.size) {
        await res.body?.cancel()
        throw Error('模型下载响应无效')
      }
      if (!res.body || Number(res.headers.get('content-length')) > a.size - offset) {
        await res.body?.cancel()
        throw Error('模型下载长度错误')
      }
      const limit = new Transform({ transform(chunk, _, done) {
        timeout.refresh()
        offset += chunk.length
        if (offset > a.size) done(Error('模型文件过大'))
        else done(null, chunk)
      } })
      await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>),
        limit, createWriteStream(path, { flags: offset ? 'a' : 'w', mode: 0o600 }), { signal: combined })
    } finally { clearTimeout(timeout) }
    signal.throwIfAborted()
    if (offset !== a.size) throw Error('模型下载未完成')
    if (!await matches(path, a)) {
      await rm(path, { force: true })
      throw Error('模型校验失败')
    }
  }

  async importZip(path: string) {
    if (this.importing || this.active.size) throw Error('请先暂停下载')
    this.importing = true
    let stage: string | undefined
    try {
      await mkdir(this.directory, { recursive: true })
      stage = await mkdtemp(join(this.directory, '.import-'))
      const zip = await yauzl.openPromise(path, { strictFileNames: true, validateEntrySizes: true })
      const seen = new Set<string>()
      try {
        if (zip.entryCount > 16) throw Error('离线包内容异常')
        for await (const entry of zip.eachEntry()) {
          const a = this.assets.find(f => f.name === entry.fileName)
          if (!a) continue
          if (seen.has(a.name) || entry.uncompressedSize !== a.size) throw Error('离线包文件无效')
          const dest = join(stage, a.name)
          await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(dest, { flags: 'wx', mode: 0o600 }))
          if (!await matches(dest, a)) throw Error('离线模型校验失败')
          seen.add(a.name)
        }
      } finally { zip.close() }
      if (seen.size !== this.assets.length) throw Error('模型包不完整')
      for (const a of this.assets) {
        await rename(join(stage, a.name), join(this.directory, a.name))
        await rm(this.part(a), { force: true })
        this.checked.delete(a.name)
      }
      this.errors.clear()
    } finally {
      this.importing = false
      if (stage) await rm(stage, { recursive: true, force: true })
    }
  }
}
