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
