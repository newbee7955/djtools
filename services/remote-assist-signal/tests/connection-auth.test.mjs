import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { deriveDeviceCodeFromPublicKey } from '../src/identity.ts'
import { normalizeSignalingUrl } from '../../../apps/host/src/main/services/remote-assist/signaling-client.ts'

test('production addresses upgrade to WSS while explicit loopback supports local development', () => {
  assert.equal(normalizeSignalingUrl('ws://signal.example.org/assist'),'wss://signal.example.org/assist')
  assert.equal(normalizeSignalingUrl('127.0.0.1:8080'),'ws://127.0.0.1:8080/')
})

test('registration binds a device to its one-time connection challenge and peer signatures cover SDP', async () => {
  const auth = await import('../src/wire-auth.ts').catch(() => ({}))
  assert.equal(typeof auth.registrationMessage,'function','missing challenge-bound registration')
  const keys=generateKeyPairSync('ed25519')
  const publicKey=keys.publicKey.export({format:'der',type:'spki'}).toString('base64')
  const from=deriveDeviceCodeFromPublicKey(publicKey), timestamp=Date.now()
  const makeSig=data=>sign(null,Buffer.from(data),keys.privateKey).toString('base64')
  const challenge='a'.repeat(64)
  const sig=makeSig(auth.registrationMessage(from,timestamp,challenge))
  const {verifyRegisterIdentity}=await import('../src/identity.ts')
  assert.equal(verifyRegisterIdentity({deviceCode:from,publicKey,timestamp,sig},challenge).ok,true)
  assert.equal(verifyRegisterIdentity({deviceCode:from,publicKey,timestamp,sig},'b'.repeat(64)).ok,false)
  const message={v:1,type:'offer',from,to:'321 456 789',timestamp,payload:{sessionId:'session',sdp:{type:'offer',sdp:'synthetic test SDP'}}}
  const proof=makeSig(auth.peerMessage(message))
  assert.equal(auth.verifyPeerMessage(message,publicKey,proof),true)
  assert.equal(auth.verifyPeerMessage({...message,to:from},publicKey,proof),false)
})
