import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, copyFile, mkdir, mkdtemp, readFile, rm, symlink, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import semver from 'semver'
import { downloadPolicy } from '../src/main/network/plugin-request.ts'

const run = promisify(execFile)
const require = createRequire(import.meta.url)
const root = resolve(import.meta.dirname, '../../..')

test('a generated plugin builds against the workspace SDK and can use its example download', async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), 'doujiao-scaffold-'))
  const modules = join(fixture, 'node_modules')
  t.after(async () => {
    await unlink(modules).catch((error) => { if (error.code !== 'ENOENT') throw error })
    await rm(fixture, { recursive: true, force: true })
  })
  await symlink(join(root, 'node_modules'), modules, 'junction')
  await mkdir(join(fixture, 'scripts'))
  const generator = join(fixture, 'scripts/create-plugin.cjs')
  await copyFile(join(root, 'scripts/create-plugin.cjs'), generator)
  await run(process.execPath, [generator, 'demo', 'Example'])
  const cwd = join(fixture, 'plugins/demo')
  const manifest = JSON.parse(await readFile(join(cwd, 'manifest.json'), 'utf8'))
  const host = JSON.parse(await readFile(join(root, 'apps/host/package.json'), 'utf8'))
  const plugin = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))

  await t.test('the generated project typechecks and emits the declared HTML and script', async () => {
    for (const tool of ['vite', '@vitejs/plugin-react']) {
      assert.equal(plugin.devDependencies[tool], host.devDependencies[tool])
    }
    await run(process.execPath, [require.resolve('typescript/bin/tsc')], { cwd })
    const vite = join(dirname(require.resolve('vite/package.json')), 'bin/vite.js')
    await run(process.execPath, [vite, 'build'], { cwd })
    const entry = join(cwd, manifest.entrypoints.ui)
    const html = await readFile(entry, 'utf8')
    const script = html.match(/<script[^>]+src="(\.\/assets\/[^"]+\.js)"/)?.[1]
    assert.ok(script, 'built entry references a relative JavaScript asset')
    await access(join(dirname(entry), script))
  })

  await t.test('the current host accepts the manifest and the example media URL', () => {
    assert.ok(semver.satisfies(host.version, manifest.engines.doujiao))
    const task = { url: 'https://www.w3schools.com/html/mov_bbb.mp4', filename: 'demo.mp4' }
    assert.deepEqual(downloadPolicy(task, manifest.permissions), task)
  })
})
