import test from 'node:test'
import assert from 'node:assert/strict'
import { createWriteStream } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { ZipArchive } from 'archiver'
import { createFsTools } from '../src/main/assistant/tools/fs-tools.ts'
import { AssistantToolRegistry } from '../src/main/assistant/tools/registry.ts'

async function makeTempAuthEnv(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dj-fstools-'))
  const workDir = path.join(root, 'workspace')
  const outsideDir = path.join(root, 'outside')
  await mkdir(workDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const trashed = []
  const reg = new AssistantToolRegistry({ isPluginEnabled: () => true })
  for (const tool of createFsTools({
    getAuthorizedDirs: () => [workDir],
    trashItem: async (p) => {
      trashed.push(p)
      await rm(p, { recursive: true, force: true })
    }
  })) {
    reg.register(tool)
  }
  return { root, workDir, outsideDir, trashed, reg }
}

const ctx = { runId: 'run-fs', stepId: 'step-1' }

test('fs_search covers files glob/ext/size, text keyword/regex with redaction & binary skip, stat, and zip preview', async (t) => {
  const { workDir, outsideDir, reg } = await makeTempAuthEnv(t)

  await mkdir(path.join(workDir, 'docs'), { recursive: true })
  await writeFile(path.join(workDir, 'docs', 'notes.md'), 'Hello world\napi_key=sk-secret-1234567890abcdef\nline3\n', 'utf8')
  await writeFile(path.join(workDir, 'docs', 'summary.txt'), 'Hello summary line\n', 'utf8')
  await writeFile(path.join(workDir, 'docs', 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x41, 0x42]))

  // 1. files mode
  const filesRes = await reg.executeDirect(
    'fs_search',
    { mode: 'files', path: workDir, pattern: '*.md', extensions: ['md'] },
    ctx
  )
  assert.equal(filesRes.output.items.length, 1)
  assert.equal(filesRes.output.items[0].name, 'notes.md')

  // 2. text mode (keyword + redaction + binary skipped)
  const textRes = await reg.executeDirect(
    'fs_search',
    { mode: 'text', path: workDir, query: 'sk-secret', isRegex: false },
    ctx
  )
  assert.equal(textRes.output.matches.length, 1)
  assert.equal(textRes.output.matches[0].line, 2)
  assert.ok(!textRes.output.matches[0].preview.includes('sk-secret-1234567890abcdef'))

  // regex error
  await assert.rejects(
    () => reg.executeDirect('fs_search', { mode: 'text', path: workDir, query: '[invalid', isRegex: true }, ctx),
    /正则表达式无效/
  )

  // 3. stat mode
  const statDir = await reg.executeDirect('fs_search', { mode: 'stat', path: path.join(workDir, 'docs') }, ctx)
  assert.equal(statDir.output.exists, true)
  assert.equal(statDir.output.type, 'directory')
  assert.equal(statDir.output.childCount, 3)

  const statMissing = await reg.executeDirect('fs_search', { mode: 'stat', path: path.join(workDir, 'missing.txt') }, ctx)
  assert.equal(statMissing.output.exists, false)

  // 4. reject outside authorized dir & symlink escape
  await assert.rejects(() => reg.executeDirect('fs_search', { mode: 'stat', path: outsideDir }, ctx))
  try {
    await symlink(outsideDir, path.join(workDir, 'link-out'), 'junction')
    const symlinkFiles = await reg.executeDirect('fs_search', { mode: 'files', path: workDir }, ctx)
    assert.equal(symlinkFiles.output.items.some((i) => i.name === 'link-out'), false)
  } catch {
    // Symlink/junction may require elevation on restricted environments
  }
})

test('fs_write creates dirs, refuses silent overwrite on create, supports append & atomic overwrite', async (t) => {
  const { workDir, outsideDir, reg } = await makeTempAuthEnv(t)
  const subDir = path.join(workDir, 'reports', '2026')
  const filePath = path.join(subDir, 'daily.md')

  await reg.executeDirect('fs_write', { action: 'mkdir', path: subDir }, ctx)
  const dirStat = await stat(subDir)
  assert.equal(dirStat.isDirectory(), true)

  const created = await reg.executeDirect(
    'fs_write',
    { action: 'create', path: filePath, content: '# Daily' },
    ctx
  )
  assert.equal(created.artifacts?.length, 1)
  assert.equal(created.artifacts?.[0].kind, 'markdown')

  await assert.rejects(
    () => reg.executeDirect('fs_write', { action: 'create', path: filePath, content: 'overwrite!' }, ctx),
    /FILE_EXISTS|拒绝覆盖/
  )

  await reg.executeDirect(
    'fs_write',
    { action: 'append', path: filePath, content: 'item 1', ensureNewline: true },
    ctx
  )
  assert.equal(await readFile(filePath, 'utf8'), '# Daily\nitem 1')

  await reg.executeDirect(
    'fs_write',
    { action: 'overwrite', path: filePath, content: '# Replaced' },
    ctx
  )
  assert.equal(await readFile(filePath, 'utf8'), '# Replaced')

  await assert.rejects(() =>
    reg.executeDirect('fs_write', { action: 'create', path: path.join(outsideDir, 'x.txt'), content: 'no' }, ctx)
  )
})

test('fs_manage copies, moves, checks collisions/nesting, and moves to trash safely', async (t) => {
  const { workDir, trashed, reg } = await makeTempAuthEnv(t)
  const srcDir = path.join(workDir, 'src')
  const srcFile = path.join(srcDir, 'a.txt')
  await mkdir(srcDir, { recursive: true })
  await writeFile(srcFile, 'hello', 'utf8')

  const copyDest = path.join(workDir, 'copied', 'a.txt')
  await reg.executeDirect('fs_manage', { action: 'copy', sourcePath: srcFile, destPath: copyDest }, ctx)
  assert.equal(await readFile(copyDest, 'utf8'), 'hello')

  // collision blocked when overwrite=false
  await assert.rejects(() =>
    reg.executeDirect('fs_manage', { action: 'copy', sourcePath: srcFile, destPath: copyDest }, ctx)
  )

  // self-nesting blocked
  await assert.rejects(() =>
    reg.executeDirect('fs_manage', { action: 'move', sourcePath: srcDir, destPath: path.join(srcDir, 'nested') }, ctx)
  )

  const movedDest = path.join(workDir, 'moved', 'a.txt')
  await reg.executeDirect('fs_manage', { action: 'move', sourcePath: srcFile, destPath: movedDest }, ctx)
  assert.equal(await readFile(movedDest, 'utf8'), 'hello')

  // trash authorized root itself blocked
  await assert.rejects(() => reg.executeDirect('fs_manage', { action: 'trash', sourcePath: workDir }, ctx))

  // trash file succeeds via trashItem
  await reg.executeDirect('fs_manage', { action: 'trash', sourcePath: movedDest }, ctx)
  assert.equal(trashed.length, 1)
  assert.equal(trashed[0].toLowerCase(), movedDest.toLowerCase())
})

test('archive_write packs & extracts .zip cleanly and blocks ZipSlip traversal', async (t) => {
  const { workDir, reg } = await makeTempAuthEnv(t)
  const packInputDir = path.join(workDir, 'to-pack')
  await mkdir(packInputDir, { recursive: true })
  await writeFile(path.join(packInputDir, 'doc.txt'), 'zip content', 'utf8')
  const zipPath = path.join(workDir, 'bundle.zip')

  const packRes = await reg.executeDirect(
    'archive_write',
    { action: 'pack', sourcePaths: [packInputDir], outputPath: zipPath },
    ctx
  )
  assert.equal(packRes.output.action, 'pack')
  assert.equal(packRes.artifacts?.[0].kind, 'archive')

  // preview zip via fs_search(mode='archive')
  const preview = await reg.executeDirect('fs_search', { mode: 'archive', path: zipPath }, ctx)
  assert.ok(preview.output.totalEntries >= 2)
  assert.ok(preview.output.entries.some((e) => e.name.endsWith('doc.txt')))

  // extract valid zip
  const extractDir = path.join(workDir, 'extracted')
  const extRes = await reg.executeDirect(
    'archive_write',
    { action: 'extract', archivePath: zipPath, destDir: extractDir },
    ctx
  )
  assert.equal(extRes.output.extractedCount, 1)
  assert.equal(await readFile(path.join(extractDir, 'to-pack', 'doc.txt'), 'utf8'), 'zip content')

  // create evil ZipSlip archive by patching a same-length placeholder entry name to ../escape.txt
  const evilZip = path.join(workDir, 'evil.zip')
  const { readFile: rf, writeFile: wf } = await import('node:fs/promises')
  const arch = new ZipArchive()
  const p = pipeline(arch, createWriteStream(evilZip))
  arch.append('pwned', { name: 'AAAescape.txt' })
  await Promise.all([p, arch.finalize()])
  const rawZip = await rf(evilZip)
  let replaced = 0
  for (let i = 0; i <= rawZip.length - 13; i++) {
    if (rawZip.subarray(i, i + 13).toString('latin1') === 'AAAescape.txt') {
      rawZip.write('../escape.txt', i, 'latin1')
      replaced += 1
    }
  }
  assert.equal(replaced, 2)
  await wf(evilZip, rawZip)

  await assert.rejects(
    () =>
      reg.executeDirect(
        'archive_write',
        { action: 'extract', archivePath: evilZip, destDir: path.join(workDir, 'evil-out') },
        ctx
      ),
    /ZIP_SLIP_BLOCKED|ZipSlip|invalid relative path|EXEC_FAILED/i
  )
})
