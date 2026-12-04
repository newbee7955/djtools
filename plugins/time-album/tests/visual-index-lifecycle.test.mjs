import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ui = { skip: process.env.DOUJIAO_ALBUM_UI_TEST !== '1', timeout: 30000 }

async function album(t, mode) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(4000)
  await page.route('http://album.test/**', route => {
    const { pathname } = new URL(route.request().url())
    if (pathname === '/album-assets/model-status.json') {
      return route.fulfill({ json: [{ id: 'vision', ready: mode !== 'missing', busy: false, bytes: 0, total: 100 }] })
    }
    const asset = pathname === '/' ? 'index.html' : pathname.slice(1)
    return route.fulfill({ path: fileURLToPath(new URL('../dist/' + asset, import.meta.url)) })
  })
  await page.addInitScript(mode => {
    localStorage.setItem('doujiao_album_idle_cluster_enabled', 'false')
    if (mode === 'missing') localStorage.setItem('vision-v1:local:Z:/first', 'on')
    window.activity = []
    window.requests = 0
    window.replies = []
    // Control just model inference. Routing, thumbnail generation, React state and IndexedDB are real.
    window.Worker = class {
      terminate() {}
      postMessage({ id }) {
        window.requests++
        const reply = error => this.onmessage({ data: error ? { id, error } : { id, vector: new Float32Array([1]) } })
        if (mode === 'slow' || mode === 'missing') window.replies.push(reply)
        else reply()
      }
    }
    const previews = new Promise(resolve => { window.allowPreviews = resolve })
    let directory = 'Z:/first'
    const files = directory => (directory === 'Z:/second' ? ['a'] :
      mode === 'mixed' ? ['a', 'b', 'broken'] : ['a', 'b']).map(name => ({
      name: name + '.jpg', relativePath: name + '.jpg', size: 1, updatedAt: 1700000000000
    }))
    window.doujiaoSDK = {
      lifecycle: { setAlbumAnalysisActive: async active => { window.activity.push(active) } },
      workspace: {
        getDirectory: async () => directory,
        listFiles: async () => {
          if (location.search === '?offline') throw Error('album offline')
          return files(directory)
        },
        selectDirectory: async () => ({ canceled: false, directoryPath: 'Z:/second' }),
        setDirectory: async path => { directory = path },
        readPhotoPreview: async path => {
          if (mode === 'mixed' || mode === 'offline') await previews
          if (path === 'broken.jpg') throw Error('bad preview')
          return { dataUrl: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' }
        }
      }
    }
  }, mode)
  await page.goto('http://album.test/')
  await page.getByRole('img', { name: 'a.jpg', exact: true }).first().waitFor({ state: 'attached' })
  const go = name => page.getByRole('navigation', { name: '相册导航' }).getByRole('button', { name, exact: true }).click()
  await go('智能搜图')
  return { page, go }
}

test('visual indexing holds background activity while waiting and persists later previews on the timeline', ui, async t => {
  const { page, go } = await album(t, 'mixed')
  assert.equal(await page.evaluate(() => window.activity.includes(true)), false)
  await page.getByRole('button', { name: '建立索引' }).click()
  await page.waitForFunction(() => window.activity.at(-1) === true)
  await page.getByText(/等待缩略图.*3 张/).waitFor()
  await go('时间轴')
  assert.equal(await page.evaluate(() => window.activity.at(-1)), true)
  await page.evaluate(() => window.allowPreviews())
  await page.waitForFunction(() => window.activity.at(-1) === false)
  assert.equal(await page.evaluate(() => window.requests), 2)
  await go('智能搜图')
  await page.getByText(/本地图像索引 2 \/ 3/).waitFor()
  await page.getByText(/缩略图不可用.*1 张/).waitFor()
  assert.equal(await page.getByRole('button', { name: '暂停索引', exact: true }).count(), 0)
  await page.getByRole('button', { name: '切换相册源' }).click()
  await page.getByRole('button', { name: /选择新文件夹/ }).click()
  await go('智能搜图')
  await page.getByText(/本地图像索引 0 \/ 1/).waitFor()
  await page.getByRole('button', { name: '建立索引' }).waitFor()
  assert.equal(await page.evaluate(() => window.activity.at(-1)), false)
})

test('pausing during inference saves the in-flight result and updates the paused count', ui, async t => {
  const { page } = await album(t, 'slow')
  await page.getByRole('button', { name: '建立索引' }).click()
  await page.waitForFunction(() => window.replies.length === 1)
  await page.getByRole('button', { name: '暂停索引' }).click()
  await page.evaluate(() => window.replies.shift()())
  await page.getByText(/本地图像索引 1 \/ 2/).waitFor()
  assert.equal(await page.evaluate(() => window.activity.at(-1)), false)
  await page.getByRole('button', { name: '继续索引' }).click()
  await page.waitForFunction(() => window.replies.length === 1)
  await page.evaluate(() => window.replies.shift()())
  await page.getByText(/本地图像索引 2 \/ 2/).waitFor()
  await page.getByText('索引已完成', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.requests), 2)
  assert.equal(await page.evaluate(() => window.activity.at(-1)), false)
})

test('a saved preference leaves an absent model alone and an explicit failed request releases activity', ui, async t => {
  const { page, go } = await album(t, 'missing')
  await page.getByText(/首次使用画面搜索/).waitFor()
  assert.equal(await page.evaluate(() => window.requests), 0)
  assert.equal(await page.evaluate(() => window.activity.includes(true)), false)
  await page.getByRole('button', { name: '建立索引' }).click()
  await page.waitForFunction(() => window.replies.length === 1)
  await go('人物')
  await page.evaluate(() => window.replies.shift()('模型不可用'))
  await go('智能搜图')
  await page.getByRole('alert').filter({ hasText: /索引已暂停.*模型不可用/ }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.activity.slice(-2)), [true, false])
})

test('a cached listing on a disconnected drive does not wait indefinitely for unavailable previews', ui, async t => {
  const { page, go } = await album(t, 'offline')
  await go('时间轴')
  await page.waitForFunction(() => document.querySelector('button[title="重新扫描相册"]')?.disabled === false)
  await page.evaluate(() => localStorage.setItem('vision-v1:local:Z:/first', 'on'))
  await page.goto('http://album.test/?offline')
  await page.getByRole('alert').filter({ hasText: /无法读取相册目录，仍可浏览本地缓存/ }).waitFor()
  await go('智能搜图')
  await page.getByText(/缩略图不可用.*2 张/).waitFor()
  assert.equal(await page.evaluate(() => window.activity.at(-1) ?? false), false)
  assert.equal(await page.evaluate(() => window.requests), 0)
})
