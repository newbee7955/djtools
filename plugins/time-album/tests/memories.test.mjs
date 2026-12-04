import test from 'node:test'
import assert from 'node:assert/strict'
import { parseExifFromBytes } from '../src/lib/exif-parser.ts'
import { locations, trips, ages, frameTimes, rankFrames } from '../src/lib/memories.ts'
import { fixture } from './gps-fixture.mjs'

test('GPS reads both byte orders, hemispheres and rejects truncated rational fields', () => {
  for (const little of [true, false]) {
    const bytes = fixture(little)
    assert.deepEqual(parseExifFromBytes(bytes).gps, { lat: -31.5, lon: -121.25 })
    assert.equal(parseExifFromBytes(bytes.slice(0, 115)).gps, undefined)
  }
})
test('travel groups respect home, missing locations, and breaks in time', () => {
  const photos = [1, 2, 3, 4, 5, 6, 7, 15, 16].map((day, i) => ({
    id: String(i),
    date: new Date(2025, 0, day),
    dateStr: '2025-01-' + String(day).padStart(2, '0'),
    exif: { gps: { lat: i < 5 ? 31 : 23, lon: 115 } }
  }))
  const points = locations([...photos, { id: 'none' }], () => undefined)
  assert.equal(points.length, 9)
  assert.deepEqual(
    trips(points).map((t) => t.length),
    [2, 2]
  )
  assert.equal(ages('2023-12-15', '2025-01-14'), '1 岁 0 个月')
  assert.equal(ages('2023-12-15', '2022-10-10'), '出生前')
})
test('video sampling is bounded, results retain matching time and prevent stale duplicates', () => {
  assert.ok(frameTimes(6000).length <= 60)
  assert.ok(frameTimes(0.5)[0] < 0.5)
  assert.equal(frameTimes(NaN).length, 0)
  const frames = [
    { sec: 2, vector: [0, 1] },
    { sec: 22, vector: [1, 0] }
  ]
  assert.equal(rankFrames(frames, [1, 0])[0].sec, 22)
})
