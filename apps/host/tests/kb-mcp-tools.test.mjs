import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolRegistry } from '../src/main/mcp/tool-registry.ts'
import { createHostTools } from '../src/main/mcp/host-tools.ts'
import { approvalSummary } from '../src/main/mcp/approval-summary.ts'
import { ImageArtifacts } from '../src/main/mcp/image-artifacts.ts'
import {
  executeKbMcpIngestText,
  executeKbMcpRead,
  executeKbMcpSearch
} from '../src/main/kb/mcp-tools.ts'
import { writeKbEntryAtomic, parseEntryMarkdown } from '../src/main/kb/entry-writer.ts'
import { KbConfigStore, initKbDirectory } from '../src/main/kb/kb-config.ts'
import { KbJobManager } from '../src/main/kb/jobs.ts'
import { KbIngestPipeline } from '../src/main/kb/kb-ingest-pipeline.ts'

function makeHostAdapters(kb) {
  return {
    artifacts: new ImageArtifacts(),
    ocr: { recognize: async () => '' },
    workspace: () => ({ list: async () => [], read: async () => '', create: async () => {} }),
    capture: async () => ({ success: false, canceled: true }),
    pickImage: async () => null,
    kb
  }
}

async function createTempKb() {
  const dir = await mkdtemp(join(tmpdir(), 'dj-kb-mcp-'))
  const rootDir = join(dir, 'kb')
  await initKbDirectory(rootDir, [
    { name: '开发', defaultPrivacy: 'normal' },
    { name: '工作', defaultPrivacy: 'normal' },
    { name: '生活', defaultPrivacy: 'private' }
  ])
  return { dir, rootDir }
}

test('ToolRegistry registers kb_search, kb_read, kb_ingest_text under knowledge-base and enforces plugin toggle', async () => {
  let kbEnabled = true
  const registry = new ToolRegistry({
    isPluginEnabled: (pluginId) => (pluginId === 'knowledge-base' ? kbEnabled : true),
    approve: async () => true
  })

  const tools = createHostTools(
    makeHostAdapters({
      getRootDir: () => tmpdir(),
      search: async () => ({ mode: 'fts-only', hits: [], tookMs: 1 }),
      ingestText: async () => ({ id: 'job-1', state: 'written' })
    })
  )
  for (const tool of tools) {
    registry.register(tool)
  }

  const kbTools = registry.listTools(true).filter((t) => t.pluginId === 'knowledge-base')
  assert.deepEqual(
    kbTools.map((t) => ({ name: t.name, readOnly: t.readOnly, requiresApproval: t.requiresApproval })),
    [
      { name: 'kb_search', readOnly: true, requiresApproval: false },
      { name: 'kb_read', readOnly: true, requiresApproval: false },
      { name: 'kb_ingest_text', readOnly: false, requiresApproval: true }
    ]
  )

  // All schemas forbid additionalProperties
  for (const t of kbTools) {
    assert.equal(t.inputSchema.additionalProperties, false)
  }

  // Disabling knowledge-base plugin hides and blocks all 3 tools
  kbEnabled = false
  assert.equal(
    registry.listTools(false).some((t) => t.pluginId === 'knowledge-base'),
    false
  )
  for (const [name, args] of [
    ['kb_search', { query: 'node' }],
    ['kb_read', { path: '开发/a.md' }],
    ['kb_ingest_text', { text: 'hello' }]
  ]) {
    await assert.rejects(
      registry.execute(name, args, { source: 'mcp', clientId: 'external' }),
      /Plugin is disabled/
    )
  }
})

test('kb_search forces excludePrivate, filters stale disk-private hits, returns Spec Section 10 shape, and needs no approval', async () => {
  const { dir, rootDir } = await createTempKb()
  try {
    const publicEntry = await writeKbEntryAtomic(rootDir, {
      title: 'Node 内存排查',
      space: '开发',
      category: '后端/Node',
      type: 'problem',
      tags: ['Node', '内存'],
      privacy: 'normal',
      source: { type: 'clipboard', sha256: 'a'.repeat(64) },
      maxAttachmentBytes: 20 * 1024 * 1024,
      rawContent: '使用 heapdump 排查内存泄漏',
      ai: { status: 'done', model: 'test-model' },
      capturedAt: '2026-12-07T08:00:00.000Z'
    })

    const stalePrivateEntry = await writeKbEntryAtomic(rootDir, {
      title: '私密密钥记录',
      space: '生活',
      category: '',
      type: 'knowledge',
      tags: ['私密'],
      privacy: 'private',
      source: { type: 'clipboard', sha256: 'b'.repeat(64) },
      maxAttachmentBytes: 20 * 1024 * 1024,
      rawContent: 'TOP_SECRET_VALUE',
      ai: { status: 'skipped' },
      capturedAt: '2026-12-07T08:05:00.000Z'
    })

    const receivedRequests = []
    let approveCalls = 0
    const registry = new ToolRegistry({
      approve: async () => {
        approveCalls += 1
        return true
      }
    })
    for (const tool of createHostTools(
      makeHostAdapters({
        getRootDir: () => rootDir,
        search: async (req) => {
          receivedRequests.push(req)
          return {
            mode: 'hybrid',
            tookMs: 5,
            hits: [
              {
                docId: 1,
                path: publicEntry.relativePath,
                title: 'Node 内存排查',
                space: '开发',
                category: '后端/Node',
                type: 'problem',
                tags: ['Node'],
                privacy: 'normal',
                status: 'active',
                supersededBy: stalePrivateEntry.relativePath,
                supersededByTitle: '私密密钥记录',
                sourceType: 'clipboard',
                capturedAt: '2026-12-07T08:00:00.000Z',
                updatedAt: '2026-12-07T08:00:00.000Z',
                score: 0.92,
                maxVectorScore: 0.88,
                ftsHit: true,
                snippets: [
                  {
                    chunkId: 11,
                    ord: 0,
                    heading: '原文',
                    text: '使用 heapdump 排查内存泄漏',
                    score: 0.92,
                    vectorScore: 0.88,
                    ftsRank: -1.2
                  }
                ]
              },
              // Simulate a stale index hit whose disk file was flipped to privacy: private
              {
                docId: 2,
                path: stalePrivateEntry.relativePath,
                title: '私密密钥记录',
                space: '生活',
                category: '',
                type: 'knowledge',
                tags: ['私密'],
                privacy: 'normal',
                status: 'active',
                supersededBy: null,
                sourceType: 'clipboard',
                capturedAt: '2026-12-07T08:05:00.000Z',
                updatedAt: '2026-12-07T08:05:00.000Z',
                score: 0.99,
                maxVectorScore: 0.95,
                ftsHit: true,
                snippets: [
                  {
                    chunkId: 22,
                    ord: 0,
                    heading: '原文',
                    text: 'TOP_SECRET_VALUE',
                    score: 0.99,
                    vectorScore: 0.95,
                    ftsRank: -2.0
                  }
                ]
              }
            ]
          }
        },
        ingestText: async () => ({ id: 'unused', state: 'written' })
      })
    )) {
      registry.register(tool)
    }

    const res = await registry.execute(
      'kb_search',
      { query: '内存泄漏', limit: 5, space: '开发', category: '后端' },
      { source: 'mcp', clientId: 'external' }
    )

    assert.equal(approveCalls, 0)
    assert.equal(receivedRequests.length, 1)
    assert.deepEqual(receivedRequests[0], {
      query: '内存泄漏',
      limit: 5,
      filters: {
        space: '开发',
        categoryPrefix: '后端',
        excludePrivate: true
      }
    })

    assert.deepEqual(res, {
      results: [
        {
          path: publicEntry.relativePath,
          title: 'Node 内存排查',
          space: '开发',
          category: '后端/Node',
          type: 'problem',
          status: 'active',
          snippets: [
            {
              heading: '原文',
              text: '使用 heapdump 排查内存泄漏',
              score: 0.92
            }
          ],
          score: 0.92
        }
      ]
    })
    assert.equal(JSON.stringify(res).includes('TOP_SECRET_VALUE'), false)
    assert.equal(JSON.stringify(res).includes('私密密钥记录'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('kb_read reads normal entry and strictly blocks private entries, internal dirs, traversal, absolute paths, non-.md, and symlinks', async () => {
  const { dir, rootDir } = await createTempKb()
  const outsideDir = await mkdtemp(join(tmpdir(), 'dj-kb-mcp-out-'))
  try {
    const publicEntry = await writeKbEntryAtomic(rootDir, {
      title: 'Docker 网络配置',
      space: '开发',
      category: '运维',
      type: 'knowledge',
      tags: ['Docker'],
      privacy: 'normal',
      source: { type: 'clipboard', sha256: 'c'.repeat(64) },
      maxAttachmentBytes: 20 * 1024 * 1024,
      summary: 'Docker bridge 与 host 网络对比',
      rawContent: 'docker network inspect bridge',
      ai: { status: 'done', model: 'test-model' },
      capturedAt: '2026-12-07T09:00:00.000Z'
    })

    const privateEntry = await writeKbEntryAtomic(rootDir, {
      title: '银行卡密码',
      space: '生活',
      category: '',
      type: 'reference',
      tags: [],
      privacy: 'private',
      source: { type: 'clipboard', sha256: 'd'.repeat(64) },
      maxAttachmentBytes: 20 * 1024 * 1024,
      rawContent: 'SECRET_PIN_9999',
      ai: { status: 'skipped' },
      capturedAt: '2026-12-07T09:05:00.000Z'
    })

    // Create files in forbidden places to ensure they cannot be read
    await writeFile(join(rootDir, '.kb', 'secret.md'), '# internal', 'utf8')
    await mkdir(join(rootDir, '.hidden'), { recursive: true })
    await writeFile(join(rootDir, '.hidden', 'note.md'), '# hidden', 'utf8')
    await writeFile(join(rootDir, 'assets', 'fake.md'), '# asset', 'utf8')
    await writeFile(join(rootDir, '开发', 'note.txt'), 'plain text', 'utf8')
    await writeFile(join(outsideDir, 'outside.md'), '# outside', 'utf8')

    const adapter = {
      getRootDir: () => rootDir,
      search: async () => ({ mode: 'fts-only', hits: [], tookMs: 0 }),
      ingestText: async () => ({ id: 'x', state: 'written' })
    }

    // 1. Valid normal entry succeeds
    const readRes = await executeKbMcpRead(adapter, { path: publicEntry.relativePath })
    assert.equal(readRes.path, publicEntry.relativePath)
    assert.equal(readRes.frontMatter.title, 'Docker 网络配置')
    assert.equal(readRes.frontMatter.privacy, 'normal')
    assert.match(readRes.content, /docker network inspect bridge/)

    // 1b. Normal entry linking to a private entry via supersededBy/related strips private links
    const { updateEntryFrontMatterAtomic } = await import('../src/main/kb/entry-writer.ts')
    await updateEntryFrontMatterAtomic(rootDir, publicEntry.relativePath, (fm) => ({
      frontMatter: {
        ...fm,
        status: 'superseded',
        supersededBy: privateEntry.relativePath,
        related: [privateEntry.relativePath, publicEntry.relativePath]
      }
    }))
    const sanitizedRead = await executeKbMcpRead(adapter, { path: publicEntry.relativePath })
    assert.equal(sanitizedRead.frontMatter.supersededBy, null)
    assert.deepEqual(sanitizedRead.frontMatter.related, [publicEntry.relativePath])

    // 2. Private entry throws generic error identical to missing file (no existence/content leak)
    let privateErr
    try {
      await executeKbMcpRead(adapter, { path: privateEntry.relativePath })
    } catch (err) {
      privateErr = err
    }
    let missingErr
    try {
      await executeKbMcpRead(adapter, { path: '开发/does-not-exist.md' })
    } catch (err) {
      missingErr = err
    }
    assert.ok(privateErr instanceof Error)
    assert.ok(missingErr instanceof Error)
    assert.equal(privateErr.message, 'Entry not found or not accessible')
    assert.equal(missingErr.message, 'Entry not found or not accessible')

    // 3. Reject forbidden paths
    const forbiddenPaths = [
      '.kb/kb.json',
      '.kb/secret.md',
      '.hidden/note.md',
      '开发/.secret/a.md',
      'assets/fake.md',
      'ASSETS/fake.md',
      '../outside.md',
      '开发/../../outside.md',
      '/开发/a.md',
      '\\开发\\a.md',
      'C:\\Windows\\win.ini',
      join(outsideDir, 'outside.md'),
      '开发/note.txt',
      '开发/note.md\u0000'
    ]
    for (const badPath of forbiddenPaths) {
      await assert.rejects(executeKbMcpRead(adapter, { path: badPath }), /Invalid|not accessible|工作区|路径/i, badPath)
    }

    // 4. Reject symlink escape (skip gracefully if Windows lacks unprivileged symlink privilege)
    try {
      const symPath = join(rootDir, '开发', 'linked.md')
      await symlink(join(outsideDir, 'outside.md'), symPath)
      await assert.rejects(executeKbMcpRead(adapter, { path: '开发/linked.md' }))
    } catch (err) {
      if (err?.code !== 'EPERM') throw err
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  }
})

test('kb_ingest_text requires external MCP approval, forwards title/space hints, and approvalSummary never leaks raw text', async () => {
  const secretBody = '这是很长的待收录正文内容 SECRET_BODY_TOKEN_XYZ'
  const summary = approvalSummary(
    'kb_ingest_text',
    { text: secretBody, title: 'Redis 缓存策略', space: '开发' },
    null
  )
  assert.match(summary, /Redis 缓存策略/)
  assert.match(summary, /开发/)
  assert.match(summary, new RegExp(`${Buffer.byteLength(secretBody, 'utf8')} 字节`))
  assert.match(summary, /确认卡片/)
  assert.equal(summary.includes('SECRET_BODY_TOKEN_XYZ'), false)

  // Denied external call must NOT invoke ingestText
  let ingestCalls = []
  let allowExternal = false
  const registry = new ToolRegistry({
    approve: async () => allowExternal
  })
  for (const tool of createHostTools(
    makeHostAdapters({
      getRootDir: () => tmpdir(),
      search: async () => ({ mode: 'fts-only', hits: [], tookMs: 0 }),
      ingestText: async (input) => {
        ingestCalls.push(input)
        return { id: 'job-mcp-42', state: 'written' }
      }
    })
  )) {
    registry.register(tool)
  }

  await assert.rejects(
    registry.execute(
      'kb_ingest_text',
      { text: 'hello world', title: '测试标题', space: '开发' },
      { source: 'mcp', clientId: 'external' }
    ),
    /Approval denied/
  )
  assert.equal(ingestCalls.length, 0)

  // Approved external call invokes adapter with sourceType='mcp', preferredTitle, preferredSpace and returns { jobId }
  allowExternal = true
  const res = await registry.execute(
    'kb_ingest_text',
    { text: 'hello world', title: '测试标题', space: '开发' },
    { source: 'mcp', clientId: 'external' }
  )
  assert.deepEqual(res, { jobId: 'job-mcp-42' })
  assert.deepEqual(ingestCalls, [
    {
      text: 'hello world',
      sourceType: 'mcp',
      sourceName: '测试标题',
      preferredTitle: '测试标题',
      preferredSpace: '开发'
    }
  ])
})

test('KbIngestPipeline honors preferredTitle and preferredSpace hints from kb_ingest_text safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dj-kb-mcp-pipe-'))
  try {
    const root = join(dir, 'kb')
    const cfg = new KbConfigStore({ configPath: join(dir, 'cfg.json'), defaultRootDir: root })
    await cfg.init()
    await cfg.updateConfig({
      aiEnabled: false,
      spaces: [
        { name: '开发', defaultPrivacy: 'normal' },
        { name: '工作', defaultPrivacy: 'normal' },
        { name: '生活', defaultPrivacy: 'private' }
      ]
    })
    await initKbDirectory(root, cfg.getConfig().spaces)

    const jobs = new KbJobManager(root, { trashItem: async () => {} })
    const cards = []
    const pipeline = new KbIngestPipeline({
      configStore: cfg,
      jobManager: jobs,
      ai: {
        chat: async () => {
          throw new Error('AI disabled')
        },
        hasVisionProvider: () => false,
        ensureCloudConsent: async () => false
      },
      confirmCard: async (payload) => {
        cards.push(payload)
        return { jobId: payload.jobId, action: 'save' }
      }
    })

    // Valid preferredTitle + preferredSpace (even when AI is disabled)
    const adapter = {
      getRootDir: () => root,
      search: async () => ({ mode: 'fts-only', hits: [], tookMs: 0 }),
      ingestText: (input) => pipeline.ingestText(input)
    }

    const r1 = await executeKbMcpIngestText(adapter, {
      text: 'MCP 传入的一段开发笔记',
      title: 'MCP 指定标题',
      space: '开发'
    })
    assert.ok(r1.jobId)
    assert.equal(cards[0].title, 'MCP 指定标题')
    assert.equal(cards[0].space, '开发')
    assert.equal(cards[0].sourceType, 'mcp')

    const job1 = await jobs.getJob(r1.jobId)
    assert.ok(job1?.writtenPath?.startsWith('开发/'))
    const parsed1 = parseEntryMarkdown(await (await import('node:fs/promises')).readFile(join(root, job1.writtenPath), 'utf8'))
    assert.equal(parsed1.frontMatter.title, 'MCP 指定标题')
    assert.equal(parsed1.frontMatter.space, '开发')
    assert.equal(parsed1.frontMatter.source.type, 'mcp')

    // Invalid preferredSpace ('收件箱' or unknown) falls back cleanly without breaking
    const r2 = await executeKbMcpIngestText(adapter, {
      text: 'MCP 传入无效空间测试',
      title: '无效空间回退',
      space: '不存在的空间'
    })
    assert.equal(cards[1].space, '收件箱')
    assert.equal(cards[1].title, '无效空间回退')
    assert.ok(r2.jobId)

    // When AI is enabled:
    // - preferredSpace pointing to a private-default space skips cloud AI and marks private
    // - preferredSpace differing from AI's space overrides space and clears AI's category
    await cfg.updateConfig({ aiEnabled: true })
    let aiCallCount = 0
    const aiPipeline = new KbIngestPipeline({
      configStore: cfg,
      jobManager: jobs,
      ai: {
        chat: async () => {
          aiCallCount += 1
          return {
            model: 'test-model',
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            content: JSON.stringify({
              space: '工作',
              category: '会议/周报',
              isNewCategory: true,
              type: 'knowledge',
              title: 'AI 生成标题',
              tags: ['测试'],
              summary: 'AI 摘要',
              fields: { keyPoints: ['要点'], details: '详情' }
            })
          }
        },
        hasVisionProvider: () => false,
        ensureCloudConsent: async () => true
      },
      confirmCard: async (payload) => {
        cards.push(payload)
        return { jobId: payload.jobId, action: 'save' }
      }
    })
    const aiAdapter = {
      getRootDir: () => root,
      search: async () => ({ mode: 'fts-only', hits: [], tookMs: 0 }),
      ingestText: (input) => aiPipeline.ingestText(input)
    }

    const rPrivateSpace = await executeKbMcpIngestText(aiAdapter, {
      text: '私密空间日记内容',
      title: '个人日记',
      space: '生活'
    })
    assert.ok(rPrivateSpace.jobId)
    assert.equal(aiCallCount, 0)
    assert.equal(cards[2].space, '生活')
    assert.equal(cards[2].privacy, 'private')
    assert.equal(cards[2].aiStatus, 'skipped')

    const rOverrideSpace = await executeKbMcpIngestText(aiAdapter, {
      text: '需要放到开发空间的技术说明',
      title: '显式技术标题',
      space: '开发'
    })
    assert.ok(rOverrideSpace.jobId)
    assert.equal(aiCallCount, 1)
    assert.equal(cards[3].space, '开发')
    assert.equal(cards[3].category, '')
    assert.equal(cards[3].isNewCategory, false)
    assert.equal(cards[3].title, '显式技术标题')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
