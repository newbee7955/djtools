import assert from 'node:assert/strict'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'

const root = resolve(import.meta.dirname, '../../..')
const hostViewPath = join(root, 'apps/host/src/main/container/plugin-view.ts')
const hostSource = readFileSync(hostViewPath, 'utf8')

function extractThemeCSS(theme) {
  if (theme === 'dark') return ''
  const marker = `const ${theme.toUpperCase()}_THEME_CSS = \``
  const part = hostSource.split(marker)[1]
  assert.ok(part, `Missing ${theme.toUpperCase()}_THEME_CSS in plugin-view.ts`)
  return part.split('`')[0].replaceAll('\\\\', '\\')
}

function loadPluginCSS(pluginId) {
  const assetsDir = join(root, 'plugins', pluginId, 'dist', 'assets')
  if (!existsSync(assetsDir)) return ''
  return readdirSync(assetsDir)
    .filter((file) => file.endsWith('.css'))
    .map((file) => readFileSync(join(assetsDir, file), 'utf8'))
    .join('\n')
}

function makeHoverCloneCSS(css) {
  return css.replace(/:hover\b/g, '.__force-hover')
}

const CASES = [
  {
    plugin: 'video-analyzer',
    label: '解析',
    cls: 'px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs disabled:opacity-50',
    checkDisabled: true
  },
  {
    plugin: 'video-analyzer',
    label: '关闭',
    cls: 'px-3 py-1 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px]'
  },
  {
    plugin: 'video-analyzer',
    label: '‹',
    cls: 'w-9 h-9 rounded-full border border-slate-700/80 bg-slate-900/80 hover:bg-slate-800 text-slate-200 flex items-center justify-center text-lg shadow-lg transition-colors'
  },
  {
    plugin: 'samba-manager',
    label: '下载',
    cls: 'px-2 py-1 rounded bg-slate-800 hover:bg-emerald-600 text-slate-200 hover:text-white'
  },
  {
    plugin: 'samba-manager',
    label: '名称',
    cls: 'px-2 py-1 rounded bg-slate-800 text-white font-semibold'
  },
  {
    plugin: 'samba-manager',
    label: '确认删除',
    cls: 'px-3 py-1.5 rounded-lg bg-rose-600 text-xs font-semibold text-white hover:bg-rose-500'
  },
  {
    plugin: 'object-storage',
    label: '删除选中',
    cls: 'flex items-center gap-1 px-3 py-1 bg-rose-950/60 border border-rose-500/40 text-rose-300 hover:bg-rose-900/60 rounded-xl transition'
  },
  {
    plugin: 'image-editor',
    label: '清空图库',
    cls: 'px-2 py-1 bg-rose-950/60 hover:bg-rose-900 text-rose-300 border border-rose-800/60 rounded transition active:scale-95',
    checkDisabled: true
  },
  {
    plugin: 'clipboard-history',
    label: '合并复制',
    cls: 'px-2.5 py-1 rounded-lg border text-xs font-medium transition-colors flex items-center gap-1 bg-emerald-600/20 hover:bg-emerald-600/35 border-emerald-500/30 text-emerald-300',
    checkDisabled: true
  },
  {
    plugin: 'notepad',
    label: '历史版本',
    cls: 'px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-white border border-slate-700 text-xs flex items-center gap-1.5 font-medium transition-colors shadow-xs'
  },
  {
    plugin: 'notepad',
    label: '新建便签',
    cls: 'flex-1 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs flex items-center justify-center gap-1 shadow transition-colors font-medium'
  },
  {
    plugin: 'notepad',
    label: '确认删除',
    cls: 'px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-xs font-semibold shadow transition-colors flex items-center gap-1',
    checkDisabled: true
  },
  {
    plugin: 'downloader',
    label: '下载视频',
    cls: 'ml-1 px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-medium text-xs shadow-md shadow-emerald-600/20 transition-all disabled:opacity-50',
    checkDisabled: true
  },
  {
    plugin: 'downloader',
    label: '解析抖音',
    cls: 'px-6 py-2.5 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 font-semibold text-sm transition-all disabled:opacity-50 shadow-lg shadow-emerald-500/20',
    checkDisabled: true
  },
  {
    plugin: 'downloader',
    label: '批量推入下载',
    cls: 'px-4 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-xs shadow-md shadow-indigo-600/20 transition-colors'
  },
  {
    plugin: 'media-converter',
    label: '播放',
    cls: 'bg-emerald-900/40 hover:bg-emerald-800/60 border border-emerald-700 text-emerald-300 px-2.5 py-1 rounded text-xs cursor-pointer transition'
  },
  {
    plugin: 'media-converter',
    label: '重新检测',
    cls: 'bg-amber-600 hover:bg-amber-500 text-white font-medium px-3 py-1 rounded cursor-pointer transition'
  },
  {
    plugin: 'media-converter',
    label: '选择媒体文件',
    cls: 'w-full py-2 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-xl text-xs font-medium text-slate-200 transition cursor-pointer flex items-center justify-center gap-1.5'
  },
  {
    plugin: 'lan-transfer',
    label: '复制',
    cls: 'flex-shrink-0 px-2.5 py-1 bg-sky-500/10 hover:bg-sky-500/20 text-sky-400 rounded-lg text-[11px] border border-sky-500/30 transition-all font-medium'
  },
  {
    plugin: 'lan-transfer',
    label: '打开接收文件夹',
    cls: 'text-xs text-sky-400 hover:text-sky-300 flex items-center gap-1 mb-2 font-medium'
  },
  {
    plugin: 'screen-pin',
    label: '穿透开关',
    cls: 'p-1 rounded transition-colors bg-sky-500/30 text-sky-300 border border-sky-400/50 hover:bg-sky-500/40 shadow-sm'
  },
  {
    plugin: 'screen-pin',
    label: '完成',
    cls: 'px-1.5 py-0.5 rounded text-[11px] font-medium whitespace-nowrap transition-colors bg-emerald-600/80 hover:bg-emerald-500 text-white',
    checkDisabled: true
  },
  {
    plugin: 'screen-pin',
    label: '一键取消所有穿透',
    cls: 'px-3 py-1.5 bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold rounded-xl text-xs shadow-md shadow-amber-500/20 active:scale-95 transition-all'
  },
  {
    plugin: 'dev-toys',
    label: '解码',
    cls: 'bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 px-3 py-1.5 rounded text-xs font-medium cursor-pointer'
  },
  {
    plugin: 'ocr-recognizer',
    label: '去换行',
    cls: 'hover:text-indigo-300 bg-slate-800/70 hover:bg-slate-800 px-2 py-0.5 rounded cursor-pointer transition disabled:opacity-40',
    checkDisabled: true
  },
  {
    plugin: 'markdown-editor',
    label: '重新加载',
    cls: 'px-2.5 py-1 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 font-medium transition-colors'
  },
  {
    plugin: 'time-album',
    label: '找相似',
    wrapperClass: 'album-media bg-black/95',
    cls: 'rounded-lg px-3 py-2 text-xs bg-white/10 hover:bg-white/20 text-white',
    minNormal: 4.5,
    minHover: 4.5
  }
]

test('LIGHT_THEME_CSS 不包含会误伤实心按钮的宽泛子串选择器', () => {
  const lightCSS = extractThemeCSS('light')
  for (const forbidden of [
    '[class*="bg-emerald-50"]',
    '[class*="bg-indigo-50"]',
    '[class*="bg-amber-50"]',
    '[class*="bg-rose-50"]',
    '[class*="bg-blue-50"]',
    'button[class*="bg-emerald"]'
  ]) {
    assert.equal(
      lightCSS.includes(forbidden),
      false,
      `LIGHT_THEME_CSS must not include substring selector ${forbidden}`
    )
  }
})

test('全插件按钮在 dark / light / cyber 主题及 normal / hover / disabled 状态下文字对比度达标', { timeout: 60000 }, async (t) => {
  const lightCSS = extractThemeCSS('light')
  const cyberCSS = extractThemeCSS('cyber')
  const browser = await chromium.launch()
  t.after(() => browser.close())

  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  const byPlugin = new Map()
  for (const item of CASES) {
    if (!byPlugin.has(item.plugin)) byPlugin.set(item.plugin, [])
    byPlugin.get(item.plugin).push(item)
  }

  const failures = []

  for (const [plugin, cases] of byPlugin) {
    const pluginCSS = loadPluginCSS(plugin)
    assert.ok(pluginCSS.length > 0, `Missing compiled CSS for plugin ${plugin}`)

    await page.setContent(
      '<!doctype html><html><head><style id="p-css"></style><style id="p-hover"></style><style id="h-css"></style><style id="h-hover"></style></head><body class="bg-slate-900 text-slate-100"><div id="card" class="bg-slate-900 p-4"></div></body></html>'
    )
    await page.evaluate(
      ({ pluginCSS, pluginHoverCSS, cases }) => {
        document.getElementById('p-css').textContent = pluginCSS
        document.getElementById('p-hover').textContent = pluginHoverCSS
        const card = document.getElementById('card')
        cases.forEach((c, idx) => {
          const host = c.wrapperClass ? document.createElement('div') : card
          if (c.wrapperClass) {
            host.className = c.wrapperClass
            card.appendChild(host)
          }
          const addBtn = (state, extraCls, disabled) => {
            const btn = document.createElement('button')
            btn.type = 'button'
            btn.disabled = disabled
            btn.dataset.idx = String(idx)
            btn.dataset.state = state
            btn.className = extraCls ? `${c.cls} ${extraCls}` : c.cls
            btn.innerHTML = `<span>${c.label}</span>`
            host.appendChild(btn)
          }
          addBtn('normal', '', false)
          addBtn('hover', '__force-hover', false)
          if (c.checkDisabled) addBtn('disabled', '', true)
        })
      },
      { pluginCSS, pluginHoverCSS: makeHoverCloneCSS(pluginCSS), cases }
    )

    for (const theme of ['dark', 'light', 'cyber']) {
      const themeCSS = theme === 'light' ? lightCSS : theme === 'cyber' ? cyberCSS : ''
      await page.evaluate(
        ({ theme, themeCSS, hoverThemeCSS }) => {
          document.documentElement.setAttribute('data-theme', theme)
          document.body.setAttribute('data-theme', theme)
          document.getElementById('h-css').textContent =
            themeCSS + '\n* { transition: none !important; animation: none !important; }'
          document.getElementById('h-hover').textContent = hoverThemeCSS
        },
        { theme, themeCSS, hoverThemeCSS: makeHoverCloneCSS(themeCSS) }
      )

      const results = await page.evaluate(() => {
        const parseRgb = (v) => (v.match(/[\d.]+/g) || [0, 0, 0, 1]).map(Number)
        const over = (top, base, alpha = top[3] ?? 1) =>
          base.map((c, i) => top[i] * alpha + c * (1 - alpha))
        const luma = (c) =>
          c
            .map((v) => v / 255)
            .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
            .reduce((s, n, i) => s + n * [0.2126, 0.7152, 0.0722][i], 0)
        const contrast = (c1, c2) => {
          const [a, b] = [luma(c1), luma(c2)].sort((x, y) => x - y)
          return +((b + 0.05) / (a + 0.05)).toFixed(2)
        }
        const gradientColors = (bgImg) => {
          if (!bgImg || bgImg === 'none') return []
          const matches = bgImg.match(/rgba?\([^)]+\)/g)
          return matches ? matches.map(parseRgb) : []
        }

        const out = []
        for (const btn of document.querySelectorAll('#card button')) {
          const span = btn.querySelector('span')
          const parentLayers = []
          for (let n = btn.parentElement; n; n = n.parentElement) parentLayers.unshift(getComputedStyle(n))
          let parentBg = [255, 255, 255]
          let parentOp = 1
          for (const layer of parentLayers) {
            parentOp *= Number(layer.opacity)
            const fill = parseRgb(layer.backgroundColor)
            parentBg = over(fill, parentBg, parentOp * (fill[3] ?? 1))
          }

          const cs = getComputedStyle(btn)
          const elOp = parentOp * Number(cs.opacity)
          const gStops = gradientColors(cs.backgroundImage)
          const fills = gStops.length > 0 ? gStops : [parseRgb(cs.backgroundColor)]
          const ink = parseRgb(getComputedStyle(span).color)
          const inkAlpha = (ink[3] ?? 1) * Number(getComputedStyle(span).opacity)

          let worstRatio = 999
          for (const fill of fills) {
            const fillAlpha = fill[3] ?? 1
            const renderedBg = over(fill, parentBg, fillAlpha * elOp)
            const layerAlpha = inkAlpha + fillAlpha * (1 - inkAlpha)
            const layerColor =
              layerAlpha > 0
                ? [0, 1, 2].map((i) => (ink[i] * inkAlpha + fill[i] * fillAlpha * (1 - inkAlpha)) / layerAlpha)
                : [0, 0, 0]
            const renderedFg = over(layerColor, parentBg, layerAlpha * elOp)
            const ratio = contrast(renderedFg, renderedBg)
            if (ratio < worstRatio) worstRatio = ratio
          }

          out.push({
            idx: Number(btn.dataset.idx),
            state: btn.dataset.state,
            ratio: worstRatio,
            rawColor: getComputedStyle(span).color,
            rawBg: cs.backgroundImage !== 'none' ? cs.backgroundImage : cs.backgroundColor
          })
        }
        return out
      })

      for (const r of results) {
        const meta = cases[r.idx]
        // 重点保证 light 主题自身达标（normal/hover >= 3.0，disabled >= 2.2），
        // dark/cyber 下允许保留 Tailwind 原生 hover 色值（如 emerald-500 / amber-500，最低 >= 2.0）
        const minExpected =
          r.state === 'disabled'
            ? (meta.minDisabled ?? 2.2)
            : theme === 'light'
              ? (r.state === 'hover' ? (meta.minHover ?? 3.0) : (meta.minNormal ?? 3.0))
              : (r.state === 'hover' ? (meta.minDarkHover ?? 2.0) : (meta.minDarkNormal ?? 2.95))
        if (r.ratio < minExpected) {
          failures.push(
            `[${theme}][${plugin}][${meta.label}][${r.state}] ratio=${r.ratio} < ${minExpected} (color=${r.rawColor}, bg=${r.rawBg})`
          )
        }
      }
    }
  }

  assert.deepEqual(failures, [])
})
