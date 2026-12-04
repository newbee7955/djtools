import type { PhotoItem, PersonProfile } from '../types/album'
import { similarity } from './discovery.ts'

export function fingerprint(data: Uint8ClampedArray) {
  const mono = new Float32Array(1024),
    colour = [0, 0, 0],
    blocks = new Float32Array(64)
  let edges = 0
  for (let i = 0; i < 1024; i++) {
    const x = i % 32,
      y = i >> 5
    for (let c = 0; c < 3; c++) colour[c] += data[i * 4 + c] / 1024
    const light = (mono[i] = data[i * 4] * 0.299 + data[i * 4 + 1] * 0.587 + data[i * 4 + 2] * 0.114)
    blocks[(y >> 2) * 8 + (x >> 2)] += light / 16
    if (x && y) edges += Math.abs(light - mono[i - 1]) + Math.abs(light - mono[i - 32])
  }
  let bits = 0n
  for (let i = 0; i < 64; i++) bits = (bits << 1n) | BigInt(blocks[i] > blocks[i % 8 === 7 ? i - 1 : i + 1])
  const exposure = Math.abs(blocks.reduce((sum, n) => sum + n, 0) / 64 - 128)
  return { bits, colour, blocks, quality: edges / 1024 - exposure * 0.18 }
}

export async function measure(p: PhotoItem) {
  const img = new Image()
  img.src = p.thumbnailUrl || p.dataUrl!
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 32
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(img, 0, 0, 32, 32)
  return fingerprint(ctx.getImageData(0, 0, 32, 32).data)
}

type Print = ReturnType<typeof fingerprint>
function close(a: Print, b: Print) {
  if (a.colour.some((v, i) => Math.abs(v - b.colour[i]) > 20)) return false
  let diff = a.bits ^ b.bits,
    n = 0
  while (diff) {
    if (++n > 7) return false
    diff &= diff - 1n
  }
  return a.blocks.reduce((s, v, i) => s + Math.abs(v - b.blocks[i]), 0) / 64 < 14
}

// Seven changed bits leave at least one byte intact. Compare only bucket candidates.
export function duplicateGroups(photos: PhotoItem[], get: (p: PhotoItem) => Print | undefined) {
  const groups: PhotoItem[][] = [],
    buckets = new Map<number, number[]>()
  for (const photo of photos) {
    const sample = get(photo)
    if (!sample) continue
    const keys = Array.from({ length: 8 }, (_, i) => 256 * i + Number((sample.bits >> BigInt(i * 8)) & 255n))
    const candidates = new Set(keys.flatMap((k) => buckets.get(k) ?? []))
    const match = Array.from(candidates).find((i) => close(sample, get(groups[i][0])!))
    if (match !== undefined) {
      groups[match].push(photo)
      continue
    }
    const id = groups.push([photo]) - 1
    for (const k of keys) {
      if (!buckets.has(k)) buckets.set(k, [])
      buckets.get(k)!.push(id)
    }
  }
  const score = (p: PhotoItem) =>
    get(p)!.quality + Math.log2(1 + ((p.exif?.width || 0) * (p.exif?.height || 0)) / 1e6)
  return groups
    .filter((group) => group.length > 1)
    .map((group) => group.sort((a, b) => score(b) - score(a) || b.size - a.size))
}

export function jointPhotos(photos: PhotoItem[], people: PersonProfile[], selected: string[]) {
  const sets = selected.map((id) => new Set(people.find((p) => p.id === id)?.photoIds))
  return photos.filter((p) => sets.every((s) => s.has(p.id)))
}

export function sceneFor(v: Float32Array, labels: Map<string, Float32Array>) {
  let best = -Infinity,
    name = ''
  for (const [category, prompt] of labels) {
    const s = similarity(v, prompt)
    if (s > best) {
      best = s
      name = category
    }
  }
  return name
}

export function containsText(text: string, q: string) {
  const normalize = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
  return normalize(text).includes(normalize(q))
}
