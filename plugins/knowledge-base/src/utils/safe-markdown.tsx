import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { KbChatCitation } from '@doujiao/plugin-sdk'

export interface SafeMarkdownProps {
  content: string
  citations?: KbChatCitation[]
  onCitationClick?: (citation: KbChatCitation) => void
  className?: string
}

/**
 * Strictly allow only http:// and https:// external URLs.
 * Rejects javascript:, data:, file:, vbscript:, custom schemes, and malformed URLs.
 */
export function isSafeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href
    }
    return null
  } catch {
    return null
  }
}

interface InlineContext {
  citationMap: Map<number, KbChatCitation>
  onCitationClick?: (citation: KbChatCitation) => void
  onExternalLinkClick: (url: string) => void
}

// Ordered inline token regex:
// 1) inline code: `...`
// 2) markdown link: [label](url)
// 3) citation token: [12]
// 4) bold: **...** or __...__
// 5) italic: *...*
const INLINE_TOKEN_RE =
  /`([^`\n]+)`|\[((?:[^\[\]\n]|\[[^\[\]\n]*\])+)\]\(([^)\s]+)\)|\[(\d+)\]|(?:\*\*((?:[^*\n]|\*(?!\*))+)\*\*|__([^_\n]+)__)|\*([^*\n]+)\*/g

function renderInline(
  text: string,
  ctx: InlineContext,
  keyPrefix: string,
  depth = 0,
  inLink = false
): React.ReactNode[] {
  if (!text) return []
  if (depth > 4) return [text]

  const nodes: React.ReactNode[] = []
  let lastIndex = 0
  let tokenIdx = 0

  const tokenRe = new RegExp(INLINE_TOKEN_RE.source, 'g')
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }

    const fullMatch = match[0]
    if (!fullMatch) {
      tokenRe.lastIndex += 1
      continue
    }
    const key = `${keyPrefix}-i-${tokenIdx++}`

    if (match[1] !== undefined) {
      // Inline code — never parse nested markdown
      nodes.push(
        <code key={key} className="kb-md-inline-code">
          {match[1]}
        </code>
      )
    } else if (match[2] !== undefined && match[3] !== undefined) {
      // Markdown link [label](url)
      const label = match[2]
      const rawUrl = match[3]
      const safeUrl = !inLink ? isSafeExternalUrl(rawUrl) : null
      if (safeUrl) {
        nodes.push(
          <button
            key={key}
            type="button"
            className="kb-md-link"
            title={`外部链接（点击前将二次确认）：${safeUrl}`}
            onClick={() => ctx.onExternalLinkClick(safeUrl)}
          >
            {renderInline(label, ctx, `${key}-lbl`, depth + 1, true)}
            <span className="kb-md-link-arrow" aria-hidden="true">
              ↗
            </span>
          </button>
        )
      } else {
        // Nested link inside link or disallowed protocol — render literally as safe plain text
        nodes.push(fullMatch)
      }
    } else if (match[4] !== undefined) {
      // [n] citation pill — render as plain text when inside a link button to avoid nested <button>
      const num = Number.parseInt(match[4], 10)
      const citation = !inLink ? ctx.citationMap.get(num) : undefined
      if (citation) {
        const tooltip = `[${num}] ${citation.title}${citation.heading ? ` · ${citation.heading}` : ''}`
        nodes.push(
          <button
            key={key}
            type="button"
            className="kb-citation-pill"
            title={tooltip}
            onClick={() => ctx.onCitationClick?.(citation)}
          >
            [{num}]
          </button>
        )
      } else {
        nodes.push(fullMatch)
      }
    } else if (match[5] !== undefined || match[6] !== undefined) {
      const inner = match[5] ?? match[6] ?? ''
      nodes.push(<strong key={key}>{renderInline(inner, ctx, `${key}-b`, depth + 1, inLink)}</strong>)
    } else if (match[7] !== undefined) {
      nodes.push(<em key={key}>{renderInline(match[7], ctx, `${key}-em`, depth + 1, inLink)}</em>)
    } else {
      nodes.push(fullMatch)
    }

    lastIndex = match.index + fullMatch.length
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }

  return nodes
}

const HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*$/
const FENCE_OPEN_RE = /^\s{0,3}```([\w.+-]*)\s*$/
const FENCE_CLOSE_RE = /^\s{0,3}```\s*$/
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/
const UL_ITEM_RE = /^\s*[-*+]\s+(.+)$/
const OL_ITEM_RE = /^\s*\d+\.\s+(.+)$/

function isBlockStart(line: string): boolean {
  return (
    FENCE_OPEN_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    BLOCKQUOTE_RE.test(line) ||
    UL_ITEM_RE.test(line) ||
    OL_ITEM_RE.test(line)
  )
}

function renderBlocks(
  markdown: string,
  ctx: InlineContext,
  keyPrefix = 'b',
  depth = 0
): React.ReactNode[] {
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')

  if (depth > 6) {
    const remainingLines = lines.filter((l) => l.trim().length > 0)
    if (remainingLines.length === 0) return []
    return [
      <p key={`${keyPrefix}-p-depth`} className="kb-md-p">
        {remainingLines.map((pl, idx) => (
          <React.Fragment key={`${keyPrefix}-pl-${idx}`}>
            {idx > 0 && <br />}
            {renderInline(pl, ctx, `${keyPrefix}-pl-${idx}`)}
          </React.Fragment>
        ))}
      </p>
    ]
  }

  const elements: React.ReactNode[] = []

  let i = 0
  let blockIdx = 0

  while (i < lines.length) {
    const line = lines[i]

    // Skip blank lines
    if (!line.trim()) {
      i += 1
      continue
    }

    const key = `${keyPrefix}-${blockIdx++}`

    // 1. Fenced code block
    const fenceOpen = FENCE_OPEN_RE.exec(line)
    if (fenceOpen) {
      const lang = fenceOpen[1] || ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !FENCE_CLOSE_RE.test(lines[i])) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length && FENCE_CLOSE_RE.test(lines[i])) {
        i += 1
      }
      elements.push(
        <div key={key} className="kb-md-code-block">
          {lang && <div className="kb-md-code-lang">{lang}</div>}
          <pre>
            <code>{codeLines.join('\n')}</code>
          </pre>
        </div>
      )
      continue
    }

    // 2. Heading (# .. ####)
    const headingMatch = HEADING_RE.exec(line)
    if (headingMatch) {
      const level = headingMatch[1].length
      const content = renderInline(headingMatch[2], ctx, key)
      if (level === 1) {
        elements.push(
          <h1 key={key} className="kb-md-h1">
            {content}
          </h1>
        )
      } else if (level === 2) {
        elements.push(
          <h2 key={key} className="kb-md-h2">
            {content}
          </h2>
        )
      } else if (level === 3) {
        elements.push(
          <h3 key={key} className="kb-md-h3">
            {content}
          </h3>
        )
      } else {
        elements.push(
          <h4 key={key} className="kb-md-h4">
            {content}
          </h4>
        )
      }
      i += 1
      continue
    }

    // 3. Horizontal rule
    if (HR_RE.test(line)) {
      elements.push(<hr key={key} className="kb-md-hr" />)
      i += 1
      continue
    }

    // 4. Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const qm = BLOCKQUOTE_RE.exec(lines[i])
        if (!qm) break
        quoteLines.push(qm[1])
        i += 1
      }
      elements.push(
        <blockquote key={key} className="kb-md-blockquote">
          {renderBlocks(quoteLines.join('\n'), ctx, `${key}-q`, depth + 1)}
        </blockquote>
      )
      continue
    }

    // 5. Unordered list
    if (UL_ITEM_RE.test(line)) {
      const items: string[] = []
      while (i < lines.length) {
        const um = UL_ITEM_RE.exec(lines[i])
        if (!um) break
        items.push(um[1])
        i += 1
      }
      elements.push(
        <ul key={key} className="kb-md-ul">
          {items.map((item, idx) => (
            <li key={`${key}-li-${idx}`}>{renderInline(item, ctx, `${key}-li-${idx}`)}</li>
          ))}
        </ul>
      )
      continue
    }

    // 6. Ordered list
    if (OL_ITEM_RE.test(line)) {
      const items: string[] = []
      while (i < lines.length) {
        const om = OL_ITEM_RE.exec(lines[i])
        if (!om) break
        items.push(om[1])
        i += 1
      }
      elements.push(
        <ol key={key} className="kb-md-ol">
          {items.map((item, idx) => (
            <li key={`${key}-li-${idx}`}>{renderInline(item, ctx, `${key}-li-${idx}`)}</li>
          ))}
        </ol>
      )
      continue
    }

    // 7. Paragraph (collect until blank line or next block construct)
    const paraLines: string[] = [line]
    i += 1
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      paraLines.push(lines[i])
      i += 1
    }
    elements.push(
      <p key={key} className="kb-md-p">
        {paraLines.map((pl, idx) => (
          <React.Fragment key={`${key}-pl-${idx}`}>
            {idx > 0 && <br />}
            {renderInline(pl, ctx, `${key}-pl-${idx}`)}
          </React.Fragment>
        ))}
      </p>
    )
  }

  return elements
}

export function SafeMarkdown({ content, citations, onCitationClick, className }: SafeMarkdownProps) {
  const [pendingUrl, setPendingUrl] = useState<string | null>(null)
  const onCitationClickRef = useRef(onCitationClick)

  useEffect(() => {
    onCitationClickRef.current = onCitationClick
  }, [onCitationClick])

  const citationMap = useMemo(() => {
    const map = new Map<number, KbChatCitation>()
    if (citations) {
      for (const c of citations) {
        map.set(c.index, c)
      }
    }
    return map
  }, [citations])

  useEffect(() => {
    if (!pendingUrl) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPendingUrl(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pendingUrl])

  const rendered = useMemo(() => {
    return renderBlocks(content, {
      citationMap,
      onCitationClick: (citation) => onCitationClickRef.current?.(citation),
      onExternalLinkClick: (url) => setPendingUrl(url)
    })
  }, [content, citationMap])

  const handleConfirmOpenUrl = () => {
    if (!pendingUrl) return
    const safeUrl = isSafeExternalUrl(pendingUrl)
    setPendingUrl(null)
    if (safeUrl) {
      window.open(safeUrl, '_blank', 'noopener,noreferrer')
    }
  }

  return (
    <>
      <div className={`kb-md ${className ?? ''}`}>{rendered}</div>

      {pendingUrl && (
        <div
          className="kb-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="确认打开外部链接"
          onClick={() => setPendingUrl(null)}
        >
          <div className="kb-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="mb-2 flex items-center gap-2 text-sm font-bold" style={{ color: 'var(--kb-text-heading)' }}>
              <span>🔗</span>
              <span>确认打开外部链接</span>
            </div>
            <p className="m-0 mb-2.5 text-xs leading-relaxed" style={{ color: 'var(--kb-text-muted)' }}>
              该链接来自 AI 回答或知识库内容。为防范恶意跳转，请确认目标地址安全后再打开：
            </p>
            <div className="kb-code-box mb-4 text-xs">{pendingUrl}</div>
            <div className="flex items-center justify-end gap-2">
              <button type="button" className="kb-btn kb-btn-sm" onClick={() => setPendingUrl(null)}>
                取消
              </button>
              <button type="button" className="kb-btn kb-btn-sm kb-btn-primary" onClick={handleConfirmOpenUrl}>
                确认打开
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
