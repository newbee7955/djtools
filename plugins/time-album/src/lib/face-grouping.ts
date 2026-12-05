import type { PersonProfile } from '../types/album'

export interface PhotoFaceRecord {
  photoId: string
  /** Index in the persisted detection array, including any low-confidence detections. */
  faceIndex: number
  descriptor: Float32Array
  score: number
}
export type FaceCatalog = Map<string, PhotoFaceRecord[]>

const MIN_SCORE = 0.42
const MATCH_DISTANCE = 0.53
const ANCHOR_DISTANCE = 0.60
const MAX_SAMPLE_DISTANCE = 0.64
const AMBIGUITY_MARGIN = 0.045
const MAX_SAMPLES = 8

export function faceCatalog(rows: PhotoFaceRecord[]): FaceCatalog {
  const byPhoto: FaceCatalog = new Map()
  for (const row of rows) {
    const faces = byPhoto.get(row.photoId)
    if (faces) faces.push(row)
    else byPhoto.set(row.photoId, [row])
  }
  return byPhoto
}

export function usableFace(row: PhotoFaceRecord) {
  return Number.isSafeInteger(row.faceIndex) && row.faceIndex >= 0 && Number.isFinite(row.score) &&
    row.score >= MIN_SCORE && row.descriptor.length === 128 && row.descriptor.every(Number.isFinite) &&
    row.descriptor.some(value => value !== 0)
}

function distance(a: Float32Array, b: Float32Array) {
  let sum = 0
  for (let i = 0; i < a.length; i++) {
    const delta = a[i] - b[i]
    sum += delta * delta
    if (sum > MAX_SAMPLE_DISTANCE ** 2) return Infinity
  }
  return Math.sqrt(sum)
}

const faceKey = (photoId: string, index: number) => JSON.stringify([photoId, index])

interface Group {
  person: PersonProfile
  occupied: Set<string>
  excluded: Set<string>
  samples: Float32Array[]
}

function scoreGroup(row: PhotoFaceRecord, group: Group) {
  const { samples, occupied, excluded } = group
  if (!samples.length || occupied.has(row.photoId) || excluded.has(row.photoId)) return Infinity

  // An anchor prevents a chain of borderline matches from drifting to another identity.
  const anchor = distance(row.descriptor, samples[0])
  if (anchor > ANCHOR_DISTANCE) return Infinity
  if (samples.length === 1) return anchor
  let best = anchor, second = Infinity
  for (let i = 1; i < samples.length; i++) {
    const d = distance(row.descriptor, samples[i])
    if (d < best) {
      second = best
      best = d
    } else if (d < second) second = d
  }
  return (best + second) / 2
}

/** Only assigned detections become exemplars. Sharing a photograph is not evidence of identity. */
export function groupPhotoFaces(rows: PhotoFaceRecord[], people: PersonProfile[], catalog: FaceCatalog, create: boolean) {
  const claimed = new Set<string>()
  const groups: Group[] = people.map(p => {
    const occupied = new Set(p.photoIds)
    const person = { ...p, photoIds: [...p.photoIds], faceRefs: [...(p.faceRefs ?? [])] }
    const samples: Float32Array[] = []
    for (const ref of person.faceRefs) {
      if (!occupied.has(ref.photoId)) continue
      claimed.add(faceKey(ref.photoId, ref.faceIndex))
      if (samples.length >= MAX_SAMPLES) continue
      const row = catalog.get(ref.photoId)?.find(f => f.faceIndex === ref.faceIndex)
      if (row && usableFace(row)) samples.push(row.descriptor)
    }
    return { person, occupied, excluded: new Set(p.excludedPhotoIds), samples }
  })
  const names = new Set(people.map(p => p.name))
  let nextName = 1, changed = false
  const candidates = rows.filter(usableFace).sort((a, b) =>
    b.score - a.score || (a.photoId < b.photoId ? -1 : a.photoId > b.photoId ? 1 : 0) || a.faceIndex - b.faceIndex)
  for (const row of candidates) {
    const id = faceKey(row.photoId, row.faceIndex)
    if (claimed.has(id)) continue
    let best = Infinity, runnerUp = Infinity, chosen: Group | undefined
    for (const group of groups) {
      const d = scoreGroup(row, group)
      if (d < best) {
        runnerUp = best
        best = d
        chosen = group
      } else if (d < runnerUp) runnerUp = d
    }
    if (!chosen || best >= MATCH_DISTANCE || runnerUp - best < AMBIGUITY_MARGIN) {
      if (!create) continue
      while (names.has('人物 ' + nextName)) nextName++
      const now = Date.now(), name = '人物 ' + nextName++
      names.add(name)
      chosen = {
        person: { id: 'person_' + now + '_' + Math.random().toString(36).slice(2), name, grouping: 'auto',
          avatarPhotoId: row.photoId, photoIds: [], faceRefs: [], createdAt: now, updatedAt: now },
        occupied: new Set(), excluded: new Set(), samples: []
      }
      groups.push(chosen)
    }
    chosen.occupied.add(row.photoId)
    chosen.person.photoIds.push(row.photoId)
    chosen.person.faceRefs!.push({ photoId: row.photoId, faceIndex: row.faceIndex })
    chosen.person.updatedAt = Date.now()
    if (chosen.samples.length < MAX_SAMPLES) chosen.samples.push(row.descriptor)
    claimed.add(id)
    changed = true
  }
  return { people: changed ? groups.map(g => g.person) : people, changed }
}
