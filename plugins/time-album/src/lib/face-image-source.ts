import { getSDK } from '@doujiao/plugin-sdk'
import type { PhotoItem } from '../types/album'
import { getThumbnail } from './thumbnail-cache'

/** A fallback may be needed after an S3 resource expires or a mount disconnects. */
export async function faceImagePreview(photo: PhotoItem): Promise<string | undefined> {
  if (photo.thumbnailUrl && photo.thumbnailUrl !== photo.dataUrl) return photo.thumbnailUrl
  const cached = await getThumbnail(photo.thumbnailKey ?? photo.id)
  return cached && cached !== photo.dataUrl ? cached : undefined
}

/** Do not put the full-resolution source in React state, IndexedDB, or the photo index. */
export async function faceImageSource(photo: PhotoItem): Promise<string | undefined> {
  // S3 supplies a capability URL bound to the current album. Its key is not a local file path.
  if (photo.dataUrl) return photo.dataUrl
  if (photo.relativePath) {
    try {
      const original = await getSDK().workspace.readFile(photo.relativePath, 'time-album')
      if (original?.startsWith('data:image/')) return original
    } catch {
      // A previously indexed photo may no longer be accessible on its mounted share.
    }
  }
  return faceImagePreview(photo)
}
