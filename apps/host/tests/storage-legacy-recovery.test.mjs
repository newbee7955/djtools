import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import { ObjectProfileVault } from '../src/main/services/object-profile-vault.ts'

function protect() {
  const key = randomBytes(32)
  return {
    encrypt(s) {
      const iv = randomBytes(12),
        c = createCipheriv('aes-256-gcm', key, iv)
      return Buffer.concat([iv, c.update(s, 'utf8'), c.final(), c.getAuthTag()]).toString('base64')
    },
    decrypt(s) {
      const data = Buffer.from(s, 'base64'),
        c = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
      c.setAuthTag(data.subarray(-16))
      return Buffer.concat([c.update(data.subarray(12, -16)), c.final()]).toString()
    },
  }
}
const example = (id = 'demo') => ({
  id,
  name: 'demo',
  provider: 's3',
  endpoint: 'https://store.example:9443/old/path?old=private-marker#fragment',
  region: 'us-east-1',
  accessKeyId: 'fixture-ak',
  secretAccessKey: 'fixture-secret',
  useSSL: false,
})
test('mixed host cache migrates valid endpoints and seals damaged entries before replacing plaintext', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dj-legacy-case-')),
    file = join(dir, 'vault.json'),
    protection = protect()
  try {
    await writeFile(file, JSON.stringify([example(), { ...example('bad'), region: 'invalid region' }, null]))
    const v = new ObjectProfileVault(file, protection)
    const [good] = await v.list('object-storage')
    assert.equal(good.endpoint, 'https://store.example:9443')
    assert.equal(good.useSSL, true)
    assert.equal((await v.credentials('object-storage', 'demo')).secretAccessKey, 'fixture-secret')
    assert.deepEqual(await v.list('time-album'), [])
    const pending = await v.listRecovery('object-storage')
    assert.equal(pending.length, 2)
    assert.deepEqual(
      pending.map((i) => i.position),
      [2, 3],
    )
    assert.deepEqual(pending[0].fields, ['region'])
    assert.ok(pending.every((i) => i.source === 'host'))
    assert.doesNotMatch(
      JSON.stringify(pending),
      /private-marker|fixture-secret|fixture-ak|invalid region|store\.example/,
    )
    const atRest = await readFile(file, 'utf8')
    assert.equal(JSON.parse(atRest).version, 2)
    assert.doesNotMatch(atRest, /private-marker|fixture-secret|fixture-ak|invalid region/)
    const again = new ObjectProfileVault(file, protection)
    assert.deepEqual(await again.listRecovery('object-storage'), pending)
    await assert.rejects(again.recover('time-album', pending[0].ref, { region: 'eu-west-1' }))
    await again.recover('object-storage', pending[0].ref, { region: 'us-east-1' })
    assert.equal((await again.credentials('object-storage', 'bad')).secretAccessKey, 'fixture-secret')
    assert.equal((await again.listRecovery('object-storage')).length, 1)
    await assert.rejects(again.save('object-storage', example('new')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('origin imports isolate owners, retain conflicts, and only rebind old keys to their original origin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dj-legacy-case-')),
    file = join(dir, 'vault.json')
  try {
    const v = new ObjectProfileVault(file, protect())
    const malformed = { ...example('bad'), name: '' }
    const raw = JSON.stringify([
      example(),
      malformed,
      { ...example(), secretAccessKey: 'other-fixture-secret' },
    ])
    for (const owner of ['object-storage', 'time-album']) {
      await v.migrateBrowser(owner, raw)
      await v.migrateBrowser(owner, raw)
      const recovered = await v.listRecovery(owner)
      assert.equal(recovered.length, 2)
      assert.equal((await v.list(owner)).length, 1)
      await assert.rejects(
        v.recover(owner, recovered[0].ref, { name: 'fixed', endpoint: 'https://other.example' }),
      )
      await v.recover(owner, recovered[0].ref, { name: 'fixed' })
      await v.recover(owner, recovered[1].ref, { id: 'duplicate-saved' })
      assert.equal((await v.credentials(owner, 'duplicate-saved')).secretAccessKey, 'other-fixture-secret')
      await v.migrateBrowser(owner, raw)
      assert.deepEqual(await v.listRecovery(owner), [])
    }
    const edited = JSON.stringify([...JSON.parse(raw), example('next')])
    assert.equal(await v.migrate('time-album', JSON.parse(edited)), false)
    await v.migrateBrowser('time-album', edited)
    assert.deepEqual(await v.listRecovery('time-album'), [])
    await v.migrateBrowser('time-album', '{broken-selector')
    const [opaque] = await v.listRecovery('time-album')
    assert.equal(opaque.position, null)
    assert.doesNotMatch(JSON.stringify(opaque), /broken-selector/)
    assert.equal((await v.list('time-album')).length, 4)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('encryption failure leaves the only plaintext source intact for a later successful migration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dj-legacy-case-')),
    file = join(dir, 'vault.json')
  try {
    const original = JSON.stringify([example(), { corrupt: 'private-marker' }])
    await writeFile(file, original)
    const locked = new ObjectProfileVault(file, {
      encrypt() {
        throw Error('locked')
      },
      decrypt() {
        throw Error('locked')
      },
    })
    await assert.rejects(locked.list('object-storage'), /locked/)
    assert.equal(await readFile(file, 'utf8'), original)
    const unlocked = new ObjectProfileVault(file, protect())
    assert.equal((await unlocked.list('object-storage')).length, 1)
    assert.equal((await unlocked.listRecovery('object-storage')).length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a host-only recovery file accepts metadata or an existing profile and keeps credential values out of files', async () => {
  const { parseRecoveryRequest, buildInventory } = await import('../src/main/services/storage-recovery.ts')
  const ref = 'c9541d5e-92cd-4709-a935-6b61745f2112'
  const data = { owner: 'object-storage', ref, correction: { region: 'us-east-1' } }
  assert.deepEqual(parseRecoveryRequest(data), data)
  assert.deepEqual(parseRecoveryRequest({ owner: 'time-album', ref, replacementId: 'new-profile' }), {
    owner: 'time-album',
    ref,
    replacementId: 'new-profile',
  })
  for (const wrong of [
    { ...data, owner: 'untrusted' },
    { ...data, correction: { secretAccessKey: 'fake' } },
    { ...data, correction: { accessKeyId: 'fake' } },
    { ...data, extra: 1 },
    { ...data, correction: { owner: 'time-album' } },
    { ...data, replacementId: 'new' },
  ])
    assert.throws(() => parseRecoveryRequest(wrong))
  const service = {
    listRecovery: async (owner) => [
      {
        owner,
        ref,
        source: 'browser',
        position: 4,
        reason: 'invalid-profile',
        original: example(),
        fingerprint: 'private-hash',
      },
    ],
    list: async () => [{ ...example('existing'), owner: 'wrong', name: 'private-name' }],
  }
  const result = await buildInventory(service)
  assert.equal(result.items.length, 2)
  assert.equal(result.profiles.length, 2)
  assert.doesNotMatch(JSON.stringify(result), /private|secret|fixture|store\.example|wrong/i)
})
test('malformed cache and an older sealed vault preserve unknown profiles and OS-protected originals after manual replacement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dj-legacy-case-')),
    file = join(dir, 'vault.json'),
    crypto = protect()
  try {
    const broken = '[{"accessKeyId":"synthetic-unparsed"'
    await writeFile(file, broken)
    const v = new ObjectProfileVault(file, crypto)
    const [opaque] = await v.listRecovery('object-storage')
    assert.equal(opaque.reason, 'invalid-document')
    assert.equal(
      JSON.parse(crypto.decrypt(JSON.parse(await readFile(file, 'utf8')).sealed)).recovery[0].original,
      broken,
    )
    await writeFile(
      file,
      JSON.stringify({
        version: 2,
        sealed: crypto.encrypt(JSON.stringify({ profiles: [], migrated: ['time-album'] })),
      }),
    )
    const raw = JSON.stringify([
      example('maybe-deleted'),
      { ...example('broken-endpoint'), endpoint: 'file:///do-not-use' },
    ])
    await v.migrateBrowser('time-album', raw)
    const [held, bad] = await v.listRecovery('time-album')
    assert.equal(held.reason, 'previously-migrated')
    assert.equal((await v.list('time-album')).length, 0)
    await v.save('object-storage', { ...example('approved'), endpoint: 'https://different.example' })
    await assert.rejects(v.recover('time-album', bad.ref, {}, 'approved'))
    await v.save('time-album', { ...example('approved'), endpoint: 'https://different.example' })
    await v.recover('time-album', bad.ref, {}, 'approved')
    assert.equal((await v.listRecovery('time-album')).find((i) => i.ref === bad.ref).linked, true)
    const privateState = JSON.parse(crypto.decrypt(JSON.parse(await readFile(file, 'utf8')).sealed))
    assert.equal(
      privateState.recovery.find((i) => i.ref === bad.ref).original.secretAccessKey,
      'fixture-secret',
    )
    await assert.rejects(v.recover('time-album', held.ref, { endpoint: 'http://store.example:9443' }))
    await assert.rejects(v.recover('time-album', held.ref, { accessKeyId: 'only-half' }))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
