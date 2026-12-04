import { version } from '../../package.json'
import { getSDK } from '@doujiao/plugin-sdk'
import { GridLayer, type Coords, type DoneCallback } from 'leaflet'

// Fetch only visible tiles. The SDK confines requests to the host in the manifest.
// Persistent caching also works in the desktop plugin's custom URL scheme.
const week = 7 * 86400000
let database: Promise<IDBDatabase> | undefined
function cache() {
  return (database ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('time-album-map-tiles', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('tiles').createIndex('expiry', 'expires')
    req.onsuccess = () => {
      const db = req.result
      const store = db.transaction('tiles', 'readwrite').objectStore('tiles')
      const expired = store.index('expiry').openCursor(IDBKeyRange.upperBound(Date.now()))
      expired.onsuccess = () => {
        const row = expired.result
        if (row) {
          row.delete()
          row.continue()
        }
      }
      resolve(db)
    }
    req.onerror = () => reject(req.error)
  }))
}

async function loadTile(key: string, active: () => boolean) {
  const db = await cache().catch(() => null)
  if (db) {
    const hit = await new Promise<Blob | undefined>((resolve) => {
      const request = db.transaction('tiles').objectStore('tiles').get(key)
      request.onsuccess = () =>
        resolve(request.result?.expires > Date.now() ? request.result.blob : undefined)
      request.onerror = () => resolve(undefined)
    })
    if (hit) return hit
  }
  if (!active()) return
  const response = await getSDK().network.request<Uint8Array>({
    url: 'https://tile.openstreetmap.org/' + key + '.png',
    method: 'GET',
    timeout: 12000,
    responseType: 'arraybuffer',
    headers: { 'User-Agent': `Doujiao-TimeAlbum/${version} (+https://github.com/newbee7955/djtools)` }
  })
  if (response.status !== 200) throw Error('地图服务暂不可用')
  const blob = new Blob([new Uint8Array(response.data)], { type: 'image/png' })
  const control = response.headers['cache-control'] || ''
  if (db && !/no-store|no-cache/.test(control)) {
    const seconds = control.match(/max-age=(\d+)/i)
    const ttl = seconds ? Number(seconds[1]) * 1000 : week
    const store = db.transaction('tiles', 'readwrite').objectStore('tiles')
    const count = store.count()
    count.onsuccess = () => {
      if (count.result >= 1500) {
        const oldest = store.index('expiry').openCursor()
        oldest.onsuccess = () => oldest.result?.delete()
      }
      store.put({ blob, expires: Date.now() + ttl }, key)
    }
  }
  return blob
}

export class StreetTiles extends GridLayer {
  createTile(coords: Coords, done: DoneCallback) {
    const img = document.createElement('img')
    img.alt = ''
    const fail = () => done(Error('街道底图加载失败'), img)
    const active = () => img.isConnected
    queueMicrotask(async () => {
      try {
        const blob = await loadTile([coords.z, coords.x, coords.y].join('/'), active)
        if (!blob || !active()) return
        const url = URL.createObjectURL(blob)
        img.onload = () => {
          URL.revokeObjectURL(url)
          done(undefined, img)
        }
        img.onerror = () => {
          URL.revokeObjectURL(url)
          fail()
        }
        img.src = url
      } catch {
        if (active()) fail()
      }
    })
    return img
  }
}
