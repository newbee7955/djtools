import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { MockWebSocket, peer, other, viewGrant } from './remote-signaling-fixture.mjs'
import { createHmac } from 'node:crypto'
import { SignalingClient, resolveSignalingEdit } from '../src/main/services/remote-assist/signaling-client.ts'
import { RemoteAssistService } from '../src/main/services/remote-assist/remote-assist-service.ts'
import { DeviceIdentityStore } from '../src/main/services/remote-assist/device-identity-store.ts'

class MemoryStore {
  constructor() {
    this.storage = new Map()
  }
  get(key) { return this.storage.get(key) }
  set(key, value) { this.storage.set(key, value) }
  has(key) { return this.storage.has(key) }
}

test('saving the publicly displayed signaling URL preserves credentials only for the exact same endpoint', () => {
  const address = 'wss://signal.example/v1/signal'
  const previous = address + '?token=old-test-token'
  assert.equal(resolveSignalingEdit(address, previous), previous)
  assert.equal(resolveSignalingEdit(address, previous, true), address)
  assert.equal(resolveSignalingEdit(address + '?token=new', previous), address + '?token=new')
  assert.equal(resolveSignalingEdit('wss://other.example/v1/signal', previous), 'wss://other.example/v1/signal')
  assert.equal(resolveSignalingEdit('wss://signal.example/another', previous), 'wss://signal.example/another')
})

function createTestHarness() {
  let activeMockWs = null
  const identityStore = new DeviceIdentityStore({
    kvStore: new MemoryStore()
  })

  const createWs = (url) => {
    activeMockWs = new MockWebSocket(url)
    return activeMockWs
  }

  const signalingClient = new SignalingClient({
    signalingUrl: 'wss://test.signaling.com/v1/signal',
    createWebSocket: createWs,
    heartbeatIntervalMs: 100000 // avoid timer in test
  })

  const service = new RemoteAssistService({
    identityStore,
    signalingClient,
    displayName: 'Test Machine'
  })

  return {
    service,
    signalingClient,
    getWs: () => activeMockWs
  }
}

test('SignalingClient: connects and automatically registers local device code', async () => {
  const { service, signalingClient, getWs } = createTestHarness()
  await service.initialize()
  await signalingClient.connect()

  const ws = getWs()
  assert.ok(ws)
  assert.equal(ws.sentMessages.length >= 1, true)

  const registerMsg = ws.sentMessages[0]
  assert.equal(registerMsg.type, 'register')
  assert.match(registerMsg.from, /^\d{3} \d{3} \d{3}$/)
  assert.equal(registerMsg.v, 1)
})

test('RemoteAssistService: controller initiates session request with optional safetyCode', async () => {
  const { service, signalingClient, getWs } = createTestHarness()
  await service.initialize()
  await signalingClient.connect()

  const targetCode = '123 456 789'
  await service.requestSession(targetCode, 'control', '582109')

  assert.equal(service.getState().phase, 'requesting')
  assert.equal(service.getState().role, 'controller')
  assert.equal(service.getState().safetyCode, undefined)

  const ws = getWs()
  const requestMsg = ws.sentMessages.find((m) => m.type === 'session-request')
  assert.ok(requestMsg)
  assert.equal(requestMsg.to, targetCode)
  assert.equal(requestMsg.payload.permission, 'control')
  assert.equal(requestMsg.payload.safetyCode, undefined)
  assert.match(requestMsg.payload.pairingProof, /^[a-f0-9]{64}$/)
})

test('RemoteAssistService: controlled handles incoming request and verifies single-use pairing before native consent', async () => {
  const { service, signalingClient, getWs } = createTestHarness()
  await service.initialize()
  await signalingClient.connect()

  const info = await service.getDeviceInfo()
  assert.equal(info.safetyCode, undefined)
  const oneTime = service.refreshSafetyCode()

  let incomingRequestEvent = null
  service.onEvent((event) => {
    if (event.type === 'incoming-request') {
      incomingRequestEvent = event
    }
  })

  const ws = getWs()
  const now = Date.now()
  ws.simulateServerMessage({
    v: 1,
    type: 'session-request',
    from: peer.deviceCode,
    to: info.deviceCode,
    timestamp: now,
    payload: {
      sessionId: 's_req_123',
      fromDisplayName: 'Alice Laptop',
      permission: 'control',
      pairingProof: createHmac('sha256', oneTime).update(JSON.stringify(['pair-v2', peer.deviceCode.replace(/\s/g,''), info.deviceCode.replace(/\s/g,''), 's_req_123', 'test_nonce_123'])).digest('hex'),
      nonce: 'test_nonce_123',
      timestamp: now
    }
  })

  assert.ok(incomingRequestEvent)
  assert.equal(incomingRequestEvent.fromDeviceCode, peer.deviceCode)
  assert.equal(incomingRequestEvent.fromDisplayName, 'Alice Laptop')
  assert.equal(incomingRequestEvent.safetyCode, info.safetyCode)
  assert.equal(incomingRequestEvent.safetyCodeMatched, true)
  assert.equal(service.getState().phase, 'awaiting-consent')

  await service.respondToSession(incomingRequestEvent.requestId, 'view', viewGrant)
  assert.equal(service.getState().phase, 'connecting')

  const responseMsg = ws.sentMessages.find((m) => m.type === 'session-response')
  assert.ok(responseMsg)
  assert.equal(responseMsg.to, peer.deviceCode)
  assert.equal(responseMsg.payload.accepted, true)
  assert.equal(responseMsg.payload.permission, 'view')
  assert.equal(responseMsg.payload.safetyCode, undefined)
})

test('RemoteAssistService: view-only session strictly rejects input events', async () => {
  const { service } = createTestHarness()
  await service.initialize()

  // Manually set internal state to connected with view permission
  service.testSetState({
    sessionId: 's_view_only',
    role: 'controlled',
    phase: 'connected',
    permission: 'view',
    peerDeviceCode: peer.deviceCode
  })

  assert.throws(() => {
    service.handleRemoteInput({
      type: 'pointer-move',
      sessionId: 's_view_only',
      seq: 1,
      x: 0.5,
      y: 0.5
    })
  }, /view-only/)
})

test('RemoteAssistService: disconnect resets state to idle and releases resources', async () => {
  const { service, signalingClient, getWs } = createTestHarness()
  await service.initialize()
  await signalingClient.connect()

  service.testSetState({
    sessionId: 's_active',
    role: 'controlled',
    phase: 'connected',
    permission: 'control',
    peerDeviceCode: peer.deviceCode
  })

  await service.disconnect('user-initiated')
  assert.equal(service.getState().phase, 'idle')

  const ws = getWs()
  const disconnectMsg = ws.sentMessages.find((m) => m.type === 'disconnect')
  assert.ok(disconnectMsg)
})

test('RemoteAssistService: getIceServers delegates to buildIceServers and subscribes to onTurn', async () => {
  const source = await readFile(
    new URL('../src/main/services/remote-assist/remote-assist-service.ts', import.meta.url),
    'utf8'
  )

  assert.match(source, /return buildIceServers\(\{/)
  assert.match(source, /this\.signalingClient\.onTurn\(/)
  assert.match(source, /private async verifyRelayReachability\(/)
})

test('RemoteAssistService: STUN binding probe does not overstate TURN relay allocation success', async () => {
  const source = await readFile(
    new URL('../src/main/services/remote-assist/remote-assist-service.ts', import.meta.url),
    'utf8'
  )

  assert.match(source, /TURN UDP 端点可达（中继分配由 ICE 验证）/)
  assert.match(source, /TURN UDP 端点探测中/)
  assert.doesNotMatch(source, /TURN 中继可用/)
})
