import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  KB_ENTRY_TYPE_ID_RE,
  KB_RESERVED_INBOX_SPACE,
  type KbAiStatus,
  type KbEntryType,
  type KbPendingEntry,
  type KbPrivacy,
  type KbSourceType
} from '../../shared/kb.ts'
import { workspaceChild } from '../services/workspace-path.ts'
import { parseEntryMarkdown } from './entry-writer.ts'

const MAX_PENDING_ENTRIES = 500
const MAX_PENDING_FILE_BYTES = 2 * 1024 * 1024
const VALID_SOURCE_TYPES = new Set<KbSourceType>(['screenshot', 'clipboard', 'file', 'mcp', 'confluence', 'jira'])
const VALID_AI_STATUSES = new Set<KbAiStatus>(['done', 'pending', 'skipped'])

function buildPendingSnippet(body: string): string {
  const withoutSummary = body.replace(/^>\s*\*\*摘要\*\*：.*$/gm, '')
  const plain = withoutSummary
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.slice(0, 160)
}

function isExcludedKbRelPath(relPath: string): boolean {
  const parts = relPath.split('/').filter(Boolean)
  if (parts.length === 0) return true
  if (parts.some((seg) => seg === '.' || seg === '..' || seg.startsWith('.'))) return true
  if (/^assets$/i.test(parts[0])) return true
  return false
}

async function parsePendingEntryFile(
  absPath: string,
  relPath: string,
  size: number,
  mtimeMs: number
): Promise<(KbPendingEntry & { sortMs: number }) | null> {
  if (size > MAX_PENDING_FILE_BYTES) return null

  const markdown = await readFile(absPath, 'utf8')
  const { frontMatter, body } = parseEntryMarkdown(markdown)
  const aiObj =
    frontMatter.ai && typeof frontMatter.ai === 'object' && !Array.isArray(frontMatter.ai)
      ? (frontMatter.ai as Record<string, unknown>)
      : {}
  const rawAiStatus = typeof aiObj.status === 'string' ? aiObj.status : ''
  const aiStatus: KbAiStatus = VALID_AI_STATUSES.has(rawAiStatus as KbAiStatus)
    ? (rawAiStatus as KbAiStatus)
    : 'pending'
  const inInbox = relPath.startsWith(`${KB_RESERVED_INBOX_SPACE}/`)
  if (!inInbox && aiStatus !== 'pending') return null

  const relParts = relPath.split('/')
  const fileName = relParts[relParts.length - 1] || relPath
  const fileStem = fileName.replace(/\.md$/i, '')
  const title =
    typeof frontMatter.title === 'string' && frontMatter.title.trim()
      ? frontMatter.title.trim()
      : fileStem
  const space =
    typeof frontMatter.space === 'string' && frontMatter.space.trim()
      ? frontMatter.space.trim()
      : relParts[0] || KB_RESERVED_INBOX_SPACE
  const category =
    typeof frontMatter.category === 'string'
      ? frontMatter.category.trim()
      : relParts.length > 2
        ? relParts.slice(1, -1).join('/')
        : ''
  const rawType = typeof frontMatter.type === 'string' ? frontMatter.type.trim().toLowerCase() : ''
  const type: KbEntryType = KB_ENTRY_TYPE_ID_RE.test(rawType) ? rawType : 'knowledge'
  const tags = Array.isArray(frontMatter.tags)
    ? frontMatter.tags.map((t) => String(t).trim()).filter(Boolean)
    : []
  const privacy: KbPrivacy = frontMatter.privacy === 'private' ? 'private' : 'normal'
  const sourceObj =
    frontMatter.source && typeof frontMatter.source === 'object' && !Array.isArray(frontMatter.source)
      ? (frontMatter.source as Record<string, unknown>)
      : {}
  const rawSourceType = typeof sourceObj.type === 'string' ? sourceObj.type : ''
  const sourceType: KbSourceType = VALID_SOURCE_TYPES.has(rawSourceType as KbSourceType)
    ? (rawSourceType as KbSourceType)
    : 'file'
  const aiReason = typeof aiObj.reason === 'string' && aiObj.reason.trim() ? aiObj.reason.trim() : undefined
  const capturedAt =
    typeof frontMatter.capturedAt === 'string' && frontMatter.capturedAt.trim()
      ? frontMatter.capturedAt.trim()
      : new Date(mtimeMs).toISOString()
  const updatedAt =
    typeof frontMatter.updatedAt === 'string' && frontMatter.updatedAt.trim()
      ? frontMatter.updatedAt.trim()
      : new Date(mtimeMs).toISOString()
  const parsedTime = Date.parse(capturedAt)
  const sortMs = Number.isNaN(parsedTime) ? mtimeMs : parsedTime
  const snippet = buildPendingSnippet(body)

  return {
    relativePath: relPath,
    title,
    space,
    category,
    type,
    tags,
    privacy,
    sourceType,
    aiStatus,
    ...(aiReason ? { aiReason } : {}),
    capturedAt,
    updatedAt,
    ...(snippet ? { snippet } : {}),
    sortMs
  }
}

/**
 * Collect pending entries in O(inbox size + indexed pending count) by walking only `<rootDir>/收件箱/`
 * plus verifying any additional `ai_status = 'pending'` relative paths reported by the SQLite index.
 */
export async function collectPendingEntries(options: {
  rootDir: string
  indexedPendingPaths?: readonly string[]
  maxEntries?: number
}): Promise<KbPendingEntry[]> {
  const maxEntries = options.maxEntries ?? MAX_PENDING_ENTRIES
  const entries: Array<KbPendingEntry & { sortMs: number }> = []
  const seenPaths = new Set<string>()

  const walkInbox = async (absDir: string, relDir: string): Promise<void> => {
    let dirEntries
    try {
      dirEntries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of dirEntries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue

      const absPath = join(absDir, ent.name)
      const relPath = `${relDir}/${ent.name}`

      let st
      try {
        st = await lstat(absPath)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue

      if (st.isDirectory()) {
        await walkInbox(absPath, relPath)
      } else if (st.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        seenPaths.add(relPath)
        try {
          const parsed = await parsePendingEntryFile(absPath, relPath, st.size, st.mtimeMs)
          if (parsed) entries.push(parsed)
        } catch {
          // Skip unreadable entry
        }
      }
    }
  }

  const inboxAbsDir = join(options.rootDir, KB_RESERVED_INBOX_SPACE)
  try {
    const inboxStat = await lstat(inboxAbsDir)
    if (!inboxStat.isSymbolicLink() && inboxStat.isDirectory()) {
      await walkInbox(inboxAbsDir, KB_RESERVED_INBOX_SPACE)
    }
  } catch {
    // Inbox directory may not exist yet
  }

  for (const rawRel of options.indexedPendingPaths ?? []) {
    const relPath = String(rawRel).replace(/\\/g, '/').replace(/^\/+/, '').trim()
    if (!relPath || seenPaths.has(relPath) || isExcludedKbRelPath(relPath)) continue
    if (!relPath.toLowerCase().endsWith('.md')) continue
    seenPaths.add(relPath)
    try {
      const absPath = workspaceChild(options.rootDir, relPath, false)
      const st = await lstat(absPath)
      if (st.isSymbolicLink() || !st.isFile()) continue
      const parsed = await parsePendingEntryFile(absPath, relPath, st.size, st.mtimeMs)
      if (parsed) entries.push(parsed)
    } catch {
      // Skip stale or unreadable index entry
    }
  }

  entries.sort((a, b) => b.sortMs - a.sortMs)
  return entries.slice(0, maxEntries).map(({ sortMs: _sortMs, ...rest }) => rest)
}
