import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { humanOptions } from './human.ts'
import pg from 'pg'
import nodemailer from 'nodemailer'
import { AccountError, AccountService, type Presence } from './service.ts'

function respond(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(JSON.stringify(body))
}
async function payload(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new AccountError(415, 'JSON_REQUIRED')
  const chunks: Buffer[] = []
  let size = 0
  if (Number(req.headers['content-length']) > 8192) throw new AccountError(413, 'BODY_TOO_LARGE')
  for await (const chunk of req) {
    size += chunk.length
    if (size > 8192) throw new AccountError(413, 'BODY_TOO_LARGE')
    chunks.push(chunk)
  }
  let data
  try { data = JSON.parse(Buffer.concat(chunks).toString()) } catch { throw new AccountError(400, 'INVALID_JSON') }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new AccountError(400, 'INVALID_JSON')
  return data
}
export async function serveAccount(accounts: AccountService | undefined, req: IncomingMessage, res: ServerResponse, presence: Presence) {
  try {
    if (!accounts) throw new AccountError(503, 'ACCOUNT_UNAVAILABLE')
    const remote = req.socket.remoteAddress ?? 'unknown'
    const forwarded = req.headers['x-real-ip']
    const ip = accounts.options.trustedProxy === remote && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : remote
    const path=(req.url||'').split('?')[0]
    if(path==='/v1/account/human'||path==='/v1/account/human/verify'){
      if(!accounts.human)throw new AccountError(404,'NOT_FOUND')
      await accounts.human.page(req,res,ip)
      return
    }
    const route = (req.url || '').slice('/v1/account/'.length)
    const body = req.method === 'POST' ? await payload(req) : {}
    const token = /^Bearer ([\w-]+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? ''
    respond(res, 200, await accounts.dispatch(req.method+' '+route, body, token, ip, presence))
  } catch (e) {
    if (!(e instanceof AccountError)) console.warn('[accounts] account request failed')
    respond(res, e instanceof AccountError ? e.status : 503, { error: e instanceof AccountError ? e.message : 'ACCOUNT_UNAVAILABLE' })
  }
}
export function configuredAccounts(env: NodeJS.ProcessEnv = process.env) {
  if (!env.ACCOUNT_DATABASE_URL && env.ACCOUNT_ENABLED !== '1') return undefined
  const registration = env.ACCOUNT_REGISTRATION_MODE || 'invite'
  if (registration !== 'invite' && registration !== 'public' && registration !== 'closed') throw Error('Invalid ACCOUNT_REGISTRATION_MODE')
  if (!env.ACCOUNT_SMTP_HOST || !env.ACCOUNT_SMTP_FROM) throw Error('Account SMTP host and sender required')
  const port = Number(env.ACCOUNT_SMTP_PORT || 587)
  const globalMailHourly = Number(env.ACCOUNT_MAIL_GLOBAL_HOURLY || 500)
  if (!Number.isInteger(globalMailHourly) || globalMailHourly < 1) throw Error('Invalid global email limit')
  const smtp = nodemailer.createTransport({
    host: env.ACCOUNT_SMTP_HOST, port, secure: port === 465, requireTLS: port !== 465, connectionTimeout: 10000,
    socketTimeout: 15000, greetingTimeout: 10000,
    auth: env.ACCOUNT_SMTP_USER ? { user: env.ACCOUNT_SMTP_USER, pass: env.ACCOUNT_SMTP_PASSWORD } : undefined
  })
  const pool = new pg.Pool({ connectionString: env.ACCOUNT_DATABASE_URL, max: 12, connectionTimeoutMillis: 5000 })
  pool.on('error', () => console.warn('[accounts] PostgreSQL connection interrupted'))
  return new AccountService({ db: pool, secret: Buffer.from(env.ACCOUNT_SECRET || ''), registration, invite: env.ACCOUNT_INVITE,
    maxDevices:Number(env.ACCOUNT_MAX_DEVICES || 100),maxSessions:Number(env.ACCOUNT_MAX_SESSIONS || 64),
    auditRetentionDays:Number(env.ACCOUNT_AUDIT_RETENTION_DAYS || 90),
    humanOptions:humanOptions(env), globalMailHourly, trustedProxy: env.ACCOUNT_TRUSTED_PROXY, sendCode: async (email, purpose, code) => {
      const label = purpose === 'register' ? '注册' : '重置密码'
      await smtp.sendMail({ from: env.ACCOUNT_SMTP_FROM, to: { address: email, name: '' },
        subject: '豆角远程协助' + label + '验证码', text: '您的' + label + '验证码为 ' + code + '，10 分钟内有效。请勿转发。如非本人操作，请忽略此邮件。' })
    } })
}
