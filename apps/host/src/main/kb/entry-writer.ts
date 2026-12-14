import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import * as yaml from 'js-yaml'
import { workspaceChild } from '../services/workspace-path.ts'
import {
  DEFAULT_KB_ENTRY_TYPES,
  KB_ENTRY_TYPE_ID_RE,
  KB_SOURCE_TYPES,
  isKbAgentKind,
  type KbAiMeta,
  type KbAiStatus,
  type KbConnectorProvider,
  type KbEntryStatus,
  type KbEntryType,
  type KbEntryTypeConfig,
  type KbFrontMatter,
  type KbPrivacy,
  type KbSourceMeta,
  type KbSourceType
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

function cleanRemoteRef(remote: KbSourceMeta['remote']): KbSourceMeta['remote'] {
  if (!remote) return undefined
  const connectorId = String(remote.connectorId ?? '').trim()
  const externalId = String(remote.externalId ?? '').trim()
  if (!connectorId || !externalId) return undefined
  if (remote.provider !== 'confluence' && remote.provider !== 'jira') return undefined
  const cleaned: NonNullable<KbSourceMeta['remote']> = {
    connectorId: connectorId.slice(0, 128),
    provider: remote.provider,
    externalId: externalId.slice(0, 128)
  }
  const optional = ['externalKey', 'version', 'updatedAt', 'url', 'rawSha256', 'deletedAt', 'detachedAt'] as const
  for (const key of optional) {
    const value = remote[key]
    if (typeof value === 'string' && value.trim()) cleaned[key] = value.trim().slice(0, 2048)
  }
  return cleaned
}

export function cleanAgentSource(raw: unknown): KbSourceMeta['agent'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const a = raw as Record<string, unknown>
  const id = (v: unknown): v is string => typeof v === 'string' && /^[\w.-]{1,160}$/.test(v)
  const time = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v))
  if (!isKbAgentKind(a.kind) || !id(a.key) || !Number.isSafeInteger(a.revision) || Number(a.revision) < 1 ||
      !id(a.claimId) || (a.claimKind !== 'decision' && a.claimKind !== 'fact' && a.claimKind !== 'proposal' && a.claimKind !== 'experience') || !time(a.reviewedAt) ||
      !Array.isArray(a.evidenceIds) || !a.evidenceIds.length || a.evidenceIds.length > 500 || !a.evidenceIds.every(id)) return
  const out: NonNullable<KbSourceMeta['agent']> = {
    kind: a.kind, key: a.key, revision: Number(a.revision), claimId: a.claimId,
    claimKind: a.claimKind, reviewedAt: a.reviewedAt, evidenceIds: [...a.evidenceIds]
  }
  if (a.reviewMode === 'model' || a.reviewMode === 'manual') out.reviewMode = a.reviewMode
  if (a.implementation === 'implemented' || a.implementation === 'planned' || a.implementation === 'unknown') {
    out.implementation = a.implementation
  } else if (a.claimKind === 'proposal') {
    out.implementation = 'unknown'
  }
  for (const field of ['startedAt', 'lastActivityAt', 'occurredAt'] as const) {
    const value = a[field]
    if (time(value)) out[field] = value
  }
  return out
}

function cleanSourceMeta(source: KbSourceMeta): KbSourceMeta {
  const cleaned: KbSourceMeta = {
    type: source.type,
    sha256: source.sha256
  }
  if (source.name !== undefined) cleaned.name = source.name
  if (source.path !== undefined) cleaned.path = source.path
  if (source.size !== undefined) cleaned.size = source.size
  if (source.mtime !== undefined) cleaned.mtime = source.mtime
  if (source.mode !== undefined) cleaned.mode = source.mode
  const remote = cleanRemoteRef(source.remote)
  if (remote) cleaned.remote = remote
  const agent = source.type === 'agent' && cleanAgentSource(source.agent)
  if (agent) cleaned.agent = agent
  return cleaned
}

function cleanAiMeta(ai: KbAiMeta): KbAiMeta {
  const cleaned: KbAiMeta = {
    status: ai.status
  }
  if (ai.model !== undefined) cleaned.model = ai.model
  if (ai.reason !== undefined) cleaned.reason = ai.reason
  return cleaned
}

function cleanFrontMatterForYaml(frontMatter: KbFrontMatter): KbFrontMatter {
  const cleaned: KbFrontMatter = {
    title: frontMatter.title,
    space: frontMatter.space,
    category: frontMatter.category,
    type: frontMatter.type,
    tags: Array.isArray(frontMatter.tags) ? frontMatter.tags : [],
    privacy: frontMatter.privacy,
    status: frontMatter.status,
    supersedes: Array.isArray(frontMatter.supersedes) ? frontMatter.supersedes : [],
    supersededBy: frontMatter.supersededBy ?? null,
    related: Array.isArray(frontMatter.related) ? frontMatter.related : [],
    source: cleanSourceMeta(frontMatter.source),
    ...(frontMatter.attachment !== undefined ? { attachment: frontMatter.attachment } : {}),
    capturedAt: frontMatter.capturedAt,
    updatedAt: frontMatter.updatedAt,
    ai: cleanAiMeta(frontMatter.ai),
    contentHash: frontMatter.contentHash
  }
  return cleaned
}

/** Serialize typed YAML front-matter and Markdown body back to an entry string. */
export function serializeEntryMarkdown(frontMatter: KbFrontMatter, body: string): string {
  const cleaned = cleanFrontMatterForYaml(frontMatter)
  const yamlBlock = yaml.dump(cleaned, { lineWidth: 120, noRefs: true }).trimEnd()
  const normalizedBody = body.replace(/^\r?\n+/, '')
  if (!normalizedBody) {
    return `---\n${yamlBlock}\n---\n`
  }
  const trailing = normalizedBody.endsWith('\n') ? '' : '\n'
  return `---\n${yamlBlock}\n---\n\n${normalizedBody}${trailing}`
}

/** Normalize a raw YAML front-matter dictionary into a typed `KbFrontMatter`. */
export function normalizeParsedFrontMatter(raw: Record<string, unknown>): KbFrontMatter {
  const toStrArray = (val: unknown): string[] =>
    Array.isArray(val) ? val.map((item) => String(item).trim()).filter(Boolean) : []

  const rawSource =
    raw.source && typeof raw.source === 'object' && !Array.isArray(raw.source)
      ? (raw.source as Record<string, unknown>)
      : {}
  const sourceType: KbSourceType = KB_SOURCE_TYPES.find((type) => type === rawSource.type) ?? 'file'
  const source: KbSourceMeta = {
    type: sourceType,
    sha256: typeof rawSource.sha256 === 'string' ? rawSource.sha256 : ''
  }
  if (typeof rawSource.name === 'string') source.name = rawSource.name
  const agent = sourceType === 'agent' && cleanAgentSource(rawSource.agent)
  if (agent) source.agent = agent
  if (typeof rawSource.path === 'string') source.path = rawSource.path
  if (typeof rawSource.size === 'number' && Number.isFinite(rawSource.size)) source.size = rawSource.size
  if (typeof rawSource.mtime === 'number' && Number.isFinite(rawSource.mtime)) source.mtime = Math.round(rawSource.mtime)
  if (rawSource.mode === 'link' || rawSource.mode === 'copy') source.mode = rawSource.mode

  const rawRemote =
    rawSource.remote && typeof rawSource.remote === 'object' && !Array.isArray(rawSource.remote)
      ? (rawSource.remote as Record<string, unknown>)
      : null
  if (rawRemote) {
    const connectorId = typeof rawRemote.connectorId === 'string' ? rawRemote.connectorId.trim() : ''
    const externalIdRaw = rawRemote.externalId
    const externalId =
      typeof externalIdRaw === 'string' || typeof externalIdRaw === 'number' ? String(externalIdRaw).trim() : ''
    const providerRaw = rawRemote.provider
    const provider: KbConnectorProvider | undefined =
      providerRaw === 'confluence' || providerRaw === 'jira'
        ? providerRaw
        : sourceType === 'confluence' || sourceType === 'jira'
          ? sourceType
          : undefined
    if (connectorId && externalId && provider) {
      const remote: NonNullable<KbSourceMeta['remote']> = {
        connectorId: connectorId.slice(0, 128),
        provider,
        externalId: externalId.slice(0, 128)
      }
      const optional = ['externalKey', 'version', 'updatedAt', 'url', 'rawSha256', 'deletedAt', 'detachedAt'] as const
      for (const key of optional) {
        const value = rawRemote[key]
        if (typeof value === 'string' && value.trim()) remote[key] = value.trim().slice(0, 2048)
      }
      source.remote = remote
    }
  }

  const rawAi =
    raw.ai && typeof raw.ai === 'object' && !Array.isArray(raw.ai)
      ? (raw.ai as Record<string, unknown>)
      : {}
  const aiStatus: KbAiStatus =
    rawAi.status === 'done' || rawAi.status === 'pending' || rawAi.status === 'skipped' ? rawAi.status : 'skipped'
  const ai: KbAiMeta = { status: aiStatus }
  if (typeof rawAi.model === 'string') ai.model = rawAi.model
  if (typeof rawAi.reason === 'string') ai.reason = rawAi.reason

  const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : ''
  const type: KbEntryType = KB_ENTRY_TYPE_ID_RE.test(rawType) ? rawType : 'knowledge'
  const privacy: KbPrivacy = raw.privacy === 'private' ? 'private' : 'normal'
  const status: KbEntryStatus = raw.status === 'superseded' ? 'superseded' : 'active'
  const capturedAt = typeof raw.capturedAt === 'string' ? raw.capturedAt : ''
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : capturedAt

  return {
    title: typeof raw.title === 'string' ? raw.title : '',
    space: typeof raw.space === 'string' ? raw.space : '',
    category: typeof raw.category === 'string' ? raw.category : '',
    type,
    tags: toStrArray(raw.tags),
    privacy,
    status,
    supersedes: toStrArray(raw.supersedes),
    supersededBy: typeof raw.supersededBy === 'string' && raw.supersededBy ? raw.supersededBy : null,
    related: toStrArray(raw.related),
    source,
    ...(typeof raw.attachment === 'string' && raw.attachment ? { attachment: raw.attachment } : {}),
    capturedAt,
    updatedAt,
    ai,
    contentHash: typeof raw.contentHash === 'string' ? raw.contentHash : ''
  }
}

/** Render a knowledge base entry with YAML front-matter and type-specific Markdown sections. */
export function renderEntryMarkdown(
  frontMatter: KbFrontMatter,
  body: {
    summary?: string
    fields?: Record<string, string | string[]>
    rawContent: string
    imageRelPath?: string
  },
  entryTypes: KbEntryTypeConfig[] = DEFAULT_KB_ENTRY_TYPES
): string {
  const cleanFm = cleanFrontMatterForYaml(frontMatter)
  const yamlBlock = yaml.dump(cleanFm, { lineWidth: 120, noRefs: true }).trimEnd()
  const fields = body.fields ?? {}
  const sections: string[] = []

  if (body.summary?.trim()) {
    sections.push(`> **摘要**：${body.summary.trim()}`)
  }

  const effectiveTypes = entryTypes.length > 0 ? entryTypes : DEFAULT_KB_ENTRY_TYPES
  const typeDef =
    effectiveTypes.find((t) => t.id === frontMatter.type) ??
    DEFAULT_KB_ENTRY_TYPES.find((t) => t.id === frontMatter.type)

  if (typeDef) {
    for (const field of typeDef.fields) {
      if (field.kind === 'list') {
        sections.push(`## ${field.label}\n${formatListField(fields[field.key])}`)
      } else {
        const fallback = field.key === 'date' ? frontMatter.capturedAt.slice(0, 10) : '无'
        sections.push(`## ${field.label}\n${formatTextField(fields[field.key], fallback)}`)
      }
    }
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

/**
 * Replace the raw content section (`## 原始内容` or `## 原文`) in an entry Markdown string
 * while preserving YAML front-matter and all user-edited sections above it.
 * If neither heading exists, appends a clean `## 原始内容` section.
 */
export function replaceRawContentSection(
  markdown: string,
  nextRawContent: string,
  options?: { imageRelPath?: string; title?: string }
): string {
  const fmMatch = markdown.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)([\s\S]*)$/)
  const fmPrefix = fmMatch ? fmMatch[1] : ''
  const body = fmMatch ? fmMatch[2] : markdown

  let altTitle = options?.title?.trim() || ''
  if (!altTitle && options?.imageRelPath && fmMatch) {
    const { frontMatter } = parseEntryMarkdown(markdown)
    if (typeof frontMatter.title === 'string' && frontMatter.title.trim()) {
      altTitle = frontMatter.title.trim()
    }
  }
  if (!altTitle) altTitle = '图片'

  const rawParts: string[] = []
  if (options?.imageRelPath) {
    const formattedPath = /[\s()]/.test(options.imageRelPath) ? `<${options.imageRelPath}>` : options.imageRelPath
    rawParts.push(`![${altTitle}](${formattedPath})`)
  }
  if (nextRawContent.trim()) {
    rawParts.push(nextRawContent.trim())
  }
  const rawPayload = rawParts.join('\n\n') || '（无正文）'

  const sectionMatch = body.match(/(^|\r?\n)(## (?:原始内容|原文))[ \t]*(?:\r?\n|$)/)
  if (sectionMatch && sectionMatch.index !== undefined) {
    const heading = sectionMatch[2]
    const before = body.slice(0, sectionMatch.index + sectionMatch[1].length)
    return `${fmPrefix}${before}${heading}\n${rawPayload}\n`
  }

  const trimmedBody = body.replace(/\s+$/, '')
  if (!trimmedBody) {
    const sep = fmPrefix ? '\n' : ''
    return `${fmPrefix}${sep}## 原始内容\n${rawPayload}\n`
  }
  return `${fmPrefix}${trimmedBody}\n\n## 原始内容\n${rawPayload}\n`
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

/** Validate that a KB entry relative path resides inside rootDir and outside `.kb/` and `assets/`. */
export function validateEditableEntryPath(rootDir: string, relativePath: string): { normalizedRel: string; absPath: string } {
  const normalizedRel = String(relativePath ?? '').replace(/\\/g, '/').trim()
  if (!normalizedRel) {
    throw new Error('无效的工作区相对路径')
  }
  const absPath = workspaceChild(rootDir, normalizedRel, false)
  const parts = normalizedRel.split('/').filter(Boolean)
  if (
    parts.length === 0 ||
    parts.some((seg) => seg.startsWith('.')) ||
    /^assets$/i.test(parts[0])
  ) {
    throw new Error(`不允许修改受保护目录中的文件：${normalizedRel}`)
  }
  return { normalizedRel, absPath }
}

/** Atomically read, update YAML front-matter (and optionally body), and persist a KB entry. */
export async function updateEntryFrontMatterAtomic(
  rootDir: string,
  relativePath: string,
  updater: (fm: KbFrontMatter, body: string) => { frontMatter: KbFrontMatter; body?: string }
): Promise<KbFrontMatter> {
  const { absPath } = validateEditableEntryPath(rootDir, relativePath)
  const rawMarkdown = await readFile(absPath, 'utf8')
  const { frontMatter: rawFm, body } = parseEntryMarkdown(rawMarkdown)
  const currentFm = normalizeParsedFrontMatter(rawFm)
  const updated = updater(currentFm, body)
  const cleanedFm = cleanFrontMatterForYaml(updated.frontMatter)
  const nextBody = updated.body !== undefined ? updated.body : body
  const nextMarkdown = serializeEntryMarkdown(cleanedFm, nextBody)
  await atomicWriteFile(absPath, nextMarkdown)
  return cleanedFm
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
  entryTypes?: KbEntryTypeConfig[]
  restoreAgentPublication?: boolean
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
  let restored: KbFrontMatter | undefined
  // Session revisions can be retried after a crash between the file write and the review DB commit.
  if (params.source.type === 'agent') {
    const agent = cleanAgentSource(params.source.agent)
    if (!agent || !/^[a-f0-9]{64}$/.test(params.source.sha256)) throw Error('会话证据无效')
    candidateRel = `${dirRel}/${params.source.sha256}.md`
    const existing = workspaceChild(rootDir, candidateRel, false)
    if (existsSync(existing)) {
      const fm = normalizeParsedFrontMatter(parseEntryMarkdown(await readFile(existing, 'utf8')).frontMatter)
      if (fm.source.agent?.key !== agent.key || fm.source.agent.claimId !== agent.claimId || fm.source.sha256 !== params.source.sha256)
        throw Error('已有条目与审核结果不一致，请检查后重试')
      if (fm.status === 'active' && fm.privacy === params.privacy &&
          (fm.source.agent.reviewMode ?? 'manual') === (agent.reviewMode ?? 'manual')) {
        return { relativePath: candidateRel, absPath: existing, contentHash: fm.contentHash, frontMatter: fm }
      }
      if (!params.restoreAgentPublication || fm.status !== 'superseded' || fm.supersededBy ||
          fm.source.agent.reviewMode !== 'model' || agent.reviewMode !== 'manual') {
        throw Error('已有条目与审核结果不一致，请检查后重试')
      }
      restored = fm
    }
  }
  let suffix = 2
  while (!restored && existsSync(workspaceChild(rootDir, candidateRel, false))) {
    candidateRel = `${dirRel}/${datePrefix}-${safeTitle}-${suffix}.md`
    suffix += 1
  }
  const entryAbsPath = workspaceChild(rootDir, candidateRel, false)

  // Copy attachment into assets/<YYYY>/<MM>/<sha8>-<safeName> when within threshold (or always for screenshots / clipboard images)
  let attachmentRelPath: string | undefined
  let attachmentFromEntry: string | undefined
  const shouldCopyAttachment =
    params.attachmentBytes &&
    params.attachmentName &&
    (params.source.type === 'screenshot' ||
      (params.source.type === 'clipboard' && Boolean(params.isImageAttachment)) ||
      params.attachmentBytes.byteLength <= params.maxAttachmentBytes)

  if (shouldCopyAttachment && params.attachmentBytes && params.attachmentName) {
    const ext = sanitizeExtension(params.attachmentName)
    const rawExt = path.extname(params.attachmentName)
    const base = sanitizePathSegment(path.basename(params.attachmentName, rawExt), 60) || 'file'
    const shaPrefix = params.source.sha256.slice(0, 16)
    const year = datePrefix.slice(0, 4)
    const month = datePrefix.slice(5, 7)
    attachmentRelPath = `assets/${year}/${month}/${shaPrefix}-${base}${ext}`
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
    supersedes: restored?.supersedes ?? [],
    supersededBy: null,
    related: restored?.related ?? [],
    source: cleanSourceMeta(params.source),
    ...(attachmentFromEntry ? { attachment: attachmentFromEntry } : {}),
    capturedAt: restored?.capturedAt ?? capturedAt,
    updatedAt: capturedAt,
    ai: cleanAiMeta(params.ai),
    contentHash
  }

  const markdown = renderEntryMarkdown(
    frontMatter,
    {
      summary: params.summary,
      fields: params.fields,
      rawContent: params.rawContent,
      imageRelPath: params.isImageAttachment ? attachmentFromEntry : undefined
    },
    params.entryTypes
  )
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
