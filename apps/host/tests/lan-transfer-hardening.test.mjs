import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile, writeFile, rm, readdir, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'

const serviceUrl = new URL('../src/main/services/lan-transfer-service.ts', import.meta.url)
const require = createRequire(serviceUrl)
const pairing = await import('../src/main/services/lan-pairing.ts').catch(() => ({}))
const upload = await import('../src/main/services/lan-upload.ts').catch(() => ({}))
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'doujiao-lan-'))
  const code = ts.transpileModule(await readFile(serviceUrl, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText
  const bound = []
  const localHttp = {
    ...http,
    createServer(...args) {
      const srv = http.createServer(...args),
        listen = srv.listen
      srv.listen = function (port, host, ...rest) {
        assert.ok(
          ['127.0.0.1', '127.0.0.2'].includes(host),
          'LAN listener must bind only the declared test loopback'
        )
        bound.push(host)
        return listen.call(this, port, host, ...rest)
      }
      return srv
    }
  }
  const exports = {}
  vm.runInNewContext(code, {
    exports,
    require: (id) =>
      id === 'electron'
        ? { app: { getPath: () => root }, dialog: {}, shell: {} }
        : ['http', 'node:http'].includes(id)
          ? localHttp
          : id === './lan-upload.ts'
            ? { ...upload, uploadLimits: { ...upload.uploadLimits, fileBytes: 40, totalBytes: 90, files: 2 } }
            : require(id),
    Buffer,
    process,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    structuredClone
  })
  const service = exports.LanTransferService.getInstance()
  service.getAvailableIps = () => [
    { ip: '127.0.0.1', name: 'A', isDefault: true },
    { ip: '127.0.0.2', name: 'B', isDefault: false }
  ]
  t.after(async () => {
    await service.stopServer()
    await rm(root, { recursive: true, force: true })
  })
  return { root, service, bound }
}
test('the pairing invitation expires, is consumed exactly once, throttles verification and expires sessions', () => {
  assert.equal(typeof pairing.LanPairing, 'function', 'missing pairing policy')
  let now = 0
  const policy = new pairing.LanPairing(() => now),
    first = policy.invitation()
  assert.match(first.pin, /^\d{6}$/)
  assert.ok(first.ticket.length >= 32)
  now = first.expiresAt + 1
  assert.equal(policy.exchange('local', { ticket: first.ticket }).status, 401)
  const next = policy.invitation(),
    result = policy.exchange('local', { pin: next.pin })
  assert.equal(result.status, 200)
  assert.ok(result.session.token.length >= 32)
  assert.equal(policy.exchange('local', { ticket: next.ticket }).status, 401)
  assert.equal(policy.authorize(result.session.token, 'local').id, result.session.id)
  assert.equal(policy.authorize(result.session.token, 'different'), undefined)
  for (let i = 0; i < 30; i++) assert.equal(policy.allowRequest(result.session, true), true)
  assert.equal(policy.allowRequest(result.session, true), false)
  assert.equal(policy.allowRequest(result.session, false), true)
  now += 61_000
  assert.equal(policy.allowRequest(result.session, true), true)
  now = result.session.expiresAt + 1
  assert.equal(policy.authorize(result.session.token, 'local'), undefined)
  const challenge = policy.invitation()
  for (let i = 0; i < 6; i++) policy.exchange('local', { pin: '' })
  assert.equal(policy.exchange('local', { ticket: challenge.ticket }).status, 429)
  now += 61000
  assert.equal(policy.exchange('local', { ticket: challenge.ticket }).status, 200)
  policy.revoke()
  assert.equal(policy.authorize(result.session.token, 'local'), undefined)
})
test('a selected interface provides one-time pairing, authenticated messages, files and SSE, and revokes sessions when rebound', async (t) => {
  const { root, service, bound } = await fixture(t)
  const initial = await service.startServer({ ip: '127.0.0.1', port: 0, saveDirectory: root })
  assert.deepEqual(bound, ['127.0.0.1'])
  assert.ok(initial.port > 0)
  const same = await service.startServer({ ip: '127.0.0.1', port: 0 })
  assert.equal(same.port, initial.port)
  assert.equal(same.authPin, initial.authPin)
  assert.deepEqual(bound, ['127.0.0.1'])
  const invite = new URL(initial.url),
    base = invite.origin
  assert.equal(invite.search, '')
  const ticket = new URLSearchParams(invite.hash.slice(1)).get('pair')
  assert.ok(ticket)
  const post = (route, body, cookie) =>
    fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body)
    })
  const paired = await post('/api/auth/verify', { ticket })
  assert.equal(paired.status, 200)
  const setCookie = paired.headers.get('set-cookie')
  assert.match(setCookie, /HttpOnly/i)
  assert.match(setCookie, /SameSite=Strict/i)
  const cookie = setCookie.split(';')[0]
  assert.equal((await post('/api/auth/verify', { ticket })).status, 401)
  assert.equal((await fetch(base + '/api/files')).status, 401)
  const text = '这是一条正常的本机消息'
  assert.equal((await post('/api/messages', { text }, cookie)).status, 200)
  const messages = await (await fetch(base + '/api/messages', { headers: { Cookie: cookie } })).json()
  assert.equal(messages.messages[0].text, text)
  assert.equal((await post('/api/messages', { text: 'a'.repeat(64 * 1024 + 1) }, cookie)).status, 413)
  assert.equal(service.getMessages().length, 1)
  const file = join(root, 'shared.txt')
  await writeFile(file, '中文 sample')
  const share = service.addShareFiles([file])[0]
  const list = await (await fetch(base + '/api/files', { headers: { Cookie: cookie } })).json()
  assert.equal(list.files[0].localPath, undefined)
  assert.equal(
    await (await fetch(base + '/api/download/' + share.id, { headers: { Cookie: cookie } })).text(),
    '中文 sample'
  )
  const contents = new FormData()
  contents.append('file', new Blob(['upload sample']), '手机.txt')
  const sent = await fetch(base + '/api/upload', {
    method: 'POST',
    headers: { Cookie: cookie },
    body: contents
  })
  assert.equal(sent.status, 200)
  assert.equal((await sent.json()).files[0].localPath, undefined)
  assert.equal(await readFile(service.getReceivedFiles()[0].localPath, 'utf8'), 'upload sample')
  const tooBig = new FormData()
  tooBig.append('file', new Blob(['a'.repeat(42)]), 'over.txt')
  const limit = await fetch(base + '/api/upload', {
    method: 'POST',
    headers: { Cookie: cookie },
    body: tooBig
  })
  assert.equal(limit.status, 413)
  assert.equal(service.getReceivedFiles().length, 1)
  assert.equal(
    (await readdir(root)).some((x) => x.includes('over.txt') || x.startsWith('.doujiao-upload-')),
    false
  )
  const controller = new AbortController()
  const events = await fetch(base + '/api/events', { headers: { Cookie: cookie }, signal: controller.signal })
  assert.equal(events.status, 200)
  const reader = events.body.getReader()
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /event: init/)
  const changed = await service.switchIp('127.0.0.2')
  assert.deepEqual(bound, ['127.0.0.1', '127.0.0.2'])
  assert.equal(changed.ip, '127.0.0.2')
  assert.equal(
    (await fetch(new URL(changed.url).origin + '/api/files', { headers: { Cookie: cookie } })).status,
    401
  )
  controller.abort()
  await service.stopServer()
  assert.equal((await service.getStatus()).running, false)
})

test('manual PIN mode revokes old invitations and sessions and respects available interfaces', async (t) => {
  const { root, service, bound } = await fixture(t)
  let state = await service.startServer({ ip: '127.0.0.1', port: 0, saveDirectory: root })
  const origin = new URL(state.url).origin
  const verify = (body) =>
    fetch(origin + '/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
  const previousTicket = new URLSearchParams(new URL(state.url).hash.slice(1)).get('pair')
  state = await service.setAutoPinInQr(false)
  assert.equal(new URL(state.url).hash, '')
  assert.equal((await verify({ ticket: previousTicket })).status, 401)
  const paired = await verify({ pin: state.authPin })
  assert.equal(paired.status, 200)
  const token = (await paired.json()).token,
    headers = { Authorization: 'Bearer ' + token }
  assert.equal((await fetch(origin + '/api/heartbeat', { headers })).status, 200)
  assert.equal((await verify({ pin: state.authPin })).status, 401)
  await service.refreshPin()
  assert.equal((await fetch(origin + '/api/heartbeat', { headers })).status, 401)
  await service.stopServer()
  service.getAvailableIps = () => [{ ip: '127.0.0.2', name: 'B', isDefault: true }]
  const after = await service.startServer({ port: 0 })
  assert.equal(after.ip, '127.0.0.2')
  assert.deepEqual(bound, ['127.0.0.1', '127.0.0.2'])
})

test(
  'mobile H5 pairs from the QR, sends a message and file, and downloads a shared file without credentials in URLs',
  { skip: !process.env.LAN_UI_PLAYWRIGHT },
  async (t) => {
    const { root, service } = await fixture(t)
    const state = await service.startServer({ ip: '127.0.0.1', port: 0, saveDirectory: root })
    await writeFile(join(root, 'for-phone.txt'), 'download fixture')
    service.addShareFiles([join(root, 'for-phone.txt')])
    const { chromium } = require(process.env.LAN_UI_PLAYWRIGHT)
    const browser = await chromium.launch({
      executablePath: process.env.LAN_UI_CHROMIUM,
      headless: true,
      args: [
        '--disable-background-networking',
        '--disable-sync',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--no-proxy-server'
      ]
    })
    t.after(() => browser.close())
    const ctx = await browser.newContext({ permissions: [] }),
      page = await ctx.newPage(),
      origin = new URL(state.url).origin
    const queries = []
    await ctx.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) return route.abort()
      queries.push(url.search)
      return route.continue()
    })
    page.setDefaultTimeout(3000)
    const verified = page.waitForResponse((r) => r.url().endsWith('/api/auth/verify'), { timeout: 3000 })
    await page.goto(state.url)
    assert.equal((await verified).status(), 200)
    await page.waitForFunction(() => !window.location.hash)
    assert.equal((await ctx.cookies())[0].httpOnly, true)
    const received = page.waitForResponse(
      (r) => r.url().endsWith('/api/messages') && r.request().method() === 'POST'
    )
    await page.evaluate(() => {
      document.getElementById('msgInput').value = 'H5 本机合成消息'
      return sendTextMessage()
    })
    assert.equal((await received).status(), 200)
    const posted = page.waitForResponse((r) => r.url().endsWith('/api/upload'))
    await page
      .locator('#docInput')
      .setInputFiles({ name: 'from-phone.txt', mimeType: 'text/plain', buffer: Buffer.from('h5 content') })
    assert.equal((await posted).status(), 200)
    await page.waitForFunction(() => document.querySelector('a.file-dl-btn'))
    assert.equal(
      await page.evaluate(() => fetch(document.querySelector('a.file-dl-btn').href).then((r) => r.text())),
      'download fixture'
    )
    assert.equal(await readFile(service.getReceivedFiles()[0].localPath, 'utf8'), 'h5 content')
    assert.ok(queries.every((q) => !q.includes('token=') && !q.includes('pin=')))
    await ctx.close()
  }
)
