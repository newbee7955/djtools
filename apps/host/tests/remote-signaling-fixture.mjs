import { EventEmitter } from 'node:events'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { deriveDeviceCodeFromPublicKey } from '../../../services/remote-assist-signal/src/identity.ts'
import { peerMessage } from '../../../services/remote-assist-signal/src/wire-auth.ts'

export function peerIdentity() {
  const pair = generateKeyPairSync('ed25519')
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  return { deviceCode: deriveDeviceCodeFromPublicKey(publicKey), publicKey,
    sign: value => sign(null, Buffer.from(value), pair.privateKey).toString('base64') }
}
export const peer = peerIdentity()
export const other = peerIdentity()
export const viewGrant = { permission: 'view', approvedDisplayId: 'synthetic-display', incoming: {}, outgoing: {} }

export class MockWebSocket extends EventEmitter {
  sentMessages = []
  readyState = 0
  constructor(url) {
    super()
    this.url = url
    process.nextTick(() => {
      this.readyState = 1
      this.emit('open')
      this.deliver({ v: 1, type: 'challenge', from: 'server', timestamp: Date.now(), payload: { challenge: randomBytes(32).toString('hex') } })
    })
  }
  send(data) {
    const msg = JSON.parse(data)
    this.sentMessages.push(msg)
    if (msg.type === 'register') {
      this.localCode = msg.from
      this.deliver({ v: 1, type: 'registered', from: 'server', to: msg.from, timestamp: Date.now(), payload: { deviceCode: msg.from } })
    }
  }
  close() { this.readyState = 3; this.emit('close') }
  deliver(msg) { this.emit('message', Buffer.from(JSON.stringify(msg))) }
  simulateServerMessage(msg) {
    if (msg.from === 'server') return this.deliver(msg)
    const signer = [peer,other].find(id => id.deviceCode === msg.from)
    const addressed = { ...msg, to: this.localCode }
    this.deliver(signer ? { ...addressed, publicKey: signer.publicKey, sig: signer.sign(peerMessage(addressed)) } : addressed)
  }
}
