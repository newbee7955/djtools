import test from 'node:test'
import assert from 'node:assert/strict'
import {
  VIEWER_MIN_SCALE,
  VIEWER_MAX_SCALE,
  clampScale,
  wheelZoomFactor,
  zoomAtCursor,
  clampViewport
} from '../src/lib/viewport-math.ts'

test('clampScale keeps zoom within bounds', () => {
  assert.equal(clampScale(1), 1)
  assert.equal(clampScale(100), VIEWER_MAX_SCALE)
  assert.equal(clampScale(0.01), VIEWER_MIN_SCALE)
  assert.equal(clampScale(NaN), 1)
})

test('wheelZoomFactor zooms out on wheel-down and in on wheel-up', () => {
  assert.ok(wheelZoomFactor(100, 0) < 1)
  assert.ok(wheelZoomFactor(-100, 0) > 1)
  assert.equal(wheelZoomFactor(0, 0), 1)
  // line mode (Firefox) is more aggressive per tick
  assert.ok(wheelZoomFactor(3, 1) < wheelZoomFactor(3, 0))
})

test('zoomAtCursor keeps the content point under the cursor stationary', () => {
  const before = { scale: 1, x: 10, y: -20 }
  const cursor = { x: 100, y: 50 }
  const after = zoomAtCursor(before, cursor.x, cursor.y, 2)
  assert.equal(after.scale, 2)
  // contentX = (cursor - offset) / scale must be identical before/after
  const contentBeforeX = (cursor.x - before.x) / before.scale
  const contentAfterX = (cursor.x - after.x) / after.scale
  const contentBeforeY = (cursor.y - before.y) / before.scale
  const contentAfterY = (cursor.y - after.y) / after.scale
  assert.ok(Math.abs(contentBeforeX - contentAfterX) < 1e-9)
  assert.ok(Math.abs(contentBeforeY - contentAfterY) < 1e-9)
})

test('zoomAtCursor respects min/max scale', () => {
  const maxed = zoomAtCursor({ scale: 1, x: 0, y: 0 }, 0, 0, 100)
  assert.equal(maxed.scale, VIEWER_MAX_SCALE)
  const stayed = zoomAtCursor({ scale: VIEWER_MAX_SCALE, x: 5, y: 5 }, 10, 10, 2)
  assert.deepEqual(stayed, { scale: VIEWER_MAX_SCALE, x: 5, y: 5 })
})

test('clampViewport snaps to center when content fits', () => {
  const v = clampViewport({ scale: 1, x: 30, y: -20 }, 800, 600, 400, 300)
  assert.deepEqual(v, { scale: 1, x: 0, y: 0 })
})

test('clampViewport allows panning up to overflow plus margin', () => {
  // content 400px wide at 4x = 1600px in an 800px container -> overflow 800, half = 440
  const v = clampViewport({ scale: 4, x: 1000, y: -1000 }, 800, 600, 400, 300)
  assert.equal(v.x, 440)
  assert.equal(v.y, -(300 * 4 - 600) / 2 - 40)
  const inside = clampViewport({ scale: 4, x: 100, y: 50 }, 800, 600, 400, 300)
  assert.deepEqual(inside, { scale: 4, x: 100, y: 50 })
})
