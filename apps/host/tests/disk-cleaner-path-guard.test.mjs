import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeWinPath,
  isProtectedPath,
  isProtectedPathAsync,
  isReparseOrLink,
  verifyFileUnchanged,
  safeDeletePath,
} from '../src/main/services/disk-cleaner/path-guard.ts'

test('isProtectedPath blocks Windows system dirs, traversal, prefixes, UNC, 8.3 aliases, trailing dots/spaces, and userData', () => {
  const opts = { userDataDir: 'C:\\Users\\Alice\\AppData\\Roaming\\doujiao', systemDrive: 'C:' }
  const blocked = [
    'C:\\',
    'c:\\windows',
    'C:\\Windows\\System32\\cmd.exe',
    '\\\\?\\C:\\Windows\\Temp\\a.tmp',
    'C:/Program Files/App/x.dll',
    'C:\\Program Files (x86)\\Foo',
    'C:\\PROGRA~1\\App\\file.exe',
    'C:\\PROGRA~2\\App\\file.exe',
    'C:\\WINDOW~1\\System32',
    'C:\\Users\\Alice\\Downloads\\..\\..\\Windows\\System32',
    'C:\\ProgramData\\Microsoft\\Windows\\Caches',
    'C:\\ProgramData',
    'C:\\System Volume Information\\x',
    'C:\\$Recycle.Bin\\S-1-5-21\\a',
    'C:\\pagefile.sys',
    'C:\\swapfile.sys',
    'C:\\hiberfil.sys',
    'C:\\Users',
    'C:\\Users\\Alice',
    'C:\\Users\\Alice\\AppData\\Roaming\\doujiao\\config.json',
    '\\\\server\\share\\file.txt',
    '\\\\?\\UNC\\server\\share\\file.txt',
    'C:\\Users\\Alice\\Temp\\evil.',
    'C:\\Users\\Alice\\Temp\\evil ',
    'C:\\Users\\Alice\\Temp\\file.txt:ads',
  ]
  for (const p of blocked) {
    assert.equal(isProtectedPath(p, opts), true, `Expected protected: ${p}`)
  }

  const allowed = [
    'C:\\Users\\Alice\\AppData\\Local\\Temp\\foo.tmp',
    'C:\\Users\\Alice\\Downloads\\setup.exe',
    'D:\\Work\\cache\\a.bin',
  ]
  for (const p of allowed) {
    assert.equal(isProtectedPath(p, opts), false, `Expected allowed: ${p}`)
  }
})

test('normalizeWinPath strips \\\\?\\ prefix and normalizes slashes', () => {
  assert.equal(normalizeWinPath('\\\\?\\C:/Users/Alice/Downloads/a.zip'), 'C:\\Users\\Alice\\Downloads\\a.zip')
  assert.throws(() => normalizeWinPath('\\\\server\\share\\x'))
  assert.throws(() => normalizeWinPath('relative\\path'))
  assert.throws(() => normalizeWinPath('C:\\Temp\\bad.'))
  assert.throws(() => normalizeWinPath('C:\\Temp\\bad '))
})

test('safeDeletePath never follows junctions or symlinks and preserves junction target', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-pg-'))
  try {
    const cacheDir = join(base, 'cache')
    const outsideTarget = join(base, 'precious-outside')
    await mkdir(cacheDir, { recursive: true })
    await mkdir(outsideTarget, { recursive: true })
    await writeFile(join(outsideTarget, 'keep.txt'), 'do-not-delete')
    await writeFile(join(cacheDir, 'normal.tmp'), 'bye')

    const junctionPath = join(cacheDir, 'linked-out')
    await symlink(outsideTarget, junctionPath, 'junction')
    assert.equal(await isReparseOrLink(junctionPath), true)

    const result = await safeDeletePath(cacheDir, { keepRootDir: true })
    assert.equal(result.deletedFiles >= 1, true)

    // The outside target and its file MUST remain completely untouched!
    const kept = await stat(join(outsideTarget, 'keep.txt'))
    assert.equal(kept.isFile(), true)
    // The junction itself was removed without descending into target
    await assert.rejects(() => stat(junctionPath))
    // Root dir kept
    const rootStat = await stat(cacheDir)
    assert.equal(rootStat.isDirectory(), true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('safeDeletePath respects olderThanDays and skips newer files', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-age-'))
  try {
    const oldFile = join(base, 'old.tmp')
    const newFile = join(base, 'new.tmp')
    await writeFile(oldFile, 'old')
    await writeFile(newFile, 'new')
    const now = Date.now()
    const threeDaysAgo = new Date(now - 3 * 24 * 60 * 60 * 1000)
    await utimes(oldFile, threeDaysAgo, threeDaysAgo)

    const res = await safeDeletePath(base, { keepRootDir: true, olderThanDays: 1, nowMs: now })
    assert.equal(res.deletedFiles, 1)
    await assert.rejects(() => stat(oldFile))
    const newStat = await stat(newFile)
    assert.equal(newStat.isFile(), true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('verifyFileUnchanged detects size/mtime modifications and symlink replacement', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-verify-'))
  try {
    const f = join(base, 'big.bin')
    await writeFile(f, 'hello')
    const st = await stat(f)
    assert.equal((await verifyFileUnchanged(f, { size: st.size, mtimeMs: st.mtimeMs })).ok, true)

    await writeFile(f, 'hello-modified-longer')
    const changed = await verifyFileUnchanged(f, { size: st.size, mtimeMs: st.mtimeMs })
    assert.equal(changed.ok, false)
    assert.match(changed.reason ?? '', /变化/)

    // Protected async check works on real path
    assert.equal(await isProtectedPathAsync(f, { userDataDir: base }), true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('isProtectedPath protects Users roots on ANY drive and custom USERPROFILE dirs (H3)', () => {
  const opts = { systemDrive: 'C:' }
  // 用户配置文件被重定向到非系统盘时，<Drive>:\Users 与 <Drive>:\Users\<name> 仍须保护
  assert.equal(isProtectedPath('D:\\Users', opts), true)
  assert.equal(isProtectedPath('D:\\Users\\Bob', opts), true)
  assert.equal(isProtectedPath('E:\\Users\\Carol', opts), true)
  // 用户目录内的具体缓存仍可清理（与 C 盘语义一致）
  assert.equal(isProtectedPath('D:\\Users\\Bob\\AppData\\Local\\Temp\\a.tmp', opts), false)
  assert.equal(isProtectedPath('D:\\Work\\cache\\a.bin', opts), false)

  // 自定义 USERPROFILE（不在 \Users 下）时，目录本身受保护、内部内容可清理
  const profOpts = { systemDrive: 'C:', userProfileDir: 'D:\\Home\\Alice' }
  assert.equal(isProtectedPath('D:\\Home\\Alice', profOpts), true)
  assert.equal(isProtectedPath('D:\\Home\\Alice\\Documents\\a.txt', profOpts), false)
})

test('isProtectedPath blocks additional system root segments (Windows.old etc.)', () => {
  const opts = { systemDrive: 'C:' }
  for (const p of [
    'C:\\Windows.old',
    'C:\\Windows.old\\Windows\\System32\\a.dll',
    'C:\\$WinREAgent\\a.bin',
    'C:\\Config.Msi\\a.msi',
    'C:\\PerfLogs\\a.dat',
    'C:\\$Windows.~BT\\a.bin',
    'C:\\$Windows.~WS\\a.bin',
  ]) {
    assert.equal(isProtectedPath(p, opts), true, `Expected protected: ${p}`)
  }
})

test('safeDeletePath refuses protected targets and preserves files', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-pg-prot-'))
  try {
    const f = join(base, 'keep.txt')
    await writeFile(f, 'keep-me')
    const res = await safeDeletePath(f, { userDataDir: base })
    assert.equal(res.deletedFiles, 0)
    assert.equal(res.skipped.length, 1)
    assert.match(res.skipped[0].reason, /保护名单/)
    const kept = await stat(f)
    assert.equal(kept.isFile(), true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('verifyFileUnchanged detects mtime-only changes and junction replacement', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-verify2-'))
  try {
    const f = join(base, 'data.bin')
    await writeFile(f, 'hello')
    const st = await stat(f)

    // 仅 mtime 变化（大小不变）
    const later = new Date(st.mtimeMs + 60_000)
    await utimes(f, later, later)
    const mtimeChanged = await verifyFileUnchanged(f, { size: st.size, mtimeMs: st.mtimeMs })
    assert.equal(mtimeChanged.ok, false)

    // 文件被目录联接替换（lstat 为符号链接）
    const realDir = join(base, 'realdir')
    await mkdir(realDir, { recursive: true })
    await writeFile(join(realDir, 'x.txt'), 'x')
    const { rm: rmFs } = await import('node:fs/promises')
    await rmFs(f)
    await symlink(realDir, f, 'junction')
    const linked = await verifyFileUnchanged(f, { size: st.size, mtimeMs: st.mtimeMs })
    assert.equal(linked.ok, false)
    assert.match(linked.reason ?? '', /符号链接|目录联接/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
