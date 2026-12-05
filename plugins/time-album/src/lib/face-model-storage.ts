/**
 * IndexedDB storage & downloader for Offline InsightFace ONNX Models
 * Models: SCRFD det_500m (2.41 MB) + ArcFace w600k_mbf 512-d (12.99 MB), Total ~15.4 MB
 */

export interface ModelFileInfo {
  name: string
  size: number
  sha256: string
}

export const FACE_MODEL_FILES: ModelFileInfo[] = [
  {
    name: 'det_500m.onnx',
    size: 2524817,
    sha256: '5e4447f50245bbd7966bd6c0fa52938c61474a04ec7def48753668a9d8b4ea3a'
  },
  {
    name: 'w600k_mbf.onnx',
    size: 13616099,
    sha256: '9cc6e4a75f0e2bf0b1aed94578f144d15175f357bdc05e815e5c4a02b319eb4f'
  }
]

const LEGACY_FACE_API_FILES = [
  'tiny_face_detector_model-weights_manifest.json',
  'tiny_face_detector_model.bin',
  'face_landmark_68_tiny_model-weights_manifest.json',
  'face_landmark_68_tiny_model.bin',
  'face_recognition_model-weights_manifest.json',
  'face_recognition_model.bin'
]

export const TOTAL_MODEL_BYTES = FACE_MODEL_FILES.reduce((acc, f) => acc + f.size, 0)

const DB_NAME = 'doujiao_face_ai_db'
const DB_VERSION = 1
const STORE_NAME = 'face_models'

let dbPromise: Promise<IDBDatabase> | null = null

function openFaceModelDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => {
      dbPromise = null
      reject(req.error)
    }
  })
  return dbPromise
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Check if all required InsightFace ONNX model files are present in IndexedDB
 */
export async function isFaceModelReady(): Promise<boolean> {
  try {
    const db = await openFaceModelDB()
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const store = tx.objectStore(STORE_NAME)
      let missing = false
      let checked = 0

      for (const file of FACE_MODEL_FILES) {
        const req = store.get(file.name)
        req.onsuccess = () => {
          const buf = req.result as ArrayBuffer | undefined
          if (!buf || !(buf instanceof ArrayBuffer) || buf.byteLength !== file.size) {
            missing = true
          }
          checked++
          if (checked === FACE_MODEL_FILES.length) {
            resolve(!missing)
          }
        }
        req.onerror = () => {
          missing = true
          checked++
          if (checked === FACE_MODEL_FILES.length) {
            resolve(false)
          }
        }
      }
    })
  } catch (err) {
    console.error('Failed to check face model status:', err)
    return false
  }
}

/**
 * Get a model file buffer from IndexedDB
 */
export async function getModelFile(name: string): Promise<ArrayBuffer | null> {
  try {
    const db = await openFaceModelDB()
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const store = tx.objectStore(STORE_NAME)
      const req = store.get(name)
      req.onsuccess = () => resolve((req.result as ArrayBuffer) || null)
      req.onerror = () => resolve(null)
    })
  } catch {
    return null
  }
}

/**
 * Save a model file buffer to IndexedDB
 */
export async function saveModelFile(name: string, data: ArrayBuffer): Promise<void> {
  const db = await openFaceModelDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const req = store.put(data, name)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

async function cleanupLegacyFaceApiFiles(): Promise<void> {
  try {
    const db = await openFaceModelDB()
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      for (const name of LEGACY_FACE_API_FILES) store.delete(name)
      tx.oncomplete = () => resolve()
      tx.onerror = tx.onabort = () => resolve()
    })
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Clear all cached model files from IndexedDB
 */
export async function clearFaceModelCache(): Promise<void> {
  try {
    const db = await openFaceModelDB()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const req = store.clear()
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    })
  } catch (err) {
    console.warn('Failed to clear model cache:', err)
  }
}

/**
 * Candidate URLs for model download (jsDelivr CDN first, GitHub Raw fallback)
 */
const CDN_BASE_URLS = [
  'https://cdn.jsdelivr.net/gh/newbee7955/djtools@main/registry/models/face/',
  'https://raw.githubusercontent.com/newbee7955/djtools/main/registry/models/face/'
]

/**
 * Download all InsightFace ONNX model files with streaming progress and SHA-256 verification
 */
export async function downloadFaceModels(
  onProgress: (info: {
    loadedBytes: number
    totalBytes: number
    percentage: number
    currentFileName: string
  }) => void
): Promise<boolean> {
  let overallLoaded = 0

  for (const file of FACE_MODEL_FILES) {
    let downloaded = false

    for (const baseUrl of CDN_BASE_URLS) {
      const url = `${baseUrl}${file.name}`
      try {
        onProgress({
          loadedBytes: overallLoaded,
          totalBytes: TOTAL_MODEL_BYTES,
          percentage: Math.min(Math.round((overallLoaded / TOTAL_MODEL_BYTES) * 100), 99),
          currentFileName: file.name
        })

        const res = await fetch(url)
        if (!res.ok) continue

        let buffer: ArrayBuffer
        if (res.body) {
          const reader = res.body.getReader()
          const chunks: Uint8Array[] = []
          let fileLoaded = 0
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (value) {
              chunks.push(value)
              fileLoaded += value.byteLength
              onProgress({
                loadedBytes: Math.min(overallLoaded + fileLoaded, TOTAL_MODEL_BYTES),
                totalBytes: TOTAL_MODEL_BYTES,
                percentage: Math.min(Math.round(((overallLoaded + fileLoaded) / TOTAL_MODEL_BYTES) * 100), 99),
                currentFileName: file.name
              })
            }
          }
          const combined = new Uint8Array(fileLoaded)
          let offset = 0
          for (const chunk of chunks) {
            combined.set(chunk, offset)
            offset += chunk.byteLength
          }
          buffer = combined.buffer
        } else {
          buffer = await res.arrayBuffer()
        }

        if (buffer.byteLength !== file.size) {
          console.warn(`Downloaded size mismatch for ${file.name}: got ${buffer.byteLength}, expected ${file.size}`)
          continue
        }
        const hash = await sha256Hex(buffer)
        if (hash && hash !== file.sha256) {
          console.warn(`SHA-256 mismatch for ${file.name}, trying next mirror...`)
          continue
        }

        await saveModelFile(file.name, buffer)
        overallLoaded += file.size
        downloaded = true
        break
      } catch (e) {
        console.warn(`Download failed from ${url}, trying next mirror...`, e)
      }
    }

    if (!downloaded) {
      throw new Error(`无法从镜像源下载模型权重文件: ${file.name}，请检查网络连接`)
    }
  }

  await cleanupLegacyFaceApiFiles()

  onProgress({
    loadedBytes: TOTAL_MODEL_BYTES,
    totalBytes: TOTAL_MODEL_BYTES,
    percentage: 100,
    currentFileName: '下载完成'
  })

  return true
}
