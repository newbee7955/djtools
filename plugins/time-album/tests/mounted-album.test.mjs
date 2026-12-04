import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

// Run after building the plugin with DOUJIAO_ALBUM_UI_TEST=1 and Chromium installed.
test('a slow mounted album stays navigable and late results cannot restore a previous directory', {
  skip: process.env.DOUJIAO_ALBUM_UI_TEST !== '1',
  timeout: 30000,
}, async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.hostname !== 'album.test') return route.abort()
    const asset = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
    return route.fulfill({ path: fileURLToPath(new URL('../dist/' + asset, import.meta.url)) })
  })
  await page.addInitScript(() => {
    const photo = id => ({
      name: id + '.jpg', relativePath: id + '.jpg', size: 1, updatedAt: Date.now(), isDirectory: false,
    })
    let calls = 0
    let directory = 'Z:/photos'
    window.doujiaoSDK = {
      workspace: {
        getDirectory: async () => directory,
        listFiles: async () => {
          if (location.search === '?slow') return [1, 2, 3, 4].map(photo)
          if (directory === 'C:/new') return [photo('new')]
          if (++calls === 1) throw Error('mount offline')
          return new Promise(resolve => { window.finishOldScan = () => resolve([photo('old')]) })
        },
        readFile: async path => {
          if (path === '1.jpg') return new Promise(() => {})
          return 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
        },
        selectDirectory: async defaultPath => {
          window.pickerDefault = defaultPath
          return { canceled: false, directoryPath: 'C:/new' }
        },
        setDirectory: async path => { directory = path },
      },
    }
  })

  await page.goto('http://album.test/?slow')
  await page.waitForFunction(() => document.querySelectorAll('main img[src]').length === 3)
  await page.getByRole('img', { name: '1.jpg', exact: true }).first().locator('..').click()
  await page.getByText('正在读取原图…').waitFor()
  await page.getByTitle('关闭 (ESC)').click()

  await page.goto('http://album.test/')
  await page.getByText(/无法读取相册目录/).waitFor()
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await page.waitForFunction(() => typeof window.finishOldScan === 'function')
  await page.getByRole('button', { name: '更换目录', exact: true }).click()
  await page.getByAltText('new.jpg').waitFor()
  assert.equal(await page.evaluate(() => window.pickerDefault), undefined)
  await page.evaluate(async () => {
    window.finishOldScan()
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  assert.equal(await page.getByAltText('new.jpg').count(), 1)
  assert.equal(await page.getByAltText('old.jpg').count(), 0)
  assert.deepEqual(errors, [])
})

test('streams photos before completion, prioritizes the memory strip and follows the visible rows on scroll', {
  skip: process.env.DOUJIAO_ALBUM_UI_TEST !== '1',
  timeout: 25000,
}, async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1120, height: 700 } })
  page.setDefaultTimeout(5000)
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.hostname !== 'album.test') return route.abort()
    const asset = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
    return route.fulfill({ path: fileURLToPath(new URL('../dist/' + asset, import.meta.url)) })
  })
  await page.addInitScript(() => {
    const now = Date.now()
    const day = new Date(now)
    day.setFullYear(day.getFullYear() - 2)
    const photo = (name, updatedAt) => ({ name, relativePath: name, size: 100, updatedAt })
    const group = Array.from({ length: 120 }, (_, i) => photo(i + '.jpg', now - i))
    group.push(photo('memory.jpg', day.getTime()))
    const newer = photo('newer.jpg', now + 86400000)
    const last = photo('last.jpg', now - 60000)
    localStorage.setItem('doujiao_album_people_v1', JSON.stringify([{ id: 'person', name: '朋友', photoIds: ['last.jpg'] }]))
    window.requests = []
    const paused = new Promise(resolve => { window.resumeReads = resolve })
    window.doujiaoSDK = { workspace: {
      getDirectory: async () => 'Z:/album',
      listFiles: async (_scope, _ext, _subdir, _recursive, onBatch) => {
        onBatch?.(group)
        window.addNewer = () => onBatch?.([newer])
        return new Promise(resolve => { window.finishScan = () => {
          onBatch?.([last])
          resolve([newer, ...group, last])
        } })
      },
      readPhotoPreview: async path => {
        window.requests.push(path)
        if (path !== 'memory.jpg') await paused
        return { dataUrl: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' }
      },
    } }
  })
  await page.goto('http://album.test/')
  await page.getByText('那年今日', { exact: false }).first().waitFor()
  await page.waitForFunction(() => document.querySelector('main img[alt="memory.jpg"]')?.naturalWidth > 0)
  assert.equal(await page.locator('main img:not([src])').count(), 0)
  assert.equal(await page.evaluate(() => window.requests[0]), 'memory.jpg')
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('doujiao_album_people_v1')).length), 1)
  await page.waitForFunction(() => window.requests.length >= 3)
  await page.evaluate(() => window.addNewer())
  await page.getByRole('img', { name: 'newer.jpg', exact: true }).waitFor({ state: 'attached' })
  const grid = page.locator('main [id^="month-group"] [role=img],main [id^="month-group"] img')
  assert.equal(await grid.first().getAttribute('aria-label'), '0.jpg', 'appends must not keep replacing the visible row')
  await page.getByRole('img', { name: '90.jpg', exact: true }).scrollIntoViewIfNeeded()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.evaluate(() => window.resumeReads())
  await page.waitForFunction(() => window.requests.length > 3)
  assert.ok(await page.evaluate(() => parseInt(window.requests[3], 10) >= 60), 'newly visible rows must run before offscreen rows')
  await page.evaluate(() => window.finishScan())
  await page.getByRole('img', { name: 'last.jpg', exact: true }).waitFor({ state: 'attached' })
  assert.equal(await page.getByRole('img', { name: '90.jpg', exact: true }).count(), 1)
  assert.equal(await grid.first().evaluate(el => el.getAttribute('aria-label') || el.alt), 'newer.jpg')
  assert.equal(await page.evaluate(() => window.requests.filter(p => p === 'memory.jpg').length), 1)
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('doujiao_album_people_v1')).length), 1)
})

test('a pending memory updates in the slideshow and on reopening the cache bypasses busy network reads', {
  skip: process.env.DOUJIAO_ALBUM_UI_TEST !== '1',
  timeout: 25000,
}, async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.hostname !== 'album.test') return route.abort()
    const asset = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
    return route.fulfill({ path: fileURLToPath(new URL('../dist/' + asset, import.meta.url)) })
  })
  await page.addInitScript(() => {
    const today = new Date()
    today.setHours(12, 0, 0, 0)
    const photo = (name, updatedAt) => ({ name, relativePath: name, size: 5, updatedAt })
    const uncached = ['a.jpg', 'b.jpg'].map(name => photo(name, today.getTime()))
    const memory = photo('memory.jpg', today.setFullYear(today.getFullYear() - 1))
    const block = new Promise(resolve => { window.allowPreview = resolve })
    window.calls = []
    window.doujiaoSDK = { workspace: {
      getDirectory: async () => 'Z:/photos',
      listFiles: async (_scope, _ext, _dir, _recurse, batch) => {
        if (location.search === '?repeat') {
          batch(uncached)
          await new Promise(resolve => { window.more = resolve })
          batch([memory])
          return [...uncached, memory]
        }
        return [memory]
      },
      readPhotoPreview: async path => {
        window.calls.push(path)
        await block
        return { dataUrl: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' }
      },
    } }
  })
  await page.goto('http://album.test/')
  await page.getByText('一键放映回忆').click()
  await page.getByTitle('退出放映 (ESC)').waitFor()
  assert.equal(await page.locator('img:not([src])').count(), 0)
  await page.evaluate(() => window.allowPreview())
  await page.waitForFunction(() => document.querySelector('img.animate-kenburns')?.naturalWidth > 0)
  // Cached memories now occupy both the strip and the first timeline group.
  // Keep both new photos visible to exercise the two busy network workers.
  await page.setViewportSize({ width: 1280, height: 1200 })
  await page.goto('http://album.test/?repeat')
  await page.waitForFunction(() => window.calls.length === 2)
  await page.waitForFunction(() => document.querySelector('main img[alt="memory.jpg"]')?.naturalWidth > 0)
  await page.evaluate(() => window.more())
  await page.waitForFunction(() => document.querySelector('main img[alt="memory.jpg"]')?.naturalWidth > 0)
  assert.deepEqual(await page.evaluate(() => window.calls.sort()), ['a.jpg', 'b.jpg'])
})
