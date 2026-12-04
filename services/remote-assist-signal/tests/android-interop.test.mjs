import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import pg from 'pg'
import { SignalServer } from '../src/server.ts'
import { AccountService } from '../src/account/service.ts'

async function until(label, check, ms = 10_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await wait(35)
  }
  throw Error('Timed out waiting for ' + label)
}

// Android's real SessionCoordinator and signed protocol run in the sibling checkout's JVM.
// No native input helper, desktop capture, OS account storage, or production identities.
test('Android manual consent, busy refusal, explicitly granted view and control, and revocation over loopback', {
  skip: process.env.ACCOUNT_ANDROID_INTEROP !== '1', timeout: 240_000
}, async t => {
  const { DeviceIdentityStore } = await import('../../../apps/host/src/main/services/remote-assist/device-identity-store.ts')
  const { SignalingClient } = await import('../../../apps/host/src/main/services/remote-assist/signaling-client.ts')
  const { RemoteAssistService } = await import('../../../apps/host/src/main/services/remote-assist/remote-assist-service.ts')
  const { readSessionGrant } = await import('../../../apps/host/src/main/services/remote-assist/session-grant.ts')
  const uri = new URL(process.env.ACCOUNT_TEST_DATABASE_URL)
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(uri.hostname), 'use an isolated loopback test database')
  const base = new pg.Pool({ connectionString: uri.href }), schema = 'interop_' + randomBytes(8).toString('hex')
  await base.query('CREATE SCHEMA ' + schema)
  const db = new pg.Pool({ connectionString: uri.href, options: '-c search_path=' + schema })
  const email = 'interop@example.invalid', password = randomBytes(32).toString('hex')
  let code
  const accounts = new AccountService({ db, secret: randomBytes(32), registration: 'public',
    sendCode: async (mail, _, v) => { assert.equal(mail, email); code = v } })
  const signal = new SignalServer({ port: 0, accounts, bindHost: '127.0.0.1', turnHost: '127.0.0.1' })
  let child, signaling, service
  t.after(async () => {
    child?.kill()
    if (service?.getState().phase !== 'idle') await service?.disconnect()
    signaling?.disconnect()
    await signal.stop()
    await db.end()
    await base.query('DROP SCHEMA ' + schema + ' CASCADE')
    await base.end()
  })
  const port = await signal.start(), url = 'ws://127.0.0.1:' + port + '/v1/signal'
  signaling = new SignalingClient({ signalingUrl: url })
  const store = new DeviceIdentityStore({ kvStore: new Map(), safeStorage: {
    isEncryptionAvailable: () => true, encryptString: v => Buffer.from(v), decryptString: v => v.toString()
  } })
  const display = 'test-display'
  const helper = { active: false, starts: 0, inputs: 0,
    start() { this.active = true; this.starts++ }, stop() { this.active = false }, releaseAll() {},
    send() { this.inputs++; throw Error('no native input in this fixture') } }
  service = new RemoteAssistService({ identityStore: store, signalingClient: signaling, inputHelper: helper,
    accountDesktop: { unlocked: () => true, displayAvailable: id => id === display }, displayName: 'Windows interop' })
  const consents = [], indicators = [], approvals = [], endings = [], leasedRequests = [], revoked = []
  signaling.onMessage(e => {
    if (e.type === 'session-request' && e.payload?.accountLeaseId) leasedRequests.push(e)
    if (e.type === 'account-lease-revoked') revoked.push(e.payload)
  })
  service.onEvent(e => {
    if (e.type === 'incoming-request') consents.push(e)
    if (e.type === 'session-ended') endings.push(e)
    if (e.type === 'session-state' && e.status.phase === 'connecting') approvals.push({
      status: e.status, grant: service.getSessionGrant(e.status.sessionId), helperReady: helper.active })
  })
  service.setAccountIndicator(async (peer, control, sid) => { indicators.push({ peer, control, sid }); return true })
  await service.initialize()
  await until('Windows signaling registration', () => signaling.getStatus() === 'connected')
  const pc = service.account, origin = pc.origin()
  await pc.sendCode(origin, 'register', email, '')
  assert.match(code, /^\d{6}$/)
  await pc.complete(origin, 'register', email, code, password)
  await pc.login(origin, email, password)
  await pc.bind(origin)
  const pairing = service.refreshSafetyCode()
  const android = process.env.DOUJIAO_ANDROID_CHECKOUT || resolve(import.meta.dirname, '../../../../doujiao-remote-android')
  const env = { ...process.env, DOUJIAO_INTEROP_PORT: String(port), DOUJIAO_INTEROP_PASSWORD: password, DOUJIAO_INTEROP_PAIRING: pairing }
  delete env.ACCOUNT_TEST_DATABASE_URL
  const args = [':app:testDebugUnitTest', '--rerun', '--tests', 'com.doujiao.remote.account.AndroidAccountInteropTest', '--offline', '--console=plain']
  child = process.platform === 'win32'
    ? spawn('cmd.exe', ['/d', '/c', 'gradlew.bat ' + args.join(' ')], { cwd: android, env, windowsHide: true })
    : spawn('./gradlew', args, { cwd: android, env })
  let tail = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', b => { tail = (tail + b).slice(-3200) })
  const done = new Promise((ok, no) => {
    child.on('error', no)
    child.on('exit', rc => rc === 0 ? ok() : no(Error('Android interop failed: ' + tail.replaceAll(password, '[redacted]'))))
  })
  await Promise.all([done, (async () => {
    const phone = await until('Android registration', async () =>
      (await pc.devices(origin)).find(d => d.kind === 'android' && d.online), 175_000)
    assert.deepEqual(await pc.grants(origin), [])
    const first = await until('unpaired request at Windows consent', () => consents[0])
    assert.equal(first.fromDeviceCode.replaceAll(' ', ''), phone.deviceCode.replaceAll(' ', ''))
    assert.equal(first.fromDisplayName, '豆角 Android')
    assert.equal(first.safetyCodeMatched, undefined)
    assert.equal(service.getState().phase, 'awaiting-consent')
    assert.equal(service.getSessionGrant(service.getState().sessionId), undefined)
    assert.equal(await service.respondToSession(first.requestId, 'deny'), true)
    const paired = await until('paired request at Windows consent', () => consents[1])
    assert.equal(paired.safetyCodeMatched, true)
    const manualId = service.getState().sessionId
    assert.equal(service.getState().phase, 'awaiting-consent')
    assert.equal(await service.respondToSession(paired.requestId, 'view',
      readSessionGrant({ permission: 'view', displayId: display }, 'view', [display])), true)
    assert.equal(service.getSessionGrant(manualId).approvedDisplayId, display)
    await until('Android ended the manual session', () => endings.some(e => e.sessionId === manualId))
    assert.deepEqual(indicators, [])
    // Occupy this synthetic Windows target with its own pending request. Android is controller-only.
    const busy = await service.requestSession(phone.deviceCode, 'view')
    // Use the same operator action as the Windows settings panel, including the local display-bound grant.
    await service.trustController(origin, phone.publicKey, 'view', display)
    const [grant] = service.localGrants(origin)
    assert.equal(grant.controllerKey, phone.publicKey)
    assert.equal(grant.targetKey, service.localAccountKey())
    assert.equal(grant.permission, 'view')
    const attempted = await until('Android tried the busy target', () => leasedRequests[0])
    await until('Android closed its explicitly declined lease', () => revoked.some(r =>
      r.leaseId === attempted.payload.accountLeaseId && r.sessionId === attempted.payload.sessionId))
    assert.equal(service.getState().sessionId, busy.sessionId)
    assert.deepEqual(indicators, [])
    await service.disconnect('test-finished-busy')
    for (const permission of ['view', 'control']) {
      if (permission === 'control') {
        await service.trustController(origin, phone.publicKey, permission, display)
        assert.equal(service.localGrants(origin)[0].permission, 'control')
      }
      const indicator = await until('Windows ' + permission + ' indicator', () =>
        indicators.find(i => i.control === (permission === 'control')))
      assert.equal(indicator.peer.replaceAll(' ', ''), phone.deviceCode.replaceAll(' ', ''))
      const accepted = await until('Windows accepted ' + permission, () => approvals.find(a => a.status.sessionId === indicator.sid))
      assert.equal(accepted.status.permission, permission)
      assert.equal(accepted.grant.permission, permission)
      assert.equal(accepted.grant.approvedDisplayId, display)
      assert.equal(accepted.helperReady, permission === 'control')
      await until('Windows stopped on ' + permission + ' revocation', () =>
        endings.some(e => e.sessionId === indicator.sid && e.reason === 'server-revoked'))
      assert.equal(service.getState().phase, 'idle')
      assert.equal(service.getSessionGrant(indicator.sid), undefined)
    }
    assert.equal(helper.starts, 1)
    assert.equal(helper.inputs, 0)
    assert.equal(helper.active, false)
    assert.equal(consents.length, 2)
    assert.equal(indicators.length, 2)
    assert.equal(leasedRequests.length, 3)
  })()])
})
