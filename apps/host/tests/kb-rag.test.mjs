import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KbChatStore } from '../src/main/kb/chat-store.ts'
import {
  RAG_CONTEXT_TOKEN_BUDGET,
  RAG_MAX_CHUNKS,
  RAG_MAX_CHUNKS_PER_DOC,
  RAG_MIN_VECTOR_SCORE,
  askKnowledgeBaseStream,
  buildRagCitationsAndContext,
  detectConflictHints,
  estimateTokens,
  promoteSummaryToChat,
  rewriteFollowUpQuery,
  sanitizeCitations,
  stripConflictMarkers,
  summarizeSearchResultsStream
} from '../src/main/kb/rag.ts'
import { KbIndexStore } from '../src/main/kb/worker/store.ts'
import { KbIndexCoordinator } from '../src/main/kb/worker/watcher.ts'

function makeHit(overrides = {}) {
  return {
    docId: 1,
    path: '开发/后端/2026-12-01-端口配置.md',
    title: '端口配置说明',
    space: '开发',
    category: '后端',
    type: 'knowledge',
    tags: ['端口'],
    privacy: 'normal',
    status: 'active',
    supersededBy: null,
    sourceType: 'file',
    capturedAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    score: 0.03,
    maxVectorScore: 0.82,
    ftsHit: true,
    snippets: [
      {
        chunkId: 101,
        ord: 1,
        heading: '配置项',
        text: '默认监听端口为 8080。',
        score: 0.03,
        vectorScore: 0.82,
        ftsRank: 1
      }
    ],
    ...overrides
  }
}

test('KbChatStore supports CRUD, sorts by updatedAt DESC, validates UUIDs, and tolerates corrupt JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-chat-store-'))
  try {
    const store = new KbChatStore(dir)

    assert.deepEqual(await store.listSessions(), [])

    // Reject path traversal & non-UUID session IDs across all methods
    for (const badId of ['../evil', 'not-a-uuid', '1234', '..\\evil', '']) {
      await assert.rejects(() => store.getSession(badId))
      await assert.rejects(() => store.renameSession(badId, '新名字'))
      await assert.rejects(() => store.deleteSession(badId))
      await assert.rejects(() =>
        store.saveSession({
          id: badId,
          title: 'x',
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
          messages: []
        })
      )
    }

    const s1 = await store.createSession('第一个对话', { space: '开发' })
    const s2 = await store.createSession('第二个对话', { space: '工作', categoryPrefix: '项目' })

    // Adjust updatedAt deterministically to verify DESC sorting
    await store.saveSession({ ...s1, updatedAt: '2026-12-06T10:00:00.000Z' })
    await store.saveSession({ ...s2, updatedAt: '2026-12-06T12:00:00.000Z' })

    // Drop a corrupt JSON file and a non-UUID file into .kb/chats/
    const chatsDir = join(dir, '.kb', 'chats')
    writeFileSync(join(chatsDir, '11111111-1111-4111-8111-111111111111.json'), '{not valid json', 'utf8')
    writeFileSync(join(chatsDir, 'random.json'), '{"id":"random"}', 'utf8')

    const listed = await store.listSessions()
    assert.equal(listed.length, 2)
    assert.equal(listed[0].id, s2.id)
    assert.equal(listed[1].id, s1.id)
    assert.deepEqual(listed[0].scope, { space: '工作', categoryPrefix: '项目' })

    // Rename s1 -> updates title & updatedAt so it moves to top
    const renamed = await store.renameSession(s1.id, '重命名后的对话')
    assert.equal(renamed.title, '重命名后的对话')
    const fetched = await store.getSession(s1.id)
    assert.ok(fetched)
    assert.equal(fetched.title, '重命名后的对话')

    await assert.rejects(() => store.renameSession(s1.id, '   '))

    // Delete s2
    assert.equal(await store.deleteSession(s2.id), true)
    assert.equal(await store.deleteSession(s2.id), false)
    assert.equal(await store.getSession(s2.id), null)
    const afterDelete = await store.listSessions()
    assert.deepEqual(
      afterDelete.map((s) => s.id),
      [s1.id]
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rewriteFollowUpQuery skips turn-1, uses last 6 messages on turn-2+, and falls back on error', async () => {
  let calls = 0
  let capturedMessages = null
  const mockAi = {
    chat: async (purpose, req) => {
      calls += 1
      assert.equal(purpose, 'rewrite')
      capturedMessages = req.messages
      return {
        content: 'React 18 startTransition 性能优化注意事项',
        model: 'test-model',
        usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 }
      }
    }
  }

  // Turn 1: empty history -> no LLM call
  const q1 = await rewriteFollowUpQuery(mockAi, 'React 并发渲染怎么用？', [])
  assert.equal(q1, 'React 并发渲染怎么用？')
  assert.equal(calls, 0)

  // Turn 2+ with 8 messages -> only last 6 should be included
  const history = Array.from({ length: 8 }, (_, idx) => ({
    id: `m-${idx}`,
    role: idx % 2 === 0 ? 'user' : 'assistant',
    content: `MSG_MARKER_${idx}`,
    createdAt: '2026-12-06T10:00:00.000Z'
  }))
  const q2 = await rewriteFollowUpQuery(mockAi, '它有什么注意事项？', history)
  assert.equal(q2, 'React 18 startTransition 性能优化注意事项')
  assert.equal(calls, 1)
  const serialized = JSON.stringify(capturedMessages)
  assert.equal(serialized.includes('MSG_MARKER_0'), false)
  assert.equal(serialized.includes('MSG_MARKER_1'), false)
  assert.equal(serialized.includes('MSG_MARKER_2'), true)
  assert.equal(serialized.includes('MSG_MARKER_7'), true)

  // Error fallback
  const failingAi = {
    chat: async () => {
      throw new Error('network error')
    }
  }
  const q3 = await rewriteFollowUpQuery(failingAi, '原始追问', history)
  assert.equal(q3, '原始追问')

  // Empty output fallback
  const emptyAi = {
    chat: async () => ({
      content: '   ',
      model: 'test-model',
      usage: { promptTokens: 1, completionTokens: 0, totalTokens: 1 }
    })
  }
  const q4 = await rewriteFollowUpQuery(emptyAi, '空结果回退', history)
  assert.equal(q4, '空结果回退')
})

test('sanitizeCitations removes out-of-range [n] while keeping valid [n], consecutive citations, and markdown links', () => {
  const input = '根据 [1][2] 和 [99] 的说明，以及 [0] 的补充，详见 [文档](https://example.com) 和 [1](https://a.com)。'
  const cleaned = sanitizeCitations(input, 2)
  assert.equal(cleaned.includes('[1][2]'), true)
  assert.equal(cleaned.includes('[99]'), false)
  assert.equal(cleaned.includes('[0]'), false)
  assert.equal(cleaned.includes('[文档](https://example.com)'), true)
  assert.equal(cleaned.includes('[1](https://a.com)'), true)
})

test('sanitizeCitations preserves array subscripts and code blocks', () => {
  const input = [
    '正文引用 [1] 和越界 [99]。',
    '',
    '```ts',
    'const first = arr[0];',
    'const last = list[12];',
    '```',
    '',
    '行内 `value[0]` 和 `list[12]` 也要保留。'
  ].join('\n')
  const cleaned = sanitizeCitations(input, 3)
  assert.equal(cleaned.includes('正文引用 [1]'), true)
  assert.equal(cleaned.includes('[99]'), false)
  assert.equal(cleaned.includes('arr[0]'), true)
  assert.equal(cleaned.includes('list[12]'), true)
  assert.equal(cleaned.includes('`value[0]`'), true)
  assert.equal(cleaned.includes('`list[12]`'), true)
})

test('stripConflictMarkers removes unclosed markers without collapsing code block blank lines', () => {
  const input = [
    '答案 [1]',
    '<!--CONFLICT:1->2|未闭合',
    '```ts',
    'const a = 1;',
    '',
    '',
    'const b = 2;',
    '```'
  ].join('\n')
  const stripped = stripConflictMarkers(input)
  assert.equal(stripped.includes('CONFLICT'), false)
  assert.equal(stripped.includes('const a = 1;\n\n\nconst b = 2;'), true)
})

test('detectConflictHints parses both marker formats, orders older -> newer, and filters superseded/linked pairs', () => {
  const citations = [
    {
      index: 1,
      path: '开发/new.md',
      title: '新版端口说明',
      space: '开发',
      category: '',
      status: 'active',
      capturedAt: '2026-12-06T10:00:00.000Z',
      updatedAt: '2026-12-06T10:00:00.000Z'
    },
    {
      index: 2,
      path: '开发/old.md',
      title: '旧版端口说明',
      space: '开发',
      category: '',
      status: 'active',
      capturedAt: '2026-11-01T10:00:00.000Z',
      updatedAt: '2026-11-01T10:00:00.000Z'
    },
    {
      index: 3,
      path: '开发/already-superseded.md',
      title: '已过时版本',
      space: '开发',
      category: '',
      status: 'superseded',
      capturedAt: '2026-09-01T10:00:00.000Z',
      updatedAt: '2026-09-01T10:00:00.000Z'
    }
  ]

  // Even if LLM listed newer->older (1->2), detectConflictHints normalizes olderDate <= newerDate
  const rawAnswer = [
    '两篇条目对默认端口描述不一致，默认采用较新的 [1]。',
    '<!--CONFLICT:1->2|默认端口从 3000 变更为 8080-->',
    'CONFLICT_PAIR: [3] -> [1] | 已过时的不应重复提示'
  ].join('\n')

  const hints = detectConflictHints(rawAnswer, citations)
  assert.equal(hints.length, 1)
  assert.equal(hints[0].olderPath, '开发/old.md')
  assert.equal(hints[0].newerPath, '开发/new.md')
  assert.equal(hints[0].reason, '默认端口从 3000 变更为 8080')

  const stripped = stripConflictMarkers(rawAnswer)
  assert.equal(stripped.includes('CONFLICT'), false)
  assert.equal(stripped.includes('默认采用较新的 [1]'), true)

  // If docRelationsMap says they are already linked via supersedes, ignore
  const relMap = new Map([
    ['开发/new.md', { supersedes: ['开发/old.md'], supersededBy: null }]
  ])
  assert.equal(detectConflictHints(rawAnswer, citations, relMap).length, 0)
})

test('buildRagCitationsAndContext enforces excludePrivate, max 8 chunks, max 3 per doc, adjacent expansion, thumbnail cap, and token budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-rag-ctx-'))
  try {
    assert.equal(RAG_MIN_VECTOR_SCORE, 0.45)
    assert.equal(RAG_MAX_CHUNKS, 8)
    assert.equal(RAG_MAX_CHUNKS_PER_DOC, 3)
    assert.equal(RAG_CONTEXT_TOKEN_BUDGET, 6000)

    // Create a screenshot entry with a tiny valid PNG attachment (<= 512 KiB)
    const entryDir = join(dir, '开发', '截图')
    const assetsDir = join(dir, 'assets', '2026', '12')
    mkdirSync(entryDir, { recursive: true })
    mkdirSync(assetsDir, { recursive: true })
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
    writeFileSync(join(assetsDir, 'abc12345-shot.png'), tinyPng)
    writeFileSync(
      join(entryDir, '2026-12-06-报错截图.md'),
      [
        '---',
        'title: 报错截图',
        'space: 开发',
        'category: 截图',
        'type: problem',
        'privacy: normal',
        'status: active',
        'attachment: ../../assets/2026/12/abc12345-shot.png',
        'source:',
        '  type: screenshot',
        '  sha256: abc12345',
        '---',
        '',
        '## 原文',
        '报错内容 ECONNREFUSED'
      ].join('\n'),
      'utf8'
    )

    // Create a screenshot entry with an oversized attachment (> 512 KiB)
    const bigPng = Buffer.alloc(600 * 1024, 0x41)
    writeFileSync(join(assetsDir, 'big12345-large.png'), bigPng)
    writeFileSync(
      join(entryDir, '2026-12-06-大图.md'),
      [
        '---',
        'title: 大图截图',
        'space: 开发',
        'category: 截图',
        'type: reference',
        'privacy: normal',
        'status: active',
        'attachment: ../../assets/2026/12/big12345-large.png',
        'source:',
        '  type: screenshot',
        '  sha256: big12345',
        '---',
        '',
        '## 原文',
        '大图说明'
      ].join('\n'),
      'utf8'
    )

    // Build hits: 1 private hit + 4 normal docs (Doc 1 has 5 snippets, Doc 2 has 4, Doc 3 has 3, Doc 4 has 2)
    const hits = [
      makeHit({
        docId: 99,
        path: '生活/私密日记.md',
        title: '私密条目',
        privacy: 'private',
        score: 0.99,
        snippets: [{ chunkId: 990, ord: 1, heading: '秘密', text: '绝不能泄露的私密信息', score: 0.99, vectorScore: 0.99, ftsRank: 1 }]
      }),
      makeHit({
        docId: 1,
        path: '开发/截图/2026-12-06-报错截图.md',
        title: '报错截图',
        category: '截图',
        sourceType: 'screenshot',
        score: 0.5,
        snippets: [
          { chunkId: 11, ord: 2, heading: '现象', text: 'Doc1-Chunk2', score: 0.5, vectorScore: 0.9, ftsRank: 1 },
          { chunkId: 12, ord: 4, heading: '原因', text: 'Doc1-Chunk4', score: 0.48, vectorScore: 0.88, ftsRank: 2 },
          { chunkId: 13, ord: 6, heading: '方案', text: 'Doc1-Chunk6', score: 0.46, vectorScore: 0.86, ftsRank: 3 },
          { chunkId: 14, ord: 8, heading: '多余1', text: 'Doc1-Chunk8-SHOULD_DROP', score: 0.45, vectorScore: 0.85, ftsRank: 4 },
          { chunkId: 15, ord: 9, heading: '多余2', text: 'Doc1-Chunk9-SHOULD_DROP', score: 0.44, vectorScore: 0.84, ftsRank: 5 }
        ]
      }),
      makeHit({
        docId: 2,
        path: '开发/截图/2026-12-06-大图.md',
        title: '大图截图',
        category: '截图',
        sourceType: 'screenshot',
        score: 0.4,
        snippets: [
          { chunkId: 21, ord: 1, heading: 'A', text: 'Doc2-Chunk1', score: 0.4, vectorScore: 0.8, ftsRank: 1 },
          { chunkId: 22, ord: 2, heading: 'B', text: 'Doc2-Chunk2', score: 0.39, vectorScore: 0.79, ftsRank: 2 },
          { chunkId: 23, ord: 3, heading: 'C', text: 'Doc2-Chunk3', score: 0.38, vectorScore: 0.78, ftsRank: 3 },
          { chunkId: 24, ord: 4, heading: 'D', text: 'Doc2-Chunk4-SHOULD_DROP', score: 0.37, vectorScore: 0.77, ftsRank: 4 }
        ]
      }),
      makeHit({
        docId: 3,
        path: '开发/后端/doc3.md',
        title: '文档三',
        status: 'superseded',
        supersededBy: '开发/后端/doc4.md',
        supersededByTitle: '文档四',
        score: 0.3,
        snippets: [
          { chunkId: 31, ord: 1, heading: 'H1', text: 'Doc3-Chunk1', score: 0.3, vectorScore: 0.7, ftsRank: 1 },
          { chunkId: 32, ord: 2, heading: 'H2', text: 'Doc3-Chunk2', score: 0.29, vectorScore: 0.69, ftsRank: 2 },
          { chunkId: 33, ord: 3, heading: 'H3', text: 'Doc3-Chunk3-OVER_TOTAL_8', score: 0.28, vectorScore: 0.68, ftsRank: 3 }
        ]
      })
    ]

    const adjFetcher = (pairs) => {
      assert.ok(pairs.length > 0)
      return [
        // Summary chunk ord 0 must be ignored by adjacent expansion
        { id: 1000, docId: 1, ord: 0, heading: '摘要', text: 'SUMMARY_SKIP', textHash: 's0', isSummary: true },
        // Adjacent chunk ord 1 for doc 1 should be expanded
        { id: 1001, docId: 1, ord: 1, heading: '背景', text: 'Doc1-Adjacent-Ord1', textHash: 's1', isSummary: false }
      ]
    }

    const built = await buildRagCitationsAndContext(dir, hits, adjFetcher, 6000)

    // Private hit strictly excluded
    assert.equal(built.citations.some((c) => c.path === '生活/私密日记.md'), false)
    assert.equal(built.contextText.includes('绝不能泄露的私密信息'), false)

    // Primary chunks capped at 8 total (3 + 3 + 2), max 3 per doc
    assert.equal(built.includedChunkCount, 8)
    assert.equal(built.contextText.includes('Doc1-Chunk8-SHOULD_DROP'), false)
    assert.equal(built.contextText.includes('Doc2-Chunk4-SHOULD_DROP'), false)
    assert.equal(built.contextText.includes('Doc3-Chunk3-OVER_TOTAL_8'), false)

    // Adjacent chunk expanded and summary skipped
    assert.equal(built.adjacentChunkCount, 1)
    assert.equal(built.contextText.includes('Doc1-Adjacent-Ord1'), true)
    assert.equal(built.contextText.includes('SUMMARY_SKIP'), false)

    // Superseded status label formatted cleanly
    assert.equal(built.contextText.includes('已过时，已被《文档四》取代'), true)

    // Image thumbnail populated for small PNG and omitted (with isImage: true) for >512 KiB PNG
    const smallImgCit = built.citations.find((c) => c.path === '开发/截图/2026-12-06-报错截图.md')
    assert.ok(smallImgCit)
    assert.equal(smallImgCit.isImage, true)
    assert.ok(smallImgCit.imageDataUrl?.startsWith('data:image/png;base64,'))

    const bigImgCit = built.citations.find((c) => c.path === '开发/截图/2026-12-06-大图.md')
    assert.ok(bigImgCit)
    assert.equal(bigImgCit.isImage, true)
    assert.equal(bigImgCit.imageDataUrl, undefined)

    // Token budget cap test with tight budget
    const longHits = Array.from({ length: 5 }, (_, i) =>
      makeHit({
        docId: i + 1,
        path: `开发/long-${i}.md`,
        title: `长文档 ${i}`,
        score: 1 - i * 0.1,
        snippets: [
          {
            chunkId: 500 + i,
            ord: 1,
            heading: '正文',
            text: '这是一段用于测试上下文令牌预算上限的中文内容。'.repeat(25),
            score: 1 - i * 0.1,
            vectorScore: 0.85,
            ftsRank: i + 1
          }
        ]
      })
    )
    const budgeted = await buildRagCitationsAndContext(dir, longHits, undefined, 450)
    assert.ok(budgeted.citations.length >= 1 && budgeted.citations.length < 5)
    assert.ok(estimateTokens(budgeted.contextText) <= 450 + 30)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('askKnowledgeBaseStream relevance gate skips LLM when !ftsHit and maxVectorScore < 0.45 and returns top 3 closest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-rag-gate-'))
  try {
    const chatStore = new KbChatStore(dir)
    let llmCalled = false
    const events = []

    const lowHits = [1, 2, 3, 4].map((n) =>
      makeHit({
        docId: n,
        path: `开发/low-${n}.md`,
        title: `低相关文档 ${n}`,
        ftsHit: false,
        maxVectorScore: 0.44 - n * 0.02,
        score: 0.015 - n * 0.001
      })
    )

    const result = await askKnowledgeBaseStream(
      {
        rootDir: dir,
        chatStore,
        ai: {
          chat: async () => {
            llmCalled = true
            throw new Error('should not call chat')
          },
          chatStream: async () => {
            llmCalled = true
            throw new Error('should not call chatStream')
          }
        },
        search: async (req) => {
          assert.equal(req.filters?.excludePrivate, true)
          return { mode: 'hybrid', hits: lowHits, tookMs: 5 }
        }
      },
      { question: '完全不相关的问题？' },
      (ev) => events.push(ev)
    )

    assert.equal(llmCalled, false)
    assert.equal(result.message.noMatch, true)
    assert.equal(result.message.citations?.length, 3)
    assert.ok(result.message.content.includes('未找到'))
    assert.equal(events[0].kind, 'start')
    assert.equal(events[events.length - 1].kind, 'done')

    // Persisted in chat store
    assert.ok(result.sessionId)
    const saved = await chatStore.getSession(result.sessionId)
    assert.ok(saved)
    assert.equal(saved.messages.length, 2)
    assert.equal(saved.messages[1].noMatch, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('askKnowledgeBaseStream streams deltas, sanitizes [99], detects conflict hint (stripping marker), records usage, persists, and enforces cloud consent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-rag-stream-'))
  try {
    const chatStore = new KbChatStore(dir)
    const hits = [
      makeHit({
        docId: 1,
        path: '开发/old-port.md',
        title: '旧端口配置',
        capturedAt: '2026-10-01T08:00:00.000Z',
        updatedAt: '2026-10-01T08:00:00.000Z',
        snippets: [{ chunkId: 1, ord: 1, heading: '端口', text: '旧服务端口为 3000。', score: 0.03, vectorScore: 0.85, ftsRank: 1 }]
      }),
      makeHit({
        docId: 2,
        path: '开发/new-port.md',
        title: '新端口配置',
        capturedAt: '2026-12-05T08:00:00.000Z',
        updatedAt: '2026-12-05T08:00:00.000Z',
        snippets: [{ chunkId: 2, ord: 1, heading: '端口', text: '新服务端口已改为 8080。', score: 0.029, vectorScore: 0.84, ftsRank: 2 }]
      })
    ]

    // 1. Consent denial blocks LLM call
    await assert.rejects(
      () =>
        askKnowledgeBaseStream(
          {
            rootDir: dir,
            chatStore,
            ensureCloudConsent: async () => false,
            ai: {
              chat: async () => {
                throw new Error('must not call')
              },
              chatStream: async () => {
                throw new Error('must not call')
              }
            },
            search: async () => ({ mode: 'hybrid', hits, tookMs: 2 })
          },
          { question: '默认端口是多少？' },
          () => {}
        ),
      /授权/
    )

    // 2. Full streaming run
    const events = []
    const deltas = []
    const res = await askKnowledgeBaseStream(
      {
        rootDir: dir,
        chatStore,
        ensureCloudConsent: async () => true,
        ai: {
          chat: async () => {
            throw new Error('turn 1 should skip rewrite')
          },
          chatStream: async (purpose, _req, onDelta) => {
            assert.equal(purpose, 'ask')
            const parts = [
              '根据较新的记录 [2]，默认端口已改为 8080（旧记录 [1] 为 3000），详见 [99]。\n',
              '<!--CON',
              'FLICT:1->2|默认端口从 3000 更新为 8080-->'
            ]
            for (const p of parts) onDelta(p)
            return {
              content: parts.join(''),
              model: 'deepseek-flash',
              usage: { promptTokens: 320, completionTokens: 64, totalTokens: 384 }
            }
          }
        },
        search: async () => ({ mode: 'hybrid', hits, tookMs: 3 })
      },
      { question: '默认端口是多少？', scope: { space: '开发' } },
      (ev) => {
        events.push(ev)
        if (ev.kind === 'delta') deltas.push(ev.delta)
      }
    )

    assert.equal(events[0].kind, 'start')
    assert.equal(events[events.length - 1].kind, 'done')
    // Streamed deltas should NOT leak the hidden conflict marker
    assert.equal(deltas.join('').includes('CONFLICT'), false)

    // Final message sanitized [99], preserved [1] & [2], stripped marker, and attached conflictHint + usage
    assert.equal(res.message.content.includes('[1]'), true)
    assert.equal(res.message.content.includes('[2]'), true)
    assert.equal(res.message.content.includes('[99]'), false)
    assert.equal(res.message.content.includes('CONFLICT'), false)
    assert.equal(res.message.model, 'deepseek-flash')
    assert.deepEqual(res.message.usage, { promptTokens: 320, completionTokens: 64, totalTokens: 384 })
    assert.equal(res.message.conflictHints?.length, 1)
    assert.equal(res.message.conflictHints[0].olderPath, '开发/old-port.md')
    assert.equal(res.message.conflictHints[0].newerPath, '开发/new-port.md')

    // Persisted file exists in .kb/chats/<sessionId>.json
    const chatFile = join(dir, '.kb', 'chats', `${res.sessionId}.json`)
    assert.equal(existsSync(chatFile), true)
    const persisted = JSON.parse(readFileSync(chatFile, 'utf8'))
    assert.equal(persisted.messages.length, 2)
    assert.equal(persisted.messages[1].conflictHints.length, 1)

    // 3. Turn 2 triggers rewrite and appends to same session
    let rewriteCalled = false
    const res2 = await askKnowledgeBaseStream(
      {
        rootDir: dir,
        chatStore,
        ensureCloudConsent: async () => true,
        ai: {
          chat: async (purpose) => {
            assert.equal(purpose, 'rewrite')
            rewriteCalled = true
            return {
              content: '服务默认端口变更原因',
              model: 'deepseek-flash',
              usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 }
            }
          },
          chatStream: async (_purpose, _req, onDelta) => {
            const text = '根据 [2]，端口已统一为 8080。'
            onDelta(text)
            return {
              content: text,
              model: 'deepseek-flash',
              usage: { promptTokens: 200, completionTokens: 20, totalTokens: 220 }
            }
          }
        },
        search: async (req) => {
          assert.equal(req.query, '服务默认端口变更原因')
          return { mode: 'hybrid', hits, tookMs: 2 }
        }
      },
      { sessionId: res.sessionId, question: '为什么改了？' },
      () => {}
    )

    assert.equal(rewriteCalled, true)
    assert.equal(res2.message.rewrittenQuery, '服务默认端口变更原因')
    const updatedSession = await chatStore.getSession(res.sessionId)
    assert.equal(updatedSession?.messages.length, 4)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('summarizeSearchResultsStream filters private hits, streams grounded summary, and promoteSummaryToChat creates a continuable session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-rag-summary-'))
  try {
    const chatStore = new KbChatStore(dir)
    const mixedHits = [
      makeHit({
        docId: 1,
        path: '生活/私密.md',
        title: '私密文档',
        privacy: 'private',
        snippets: [{ chunkId: 1, ord: 1, heading: '秘密', text: 'PRIVATE_SECRET_TOKEN', score: 0.9, vectorScore: 0.95, ftsRank: 1 }]
      }),
      makeHit({
        docId: 2,
        path: '开发/nginx.md',
        title: 'Nginx 504 排查',
        snippets: [{ chunkId: 2, ord: 1, heading: '解决方案', text: '调大 proxy_read_timeout 解决 504 超时。', score: 0.5, vectorScore: 0.88, ftsRank: 1 }]
      })
    ]

    let promptSeen = ''
    const events = []
    const summaryRes = await summarizeSearchResultsStream(
      {
        rootDir: dir,
        ensureCloudConsent: async () => true,
        ai: {
          chatStream: async (purpose, req, onDelta) => {
            assert.equal(purpose, 'ask')
            promptSeen = JSON.stringify(req.messages)
            const out = '排查 504 超时建议调大 proxy_read_timeout [1]，另参考 [77]。'
            onDelta(out)
            return {
              content: out,
              model: 'deepseek-flash',
              usage: { promptTokens: 150, completionTokens: 30, totalTokens: 180 }
            }
          }
        },
        search: async () => ({ mode: 'hybrid', hits: mixedHits, tookMs: 1 })
      },
      { query: 'Nginx 504 超时', hits: mixedHits },
      (ev) => events.push(ev)
    )

    assert.equal(promptSeen.includes('PRIVATE_SECRET_TOKEN'), false)
    assert.equal(summaryRes.citations.length, 1)
    assert.equal(summaryRes.citations[0].path, '开发/nginx.md')
    assert.equal(summaryRes.answer.includes('[1]'), true)
    assert.equal(summaryRes.answer.includes('[77]'), false)
    assert.equal(events[0].kind, 'start')
    assert.equal(events[0].mode, 'summarize')
    assert.equal(events[events.length - 1].kind, 'done')

    // Promote to persistent chat session and continue with a follow-up question
    const promoted = await promoteSummaryToChat(chatStore, {
      query: 'Nginx 504 超时',
      answer: summaryRes.answer,
      citations: summaryRes.citations,
      usage: summaryRes.usage,
      model: summaryRes.model,
      scope: { space: '开发' }
    })
    assert.equal(promoted.messages.length, 2)
    assert.equal(promoted.messages[0].role, 'user')
    assert.equal(promoted.messages[1].role, 'assistant')
    assert.equal(promoted.messages[1].citations?.length, 1)

    const loaded = await chatStore.getSession(promoted.id)
    assert.ok(loaded)
    assert.equal(loaded.messages.length, 2)

    // Continue promoted session with a follow-up question (turn 2 -> triggers rewrite)
    let followUpRewritten = false
    const cont = await askKnowledgeBaseStream(
      {
        rootDir: dir,
        chatStore,
        ai: {
          chat: async (purpose) => {
            assert.equal(purpose, 'rewrite')
            followUpRewritten = true
            return {
              content: 'Nginx proxy_read_timeout 推荐值',
              model: 'deepseek-flash',
              usage: { promptTokens: 20, completionTokens: 8, totalTokens: 28 }
            }
          },
          chatStream: async (_purpose, _req, onDelta) => {
            const txt = '建议根据上游耗时调整 [1]。'
            onDelta(txt)
            return {
              content: txt,
              model: 'deepseek-flash',
              usage: { promptTokens: 120, completionTokens: 15, totalTokens: 135 }
            }
          }
        },
        search: async () => ({ mode: 'hybrid', hits: [mixedHits[1]], tookMs: 1 })
      },
      { sessionId: promoted.id, question: '具体调多大合适？' },
      () => {}
    )
    assert.equal(followUpRewritten, true)
    assert.equal(cont.session?.messages.length, 4)

    // Summarize when hits omitted -> re-runs search with excludePrivate: true & respects hitPaths
    let searchCalledWithExcludePrivate = false
    const reRunRes = await summarizeSearchResultsStream(
      {
        rootDir: dir,
        ai: {
          chatStream: async (_purpose, _req, onDelta) => {
            const out = '仅总结选中的条目 [1]。'
            onDelta(out)
            return {
              content: out,
              model: 'deepseek-flash',
              usage: { promptTokens: 80, completionTokens: 12, totalTokens: 92 }
            }
          }
        },
        search: async (req) => {
          searchCalledWithExcludePrivate = req.filters?.excludePrivate === true
          return { mode: 'hybrid', hits: mixedHits, tookMs: 1 }
        }
      },
      { query: 'Nginx 504', hitPaths: ['开发/nginx.md'] },
      () => {}
    )
    assert.equal(searchCalledWithExcludePrivate, true)
    assert.equal(reRunRes.citations.length, 1)
    assert.equal(reRunRes.citations[0].path, '开发/nginx.md')

    // AbortSignal cancellation emits error(aborted: true) and does not persist partial session
    const ac = new AbortController()
    const abortEvents = []
    await assert.rejects(() =>
      askKnowledgeBaseStream(
        {
          rootDir: dir,
          chatStore,
          ai: {
            chat: async () => {
              throw new Error('unused')
            },
            chatStream: async (_purpose, _req, _onDelta, opts) => {
              ac.abort()
              assert.equal(opts?.signal?.aborted, true)
              throw new Error('请求已取消')
            }
          },
          search: async () => ({ mode: 'hybrid', hits: [mixedHits[1]], tookMs: 1 })
        },
        { question: '会被取消的问题' },
        (ev) => abortEvents.push(ev),
        ac.signal
      )
    )
    const errEv = abortEvents.find((e) => e.kind === 'error')
    assert.ok(errEv)
    assert.equal(errEv.aborted, true)
    // Only the promoted session should exist in chatStore (aborted new session not saved)
    assert.equal((await chatStore.listSessions()).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbIndexStore getChunksByDocAndOrds & listAllDocuments + KbIndexCoordinator helpers work end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-store-rag-helpers-'))
  let store
  let coordinator
  try {
    const dbPath = join(dir, '.kb', 'index.sqlite')
    store = new KbIndexStore(dbPath)
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 16, kbId: 'kb-helpers' })

    const doc1Id = store.upsertDocument({
      path: '开发/a.md',
      contentHash: 'h1',
      mtime: 1000,
      size: 100,
      title: '文档 A',
      space: '开发',
      category: '',
      type: 'knowledge',
      tags: [],
      privacy: 'normal',
      status: 'active',
      supersedes: [],
      supersededBy: null,
      related: [],
      sourceType: 'file',
      capturedAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
      aiStatus: 'done',
      chunks: [
        { ord: 0, heading: '摘要', text: '摘要文本', textHash: 'a0', isSummary: true },
        { ord: 1, heading: '第一节', text: '第一节内容', textHash: 'a1', isSummary: false },
        { ord: 2, heading: '第二节', text: '第二节内容', textHash: 'a2', isSummary: false },
        { ord: 3, heading: '第三节', text: '第三节内容', textHash: 'a3', isSummary: false }
      ]
    })

    store.upsertDocument({
      path: '开发/b.md',
      contentHash: 'h2',
      mtime: 2000,
      size: 100,
      title: '文档 B',
      space: '开发',
      category: '',
      type: 'knowledge',
      tags: [],
      privacy: 'normal',
      status: 'active',
      supersedes: [],
      supersededBy: null,
      related: [],
      sourceType: 'file',
      capturedAt: '2026-12-05T10:00:00.000Z',
      updatedAt: '2026-12-05T10:00:00.000Z',
      aiStatus: 'done',
      chunks: [
        { ord: 0, heading: '摘要', text: 'B摘要', textHash: 'b0', isSummary: true },
        { ord: 1, heading: '正文', text: 'B正文', textHash: 'b1', isSummary: false }
      ]
    })

    // listAllDocuments ordered by updated_at DESC
    const allDocs = store.listAllDocuments()
    assert.deepEqual(
      allDocs.map((d) => d.path),
      ['开发/b.md', '开发/a.md']
    )

    // getChunksByDocAndOrds with excludeSummary
    const nonSummary = store.getChunksByDocAndOrds([{ docId: doc1Id, ords: [0, 1, 3] }], { excludeSummary: true })
    assert.deepEqual(
      nonSummary.map((c) => c.ord),
      [1, 3]
    )

    store.close()
    store = null

    // Verify KbIndexCoordinator exposes listDocuments, getChunksByDocOrds, and getAdjacentChunks
    const kbRoot = mkdtempSync(join(tmpdir(), 'dj-kb-coord-rag-'))
    try {
      mkdirSync(join(kbRoot, '开发'), { recursive: true })
      writeFileSync(
        join(kbRoot, '开发', 'note.md'),
        [
          '---',
          'title: 协调器测试文档',
          'space: 开发',
          'category: ""',
          'type: knowledge',
          'privacy: normal',
          'status: active',
          'capturedAt: 2026-12-06T10:00:00.000Z',
          'updatedAt: 2026-12-06T10:00:00.000Z',
          '---',
          '',
          '## 第一段',
          '第一段正文内容。',
          '',
          '## 第二段',
          '第二段正文内容。',
          '',
          '## 第三段',
          '第三段正文内容。'
        ].join('\n'),
        'utf8'
      )

      coordinator = new KbIndexCoordinator({ rootDir: kbRoot, watchEnabled: false, embedder: null })
      await coordinator.start()

      const docs = coordinator.listDocuments()
      assert.equal(docs.length, 1)
      assert.equal(docs[0].path, '开发/note.md')

      const byOrds = coordinator.getChunksByDocOrds([{ docId: docs[0].id, ords: [1, 2] }])
      assert.ok(byOrds.length >= 1)

      const adj = coordinator.getAdjacentChunks([{ docId: docs[0].id, ord: 2 }])
      assert.equal(adj.some((c) => c.isSummary), false)
    } finally {
      await coordinator?.stop()
      rmSync(kbRoot, { recursive: true, force: true })
    }
  } finally {
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stale-index privacy bypass defense: excludes disk-private entries from RAG context, thumbnails, fallback citations, and skips LLM when all hits are private on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-rag-stale-private-'))
  try {
    const entryDir = join(dir, '开发')
    const assetsDir = join(dir, 'assets', '2026', '12')
    mkdirSync(entryDir, { recursive: true })
    mkdirSync(assetsDir, { recursive: true })

    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
    writeFileSync(join(assetsDir, 'secret-shot.png'), tinyPng)

    // Disk file was edited to `privacy: private`, but the stale search index hit still claims `privacy: 'normal'`
    writeFileSync(
      join(entryDir, 'stale-private.md'),
      [
        '---',
        'title: 刚改为私密的文档',
        'space: 开发',
        'category: ""',
        'type: knowledge',
        'privacy: private',
        'status: active',
        'attachment: ../assets/2026/12/secret-shot.png',
        'source:',
        '  type: screenshot',
        '  sha256: deadbeef',
        '---',
        '',
        '## 原文',
        'TOP_SECRET_DISK_CONTENT'
      ].join('\n'),
      'utf8'
    )

    writeFileSync(
      join(entryDir, 'public-doc.md'),
      [
        '---',
        'title: 公开文档',
        'space: 开发',
        'category: ""',
        'type: knowledge',
        'privacy: normal',
        'status: active',
        '---',
        '',
        '## 原文',
        'PUBLIC_SAFE_CONTENT'
      ].join('\n'),
      'utf8'
    )

    const stalePrivateHit = makeHit({
      docId: 1,
      path: '开发/stale-private.md',
      title: '刚改为私密的文档',
      privacy: 'normal', // Stale index claims normal!
      sourceType: 'screenshot',
      score: 0.9,
      maxVectorScore: 0.95,
      ftsHit: true,
      snippets: [
        { chunkId: 1, ord: 1, heading: '原文', text: 'TOP_SECRET_DISK_CONTENT', score: 0.9, vectorScore: 0.95, ftsRank: 1 }
      ]
    })

    const publicHit = makeHit({
      docId: 2,
      path: '开发/public-doc.md',
      title: '公开文档',
      privacy: 'normal',
      score: 0.5,
      maxVectorScore: 0.85,
      ftsHit: true,
      snippets: [
        { chunkId: 2, ord: 1, heading: '原文', text: 'PUBLIC_SAFE_CONTENT', score: 0.5, vectorScore: 0.85, ftsRank: 2 }
      ]
    })

    // 1. Mixed stale-private + public hits -> stale-private excluded, remaining citation keeps contiguous index 1
    const mixedCtx = await buildRagCitationsAndContext(dir, [stalePrivateHit, publicHit])
    assert.equal(mixedCtx.citations.length, 1)
    assert.equal(mixedCtx.citations[0].index, 1)
    assert.equal(mixedCtx.citations[0].path, '开发/public-doc.md')
    assert.equal(mixedCtx.contextText.includes('TOP_SECRET_DISK_CONTENT'), false)
    assert.equal(mixedCtx.contextText.includes('[1] 标题：公开文档'), true)

    // 2. All hits are stale-private on disk -> 0 LLM calls in both askKnowledgeBaseStream & summarizeSearchResultsStream
    const chatStore = new KbChatStore(dir)
    let llmCalls = 0
    const strictAi = {
      chat: async () => {
        llmCalls += 1
        throw new Error('LLM chat must not be called for disk-private entries')
      },
      chatStream: async () => {
        llmCalls += 1
        throw new Error('LLM chatStream must not be called for disk-private entries')
      }
    }

    const askRes = await askKnowledgeBaseStream(
      {
        rootDir: dir,
        chatStore,
        ai: strictAi,
        search: async () => ({ mode: 'hybrid', hits: [stalePrivateHit], tookMs: 2 })
      },
      { question: '查询刚改为私密的文档' },
      () => {}
    )
    assert.equal(llmCalls, 0)
    assert.equal(askRes.message.noMatch, true)
    assert.deepEqual(askRes.message.citations, [])
    assert.equal(askRes.message.content.includes('刚改为私密的文档'), false)

    const sumRes = await summarizeSearchResultsStream(
      {
        rootDir: dir,
        ai: strictAi,
        search: async () => ({ mode: 'hybrid', hits: [stalePrivateHit], tookMs: 2 })
      },
      { query: '查询刚改为私密的文档', hits: [stalePrivateHit] },
      () => {}
    )
    assert.equal(llmCalls, 0)
    assert.deepEqual(sumRes.citations, [])
    assert.ok(sumRes.answer.includes('非私密'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbChatStore.appendMessages and RAG streaming handle concurrent rename, concurrent delete, and late abort before save', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-rag-race-'))
  try {
    const chatStore = new KbChatStore(dir)
    const sampleHit = makeHit({
      docId: 1,
      path: '开发/doc.md',
      title: '文档',
      snippets: [{ chunkId: 1, ord: 1, heading: '节', text: '内容 A', score: 0.5, vectorScore: 0.9, ftsRank: 1 }]
    })

    // Seed an existing session with 1 turn
    const seeded = await promoteSummaryToChat(chatStore, {
      query: '初始问题',
      answer: '初始回答 [1]',
      citations: []
    })

    // 1. Concurrent rename during turn-2 streaming must be preserved after askKnowledgeBaseStream finishes
    const turn2 = await askKnowledgeBaseStream(
      {
        rootDir: dir,
        chatStore,
        ai: {
          chat: async () => ({
            content: '改写查询',
            model: 'test-model',
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 }
          }),
          chatStream: async (_purpose, _req, onDelta) => {
            // Simulate user renaming the session mid-stream
            await chatStore.renameSession(seeded.id, '用户重命名的标题')
            onDelta('第二轮回答 [1]')
            return {
              content: '第二轮回答 [1]',
              model: 'test-model',
              usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }
            }
          }
        },
        search: async () => ({ mode: 'hybrid', hits: [sampleHit], tookMs: 1 })
      },
      { sessionId: seeded.id, question: '追问 1' },
      () => {}
    )

    assert.equal(turn2.session?.title, '用户重命名的标题')
    assert.equal(turn2.session?.messages.length, 4)
    const onDiskAfterRename = await chatStore.getSession(seeded.id)
    assert.equal(onDiskAfterRename?.title, '用户重命名的标题')
    assert.equal(onDiskAfterRename?.messages.length, 4)

    // 2. Late abort right before save (chatStream aborts signal then resolves normally) must NOT persist turn
    const acAsk = new AbortController()
    const askAbortEvents = []
    await assert.rejects(
      () =>
        askKnowledgeBaseStream(
          {
            rootDir: dir,
            chatStore,
            ai: {
              chat: async () => ({
                content: '改写查询 2',
                model: 'test-model',
                usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 }
              }),
              chatStream: async (_purpose, _req, onDelta) => {
                onDelta('即将完成的流')
                acAsk.abort()
                return {
                  content: '即将完成的流',
                  model: 'test-model',
                  usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
                }
              }
            },
            search: async () => ({ mode: 'hybrid', hits: [sampleHit], tookMs: 1 })
          },
          { sessionId: seeded.id, question: '会被延迟取消的追问' },
          (ev) => askAbortEvents.push(ev),
          acAsk.signal
        ),
      /取消/
    )
    assert.equal(askAbortEvents.some((e) => e.kind === 'done'), false)
    assert.equal(askAbortEvents.some((e) => e.kind === 'error' && e.aborted === true), true)
    const onDiskAfterAbort = await chatStore.getSession(seeded.id)
    assert.equal(onDiskAfterAbort?.messages.length, 4)

    // 3. Late abort in summarizeSearchResultsStream must emit error(aborted: true) and never emit done
    const acSum = new AbortController()
    const sumAbortEvents = []
    await assert.rejects(
      () =>
        summarizeSearchResultsStream(
          {
            rootDir: dir,
            ai: {
              chatStream: async (_purpose, _req, onDelta) => {
                onDelta('总结片段')
                acSum.abort()
                return {
                  content: '总结片段',
                  model: 'test-model',
                  usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
                }
              }
            },
            search: async () => ({ mode: 'hybrid', hits: [sampleHit], tookMs: 1 })
          },
          { query: '测试延迟取消总结', hits: [sampleHit] },
          (ev) => sumAbortEvents.push(ev),
          acSum.signal
        ),
      /取消/
    )
    assert.equal(sumAbortEvents.some((e) => e.kind === 'done'), false)
    assert.equal(sumAbortEvents.some((e) => e.kind === 'error' && e.aborted === true), true)

    // 4. Concurrent session deletion mid-stream must NOT resurrect the deleted session file
    const turnDeleted = await askKnowledgeBaseStream(
      {
        rootDir: dir,
        chatStore,
        ai: {
          chat: async () => ({
            content: '改写查询 3',
            model: 'test-model',
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 }
          }),
          chatStream: async (_purpose, _req, onDelta) => {
            await chatStore.deleteSession(seeded.id)
            onDelta('删除后的收尾内容 [1]')
            return {
              content: '删除后的收尾内容 [1]',
              model: 'test-model',
              usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }
            }
          }
        },
        search: async () => ({ mode: 'hybrid', hits: [sampleHit], tookMs: 1 })
      },
      { sessionId: seeded.id, question: '流式期间会话被删' },
      () => {}
    )
    assert.equal(turnDeleted.session, undefined)
    assert.equal(await chatStore.getSession(seeded.id), null)
    assert.equal(
      await chatStore.appendMessages(seeded.id, [
        { id: 'm-x', role: 'user', content: 'x', createdAt: new Date().toISOString() }
      ]),
      null
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
