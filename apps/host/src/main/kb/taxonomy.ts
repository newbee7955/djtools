import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import {
  KB_RESERVED_INBOX_SPACE,
  type KbCategoryOrganizeResult,
  type KbCategoryTreeNode,
  type KbConfig,
  type KbEntryType,
  type KbPrivacy,
  type KbRenameCategoryRequest,
  type KbRenameTagRequest,
  type KbSpaceTreeNode,
  type KbTagOrganizeResult,
  type KbTagStat,
  type KbTaxonomyResponse,
  type KbTypeStat
} from '../../shared/kb.ts'
import { workspaceChild } from '../services/workspace-path.ts'
import {
  normalizeParsedFrontMatter,
  parseEntryMarkdown,
  sanitizeCategoryPath,
  sanitizePathSegment,
  serializeEntryMarkdown,
  updateEntryFrontMatterAtomic
} from './entry-writer.ts'

const INVALID_SPACE_SEGMENT_RE =
  /[\\/:*?"<>|\u0000-\u001f]|^[. ]|[. ]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const MAX_TAG_LENGTH = 50
const MAX_SPACE_LENGTH = 40

/** Lightweight document record shape accepted by `buildKbTaxonomy` (compatible with `KbDocumentRecord`). */
export interface KbTaxonomyDocInput {
  path: string
  space: string
  category: string
  type: KbEntryType
  tags: string[]
}

/** Optional callbacks notified after category organize mutates files on disk. */
export interface KbCategoryOrganizeOptions {
  onEntriesChanged?: (changed: { removedPaths: string[]; addedOrUpdatedPaths: string[] }) => void | Promise<void>
}

/** Optional callbacks notified after tag organize mutates files on disk. */
export interface KbTagOrganizeOptions {
  onEntriesChanged?: (updatedPaths: string[]) => void | Promise<void>
}

interface MutableCategoryNode {
  name: string
  path: string
  directCount: number
  children: Map<string, MutableCategoryNode>
}

interface MutableSpaceNode {
  name: string
  defaultPrivacy: KbPrivacy
  isInbox?: boolean
  directCount: number
  totalCount: number
  categories: Map<string, MutableCategoryNode>
}

function finalizeCategoryTree(nodes: Map<string, MutableCategoryNode>): KbCategoryTreeNode[] {
  const result: KbCategoryTreeNode[] = []
  const sorted = [...nodes.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  for (const node of sorted) {
    const children = finalizeCategoryTree(node.children)
    const childTotal = children.reduce((sum, child) => sum + child.totalCount, 0)
    result.push({
      name: node.name,
      path: node.path,
      directCount: node.directCount,
      totalCount: node.directCount + childTotal,
      children
    })
  }
  return result
}

function finalizeSpaceNode(acc: MutableSpaceNode): KbSpaceTreeNode {
  const categories = finalizeCategoryTree(acc.categories)
  return {
    name: acc.name,
    defaultPrivacy: acc.defaultPrivacy,
    ...(acc.isInbox ? { isInbox: true } : {}),
    directCount: acc.directCount,
    totalCount: acc.totalCount,
    categories
  }
}

/**
 * Build the knowledge base taxonomy tree (spaces, multi-level categories, tags, and entry types)
 * from indexed document records and user configuration.
 */
export function buildKbTaxonomy(
  docs: ReadonlyArray<KbTaxonomyDocInput>,
  config: Pick<KbConfig, 'spaces' | 'entryTypes'>
): KbTaxonomyResponse {
  const configuredSpaces = new Map<string, MutableSpaceNode>()
  for (const sp of config.spaces ?? []) {
    const name = typeof sp.name === 'string' ? sp.name.trim() : ''
    if (!name || name === KB_RESERVED_INBOX_SPACE || configuredSpaces.has(name)) continue
    configuredSpaces.set(name, {
      name,
      defaultPrivacy: sp.defaultPrivacy === 'private' ? 'private' : 'normal',
      directCount: 0,
      totalCount: 0,
      categories: new Map()
    })
  }

  const orphanSpaces = new Map<string, MutableSpaceNode>()
  const inboxSpace: MutableSpaceNode = {
    name: KB_RESERVED_INBOX_SPACE,
    defaultPrivacy: 'normal',
    isInbox: true,
    directCount: 0,
    totalCount: 0,
    categories: new Map()
  }

  const tagCounts = new Map<string, number>()
  const typeCounts = new Map<string, number>()

  for (const doc of docs) {
    const spaceName = (typeof doc.space === 'string' ? doc.space.trim() : '') || KB_RESERVED_INBOX_SPACE
    let spaceAcc: MutableSpaceNode
    if (spaceName === KB_RESERVED_INBOX_SPACE) {
      spaceAcc = inboxSpace
    } else if (configuredSpaces.has(spaceName)) {
      spaceAcc = configuredSpaces.get(spaceName)!
    } else {
      let orphan = orphanSpaces.get(spaceName)
      if (!orphan) {
        orphan = {
          name: spaceName,
          defaultPrivacy: 'normal',
          directCount: 0,
          totalCount: 0,
          categories: new Map()
        }
        orphanSpaces.set(spaceName, orphan)
      }
      spaceAcc = orphan
    }

    spaceAcc.totalCount += 1

    const segments = String(doc.category ?? '')
      .split(/[\\/]+/)
      .map((seg) => seg.trim())
      .filter(Boolean)

    if (segments.length === 0) {
      spaceAcc.directCount += 1
    } else {
      let currentMap = spaceAcc.categories
      let currentPath = ''
      let leafNode: MutableCategoryNode | null = null
      for (const seg of segments) {
        currentPath = currentPath ? `${currentPath}/${seg}` : seg
        let node = currentMap.get(seg)
        if (!node) {
          node = {
            name: seg,
            path: currentPath,
            directCount: 0,
            children: new Map()
          }
          currentMap.set(seg, node)
        }
        leafNode = node
        currentMap = node.children
      }
      if (leafNode) {
        leafNode.directCount += 1
      }
    }

    if (Array.isArray(doc.tags)) {
      const seenDocTags = new Set<string>()
      for (const rawTag of doc.tags) {
        const tag = String(rawTag ?? '').trim()
        if (!tag || seenDocTags.has(tag)) continue
        seenDocTags.add(tag)
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
      }
    }

    const typeId = (typeof doc.type === 'string' ? doc.type.trim() : '') || 'knowledge'
    typeCounts.set(typeId, (typeCounts.get(typeId) ?? 0) + 1)
  }

  const spaces: KbSpaceTreeNode[] = []
  for (const acc of configuredSpaces.values()) {
    spaces.push(finalizeSpaceNode(acc))
  }
  const sortedOrphans = [...orphanSpaces.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  for (const acc of sortedOrphans) {
    spaces.push(finalizeSpaceNode(acc))
  }
  if (inboxSpace.totalCount > 0) {
    spaces.push(finalizeSpaceNode(inboxSpace))
  }

  const tags: KbTagStat[] = [...tagCounts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-CN'))

  const types: KbTypeStat[] = []
  const seenTypeIds = new Set<string>()
  for (const cfgType of config.entryTypes ?? []) {
    const id = typeof cfgType.id === 'string' ? cfgType.id.trim() : ''
    if (!id || seenTypeIds.has(id)) continue
    seenTypeIds.add(id)
    types.push({
      id,
      label: cfgType.label || id,
      builtin: Boolean(cfgType.builtin),
      count: typeCounts.get(id) ?? 0
    })
  }
  const orphanTypeIds = [...typeCounts.keys()]
    .filter((id) => !seenTypeIds.has(id))
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
  for (const id of orphanTypeIds) {
    types.push({
      id,
      label: id,
      builtin: false,
      count: typeCounts.get(id) ?? 0
    })
  }

  return {
    totalDocs: docs.length,
    spaces,
    tags,
    types
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizePosixPath(p: string): string {
  return String(p ?? '').replace(/\\/g, '/').trim()
}

function validateFromCategory(raw: string): string {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) {
    throw new Error('源分类路径无效')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('源分类路径无效')
  }
  const rawParts = trimmed.split(/[\\/]+/)
  if (rawParts.length < 1 || rawParts.length > 3) {
    throw new Error('源分类路径无效')
  }
  const validated: string[] = []
  for (const rawSeg of rawParts) {
    const seg = rawSeg.trim()
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new Error('源分类路径无效')
    }
    const sanitized = sanitizePathSegment(seg, 40)
    if (!sanitized || sanitized !== seg) {
      throw new Error('源分类路径无效')
    }
    validated.push(sanitized)
  }
  return validated.join('/')
}

function hasUnsafeCategorySegment(raw: string): boolean {
  if (CONTROL_CHAR_RE.test(raw)) return true
  const parts = raw
    .split(/[\\/]+/)
    .map((seg) => seg.trim())
    .filter(Boolean)
  return parts.some((seg) => seg === '.' || seg === '..' || seg.startsWith('.'))
}

function validateOrganizeSpace(rawSpace: string): string {
  const space = typeof rawSpace === 'string' ? rawSpace.trim() : ''
  if (!space || space.length > MAX_SPACE_LENGTH || INVALID_SPACE_SEGMENT_RE.test(space)) {
    throw new Error(`空间名称无效：${space || '(空)'}`)
  }
  if (space === KB_RESERVED_INBOX_SPACE) {
    throw new Error(`不允许整理保留空间「${KB_RESERVED_INBOX_SPACE}」的分类`)
  }
  if (/^assets$/i.test(space)) {
    throw new Error(`不允许整理保留目录「${space}」的分类`)
  }
  return space
}

function isSameFilePath(pathA: string, pathB: string): boolean {
  const resolvedA = path.resolve(pathA)
  const resolvedB = path.resolve(pathB)
  if (resolvedA === resolvedB) return true
  if (process.platform === 'win32') {
    return resolvedA.toLowerCase() === resolvedB.toLowerCase()
  }
  return false
}

async function atomicWriteUtf8(absPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true })
  const tempPath = `${absPath}.${randomUUID()}.tmp`
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    await rename(tempPath, absPath)
  } finally {
    await handle.close().catch(() => {})
    await unlink(tempPath).catch(() => {})
  }
}

function rewriteAttachmentPath(
  oldAttachment: string,
  oldEntryDirAbs: string,
  targetEntryDirAbs: string,
  assetsRootAbs: string
): string | null {
  const trimmed = oldAttachment.trim()
  if (!trimmed) return null
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(trimmed)) return null
  if (path.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed)) return null

  const normalizedOld = trimmed.replace(/\\/g, '/')
  const resolvedAttachment = path.resolve(oldEntryDirAbs, normalizedOld)
  const relFromAssets = path.relative(assetsRootAbs, resolvedAttachment)
  if (
    !relFromAssets ||
    relFromAssets === '..' ||
    relFromAssets.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromAssets)
  ) {
    return null
  }
  return path.relative(targetEntryDirAbs, resolvedAttachment).replace(/\\/g, '/')
}

function replaceInlineAttachmentInBody(body: string, oldAttachment: string, newAttachment: string): string {
  if (!oldAttachment || !newAttachment || oldAttachment === newAttachment) return body
  const formattedNew = /[\s()]/.test(newAttachment) ? `<${newAttachment}>` : newAttachment
  const variants = new Set<string>([oldAttachment, oldAttachment.replace(/\\/g, '/')])
  let updated = body
  for (const variant of variants) {
    const escaped = escapeRegExp(variant)
    const anglePattern = new RegExp(`\\]\\(\\s*<${escaped}>(\\s+[^)]*)?\\)`, 'g')
    updated = updated.replace(anglePattern, (_match, suffix: string | undefined) => {
      return `](<${newAttachment}>${suffix ?? ''})`
    })
    const barePattern = new RegExp(`\\]\\(\\s*${escaped}(\\s+[^)]*)?\\)`, 'g')
    updated = updated.replace(barePattern, (_match, suffix: string | undefined) => {
      return `](${formattedNew}${suffix ?? ''})`
    })
  }
  return updated
}

interface ScannedCategoryFile {
  absPath: string
  oldRelPath: string
  subCategory: string
  fileName: string
}

async function scanCategoryMarkdownFiles(
  rootDir: string,
  fromDirRel: string,
  fromDirAbs: string
): Promise<{ files: ScannedCategoryFile[]; dirs: string[] }> {
  const files: ScannedCategoryFile[] = []
  const dirs: string[] = []

  const walk = async (absDir: string, relFromRoot: string, subRel: string): Promise<void> => {
    dirs.push(absDir)
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue
      const childRel = `${relFromRoot}/${ent.name}`
      let childAbs: string
      try {
        childAbs = workspaceChild(rootDir, childRel, false)
      } catch {
        continue
      }
      let info
      try {
        info = await lstat(childAbs)
      } catch {
        continue
      }
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) {
        const nextSub = subRel ? `${subRel}/${ent.name}` : ent.name
        await walk(childAbs, childRel, nextSub)
      } else if (info.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        files.push({
          absPath: childAbs,
          oldRelPath: childRel,
          subCategory: subRel,
          fileName: ent.name
        })
      }
    }
  }

  await walk(fromDirAbs, fromDirRel, '')
  return { files, dirs }
}

async function walkAllKbMarkdownFiles(rootDir: string): Promise<string[]> {
  const results: string[] = []

  const walk = async (absDir: string, relDir: string, isRoot: boolean): Promise<void> => {
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue
      if (isRoot && /^(?:\.kb|assets)$/i.test(ent.name)) continue
      const childRel = relDir ? `${relDir}/${ent.name}` : ent.name
      let childAbs: string
      try {
        childAbs = workspaceChild(rootDir, childRel, false)
      } catch {
        continue
      }
      let info
      try {
        info = await lstat(childAbs)
      } catch {
        continue
      }
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) {
        await walk(childAbs, childRel, false)
      } else if (info.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        results.push(childRel)
      }
    }
  }

  const canonicalRoot = realpathSync(rootDir)
  await walk(canonicalRoot, '', true)
  return results
}

function remapPathList(list: string[], movedMap: Map<string, string>): { next: string[]; changed: boolean } {
  let changed = false
  const seen = new Set<string>()
  const next: string[] = []
  for (const item of list) {
    const normalized = normalizePosixPath(item)
    if (!normalized) continue
    const mapped = movedMap.get(normalized)
    const finalPath = mapped ?? item
    if (mapped && mapped !== item) {
      changed = true
    }
    if (seen.has(finalPath)) {
      changed = true
      continue
    }
    seen.add(finalPath)
    next.push(finalPath)
  }
  if (next.length !== list.length) {
    changed = true
  }
  return { next, changed }
}

/**
 * Rename or merge a category directory within a user space, relocating matching entries,
 * rewriting relative attachment paths & cross-entry references, and cleaning up empty directories.
 */
export async function renameOrMergeCategory(
  rootDir: string,
  req: KbRenameCategoryRequest,
  options?: KbCategoryOrganizeOptions
): Promise<KbCategoryOrganizeResult> {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('知识库目录不能为空')
  }

  const space = validateOrganizeSpace(req.space)
  const fromCategory = validateFromCategory(req.fromCategory)

  const rawTo = typeof req.toCategory === 'string' ? req.toCategory : ''
  if (CONTROL_CHAR_RE.test(rawTo)) {
    throw new Error('目标分类路径无效')
  }
  const trimmedTo = rawTo.trim()
  let toCategory = ''
  if (trimmedTo !== '') {
    if (hasUnsafeCategorySegment(trimmedTo)) {
      throw new Error('目标分类路径无效')
    }
    const sanitizedTo = sanitizeCategoryPath(trimmedTo)
    if (!sanitizedTo) {
      throw new Error('目标分类路径无效')
    }
    toCategory = sanitizedTo
  }

  if (fromCategory === toCategory) {
    throw new Error('源分类与目标分类相同，无需移动')
  }

  const fromCmp = process.platform === 'win32' ? fromCategory.toLowerCase() : fromCategory
  const toCmp = process.platform === 'win32' ? toCategory.toLowerCase() : toCategory
  if (toCmp && toCmp.startsWith(`${fromCmp}/`)) {
    throw new Error('不能将分类移动到自身的子分类下')
  }

  const isCaseOnlyRename =
    process.platform === 'win32' && toCategory !== '' && fromCategory.toLowerCase() === toCategory.toLowerCase()

  // Validate space root and source category directory inside rootDir
  workspaceChild(rootDir, space, false)
  const fromDirRel = `${space}/${fromCategory}`
  const fromDirAbs = workspaceChild(rootDir, fromDirRel, false)

  let fromStat
  try {
    fromStat = await lstat(fromDirAbs)
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { movedCount: 0, updatedRefCount: 0, items: [] }
    }
    throw err
  }
  if (fromStat.isSymbolicLink()) {
    throw new Error('工作区不支持链接路径')
  }
  if (!fromStat.isDirectory()) {
    return { movedCount: 0, updatedRefCount: 0, items: [] }
  }

  const canonicalRoot = realpathSync(rootDir)
  const assetsRootAbs = path.resolve(canonicalRoot, 'assets')
  const { files, dirs } = await scanCategoryMarkdownFiles(rootDir, fromDirRel, fromDirAbs)

  // On Windows case-insensitive filesystems, perform a two-step sibling rename for every segment whose casing differs.
  if (isCaseOnlyRename) {
    const fromSegments = fromCategory.split('/')
    const toSegments = toCategory.split('/')
    let parentRel = space
    for (let i = 0; i < fromSegments.length; i += 1) {
      const fromSeg = fromSegments[i]
      const toSeg = toSegments[i]
      if (fromSeg !== toSeg) {
        const parentAbs = workspaceChild(rootDir, parentRel, false)
        const srcSegAbs = path.join(parentAbs, fromSeg)
        const dstSegAbs = path.join(parentAbs, toSeg)
        const tempSegAbs = path.join(parentAbs, `${fromSeg}.__kb_case_${randomUUID().slice(0, 8)}__`)
        await rename(srcSegAbs, tempSegAbs)
        try {
          await rename(tempSegAbs, dstSegAbs)
        } catch (err) {
          await rename(tempSegAbs, srcSegAbs).catch(() => {})
          throw err
        }
      }
      parentRel = `${parentRel}/${toSeg}`
    }
  }

  const items: Array<{ oldPath: string; newPath: string }> = []
  const failedItems: Array<{ oldPath: string; error: string }> = []
  const movedMap = new Map<string, string>()
  const nowIso = new Date().toISOString()

  for (const file of files) {
    try {
      const rawNewCategory =
        toCategory && file.subCategory
          ? `${toCategory}/${file.subCategory}`
          : toCategory || file.subCategory
      const newCategory = sanitizeCategoryPath(rawNewCategory)
      const targetDirRel = newCategory ? `${space}/${newCategory}` : space
      const targetDirAbs = workspaceChild(rootDir, targetDirRel, false)
      await mkdir(targetDirAbs, { recursive: true })

      const currentFileAbs = isCaseOnlyRename
        ? workspaceChild(
            rootDir,
            `${space}/${toCategory}${file.subCategory ? `/${file.subCategory}` : ''}/${file.fileName}`,
            false
          )
        : file.absPath

      const rawMarkdown = await readFile(currentFileAbs, 'utf8')
      const { frontMatter: rawFm, body } = parseEntryMarkdown(rawMarkdown)
      const fm = normalizeParsedFrontMatter(rawFm)

      let nextBody = body
      if (fm.attachment) {
        const nextAttachment = rewriteAttachmentPath(
          fm.attachment,
          path.dirname(currentFileAbs),
          targetDirAbs,
          assetsRootAbs
        )
        if (nextAttachment && nextAttachment !== fm.attachment) {
          nextBody = replaceInlineAttachmentInBody(nextBody, fm.attachment, nextAttachment)
          fm.attachment = nextAttachment
        }
      }

      fm.space = space
      fm.category = newCategory
      fm.updatedAt = nowIso

      const ext = path.extname(file.fileName)
      const base = path.basename(file.fileName, ext)
      let candidateName = file.fileName
      let candidateRel = `${targetDirRel}/${candidateName}`
      let candidateAbs = workspaceChild(rootDir, candidateRel, false)
      let suffix = 2
      while (existsSync(candidateAbs) && !isSameFilePath(currentFileAbs, candidateAbs)) {
        candidateName = `${base}-${suffix}${ext}`
        candidateRel = `${targetDirRel}/${candidateName}`
        candidateAbs = workspaceChild(rootDir, candidateRel, false)
        suffix += 1
      }

      const nextMarkdown = serializeEntryMarkdown(fm, nextBody)
      await atomicWriteUtf8(candidateAbs, nextMarkdown)
      if (!isSameFilePath(currentFileAbs, candidateAbs)) {
        await unlink(currentFileAbs)
      }

      items.push({ oldPath: file.oldRelPath, newPath: candidateRel })
      movedMap.set(file.oldRelPath, candidateRel)
    } catch (err) {
      failedItems.push({
        oldPath: file.oldRelPath,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  let updatedRefCount = 0
  const updatedRefPaths: string[] = []

  if (movedMap.size > 0) {
    const allMdFiles = await walkAllKbMarkdownFiles(rootDir)
    for (const relPath of allMdFiles) {
      let absPath: string
      try {
        absPath = workspaceChild(rootDir, relPath, false)
      } catch {
        continue
      }
      let rawMarkdown: string
      try {
        rawMarkdown = await readFile(absPath, 'utf8')
      } catch {
        continue
      }
      let fm
      try {
        const parsed = parseEntryMarkdown(rawMarkdown)
        fm = normalizeParsedFrontMatter(parsed.frontMatter)
      } catch {
        continue
      }

      const supersedesRes = remapPathList(fm.supersedes, movedMap)
      const relatedRes = remapPathList(fm.related, movedMap)
      const currentSupersededBy = fm.supersededBy ? normalizePosixPath(fm.supersededBy) : null
      const mappedSupersededBy = currentSupersededBy ? movedMap.get(currentSupersededBy) : undefined
      const supersededByChanged = Boolean(mappedSupersededBy && mappedSupersededBy !== fm.supersededBy)

      if (!supersedesRes.changed && !relatedRes.changed && !supersededByChanged) {
        continue
      }

      await updateEntryFrontMatterAtomic(rootDir, relPath, (currentFm) => {
        const nextSupersedes = remapPathList(currentFm.supersedes, movedMap).next
        const nextRelated = remapPathList(currentFm.related, movedMap).next
        const curSupBy = currentFm.supersededBy ? normalizePosixPath(currentFm.supersededBy) : null
        const nextSupersededBy =
          curSupBy && movedMap.has(curSupBy) ? movedMap.get(curSupBy)! : currentFm.supersededBy
        return {
          frontMatter: {
            ...currentFm,
            supersedes: nextSupersedes,
            supersededBy: nextSupersededBy,
            related: nextRelated,
            updatedAt: nowIso
          }
        }
      })

      updatedRefCount += 1
      updatedRefPaths.push(relPath)
    }
  }

  // Best-effort bottom-up cleanup of empty old directories under <rootDir>/<space>/<fromCategory>
  if (!isCaseOnlyRename) {
    const dirsBottomUp = [...new Set(dirs)].sort((a, b) => b.length - a.length)
    for (const dirAbs of dirsBottomUp) {
      try {
        await rmdir(dirAbs)
      } catch {
        // Ignore ENOTEMPTY / ENOENT / EBUSY
      }
    }
  }

  if (items.length > 0 || updatedRefPaths.length > 0) {
    const removedPaths = items.filter((item) => item.oldPath !== item.newPath).map((item) => item.oldPath)
    const addedOrUpdatedPaths = Array.from(new Set([...items.map((item) => item.newPath), ...updatedRefPaths]))
    await options?.onEntriesChanged?.({ removedPaths, addedOrUpdatedPaths })
  }

  return {
    movedCount: items.length,
    updatedRefCount,
    items,
    ...(failedItems.length > 0 ? { failedItems } : {})
  }
}

function transformEntryTags(tags: string[], fromTag: string, toTag: string): string[] {
  const seen = new Set<string>()
  const next: string[] = []
  for (const raw of tags) {
    const trimmed = String(raw ?? '').trim()
    if (!trimmed) continue
    const mapped = trimmed === fromTag ? toTag : trimmed
    if (!mapped || seen.has(mapped)) continue
    seen.add(mapped)
    next.push(mapped)
  }
  return next
}

/**
 * Rename, merge, or delete (when `toTag` is empty) a tag across all knowledge base Markdown entries.
 */
export async function renameOrMergeTag(
  rootDir: string,
  req: KbRenameTagRequest,
  options?: KbTagOrganizeOptions
): Promise<KbTagOrganizeResult> {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('知识库目录不能为空')
  }

  const rawFromTag = typeof req.fromTag === 'string' ? req.fromTag : ''
  const fromTag = rawFromTag.trim()
  if (!fromTag || fromTag.length > MAX_TAG_LENGTH || CONTROL_CHAR_RE.test(rawFromTag)) {
    throw new Error('原标签无效')
  }

  const rawToTag = typeof req.toTag === 'string' ? req.toTag : ''
  if (CONTROL_CHAR_RE.test(rawToTag)) {
    throw new Error('目标标签包含非法控制字符')
  }
  const toTag = rawToTag.trim()
  if (toTag.length > MAX_TAG_LENGTH) {
    throw new Error(`目标标签不能超过 ${MAX_TAG_LENGTH} 个字符`)
  }

  if (fromTag === toTag) {
    throw new Error('原标签与目标标签相同，无需修改')
  }

  const allMdFiles = await walkAllKbMarkdownFiles(rootDir)
  const updatedPaths: string[] = []
  const nowIso = new Date().toISOString()

  for (const relPath of allMdFiles) {
    let absPath: string
    try {
      absPath = workspaceChild(rootDir, relPath, false)
    } catch {
      continue
    }
    let rawMarkdown: string
    try {
      rawMarkdown = await readFile(absPath, 'utf8')
    } catch {
      continue
    }
    let fm
    try {
      const parsed = parseEntryMarkdown(rawMarkdown)
      fm = normalizeParsedFrontMatter(parsed.frontMatter)
    } catch {
      continue
    }

    if (!fm.tags.includes(fromTag)) {
      continue
    }

    await updateEntryFrontMatterAtomic(rootDir, relPath, (currentFm) => ({
      frontMatter: {
        ...currentFm,
        tags: transformEntryTags(currentFm.tags, fromTag, toTag),
        updatedAt: nowIso
      }
    }))

    updatedPaths.push(relPath)
  }

  if (updatedPaths.length > 0) {
    await options?.onEntriesChanged?.(updatedPaths)
  }

  return {
    updatedCount: updatedPaths.length,
    updatedPaths
  }
}
