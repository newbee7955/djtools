import { lstat, opendir, realpath, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'

const DRIVE_PATH_RE = /^[a-zA-Z]:(?:\\|$)/
const RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const SHORT_PROTECTED_ROOT_SEGMENTS = new Set([
  'progra~1',
  'progra~2',
  'progra~3',
  'window~1',
  'system~1',
])

// 系统盘根目录下整棵受保护的系统/恢复目录（其内容同样禁止经通用清理删除）
const PROTECTED_SYSTEM_ROOT_SEGMENTS = new Set([
  'windows.old',
  '$winreagent',
  'config.msi',
  'perflogs',
  '$windows.~bt',
  '$windows.~ws',
])

export interface ProtectedPathOptions {
  userDataDir?: string
  systemDrive?: string
  // 当前用户主目录（%USERPROFILE%）：其本身受保护，内部缓存仍可清理。
  // 主目录被重定向到非系统盘或非 \Users 路径时（企业漫游配置场景）同样生效。
  userProfileDir?: string
}

export interface SafeDeleteOptions {
  keepRootDir?: boolean
  olderThanDays?: number
  nowMs?: number
  signal?: AbortSignal
  userDataDir?: string
  systemDrive?: string
  userProfileDir?: string
}

export interface SafeDeleteSkipped {
  path: string
  reason: string
}

export interface SafeDeleteResult {
  deletedFiles: number
  deletedDirs: number
  freedBytes: number
  skipped: SafeDeleteSkipped[]
  errors: string[]
  aborted: boolean
}

/**
 * 规范化 Windows 绝对路径：剥离 \\?\ 前缀、禁止 UNC / 相对路径 / ADS / 尾部点或空格。
 */
export function normalizeWinPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) throw new Error('无效路径')
  if (/[\x00-\x1f]/.test(rawPath)) throw new Error('路径包含非法字符')
  if (/^\s/.test(rawPath)) throw new Error('路径不能以空白开头')

  // 拒绝 UNC 及 \\?\UNC\ 路径
  if (/^(?:\\\\|\/\/)\?\\unc\\/i.test(rawPath) || /^(?:\\\\|\/\/)(?!\?\\|\.\\)/.test(rawPath)) {
    throw new Error('不允许操作网络 UNC 路径')
  }

  let cleaned = rawPath.replace(/\//g, '\\')
  if (/^\\\\[?.]\\/.test(cleaned)) {
    cleaned = cleaned.slice(4)
  }

  if (!DRIVE_PATH_RE.test(cleaned)) {
    throw new Error('仅支持带盘符的本地绝对路径')
  }

  // 检查盘符之后的每一段是否包含 .. 穿越、ADS(:) 或危险尾随点/空格
  const withoutDrive = cleaned.slice(2)
  const rawSegments = withoutDrive.split('\\').filter((s) => s.length > 0)
  for (const seg of rawSegments) {
    if (seg === '..') {
      throw new Error('路径不允许包含 .. 目录穿越')
    }
    if (seg === '.') continue
    if (seg.includes(':') || /[<>"|?*]/.test(seg)) {
      throw new Error(`路径段包含非法字符: ${seg}`)
    }
    if (/[. ]$/.test(seg)) {
      throw new Error(`路径段不能以点或空格结尾: ${seg}`)
    }
    if (RESERVED_DEVICE_RE.test(seg)) {
      throw new Error(`路径段为系统保留设备名: ${seg}`)
    }
  }

  const resolved = path.win32.resolve(cleaned)
  if (!DRIVE_PATH_RE.test(resolved)) {
    throw new Error('规范化后路径无效')
  }
  // 大写盘符，去除非根目录尾部反斜杠
  const driveUpper = resolved[0].toUpperCase() + resolved.slice(1)
  return driveUpper.length > 3 && driveUpper.endsWith('\\') ? driveUpper.slice(0, -1) : driveUpper
}

function isSameOrInside(candidateLower: string, rootLower: string): boolean {
  const normRoot = rootLower.endsWith('\\') ? rootLower.slice(0, -1) : rootLower
  return candidateLower === normRoot || candidateLower.startsWith(normRoot + '\\')
}

function checkProtectedNormalized(normalized: string, options: ProtectedPathOptions = {}): boolean {
  const lower = normalized.toLowerCase()
  const sysDrive = (options.systemDrive || process.env.SystemDrive || 'C:').slice(0, 2).toLowerCase()

  // 任意盘符根目录
  if (/^[a-z]:\\?$/.test(lower)) return true

  // 任意盘符上的回收站、系统卷信息、虚拟内存/休眠文件
  const afterDrive = lower.slice(3) // 去掉 "c:\"
  const firstSeg = afterDrive.split('\\')[0]
  if (
    firstSeg === '$recycle.bin' ||
    firstSeg === 'system volume information' ||
    firstSeg === 'pagefile.sys' ||
    firstSeg === 'swapfile.sys' ||
    firstSeg === 'hiberfil.sys' ||
    firstSeg === 'bootmgr' ||
    firstSeg === 'recovery'
  ) {
    return true
  }

  // 任意盘符的 Users 根目录及每个用户目录本身受保护（<Drive>:\Users 与 <Drive>:\Users\<name>；
  // 用户配置重定向到非系统盘时同样生效，目录内部缓存仍可清理）
  {
    const segments = afterDrive.split('\\').filter(Boolean)
    if (segments[0] === 'users' && segments.length <= 2) return true
  }

  // 系统盘核心保护目录及 8.3 短名别名
  if (lower.startsWith(sysDrive + '\\')) {
    if (SHORT_PROTECTED_ROOT_SEGMENTS.has(firstSeg)) return true
    if (PROTECTED_SYSTEM_ROOT_SEGMENTS.has(firstSeg)) return true

    const protectedRoots = [
      `${sysDrive}\\windows`,
      `${sysDrive}\\program files`,
      `${sysDrive}\\program files (x86)`,
      `${sysDrive}\\programdata\\microsoft`,
    ]
    for (const root of protectedRoots) {
      if (isSameOrInside(lower, root)) return true
    }

    // C:\ProgramData 根目录本身保护（允许其下已知非 Microsoft 缓存子目录）
    if (lower === `${sysDrive}\\programdata`) return true
  }

  // 当前用户主目录本身保护（任意盘符/任意位置，如 D:\Home\Alice）；内部缓存目录仍可清理
  if (options.userProfileDir) {
    try {
      const profile = normalizeWinPath(options.userProfileDir).toLowerCase()
      if (lower === profile) return true
    } catch {
      return true
    }
  }

  // 豆角工具箱自身 userData 保护
  if (options.userDataDir) {
    try {
      const ud = normalizeWinPath(options.userDataDir).toLowerCase()
      if (isSameOrInside(lower, ud)) return true
    } catch {
      return true
    }
  }

  return false
}

/**
 * 同步判断路径是否命中系统保护名单。任意非法/UNC/穿越路径均按受保护处理（返回 true）。
 */
export function isProtectedPath(rawPath: string, options: ProtectedPathOptions = {}): boolean {
  try {
    const normalized = normalizeWinPath(rawPath)
    return checkProtectedNormalized(normalized, options)
  } catch {
    return true
  }
}

/**
 * 异步规范化：尝试通过 realpath.native 展开 8.3 短名及真实路径，再校验保护名单。
 */
export async function canonicalizeWinPath(rawPath: string): Promise<string> {
  const normalized = normalizeWinPath(rawPath)
  try {
    const real = await realpath(normalized)
    return normalizeWinPath(real)
  } catch {
    // 若目标尚不存在，向上找最近的已存在祖先解析 8.3 短名
    const suffix: string[] = []
    let cur = normalized
    while (cur.length > 3) {
      const parent = path.win32.dirname(cur)
      if (parent === cur) break
      suffix.unshift(path.win32.basename(cur))
      cur = parent
      try {
        const realAncestor = await realpath(cur)
        return normalizeWinPath(path.win32.join(realAncestor, ...suffix))
      } catch {
        // continue walking up
      }
    }
    return normalized
  }
}

export async function isProtectedPathAsync(rawPath: string, options: ProtectedPathOptions = {}): Promise<boolean> {
  if (isProtectedPath(rawPath, options)) return true
  try {
    const canonical = await canonicalizeWinPath(rawPath)
    return checkProtectedNormalized(canonical, options)
  } catch {
    return true
  }
}

/**
 * 检测目标是否为符号链接或 NTFS 目录联接（Junction）。
 */
export async function isReparseOrLink(targetPath: string): Promise<boolean> {
  try {
    const st = await lstat(targetPath)
    return st.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * 删除大文件前复核：大小、修改时间未变化且未变成符号链接。
 */
export async function verifyFileUnchanged(
  targetPath: string,
  expected: { size: number; mtimeMs: number },
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const st = await lstat(targetPath)
    if (st.isSymbolicLink()) {
      return { ok: false, reason: '目标已变为符号链接或目录联接，已跳过' }
    }
    if (!st.isFile()) {
      return { ok: false, reason: '目标类型已变化，已跳过' }
    }
    if (st.size !== expected.size || Math.abs(st.mtimeMs - expected.mtimeMs) > 2) {
      return { ok: false, reason: '文件已变化，已跳过' }
    }
    return { ok: true }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { ok: false, reason: '文件已不存在' }
    return { ok: false, reason: `无法访问文件 (${code ?? 'UNKNOWN'})` }
  }
}

async function removeLinkOnly(linkPath: string): Promise<void> {
  try {
    await unlink(linkPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'EPERM' || code === 'EISDIR' || code === 'EACCES') {
      // Windows NTFS 目录联接需用 rmdir 仅移除联接本身，不会删除目标目录内容
      await rmdir(linkPath)
      return
    }
    throw err
  }
}

function formatFsErrorReason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException)?.code
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
    return '文件正被占用或无权限'
  }
  if (code === 'ENOENT') return '文件已不存在'
  return `删除失败 (${code ?? (err instanceof Error ? err.message : '未知错误')})`
}

/**
 * 自写安全递归删除：每层先 lstat，遇到符号链接/目录联接只删链接本身绝不跟随，不使用 fs.rm({ recursive })。
 */
export async function safeDeletePath(
  targetPath: string,
  options: SafeDeleteOptions = {},
): Promise<SafeDeleteResult> {
  const result: SafeDeleteResult = {
    deletedFiles: 0,
    deletedDirs: 0,
    freedBytes: 0,
    skipped: [],
    errors: [],
    aborted: false,
  }

  const protectedOpts: ProtectedPathOptions = {
    userDataDir: options.userDataDir,
    systemDrive: options.systemDrive,
    userProfileDir: options.userProfileDir,
  }

  let normalized: string
  try {
    normalized = normalizeWinPath(targetPath)
  } catch (err) {
    result.errors.push(err instanceof Error ? err.message : '路径非法')
    return result
  }

  if (await isProtectedPathAsync(normalized, protectedOpts)) {
    result.skipped.push({ path: normalized, reason: '命中系统保护名单，禁止删除' })
    return result
  }

  const nowMs = options.nowMs ?? Date.now()
  const cutoffMs =
    typeof options.olderThanDays === 'number' && options.olderThanDays > 0
      ? nowMs - options.olderThanDays * 24 * 60 * 60 * 1000
      : null

  // 清理根的真实路径（TOCTOU  containment 复核基准）：子目录解析后必须仍位于此根内
  let rootRealLower = normalized.toLowerCase()
  try {
    rootRealLower = normalizeWinPath(await realpath(normalized)).toLowerCase()
  } catch {
    // 根尚不存在时保持字面路径，walk 内 lstat 会返回 ENOENT 直接结束
  }

  async function walk(current: string, isRoot: boolean): Promise<boolean> {
    if (options.signal?.aborted) {
      result.aborted = true
      return false
    }

    let st
    try {
      st = await lstat(current)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') return true
      result.skipped.push({ path: current, reason: formatFsErrorReason(err) })
      return false
    }

    if (st.isSymbolicLink()) {
      // 绝不进入链接指向的目标，仅移除链接本身
      if (isRoot && options.keepRootDir) {
        result.skipped.push({ path: current, reason: '目标为符号链接/目录联接，不进入清理' })
        return false
      }
      try {
        await removeLinkOnly(current)
        result.deletedFiles += 1
        return true
      } catch (err) {
        result.skipped.push({ path: current, reason: formatFsErrorReason(err) })
        return false
      }
    }

    if (!st.isDirectory()) {
      if (cutoffMs !== null && st.mtimeMs > cutoffMs) {
        return false
      }
      try {
        await unlink(current)
        result.deletedFiles += 1
        result.freedBytes += st.size
        return true
      } catch (err) {
        result.skipped.push({ path: current, reason: formatFsErrorReason(err) })
        return false
      }
    }

    // 目录：逐项遍历
    let allChildrenRemoved = true
    let dirHandle
    try {
      dirHandle = await opendir(current)
    } catch (err) {
      result.skipped.push({ path: current, reason: formatFsErrorReason(err) })
      return false
    }

    // TOCTOU 复核：opendir 后重新 lstat + realpath containment，
    // 防止「lstat 非链接 → opendir」之间目录被替换为联接后跟随到根外目录
    try {
      const rechecked = await lstat(current)
      if (rechecked.isSymbolicLink()) {
        try {
          dirHandle.close()
        } catch {}
        if (isRoot && options.keepRootDir) {
          result.skipped.push({ path: current, reason: '目标为符号链接/目录联接，不进入清理' })
          return false
        }
        await removeLinkOnly(current)
        result.deletedFiles += 1
        return true
      }
      const realCurrent = normalizeWinPath(await realpath(current)).toLowerCase()
      if (realCurrent !== rootRealLower && !realCurrent.startsWith(rootRealLower + '\\')) {
        try {
          dirHandle.close()
        } catch {}
        result.skipped.push({ path: current, reason: '路径解析后位于清理根目录之外，已跳过' })
        return false
      }
    } catch (err) {
      try {
        dirHandle.close()
      } catch {}
      result.skipped.push({ path: current, reason: formatFsErrorReason(err) })
      return false
    }

    try {
      for await (const entry of dirHandle) {
        if (options.signal?.aborted) {
          result.aborted = true
          allChildrenRemoved = false
          break
        }
        const childPath = path.win32.join(current, entry.name)
        const removed = await walk(childPath, false)
        if (!removed) allChildrenRemoved = false
      }
    } catch (err) {
      allChildrenRemoved = false
      result.skipped.push({ path: current, reason: formatFsErrorReason(err) })
    }

    if (isRoot && options.keepRootDir) {
      return allChildrenRemoved
    }

    if (allChildrenRemoved && !result.aborted) {
      try {
        await rmdir(current)
        result.deletedDirs += 1
        return true
      } catch {
        return false
      }
    }
    return false
  }

  await walk(normalized, true)
  return result
}
