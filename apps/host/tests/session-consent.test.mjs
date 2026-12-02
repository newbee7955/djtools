import test from 'node:test'
import assert from 'node:assert/strict'
import { DeviceIdentityStore } from '../src/main/services/remote-assist/device-identity-store.ts'

test('pairing secrets expire, are consumed once and are never persisted', () => {
  let now = 1000
  const data = new Map()
  const kv = { get: key => data.get(key), set: (k,v) => data.set(k,v), has: key => data.has(key) }
  const store = new DeviceIdentityStore({ kvStore: kv, now: () => now })
  const code = store.getSafetyCode()
  assert.equal(store.consumeSafetyCode(code), true)
  assert.equal(store.consumeSafetyCode(code), false)
  const next = store.getSafetyCode()
  now += 301000
  assert.equal(store.consumeSafetyCode(next), false)
  assert.ok(!JSON.stringify([...data]).includes(next))
})

test('host consent caps requested permission, independently grants directions and binds to a current display', async () => {
  const { readSessionGrant } = await import('../src/main/services/remote-assist/session-grant.ts')
  const fields = { permission: 'control', displayId: '123', incoming: { clipboard: { image: true } }, outgoing: { receiveFiles: true, clipboard: { text: 'true' } } }
  assert.equal(readSessionGrant(fields, 'view', ['123']).permission, 'view')
  const result = readSessionGrant(fields, 'control', ['123'])
  assert.equal(result.incoming.clipboard.image, true)
  assert.equal(result.incoming.receiveFiles, false)
  assert.equal(result.outgoing.receiveFiles, true)
  assert.equal(result.outgoing.clipboard.text, false)
  assert.equal(readSessionGrant(fields, 'control', ['456']), null)
})
