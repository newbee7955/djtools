import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { SignalServer } from '../../../services/remote-assist-signal/src/server.ts'
import { deriveDeviceCodeFromPublicKey } from '../../../services/remote-assist-signal/src/identity.ts'
import { SignalingClient } from '../src/main/services/remote-assist/signaling-client.ts'

async function until(read, timeout = 12_000) {
  const deadline = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await delay(100)
  } while (Date.now() < deadline)
}

// Exercise the actual Electron bootstrap and native consent window. The controller and
// receiver use disposable identities on loopback. Decline before any capture or input.
test('packaged Windows host presents an incoming request even with the plugin open', {
  skip: !process.env.DOUJIAO_PACKAGED_EXE, timeout: 90_000
}, async t => {
  const { _electron } = await import('playwright')
  const executablePath = path.resolve(process.env.DOUJIAO_PACKAGED_EXE)
  const bundled = await readdir(path.join(path.dirname(executablePath), 'resources', 'registry', 'bundled'))
  const plugin = bundled.map(name => /^remote-assist-v([\d.]+)\.zip$/.exec(name)).filter(Boolean)
  assert.equal(plugin.length, 1, 'one remote-assist plugin in the distribution')
  const signal = new SignalServer({bindHost: '127.0.0.1', port: 0})
  const endpoint = 'ws://127.0.0.1:' + await signal.start() + '/v1/signal'
  const profile = 'consent-test-' + randomUUID()
  let app, phone, profileToRemove
  t.after(async () => {
    phone?.disconnect()
    try {
      if (app) {
        const child = app.process()
        await app.evaluate(({app}) => app.exit(0)).catch(() => {})
        if (!await until(() => child.exitCode !== null || child.signalCode !== null, 3000)) child.kill()
      }
    } finally {
      await signal.stop()
      if (profileToRemove) await rm(profileToRemove, {recursive: true, force: true, maxRetries: 8, retryDelay: 200})
    }
  })
  app = await _electron.launch({
    executablePath, args: ['--profile=' + profile, '--disable-gpu', '--window-position=-32000,-32000'],
    env: {...process.env, DOUJIAO_PROFILE: profile, DOUJIAO_SIGNAL_URL: endpoint}
  })
  const locations = await app.evaluate(({app}) => [app.getPath('appData'), app.getPath('userData')])
  const expectedProfile = path.join(locations[0], 'doujiao-' + profile)
  assert.equal(locations[1], expectedProfile)
  profileToRemove = expectedProfile
  await app.firstWindow({timeout: 20_000})
  const main = await until(async () => {
    for (const page of app.windows()) {
      if (await page.evaluate(() => !!window.hostAPI?.listPlugins).catch(() => false)) return page
    }
  })
  assert.ok(main, 'main window with host API')
  await main.evaluate(async version => {
    const api = window.hostAPI
    if (!(await api.listPlugins()).some(p => (p.id || p.manifest?.id) === 'remote-assist')) {
      await api.installMarketPlugin('remote-assist', version)
    }
    await api.showPlugin('remote-assist')
  }, plugin[0][1])
  const pc = await until(() => signal.registry.snapshot()[0]?.code)
  assert.ok(pc, 'test host registered on the local service')

  const keys = generateKeyPairSync('ed25519')
  const pub = keys.publicKey.export({type: 'spki', format: 'der'}).toString('base64')
  phone = new SignalingClient({signalingUrl: endpoint})
  phone.setIdentity({
    rawDeviceId: randomUUID(), publicKey: pub, deviceCode: deriveDeviceCodeFromPublicKey(pub),
    sign: msg => sign(null, Buffer.from(msg), keys.privateKey).toString('base64')
  }, 'Android test')
  await phone.connect()
  assert.equal(phone.getStatus(), 'connected')
  const id = 's_' + randomUUID()
  let response
  phone.onMessage(event => {
    if (event.type === 'session-response' && event.payload.sessionId === id) response = event.payload
  })
  phone.sendSignal('session-request', pc.match(/.{3}/g).join(' '), {
    sessionId: id, fromDisplayName: '豆角 Android', permission: 'view',
    nonce: randomBytes(16).toString('hex'), timestamp: Date.now()
  })
  const prompt = await until(async () => {
    for (const page of app.windows()) {
      if (await page.locator('#cancel').count().catch(() => 0) &&
          (await page.locator('#peer').innerText({timeout: 1000}).catch(() => '')).includes('豆角 Android')) return page
    }
  })
  assert.ok(prompt, 'native consent received the mobile request')
  // The native decision can close its BrowserWindow before Playwright finishes the click.
  await prompt.locator('#cancel').click().catch(error => { if (!prompt.isClosed()) throw error })
  assert.equal((await until(() => response))?.accepted, false, 'signed refusal returned to controller')
})
