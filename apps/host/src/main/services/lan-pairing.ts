import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'

const minute = 60_000
export const pairLifetime = 5 * minute
export const sessionLifetime = 60 * minute

type Invitation = { pin: string; ticket: string; expiresAt: number }
type RateWindow = { count: number; expiresAt: number }
export type LanSession = {
  id: string
  token: string
  ip: string
  expiresAt: number
  controller: AbortController
  requests: RateWindow
  writes: RateWindow
}

function matches(expected: string, value: unknown): boolean {
  if (typeof value !== 'string' || value.length !== expected.length) return false
  const left = Buffer.from(expected)
  const right = Buffer.from(value)
  return left.length === right.length && timingSafeEqual(left, right)
}

function count(window: RateWindow, now: number) {
  if (window.expiresAt <= now) {
    window.count = 0
    window.expiresAt = now + minute
  }
  return ++window.count
}

export class LanPairing {
  private pending?: Invitation
  private readonly sessions = new Map<string, LanSession>()
  private readonly previousPins = new Map<string, number>()
  private readonly failures = new Map<string, RateWindow>()
  private global: RateWindow = { count: 0, expiresAt: 0 }
  private readonly now: () => number

  constructor(now = Date.now) {
    this.now = now
  }

  public invitation(): Invitation {
    const now = this.now()
    if (!this.pending || this.pending.expiresAt <= now) {
      for (const [pin, expiresAt] of this.previousPins) {
        if (expiresAt <= now) this.previousPins.delete(pin)
      }
      let pin: string
      do {
        pin = String(randomInt(100000, 1000000))
      } while (this.previousPins.has(pin))
      this.pending = { pin, ticket: randomBytes(32).toString('base64url'), expiresAt: now + pairLifetime }
      this.previousPins.set(pin, this.pending.expiresAt)
    }
    return this.pending
  }

  public rotateInvitation() {
    this.pending = undefined
  }

  public expire() {
    const now = this.now()
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now) this.remove(token)
    }
    for (const [ip, window] of this.failures) {
      if (window.expiresAt <= now) this.failures.delete(ip)
    }
  }

  private remove(token: string) {
    const session = this.sessions.get(token)
    if (session) {
      this.sessions.delete(token)
      session.controller.abort()
    }
  }

  public revoke() {
    for (const token of this.sessions.keys()) this.remove(token)
    this.rotateInvitation()
    this.failures.clear()
    this.global = { count: 0, expiresAt: 0 }
  }

  public authorize(token: string, ip: string): LanSession | undefined {
    const session = this.sessions.get(token)
    if (session && session.expiresAt <= this.now()) {
      this.remove(token)
      return
    }
    return session?.ip === ip ? session : undefined
  }

  public allowRequest(session: LanSession, write: boolean): boolean {
    const now = this.now()
    if (count(session.requests, now) > 240) return false
    return !write || count(session.writes, now) <= 30
  }

  public exchange(
    ip: string,
    input: { pin?: unknown; ticket?: unknown }
  ): { status: 200; session: LanSession } | { status: 401 | 429 } {
    this.expire()
    const now = this.now()
    const local = this.failures.get(ip)
    if (
      (local && local.count >= 5) ||
      (now < this.global.expiresAt && this.global.count >= 40) ||
      this.sessions.size >= 32
    ) {
      return { status: 429 }
    }
    const invitation = this.invitation()
    if (!matches(invitation.ticket, input.ticket) && !matches(invitation.pin, input.pin)) {
      const window = local || { count: 0, expiresAt: 0 }
      count(window, now)
      count(this.global, now)
      this.failures.set(ip, window)
      return { status: 401 }
    }
    this.rotateInvitation()
    this.failures.delete(ip)
    const session = {
      id: randomUUID(),
      token: randomBytes(32).toString('base64url'),
      ip,
      expiresAt: now + sessionLifetime,
      controller: new AbortController(),
      requests: { count: 0, expiresAt: 0 },
      writes: { count: 0, expiresAt: 0 }
    }
    this.sessions.set(session.token, session)
    return { status: 200, session }
  }
}
