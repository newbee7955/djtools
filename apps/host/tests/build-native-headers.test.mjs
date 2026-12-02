import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const require = createRequire(import.meta.url)
const builder = createRequire(require.resolve('app-builder-lib/package.json'))
const rebuild = createRequire(builder.resolve('@electron/rebuild'))
const gyp = join(dirname(rebuild.resolve('node-gyp/package.json')), 'bin/node-gyp.js')
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

test('the native rebuilder installs downloaded and local headers using the locked tar versions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'doujiao-native-headers-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const version = '22.12.0'
  const dist = 'node-v' + version
  const header = 'include/node/example.h'
  const contents = '#define BUILD_FIXTURE 1\n'
  await mkdir(join(root, dist, 'include/node'), { recursive: true })
  await writeFile(join(root, dist, header), contents)
  await writeFile(join(root, dist, 'ignored.txt'), 'filtered by node-gyp')
  const name = dist + '-headers.tar.gz'
  const tarball = join(root, name)
  await builder('tar').create({ cwd: root, file: tarball, gzip: true }, [dist])
  const archive = await readFile(tarball)
  const library = Buffer.from('local import library fixture')
  const libPath = 'win-x64/node.lib'
  const sums = digest(archive) + '  ' + name + '\n' + digest(library) + '  ' + libPath + '\n'
  const files = new Map([[name, archive], [libPath, library], ['SHASUMS256.txt', sums]])
  const server = createServer((req, res) => {
    const file = files.get(req.url.slice(('/v' + version + '/').length))
    res.writeHead(file ? 200 : 404)
    res.end(file)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise((done) => server.close(done)))
  const url = 'http://127.0.0.1:' + server.address().port

  for (const mode of ['download', 'file']) {
    const cache = join(root, mode)
    const args = [gyp, 'install', version, '--arch=x64', '--noproxy=127.0.0.1',
      '--devdir=' + cache, '--dist-url=' + url]
    if (mode === 'file') args.push('--tarball=' + tarball)
    await run(process.execPath, args, { timeout: 20000 })
    assert.equal(await readFile(join(cache, version, header), 'utf8'), contents)
    await assert.rejects(readFile(join(cache, version, 'ignored.txt')), { code: 'ENOENT' })
    if (process.platform === 'win32') assert.deepEqual(await readFile(join(cache, version, 'x64/node.lib')), library)
  }
})
