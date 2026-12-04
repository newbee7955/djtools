import cityData from './places.json' with { type: 'json' }
import { nearbyPlace, type City } from './map-places.ts'
import type { GPS } from './memories'

// 50 km spans less than half a degree of latitude. Index the bands that can
// see each place once, preserving population order within every band.
const bands = new Map<number, City[]>()
for (const city of cityData as City[]) {
  const band = Math.floor(city[1] - 0.5)
  for (const key of [band, band + 1]) {
    if (!bands.has(key)) bands.set(key, [])
    bands.get(key)!.push(city)
  }
}

// Nearby photos reuse the same shortlist. Use the poleward edge of each
// one-degree cell to include the entire search radius, also across ±180°.
const cells = new Map<string, City[]>()
function candidates({ lat, lon }: GPS) {
  const y = Math.floor(lat),
    x = Math.floor(lon)
  const key = y + ',' + x
  let list = cells.get(key)
  if (!list) {
    const edge = Math.min(90, Math.abs(y + 0.5) + 0.5)
    const reach = 0.5 + 0.5 / Math.cos((edge * Math.PI) / 180)
    list = (bands.get(y) ?? []).filter((city) => {
      const delta = Math.abs(city[2] - (x + 0.5))
      return Math.min(delta, 360 - delta) <= reach
    })
    cells.set(key, list)
  }
  return list
}

export function tripPlaces(points: GPS[]) {
  const names = new Set<string>()
  let first: string | undefined
  for (const [i, point] of points.entries()) {
    const place = nearbyPlace(point, candidates(point))
    if (i === 0) first = place?.name
    if (place) names.add(place.area)
  }
  return { names: Array.from(names), first }
}
