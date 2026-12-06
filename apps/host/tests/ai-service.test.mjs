import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AiServiceCore } from '../src/main/ai/ai-service-core.ts'

function createHarness(fetchImpl, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dj-ai-service-'))
  const configPath = join(dir, 'ai-service-config.json')
  const usageLogPath = join(dir, 'ai-usage.jsonl')
  const service = new AiServiceCore({
    configPath,
    usageLogPath,
    isEncryptionAvailable: opts.isEncryptionAvailable ?? (() => true),
    encrypt: opts.encrypt ?? ((plain) => `ENC:${Buffer.from(plain, 'utf8').toString('base64')}`),
    decrypt:
      opts.decrypt ??
      ((cipher) => {
        if (!cipher.startsWith('ENC:')) throw new Error('corrupt')
        return Buffer.from(cipher.slice(4), 'base64').toString('utf8')
      }),
    fetchImpl
  })
  return {
    dir,
    configPath,
    usageLogPath,
    service,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}

test('AiServiceCore encrypts API keys on disk and masks them in status', async () => {
  const h = createHarness()
  try {
    await h.service.init()
    const status = await h.service.saveProvider({
      name: 'DeepSeek-V4.1-Flash',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-super-secret-1234',
      supportsVision: true
    })

    assert.equal(status.providers.length, 1)
    assert.equal(status.providers[0].hasApiKey, true)
    assert.equal(status.providers[0].maskedApiKey, 'sk-s****1234')
    assert.equal(JSON.stringify(status).includes('sk-super-secret-1234'), false)

    // Auto-assigned as chat provider because it is the first provider; vision falls back to chat
    assert.equal(status.roles.chatProviderId, status.providers[0].id)
    assert.equal(status.roles.visionProviderId, null)
    assert.equal(status.effectiveVisionProviderId, status.providers[0].id)

    // Disk file never stores raw API key
    const rawDisk = readFileSync(h.configPath, 'utf8')
    assert.equal(rawDisk.includes('sk-super-secret-1234'), false)
    assert.equal(rawDisk.includes('ENC:'), true)

    // Reloading into a fresh instance restores decrypted key internally
    const reloaded = new AiServiceCore({
      configPath: h.configPath,
      usageLogPath: h.usageLogPath,
      isEncryptionAvailable: () => true,
      encrypt: (p) => `ENC:${Buffer.from(p, 'utf8').toString('base64')}`,
      decrypt: (c) => Buffer.from(c.slice(4), 'base64').toString('utf8')
    })
    await reloaded.init()
    assert.equal(reloaded.resolveChatProvider()?.apiKey, 'sk-super-secret-1234')
    assert.equal(reloaded.resolveVisionProvider()?.id, status.providers[0].id)
  } finally {
    h.cleanup()
  }
})

test('resolveVisionProvider returns null if chat model has supportsVision=false and no vision override', async () => {
  const h = createHarness()
  try {
    await h.service.init()
    await h.service.saveProvider({
      name: 'TextOnly',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-textonly-9999',
      supportsVision: false
    })
    assert.equal(h.service.resolveVisionProvider(), null)
    const status = await h.service.getStatus()
    assert.equal(status.effectiveVisionProviderId, null)
  } finally {
    h.cleanup()
  }
})

test('chat records token usage metadata without logging prompt or response text', async () => {
  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        model: 'deepseek-flash',
        choices: [{ message: { role: 'assistant', content: 'SECRET_ANSWER_BODY' } }],
        usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 }
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  const h = createHarness(mockFetch)
  try {
    await h.service.init()
    await h.service.saveProvider({
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-1234567890',
      supportsVision: true
    })
    const res = await h.service.chat('classify', {
      messages: [{ role: 'user', content: 'SECRET_PROMPT_BODY' }]
    })
    assert.equal(res.content, 'SECRET_ANSWER_BODY')

    const status = await h.service.getStatus()
    assert.equal(status.recentUsage.length, 1)
    assert.equal(status.recentUsage[0].purpose, 'classify')
    assert.equal(status.recentUsage[0].totalTokens, 125)
    assert.equal(status.usageSummary.totalTokens, 125)

    const logText = readFileSync(h.usageLogPath, 'utf8')
    assert.equal(logText.includes('SECRET_PROMPT_BODY'), false)
    assert.equal(logText.includes('SECRET_ANSWER_BODY'), false)
    assert.equal(logText.includes('sk-1234567890'), false)
  } finally {
    h.cleanup()
  }
})

test('exportForBackup and importFromBackup re-encrypts keys cleanly on new machine', async () => {
  const src = createHarness()
  const dst = createHarness()
  try {
    await src.service.init()
    await src.service.saveProvider({
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-migrate-key-8888',
      supportsVision: true
    })
    const exported = src.service.exportForBackup()
    assert.equal(exported.providers[0].apiKey, 'sk-migrate-key-8888')

    await dst.service.init()
    await dst.service.importFromBackup(exported, 'overwrite')
    assert.equal(dst.service.resolveChatProvider()?.apiKey, 'sk-migrate-key-8888')
    const dstDisk = readFileSync(dst.configPath, 'utf8')
    assert.equal(dstDisk.includes('sk-migrate-key-8888'), false)
  } finally {
    src.cleanup()
    dst.cleanup()
  }
})

test('saveProvider preserves existing apiKey on edit and rejects when encryption is unavailable', async () => {
  const h = createHarness()
  const noEnc = createHarness(undefined, { isEncryptionAvailable: () => false })
  try {
    await h.service.init()
    const created = await h.service.saveProvider({
      name: 'Initial',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-keep-me-1234',
      supportsVision: false
    })
    const id = created.providers[0].id

    const updated = await h.service.saveProvider({
      id,
      name: 'Renamed',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
      supportsVision: true
    })
    assert.equal(updated.providers[0].name, 'Renamed')
    assert.equal(updated.providers[0].model, 'deepseek-reasoner')
    assert.equal(updated.providers[0].hasApiKey, true)
    assert.equal(h.service.resolveChatProvider()?.apiKey, 'sk-keep-me-1234')

    await noEnc.service.init()
    await assert.rejects(
      () =>
        noEnc.service.saveProvider({
          name: 'Blocked',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          apiKey: 'sk-blocked-1234',
          supportsVision: false
        }),
      /加密/
    )
  } finally {
    h.cleanup()
    noEnc.cleanup()
  }
})

test('deleteProvider and setRoleAssignments keep role assignments consistent', async () => {
  const h = createHarness()
  try {
    await h.service.init()
    const s1 = await h.service.saveProvider({
      name: 'ChatOnly',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-chat-1111',
      supportsVision: false
    })
    const chatId = s1.providers[0].id

    const s2 = await h.service.saveProvider({
      name: 'VisionAndEmbed',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-vis-2222',
      supportsVision: true
    })
    const visId = s2.providers[1].id

    const s3 = await h.service.setRoleAssignments({
      visionProviderId: visId,
      embeddingMode: 'remote',
      remoteEmbeddingProviderId: visId
    })
    assert.equal(s3.roles.chatProviderId, chatId)
    assert.equal(s3.roles.visionProviderId, visId)
    assert.equal(s3.effectiveVisionProviderId, visId)
    assert.equal(h.service.resolveRemoteEmbeddingProvider()?.id, visId)

    // Delete chat provider -> chat falls back to remaining provider
    const s4 = await h.service.deleteProvider(chatId)
    assert.equal(s4.roles.chatProviderId, visId)
    assert.equal(s4.providers.length, 1)

    // Delete remaining provider -> all roles cleared
    const s5 = await h.service.deleteProvider(visId)
    assert.equal(s5.roles.chatProviderId, null)
    assert.equal(s5.roles.visionProviderId, null)
    assert.equal(s5.roles.remoteEmbeddingProviderId, null)
    assert.equal(s5.effectiveVisionProviderId, null)
  } finally {
    h.cleanup()
  }
})

test('chatStream, embed, testConnection, testVision, and clearUsage work end-to-end', async () => {
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    if (String(url).endsWith('/embeddings')) {
      return new Response(
        JSON.stringify({
          model: 'text-embedding-3-small',
          data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
          usage: { prompt_tokens: 8, total_tokens: 8 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (body.stream) {
      const encoder = new TextEncoder()
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"STREAM_A"}}]}\n\n'
            )
          )
          controller.enqueue(
            encoder.encode(
              'data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"_B"}}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n'
            )
          )
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        }
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    return new Response(
      JSON.stringify({
        model: 'gpt-4o-mini',
        choices: [{ message: { role: 'assistant', content: 'OK' } }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }

  const h = createHarness(mockFetch)
  try {
    await h.service.init()
    // Without provider configured, chat and embed fail cleanly
    await assert.rejects(() => h.service.chat('ask', { messages: [{ role: 'user', content: 'hi' }] }))
    await assert.rejects(() => h.service.embed(['hello']))

    const s1 = await h.service.saveProvider({
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-stream-9999',
      supportsVision: true
    })
    const pid = s1.providers[0].id
    await h.service.setRoleAssignments({
      embeddingMode: 'remote',
      remoteEmbeddingProviderId: pid
    })

    const deltas = []
    const streamRes = await h.service.chatStream(
      'ask',
      { messages: [{ role: 'user', content: 'SECRET_STREAM_PROMPT' }] },
      (d) => deltas.push(d)
    )
    assert.deepEqual(deltas, ['STREAM_A', '_B'])
    assert.equal(streamRes.content, 'STREAM_A_B')

    const embRes = await h.service.embed(['doc chunk'])
    assert.equal(embRes.vectors.length, 1)
    assert.equal(embRes.vectors[0].length, 3)

    const chatTest = await h.service.testConnection(pid)
    assert.equal(chatTest.ok, true)
    assert.equal(chatTest.replyPreview, 'OK')

    const visionTest = await h.service.testVision(pid)
    assert.equal(visionTest.ok, true)

    const missingTest = await h.service.testConnection('non-existent')
    assert.equal(missingTest.ok, false)
    assert.equal(missingTest.errorKind, 'bad_request')

    const statusBeforeClear = await h.service.getStatus()
    assert.equal(statusBeforeClear.recentUsage.length, 4)
    assert.equal(statusBeforeClear.usageSummary.totalCalls, 4)

    const logText = readFileSync(h.usageLogPath, 'utf8')
    assert.equal(logText.includes('SECRET_STREAM_PROMPT'), false)
    assert.equal(logText.includes('STREAM_A'), false)

    const cleared = await h.service.clearUsage()
    assert.equal(cleared.recentUsage.length, 0)
    assert.equal(cleared.usageSummary.totalCalls, 0)
    assert.equal(readFileSync(h.usageLogPath, 'utf8'), '')
  } finally {
    h.cleanup()
  }
})

test('failed persistConfig leaves in-memory providers and roles unchanged', async () => {
  let shouldFailEncrypt = false
  const h = createHarness(undefined, {
    encrypt: (plain) => {
      if (shouldFailEncrypt) throw new Error('disk/encrypt failure')
      return `ENC:${Buffer.from(plain, 'utf8').toString('base64')}`
    }
  })
  try {
    await h.service.init()
    const initial = await h.service.saveProvider({
      name: 'Primary',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-primary-1234',
      supportsVision: true
    })
    const withBackup = await h.service.saveProvider({
      name: 'Backup',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-backup-5678',
      supportsVision: true
    })
    const primaryId = initial.providers[0].id
    const backupId = withBackup.providers[1].id
    const diskBefore = readFileSync(h.configPath, 'utf8')

    shouldFailEncrypt = true

    await assert.rejects(
      () =>
        h.service.saveProvider({
          name: 'Third',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o',
          apiKey: 'sk-third-9012',
          supportsVision: true
        }),
      /encrypt failure/
    )
    await assert.rejects(() => h.service.setRoleAssignments({ embeddingMode: 'remote' }), /encrypt failure/)
    await assert.rejects(() => h.service.deleteProvider(backupId), /encrypt failure/)
    await assert.rejects(
      () =>
        h.service.importFromBackup(
          {
            providers: [
              {
                id: 'imported-1',
                name: 'Imported',
                baseUrl: 'https://api.openai.com/v1',
                model: 'gpt-4o-mini',
                apiKey: 'sk-import-9999',
                supportsVision: false,
                timeoutMs: 60_000,
                createdAt: Date.now(),
                updatedAt: Date.now()
              }
            ],
            roles: {
              chatProviderId: 'imported-1',
              visionProviderId: null,
              embeddingMode: 'local',
              remoteEmbeddingProviderId: null
            }
          },
          'overwrite'
        ),
      /encrypt failure/
    )

    const status = await h.service.getStatus()
    assert.equal(status.providers.length, 2)
    assert.equal(status.providers[0].id, primaryId)
    assert.equal(status.providers[1].id, backupId)
    assert.equal(status.roles.chatProviderId, primaryId)
    assert.equal(status.roles.embeddingMode, 'local')
    assert.equal(h.service.resolveChatProvider()?.apiKey, 'sk-primary-1234')
    assert.equal(readFileSync(h.configPath, 'utf8'), diskBefore)
  } finally {
    h.cleanup()
  }
})

test('startup decryption failure blocks mutating config writes so saved keys are not wiped', async () => {
  const h = createHarness()
  try {
    await h.service.init()
    await h.service.saveProvider({
      name: 'Protected',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-locked-keyring-4321',
      supportsVision: true
    })
    const diskBefore = readFileSync(h.configPath, 'utf8')

    // Simulate locked OS keyring on next startup
    const locked = new AiServiceCore({
      configPath: h.configPath,
      usageLogPath: h.usageLogPath,
      isEncryptionAvailable: () => true,
      encrypt: (p) => `ENC:${Buffer.from(p, 'utf8').toString('base64')}`,
      decrypt: () => {
        throw new Error('OS keyring is locked')
      }
    })
    await locked.init()

    await assert.rejects(() => locked.setRoleAssignments({ embeddingMode: 'local' }), /无法解密/)
    await assert.rejects(
      () =>
        locked.saveProvider({
          name: 'New',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
          apiKey: 'sk-new-9999',
          supportsVision: true
        }),
      /无法解密/
    )
    await assert.rejects(() => locked.deleteProvider('any-id'), /无法解密/)
    await assert.rejects(
      () =>
        locked.importFromBackup(
          {
            providers: [],
            roles: {
              chatProviderId: null,
              visionProviderId: null,
              embeddingMode: 'local',
              remoteEmbeddingProviderId: null
            }
          },
          'merge'
        ),
      /无法解密/
    )

    // Original encrypted config on disk must remain untouched
    assert.equal(readFileSync(h.configPath, 'utf8'), diskBefore)

    // Explicit overwrite import is allowed and clears the lock guard once persisted
    await locked.importFromBackup(
      {
        providers: [
          {
            id: 'fresh-1',
            name: 'Fresh',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o-mini',
            apiKey: 'sk-fresh-1111',
            supportsVision: true,
            timeoutMs: 60_000,
            createdAt: Date.now(),
            updatedAt: Date.now()
          }
        ],
        roles: {
          chatProviderId: 'fresh-1',
          visionProviderId: null,
          embeddingMode: 'local',
          remoteEmbeddingProviderId: null
        }
      },
      'overwrite'
    )
    assert.equal(locked.resolveChatProvider()?.id, 'fresh-1')
  } finally {
    h.cleanup()
  }
})

