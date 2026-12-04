import test from 'node:test'
import assert from 'node:assert/strict'
import cities from '../src/lib/places.json' with { type: 'json' }
import { nearbyPlace } from '../src/lib/map-places.ts'
import { tripPlaces } from '../src/lib/trip-places.ts'

test('trip headings give city context, keep the first local reference and combine repeated stops', () => {
  const west = { lat: 34.74, lon: 113.53 }
  const east = { lat: 34.8, lon: 114.3 }
  const result = tripPlaces([west, west, east, west])
  assert.deepEqual(result.names, ['郑州', '开封'])
  assert.equal(result.first, '中原')
})
test('indexed lookup matches the full gazetteer across grid boundaries and at high latitudes', () => {
  for (const [lat, lon] of [
    [30.9999, 121.0001],
    [31.0001, 120.9999],
    [69.65, 18.96],
    [-17.82, 179.99],
    [51.5, -0.12],
    [-33.87, 151.2]
  ]) {
    const point = { lat, lon }
    const direct = nearbyPlace(point, cities)
    assert.deepEqual(tripPlaces([point]), { names: direct ? [direct.area] : [], first: direct?.name })
  }
})
test('unmatched photos do not borrow a later location or invent an address', () => {
  const sea = { lat: 0, lon: 0 }
  assert.deepEqual(tripPlaces([sea, { lat: NaN, lon: 20 }]), { names: [], first: undefined })
  assert.deepEqual(tripPlaces([sea, { lat: 34.74, lon: 113.53 }]), { names: ['郑州'], first: undefined })
})
