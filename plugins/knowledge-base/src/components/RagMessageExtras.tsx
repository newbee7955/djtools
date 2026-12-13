import React, { useState } from 'react'
import type {
  KbChatCitation,
  KbChatConflictHint,
  KbChatTokenUsage,
  KbSupersedeResult
} from '@doujiao/plugin-sdk'
import { formatShortDate, formatTokenUsage } from '../utils/format'

interface RagMessageExtrasProps {
  citations?: KbChatCitation[]
  conflictHints?: KbChatConflictHint[]
  usage?: KbChatTokenUsage
  model?: string
  onOpenEntry: (relativePath: string, heading?: string) => Promise<void>
  onMarkSuperseded?: (oldPath: string, newPath: string) => Promise<KbSupersedeResult>
  onViewEvolution?: (relativePath: string) => void
}

export function RagMessageExtras({
  citations,
  conflictHints,
  usage,
  model,
  onOpenEntry,
  onMarkSuperseded,
  onViewEvolution
}: RagMessageExtrasProps) {
  const [markingKeys, setMarkingKeys] = useState<Set<string>>(new Set())
  const [markedKeys, setMarkedKeys] = useState<Set<string>>(new Set())
  const [markError, setMarkError] = useState<string | null>(null)

  const handleMarkSuperseded = async (hint: KbChatConflictHint) => {
    if (!onMarkSuperseded) return
    const key = `${hint.olderPath}::${hint.newerPath}`
    setMarkError(null)
    setMarkingKeys((prev) => new Set(prev).add(key))
    try {
      await onMarkSuperseded(hint.olderPath, hint.newerPath)
      setMarkedKeys((prev) => new Set(prev).add(key))
    } catch (err) {
      setMarkError(err instanceof Error ? err.message : String(err))
    } finally {
      setMarkingKeys((prev) => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }

  const hasCitations = Boolean(citations && citations.length > 0)
  const hasConflicts = Boolean(conflictHints && conflictHints.length > 0)
  const usageLabel = formatTokenUsage(usage, model)

  if (!hasCitations && !hasConflicts && !usageLabel) {
    return null
  }

  return (
    <div className="mt-3 flex flex-col gap-2.5 border-t pt-2.5" style={{ borderColor: 'var(--kb-border)' }}>
      {/* Citations */}
      {hasCitations && (
        <div>
          <div className="mb-1.5 text-[11px] font-semibold" style={{ color: 'var(--kb-text-subtle)' }}>
            引用来源（点击跳转定位）
          </div>
          <div className="flex flex-wrap gap-2">
            {citations!.map((cit) => {
              const scopeLabel = cit.category ? `${cit.space}/${cit.category}` : cit.space
              const dateLabel = cit.agentOccurredAt === undefined
                ? formatShortDate(cit.updatedAt || cit.capturedAt) : formatShortDate(cit.agentOccurredAt ?? undefined) || '证据时间未知'
              const statusLabel = cit.status === 'superseded' ? '已过时' : '有效'
              const isSuperseded = cit.status === 'superseded'
              return (
                <button
                  key={`${cit.index}-${cit.path}`}
                  type="button"
                  className="kb-citation-card"
                  onClick={() => void onOpenEntry(cit.path, cit.heading || undefined)}
                  title={`打开 ${cit.path}${cit.heading ? ` § ${cit.heading}` : ''}`}
                >
                  {cit.isImage && cit.imageDataUrl && (
                    <img
                      src={cit.imageDataUrl}
                      alt={cit.title}
                      className="kb-citation-thumb"
                    />
                  )}
                  <div className="min-w-0 text-left">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="kb-citation-num">[{cit.index}]</span>
                      <span className="truncate text-xs font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                        {cit.title}
                      </span>
                      <span className={`kb-badge !py-0 !text-[10px] ${isSuperseded ? 'kb-badge-warn' : 'kb-badge-ok'}`}>
                        {statusLabel}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                      {scopeLabel}
                      {dateLabel ? ` · ${dateLabel}` : ''}
                      {cit.heading ? ` · § ${cit.heading}` : ''}
                    </div>
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Conflict Hints */}
      {hasConflicts && (
        <div className="kb-conflict-box">
          <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--kb-amber)' }}>
            <span>⚠️</span>
            <span>检测到未关联的新旧知识冲突</span>
          </div>
          <div className="flex flex-col gap-2">
            {conflictHints!.map((hint) => {
              const key = `${hint.olderPath}::${hint.newerPath}`
              const isMarking = markingKeys.has(key)
              const isMarked = markedKeys.has(key)
              return (
                <div key={key} className="kb-conflict-item">
                  <div className="min-w-0 flex-1 text-xs leading-relaxed">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        className="font-semibold hover:underline"
                        style={{ color: 'var(--kb-text-heading)' }}
                        onClick={() => void onOpenEntry(hint.olderPath)}
                      >
                        旧：《{hint.olderTitle}》({formatShortDate(hint.olderDate) || '未知'})
                      </button>
                      <span style={{ color: 'var(--kb-text-subtle)' }}>→</span>
                      <button
                        type="button"
                        className="font-semibold hover:underline"
                        style={{ color: 'var(--kb-text-heading)' }}
                        onClick={() => void onOpenEntry(hint.newerPath)}
                      >
                        新：《{hint.newerTitle}》({formatShortDate(hint.newerDate) || '未知'})
                      </button>
                    </div>
                    {hint.reason && (
                      <div className="mt-1 text-[11px]" style={{ color: 'var(--kb-text-muted)' }}>
                        说明：{hint.reason}
                      </div>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {isMarked ? (
                      <span className="kb-badge kb-badge-ok">已标记过时</span>
                    ) : (
                      onMarkSuperseded && (
                        <button
                          type="button"
                          className="kb-btn kb-btn-sm kb-btn-warn"
                          disabled={isMarking}
                          onClick={() => void handleMarkSuperseded(hint)}
                        >
                          {isMarking ? '标记中…' : '把旧条目标记为已过时'}
                        </button>
                      )
                    )}
                    {onViewEvolution && (
                      <button
                        type="button"
                        className="kb-btn kb-btn-sm"
                        onClick={() => onViewEvolution(hint.newerPath)}
                      >
                        查看演变
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
          {markError && (
            <div className="mt-1.5 text-[11px]" style={{ color: 'var(--kb-red)' }}>
              标记过时失败：{markError}
            </div>
          )}
        </div>
      )}

      {/* Token usage footer */}
      {usageLabel && (
        <div className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
          {usageLabel}
        </div>
      )}
    </div>
  )
}
