import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { hash, verify } from '@node-rs/argon2'
import type { Pool, PoolClient } from 'pg'
import { deriveDeviceCodeFromPublicKey, normalizeDeviceCode } from '../identity.ts'
import { HumanCheck, type HumanOptions } from './human.ts'
import { loginBucket, networkPrefix, weakPassword } from './security.ts'
import { verifyProof } from '../wire-auth.ts'
import { accessRoute, ACCESS_ROUTES } from './access.ts'
import { LeaseNotifications, type Revocation } from './lease-notifications.ts'

type Purpose = 'register' | 'reset'
type Db = Pick<PoolClient, 'query'>
type Input = Record<string, unknown>
export type Session = { id: string, email: string, token_hash: string, device_key: string | null }
export type Presence = (code: string) => { publicKey?: string, connectionId?: string, lastSeenAt: number } | undefined
export interface AccountOptions {
  db: Pool
  secret: Buffer
  humanOptions?:HumanOptions
  registration: 'invite' | 'public' | 'closed'
  invite?: string
  sendCode: (email: string, purpose: Purpose, code: string) => Promise<void>
  globalMailHourly?: number
  maxDevices?: number
  maxSessions?: number
  auditRetentionDays?: number
  trustedProxy?: string
}
export class AccountError extends Error {
  status: number
  constructor(status: number, code: string) { super(code); this.status = status }
}
function deny(status: number, code: string): never { throw new AccountError(status, code) }

export function emailAddress(value: unknown): string {
  if (typeof value !== 'string') return deny(400, 'INVALID_EMAIL')
  const email = value.trim().toLowerCase()
  // Deliberately accept only a single bare addr-spec. Never allow SMTP address lists or display names.
  if (email.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) return deny(400, 'INVALID_EMAIL')
  return email
}
function passwordValue(value: unknown, creating: boolean): string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > 256 || (creating && ([...value].length < 15 || weakPassword(value)))) return deny(400, 'INVALID_PASSWORD')
  return value
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(digest(a), 'hex'), Buffer.from(digest(b), 'hex'))
const opaque = () => randomBytes(32).toString('base64url')
const passwordOptions = { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1 }
export const PUBLIC_ROUTES = new Set(['POST register/code','POST register/complete','POST reset/code','POST reset/complete','POST login'])
export const MEMBER_ROUTES = new Set(['GET me','POST logout','POST devices/challenge','POST devices/bind','GET devices','POST devices/unbind'])

export class AccountService {
  readonly human?:HumanCheck
  readonly options: AccountOptions
  private dummyHash = ''
  private notifications?: LeaseNotifications
  private sweep?: NodeJS.Timeout
  constructor(options: AccountOptions) {
    if (options.secret.length < 32) throw Error('ACCOUNT_SECRET must contain at least 32 bytes')
    for (const n of [options.maxDevices,options.maxSessions,options.auditRetentionDays]) {
      if (n!==undefined && (!Number.isSafeInteger(n) || n<1 || n>1_000_000)) throw Error('Account limits must be positive integers up to 1000000')
    }
    this.options = options
    if(options.humanOptions)this.human=new HumanCheck(options,options.humanOptions)
  }
  async start(onRevoke?: (revocation: Revocation) => void) {
    const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
    await this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(542661834)')
      await db.query(schema)
    })
    await this.prune()
    this.dummyHash = await hash(opaque(), passwordOptions)
    if (onRevoke) {
      this.notifications = new LeaseNotifications(this.options.db,onRevoke)
      await this.notifications.start()
    }
    this.sweep = setInterval(() => this.prune().catch(() => console.warn('[accounts] expired-record cleanup failed')), 15 * 60_000)
    this.sweep.unref()
  }
  stop() { clearInterval(this.sweep); this.notifications?.stop() }
  async disconnected(connectionId: string) {
    await this.options.db.query('DELETE FROM ra_leases WHERE controller_connection=$1 OR target_connection=$1',[connectionId])
  }
  private async prune() {
    await this.transaction(async db => {
      await db.query("DELETE FROM ra_audit WHERE created_at < now()-$1 * interval '1 day'",[this.options.auditRetentionDays ?? 90])
      await db.query("DELETE FROM ra_login_failures WHERE last_failure < now()-interval '24 hours'")
      await db.query("DELETE FROM ra_leases WHERE LEAST(controller_until,target_until)<=clock_timestamp()")
      for (const table of ['ra_challenges', 'ra_sessions', 'ra_email_codes', 'ra_limits','ra_human_proofs']) {
        await db.query('DELETE FROM ' + table + ' WHERE expires_at <= now()')
      }
    })
  }
  async transaction<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.options.db.connect()
    try {
      await client.query('BEGIN')
      const result = await fn(client)
      await client.query('COMMIT')
      return result
    } catch (e) {
      await client.query('ROLLBACK')
      throw e
    } finally { client.release() }
  }
  private mac(...parts: string[]) { return createHmac('sha256', this.options.secret).update(JSON.stringify(parts)).digest('hex') }
  private async reserve(db:Db,scope:string,key:string,limit:number,seconds:number):Promise<number> {
    const result = await db.query(
      `INSERT INTO ra_limits (bucket,hits,expires_at) VALUES($1,1,now()+$2 * interval '1 second')
       ON CONFLICT (bucket) DO UPDATE SET hits=CASE WHEN ra_limits.expires_at<=now() THEN 1 ELSE ra_limits.hits+1 END,
       expires_at=CASE WHEN ra_limits.expires_at<=now() THEN EXCLUDED.expires_at ELSE ra_limits.expires_at END
       WHERE ra_limits.expires_at<=now() OR ra_limits.hits < $3 RETURNING hits`, [this.mac('limit',scope,key), seconds, limit])
    return result.rows[0]?.hits ?? 0
  }
  private async throttle(scope:string,key:string,limit:number,seconds:number) {
    const hits=await this.reserve(this.options.db,scope,key,limit,seconds)
    if(!hits)deny(429,'RATE_LIMITED')
    return hits
  }
  async audit(db: Db, action: string, outcome: string, id?: string, actor?: string, subject?: string) {
    await db.query('INSERT INTO ra_audit(account_id, action, outcome, actor, subject) VALUES($1,$2,$3,$4,$5)',
      [id ?? null, action, outcome, actor ?? null, subject ?? null])
  }
  async dispatch(route: string, body: Input, bearer: string, ip: string, presence: Presence): Promise<unknown> {
    if (!PUBLIC_ROUTES.has(route) && !MEMBER_ROUTES.has(route) && !ACCESS_ROUTES.has(route)) deny(404, 'NOT_FOUND')
    const action = route.split(' ')[1].replaceAll('/', '.')
    let email: string | undefined
    let accountId: string | undefined
    try {
      if (PUBLIC_ROUTES.has(route)) {
        await this.throttle('public-ip', ip, 100, 900)
        await this.throttle('public-network', networkPrefix(ip), 300, 900)
        email = emailAddress(body.email)
        if(await this.human?.required(route,ip,email,body.humanProof))deny(428,'HUMAN_REQUIRED')
        if (route === 'POST login') return await this.login(email, passwordValue(body.password, false))
        const purpose = route.includes('register/') ? 'register' : 'reset'
        if (route.endsWith('/code')) return await this.requestCode(email, purpose, body.invite, ip)
        return await this.complete(email, purpose, body)
      }
      if (!/^[A-Za-z0-9_-]{43}$/.test(bearer)) deny(401, 'UNAUTHORIZED')
      const tokenHash = digest(bearer)
      return await this.transaction(async db => {
        const changesDevices=route==='POST devices/bind' || route==='POST devices/unbind'
        const session = await this.auth(db,tokenHash,changesDevices || route==='POST logout' || route==='POST devices/challenge',changesDevices)
        email = session.email
        accountId = session.id
        if (ACCESS_ROUTES.has(route)) {
          const result = await accessRoute(db,route,body,session,presence)
          if (route !== 'GET grants' && route !== 'POST leases/check') await this.audit(db,action,'ok',session.id,email)
          return result
        }
        if (route === 'GET me') return { email }
        if (route === 'POST logout') {
          await db.query('DELETE FROM ra_sessions WHERE token_hash=$1', [tokenHash])
        } else if (route === 'POST devices/challenge') {
          const challenge = opaque()
          await db.query('DELETE FROM ra_challenges WHERE token_hash=$1', [tokenHash])
          await db.query("INSERT INTO ra_challenges VALUES($1,$2,now()+interval '2 minutes')", [digest(challenge), tokenHash])
          return { challenge }
        } else if (route === 'POST devices/bind') {
          await this.bind(db, session, body)
        } else if (route === 'POST devices/unbind') {
          if (typeof body.publicKey!=='string' || body.publicKey.length!==60) deny(400,'INVALID_DEVICE')
          const removed=await db.query('DELETE FROM ra_devices WHERE account_id=$1 AND public_key=$2',[session.id,body.publicKey])
          if (!removed.rowCount) deny(403,'DEVICE_UNAVAILABLE')
          await this.audit(db,action,'ok',session.id,email,body.publicKey)
          return {ok:true}
        } else if (route === 'GET devices') {
          const rows = (await db.query('SELECT public_key,device_code,name,kind,last_seen_at FROM ra_devices WHERE account_id=$1 ORDER BY created_at,public_key', [session.id])).rows
          return { devices: rows.map(row => {
            const ws = presence(row.device_code)
            const online = !!ws && ws.publicKey === row.public_key
            return { deviceCode: row.device_code, publicKey: row.public_key, name: row.name, kind: row.kind,
              online, lastSeenAt: online ? ws.lastSeenAt : row.last_seen_at?.getTime() ?? null }
          }) }
        }
        await this.audit(db, action, 'ok', session.id, email)
        return { ok: true }
      })
    } catch (e) {
      if (e instanceof AccountError && e.status !== 429 && (PUBLIC_ROUTES.has(route) || accountId))
        await this.audit(this.options.db, action, 'denied', accountId, email)
      throw e
    }
  }
  async auth(db: Db, tokenHash: string, exclusive=false, changesDevices=false): Promise<Session> {
    // Keep account -> session lock order consistent with reset/disable/login. Serialize
    // ownership changes so competing first binds cannot both see an available slot.
    const account=(await db.query(`SELECT a.id,a.email FROM ra_sessions s JOIN ra_accounts a ON a.id=s.account_id
      WHERE s.token_hash=$1 AND s.expires_at>clock_timestamp() AND a.disabled_at IS NULL
      FOR ${changesDevices?'UPDATE':'SHARE'} OF a`,[tokenHash])).rows[0]
    if (!account) return deny(401,'UNAUTHORIZED')
    const row=(await db.query(`SELECT token_hash,device_key FROM ra_sessions WHERE token_hash=$1 AND account_id=$2
      AND expires_at>clock_timestamp() FOR ${exclusive?'UPDATE':'SHARE'}`,[tokenHash,account.id])).rows[0]
    if (!row) return deny(401, 'UNAUTHORIZED')
    return {...account,...row}
  }
  async adminReset(email: string) {
    return this.requestCode(emailAddress(email),'reset',undefined,'local-admin',true)
  }
  private async requestCode(email: string, purpose: Purpose, invite: unknown, ip: string, administrative=false) {
    const { options } = this
    if (purpose === 'register' && options.registration !== 'public' &&
        (options.registration !== 'invite' || !options.invite || typeof invite !== 'string' || !equal(invite, options.invite))) deny(403, 'REGISTRATION_RESTRICTED')
    await this.throttle('mail-ip', ip, 30, 3600)
    await this.throttle('mail-network', networkPrefix(ip), 90, 3600)
    await this.throttle(purpose+'-resend', email, 1, 60)
    await this.throttle('mail-address', email, 3, 3600)
    const budget = this.options.globalMailHourly ?? 500

    const code = String(randomInt(1_000_000)).padStart(6, '0')
    const fingerprint = this.mac('email-code', email, purpose, code)
    const send = await this.transaction(async db => {
      const user = (await db.query('SELECT id,disabled_at FROM ra_accounts WHERE email=$1 FOR SHARE', [email])).rows[0]
      const eligible = purpose === 'register' ? !user : user && !user.disabled_at
      if (eligible) {
        const hits=await this.reserve(db,'mail-global','all',budget,3600)
        if(!hits){
          if(administrative)deny(429,'MAIL_BUDGET_EXHAUSTED')
          return false
        }
        if(hits===budget){
          await this.audit(db,'mail.budget','exhausted')
          console.warn('[accounts] global hourly email budget exhausted')
        }
        await db.query(`INSERT INTO ra_email_codes(email,purpose,code_hash,expires_at) VALUES($1,$2,$3,now()+interval '10 minutes')
          ON CONFLICT(email,purpose) DO UPDATE SET code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at,attempts=0`, [email,purpose,fingerprint])
      }
      await this.audit(db, purpose+'.code', 'accepted', user?.id, email)
      return eligible
    })
    // Return the same response to existing and unknown addresses, independent of SMTP latency.
    if (send) void this.deliver(email, purpose, code, fingerprint)
    return { ok: true }
  }
  private async deliver(email: string, purpose: Purpose, code: string, fingerprint: string) {
    try { await this.options.sendCode(email, purpose, code) }
    catch {
      console.warn('[accounts] email delivery failed')
      try {
        await this.options.db.query('DELETE FROM ra_email_codes WHERE email=$1 AND purpose=$2 AND code_hash=$3', [email,purpose,fingerprint])
        await this.audit(this.options.db, purpose+'.mail', 'failed', undefined, email)
      } catch { console.warn('[accounts] could not record failed delivery') }
    }
  }
  private async complete(email: string, purpose: Purpose, body: Input) {
    if (purpose === 'register' && this.options.registration === 'closed') deny(403, 'REGISTRATION_RESTRICTED')
    await this.throttle(purpose+'-attempt', email, 12, 900)
    const password = passwordValue(body.password, true)
    if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)) deny(400, 'INVALID_CODE')
    const fingerprint = this.mac('email-code', email, purpose, body.code)
    const success = await this.transaction(async db => {
      // Administrative invalidation and reset-code issuance acquire account before code.
      if (purpose==='reset') await db.query('SELECT id FROM ra_accounts WHERE email=$1 FOR UPDATE',[email])
      const result = await db.query(`UPDATE ra_email_codes SET attempts=attempts+1 WHERE email=$1 AND purpose=$2 AND expires_at>now()
        AND attempts<5 RETURNING code_hash`, [email,purpose])
      if (!result.rowCount || !equal(result.rows[0].code_hash, fingerprint)) return false
      await db.query('DELETE FROM ra_email_codes WHERE email=$1 AND purpose=$2', [email,purpose])
      const encoded = await hash(password, passwordOptions)
      const rows = purpose === 'register'
        ? await db.query('INSERT INTO ra_accounts(id,email,password_hash) VALUES($1,$2,$3) ON CONFLICT(email) DO NOTHING RETURNING id', [randomUUID(),email,encoded])
        : await db.query('UPDATE ra_accounts SET password_hash=$1 WHERE email=$2 AND disabled_at IS NULL RETURNING id', [encoded,email])
      if (!rows.rowCount) return false
      const id = rows.rows[0].id
      if (purpose === 'reset') {
        // The password-change trigger atomically revokes sessions, grants and leases.
        await db.query('DELETE FROM ra_login_failures WHERE account_key=$1', [loginBucket(this.options.secret,email)])
      }
      await this.audit(db, purpose+'.complete','ok',id,email)
      return true
    })
    if (!success) deny(400, 'INVALID_CODE')
    return { ok: true }
  }
  private async login(email: string, password: string) {
    const key = loginBucket(this.options.secret,email)
    const result = await this.transaction(async db => {
      const row = (await db.query('SELECT id,password_hash,disabled_at FROM ra_accounts WHERE email=$1 FOR UPDATE', [email])).rows[0]
      await db.query('INSERT INTO ra_login_failures(account_key) VALUES($1) ON CONFLICT DO NOTHING',[key])
      const state = (await db.query(`SELECT *,retry_at>now() AS locked, window_start<=now()-interval '15 minutes' AS elapsed,
        last_failure<=now()-interval '24 hours' AS cooled FROM ra_login_failures WHERE account_key=$1 FOR UPDATE`, [key])).rows[0]
      if (state.locked) return 429
      const valid = await verify(row?.password_hash ?? this.dummyHash, password)
      if (!row || !valid || row.disabled_at) {
        const restart = state.cooled || (state.failures < 5 && state.elapsed)
        const count = (restart ? 0 : state.failures) + 1
        const minutes = count < 5 ? 0 : Math.min(60, 15 * 2 ** Math.min(count-5,2))
        await db.query(`UPDATE ra_login_failures SET failures=$2,window_start=CASE WHEN $3 THEN now() ELSE window_start END,
          last_failure=now(),retry_at=CASE WHEN $4::int>0 THEN now()+$4 * interval '1 minute' ELSE NULL END WHERE account_key=$1`,
          [key,count,restart,minutes])
        return 401
      }
      await db.query('DELETE FROM ra_login_failures WHERE account_key=$1', [key])
      const active=(await db.query('SELECT count(*)::int AS n FROM ra_sessions WHERE account_id=$1 AND expires_at>clock_timestamp()',[row.id])).rows[0].n
      if (active >= (this.options.maxSessions ?? 64)) return 'full'
      const token = opaque()
      await db.query('UPDATE ra_accounts SET last_login_at=now() WHERE id=$1', [row.id])
      await db.query("INSERT INTO ra_sessions(token_hash,account_id,expires_at) VALUES($1,$2,now()+interval '30 days')", [digest(token),row.id])
      await this.audit(db, 'login','ok',row.id,email)
      return { token, email }
    })
    if (result === 429) return deny(429,'RATE_LIMITED')
    if (result === 'full') return deny(429,'SESSION_LIMIT_REACHED')
    if (result === 401) return deny(401,'INVALID_CREDENTIALS')
    return result
  }
  private async bind(db: Db, session: Session, b: Input) {
    const { deviceCode, challenge, publicKey, signature, kind, name, existingOnly } = b
    if(existingOnly!==undefined && typeof existingOnly!=='boolean')deny(400,'INVALID_DEVICE')
    if (typeof deviceCode !== 'string' || !/^\d{9}$/.test(normalizeDeviceCode(deviceCode)) ||
        typeof challenge !== 'string' || !/^[\w-]{43}$/.test(challenge) || typeof publicKey !== 'string' ||
        (kind !== 'windows' && kind !== 'android') || typeof name !== 'string' || !name.trim() || name.length > 80 ||
        /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name)) return deny(400, 'INVALID_DEVICE')
    if (!verifyProof(JSON.stringify([existingOnly?'doujiao-account-reprove-v1':'doujiao-account-bind-v1',challenge,deviceCode,kind]),publicKey,signature) ||
        Buffer.from(publicKey,'base64').toString('base64') !== publicKey ||
        normalizeDeviceCode(deriveDeviceCodeFromPublicKey(publicKey)) !== normalizeDeviceCode(deviceCode)) deny(403, 'INVALID_PROOF')
    if (session.device_key && session.device_key !== publicKey) deny(409, 'SESSION_DEVICE_MISMATCH')
    const owner=(await db.query('SELECT account_id FROM ra_devices WHERE public_key=$1',[publicKey])).rows[0]
    if (owner && owner.account_id!==session.id) deny(409,'DEVICE_UNAVAILABLE')
    if (!owner) {
      if(existingOnly)deny(409,'DEVICE_UNAVAILABLE')
      const count=(await db.query('SELECT count(*)::int AS n FROM ra_devices WHERE account_id=$1',[session.id])).rows[0].n
      if (count >= (this.options.maxDevices ?? 100)) deny(429,'DEVICE_LIMIT_REACHED')
    }
    const consumed = await db.query('DELETE FROM ra_challenges WHERE token_hash=$1 AND challenge_hash=$2 AND expires_at>now()', [session.token_hash,digest(challenge)])
    if (!consumed.rowCount) deny(403, 'INVALID_CHALLENGE')
    const result = existingOnly ? await db.query(
      'UPDATE ra_devices SET name=$1 WHERE public_key=$2 AND account_id=$3 AND kind=$4 RETURNING public_key',
      [name.trim(),publicKey,session.id,kind]
    ) : await db.query(`INSERT INTO ra_devices(public_key,device_code,account_id,name,kind) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT (public_key) DO UPDATE SET name=EXCLUDED.name WHERE ra_devices.account_id=EXCLUDED.account_id AND ra_devices.kind=EXCLUDED.kind
      RETURNING public_key`, [publicKey,normalizeDeviceCode(deviceCode),session.id,name.trim(),kind])
    if (!result.rowCount) deny(409, 'DEVICE_UNAVAILABLE')
    await db.query('UPDATE ra_sessions SET device_key=$1 WHERE token_hash=$2', [publicKey,session.token_hash])
  }
  async seen(publicKey: string, lastSeenAt: number) {
    await this.options.db.query('UPDATE ra_devices SET last_seen_at=GREATEST(last_seen_at,$2::timestamptz) WHERE public_key=$1', [publicKey,new Date(lastSeenAt)])
  }
}
