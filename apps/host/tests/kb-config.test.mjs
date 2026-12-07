import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KB_RESERVED_INBOX_SPACE,
  DEFAULT_CLIPBOARD_SHORTCUT,
  DEFAULT_SCREENSHOT_SHORTCUT,
  DEFAULT_MAX_ATTACHMENT_BYTES
} from '../src/shared/kb.ts'
import { KbConfigStore, initKbDirectory, validateSpaces } from '../src/main/kb/kb-config.ts'
import { collectPendingEntries } from '../src/main/kb/pending-entries.ts'

test('initKbDirectory creates spaces, inbox, assets, .kb subdirs, kb.json, and .gitignore entry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-init-'))
  try {
    const root = join(dir, '豆角知识库')
    const meta = await initKbDirectory(root, [
      { name: '开发', defaultPrivacy: 'normal' },
      { name: '工作', defaultPrivacy: 'normal' },
      { name: '生活', defaultPrivacy: 'private' }
    ])
    assert.ok(meta.kbId)
    assert.equal(existsSync(join(root, '开发')), true)
    assert.equal(existsSync(join(root, '工作')), true)
    assert.equal(existsSync(join(root, '生活')), true)
    assert.equal(existsSync(join(root, KB_RESERVED_INBOX_SPACE)), true)
    assert.equal(existsSync(join(root, 'assets')), true)
    assert.equal(existsSync(join(root, '.kb', 'jobs')), true)
    assert.equal(existsSync(join(root, '.kb', 'inbox')), true)
    assert.equal(existsSync(join(root, '.kb', 'chats')), true)
    assert.equal(existsSync(join(root, '.kb', 'kb.json')), true)

    const gitignore = readFileSync(join(root, '.gitignore'), 'utf8')
    assert.match(gitignore, /^\.kb\/$/m)

    // Idempotent second call preserves kbId and does not duplicate .gitignore line
    const meta2 = await initKbDirectory(root, [{ name: '开发', defaultPrivacy: 'normal' }])
    assert.equal(meta2.kbId, meta.kbId)
    const lines = readFileSync(join(root, '.gitignore'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() === '.kb/')
    assert.equal(lines.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbConfigStore persists defaults, rejects reserved inbox space, and tracks cloud consent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-cfg-'))
  try {
    const configPath = join(dir, 'kb-config.json')
    const defaultRoot = join(dir, '豆角知识库')
    const store = new KbConfigStore({ configPath, defaultRootDir: defaultRoot })
    await store.init()

    const initial = store.getConfig()
    assert.equal(initial.rootDir, defaultRoot)
    assert.equal(initial.maxAttachmentBytes, DEFAULT_MAX_ATTACHMENT_BYTES)
    assert.equal(initial.maxAttachmentBytes, 20 * 1024 * 1024)
    assert.equal(initial.clipboardShortcut, DEFAULT_CLIPBOARD_SHORTCUT)
    assert.equal(initial.screenshotShortcut, DEFAULT_SCREENSHOT_SHORTCUT)
    assert.deepEqual(
      initial.spaces.map((s) => s.name),
      ['开发', '工作', '生活']
    )
    assert.equal(store.hasCloudConsent('deepseek-flash'), false)

    await assert.rejects(
      store.updateConfig({ spaces: [{ name: KB_RESERVED_INBOX_SPACE, defaultPrivacy: 'normal' }] }),
      /保留空间/
    )
    assert.throws(() => validateSpaces([{ name: 'assets', defaultPrivacy: 'normal' }]), /保留目录/)
    assert.throws(() => validateSpaces([{ name: 'Assets', defaultPrivacy: 'normal' }]), /保留目录/)
    await assert.rejects(
      store.updateConfig({ spaces: [{ name: 'Assets', defaultPrivacy: 'normal' }] }),
      /保留目录/
    )

    // In-memory state must remain unchanged after rejected update
    assert.deepEqual(
      store.getConfig().spaces.map((s) => s.name),
      ['开发', '工作', '生活']
    )

    await store.recordCloudConsent('  deepseek-flash  ')
    assert.equal(store.hasCloudConsent('deepseek-flash'), true)
    assert.equal(store.hasCloudConsent('  deepseek-flash  '), true)
    assert.equal(store.hasCloudConsent('   '), false)

    // Reload verifies persistence and mutating before explicit init() preserves disk state
    const reloaded = new KbConfigStore({ configPath, defaultRootDir: defaultRoot })
    await reloaded.init()
    assert.equal(reloaded.hasCloudConsent('deepseek-flash'), true)

    const uninitStore = new KbConfigStore({ configPath, defaultRootDir: defaultRoot })
    await uninitStore.recordCloudConsent('second-model')
    assert.equal(uninitStore.hasCloudConsent('deepseek-flash'), true)
    assert.equal(uninitStore.hasCloudConsent('second-model'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbConfigStore serializes concurrent writes and supports setRootDirectory without premature mutation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-serial-'))
  try {
    const configPath = join(dir, 'kb-config.json')
    const defaultRoot = join(dir, '豆角知识库')
    const store = new KbConfigStore({ configPath, defaultRootDir: defaultRoot })
    await store.init()

    // Concurrent consent recordings must not overwrite each other
    await Promise.all([
      store.recordCloudConsent('model-a'),
      store.recordCloudConsent('model-b'),
      store.recordCloudConsent('model-c')
    ])
    assert.equal(store.hasCloudConsent('model-a'), true)
    assert.equal(store.hasCloudConsent('model-b'), true)
    assert.equal(store.hasCloudConsent('model-c'), true)

    const nextRoot = join(dir, '新知识库')
    const updated = await store.setRootDirectory(nextRoot)
    assert.equal(updated.rootDir, nextRoot)
    assert.equal(existsSync(join(nextRoot, KB_RESERVED_INBOX_SPACE)), true)
    assert.equal(existsSync(join(nextRoot, '.kb', 'kb.json')), true)

    // Failing setRootDirectory (file blocking directory creation) must not mutate in-memory config
    const blockingFile = join(dir, 'not-a-dir')
    writeFileSync(blockingFile, 'occupied', 'utf8')
    await assert.rejects(store.setRootDirectory(blockingFile))
    assert.equal(store.getConfig().rootDir, nextRoot)

    // Invalid maxAttachmentBytes must reject without mutating config
    await assert.rejects(store.updateConfig({ maxAttachmentBytes: -1 }), /大文件阈值无效/)
    assert.equal(store.getConfig().maxAttachmentBytes, DEFAULT_MAX_ATTACHMENT_BYTES)

    // Undefined patch keys must not erase existing fields
    const afterUndef = await store.updateConfig({ rootDir: undefined, aiEnabled: false })
    assert.equal(afterUndef.rootDir, nextRoot)
    assert.equal(afterUndef.aiEnabled, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbConfigStore keeps safe defaults when config file is corrupt or has invalid spaces', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-corrupt-'))
  try {
    const configPath = join(dir, 'kb-config.json')
    const defaultRoot = join(dir, '豆角知识库')

    writeFileSync(configPath, '{broken json', 'utf8')
    const storeCorrupt = new KbConfigStore({ configPath, defaultRootDir: defaultRoot })
    await storeCorrupt.init()
    assert.equal(storeCorrupt.getConfig().rootDir, defaultRoot)

    writeFileSync(
      configPath,
      JSON.stringify({
        rootDir: join(dir, 'custom'),
        spaces: [{ name: KB_RESERVED_INBOX_SPACE, defaultPrivacy: 'normal' }]
      }),
      'utf8'
    )
    const storeInvalidSpaces = new KbConfigStore({ configPath, defaultRootDir: defaultRoot })
    await storeInvalidSpaces.init()
    assert.equal(storeInvalidSpaces.getConfig().rootDir, defaultRoot)
    assert.deepEqual(
      storeInvalidSpaces.getConfig().spaces.map((s) => s.name),
      ['开发', '工作', '生活']
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbConfigStore.setRootDirectory applies spacesOverride atomically on new root without mutating old config on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-switch-atomic-'))
  try {
    const configPath = join(dir, 'kb-config.json')
    const oldRoot = join(dir, 'kb-old')
    const store = new KbConfigStore({ configPath, defaultRootDir: oldRoot })
    await store.init()
    await initKbDirectory(oldRoot, store.getConfig().spaces)

    // Failing switch with spacesOverride must NOT mutate existing spaces
    const blockingFile = join(dir, 'blocked-target')
    writeFileSync(blockingFile, 'file', 'utf8')
    await assert.rejects(
      store.setRootDirectory(blockingFile, [{ name: '研究', defaultPrivacy: 'private' }])
    )
    assert.equal(store.getConfig().rootDir, oldRoot)
    assert.deepEqual(
      store.getConfig().spaces.map((s) => s.name),
      ['开发', '工作', '生活']
    )

    // Successful switch applies spacesOverride ONLY to newRoot (never creates old spaces inside newRoot)
    const newRoot = join(dir, 'kb-new')
    const updated = await store.setRootDirectory(newRoot, [{ name: '研究', defaultPrivacy: 'private' }])
    assert.equal(updated.rootDir, newRoot)
    assert.deepEqual(updated.spaces, [{ name: '研究', defaultPrivacy: 'private' }])
    assert.equal(existsSync(join(newRoot, '研究')), true)
    assert.equal(existsSync(join(newRoot, '开发')), false)
    assert.equal(existsSync(join(newRoot, '工作')), false)
    assert.equal(existsSync(join(newRoot, '生活')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('collectPendingEntries scans only 收件箱/ plus SQLite-reported pending paths instead of walking entire vault', async () => {
  const { mkdirSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-pending-opt-'))
  try {
    const root = join(dir, 'kb')
    mkdirSync(join(root, KB_RESERVED_INBOX_SPACE), { recursive: true })
    mkdirSync(join(root, '开发'), { recursive: true })

    writeFileSync(
      join(root, KB_RESERVED_INBOX_SPACE, 'inbox-note.md'),
      '---\ntitle: 收件箱待整理\nspace: 收件箱\nai:\n  status: pending\n---\n\n> **摘要**：收件箱正文\n',
      'utf8'
    )
    writeFileSync(
      join(root, '开发', 'vault-pending.md'),
      '---\ntitle: 开发空间待处理\nspace: 开发\nai:\n  status: pending\n---\n\n> **摘要**：通过索引查出\n',
      'utf8'
    )
    writeFileSync(
      join(root, '开发', 'vault-done.md'),
      '---\ntitle: 已完成条目\nspace: 开发\nai:\n  status: done\n---\n\n> **摘要**：不应出现在待整理列表\n',
      'utf8'
    )

    // Without indexedPendingPaths, 开发/ is NOT walked at all
    const inboxOnly = await collectPendingEntries({ rootDir: root })
    assert.deepEqual(
      inboxOnly.map((e) => e.relativePath),
      [`${KB_RESERVED_INBOX_SPACE}/inbox-note.md`]
    )

    // With indexedPendingPaths from SQLite, non-inbox pending entries are included while done/stale entries are filtered
    const combined = await collectPendingEntries({
      rootDir: root,
      indexedPendingPaths: ['开发/vault-pending.md', '开发/vault-done.md', '.kb/ignored.md', '开发/missing.md']
    })
    assert.deepEqual(
      combined.map((e) => e.relativePath).sort(),
      [`${KB_RESERVED_INBOX_SPACE}/inbox-note.md`, '开发/vault-pending.md'].sort()
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
