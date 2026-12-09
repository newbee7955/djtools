import test from 'node:test'
import assert from 'node:assert/strict'
import {
  KbConnectorHttpClient,
  ConnectorAuthError,
  ConnectorNotFoundError
} from '../src/main/kb/connectors/connector-http.ts'

function fakeResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    status,
    headers: {
      get(name) {
        const key = Object.keys(headers).find((k) => k.toLowerCase() === String(name).toLowerCase())
        return key ? headers[key] : null
      }
    },
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer
  }
}

function makeClient(fetchImpl, overrides = {}) {
  return new KbConnectorHttpClient({
    baseUrl: 'http://confluence.internal',
    provider: 'confluence',
    authHeader: 'Bearer secret-token',
    fetchImpl,
    requestIntervalMs: 0,
    sleep: async () => {},
    ...overrides
  })
}

test('http client only ever sends GET and sends auth header', async () => {
  const calls = []
  const client = makeClient(async (url, init) => {
    calls.push({ url: String(url), method: init.method, auth: init.headers.Authorization })
    return fakeResponse(200, { ok: true })
  })
  const data = await client.getJson('/rest/api/space?limit=1')
  assert.deepEqual(data, { ok: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[0].auth, 'Bearer secret-token')
  assert.equal('post' in client, false)
  assert.equal('request' in client, false)
})

test('http client rejects non-whitelisted paths and cross-origin urls', async () => {
  const client = makeClient(async () => fakeResponse(200, {}))
  await assert.rejects(() => client.getJson('/rest/api/../../admin'), /不允许/)
  await assert.rejects(() => client.getJson('https://evil.example.com/rest/api/space'), /同源/)
  await assert.rejects(() => client.getJson('/api/anything'), /不允许/)
  // /download/ is allowed for confluence attachments
  const ok = await client.getText('/download/attachments/1/a.png')
  assert.equal(typeof ok, 'string')
})

test('http client maps 401 to auth error without retry and 404 to not-found', async () => {
  let count401 = 0
  const c401 = makeClient(async () => {
    count401 += 1
    return fakeResponse(401, 'unauthorized')
  })
  await assert.rejects(() => c401.getJson('/rest/api/user/current'), ConnectorAuthError)
  assert.equal(count401, 1)

  const c404 = makeClient(async () => fakeResponse(404, 'gone'))
  await assert.rejects(() => c404.getJson('/rest/api/content/999'), ConnectorNotFoundError)
})

test('http client retries 429/5xx with backoff and then succeeds', async () => {
  const sleeps = []
  let attempt = 0
  const client = makeClient(
    async () => {
      attempt += 1
      if (attempt === 1) return fakeResponse(429, 'slow down', { 'Retry-After': '2' })
      if (attempt === 2) return fakeResponse(500, 'boom')
      return fakeResponse(200, { done: true })
    },
    { sleep: async (ms) => { sleeps.push(ms) } }
  )
  const data = await client.getJson('/rest/api/space')
  assert.deepEqual(data, { done: true })
  assert.equal(attempt, 3)
  assert.ok(sleeps.includes(2000))
})

test('http client follows same-origin redirects only', async () => {
  let step = 0
  const okClient = makeClient(async (url) => {
    step += 1
    if (step === 1) return fakeResponse(302, '', { Location: '/rest/api/space?start=1' })
    return fakeResponse(200, { page: 2 })
  })
  assert.deepEqual(await okClient.getJson('/rest/api/space'), { page: 2 })

  const evilClient = makeClient(async () => fakeResponse(302, '', { Location: 'https://evil.example.com/rest/api/space' }))
  await assert.rejects(() => evilClient.getJson('/rest/api/space'), /重定向/)
})

test('http client enforces response size limit', async () => {
  const client = makeClient(async () => fakeResponse(200, 'x'.repeat(100)), { maxResponseBytes: 10 })
  await assert.rejects(() => client.getText('/rest/api/space'), /过大/)
})
