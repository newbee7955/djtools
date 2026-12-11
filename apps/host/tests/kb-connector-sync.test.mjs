import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initKbDirectory } from '../src/main/kb/kb-config.ts'
import { KbConnectorStore } from '../src/main/kb/connectors/connector-store.ts'
import { KbConnectorHttpClient } from '../src/main/kb/connectors/connector-http.ts'
import { KbConnectorSyncService } from '../src/main/kb/connectors/connector-sync.ts'
import { scanRemoteEntries } from '../src/main/kb/connectors/connector-import.ts'
import { DEFAULT_KB_CONNECTOR_SYNC } from '../src/shared/kb.ts'

function jsonResponse(status, obj) {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj)
  return {
    status,
    headers: { get: () => null },
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer
  }
}

const remote = {
  include43: true,
  pages: {
    '42': {
      id: '42',
      title: '部署手册',
      version: 1,
      when: '2026-12-01T02:00:00.000Z',
      storage: '<p>正文一</p><p><ac:image><ri:attachment ri:filename="a.png" /></ac:image></p>'
    },
    '43': {
      id: '43',
      title: '发布流程',
      version: 1,
      when: '2026-12-01T03:00:00.000Z',
      storage: '<p>正文二</p>'
    }
  },
  subtreePages: {
    '100': { id: '100', title: '手册根页面', version: 1, when: '2026-12-01T02:00:00.000Z', storage: '<p>根页面正文</p>' },
    '101': { id: '101', title: '子页面', version: 1, when: '2026-12-01T03:00:00.000Z', storage: '<p>子页面</p>' },
    '102': { id: '102', title: '孙页面', version: 1, when: '2026-12-01T04:00:00.000Z', storage: '<p>孙页面</p>' }
  },
  subtreeChildren: { '100': ['101'], '101': ['102'], '102': [] }
}

function pageSummary(p) {
  return {
    id: p.id,
    title: p.title,
    space: { key: 'DEV', name: '研发空间' },
    version: { number: p.version },
    history: { lastUpdated: { when: p.when } },
    ancestors: [{ title: '总览' }]
  }
}

async function fakeFetch(url) {
  const u = new URL(String(url))
  const path = u.pathname
  if (path.endsWith('/rest/api/space')) return jsonResponse(200, { results: [{ key: 'DEV', name: '研发空间' }] })
  if (path.endsWith('/rest/api/content/search') || path.endsWith('/rest/api/content')) {
    const pages = Object.values(remote.pages).filter((p) => p.id !== '43' || remote.include43)
    return jsonResponse(200, { results: pages.map(pageSummary), size: pages.length })
  }
  if (path.includes('/child/attachment')) {
    return jsonResponse(200, { results: [{ _links: { download: '/download/attachments/42/a.png' } }] })
  }
  if (path.startsWith('/download/attachments/')) return jsonResponse(200, 'fake-png-bytes')
  const childMatch = path.match(/\/rest\/api\/content\/(\d+)\/child\/page$/)
  if (childMatch) {
    const kids = (remote.subtreeChildren[childMatch[1]] ?? [])
      .map((id) => remote.subtreePages[id])
      .filter(Boolean)
    return jsonResponse(200, { results: kids.map(pageSummary), size: kids.length })
  }
  const detail = path.match(/\/rest\/api\/content\/(\d+)$/)
  if (detail) {
    const page = remote.pages[detail[1]] ?? remote.subtreePages[detail[1]]
    if (!page || (page.id === '43' && !remote.include43)) return jsonResponse(404, 'gone')
    return jsonResponse(200, {
      ...pageSummary(page),
      body: { storage: { value: page.storage } }
    })
  }
  if (path.endsWith('/rest/api/2/project')) return jsonResponse(200, [{ key: 'PAY', name: '支付平台' }])
  if (path.endsWith('/rest/api/2/search')) {
    return jsonResponse(200, {
      total: 1,
      issues: [
        {
          id: '10001',
          key: 'PAY-123',
          fields: {
            summary: '登录偶发 500',
            issuetype: { name: 'Bug' },
            status: { name: '处理中' },
            priority: { name: 'High' },
            assignee: { displayName: '张三' },
            reporter: { displayName: '李四' },
            labels: ['auth'],
            created: '2026-11-30T10:00:00.000+08:00',
            updated: '2026-12-01T10:00:00.000+08:00',
            description: 'h2. 描述\n登录失败。',
            project: { key: 'PAY' },
            attachment: []
          }
        }
      ]
    })
  }
  if (path.includes('/comment')) {
    return jsonResponse(200, {
      startAt: 0,
      maxResults: 50,
      total: 1,
      comments: [{ id: 'c1', author: { displayName: '张三' }, created: '2026-12-01T11:00:00.000+08:00', body: '已定位原因' }]
    })
  }
  if (path.includes('/rest/api/2/issue/')) {
    return jsonResponse(200, { id: '10001', key: 'PAY-123', fields: { summary: '登录偶发 500' } })
  }
  return jsonResponse(404, 'not found: ' + path)
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-conn-sync-'))
  const root = join(dir, 'kb')
  await initKbDirectory(root, [{ name: '工作', defaultPrivacy: 'normal' }])
  const store = new KbConnectorStore({
    configPath: join(dir, 'kb-connectors.json'),
    encrypt: (p) => Buffer.from(p, 'utf8').toString('base64url'),
    decrypt: (c) => Buffer.from(c, 'base64url').toString('utf8')
  })
  await store.init()
  const confView = await store.save({
    provider: 'confluence',
    label: '研发文档',
    baseUrl: 'http://confluence.internal',
    auth: { mode: 'pat', secret: 'tok' },
    scope: { spaceKeys: ['DEV'] },
    target: { space: '工作', entryType: 'reference', privacy: 'private' },
    sync: { ...DEFAULT_KB_CONNECTOR_SYNC }
  })
  const jiraView = await store.save({
    provider: 'jira',
    label: '支付项目',
    baseUrl: 'http://jira.internal',
    auth: { mode: 'pat', secret: 'tok' },
    scope: { projectKeys: ['PAY'] },
    target: { space: '工作', entryType: 'problem', privacy: 'private' },
    sync: { ...DEFAULT_KB_CONNECTOR_SYNC }
  })
  const subtreeView = await store.save({
    provider: 'confluence',
    label: '手册子树',
    baseUrl: 'http://confluence.internal',
    auth: { mode: 'pat', secret: 'tok' },
    scope: { pageIds: ['100'] },
    target: { space: '工作', entryType: 'reference', privacy: 'private' },
    sync: { ...DEFAULT_KB_CONNECTOR_SYNC }
  })
  const updatedPaths = []
  const svc = new KbConnectorSyncService({
    store,
    rootDirProvider: () => root,
    maxAttachmentBytes: 1024 * 1024,
    onEntryUpdated: (rel) => updatedPaths.push(rel),
    httpFactory: (cfg) =>
      new KbConnectorHttpClient({
        baseUrl: cfg.baseUrl,
        provider: cfg.provider,
        authHeader: 'Bearer tok',
        fetchImpl: fakeFetch,
        requestIntervalMs: 0,
        sleep: async () => {}
      })
  })
  await svc.init()
  return { dir, root, store, svc, confId: confView.id, jiraId: jiraView.id, subtreeId: subtreeView.id, updatedPaths }
}

test('confluence sync: first full import, incremental update, conflict guard, reconcile missing', async () => {
  const { dir, root, svc, confId } = await setup()
  try {
    // 1) First full sync creates both pages (with image archived for page 42)
    const s1 = await svc.syncConnector(confId)
    assert.equal(s1.created, 2, JSON.stringify(s1))
    assert.equal(s1.failed, 0)
    let entries = await scanRemoteEntries(root, confId)
    assert.equal(entries.length, 2)
    const e42 = entries.find((e) => e.frontMatter.source.remote.externalId === '42')
    assert.match(e42.body, /assets\//)
    const e43Path = entries.find((e) => e.frontMatter.source.remote.externalId === '43').relativePath

    // 2) Remote page 43 changes -> incremental sync updates only it
    remote.pages['43'].version = 2
    remote.pages['43'].storage = '<p>正文二改</p>'
    remote.pages['43'].when = '2026-12-02T03:00:00.000Z'
    const s2 = await svc.syncConnector(confId)
    assert.equal(s2.updated, 1, JSON.stringify(s2))
    assert.equal(s2.unchanged, 1)
    assert.match(readFileSync(join(root, e43Path), 'utf8'), /正文二改/)

    // 3) User edits raw section locally; remote bumps again -> conflict, no overwrite
    writeFileSync(join(root, e43Path), readFileSync(join(root, e43Path), 'utf8').replace('正文二改', '本地手改'), 'utf8')
    remote.pages['43'].version = 3
    remote.pages['43'].storage = '<p>正文二再改</p>'
    const s3 = await svc.syncConnector(confId)
    assert.ok(s3.failed >= 1, JSON.stringify(s3))
    assert.match(readFileSync(join(root, e43Path), 'utf8'), /本地手改/)

    // 4) Remote deletes page 43 -> reconcile marks missing but keeps the local file
    remote.include43 = false
    const rec = await svc.reconcile(confId)
    assert.equal(rec.missing, 1, JSON.stringify(rec))
    assert.equal(existsSync(join(root, e43Path)), true)
    entries = await scanRemoteEntries(root, confId)
    const e43 = entries.find((e) => e.frontMatter.source.remote.externalId === '43')
    assert.ok(e43.frontMatter.source.remote.deletedAt)
  } finally {
    remote.include43 = true
    remote.pages['43'] = { id: '43', title: '发布流程', version: 1, when: '2026-12-01T03:00:00.000Z', storage: '<p>正文二</p>' }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('jira sync imports issue with comments and second sync is unchanged', async () => {
  const { dir, root, svc, jiraId } = await setup()
  try {
    const s1 = await svc.syncConnector(jiraId)
    assert.equal(s1.created, 1, JSON.stringify(s1))
    const entries = await scanRemoteEntries(root, jiraId)
    assert.equal(entries.length, 1)
    const entry = entries[0]
    assert.equal(entry.frontMatter.source.remote.externalId, '10001')
    assert.equal(entry.frontMatter.source.remote.externalKey, 'PAY-123')
    assert.match(entry.body, /已定位原因/)
    assert.match(entry.body, /登录失败/)

    const s2 = await svc.syncConnector(jiraId)
    assert.equal(s2.unchanged, 1, JSON.stringify(s2))
    assert.equal(s2.created, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('confluence page-subtree scope syncs only the root page and descendants', async () => {
  const { dir, root, svc, subtreeId } = await setup()
  try {
    const s1 = await svc.syncConnector(subtreeId)
    assert.equal(s1.created, 3, JSON.stringify(s1))
    assert.equal(s1.failed, 0)
    const entries = await scanRemoteEntries(root, subtreeId)
    assert.deepEqual(
      entries.map((e) => e.frontMatter.source.remote.externalId).sort(),
      ['100', '101', '102']
    )

    remote.subtreePages['101'].version = 2
    remote.subtreePages['101'].storage = '<p>子页面改</p>'
    remote.subtreePages['101'].when = '2026-12-02T03:00:00.000Z'
    const s2 = await svc.syncConnector(subtreeId)
    assert.equal(s2.updated, 1, JSON.stringify(s2))
    assert.equal(s2.unchanged, 2)
    assert.equal(s2.created, 0)
    const child = (await scanRemoteEntries(root, subtreeId)).find(
      (e) => e.frontMatter.source.remote.externalId === '101'
    )
    assert.match(child.body, /子页面改/)
  } finally {
    remote.subtreePages['101'] = { id: '101', title: '子页面', version: 1, when: '2026-12-01T03:00:00.000Z', storage: '<p>子页面</p>' }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildSyncPlan recognizes legacy connector entries without source.remote and updates in place', async () => {
  const { dir, root, svc, confId, subtreeId } = await setup()
  const legacyRel = '工作/Confluence/DEV/2026-12-01-部署手册.md'
  try {
    mkdirSync(join(root, '工作/Confluence/DEV'), { recursive: true })
    writeFileSync(
      join(root, legacyRel),
      `---
title: 部署手册
space: 工作
category: Confluence/DEV
type: reference
tags: []
privacy: private
status: active
supersedes: []
supersededBy: null
related: []
source:
  type: confluence
  name: 部署手册
  path: http://confluence.internal/pages/viewpage.action?pageId=42
  sha256: legacy-source-sha
  size: 128
capturedAt: '2026-12-01T02:00:00.000Z'
updatedAt: '2026-12-01T02:00:00.000Z'
ai:
  status: skipped
contentHash: legacy-content-hash
---

## 原文
> 空间：研发空间 · 版本 1

正文一旧版
`,
      'utf8'
    )

    // Legacy entry has no source.remote: plan must still match it by page URL and version.
    const plan = await svc.buildSyncPlan(confId)
    const item42 = plan.items.find((i) => i.externalId === '42')
    assert.equal(item42?.action, 'unchanged', JSON.stringify(item42))
    assert.equal(item42?.existingPath, legacyRel)

    // Another connector on the same host must not treat page 42 as its own missing entry.
    const subtreePlan = await svc.buildSyncPlan(subtreeId)
    assert.equal(subtreePlan.items.some((i) => i.externalId === '42'), false)

    // Remote update pulls the legacy entry in place (no duplicate) and backfills source.remote.
    remote.pages['42'].version = 2
    remote.pages['42'].storage = '<p>正文一更新</p>'
    remote.pages['42'].when = '2026-12-04T02:00:00.000Z'
    const plan2 = await svc.buildSyncPlan(confId)
    assert.equal(plan2.items.find((i) => i.externalId === '42')?.action, 'update')
    const exec = await svc.syncConnector(confId, {
      full: true,
      onlyExternalIds: ['42'],
      markMissingExternalIds: []
    })
    assert.equal(exec.updated, 1, JSON.stringify(exec))
    const entries = await scanRemoteEntries(root, confId)
    const matched = entries.filter((e) => e.frontMatter.source.remote.externalId === '42')
    assert.equal(matched.length, 1)
    assert.equal(matched[0].relativePath, legacyRel)
    assert.equal(matched[0].frontMatter.source.remote.version, '2')
    assert.match(readFileSync(join(root, legacyRel), 'utf8'), /正文一更新/)
  } finally {
    remote.pages['42'] = { id: '42', title: '部署手册', version: 1, when: '2026-12-01T02:00:00.000Z', storage: '<p>正文一</p><p><ac:image><ri:attachment ri:filename="a.png" /></ac:image></p>' }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildSyncPlan classifies create/update/unchanged/missing and filtered execution honors selection', async () => {
  const { dir, root, svc, confId } = await setup()
  try {
    await svc.syncConnector(confId)

    remote.pages['43'].version = 5
    remote.pages['43'].storage = '<p>正文二改版</p>'
    remote.pages['43'].when = '2026-12-03T03:00:00.000Z'
    const plan = await svc.buildSyncPlan(confId)
    const byId = Object.fromEntries(plan.items.map((i) => [i.externalId, i.action]))
    assert.equal(byId['42'], 'unchanged')
    assert.equal(byId['43'], 'update')

    const exec = await svc.syncConnector(confId, {
      full: true,
      onlyExternalIds: ['43'],
      markMissingExternalIds: []
    })
    assert.equal(exec.updated, 1, JSON.stringify(exec))
    assert.equal(exec.unchanged, 0)
    const entriesAfterExec = await scanRemoteEntries(root, confId)
    const e43 = entriesAfterExec.find((e) => e.frontMatter.source.remote.externalId === '43')
    assert.match(e43.body, /正文二改版/)

    remote.include43 = false
    const plan2 = await svc.buildSyncPlan(confId)
    const missingItem = plan2.items.find((i) => i.externalId === '43')
    assert.equal(missingItem?.action, 'missing')
    const exec2 = await svc.syncConnector(confId, {
      full: true,
      onlyExternalIds: [],
      markMissingExternalIds: ['43']
    })
    assert.equal(exec2.missing, 1, JSON.stringify(exec2))
    const entriesFinal = await scanRemoteEntries(root, confId)
    const e43Final = entriesFinal.find((e) => e.frontMatter.source.remote.externalId === '43')
    assert.ok(e43Final.frontMatter.source.remote.deletedAt)
  } finally {
    remote.include43 = true
    remote.pages['43'] = { id: '43', title: '发布流程', version: 1, when: '2026-12-01T03:00:00.000Z', storage: '<p>正文二</p>' }
    rmSync(dir, { recursive: true, force: true })
  }
})
