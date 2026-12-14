import type {
  KbEntryStatus,
  KbEntryType,
  KbPrivacy,
  KbSourceType,
  KbTimelineDayGroup,
  KbTimelineEvent,
  KbTimelineEventKind,
  KbTimelineRequest,
  KbTimelineResponse,
  KbTopicEvolutionEdge,
  KbTopicEvolutionNode,
  KbTopicEvolutionResponse
} from '../../shared/kb.ts'

const UPDATE_THRESHOLD_MS = 60_000
const DEFAULT_TIMELINE_LIMIT = 100
const MAX_TIMELINE_LIMIT = 500
const DEFAULT_MAX_EVOLUTION_NODES = 50

const EVENT_KIND_PRIORITY: Record<KbTimelineEventKind, number> = {
  'agent-evidence': 0,
  superseded: 3,
  updated: 2,
  captured: 1
}

const EDGE_RELATION_PRIORITY: Record<KbTopicEvolutionEdge['relation'], number> = {
  supersedes: 0,
  related: 1
}

/** Lightweight document metadata input compatible with `KbDocumentRecord`. */
export interface KbTimelineDocInput {
  path: string
  title: string
  space: string
  category: string
  type: KbEntryType
  tags?: string[]
  privacy: KbPrivacy
  status: KbEntryStatus
  supersedes?: string[]
  supersededBy?: string | null
  related?: string[]
  sourceType?: KbSourceType
  agentOccurredAt?: string
  capturedAt: string
  updatedAt: string
}

/** Filter and pagination parameters accepted by `buildGlobalTimeline`. */
export interface KbTimelineFilterRequest extends KbTimelineRequest {
  privacy?: KbPrivacy
}

/** Traversal options for `buildTopicEvolution`. */
export interface KbTopicEvolutionOptions {
  maxNodes?: number
  excludePrivate?: boolean
}

interface InternalTimelineEvent {
  event: KbTimelineEvent
  timestampMs: number
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function normalizeKbPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/')
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) ? ms : null
}

function extractDateDay(timestamp: string, timestampMs: number): string {
  const trimmed = timestamp.trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    // Date-only front-matter values are calendar dates and should be kept as-is.
    if (trimmed.length <= 10) return trimmed.slice(0, 10)
  }
  const date = new Date(timestampMs)
  if (!Number.isFinite(date.getTime())) {
    return trimmed.slice(0, 10)
  }
  // Timeline days are user-facing; group by local calendar day, not UTC.
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function matchesDateBound(
  eventTimestamp: string,
  eventDate: string,
  eventMs: number,
  bound: string,
  kind: 'from' | 'to'
): boolean {
  const trimmed = bound.trim()
  if (!trimmed) return true
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return kind === 'from' ? eventDate >= trimmed : eventDate <= trimmed
  }
  const boundMs = Date.parse(trimmed)
  if (!Number.isFinite(boundMs)) {
    return kind === 'from' ? eventTimestamp >= trimmed : eventTimestamp <= trimmed
  }
  return kind === 'from' ? eventMs >= boundMs : eventMs <= boundMs
}

function createTimelineEvent(
  doc: KbTimelineDocInput,
  normalizedPath: string,
  kind: KbTimelineEventKind,
  timestamp: string,
  timestampMs: number,
  related?: { path?: string; title?: string }
): InternalTimelineEvent {
  const date = extractDateDay(timestamp, timestampMs)
  const event: KbTimelineEvent = {
    id: `${kind}:${normalizedPath}:${timestamp}`,
    kind,
    timestamp,
    date,
    path: normalizedPath,
    title: doc.title,
    sourceType: doc.sourceType,
    space: doc.space,
    category: doc.category,
    type: doc.type,
    privacy: doc.privacy,
    status: doc.status
  }
  if (related?.path) {
    event.relatedPath = related.path
  }
  if (related?.title) {
    event.relatedTitle = related.title
  }
  return { event, timestampMs }
}

/**
 * Derive a day-grouped global timeline of `captured`, `updated`, and `superseded`
 * events from indexed knowledge-base document metadata.
 */
export function buildGlobalTimeline(
  docs: readonly KbTimelineDocInput[],
  req: KbTimelineFilterRequest = {}
): KbTimelineResponse {
  const allDocsByPath = new Map<string, KbTimelineDocInput>()
  const normalizedDocs: Array<{ doc: KbTimelineDocInput; path: string }> = []

  for (const doc of docs) {
    const normalizedPath = normalizeKbPath(doc.path)
    if (!normalizedPath) continue
    allDocsByPath.set(normalizedPath, doc)
    normalizedDocs.push({ doc, path: normalizedPath })
  }

  const spaceFilter = req.space?.trim() || undefined
  const typeFilter = req.type
  const privacyFilter = req.privacy
  const excludePrivate = Boolean(req.excludePrivate)
  const dateFrom = req.dateFrom?.trim() || undefined
  const dateTo = req.dateTo?.trim() || undefined

  const events: InternalTimelineEvent[] = []

  for (const { doc, path } of normalizedDocs) {
    if (req.sourceType && doc.sourceType !== req.sourceType) continue
    if (spaceFilter && doc.space !== spaceFilter) continue
    if (typeFilter && doc.type !== typeFilter) continue
    if (excludePrivate && doc.privacy === 'private') continue
    if (privacyFilter && doc.privacy !== privacyFilter) continue

    const capturedAt = doc.capturedAt?.trim() ?? ''
    const updatedAt = doc.updatedAt?.trim() ?? ''
    const capturedMs = parseTimestampMs(capturedAt)
    const updatedMs = parseTimestampMs(updatedAt)

    if (doc.sourceType === 'agent' && doc.agentOccurredAt) {
      const occurredMs = parseTimestampMs(doc.agentOccurredAt)
      if (occurredMs !== null) events.push(createTimelineEvent(doc, path, 'agent-evidence', doc.agentOccurredAt, occurredMs))
    }

    if (capturedMs !== null) {
      events.push(createTimelineEvent(doc, path, 'captured', capturedAt, capturedMs))
    }

    if (
      doc.status !== 'superseded' &&
      updatedMs !== null &&
      capturedMs !== null &&
      updatedMs - capturedMs > UPDATE_THRESHOLD_MS
    ) {
      events.push(createTimelineEvent(doc, path, 'updated', updatedAt, updatedMs))
    }

    if (doc.status === 'superseded') {
      const supersedeTs = updatedMs !== null ? updatedAt : capturedMs !== null ? capturedAt : ''
      const supersedeMs = updatedMs !== null ? updatedMs : capturedMs
      if (supersedeMs !== null) {
        const rawRelatedPath = doc.supersededBy ? normalizeKbPath(doc.supersededBy) : undefined
        const target = rawRelatedPath ? allDocsByPath.get(rawRelatedPath) : undefined
        const hidePrivateTarget = excludePrivate && target?.privacy === 'private'
        const relatedPath = hidePrivateTarget ? undefined : rawRelatedPath || undefined
        const relatedTitle = hidePrivateTarget ? undefined : target?.title

        events.push(
          createTimelineEvent(doc, path, 'superseded', supersedeTs, supersedeMs, {
            path: relatedPath,
            title: relatedTitle
          })
        )
      }
    }
  }

  const filteredEvents =
    dateFrom || dateTo
      ? events.filter(({ event, timestampMs }) => {
          if (dateFrom && !matchesDateBound(event.timestamp, event.date, timestampMs, dateFrom, 'from')) {
            return false
          }
          if (dateTo && !matchesDateBound(event.timestamp, event.date, timestampMs, dateTo, 'to')) {
            return false
          }
          return true
        })
      : events

  filteredEvents.sort((a, b) => {
    if (a.timestampMs !== b.timestampMs) return b.timestampMs - a.timestampMs
    const pathCmp = compareStrings(a.event.path, b.event.path)
    if (pathCmp !== 0) return pathCmp
    return EVENT_KIND_PRIORITY[b.event.kind] - EVENT_KIND_PRIORITY[a.event.kind]
  })

  const offset =
    typeof req.offset === 'number' && Number.isFinite(req.offset)
      ? Math.max(0, Math.floor(req.offset))
      : 0
  const limit =
    typeof req.limit === 'number' && Number.isFinite(req.limit)
      ? Math.min(MAX_TIMELINE_LIMIT, Math.max(1, Math.floor(req.limit)))
      : DEFAULT_TIMELINE_LIMIT

  const total = filteredEvents.length
  const page = filteredEvents.slice(offset, offset + limit)
  const hasMore = offset + page.length < total

  const groupMap = new Map<string, KbTimelineEvent[]>()
  for (const item of page) {
    const bucket = groupMap.get(item.event.date)
    if (bucket) {
      bucket.push(item.event)
    } else {
      groupMap.set(item.event.date, [item.event])
    }
  }

  const groups: KbTimelineDayGroup[] = [...groupMap.entries()]
    .sort(([dateA], [dateB]) => compareStrings(dateB, dateA))
    .map(([date, dayEvents]) => ({ date, events: dayEvents }))

  return {
    groups,
    total,
    hasMore
  }
}

/**
 * Expand a topic evolution graph starting from `anchorPath` across `supersedes`,
 * `supersededBy`, and `related` links using cycle-safe BFS.
 */
export function buildTopicEvolution(
  docs: readonly KbTimelineDocInput[],
  anchorPath: string,
  options: KbTopicEvolutionOptions = {}
): KbTopicEvolutionResponse {
  const normalizedAnchor = normalizeKbPath(anchorPath)
  const excludePrivate = Boolean(options.excludePrivate)
  const maxNodes =
    typeof options.maxNodes === 'number' && Number.isFinite(options.maxNodes)
      ? Math.max(0, Math.floor(options.maxNodes))
      : DEFAULT_MAX_EVOLUTION_NODES

  const docMap = new Map<string, KbTimelineDocInput>()
  for (const doc of docs) {
    const normalizedPath = normalizeKbPath(doc.path)
    if (!normalizedPath) continue
    if (excludePrivate && doc.privacy === 'private') continue
    docMap.set(normalizedPath, doc)
  }

  if (!normalizedAnchor || maxNodes === 0 || !docMap.has(normalizedAnchor)) {
    return {
      anchorPath: normalizedAnchor,
      nodes: [],
      edges: []
    }
  }

  const adjacency = new Map<string, Set<string>>()
  const linkUndirected = (a: string, b: string): void => {
    if (!a || !b || a === b) return
    if (!docMap.has(a) || !docMap.has(b)) return
    let setA = adjacency.get(a)
    if (!setA) {
      setA = new Set<string>()
      adjacency.set(a, setA)
    }
    setA.add(b)
    let setB = adjacency.get(b)
    if (!setB) {
      setB = new Set<string>()
      adjacency.set(b, setB)
    }
    setB.add(a)
  }

  for (const [docPath, doc] of docMap.entries()) {
    for (const target of doc.supersedes ?? []) {
      linkUndirected(docPath, normalizeKbPath(target))
    }
    if (doc.supersededBy) {
      linkUndirected(docPath, normalizeKbPath(doc.supersededBy))
    }
    for (const target of doc.related ?? []) {
      linkUndirected(docPath, normalizeKbPath(target))
    }
  }

  const visited = new Set<string>([normalizedAnchor])
  const queue: string[] = [normalizedAnchor]
  let head = 0

  while (head < queue.length && visited.size < maxNodes) {
    const current = queue[head++]
    const neighbors = adjacency.get(current)
    if (!neighbors) continue
    const sortedNeighbors = [...neighbors].sort(compareStrings)
    for (const next of sortedNeighbors) {
      if (visited.has(next)) continue
      visited.add(next)
      queue.push(next)
      if (visited.size >= maxNodes) break
    }
  }

  const nodes: KbTopicEvolutionNode[] = [...visited]
    .map((docPath) => {
      const doc = docMap.get(docPath)!
      return {
        path: docPath,
        title: doc.title,
        space: doc.space,
        category: doc.category,
        type: doc.type,
        status: doc.status,
        privacy: doc.privacy,
        capturedAt: doc.capturedAt,
        updatedAt: doc.updatedAt,
        isAnchor: docPath === normalizedAnchor
      }
    })
    .sort((a, b) => {
      const msA = parseTimestampMs(a.capturedAt)
      const msB = parseTimestampMs(b.capturedAt)
      if (msA !== null && msB !== null && msA !== msB) {
        return msA - msB
      }
      if (msA !== null && msB === null) return -1
      if (msA === null && msB !== null) return 1
      const rawCmp = compareStrings(a.capturedAt, b.capturedAt)
      if (rawCmp !== 0) return rawCmp
      return compareStrings(a.path, b.path)
    })

  const edgeMap = new Map<string, KbTopicEvolutionEdge>()
  for (const docPath of visited) {
    const doc = docMap.get(docPath)!
    for (const rawTarget of doc.supersedes ?? []) {
      const target = normalizeKbPath(rawTarget)
      if (!target || target === docPath || !visited.has(target)) continue
      const key = `supersedes:${docPath}->${target}`
      if (!edgeMap.has(key)) {
        edgeMap.set(key, { from: docPath, to: target, relation: 'supersedes' })
      }
    }
    if (doc.supersededBy) {
      const newer = normalizeKbPath(doc.supersededBy)
      if (newer && newer !== docPath && visited.has(newer)) {
        const key = `supersedes:${newer}->${docPath}`
        if (!edgeMap.has(key)) {
          edgeMap.set(key, { from: newer, to: docPath, relation: 'supersedes' })
        }
      }
    }
    for (const rawTarget of doc.related ?? []) {
      const target = normalizeKbPath(rawTarget)
      if (!target || target === docPath || !visited.has(target)) continue
      const [from, to] = compareStrings(docPath, target) <= 0 ? [docPath, target] : [target, docPath]
      const key = `related:${from}<->${to}`
      if (!edgeMap.has(key)) {
        edgeMap.set(key, { from, to, relation: 'related' })
      }
    }
  }

  const edges = [...edgeMap.values()].sort((a, b) => {
    const relCmp = EDGE_RELATION_PRIORITY[a.relation] - EDGE_RELATION_PRIORITY[b.relation]
    if (relCmp !== 0) return relCmp
    const fromCmp = compareStrings(a.from, b.from)
    if (fromCmp !== 0) return fromCmp
    return compareStrings(a.to, b.to)
  })

  return {
    anchorPath: normalizedAnchor,
    nodes,
    edges
  }
}
