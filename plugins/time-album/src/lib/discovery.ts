import type { PhotoItem, PersonProfile } from '../types/album'

export function photoKey(p: PhotoItem) {
  return p.thumbnailKey ?? JSON.stringify([p.id, p.updatedAt, p.size])
}

export function similarity(a: Float32Array, b: Float32Array) {
  let score = 0
  for (let i = 0; i < a.length; i++) score += a[i] * b[i]
  return score
}

export function rank(
  photos: PhotoItem[],
  vectors: Map<string, Float32Array>,
  query: Float32Array,
  exclude?: string
) {
  return photos
    .flatMap((photo) => {
      const v = vectors.get(photoKey(photo))
      return v && photo.id !== exclude && v.length === query.length
        ? [{ photo, score: similarity(v, query) }]
        : []
    })
    .sort((a, b) => b.score - a.score)
    .map((row) => row.photo)
}

export function parseFilters(input: string, people: PersonProfile[]) {
  const year = input.match(/(?:19|20)\d{2}\s*年?/)
  let text = year ? input.replace(year[0], '') : input
  const groups: Set<string>[] = []
  for (const person of [...people].sort((a, b) => b.name.length - a.name.length)) {
    if (person.name && text.includes(person.name)) {
      groups.push(new Set(person.photoIds))
      text = text.replace(person.name, '')
    }
  }
  if (groups.length) text = text.replace(/^\s*(和|与|跟|、|的)\s*/, '')
  return {
    text: text.trim(),
    accept: (p: PhotoItem) => (!year || p.year === parseInt(year[0])) && groups.every((ids) => ids.has(p.id))
  }
}
