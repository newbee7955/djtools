import test from 'node:test'
import assert from 'node:assert/strict'
import { parseExifFromBytes } from '../src/lib/exif-parser.ts'
import { locations, trips, ages, frameTimes, rankFrames } from '../src/lib/memories.ts'

function fixture(little) {
  const bytes = new Uint8Array(140)
  bytes.set([255, 216, 255, 225, 0, 136, 69, 120, 105, 102, 0, 0])
  const view = new DataView(bytes.buffer, 12)
  const short = (at, n) => view.setUint16(at, n, little),
    long = (at, n) => view.setUint32(at, n, little)
  short(0, little ? 0x4949 : 0x4d4d)
  short(2, 42)
  long(4, 8)
  short(8, 1)
  short(10, 0x8825)
  short(12, 4)
  long(14, 1)
  long(18, 26)
  short(26, 4)
  for (let i = 0; i < 4; i++) {
    const pos = 28 + i * 12
    short(pos, i + 1)
    short(pos + 2, i % 2 ? 5 : 2)
    long(pos + 4, i % 2 ? 3 : 2)
    if (i % 2) long(pos + 8, i === 1 ? 80 : 104)
    else view.setUint8(pos + 8, i === 0 ? 83 : 87)
  }
  for (let i = 0; i < 6; i++) {
    long(80 + i * 8, [31, 30, 0, 121, 15, 0][i])
    long(84 + i * 8, 1)
  }
  return bytes
}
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
