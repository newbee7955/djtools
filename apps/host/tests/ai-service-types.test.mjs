import test from 'node:test'
import assert from 'node:assert/strict'
import {
  validateAiBaseUrl,
  maskApiKey,
  normalizeProviderInput,
  toPublicProvider,
  AI_PROVIDER_PRESETS,
  DEFAULT_AI_TIMEOUT_MS,
  MIN_AI_TIMEOUT_MS,
  MAX_AI_TIMEOUT_MS
} from '../src/shared/ai-service.ts'

test('validateAiBaseUrl accepts https and localhost http, strips trailing slash', () => {
  assert.equal(validateAiBaseUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1')
  assert.equal(validateAiBaseUrl('https://api.openai.com/v1'), 'https://api.openai.com/v1')
  assert.equal(validateAiBaseUrl('http://localhost:11434/v1/'), 'http://localhost:11434/v1')
  assert.equal(validateAiBaseUrl('http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1')
  assert.equal(validateAiBaseUrl('http://[::1]:11434/v1'), 'http://[::1]:11434/v1')
})

test('validateAiBaseUrl rejects non-https remote hosts, credentials, query, and hash', () => {
  assert.throws(() => validateAiBaseUrl('http://api.deepseek.com/v1'), /HTTPS/)
  assert.throws(() => validateAiBaseUrl('http://192.168.1.5:11434/v1'), /HTTPS/)
  assert.throws(() => validateAiBaseUrl('ftp://api.deepseek.com/v1'), /HTTPS/)
  assert.throws(() => validateAiBaseUrl('https://user:pass@api.deepseek.com/v1'), /凭据|无效/)
  assert.throws(() => validateAiBaseUrl('https://api.deepseek.com/v1?a=1'), /参数|无效/)
  assert.throws(() => validateAiBaseUrl('https://api.deepseek.com/v1#frag'), /锚点|无效/)
  assert.throws(() => validateAiBaseUrl('not-a-url'), /无效/)
})

test('maskApiKey obscures secrets without leaking middle characters', () => {
  assert.equal(maskApiKey(''), '')
  assert.equal(maskApiKey('short'), '****')
  assert.equal(maskApiKey('sk-1234567890abcdef'), 'sk-1****cdef')
  assert.equal(maskApiKey('sk-1234567890abcdef').includes('567890'), false)
})

test('normalizeProviderInput validates fields and preserves existing key when blank on edit', () => {
  const existing = {
    id: 'p1',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    supportsVision: true,
    timeoutMs: 60000,
    apiKey: 'sk-existing-secret-9999',
    createdAt: 1000,
    updatedAt: 1000
  }

  const updated = normalizeProviderInput(
    {
      id: 'p1',
      name: 'DeepSeek Flash',
      baseUrl: 'https://api.deepseek.com/v1/',
      model: 'deepseek-flash',
      supportsVision: true,
      timeoutMs: 45000
    },
    existing
  )
  assert.equal(updated.apiKey, 'sk-existing-secret-9999')
  assert.equal(updated.baseUrl, 'https://api.deepseek.com/v1')
  assert.equal(updated.timeoutMs, 45000)

  assert.throws(
    () =>
      normalizeProviderInput({
        name: 'New',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-flash',
        supportsVision: true
      }),
    /API Key/
  )

  const localOllama = normalizeProviderInput({
    name: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
    supportsVision: false
  })
  assert.equal(localOllama.apiKey, '')
})

test('AI_PROVIDER_PRESETS includes DeepSeek-V4.1-Flash with vision enabled', () => {
  const ds = AI_PROVIDER_PRESETS.find((p) => p.id === 'deepseek-flash')
  assert.ok(ds)
  assert.equal(ds.baseUrl, 'https://api.deepseek.com/v1')
  assert.equal(ds.model, 'deepseek-flash')
  assert.equal(ds.supportsVision, true)
})

test('toPublicProvider strips apiKey and exposes maskedApiKey and hasApiKey', () => {
  const pub = toPublicProvider({
    id: 'p1',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    apiKey: 'sk-1234567890abcdef',
    supportsVision: true,
    timeoutMs: DEFAULT_AI_TIMEOUT_MS,
    createdAt: 1000,
    updatedAt: 2000
  })
  assert.equal('apiKey' in pub, false)
  assert.equal(pub.hasApiKey, true)
  assert.equal(pub.maskedApiKey, 'sk-1****cdef')

  const noKeyPub = toPublicProvider({
    id: 'p2',
    name: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
    apiKey: '',
    supportsVision: false,
    timeoutMs: DEFAULT_AI_TIMEOUT_MS,
    createdAt: 1000,
    updatedAt: 2000
  })
  assert.equal(noKeyPub.hasApiKey, false)
  assert.equal(noKeyPub.maskedApiKey, '')
})

test('normalizeProviderInput clamps timeoutMs and rejects invalid name/model/apiKey', () => {
  const clampedLow = normalizeProviderInput({
    name: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
    supportsVision: false,
    timeoutMs: 100
  })
  assert.equal(clampedLow.timeoutMs, MIN_AI_TIMEOUT_MS)

  const clampedHigh = normalizeProviderInput({
    name: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
    supportsVision: false,
    timeoutMs: 999_999
  })
  assert.equal(clampedHigh.timeoutMs, MAX_AI_TIMEOUT_MS)

  assert.throws(
    () =>
      normalizeProviderInput({
        name: '   ',
        baseUrl: 'http://localhost:11434/v1',
        model: 'qwen2.5:7b',
        supportsVision: false
      }),
    /名称/
  )

  assert.throws(
    () =>
      normalizeProviderInput({
        name: 'Test',
        baseUrl: 'http://localhost:11434/v1',
        model: 'bad\nmodel',
        supportsVision: false
      }),
    /模型 ID/
  )

  assert.throws(
    () =>
      normalizeProviderInput({
        name: 'Test',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-flash',
        apiKey: 'sk-bad\r\nkey',
        supportsVision: true
      }),
    /API Key/
  )
})
