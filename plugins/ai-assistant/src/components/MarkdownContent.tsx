import React, { useEffect, useMemo, useState } from 'react'

export interface MarkdownContentProps {
  content: string
  className?: string
}

/**
 * Strictly allow only http:// and https:// external URLs.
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
  onExternalLinkClick: (url: string) => void
}

// Ordered inline tokens:
// 1) inline code `...`
// 2) markdown link [label](url)
// 3) strikethrough ~~...~~
// 4) bold **...** or __...__
// 5) italic *...*
const INLINE_TOKEN_RE =
  /`([^`\n]+)`|\[((?:[^\[\]\n]|\[[^\[\]\n]*\])+)\]\(([^)\s]+)\)|~~((?:[^~\n]|~(?!~))+)~~|(?:\*\*((?:[^*\n]|\*(?!\*))+)\*\*|__([^_\n]+)__)|\*([^*\n]+)\*/g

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
      nodes.push(
        <code key={key} className="aa-md-inline-code">
          {match[1]}
        </code>
      )
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2]
      const rawUrl = match[3]
      const safeUrl = !inLink ? isSafeExternalUrl(rawUrl) : null
      if (safeUrl) {
        nodes.push(
          <button
            key={key}
            type="button"
            className="aa-md-link"
            title={`外部链接（点击前将二次确认）：${safeUrl}`}
            onClick={() => ctx.onExternalLinkClick(safeUrl)}
          >
            {renderInline(label, ctx, `${key}-lbl`, depth + 1, true)}
            <span className="aa-md-link-arrow" aria-hidden="true">
              ↗
            </span>
          </button>
        )
      } else {
        nodes.push(fullMatch)
      }
    } else if (match[4] !== undefined) {
      nodes.push(<del key={key}>{renderInline(match[4], ctx, `${key}-del`, depth + 1, inLink)}</del>)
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

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/
const FENCE_OPEN_RE = /^\s{0,3}```([\w.+-]*)\s*$/
const FENCE_CLOSE_RE = /^\s{0,3}```\s*$/
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/
const UL_ITEM_RE = /^(\s*)[-*+]\s+(.+)$/
const OL_ITEM_RE = /^(\s*)\d+\.\s+(.+)$/
const TASK_PREFIX_RE = /^\[( |x|X)\]\s+(.*)$/
const TABLE_SEP_CELL_RE = /^:?-{2,}:?$/

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1)
  }

  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (ch === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function parseTableSeparator(line: string): Array<'left' | 'center' | 'right'> | null {
  if (!line.includes('|') && !line.trim().startsWith('-')) return null
  const cells = splitTableRow(line)
  if (cells.length === 0) return null
  const aligns: Array<'left' | 'center' | 'right'> = []
  for (const raw of cells) {
    const cell = raw.trim()
    if (!TABLE_SEP_CELL_RE.test(cell)) return null
    if (cell.startsWith(':') && cell.endsWith(':')) aligns.push('center')
    else if (cell.endsWith(':')) aligns.push('right')
    else aligns.push('left')
  }
  return aligns
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false
  const header = lines[idx]
  const sep = lines[idx + 1]
  if (!header.includes('|')) return false
  const headerCells = splitTableRow(header)
  const sepAligns = parseTableSeparator(sep)
  if (!sepAligns) return false
  return headerCells.length >= 1 && headerCells.length === sepAligns.length
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx]
  return (
    FENCE_OPEN_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    BLOCKQUOTE_RE.test(line) ||
    UL_ITEM_RE.test(line) ||
    OL_ITEM_RE.test(line) ||
    isTableStart(lines, idx)
  )
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false)

  return (
    <div className="aa-md-code-block">
      <div className="aa-md-code-header">
        <span className="aa-md-code-lang">{lang || 'code'}</span>
        <button
          type="button"
          className="aa-md-copy-btn"
          onClick={() => {
            void navigator.clipboard?.writeText(code).catch(() => {})
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          }}
        >
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  )
}

function renderListItemBody(raw: string, ctx: InlineContext, key: string): React.ReactNode {
  const task = TASK_PREFIX_RE.exec(raw)
  if (task) {
    const checked = task[1].toLowerCase() === 'x'
    return (
      <span className="aa-md-task-item">
        <input type="checkbox" checked={checked} readOnly tabIndex={-1} aria-hidden="true" />
        <span>{renderInline(task[2], ctx, key)}</span>
      </span>
    )
  }
  return renderInline(raw, ctx, key)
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
      <p key={`${keyPrefix}-p-depth`} className="aa-md-p">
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
      elements.push(<CodeBlock key={key} lang={lang} code={codeLines.join('\n')} />)
      continue
    }

    // 2. GFM Table
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i])
      const aligns = parseTableSeparator(lines[i + 1])!
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !FENCE_OPEN_RE.test(lines[i])) {
        const rowCells = splitTableRow(lines[i])
        rows.push(rowCells)
        i += 1
      }
      elements.push(
        <div key={key} className="aa-md-table-wrap">
          <table className="aa-md-table">
            <thead>
              <tr>
                {headers.map((cell, ci) => (
                  <th key={`${key}-th-${ci}`} style={{ textAlign: aligns[ci] ?? 'left' }}>
                    {renderInline(cell, ctx, `${key}-th-${ci}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={`${key}-tr-${ri}`}>
                  {headers.map((_, ci) => (
                    <td key={`${key}-td-${ri}-${ci}`} style={{ textAlign: aligns[ci] ?? 'left' }}>
                      {renderInline(row[ci] ?? '', ctx, `${key}-td-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
      continue
    }

    // 3. Heading
    const headingMatch = HEADING_RE.exec(line)
    if (headingMatch) {
      const level = headingMatch[1].length
      const content = renderInline(headingMatch[2], ctx, key)
      const Tag = `h${Math.min(6, level)}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      elements.push(
        <Tag key={key} className={`aa-md-h${level}`}>
          {content}
        </Tag>
      )
      i += 1
      continue
    }

    // 4. Horizontal rule
    if (HR_RE.test(line)) {
      elements.push(<hr key={key} className="aa-md-hr" />)
      i += 1
      continue
    }

    // 5. Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const qm = BLOCKQUOTE_RE.exec(lines[i])
        if (!qm) break
        quoteLines.push(qm[1])
        i += 1
      }
      elements.push(
        <blockquote key={key} className="aa-md-blockquote">
          {renderBlocks(quoteLines.join('\n'), ctx, `${key}-q`, depth + 1)}
        </blockquote>
      )
      continue
    }

    // 6. Unordered list
    if (UL_ITEM_RE.test(line)) {
      const items: Array<{ indent: number; text: string }> = []
      while (i < lines.length) {
        const um = UL_ITEM_RE.exec(lines[i])
        if (!um) break
        items.push({ indent: um[1].length, text: um[2] })
        i += 1
      }
      const baseIndent = items[0]?.indent ?? 0
      elements.push(
        <ul key={key} className="aa-md-ul">
          {items.map((item, idx) => (
            <li
              key={`${key}-li-${idx}`}
              style={item.indent > baseIndent + 1 ? { marginLeft: '16px' } : undefined}
            >
              {renderListItemBody(item.text, ctx, `${key}-li-${idx}`)}
            </li>
          ))}
        </ul>
      )
      continue
    }

    // 7. Ordered list
    if (OL_ITEM_RE.test(line)) {
      const items: Array<{ indent: number; text: string }> = []
      while (i < lines.length) {
        const om = OL_ITEM_RE.exec(lines[i])
        if (!om) break
        items.push({ indent: om[1].length, text: om[2] })
        i += 1
      }
      const baseIndent = items[0]?.indent ?? 0
      elements.push(
        <ol key={key} className="aa-md-ol">
          {items.map((item, idx) => (
            <li
              key={`${key}-li-${idx}`}
              style={item.indent > baseIndent + 1 ? { marginLeft: '16px' } : undefined}
            >
              {renderListItemBody(item.text, ctx, `${key}-li-${idx}`)}
            </li>
          ))}
        </ol>
      )
      continue
    }

    // 8. Paragraph
    const paraLines: string[] = [line]
    i += 1
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      paraLines.push(lines[i])
      i += 1
    }
    elements.push(
      <p key={key} className="aa-md-p">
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

export function MarkdownContent({ content, className }: MarkdownContentProps) {
  const [pendingUrl, setPendingUrl] = useState<string | null>(null)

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
      onExternalLinkClick: (url) => setPendingUrl(url)
    })
  }, [content])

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
      <div className={`aa-md ${className ?? ''}`}>{rendered}</div>

      {pendingUrl && (
        <div
          className="aa-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="确认打开外部链接"
          onClick={() => setPendingUrl(null)}
        >
          <div className="aa-modal aa-modal-sm" onClick={(e) => e.stopPropagation()}>
            <div className="mb-2 flex items-center gap-2 text-sm font-bold aa-text-heading">
              <span>🔗</span>
              <span>确认打开外部链接</span>
            </div>
            <p className="m-0 mb-3 text-xs leading-relaxed aa-text-muted">
              该链接来自助手输出内容，请确认目标地址安全后再打开：
            </p>
            <div className="aa-code-box mb-4 text-xs">{pendingUrl}</div>
            <div className="flex items-center justify-end gap-2">
              <button type="button" className="aa-btn aa-btn-sm" onClick={() => setPendingUrl(null)}>
                取消
              </button>
              <button type="button" className="aa-btn aa-btn-sm aa-btn-primary" onClick={handleConfirmOpenUrl}>
                确认打开
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
