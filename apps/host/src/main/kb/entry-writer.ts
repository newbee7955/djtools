import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import * as yaml from 'js-yaml'
import { workspaceChild } from '../services/workspace-path.ts'
import type {
  KbAiMeta,
  KbEntryType,
  KbFrontMatter,
  KbPrivacy,
  KbSourceMeta
} from '../../shared/kb.ts'

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/** Sanitize a single path segment by stripping illegal characters, traversal markers, and Windows reserved names. */
export function sanitizePathSegment(raw: string, maxLen = 80): string {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, maxLen)
    .replace(/[.\s-]+$/g, '')
  if (!cleaned || cleaned === '.' || cleaned === '..' || WINDOWS_RESERVED_RE.test(cleaned)) {
    return ''
  }
  return cleaned
}

/** Sanitize a category path into at most 3 slash-separated safe segments. */
export function sanitizeCategoryPath(raw: string): string {
  if (!raw || typeof raw !== 'string') return ''
  const parts = raw
    .split(/[\\/]+/)
    .map((seg) => sanitizePathSegment(seg, 40))
    .filter(Boolean)
    .slice(0, 3)
  return parts.join('/')
}

function sanitizeExtension(rawName: string): string {
  const rawExt = path.extname(rawName).slice(0, 16)
  const cleaned = rawExt
    .replace(/[\u0000-\u001f\\/:*?"<>|]+/g, '')
    .replace(/[\s.]+$/g, '')
  return cleaned === '.' ? '' : cleaned
}

function formatListField(value: string | string[] | undefined, fallback = '无'): string {
  if (Array.isArray(value)) {
    const items = value.map((v) => String(v).trim()).filter(Boolean)
    return items.length > 0 ? items.map((v) => `- ${v}`).join('\n') : `- ${fallback}`
  }
  const text = typeof value === 'string' ? value.trim() : ''
  return text || fallback
}

function formatTextField(value: string | string[] | undefined, fallback = '无'): string {
  if (Array.isArray(value)) return value.join('\n').trim() || fallback
  const text = typeof value === 'string' ? value.trim() : ''
  return text || fallback
}

/** Render a knowledge base entry with YAML front-matter and type-specific Markdown sections. */
export function renderEntryMarkdown(
  frontMatter: KbFrontMatter,
  body: {
    summary?: string
    fields?: Record<string, string | string[]>
    rawContent: string
    imageRelPath?: string
  }
): string {
  const cleanFm: Record<string, unknown> = { ...frontMatter }
  if (cleanFm.attachment === undefined) delete cleanFm.attachment
  const yamlBlock = yaml.dump(cleanFm, { lineWidth: 120, noRefs: true }).trimEnd()
  const fields = body.fields ?? {}
  const sections: string[] = []

  if (body.summary?.trim()) {
    sections.push(`> **摘要**：${body.summary.trim()}`)
  }

  switch (frontMatter.type) {
    case 'problem':
      sections.push(`## 现象\n${formatTextField(fields.phenomenon)}`)
      sections.push(`## 环境\n${formatTextField(fields.environment)}`)
      sections.push(`## 原因\n${formatTextField(fields.cause)}`)
      sections.push(`## 解决方案\n${formatTextField(fields.solution)}`)
      sections.push(`## 参考\n${formatListField(fields.references)}`)
      break
    case 'knowledge':
      sections.push(`## 要点\n${formatListField(fields.keyPoints)}`)
      sections.push(`## 详细内容\n${formatTextField(fields.details)}`)
      break
    case 'reference':
      sections.push(`## 适用场景\n${formatTextField(fields.useCase)}`)
      break
    case 'journal':
      sections.push(`## 日期\n${formatTextField(fields.date, frontMatter.capturedAt.slice(0, 10))}`)
      sections.push(`## 事项\n${formatListField(fields.items)}`)
      sections.push(`## 结论或感想\n${formatTextField(fields.reflection)}`)
      sections.push(`## 待跟进\n${formatListField(fields.followUps)}`)
      break
    case 'idea':
      sections.push(`## 内容\n${formatTextField(fields.content)}`)
      sections.push(`## 下一步\n${formatListField(fields.nextSteps)}`)
      break
  }

  const rawParts: string[] = []
  if (body.imageRelPath) {
    const formattedPath = /[\s()]/.test(body.imageRelPath) ? `<${body.imageRelPath}>` : body.imageRelPath
    rawParts.push(`![${frontMatter.title}](${formattedPath})`)
  }
  if (body.rawContent.trim()) {
    rawParts.push(body.rawContent.trim())
  }
  sections.push(`## 原文\n${rawParts.join('\n\n') || '（无正文）'}`)

  return `---\n${yamlBlock}\n---\n\n${sections.join('\n\n')}\n`
}

/** Parse YAML front-matter and Markdown body from an entry file. */
export function parseEntryMarkdown(markdown: string): { frontMatter: Record<string, unknown>; body: string } {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return { frontMatter: {}, body: markdown }
  const loaded = yaml.load(match[1])
  const frontMatter = loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? (loaded as Record<string, unknown>) : {}
  return { frontMatter, body: match[2] }
}

async function atomicWriteFile(absPath: string, data: Buffer | string): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true })
  const tempPath = `${absPath}.${randomUUID()}.tmp`
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
    await handle.close()
    await rename(tempPath, absPath)
  } finally {
    await handle.close().catch(() => {})
    await unlink(tempPath).catch(() => {})
  }
}

/** Input payload for writing a knowledge base entry and optional attachment atomically. */
export interface WriteKbEntryParams {
  title: string
  space: string
  category: string
  type: KbEntryType
  tags: string[]
  privacy: KbPrivacy
  source: KbSourceMeta
  attachmentBytes?: Buffer
  attachmentName?: string
  isImageAttachment?: boolean
  maxAttachmentBytes: number
  summary?: string
  fields?: Record<string, string | string[]>
  rawContent: string
  ai: KbAiMeta
  capturedAt?: string
}

/** Metadata returned after persisting a knowledge base entry and its optional attachment. */
export interface WriteKbEntryResult {
  relativePath: string
  absPath: string
  attachmentRelPath?: string
  contentHash: string
  frontMatter: KbFrontMatter
}

/** Persist a knowledge base entry and copy qualifying attachments atomically inside rootDir. */
export async function writeKbEntryAtomic(rootDir: string, params: WriteKbEntryParams): Promise<WriteKbEntryResult> {
  const capturedAt = params.capturedAt ?? new Date().toISOString()
  const datePrefix = capturedAt.slice(0, 10)
  const safeSpace = sanitizePathSegment(params.space, 40) || '收件箱'
  const safeCategory = sanitizeCategoryPath(params.category)
  const safeTitle = sanitizePathSegment(params.title, 80) || '未命名条目'

  const dirRel = safeCategory ? `${safeSpace}/${safeCategory}` : safeSpace
  const targetDirAbs = workspaceChild(rootDir, dirRel, false)
  await mkdir(targetDirAbs, { recursive: true })

  let candidateRel = `${dirRel}/${datePrefix}-${safeTitle}.md`
  let suffix = 2
  while (existsSync(workspaceChild(rootDir, candidateRel, false))) {
    candidateRel = `${dirRel}/${datePrefix}-${safeTitle}-${suffix}.md`
    suffix += 1
  }
  const entryAbsPath = workspaceChild(rootDir, candidateRel, false)

  // Copy attachment into assets/<YYYY>/<MM>/<sha8>-<safeName> when within threshold (or always for screenshots)
  let attachmentRelPath: string | undefined
  let attachmentFromEntry: string | undefined
  const shouldCopyAttachment =
    params.attachmentBytes &&
    params.attachmentName &&
    (params.source.type === 'screenshot' || params.attachmentBytes.byteLength <= params.maxAttachmentBytes)

  if (shouldCopyAttachment && params.attachmentBytes && params.attachmentName) {
    const ext = sanitizeExtension(params.attachmentName)
    const rawExt = path.extname(params.attachmentName)
    const base = sanitizePathSegment(path.basename(params.attachmentName, rawExt), 60) || 'file'
    const sha8 = params.source.sha256.slice(0, 8)
    const year = datePrefix.slice(0, 4)
    const month = datePrefix.slice(5, 7)
    attachmentRelPath = `assets/${year}/${month}/${sha8}-${base}${ext}`
    const attachmentAbsPath = workspaceChild(rootDir, attachmentRelPath, false)
    if (!existsSync(attachmentAbsPath)) {
      await atomicWriteFile(attachmentAbsPath, params.attachmentBytes)
    }
    attachmentFromEntry = path.posix.relative(path.posix.dirname(candidateRel), attachmentRelPath)
  }

  const contentHash = createHash('sha256')
    .update(params.rawContent || '')
    .update('\0')
    .update(params.source.sha256)
    .digest('hex')

  const frontMatter: KbFrontMatter = {
    title: params.title.trim() || safeTitle,
    space: safeSpace,
    category: safeCategory,
    type: params.type,
    tags: params.tags.slice(0, 5),
    privacy: params.privacy,
    status: 'active',
    supersedes: [],
    supersededBy: null,
    related: [],
    source: params.source,
    ...(attachmentFromEntry ? { attachment: attachmentFromEntry } : {}),
    capturedAt,
    updatedAt: capturedAt,
    ai: params.ai,
    contentHash
  }

  const markdown = renderEntryMarkdown(frontMatter, {
    summary: params.summary,
    fields: params.fields,
    rawContent: params.rawContent,
    imageRelPath: params.isImageAttachment ? attachmentFromEntry : undefined
  })
  await atomicWriteFile(entryAbsPath, markdown)

  return {
    relativePath: candidateRel,
    absPath: entryAbsPath,
    attachmentRelPath,
    contentHash,
    frontMatter
  }
}

/** Scan existing spaces (up to 3 category levels) to collect category counts and top tags for classification context. */
export async function scanKbContext(
  rootDir: string,
  spaces: string[]
): Promise<{
  categoryTree: Record<string, { path: string; count: number }[]>
  topTags: string[]
}> {
  const categoryTree: Record<string, { path: string; count: number }[]> = {}
  const tagCounts = new Map<string, number>()

  for (const space of spaces) {
    const counts = new Map<string, number>()
    const spaceDir = workspaceChild(rootDir, space, false)

    const walk = async (absDir: string, relCat: string, depth: number): Promise<void> => {
      let entries
      try {
        entries = await readdir(absDir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue
        const full = path.join(absDir, ent.name)
        if (ent.isDirectory() && depth < 3) {
          const nextCat = relCat ? `${relCat}/${ent.name}` : ent.name
          if (!counts.has(nextCat)) counts.set(nextCat, 0)
          await walk(full, nextCat, depth + 1)
        } else if (ent.isFile() && ent.name.endsWith('.md')) {
          if (relCat) counts.set(relCat, (counts.get(relCat) ?? 0) + 1)
          try {
            const st = await stat(full)
            if (st.size <= 512 * 1024) {
              const text = await readFile(full, 'utf8')
              const { frontMatter } = parseEntryMarkdown(text)
              if (Array.isArray(frontMatter.tags)) {
                for (const t of frontMatter.tags) {
                  const tag = String(t).trim()
                  if (tag) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
                }
              }
            }
          } catch {
            // Skip unreadable entry
          }
        }
      }
    }

    await walk(spaceDir, '', 0)
    categoryTree[space] = [...counts.entries()]
      .map(([p, count]) => ({ path: p, count }))
      .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
  }

  const topTags = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 100)
    .map(([tag]) => tag)

  return { categoryTree, topTags }
}
