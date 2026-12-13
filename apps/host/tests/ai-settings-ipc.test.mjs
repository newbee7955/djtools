import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAiServiceIpcHandlers } from '../src/main/ai/ai-settings-ipc-core.ts'
import { AiServiceCore } from '../src/main/ai/ai-service-core.ts'

test('AI settings IPC handlers deny untrusted senders and forward trusted calls', async () => {
  const registered = new Map()
  const mainFrame = { url: 'file:///app/renderer/index.html' }
  const trustedSender = { id: 1, mainFrame }
  let savedInput = null

  createAiServiceIpcHandlers({
    register: (channel, handler) => registered.set(channel, handler),
    getWindow: () => ({ isDestroyed: () => false, webContents: trustedSender }),
    expectedUrl: 'file:///app/renderer/index.html',
    getService: async () => ({
      getStatus: async () => ({
        providers: [],
        roles: { chatProviderId: null, visionProviderId: null, embeddingMode: 'local', remoteEmbeddingProviderId: null },
        effectiveVisionProviderId: null,
        recentUsage: [],
        usageSummary: { totalCalls: 0, successCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        encryptionAvailable: true
      }),
      saveProvider: async (input) => {
        savedInput = input
        return { providers: [{ id: 'p1', hasApiKey: true, maskedApiKey: 'sk-1****9999' }] }
      },
      deleteProvider: async () => ({ providers: [] }),
      setRoleAssignments: async () => ({ providers: [] }),
      testConnection: async () => ({ ok: true, latencyMs: 12 }),
      testVision: async () => ({ ok: true, latencyMs: 25 }),
      probeOllama: async () => ({ online: true, baseUrl: 'http://127.0.0.1:11434', models: [] }),
      testEmbedding: async () => ({ ok: true, latencyMs: 18, dims: 1024 }),
      clearUsage: async () => ({ providers: [] })
    })
  })

  assert.equal(registered.has('host:ai-service:status'), true)
  assert.equal(registered.has('host:ai-service:save-provider'), true)
  assert.equal(registered.has('host:ai-service:delete-provider'), true)
  assert.equal(registered.has('host:ai-service:set-roles'), true)
  assert.equal(registered.has('host:ai-service:test-connection'), true)
  assert.equal(registered.has('host:ai-service:test-vision'), true)
  assert.equal(registered.has('host:ai-service:probe-ollama'), true)
  assert.equal(registered.has('host:ai-service:test-embedding'), true)
  assert.equal(registered.has('host:ai-service:clear-usage'), true)

  // Plugin / untrusted sender must be rejected
  await assert.rejects(
    registered.get('host:ai-service:status')({ sender: { id: 99, mainFrame }, senderFrame: mainFrame }),
    /Host request denied/
  )

  // Trusted host main frame succeeds
  const res = await registered.get('host:ai-service:save-provider')(
    { sender: trustedSender, senderFrame: mainFrame },
    { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', apiKey: 'sk-123456789999', supportsVision: true }
  )
  assert.equal(savedInput.model, 'deepseek-flash')
  assert.equal(res.providers[0].maskedApiKey, 'sk-1****9999')
})

test('AI settings IPC handlers enforce frame, URL, and window liveness across all channels', async () => {
  const registered = new Map()
  const mainFrame = { url: 'http://localhost:5173/' }
  const trustedSender = { id: 7, mainFrame }
  let destroyed = false
  let hasWindow = true
  let serviceCalls = 0
  const calls = []

  createAiServiceIpcHandlers({
    register: (channel, handler) => registered.set(channel, handler),
    getWindow: () => (hasWindow ? { isDestroyed: () => destroyed, webContents: trustedSender } : undefined),
    expectedUrl: 'http://localhost:5173/',
    getService: async () => {
      serviceCalls += 1
      return {
        getStatus: async () => {
          calls.push(['status'])
          return { ok: 'status' }
        },
        saveProvider: async (input) => {
          calls.push(['saveProvider', input])
          return { ok: 'saveProvider' }
        },
        deleteProvider: async (id) => {
          calls.push(['deleteProvider', id])
          return { ok: 'deleteProvider' }
        },
        setRoleAssignments: async (roles) => {
          calls.push(['setRoleAssignments', roles])
          return { ok: 'setRoleAssignments' }
        },
        testConnection: async (id) => {
          calls.push(['testConnection', id])
          return { ok: true, latencyMs: 5 }
        },
        testVision: async (id) => {
          calls.push(['testVision', id])
          return { ok: true, latencyMs: 9 }
        },
        probeOllama: async (baseUrl) => {
          calls.push(['probeOllama', baseUrl])
          return { online: true, baseUrl: baseUrl ?? 'http://127.0.0.1:11434', models: [] }
        },
        testEmbedding: async (input) => {
          calls.push(['testEmbedding', input])
          return { ok: true, latencyMs: 14, dims: 1024 }
        },
        clearUsage: async () => {
          calls.push(['clearUsage'])
          return { ok: 'clearUsage' }
        }
      }
    }
  })

  // Sub-frame with same URL must be rejected (senderFrame !== mainFrame)
  for (const [channel, handler] of registered.entries()) {
    await assert.rejects(
      handler({ sender: trustedSender, senderFrame: { url: 'http://localhost:5173/' } }),
      /Host request denied/,
      `subframe should be denied on ${channel}`
    )
  }

  // Wrong URL on mainFrame must be rejected (isolating URL check from sender/frame identity)
  mainFrame.url = 'https://evil.example/'
  await assert.rejects(
    registered.get('host:ai-service:test-vision')(
      { sender: trustedSender, senderFrame: trustedSender.mainFrame },
      'p1'
    ),
    /Host request denied/
  )
  mainFrame.url = 'http://localhost:5173/'

  // Destroyed or missing window must be rejected
  destroyed = true
  await assert.rejects(
    registered.get('host:ai-service:status')({ sender: trustedSender, senderFrame: mainFrame }),
    /Host request denied/
  )
  destroyed = false
  hasWindow = false
  await assert.rejects(
    registered.get('host:ai-service:status')({ sender: trustedSender, senderFrame: mainFrame }),
    /Host request denied/
  )
  assert.equal(serviceCalls, 0)

  // Trusted calls forward to every service method
  hasWindow = true
  const trustedEvent = { sender: trustedSender, senderFrame: mainFrame }
  await registered.get('host:ai-service:status')(trustedEvent)
  await registered.get('host:ai-service:delete-provider')(trustedEvent, 'p1')
  await registered.get('host:ai-service:set-roles')(trustedEvent, { chatProviderId: 'p2' })
  await registered.get('host:ai-service:test-connection')(trustedEvent, 'p2')
  await registered.get('host:ai-service:test-vision')(trustedEvent, 'p2')
  await registered.get('host:ai-service:probe-ollama')(trustedEvent, 'http://127.0.0.1:11434')
  await registered.get('host:ai-service:test-embedding')(trustedEvent, { mode: 'ollama', model: 'bge-m3' })
  await registered.get('host:ai-service:clear-usage')(trustedEvent)

  // Invalid payloads are rejected at IPC layer before forwarding to service
  await assert.rejects(
    registered.get('host:ai-service:test-embedding')(trustedEvent, null),
    /参数无效/
  )
  await assert.rejects(
    registered.get('host:ai-service:save-provider')(trustedEvent, null),
    /模型配置无效/
  )
  await assert.rejects(
    registered.get('host:ai-service:save-provider')(trustedEvent, []),
    /模型配置无效/
  )

  assert.deepEqual(calls, [
    ['status'],
    ['deleteProvider', 'p1'],
    ['setRoleAssignments', { chatProviderId: 'p2' }],
    ['testConnection', 'p2'],
    ['testVision', 'p2'],
    ['probeOllama', 'http://127.0.0.1:11434'],
    ['testEmbedding', { mode: 'ollama', baseUrl: undefined, model: 'bge-m3', providerId: undefined }],
    ['clearUsage']
  ])
})

test('AI settings IPC paired with AiServiceCore never returns raw API keys to renderer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-ai-ipc-'))
  try {
    const core = new AiServiceCore({
      configPath: join(dir, 'ai-service-config.json'),
      usageLogPath: join(dir, 'ai-usage.jsonl'),
      isEncryptionAvailable: () => true,
      encrypt: (plain) => `ENC:${Buffer.from(plain, 'utf8').toString('base64')}`,
      decrypt: (cipher) => Buffer.from(cipher.slice(4), 'base64').toString('utf8')
    })
    await core.init()

    const registered = new Map()
    const mainFrame = { url: 'file:///app/renderer/index.html' }
    const trustedSender = { id: 1, mainFrame }

    createAiServiceIpcHandlers({
      register: (channel, handler) => registered.set(channel, handler),
      getWindow: () => ({ isDestroyed: () => false, webContents: trustedSender }),
      expectedUrl: 'file:///app/renderer/index.html',
      getService: async () => core
    })

    const trustedEvent = { sender: trustedSender, senderFrame: mainFrame }
    const saved = await registered.get('host:ai-service:save-provider')(trustedEvent, {
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-very-secret-ipc-9999',
      supportsVision: true
    })

    assert.equal(JSON.stringify(saved).includes('sk-very-secret-ipc-9999'), false)
    assert.equal(saved.providers[0].hasApiKey, true)
    assert.equal(saved.providers[0].maskedApiKey, 'sk-v****9999')

    const status = await registered.get('host:ai-service:status')(trustedEvent)
    assert.equal(JSON.stringify(status).includes('sk-very-secret-ipc-9999'), false)

    await assert.rejects(
      registered.get('host:ai-service:set-roles')(trustedEvent, ['bad']),
      /角色配置无效/
    )
    await assert.rejects(
      registered.get('host:ai-service:save-provider')(trustedEvent, null),
      /模型配置无效/
    )
    await assert.rejects(
      registered.get('host:ai-service:save-provider')(trustedEvent, []),
      /模型配置无效/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
