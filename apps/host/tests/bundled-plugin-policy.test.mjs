import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { extractPluginArchive } from '../src/main/plugins/plugin-archive.ts'
const api = await import('../src/main/plugins/bundled-policy.ts').catch((e) => {
  if (e.code === 'ERR_MODULE_NOT_FOUND') return {}
  throw e
})
const bytes = Buffer.from('official archive fixture')
const bundled = {
  id: 'example',
  version: '2.0.0',
  publisher: 'doujiao-official',
  name: 'example',
  description: '',
  engines: {},
  permissions: [],
  size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
}
test('bundled market presents the offline release without downgrading a newer signed release', () => {
  assert.equal(typeof api.withBundled, 'function')
  const empty = { plugins: [] }
  assert.equal(api.withBundled(empty, [bundled]).plugins[0].releases[0].version, '2.0.0')
  const next = { plugins: [{ ...bundled, releases: [{ version: '3.0.0' }, { version: '1.0.0' }] }] }
  assert.deepEqual(
    api.withBundled(next, [bundled]).plugins[0].releases.map((r) => r.version),
    ['3.0.0', '2.0.0', '1.0.0'],
  )
  assert.equal(next.plugins[0].releases.length, 2)
})
test('only exact bundled bytes pass the compiled integrity record', () => {
  assert.equal(typeof api.verifyBundled, 'function')
  assert.doesNotThrow(() => api.verifyBundled(bytes, bundled))
  assert.throws(() => api.verifyBundled(Buffer.from('changed archive fixture'), bundled))
})
test('startup only upgrades previously installed, older official profiles', () => {
  assert.equal(typeof api.needsBundledUpgrade, 'function')
  assert.equal(
    api.needsBundledUpgrade({ ...bundled, version: '1.0.0', isDev: false, enabled: false }, bundled),
    true,
  )
  assert.equal(api.needsBundledUpgrade(undefined, bundled), false)
  assert.equal(
    api.needsBundledUpgrade({ ...bundled, version: '1.0.0', publisher: 'another' }, bundled),
    false,
  )
  assert.equal(api.needsBundledUpgrade({ ...bundled, version: '3.0.0' }, bundled), false)
})

test('every shipped compatibility archive matches the compiled digest, permission set and entry point', async () => {
  const root = resolve(import.meta.dirname, '../../..')
  const catalog = JSON.parse(
    await readFile(join(root, 'apps/host/src/main/plugins/bundled-plugins.json'), 'utf8'),
  )
  assert.ok(catalog.length >= 4)
  for (const entry of catalog) {
    const archive = join(root, 'registry/bundled', entry.id + '-v' + entry.version + '.zip')
    const snapshot = await readFile(archive)
    api.verifyBundled(snapshot, entry)
    const dest = await mkdtemp(join(tmpdir(), 'doujiao-bundle-test-'))
    try {
      await extractPluginArchive(snapshot, dest)
      const manifest = JSON.parse(await readFile(join(dest, 'manifest.json'), 'utf8'))
      for (const key of ['id', 'version', 'publisher', 'engines', 'permissions'])
        assert.deepEqual(manifest[key], entry[key])
      assert.ok((await readFile(join(dest, manifest.entrypoints.ui), 'utf8')).includes('<html'))
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  }
})
