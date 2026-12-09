import {
  KB_ENTRY_TYPE_ID_RE,
  type KbCardDecision,
  type KbCardPayload,
  type KbEntryType,
  type KbFileIngestMode,
  type KbPrivacy
} from '../../shared/kb.ts'

const VALID_ACTIONS = new Set<KbCardDecision['action']>(['save', 'cancel', 'open-existing', 'merge-existing'])

export interface CardWorkArea {
  x: number
  y: number
  width: number
  height: number
}

/** Validate and sanitize an IPC card confirmation decision received from the card renderer. */
export function sanitizeDecision(raw: unknown): KbCardDecision | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.jobId !== 'string' || !record.jobId) return null
  if (typeof record.action !== 'string' || !VALID_ACTIONS.has(record.action as KbCardDecision['action'])) {
    return null
  }
  const action = record.action as KbCardDecision['action']
  const out: KbCardDecision = { jobId: record.jobId, action }

  if (action === 'merge-existing') {
    const target = typeof record.mergeTargetPath === 'string' ? record.mergeTargetPath.trim() : ''
    if (!target) return null
    out.mergeTargetPath = target
  }

  if (record.adoptSuggestedType === true) {
    out.adoptSuggestedType = true
  }

  if (record.overrides && typeof record.overrides === 'object') {
    const ov = record.overrides as Record<string, unknown>
    const cleanOv: NonNullable<KbCardDecision['overrides']> = {}
    if (typeof ov.title === 'string') cleanOv.title = ov.title
    if (typeof ov.space === 'string') cleanOv.space = ov.space
    if (typeof ov.category === 'string') cleanOv.category = ov.category
    if (typeof ov.type === 'string') {
      const trimmedType = ov.type.trim()
      if (KB_ENTRY_TYPE_ID_RE.test(trimmedType)) {
        cleanOv.type = trimmedType as KbEntryType
      }
    }
    if (Array.isArray(ov.tags)) {
      cleanOv.tags = ov.tags
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim())
        .filter(Boolean)
    }
    if (ov.privacy === 'normal' || ov.privacy === 'private') {
      cleanOv.privacy = ov.privacy as KbPrivacy
    }
    if (ov.fileIngestMode === 'link' || ov.fileIngestMode === 'copy') {
      cleanOv.fileIngestMode = ov.fileIngestMode as KbFileIngestMode
    }
    out.overrides = cleanOv
  }

  return out
}

/** Compute bottom-right window bounds clamped to the display work area for the visible card stack. */
export function computeBounds(
  workArea: CardWorkArea,
  visible: Pick<KbCardPayload, 'duplicateOf' | 'sensitiveWarning' | 'relations' | 'sourceType' | 'suggestedNewType'>[],
  queuedMore: number
): { x: number; y: number; width: number; height: number } {
  const width = Math.min(420, Math.max(320, workArea.width - 32))
  const cardHeightEstimate = visible.reduce((sum, card) => {
    let h = 196
    if (card.duplicateOf) h += 30
    if (card.sensitiveWarning && card.sensitiveWarning.length > 0) h += 30
    const activeRelations = Array.isArray(card.relations)
      ? card.relations.filter((r) => r.relation !== 'unrelated')
      : []
    if (activeRelations.length > 0) {
      h += Math.min(92, 22 + activeRelations.length * 24)
    }
    if (card.suggestedNewType) h += 42
    if (card.sourceType === 'file') h += 24
    return sum + h
  }, 0)
  const gaps = Math.max(0, visible.length - 1) * 8
  const badgeHeight = queuedMore > 0 ? 32 : 0
  const rawHeight = 16 + badgeHeight + cardHeightEstimate + gaps
  const maxHeight = Math.max(240, workArea.height - 32)
  const height = Math.min(maxHeight, Math.max(220, rawHeight))
  const x = workArea.x + workArea.width - width - 16
  const y = workArea.y + workArea.height - height - 16
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
}

/** Determine the fallback decision when the confirmation window closes unexpectedly (e.g. Alt+F4). */
export function resolveUnexpectedCloseAction(
  payload: Pick<KbCardPayload, 'duplicateOf' | 'relations' | 'privacy' | 'sensitiveWarning'> & {
    processing?: boolean
  }
): 'save' | 'cancel' {
  if (payload.processing) return 'cancel'
  if (payload.duplicateOf) return 'cancel'
  if (Array.isArray(payload.relations) && payload.relations.some((r) => r.relation === 'duplicate')) {
    return 'cancel'
  }
  // High-risk cards require an explicit decision. Closing the window must not
  // silently persist private/sensitive content or supersede older entries.
  if (payload.privacy === 'private') return 'cancel'
  if (Array.isArray(payload.sensitiveWarning) && payload.sensitiveWarning.length > 0) return 'cancel'
  if (
    Array.isArray(payload.relations) &&
    payload.relations.some((r) => r.relation === 'update' || r.relation === 'conflict')
  ) {
    return 'cancel'
  }
  return 'save'
}
