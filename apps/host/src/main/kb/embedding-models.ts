import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, type Stats } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, rename, rm, statfs } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import yauzl from 'yauzl'
import { validateZipArchive } from './parsers/zip-guard.ts'

export const BGE_MODEL_ID = 'bge-base-zh-v1.5'
export const BGE_DIMS = 768
export const BGE_QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：'

export const BGE_MODEL_FILES = [
  'onnx/model_quantized.onnx',
  'tokenizer.json',
  'tokenizer_config.json',
  'config.json'
] as const

const HF_MIRROR_BASE = `https://hf-mirror.com/Xenova/${BGE_MODEL_ID}/resolve/main`
const HF_OFFICIAL_BASE = `https://huggingface.co/Xenova/${BGE_MODEL_ID}/resolve/main`
const DEFAULT_IDLE_TIMEOUT_MS = 45_000
const MODEL_ZIP_MAX_BYTES = 512 * 1024 * 1024

export interface EmbeddingModelAsset {
  relPath: string
  expectedBytes?: number
  sha256?: string
  urls?: string[]
}

export type EmbeddingModelState = 'idle' | 'downloading' | 'ready' | 'error'

export interface EmbeddingModelStatus {
  state: EmbeddingModelState
  progress: number
  downloadedBytes: number
  totalBytes: number
  currentFile?: string
  error?: string
}

export interface EmbeddingModelManagerOptions {
  fetchImpl?: typeof fetch
  assets?: EmbeddingModelAsset[]
  idleTimeoutMs?: number
  onProgress?: (status: EmbeddingModelStatus) => void
}

function defaultAssetUrls(relPath: string): string[] {
  return [`${HF_MIRROR_BASE}/${relPath}`, `${HF_OFFICIAL_BASE}/${relPath}`]
}

// Verified against Xenova/bge-base-zh-v1.5 (main):
// - onnx/model_quantized.onnx: Git LFS pointer sha256 + exact byte length
// - JSON metadata files: downloaded bytes verified against HuggingFace git blob SHA-1 OIDs + SHA-256 hashed
const BGE_MODEL_METADATA: Record<(typeof BGE_MODEL_FILES)[number], { expectedBytes: number; sha256: string }> = {
  'onnx/model_quantized.onnx': {
    expectedBytes: 102_868_746,
    sha256: 'b665f3bba56c3119bc76ba131ebcc544d720a7408cb11581bdf354aaa0198d43'
  },
  'tokenizer.json': {
    expectedBytes: 439_124,
    sha256: '7dfbf1966ebf99d471c3796e9b457329d2b2182b817e144f1e904b957745c839'
  },
  'tokenizer_config.json': {
    expectedBytes: 366,
    sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3'
  },
  'config.json': {
    expectedBytes: 938,
    sha256: '855206771223efad2dfb8e212a716b20c4c71c8094309ca2da79d31bacb03276'
  }
}

export const DEFAULT_BGE_ASSETS: EmbeddingModelAsset[] = BGE_MODEL_FILES.map((relPath) => ({
  relPath,
  expectedBytes: BGE_MODEL_METADATA[relPath].expectedBytes,
  sha256: BGE_MODEL_METADATA[relPath].sha256,
  urls: defaultAssetUrls(relPath)
}))

async function statSafe(filePath: string): Promise<Stats | undefined> {
  try {
    return await lstat(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

async function computeSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function verifyAssetFile(filePath: string, asset: EmbeddingModelAsset): Promise<boolean> {
  const stat = await statSafe(filePath)
  if (!stat?.isFile() || stat.size <= 0) return false
  if (asset.expectedBytes !== undefined && stat.size !== asset.expectedBytes) return false
  if (asset.sha256 !== undefined) {
    const actual = await computeSha256(filePath)
    if (actual !== asset.sha256.toLowerCase()) return false
  }
  return true
}

function normalizeZipEntryPath(rawName: string): string | null {
  const normalized = rawName.replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || normalized.endsWith('/')) return null
  const parts = normalized.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) return null
  return posix.normalize(normalized)
}

/**
 * Manages local on-demand download, atomic verification, and offline import of the
 * `bge-base-zh-v1.5` quantized ONNX embedding model.
 */
export class EmbeddingModelManager {
  private readonly modelsBaseDir: string
  private readonly fetchImpl: typeof fetch
  private readonly assets: EmbeddingModelAsset[]
  private readonly idleTimeoutMs: number
  private readonly defaultProgressCb?: (status: EmbeddingModelStatus) => void

  private readonly verifiedCache = new Map<string, { stamp: string; ok: boolean }>()
  private activeDownload: { controller: AbortController; promise: Promise<void> } | null = null
  private downloadListeners = new Set<(status: EmbeddingModelStatus) => void>()
  private importing = false
  private currentStatus: EmbeddingModelStatus | null = null
  private lastError: string | undefined

  constructor(modelsBaseDir: string, options?: EmbeddingModelManagerOptions) {
    this.modelsBaseDir = modelsBaseDir
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch
    this.assets = (options?.assets ?? DEFAULT_BGE_ASSETS).map((a) => ({
      ...a,
      urls: a.urls && a.urls.length > 0 ? [...a.urls] : defaultAssetUrls(a.relPath)
    }))
    this.idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.defaultProgressCb = options?.onProgress
  }

  /** Return the local directory path for `bge-base-zh-v1.5`. */
  getModelDir(): string {
    return join(this.modelsBaseDir, BGE_MODEL_ID)
  }

  private targetPath(asset: EmbeddingModelAsset): string {
    return join(this.getModelDir(), asset.relPath)
  }

  private partPath(asset: EmbeddingModelAsset): string {
    return `${this.targetPath(asset)}.part`
  }

  private async isAssetReady(asset: EmbeddingModelAsset): Promise<boolean> {
    const filePath = this.targetPath(asset)
    const stat = await statSafe(filePath)
    if (!stat?.isFile() || stat.size <= 0) return false
    if (asset.expectedBytes !== undefined && stat.size !== asset.expectedBytes) return false

    const stamp = `${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}`
    const cached = this.verifiedCache.get(asset.relPath)
    if (cached && cached.stamp === stamp) {
      return cached.ok
    }
    const ok = await verifyAssetFile(filePath, asset).catch(() => false)
    this.verifiedCache.set(asset.relPath, { stamp, ok })
    return ok
  }

  /** Return true when all required model files exist on disk and pass validation. */
  async isReady(): Promise<boolean> {
    for (const asset of this.assets) {
      if (!(await this.isAssetReady(asset))) return false
    }
    return true
  }

  /** Return the current model status snapshot. */
  async getStatus(): Promise<EmbeddingModelStatus> {
    if (this.activeDownload && this.currentStatus) {
      return { ...this.currentStatus }
    }

    let downloadedBytes = 0
    let totalBytes = 0
    let allReady = true
    for (const asset of this.assets) {
      const ready = await this.isAssetReady(asset)
      const stat = ready ? await statSafe(this.targetPath(asset)) : undefined
      const partStat = ready ? undefined : await statSafe(this.partPath(asset))
      if (ready && stat) {
        downloadedBytes += stat.size
        totalBytes += asset.expectedBytes ?? stat.size
      } else {
        allReady = false
        downloadedBytes += partStat?.isFile() ? partStat.size : 0
        if (asset.expectedBytes !== undefined) {
          totalBytes += asset.expectedBytes
        }
      }
    }

    if (allReady) {
      return {
        state: 'ready',
        progress: 1,
        downloadedBytes,
        totalBytes: totalBytes || downloadedBytes
      }
    }

    if (this.lastError) {
      return {
        state: 'error',
        progress: totalBytes > 0 ? Math.min(0.99, downloadedBytes / totalBytes) : 0,
        downloadedBytes,
        totalBytes,
        error: this.lastError
      }
    }

    return {
      state: 'idle',
      progress: totalBytes > 0 ? Math.min(0.99, downloadedBytes / totalBytes) : 0,
      downloadedBytes,
      totalBytes
    }
  }

  private emitProgress(status: EmbeddingModelStatus): void {
    this.currentStatus = { ...status }
    this.defaultProgressCb?.(this.currentStatus)
    for (const cb of this.downloadListeners) {
      cb(this.currentStatus)
    }
  }

  /** Download missing model files from domestic mirror with Hugging Face fallback. */
  download(onProgress?: (status: EmbeddingModelStatus) => void): Promise<void> {
    if (onProgress) {
      this.downloadListeners.add(onProgress)
    }
    if (this.activeDownload) {
      return this.activeDownload.promise
    }
    if (this.importing) {
      return Promise.reject(new Error('正在导入本地模型，请稍后再试'))
    }

    const controller = new AbortController()
    this.lastError = undefined
    const promise = this.runDownload(controller.signal)
      .catch((err) => {
        if (controller.signal.aborted) {
          this.lastError = undefined
          this.emitProgress({
            state: 'idle',
            progress: 0,
            downloadedBytes: 0,
            totalBytes: this.currentStatus?.totalBytes ?? 0
          })
          throw err instanceof Error ? err : new Error('模型下载已取消')
        }
        const message = err instanceof Error ? err.message : String(err)
        this.lastError = message
        this.emitProgress({
          state: 'error',
          progress: this.currentStatus?.progress ?? 0,
          downloadedBytes: this.currentStatus?.downloadedBytes ?? 0,
          totalBytes: this.currentStatus?.totalBytes ?? 0,
          currentFile: this.currentStatus?.currentFile,
          error: message
        })
        throw err instanceof Error ? err : new Error(message)
      })
      .finally(() => {
        this.activeDownload = null
        this.currentStatus = null
        this.downloadListeners.clear()
      })

    this.activeDownload = { controller, promise }
    return promise
  }

  /** Cancel any in-flight model download. */
  cancel(): void {
    this.activeDownload?.controller.abort(new Error('模型下载已取消'))
  }

  private async runDownload(signal: AbortSignal): Promise<void> {
    await mkdir(this.getModelDir(), { recursive: true })

    const requiredBytes = this.assets.reduce((sum, asset) => sum + (asset.expectedBytes ?? 0), 0)
    if (requiredBytes > 0) {
      try {
        const stats = await statfs(this.modelsBaseDir)
        const freeBytes = Number(stats.bavail) * Number(stats.bsize)
        if (Number.isFinite(freeBytes) && freeBytes > 0 && freeBytes < requiredBytes * 1.2) {
          throw new Error(`磁盘空间不足：模型需要约 ${Math.ceil(requiredBytes / 1024 / 1024)}MB，可用 ${Math.floor(freeBytes / 1024 / 1024)}MB`)
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('磁盘空间不足')) throw err
        // statfs may be unavailable on some filesystems; download will surface a write error if needed.
      }
    }

    const knownTotals = new Map<string, number>()
    const readyAssets = new Set<string>()
    let completedBytes = 0
    let completedCount = 0

    for (const asset of this.assets) {
      if (asset.expectedBytes !== undefined) {
        knownTotals.set(asset.relPath, asset.expectedBytes)
      }
      if (await this.isAssetReady(asset)) {
        const stat = await statSafe(this.targetPath(asset))
        const size = stat?.size ?? asset.expectedBytes ?? 0
        knownTotals.set(asset.relPath, size)
        readyAssets.add(asset.relPath)
        completedBytes += size
        completedCount += 1
      }
    }

    const computeTotalBytes = () => {
      let sum = 0
      for (const size of knownTotals.values()) sum += size
      return sum
    }

    if (completedCount === this.assets.length) {
      this.emitProgress({
        state: 'ready',
        progress: 1,
        downloadedBytes: completedBytes,
        totalBytes: completedBytes
      })
      return
    }

    const firstPending = this.assets.find((a) => !readyAssets.has(a.relPath))
    const initialTotal = computeTotalBytes()
    this.emitProgress({
      state: 'downloading',
      progress: initialTotal > 0 ? Math.min(0.99, completedBytes / initialTotal) : 0,
      downloadedBytes: completedBytes,
      totalBytes: initialTotal,
      ...(firstPending ? { currentFile: firstPending.relPath } : {})
    })

    for (const asset of this.assets) {
      signal.throwIfAborted()
      if (readyAssets.has(asset.relPath) || (await this.isAssetReady(asset))) continue

      const urls = asset.urls ?? defaultAssetUrls(asset.relPath)
      let lastErr: unknown
      let downloadedSize = 0

      for (let idx = 0; idx < urls.length; idx += 1) {
        signal.throwIfAborted()
        try {
          downloadedSize = await this.downloadSingleAsset(asset, urls[idx], signal, (fileDownloaded, fileTotal) => {
            if (fileTotal > 0 && !knownTotals.has(asset.relPath)) {
              knownTotals.set(asset.relPath, fileTotal)
            }
            const totalBytes = Math.max(computeTotalBytes(), completedBytes + fileDownloaded)
            const downloadedBytes = completedBytes + fileDownloaded
            const progress =
              totalBytes > 0
                ? Math.min(0.99, downloadedBytes / totalBytes)
                : Math.min(0.99, completedCount / this.assets.length)
            this.emitProgress({
              state: 'downloading',
              progress,
              downloadedBytes,
              totalBytes,
              currentFile: asset.relPath
            })
          })
          lastErr = undefined
          break
        } catch (err) {
          lastErr = err
          if (signal.aborted || idx === urls.length - 1) {
            throw err
          }
        }
      }

      if (lastErr) throw lastErr
      knownTotals.set(asset.relPath, downloadedSize)
      completedBytes += downloadedSize
      completedCount += 1
    }

    const finalTotal = Math.max(computeTotalBytes(), completedBytes)
    this.lastError = undefined
    this.emitProgress({
      state: 'ready',
      progress: 1,
      downloadedBytes: completedBytes,
      totalBytes: finalTotal
    })
  }

  private async downloadSingleAsset(
    asset: EmbeddingModelAsset,
    url: string,
    signal: AbortSignal,
    onChunk: (fileDownloaded: number, fileTotal: number) => void
  ): Promise<number> {
    const target = this.targetPath(asset)
    const part = this.partPath(asset)
    await mkdir(dirname(target), { recursive: true })
    await rm(part, { force: true })

    const idle = new AbortController()
    const timer = setTimeout(() => idle.abort(new Error('模型下载超时')), this.idleTimeoutMs)
    const combined = AbortSignal.any([signal, idle.signal])

    let bytesWritten = 0
    const hash = asset.sha256 ? createHash('sha256') : null

    try {
      const res = await this.fetchImpl(url, { signal: combined, credentials: 'omit' })
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {})
        throw new Error(`模型下载失败（HTTP ${res.status}）`)
      }

      const contentLength = Number(res.headers.get('content-length') ?? 0)
      const fileTotal = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : asset.expectedBytes ?? 0
      onChunk(0, fileTotal)

      const tracker = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          timer.refresh()
          bytesWritten += chunk.length
          if (asset.expectedBytes !== undefined && bytesWritten > asset.expectedBytes) {
            callback(new Error(`模型文件大小超出预期: ${asset.relPath}`))
            return
          }
          hash?.update(chunk)
          onChunk(bytesWritten, fileTotal)
          callback(null, chunk)
        }
      })

      await pipeline(
        Readable.fromWeb(res.body as unknown as NodeWebReadableStream<Uint8Array>),
        tracker,
        createWriteStream(part, { flags: 'w', mode: 0o600 }),
        { signal: combined }
      )

      signal.throwIfAborted()

      if (bytesWritten <= 0) {
        throw new Error(`模型文件为空: ${asset.relPath}`)
      }
      if (asset.expectedBytes !== undefined && bytesWritten !== asset.expectedBytes) {
        throw new Error(`模型文件大小不匹配: ${asset.relPath}`)
      }
      if (asset.sha256 && hash) {
        const digest = hash.digest('hex')
        if (digest !== asset.sha256.toLowerCase()) {
          throw new Error(`模型文件 SHA-256 校验失败: ${asset.relPath}`)
        }
      }

      await rename(part, target)
      this.verifiedCache.delete(asset.relPath)
      return bytesWritten
    } catch (err) {
      await rm(part, { force: true }).catch(() => {})
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  /** Import model files atomically from a local directory or a validated .zip archive. */
  async importLocal(sourcePath: string): Promise<void> {
    if (this.activeDownload || this.importing) {
      throw new Error('模型正在下载或导入中，请稍后再试')
    }
    this.importing = true
    let stageDir: string | undefined

    try {
      const sourceStat = await statSafe(sourcePath)
      if (!sourceStat) {
        throw new Error('指定的模型路径不存在')
      }

      await mkdir(this.modelsBaseDir, { recursive: true })
      stageDir = await mkdtemp(join(this.modelsBaseDir, '.import-bge-'))

      if (sourceStat.isDirectory()) {
        await this.stageFromDirectory(sourcePath, stageDir)
      } else if (sourceStat.isFile() && sourcePath.toLowerCase().endsWith('.zip')) {
        await this.stageFromZip(sourcePath, stageDir)
      } else {
        throw new Error('仅支持导入本地模型目录或 .zip 压缩包')
      }

      await mkdir(this.getModelDir(), { recursive: true })
      for (const asset of this.assets) {
        const target = this.targetPath(asset)
        await mkdir(dirname(target), { recursive: true })
        await rename(join(stageDir, asset.relPath), target)
        await rm(this.partPath(asset), { force: true })
        this.verifiedCache.delete(asset.relPath)
      }

      this.lastError = undefined
      const readyStatus = await this.getStatus()
      this.emitProgress(readyStatus)
    } finally {
      this.importing = false
      if (stageDir) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  private async stageFromDirectory(sourceDir: string, stageDir: string): Promise<void> {
    const directProbe = await statSafe(join(sourceDir, this.assets[0].relPath))
    const nestedRoot = join(sourceDir, BGE_MODEL_ID)
    const nestedProbe = directProbe?.isFile() ? undefined : await statSafe(join(nestedRoot, this.assets[0].relPath))
    const baseDir = directProbe?.isFile() ? sourceDir : nestedProbe?.isFile() ? nestedRoot : sourceDir

    for (const asset of this.assets) {
      const src = join(baseDir, asset.relPath)
      const stat = await statSafe(src)
      if (!stat?.isFile()) {
        throw new Error(`本地模型目录缺少必要文件: ${asset.relPath}`)
      }
      const staged = join(stageDir, asset.relPath)
      await mkdir(dirname(staged), { recursive: true })
      await copyFile(src, staged)
      if (!(await verifyAssetFile(staged, asset))) {
        throw new Error(`本地模型文件校验失败: ${asset.relPath}`)
      }
    }
  }

  private async stageFromZip(zipPath: string, stageDir: string): Promise<void> {
    await validateZipArchive(zipPath, {
      maxEntries: 500,
      maxUncompressedBytes: MODEL_ZIP_MAX_BYTES,
      maxRatio: 100
    })

    const zip = await yauzl.openPromise(zipPath, { strictFileNames: true, validateEntrySizes: true })
    const seen = new Set<string>()
    try {
      for await (const entry of zip.eachEntry()) {
        const normalized = normalizeZipEntryPath(entry.fileName)
        if (!normalized) continue

        const asset = this.assets.find(
          (item) => normalized === item.relPath || normalized === `${BGE_MODEL_ID}/${item.relPath}`
        )
        if (!asset) continue

        if (seen.has(asset.relPath)) {
          throw new Error(`模型压缩包包含重复文件: ${asset.relPath}`)
        }
        if (entry.uncompressedSize <= 0) {
          throw new Error(`模型压缩包文件为空: ${asset.relPath}`)
        }
        if (asset.expectedBytes !== undefined && entry.uncompressedSize !== asset.expectedBytes) {
          throw new Error(`模型压缩包文件大小无效: ${asset.relPath}`)
        }

        const staged = join(stageDir, asset.relPath)
        await mkdir(dirname(staged), { recursive: true })
        const readStream = await zip.openReadStreamPromise(entry)
        await pipeline(readStream, createWriteStream(staged, { flags: 'wx', mode: 0o600 }))

        if (!(await verifyAssetFile(staged, asset))) {
          throw new Error(`离线模型文件校验失败: ${asset.relPath}`)
        }
        seen.add(asset.relPath)
      }
    } finally {
      zip.close()
    }

    if (seen.size !== this.assets.length) {
      const missing = this.assets.filter((a) => !seen.has(a.relPath)).map((a) => a.relPath)
      throw new Error(`模型压缩包不完整，缺少: ${missing.join(', ')}`)
    }
  }
}
