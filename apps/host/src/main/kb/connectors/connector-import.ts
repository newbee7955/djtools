import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import type {
  KbConnectorProvider,
  KbEntryTypeConfig,
  KbFrontMatter,
  KbPrivacy
} from '../../../shared/kb.ts'
import {
  normalizeParsedFrontMatter,
  parseEntryMarkdown,
  replaceRawContentSection,
  sanitizeCategoryPath,
  sanitizePathSegment,
  serializeEntryMarkdown,
  updateEntryFrontMatterAtomic,
  validateEditableEntryPath,
  writeKbEntryAtomic
} from '../entry-writer.ts'
import { detectSensitiveContent } from '../sensitive.ts'
import { workspaceChild } from '../../services/workspace-path.ts'

export const REMOTE_IMAGE_PLACEHOLDER_PREFIX = '__kbimg__:'

export function remoteImagePlaceholder(filename: string): string {
  return `${REMOTE_IMAGE_PLACEHOLDER_PREFIX}${encodeURIComponent(filename)}`
}

export interface RemoteEntryImage {
  filename: string
  bytes: Buffer
}

export interface RemoteEntryDraft {
  connectorId: string
  provider: KbConnectorProvider
  externalId: string
  externalKey?: string
  title: string
  space: string
  category: string
  entryType: string
  privacy: KbPrivacy
  tags: string[]
  summary?: string
  useCase?: string
  /** Converted Markdown for the raw section; may contain `__kbimg__:` placeholders. */
  rawMarkdown: string
  sourceSha256: string
  remoteUrl: string
  remoteVersion?: string
  remoteUpdatedAt?: string
  images?: RemoteEntryImage[]
  imageFallbackUrls?: Map<string, string>
}

export interface RemoteImportDeps {
  maxAttachmentBytes: number
  now?: () => string
  forceOverwriteRaw?: boolean
  entryTypes?: KbEntryTypeConfig[]
  /** Pre-resolved local entry (used for legacy connector entries that lack source.remote). */
  existing?: ExistingRemoteEntry
}

export type RemoteImportAction = 'created' | 'updated' | 'unchanged' | 'conflict'

export interface RemoteImportResult {
  action: RemoteImportAction
  relativePath: string
}

export interface ExistingRemoteEntry {
  relativePath: string
  frontMatter: KbFrontMatter
  body: string
}

const MAX_ENTRY_SCAN_BYTES = 10 * 1024 * 1024
const MAX_IMAGES_PER_ENTRY = 20
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp)$/i

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function normalizeForHash(text: string): string {
  return String(text ?? '').replace(/\r\n?/g, '\n').trim()
}

/** Extract the current `## 原文` / `## 原始内容` section text (to EOF; the raw section is always last). */
export function extractRawSectionText(body: string): string {
  const lines = String(body ?? '').split(/\r?\n/)
  let start = -1
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (/^##\s+(?:原文|原始内容)\s*$/.test(lines[idx])) {
      start = idx
      break
    }
  }
  if (start === -1) return ''
  return lines.slice(start + 1).join('\n').trim()
}

async function walkEntryFiles(
  rootDir: string,
  onFile: (absFile: string, relPath: string) => Promise<void>
): Promise<void> {
  const walk = async (absDir: string, relDir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    const tasks: Promise<void>[] = []
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue
      if (!relDir && /^assets$/i.test(ent.name)) continue
      const absPath = path.join(absDir, ent.name)
      const relPath = relDir ? `${relDir}/${ent.name}` : ent.name
      if (ent.isDirectory()) {
        tasks.push(walk(absPath, relPath))
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        tasks.push(onFile(absPath, relPath))
      }
      if (tasks.length >= 16) await Promise.all(tasks.splice(0, tasks.length))
    }
    if (tasks.length > 0) await Promise.all(tasks)
  }
  await walk(rootDir, '')
}

async function readEntryAt(rootDir: string, absFile: string, relPath: string): Promise<ExistingRemoteEntry | null> {
  try {
    const st = await stat(absFile)
    if (!st.isFile() || st.size > MAX_ENTRY_SCAN_BYTES) return null
    const md = await readFile(absFile, 'utf8')
    const { frontMatter: rawFm, body } = parseEntryMarkdown(md)
    const fm = normalizeParsedFrontMatter(rawFm)
    void rootDir
    return { relativePath: relPath, frontMatter: fm, body }
  } catch {
    return null
  }
}

/** Scan all KB entries backed by a connector remote reference (optionally one connector). */
export async function scanRemoteEntries(rootDir: string, connectorId?: string): Promise<ExistingRemoteEntry[]> {
  const results: ExistingRemoteEntry[] = []
  await walkEntryFiles(rootDir, async (absFile, relPath) => {
    const entry = await readEntryAt(rootDir, absFile, relPath)
    if (!entry?.frontMatter.source.remote) return
    if (connectorId && entry.frontMatter.source.remote.connectorId !== connectorId) return
    results.push(entry)
  })
  return results
}

export interface LegacyRemoteScanOptions {
  connectorId: string
  provider: KbConnectorProvider
  baseUrl: string
}

function parseHttpUrl(value: string | undefined): URL | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

/** Extract the remote external id/key from a legacy source URL (Confluence pageId / Jira issue key). */
function remoteRefFromUrl(
  provider: KbConnectorProvider,
  rawUrl: string | undefined
): { externalId: string; externalKey?: string } | null {
  const url = parseHttpUrl(rawUrl)
  if (!url) return null
  if (provider === 'confluence') {
    const pageId = url.searchParams.get('pageId')?.trim()
    if (pageId && /^\d+$/.test(pageId)) return { externalId: pageId }
    const match = url.pathname.match(/\/pages\/(\d+)(?:\/|$)/)
    return match ? { externalId: match[1] } : null
  }
  const match = url.pathname.match(/\/browse\/([^/?#]+)/i)
  if (!match) return null
  const key = decodeURIComponent(match[1]).trim()
  return key ? { externalId: key, externalKey: key } : null
}

function confluenceVersionFromBody(raw: string): string | undefined {
  // The connector draft starts the raw section with "> 空间：… · 版本 N".
  const crumb = raw.split(/\r?\n/, 1)[0] ?? ''
  const match = crumb.match(/版本\s*[:：]?\s*(\d+)/)
  return match?.[1]
}

function jiraUpdatedAtFromBody(raw: string): string | undefined {
  const match = raw.match(/更新\s*[:：]\s*([^\s|]+)/)
  return match?.[1]
}

/**
 * Entries imported by older connector versions may only have `source.type/name/path`
 * and no `source.remote` block. Synthesize the remote reference from the page URL and
 * raw-section metadata so sync plans can match them instead of treating them as new.
 * The returned entries are in-memory only; callers may persist the block when updating.
 */
export async function scanLegacyRemoteEntries(
  rootDir: string,
  options: LegacyRemoteScanOptions
): Promise<ExistingRemoteEntry[]> {
  const baseUrl = parseHttpUrl(options.baseUrl)
  if (!baseUrl) return []
  const results: ExistingRemoteEntry[] = []
  await walkEntryFiles(rootDir, async (absFile, relPath) => {
    const entry = await readEntryAt(rootDir, absFile, relPath)
    if (!entry) return
    const source = entry.frontMatter.source
    if (source.remote || source.type !== options.provider) return
    const sourceUrl = parseHttpUrl(source.path)
    if (!sourceUrl || sourceUrl.origin !== baseUrl.origin) return
    const ref = remoteRefFromUrl(options.provider, source.path)
    if (!ref) return
    const raw = extractRawSectionText(entry.body)
    const version = options.provider === 'confluence' ? confluenceVersionFromBody(raw) : undefined
    const updatedAt = options.provider === 'jira' ? jiraUpdatedAtFromBody(raw) : undefined
    source.remote = {
      connectorId: options.connectorId,
      provider: options.provider,
      externalId: ref.externalId,
      ...(ref.externalKey ? { externalKey: ref.externalKey } : {}),
      ...(version ? { version } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(source.path ? { url: source.path } : {}),
      ...(raw ? { rawSha256: sha256Hex(normalizeForHash(raw)) } : {})
    }
    results.push(entry)
  })
  return results
}

/** Locate the KB entry for `(connectorId, externalId)`; latest updated wins on duplicates. */
export async function findExistingRemoteEntry(
  rootDir: string,
  connectorId: string,
  externalId: string
): Promise<ExistingRemoteEntry | undefined> {
  const matches = (await scanRemoteEntries(rootDir, connectorId)).filter(
    (e) => e.frontMatter.source.remote?.externalId === externalId && !e.frontMatter.source.remote?.detachedAt
  )
  if (matches.length === 0) return undefined
  matches.sort((a, b) => {
    const ta = a.frontMatter.updatedAt || a.frontMatter.capturedAt || ''
    const tb = b.frontMatter.updatedAt || b.frontMatter.capturedAt || ''
    return tb.localeCompare(ta)
  })
  return matches[0]
}

function buildAssetRelPath(bytes: Buffer, filename: string, capturedAt: string): string {
  const sha = createHash('sha256').update(bytes).digest('hex')
  const date = /^\d{4}-\d{2}-\d{2}/.test(capturedAt) ? capturedAt.slice(0, 10) : new Date().toISOString().slice(0, 10)
  const ext = path.extname(filename).slice(0, 16).replace(/[^A-Za-z0-9.]/g, '') || '.png'
  const base = path.basename(filename, path.extname(filename))
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || 'image'
  return `assets/${date.slice(0, 4)}/${date.slice(5, 7)}/${sha.slice(0, 16)}-${base}${ext}`
}

async function atomicWriteAsset(rootDir: string, relPath: string, bytes: Buffer): Promise<void> {
  const absPath = workspaceChild(rootDir, relPath, false)
  if (existsSync(absPath)) return
  await mkdir(path.dirname(absPath), { recursive: true })
  const tempPath = `${absPath}.${randomUUID()}.tmp`
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    await rename(tempPath, absPath)
  } finally {
    await handle.close().catch(() => {})
    await unlink(tempPath).catch(() => {})
  }
}

async function archiveImages(
  rootDir: string,
  images: RemoteEntryImage[],
  maxBytes: number,
  capturedAt: string
): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  let archived = 0
  for (const image of images) {
    if (map.has(image.filename) || archived >= MAX_IMAGES_PER_ENTRY) continue
    if (!IMAGE_EXT_RE.test(image.filename)) continue
    if (!image.bytes || image.bytes.byteLength === 0 || image.bytes.byteLength > maxBytes) continue
    const rel = buildAssetRelPath(image.bytes, image.filename, capturedAt)
    await atomicWriteAsset(rootDir, rel, image.bytes)
    map.set(image.filename, rel)
    archived += 1
  }
  return map
}

function resolveImagePlaceholders(
  markdown: string,
  entryDirRel: string,
  assetMap: Map<string, string>,
  fallbackUrls?: Map<string, string>
): string {
  const tokenRe = new RegExp(`${REMOTE_IMAGE_PLACEHOLDER_PREFIX.replace(':', '\\:')}([^\\s)]+)`, 'g')
  return markdown.replace(tokenRe, (_whole, token: string) => {
    let filename = token
    try {
      filename = decodeURIComponent(token)
    } catch {
      // keep raw token
    }
    const assetRel = assetMap.get(filename)
    if (assetRel) {
      const rel = path.posix.relative(entryDirRel, assetRel)
      return /[\s()]/.test(rel) ? `<${rel}>` : rel
    }
    return fallbackUrls?.get(filename) ?? filename
  })
}

function entryDirRelForDraft(draft: RemoteEntryDraft): string {
  const safeSpace = sanitizePathSegment(draft.space, 40) || '收件箱'
  const safeCategory = sanitizeCategoryPath(draft.category)
  return safeCategory ? `${safeSpace}/${safeCategory}` : safeSpace
}

/**
 * Create or update the KB entry for a remote document.
 * - New: writes via `writeKbEntryAtomic` (skipped AI, deterministic summary).
 * - Existing: replaces only the raw section + source metadata; user sections and
 *   user-edited fields above the raw section are preserved. If the user edited
 *   the raw section itself, returns `conflict` unless `forceOverwriteRaw`.
 */
export async function importRemoteEntry(
  rootDir: string,
  draft: RemoteEntryDraft,
  deps: RemoteImportDeps
): Promise<RemoteImportResult> {
  const now = deps.now?.() ?? new Date().toISOString()
  const existing =
    deps.existing ?? (await findExistingRemoteEntry(rootDir, draft.connectorId, draft.externalId))
  const entryDirRel = existing ? path.posix.dirname(existing.relativePath) : entryDirRelForDraft(draft)

  const assetMap = await archiveImages(rootDir, draft.images ?? [], deps.maxAttachmentBytes, now)
  const finalRaw = resolveImagePlaceholders(draft.rawMarkdown, entryDirRel, assetMap, draft.imageFallbackUrls)
  const newRawSha = sha256Hex(normalizeForHash(finalRaw))
  const sourceSize = Buffer.byteLength(finalRaw, 'utf8')

  if (existing) {
    const { normalizedRel } = validateEditableEntryPath(rootDir, existing.relativePath)
    const recordedSha = existing.frontMatter.source.remote?.rawSha256
    const currentSha = sha256Hex(normalizeForHash(extractRawSectionText(existing.body)))
    const userEditedRaw = Boolean(recordedSha) && currentSha !== recordedSha && currentSha !== newRawSha
    if (userEditedRaw && !deps.forceOverwriteRaw) {
      return { action: 'conflict', relativePath: normalizedRel }
    }

    if (recordedSha && recordedSha === newRawSha) {
      const remote = existing.frontMatter.source.remote!
      const versionDrift =
        remote.version !== draft.remoteVersion ||
        remote.updatedAt !== draft.remoteUpdatedAt ||
        existing.frontMatter.source.sha256 !== draft.sourceSha256
      if (versionDrift) {
        await updateEntryFrontMatterAtomic(rootDir, normalizedRel, (fm) => ({
          frontMatter: {
            ...fm,
            source: {
              ...fm.source,
              sha256: draft.sourceSha256,
              remote: {
                connectorId: draft.connectorId,
                provider: draft.provider,
                externalId: draft.externalId,
                externalKey: draft.externalKey ?? remote.externalKey,
                version: draft.remoteVersion,
                updatedAt: draft.remoteUpdatedAt,
                url: draft.remoteUrl,
                rawSha256: newRawSha
              }
            }
          }
        }))
      }
      return { action: 'unchanged', relativePath: normalizedRel }
    }

    const contentHash = createHash('sha256')
      .update(finalRaw || '')
      .update('\0')
      .update(draft.sourceSha256)
      .digest('hex')

    await updateEntryFrontMatterAtomic(rootDir, normalizedRel, (fm, body) => {
      const prevRemote = fm.source.remote
      const nextFm: KbFrontMatter = {
        ...fm,
        title: draft.title.trim() || fm.title,
        source: {
          ...fm.source,
          type: draft.provider,
          name: draft.title,
          path: draft.remoteUrl,
          size: sourceSize,
          sha256: draft.sourceSha256,
          remote: {
            connectorId: draft.connectorId,
            provider: draft.provider,
            externalId: draft.externalId,
            externalKey: draft.externalKey ?? prevRemote?.externalKey,
            version: draft.remoteVersion,
            updatedAt: draft.remoteUpdatedAt,
            url: draft.remoteUrl,
            rawSha256: newRawSha
          }
        },
        updatedAt: now,
        contentHash
      }
      const withFm = serializeEntryMarkdown(nextFm, body)
      const replaced = replaceRawContentSection(withFm, finalRaw, { title: nextFm.title })
      const { body: nextBody } = parseEntryMarkdown(replaced)
      return { frontMatter: nextFm, body: nextBody }
    })
    return { action: 'updated', relativePath: normalizedRel }
  }

  const sensitive = detectSensitiveContent(finalRaw)
  const privacy: KbPrivacy = sensitive.sensitive ? 'private' : draft.privacy
  const written = await writeKbEntryAtomic(rootDir, {
    title: draft.title,
    space: draft.space,
    category: draft.category,
    type: draft.entryType,
    tags: draft.tags,
    privacy,
    source: {
      type: draft.provider,
      name: draft.title,
      path: draft.remoteUrl,
      size: sourceSize,
      sha256: draft.sourceSha256,
      remote: {
        connectorId: draft.connectorId,
        provider: draft.provider,
        externalId: draft.externalId,
        externalKey: draft.externalKey,
        version: draft.remoteVersion,
        updatedAt: draft.remoteUpdatedAt,
        url: draft.remoteUrl,
        rawSha256: newRawSha
      }
    },
    maxAttachmentBytes: deps.maxAttachmentBytes,
    summary: draft.summary,
    fields: draft.useCase ? { useCase: draft.useCase } : undefined,
    rawContent: finalRaw,
    ai: { status: 'skipped' },
    capturedAt: now,
    ...(deps.entryTypes ? { entryTypes: deps.entryTypes } : {})
  })
  return { action: 'created', relativePath: written.relativePath }
}
