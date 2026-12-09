/**
 * Jira wiki markup -> Markdown converter (Server/DC format is fixed).
 * Also provides a basic ADF (Atlassian Document Format) fallback for newer DC instances.
 */

export interface JiraWikiContext {
  baseUrl?: string
  imageUrlFor?: (filename: string) => string | undefined
}

const PH_START = String.fromCharCode(1)
const PH_END = String.fromCharCode(2)

function stashAll(text: string, stash: string[], regex: RegExp, build: (m: RegExpExecArray) => string): string {
  return text.replace(regex, (...args) => {
    const match = args as unknown as RegExpExecArray
    stash.push(build(match))
    return `${PH_START}${stash.length - 1}${PH_END}`
  })
}

function formatInline(text: string, ctx: JiraWikiContext): string {
  const stash: string[] = []
  let out = text

  // 1. Inline code spans {{code}}
  out = stashAll(out, stash, /\{\{([^}]+)\}\}/g, (m) => `\`${m[1]}\``)

  // 2. Images !file.png|params!
  out = stashAll(out, stash, /!([^!\s|]+)(?:\|[^!]*)?!/g, (m) => {
    const name = m[1]
    const target = ctx.imageUrlFor?.(name) ?? name
    return `![${name}](${target})`
  })

  // 3. Explicit links [text|url]
  out = stashAll(out, stash, /\[([^\]|]+)\|([^\]]+)\]/g, (m) => `[${m[1].trim()}](${m[2].trim()})`)

  // 4. Bare URL links [https://...]
  out = stashAll(
    out,
    stash,
    /\[((?:https?:\/\/|mailto:)[^\]]+)\]/g,
    (m) => `[${m[1]}](${m[1]})`
  )

  // 5. Escaped punctuation \*
  out = stashAll(out, stash, /\\([\\`*_{}[\]()#+\-.!|>])/g, (m) => m[1])

  // 6. Bold *text*
  out = out.replace(/(^|[^\w*])\*([^*\n]+?)\*(?![\w*])/g, '$1**$2**')

  // 7. Strikethrough -text- (boundary-guarded so dates like 2026-12-01 survive)
  out = out.replace(/(^|[\s(])-([^\s-][^-\n]*?)-(?=[\s).,;:!?]|$)/g, (whole, pre: string, inner: string) => {
    if (!inner.trim() || inner !== inner.trim()) return whole
    return `${pre}~~${inner}~~`
  })

  // 8. Underline +text+
  out = out.replace(/(^|[\s(])\+([^\s+][^+\n]*?)\+(?=[\s).,;:!?]|$)/g, (whole, pre: string, inner: string) => {
    if (!inner.trim() || inner !== inner.trim()) return whole
    return `${pre}<u>${inner}</u>`
  })

  // 9. Italic _text_ (word-boundary guarded so snake_case survives)
  out = out.replace(/(^|\W)_([^_\n]+?)_(?=\W|$)/g, '$1*$2*')

  // 10. Strip leftover inline macros such as {color:red} / {color}
  out = out.replace(/\{[a-zA-Z][\w-]*(?::[^}]*)\}/g, '').replace(/\{[a-zA-Z][\w-]*\}/g, '')

  // 11. Bare issue keys -> links when a base URL is configured
  if (ctx.baseUrl) {
    const base = ctx.baseUrl.replace(/\/+$/, '')
    out = out.replace(/\b([A-Z][A-Z0-9]+-\d+)\b/g, `[$1](${base}/browse/$1)`)
  }

  // 12. Restore stashed fragments (twice: link text may itself contain a code placeholder)
  for (let pass = 0; pass < 2; pass += 1) {
    out = out.replace(new RegExp(`${PH_START}(\\d+)${PH_END}`, 'g'), (_w, idx: string) => stash[Number(idx)] ?? '')
  }
  return out
}

function quoteLines(text: string, label?: string): string {
  return text
    .split('\n')
    .map((line, idx) => {
      if (idx === 0 && label) return `> **${label}**：${line}`
      return line ? `> ${line}` : '>'
    })
    .join('\n')
}

function renderTableRows(rows: string[][]): string {
  if (rows.length === 0) return ''
  const cols = Math.max(...rows.map((r) => r.length), 1)
  const normalized = rows.map((r) => [...r, ...Array(Math.max(0, cols - r.length)).fill('')])
  const [header, ...rest] = normalized
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`
  return [line(header), line(Array(cols).fill('---')), ...rest.map(line)].join('\n')
}

const CODE_OPEN_RE = /^\{(code|noformat)(?::([^\s}]*))?\}\s*$/
const QUOTE_OPEN_RE = /^\{quote\}\s*$/
const PANEL_OPEN_RE = /^\{panel(?::|;|\s)?(.*)\}\s*$/
const GENERIC_MACRO_LINE_RE = /^\{([a-zA-Z][\w-]*)(?::[^}]*)?\}\s*$/
const HEADING_RE = /^h([1-6])\.\s+(.*)$/
const LIST_RE = /^([*#]+)\s+(.*)$/
const BQ_RE = /^bq\.\s+(.*)$/

export function jiraWikiToMarkdown(wiki: string, ctx: JiraWikiContext = {}): string {
  const source = String(wiki ?? '').replace(/\r\n?/g, '\n')
  if (!source.trim()) return ''
  const lines = source.split('\n')
  const blocks: string[] = []
  let para: string[] = []
  const flushPara = () => {
    if (para.length) {
      blocks.push(formatInline(para.join(' '), ctx))
      para = []
    }
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]

    const codeOpen = line.match(CODE_OPEN_RE)
    if (codeOpen) {
      flushPara()
      const lang = codeOpen[1] === 'code' ? (codeOpen[2] ?? '').trim() : ''
      const body: string[] = []
      i += 1
      while (i < lines.length && !new RegExp(`^\\{${codeOpen[1]}\\}`).test(lines[i])) {
        body.push(lines[i])
        i += 1
      }
      i += 1 // skip closing marker (or EOF)
      blocks.push(`\`\`\`${lang}\n${body.join('\n')}\n\`\`\``)
      continue
    }

    if (QUOTE_OPEN_RE.test(line)) {
      flushPara()
      const body: string[] = []
      i += 1
      while (i < lines.length && !QUOTE_OPEN_RE.test(lines[i])) {
        body.push(lines[i])
        i += 1
      }
      i += 1
      const text = body.map((l) => formatInline(l, ctx)).join('\n')
      if (text.trim()) blocks.push(quoteLines(text))
      continue
    }

    const panelOpen = line.match(PANEL_OPEN_RE)
    if (panelOpen) {
      flushPara()
      const titleMatch = panelOpen[1]?.match(/title\s*=\s*([^;}\s]+(?:\s[^;}]*)?)/)
      const label = titleMatch ? titleMatch[1].trim() : '面板'
      const body: string[] = []
      i += 1
      while (i < lines.length && !/^\{panel\}\s*$/.test(lines[i])) {
        body.push(lines[i])
        i += 1
      }
      i += 1
      const text = body.map((l) => formatInline(l, ctx)).join('\n')
      if (text.trim()) blocks.push(quoteLines(text, label))
      continue
    }

    if (!line.trim()) {
      flushPara()
      i += 1
      continue
    }

    const heading = line.match(HEADING_RE)
    if (heading) {
      flushPara()
      blocks.push(`${'#'.repeat(Number(heading[1]))} ${formatInline(heading[2].trim(), ctx)}`)
      i += 1
      continue
    }

    if (/^----+$/.test(line.trim()) || /^-{3,}$/.test(line.trim())) {
      flushPara()
      blocks.push('---')
      i += 1
      continue
    }

    if (BQ_RE.test(line)) {
      flushPara()
      const body: string[] = []
      while (i < lines.length && BQ_RE.test(lines[i])) {
        body.push(formatInline(lines[i].replace(BQ_RE, '$1'), ctx))
        i += 1
      }
      blocks.push(quoteLines(body.join('\n')))
      continue
    }

    if (line.trimStart().startsWith('|')) {
      flushPara()
      const rows: string[][] = []
      while (i < lines.length && lines[i].trimStart().startsWith('|')) {
        const raw = lines[i].trim()
        const isHeader = raw.startsWith('||')
        const cells = raw
          .split(isHeader ? '||' : '|')
          .filter((c, idx, arr) => !(idx === 0 && c === '') && !(idx === arr.length - 1 && c === ''))
          .map((c) => formatInline(c.trim(), ctx).replace(/\|/g, '\\|'))
        rows.push(cells)
        i += 1
      }
      const rendered = renderTableRows(rows)
      if (rendered) blocks.push(rendered)
      continue
    }

    if (LIST_RE.test(line)) {
      flushPara()
      interface Item { depth: number; ordered: boolean; text: string }
      const items: Item[] = []
      while (i < lines.length) {
        const current = lines[i]
        const lm = current.match(LIST_RE)
        if (lm) {
          items.push({
            depth: lm[1].length - 1,
            ordered: lm[1][0] === '#',
            text: lm[2].trim()
          })
          i += 1
          continue
        }
        if (
          current.trim() &&
          items.length > 0 &&
          !HEADING_RE.test(current) &&
          !BQ_RE.test(current) &&
          !CODE_OPEN_RE.test(current) &&
          !QUOTE_OPEN_RE.test(current) &&
          !PANEL_OPEN_RE.test(current) &&
          !GENERIC_MACRO_LINE_RE.test(current.trim()) &&
          !/^----+$/.test(current.trim()) &&
          !current.trimStart().startsWith('|')
        ) {
          items[items.length - 1].text += ` ${current.trim()}`
          i += 1
          continue
        }
        break
      }
      const counters = new Map<string, number>()
      const rendered = items.map((item) => {
        const key = `${item.depth}:${item.ordered}`
        if (item.ordered) {
          const next = (counters.get(key) ?? 0) + 1
          counters.set(key, next)
          // Reset deeper counters when returning to a shallower level is handled by
          // keying on depth; siblings at same depth keep counting.
          return `${'  '.repeat(item.depth)}${next}. ${formatInline(item.text, ctx)}`
        }
        return `${'  '.repeat(item.depth)}- ${formatInline(item.text, ctx)}`
      })
      blocks.push(rendered.join('\n'))
      continue
    }

    // Generic single-macro marker lines (open/close of unknown macros): skip the
    // marker itself so inner content flows as normal text.
    if (GENERIC_MACRO_LINE_RE.test(line.trim())) {
      i += 1
      continue
    }

    para.push(line.trim())
    i += 1
  }
  flushPara()
  return blocks.filter((b) => b.trim()).join('\n\n')
}

// ---------------------------------------------------------------------------
// ADF (Atlassian Document Format) basic fallback
// ---------------------------------------------------------------------------

type AdfNode = {
  type?: string
  text?: string
  attrs?: Record<string, any>
  marks?: Array<{ type?: string; attrs?: Record<string, any> }>
  content?: AdfNode[]
}

function adfText(node: AdfNode): string {
  if (node.type !== 'text') return ''
  let text = node.text ?? ''
  const marks = node.marks ?? []
  const has = (t: string) => marks.some((m) => m.type === t)
  if (has('code')) return `\`${text}\``
  if (has('strong')) text = `**${text}**`
  if (has('em')) text = `*${text}*`
  if (has('strike')) text = `~~${text}~~`
  if (has('underline')) text = `<u>${text}</u>`
  const link = marks.find((m) => m.type === 'link')
  const href = link?.attrs?.href
  if (typeof href === 'string' && href) text = `[${text}](${href})`
  return text
}

function adfInline(node: AdfNode): string {
  if (node.type === 'text') return adfText(node)
  if (node.type === 'hardBreak') return '\n'
  if (node.type === 'mention') return `@${String(node.attrs?.text ?? node.attrs?.id ?? '')}`
  if (node.type === 'emoji') return String(node.attrs?.shortName ?? node.attrs?.text ?? '')
  if (node.type === 'inlineCard' || node.type === 'blockCard') {
    const url = node.attrs?.url
    return typeof url === 'string' && url ? `[${url}](${url})` : ''
  }
  return (node.content ?? []).map(adfInline).join('')
}

function adfBlock(node: AdfNode): string {
  const children = node.content ?? []
  switch (node.type) {
    case 'paragraph':
      return children.map(adfInline).join('')
    case 'heading': {
      const level = typeof node.attrs?.level === 'number' ? Math.min(6, Math.max(1, node.attrs.level)) : 2
      return `${'#'.repeat(level)} ${children.map(adfInline).join('')}`
    }
    case 'bulletList':
      return children.map((item) => `- ${adfBlock(item)}`).join('\n')
    case 'orderedList':
      return children.map((item, idx) => `${idx + 1}. ${adfBlock(item)}`).join('\n')
    case 'listItem':
      return children.map((c) => (c.type === 'paragraph' ? adfInline(c) : adfBlock(c))).join('\n')
    case 'codeBlock': {
      const lang = typeof node.attrs?.language === 'string' ? node.attrs.language : ''
      const text = children.map((c) => c.text ?? '').join('')
      return `\`\`\`${lang}\n${text}\n\`\`\``
    }
    case 'blockquote': {
      const inner = children.map(adfBlock).filter(Boolean).join('\n\n')
      return quoteLines(inner)
    }
    case 'rule':
      return '---'
    case 'table': {
      const rows = children.map((row) =>
        (row.content ?? []).map((cell) => adfInlineOrBlock(cell).replace(/\n/g, ' ').replace(/\|/g, '\\|'))
      )
      return renderTableRows(rows)
    }
    default:
      return children.map((c) => (c.type === 'text' || c.type === 'hardBreak' ? adfInline(c) : adfBlock(c))).filter(Boolean).join('\n\n')
  }
}

function adfInlineOrBlock(node: AdfNode): string {
  if (node.type === 'paragraph' || node.type === 'text' || node.type === 'hardBreak') return adfInline(node)
  return adfBlock(node)
}

export function adfToMarkdown(doc: unknown): string {
  if (doc === null || doc === undefined) return ''
  if (typeof doc === 'string') return doc
  if (typeof doc !== 'object') return ''
  const root = doc as AdfNode
  const blocks = (root.content ?? []).map(adfBlock).filter((b) => b && b.trim())
  return blocks.join('\n\n')
}

/** Convert a Jira description/comment value (wiki string or ADF object) to Markdown. */
export function jiraBodyToMarkdown(body: unknown, ctx: JiraWikiContext = {}): string {
  if (body === null || body === undefined) return ''
  if (typeof body === 'string') return jiraWikiToMarkdown(body, ctx)
  if (typeof body === 'object') return adfToMarkdown(body)
  return String(body)
}
