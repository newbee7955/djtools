import type {
  KbChatTokenUsage,
  KbEntryType,
  KbEntryTypeConfig,
  KbJobRecord,
  KbJobState,
  KbSourceSyncState,
  KbSourceType,
  KbTimelineEventKind
} from '@doujiao/plugin-sdk'

export const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000

const PRE_CONFIRM_UNDOABLE_STATES = new Set<KbJobState>([
  'captured',
  'extracted',
  'classified',
  'awaiting_confirm',
  'confirmed'
])

export const ENTRY_TYPE_LABELS: Record<KbEntryType, string> = {
  problem: '问题排查',
  knowledge: '知识笔记',
  reference: '参考资料',
  journal: '日记复盘',
  idea: '灵感想法'
}

export function getEntryTypeLabel(typeId: string, entryTypes?: KbEntryTypeConfig[]): string {
  if (entryTypes && entryTypes.length > 0) {
    const matched = entryTypes.find((t) => t.id === typeId)
    if (matched?.label) return matched.label
  }
  return ENTRY_TYPE_LABELS[typeId] ?? typeId
}

export function getEntryTypeOptions(
  entryTypes?: KbEntryTypeConfig[]
): Array<{ id: string; label: string }> {
  if (entryTypes && entryTypes.length > 0) {
    return entryTypes.map((t) => ({ id: t.id, label: t.label }))
  }
  return Object.entries(ENTRY_TYPE_LABELS).map(([id, label]) => ({ id, label }))
}

export const SOURCE_TYPE_LABELS: Record<KbSourceType, string> = {
  clipboard: '剪贴板',
  screenshot: '截图',
  file: '文件',
  mcp: 'MCP',
  confluence: 'Confluence',
  jira: 'Jira',
  agent: 'AI 会话'
}

export const JOB_STATE_META: Record<KbJobState, { label: string; badgeClass: string }> = {
  captured: { label: '已捕获', badgeClass: 'kb-badge-info' },
  extracted: { label: '已提取', badgeClass: 'kb-badge-info' },
  classified: { label: '已分类', badgeClass: 'kb-badge-info' },
  awaiting_confirm: { label: '待确认', badgeClass: 'kb-badge-warn' },
  confirmed: { label: '已确认', badgeClass: 'kb-badge-info' },
  written: { label: '已写入', badgeClass: 'kb-badge-ok' },
  indexed: { label: '已索引', badgeClass: 'kb-badge-ok' },
  failed: { label: '失败', badgeClass: 'kb-badge-danger' },
  canceled: { label: '已取消', badgeClass: 'kb-badge-muted' },
  reverted: { label: '已撤销', badgeClass: 'kb-badge-muted' }
}

export const SOURCE_SYNC_STATE_META: Record<KbSourceSyncState, { label: string; badgeClass: string }> = {
  synced: { label: '已同步', badgeClass: 'kb-badge-ok' },
  modified: { label: '已更新', badgeClass: 'kb-badge-warn' },
  missing: { label: '源文件失效', badgeClass: 'kb-badge-danger' }
}

export const TIMELINE_KIND_META: Record<KbTimelineEventKind, { label: string; badgeClass: string }> = {
  'agent-evidence': { label: '会话证据', badgeClass: 'kb-badge-info' },
  captured: { label: '收录', badgeClass: 'kb-badge-info' },
  updated: { label: '更新', badgeClass: 'kb-badge-ok' },
  superseded: { label: '已过时', badgeClass: 'kb-badge-warn' }
}

export function formatTimeOnly(isoOrMs: string | number | undefined): string {
  if (!isoOrMs) return ''
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs)
  if (Number.isNaN(d.getTime())) return ''
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function formatTokenUsage(usage?: KbChatTokenUsage, model?: string): string {
  const parts: string[] = []
  if (model) {
    parts.push(`模型 ${model}`)
  }
  if (usage) {
    parts.push(
      `Token ${usage.totalTokens.toLocaleString()} (入 ${usage.promptTokens.toLocaleString()} / 出 ${usage.completionTokens.toLocaleString()})`
    )
  }
  return parts.join(' · ')
}

export function generateRequestId(prefix = 'rag'): string {
  const rand = Math.random().toString(36).slice(2, 10)
  return `kb_${prefix}_${Date.now()}_${rand}`
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / 1024 ** idx
  return `${idx === 0 ? value : value.toFixed(1)} ${units[idx]}`
}

export function formatShortDate(isoOrMs: string | number | undefined): string {
  if (!isoOrMs) return ''
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs)
  if (Number.isNaN(d.getTime())) return String(isoOrMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function formatDateTime(isoOrMs: string | number | undefined): string {
  if (!isoOrMs) return ''
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs)
  if (Number.isNaN(d.getTime())) return String(isoOrMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${day} ${hh}:${mm}`
}

export function extractEntryDisplayTitle(relativePath: string): string {
  const fileName = relativePath.split('/').pop() || relativePath
  const noExt = fileName.replace(/\.md$/i, '')
  return noExt.replace(/^\d{4}-\d{2}-\d{2}-/, '') || noExt
}

export function isJobUndoable(job: KbJobRecord, nowMs = Date.now()): { undoable: boolean; expired24h: boolean } {
  if (job.indexedStatus) return { undoable: false, expired24h: false }
  if (PRE_CONFIRM_UNDOABLE_STATES.has(job.state)) {
    return { undoable: true, expired24h: false }
  }
  if (job.state === 'written' || job.state === 'indexed') {
    if (!job.writtenAt || nowMs - job.writtenAt > UNDO_WINDOW_MS) {
      return { undoable: false, expired24h: true }
    }
    return { undoable: true, expired24h: false }
  }
  return { undoable: false, expired24h: false }
}

/** Extract unique query terms for snippet highlighting using Intl.Segmenter when available. */
export function extractHighlightTerms(query: string): string[] {
  const trimmed = query.trim()
  if (!trimmed) return []
  const terms = new Set<string>()
  const SegmenterCtor = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter
  if (SegmenterCtor) {
    try {
      const seg = new SegmenterCtor('zh', { granularity: 'word' })
      for (const part of seg.segment(trimmed)) {
        if (!part.isWordLike) continue
        const w = part.segment.trim()
        if (w.length >= 1) terms.add(w)
      }
    } catch {
      // Fallback below
    }
  }
  if (terms.size === 0) {
    for (const part of trimmed.split(/\s+/)) {
      if (part) terms.add(part)
    }
  }
  return [...terms].sort((a, b) => b.length - a.length).slice(0, 16)
}
