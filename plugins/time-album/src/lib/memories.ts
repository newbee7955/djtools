import type { PhotoItem } from '../types/album'
import { similarity } from './discovery.ts'

export type GPS = { lat: number; lon: number }
export type Place = GPS & { photo: PhotoItem }

export function locations(photos: PhotoItem[], lookup: (p: PhotoItem) => GPS | null | undefined): Place[] {
  return photos.flatMap((photo) => {
    const gps = photo.exif?.gps ?? lookup(photo)
    return gps ? [{ ...gps, photo }] : []
  })
}
function km(a: GPS, b: GPS) {
  const rad = Math.PI / 180
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((a.lon - b.lon) * rad) / 2) ** 2
  return 12742 * Math.asin(Math.sqrt(Math.min(1, h)))
}

export function trips(points: Place[]) {
  // Infer an anchor only when an area was visited on several distinct days.
  const areas = new Map<string, { days: Set<string>; point: Place }>()
  for (const point of points) {
    const k = [point.lat.toFixed(1), point.lon.toFixed(1)].join()
    if (!areas.has(k)) areas.set(k, { days: new Set(), point })
    areas.get(k)!.days.add(point.photo.dateStr)
  }
  const frequent = Array.from(areas.values()).sort((a, b) => b.days.size - a.days.size)[0]
  const home = frequent?.days.size >= 3 && areas.size > 1 ? frequent.point : undefined
  const result: Place[][] = []
  let current: Place[] = []
  function finish() {
    if (current.length >= 2) result.push(current)
    current = []
  }
  for (const point of [...points].sort((a, b) => a.photo.date.getTime() - b.photo.date.getTime())) {
    if (home && km(home, point) < 50) {
      finish()
      continue
    }
    const prev = current[current.length - 1]
    if (
      prev &&
      (point.photo.date.getTime() - prev.photo.date.getTime() > 2.1 * 86400000 || km(prev, point) > 800)
    )
      finish()
    current.push(point)
  }
  finish()
  return result.reverse()
}
export function ages(birth: string, day: string) {
  if (!birth) return ''
  if (day < birth) return '出生前'
  const [y, m, d] = day.split('-').map(Number),
    [by, bm, bd] = birth.split('-').map(Number)
  const months = (y - by) * 12 + m - bm - Number(d < bd)
  return Math.floor(months / 12) + ' 岁 ' + (months % 12) + ' 个月'
}
export function frameTimes(duration: number) {
  if (!Number.isFinite(duration) || duration <= 0) return []
  const count = Math.min(60, Math.ceil(duration / 10))
  return Array.from({ length: count }, (_, i) => ((i + 0.5) * duration) / count)
}
export function rankFrames<T extends { vector: Float32Array }>(frames: T[], query: Float32Array) {
  return frames
    .map((frame) => ({ frame, score: similarity(frame.vector, query) }))
    .sort((a, b) => b.score - a.score)
    .map((row) => row.frame)
}
