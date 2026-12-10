import assert from 'node:assert/strict'
import test from 'node:test'

const shared = await import('../src/shared/ai-service.ts')
const compat = await import('../src/main/ai/openai-compat.ts')

const { AI_PROVIDER_PRESETS, normalizeProviderInput, maskApiKey } = shared
const { listRemoteModels } = compat

test('预设包含 OpenCode Go 且基址锁定推理端点', () => {
  const preset = AI_PROVIDER_PRESETS.find((item) => item.id === 'opencode-go')
  assert.ok(preset)
  assert.equal(preset.baseUrl, 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(preset.supportsVision, true)
})

test('opencode-go 保存时生成稳定会话 ID 并向后兼容', () => {
  const created = normalizeProviderInput({
    name: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    model: 'glm-5.3',
    apiKey: 'oc_sk_test',
    supportsVision: true,
    presetId: 'opencode-go'
  })
  assert.equal(created.presetId, 'opencode-go')
  assert.ok(created.sessionId && created.sessionId.length >= 8)

  const again = normalizeProviderInput(
    { ...created, sessionId: undefined, apiKey: '' },
    { ...created, createdAt: 1, updatedAt: 1 }
  )
  assert.equal(again.sessionId, created.sessionId)

  const plain = normalizeProviderInput({
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    apiKey: 'sk-test',
    supportsVision: true
  })
  assert.equal(plain.presetId, undefined)
  assert.equal(plain.sessionId, undefined)
})

test('API Key 掩码不泄露完整密钥', () => {
  assert.equal(maskApiKey('oc_sk_abcdefghijklmn'), 'oc_s****klmn')
  assert.equal(maskApiKey('short'), '****')
})

test('模型列表只保留 chat-completions 协议并识别视觉能力', async () => {
  const body = {
    object: 'list',
    data: [
      {
        id: 'glm-5.3',
        name: 'GLM 5.3',
        modalities: { input: ['text', 'image/png'] },
        limit: { context: 200000 },
        api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' } }
      },
      {
        id: 'claude-haiku',
        name: 'Claude Haiku',
        api: { messages: { base_url: 'https://opencode.ai/inference/go/anthropic/v1' } }
      },
      {
        id: 'gemini-flash',
        name: 'Gemini Flash',
        api: { 'generate-content': { base_url: 'https://opencode.ai/inference/go/google/v1beta' } }
      }
    ]
  }

  const seen = []
  const models = await listRemoteModels(
    {
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      apiKey: 'oc_sk_test',
      model: '',
      timeoutMs: 5000,
      presetId: 'opencode-go',
      sessionId: 'djtools-test'
    },
    {
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), headers: init?.headers })
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
    }
  )

  assert.equal(seen.length, 1)
  assert.ok(seen[0].url.endsWith('/models'))
  assert.equal(seen[0].headers['x-opencode-session'], 'djtools-test')
  assert.match(String(seen[0].headers['User-Agent']), /^DJTools\//)

  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'glm-5.3')
  assert.equal(models[0].vision, true)
  assert.equal(models[0].contextLimit, 200000)
})

test('非 opencode 服务不注入 Go 会话头', async () => {
  let headers
  await listRemoteModels(
    { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-test', model: '', timeoutMs: 5000 },
    {
      fetchImpl: async (_url, init) => {
        headers = init?.headers
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
    }
  )
  assert.equal(headers['x-opencode-session'], undefined)
  assert.equal(headers.Authorization, 'Bearer sk-test')
})
