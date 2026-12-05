import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { _electron } from 'playwright'

async function until(read, ms = 12000) {
  const end = Date.now() + ms
  do {
    const result = await read()
    if (result) return result
    await delay(100)
  } while (Date.now() < end)
}

// Exercises the installed plugin's DOM click, its preload/IPC, and the packaged
// account window and preload. An offline loopback endpoint needs no actual account.
test('packaged remote assistance opens and reuses the native account and devices window while offline', {
  skip: !process.env.DOUJIAO_PACKAGED_EXE, timeout: 60000,
}, async t => {
  const executablePath = path.resolve(process.env.DOUJIAO_PACKAGED_EXE)
  const files = await readdir(path.join(path.dirname(executablePath), 'resources/registry/bundled'))
  const plugin = files.map(file => /^remote-assist-v([\d.]+)\.zip$/.exec(file)).filter(Boolean)
  assert.equal(plugin.length, 1)
  const profile = 'account-open-test-' + randomUUID()
  const app = await _electron.launch({ executablePath,
    args: ['--profile=' + profile, '--disable-gpu', '--window-position=-32000,-32000'],
    env: { ...process.env, DOUJIAO_PROFILE: profile, DOUJIAO_SIGNAL_URL: 'ws://127.0.0.1:1/v1/signal' },
  })
  let profileDir
  t.after(async () => {
    const child = app.process()
    await app.evaluate(({ app }) => { setImmediate(() => app.quit()) }).catch(() => {})
    if (!await until(() => child.exitCode !== null || child.signalCode !== null, 7000)) child.kill()
    if (profileDir) await rm(profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  })
  const [root, actual] = await app.evaluate(({ app }) => [app.getPath('appData'), app.getPath('userData')])
  assert.equal(actual, path.join(root, 'doujiao-' + profile))
  profileDir = actual
  await app.firstWindow()
  const main = await until(async () => {
    for (const page of app.windows()) {
      if (await page.evaluate(() => !!window.hostAPI?.listPlugins).catch(() => false)) return page
    }
  })
  assert.ok(main, 'main window')
  await main.evaluate(async version => {
    const api = window.hostAPI
    if (!(await api.listPlugins()).some(p => (p.id || p.manifest?.id) === 'remote-assist')) {
      await api.installMarketPlugin('remote-assist', version)
    }
    await api.showPlugin('remote-assist')
  }, plugin[0][1])
  const click = () => app.evaluate(async ({ webContents }) => {
    const plugin = webContents.getAllWebContents().find(w => w.getURL().startsWith('doujiao-plugin://remote-assist/'))
    if (!plugin) return false
    const target = await plugin.executeJavaScript(`(() => {
      const button = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '账号与设备');
      if (!button || button.disabled) return false;
      const rect = button.getBoundingClientRect();
      const x = Math.floor(rect.x + rect.width / 2), y = Math.floor(rect.y + rect.height / 2);
      return button.contains(document.elementFromPoint(x,y)) && {x,y};
    })()`)
    if (!target) return false
    plugin.focus()
    plugin.sendInputEvent({ type:'mouseDown',button:'left',clickCount:1,...target })
    plugin.sendInputEvent({ type:'mouseUp',button:'left',clickCount:1,...target })
    return true
  })
  assert.ok(await until(click), 'installed plugin rendered a working account button')
  const accountWindows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .filter(win => win.getTitle().includes('账号与设备') && win.isVisible()).map(win => win.id))
  const ids = await until(async () => (await accountWindows()).length && await accountWindows())
  assert.ok(ids, 'click opens a visible account window even if the signal endpoint is offline')
  const page = await until(async () => {
    for (const win of app.windows()) {
      if (await win.locator('#origin').count().catch(() => 0)) return win
    }
  })
  assert.ok(page, 'trusted account document')
  await page.waitForFunction(() => document.getElementById('origin')?.textContent === 'http://127.0.0.1:1')
  assert.ok(await page.locator('#email').isVisible())
  await t.test('idle account window does not set WDA_EXCLUDEFROMCAPTURE on Windows so remote desktop tools can display it', {
    skip: process.platform !== 'win32',
  }, async () => {
    const hwnd = await app.evaluate(({ BrowserWindow }, id) => {
      const w = BrowserWindow.fromId(id)
      return w ? w.getNativeWindowHandle().readBigUInt64LE(0).toString() : ''
    }, ids[0])
    assert.ok(hwnd, 'native HWND available')
    const ps = [
      `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class DA { [DllImport("user32.dll")] public static extern bool GetWindowDisplayAffinity(IntPtr hWnd, out uint dwAffinity); }'`,
      `[uint32]$a = 0`,
      `$ok = [DA]::GetWindowDisplayAffinity([IntPtr]::new([Int64]${hwnd}), [ref]$a)`,
      `if (-not $ok) { throw 'GetWindowDisplayAffinity failed' }`,
      `Write-Output $a`,
    ].join('; ')
    const affinity = Number(execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim())
    assert.equal(affinity, 0, `expected WDA_NONE (0) when idle, got 0x${affinity.toString(16)}`)
  })
  await click()
  await delay(150)
  assert.deepEqual(await accountWindows(), ids)
  await t.test('a click brings back the same hidden account window', async () => {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).hide(), ids[0])
    assert.equal((await accountWindows()).length,0)
    assert.ok(await until(click,3000))
    assert.ok(await until(async () => (await accountWindows())[0] === ids[0],3000))
  })
  await t.test('a click retrieves a window left off screen after a display change', async () => {
    const visible = () => app.evaluate(({ BrowserWindow, screen }, id) => {
      const { x,y,width,height }=BrowserWindow.fromId(id).getBounds()
      return screen.getAllDisplays().some(({workArea:b}) => x+width>b.x && x<b.x+b.width && y+height>b.y && y<b.y+b.height)
    }, ids[0])
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).setPosition(-16000,-16000), ids[0])
    assert.ok(!await visible(), 'isolated account window now lies outside the desktop')
    assert.ok(await until(click,3000))
    assert.ok(await until(visible,3000), 'click brings the account window back to a connected display')
  })
  await t.test('an unavailable host action reports a visible and actionable error in the plugin', async () => {
    await app.evaluate(({ BrowserWindow, ipcMain }, id) => {
      BrowserWindow.fromId(id).close()
      // Simulate a host without the action. Never relax sender checks or call account actions.
      ipcMain.removeHandler('plugin:remote-assist:open-account')
    }, ids[0])
    assert.ok(await until(click,3000))
    const feedback = () => app.evaluate(async ({ webContents }) => {
      const plugin=webContents.getAllWebContents().find(w=>w.getURL().startsWith('doujiao-plugin://remote-assist/'))
      return plugin.executeJavaScript("document.querySelector('[role=alert]')?.innerText")
    })
    assert.match(String(await until(feedback,3000)), /账号窗口.*(更新|重试|设置)/)
  })
})
