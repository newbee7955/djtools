import type {
  KbEntryStatus,
  KbEntryType,
  KbPrivacy,
  KbSourceType
} from '../../../shared/kb.ts'
import { l2Normalize, quantizeInt8 } from './quantize.ts'
import { buildFtsQuery } from './segment.ts'
import type { KbChunkRecord, KbDocumentRecord, KbIndexStore, VectorMemoryCache } from './store.ts'

const RRF_K = 60
const BRANCH_TOP_K = 50
const MAX_SNIPPETS_PER_DOC = 3
const DEFAULT_LIMIT = 20
const SUPERSEDED_PENALTY = 0.5

/** Metadata filters supported by hybrid search. */
export interface KbSearchFilters {
  space?: string
  categoryPrefix?: string
  type?: KbEntryType
  tags?: string[]
  dateFrom?: string
  dateTo?: string
  sourceType?: KbSourceType
  agentKind?: import('../../../shared/kb.ts').KbAgentKind
  privacy?: KbPrivacy
  excludePrivate?: boolean
}

/** Input parameters for `hybridSearch`. */
export interface HybridSearchParams {
  query: string
  queryVector: Float32Array | null
  filters?: KbSearchFilters
  limit?: number
}

/** A single matched chunk snippet inside a document search result. */
export interface KbSearchSnippet {
  chunkId: number
  ord: number
  heading: string
  text: string
  score: number
  vectorScore: number
  ftsRank: number | null
}

/** Aggregated per-document search result returned by `hybridSearch`. */
export interface KbSearchHit {
  docId: number
  path: string
  title: string
  space: string
  category: string
  type: KbEntryType
  tags: string[]
  privacy: KbPrivacy
  status: KbEntryStatus
  supersededBy: string | null
  sourceType: KbSourceType
  agentKind?: import('../../../shared/kb.ts').KbAgentKind
  agentOccurredAt?: string
  capturedAt: string
  updatedAt: string
  score: number
  maxVectorScore: number
  ftsHit: boolean
  snippets: KbSearchSnippet[]
}

/** Response envelope returned by `hybridSearch`. */
export interface KbSearchResponse {
  mode: 'hybrid' | 'fts-only'
  hits: KbSearchHit[]
  tookMs: number
}

interface VectorCandidate {
  chunkId: number
  docId: number
  score: number
}

interface ChunkCandidate {
  chunkId: number
  docId: number
  vecRank: number | null
  vectorScore: number
  ftsRank: number | null
  rrfScore: number
}

function hasActiveFilters(filters?: KbSearchFilters): boolean {
  if (!filters) return false
  return Boolean(
    filters.space ||
      filters.categoryPrefix ||
      filters.type ||
      (filters.tags && filters.tags.length > 0) ||
      filters.dateFrom?.trim() ||
      filters.dateTo?.trim() ||
      filters.sourceType ||
      filters.agentKind ||
      filters.privacy ||
      filters.excludePrivate
  )
}

function matchesDateBound(docDateIso: string, bound: string, kind: 'from' | 'to'): boolean {
  const trimmed = bound.trim()
  if (!trimmed) return true
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const day = docDateIso.slice(0, 10)
    return kind === 'from' ? day >= trimmed : day <= trimmed
  }
  const docMs = Date.parse(docDateIso)
  const boundMs = Date.parse(trimmed)
  if (Number.isNaN(docMs) || Number.isNaN(boundMs)) {
    return kind === 'from' ? docDateIso >= trimmed : docDateIso <= trimmed
  }
  return kind === 'from' ? docMs >= boundMs : docMs <= boundMs
}

function evidenceDate(doc: Pick<KbDocumentRecord, 'sourceType' | 'agentOccurredAt' | 'updatedAt' | 'capturedAt'>): string {
  return doc.sourceType === 'agent' ? doc.agentOccurredAt || '' : doc.updatedAt || doc.capturedAt || ''
}

function matchesFilters(doc: KbDocumentRecord, filters?: KbSearchFilters): boolean {
  if (doc.sourceType === 'agent' && (!doc.agentKind || doc.status !== 'active')) return false
  if (filters?.agentKind && doc.agentKind !== filters.agentKind) return false
  if (!filters) return true
  if (filters.excludePrivate && doc.privacy === 'private') return false
  if (filters.privacy && doc.privacy !== filters.privacy) return false
  if (filters.space && doc.space !== filters.space) return false
  if (filters.categoryPrefix) {
    const prefix = filters.categoryPrefix.replace(/\/+$/, '')
    if (prefix && doc.category !== prefix && !doc.category.startsWith(`${prefix}/`)) {
      return false
    }
  }
  if (filters.type && doc.type !== filters.type) return false
  if (filters.sourceType && doc.sourceType !== filters.sourceType) return false
  if (filters.tags && filters.tags.length > 0) {
    const docTagsLower = new Set(doc.tags.map((t) => t.toLowerCase()))
    for (const tag of filters.tags) {
      if (!docTagsLower.has(tag.toLowerCase())) return false
    }
  }
  const docTimestamp = evidenceDate(doc)
  const dateFrom = filters.dateFrom?.trim()
  const dateTo = filters.dateTo?.trim()
  if (!docTimestamp && (dateFrom || dateTo)) return false
  if (dateFrom && !matchesDateBound(docTimestamp, dateFrom, 'from')) return false
  if (dateTo && !matchesDateBound(docTimestamp, dateTo, 'to')) return false
  return true
}

export function selectTopVectorCandidates(
  queryNorm: Float32Array,
  cache: VectorMemoryCache,
  topK: number,
  allowedDocIds?: Set<number>
): VectorCandidate[] {
  if (!Number.isFinite(topK) || topK <= 0) return []
  const { chunkIds, docIds, scales, matrix, dims, count } = cache
  if (count === 0 || dims === 0 || queryNorm.length !== dims) return []

  const { data: q, scale: qScale } = quantizeInt8(queryNorm)
  const limit = dims - 7
  const top: VectorCandidate[] = []
  let minTopScore = -Infinity

  for (let i = 0; i < count; i += 1) {
    const docId = docIds[i]
    if (allowedDocIds && !allowedDocIds.has(docId)) continue

    const scale = scales[i]
    let score = 0
    if (scale !== 0 && qScale !== 0) {
      const offset = i * dims
      let d0 = 0
      let d1 = 0
      let d2 = 0
      let d3 = 0
      let j = 0
      for (; j < limit; j += 8) {
        const o = offset + j
        d0 += q[j] * matrix[o] + q[j + 4] * matrix[o + 4]
        d1 += q[j + 1] * matrix[o + 1] + q[j + 5] * matrix[o + 5]
        d2 += q[j + 2] * matrix[o + 2] + q[j + 6] * matrix[o + 6]
        d3 += q[j + 3] * matrix[o + 3] + q[j + 7] * matrix[o + 7]
      }
      let dot = d0 + d1 + d2 + d3
      for (; j < dims; j += 1) {
        dot += q[j] * matrix[offset + j]
      }
      score = dot * scale * qScale
    }
    if (top.length < topK) {
      if (!Number.isFinite(score)) continue
      top.push({ chunkId: chunkIds[i], docId, score })
      if (top.length === topK) {
        top.sort((a, b) => b.score - a.score)
        minTopScore = top[top.length - 1].score
      }
      continue
    }

    if (!(score > minTopScore)) continue
    if (!Number.isFinite(score)) continue

    // Insert into sorted descending top-K list and evict lowest entry.
    let insertAt = top.length - 1
    while (insertAt > 0 && top[insertAt - 1].score < score) {
      top[insertAt] = top[insertAt - 1]
      insertAt -= 1
    }
    top[insertAt] = { chunkId: chunkIds[i], docId, score }
    minTopScore = top[top.length - 1].score
  }

  if (top.length < topK) {
    top.sort((a, b) => b.score - a.score)
  }
  return top
}

/** Run RRF hybrid search (int8 cosine vector top-50 + FTS5 BM25 top-50) with FTS-only fallback. */
export function hybridSearch(
  store: KbIndexStore,
  vectorCache: VectorMemoryCache,
  params: HybridSearchParams
): KbSearchResponse {
  const start = performance.now()
  const limit = Math.max(1, params.limit ?? DEFAULT_LIMIT)
  const filters = params.filters

  if (params.query.trim() === '' && params.queryVector == null) {
    const candidates = store
      .listAllDocuments()
      .filter((doc) => matchesFilters(doc, filters))
    if (candidates.some(doc => doc.sourceType === 'agent')) {
      candidates.sort((a, b) => evidenceDate(b).localeCompare(evidenceDate(a)))
    }
    const matchedDocs = candidates.slice(0, limit)

    const previewChunks =
      matchedDocs.length > 0
        ? store.getChunksByDocAndOrds(matchedDocs.map((doc) => ({ docId: doc.id, ords: [0, 1] })))
        : []
    const previewByDocId = new Map<number, KbChunkRecord>()
    for (const chunk of previewChunks) {
      const existing = previewByDocId.get(chunk.docId)
      if (!existing || (!existing.isSummary && chunk.isSummary)) {
        previewByDocId.set(chunk.docId, chunk)
      }
    }

    const browseHits: KbSearchHit[] = matchedDocs.map((doc) => {
      const preview = previewByDocId.get(doc.id)
      const snippets: KbSearchSnippet[] = preview
        ? [
            {
              chunkId: preview.id,
              ord: preview.ord,
              heading: preview.heading,
              text: preview.text,
              score: 0,
              vectorScore: 0,
              ftsRank: null
            }
          ]
        : []
      return {
        docId: doc.id,
        path: doc.path,
        title: doc.title,
        space: doc.space,
        category: doc.category,
        type: doc.type,
        tags: doc.tags,
        privacy: doc.privacy,
        status: doc.status,
        supersededBy: doc.supersededBy,
        sourceType: doc.sourceType,
        ...(doc.agentKind ? { agentKind: doc.agentKind, agentOccurredAt: doc.agentOccurredAt } : {}),
        capturedAt: doc.capturedAt,
        updatedAt: doc.updatedAt,
        score: 0,
        maxVectorScore: 0,
        ftsHit: false,
        snippets
      }
    })

    return {
      mode: 'fts-only',
      hits: browseHits,
      tookMs: performance.now() - start
    }
  }

  const canUseVector =
    params.queryVector != null &&
    vectorCache.count > 0 &&
    vectorCache.dims > 0 &&
    params.queryVector.length === vectorCache.dims

  const mode: 'hybrid' | 'fts-only' = canUseVector ? 'hybrid' : 'fts-only'

  let allowedDocIds: Set<number> | undefined
  if (hasActiveFilters(filters)) {
    // SQL prefilter on space/type/privacy/sourceType to avoid full deserialization,
    // then precise in-memory check for categoryPrefix/tags/dates.
    const prefiltered = store.filterDocumentIds({
      ...(filters?.space ? { space: filters.space } : {}),
      ...(filters?.type ? { type: filters.type } : {}),
      ...(filters?.privacy ? { privacy: filters.privacy } : {}),
      ...(filters?.excludePrivate ? { excludePrivate: true } : {}),
      ...(filters?.sourceType ? { sourceType: filters.sourceType } : {}),
    })
    if (prefiltered.size === 0) {
      return { mode, hits: [], tookMs: performance.now() - start }
    }
    const needsPrecise =
      Boolean(filters?.categoryPrefix) ||
      Boolean(filters?.agentKind) ||
      Boolean(filters?.tags && filters.tags.length > 0) ||
      Boolean(filters?.dateFrom?.trim()) ||
      Boolean(filters?.dateTo?.trim())
    if (!needsPrecise) {
      allowedDocIds = prefiltered
    } else {
      const docs = store.getDocumentsByIds([...prefiltered])
      allowedDocIds = new Set<number>()
      for (const doc of docs.values()) {
        if (matchesFilters(doc, filters)) {
          allowedDocIds.add(doc.id)
        }
      }
    }
    if (allowedDocIds.size === 0) {
      return { mode, hits: [], tookMs: performance.now() - start }
    }
  }

  const candidates = new Map<number, ChunkCandidate>()

  if (canUseVector && params.queryVector) {
    const queryNorm = l2Normalize(params.queryVector)
    const vecTop = selectTopVectorCandidates(queryNorm, vectorCache, BRANCH_TOP_K, allowedDocIds)
    for (let idx = 0; idx < vecTop.length; idx += 1) {
      const item = vecTop[idx]
      const vecRank = idx + 1
      candidates.set(item.chunkId, {
        chunkId: item.chunkId,
        docId: item.docId,
        vecRank,
        vectorScore: item.score,
        ftsRank: null,
        rrfScore: 1 / (RRF_K + vecRank)
      })
    }
  }

  const andQuery = buildFtsQuery(params.query, 'and')
  if (andQuery) {
    let ftsTop = store.ftsSearch(andQuery, BRANCH_TOP_K, allowedDocIds)
    if (ftsTop.length === 0) {
      const orQuery = buildFtsQuery(params.query, 'or')
      if (orQuery !== andQuery) ftsTop = store.ftsSearch(orQuery, BRANCH_TOP_K, allowedDocIds)
    }
    for (let idx = 0; idx < ftsTop.length; idx += 1) {
      const item = ftsTop[idx]
      const ftsRank = idx + 1
      const ftsRrf = 1 / (RRF_K + ftsRank)
      const existing = candidates.get(item.chunkId)
      if (existing) {
        existing.ftsRank = ftsRank
        existing.rrfScore += ftsRrf
      } else {
        candidates.set(item.chunkId, {
          chunkId: item.chunkId,
          docId: item.docId,
          vecRank: null,
          vectorScore: 0,
          ftsRank,
          rrfScore: ftsRrf
        })
      }
    }
  }

  if (candidates.size === 0) {
    return { mode, hits: [], tookMs: performance.now() - start }
  }

  const chunkIds = [...candidates.keys()]
  const chunkRows = store.getChunksByIds(chunkIds)
  const chunkMap = new Map<number, KbChunkRecord>()
  const docIdSet = new Set<number>()
  for (const chunk of chunkRows) {
    chunkMap.set(chunk.id, chunk)
    docIdSet.add(chunk.docId)
  }

  const docMap = store.getDocumentsByIds([...docIdSet])

  const grouped = new Map<
    number,
    {
      doc: KbDocumentRecord
      maxScore: number
      maxVectorScore: number
      ftsHit: boolean
      snippets: KbSearchSnippet[]
    }
  >()

  for (const cand of candidates.values()) {
    const chunk = chunkMap.get(cand.chunkId)
    if (!chunk) continue
    const doc = docMap.get(chunk.docId)
    if (!doc || !matchesFilters(doc, filters)) continue

    const adjustedScore = doc.status === 'superseded' ? cand.rrfScore * SUPERSEDED_PENALTY : cand.rrfScore

    const snippet: KbSearchSnippet = {
      chunkId: chunk.id,
      ord: chunk.ord,
      heading: chunk.heading,
      text: chunk.text,
      score: adjustedScore,
      vectorScore: cand.vectorScore,
      ftsRank: cand.ftsRank
    }

    const entry = grouped.get(doc.id)
    if (!entry) {
      grouped.set(doc.id, {
        doc,
        maxScore: adjustedScore,
        maxVectorScore: cand.vectorScore,
        ftsHit: cand.ftsRank !== null,
        snippets: [snippet]
      })
    } else {
      if (adjustedScore > entry.maxScore) entry.maxScore = adjustedScore
      if (cand.vectorScore > entry.maxVectorScore) entry.maxVectorScore = cand.vectorScore
      if (cand.ftsRank !== null) entry.ftsHit = true
      entry.snippets.push(snippet)
    }
  }

  const hits: KbSearchHit[] = []
  for (const entry of grouped.values()) {
    entry.snippets.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      return a.ord - b.ord
    })
    const doc = entry.doc
    hits.push({
      docId: doc.id,
      path: doc.path,
      title: doc.title,
      space: doc.space,
      category: doc.category,
      type: doc.type,
      tags: doc.tags,
      privacy: doc.privacy,
      status: doc.status,
      supersededBy: doc.supersededBy,
      sourceType: doc.sourceType,
      ...(doc.agentKind ? { agentKind: doc.agentKind, agentOccurredAt: doc.agentOccurredAt } : {}),
      capturedAt: doc.capturedAt,
      updatedAt: doc.updatedAt,
      score: entry.maxScore,
      maxVectorScore: entry.maxVectorScore,
      ftsHit: entry.ftsHit,
      snippets: entry.snippets.slice(0, MAX_SNIPPETS_PER_DOC)
    })
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (b.maxVectorScore !== a.maxVectorScore) return b.maxVectorScore - a.maxVectorScore
    if (evidenceDate(b) !== evidenceDate(a)) return evidenceDate(b) > evidenceDate(a) ? 1 : -1
    return a.docId - b.docId
  })

  return {
    mode,
    hits: hits.slice(0, limit),
    tookMs: performance.now() - start
  }
}
