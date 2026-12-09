import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KB_RESERVED_INBOX_SPACE,
  DEFAULT_CLIPBOARD_SHORTCUT,
  DEFAULT_SCREENSHOT_SHORTCUT,
  DEFAULT_MAX_ATTACHMENT_BYTES
} from '../src/shared/kb.ts'
import { KbConfigStore, initKbDirectory, validateEntryTypes, validateSpaces } from '../src/main/kb/kb-config.ts'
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
    assert.equal(storeInvalidSpaces.getConfig().rootDir, join(dir, 'custom'))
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
      '---\ntitle: 开发空间待处理\nspace: 开发\ntype: meeting\nai:\n  status: pending\n---\n\n> **摘要**：通过索引查出\n',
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
    const vaultPending = combined.find((e) => e.relativePath === '开发/vault-pending.md')
    assert.equal(vaultPending?.type, 'meeting')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('validateEntryTypes and KbConfigStore persist custom entry types, backup/merge/overwrite, and enforce fallback knowledge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-types-'))
  try {
    const meetingType = {
      id: 'meeting',
      label: '会议纪要',
      description: '项目例会与评审纪要',
      fields: [
        { key: 'attendees', label: '参会人', kind: 'list' },
        { key: 'topics', label: '议题', kind: 'list' },
        { key: 'decisions', label: '结论', kind: 'text' },
        { key: 'todos', label: '待办', kind: 'list' }
      ]
    }

    // Ensures fallback knowledge is always retained and built-ins are marked builtin: true
    const validatedSingle = validateEntryTypes([meetingType])
    assert.equal(validatedSingle.length, 2)
    assert.equal(validatedSingle[0].id, 'meeting')
    assert.equal(validatedSingle[0].builtin, false)
    assert.equal(validatedSingle[1].id, 'knowledge')
    assert.equal(validatedSingle[1].builtin, true)

    // Validation rejections
    assert.throws(() => validateEntryTypes([]), /至少需要保留一个条目类型/)
    assert.throws(
      () => validateEntryTypes([{ id: 'Invalid ID!', label: '错', fields: [{ key: 'a', label: 'A', kind: 'text' }] }]),
      /ID 无效/
    )
    assert.throws(
      () => validateEntryTypes([meetingType, meetingType]),
      /ID 重复/
    )
    assert.throws(
      () => validateEntryTypes([{ id: 'book', label: '读书', fields: [] }]),
      /1 到 8 个字段/
    )
    assert.throws(
      () =>
        validateEntryTypes([
          {
            id: 'book',
            label: '读书',
            fields: [
              { key: 'notes', label: '笔记', kind: 'text' },
              { key: 'notes', label: '重复', kind: 'list' }
            ]
          }
        ]),
      /字段 key 重复/
    )
    assert.throws(
      () =>
        validateEntryTypes([
          {
            id: 'book',
            label: '读书',
            fields: [{ key: 'notes', label: '笔记', kind: 'bad-kind' }]
          }
        ]),
      /字段「notes」类型无效/
    )

    const configPath = join(dir, 'kb-config.json')
    const defaultRoot = join(dir, 'kb')
    const store = new KbConfigStore({ configPath, defaultRootDir: defaultRoot })
    await store.init()
    assert.equal(store.getConfig().entryTypes.length, 5)
    assert.ok(store.getConfig().entryTypes.every((t) => t.builtin === true))

    const updated = await store.updateConfig({
      entryTypes: [...store.getConfig().entryTypes, meetingType]
    })
    assert.equal(updated.entryTypes.length, 6)
    assert.equal(updated.entryTypes[5].id, 'meeting')

    // Reload from disk preserves custom types
    const reloaded = new KbConfigStore({ configPath, defaultRootDir: defaultRoot })
    await reloaded.init()
    assert.equal(reloaded.getConfig().entryTypes.length, 6)
    assert.equal(reloaded.getConfig().entryTypes.find((t) => t.id === 'meeting')?.label, '会议纪要')

    // Export + merge/overwrite backup import
    const exported = reloaded.exportForBackup()
    assert.equal(exported.entryTypes?.length, 6)

    const bookType = {
      id: 'book_note',
      label: '读书笔记',
      fields: [{ key: 'takeaways', label: '核心收获', kind: 'list' }]
    }
    const merged = await reloaded.importFromBackup({ entryTypes: [bookType] }, 'merge')
    assert.ok(merged.entryTypes.some((t) => t.id === 'meeting'))
    assert.ok(merged.entryTypes.some((t) => t.id === 'book_note'))
    assert.ok(merged.entryTypes.some((t) => t.id === 'knowledge'))

    // Overwrite mode replaces with incoming while ensuring fallback `knowledge` still exists
    const overwritten = await reloaded.importFromBackup({ entryTypes: [bookType] }, 'overwrite')
    assert.deepEqual(
      overwritten.entryTypes.map((t) => t.id),
      ['book_note', 'knowledge']
    )

    // Control characters / newlines rejected in validateEntryTypes & backup import
    assert.throws(
      () => validateEntryTypes([{ id: 'bad1', label: '非法\n标题', fields: [{ key: 'a', label: 'A', kind: 'text' }] }]),
      /名称无效/
    )
    assert.throws(
      () =>
        validateEntryTypes([
          { id: 'bad2', label: '正常', description: '含换行\r\n注入', fields: [{ key: 'a', label: 'A', kind: 'text' }] }
        ]),
      /描述格式无效/
    )
    assert.throws(
      () =>
        validateEntryTypes([
          { id: 'bad3', label: '正常', fields: [{ key: 'a', label: '小节\n## 注入', kind: 'text' }] }
        ]),
      /字段「a」名称无效/
    )
    const backupWithControlChars = await reloaded.importFromBackup(
      {
        entryTypes: [
          { id: 'evil_label', label: '坏\n名', fields: [{ key: 'a', label: 'A', kind: 'text' }] },
          { id: 'evil_desc', label: '好名', description: '坏\t描述', fields: [{ key: 'a', label: 'A', kind: 'text' }] },
          { id: 'evil_field', label: '好名', fields: [{ key: 'a', label: '坏\u0000小节', kind: 'text' }] },
          { id: 'clean_type', label: '干净类型', fields: [{ key: 'summary', label: '要点', kind: 'text' }] }
        ]
      },
      'merge'
    )
    assert.equal(backupWithControlChars.entryTypes.some((t) => t.id.startsWith('evil_')), false)
    assert.equal(backupWithControlChars.entryTypes.some((t) => t.id === 'clean_type'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbConfigStore.addEntryTypeIfRoom serializes concurrent additions and caps gracefully at 30 types', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-addtype-'))
  try {
    const configPath = join(dir, 'kb-config.json')
    const store = new KbConfigStore({ configPath, defaultRootDir: join(dir, 'kb') })
    await store.init()

    // Reject control chars even through addEntryTypeIfRoom
    await assert.rejects(
      () =>
        store.addEntryTypeIfRoom({
          id: 'bad_ctrl',
          label: '坏\n名',
          fields: [{ key: 'a', label: 'A', kind: 'text' }]
        }),
      /名称无效/
    )

    // Concurrent additions of distinct and duplicate types must not lose updates
    const [r1, r2, r3] = await Promise.all([
      store.addEntryTypeIfRoom({ id: 'type_a', label: '类型A', fields: [{ key: 'a', label: 'A', kind: 'text' }] }),
      store.addEntryTypeIfRoom({ id: 'type_b', label: '类型B', fields: [{ key: 'b', label: 'B', kind: 'list' }] }),
      store.addEntryTypeIfRoom({ id: 'type_a', label: '类型A重复', fields: [{ key: 'a', label: 'A', kind: 'text' }] })
    ])
    assert.equal(r1.added, true)
    assert.equal(r2.added, true)
    assert.equal(r3.added, false)
    assert.equal(store.getConfig().entryTypes.some((t) => t.id === 'type_a'), true)
    assert.equal(store.getConfig().entryTypes.some((t) => t.id === 'type_b'), true)

    // Fill up to 30 types and verify 31st returns { added: false } without throwing
    let count = store.getConfig().entryTypes.length
    let seq = 1
    while (count < 30) {
      const res = await store.addEntryTypeIfRoom({
        id: `cap_${seq++}`,
        label: `容量${seq}`,
        fields: [{ key: 'content', label: '内容', kind: 'text' }]
      })
      assert.equal(res.added, true)
      count = res.entryTypes.length
    }
    assert.equal(store.getConfig().entryTypes.length, 30)

    const overflow = await store.addEntryTypeIfRoom({
      id: 'cap_overflow',
      label: '超出上限',
      fields: [{ key: 'content', label: '内容', kind: 'text' }]
    })
    assert.equal(overflow.added, false)
    assert.equal(overflow.entryTypes.length, 30)
    assert.equal(overflow.entryTypes.some((t) => t.id === 'cap_overflow'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbConfigStore salvages valid fields when one space is corrupt and preserves rootDir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-cfg-corrupt-'))
  try {
    const configPath = join(dir, 'kb-config.json')
    const savedRoot = join(dir, 'saved-kb')
    writeFileSync(
      configPath,
      JSON.stringify({
        rootDir: savedRoot,
        spaces: [{ name: '开发', defaultPrivacy: 'normal' }, { name: 'bad/name', defaultPrivacy: 'normal' }],
        entryTypes: [{ id: 'knowledge', label: '知识笔记', fields: [{ key: 'keyPoints', label: '要点', kind: 'list' }] }],
        aiEnabled: false
      }),
      'utf8'
    )
    const store = new KbConfigStore({ configPath, defaultRootDir: join(dir, 'default') })
    await store.init()
    assert.equal(store.getConfig().rootDir, savedRoot)
    assert.equal(store.getConfig().spaces.some((s) => s.name === '开发'), true)
    assert.equal(store.getConfig().spaces.some((s) => s.name === 'bad/name'), false)
    const backups = readdirSync(dir).filter((name) => name.startsWith('kb-config.json.corrupt.'))
    assert.equal(backups.length, 1)
    await store.updateConfig({ aiEnabled: true })
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'))
    assert.equal(persisted.rootDir, savedRoot)
    assert.equal(persisted.aiEnabled, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
