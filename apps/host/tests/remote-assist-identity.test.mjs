import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  DeviceIdentityStore,
  deriveDeviceCodeFromPublicKey,
  deriveSafetyCode,
  generateRandomSafetyCode
} from '../src/main/services/remote-assist/device-identity-store.ts'

class MemoryStore {
  constructor() {
    this.storage = new Map()
  }
  get(key) {
    return this.storage.get(key)
  }
  set(key, value) {
    this.storage.set(key, value)
  }
  has(key) {
    return this.storage.has(key)
  }
}

class FakeSafeStorage {
  isEncryptionAvailable() {
    return true
  }
  encryptString(plainText) {
    return Buffer.from(plainText, 'utf8')
  }
  decryptString(encryptedBuffer) {
    return encryptedBuffer.toString('utf8')
  }
}

test('deriveDeviceCodeFromPublicKey: generates a formatted 9-digit code', () => {
  const code = deriveDeviceCodeFromPublicKey('mock_ed25519_public_key_data')
  assert.match(code, /^\d{3} \d{3} \d{3}$/)
  // Deterministic
  assert.equal(code, deriveDeviceCodeFromPublicKey('mock_ed25519_public_key_data'))
})

test('deriveSafetyCode: derives a stable 6-digit confirmation code from transcript', () => {
  const code = deriveSafetyCode('transcript_data_hash_12345')
  assert.match(code, /^\d{6}$/)
  assert.equal(code, deriveSafetyCode('transcript_data_hash_12345'))
})

test('DeviceIdentityStore: generates and persists stable identity encrypted with safeStorage', async () => {
  const storeMap = new MemoryStore()
  const fakeSafe = new FakeSafeStorage()
  const store = new DeviceIdentityStore({
    kvStore: storeMap,
    safeStorage: fakeSafe
  })

  const id1 = await store.getOrCreate()
  assert.ok(id1.rawDeviceId)
  assert.match(id1.deviceCode, /^\d{3} \d{3} \d{3}$/)
  assert.ok(id1.publicKey)
  assert.equal(typeof id1.sign, 'function')

  // Sign and verify
  const message = 'test-remote-assist-handshake'
  const sig = id1.sign(message)
  const isVerified = crypto.verify(
    null,
    Buffer.from(message, 'utf8'),
    crypto.createPublicKey({ key: Buffer.from(id1.publicKey, 'base64'), format: 'der', type: 'spki' }),
    Buffer.from(sig, 'base64')
  )
  assert.equal(isVerified, true)

  // Re-instantiate store with same underlying storage
  const store2 = new DeviceIdentityStore({
    kvStore: storeMap,
    safeStorage: fakeSafe
  })
  const id2 = await store2.getOrCreate()
  assert.equal(id1.rawDeviceId, id2.rawDeviceId)
  assert.equal(id1.deviceCode, id2.deviceCode)
  assert.equal(id1.publicKey, id2.publicKey)
})

test('DeviceIdentityStore: initializes an ephemeral safetyCode and supports manual refresh', async () => {
  const kv = new MemoryStore()
  const store = new DeviceIdentityStore({ kvStore: kv })

  const code1 = store.getSafetyCode()
  assert.match(code1, /^\d{6}$/)

  // Getting again returns the exact same persistent code
  const code2 = store.getSafetyCode()
  assert.equal(code1, code2)

  // Refresh generates a new 6-digit code
  const refreshedCode = store.refreshSafetyCode()
  const display = store.pairingDisplay(false)
  assert.equal(display.value, refreshedCode)
  assert.equal(display.expires, store.pairingDisplay(false).expires)
  assert.match(refreshedCode, /^\d{6}$/)
  assert.equal(store.getSafetyCode(), refreshedCode)

  // Verify generateRandomSafetyCode format
  const rand = generateRandomSafetyCode()
  assert.match(rand, /^\d{6}$/)
})

test('DeviceIdentityStore: no-arg instantiation maintains stable safetyCode across multiple calls', () => {
  const store = new DeviceIdentityStore()
  const code1 = store.getSafetyCode()
  assert.match(code1, /^\d{6}$/)
  const code2 = store.getSafetyCode()
  assert.equal(code1, code2)
})

test('DeviceIdentityStore: purges legacy safetyCode and preserves signalingUrl when identity is regenerated', async () => {
  const kv = new MemoryStore()
  // 预置一份身份字段残缺但含配置的旧数据，触发重新生成身份
  kv.set('remote_assist_device_identity_v1', {
    rawDeviceId: 'old',
    deviceCode: '111 111 111',
    publicKey: '',
    encryptedPrivateKey: '',
    safetyCode: '654321',
    signalingUrl: 'ws://custom.example:9000'
  })

  const store = new DeviceIdentityStore({ kvStore: kv })
  const identity = await store.getOrCreate()
  assert.ok(identity.deviceCode)
  assert.equal(kv.get('remote_assist_device_identity_v1').safetyCode, undefined)
  assert.equal(store.getSignalingUrl(), 'ws://custom.example:9000')
})

test('DeviceIdentityStore: uses an ephemeral identity when safeStorage is unavailable', async () => {
  const kv = new MemoryStore()
  const store1 = new DeviceIdentityStore({ kvStore: kv })
  const id1 = await store1.getOrCreate()

  const store2 = new DeviceIdentityStore({ kvStore: kv })
  const id2 = await store2.getOrCreate()

  assert.notEqual(id1.publicKey, id2.publicKey)
  assert.equal(kv.has('remote_assist_device_identity_v1'), false)
})

test('migration recovers an unmarked legacy identity and wraps its verified key with system protection', async () => {
  const kv = new MemoryStore()
  const key = 'remote_assist_device_identity_v1'
  const pair = crypto.generateKeyPairSync('ed25519')
  const pub = pair.publicKey.export({ format: 'der', type: 'spki' })
  const priv = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
  const legacy = { rawDeviceId: 'fixture', publicKey: pub.toString('base64'), deviceCode: deriveDeviceCodeFromPublicKey(pub),
    encryptedPrivateKey: Buffer.from(priv).toString('base64') }
  kv.set(key, { ...legacy })
  const protectedStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from('wrapped:' + value),
    decryptString(value) {
      const text = value.toString()
      if (!text.startsWith('wrapped:')) throw new Error('not a wrapped key')
      return text.slice(8)
    }
  }
  const create = () => new DeviceIdentityStore({ kvStore: kv, safeStorage: protectedStorage }).getOrCreate()
  assert.equal((await create()).publicKey, legacy.publicKey)
  assert.equal(kv.get(key).privateKeyProtected, true)
  assert.notEqual(kv.get(key).encryptedPrivateKey, legacy.encryptedPrivateKey)
  assert.equal((await create()).deviceCode, legacy.deviceCode)
  const mismatched = { ...legacy, publicKey: crypto.generateKeyPairSync('ed25519').publicKey.export({ format:'der', type:'spki' }).toString('base64') }
  kv.set(key, mismatched)
  await assert.rejects(create)
  assert.equal(kv.get(key).encryptedPrivateKey, mismatched.encryptedPrivateKey)
})

test('signaling query credentials migrate to protected storage and survive a restart', () => {
  const kv = new MemoryStore()
  const key = 'remote_assist_device_identity_v1'
  const url = 'wss://signal.example/v1/signal?token=fixture-only'
  kv.set(key, { signalingUrl: url })
  const create = () => new DeviceIdentityStore({ kvStore: kv, safeStorage: new FakeSafeStorage() })
  const store = create()
  assert.equal(store.getSignalingUrl(), url)
  assert.equal(kv.get(key).signalingUrl, 'wss://signal.example/v1/signal')
  assert.ok(!JSON.stringify(kv.get(key)).includes('fixture-only'))
  assert.equal(create().getSignalingUrl(), url)
  store.setSignalingUrl('wss://other.example')
  assert.equal(create().getSignalingUrl(), 'wss://other.example')
})

