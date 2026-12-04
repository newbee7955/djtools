import { peerMessage, registrationMessage } from '../src/wire-auth.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { SignalServer, WebSocketConnection } from '../src/server.ts'
import { generateTurnCredentials } from '../src/turn-credentials.ts'
import { deriveDeviceCodeFromPublicKey } from '../src/identity.ts'

/** 构造一个客户端 -> 服务端的 WebSocket 帧 */
function buildFrame(opcode, payload, options = {}) {
  const fin = options.fin !== false
  const mask = options.mask !== false
  const b0 = (fin ? 0x80 : 0x00) | opcode
  const len = payload.length
  let header
  if (len <= 125) {
    header = Buffer.from([b0, (mask ? 0x80 : 0x00) | len])
  } else if (len <= 65535) {
    header = Buffer.alloc(4)
    header[0] = b0
    header[1] = (mask ? 0x80 : 0x00) | 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = b0
    header[1] = (mask ? 0x80 : 0x00) | 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  const parts = [header]
  if (mask) {
    const key = Buffer.from([0x01, 0x02, 0x03, 0x04])
    parts.push(key)
    const masked = Buffer.from(payload)
    for (let i = 0; i < masked.length; i++) masked[i] ^= key[i % 4]
    parts.push(masked)
  } else {
    parts.push(Buffer.from(payload))
  }
  return Buffer.concat(parts)
}

class FakeSocket extends EventEmitter {
  constructor() {
    super()
    this.writable = true
    this.written = []
    this.destroyed = false
  }
  write(buf) {
    this.written.push(Buffer.from(buf))
    return true
  }
  destroy() {
    this.destroyed = true
    this.emit('close')
  }
}

test('WebSocketConnection: reassembles fragmented client frames', () => {
  const socket = new FakeSocket()
  const conn = new WebSocketConnection(socket)
  const messages = []
  conn.onMessage((m) => messages.push(m))

  const json = Buffer.from(JSON.stringify({ type: 'ping', from: '111111111' }))
  socket.emit('data', buildFrame(0x1, json.subarray(0, 5), { fin: false }))
  assert.equal(messages.length, 0)
  socket.emit('data', buildFrame(0x0, json.subarray(5), { fin: true }))

  assert.equal(messages.length, 1)
  assert.equal(messages[0].type, 'ping')
})

test('WebSocketConnection: replies to ping with pong and rejects unmasked frames', () => {
  const socket = new FakeSocket()
  const conn = new WebSocketConnection(socket)
  conn.onMessage(() => {})

  socket.emit('data', buildFrame(0x9, Buffer.from('hi')))
  const pong = socket.written.find((b) => (b[0] & 0x0f) === 0xa)
  assert.ok(pong, 'should have written a pong frame')

  const unmasked = new FakeSocket()
  const conn2 = new WebSocketConnection(unmasked)
  conn2.onMessage(() => {})
  unmasked.emit('data', buildFrame(0x1, Buffer.from('{}'), { mask: false }))
  assert.equal(unmasked.destroyed, true)
})

test('WebSocketConnection: closes on an oversized declared frame length', () => {
  const socket = new FakeSocket()
  const conn = new WebSocketConnection(socket)
  conn.onMessage(() => {})

  const header = Buffer.alloc(10)
  header[0] = 0x81
  header[1] = 0x80 | 127
  header.writeBigUInt64BE(BigInt(600 * 1024), 2) // 超过 512KB 上限
  socket.emit('data', header)

  assert.equal(socket.destroyed, true)
})

function createIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pubDer = publicKey.export({ type: 'spki', format: 'der' })
  const publicKeyBase64 = pubDer.toString('base64')
  const deviceCode = deriveDeviceCodeFromPublicKey(publicKeyBase64)
  const sign = (payload) => crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
  return { publicKeyBase64, deviceCode, sign }
}

function createTestClient(identity, serverPort, options = {}) {
  let ws = null
  const receivedMessages = []
  const messageResolvers = []

  const connect = async () => {
    return new Promise((resolve, reject) => {
      const query = options.token ? `?token=${options.token}` : ''
      ws = new globalThis.WebSocket(`ws://127.0.0.1:${serverPort}${query}`)
      const register = (challenge) => {
        const timestamp = Date.now()
        const from = options.spoofFrom || identity.deviceCode
        ws.send(JSON.stringify({
          v: 1,
          type: 'register',
          from,
          timestamp,
          sig: options.registerSig !== undefined ? options.registerSig : identity.sign(registrationMessage(from, timestamp, challenge)),
          payload: {
            displayName: `Device ${from}`,
            publicKey: options.spoofPublicKey || identity.publicKeyBase64
          }
        }))
        resolve()
      }
      ws.onerror = reject
      ws.onmessage = (event) => {
        const msg = JSON.parse(event.data)
        if (msg.type === 'challenge') { register(msg.payload.challenge); return }
        if (messageResolvers.length > 0) {
          messageResolvers.shift()(msg)
        } else {
          receivedMessages.push(msg)
        }
      }
    })
  }

  const send = (envelope) => {
    const message = {
      v: 1,
      timestamp: Date.now(),
      from: options.spoofFrom || identity.deviceCode,
      ...envelope
    }
    ws.send(JSON.stringify({...message, sig: identity.sign(peerMessage(message))}))
  }

  const waitForNextMessage = () => {
    if (receivedMessages.length > 0) {
      return Promise.resolve(receivedMessages.shift())
    }
    return new Promise((resolve) => {
      messageResolvers.push(resolve)
    })
  }

  const close = () => {
    if (ws) ws.close()
  }

  return { connect, send, waitForNextMessage, close }
}

test('generateTurnCredentials produces 5-minute ephemeral HMAC credentials', () => {
  const creds = generateTurnCredentials('839 201 442', 'turn_shared_secret_key')
  assert.ok(creds.username)
  assert.ok(creds.credential)
  assert.ok(Array.isArray(creds.urls))
  assert.deepEqual(creds.urls, [
    'turn:turn.doujiao.dev:3478?transport=udp',
    'turn:turn.doujiao.dev:3478?transport=tcp'
  ])
  assert.equal(creds.urls.some((u) => u.startsWith('stun:')), false)
})

test('SignalServer: health expires a silent registration while a client sending heartbeats stays online', { timeout: 6000 }, async (t) => {
  const server = new SignalServer({ port: 0, idleTimeoutMs: 500 })
  const port = await server.start()
  const active = createTestClient(createIdentity(), port)
  const silent = createTestClient(createIdentity(), port)
  let heartbeat
  t.after(async () => {
    clearInterval(heartbeat)
    active.close()
    silent.close()
    await server.stop()
  })
  const count = async () => (await (await fetch('http://127.0.0.1:' + port + '/health')).json()).onlineDevices
  for (const client of [active, silent]) {
    await client.connect()
    assert.equal((await client.waitForNextMessage()).type, 'registered')
  }
  assert.equal(await count(), 2)
  heartbeat = setInterval(() => active.send({ type: 'ping' }), 80)
  await new Promise(resolve => setTimeout(resolve, 850))
  assert.equal(await count(), 1)
  clearInterval(heartbeat)
  await new Promise(resolve => setTimeout(resolve, 800))
  assert.equal(await count(), 0)
})

test('a failed monitor listener does not stop signaling', async t => {
  const server = new SignalServer({ port: 0, monitorSocket: 'invalid\0socket' })
  const port = await server.start()
  t.after(() => server.stop())
  assert.equal((await fetch('http://127.0.0.1:' + port + '/health')).status, 200)
})

test('private monitor follows signed sessions, activity and replacement without exposing credentials', { timeout: 6000 }, async t => {
  const id = crypto.randomUUID()
  const socketPath = process.platform === 'win32' ? '//./pipe/' + id : path.join(os.tmpdir(), id + '.sock')
  const server = new SignalServer({ port: 0, monitorSocket: socketPath, turnSecret: 'private-test' })
  const port = await server.start()
  t.after(() => server.stop())
  const snapshot = () => new Promise((resolve, reject) => {
    http.get({ socketPath, path: '/', agent: false }, res => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve(JSON.parse(body)))
    }).on('error', reject)
  })
  const a = createIdentity(), b = createIdentity()
  async function register(identity) {
    const client = createTestClient(identity, port)
    await client.connect()
    assert.equal((await client.waitForNextMessage()).type, 'registered')
    return client
  }
  const alice = await register(a), bob = await register(b)
  assert.equal((await fetch('http://127.0.0.1:' + port + '/api/status')).status, 404)
  assert.equal((await snapshot()).devices.length, 2)
  const msg = { sessionId: 'private_id', pairingProof: 'confidential', permission: 'control' }
  const send = async (type, reverse, extra = {}) => {
    const target = reverse ? a : b
    ;(reverse ? bob : alice).send({ type, to: target.deviceCode, payload: { ...msg, ...extra } })
    assert.equal((await (reverse ? alice : bob).waitForNextMessage()).type, type)
    return snapshot()
  }
  assert.equal((await send('session-request', false)).sessions[0].phase, 'pending')
  assert.equal((await send('session-response', true, { accepted: false })).sessions.length, 0)
  await send('session-request', false)
  assert.equal((await send('session-response', true, { accepted: true, permission: 'view' })).sessions[0].permission, 'view')
  const state = await send('answer', true, { sdp: 'confidential' })
  assert.equal(state.sessions[0].phase, 'answered')
  assert.doesNotMatch(JSON.stringify(state), /private|confidential|publicKey|socket|credential|pairing|sdp/i)
  assert.equal((await send('disconnect', false)).sessions.length, 0)
  await send('session-request', false)
  await register(b)
  alice.send({ type: 'ping' })
  await alice.waitForNextMessage()
  const last = await snapshot()
  assert.equal(last.devices.length, 2)
  assert.equal(last.sessions.length, 0)
  const device = last.devices.find(d => d.code === a.deviceCode.replaceAll(' ', ''))
  assert.ok(device.lastSeenAt > device.registeredAt)
})

test('SignalServer: registers two clients and forwards session envelopes', async () => {
  const server = new SignalServer({ port: 0, turnSecret: 'test_turn_secret' })
  const port = await server.start()

  const idA = createIdentity()
  const idB = createIdentity()
  const clientA = createTestClient(idA, port)
  const clientB = createTestClient(idB, port)

  await clientA.connect()
  await clientB.connect()

  const ackA = await clientA.waitForNextMessage()
  assert.equal(ackA.type, 'registered')
  const ackB = await clientB.waitForNextMessage()
  assert.equal(ackB.type, 'registered')

  clientA.send({
    type: 'session-request',
    to: idB.deviceCode,
    payload: { sessionId: 's_1', permission: 'control', safetyCode: '654321' }
  })

  const reqReceivedByB = await clientB.waitForNextMessage()
  assert.equal(reqReceivedByB.type, 'session-request')
  assert.equal(reqReceivedByB.from, idA.deviceCode)
  assert.equal(reqReceivedByB.payload.safetyCode, '654321')

  clientB.send({
    type: 'session-response',
    to: idA.deviceCode,
    payload: { sessionId: 's_1', accepted: true, permission: 'control' }
  })

  const respReceivedByA = await clientA.waitForNextMessage()
  assert.equal(respReceivedByA.type, 'session-response')
  assert.equal(respReceivedByA.from, idB.deviceCode)
  assert.equal(respReceivedByA.payload.accepted, true)

  clientA.close()
  clientB.close()
  await server.stop()
})

test('SignalServer: returns PEER_OFFLINE error if destination device is not registered', async () => {
  const server = new SignalServer({ port: 0, turnSecret: 'test_turn_secret' })
  const port = await server.start()

  const idA = createIdentity()
  const clientA = createTestClient(idA, port)
  await clientA.connect()
  await clientA.waitForNextMessage() // registered ack

  clientA.send({
    type: 'session-request',
    to: '999 999 999',
    payload: { sessionId: 's_x', permission: 'control' }
  })

  const err = await clientA.waitForNextMessage()
  assert.equal(err.type, 'error')
  assert.equal(err.payload.code, 'PEER_OFFLINE')
  assert.equal(err.payload.peerDeviceCode, '999 999 999')
  assert.equal(err.payload.sessionId, 's_x')

  clientA.close()
  await server.stop()
})

test('SignalServer: rejects registration with an invalid signature', async () => {
  const server = new SignalServer({ port: 0 })
  const port = await server.start()

  const idA = createIdentity()
  const other = createIdentity()
  const client = createTestClient(idA, port, {
    // 使用他人私钥签名，签名与声明公钥不匹配
    registerSig: other.sign(`${idA.deviceCode}:${Date.now()}`)
  })
  await client.connect()

  const err = await client.waitForNextMessage()
  assert.equal(err.type, 'error')
  assert.equal(err.payload.code, 'REGISTER_REJECTED')
  assert.match(err.payload.message, /BAD_SIGNATURE/)

  await server.stop()
})

test('SignalServer: rejects registration when device code does not match public key', async () => {
  const server = new SignalServer({ port: 0 })
  const port = await server.start()

  const realIdentity = createIdentity()
  const attacker = createIdentity()
  const client = createTestClient(attacker, port, {
    // 冒充 realIdentity 的设备码，但用 attacker 自己的公钥/签名
    spoofFrom: realIdentity.deviceCode
  })
  await client.connect()

  const err = await client.waitForNextMessage()
  assert.equal(err.type, 'error')
  assert.equal(err.payload.code, 'REGISTER_REJECTED')
  assert.match(err.payload.message, /DEVICE_CODE_MISMATCH/)

  await server.stop()
})

test('SignalServer: rejects forwarded envelopes whose "from" does not match the registered socket', async () => {
  const server = new SignalServer({ port: 0 })
  const port = await server.start()

  const idA = createIdentity()
  const idB = createIdentity()
  const clientA = createTestClient(idA, port)
  const clientB = createTestClient(idB, port)

  await clientA.connect()
  await clientB.connect()
  await clientA.waitForNextMessage() // ack
  await clientB.waitForNextMessage() // ack

  // A 冒充 B 的身份向 B 发送信令
  clientA.send({
    type: 'session-request',
    from: idB.deviceCode,
    to: idB.deviceCode,
    payload: { sessionId: 's_spoof', permission: 'control' }
  })

  const err = await clientA.waitForNextMessage()
  assert.equal(err.type, 'error')
  assert.equal(err.payload.code, 'IDENTITY_MISMATCH')

  clientA.close()
  clientB.close()
  await server.stop()
})

test('SignalServer: rejects unauthorized clients when authToken is configured', async () => {
  const server = new SignalServer({ port: 0, authToken: 'secret123' })
  const port = await server.start()

  await assert.rejects(async () => {
    await new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(`ws://127.0.0.1:${port}`)
      ws.onopen = resolve
      ws.onerror = reject
    })
  })

  await assert.rejects(async () => {
    await new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(`ws://127.0.0.1:${port}?token=wrong_token`)
      ws.onopen = resolve
      ws.onerror = reject
    })
  })

  const connected = await new Promise((resolve, reject) => {
    const ws = new globalThis.WebSocket(`ws://127.0.0.1:${port}?token=secret123`)
    ws.onopen = () => {
      ws.close()
      resolve(true)
    }
    ws.onerror = reject
  })
  assert.equal(connected, true)

  await server.stop()
})
