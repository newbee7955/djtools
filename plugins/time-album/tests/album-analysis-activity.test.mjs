import assert from 'node:assert/strict'
import test from 'node:test'
import { AlbumAnalysisActivity, onAlbumViewShown } from '../src/lib/album-analysis-activity.ts'

const flush = () => new Promise(resolve => setImmediate(resolve))

test('face and image work share a single background request until both finish', async () => {
  const flags = [], activity = new AlbumAnalysisActivity(flag => flags.push(flag))
  const faceDone = activity.acquire(), imageDone = activity.acquire()
  await flush()
  faceDone(); faceDone()
  await flush()
  assert.deepEqual(flags, [true])
  imageDone()
  const next = activity.acquire() // page change in the same React commit
  await flush()
  assert.deepEqual(flags, [true])
  next()
  await flush()
  assert.deepEqual(flags, [true, false])
})

test('showing the same album coalesces its rescan without restarting active tasks', async () => {
  const activity = new AlbumAnalysisActivity(() => {})
  let scans = 0, root = 'Z:/photos'
  const end = activity.acquire()
  const shown = onAlbumViewShown(activity, root, async () => root, () => scans++)
  shown.notify(); shown.notify()
  await flush()
  assert.equal(scans, 0)
  end()
  await flush()
  assert.equal(scans, 1)
  shown.dispose()
})

test('a changed directory refreshes immediately, and disposed listeners never refresh', async () => {
  const activity = new AlbumAnalysisActivity(() => {}), done = activity.acquire()
  const scans = []
  let root = 'A'
  const cb = newDirectory => scans.push(newDirectory)
  const first = onAlbumViewShown(activity, 'A', async () => root, cb)
  first.notify()
  await flush()
  first.dispose()
  const second = onAlbumViewShown(activity, 'A', async () => root, cb)
  root = 'B'
  second.notify()
  await flush()
  assert.deepEqual(scans, ['B'])
  done()
  await flush()
  assert.deepEqual(scans, ['B'])
  second.dispose()
})

test('even an idle album detects an externally changed root before reloading photo IDs', async () => {
  const scans = []
  const shown = onAlbumViewShown(new AlbumAnalysisActivity(() => {}), 'A', async () => 'B', dir => scans.push(dir))
  await shown.notify()
  assert.deepEqual(scans, ['B'])
  shown.dispose()
})
