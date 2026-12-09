import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeParsedFrontMatter,
  serializeEntryMarkdown,
  parseEntryMarkdown
} from '../src/main/kb/entry-writer.ts'

function baseFm(source) {
  return {
    title: '支付网关接入指南',
    space: '工作',
    category: 'Confluence/PAY',
    type: 'reference',
    tags: ['支付'],
    privacy: 'private',
    status: 'active',
    supersedes: [],
    supersededBy: null,
    related: [],
    source,
    capturedAt: '2026-12-09T10:00:00.000+08:00',
    updatedAt: '2026-12-09T10:00:00.000+08:00',
    ai: { status: 'skipped' },
    contentHash: 'abc123'
  }
}

test('remote source meta round-trips through serialize/parse', () => {
  const fm = baseFm({
    type: 'confluence',
    name: '支付网关接入指南',
    path: 'http://confluence.internal/pages/viewpage.action?pageId=123456',
    sha256: '9f2c8e',
    remote: {
      connectorId: 'conn-1',
      provider: 'confluence',
      externalId: '123456',
      externalKey: 'PAY',
      version: '17',
      updatedAt: '2026-12-01T02:00:00.000Z',
      url: 'http://confluence.internal/pages/viewpage.action?pageId=123456',
      rawSha256: 'a1b2c3'
    }
  })
  const md = serializeEntryMarkdown(fm, '# 正文\n## 原文\n内容')
  const { frontMatter } = parseEntryMarkdown(md)
  const normalized = normalizeParsedFrontMatter(frontMatter)
  assert.equal(normalized.source.type, 'confluence')
  assert.equal(normalized.source.remote.connectorId, 'conn-1')
  assert.equal(normalized.source.remote.provider, 'confluence')
  assert.equal(normalized.source.remote.externalId, '123456')
  assert.equal(normalized.source.remote.externalKey, 'PAY')
  assert.equal(normalized.source.remote.version, '17')
  assert.equal(normalized.source.remote.rawSha256, 'a1b2c3')
})

test('jira remote source type is preserved and junk remote fields are dropped', () => {
  const fm = normalizeParsedFrontMatter({
    title: 'PAY-123',
    space: '工作',
    category: '',
    type: 'reference',
    tags: [],
    privacy: 'private',
    status: 'active',
    source: {
      type: 'jira',
      sha256: 'x',
      remote: {
        connectorId: 'conn-2',
        provider: 'jira',
        externalId: '10001',
        externalKey: 'PAY-123',
        version: 42,
        bogusField: 'drop me'
      }
    },
    capturedAt: '2026-12-09T10:00:00.000+08:00',
    updatedAt: '2026-12-09T10:00:00.000+08:00',
    ai: { status: 'skipped' },
    contentHash: ''
  })
  assert.equal(fm.source.type, 'jira')
  assert.equal(fm.source.remote.externalId, '10001')
  assert.equal(fm.source.remote.version, undefined)
  assert.equal('bogusField' in fm.source.remote, false)
})

test('legacy entries without remote stay compatible', () => {
  const fm = normalizeParsedFrontMatter({
    title: '本地文件',
    space: '开发',
    category: '',
    type: 'knowledge',
    tags: [],
    privacy: 'normal',
    status: 'active',
    source: { type: 'file', path: 'D:\\docs\\a.pdf', sha256: 'y' },
    capturedAt: '2026-12-09T10:00:00.000+08:00',
    updatedAt: '2026-12-09T10:00:00.000+08:00',
    ai: { status: 'done' },
    contentHash: ''
  })
  assert.equal(fm.source.type, 'file')
  assert.equal(fm.source.remote, undefined)
})
