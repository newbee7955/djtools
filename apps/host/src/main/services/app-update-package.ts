import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import fs, { type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import semver from 'semver'
import { verifyUpdateManifest, type UpdateManifest, type UpdateRuntime } from './app-update-manifest.ts'

type Download = (url: string) => Promise<Response>
type Progress = (event: { transferred: number; total: number }) => void
type Identity = Pick<BigIntStats, 'ino' | 'dev'>
interface OwnedPath {
  dir: string
  directoryId: Identity
  file: string
  fileId: Identity
}
interface OwnedFile extends OwnedPath {
  manifest: UpdateManifest
}
const sameFile = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino

async function ownsDir(item: OwnedPath): Promise<boolean> {
  const dir = await fs.lstat(item.dir, { bigint: true }).catch(() => null)
  return (
    !!dir &&
    dir.isDirectory() &&
    sameFile(dir, item.directoryId) &&
    (await fs.realpath(item.dir)) === item.dir
  )
}
async function ownsFile(item: OwnedPath): Promise<boolean> {
  if (!(await ownsDir(item))) return false
  const file = await fs.lstat(item.file, { bigint: true }).catch(() => null)
  return !!file && file.isFile() && sameFile(file, item.fileId)
}
async function cleanup(item: OwnedPath): Promise<void> {
  if (!(await ownsDir(item))) return
  if (await ownsFile(item)) await fs.unlink(item.file).catch(() => {})
  await fs.rmdir(item.dir).catch(() => {}) // A foreign replacement or other file must survive.
}
async function verifyDisk(item: OwnedFile): Promise<void> {
  if (!(await ownsFile(item))) throw new Error('已下载的安装包已替换')
  const handle = await fs.open(item.file, 'r')
  try {
    const stat = await handle.stat({ bigint: true })
    if (!sameFile(stat, item.fileId) || stat.size !== BigInt(item.manifest.size))
      throw new Error('安装包长度或文件标识不匹配')
    const hash = createHash('sha256')
    for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes)
    if (hash.digest('hex') !== item.manifest.sha256 || !(await ownsFile(item)))
      throw new Error('安装包 SHA-256 不匹配')
  } finally {
    await handle.close()
  }
}

async function writeResponse(resp: Response, file: FileHandle, manifest: UpdateManifest, progress: Progress) {
  if (!resp.ok || !resp.body) {
    await resp.body?.cancel()
    throw new Error('更新镜像响应无效')
  }
  const advertised = resp.headers.get('content-length')
  if (advertised !== null && Number(advertised) !== manifest.size) {
    await resp.body.cancel()
    throw new Error('镜像声明的安装包长度不匹配')
  }
  const reader = resp.body.getReader(),
    hash = createHash('sha256')
  let transferred = 0
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) break
      const chunk = result.value
      transferred += chunk.byteLength
      if (transferred > manifest.size) throw new Error('安装包超过签名清单的长度')
      await file.writeFile(chunk)
      hash.update(chunk)
      progress({ transferred, total: manifest.size })
    }
    if (transferred !== manifest.size || hash.digest('hex') !== manifest.sha256)
      throw new Error('安装包长度或 SHA-256 不匹配')
    await file.sync()
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export class VerifiedUpdatePackage {
  private readonly root: string
  private readonly runtime: UpdateRuntime
  private readonly fetch: Download
  private ready: OwnedFile | null = null
  private busy = false
  private readonly journal?: string
  constructor(root: string, runtime: UpdateRuntime, fetch: Download, journal?: string) {
    this.root = root
    this.runtime = runtime
    this.fetch = fetch
    this.journal = journal
  }
  private async remember(item: OwnedPath): Promise<void> {
    if (!this.journal) return
    await fs.mkdir(this.journal, { recursive: true, mode: 0o700 })
    if ((await fs.lstat(this.journal)).isSymbolicLink()) throw new Error('无效的更新记录目录')
    const ids = [item.directoryId.dev, item.directoryId.ino, item.fileId.dev, item.fileId.ino].map(String)
    await fs.writeFile(path.join(this.journal, path.basename(item.dir) + '.json'), JSON.stringify(ids), {
      flag: 'wx',
      mode: 0o600
    })
  }
  private async remove(item: OwnedPath): Promise<void> {
    await cleanup(item)
    if (this.journal && !(await ownsFile(item))) {
      await fs.unlink(path.join(this.journal, path.basename(item.dir) + '.json')).catch(() => {})
    }
  }

  /** A running installer is locked on Windows. Clean only recorded, identical files on the next launch. */
  async recover(): Promise<void> {
    if (!this.journal) return
    const journal = await fs.lstat(this.journal).catch(() => null)
    if (!journal?.isDirectory()) return
    const root = await fs.realpath(this.root)
    const names = await fs.readdir(this.journal)
    for (const name of names) {
      if (!/^doujiao-update-[a-zA-Z0-9]{6}\.json$/.test(name)) continue
      const receipt = path.join(this.journal, name)
      try {
        const stat = await fs.lstat(receipt)
        if (!stat.isFile() || stat.size > 512) continue
        const ids: unknown = JSON.parse(await fs.readFile(receipt, 'utf8'))
        if (
          !Array.isArray(ids) ||
          ids.length !== 4 ||
          !ids.every((v) => typeof v === 'string' && /^\d{1,32}$/.test(v))
        )
          continue
        const [d, i, fd, fi] = ids.map(BigInt)
        const dir = path.join(root, name.slice(0, -5))
        await this.remove({
          dir,
          file: path.join(dir, 'installer.exe'),
          directoryId: { dev: d, ino: i },
          fileId: { dev: fd, ino: fi }
        })
      } catch {
        /* Parallel cleanup or a locked installer can be retried next launch. */
      }
    }
  }
  private check(raw: unknown): UpdateManifest {
    const m = verifyUpdateManifest(raw, this.runtime)
    if (!semver.gt(m.version, this.runtime.currentVersion)) throw new Error('版本必须高于当前版本')
    return m
  }
  async download(raw: unknown, progress: Progress): Promise<string> {
    const manifest = this.check(raw)
    if (this.busy) throw new Error('另一个更新操作正在进行')
    this.busy = true
    try {
      if (this.ready && this.ready.manifest.signature === manifest.signature) {
        try {
          await verifyDisk(this.ready)
          progress({ transferred: manifest.size, total: manifest.size })
          return this.ready.file
        } catch {
          await this.remove(this.ready)
          this.ready = null
        }
      }
      const root = await fs.realpath(this.root)
      let last: unknown = new Error('没有可用的更新镜像')
      for (const url of [manifest.downloadUrl, ...manifest.fallbackUrls]) {
        const dir = await fs.mkdtemp(path.join(root, 'doujiao-update-'))
        let item: OwnedFile | undefined
        let handle: FileHandle | undefined
        try {
          const directoryId = await fs.lstat(dir, { bigint: true })
          const file = path.join(dir, 'installer.exe')
          handle = await fs.open(file, 'wx', 0o600)
          item = { dir, directoryId, file, fileId: await handle.stat({ bigint: true }), manifest }
          await this.remember(item)
          await writeResponse(await this.fetch(url), handle, manifest, progress)
          await handle.close()
          handle = undefined
          await verifyDisk(item)
          if (this.ready) await this.remove(this.ready)
          this.ready = item
          return item.file
        } catch (e) {
          last = e
          await handle?.close().catch(() => {})
          if (item) await this.remove(item)
          else await fs.rmdir(dir).catch(() => {})
        }
      }
      throw last
    } finally {
      this.busy = false
    }
  }
  async install(
    beforeLaunch: () => Promise<void>,
    launch: (file: string) => Promise<void>,
    offeredSignature?: string
  ): Promise<void> {
    if (this.busy || !this.ready) throw new Error('未找到已验证的安装包，请先下载更新')
    const item = this.ready
    if (offeredSignature && item.manifest.signature !== offeredSignature)
      throw new Error('请下载当前显示的更新')
    this.busy = true
    try {
      this.check(item.manifest)
      await verifyDisk(item)
      await beforeLaunch()
      this.check(item.manifest)
      await verifyDisk(item)
      await launch(item.file)
      this.ready = null
    } catch (e) {
      await this.remove(item)
      this.ready = null
      throw e
    } finally {
      this.busy = false
    }
  }
}
