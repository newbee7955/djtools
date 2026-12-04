import type { PhotoExif } from '../types/album'

const DB_NAME = 'doujiao_time_album_db'
const DB_VERSION = 1
const STORE_NAME = 'thumbnails'

let dbPromise: Promise<IDBDatabase> | null = null

function openDB(): Promise<IDBDatabase> {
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
    req.onerror = () => reject(req.error)
  })

  return dbPromise
}

// String keys retain the existing previews. Array keys separately address
// directory index rows so an upgrade never has to recreate the thumbnail DB.
export async function albumCacheStore(mode: IDBTransactionMode) {
  const db = await openDB()
  return db.transaction(STORE_NAME, mode).objectStore(STORE_NAME)
}

export interface CachedPreview {
  thumb: string
  exif?: PhotoExif
}

// One local transaction per directory batch. Cached previews must not queue up
// behind network reads, even if both workers are waiting for the share.
export async function getCachedPreviews(keys: string[]): Promise<Map<string, CachedPreview>> {
  const found = new Map<string, CachedPreview>()
  try {
    const db = await openDB()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const store = tx.objectStore(STORE_NAME)
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
      for (const key of keys) {
        const req = store.get(key)
        req.onsuccess = () => {
          const value = req.result
          if (value?.thumb) found.set(key, value)
          else if (typeof value === 'string' && value.startsWith('data:image/')) found.set(key, { thumb: value })
        }
      }
    })
  } catch {
    // Cache unavailable. The queue can still read from the selected directory.
  }
  return found
}

export async function getThumbnail(key: string): Promise<string | null> {
  try {
    const db = await openDB()
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const store = tx.objectStore(STORE_NAME)
      const req = store.get(key)
      req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : req.result?.thumb || null)
      req.onerror = () => resolve(null)
    })
  } catch {
    return null
  }
}

export async function saveThumbnail(key: string, thumbDataUrl: string, exif?: PhotoExif): Promise<void> {
  try {
    const db = await openDB()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const req = store.put(exif ? { thumb: thumbDataUrl, exif } : thumbDataUrl, key)
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    })
  } catch (err) {
    console.warn('Failed to save thumbnail to cache:', err)
  }
}

export function createThumbnail(dataUrl: string, maxDim = 320): Promise<string> {
  const renderCanvas = (img: HTMLImageElement): string | null => {
    let width = img.naturalWidth || img.width
    let height = img.naturalHeight || img.height
    if (width === 0 || height === 0) return null

    if (width > maxDim || height > maxDim) {
      if (width > height) {
        height = Math.round((height * maxDim) / width)
        width = maxDim
      } else {
        width = Math.round((width * maxDim) / height)
        height = maxDim
      }
    }

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null

    ctx.drawImage(img, 0, 0, width, height)
    return canvas.toDataURL('image/jpeg', 0.82)
  }

  return new Promise<string>((resolve, reject) => {
    const img = new Image()
    if (!dataUrl.startsWith('data:') && !dataUrl.startsWith('blob:')) {
      img.crossOrigin = 'anonymous'
    }

    const tryFetchBlob = async () => {
      if (dataUrl.startsWith('http://') || dataUrl.startsWith('https://')) {
        try {
          const resp = await fetch(dataUrl)
          if (!resp.ok) return dataUrl
          const blob = await resp.blob()
          const objUrl = URL.createObjectURL(blob)
          const fallbackImg = new Image()
          return await new Promise<string>((res) => {
            fallbackImg.onload = () => {
              try {
                const thumb = renderCanvas(fallbackImg) || dataUrl
                URL.revokeObjectURL(objUrl)
                res(thumb)
              } catch {
                URL.revokeObjectURL(objUrl)
                res(dataUrl)
              }
            }
            fallbackImg.onerror = () => {
              URL.revokeObjectURL(objUrl)
              res(dataUrl)
            }
            fallbackImg.src = objUrl
          })
        } catch {
          return dataUrl
        }
      }
      return dataUrl
    }

    img.onload = async () => {
      try {
        const thumb = renderCanvas(img)
        if (thumb) {
          resolve(thumb)
        } else {
          resolve(await tryFetchBlob())
        }
      } catch {
        resolve(await tryFetchBlob())
      }
    }

    img.onerror = async () => {
      if (dataUrl.startsWith('data:')) {
        reject(new Error('图片解码失败'))
        return
      }
      resolve(await tryFetchBlob())
    }

    img.src = dataUrl
  })
}

export async function clearThumbnailCache(): Promise<void> {
  try {
    const db = await openDB()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const req = store.clear()
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    })
  } catch (err) {
    console.warn('Failed to clear thumbnail cache:', err)
  }
}
