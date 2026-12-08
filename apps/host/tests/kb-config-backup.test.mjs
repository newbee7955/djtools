import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigBackupCrypto } from '../src/main/services/config-backup-crypto.ts'
import {
  exportKbAndAiModules,
  importKbAndAiModules
} from '../src/main/services/config-backup-kb-core.ts'
import { KbConfigStore } from '../src/main/kb/kb-config.ts'
import { AiServiceCore } from '../src/main/ai/ai-service-core.ts'
import { DEFAULT_KB_ENTRY_TYPES, KB_RESERVED_INBOX_SPACE } from '../src/shared/kb.ts'

function createMockSafeStorage(machineTag) {
  const prefix = `safe:${machineTag}:`
  return {
    isEncryptionAvailable: () => true,
    encrypt: (plain) => Buffer.from(`${prefix}${plain}`, 'utf8').toString('base64'),
    decrypt: (cipher) => {
      const decoded = Buffer.from(cipher, 'base64').toString('utf8')
      if (!decoded.startsWith(prefix)) {
        throw new Error(`Decryption failed for ${machineTag}`)
      }
      return decoded.slice(prefix.length)
    }
  }
}

test('Cross-machine encrypted AES-256-GCM round-trip for knowledgeBase and aiProviders (overwrite mode)', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'dj-backup-machine-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'dj-backup-machine-b-'))
  try {
    // --- Machine A setup ---
    const safeA = createMockSafeStorage('MACHINE_A')
    const kbStoreA = new KbConfigStore({
      configPath: join(dirA, 'kb-config.json'),
      defaultRootDir: join(dirA, 'default-kb')
    })
    await kbStoreA.init()
    const customRootA = join(dirA, 'custom-kb-root')
    const customEntryTypesA = [
      ...DEFAULT_KB_ENTRY_TYPES,
      {
        id: 'meeting_notes',
        label: '会议纪要',
        description: '项目例会决议与行动项',
        builtin: false,
        fields: [
          { key: 'attendees', label: '参会人', kind: 'list' },
          { key: 'decisions', label: '决议', kind: 'text' },
          { key: 'actions', label: '行动项', kind: 'list' }
        ]
      }
    ]
    await kbStoreA.updateConfig({
      rootDir: customRootA,
      spaces: [
        { name: '研发', defaultPrivacy: 'normal' },
        { name: '日记', defaultPrivacy: 'private' }
      ],
      entryTypes: customEntryTypesA,
      clipboardShortcut: 'CommandOrControl+Shift+C',
      screenshotShortcut: 'CommandOrControl+Shift+S',
      maxAttachmentBytes: 50 * 1024 * 1024,
      fileIngestMode: 'copy',
      aiEnabled: false,
      contextMenuEnabled: true
    })
    await kbStoreA.recordCloudConsent('https://api.deepseek.com|deepseek-flash')

    const aiCoreA = new AiServiceCore({
      configPath: join(dirA, 'ai-config.json'),
      usageLogPath: join(dirA, 'ai-usage.jsonl'),
      ...safeA
    })
    await aiCoreA.init()
    await aiCoreA.saveProvider({
      id: 'ds-chat',
      name: 'DeepSeek 主力',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-machine-a-secret-key-001',
      supportsVision: true,
      timeoutMs: 45_000
    })
    await aiCoreA.saveProvider({
      id: 'embed-remote',
      name: '远程向量',
      baseUrl: 'https://api.openai.com/v1',
      model: 'text-embedding-3-small',
      apiKey: 'sk-machine-a-embed-key-002',
      supportsVision: false,
      timeoutMs: 30_000
    })
    await aiCoreA.setRoleAssignments({
      chatProviderId: 'ds-chat',
      visionProviderId: 'ds-chat',
      embeddingMode: 'remote',
      remoteEmbeddingProviderId: 'embed-remote'
    })

    // --- Export & Encrypt on Machine A ---
    const exported = await exportKbAndAiModules(
      { knowledgeBase: true, aiProviders: true },
      {
        exportKnowledgeBase: async () => kbStoreA.exportForBackup(),
        exportAiProviders: async () => aiCoreA.exportForBackup()
      }
    )

    assert.equal(exported.summaryPatch.hasKnowledgeBase, true)
    assert.equal(exported.summaryPatch.aiProviderCount, 2)
    assert.ok(exported.knowledgeBase)
    assert.ok(exported.aiProviders)

    const backupPassword = 'MigrationPass@2026!'
    const { payload: ciphertextHex, crypto: cryptoMeta } = ConfigBackupCrypto.encryptPayload(
      {
        knowledgeBase: exported.knowledgeBase,
        aiProviders: exported.aiProviders
      },
      backupPassword
    )

    // Ciphertext must never leak plaintext secrets
    assert.equal(ciphertextHex.includes('sk-machine-a-secret-key-001'), false)
    assert.equal(ciphertextHex.includes('sk-machine-a-embed-key-002'), false)

    // Wrong password must reject cleanly
    assert.throws(
      () => ConfigBackupCrypto.decryptPayload(ciphertextHex, 'WrongPass#999', cryptoMeta),
      /密码错误或备份文件已被篡改/
    )

    // --- Machine B setup (fresh machine with DIFFERENT safeStorage key) ---
    const safeB = createMockSafeStorage('MACHINE_B')
    const kbStoreB = new KbConfigStore({
      configPath: join(dirB, 'kb-config.json'),
      defaultRootDir: join(dirB, 'machine-b-default-kb')
    })
    await kbStoreB.init()

    const aiCoreB = new AiServiceCore({
      configPath: join(dirB, 'ai-config.json'),
      usageLogPath: join(dirB, 'ai-usage.jsonl'),
      ...safeB
    })
    await aiCoreB.init()
    await aiCoreB.saveProvider({
      id: 'local-old',
      name: '旧本机模型',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2.5:7b',
      apiKey: '',
      supportsVision: false
    })

    // --- Decrypt & Import on Machine B (overwrite mode) ---
    const decrypted = ConfigBackupCrypto.decryptPayload(ciphertextHex, backupPassword, cryptoMeta)
    const importRes = await importKbAndAiModules(
      decrypted,
      { mode: 'overwrite', modules: { knowledgeBase: true, aiProviders: true } },
      {
        importKnowledgeBase: (kbPayload, mode) => kbStoreB.importFromBackup(kbPayload, mode),
        importAiProviders: (aiPayload, mode) => aiCoreB.importFromBackup(aiPayload, mode)
      }
    )

    assert.deepEqual(importRes.importedModules.sort(), ['aiProviders', 'knowledgeBase'])
    assert.equal(importRes.details.knowledgeBaseApplied, true)
    assert.equal(importRes.details.aiProviderCount, 2)

    // Verify Machine B persisted AI config encrypted with MACHINE_B (not MACHINE_A, not plaintext)
    const rawPersistedAiB = readFileSync(join(dirB, 'ai-config.json'), 'utf8')
    assert.equal(rawPersistedAiB.includes('sk-machine-a-secret-key-001'), false)
    const parsedPersistedAiB = JSON.parse(rawPersistedAiB)
    assert.equal(parsedPersistedAiB.providers.length, 2)
    for (const p of parsedPersistedAiB.providers) {
      // Must fail with Machine A decryptor and succeed with Machine B decryptor
      assert.throws(() => safeA.decrypt(p.encryptedApiKey))
      assert.ok(safeB.decrypt(p.encryptedApiKey).startsWith('sk-machine-a-'))
    }

    // Reload Machine B AiServiceCore from disk and verify plaintext key usability & roles
    const aiCoreBReloaded = new AiServiceCore({
      configPath: join(dirB, 'ai-config.json'),
      usageLogPath: join(dirB, 'ai-usage.jsonl'),
      ...safeB
    })
    await aiCoreBReloaded.init()
    const chatProvider = aiCoreBReloaded.resolveChatProvider()
    assert.equal(chatProvider?.id, 'ds-chat')
    assert.equal(chatProvider?.apiKey, 'sk-machine-a-secret-key-001')
    assert.equal(aiCoreBReloaded.resolveVisionProvider()?.id, 'ds-chat')
    const embedProvider = aiCoreBReloaded.resolveRemoteEmbeddingProvider()
    assert.equal(embedProvider?.id, 'embed-remote')
    assert.equal(embedProvider?.apiKey, 'sk-machine-a-embed-key-002')

    // Reload Machine B KbConfigStore from disk and verify full config restoration (even though customRootA wasn't created on disk)
    const kbStoreBReloaded = new KbConfigStore({
      configPath: join(dirB, 'kb-config.json'),
      defaultRootDir: join(dirB, 'machine-b-default-kb')
    })
    await kbStoreBReloaded.init()
    const restoredKb = kbStoreBReloaded.getConfig()
    assert.equal(restoredKb.rootDir, customRootA)
    assert.deepEqual(restoredKb.spaces, [
      { name: '研发', defaultPrivacy: 'normal' },
      { name: '日记', defaultPrivacy: 'private' }
    ])
    assert.deepEqual(restoredKb.entryTypes, customEntryTypesA)
    assert.equal(restoredKb.clipboardShortcut, 'CommandOrControl+Shift+C')
    assert.equal(restoredKb.screenshotShortcut, 'CommandOrControl+Shift+S')
    assert.equal(restoredKb.maxAttachmentBytes, 50 * 1024 * 1024)
    assert.equal(restoredKb.fileIngestMode, 'copy')
    assert.equal(restoredKb.aiEnabled, false)
    assert.equal(restoredKb.contextMenuEnabled, true)
    assert.deepEqual(restoredKb.consentedCloudModels, ['https://api.deepseek.com|deepseek-flash'])
  } finally {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('KbConfigStore & AiServiceCore merge mode preserves existing spaces/providers and sanitizes malicious backup fields', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-backup-merge-'))
  try {
    const safeB = createMockSafeStorage('MACHINE_MERGE')
    const defaultRoot = join(dir, 'existing-kb')
    const kbStore = new KbConfigStore({
      configPath: join(dir, 'kb-config.json'),
      defaultRootDir: defaultRoot
    })
    await kbStore.init()
    await kbStore.updateConfig({
      spaces: [
        { name: '开发', defaultPrivacy: 'normal' },
        { name: '私密笔记', defaultPrivacy: 'private' }
      ],
      entryTypes: [
        ...DEFAULT_KB_ENTRY_TYPES,
        {
          id: 'book_note',
          label: '读书笔记',
          description: '原始读书笔记模板',
          builtin: false,
          fields: [{ key: 'book', label: '书名', kind: 'text' }]
        }
      ],
      clipboardShortcut: 'CommandOrControl+Alt+1'
    })
    await kbStore.recordCloudConsent('https://existing.example|model-1')

    const aiCore = new AiServiceCore({
      configPath: join(dir, 'ai-config.json'),
      usageLogPath: join(dir, 'ai-usage.jsonl'),
      ...safeB
    })
    await aiCore.init()
    await aiCore.saveProvider({
      id: 'existing-chat',
      name: '已有模型',
      baseUrl: 'https://api.existing.com/v1',
      model: 'existing-v1',
      apiKey: 'sk-existing-123',
      supportsVision: false
    })

    // Incoming backup has reserved spaces, negative maxAttachmentBytes, relative rootDir, invalid fileIngestMode, empty shortcut
    const incomingPayload = {
      knowledgeBase: {
        rootDir: 'relative/unsafe/path',
        spaces: [
          { name: KB_RESERVED_INBOX_SPACE, defaultPrivacy: 'normal' },
          { name: 'Assets', defaultPrivacy: 'normal' },
          { name: '开发', defaultPrivacy: 'private' }, // existing space name should keep existing config in merge mode
          { name: '学习', defaultPrivacy: 'normal' }
        ],
        entryTypes: [
          { id: 'Invalid ID!', label: '恶意类型', fields: [{ key: 'a', label: 'A', kind: 'text' }] },
          {
            id: 'book_note',
            label: '冲突覆盖尝试', // existing entryType id should keep existing config in merge mode
            fields: [{ key: 'other', label: '其他', kind: 'text' }]
          },
          {
            id: 'recipe',
            label: '食谱记录',
            description: '食材与步骤',
            fields: [
              { key: 'ingredients', label: '食材', kind: 'list' },
              { key: 'steps', label: '步骤', kind: 'text' }
            ]
          }
        ],
        clipboardShortcut: '',
        screenshotShortcut: 'CommandOrControl+Alt+9',
        maxAttachmentBytes: -500,
        fileIngestMode: 'invalid-mode',
        aiEnabled: false,
        contextMenuEnabled: true,
        consentedCloudModels: ['  https://new.example|model-2  ', '', 'https://existing.example|model-1']
      },
      aiProviders: {
        providers: [
          {
            id: 'imported-vision',
            name: '导入视觉模型',
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-vl',
            apiKey: 'sk-imported-vision-456',
            supportsVision: true,
            timeoutMs: 60_000,
            createdAt: 1000,
            updatedAt: 2000
          }
        ],
        roles: {
          chatProviderId: 'imported-vision',
          visionProviderId: 'imported-vision',
          embeddingMode: 'local',
          remoteEmbeddingProviderId: null
        }
      }
    }

    const res = await importKbAndAiModules(
      incomingPayload,
      { mode: 'merge', modules: { knowledgeBase: true, aiProviders: true } },
      {
        importKnowledgeBase: (kbPayload, mode) => kbStore.importFromBackup(kbPayload, mode),
        importAiProviders: (aiPayload, mode) => aiCore.importFromBackup(aiPayload, mode)
      }
    )

    assert.equal(res.details.knowledgeBaseApplied, true)
    assert.equal(res.details.aiProviderCount, 1)

    const mergedKb = kbStore.getConfig()
    // Relative rootDir ignored -> keeps existing rootDir
    assert.equal(mergedKb.rootDir, defaultRoot)
    // Reserved spaces rejected, existing '开发' kept with 'normal', '学习' appended
    assert.deepEqual(mergedKb.spaces, [
      { name: '开发', defaultPrivacy: 'normal' },
      { name: '私密笔记', defaultPrivacy: 'private' },
      { name: '学习', defaultPrivacy: 'normal' }
    ])
    // Custom entryTypes merged: invalid id skipped, existing 'book_note' preserved, new 'recipe' appended
    const mergedBookNote = mergedKb.entryTypes.find((t) => t.id === 'book_note')
    const mergedRecipe = mergedKb.entryTypes.find((t) => t.id === 'recipe')
    assert.equal(mergedBookNote?.label, '读书笔记')
    assert.equal(mergedBookNote?.description, '原始读书笔记模板')
    assert.deepEqual(mergedRecipe, {
      id: 'recipe',
      label: '食谱记录',
      description: '食材与步骤',
      builtin: false,
      fields: [
        { key: 'ingredients', label: '食材', kind: 'list' },
        { key: 'steps', label: '步骤', kind: 'text' }
      ]
    })
    assert.equal(mergedKb.entryTypes.some((t) => t.id === 'Invalid ID!'), false)
    // Empty shortcut in merge mode does not wipe existing shortcut
    assert.equal(mergedKb.clipboardShortcut, 'CommandOrControl+Alt+1')
    // Non-empty shortcut applied
    assert.equal(mergedKb.screenshotShortcut, 'CommandOrControl+Alt+9')
    // Negative maxAttachmentBytes clamped to 0
    assert.equal(mergedKb.maxAttachmentBytes, 0)
    // Invalid fileIngestMode ignored -> keeps 'link'
    assert.equal(mergedKb.fileIngestMode, 'link')
    assert.equal(mergedKb.aiEnabled, false)
    assert.equal(mergedKb.contextMenuEnabled, true)
    // Consented cloud models unioned & deduplicated
    assert.deepEqual(mergedKb.consentedCloudModels, [
      'https://existing.example|model-1',
      'https://new.example|model-2'
    ])

    // Merge mode keeps existing AI provider + adds imported provider + keeps existing chat role
    const aiStatus = await aiCore.getStatus()
    assert.equal(aiStatus.providers.length, 2)
    assert.equal(aiCore.resolveChatProvider()?.id, 'existing-chat')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Legacy backup payload without knowledgeBase or aiProviders imports cleanly (backward compatibility)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-backup-legacy-'))
  try {
    const safeB = createMockSafeStorage('MACHINE_LEGACY')
    const kbStore = new KbConfigStore({
      configPath: join(dir, 'kb-config.json'),
      defaultRootDir: join(dir, 'kb')
    })
    await kbStore.init()
    const aiCore = new AiServiceCore({
      configPath: join(dir, 'ai-config.json'),
      usageLogPath: join(dir, 'ai-usage.jsonl'),
      ...safeB
    })
    await aiCore.init()

    const legacyData = {
      proxy: { mode: 'direct' },
      appPrefs: { theme: 'dark' }
    }
    const { payload, crypto } = ConfigBackupCrypto.encryptPayload(legacyData, 'LegacyPass@123')
    const decrypted = ConfigBackupCrypto.decryptPayload(payload, 'LegacyPass@123', crypto)

    let kbCalled = false
    let aiCalled = false
    const res = await importKbAndAiModules(
      decrypted,
      { mode: 'merge', modules: { knowledgeBase: true, aiProviders: true } },
      {
        importKnowledgeBase: async (p, m) => {
          kbCalled = true
          return kbStore.importFromBackup(p, m)
        },
        importAiProviders: async (p, m) => {
          aiCalled = true
          return aiCore.importFromBackup(p, m)
        }
      }
    )

    assert.equal(kbCalled, false)
    assert.equal(aiCalled, false)
    assert.deepEqual(res.importedModules, [])
    assert.deepEqual(res.details, {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Selective module export/import respects false flags and clamps oversized maxAttachmentBytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-backup-selective-'))
  try {
    const safe = createMockSafeStorage('MACHINE_SEL')
    const kbStore = new KbConfigStore({
      configPath: join(dir, 'kb-config.json'),
      defaultRootDir: join(dir, 'kb')
    })
    await kbStore.init()
    const aiCore = new AiServiceCore({
      configPath: join(dir, 'ai-config.json'),
      usageLogPath: join(dir, 'ai-usage.jsonl'),
      ...safe
    })
    await aiCore.init()
    await aiCore.saveProvider({
      id: 'p1',
      name: 'Provider 1',
      baseUrl: 'https://api.example.com/v1',
      model: 'm1',
      apiKey: 'sk-sel-1',
      supportsVision: false
    })

    // Export only knowledgeBase (aiProviders disabled)
    const expOnlyKb = await exportKbAndAiModules(
      { knowledgeBase: true, aiProviders: false },
      {
        exportKnowledgeBase: async () => kbStore.exportForBackup(),
        exportAiProviders: async () => aiCore.exportForBackup()
      }
    )
    assert.equal(expOnlyKb.summaryPatch.hasKnowledgeBase, true)
    assert.equal(expOnlyKb.summaryPatch.aiProviderCount, 0)
    assert.ok(expOnlyKb.knowledgeBase)
    assert.equal(expOnlyKb.aiProviders, undefined)

    // Oversized maxAttachmentBytes clamped to 1 GiB
    const imported = await kbStore.importFromBackup(
      {
        maxAttachmentBytes: 99 * 1024 * 1024 * 1024,
        spaces: [{ name: KB_RESERVED_INBOX_SPACE, defaultPrivacy: 'normal' }] // all invalid -> keeps existing spaces
      },
      'overwrite'
    )
    assert.equal(imported.maxAttachmentBytes, 1024 * 1024 * 1024)
    assert.deepEqual(
      imported.spaces.map((s) => s.name),
      ['开发', '工作', '生活']
    )

    // Invalid payload rejects cleanly
    await assert.rejects(kbStore.importFromBackup(null, 'overwrite'), /知识库备份数据无效/)

    // UNC, control-char, and drive-less Windows rootDir values must be ignored (keep existing rootDir)
    const safeRoot = kbStore.getConfig().rootDir
    for (const badRoot of ['\\\\attacker\\share\\kb', '//attacker/share/kb', '\\drive-less\\kb', 'C:\\bad\npath']) {
      const res = await kbStore.importFromBackup({ rootDir: badRoot }, 'overwrite')
      assert.equal(res.rootDir, safeRoot, `Expected bad rootDir ${JSON.stringify(badRoot)} to be ignored`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Pure-TS backup & KB config modules have zero electron imports and service/UI wire both modules', () => {
  const pureFiles = [
    new URL('../src/main/services/config-backup-kb-core.ts', import.meta.url),
    new URL('../src/main/services/config-backup-crypto.ts', import.meta.url),
    new URL('../src/main/kb/kb-config.ts', import.meta.url)
  ]
  for (const fileUrl of pureFiles) {
    const src = readFileSync(fileUrl, 'utf8')
    assert.equal(/\bfrom\s+['"]electron['"]/.test(src), false, `${fileUrl.pathname} must not import electron`)
  }

  const backupSvcSrc = readFileSync(new URL('../src/main/services/config-backup-service.ts', import.meta.url), 'utf8')
  assert.match(backupSvcSrc, /exportKbAndAiModules/)
  assert.match(backupSvcSrc, /importKbAndAiModules/)
  assert.match(backupSvcSrc, /KbService\.getInstance\(\)\.exportConfigForBackup/)
  assert.match(backupSvcSrc, /KbService\.getInstance\(\)\.importConfigFromBackup/)
  assert.match(backupSvcSrc, /AiService\.ready\(\)/)

  const appTsx = readFileSync(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8')
  assert.match(appTsx, /exportModules\.knowledgeBase/)
  assert.match(appTsx, /exportModules\.aiProviders/)
  assert.match(appTsx, /importModules\.knowledgeBase/)
  assert.match(appTsx, /importModules\.aiProviders/)
  assert.match(appTsx, /hasKnowledgeBase/)
  assert.match(appTsx, /aiProviderCount/)
})

