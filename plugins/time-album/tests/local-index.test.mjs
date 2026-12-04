import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const options = { skip: process.env.DOUJIAO_ALBUM_UI_TEST !== '1', timeout: 30000 }
const album = 'http://album.test/'
const cards = 'main [id^="month-group"]'
const image = name => `${cards} img[alt="${name}"]`

async function fixture(t) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  t.after(() => assert.deepEqual(errors, []))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.hostname !== 'album.test') return route.abort()
    const asset = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
    return route.fulfill({ path: fileURLToPath(new URL('../dist/' + asset, import.meta.url)) })
  })
  await page.addInitScript(() => {
    const photo = (name, size = 10, updatedAt = 1746187200000) => ({ name, relativePath: name, size, updatedAt })
    const initial = [photo('unchanged.jpg'), photo('changed.jpg'), photo('gone.jpg'), photo('resized.jpg')]
    const fresh = [initial[0], photo('changed.jpg', 10, initial[1].updatedAt + 5000), photo('added.jpg'), photo('resized.jpg', 11)]
    const gif = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
    window.reads = []
    window.scans = 0
    window.doujiaoSDK = { lifecycle: {
      onShown: cb => {
        window.showAgain = cb
        return () => { window.showAgain = undefined }
      }
    }, workspace: {
      getDirectory: async () => window.externalDirectory ?? (location.search === '?elsewhere' ? 'Y:/album' : 'Z:/album'),
      listFiles: async (_scope, _ext, _dir, _recurse, batch) => {
        window.scans++
        if (window.externalDirectory) return initial
        if (location.search === '?first' && window.scans === 1) return initial
        if (location.search === '?missing') return [...initial, photo('missing.jpg')]
        if (location.search === '?offline') throw Error('offline')
        return new Promise((resolve, reject) => {
          window.partial = () => batch?.(fresh.slice(0, 3))
          window.finish = () => resolve(fresh)
          window.empty = () => resolve([])
          window.disconnect = () => reject(Error('lost mount'))
        })
      },
      readPhotoPreview: async path => {
        window.reads.push(path)
        if (path === 'missing.jpg') return new Promise(() => {})
        return { dataUrl: gif }
      },
    } }
  })
  return page
}

async function prime(page, search = 'first') {
  await page.goto(album + '?' + search)
  await page.waitForFunction(() => document.querySelectorAll('main [id^="month-group"] img').length === 4)
  await page.waitForFunction(() => !document.querySelector('main [role=status]'))
}

test('a local index paints before the share responds, then only new and changed previews are read', options, async t => {
  const page = await fixture(t)
  await prime(page)
  await page.goto(album + '?repeat')
  await page.waitForFunction(() => typeof window.partial === 'function')
  await page.waitForFunction(() => document.querySelectorAll('main [id^="month-group"] img').length === 4)
  await page.waitForFunction(() => document.querySelector('main img[alt="unchanged.jpg"]')?.naturalWidth > 0)
  assert.deepEqual(await page.evaluate(() => window.reads), [])
  assert.equal(await page.evaluate(() => window.scans), 1)
  await page.evaluate(() => { window.originalNode = document.querySelector('main img[alt="unchanged.jpg"]'); window.partial() })
  await page.locator(image('added.jpg')).waitFor()
  assert.equal(await page.locator(image('gone.jpg')).count(), 1, 'unseen photos must survive a partial listing')
  await page.evaluate(() => window.finish())
  await page.locator(image('gone.jpg')).waitFor({ state: 'detached' })
  await page.waitForFunction(() => document.querySelectorAll('main [id^="month-group"] img').length === 4)
  assert.deepEqual(await page.evaluate(() => window.reads.sort()), ['added.jpg', 'changed.jpg', 'resized.jpg'])
  assert.ok(await page.evaluate(() => window.originalNode.isConnected))
  await page.goto(album + '?offline')
  await page.getByRole('alert').waitFor()
  await page.locator(image('added.jpg')).waitFor()
  assert.equal(await page.locator(image('gone.jpg')).count(), 0)
  assert.deepEqual(await page.evaluate(() => window.reads), [])
})

test('an interrupted refresh keeps the last complete index and directory changes do not leak cached photos', options, async t => {
  const page = await fixture(t)
  await prime(page, 'missing')
  await page.goto(album + '?repeat')
  await page.waitForFunction(() => typeof window.partial === 'function')
  await page.getByRole('img', { name: 'missing.jpg', exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.reads), [], 'do not read unverified files off a disconnected mount')
  await page.evaluate(() => window.partial())
  await page.locator(image('added.jpg')).waitFor()
  await page.evaluate(() => window.disconnect())
  await page.getByRole('alert').waitFor()
  await page.locator(image('gone.jpg')).waitFor()
  await page.goto(album + '?elsewhere')
  await page.waitForFunction(() => typeof window.finish === 'function')
  assert.equal(await page.locator(cards).count(), 0)
  await page.goto(album + '?repeat')
  await page.locator(image('gone.jpg')).waitFor()
  assert.equal(await page.locator(image('added.jpg')).count(), 0)
  await page.evaluate(() => window.empty())
  await page.getByText('相册目录中没有找到图片').waitFor()
  await page.goto(album + '?offline')
  await page.getByRole('alert').waitFor()
  assert.equal(await page.locator(cards).count(), 0)
})

test('reopening a retained plugin view rechecks the directory without blanking existing photos', options, async t => {
  const page = await fixture(t)
  await prime(page)
  await page.evaluate(() => {
    window.firstImage = document.querySelector('main img[alt="unchanged.jpg"]')
    window.showAgain?.()
  })
  await page.waitForFunction(() => window.scans === 2)
  assert.ok(await page.evaluate(() => window.firstImage.isConnected))
  await page.evaluate(() => { window.showAgain?.(); window.finish() })
  await page.locator(image('added.jpg')).waitFor()
  assert.equal(await page.evaluate(() => window.scans), 2)
  assert.equal(await page.evaluate(() => window.reads.filter(path => path === 'unchanged.jpg').length), 1)
  assert.ok(await page.evaluate(() => window.firstImage.isConnected))
})

test('an external folder change never reuses faces based on matching relative paths', options, async t => {
  const page = await fixture(t)
  await prime(page)
  await page.evaluate(async () => {
    localStorage.setItem('doujiao_album_people_v1', JSON.stringify([{ id:'old-person', name:'Old', photoIds:['unchanged.jpg'] }]))
    const db = await new Promise((ok,no) => {
      const r=indexedDB.open('doujiao_face_descriptors_db',1)
      r.onupgradeneeded=()=>r.result.createObjectStore('photo_faces',{keyPath:'photoId'})
      r.onsuccess=()=>ok(r.result); r.onerror=()=>no(r.error)
    })
    await new Promise((ok,no) => {
      const t=db.transaction('photo_faces','readwrite')
      t.objectStore('photo_faces').put({photoId:'unchanged.jpg', faces:[], hasFace:false})
      t.oncomplete=ok; t.onabort=()=>no(t.error)
    })
    window.faceCount=()=>new Promise(ok=>{const r=db.transaction('photo_faces').objectStore('photo_faces').count();r.onsuccess=()=>ok(r.result)})
    window.externalDirectory='Y:/new-folder'
    window.showAgain()
  })
  await page.waitForFunction(() => window.scans === 2 && !document.querySelector('main [role=status]'))
  assert.equal(await page.evaluate(() => window.faceCount()),0)
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('doujiao_album_people_v1'))),[])
})

test('upgrade reuses versioned 1.3.3 previews even before the first directory scan', options, async t => {
  const page = await fixture(t)
  await page.goto(album + '?elsewhere')
  await page.evaluate(() => new Promise((resolve, reject) => {
    const db = indexedDB.open('doujiao_time_album_db', 1)
    db.onupgradeneeded = () => db.result.createObjectStore('thumbnails')
    db.onerror = () => reject(db.error)
    db.onsuccess = () => {
      const tx = db.result.transaction('thumbnails', 'readwrite')
      const preview = { thumb: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', exif: {} }
      const store = tx.objectStore('thumbnails')
      store.put(preview, JSON.stringify(['Z:/album', '中文/previous.jpg', 1746187200000, 50]))
      store.put(preview, JSON.stringify(['Z:/album2', 'other.jpg', 1746187200000, 50]))
      store.put(preview.thumb, 'legacy-unscoped.jpg')
      tx.oncomplete = () => { db.result.close(); resolve() }
    }
  }))
  await page.goto(album + '?repeat')
  await page.locator(image('previous.jpg')).waitFor()
  assert.equal(await page.locator(cards + ' img').count(), 1)
  assert.deepEqual(await page.evaluate(() => window.reads), [])
})
