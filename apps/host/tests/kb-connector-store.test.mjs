import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KbConnectorStore,
  normalizeBaseUrl,
  checkBalancedParens
} from '../src/main/kb/connectors/connector-store.ts'
import { DEFAULT_KB_CONNECTOR_SYNC } from '../src/shared/kb.ts'

function makeStore(dir) {
  const configPath = join(dir, 'kb-connectors.json')
  const store = new KbConnectorStore({
    configPath,
    encrypt: (plain) => Buffer.from(plain, 'utf8').toString('base64url'),
    decrypt: (cipher) => Buffer.from(cipher, 'base64url').toString('utf8')
  })
  return { store, configPath }
}

function validInput(overrides = {}) {
  return {
    provider: 'confluence',
    label: '研发 Confluence',
    baseUrl: 'http://confluence.internal/',
    auth: { mode: 'pat', secret: 'pat-secret-123' },
    scope: { spaceKeys: ['DEV'] },
    target: { space: '工作', entryType: 'reference', privacy: 'private' },
    sync: { ...DEFAULT_KB_CONNECTOR_SYNC },
    ...overrides
  }
}

test('connector store saves, masks secret, and reloads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-conn-store-'))
  try {
    const { store, configPath } = makeStore(dir)
    await store.init()
    const view = await store.save(validInput())
    assert.ok(view.id)
    assert.equal(view.baseUrl, 'http://confluence.internal')
    assert.equal(view.auth.hasSecret, true)
    assert.equal(view.auth.maskedSecret, '********')
    assert.equal(JSON.stringify(view).includes('pat-secret-123'), false)

    const onDisk = readFileSync(configPath, 'utf8')
    assert.equal(onDisk.includes('pat-secret-123'), false)
    assert.equal(store.getSecret(view.id), 'pat-secret-123')

    const reloaded = makeStore(dir).store
    await reloaded.init()
    assert.equal(reloaded.listViews().length, 1)
    assert.equal(reloaded.listViews()[0].label, '研发 Confluence')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('connector store updates without secret keeps existing credential', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-conn-store2-'))
  try {
    const { store } = makeStore(dir)
    await store.init()
    const view = await store.save(validInput())
    const updated = await store.save({
      ...validInput({ label: '改名后' }),
      id: view.id,
      auth: { mode: 'pat' }
    })
    assert.equal(updated.label, '改名后')
    assert.equal(store.getSecret(view.id), 'pat-secret-123')
    await store.delete(view.id)
    assert.equal(store.listViews().length, 0)
    assert.equal(store.getSecret(view.id), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeBaseUrl rejects credentials and query strings, allows internal http domains', () => {
  assert.equal(normalizeBaseUrl('http://10.0.0.5:8090/jira/'), 'http://10.0.0.5:8090/jira')
  assert.equal(normalizeBaseUrl('https://jira.example.com'), 'https://jira.example.com')
  // Intranet FQDNs that look public are served over http in many deployments.
  assert.equal(normalizeBaseUrl('http://confluence.tngs.com'), 'http://confluence.tngs.com')
  assert.throws(() => normalizeBaseUrl('http://user:pass@jira.internal'), /用户名密码/)
  assert.throws(() => normalizeBaseUrl('http://jira.internal/browse?x=1'), /查询/)
  assert.throws(() => normalizeBaseUrl('not-a-url'), /无效/)
})

test('connector store validates scope, interval, and jql balance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-conn-store3-'))
  try {
    const { store } = makeStore(dir)
    await store.init()
    await assert.rejects(
      () => store.save(validInput({ scope: { spaceKeys: [] }, sync: { ...DEFAULT_KB_CONNECTOR_SYNC, enabled: true } })),
      /至少选择一个空间/
    )
    await assert.rejects(
      () =>
        store.save({
          ...validInput({
            provider: 'jira',
            scope: { projectKeys: ['PAY'], extraJql: 'status = "Open" AND (priority = High' }
          })
        }),
      /括号/
    )
    await assert.rejects(
      () => store.save(validInput({ sync: { ...DEFAULT_KB_CONNECTOR_SYNC, intervalMinutes: 1 } })),
      /5/
    )
    assert.equal(checkBalancedParens('a AND (b OR (c))'), true)
    assert.equal(checkBalancedParens('a AND (b'), false)
    assert.equal(checkBalancedParens('a)'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('connector store backs up configs without secrets and tolerates corrupt file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-conn-store4-'))
  try {
    const { store, configPath } = makeStore(dir)
    await store.init()
    await store.save(validInput())
    const backup = store.exportForBackup()
    assert.equal(backup.length, 1)
    assert.equal(JSON.stringify(backup).includes('pat-secret-123'), false)
    assert.equal('secretCipher' in backup[0], false)
    assert.equal('secret' in backup[0].auth, false)

    // Corrupt config: init must not throw, must keep a .bak copy
    writeFileSync(configPath, '{broken json', 'utf8')
    const corrupted = makeStore(dir).store
    await corrupted.init()
    assert.equal(corrupted.listViews().length, 0)
    assert.equal(existsSync(configPath + '.bak'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('importFromBackup drops incoming secretCipher and preserves existing local secret', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-conn-store5-'))
  try {
    const { store } = makeStore(dir)
    await store.init()
    const saved = await store.save(validInput())
    const backup = store.exportForBackup()
    // Simulate a tampered backup carrying a cipher + a different label.
    const tampered = JSON.parse(JSON.stringify(backup))
    tampered[0].label = '导入后的名称'
    tampered[0].secretCipher = Buffer.from('attacker-secret', 'utf8').toString('base64url')

    const restored = makeStore(dir).store
    await restored.init()
    // Point restored at the same file, then import over it via merge.
    const count = await restored.importFromBackup(tampered)
    assert.equal(count, 1)
    assert.equal(restored.listViews()[0].label, '导入后的名称')
    // Existing local credential preserved; tampered cipher ignored.
    assert.equal(restored.getSecret(saved.id), 'pat-secret-123')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('confluence connector can scope by pageIds only and drops non-numeric ids', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-conn-store6-'))
  try {
    const { store } = makeStore(dir)
    await store.init()
    const view = await store.save(
      validInput({
        scope: { pageIds: ['123456', 'abc', ' 789 ', '12a'] },
        sync: { ...DEFAULT_KB_CONNECTOR_SYNC, enabled: true }
      })
    )
    assert.deepEqual(view.scope.pageIds, ['123456', '789'])
    assert.equal(view.scope.spaceKeys, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
