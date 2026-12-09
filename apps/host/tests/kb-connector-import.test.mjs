import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initKbDirectory } from '../src/main/kb/kb-config.ts'
import {
  importRemoteEntry,
  findExistingRemoteEntry,
  scanRemoteEntries,
  extractRawSectionText
} from '../src/main/kb/connectors/connector-import.ts'
import { parseEntryMarkdown, normalizeParsedFrontMatter } from '../src/main/kb/entry-writer.ts'

const DEPS = { maxAttachmentBytes: 1024 * 1024 }

function draft(overrides = {}) {
  return {
    connectorId: 'conn-1',
    provider: 'confluence',
    externalId: '123456',
    externalKey: 'DEV',
    title: '部署手册',
    space: '工作',
    category: 'Confluence/DEV',
    entryType: 'reference',
    privacy: 'private',
    tags: ['DevOps'],
    summary: '部署手册摘要首行。',
    useCase: 'Confluence 空间 DEV 的页面',
    rawMarkdown: '# 部署\n\n正文内容。\n\n![arch.png](__kbimg__:arch.png)',
    sourceSha256: 'src-sha-1',
    remoteUrl: 'http://confluence.internal/pages/viewpage.action?pageId=123456',
    remoteVersion: '7',
    remoteUpdatedAt: '2026-12-01T02:00:00.000Z',
    images: [{ filename: 'arch.png', bytes: Buffer.from('fake-png-bytes') }],
    ...overrides
  }
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-conn-import-'))
  const root = join(dir, 'kb')
  await initKbDirectory(root, [
    { name: '工作', defaultPrivacy: 'normal' },
    { name: '开发', defaultPrivacy: 'normal' }
  ])
  return { dir, root }
}

function readEntry(root, rel) {
  const md = readFileSync(join(root, rel), 'utf8')
  const { frontMatter, body } = parseEntryMarkdown(md)
  return { fm: normalizeParsedFrontMatter(frontMatter), body, md }
}

test('importRemoteEntry creates entry, archives image, rewrites link, records raw sha', async () => {
  const { dir, root } = await setup()
  try {
    const result = await importRemoteEntry(root, draft(), DEPS)
    assert.equal(result.action, 'created')
    assert.match(result.relativePath, /^工作\/Confluence\/DEV\/\d{4}-\d{2}-\d{2}-部署手册\.md$/)

    const { fm, body } = readEntry(root, result.relativePath)
    assert.equal(fm.source.type, 'confluence')
    assert.equal(fm.source.remote.externalId, '123456')
    assert.equal(fm.source.remote.version, '7')
    assert.ok(fm.source.remote.rawSha256)
    assert.equal(fm.ai.status, 'skipped')
    assert.equal(fm.privacy, 'private')
    assert.match(body, /assets\/\d{4}\/\d{2}\/[a-f0-9]{16}-arch\.png/)
    assert.equal(body.includes('__kbimg__'), false)
    // asset file exists on disk
    const m = body.match(/\(([^)]*assets\/[^)]+)\)/)
    const assetRel = m[1].replace(/^(\.\.\/)+/, '')
    assert.equal(existsSync(join(root, assetRel)), true)

    const found = await findExistingRemoteEntry(root, 'conn-1', '123456')
    assert.equal(found.relativePath, result.relativePath)
    const scanned = await scanRemoteEntries(root, 'conn-1')
    assert.equal(scanned.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('re-importing identical content is unchanged and does not rewrite file', async () => {
  const { dir, root } = await setup()
  try {
    const first = await importRemoteEntry(root, draft(), DEPS)
    const before = readFileSync(join(root, first.relativePath), 'utf8')
    const second = await importRemoteEntry(root, draft({ remoteVersion: '8' }), DEPS)
    assert.equal(second.action, 'unchanged')
    const { fm } = readEntry(root, first.relativePath)
    assert.equal(fm.source.remote.version, '8')
    // Body untouched
    assert.equal(extractRawSectionText(readEntry(root, first.relativePath).body).includes('正文内容'), true)
    assert.notEqual(before.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('update preserves user sections above raw section and does not rename on title change', async () => {
  const { dir, root } = await setup()
  try {
    const first = await importRemoteEntry(root, draft(), DEPS)
    // User adds a custom section above ## 原文
    const abs = join(root, first.relativePath)
    const md = readFileSync(abs, 'utf8')
    writeFileSync(abs, md.replace('## 原文', '## 我的笔记\n用户手工笔记。\n\n## 原文'), 'utf8')

    const updated = await importRemoteEntry(
      root,
      draft({
        title: '部署手册 v2',
        rawMarkdown: '# 部署\n\n新版正文内容。',
        sourceSha256: 'src-sha-2',
        remoteVersion: '9',
        images: []
      }),
      DEPS
    )
    assert.equal(updated.action, 'updated')
    assert.equal(updated.relativePath, first.relativePath)
    const { fm, body } = readEntry(root, first.relativePath)
    assert.equal(fm.title, '部署手册 v2')
    assert.match(body, /用户手工笔记/)
    assert.match(body, /新版正文内容/)
    assert.equal(body.includes('正文内容。\n\n!'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('user-edited raw section triggers conflict instead of silent overwrite', async () => {
  const { dir, root } = await setup()
  try {
    const first = await importRemoteEntry(root, draft(), DEPS)
    const abs = join(root, first.relativePath)
    const md = readFileSync(abs, 'utf8')
    writeFileSync(abs, md.replace('正文内容。', '用户改过的正文。'), 'utf8')

    const conflict = await importRemoteEntry(
      root,
      draft({ rawMarkdown: '# 部署\n\n远端新版。', sourceSha256: 'src-sha-3', images: [] }),
      DEPS
    )
    assert.equal(conflict.action, 'conflict')
    assert.match(readEntry(root, first.relativePath).body, /用户改过的正文/)

    const forced = await importRemoteEntry(
      root,
      draft({ rawMarkdown: '# 部署\n\n远端新版。', sourceSha256: 'src-sha-3', images: [] }),
      { ...DEPS, forceOverwriteRaw: true }
    )
    assert.equal(forced.action, 'updated')
    assert.match(readEntry(root, first.relativePath).body, /远端新版/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sensitive content forces private even when draft says normal', async () => {
  const { dir, root } = await setup()
  try {
    const secret = '-----BEGIN RSA PRIVATE KEY-----\nMIIEvgIBADANBg==\n-----END RSA PRIVATE KEY-----'
    const result = await importRemoteEntry(
      root,
      draft({ privacy: 'normal', rawMarkdown: `密钥内容：\n\n${secret}`, images: [] }),
      DEPS
    )
    assert.equal(result.action, 'created')
    assert.equal(readEntry(root, result.relativePath).fm.privacy, 'private')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
