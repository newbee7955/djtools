import type { GPS, Place } from './memories'

export type City = [name: string, lat: number, lon: number]
export const coordinate = (p: GPS) => p.lat.toFixed(6) + ', ' + p.lon.toFixed(6)
export const validPoint = (p: GPS) =>
  Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180

// A gazetteer point is a nearby landmark, not a reverse-geocoded address.
export function nearbyPlace(point: GPS, cities: City[]) {
  if (!validPoint(point)) return
  let distance = 50,
    name = '',
    area = ''
  const cos = Math.cos((point.lat * Math.PI) / 180)
  for (const [label, lat, lon] of cities) {
    const dy = (lat - point.lat) * 111.2
    if (Math.abs(dy) >= Math.max(distance, 15)) continue
    const dx = Math.min(Math.abs(lon - point.lon), 360 - Math.abs(lon - point.lon)) * 111.2 * cos
    const dist = Math.hypot(dx, dy)
    // The gazetteer is sorted by population. Prefer a recognizable nearby
    // city in trip headings while preserving the nearest local reference.
    if (!area && dist <= 15) area = label
    if (dist < distance) {
      distance = dist
      name = label
    }
  }
  if (name) return { name, area: area || name, distance }
}

export function nearestName(point: GPS, cities: City[]) {
  const place = nearbyPlace(point, cities)
  if (!place) return ''
  const { name, distance } = place
  return (
    name +
    '附近 · 距地名参考点约 ' +
    (distance < 1 ? Math.round(distance * 1000) + ' 米' : distance.toFixed(1) + ' 公里')
  )
}

type Cluster = GPS & { points: Place[] }
type Pixel = { x: number; y: number }
export function clusters(points: Place[], project: (point: GPS) => Pixel) {
  const size = 52
  const bins = new Map<string, (Cluster & Pixel)[]>()
  const groups: Cluster[] = []
  for (const p of points) {
    const { x, y } = project(p)
    const col = Math.floor(x / size),
      row = Math.floor(y / size)
    let group: Cluster | undefined
    for (let i = col - 1; i <= col + 1 && !group; i++)
      for (let j = row - 1; j <= row + 1 && !group; j++) {
        group = bins.get(i + ',' + j)?.find((a) => Math.hypot(a.x - x, a.y - y) < size)
      }
    if (!group) {
      const key = col + ',' + row
      const first = { x, y, lat: p.lat, lon: p.lon, points: [p] }
      if (!bins.has(key)) bins.set(key, [])
      bins.get(key)!.push(first)
      groups.push(first)
    } else {
      group.points.push(p)
      group.lat += (p.lat - group.lat) / group.points.length
      group.lon += (p.lon - group.lon) / group.points.length
    }
  }
  return groups
}
