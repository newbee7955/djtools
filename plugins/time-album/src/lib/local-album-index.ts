import type { WorkspaceFileItem } from '@doujiao/plugin-sdk'
import { albumCacheStore } from './thumbnail-cache'

const INDEX = 'album-files-v1'
type AlbumIndex = { files: WorkspaceFileItem[]; complete: boolean }

export function previewKey(directory: string, file: WorkspaceFileItem) {
  return JSON.stringify([directory, file.relativePath, file.updatedAt, file.size])
}

export function sameFile(left: WorkspaceFileItem | undefined, right: WorkspaceFileItem) {
  return !!left && left.updatedAt === right.updatedAt && left.size === right.size
}

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

// Version 1.3.3 already recorded all the identifying fields in each preview key.
// Read just this folder's keys, never the image bytes or unscoped legacy entries.
async function previousPreviews(directory: string): Promise<WorkspaceFileItem[]> {
  const prefix = JSON.stringify([directory]).slice(0, -1) + ','
  const store = await albumCacheStore('readonly')
  const keys = await result(store.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff')))
  const latest = new Map<string, WorkspaceFileItem>()
  for (const key of keys) {
    if (typeof key !== 'string') continue
    try {
      const [dir, relativePath, updatedAt, size] = JSON.parse(key)
      if (dir !== directory || typeof relativePath !== 'string' || !relativePath ||
          !Number.isFinite(updatedAt) || !Number.isFinite(size)) continue
      const existing = latest.get(relativePath)
      if (existing && existing.updatedAt >= updatedAt) continue
      const name = relativePath.split(/[/\\]/).pop()!
      latest.set(relativePath, { name, relativePath, size, updatedAt })
    } catch {
      // Not a versioned local thumbnail key.
    }
  }
  return [...latest.values()]
}

export async function readAlbumIndex(directory: string): Promise<AlbumIndex> {
  try {
    const store = await albumCacheStore('readonly')
    const range = IDBKeyRange.bound([INDEX, directory], [INDEX, directory, []], false, true)
    const rows: WorkspaceFileItem[] = await result(store.getAll(range))
    // The empty path is a completion marker, including for a legitimately empty folder.
    const complete = rows[0]?.relativePath === ''
    const files = complete ? rows.slice(1) : await previousPreviews(directory)
    files.sort((a, b) => b.updatedAt - a.updatedAt)
    return { files, complete }
  } catch {
    return { files: [], complete: false }
  }
}

// Only a successful listing may commit deletions. Update changed rows and retire
// their obsolete previews in the same transaction. Never store original photos.
export async function commitAlbumIndex(
  directory: string, previous: AlbumIndex, files: WorkspaceFileItem[]
): Promise<boolean> {
  const old = new Map(previous.files.map(file => [file.relativePath, file]))
  const changed: WorkspaceFileItem[] = []
  for (const file of files) {
    const original = old.get(file.relativePath)
    if (sameFile(original, file)) old.delete(file.relativePath)
    else changed.push(file)
  }
  if (previous.complete && !old.size && !changed.length) return true
  try {
    const store = await albumCacheStore('readwrite')
    const tx = store.transaction
    return await new Promise<boolean>((resolve, reject) => {
      tx.oncomplete = () => resolve(true)
      tx.onabort = () => reject(tx.error)
      try {
        for (const file of old.values()) {
          store.delete([INDEX, directory, file.relativePath])
          store.delete(previewKey(directory, file))
        }
        if (!previous.complete) store.put({ relativePath: '' }, [INDEX, directory, ''])
        for (const file of previous.complete ? changed : files) {
          const { relativePath, name, size, updatedAt } = file
          store.put({ relativePath, name, size, updatedAt }, [INDEX, directory, relativePath])
        }
      } catch (error) {
        tx.abort()
        reject(error)
      }
    })
  } catch {
    return false
  }
}
