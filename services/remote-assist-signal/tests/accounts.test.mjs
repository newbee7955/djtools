import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign, randomBytes } from 'node:crypto'
import { SignalServer } from '../src/server.ts'
import { deriveDeviceCodeFromPublicKey } from '../src/identity.ts'
import { registrationMessage } from '../src/wire-auth.ts'

test('unconfigured account API fails closed and leaves legacy signal health available', async t => {
  const server = new SignalServer({ port: 0 })
  const port = await server.start()
  t.after(() => server.stop())
  assert.equal((await fetch(`http://127.0.0.1:${port}/v1/account/me`)).status, 503)
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
})

const database = process.env.ACCOUNT_TEST_DATABASE_URL
test('PostgreSQL account lifecycle and device presence', { skip: !database && 'set ACCOUNT_TEST_DATABASE_URL for PostgreSQL integration' }, async t => {
  const { default: pg } = await import('pg')
  const { AccountService } = await import('../src/account/service.ts')
  const schema = 'test_' + randomBytes(8).toString('hex')
  const base = new pg.Pool({ connectionString: database })
  await base.query('CREATE SCHEMA ' + schema)
  const db = new pg.Pool({ connectionString: database, options: '-c search_path=' + schema })
  const mail = []
  const {generateInvite}=await import('../src/make-invite.ts')
  const invite=generateInvite()
  const accounts = new AccountService({ db, secret: randomBytes(32), registration: 'invite', invite, sendCode: async (...args) => { mail.push(args) } })
  const server = new SignalServer({ port: 0, accounts })
  t.after(async () => {
    await server.stop()
    await db.end()
    await base.query('DROP SCHEMA ' + schema + ' CASCADE')
    await base.end()
  })
  const port = await server.start()
  const request = async (route, data, token) => {
    const r = await fetch(`http://127.0.0.1:${port}/v1/account/${route}`, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
      body: data === undefined ? undefined : JSON.stringify(data)
    })
    return { status: r.status, data: await r.json() }
  }
  const password = 'test passphrase for accounts'
  assert.equal((await request('register/code',{email:'stale@example.invalid',invite:'previous-invitation'})).status,403)
  assert.equal(mail.length,0)
  const register = async email => {
    const sent = await request('register/code', { email, invite })
    assert.equal(sent.status, 200)
    const code = mail.findLast(m => m[0] === email)[2]
    assert.match(code, /^\d{6}$/)
    assert.equal((await request('register/complete', { email, code, password })).status, 200)
    assert.equal((await request('register/complete', { email, code, password })).status, 400)
    const { data, status } = await request('login', { email, password })
    assert.equal(status, 200)
    assert.equal(data.email, email)
    return data.token
  }
  const a = 'alice@example.org', b = 'bob@example.org'
  assert.equal((await request('register/code', { email: a })).status, 403)
  assert.equal(mail.length, 0)
  const alice = await register(a), bob = await register(b)
  const weakEmail = 'weak@example.org'
  await request('register/code', { email: weakEmail, invite })
  const weakCode = mail.findLast(m => m[0] === weakEmail)[2]
  for (const weak of ['fourteencharss', 'password123456789', 'aaaaaaaaaaaaaaa']) {
    assert.equal((await request('register/complete', { email: weakEmail, code: weakCode, password: weak })).status, 400)
  }
  for (let i=0; i<5; i++) assert.equal((await request('login', { email: b, password: 'wrong' })).status, 401)
  assert.equal((await request('login', { email: b, password })).status, 429)
  const lock = (await db.query('SELECT * FROM ra_login_failures WHERE failures=5')).rows[0]
  assert.ok(lock.retry_at.getTime() > Date.now() + 14*60_000)
  await db.query("UPDATE ra_login_failures SET retry_at=now()-interval '1 second' WHERE account_key=$1", [lock.account_key])
  assert.equal((await request('login', { email: b, password: 'wrong' })).status, 401)
  assert.ok((await db.query('SELECT retry_at FROM ra_login_failures WHERE account_key=$1',[lock.account_key])).rows[0].retry_at.getTime() > Date.now()+29*60_000)
  assert.equal((await request('me', undefined, alice)).data.email, a)
  assert.equal((await request('me')).status, 401)
  assert.match((await db.query('SELECT password_hash FROM ra_accounts LIMIT 1')).rows[0].password_hash, /^\$argon2id\$/)
  assert.ok(!(await db.query('SELECT token_hash FROM ra_sessions')).rows.some(v => [alice, bob].includes(v.token_hash)))
  const kp = generateKeyPairSync('ed25519')
  const publicKey = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const deviceCode = deriveDeviceCodeFromPublicKey(publicKey)
  const proof = message => sign(null, Buffer.from(message), kp.privateKey).toString('base64')
  const bind = async (token, challenge, override = {}) => request('devices/bind', { deviceCode, publicKey, challenge,
    name: 'Alice PC', kind: 'windows', signature: proof(JSON.stringify(['doujiao-account-bind-v1', challenge, deviceCode, 'windows'])), ...override }, token)
  const challenge = async token => (await request('devices/challenge', {}, token)).data.challenge
  const expired = await challenge(alice)
  await db.query("UPDATE ra_challenges SET expires_at=now()-interval '1 second'")
  assert.equal((await bind(alice, expired)).status, 403)
  const c = await challenge(alice)
  assert.equal((await bind(alice, c, { kind: 'android' })).status, 403)
  assert.equal((await bind(bob, c)).status, 403)
  assert.deepEqual((await Promise.all([bind(alice,c),bind(alice,c)])).map(r=>r.status).sort(), [200,403])
  const other = generateKeyPairSync('ed25519')
  const otherKey = other.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const otherCode = deriveDeviceCodeFromPublicKey(otherKey)
  const d = await challenge(alice)
  assert.equal((await bind(alice, d, { deviceCode: otherCode, publicKey: otherKey,
    signature: sign(null,Buffer.from(JSON.stringify(['doujiao-account-bind-v1',d,otherCode,'windows'])),other.privateKey).toString('base64') })).status,409)
  assert.equal((await bind(bob, await challenge(bob))).status, 409)
  assert.deepEqual((await request('devices', undefined, bob)).data.devices, [])
  const devices = () => request('devices', undefined, alice).then(r => r.data.devices)
  assert.deepEqual(await devices(), [{ deviceCode: deviceCode.replaceAll(' ', ''), publicKey, name: 'Alice PC', kind: 'windows', online: false, lastSeenAt: null }])
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('registration timed out')), 3000)
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data), timestamp = Date.now()
      if (msg.type === 'challenge') ws.send(JSON.stringify({ v: 1, type: 'register', from: deviceCode, timestamp,
        payload: { publicKey }, sig: proof(registrationMessage(deviceCode, timestamp, msg.payload.challenge)) }))
      if (msg.type === 'registered') { clearTimeout(timer); resolve() }
    }
  })
  assert.equal((await devices())[0].online, true)
  // A second full key with the same display code must never inherit this socket's presence.
  await db.query('INSERT INTO ra_devices(public_key,device_code,account_id,name,kind) SELECT $1,device_code,account_id,$2,kind FROM ra_devices WHERE public_key=$3',
    [otherKey,'short code collision fixture',publicKey])
  assert.equal((await devices()).find(x=>x.publicKey===otherKey).online, false)
  const closed = new Promise(resolve => { ws.onclose = resolve }); ws.close(); await closed
  assert.equal((await devices())[0].online, false)
  const until = Date.now() + 2000
  while (!(await devices())[0].lastSeenAt && Date.now() < until) await new Promise(r => setTimeout(r, 10))
  assert.ok((await devices())[0].lastSeenAt > 0)
  assert.equal((await request('reset/code', { email: a })).status, 200)
  assert.equal((await request('reset/code', { email: a })).status, 429)
  const reset = mail.findLast(m => m[0] === a)[2]
  assert.equal((await request('reset/complete', { email: a, code: reset, password: password + 'x' })).status, 200)
  assert.equal((await request('me', undefined, alice)).status, 401)
  assert.equal((await request('login', { email: a, password })).status, 401)
  const unknown = 'missing@example.org'
  assert.deepEqual((await request('reset/code',{email:unknown})).data, {ok:true})
  assert.ok(!mail.some(m=>m[0]===unknown))
  await db.query('UPDATE ra_accounts SET disabled_at=now() WHERE email=$1',[b])
  assert.equal((await request('me', undefined, bob)).status, 401)
  await db.query('UPDATE ra_accounts SET disabled_at=NULL WHERE email=$1',[b])
  // Re-enabling the account must never revive the former bearer.
  assert.equal((await request('me', undefined, bob)).status, 401)
  const fresh=(await request('login',{email:a,password:password+'x'})).data.token
  assert.equal((await request('logout',{},fresh)).status,200)
  assert.equal((await request('me',undefined,fresh)).status,401)
  const seen = (await db.query('SELECT action,outcome FROM ra_audit')).rows
  assert.ok(seen.some(x => x.action === 'login' && x.outcome === 'denied'))
  assert.ok(seen.some(x => x.action === 'reset.complete' && x.outcome === 'ok'))
})

test('IPv6 forms use the same network counter, including mapped IPv4 addresses', async () => {
  const { networkPrefix } = await import('../src/account/security.ts')
  assert.equal(networkPrefix('127.3.9.89'), '127.3.9.0/24')
  assert.equal(networkPrefix('::ffff:127.3.9.1'), '127.3.9.0/24')
  assert.equal(networkPrefix('2001:db8:0:12::4'), networkPrefix('2001:0db8:0000:0012:abcd:12:34:5678'))
})
