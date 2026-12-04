import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { DirectorySelections } from '../src/main/services/workspace-path.ts'

const hostDir = fileURLToPath(new URL('../', import.meta.url))
const source = new URL('../src/main/services/workspace-service.ts', import.meta.url)
const require = createRequire(source)
const compiled = ts.transpileModule(await readFile(source, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'doujiao-album-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const album = join(home, '相册 [1]')
  await mkdir(join(album, 'sub'), { recursive: true })
  await writeFile(join(album, 'sub', '图片.JPG'), Buffer.from([1, 2, 3]))
  await writeFile(join(album, 'note.txt'), '测试')
  await writeFile(join(home, 'workspace-config.json'), JSON.stringify({ 'time-album': album }))
  const electron = { app: { getPath: () => home, getAppPath: () => hostDir }, shell: { openPath: async () => '' } }
  const exports = {}
  vm.runInNewContext(compiled, {
    exports, require: id => id === 'electron' ? electron : require(id),
    process, Buffer, console, setTimeout, clearTimeout, AbortController,
  })
  return { home, album, service: exports.WorkspaceService.getInstance() }
}

test('selecting, listing, opening and reading a mounted album never probe it synchronously', async t => {
  const { album, service } = await fixture(t)
  const syncCalls = []
  for (const name of ['existsSync', 'statSync', 'lstatSync', 'realpathSync', 'readFileSync', 'mkdirSync']) {
    const original = fs[name]
    t.mock.method(fs, name, (path, ...args) => {
      if (String(path).startsWith(album)) syncCalls.push(name)
      return original(path, ...args)
    })
  }
  const grants = new DirectorySelections()
  const frame = {}
  await grants.remember(frame, 'time-album', album)
  const selected = await grants.consume(frame, 'time-album', album)
  assert.equal(selected, album)
  service.setSelectedDirectory('time-album', selected)
  assert.equal(service.getDirectory('time-album'), album)
  const files = await service.listFiles('time-album', ['jpg'], '', true)
  assert.equal(files.length, 1)
  assert.equal(files[0].relativePath, 'sub/图片.JPG')
  assert.equal(files[0].size, 3)
  assert.equal(await service.readFile('time-album', files[0].relativePath), 'data:image/jpeg;base64,AQID')
  assert.equal(await service.readFile('time-album', 'note.txt'), '测试')
  await service.openDirectory('time-album')
  assert.deepEqual(syncCalls, [])
})

test('an offline mount stays selected and a failed scan is distinguishable from an empty album', async t => {
  const { album, service } = await fixture(t)
  await rm(album, { recursive: true })
  assert.equal(service.getDirectory('time-album'), album)
  await assert.rejects(service.listFiles('time-album', ['jpg'], '', true))
  await mkdir(album)
  assert.equal((await service.listFiles('time-album', ['jpg'], '', true)).length, 0)
})

test('a pending photo read yields to the event loop and retains workspace path checks', async t => {
  const { album, home, service } = await fixture(t)
  const pending = service.readFile('time-album', 'sub/图片.JPG')
  assert.equal(typeof pending.then, 'function')
  assert.equal(await pending, 'data:image/jpeg;base64,AQID')
  await symlink(home, join(album, 'link'), 'junction')
  await assert.rejects(service.readFile('time-album', 'link/workspace-config.json'), /链接/)
  await assert.rejects(service.readFile('time-album', '../workspace-config.json'), /相对路径/)
  await assert.rejects(service.readFile('time-album', '.history/file'), /相对路径/)
  await assert.rejects(service.listFiles('time-album', [], 'link', true), /链接/)
})

test('the viewer and thumbnail worker share an in-flight read without caching originals or crossing albums', async t => {
  const { album, home, service } = await fixture(t)
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  await writeFile(join(home, 'note.txt'), '新目录')
  let reads = 0
  t.mock.method(fs.promises, 'readFile', async (path, options) => {
    if (path === join(album, 'note.txt')) {
      reads++
      started.resolve()
      await resume.promise
    }
    return readFile(path, options)
  })
  const thumbnail = service.readFile('time-album', 'note.txt')
  await started.promise
  const viewer = service.readFile('time-album', 'note.txt')
  service.setSelectedDirectory('time-album', home)
  assert.equal(await service.readFile('time-album', 'note.txt'), '新目录')
  resume.resolve()
  assert.deepEqual(await Promise.all([thumbnail, viewer]), ['测试', '测试'])
  assert.equal(reads, 1)
  service.setSelectedDirectory('time-album', album)
  await service.readFile('time-album', 'note.txt')
  assert.equal(reads, 2)
})

test('the shipped Windows album reader streams multiple directory buffers, including Unicode subfolders',
  { skip: process.platform !== 'win32' }, async t => {
    const { album, home } = await fixture(t)
    const run = promisify(execFile)
    const exe = join(hostDir, 'native', 'album-reader', 'bin', 'doujiao-album-reader.exe')
    await symlink(home, join(album, 'junction'), 'junction')
    await mkdir(join(album, '子目录'))
    await writeFile(join(album, '子目录', '照片 📷.jpg'), 'photo')
    for (let i = 0; i < 750; i += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, j) => writeFile(join(album, `相册-${i+j}.jpg`), 'abc')))
    }
    const { stdout } = await run(exe, [album], { windowsHide: true })
    const lines = stdout.trim().split(/\r?\n/)
    const names = new Set(lines.map(line => line.split('|')[2]))
    assert.equal(lines.length, 753)
    assert.equal(names.size, 753)
    assert.ok(names.has('子目录/照片 📷.jpg'))
    assert.ok(names.has('相册-749.jpg'))
    assert.ok(lines.every(line => /^\d+\|\d+\|.+/.test(line)))
    await assert.rejects(run(exe, [join(album, 'missing')], { windowsHide: true }))
  })

test('Windows network enumeration gets file metadata in bulk and skips links and hidden directories',
  { skip: process.platform !== 'win32' }, async t => {
    const { album, home, service } = await fixture(t)
    await mkdir(join(album, '.hidden'))
    await writeFile(join(album, '.hidden', 'skip.jpg'), 'hidden')
    await symlink(home, join(album, 'junction'), 'junction')
    const file = join(album, "it's a $photo & 1.png")
    await writeFile(file, 'photo')
    await fs.promises.utimes(file, new Date(), new Date(Date.now() + 5000))
    const { mtimeMs } = await fs.promises.stat(file)
    // Model a mapped drive whose native realpath resolves to a UNC path. Enumerate
    // the actual fixture through the same Windows code that runs on the mounted drive.
    const unc = '\\\\server\\photos'
    const paths = t.mock.method(fs.promises, 'realpath', async path => {
      const target = await realpath(path)
      return target.startsWith(album) ? unc + target.slice(album.length) : target
    })
    const stats = t.mock.method(fs.promises, 'lstat')
    const files = await service.listFiles('time-album', ['jpg', '.PNG'], '', true)
    assert.equal(stats.mock.callCount(), 0)
    assert.equal(files.length, 2)
    assert.equal(files[0].relativePath, "it's a $photo & 1.png")
    assert.equal(files[0].size, 5)
    assert.ok(Math.abs(files[0].updatedAt - mtimeMs) < 1)
    assert.equal(files[1].relativePath, 'sub/图片.JPG')
    assert.equal((await service.readPhotoPreview('sub/图片.JPG')).dataUrl, 'data:image/jpeg;base64,AQID')
    assert.equal(paths.mock.calls.filter(c => c.arguments[0] === album).length, 1)
    await assert.rejects(service.readPhotoPreview('junction/file.jpg'), /链接/)
    await writeFile(join(home, 'new.jpg'), Buffer.from([4]))
    service.setSelectedDirectory('time-album', home)
    assert.equal((await service.readPhotoPreview('new.jpg')).dataUrl, 'data:image/jpeg;base64,BA==')
  })

test('switching directories stops an old album scan before it issues more file requests', async t => {
  const { album, home, service } = await fixture(t)
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const readdir = fs.promises.readdir
  t.mock.method(fs.promises, 'readdir', async (dir, options) => {
    const entries = await readdir(dir, options)
    if (dir === album) {
      started.resolve()
      await resume.promise
    }
    return entries
  })
  const stats = t.mock.method(fs.promises, 'lstat')
  const scan = service.listFiles('time-album', ['jpg'], '', true)
  await started.promise
  service.setSelectedDirectory('time-album', home)
  resume.resolve()
  await assert.rejects(scan, { name: 'AbortError' })
  assert.equal(stats.mock.callCount(), 0)
})

test('a slow scan delivers the first files before the remaining directory finishes', { timeout: 4000 }, async t => {
  const { album, service } = await fixture(t)
  await writeFile(join(album, 'first.jpg'), '1')
  const release = Promise.withResolvers()
  const first = Promise.withResolvers()
  const readdir = fs.promises.readdir
  t.mock.method(fs.promises, 'readdir', async (dir, options) => {
    if (dir !== album) await release.promise
    const items = await readdir(dir, options)
    return items.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()))
  })
  const received = []
  const scan = service.listFiles('time-album', ['jpg'], '', true, batch => {
    received.push(...batch.map(item => item.relativePath))
    first.resolve()
  })
  const timer = setTimeout(() => first.reject(Error('no partial results while scanning')), 1200)
  try {
    await first.promise
    assert.deepEqual(received, ['first.jpg'])
  } finally {
    clearTimeout(timer)
    release.resolve()
    await scan
  }
  assert.deepEqual(received, ['first.jpg', 'sub/图片.JPG'])
  assert.equal((await scan).length, 2)
})

test('a metadata failure cannot turn a partial scan into a successful deletion from the album index', async t => {
  const { album, service } = await fixture(t)
  const stat = fs.promises.lstat
  t.mock.method(fs.promises, 'lstat', async (path, options) => {
    if (path === join(album, 'sub', '图片.JPG')) throw Object.assign(Error('mount unavailable'), { code: 'EIO' })
    return stat(path, options)
  })
  await assert.rejects(service.listFiles('time-album', ['jpg'], '', true), { code: 'EIO' })
})

test('an album preview can read the embedded JPEG without fetching the original', async t => {
  const { album, service } = await fixture(t)
  const thumb = Buffer.from([255,216,255,224,0,2,255,217])
  const app1 = Buffer.concat([Buffer.from('Exif\0\0'), Buffer.alloc(16), thumb])
  const head = Buffer.from([255,216,255,225,0,app1.length + 2])
  await writeFile(join(album,'test.jpg'), Buffer.concat([head,app1,Buffer.alloc(1024 * 1024),Buffer.from([255,217])]))
  assert.equal(typeof service.readPhotoPreview, 'function')
  const result = await service.readPhotoPreview('test.jpg')
  assert.equal(result.dataUrl, 'data:image/jpeg;base64,' + thumb.toString('base64'))
  assert.ok(result.exifHeader?.length < 180000)
  assert.equal((await service.readPhotoPreview('sub/图片.JPG')).dataUrl, 'data:image/jpeg;base64,AQID')
  await assert.rejects(service.readPhotoPreview('../test.jpg'), /相对路径/)
  await writeFile(join(album, 'sample.avif'), Buffer.from([1,2,3]))
  assert.equal((await service.readPhotoPreview('sample.avif')).dataUrl, 'data:image/avif;base64,AQID')
})
