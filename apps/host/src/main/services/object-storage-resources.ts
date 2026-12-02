import { BrowserWindow, type WebContents, type WebFrameMain } from 'electron'
import { randomBytes } from 'node:crypto'
import { ObjectStorageService } from './object-storage-service'
import type { StorageOwner } from './object-profile-vault.ts'
import { canDeliver } from '../ipc/plugin-sender'

const migrationKeys: Record<StorageOwner, string> = {
  'object-storage': 'doujiao_obj_storage_profiles_v1',
  'time-album': 'doujiao_album_s3_profiles_v1',
}
const migrationPath = '/.doujiao-migrate-storage'
const imagePath = '/.doujiao-album/'
const images = new Map<
  string,
  { wc: WebContents; frame: WebFrameMain; id: string; bucket: string; prefix: string; revision: number }
>()
export async function openAlbumResources(wc: WebContents, id: string, bucket: string, prefix: string) {
  if (typeof bucket !== 'string' || !bucket || typeof prefix !== 'string' || prefix.length > 1024)
    throw Error('相册来源无效')
  const frame = wc.mainFrame
  const profile = (await ObjectStorageService.getInstance().list('time-album')).find((p) => p.id === id)
  if (!profile || wc.isDestroyed() || wc.mainFrame !== frame) throw Error('相册来源已更改')
  for (const [key, s] of images) if (s.wc === wc || s.wc.isDestroyed()) images.delete(key)
  const key = randomBytes(32).toString('hex')
  images.set(key, { wc, frame, id, bucket, prefix, revision: profile.revision! })
  return { url: 'doujiao-plugin://time-album' + imagePath + key }
}
export async function storageResource(request: Request, url: URL): Promise<Response | undefined> {
  if (url.pathname === migrationPath && Object.hasOwn(migrationKeys, url.hostname))
    return new Response('<!doctype html><title></title>', {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        'Cache-Control': 'no-store',
      },
    })
  if (url.hostname !== 'time-album' || !url.pathname.startsWith(imagePath)) return undefined
  const denied = () => new Response(null, { status: 403 })
  const token = url.pathname.slice(imagePath.length),
    scope = images.get(token),
    key = url.searchParams.get('key')
  if (
    request.method !== 'GET' ||
    !scope ||
    !key ||
    !key.startsWith(scope.prefix) ||
    scope.wc.isDestroyed() ||
    scope.wc.mainFrame !== scope.frame ||
    !canDeliver(scope.wc, 'plugin:object-storage:operate')
  )
    return denied()
  const origin = request.headers.get('origin')
  if (origin && origin !== 'doujiao-plugin://time-album') return denied()
  try {
    const service = ObjectStorageService.getInstance()
    const result = await service.readAlbumImage(scope.id, scope.revision, scope.bucket, key)
    if (scope.wc.isDestroyed() || scope.wc.mainFrame !== scope.frame || !images.has(token)) return denied()
    return new Response(Buffer.from(result.bytes!), {
      headers: {
        'Content-Type': result.contentType ?? 'application/octet-stream',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    })
  } catch {
    return denied()
  }
}
export async function migrateLegacyStorageOrigins(): Promise<void> {
  // The fixed empty document uses the original default-session origin even when its plugin is disabled.
  for (const owner of Object.keys(migrationKeys) as StorageOwner[]) {
    let win: BrowserWindow | undefined
    try {
      const service = ObjectStorageService.getInstance()
      await service.list(owner)
      win = new BrowserWindow({
        show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
      })
      const expected = 'doujiao-plugin://' + owner + migrationPath
      await win.loadURL(expected)
      if (win.webContents.getURL() !== expected) throw Error('旧配置来源已变更')
      const argument = JSON.stringify(migrationKeys[owner])
      for (let attempt = 0; attempt < 3; attempt++) {
        if (win.webContents.getURL() !== expected) throw Error('旧配置来源已变更')
        const raw = await win.webContents.executeJavaScript(
          'globalThis.__doujiaoMigrationSnapshot = localStorage.getItem(' + argument + ')',
        )
        if (raw === null) break
        await service.migrateBrowser(owner, raw)
        if (win.webContents.getURL() !== expected) throw Error('旧配置来源已变更')
        const erased = await win.webContents.executeJavaScript(
          '(() => { const key=' +
            argument +
            '; if(localStorage.getItem(key)!==globalThis.__doujiaoMigrationSnapshot) return false; localStorage.removeItem(key); return true })()',
        )
        if (erased) break
      }
    } catch {
      console.warn('[Storage] 旧配置迁移尚未完成，将在下次打开时重试')
    } finally {
      if (win && !win.isDestroyed()) win.destroy()
    }
  }
  if (process.argv.includes('--storage-recovery')) {
    const { showStorageRecovery } = await import('./storage-recovery')
    await showStorageRecovery(ObjectStorageService.getInstance())
  }
}
