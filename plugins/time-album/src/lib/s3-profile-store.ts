import {loadStorageProfiles,objectStorageClient} from '@doujiao/plugin-sdk'
import type { AlbumSource, StorageProfile } from './s3-types'

const STORAGE_KEY_PROFILES = 'doujiao_album_s3_profiles_v1'
const STORAGE_KEY_ACTIVE_SOURCE = 'doujiao_album_active_source_v1'

export function getStoredS3Profiles(){return loadStorageProfiles<StorageProfile>(STORAGE_KEY_PROFILES)}
export async function upsertS3Profile(profile:StorageProfile){await objectStorageClient().saveProfile(profile);return getStoredS3Profiles()}
export async function deleteS3Profile(id:string){await objectStorageClient().deleteProfile(id);return getStoredS3Profiles()}

export function getActiveAlbumSource(): AlbumSource {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_ACTIVE_SOURCE)
    if (!raw) return { type: 'local', path: '' }
    const parsed = JSON.parse(raw)
    if (parsed && (parsed.type === 'local' || parsed.type === 's3')) {
      return parsed as AlbumSource
    }
  } catch {}
  return { type: 'local', path: '' }
}

export function saveActiveAlbumSource(source: AlbumSource): void {
  try {
    localStorage.setItem(STORAGE_KEY_ACTIVE_SOURCE, JSON.stringify(source))
  } catch (err) {
    console.error('[TimeAlbum] 保存相册存储源失败:', err)
  }
}
