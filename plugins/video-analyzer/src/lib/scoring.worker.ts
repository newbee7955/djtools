import { FilesetResolver, UniversalEmbedder } from '@mediapipe/tasks-retrieval'
import {
  hammingDistance,
  mmrSelect,
  normalize,
  relevance,
  textSimilarity,
  type FrameCandidate
} from './scoring'

interface IncomingFrame {
  file: string
  timestamp: number
  dataUrl: string
  scene: number
}

interface Request {
  frames: IncomingFrame[]
  budget: number
  assetsUrl: string
  lambda: number
  /** full：OCR + 语义向量；fast：仅感知哈希 + 清晰度 */
  mode?: 'full' | 'fast'
}

const scope = self as unknown as {
  postMessage: (message: unknown) => void
  onmessage: ((event: MessageEvent<Request>) => void) | null
}

function bitmapToGray(
  bitmap: ImageBitmap,
  context: OffscreenCanvasRenderingContext2D,
  width: number,
  height: number
): Float32Array {
  context.drawImage(bitmap, 0, 0, width, height)
  const { data } = context.getImageData(0, 0, width, height)
  const gray = new Float32Array(width * height)
  for (let i = 0; i < width * height; i++) {
    gray[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]
  }
  return gray
}

function dHash(gray: Float32Array, width = 9, height = 8): bigint {
  let hash = 0n
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width - 1; x++) {
      hash <<= 1n
      if (gray[y * width + x] > gray[y * width + x + 1]) hash |= 1n
    }
  }
  return hash
}

function laplacianVariance(gray: Float32Array, width: number, height: number): number {
  let sum = 0
  let sumSq = 0
  let count = 0
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x
      const value = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - width] - gray[i + width]
      sum += value
      sumSq += value * value
      count++
    }
  }
  if (count === 0) return 0
  const mean = sum / count
  return Math.max(0, sumSq / count - mean * mean)
}

let ocrEngine: any | undefined
let ocrUnavailable = false
async function recognize(assetsUrl: string, dataUrl: string): Promise<string> {
  if (ocrUnavailable) return ''
  try {
    if (!ocrEngine) {
      const { createWorker } = await import('tesseract.js')
      // 语言包与引擎由宿主共享池分发，首次访问会触发既有下载确认
      const probe = await fetch(assetsUrl + 'chi_sim.traineddata.gz')
      if (!probe.ok) {
        ocrUnavailable = true
        return ''
      }
      await probe.body?.cancel()
      ocrEngine = await createWorker('chi_sim+eng', 1, {
        workerPath: assetsUrl + 'ocr-worker.js',
        workerBlobURL: false,
        corePath: assetsUrl + 'tesseract-core-simd-lstm.wasm.js',
        langPath: assetsUrl.replace(/\/$/, ''),
        cacheMethod: 'none'
      })
    }
    const result = await ocrEngine.recognize(dataUrl)
    return String(result?.data?.text ?? '')
  } catch {
    ocrEngine = undefined
    ocrUnavailable = true
    return ''
  }
}

let embedder: Promise<UniversalEmbedder | undefined> | undefined
let embedderUnavailable = false
async function embed(assetsUrl: string, blob: Blob | null, dataUrl: string): Promise<Float32Array | undefined> {
  if (embedderUnavailable) return undefined
  try {
    embedder ??= (async () => {
      const root = assetsUrl.replace(/\/$/, '')
      const wasm = await FilesetResolver.forRetrievalTasks(root)
      const response = await fetch(root + '/visual.litertlm')
      if (!response.ok) return undefined
      const modelAssetBuffer = new Uint8Array(await response.arrayBuffer())
      return UniversalEmbedder.createFromOptions(wasm, {
        baseOptions: { modelAssetBuffer, delegate: 'CPU' },
        l2Normalize: true
      })
    })()
    const engine = await embedder
    if (!engine) {
      embedder = undefined
      embedderUnavailable = true
      return undefined
    }
    const bytes = new Uint8Array(await (blob ? blob.arrayBuffer() : (await fetch(dataUrl)).arrayBuffer()))
    const output = await engine.embedImage(bytes)
    const vector = output.embeddings[0]?.floatEmbedding
    if (!vector?.length) return undefined
    return new Float32Array(vector)
  } catch {
    embedder = undefined
    embedderUnavailable = true
    return undefined
  }
}

async function run(request: Request): Promise<void> {
  const { frames, budget, assetsUrl, lambda } = request
  const mode: 'full' | 'fast' = request.mode === 'fast' ? 'fast' : 'full'
  // 快速模式没有 OCR 信号，权重转移到场景/清晰度/哈希上，避免分数被固定 0.25 的 OCR 项拉低
  const weights =
    mode === 'fast'
      ? { scene: 0.45, ocr: 0, sharpness: 0.35, perceptualDiff: 0.2 }
      : { scene: 0.35, ocr: 0.25, sharpness: 0.25, perceptualDiff: 0.15 }
  const total = frames.length
  const hashes: (bigint | undefined)[] = []
  const sharpness: number[] = []
  const ocrText: string[] = []
  const embeddings: (Float32Array | undefined)[] = []
  const startedAt = Date.now()
  let skipped = 0

  ocrUnavailable = false
  embedderUnavailable = false
  const smallCanvas = new OffscreenCanvas(9, 8)
  const smallCtx = smallCanvas.getContext('2d')
  const largeCanvas = new OffscreenCanvas(128, 72)
  const largeCtx = largeCanvas.getContext('2d')

  for (let index = 0; index < total; index++) {
    const frame = frames[index]
    // 每帧只 fetch + 解码一次，复用同一个 ImageBitmap 计算 dHash 与清晰度
    let blob: Blob | null = null
    let bitmap: ImageBitmap | null = null
    try {
      blob = await (await fetch(frame.dataUrl)).blob()
      bitmap = await createImageBitmap(blob)
      hashes[index] = smallCtx ? dHash(bitmapToGray(bitmap, smallCtx, 9, 8)) : undefined
      sharpness[index] = largeCtx
        ? laplacianVariance(bitmapToGray(bitmap, largeCtx, 128, 72), 128, 72)
        : 0
    } catch {
      hashes[index] = undefined
      sharpness[index] = 0
    } finally {
      bitmap?.close?.()
    }

    if (mode === 'fast') {
      // 快速模式：只算 pHash 与清晰度，跳过 OCR 与向量（省 90% 以上耗时）
      ocrText[index] = ''
      embeddings[index] = undefined
    } else {
      // 近重复帧（与上一帧哈希几乎相同）直接复用上一帧的 OCR/向量，跳过最贵的两次推理
      const previousHash = index > 0 ? hashes[index - 1] : undefined
      const nearDuplicate =
        previousHash !== undefined && hashes[index] !== undefined && hammingDistance(previousHash, hashes[index]!) <= 2
      if (nearDuplicate) {
        skipped++
        ocrText[index] = ocrText[index - 1] ?? ''
        embeddings[index] = embeddings[index - 1]
      } else {
        ocrText[index] = await recognize(assetsUrl, frame.dataUrl)
        embeddings[index] = await embed(assetsUrl, blob, frame.dataUrl)
      }
    }

    const elapsed = Date.now() - startedAt
    const etaSeconds = index > 0 ? Math.round((elapsed / (index + 1)) * (total - index - 1) / 1000) : 0
    scope.postMessage({ type: 'progress', done: index + 1, total, etaSeconds, skipped })
  }

  const sharpNorm = normalize(sharpness)
  const candidates: FrameCandidate[] = frames.map((frame, index) => {
    const previousText = index > 0 ? ocrText[index - 1] : ''
    const ocrNovel = index === 0 ? 1 : 1 - textSimilarity(previousText, ocrText[index])
    const previousHash = index > 0 ? hashes[index - 1] : undefined
    const perceptualDiff =
      previousHash !== undefined && hashes[index] !== undefined
        ? hammingDistance(previousHash, hashes[index]!) / 64
        : index === 0
          ? 1
          : 0.5
    return {
      file: frame.file,
      timestamp: frame.timestamp,
      hash: hashes[index],
      embedding: embeddings[index],
      signals: {
        scene: Math.max(0, Math.min(1, frame.scene)),
        ocrNovel: Math.max(0, Math.min(1, ocrNovel)),
        sharpness: sharpNorm[index] ?? 0.5,
        perceptualDiff: Math.max(0, Math.min(1, perceptualDiff))
      }
    }
  })

  const selected = mmrSelect(candidates, budget, lambda, weights)
  const selectedSet = new Set(selected.map((item) => item.file))
  scope.postMessage({
    type: 'done',
    selected,
    scores: candidates.map((candidate) => ({
      file: candidate.file,
      timestamp: candidate.timestamp,
      score: Number(relevance(candidate, weights).toFixed(4)),
      selected: selectedSet.has(candidate.file),
      signals: {
        ocrNovel: candidate.signals.ocrNovel > 0.35,
        dupOf: null
      }
    })),
    capabilities: {
      ocr: ocrText.some((text) => text.length > 0),
      embedding: embeddings.some((vector) => Boolean(vector))
    }
  })
}

scope.onmessage = (event: MessageEvent<Request>) => {
  if (!event.data || !Array.isArray(event.data.frames)) return
  void run(event.data).catch((err) => {
    scope.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err || '帧打分失败')
    })
  })
}
