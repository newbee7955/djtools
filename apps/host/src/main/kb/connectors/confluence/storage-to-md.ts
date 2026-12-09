/**
 * Confluence storage format (XHTML) -> Markdown converter.
 * Pure string processing: no DOM, no script execution. Unknown macros degrade
 * to a visible placeholder instead of dropping content.
 */

interface El {
  tag: string
  attrs: Record<string, string>
  children: Array<El | string>
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'meta', 'link', 'input', 'col', 'wbr'])
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  middot: '·',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  times: '×',
  divide: '÷',
  plusmn: '±',
  laquo: '«',
  raquo: '»',
  bull: '•',
  dagger: '†',
  permil: '‰',
  prime: '′',
  Prime: '″',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢'
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = parseInt(body.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    if (body.startsWith('#')) {
      const code = parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    return NAMED_ENTITIES[body] ?? whole
  })
}

function parseAttrs(source: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([^\s=\/>"']+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'/>]+)))?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(source)) !== null) {
    const name = m[1].toLowerCase()
    const value = m[2] ?? m[3] ?? m[4] ?? ''
    attrs[name] = decodeEntities(value)
  }
  return attrs
}

function parseTree(xhtml: string): El {
  const root: El = { tag: '#root', attrs: {}, children: [] }
  const stack: El[] = [root]
  const top = () => stack[stack.length - 1]
  let i = 0
  const len = xhtml.length
  while (i < len) {
    const lt = xhtml.indexOf('<', i)
    if (lt === -1) {
      const tail = xhtml.slice(i)
      if (tail) top().children.push(decodeEntities(tail))
      break
    }
    if (lt > i) {
      top().children.push(decodeEntities(xhtml.slice(i, lt)))
    }
    if (xhtml.startsWith('<!--', lt)) {
      const end = xhtml.indexOf('-->', lt + 4)
      i = end === -1 ? len : end + 3
      continue
    }
    if (xhtml.startsWith('<![CDATA[', lt)) {
      const end = xhtml.indexOf(']]>', lt + 9)
      const text = end === -1 ? xhtml.slice(lt + 9) : xhtml.slice(lt + 9, end)
      top().children.push(text)
      i = end === -1 ? len : end + 3
      continue
    }
    // Find tag end respecting quotes
    let j = lt + 1
    let quote = ''
    while (j < len) {
      const ch = xhtml[j]
      if (quote) {
        if (ch === quote) quote = ''
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
      j += 1
    }
    if (j >= len) {
      top().children.push(decodeEntities(xhtml.slice(lt)))
      break
    }
    const rawTag = xhtml.slice(lt + 1, j)
    i = j + 1
    const trimmed = rawTag.trim()
    if (!trimmed || trimmed.startsWith('!') || trimmed.startsWith('?')) continue

    if (trimmed.startsWith('/')) {
      const name = trimmed.slice(1).trim().split(/\s+/)[0].toLowerCase()
      for (let k = stack.length - 1; k >= 1; k -= 1) {
        if (stack[k].tag === name) {
          stack.length = k
          break
        }
      }
      continue
    }

    const selfClosing = trimmed.endsWith('/')
    const body = selfClosing ? trimmed.slice(0, -1) : trimmed
    const nameMatch = body.match(/^([A-Za-z][\w:.-]*)/)
    if (!nameMatch) continue
    const tag = nameMatch[1].toLowerCase()
    const el: El = { tag, attrs: parseAttrs(body.slice(nameMatch[1].length)), children: [] }
    top().children.push(el)
    if (!selfClosing && !VOID_TAGS.has(tag)) stack.push(el)
  }
  return root
}

function textContent(node: El | string): string {
  if (typeof node === 'string') return node
  return node.children.map(textContent).join('')
}

function findFirst(node: El, predicate: (el: El) => boolean): El | undefined {
  for (const child of node.children) {
    if (typeof child === 'string') continue
    if (predicate(child)) return child
    const found = findFirst(child, predicate)
    if (found) return found
  }
  return undefined
}

function findAll(node: El, predicate: (el: El) => boolean, out: El[] = []): El[] {
  for (const child of node.children) {
    if (typeof child === 'string') continue
    if (predicate(child)) out.push(child)
    findAll(child, predicate, out)
  }
  return out
}

export interface StorageConvertContext {
  baseUrl?: string
  imageUrlFor?: (filename: string) => string | undefined
}

const BLOCK_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'table',
  'blockquote',
  'pre',
  'hr',
  'div',
  'section',
  'article',
  'main',
  'figure',
  'figcaption',
  'li',
  'ac:structured-macro',
  'ac:plain-text-body',
  'ac:rich-text-body'
])

function collapseInline(text: string): string {
  return text.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n')
}

function renderInlineChildren(el: El, ctx: StorageConvertContext, images: string[]): string {
  return el.children.map((child) => renderInline(child, ctx, images)).join('')
}

function renderInline(node: El | string, ctx: StorageConvertContext, images: string[]): string {
  if (typeof node === 'string') return node.replace(/\s+/g, ' ')
  const { tag, attrs } = node
  switch (tag) {
    case 'br':
      return '\n'
    case 'strong':
    case 'b': {
      const inner = collapseInline(renderInlineChildren(node, ctx, images)).trim()
      return inner ? `**${inner}**` : ''
    }
    case 'em':
    case 'i': {
      const inner = collapseInline(renderInlineChildren(node, ctx, images)).trim()
      return inner ? `*${inner}*` : ''
    }
    case 'code': {
      const inner = textContent(node).replace(/\s+/g, ' ')
      if (!inner.trim()) return ''
      return inner.includes('`') ? `\`\`${inner}\`\`` : `\`${inner}\``
    }
    case 'a': {
      const inner = collapseInline(renderInlineChildren(node, ctx, images)).trim() || textContent(node).trim()
      const href = attrs.href?.trim()
      if (!href) return inner
      return `[${inner || href}](${href})`
    }
    case 'img': {
      const src = attrs.src?.trim() ?? ''
      const alt = attrs.alt?.trim() || src
      return src ? `![${alt}](${src})` : alt
    }
    case 'ac:link':
      return renderAcLink(node, ctx, images)
    case 'ac:image':
      return renderAcImage(node, ctx, images)
    case 'ac:user': {
      const userEl = findFirst(node, (el) => el.tag === 'ri:user')
      const username = userEl?.attrs['ri:username']?.trim() || attrs['ac:userkey']?.trim() || ''
      return username ? `@${username}` : ''
    }
    case 'u':
    case 's':
    case 'strike':
    case 'sub':
    case 'sup':
    case 'span':
    case 'font':
    case 'ac:plain-text-link-body':
    case 'ac:link-body':
      return renderInlineChildren(node, ctx, images)
    default:
      if (tag.startsWith('ri:')) return ''
      return renderInlineChildren(node, ctx, images)
  }
}

function renderAcLink(el: El, ctx: StorageConvertContext, images: string[]): string {
  const urlEl = findFirst(el, (n) => n.tag === 'ri:url')
  const textEl = findFirst(el, (n) => n.tag === 'ac:plain-text-link-body' || n.tag === 'ac:link-body')
  const text = (textEl ? textContent(textEl) : '').trim()
  if (urlEl?.attrs['ri:url']?.trim()) {
    const href = urlEl.attrs['ri:url'].trim()
    return `[${text || href}](${href})`
  }
  const pageEl = findFirst(el, (n) => n.tag === 'ri:page')
  const title = pageEl?.attrs['ri:content-title']?.trim() || text || '链接'
  const label = text || title
  if (!pageEl || !ctx.baseUrl) return label
  const pageId = pageEl.attrs['ri:pageid']?.trim() || pageEl.attrs['ri:page-id']?.trim()
  const anchor = pageEl.attrs['ri:anchor']?.trim()
  const base = ctx.baseUrl.replace(/\/+$/, '')
  let href: string
  if (pageId) {
    href = `${base}/pages/viewpage.action?pageId=${encodeURIComponent(pageId)}`
  } else {
    const spaceKey = pageEl.attrs['ri:space-key']?.trim()
    if (spaceKey) {
      href = `${base}/display/${encodeURIComponent(spaceKey)}/${encodeURIComponent(title).replace(/%20/g, '+')}`
    } else {
      return label
    }
  }
  if (anchor) href += `#${encodeURIComponent(anchor)}`
  void images
  return `[${label}](${href})`
}

function findAttachmentFilename(el: El): string | undefined {
  const att = findFirst(el, (n) => n.tag === 'ri:attachment')
  return att?.attrs['ri:filename']?.trim() || undefined
}

function renderAcImage(el: El, ctx: StorageConvertContext, images: string[]): string {
  const urlEl = findFirst(el, (n) => n.tag === 'ri:url')
  const filename = findAttachmentFilename(el)
  const paramAlt = findFirst(el, (n) => n.tag === 'ac:parameter' && n.attrs['ac:name'] === 'alt')
  const alt = (paramAlt ? textContent(paramAlt).trim() : '') || filename || 'image'
  if (urlEl?.attrs['ri:url']?.trim()) {
    return `![${alt}](${urlEl.attrs['ri:url'].trim()})`
  }
  if (!filename) return `![${alt}]()`
  if (!images.includes(filename)) images.push(filename)
  const target = ctx.imageUrlFor?.(filename) ?? filename
  return `![${alt}](${target})`
}

function renderList(el: El, ctx: StorageConvertContext, images: string[], depth: number): string {
  const ordered = el.tag === 'ol'
  const items = el.children.filter((c): c is El => typeof c !== 'string' && c.tag === 'li')
  const lines: string[] = []
  const indent = '  '.repeat(depth)
  items.forEach((li, idx) => {
    const marker = ordered ? `${idx + 1}.` : '-'
    const textParts: string[] = []
    const nested: string[] = []
    for (const child of li.children) {
      if (typeof child !== 'string' && (child.tag === 'ul' || child.tag === 'ol')) {
        nested.push(renderList(child, ctx, images, depth + 1))
      } else if (typeof child !== 'string' && BLOCK_TAGS.has(child.tag)) {
        const rendered = renderBlocks(child, ctx, images)
        if (rendered.trim()) textParts.push(rendered.replace(/\n+/g, ' '))
      } else {
        textParts.push(renderInline(child, ctx, images))
      }
    }
    const firstLine = collapseInline(textParts.join(' ')).trim()
    lines.push(`${indent}${marker}${firstLine ? ` ${firstLine}` : ''}`)
    for (const block of nested) {
      if (block.trim()) lines.push(block)
    }
  })
  return lines.join('\n')
}

function renderTable(el: El, ctx: StorageConvertContext, images: string[]): string {
  const rows = findAll(el, (n) => n.tag === 'tr')
  if (rows.length === 0) return ''
  const grid: string[][] = rows.map((row) =>
    row.children
      .filter((c): c is El => typeof c !== 'string' && (c.tag === 'th' || c.tag === 'td'))
      .map((cell) =>
        collapseInline(renderInlineChildren(cell, ctx, images))
          .replace(/\n/g, ' ')
          .replace(/\|/g, '\\|')
          .trim()
      )
  )
  const cols = Math.max(...grid.map((r) => r.length), 1)
  const normalized = grid.map((r) => [...r, ...Array(Math.max(0, cols - r.length)).fill('')])
  const [header, ...rest] = normalized
  const separator = Array(cols).fill('---')
  const rowLine = (cells: string[]) => `| ${cells.join(' | ')} |`
  return [rowLine(header), rowLine(separator), ...rest.map(rowLine)].join('\n')
}

function quoteLines(text: string, label?: string): string {
  const bodyLines = text.split('\n')
  const prefixed = bodyLines.map((line, idx) => {
    if (idx === 0 && label) return `> **${label}**：${line}`
    return line ? `> ${line}` : '>'
  })
  return prefixed.join('\n')
}

function renderMacro(el: El, ctx: StorageConvertContext, images: string[]): string {
  const name = (el.attrs['ac:name'] ?? '').trim().toLowerCase()
  const params = new Map<string, string>()
  for (const child of el.children) {
    if (typeof child !== 'string' && child.tag === 'ac:parameter') {
      const key = (child.attrs['ac:name'] ?? '').trim()
      if (key) params.set(key, textContent(child).trim())
    }
  }
  const richBody = el.children.find((c): c is El => typeof c !== 'string' && c.tag === 'ac:rich-text-body')
  const plainBody = el.children.find((c): c is El => typeof c !== 'string' && c.tag === 'ac:plain-text-body')

  if (name === 'code') {
    const lang = (params.get('language') ?? '').trim()
    const code = plainBody ? textContent(plainBody).replace(/\n+$/, '') : richBody ? textContent(richBody) : ''
    return `\`\`\`${lang}\n${code}\n\`\`\``
  }

  const alertLabels: Record<string, string> = {
    info: '提示',
    note: '注意',
    warning: '警告',
    tip: '小贴士',
    panel: params.get('title') || '面板'
  }
  if (name in alertLabels) {
    const body = richBody ? renderBlocks(richBody, ctx, images) : plainBody ? textContent(plainBody).trim() : ''
    return quoteLines(body, alertLabels[name])
  }

  if (name === 'status') {
    const title = params.get('title') ?? params.get('colour') ?? '状态'
    return `**${title}**`
  }

  if (name === 'expand') {
    return richBody ? renderBlocks(richBody, ctx, images) : ''
  }

  if (name === 'toc' || name === 'children' || name === 'excerpt' || name === 'multiexcerpt') {
    return ''
  }

  // Unknown macro: never drop content silently.
  const inner = richBody
    ? renderBlocks(richBody, ctx, images)
    : plainBody
      ? textContent(plainBody).trim()
      : ''
  const placeholder = `⚠️ 不支持的宏：${name || '未知宏'}`
  return inner ? `${placeholder}\n\n${inner}` : placeholder
}

function renderBlocks(el: El, ctx: StorageConvertContext, images: string[]): string {
  const blocks: string[] = []
  let inlineBuffer = ''
  const flushInline = () => {
    const text = collapseInline(inlineBuffer).trim()
    if (text) blocks.push(text)
    inlineBuffer = ''
  }

  const walk = (node: El | string): void => {
    if (typeof node === 'string') {
      inlineBuffer += node.replace(/\s+/g, ' ')
      return
    }
    const { tag } = node
    if (tag === 'ac:structured-macro') {
      flushInline()
      const rendered = renderMacro(node, ctx, images)
      if (rendered.trim()) blocks.push(rendered)
      return
    }
    if (tag === 'ul' || tag === 'ol') {
      flushInline()
      const rendered = renderList(node, ctx, images, 0)
      if (rendered.trim()) blocks.push(rendered)
      return
    }
    if (tag === 'table') {
      flushInline()
      const rendered = renderTable(node, ctx, images)
      if (rendered.trim()) blocks.push(rendered)
      return
    }
    if (/^h[1-6]$/.test(tag)) {
      flushInline()
      const level = Number(tag[1])
      const text = collapseInline(renderInlineChildren(node, ctx, images)).trim()
      if (text) blocks.push(`${'#'.repeat(level)} ${text}`)
      return
    }
    if (tag === 'pre') {
      flushInline()
      blocks.push(`\`\`\`\n${textContent(node).replace(/\n+$/, '')}\n\`\`\``)
      return
    }
    if (tag === 'hr') {
      flushInline()
      blocks.push('---')
      return
    }
    if (tag === 'blockquote') {
      flushInline()
      const inner = renderBlocks(node, ctx, images)
      if (inner.trim()) blocks.push(quoteLines(inner))
      return
    }
    if (tag === 'p' || tag === 'li') {
      flushInline()
      const inner = renderBlocks(node, ctx, images)
      // Render block children (e.g. lists inside a paragraph wrapper) structurally;
      // fall back to inline text when there are no block children.
      const inlineText = collapseInline(renderInlineChildren(node, ctx, images)).trim()
      const combined = inner.trim() && inner.trim() !== inlineText ? inner : inlineText
      if (combined) blocks.push(combined)
      return
    }
    if (tag === 'div' || tag === 'section' || tag === 'article' || tag === 'main' || tag === '#root' || tag === 'ac:rich-text-body' || tag === 'ac:plain-text-body') {
      for (const child of node.children) walk(child)
      return
    }
    if (BLOCK_TAGS.has(tag)) {
      flushInline()
      const inner = renderBlocks(node, ctx, images)
      if (inner.trim()) blocks.push(inner)
      return
    }
    inlineBuffer += renderInline(node, ctx, images)
  }

  for (const child of el.children) walk(child)
  flushInline()
  return blocks.filter((b) => b.trim()).join('\n\n')
}

/** Collect attachment image filenames referenced by ac:image macros, in order, de-duplicated. */
export function extractStorageImages(storage: string): string[] {
  try {
    const root = parseTree(storage ?? '')
    const out: string[] = []
    for (const img of findAll(root, (el) => el.tag === 'ac:image')) {
      const filename = findAttachmentFilename(img)
      if (filename && !out.includes(filename)) out.push(filename)
    }
    return out
  } catch {
    return []
  }
}

function plainTextFallback(xhtml: string): string {
  return decodeEntities(xhtml.replace(/<[^>]*>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function confluenceStorageToMarkdown(
  storage: string,
  ctx: StorageConvertContext = {}
): { markdown: string; images: string[] } {
  const source = String(storage ?? '')
  if (!source.trim()) return { markdown: '', images: [] }
  try {
    const root = parseTree(source)
    const images: string[] = []
    const markdown = renderBlocks(root, ctx, images).trim()
    return { markdown: markdown || plainTextFallback(source), images }
  } catch {
    return { markdown: plainTextFallback(source), images: extractStorageImages(source) }
  }
}
