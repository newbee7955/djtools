import * as faceapi from '@vladmandic/face-api'
import { getModelFile, isFaceModelReady } from './face-model-storage'

// Track loaded state
let isLoaded = false
let modelLoadPromise: Promise<boolean> | null = null

/**
 * Load weights of a NeuralNetwork directly from IndexedDB ArrayBuffers
 * using TensorFlow.js official weightsLoaderFactory (100% offline, zero network / DNS calls)
 */
async function loadNetFromIndexedDB(net: any, manifestFileName: string): Promise<void> {
  if (net.isLoaded) {
    return
  }

  const manifestBuffer = await getModelFile(manifestFileName)
  if (!manifestBuffer) {
    throw new Error(`离线模型配置文件缺失: ${manifestFileName}`)
  }

  const manifestText = new TextDecoder('utf-8').decode(manifestBuffer)
  const manifest = JSON.parse(manifestText)

  const weightsLoader = (faceapi.tf.io as any).weightsLoaderFactory(async (filePaths: string[]) => {
    return Promise.all(
      filePaths.map(async (fp: string) => {
        const basename = fp.split('/').pop() || fp
        const binBuffer = await getModelFile(basename)
        if (!binBuffer) {
          throw new Error(`离线模型权重文件缺失: ${basename}`)
        }
        return binBuffer
      })
    )
  })

  const weightMap = await weightsLoader(manifest, '')
  net.loadFromWeightMap(weightMap)
}

/**
 * Load face-api neural network weights directly from IndexedDB
 */
export async function loadFaceApiModels(): Promise<boolean> {
  if (
    isLoaded &&
    faceapi.nets.tinyFaceDetector.isLoaded &&
    faceapi.nets.faceLandmark68TinyNet.isLoaded &&
    faceapi.nets.faceRecognitionNet.isLoaded
  ) {
    return true
  }

  if (modelLoadPromise) return modelLoadPromise

  modelLoadPromise = (async () => {
    const ready = await isFaceModelReady()
    if (!ready) {
      throw new Error('离线人脸识别模型尚未下载，请先点击下载模型文件')
    }

    console.log('[FaceAI] 正在装载 TinyFaceDetector 离线人脸检测模型...')
    await loadNetFromIndexedDB(
      faceapi.nets.tinyFaceDetector,
      'tiny_face_detector_model-weights_manifest.json'
    )

    console.log('[FaceAI] 正在装载 FaceLandmark68TinyNet 离线关键点模型...')
    await loadNetFromIndexedDB(
      faceapi.nets.faceLandmark68TinyNet,
      'face_landmark_68_tiny_model-weights_manifest.json'
    )

    console.log('[FaceAI] 正在装载 FaceRecognitionNet 离线人脸识别特征模型...')
    await loadNetFromIndexedDB(
      faceapi.nets.faceRecognitionNet,
      'face_recognition_model-weights_manifest.json'
    )

    isLoaded = true
    console.log('[FaceAI] ✅ 离线深度人脸神经网络模型全部就绪！')
    return true
  })()

  try {
    // 10s maximum safety timeout
    return await Promise.race([
      modelLoadPromise,
      new Promise<boolean>((_, reject) =>
        setTimeout(() => reject(new Error('模型加载超时（超过10秒），请检查本地存储或重试')), 10000)
      )
    ])
  } catch (err) {
    modelLoadPromise = null
    isLoaded = false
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

/** Detect every face separately, returning boxes in the original image coordinates. */
export async function detectFacesInImage(
  imgOrDataUrl: HTMLImageElement | string,
  preview?: () => Promise<string | undefined>
): Promise<DetectedFace[]> {
  await loadFaceApiModels()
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

  const width = image.naturalWidth || image.width
  const height = image.naturalHeight || image.height
  const canvas = document.createElement('canvas')
  try {
    // face-api otherwise makes multiple full-resolution canvases for landmarks and crops.
    const scale = Math.min(1, 1600 / Math.max(width, height))
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('无法创建人脸识别画布')
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    if (typeof imgOrDataUrl === 'string') image.removeAttribute('src')

    const options = new faceapi.TinyFaceDetectorOptions({
      inputSize: Math.max(320, Math.min(704, Math.ceil(Math.max(width, height) / 32) * 32)),
      scoreThreshold: 0.25
    })
    const results = await faceapi.detectAllFaces(canvas, options).withFaceLandmarks(true).withFaceDescriptors()
    return results.map(({ detection, descriptor }) => ({
      box: {
        x: Math.round(detection.box.x * width / canvas.width),
        y: Math.round(detection.box.y * height / canvas.height),
        width: Math.round(detection.box.width * width / canvas.width),
        height: Math.round(detection.box.height * height / canvas.height)
      },
      descriptor,
      score: detection.score
    }))
  } finally {
    if (typeof imgOrDataUrl === 'string') image.removeAttribute('src')
    canvas.width = canvas.height = 0
  }
}
