import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

test(
  'all eight album sections are directly reachable and remain visible at narrow widths',
  {
    skip: process.env.DOUJIAO_ALBUM_UI_TEST !== '1',
    timeout: 30000
  },
  async (t) => {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1120, height: 700 } })
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    const requests = []
    let ocrReady = false
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.pathname === '/album-assets/model-status.json') return route.fulfill({ json: [
        { id:'vision', name:'智能搜图', ready:false, busy:true, total:100, bytes:37 },
        { id:'ocr', name:'照片文字识别', ready:false, busy:false, total:4671641, bytes:0 }
      ] })
      if (url.pathname.startsWith('/album-assets/')) requests.push(url.pathname)
      if (url.pathname.endsWith('.traineddata.gz') && !ocrReady) return route.fulfill({ status: 503, body: 'canceled' })
      if (ocrReady && url.pathname.startsWith('/album-assets/')) {
        const name = url.pathname.split('/').pop()
        const file = name === 'ocr-worker.js' ? 'tesseract.js/dist/worker.min.js' :
          name.endsWith('.traineddata.gz') ? '@tesseract.js-data/' + name.split('.')[0] + '/4.0.0_best_int/' + name :
          'tesseract.js-core/' + name
        return route.fulfill({ path:fileURLToPath(new URL('../../../node_modules/' + file, import.meta.url)) })
      }
      if (url.hostname !== 'album.test' || url.pathname.startsWith('/album-assets/')) return route.abort()
      const asset = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
      return route.fulfill({ path: fileURLToPath(new URL('../dist/' + asset, import.meta.url)) })
    })
    await page.addInitScript(() => {
      window.doujiaoSDK = {
        workspace: {
          getDirectory: async () => 'Z:/album',
          listFiles: async () => [
            { name: 'photo.jpg', relativePath: 'photo.jpg', size: 1024, updatedAt: Date.now() }
          ],
          readFile: async () => 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
        }
      }
    })
    await page.goto('http://album.test/')
    await page.getByAltText('photo.jpg').first().waitFor()
    const nav = page.getByRole('navigation', { name: '相册导航' })
    const labels = ['时间轴', '人物', '智能搜图', '智能整理', '地图', '旅行', '成长', '视频']
    const buttons = nav.getByRole('button')
    assert.equal(await buttons.count(), labels.length)
    for (const width of [1120, 760, 375, 320]) {
      await page.setViewportSize({ width, height: 700 })
      for (const name of labels) {
        const btn = nav.getByRole('button', { name, exact: true })
        const rect = await btn.boundingBox()
        assert.ok(
          rect && rect.x >= 0 && rect.x + rect.width <= width + 0.1 && rect.height > 24,
          name + ' at ' + width
        )
        assert.ok(await btn.evaluate((el) => el.scrollWidth <= el.clientWidth), name + ' clipped at ' + width)
      }
    }
    async function go(name) {
      await nav.getByRole('button', { name, exact: true }).click()
      assert.equal(await nav.locator('[aria-current="page"]').getAttribute('aria-label'), name)
    }
    await go('智能整理')
    await page.getByText('开始查重', { exact: true }).waitFor()
    await page.getByText('照片文字', { exact: true }).click()
    await page.getByText('开始识字', { exact: true }).waitFor()
    await page.getByText(/首次识字.*4.5 MB/).waitFor()
    await page.getByText('多人合照', { exact: true }).click()
    await page.getByText(/选择两位或更多人物/).waitFor()
    await go('智能搜图')
    await page.getByText(/正在准备智能搜图模型.*37%/).waitFor()
    assert.deepEqual(requests, [])
    await page.getByPlaceholder(/描述画面/).fill('海边')
    await go('地图')
    await page.getByLabel('照片拍摄地点').waitFor()
    await go('旅行')
    await page.getByText(/按拍摄位置和日期/).waitFor()
    await go('成长')
    await page.getByText(/请先到人物页标记家庭成员/).waitFor()
    await go('视频')
    await page.getByText('选择视频', { exact: true }).waitFor()
    await go('智能搜图')
    assert.equal(await page.getByPlaceholder(/描述画面/).inputValue(), '海边')
    await go('智能整理')
    await page.getByText('照片文字', { exact: true }).click()
    await page.getByRole('button', { name: '开始识字', exact: true }).click()
    await page.getByText(/任务已暂停.*识字模型未就绪/).waitFor()
    assert.ok(requests.some(name => name.endsWith('.traineddata.gz')))
    ocrReady = true
    await page.getByRole('button', { name: '开始识字', exact: true }).click()
    await page.getByText(/已处理 1 \/ 1 张/).waitFor({timeout:10000})
    await go('人物')
    assert.equal(await page.locator('.discover').count(), 0)
    await go('时间轴')
    await page.getByAltText('photo.jpg').first().waitFor()
    assert.deepEqual(errors, [])
  }
)
