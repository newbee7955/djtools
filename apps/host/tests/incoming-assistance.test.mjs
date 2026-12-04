import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { SignalServer } from '../../../services/remote-assist-signal/src/server.ts'
import { DeviceIdentityStore } from '../src/main/services/remote-assist/device-identity-store.ts'
import { RemoteAssistService } from '../src/main/services/remote-assist/remote-assist-service.ts'
import { SignalingClient } from '../src/main/services/remote-assist/signaling-client.ts'
import { peerIdentity } from './remote-signaling-fixture.mjs'

function next(subscribe, matches, description) {
  return new Promise((resolve, reject) => {
    const off = subscribe(event => {
      if (!matches(event)) return
      clearTimeout(timer)
      off()
      resolve(event)
    })
    const timer = setTimeout(() => { off(); reject(Error('No ' + description + ' received')) }, 1500)
  })
}

test('busy Windows host answers new manual and account requests without replacing the original consent request', async t => {
  const server = new SignalServer({ port: 0, bindHost: '127.0.0.1' })
  const endpoint = 'ws://127.0.0.1:' + await server.start() + '/v1/signal'
  const store = new DeviceIdentityStore({ kvStore: new Map() })
  const hostIdentity = await store.getOrCreate()
  const hostWire = new SignalingClient({ signalingUrl: endpoint })
  const phoneWire = new SignalingClient({ signalingUrl: endpoint })
  const host = new RemoteAssistService({ identityStore: store, signalingClient: hostWire })
  t.after(async () => {
    await host.disconnect()
    phoneWire.disconnect()
    hostWire.disconnect()
    await server.stop()
  })

  phoneWire.setIdentity(peerIdentity(), '豆角 Android')
  await host.initialize()
  await Promise.all([hostWire.connect(), phoneWire.connect()])
  const sendRequest = (sessionId, fields = {}) => phoneWire.sendSignal('session-request', hostIdentity.deviceCode,
    { sessionId, fromDisplayName: '豆角 Android', permission: 'view', nonce: randomUUID(), timestamp: Date.now(), ...fields })
  const original = 's_' + randomUUID()
  const prompt = next(host.onEvent.bind(host), e => e.type === 'incoming-request', 'manual consent event')
  sendRequest(original)
  const event = await prompt
  assert.equal(host.getState().phase, 'awaiting-consent')
  let repeatedPrompts = 0
  host.onEvent(e => { if (e.type === 'incoming-request') repeatedPrompts++ })
  let originalRejections = 0
  phoneWire.onMessage(e => { if (e.type === 'session-response' && e.payload.sessionId === original && !e.payload.accepted) originalRejections++ })
  sendRequest(original)
  for (const fields of [{}, { accountLeaseId: randomUUID() }]) {
    const sessionId = 's_' + randomUUID()
    const response = next(phoneWire.onMessage.bind(phoneWire), e => e.type === 'session-response' && e.payload.sessionId === sessionId, 'busy rejection')
    sendRequest(sessionId, fields)
    const denial = await response
    assert.equal(denial.verifiedPeerKey, hostIdentity.publicKey)
    assert.deepEqual(denial.payload, { sessionId, accepted: false, reason: 'peer-busy' })
  }
  assert.equal(repeatedPrompts, 0)
  assert.equal(originalRejections, 0)
  assert.equal(host.getState().sessionId, original)
  await host.respondToSession(event.requestId, 'deny')
  assert.equal(host.getState().phase, 'idle')
})
