import http from 'node:http'
import { lstatSync, unlinkSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { normalizeDeviceCode } from './identity.ts'
import type { SessionRegistry } from './session-registry.ts'

interface Negotiation {
  id: string
  from: string
  to: string
  phase: 'pending' | 'accepted' | 'answered'
  permission: 'view' | 'control'
  startedAt: number
  expiresAt: number
}

// The desktop allows one assistance session at a time. Track at most one
// outgoing request per device, never the envelopes, proofs or WebRTC data.
export class Negotiations {
  private outgoing = new Map<string, Negotiation>()

  observe(type: string, sender: string, target: string, payload: any, now = Date.now()) {
    const id = payload?.sessionId
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(id)) return
    const from = normalizeDeviceCode(sender), to = normalizeDeviceCode(target)
    if (from === to) return
    const permission = payload.permission === 'control' ? 'control' : 'view'
    if (type === 'session-request') {
      this.outgoing.set(from, { id, from, to, permission, phase: 'pending', startedAt: now, expiresAt: now + 60_000 })
      return
    }
    const match = (a: string, b: string) => {
      const row = this.outgoing.get(a)
      return row && row.id === id && row.to === b && row.expiresAt > now ? row : undefined
    }
    if (type === 'disconnect') {
      if (match(from, to)) this.outgoing.delete(from)
      if (match(to, from)) this.outgoing.delete(to)
      return
    }
    const row = match(to, from)
    if (!row) return
    if (type === 'session-response' && row.phase === 'pending') {
      if (payload.accepted !== true) { this.outgoing.delete(to); return }
      row.phase = 'accepted'
      row.permission = permission
      row.expiresAt = now + 30_000
    } else if (type === 'answer' && row.phase === 'accepted') {
      row.phase = 'answered'
      row.expiresAt = Infinity
    }
  }

  remove(code: string) {
    const clean = normalizeDeviceCode(code)
    this.outgoing.delete(clean)
    for (const [key, row] of this.outgoing) if (row.to === clean) this.outgoing.delete(key)
  }

  list(now = Date.now()) {
    for (const [key, row] of this.outgoing) if (row.expiresAt <= now) this.outgoing.delete(key)
    return Array.from(this.outgoing.values(), ({ from, to, startedAt, phase, permission }) =>
      ({ from, to, startedAt, phase, permission }))
  }
}

export interface SignalSnapshot {
  devices: ReturnType<SessionRegistry['snapshot']>
  sessions: ReturnType<Negotiations['list']>
  idleTimeoutMs: number
}

export async function listenMonitor(path: string, snapshot: () => SignalSnapshot) {
  if (process.platform !== 'win32') {
    if (!isAbsolute(path)) throw new Error('Use an absolute private socket path')
    // Dedicated directory, one signal process. Recover a socket left by a container restart.
    if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path)
  }
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/') { res.writeHead(404).end(); return }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(snapshot()))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, resolve)
  })
  return server
}
