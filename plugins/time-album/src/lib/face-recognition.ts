import * as ort from 'onnxruntime-web/wasm'
import { getModelFile, isFaceModelReady } from './face-model-storage'
import {
  ARCFACE_INPUT_SIZE,
  SCRFD_INPUT_SIZE,
  decodeScrfdOutputs,
  l2Normalize,
  rgbaToScrfdTensor,
  warpFaceToArcFaceTensor
} from './face-align'

const DET_MODEL_FILE = 'det_500m.onnx'
const REC_MODEL_FILE = 'w600k_mbf.onnx'
const DET_SCORE_THRESHOLD = 0.52
const DET_IOU_THRESHOLD = 0.4
const MIN_FACE_WORK_PX = 28
const MIN_EYE_DIST_WORK_PX = 12

let detSession: ort.InferenceSession | null = null
let recSession: ort.InferenceSession | null = null
let modelLoadPromise: Promise<boolean> | null = null
let customWasmPaths: string | null = null

export function setFaceWasmPaths(paths: string): void {
  customWasmPaths = paths
}

function configureOrtWasm(): void {
  ort.env.wasm.numThreads = 1
  ort.env.wasm.proxy = false
  if (customWasmPaths) {
    ort.env.wasm.wasmPaths = customWasmPaths
  } else if (typeof globalThis.location?.href === 'string') {
    ort.env.wasm.wasmPaths = new URL('/album-assets/', globalThis.location.href).href
  }
}

/**
 * Load InsightFace SCRFD (det_500m) + ArcFace (w600k_mbf) ONNX models directly from IndexedDB.
 * 100% offline inference via local ONNX Runtime WASM assets.
 */
export async function loadFaceApiModels(): Promise<boolean> {
  if (detSession && recSession) return true
  if (modelLoadPromise) return modelLoadPromise

  modelLoadPromise = (async () => {
    const ready = await isFaceModelReady()
    if (!ready) {
      throw new Error('离线人脸识别模型尚未下载，请先点击下载模型文件')
    }

    configureOrtWasm()

    const [detBuffer, recBuffer] = await Promise.all([
      getModelFile(DET_MODEL_FILE),
      getModelFile(REC_MODEL_FILE)
    ])
    if (!detBuffer) throw new Error(`离线模型文件缺失: ${DET_MODEL_FILE}`)
    if (!recBuffer) throw new Error(`离线模型文件缺失: ${REC_MODEL_FILE}`)

    const options: ort.InferenceSession.SessionOptions = {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    }

    console.log('[FaceAI] 正在装载 InsightFace SCRFD 人脸检测模型...')
    const det = await ort.InferenceSession.create(new Uint8Array(detBuffer), options)
    console.log('[FaceAI] 正在装载 InsightFace ArcFace 512 维识别模型...')
    const rec = await ort.InferenceSession.create(new Uint8Array(recBuffer), options)

    detSession = det
    recSession = rec
    console.log('[FaceAI] ✅ InsightFace ONNX 人脸识别模型就绪')
    return true
  })()

  try {
    return await Promise.race([
      modelLoadPromise,
      new Promise<boolean>((_, reject) =>
        setTimeout(() => reject(new Error('模型加载超时（超过30秒），请检查本地存储或重试')), 30000)
      )
    ])
  } catch (err) {
    modelLoadPromise = null
    detSession = null
    recSession = null
    throw err
  }
}

export interface DetectedFace {
  box: { x: number; y: number; width: number; height: number }
  descriptor: Float32Array
  score: number
}

function decodeFaceImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    const finish = (error?: Error) => {
      clearTimeout(timer)
      img.onload = null
      img.onerror = null
      if (error) {
        img.removeAttribute('src')
        reject(error)
      } else {
        resolve(img)
      }
    }
    const timer = setTimeout(() => finish(new Error('图片加载超时')), 10000)
    if (/^https?:/i.test(src)) img.crossOrigin = 'anonymous'
    img.onload = () => finish()
    img.onerror = () => finish(new Error('图片加载失败，无法进行面部检测'))
    img.src = src
  })
}

/** Detect every face separately, returning boxes in original image coordinates and 512-d L2-normalized ArcFace embeddings. */
export async function detectFacesInImage(
  imgOrDataUrl: HTMLImageElement | string,
  preview?: () => Promise<string | undefined>
): Promise<DetectedFace[]> {
  await loadFaceApiModels()
  const det = detSession
  const rec = recSession
  if (!det || !rec) throw new Error('离线人脸识别模型尚未就绪')

  let image: HTMLImageElement
  if (typeof imgOrDataUrl === 'string') {
    try {
      image = await decodeFaceImage(imgOrDataUrl)
    } catch (error) {
      const fallback = await preview?.()
      if (!fallback || fallback === imgOrDataUrl) throw error
      image = await decodeFaceImage(fallback)
    }
  } else {
    image = imgOrDataUrl
  }

  const origWidth = image.naturalWidth || image.width
  const origHeight = image.naturalHeight || image.height
  if (!origWidth || !origHeight) return []

  const srcCanvas = document.createElement('canvas')
  const detCanvas = document.createElement('canvas')
  try {
    // Bound working canvas to 1600px max side for crisp 112x112 alignment crops without excess memory
    const workScale = Math.min(1, 1600 / Math.max(origWidth, origHeight))
    const workW = Math.max(1, Math.round(origWidth * workScale))
    const workH = Math.max(1, Math.round(origHeight * workScale))
    srcCanvas.width = workW
    srcCanvas.height = workH
    const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true })
    if (!srcCtx) throw new Error('无法创建人脸识别画布')
    srcCtx.drawImage(image, 0, 0, workW, workH)
    if (typeof imgOrDataUrl === 'string') image.removeAttribute('src')

    // Letterbox into 640x640 for SCRFD det_500m
    const detScale = Math.min(SCRFD_INPUT_SIZE / workW, SCRFD_INPUT_SIZE / workH)
    const resizedW = Math.max(1, Math.round(workW * detScale))
    const resizedH = Math.max(1, Math.round(workH * detScale))
    detCanvas.width = SCRFD_INPUT_SIZE
    detCanvas.height = SCRFD_INPUT_SIZE
    const detCtx = detCanvas.getContext('2d', { willReadFrequently: true })
    if (!detCtx) throw new Error('无法创建人脸检测画布')
    detCtx.fillStyle = '#000000'
    detCtx.fillRect(0, 0, SCRFD_INPUT_SIZE, SCRFD_INPUT_SIZE)
    detCtx.drawImage(srcCanvas, 0, 0, workW, workH, 0, 0, resizedW, resizedH)

    const detRgba = detCtx.getImageData(0, 0, SCRFD_INPUT_SIZE, SCRFD_INPUT_SIZE).data
    const detTensorData = rgbaToScrfdTensor(detRgba, SCRFD_INPUT_SIZE)
    const detInput = new ort.Tensor('float32', detTensorData, [1, 3, SCRFD_INPUT_SIZE, SCRFD_INPUT_SIZE])

    let rawDetections
    let detOutputs: ort.InferenceSession.OnnxValueMapType | null = null
    try {
      detOutputs = await det.run({ [det.inputNames[0]]: detInput })
      const tensorMap: Record<string, { dims: readonly number[]; data: Float32Array }> = {}
      for (const name of Object.keys(detOutputs)) {
        const v = detOutputs[name] as ort.Tensor
        tensorMap[name] = { dims: v.dims, data: v.data as Float32Array }
      }
      rawDetections = decodeScrfdOutputs(
        tensorMap,
        SCRFD_INPUT_SIZE,
        detScale,
        workW,
        workH,
        DET_SCORE_THRESHOLD,
        DET_IOU_THRESHOLD
      )
    } finally {
      detInput.dispose()
      if (detOutputs) {
        for (const name of Object.keys(detOutputs)) {
          (detOutputs[name] as ort.Tensor).dispose()
        }
      }
    }

    if (rawDetections.length === 0) return []

    const srcRgba = srcCtx.getImageData(0, 0, workW, workH).data
    const results: DetectedFace[] = []
    const scaleX = origWidth / workW
    const scaleY = origHeight / workH

    for (const face of rawDetections) {
      // Skip tiny/blurry background crowd faces that cannot yield stable 512-d identities
      if (Math.min(face.box.width, face.box.height) < MIN_FACE_WORK_PX) continue
      const eyeDx = face.landmarks[1][0] - face.landmarks[0][0]
      const eyeDy = face.landmarks[1][1] - face.landmarks[0][1]
      if (Math.hypot(eyeDx, eyeDy) < MIN_EYE_DIST_WORK_PX) continue

      const aligned = warpFaceToArcFaceTensor(srcRgba, workW, workH, face.landmarks)
      const recInput = new ort.Tensor('float32', aligned, [1, 3, ARCFACE_INPUT_SIZE, ARCFACE_INPUT_SIZE])
      let recOutputs: ort.InferenceSession.OnnxValueMapType | null = null
      try {
        recOutputs = await rec.run({ [rec.inputNames[0]]: recInput })
        const outTensor = recOutputs[rec.outputNames[0]]
        const descriptor = l2Normalize(outTensor.data as Float32Array)
        results.push({
          box: {
            x: Math.round(face.box.x * scaleX),
            y: Math.round(face.box.y * scaleY),
            width: Math.round(face.box.width * scaleX),
            height: Math.round(face.box.height * scaleY)
          },
          descriptor,
          score: face.score
        })
      } finally {
        recInput.dispose()
        if (recOutputs) {
          for (const name of Object.keys(recOutputs)) {
            (recOutputs[name] as ort.Tensor).dispose()
          }
        }
      }
    }

    return results
  } finally {
    if (typeof imgOrDataUrl === 'string') image.removeAttribute('src')
    srcCanvas.width = srcCanvas.height = 0
    detCanvas.width = detCanvas.height = 0
  }
}
