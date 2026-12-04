import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { setAlbumAnalysisActive } from '../src/main/container/album-analysis.ts'
import { permitsPluginFrame, validatePluginArguments } from '../src/main/ipc/plugin-policy.ts'

const channel = 'plugin:lifecycle:set-album-analysis-active'
const read = name => readFile(new URL(name, import.meta.url), 'utf8')

test('only the enabled album main document with workspace permission can change analysis scheduling', () => {
  function allowed(id, permissions, { enabled = true, subframe = false, url } = {}) {
    const frame = { url: url ?? `doujiao-plugin://${id}/index.html` }
    const sender = { mainFrame: frame }
    return permitsPluginFrame(
      { sender, senderFrame: subframe ? { ...frame } : frame }, sender,
      { id, enabled, manifest: { id, permissions } }, channel,
    )
  }
  const grants = [{ capability: 'workspace' }]
  assert.equal(allowed('time-album', grants), true)
  assert.equal(allowed('time-album', []), false)
  assert.equal(allowed('time-album', grants, { enabled: false }), false)
  assert.equal(allowed('time-album', grants, { subframe: true }), false)
  assert.equal(allowed('time-album', grants, { url: 'about:blank' }), false)
  assert.equal(allowed('notepad', grants), false)
})

test('the album scheduling channel accepts exactly one boolean', () => {
  for (const active of [true, false]) assert.doesNotThrow(() => validatePluginArguments(channel, [active]))
  for (const args of [[], [1], ['true'], [null], [true, 'other-window']]) {
    assert.throws(() => validatePluginArguments(channel, args))
  }
})

test('SDK and preload forward the activity flag to the sender through the plugin IPC gate', async () => {
  const [sdk, preload, bridge] = await Promise.all([
    read('../../../packages/plugin-sdk/src/types.ts'), read('../src/preload/plugin.ts'), read('../src/main/ipc/bridge.ts'),
  ])
  assert.match(sdk, /setAlbumAnalysisActive\?\(active:\s*boolean\):\s*Promise<void>/)
  assert.match(preload, /setAlbumAnalysisActive:\s*\(?active\)?\s*=>\s*ipcRenderer\.invoke\('plugin:lifecycle:set-album-analysis-active',\s*active\)/)
  assert.match(bridge, /handle\('plugin:lifecycle:set-album-analysis-active',\s*\(event,\s*active:\s*boolean\)\s*=>\s*setAlbumAnalysisActive\(event\.sender,\s*active\)/)
})

test('analysis keeps its own contents unthrottled until idle, navigation, crash or destruction', () => {
  class Contents extends EventEmitter {
    throttled = true
    destroyed = false
    isDestroyed() { return this.destroyed }
    setBackgroundThrottling(value) { assert.equal(this.destroyed, false); this.throttled = value }
  }
  const album = new Contents(), other = new Contents()
  setAlbumAnalysisActive(album, true)
  setAlbumAnalysisActive(album, true)
  album.emit('did-navigate-in-page')
  album.emit('blur')
  assert.equal(album.throttled, false)
  assert.equal(other.throttled, true)
  assert.equal(album.listenerCount('did-navigate'), 1)
  setAlbumAnalysisActive(album, false)
  assert.equal(album.throttled, true)
  for (const end of ['did-navigate', 'render-process-gone']) {
    setAlbumAnalysisActive(album, true)
    album.emit(end)
    assert.equal(album.throttled, true)
    assert.equal(album.listenerCount('did-navigate'), 0)
  }
  setAlbumAnalysisActive(album, true)
  album.destroyed = true
  album.emit('destroyed')
  assert.equal(album.listenerCount('did-navigate'), 0)
  assert.equal(new Contents().throttled, true)
})
