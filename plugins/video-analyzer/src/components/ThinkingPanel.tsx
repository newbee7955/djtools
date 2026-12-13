import React, { useEffect, useRef, useState } from 'react'

export interface ThinkingPanelProps {
  reasoning: string
  isThinking: boolean
  elapsedMs?: number
  className?: string
}

function formatSeconds(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  const sec = Math.max(1, Math.round(ms / 1000))
  return `${sec}s`
}

export default function ThinkingPanel({
  reasoning,
  isThinking,
  elapsedMs,
  className = ''
}: ThinkingPanelProps): JSX.Element | null {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  const scrollRef = useRef<HTMLPreElement | null>(null)
  const stickToBottomRef = useRef(true)

  useEffect(() => {
    if (isThinking) {
      setManualOpen(null)
      stickToBottomRef.current = true
    }
  }, [isThinking])

  const isOpen = manualOpen !== null ? manualOpen : isThinking

  useEffect(() => {
    if (!isOpen || !isThinking || !stickToBottomRef.current) return
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [reasoning, isOpen, isThinking])

  if (!reasoning && !isThinking) return null

  const secLabel = formatSeconds(elapsedMs)
  const charCount = reasoning.length
  const statusText = isThinking
    ? ['深度思考中…', secLabel, charCount > 0 ? `${charCount.toLocaleString()} 字` : '']
        .filter(Boolean)
        .join(' · ')
    : `已深度思考（${[secLabel, `${charCount.toLocaleString()} 字`].filter(Boolean).join(' · ')}）`

  return (
    <div className={`rounded-lg border border-indigo-500/25 bg-slate-900/70 overflow-hidden ${className}`}>
      <button
        type="button"
        onClick={() => setManualOpen(!isOpen)}
        className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-[11px] text-indigo-200/90 hover:bg-indigo-500/10 transition-colors"
      >
        <span className="flex items-center gap-2 min-w-0">
          {isThinking ? (
            <span className="inline-block w-2 h-2 rounded-full bg-indigo-400 animate-pulse shrink-0" />
          ) : (
            <span className="inline-block w-1.5 h-1.5 rounded-full bg-indigo-400/70 shrink-0" />
          )}
          <span className="truncate">{statusText}</span>
        </span>
        <span className="text-[10px] text-slate-400 shrink-0">{isOpen ? '收起' : '展开'}</span>
      </button>
      {isOpen && (
        <pre
          ref={scrollRef}
          onScroll={() => {
            const el = scrollRef.current
            if (!el) return
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36
          }}
          className="px-3 py-2 border-t border-indigo-500/15 text-[11px] leading-relaxed text-slate-300/90 font-mono whitespace-pre-wrap max-h-56 overflow-auto select-text"
        >
          {reasoning || '模型正在整理思路…'}
        </pre>
      )}
    </div>
  )
}
