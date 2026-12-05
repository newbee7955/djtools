import type { DetectedFace } from './face-recognition'
import type { PhotoFaceRecord } from './face-grouping'

const DB_NAME = 'doujiao_face_descriptors_db'
const DB_VERSION = 1
const STORE_NAME = 'photo_faces'
export const DETECTOR_REVISION = 3

export interface CachedFaceData {
  descriptor: number[] // 512D L2-normalized ArcFace embedding
  score: number
  box: { x: number; y: number; width: number; height: number }
}

export interface CachedPhotoFaceRecord {
  photoId: string
  hasFace: boolean
  faces: CachedFaceData[]
  analyzedAt: number
  detectorRevision?: number
}

let dbPromise: Promise<IDBDatabase> | null = null

function openFaceCacheDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'photoId' })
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

/**
 * 获取单张照片的人脸检测缓存记录（存在则返回，包含 0 个人脸的标记记录）
 */
export async function getCachedPhotoFace(photoId: string): Promise<CachedPhotoFaceRecord | null> {
  try {
    const db = await openFaceCacheDB()
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const store = tx.objectStore(STORE_NAME)
      const req = store.get(photoId)
      req.onsuccess = () => resolve(req.result || null)
      req.onerror = () => resolve(null)
    })
  } catch (err) {
    console.warn('[FaceCache] 读取人脸缓存失败:', photoId, err)
    return null
  }
}

/**
 * 批量检查照片是否已使用当前版本检测器完成分析（旧版 128 维缓存会自动重新扫描升级到 512 维）
 */
export async function getAnalyzedPhotoIdSet(): Promise<Set<string>> {
  try {
    const db = await openFaceCacheDB()
    return new Promise((resolve) => {
      const ids = new Set<string>()
      const tx = db.transaction(STORE_NAME, 'readonly')
      const cursor = tx.objectStore(STORE_NAME).openCursor()
      cursor.onsuccess = () => {
        const entry = cursor.result
        if (!entry) return
        const row: CachedPhotoFaceRecord = entry.value
        if ((row.detectorRevision ?? 1) >= DETECTOR_REVISION) {
          ids.add(row.photoId)
        }
        entry.continue()
      }
      tx.oncomplete = () => resolve(ids)
      tx.onabort = tx.onerror = () => resolve(new Set())
    })
  } catch {
    return new Set()
  }
}

/**
 * 保存某张照片的人脸检测结果（即使 faces 为空也会保存标记，避免重复检测）
 */
export async function savePhotoFaces(
  photoId: string,
  faces: DetectedFace[]
): Promise<void> {
  try {
    const db = await openFaceCacheDB()
    const record: CachedPhotoFaceRecord = {
      photoId,
      hasFace: faces.length > 0,
      faces: faces.map((f) => ({
        descriptor: Array.from(f.descriptor),
        score: f.score,
        box: f.box
      })),
      analyzedAt: Date.now(),
      detectorRevision: DETECTOR_REVISION
    }

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      store.put(record)
      tx.oncomplete = () => resolve()
      tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('无法写入人脸缓存'))
    })
  } catch (err) {
    console.warn('[FaceCache] 写入人脸缓存失败:', photoId, err)
    throw err
  }
}

/** Existing face indexes can be referenced by manually curated people. Only revisit old negatives. */
export async function getLegacyEmptyPhotoIds(): Promise<Set<string>> {
  const db = await openFaceCacheDB()
  return new Promise((resolve, reject) => {
    const ids = new Set<string>()
    const tx = db.transaction(STORE_NAME, 'readonly')
    const cursor = tx.objectStore(STORE_NAME).openCursor()
    cursor.onsuccess = () => {
      const entry = cursor.result
      if (!entry) return
      const row: CachedPhotoFaceRecord = entry.value
      if (!row.hasFace && !row.faces?.length && (row.detectorRevision ?? 1) < DETECTOR_REVISION) ids.add(row.photoId)
      entry.continue()
    }
    tx.oncomplete = () => resolve(ids)
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('无法读取旧版人脸缓存'))
  })
}

/**
 * 获取所有检测到人脸的照片记录（用于全库毫秒级向量聚类）
 */
export async function getAllCachedFaceRecords(): Promise<PhotoFaceRecord[]> {
  try {
    const db = await openFaceCacheDB()
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const store = tx.objectStore(STORE_NAME)
      const req = store.getAll()
      req.onsuccess = () => {
        const list = req.result as CachedPhotoFaceRecord[]
        const records: PhotoFaceRecord[] = []
        for (const item of list) {
          if ((item.detectorRevision ?? 1) < DETECTOR_REVISION) continue
          if (item.hasFace && item.faces) {
            for (const [faceIndex, f] of item.faces.entries()) {
              if (!Array.isArray(f.descriptor) || f.descriptor.length !== 512) continue
              records.push({
                photoId: item.photoId,
                faceIndex,
                descriptor: new Float32Array(f.descriptor),
                score: f.score
              })
            }
          }
        }
        resolve(records)
      }
      req.onerror = () => resolve([])
    })
  } catch (err) {
    console.warn('[FaceCache] 获取所有面部特征失败:', err)
    return []
  }
}

/**
 * 清空人脸特征向量缓存
 */
export async function clearAllCachedFaceRecords(): Promise<void> {
  try {
    const db = await openFaceCacheDB()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const req = store.clear()
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    })
  } catch (err) {
    console.error('[FaceCache] 清空人脸特征缓存失败:', err)
  }
}

/**
 * 批量删除指定照片的人脸特征记录（用于相册全量重新聚类时推倒重来）
 */
export async function deletePhotoFaces(photoIds: string[]): Promise<void> {
  if (!photoIds || photoIds.length === 0) return
  try {
    const db = await openFaceCacheDB()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      for (const id of photoIds) {
        store.delete(id)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } catch (err) {
    console.warn('[FaceCache] 批量删除人脸特征记录失败:', err)
  }
}

/**
 * 照片重命名后同步迁移人脸特征缓存键，避免重复扫描
 */
export async function renameCachedPhotoFace(oldPhotoId: string, newPhotoId: string): Promise<void> {
  if (!oldPhotoId || !newPhotoId || oldPhotoId === newPhotoId) return
  try {
    const existing = await getCachedPhotoFace(oldPhotoId)
    if (!existing) return
    const db = await openFaceCacheDB()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      store.put({ ...existing, photoId: newPhotoId })
      store.delete(oldPhotoId)
      tx.oncomplete = () => resolve()
      tx.onerror = tx.onabort = () => reject(tx.error)
    })
  } catch (err) {
    console.warn('[FaceCache] 迁移人脸特征缓存键失败:', oldPhotoId, newPhotoId, err)
  }
}
