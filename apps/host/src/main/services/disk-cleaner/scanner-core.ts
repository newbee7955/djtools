import { lstat, opendir, readdir } from 'node:fs/promises'
import path from 'node:path'
import type { DiskCleanRuleHit, DiskDirNode } from '@doujiao/plugin-sdk'
import { CLEAN_RULES, expandEnvAndWildcards, type CleanRule } from './rules.ts'

export interface ScannedLargeFileRaw {
  path: string
  name: string
  sizeBytes: number
  mtimeMs: number
  extension: string
  hasSiblingExtractedDir: boolean
}

export interface ScanProgressSample {
  currentPath: string
  scannedFiles: number
  scannedBytes: number
  inaccessibleDirs: number
}

export interface FullScanOptions {
  rootDir: string
  minFileBytes: number
  maxLargeFiles?: number
  maxTreeDepth?: number
  maxChildrenPerNode?: number
  skipRoots?: string[]
  progressIntervalMs?: number
  signal?: AbortSignal
  onProgress?: (sample: ScanProgressSample) => void
}

export interface FullScanOutput {
  largeFiles: ScannedLargeFileRaw[]
  dirTree: DiskDirNode[]
  scannedFiles: number
  scannedBytes: number
  inaccessibleDirs: number
  cancelled: boolean
  durationMs: number
}

const ARCHIVE_EXTS = new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.xz', '.bz2'])

function normalizeSkipSet(skipRoots: string[] = []): Set<string> {
  const out = new Set<string>()
  for (const r of skipRoots) {
    if (!r) continue
    const norm = path.win32.resolve(r).toLowerCase()
    out.add(norm.length > 3 && norm.endsWith('\\') ? norm.slice(0, -1) : norm)
  }
  return out
}

function shouldSkipPath(fullPathLower: string, skipSet: Set<string>): boolean {
  if (skipSet.has(fullPathLower)) return true
  for (const skip of skipSet) {
    if (fullPathLower.startsWith(skip + '\\')) return true
  }
  return false
}

/**
 * 统计单个文件或目录的大小和文件数（绝不跟随符号链接或目录联接）。
 */
export async function measurePathSize(
  targetPath: string,
  options: { olderThanDays?: number; filePattern?: string; nowMs?: number; signal?: AbortSignal } = {},
): Promise<{ sizeBytes: number; fileCount: number; inaccessibleDirs: number }> {
  let sizeBytes = 0
  let fileCount = 0
  let inaccessibleDirs = 0

  const nowMs = options.nowMs ?? Date.now()
  const cutoffMs =
    typeof options.olderThanDays === 'number' && options.olderThanDays > 0
      ? nowMs - options.olderThanDays * 24 * 60 * 60 * 1000
      : null
  const fileRe = options.filePattern ? new RegExp(options.filePattern, 'i') : null

  async function walk(cur: string): Promise<void> {
    if (options.signal?.aborted) return
    let st
    try {
      st = await lstat(cur)
    } catch {
      inaccessibleDirs += 1
      return
    }
    if (st.isSymbolicLink()) return
    if (!st.isDirectory()) {
      if (cutoffMs !== null && st.mtimeMs > cutoffMs) return
      if (fileRe && !fileRe.test(path.win32.basename(cur))) return
      sizeBytes += st.size
      fileCount += 1
      return
    }

    let handle
    try {
      handle = await opendir(cur)
    } catch {
      inaccessibleDirs += 1
      return
    }

    try {
      for await (const entry of handle) {
        if (options.signal?.aborted) break
        await walk(path.win32.join(cur, entry.name))
      }
    } catch {
      inaccessibleDirs += 1
    }
  }

  await walk(targetPath)
  return { sizeBytes, fileCount, inaccessibleDirs }
}

/**
 * 发现用户目录下超过 90 天未修改的 node_modules（限深度 5，跳过 AppData / 系统隐藏目录 / 符号链接）。
 */
async function detectIdleNodeModules(
  userProfile: string,
  nowMs: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const found: string[] = []
  const cutoffMs = nowMs - 90 * 24 * 60 * 60 * 1000
  const skipNames = new Set(['appdata', '.git', '.cache', '.gradle', '.m2', '.cargo', '.nuget', 'onedrive'])

  async function walk(dir: string, depth: number): Promise<void> {
    if (signal?.aborted || depth > 5) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (signal?.aborted) return
      const lower = entry.name.toLowerCase()
      if (skipNames.has(lower)) continue
      const full = path.win32.join(dir, entry.name)
      let st
      try {
        st = await lstat(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink() || !st.isDirectory()) continue
      if (lower === 'node_modules') {
        if (st.mtimeMs < cutoffMs) found.push(full)
        continue // 不进入 node_modules 内部嵌套搜索
      }
      await walk(full, depth + 1)
    }
  }

  await walk(userProfile, 0)
  return found
}

/**
 * 发现 JetBrains 历史旧版本目录（按产品前缀分组，保留最新版本，其余旧版本列出）。
 */
async function detectJetBrainsOldVersions(localAppData: string): Promise<string[]> {
  const jbRoot = path.win32.join(localAppData, 'JetBrains')
  let entries
  try {
    entries = await readdir(jbRoot, { withFileTypes: true })
  } catch {
    return []
  }

  const groups = new Map<string, Array<{ name: string; full: string }>>()
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const match = /^([A-Za-z]+)([0-9]+\.[0-9]+.*)$/.exec(entry.name)
    if (!match) continue
    const product = match[1].toLowerCase()
    const full = path.win32.join(jbRoot, entry.name)
    try {
      const st = await lstat(full)
      if (st.isSymbolicLink()) continue
    } catch {
      continue
    }
    const list = groups.get(product) ?? []
    list.push({ name: entry.name, full })
    groups.set(product, list)
  }

  const oldDirs: string[] = []
  for (const list of groups.values()) {
    if (list.length <= 1) continue
    list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    // 除最后一个（最新版）外均为历史旧版本
    for (let i = 0; i < list.length - 1; i++) {
      oldDirs.push(list[i].full)
    }
  }
  return oldDirs
}

export interface Phase1ScanOptions {
  rules?: CleanRule[]
  env?: Record<string, string | undefined>
  runningProcesses?: Set<string>
  recycleBinBytes?: number
  recycleBinCount?: number
  signal?: AbortSignal
  nowMs?: number
}

/**
 * 第一阶段扫描：遍历内置规则路径，快速计算各类已知缓存大小、文件数与进程占用状态。
 */
export async function scanRulesPhase(options: Phase1ScanOptions = {}): Promise<{
  hits: DiskCleanRuleHit[]
  durationMs: number
  matchedPathToRule: Map<string, CleanRule>
}> {
  const t0 = Date.now()
  const rules = options.rules ?? CLEAN_RULES
  const env = options.env ?? process.env
  const running = options.runningProcesses ?? new Set<string>()
  const nowMs = options.nowMs ?? Date.now()
  const hits: DiskCleanRuleHit[] = []
  const matchedPathToRule = new Map<string, CleanRule>()

  for (const rule of rules) {
    if (options.signal?.aborted) break

    let matchedPaths: string[] = []
    if (rule.specialDetector === 'idle-node-modules') {
      const profile = env.USERPROFILE
      if (profile) matchedPaths = await detectIdleNodeModules(profile, nowMs, options.signal)
    } else if (rule.specialDetector === 'jetbrains-old-versions') {
      const local = env.LOCALAPPDATA
      if (local) matchedPaths = await detectJetBrainsOldVersions(local)
    } else if (rule.paths.length > 0) {
      matchedPaths = await expandEnvAndWildcards(rule.paths, env)
    }

    let sizeBytes = 0
    let fileCount = 0

    if (rule.clean.kind === 'recycle-bin') {
      sizeBytes = options.recycleBinBytes ?? 0
      fileCount = options.recycleBinCount ?? 0
    } else {
      // 受保护/仅指引规则永远不会被自动清理，跳过递归测量避免 Installer/Prefetch 等
      // 大目录拖慢第一阶段扫描；但仍登记 matchedPathToRule 供大文件归类
      const skipMeasure = rule.risk === 'protected' || rule.clean.kind === 'guide'
      const measureOpts =
        rule.clean.kind === 'contents'
          ? {
              olderThanDays: rule.clean.olderThanDays,
              filePattern: rule.clean.filePattern,
              nowMs,
              signal: options.signal,
            }
          : { nowMs, signal: options.signal }

      for (const p of matchedPaths) {
        matchedPathToRule.set(p.toLowerCase(), rule)
        if (skipMeasure) continue
        if (options.signal?.aborted) break
        const m = await measurePathSize(p, measureOpts)
        sizeBytes += m.sizeBytes
        fileCount += m.fileCount
      }
    }

    const lockedByRunning = (rule.lockedBy ?? []).filter((proc) => running.has(proc.toLowerCase()))

    // 规则路径不存在且不是提权无路径项（如 WinSxS）或回收站时，仍然跳过 0 字节无路径项，避免列表太杂
    const isAlwaysShown =
      rule.clean.kind === 'recycle-bin' ||
      (rule.clean.kind === 'elevated' && rule.clean.action === 'component-cleanup')
    if (!isAlwaysShown && matchedPaths.length === 0 && sizeBytes === 0) {
      continue
    }

    const defaultChecked =
      rule.risk === 'safe' &&
      lockedByRunning.length === 0 &&
      rule.clean.kind !== 'guide' &&
      rule.clean.kind !== 'elevated' &&
      sizeBytes > 0

    hits.push({
      id: rule.id,
      name: rule.name,
      category: rule.category,
      risk: rule.risk,
      cleanKind: rule.clean.kind,
      elevatedActionId: rule.clean.kind === 'elevated' ? rule.clean.action : undefined,
      sizeBytes,
      fileCount,
      matchedPaths,
      lockedByRunning,
      reason: rule.reason,
      guideSteps: rule.clean.kind === 'guide' ? rule.clean.steps : undefined,
      openSettingTarget: rule.clean.kind === 'guide' ? rule.clean.openTarget : undefined,
      defaultChecked,
      available: lockedByRunning.length === 0,
      unavailableReason:
        lockedByRunning.length > 0 ? `请先关闭 ${lockedByRunning.join(' / ')}` : undefined,
    })
  }

  return { hits, durationMs: Date.now() - t0, matchedPathToRule }
}

/**
 * 第二阶段扫描核心（纯 TS 可单测）：遍历目录树，不跟随链接、跳过 OneDrive、产出 Top N 大文件与目录占用树。
 */
export async function scanDriveDirectory(options: FullScanOptions): Promise<FullScanOutput> {
  const t0 = Date.now()
  const maxLargeFiles = options.maxLargeFiles ?? 200
  const maxTreeDepth = options.maxTreeDepth ?? 4
  const maxChildrenPerNode = options.maxChildrenPerNode ?? 30
  const progressIntervalMs = options.progressIntervalMs ?? 250
  const skipSet = normalizeSkipSet(options.skipRoots)

  const largeFiles: ScannedLargeFileRaw[] = []
  let minTrackedSize = options.minFileBytes
  let scannedFiles = 0
  let scannedBytes = 0
  let inaccessibleDirs = 0
  let lastProgressAt = 0

  function recordLargeFile(item: ScannedLargeFileRaw): void {
    if (item.sizeBytes < minTrackedSize) return
    largeFiles.push(item)
    largeFiles.sort((a, b) => b.sizeBytes - a.sizeBytes)
    if (largeFiles.length > maxLargeFiles) {
      largeFiles.length = maxLargeFiles
      minTrackedSize = Math.max(options.minFileBytes, largeFiles[largeFiles.length - 1].sizeBytes)
    }
  }

  function emitProgress(currentPath: string, force = false): void {
    if (!options.onProgress) return
    const now = Date.now()
    if (force || now - lastProgressAt >= progressIntervalMs) {
      lastProgressAt = now
      options.onProgress({
        currentPath,
        scannedFiles,
        scannedBytes,
        inaccessibleDirs,
      })
    }
  }

  async function walk(dirPath: string, depth: number): Promise<DiskDirNode | null> {
    if (options.signal?.aborted) return null
    const lower = dirPath.toLowerCase()
    if (depth > 0 && shouldSkipPath(lower, skipSet)) return null

    emitProgress(dirPath)

    let handle
    try {
      handle = await opendir(dirPath)
    } catch {
      inaccessibleDirs += 1
      return null
    }

    const dirNamesLower = new Set<string>()
    const pendingArchives: Array<{
      full: string
      name: string
      stemLower: string
      sizeBytes: number
      mtimeMs: number
      ext: string
    }> = []
    const childDirs: string[] = []

    let ownSize = 0
    let ownFileCount = 0

    try {
      for await (const entry of handle) {
        if (options.signal?.aborted) break
        const full = path.win32.join(dirPath, entry.name)
        const fullLower = full.toLowerCase()
        if (shouldSkipPath(fullLower, skipSet)) continue

        let st
        try {
          st = await lstat(full)
        } catch {
          inaccessibleDirs += 1
          continue
        }

        // 绝不进入符号链接或目录联接
        if (st.isSymbolicLink()) continue

        if (st.isDirectory()) {
          dirNamesLower.add(entry.name.toLowerCase())
          childDirs.push(full)
        } else if (st.isFile()) {
          scannedFiles += 1
          scannedBytes += st.size
          ownSize += st.size
          ownFileCount += 1

          if (st.size >= minTrackedSize) {
            const ext = path.win32.extname(entry.name).toLowerCase()
            if (ARCHIVE_EXTS.has(ext)) {
              const stemLower = entry.name.slice(0, entry.name.length - ext.length).toLowerCase()
              pendingArchives.push({
                full,
                name: entry.name,
                stemLower,
                sizeBytes: st.size,
                mtimeMs: st.mtimeMs,
                ext,
              })
            } else {
              recordLargeFile({
                path: full,
                name: entry.name,
                sizeBytes: st.size,
                mtimeMs: st.mtimeMs,
                extension: ext,
                hasSiblingExtractedDir: false,
              })
            }
          }
        }
      }
    } catch {
      inaccessibleDirs += 1
    }

    // 同一目录遍历完成后再判定压缩包是否存在同名已解压目录
    for (const arc of pendingArchives) {
      recordLargeFile({
        path: arc.full,
        name: arc.name,
        sizeBytes: arc.sizeBytes,
        mtimeMs: arc.mtimeMs,
        extension: arc.ext,
        hasSiblingExtractedDir: dirNamesLower.has(arc.stemLower),
      })
    }

    const childNodes: DiskDirNode[] = []
    for (const sub of childDirs) {
      if (options.signal?.aborted) break
      const childNode = await walk(sub, depth + 1)
      if (!childNode) continue
      ownSize += childNode.sizeBytes
      ownFileCount += childNode.fileCount
      if (depth < maxTreeDepth) {
        childNodes.push(childNode)
      }
    }

    childNodes.sort((a, b) => b.sizeBytes - a.sizeBytes)
    if (childNodes.length > maxChildrenPerNode) {
      childNodes.length = maxChildrenPerNode
    }

    return {
      name: path.win32.basename(dirPath) || dirPath,
      displayPath: dirPath,
      sizeBytes: ownSize,
      fileCount: ownFileCount,
      children: depth < maxTreeDepth ? childNodes : [],
    }
  }

  const rootNode = await walk(options.rootDir, 0)
  emitProgress(options.rootDir, true)

  return {
    largeFiles,
    dirTree: rootNode ? rootNode.children : [],
    scannedFiles,
    scannedBytes,
    inaccessibleDirs,
    cancelled: Boolean(options.signal?.aborted),
    durationMs: Date.now() - t0,
  }
}

export function getOneDriveSkipRoots(env: Record<string, string | undefined> = process.env): string[] {
  const roots = [env.OneDrive, env.OneDriveCommercial, env.OneDriveConsumer].filter(
    (p): p is string => Boolean(p && p.trim()),
  )
  return Array.from(new Set(roots))
}
