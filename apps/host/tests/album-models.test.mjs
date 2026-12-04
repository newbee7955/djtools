import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWriteStream } from 'node:fs'
import { once } from 'node:events'
import { ZipArchive } from 'archiver'
import { AlbumModels, albumAssets } from '../src/main/services/album-models.ts'

const assets = albumAssets.map(a => ({ ...a, urls: ['https://models.example/' + a.name], size: 6,
  sha256: createHash('sha256').update('abcdef').digest('hex') }))
async function setup(t, fetcher) {
  const root = await mkdtemp(join(tmpdir(), 'dj-album-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cache = join(root, 'cache'), legacy = join(root, 'legacy')
  await mkdir(legacy)
  const create = () => new AlbumModels(cache, legacy, fetcher, assets)
  return { cache, legacy, root, models: create(), create }
}
const name = 'visual.litertlm'
test('enumerating models never downloads, parallel first use shares consent and transfer, next run works offline', async t => {
  let calls = 0, prompts = 0
  const { models, create, cache } = await setup(t, async () => { calls++; return new Response('abcdef') })
  assert.equal((await models.status())[0].ready, false)
  assert.equal(calls, 0)
  const request = () => models.ensure('vision', async () => { prompts++; return true })
  await Promise.all([request(), request()])
  assert.equal(await readFile(join(cache, name), 'utf8'), 'abcdef')
  await create().ensure('vision', async () => false)
  assert.equal(calls, 1)
  assert.equal(prompts, 1)
  assert.equal((await models.status())[1].ready, false)
  await assert.rejects(models.ensure('ocr', async () => false))
  assert.equal(calls, 1)
})
test('valid old installation is adopted offline and deletion stays effective', async t => {
  const { legacy, cache, create, models } = await setup(t, async () => { throw Error('offline') })
  await writeFile(join(legacy, name), 'abcdef')
  await models.ensure('vision', async () => false)
  assert.equal(await readFile(join(cache, name), 'utf8'), 'abcdef')
  await models.remove('vision')
  await assert.rejects(create().ensure('vision', async () => false))
  assert.equal((await create().status())[0].ready, false)
})
test('interruption survives restart, only a matching Content-Range may append', async t => {
  let attempt = 0
  const { models, create, cache } = await setup(t, async (_, init) => {
    attempt++
    if (attempt === 1) return new Response('abc')
    assert.equal(new Headers(init.headers).get('range'), 'bytes=3-')
    return new Response('def', { status: 206, headers: { 'Content-Range': attempt === 2 ? 'bytes 1-3/6' : 'bytes 3-5/6' } })
  })
  await assert.rejects(models.ensure('vision'))
  assert.equal((await models.status())[0].bytes, 3)
  await assert.rejects(create().ensure('vision'))
  await create().ensure('vision')
  assert.equal(await readFile(join(cache, name), 'utf8'), 'abcdef')
})
test('ignoring Range restarts cleanly, corrupt or oversized data is never activated', async t => {
  const replies = ['abcdefg', 'broken', 'abc', 'abcdef']
  const { models, cache } = await setup(t, async () => new Response(replies.shift()))
  for(let i=0;i<3;i++){
    await assert.rejects(models.ensure('vision'))
    assert.ok(!(await readdir(cache)).includes(name))
  }
  await models.ensure('vision')
  await writeFile(join(cache, name), 'badbad')
  assert.equal((await models.status())[0].ready, false)
  await assert.rejects(models.ensure('vision', async () => false))
})
test('pause aborts the transfer, OCR uses only its own two files', async t => {
  let started
  const ready = new Promise(r => { started = r })
  const { models } = await setup(t, async (url, { signal }) => {
    if (!url.endsWith(name)) return new Response('abcdef')
    started()
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  })
  const request = models.ensure('vision')
  await ready
  models.pause('vision')
  await assert.rejects(request)
  await models.ensure('ocr')
  const states = await models.status()
  assert.equal(states[0].ready, false)
  assert.equal(states[1].ready, true)
  assert.equal(states[1].bytes, 12)
})
test('offline ZIP accepts only the pinned files, validates before replacement', async t => {
  const { root, models, cache } = await setup(t, async () => { throw Error('offline') })
  async function make(bad) {
    const path = join(root, 'models.zip'), stream = createWriteStream(path), done = once(stream, 'close')
    const zip = new ZipArchive({ store:true })
    zip.pipe(stream)
    zip.append('ignored', { name: 'random.txt' })
    for (const a of assets) zip.append(bad && a.name.startsWith('eng') ? 'broken' : 'abcdef', { name:a.name })
    await zip.finalize()
    await done
    return path
  }
  await assert.rejects(models.importZip(await make(true)))
  assert.equal((await models.status())[0].ready, false)
  await models.importZip(await make(false))
  assert.ok((await models.status()).every(s => s.ready))
  assert.deepEqual((await readdir(cache)).sort(), assets.map(a => a.name).sort())
})
test('builder excludes stale album models and preparation performs no remote downloads', async () => {
  const read = p => readFile(new URL(p,import.meta.url),'utf8')
  const cfg = await read('../electron-builder.yml')
  assert.match(cfg,/!\*\*\/\*\.litertlm/)
  assert.match(cfg,/!\*\*\/\*\.traineddata\.gz/)
  assert.doesNotMatch(await read('../../../scripts/prepare-album-assets.cjs'),/execFileSync|fetchAsset|best_int/)
})
