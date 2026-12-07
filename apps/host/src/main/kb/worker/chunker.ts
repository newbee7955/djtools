import { createHash } from 'node:crypto'
import { parseEntryMarkdown } from '../entry-writer.ts'

/** A single structural chunk derived from a knowledge base Markdown entry. */
export interface ChunkItem {
  ord: number
  heading: string
  text: string
  embedText: string
  textHash: string
  isSummary: boolean
}

/** Options for structural Markdown chunking of a KB entry. */
export interface ChunkMarkdownInput {
  markdown: string
  fallbackTitle?: string
  fallbackSpace?: string
  fallbackCategory?: string
  maxTokens?: number
  overlapTokens?: number
}

/** Estimate token count using CJK character weighting and non-CJK average subword length. */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let nonCjk = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1
    else nonCjk += 1
  }
  return Math.ceil(cjk * 1.1 + nonCjk / 3.5)
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

interface Section {
  heading: string
  lines: string[]
}

function isFenceLine(trimmed: string): boolean {
  return /^`{3,}/.test(trimmed)
}

function isSingleLineFence(trimmed: string): boolean {
  const m = trimmed.match(/^(`{3,})(.*)$/)
  if (!m) return false
  const fence = m[1]
  const rest = m[2].trimEnd()
  return rest.length >= fence.length && rest.endsWith(fence)
}

function truncateToMaxTokens(text: string, maxTokens: number): string {
  const trimmed = text.trim()
  if (!trimmed || maxTokens <= 0) return ''
  if (estimateTokens(trimmed) <= maxTokens) return trimmed
  let lo = 1
  let hi = trimmed.length
  let best = 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (estimateTokens(trimmed.slice(0, mid)) <= maxTokens) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return trimmed.slice(0, best).trimEnd()
}

function splitByHeadings(body: string): Section[] {
  const lines = body.split(/\r?\n/)
  const sections: Section[] = []
  let current: Section = { heading: '', lines: [] }
  let inFence = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (isFenceLine(trimmed)) {
      if (!inFence && isSingleLineFence(trimmed)) {
        current.lines.push(line)
        continue
      }
      inFence = !inFence
      current.lines.push(line)
      continue
    }
    if (!inFence) {
      const m = line.match(/^#{1,6}\s+(.+)$/)
      if (m) {
        if (current.lines.join('\n').trim()) sections.push(current)
        current = { heading: m[1].trim(), lines: [] }
        continue
      }
    }
    current.lines.push(line)
  }
  if (current.lines.join('\n').trim()) sections.push(current)
  return sections
}

interface Block {
  kind: 'code' | 'table' | 'paragraph'
  text: string
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(line)
}

function splitSectionBlocks(lines: string[]): Block[] {
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      i += 1
      continue
    }
    // Fenced code block
    if (isFenceLine(trimmed)) {
      if (isSingleLineFence(trimmed)) {
        blocks.push({ kind: 'code', text: line })
        i += 1
        continue
      }
      const buf = [line]
      i += 1
      while (i < lines.length) {
        buf.push(lines[i])
        if (isFenceLine(lines[i].trim())) {
          i += 1
          break
        }
        i += 1
      }
      blocks.push({ kind: 'code', text: buf.join('\n') })
      continue
    }
    // Markdown table (header + separator)
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const buf = [line, lines[i + 1]]
      i += 2
      while (i < lines.length && lines[i].trim().includes('|')) {
        buf.push(lines[i])
        i += 1
      }
      blocks.push({ kind: 'table', text: buf.join('\n') })
      continue
    }
    // Regular paragraph
    const buf = [line]
    i += 1
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^```/.test(lines[i].trim()) &&
      !(lines[i].trim().includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      buf.push(lines[i])
      i += 1
    }
    blocks.push({ kind: 'paragraph', text: buf.join('\n') })
  }
  return blocks
}

function splitTableByRows(tableText: string, maxTokens: number): string[] {
  const lines = tableText.split(/\r?\n/)
  if (lines.length <= 2) return [tableText]
  const header = `${lines[0]}\n${lines[1]}`
  const headerTokens = estimateTokens(header)
  const chunks: string[] = []
  let cur = [lines[0], lines[1]]
  let curTokens = headerTokens

  for (let i = 2; i < lines.length; i += 1) {
    const rowTokens = estimateTokens(lines[i])
    if (cur.length > 2 && curTokens + rowTokens > maxTokens) {
      chunks.push(cur.join('\n'))
      cur = [lines[0], lines[1], lines[i]]
      curTokens = headerTokens + rowTokens
    } else {
      cur.push(lines[i])
      curTokens += rowTokens
    }
  }
  if (cur.length > 2) chunks.push(cur.join('\n'))
  return chunks.length > 0 ? chunks : [tableText]
}

function splitOversizedParagraph(text: string, maxTokens: number, overlapTokens: number): string[] {
  if (estimateTokens(text) <= maxTokens) return [text]
  const sentences = text.split(/(?<=[。！？.!?\n])\s*/).filter(Boolean)
  const units = sentences.length > 1 ? sentences : [text]
  const out: string[] = []
  let buf = ''

  const flushByCharWindow = (longStr: string) => {
    const approxChars = Math.max(80, Math.floor(maxTokens * 1.6))
    const step = Math.max(40, approxChars - Math.floor(overlapTokens * 1.6))
    for (let start = 0; start < longStr.length; start += step) {
      out.push(longStr.slice(start, start + approxChars).trim())
      if (start + approxChars >= longStr.length) break
    }
  }

  for (const u of units) {
    if (estimateTokens(u) > maxTokens) {
      if (buf.trim()) {
        out.push(buf.trim())
        buf = ''
      }
      flushByCharWindow(u)
      continue
    }
    const candidate = buf ? `${buf}\n${u}` : u
    if (estimateTokens(candidate) > maxTokens && buf.trim()) {
      out.push(buf.trim())
      const overlapChars = Math.floor(overlapTokens * 1.6)
      const tail = overlapChars > 0 ? buf.slice(-overlapChars).trim() : ''
      buf = tail ? `${tail}\n${u}` : u
    } else {
      buf = candidate
    }
  }
  if (buf.trim()) out.push(buf.trim())
  return out
}

/** Split a Markdown KB entry into a summary chunk plus structure-preserving content chunks. */
export function chunkMarkdownEntry(input: ChunkMarkdownInput): ChunkItem[] {
  const maxTokens = input.maxTokens ?? 400
  const overlapTokens = input.overlapTokens ?? 50
  let frontMatter: Record<string, unknown> = {}
  let body = input.markdown
  try {
    const parsed = parseEntryMarkdown(input.markdown)
    frontMatter = parsed.frontMatter
    body = parsed.body
  } catch {
    body = input.markdown
  }

  const title = (typeof frontMatter.title === 'string' && frontMatter.title.trim()) || input.fallbackTitle || '未命名条目'
  const space = (typeof frontMatter.space === 'string' && frontMatter.space.trim()) || input.fallbackSpace || ''
  const category = (typeof frontMatter.category === 'string' && frontMatter.category.trim()) || input.fallbackCategory || ''
  const tags = Array.isArray(frontMatter.tags) ? frontMatter.tags.filter((t): t is string => typeof t === 'string') : []

  const headerParts = [title, space, category].filter(Boolean)
  const makeContextPrefix = (heading: string) => [...headerParts, heading].filter(Boolean).join(' / ')

  const sections = splitByHeadings(body)
  const chunks: ChunkItem[] = []
  let ord = 0

  // 1. Dedicated summary chunk (title + tags + blockquote summary + key points / solution highlights)
  const summaryLines: string[] = [`标题：${title}`]
  if (tags.length > 0) summaryLines.push(`标签：${tags.join(', ')}`)
  const quoteMatch = body.match(/^>\s*\*\*摘要\*\*[：:]\s*(.+)$/m)
  if (quoteMatch) summaryLines.push(`摘要：${quoteMatch[1].trim()}`)
  for (const sec of sections) {
    if (['要点', '解决方案', '结论或感想', '适用场景', '内容'].includes(sec.heading)) {
      const snippet = sec.lines.join('\n').trim().slice(0, 300)
      if (snippet && snippet !== '无') summaryLines.push(`${sec.heading}：${snippet}`)
    }
  }
  const summaryText = truncateToMaxTokens(summaryLines.join('\n').trim(), maxTokens)
  if (summaryText) {
    const embedText = `${makeContextPrefix('摘要')}\n${summaryText}`
    chunks.push({
      ord: ord++,
      heading: '摘要',
      text: summaryText,
      embedText,
      textHash: sha256(embedText),
      isSummary: true
    })
  }

  // 2. Structural content chunks
  for (const sec of sections) {
    const blocks = splitSectionBlocks(sec.lines)
    const prefix = makeContextPrefix(sec.heading)
    const prefixTokens = estimateTokens(prefix) + 4
    const budget = Math.max(80, maxTokens - prefixTokens)

    let currentTexts: string[] = []
    let currentTokens = 0

    const flush = () => {
      const text = currentTexts.join('\n\n').trim()
      if (!text) return
      const embedText = `${prefix}\n${text}`
      chunks.push({
        ord: ord++,
        heading: sec.heading,
        text,
        embedText,
        textHash: sha256(embedText),
        isSummary: false
      })
      currentTexts = []
      currentTokens = 0
    }

    for (const block of blocks) {
      if (block.kind === 'table') {
        const tableParts = splitTableByRows(block.text, budget)
        for (const tp of tableParts) {
          const tTokens = estimateTokens(tp)
          if (currentTexts.length > 0 && currentTokens + tTokens > budget) flush()
          currentTexts.push(tp)
          currentTokens += tTokens
          if (tableParts.length > 1) flush()
        }
        continue
      }
      if (block.kind === 'code') {
        const cTokens = estimateTokens(block.text)
        if (currentTexts.length > 0 && currentTokens + cTokens > budget) flush()
        currentTexts.push(block.text)
        currentTokens += cTokens
        if (cTokens >= budget) flush()
        continue
      }
      const paraParts = splitOversizedParagraph(block.text, budget, overlapTokens)
      for (const pp of paraParts) {
        const pTokens = estimateTokens(pp)
        if (currentTexts.length > 0 && currentTokens + pTokens > budget) {
          const prevText = currentTexts[currentTexts.length - 1]
          flush()
          const overlapChars = Math.floor(overlapTokens * 1.6)
          if (overlapChars > 0 && prevText.length > 0 && paraParts.length === 1) {
            const tail = prevText.slice(-overlapChars).trim()
            if (tail && estimateTokens(tail) + pTokens <= budget) {
              currentTexts.push(tail)
              currentTokens += estimateTokens(tail)
            }
          }
        }
        currentTexts.push(pp)
        currentTokens += pTokens
      }
    }
    flush()
  }

  return chunks
}
