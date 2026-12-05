import type { PersonProfile } from '../types/album'

export interface PhotoFaceRecord {
  photoId: string
  /** Index in the persisted detection array, including any low-confidence detections. */
  faceIndex: number
  descriptor: Float32Array
  score: number
}
export type FaceCatalog = Map<string, PhotoFaceRecord[]>

export const EMBEDDING_DIM = 512
const MIN_SCORE = 0.55
const ATTACH_CENTROID_SIM = 0.38
const ATTACH_EXEMPLAR_SIM = 0.44
const ATTACH_EXEMPLAR_MIN_CENTROID = 0.31
const GRAPH_EDGE_SIM = 0.38
const COHESION_MIN_SIM = 0.32
const MERGE_CENTROID_SIM = 0.40
const MERGE_MIN_MEMBER_SIM = 0.25
const MAX_EXEMPLARS = 16
const CW_MAX_ITERATIONS = 25

export function faceCatalog(rows: PhotoFaceRecord[]): FaceCatalog {
  const byPhoto: FaceCatalog = new Map()
  for (const row of rows) {
    const faces = byPhoto.get(row.photoId)
    if (faces) faces.push(row)
    else byPhoto.set(row.photoId, [row])
  }
  return byPhoto
}

export function usableFace(row: PhotoFaceRecord): boolean {
  if (!Number.isSafeInteger(row.faceIndex) || row.faceIndex < 0) return false
  if (!Number.isFinite(row.score) || row.score < MIN_SCORE) return false
  if (!row.descriptor || row.descriptor.length !== EMBEDDING_DIM) return false
  let normSq = 0
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    const v = row.descriptor[i]
    if (!Number.isFinite(v)) return false
    normSq += v * v
  }
  return normSq > 1e-12
}

function normalizeVec(v: Float32Array): Float32Array {
  let normSq = 0
  for (let i = 0; i < v.length; i++) normSq += v[i] * v[i]
  const norm = Math.sqrt(normSq)
  const out = new Float32Array(v.length)
  if (norm > 1e-12 && Number.isFinite(norm)) {
    const inv = 1 / norm
    for (let i = 0; i < v.length; i++) out[i] = v[i] * inv
  }
  return out
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0
  for (let i = 0; i < EMBEDDING_DIM; i++) dot += a[i] * b[i]
  return dot
}

function addInto(sum: Float32Array, v: Float32Array): void {
  for (let i = 0; i < EMBEDDING_DIM; i++) sum[i] += v[i]
}

function computeCentroidFromSum(sum: Float32Array): Float32Array {
  return normalizeVec(sum)
}

/** Leave-one-out cosine similarity: sim(v, normalize(sum - v)). */
function leaveOneOutSimilarity(v: Float32Array, sum: Float32Array): number {
  let dot = 0
  let otherNormSq = 0
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    const o = sum[i] - v[i]
    dot += v[i] * o
    otherNormSq += o * o
  }
  if (otherNormSq <= 1e-12) return 1
  return dot / Math.sqrt(otherNormSq)
}

const faceKey = (photoId: string, index: number) => JSON.stringify([photoId, index])

function compareRows(a: PhotoFaceRecord, b: PhotoFaceRecord): number {
  return b.score - a.score || (a.photoId < b.photoId ? -1 : a.photoId > b.photoId ? 1 : 0) || a.faceIndex - b.faceIndex
}

interface ExistingGroup {
  person: PersonProfile
  occupied: Set<string>
  excluded: Set<string>
  sum: Float32Array
  centroid: Float32Array
  count: number
  exemplars: Float32Array[]
}

function scoreExistingGroup(unitVec: Float32Array, photoId: string, group: ExistingGroup): number {
  if (group.count === 0 || group.occupied.has(photoId) || group.excluded.has(photoId)) return -Infinity
  const cSim = cosineSimilarity(unitVec, group.centroid)
  if (cSim >= ATTACH_CENTROID_SIM) return cSim
  if (cSim < ATTACH_EXEMPLAR_MIN_CENTROID) return -Infinity
  let bestEx = -Infinity
  for (const ex of group.exemplars) {
    const s = cosineSimilarity(unitVec, ex)
    if (s > bestEx) bestEx = s
  }
  if (bestEx >= ATTACH_EXEMPLAR_SIM) return (cSim + bestEx) * 0.5
  return -Infinity
}

interface NodeItem {
  row: PhotoFaceRecord
  unit: Float32Array
}

interface ProtoCluster {
  members: NodeItem[]
  photos: Set<string>
  sum: Float32Array
  centroid: Float32Array
}

function buildProtoCluster(members: NodeItem[]): ProtoCluster {
  const sum = new Float32Array(EMBEDDING_DIM)
  const photos = new Set<string>()
  for (const m of members) {
    addInto(sum, m.unit)
    photos.add(m.row.photoId)
  }
  return { members, photos, sum, centroid: computeCentroidFromSum(sum) }
}

/**
 * Deterministic Chinese Whispers graph clustering with co-occurrence must-not-link,
 * leave-one-out anti-chaining cohesion enforcement, and centroid merge pass.
 */
function clusterUnassignedNodes(nodes: NodeItem[]): ProtoCluster[] {
  const n = nodes.length
  if (n === 0) return []
  if (n === 1) return [buildProtoCluster([nodes[0]])]

  // Build weighted adjacency list (never connect two faces from the same photo)
  const adj: Array<Array<{ to: number; weight: number }>> = Array.from({ length: n }, () => [])
  for (let i = 0; i < n; i++) {
    const ui = nodes[i].unit
    const pi = nodes[i].row.photoId
    for (let j = i + 1; j < n; j++) {
      if (pi === nodes[j].row.photoId) continue
      const sim = cosineSimilarity(ui, nodes[j].unit)
      if (sim >= GRAPH_EDGE_SIM) {
        const w = (sim - 0.28) * (sim - 0.28)
        adj[i].push({ to: j, weight: w })
        adj[j].push({ to: i, weight: w })
      }
    }
  }

  // Deterministic Chinese Whispers iterations
  const labels = Int32Array.from({ length: n }, (_, i) => i)
  const labelPhotos = new Map<number, Map<string, number>>()
  for (let i = 0; i < n; i++) {
    labelPhotos.set(i, new Map([[nodes[i].row.photoId, 1]]))
  }

  for (let iter = 0; iter < CW_MAX_ITERATIONS; iter++) {
    let moved = false
    for (let i = 0; i < n; i++) {
      const neighbors = adj[i]
      if (neighbors.length === 0) continue
      const currentLabel = labels[i]
      const photoId = nodes[i].row.photoId

      const weights = new Map<number, number>()
      for (const edge of neighbors) {
        const targetLabel = labels[edge.to]
        if (targetLabel !== currentLabel) {
          const photoMap = labelPhotos.get(targetLabel)
          if (photoMap && (photoMap.get(photoId) ?? 0) > 0) continue
        }
        weights.set(targetLabel, (weights.get(targetLabel) ?? 0) + edge.weight)
      }
      if (weights.size === 0) continue

      let bestLabel = currentLabel
      let bestWeight = weights.get(currentLabel) ?? -1
      for (const [lbl, w] of weights) {
        if (w > bestWeight + 1e-9 || (Math.abs(w - bestWeight) <= 1e-9 && lbl < bestLabel)) {
          bestWeight = w
          bestLabel = lbl
        }
      }

      if (bestLabel !== currentLabel) {
        const oldMap = labelPhotos.get(currentLabel)!
        const prevCount = (oldMap.get(photoId) ?? 1) - 1
        if (prevCount <= 0) oldMap.delete(photoId)
        else oldMap.set(photoId, prevCount)

        let nextMap = labelPhotos.get(bestLabel)
        if (!nextMap) {
          nextMap = new Map()
          labelPhotos.set(bestLabel, nextMap)
        }
        nextMap.set(photoId, (nextMap.get(photoId) ?? 0) + 1)
        labels[i] = bestLabel
        moved = true
      }
    }
    if (!moved) break
  }

  // Group nodes by final CW label
  const buckets = new Map<number, NodeItem[]>()
  for (let i = 0; i < n; i++) {
    const lbl = labels[i]
    let list = buckets.get(lbl)
    if (!list) {
      list = []
      buckets.set(lbl, list)
    }
    list.push(nodes[i])
  }

  // Enforce strict co-occurrence & leave-one-out cohesion to break any transitive bridge chains
  const clusters: ProtoCluster[] = []
  const evicted: NodeItem[] = []

  for (const members of buckets.values()) {
    let working = members.slice()
    // 1. Defensive co-occurrence deduplication (keep face closest to bucket centroid)
    while (working.length > 1) {
      const seen = new Map<string, NodeItem>()
      const sum = new Float32Array(EMBEDDING_DIM)
      for (const m of working) addInto(sum, m.unit)
      const centroid = computeCentroidFromSum(sum)
      let hadDup = false
      const next: NodeItem[] = []
      for (const m of working) {
        const prev = seen.get(m.row.photoId)
        if (!prev) {
          seen.set(m.row.photoId, m)
          next.push(m)
        } else {
          hadDup = true
          if (cosineSimilarity(m.unit, centroid) > cosineSimilarity(prev.unit, centroid)) {
            const idx = next.indexOf(prev)
            if (idx >= 0) next[idx] = m
            seen.set(m.row.photoId, m)
            evicted.push(prev)
          } else {
            evicted.push(m)
          }
        }
      }
      working = next
      if (!hadDup) break
    }

    // 2. Iteratively evict the worst leave-one-out outlier if below COHESION_MIN_SIM
    while (working.length > 1) {
      const sum = new Float32Array(EMBEDDING_DIM)
      for (const m of working) addInto(sum, m.unit)
      let worstIdx = -1
      let worstSim = Infinity
      for (let i = 0; i < working.length; i++) {
        const loo = leaveOneOutSimilarity(working[i].unit, sum)
        if (loo < worstSim) {
          worstSim = loo
          worstIdx = i
        }
      }
      if (worstSim >= COHESION_MIN_SIM) break
      evicted.push(working[worstIdx])
      working.splice(worstIdx, 1)
    }

    if (working.length > 0) clusters.push(buildProtoCluster(working))
  }

  // Re-attach evicted faces to the best cohesive cluster, or keep as singleton clusters
  for (const item of evicted) {
    let bestCluster: ProtoCluster | null = null
    let bestSim = -Infinity
    for (const c of clusters) {
      if (c.photos.has(item.row.photoId)) continue
      const sim = cosineSimilarity(item.unit, c.centroid)
      if (sim >= GRAPH_EDGE_SIM && sim > bestSim) {
        bestSim = sim
        bestCluster = c
      }
    }
    if (bestCluster) {
      bestCluster.members.push(item)
      bestCluster.photos.add(item.row.photoId)
      addInto(bestCluster.sum, item.unit)
      bestCluster.centroid = computeCentroidFromSum(bestCluster.sum)
    } else {
      clusters.push(buildProtoCluster([item]))
    }
  }

  // Phase 3: Centroid merge pass (unites split pose/lighting communities of the same person)
  while (clusters.length > 1) {
    let bestI = -1
    let bestJ = -1
    let bestSim = MERGE_CENTROID_SIM - 1e-9

    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i]
        const b = clusters[j]
        const sim = cosineSimilarity(a.centroid, b.centroid)
        if (sim <= bestSim) continue

        // Must-not-link check: zero shared photoIds
        let overlap = false
        const [smaller, larger] = a.photos.size <= b.photos.size ? [a.photos, b.photos] : [b.photos, a.photos]
        for (const pid of smaller) {
          if (larger.has(pid)) {
            overlap = true
            break
          }
        }
        if (overlap) continue

        // Cohesion check: prevent chain-merges on small clusters while tolerating 1 noisy shot in large clusters
        const mergedSum = new Float32Array(EMBEDDING_DIM)
        for (let k = 0; k < EMBEDDING_DIM; k++) mergedSum[k] = a.sum[k] + b.sum[k]
        const totalMembers = a.members.length + b.members.length
        const strictSmall = totalMembers <= 6
        let cohesive = true
        let belowCohesion = 0
        for (const list of [a.members, b.members]) {
          for (const m of list) {
            const loo = leaveOneOutSimilarity(m.unit, mergedSum)
            if (strictSmall) {
              if (loo < COHESION_MIN_SIM) {
                cohesive = false
                break
              }
            } else {
              if (loo < MERGE_MIN_MEMBER_SIM) {
                cohesive = false
                break
              }
              if (loo < COHESION_MIN_SIM) belowCohesion++
            }
          }
          if (!cohesive) break
        }
        if (cohesive && !strictSmall && belowCohesion / totalMembers > 0.15) {
          cohesive = false
        }
        if (!cohesive) continue

        bestSim = sim
        bestI = i
        bestJ = j
      }
    }

    if (bestI < 0 || bestJ < 0) break
    const merged = buildProtoCluster([...clusters[bestI].members, ...clusters[bestJ].members])
    clusters[bestI] = merged
    clusters.splice(bestJ, 1)
  }

  // Deterministic ordering: largest cluster first, then highest-confidence face
  clusters.sort((a, b) => {
    if (b.members.length !== a.members.length) return b.members.length - a.members.length
    return compareRows(a.members[0].row, b.members[0].row)
  })
  return clusters
}

/** Only assigned detections become exemplars. Sharing a photograph is not evidence of identity. */
export function groupPhotoFaces(
  rows: PhotoFaceRecord[],
  people: PersonProfile[],
  catalog: FaceCatalog,
  create: boolean
): { people: PersonProfile[]; changed: boolean } {
  const claimed = new Set<string>()
  const groups: ExistingGroup[] = people.map((p) => {
    const occupied = new Set(p.photoIds)
    const person: PersonProfile = { ...p, photoIds: [...p.photoIds], faceRefs: [...(p.faceRefs ?? [])] }
    const sum = new Float32Array(EMBEDDING_DIM)
    const exemplars: Float32Array[] = []
    let count = 0
    for (const ref of person.faceRefs!) {
      if (!occupied.has(ref.photoId)) continue
      claimed.add(faceKey(ref.photoId, ref.faceIndex))
      const row = catalog.get(ref.photoId)?.find((f) => f.faceIndex === ref.faceIndex)
      if (row && usableFace(row)) {
        const unit = normalizeVec(row.descriptor)
        addInto(sum, unit)
        count++
        if (exemplars.length < MAX_EXEMPLARS) exemplars.push(unit)
      }
    }
    return {
      person,
      occupied,
      excluded: new Set(p.excludedPhotoIds),
      sum,
      centroid: count > 0 ? computeCentroidFromSum(sum) : new Float32Array(EMBEDDING_DIM),
      count,
      exemplars
    }
  })

  const candidates = rows.filter(usableFace).sort(compareRows)
  const unassigned: NodeItem[] = []
  let changed = false

  // Phase 1: Attach matching faces to existing groups (highest similarity wins; no ambiguity-creates-cluster bug)
  for (const row of candidates) {
    const id = faceKey(row.photoId, row.faceIndex)
    if (claimed.has(id)) continue
    const unit = normalizeVec(row.descriptor)

    let bestScore = -Infinity
    let chosen: ExistingGroup | undefined
    for (const group of groups) {
      const s = scoreExistingGroup(unit, row.photoId, group)
      if (s > bestScore) {
        bestScore = s
        chosen = group
      }
    }

    if (chosen) {
      chosen.occupied.add(row.photoId)
      chosen.person.photoIds.push(row.photoId)
      chosen.person.faceRefs!.push({ photoId: row.photoId, faceIndex: row.faceIndex })
      chosen.person.updatedAt = Date.now()
      addInto(chosen.sum, unit)
      chosen.count++
      chosen.centroid = computeCentroidFromSum(chosen.sum)
      if (chosen.exemplars.length < MAX_EXEMPLARS) chosen.exemplars.push(unit)
      claimed.add(id)
      changed = true
    } else if (create) {
      unassigned.push({ row, unit })
    }
  }

  // Phase 2 & 3: Graph cluster remaining unassigned faces when creating new auto people
  if (create && unassigned.length > 0) {
    const clusters = clusterUnassignedNodes(unassigned)
    const names = new Set(groups.map((g) => g.person.name))
    let nextName = 1

    for (const cluster of clusters) {
      cluster.members.sort((a, b) => compareRows(a.row, b.row))
      while (names.has('人物 ' + nextName)) nextName++
      const now = Date.now()
      const name = '人物 ' + nextName++
      names.add(name)
      const photoIds = cluster.members.map((m) => m.row.photoId)
      const faceRefs = cluster.members.map((m) => ({ photoId: m.row.photoId, faceIndex: m.row.faceIndex }))
      const person: PersonProfile = {
        id: 'person_' + now + '_' + Math.random().toString(36).slice(2),
        name,
        grouping: 'auto',
        avatarPhotoId: photoIds[0],
        photoIds,
        faceRefs,
        createdAt: now,
        updatedAt: now
      }
      groups.push({
        person,
        occupied: cluster.photos,
        excluded: new Set(),
        sum: cluster.sum,
        centroid: cluster.centroid,
        count: cluster.members.length,
        exemplars: cluster.members.slice(0, MAX_EXEMPLARS).map((m) => m.unit)
      })
      changed = true
    }
  }

  return { people: changed ? groups.map((g) => g.person) : people, changed }
}
