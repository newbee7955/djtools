import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import {
  canonicalizeWinPath,
  isProtectedPathAsync,
  normalizeWinPath,
  type ProtectedPathOptions
} from '../../services/disk-cleaner/path-guard.ts'

function isInsideOrEqualWin(candidate: string, root: string): boolean {
  const c = candidate.toLowerCase()
  const r = root.toLowerCase()
  const rootNoSlash = r.length > 3 && r.endsWith('\\') ? r.slice(0, -1) : r
  return c === rootNoSlash || c.startsWith(rootNoSlash + '\\')
}

export async function validateAuthorizedRoot(
  rawDir: string,
  options: ProtectedPathOptions = {}
): Promise<{ normalized: string; canonical: string }> {
  const normalized = normalizeWinPath(rawDir)
  const st = await lstat(normalized)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('授权目录必须是普通本地文件夹，不能是符号链接')
  }
  if (await isProtectedPathAsync(normalized, options)) {
    throw new Error('该目录属于系统或应用受保护路径，禁止作为办公授权目录')
  }
  const canonical = normalizeWinPath(await realpath(normalized))
  if (await isProtectedPathAsync(canonical, options)) {
    throw new Error('该目录解析后落入受保护路径，禁止作为办公授权目录')
  }
  return { normalized, canonical }
}

/**
 * 校验目标路径必须位于用户已授权目录之一，且沿途不存在符号链接/目录联接逃逸，
 * 也未命中系统/应用保护路径。
 */
export async function assertPathInsideAuthorizedDirs(
  rawPath: string,
  authorizedDirs: readonly string[],
  options: ProtectedPathOptions = {}
): Promise<{ normalized: string; canonical: string; matchedRoot: string }> {
  if (!Array.isArray(authorizedDirs) || authorizedDirs.length === 0) {
    throw new Error('尚未添加任何办公授权目录，请先在权限设置中添加目录')
  }
  const normalized = normalizeWinPath(rawPath)
  if (await isProtectedPathAsync(normalized, options)) {
    throw new Error(`路径命中受保护位置，禁止访问：${normalized}`)
  }

  let matchedRoot: string | null = null
  let matchedCanonicalRoot: string | null = null

  for (const root of authorizedDirs) {
    try {
      const normRoot = normalizeWinPath(root)
      if (isInsideOrEqualWin(normalized, normRoot)) {
        matchedRoot = normRoot
        matchedCanonicalRoot = normalizeWinPath(await realpath(normRoot))
        break
      }
    } catch {
      // Ignore stale or invalid root
    }
  }

  if (!matchedRoot || !matchedCanonicalRoot) {
    throw new Error(`路径不在已授权的办公目录内：${normalized}`)
  }

  // 逐段检查已存在路径节点，防止中间目录通过 symlink/junction 逃逸
  const rel = path.win32.relative(matchedRoot, normalized)
  if (rel.startsWith('..') || path.win32.isAbsolute(rel)) {
    throw new Error('路径超出授权目录范围')
  }
  if (rel.length > 0) {
    const parts = rel.split('\\').filter(Boolean)
    let cur = matchedRoot
    for (const seg of parts) {
      cur = path.win32.join(cur, seg)
      try {
        const st = await lstat(cur)
        if (st.isSymbolicLink()) {
          throw new Error(`检测到符号链接或目录联接，已拒绝访问：${cur}`)
        }
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          break
        }
        throw err
      }
    }
  }

  const canonical = await canonicalizeWinPath(normalized)
  if (!isInsideOrEqualWin(canonical, matchedCanonicalRoot)) {
    throw new Error(`路径真实位置逃逸出授权目录：${normalized}`)
  }
  if (await isProtectedPathAsync(canonical, options)) {
    throw new Error(`路径真实位置命中受保护目录：${normalized}`)
  }

  return { normalized, canonical, matchedRoot }
}

export function mergeAuthorizedDirs(base: readonly string[], extraDir?: string): string[] {
  const trimmed = extraDir?.trim()
  if (!trimmed) return [...base]
  const lower = trimmed.toLowerCase()
  if (base.some((d) => d.toLowerCase() === lower)) {
    return [trimmed, ...base.filter((d) => d.toLowerCase() !== lower)]
  }
  return [trimmed, ...base]
}
