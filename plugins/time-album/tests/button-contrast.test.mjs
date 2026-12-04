import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

// Include the CSS the host injects after plugin startup. Testing Tailwind alone
// misses overrides on buttons that also have hover or opacity utilities.
const host = readFileSync(
  new URL('../../../apps/host/src/main/container/plugin-view.ts', import.meta.url),
  'utf8'
)
function themeCSS(theme) {
  if (theme === 'dark') return ''
  const tick = String.fromCharCode(96)
  return host
    .split('const ' + theme.toUpperCase() + '_THEME_CSS = ' + tick)[1]
    .split(tick)[0]
    .replaceAll('\\\\', '\\')
}

function measure(button) {
  const rgb = (value) => value.match(/[\d.]+/g).map(Number)
  const over = (top, base, opacity = top[3] ?? 1) => base.map((c, i) => top[i] * opacity + c * (1 - opacity))
  const luma = (color) =>
    color
      .map((v) => v / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0)
  const nodes = [button, ...button.querySelectorAll('*')].filter(
    (el) =>
      el.getClientRects().length &&
      Array.from(el.childNodes).some((n) => n.nodeType === 3 && /[\p{L}\p{N}]/u.test(n.textContent))
  )
  return (nodes.length ? nodes : [button]).map((el) => {
    const layers = []
    for (let n = el; n; n = n.parentElement) layers.unshift(getComputedStyle(n))
    let bg = [255, 255, 255],
      opacity = 1
    for (const layer of layers) {
      opacity *= Number(layer.opacity)
      const fill = rgb(layer.backgroundColor)
      bg = over(fill, bg, opacity * (fill[3] ?? 1))
    }
    const ink = rgb(getComputedStyle(el).color)
    const fg = over(ink, bg, opacity * (ink[3] ?? 1))
    const [a, b] = [luma(fg), luma(bg)].sort((x, y) => x - y)
    return {
      text: el.innerText.trim().slice(0, 25) || button.title,
      ratio: +((b + 0.05) / (a + 0.05)).toFixed(2),
      foreground: fg.map(Math.round),
      background: bg.map(Math.round)
    }
  })
}

test(
  'album action labels contrast against rendered surfaces in all host themes',
  {
    skip: process.env.DOUJIAO_ALBUM_UI_TEST !== '1',
    timeout: 60000
  },
  async (t) => {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1100, height: 780 } })
    page.setDefaultTimeout(3500)
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.hostname !== 'album.test') return route.abort()
      if (url.pathname === '/album-assets/model-status.json') return route.fulfill({ json: [] })
      const asset = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
      return route.fulfill({ path: fileURLToPath(new URL('../dist/' + asset, import.meta.url)) })
    })
    await page.addInitScript(() => {
      const anniversary = new Date()
      anniversary.setFullYear(anniversary.getFullYear() - 1)
      const photos = [
        { name: 'photo.jpg', relativePath: 'photo.jpg', size: 1024, updatedAt: anniversary.getTime() }
      ]
      window.doujiaoSDK = {
        workspace: {
          getDirectory: async () => 'Z:/album',
          listFiles: async (_scope, _ext, _dir, _rec, onBatch) => {
            onBatch?.(photos)
            if (location.search === '?pending') return new Promise(() => {})
            return photos
          },
          readFile: async () => 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
        }
      }
    })
    const failures = []
    const samples = []
    const cluster = []
    const button = (name) => page.getByRole('button', { name }).first()
    const go = async (name) =>
      page.getByRole('navigation', { name: '相册导航' }).getByRole('button', { name, exact: true }).click()
    async function check(locator, states = ['normal', 'hover']) {
      await locator.waitFor()
      for (const state of states) {
        if (state === 'hover') await locator.hover()
        else if (state === 'focus') await locator.focus()
        else await page.mouse.move(0, 0)
        for (const theme of ['light', 'dark', 'cyber']) {
          await page.evaluate(
            ({ theme, css }) => {
              document.documentElement.dataset.theme = theme
              document.body.dataset.theme = theme
              let style = document.querySelector('#host-theme')
              if (!style) {
                style = document.createElement('style')
                style.id = 'host-theme'
                document.head.append(style)
              }
              style.textContent = css + ' * { transition:none !important; animation:none !important }'
            },
            { theme, css: themeCSS(theme) }
          )
          for (const result of await locator.evaluate(measure)) {
            samples.push(result.ratio)
            if (theme === 'light' && state === 'normal' && /立即(全量|增量)聚类/.test(result.text))
              cluster.push(result.ratio)
            if (result.ratio < 4.5)
              failures.push(
                [
                  theme,
                  state,
                  result.text,
                  result.ratio,
                  result.foreground.join(','),
                  result.background.join(',')
                ].join(' ')
              )
          }
        }
      }
    }
    await page.goto('http://album.test/?pending')
    await go('人物')
    await check(button(/立即增量聚类/), ['normal', 'focus', 'hover'])
    await check(button(/立即全量聚类/))
    await check(button(/深度人脸聚类/))
    await check(button(/新建人物/))
    const toggle = page.getByRole('switch', { name: '后台自动' })
    await check(toggle)
    await toggle.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    await check(toggle)
    await button(/手动新建人物/).click()
    await check(button(/确定创建/))
    await button(/^取消$/).click()
    await button(/深度人脸聚类/).click()
    await check(button(/立即下载离线模型/))
    await check(button(/^关闭$/))
    await page.goto('http://album.test/')
    await check(button(/一键放映回忆/))
    await button(/一键放映回忆/).click()
    await check(button(/^3s$/))
    await check(page.getByTitle('退出放映 (ESC)'))
    await page.getByTitle('退出放映 (ESC)').click()
    await page.getByAltText('photo.jpg').first().locator('..').click()
    await check(page.getByTitle('查找相似照片'))
    await check(page.getByTitle('还原'))
    await check(button(/归入人物/))
    await button(/归入人物/).click()
    await check(button(/^添加$/))
    await page.getByTitle('关闭 (ESC)').click()
    await page.getByTitle('按时间段筛选').click()
    await button(/^近3年$/).click()
    await check(button(/^近3年$/))
    await check(button(/切换相册源/))
    await button(/切换相册源/).click()
    await check(button(/选择新文件夹/))
    await check(button(/在资源管理器中打开/))
    await check(button(/本地文件夹/))
    await button(/对象存储 \(S3/).click()
    await check(button(/新建$/))
    await button(/新建$/).click()
    await check(button(/取消编辑/))
    await check(button(/^显示$/))
    await check(page.locator('button.bg-confirm').first())
    await check(page.locator('button.album-secondary').last())
    await check(button(/保存配置/))
    await check(button(/测试连通性/))
    await page.goto('http://album.test/')
    await go('智能整理')
    await check(button(/重复与优选/))
    await check(button(/开始查重/))
    await go('智能搜图')
    await check(button(/^搜索$/), ['disabled'])
    await page.getByPlaceholder(/描述画面/).fill('海边')
    await check(button(/^搜索$/))
    await go('地图')
    await check(button(/^放大$/))
    await go('视频')
    await check(button(/搜索视频/), ['disabled'])
    assert.equal(cluster.length, 2)
    t.diagnostic(
      samples.length +
        ' label samples, minimum contrast ' +
        Math.min(...samples) +
        ', clustering ' +
        cluster.join('/')
    )
    assert.deepEqual(failures, [])
  }
)
