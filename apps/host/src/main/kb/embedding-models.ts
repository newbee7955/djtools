import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, type Stats } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import yauzl from 'yauzl'
import {
  DEFAULT_LOCAL_EMBEDDING_MODEL_ID,
  isValidLocalEmbeddingModelId,
  type LocalEmbeddingModelId
} from '../../shared/ai-service.ts'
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
const MODEL_ZIP_MAX_BYTES = 1536 * 1024 * 1024
const VERIFIED_MANIFEST_FILE = '.verified.json'

export interface EmbeddingModelAsset {
  relPath: string
  expectedBytes?: number
  sha256?: string
  urls?: string[]
}

export type EmbeddingPoolingMode = 'cls' | 'mean' | 'last_token'
export type EmbeddingPaddingSide = 'left' | 'right'

export interface LocalEmbeddingModelSpec {
  id: LocalEmbeddingModelId
  label: string
  hfRepo: string
  dims: number
  pooling: EmbeddingPoolingMode
  paddingSide: EmbeddingPaddingSide
  ensureEosTokenId?: number
  ensureEosToken?: string
  queryPrefix: string
  maxInputTokens: number
  batchSize: number
  idleUnloadMs: number
  limitCpuThreads: boolean
  ragMinVectorScore: number
  relationMinSimilarity: number
  minRecommendedRamGb: number
  assets: EmbeddingModelAsset[]
}

export type EmbeddingModelState = 'idle' | 'downloading' | 'ready' | 'error'

export interface EmbeddingModelStatus {
  state: EmbeddingModelState
  progress: number
  downloadedBytes: number
  totalBytes: number
  modelId?: string
  currentFile?: string
  error?: string
}

export interface EmbeddingModelManagerOptions {
  modelId?: LocalEmbeddingModelId
  fetchImpl?: typeof fetch
  assets?: EmbeddingModelAsset[]
  idleTimeoutMs?: number
  onProgress?: (status: EmbeddingModelStatus) => void
}

interface VerifiedFileEntry {
  size: number
  mtimeMs: number
  ctimeMs?: number
  sha256: string
}

interface VerifiedManifest {
  version: 1
  modelId: string
  files: Record<string, VerifiedFileEntry>
}

class NonResumableDownloadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NonResumableDownloadError'
  }
}

function hfAssetUrls(hfRepo: string, relPath: string): string[] {
  return [
    `https://hf-mirror.com/${hfRepo}/resolve/main/${relPath}`,
    `https://huggingface.co/${hfRepo}/resolve/main/${relPath}`
  ]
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

const BGE_M3_ASSETS: EmbeddingModelAsset[] = [
  {
    relPath: 'onnx/model_quantized.onnx',
    expectedBytes: 569_694_530,
    sha256: '0826f8c1ab9edf1801db86c61919d4d108e8bfc0b809ec823ad366882ff0b77d',
    urls: hfAssetUrls('Xenova/bge-m3', 'onnx/model_quantized.onnx')
  },
  {
    relPath: 'tokenizer.json',
    expectedBytes: 17_082_821,
    sha256: '6710678b12670bc442b99edc952c4d996ae309a7020c1fa0096dd245c2faf790',
    urls: hfAssetUrls('Xenova/bge-m3', 'tokenizer.json')
  },
  {
    relPath: 'tokenizer_config.json',
    expectedBytes: 1_173,
    sha256: '7e4c1cc848840aeccdd763458c18dd525eb0f795c992e00ebe9c28554e7db2d4',
    urls: hfAssetUrls('Xenova/bge-m3', 'tokenizer_config.json')
  },
  {
    relPath: 'config.json',
    expectedBytes: 770,
    sha256: '734a79bf12d388c1467a4e3ab625f45de7f6906cffcfb93a1eca1787504bed95',
    urls: hfAssetUrls('Xenova/bge-m3', 'config.json')
  }
]

const QWEN3_EMBEDDING_ASSETS: EmbeddingModelAsset[] = [
  {
    relPath: 'onnx/model_quantized.onnx',
    expectedBytes: 613_527_631,
    sha256: '87cd124e0ef1fd1f223ebc283efccbaeac386d0b08344701c46975d0657b591f',
    urls: hfAssetUrls('onnx-community/Qwen3-Embedding-0.6B-ONNX', 'onnx/model_quantized.onnx')
  },
  {
    relPath: 'tokenizer.json',
    expectedBytes: 11_423_705,
    sha256: 'def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a',
    urls: hfAssetUrls('onnx-community/Qwen3-Embedding-0.6B-ONNX', 'tokenizer.json')
  },
  {
    relPath: 'tokenizer_config.json',
    expectedBytes: 9_731,
    sha256: '977648852447cb6587327ff3205b0a84cf2fc9f05621d6c8e88a497caafab2e1',
    urls: hfAssetUrls('onnx-community/Qwen3-Embedding-0.6B-ONNX', 'tokenizer_config.json')
  },
  {
    relPath: 'config.json',
    expectedBytes: 1_576,
    sha256: '66a10929782f3c9a3cd5dec90e2a95c60e05736134a63cd54479eeae80bed175',
    urls: hfAssetUrls('onnx-community/Qwen3-Embedding-0.6B-ONNX', 'config.json')
  }
]

export const LOCAL_EMBEDDING_MODELS: Record<LocalEmbeddingModelId, LocalEmbeddingModelSpec> = {
  'bge-base-zh-v1.5': {
    id: 'bge-base-zh-v1.5',
    label: 'bge-base-zh-v1.5 (768d)',
    hfRepo: 'Xenova/bge-base-zh-v1.5',
    dims: 768,
    pooling: 'cls',
    paddingSide: 'right',
    queryPrefix: BGE_QUERY_PREFIX,
    maxInputTokens: 512,
    batchSize: 32,
    idleUnloadMs: 5 * 60_000,
    limitCpuThreads: false,
    ragMinVectorScore: 0.45,
    relationMinSimilarity: 0.65,
    minRecommendedRamGb: 0,
    assets: DEFAULT_BGE_ASSETS
  },
  'bge-m3': {
    id: 'bge-m3',
    label: 'bge-m3 (1024d)',
    hfRepo: 'Xenova/bge-m3',
    dims: 1024,
    pooling: 'cls',
    paddingSide: 'right',
    queryPrefix: '',
    maxInputTokens: 512,
    batchSize: 2,
    idleUnloadMs: 25 * 60_000,
    limitCpuThreads: true,
    ragMinVectorScore: 0.5,
    relationMinSimilarity: 0.68,
    minRecommendedRamGb: 8,
    assets: BGE_M3_ASSETS
  },
  'qwen3-embedding-0.6b': {
    id: 'qwen3-embedding-0.6b',
    label: 'Qwen3-Embedding-0.6B (1024d)',
    hfRepo: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
    dims: 1024,
    pooling: 'last_token',
    paddingSide: 'left',
    ensureEosTokenId: 151643,
    ensureEosToken: '<|endoftext|>',
    queryPrefix: 'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:',
    maxInputTokens: 512,
    batchSize: 1,
    idleUnloadMs: 25 * 60_000,
    limitCpuThreads: true,
    ragMinVectorScore: 0.5,
    relationMinSimilarity: 0.68,
    minRecommendedRamGb: 8,
    assets: QWEN3_EMBEDDING_ASSETS
  }
}

export function getLocalEmbeddingModelSpec(modelId?: string): LocalEmbeddingModelSpec {
  if (isValidLocalEmbeddingModelId(modelId)) {
    return LOCAL_EMBEDDING_MODELS[modelId]
  }
  return LOCAL_EMBEDDING_MODELS[DEFAULT_LOCAL_EMBEDDING_MODEL_ID]
}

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

async function verifyAssetFile(
  filePath: string,
  asset: EmbeddingModelAsset
): Promise<{ ok: boolean; sha256?: string }> {
  const stat = await statSafe(filePath)
  if (!stat?.isFile() || stat.size <= 0) return { ok: false }
  if (asset.expectedBytes !== undefined && stat.size !== asset.expectedBytes) return { ok: false }
  const actual = await computeSha256(filePath)
  if (asset.sha256 !== undefined && actual !== asset.sha256.toLowerCase()) {
    return { ok: false }
  }
  return { ok: true, sha256: actual }
}

function normalizeZipEntryPath(rawName: string): string | null {
  const normalized = rawName.replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || normalized.endsWith('/')) return null
  const parts = normalized.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) return null
  return posix.normalize(normalized)
}

function parseContentRangeHeader(header: string | null): { start: number; end: number; total?: number } | null {
  if (!header) return null
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim())
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  const total = match[3] === '*' ? undefined : Number(match[3])
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null
  if (total !== undefined && (!Number.isFinite(total) || total <= 0)) return null
  return { start, end, total }
}

/**
 * Manages local on-demand download, HTTP Range resume, persistent verification cache,
 * and offline import for built-in quantized ONNX embedding models.
 */
export class EmbeddingModelManager {
  private readonly modelsBaseDir: string
  private readonly spec: LocalEmbeddingModelSpec
  private readonly fetchImpl: typeof fetch
  private readonly assets: EmbeddingModelAsset[]
  private readonly idleTimeoutMs: number
  private readonly defaultProgressCb?: (status: EmbeddingModelStatus) => void

  private readonly verifiedCache = new Map<string, { stamp: string; ok: boolean }>()
  private diskManifest: VerifiedManifest | null | undefined = undefined
  private activeDownload: { controller: AbortController; promise: Promise<void> } | null = null
  private downloadListeners = new Set<(status: EmbeddingModelStatus) => void>()
  private importing = false
  private currentStatus: EmbeddingModelStatus | null = null
  private lastError: string | undefined

  constructor(modelsBaseDir: string, options?: EmbeddingModelManagerOptions) {
    this.modelsBaseDir = modelsBaseDir
    this.spec = getLocalEmbeddingModelSpec(options?.modelId)
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch
    const sourceAssets = options?.assets ?? this.spec.assets
    this.assets = sourceAssets.map((a) => ({
      ...a,
      urls:
        a.urls && a.urls.length > 0
          ? [...a.urls]
          : this.spec.id === BGE_MODEL_ID
            ? defaultAssetUrls(a.relPath)
            : hfAssetUrls(this.spec.hfRepo, a.relPath)
    }))
    this.idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.defaultProgressCb = options?.onProgress
  }

  /** Return the model ID managed by this instance. */
  getModelId(): LocalEmbeddingModelId {
    return this.spec.id
  }

  /** Return the local directory path for the managed model. */
  getModelDir(): string {
    return join(this.modelsBaseDir, this.spec.id)
  }

  private verifiedManifestPath(): string {
    return join(this.getModelDir(), VERIFIED_MANIFEST_FILE)
  }

  private targetPath(asset: EmbeddingModelAsset): string {
    return join(this.getModelDir(), asset.relPath)
  }

  private partPath(asset: EmbeddingModelAsset): string {
    return `${this.targetPath(asset)}.part`
  }

  private candidateRootPrefixes(): string[] {
    const repoBase = this.spec.hfRepo.split('/').pop() ?? ''
    const list: string[] = [this.spec.id]
    if (repoBase && repoBase !== this.spec.id) {
      list.push(repoBase)
    }
    return list
  }

  private async loadDiskManifest(): Promise<VerifiedManifest | null> {
    if (this.diskManifest !== undefined) {
      return this.diskManifest
    }
    try {
      const raw = await readFile(this.verifiedManifestPath(), 'utf8')
      const parsed = JSON.parse(raw) as Partial<VerifiedManifest>
      if (parsed?.version === 1 && parsed.modelId === this.spec.id && parsed.files && typeof parsed.files === 'object') {
        this.diskManifest = {
          version: 1,
          modelId: this.spec.id,
          files: { ...parsed.files }
        }
        return this.diskManifest
      }
    } catch {
      // Missing or invalid manifest; fall back to full verification
    }
    this.diskManifest = null
    return null
  }

  private async saveDiskManifest(files: Record<string, VerifiedFileEntry>): Promise<void> {
    const manifest: VerifiedManifest = {
      version: 1,
      modelId: this.spec.id,
      files
    }
    this.diskManifest = manifest
    const target = this.verifiedManifestPath()
    const temp = `${target}.${Date.now()}.tmp`
    try {
      await mkdir(this.getModelDir(), { recursive: true })
      await writeFile(temp, JSON.stringify(manifest, null, 2), 'utf8')
      await rename(temp, target)
    } catch {
      await rm(temp, { force: true }).catch(() => {})
    }
  }

  private async recordVerifiedAsset(asset: EmbeddingModelAsset, stat: Stats, sha256: string): Promise<void> {
    const existing = (await this.loadDiskManifest()) ?? {
      version: 1 as const,
      modelId: this.spec.id,
      files: {}
    }
    const nextFiles: Record<string, VerifiedFileEntry> = {
      ...existing.files,
      [asset.relPath]: {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        sha256: sha256.toLowerCase()
      }
    }
    await this.saveDiskManifest(nextFiles)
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

    const manifest = await this.loadDiskManifest()
    const entry = manifest?.files[asset.relPath]
    if (
      entry &&
      entry.size === stat.size &&
      Math.abs(entry.mtimeMs - stat.mtimeMs) < 0.5 &&
      (entry.ctimeMs === undefined || Math.abs(entry.ctimeMs - stat.ctimeMs) < 0.5) &&
      (!asset.sha256 || entry.sha256 === asset.sha256.toLowerCase())
    ) {
      this.verifiedCache.set(asset.relPath, { stamp, ok: true })
      return true
    }

    const verified = await verifyAssetFile(filePath, asset).catch(() => ({ ok: false as const, sha256: undefined }))
    this.verifiedCache.set(asset.relPath, { stamp, ok: verified.ok })
    if (verified.ok && verified.sha256) {
      await this.recordVerifiedAsset(asset, stat, verified.sha256)
    }
    return verified.ok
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
      return { ...this.currentStatus, modelId: this.spec.id }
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
        totalBytes: totalBytes || downloadedBytes,
        modelId: this.spec.id
      }
    }

    if (this.lastError) {
      return {
        state: 'error',
        progress: totalBytes > 0 ? Math.min(0.99, downloadedBytes / totalBytes) : 0,
        downloadedBytes,
        totalBytes,
        modelId: this.spec.id,
        error: this.lastError
      }
    }

    return {
      state: 'idle',
      progress: totalBytes > 0 ? Math.min(0.99, downloadedBytes / totalBytes) : 0,
      downloadedBytes,
      totalBytes,
      modelId: this.spec.id
    }
  }

  private emitProgress(status: EmbeddingModelStatus): void {
    this.currentStatus = { ...status, modelId: this.spec.id }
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
          throw new Error(
            `磁盘空间不足：模型需要约 ${Math.ceil(requiredBytes / 1024 / 1024)}MB，可用 ${Math.floor(freeBytes / 1024 / 1024)}MB`
          )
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

      const urls = asset.urls ?? (this.spec.id === BGE_MODEL_ID ? defaultAssetUrls(asset.relPath) : hfAssetUrls(this.spec.hfRepo, asset.relPath))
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

    let existingPartBytes = 0
    const existingStat = await statSafe(part)
    if (existingStat?.isFile() && existingStat.size > 0) {
      if (asset.expectedBytes !== undefined && existingStat.size >= asset.expectedBytes) {
        await rm(part, { force: true })
      } else {
        existingPartBytes = existingStat.size
      }
    } else if (existingStat) {
      await rm(part, { force: true })
    }

    const performFetch = async (resumeFrom: number): Promise<number> => {
      const idle = new AbortController()
      const timer = setTimeout(() => idle.abort(new Error('模型下载超时')), this.idleTimeoutMs)
      const combined = AbortSignal.any([signal, idle.signal])

      let bytesWritten = 0
      let preservedBytes = resumeFrom
      let isAppend = false

      try {
        const fetchInit: RequestInit = { signal: combined, credentials: 'omit' }
        if (resumeFrom > 0) {
          fetchInit.headers = { Range: `bytes=${resumeFrom}-` }
        }
        const res = await this.fetchImpl(url, fetchInit)

        if (res.status === 416 && resumeFrom > 0) {
          await res.body?.cancel().catch(() => {})
          preservedBytes = 0
          await rm(part, { force: true })
          clearTimeout(timer)
          return performFetch(0)
        }

        if (!res.ok || !res.body) {
          await res.body?.cancel().catch(() => {})
          const err = new Error(`模型下载失败（HTTP ${res.status}）`)
          if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
            throw new NonResumableDownloadError(err.message)
          }
          throw err
        }

        let contentRangeTotal: number | undefined
        if (resumeFrom > 0 && res.status === 206) {
          const parsedRange = parseContentRangeHeader(res.headers.get('content-range'))
          if (parsedRange && parsedRange.start !== resumeFrom) {
            await res.body?.cancel().catch(() => {})
            preservedBytes = 0
            await rm(part, { force: true })
            clearTimeout(timer)
            return performFetch(0)
          }
          isAppend = true
          bytesWritten = resumeFrom
          contentRangeTotal = parsedRange?.total
        } else if (resumeFrom > 0) {
          preservedBytes = 0
          await rm(part, { force: true })
          isAppend = false
          bytesWritten = 0
        }

        const contentLength = Number(res.headers.get('content-length') ?? 0)
        const inferredTotal =
          contentRangeTotal ??
          (Number.isFinite(contentLength) && contentLength > 0
            ? (isAppend ? bytesWritten + contentLength : contentLength)
            : asset.expectedBytes ?? 0)
        onChunk(bytesWritten, inferredTotal)

        const hash = !isAppend && asset.sha256 ? createHash('sha256') : null
        const tracker = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            timer.refresh()
            bytesWritten += chunk.length
            if (asset.expectedBytes !== undefined && bytesWritten > asset.expectedBytes) {
              callback(new NonResumableDownloadError(`模型文件大小超出预期: ${asset.relPath}`))
              return
            }
            hash?.update(chunk)
            onChunk(bytesWritten, inferredTotal)
            callback(null, chunk)
          }
        })

        await pipeline(
          Readable.fromWeb(res.body as unknown as NodeWebReadableStream<Uint8Array>),
          tracker,
          createWriteStream(part, { flags: isAppend ? 'a' : 'w', mode: 0o600 }),
          { signal: combined }
        )

        signal.throwIfAborted()

        if (bytesWritten <= 0) {
          throw new NonResumableDownloadError(`模型文件为空: ${asset.relPath}`)
        }
        if (asset.expectedBytes !== undefined && bytesWritten !== asset.expectedBytes) {
          throw new NonResumableDownloadError(`模型文件大小不匹配: ${asset.relPath}`)
        }

        const finalDigest = hash ? hash.digest('hex') : await computeSha256(part)
        if (asset.sha256 && finalDigest !== asset.sha256.toLowerCase()) {
          throw new NonResumableDownloadError(`模型文件 SHA-256 校验失败: ${asset.relPath}`)
        }

        await rename(part, target)
        this.verifiedCache.delete(asset.relPath)
        const finalStat = await statSafe(target)
        if (finalStat) {
          await this.recordVerifiedAsset(asset, finalStat, finalDigest)
        }
        return bytesWritten
      } catch (err) {
        const retainedBytes = Math.max(bytesWritten, preservedBytes)
        const shouldDeletePart =
          signal.aborted ||
          err instanceof NonResumableDownloadError ||
          retainedBytes <= 0 ||
          (asset.expectedBytes !== undefined && retainedBytes >= asset.expectedBytes)
        if (shouldDeletePart) {
          await rm(part, { force: true }).catch(() => {})
        }
        throw err
      } finally {
        clearTimeout(timer)
      }
    }

    return performFetch(existingPartBytes)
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
      const verifiedDigests = new Map<string, string>()

      if (sourceStat.isDirectory()) {
        await this.stageFromDirectory(sourcePath, stageDir, verifiedDigests)
      } else if (sourceStat.isFile() && sourcePath.toLowerCase().endsWith('.zip')) {
        await this.stageFromZip(sourcePath, stageDir, verifiedDigests)
      } else {
        throw new Error('仅支持导入本地模型目录或 .zip 压缩包')
      }

      await mkdir(this.getModelDir(), { recursive: true })
      const nextManifestFiles: Record<string, VerifiedFileEntry> = {}
      for (const asset of this.assets) {
        const target = this.targetPath(asset)
        await mkdir(dirname(target), { recursive: true })
        await rename(join(stageDir, asset.relPath), target)
        await rm(this.partPath(asset), { force: true })
        this.verifiedCache.delete(asset.relPath)
        const targetStat = await statSafe(target)
        const digest = verifiedDigests.get(asset.relPath)
        if (targetStat && digest) {
          nextManifestFiles[asset.relPath] = {
            size: targetStat.size,
            mtimeMs: targetStat.mtimeMs,
            ctimeMs: targetStat.ctimeMs,
            sha256: digest
          }
        }
      }
      if (Object.keys(nextManifestFiles).length === this.assets.length) {
        await this.saveDiskManifest(nextManifestFiles)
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

  private async stageFromDirectory(
    sourceDir: string,
    stageDir: string,
    verifiedDigests: Map<string, string>
  ): Promise<void> {
    let baseDir = sourceDir
    const directProbe = await statSafe(join(sourceDir, this.assets[0].relPath))
    if (!directProbe?.isFile()) {
      for (const prefix of this.candidateRootPrefixes()) {
        const candidate = join(sourceDir, prefix)
        const probe = await statSafe(join(candidate, this.assets[0].relPath))
        if (probe?.isFile()) {
          baseDir = candidate
          break
        }
      }
    }

    for (const asset of this.assets) {
      const src = join(baseDir, asset.relPath)
      const stat = await statSafe(src)
      if (!stat?.isFile()) {
        throw new Error(`本地模型目录缺少必要文件: ${asset.relPath}`)
      }
      const staged = join(stageDir, asset.relPath)
      await mkdir(dirname(staged), { recursive: true })
      await copyFile(src, staged)
      const verified = await verifyAssetFile(staged, asset)
      if (!verified.ok) {
        throw new Error(`本地模型文件校验失败: ${asset.relPath}`)
      }
      if (verified.sha256) {
        verifiedDigests.set(asset.relPath, verified.sha256)
      }
    }
  }

  private async stageFromZip(
    zipPath: string,
    stageDir: string,
    verifiedDigests: Map<string, string>
  ): Promise<void> {
    await validateZipArchive(zipPath, {
      maxEntries: 500,
      maxUncompressedBytes: MODEL_ZIP_MAX_BYTES,
      maxRatio: 100
    })

    const prefixes = this.candidateRootPrefixes()
    const zip = await yauzl.openPromise(zipPath, { strictFileNames: true, validateEntrySizes: true })
    const seen = new Set<string>()
    try {
      for await (const entry of zip.eachEntry()) {
        const normalized = normalizeZipEntryPath(entry.fileName)
        if (!normalized) continue

        const asset = this.assets.find(
          (item) =>
            normalized === item.relPath || prefixes.some((prefix) => normalized === `${prefix}/${item.relPath}`)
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

        const verified = await verifyAssetFile(staged, asset)
        if (!verified.ok) {
          throw new Error(`离线模型文件校验失败: ${asset.relPath}`)
        }
        if (verified.sha256) {
          verifiedDigests.set(asset.relPath, verified.sha256)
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
