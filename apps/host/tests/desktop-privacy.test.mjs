import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const historyApi = await import('../src/main/services/clipboard-history.ts').catch(() => ({}))
async function root(t) {
  const dir = await mkdtemp(join(tmpdir(), 'doujiao-privacy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
function open(t, directory, now = Date.now) {
  assert.equal(typeof historyApi.ClipboardHistory, 'function', 'clipboard history engine unavailable')
  let listener, stops = 0, readCount = 0, seq = 0, current, withApps
  const history = new historyApi.ClipboardHistory(directory, {
    watch(queryApps, cb) {
      withApps = queryApps; listener = cb
      return { stop() { listener = undefined; stops++ }, async current(sequence) { return sequence === seq } }
    },
    read() { readCount++; return current }
  }, true, now)
  t.after(() => history.stop())
  return {
history, get listener() { return listener }, get withApps() { return withApps }, get reads() { return readCount }, get stops() { return stops },
    async signal(content, foreground = 'editor.exe', owner = '', sequence = ++seq) {
      current = content; seq = sequence
      if (listener) await listener({ sequence, foreground, owner })
      return sequence
    }
}
}
test('disabled history reads nothing, ignores unchanged sequences and pauses until the stored deadline', async t => {
  const dir = await root(t)
  let now = Date.now()
  const h = open(t, dir, () => now)
  assert.equal((await h.history.getSettings()).enabled, false)
  assert.equal(h.listener, undefined)
  await h.signal({ type: 'text', text: 'preexisting' })
  await h.history.configure({ enabled: true })
  assert.equal(h.withApps, false)
  const n = await h.signal({ type: 'text', text: 'one' })
  await h.signal({ type: 'text', text: 'same sequence' }, 'editor.exe', '', n)
  assert.equal(h.reads, 1)
  await h.history.pause(15)
  assert.equal(h.listener, undefined)
  await h.signal({ type: 'text', text: 'paused' })
  assert.deepEqual((await h.history.getHistory()).map(x => x.text), ['one'])
  await h.history.stop()
  now += 15 * 60000 + 10
  const resumed = open(t, dir, () => now)
  assert.equal((await resumed.history.getSettings()).pausedUntil, 0)
  assert.equal(typeof resumed.listener, 'function')
  await resumed.history.configure({ excludedApps: ['Password.EXE'] })
  assert.equal(resumed.withApps, true)
  await resumed.signal({ type: 'text', text: 'private' }, 'PASSWORD.exe')
  await resumed.signal({ type: 'text', text: 'missing source' }, '')
  await resumed.signal({ type: 'text', text: 'private owner' }, 'editor.exe', 'Password.exe')
  assert.equal(resumed.reads, 0)
  await resumed.signal({ type: 'text', text: 'allowed' })
  assert.deepEqual((await resumed.history.getHistory()).map(x => x.text), ['allowed', 'one'])
})
test('legacy image and pinned text survive migration; age limits and ordered changes remove only unreferenced blobs', async t => {
  const dir = await root(t)
  const image = 'data:image/png;base64,YWJj'
  const now = Date.now()
  await writeFile(join(dir, 'clipboard-history.json'), JSON.stringify({
items: [
      { id: 'pic', type: 'image', dataUrl: image, thumbnail: image, timestamp: now, width: 2, height: 3 },
      { id: 'kept', text: 'pin', pinned: true, timestamp: 1 }, { id: 'old', content: 'old', timestamp: 1 }
    ]
}))
  const h = open(t, dir)
  assert.equal((await h.history.getHistory()).find(x => x.id === 'pic').dataUrl, image)
  const disk = await readFile(join(dir, 'clipboard-history.json'), 'utf8')
  assert.equal(disk.includes('base64'), false)
  assert.ok((await readdir(join(dir, 'clipboard-images'))).length > 0)
  assert.equal((await h.history.listPreviews()).find(x => x.id === 'pic').dataUrl, undefined)
  assert.equal(await h.history.getImage('pic'), image)
  await h.history.configure({ retentionDays: 7, enabled: true })
  assert.deepEqual((await h.history.getHistory()).map(x => x.id).sort(), ['kept', 'pic'])
  await h.signal({ type: 'image', bytes: Buffer.from('xyz'), width: 2, height: 3 })
  await h.signal({ type: 'image', bytes: Buffer.from('uvw'), width: 2, height: 3 })
  assert.equal((await h.history.getHistory()).filter(x => x.type === 'image').length, 3)
  await Promise.all([h.history.togglePin('pic'), h.history.clearHistory(), h.history.deleteItem('pic')])
  assert.deepEqual((await h.history.getHistory()).map(x => x.id), ['kept'])
  assert.deepEqual(await readdir(join(dir, 'clipboard-images')), [])
  await h.history.stop()
  const reload = open(t, dir)
  assert.deepEqual((await reload.history.getHistory()).map(x => x.id), ['kept'])
})
test('renderer throttling keeps ordinary windows at defaults and exempts the recording audio window', async () => {
  const main = await readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(main, /disable-renderer-backgrounding|disable-background-timer-throttling|disable-backgrounding-occluded-windows|CalculateNativeWinOcclusion/)
  const overlay = await readFile(new URL('../src/main/services/recording-overlay-manager.ts', import.meta.url), 'utf8')
  assert.match(overlay, /backgroundThrottling:\s*false/)
})
test('a recursive workspace scan and Git operations return promises and preserve paths, status and UTF-8 messages', async t => {
  const rootDir = await root(t)
  const src = await readFile(new URL('../src/main/services/workspace-service.ts', import.meta.url), 'utf8')
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const exports = {}
  const serviceRequire = createRequire(new URL('../src/main/services/workspace-service.ts', import.meta.url))
  vm.runInNewContext(js, { exports, require: id => id === 'electron' ? { app: { getPath: () => rootDir } } : serviceRequire(id), process, Buffer, console })
  const service = exports.WorkspaceService.getInstance()
  const dir = join(rootDir, 'docs')
  await mkdir(join(dir, '子目录'), { recursive: true })
  await writeFile(join(dir, '子目录', '笔记.txt'), 'demo')
  service.setDirectory('notepad', dir)
  const pending = service.listFiles('notepad', ['txt'], '', true)
  assert.equal(typeof pending.then, 'function', 'the recursive scan must yield the main thread')
  assert.equal((await pending)[0].relativePath, '子目录/笔记.txt')
  const installed = service.isGitInstalled()
  assert.equal(typeof installed.then, 'function', 'git must run off the main loop')
  assert.equal(await installed, true)
  const oldEnv = {}
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
    oldEnv[key] = process.env[key]; process.env[key] = key.endsWith('EMAIL') ? 'fixture@localhost' : 'Fixture'
  }
  t.after(() => { for (const [k, v] of Object.entries(oldEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v })
  assert.equal((await service.gitInit('notepad')).success, true)
  const saved = await service.gitCommit('notepad', '保存文档', ['子目录/笔记.txt'])
  assert.equal(saved.success, true, saved.error)
  assert.equal((await service.gitLog('notepad', undefined, 1))[0].message, '保存文档')
  assert.equal(await service.gitShowFile('notepad', saved.commitHash, '子目录/笔记.txt'), 'demo')
  await writeFile(join(dir, '子目录', '笔记.txt'), 'changed')
  assert.equal((await service.gitStatus('notepad')).modifiedFiles[0], '子目录/笔记.txt')
})

test('pause expiry wakes an idle monitor, invalid settings leave consent intact, and backup preferences carry no history or consent', async t => {
  const h = open(t, await root(t))
  await h.history.configure({ enabled: true, retentionDays: 30, excludedApps: ['Mail.EXE'] })
  await h.signal({ type: 'text', text: 'fixture' })
  await h.history.pause(0.0004)
  for (let i = 0; i < 100 && !h.listener; i++) await new Promise(r => setTimeout(r, 5))
  assert.equal(typeof h.listener, 'function')
  assert.equal((await h.history.getSettings()).pausedUntil, 0)
  await assert.rejects(h.history.configure({ enabled: 'yes' }), /设置/)
  assert.equal((await h.history.getSettings()).enabled, true)
  const backup = await h.history.backupPreferences()
  assert.deepEqual(backup, { retentionDays: 30, excludedApps: ['mail.exe'] })
  const fresh = open(t, await root(t))
  await fresh.history.restorePreferences({ ...backup, enabled: true, pausedUntil: 9999999999999 })
  assert.equal((await fresh.history.getSettings()).enabled, false)
  assert.deepEqual(await fresh.history.getHistory(), [])
})
test('a pause that expires during persistence reattaches only after its stored flag clears', async t => {
  const base = Date.now()
  let calls = 0, advancing = false
  const h = open(t, await root(t), () => advancing && calls++ > 0 ? base + 1000 : base)
  await h.history.configure({ enabled: true })
  advancing = true
  const paused = await h.history.pause(0.001)
  assert.ok(!paused.watching || paused.pausedUntil === 0)
  for (let i = 0; i < 100 && !h.listener; i++) await new Promise(r => setTimeout(r, 5))
  assert.equal(typeof h.listener, 'function')
  assert.equal((await h.history.getSettings()).pausedUntil, 0)
})

test('a sequence replaced during content read is never retained; plugin disable detaches immediately', async t => {
  const directory = await root(t)
  let notify, reads = 0, seq = 1
  const history = new historyApi.ClipboardHistory(directory, {
    watch(_apps, cb) { notify = cb; return { current: async n => n === seq, stop() { notify = undefined } } },
    read() { reads++; seq++; return { type: 'text', text: 'other source' } }
  }, true)
  t.after(() => history.stop())
  await history.configure({ enabled: true })
  const notifyOld = notify
  await notify({ sequence: 1, foreground: 'editor.exe', owner: '' })
  assert.deepEqual(await history.getHistory(), [])
  await history.setPluginEnabled(false)
  await notifyOld({ sequence: 2, foreground: 'editor.exe', owner: '' })
  assert.equal(reads, 1)
})


test('the tray exposes opt-in and timed pause and rebuilds its menu on automatic resume', async t => {
  const dir = await root(t), h = open(t, dir)
  const { EventEmitter } = require('node:events')
  let menu = []
  let restartResponse=1, launches=[], quits=0
  class Tray extends EventEmitter { setToolTip() { } setContextMenu(value) { menu = value } isDestroyed() { return false } destroy() { } }
  const modules = {
    electron: { Tray, nativeImage: { createFromPath: () => ({}) }, Menu: { buildFromTemplate: items => items },
      BrowserWindow: { getFocusedWindow: () => null }, app: { getAppPath: () => dir, getPath: () => dir,
        commandLine:{getSwitchValue:()=>''},relaunch:options=>launches.push(options),quit:()=>{quits++} } },
    './plugins/plugin-manager': { PluginManager: { getInstance: () => ({ isPluginAvailable: id => ['clipboard-history','remote-assist'].includes(id) }) } },
    './services/remote-assist/playout-mode.ts':await import('../src/main/services/remote-assist/playout-mode.ts'),
    './container/remote-consent': { confirmRemoteAction: async () => restartResponse === 0 },
    './services/clipboard-service': { ClipboardHistoryService: { getInstance: () => h.history } },
    child_process: { execSync: () => '' }
  }
  const source = await readFile(new URL('../src/main/tray.ts', import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  vm.runInNewContext(js, { exports, require: id => modules[id] || require(id), process: { resourcesPath: dir,argv:['app.exe','--profile=test'] }, __dirname: dir, console })
  const tray = exports.AppTrayManager.getInstance(); tray.init({}); t.after(() => tray.destroy())
  const submenu = () => menu.find(item => item.label?.startsWith('剪贴板历史'))?.submenu || []
  async function waitFor(find) { for (let i = 0; i < 100; i++) { const hit = find(); if (hit) return hit; await new Promise(r => setTimeout(r, 5)) } assert.fail('missing tray control') }
  const consent = await waitFor(() => submenu().find(item => item.label === '记录剪贴板历史'))
  assert.equal(consent.checked, false); consent.click()
  const pause = await waitFor(() => submenu().find(item => item.label === '暂停 15 分钟')); pause.click()
  await waitFor(() => submenu().find(item => item.label === '立即恢复记录'))
  await h.history.pause(.0004)
  await waitFor(() => submenu().find(item => item.label === '暂停 15 分钟'))
  assert.equal((await h.history.getSettings()).watching, true)
  const playback=menu.find(item=>item.label?.includes('进入局域网低延迟'))
  await playback.click()
  assert.deepEqual(launches,[])
  assert.equal(quits,0)
  restartResponse=0
  await playback.click()
  assert.deepEqual(Array.from(launches[0].args),['--profile=test','--force-fieldtrials=WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:0/'])
  assert.equal(quits,1)
})
