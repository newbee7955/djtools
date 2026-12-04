import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { fixture } from './gps-fixture.mjs'

test(
  'map expands groups, locates photos and requests visible street tiles only on demand',
  {
    skip: process.env.DOUJIAO_ALBUM_UI_TEST !== '1',
    timeout: 35000
  },
  async (t) => {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1180, height: 800 } })
    page.setDefaultTimeout(6000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.hostname !== 'album.test' || url.pathname.startsWith('/album-assets/')) return route.abort()
      const asset = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
      return route.fulfill({ path: fileURLToPath(new URL('../dist/' + asset, import.meta.url)) })
    })
    const headers = Object.fromEntries(
      [
        ['a.jpg', [30, 16, 0, 120, 9, 0]],
        ['b.jpg', [30, 16, 0, 120, 9, 0]],
        ['c.jpg', [30, 16, 0, 120, 9, 1]],
        ['d.jpg', [31, 14, 0, 121, 28, 0]]
      ].map(([name, dms]) => [
        name,
        'data:image/jpeg;base64,' + Buffer.from(fixture(true, dms, 'NE')).toString('base64')
      ])
    )
    await page.addInitScript((headers) => {
      const gif = 'R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
      const dataUrl = 'data:image/gif;base64,' + gif
      window.tiles = []
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (value) => {
            window.copied = value
          }
        }
      })
      window.doujiaoSDK = {
        workspace: {
          getDirectory: async () => 'Z:/album',
          listFiles: async () =>
            Object.keys(headers).map((name) => ({
              name,
              relativePath: name,
              size: 1024,
              updatedAt: Date.now()
            })),
          readFile: async () => dataUrl,
          readPhotoPreview: async (path) => ({ dataUrl, exifHeader: headers[path] })
        },
        network: {
          request: async (options) => {
            window.tiles.push(options.url)
            if (window.offline) throw Error('offline')
            return {
              status: 200,
              headers: { 'cache-control': 'max-age=604800' },
              data: Uint8Array.from(atob(gif), (c) => c.charCodeAt(0))
            }
          }
        }
      }
    }, headers)
    await page.goto('https://album.test/')
    await page.getByAltText('d.jpg').first().waitFor()
    const button = (name) => page.getByRole('button', { name, exact: true })
    await button('旅行').click()
    const trip = page.getByRole('button', { name: /旅行 1/ })
    await trip.waitFor()
    assert.match(await trip.innerText(), /旅行 1 · /)
    assert.match(await trip.innerText(), /杭州附近/)
    assert.match(await trip.innerText(), /上海附近/)
    await trip.click()
    assert.match(await trip.innerText(), /首张照片.*°/)
    await trip.click()
    assert.equal(await page.evaluate(() => window.tiles.length), 0)
    await button('地图').click()
    await page.locator('.atlas-caption').getByText(/4 张/).waitFor()
    const group = (n) => page.locator('.photo-pin').filter({ hasText: new RegExp('^' + n + '$') })
    await group(3).waitFor()
    assert.ok((await page.locator('.place-name').count()) > 0)
    for (const city of ['杭州', '上海']) {
      const label = await page.locator('.place-name').getByText(city, { exact: true }).boundingBox()
      const markers = await page
        .locator('.photo-pin')
        .evaluateAll((nodes) => nodes.map((el) => el.getBoundingClientRect().toJSON()))
      assert.ok(
        label &&
          markers.every(
            (p) =>
              label.x + label.width <= p.x ||
              label.x >= p.x + p.width ||
              label.y + label.height <= p.y ||
              label.y >= p.y + p.height
          ),
        city + ' should not be obscured'
      )
    }
    if (process.env.ALBUM_MAP_SHOT)
      await page.locator('.photo-atlas').screenshot({ path: process.env.ALBUM_MAP_SHOT })
    await group(3).click()
    await group(2).waitFor()
    assert.equal(await page.locator('.atlas-row').count(), 3)
    await group(2).click()
    await page.getByText('30.266667, 120.150000', { exact: true }).waitFor()
    assert.equal(await page.locator('.atlas-row').count(), 2)
    await button('定位 b.jpg').click()
    await page
      .locator('.atlas-detail')
      .getByText(/拍摄位置 · b\.jpg/)
      .waitFor()
    assert.match(await page.locator('.atlas-detail').innerText(), /附近/)
    await button('全部照片').click()
    await button('定位 c.jpg').click()
    await page.getByText('30.266667, 120.150278', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.tiles.length), 0)
    const waitForTiles = () =>
      page.waitForFunction(() => {
        const tiles = [...document.querySelectorAll('.atlas-canvas img.leaflet-tile')]
        return tiles.length > 0 && tiles.every((img) => img.naturalWidth > 0)
      })
    await button('复制坐标').click()
    await button('已复制').waitFor()
    assert.equal(await page.evaluate(() => window.copied), '30.266667, 120.150278')
    await button('缩小').click()
    await button('查看街道').click()
    await waitForTiles()
    const requests = await page.evaluate(() => window.tiles)
    assert.ok(
      requests.length > 0 &&
        requests.every((url) => /^https:\/\/tile\.openstreetmap\.org\/19\/\d+\/\d+\.png$/.test(url))
    )
    await button('切回离线地图').click()
    await button('开启街道地图').click()
    await waitForTiles()
    assert.deepEqual(await page.evaluate(() => window.tiles), requests)
    await page.evaluate(() => {
      window.offline = true
    })
    await button('定位 d.jpg').click()
    await page.getByText(/部分街道地图未能加载/).waitFor()
    await button('切回离线地图').click()
    await page.getByText('31.233333, 121.466667', { exact: true }).waitFor()
    await page.setViewportSize({ width: 375, height: 700 })
    await page.waitForFunction(
      () =>
        document.querySelector('.atlas-panel').getBoundingClientRect().top >=
        document.querySelector('.atlas-frame').getBoundingClientRect().bottom
    )
    assert.deepEqual(errors, [])
  }
)
