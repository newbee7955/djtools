import { createPublicKey, verify } from 'node:crypto'

export const PEER_SIGNALS = new Set(['session-request', 'session-response', 'offer', 'answer', 'ice-candidate', 'disconnect'])
export const validChallenge = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export function registrationMessage(code: string, timestamp: number, challenge: string): string {
  return JSON.stringify(['doujiao-register-v2', code, timestamp, challenge])
}

interface PeerEnvelope {
  v: number
  type: string
  from: string
  to?: string
  timestamp: number
  payload?: unknown
}

export function peerMessage(message: PeerEnvelope): string {
  return JSON.stringify(['doujiao-peer-v2', message.v, message.type, message.from, message.to, message.timestamp, message.payload ?? null])
}

export function verifyProof(message: string, publicKey: unknown, signature: unknown): boolean {
  if (typeof publicKey !== 'string' || publicKey.length !== 60 || typeof signature !== 'string' || signature.length !== 88) return false
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    return key.asymmetricKeyType === 'ed25519' && verify(null, Buffer.from(message), key, Buffer.from(signature, 'base64'))
  } catch {
    return false
  }
}

export function verifyPeerMessage(message: PeerEnvelope, publicKey: unknown, signature: unknown): boolean {
  return message.v === 1 && PEER_SIGNALS.has(message.type) && !!message.to &&
    Number.isSafeInteger(message.timestamp) && Math.abs(Date.now() - message.timestamp) <= 60_000 &&
    verifyProof(peerMessage(message), publicKey, signature)
}
