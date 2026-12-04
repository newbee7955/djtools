import test from 'node:test'
import assert from 'node:assert/strict'
import { clusters, coordinate, nearestName, validPoint } from '../src/lib/map-places.ts'

test('point labels retain GPS precision and invalid positions never reach the map', () => {
  assert.equal(coordinate({ lat: 30.2512346, lon: 120.1234567 }), '30.251235, 120.123457')
  assert.ok(validPoint({ lat: 0, lon: 0 }))
  for (const p of [
    { lat: NaN, lon: 1 },
    { lat: 30, lon: -181 },
    { lat: 91, lon: 120 }
  ])
    assert.ok(!validPoint(p))
})
test('screen-space grouping separates nearby photos at street zoom and preserves exact duplicates', () => {
  const data = [0, 0, 0.0002, 0.0015].map((off, i) => ({ lat: 30, lon: 120 + off, photo: { id: String(i) } }))
  function at(scale) {
    return clusters(data, (p) => ({ x: (p.lon - 120) * scale, y: 0 })).map((g) =>
      g.points.map((p) => p.photo.id)
    )
  }
  assert.deepEqual(at(100), [['0', '1', '2', '3']])
  assert.deepEqual(at(400000), [['0', '1'], ['2'], ['3']])
  assert.equal(clusters(data, (p) => ({ x: p.lon * 1000, y: 0 }))[0].lon, 120.000425)
})
test('nearest place labels are approximate and never invent distant locations', () => {
  const cities = [
    ['杭州', 30.27, 120.15],
    ['南京', 32.06, 118.79]
  ]
  assert.match(nearestName({ lat: 30.26, lon: 120.16 }, cities), /杭州/)
  assert.equal(nearestName({ lat: 0, lon: 0 }, cities), '')
})
