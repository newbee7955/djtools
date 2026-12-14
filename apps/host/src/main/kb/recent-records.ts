import type { KbJobRecord } from '../../shared/kb.ts'
import type { KbDocumentRecord } from './worker/store.ts'

export type DirectSource = 'agent' | 'confluence' | 'jira'

// AI sessions and connector sync write Markdown directly. Derive a read-only
// record per indexed entry so upgrades, resyncs and withdrawals need no backfill.
export function recentRecords(
  jobs: KbJobRecord[], documents: KbDocumentRecord[], limit: number, source?: DirectSource
): KbJobRecord[] {
  const result = jobs.filter(job => !source || job.sourceType === source)
  const key = (path: string) => path.replaceAll('\\', '/')
  const paths = new Set(result.flatMap(job => job.writtenPath ? [key(job.writtenPath)] : []))
  for (const doc of documents) {
    const type = doc.sourceType
    if (type !== 'agent' && type !== 'confluence' && type !== 'jira') continue
    if (source && type !== source) continue
    const path = key(doc.path)
    if (!path || paths.has(path)) continue
    paths.add(path)
    const captured = Date.parse(doc.capturedAt)
    const updated = Date.parse(doc.updatedAt)
    const createdAt = Number.isFinite(captured) ? captured : doc.mtime
    const updatedAt = Number.isFinite(updated) ? Math.max(createdAt, updated) : createdAt
    result.push({
      id: 'index:' + path, state: 'indexed', indexedStatus: doc.status, sourceType: type,
      sourceName: doc.title, writtenPath: path, privacy: doc.privacy, isImage: false,
      retryCount: 0, createdAt, updatedAt
    })
  }
  return result.sort((a,b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)).slice(0, limit)
}
