import { lstat, readFile } from 'node:fs/promises'
import type {
  KbEntryStatus,
  KbEntryType,
  KbFrontMatter,
  KbSearchRequest,
  KbSearchResponse
} from '../../shared/kb.ts'
import { workspaceChild } from '../services/workspace-path.ts'
import { normalizeParsedFrontMatter, parseEntryMarkdown } from './entry-writer.ts'

const MAX_KB_MCP_READ_BYTES = 2 * 1024 * 1024
const MAX_KB_MCP_PATH_LENGTH = 300
const GENERIC_ACCESS_ERROR = 'Entry not found or not accessible'

export interface KbMcpAdapter {
  getRootDir: () => string | Promise<string>
  search: (req: KbSearchRequest) => Promise<KbSearchResponse>
  ingestText: (input: {
    text: string
    sourceType: 'mcp'
    sourceName?: string
    preferredTitle?: string
    preferredSpace?: string
  }) => Promise<{ id: string; state: string }>
}

export interface KbMcpSearchSnippet {
  heading: string
  text: string
  score: number
}

export interface KbMcpSearchResultItem {
  path: string
  title: string
  space: string
  category: string
  type: KbEntryType
  status: KbEntryStatus
  snippets: KbMcpSearchSnippet[]
  score: number
}

export type KbMcpSearchResult = {
  results: KbMcpSearchResultItem[]
}

export type KbMcpReadResult = {
  path: string
  frontMatter: KbFrontMatter
  content: string
}

export type KbMcpIngestTextResult = {
  jobId: string
}

async function resolveRootDir(adapter: KbMcpAdapter): Promise<string> {
  const rootDir = await adapter.getRootDir()
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('Knowledge base directory unavailable')
  }
  return rootDir
}

/**
 * Strictly validate and resolve a knowledge base entry relative path for MCP reads.
 * Rejects absolute paths, drive letters, traversal, control characters, `.kb/`, `assets/`,
 * any dot-prefixed segment, non-`.md` files, and symlinks via `workspaceChild`.
 */
function resolveKbMcpEntryPath(rootDir: string, rawPath: string): { normalizedPath: string; absPath: string } {
  if (
    typeof rawPath !== 'string' ||
    !rawPath ||
    rawPath.length > MAX_KB_MCP_PATH_LENGTH ||
    rawPath !== rawPath.trim() ||
    /[\u0000-\u001f\u007f]/.test(rawPath) ||
    /^[\\/]/.test(rawPath) ||
    /^[A-Za-z]:/.test(rawPath) ||
    rawPath.includes(':')
  ) {
    throw new Error('Invalid knowledge base entry path')
  }

  const normalizedPath = rawPath.replace(/\\/g, '/')
  const segments = normalizedPath.split('/')
  if (
    segments.length === 0 ||
    segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.')) ||
    segments[0].toLowerCase() === 'assets' ||
    !/\.md$/i.test(segments[segments.length - 1])
  ) {
    throw new Error('Invalid knowledge base entry path')
  }

  const absPath = workspaceChild(rootDir, normalizedPath, false)
  return { normalizedPath, absPath }
}

async function readParsedEntryFromDisk(
  rootDir: string,
  rawPath: string
): Promise<{ normalizedPath: string; frontMatter: KbFrontMatter; body: string }> {
  const { normalizedPath, absPath } = resolveKbMcpEntryPath(rootDir, rawPath)

  let st
  try {
    st = await lstat(absPath)
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error(GENERIC_ACCESS_ERROR)
    }
    throw new Error(GENERIC_ACCESS_ERROR)
  }

  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_KB_MCP_READ_BYTES) {
    throw new Error(GENERIC_ACCESS_ERROR)
  }

  const rawMarkdown = await readFile(absPath, 'utf8')
  const { frontMatter: rawFm, body } = parseEntryMarkdown(rawMarkdown)
  const frontMatter = normalizeParsedFrontMatter(rawFm)
  if (frontMatter.source.type === 'agent' && (!frontMatter.source.agent || frontMatter.status !== 'active')) {
    throw new Error(GENERIC_ACCESS_ERROR)
  }
  return { normalizedPath, frontMatter, body }
}

async function isPrivateLinkedEntryOnDisk(rootDir: string, relPath: string): Promise<boolean> {
  let absPath: string
  try {
    absPath = resolveKbMcpEntryPath(rootDir, relPath).absPath
  } catch {
    // Invalid / protected link target — fail closed so it is stripped.
    return true
  }
  let st
  try {
    st = await lstat(absPath)
  } catch (err: unknown) {
    // Genuine missing normal entry — keep reference intact.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false
    }
    return true
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_KB_MCP_READ_BYTES) {
    return true
  }
  try {
    const rawMarkdown = await readFile(absPath, 'utf8')
    const { frontMatter: rawFm } = parseEntryMarkdown(rawMarkdown)
    const frontMatter = normalizeParsedFrontMatter(rawFm)
    return frontMatter.privacy === 'private'
  } catch {
    return true
  }
}

/**
 * Execute `kb_search` for MCP: forces `excludePrivate: true`, re-verifies each hit on disk
 * to drop any stale-indexed private or invalid entries, and projects Spec Section 10 fields.
 */
export async function executeKbMcpSearch(
  adapter: KbMcpAdapter,
  args: { query: string; limit?: number; space?: string; category?: string }
): Promise<KbMcpSearchResult> {
  const query = typeof args.query === 'string' ? args.query.trim() : ''
  if (!query) {
    return { results: [] }
  }

  const rootDir = await resolveRootDir(adapter)
  const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : 10
  const limit = Math.min(20, Math.max(1, rawLimit))
  const space = typeof args.space === 'string' && args.space.trim() ? args.space.trim() : undefined
  const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined

  const response = await adapter.search({
    query,
    limit,
    filters: {
      ...(space ? { space } : {}),
      ...(category ? { categoryPrefix: category } : {}),
      excludePrivate: true
    }
  })

  const results: KbMcpSearchResultItem[] = []
  for (const hit of response.hits) {
    if (hit.privacy === 'private') continue
    let diskEntry: { normalizedPath: string; frontMatter: KbFrontMatter; body: string }
    try {
      diskEntry = await readParsedEntryFromDisk(rootDir, hit.path)
    } catch {
      continue
    }
    if (diskEntry.frontMatter.privacy === 'private') continue

    results.push({
      path: diskEntry.normalizedPath,
      title: hit.title || diskEntry.frontMatter.title,
      space: hit.space || diskEntry.frontMatter.space,
      category: hit.category ?? diskEntry.frontMatter.category,
      type: hit.type,
      status: diskEntry.frontMatter.status ?? hit.status,
      snippets: Array.isArray(hit.snippets)
        ? hit.snippets.map((s) => ({
            heading: s.heading,
            text: s.text,
            score: s.score
          }))
        : [],
      score: hit.score
    })
  }

  return { results }
}

/**
 * Execute `kb_read` for MCP: strictly validates relative `.md` path inside the KB root,
 * denies `.kb/`, `assets/`, dot-segments, traversal, symlinks, and `privacy: 'private'` entries.
 */
export async function executeKbMcpRead(
  adapter: KbMcpAdapter,
  args: { path: string }
): Promise<KbMcpReadResult> {
  const rootDir = await resolveRootDir(adapter)
  const { normalizedPath, frontMatter, body } = await readParsedEntryFromDisk(rootDir, args.path)

  if (frontMatter.privacy === 'private') {
    throw new Error(GENERIC_ACCESS_ERROR)
  }

  // Strip any links pointing to private entries so private paths are never disclosed
  const sanitizedFrontMatter: KbFrontMatter = { ...frontMatter }
  const { path: _localSourcePath, ...safeSource } = sanitizedFrontMatter.source
  sanitizedFrontMatter.source = safeSource
  if (sanitizedFrontMatter.supersededBy) {
    if (await isPrivateLinkedEntryOnDisk(rootDir, sanitizedFrontMatter.supersededBy)) {
      sanitizedFrontMatter.supersededBy = null
    }
  }
  if (sanitizedFrontMatter.supersedes.length > 0) {
    const filtered: string[] = []
    for (const rel of sanitizedFrontMatter.supersedes) {
      if (!(await isPrivateLinkedEntryOnDisk(rootDir, rel))) filtered.push(rel)
    }
    sanitizedFrontMatter.supersedes = filtered
  }
  if (sanitizedFrontMatter.related.length > 0) {
    const filtered: string[] = []
    for (const rel of sanitizedFrontMatter.related) {
      if (!(await isPrivateLinkedEntryOnDisk(rootDir, rel))) filtered.push(rel)
    }
    sanitizedFrontMatter.related = filtered
  }

  return {
    path: normalizedPath,
    frontMatter: sanitizedFrontMatter,
    content: body
  }
}

/**
 * Execute `kb_ingest_text` for MCP: submits text into the standard KB ingestion pipeline
 * (including confirmation card) with `sourceType: 'mcp'` and optional title/space hints.
 */
export async function executeKbMcpIngestText(
  adapter: KbMcpAdapter,
  args: { text: string; title?: string; space?: string }
): Promise<KbMcpIngestTextResult> {
  if (typeof args.text !== 'string' || !args.text.trim()) {
    throw new Error('Text must not be empty')
  }
  const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined
  const space = typeof args.space === 'string' && args.space.trim() ? args.space.trim() : undefined

  const job = await adapter.ingestText({
    text: args.text,
    sourceType: 'mcp',
    ...(title ? { sourceName: title, preferredTitle: title } : {}),
    ...(space ? { preferredSpace: space } : {})
  })
  return { jobId: job.id }
}
