import test from 'node:test'
import assert from 'node:assert/strict'
import { segmentZh, buildFtsQuery } from '../src/main/kb/worker/segment.ts'
import { chunkMarkdownEntry, estimateTokens } from '../src/main/kb/worker/chunker.ts'
import { l2Normalize, quantizeInt8, cosineSimilarityInt8 } from '../src/main/kb/worker/quantize.ts'

test('segmentZh and buildFtsQuery tokenize Chinese/English safely with OR joining and neutralize FTS operators', () => {
  const seg = segmentZh('React 18 并发渲染与知识库索引')
  assert.match(seg, /react/)
  assert.match(seg, /并发/)
  const fts = buildFtsQuery('并发渲染 "OR" NOT (test)')
  const parts = fts.split(' OR ')
  assert.ok(parts.length >= 4)
  for (const part of parts) {
    assert.match(part, /^"[^"]+"$/)
  }
  assert.equal(parts.includes('"并发"'), true)
  assert.equal(parts.includes('"渲染"'), true)
  assert.equal(parts.includes('"test"'), true)
  assert.equal(parts.includes('"not"'), true)
  assert.equal(parts.includes('"or"'), true)
  assert.equal(fts.includes('('), false)
  assert.equal(fts.includes(')'), false)
  assert.equal(/\bNOT\b/.test(fts), false)
  assert.equal(buildFtsQuery('React 并发 React'), '"react" OR "并发"')
  assert.equal(buildFtsQuery('   !@#   '), '')
})

test('chunkMarkdownEntry creates summary chunk, preserves code blocks, repeats table headers, and prefixes context', () => {
  const tableRows = Array.from({ length: 40 }, (_, i) => `| 字段${i} | 说明内容重复填充以确保表格触发按行切分逻辑第${i}行 |`).join('\n')
  const md = [
    '---',
    'title: 并发渲染手册',
    'space: 开发',
    'category: 前端/React',
    'tags: [React, 并发]',
    '---',
    '',
    '> **摘要**：总结 React 18 并发渲染核心机制',
    '',
    '## 代码示例',
    '```ts',
    'function demo() {',
    '  return useTransition()',
    '}',
    '```',
    '',
    '## 参数对照表',
    '| 参数 | 说明 |',
    '| --- | --- |',
    tableRows
  ].join('\n')

  const chunks = chunkMarkdownEntry({ markdown: md, maxTokens: 160, overlapTokens: 20 })
  assert.ok(chunks.length >= 4)
  assert.equal(chunks[0].isSummary, true)
  assert.match(chunks[0].embedText, /并发渲染手册/)
  assert.match(chunks[0].embedText, /总结 React 18/)

  const codeChunk = chunks.find((c) => c.heading === '代码示例')
  assert.ok(codeChunk)
  assert.match(codeChunk.text, /function demo\(\)/)
  assert.match(codeChunk.text, /```/)
  assert.match(codeChunk.embedText, /^并发渲染手册 \/ 开发 \/ 前端\/React \/ 代码示例/)

  const tableChunks = chunks.filter((c) => c.heading === '参数对照表')
  assert.ok(tableChunks.length >= 2)
  for (const tc of tableChunks) {
    assert.match(tc.text, /\| 参数 \| 说明 \|/)
    assert.match(tc.text, /\| --- \| --- \|/)
  }
  assert.ok(estimateTokens('中文测试 hello') > 0)
})

test('chunkMarkdownEntry caps summaryText to maxTokens and handles single-line code fences without stranding headings', () => {
  const longPoints = Array.from({ length: 20 }, (_, i) => `- 第${i + 1}条非常详细的技术排查步骤与注意事项说明文字`).join('\n')
  const md = [
    '---',
    'title: 单行围栏与摘要长度测试',
    'space: 开发',
    'category: 后端',
    'tags: [测试, 索引]',
    '---',
    '',
    '> **摘要**：验证摘要长度受限于 maxTokens 且单行代码块不吞没后续章节标题',
    '',
    '## 要点',
    longPoints,
    '',
    '## 解决方案',
    longPoints,
    '',
    '## 单行代码块',
    '```const token = 42```',
    '',
    '## 后续章节',
    '这里的正文必须被正确切分为独立章节且 heading 保留为叶子标题。'
  ].join('\n')

  const maxTokens = 90
  const chunks = chunkMarkdownEntry({ markdown: md, maxTokens, overlapTokens: 15 })
  const summaryChunk = chunks.find((c) => c.isSummary)
  assert.ok(summaryChunk)
  assert.ok(
    estimateTokens(summaryChunk.text) <= maxTokens,
    `expected summaryText tokens <= ${maxTokens}, got ${estimateTokens(summaryChunk.text)}`
  )

  const followChunk = chunks.find((c) => c.heading === '后续章节')
  assert.ok(followChunk, 'expected ## 后续章节 to be parsed as its own heading chunk after single-line fence')
  assert.match(followChunk.text, /必须被正确切分/)
})

test('quantizeInt8 preserves cosine similarity within 0.01 error on 768-dim normalized vectors', () => {
  const a = new Float32Array(768)
  const b = new Float32Array(768)
  for (let i = 0; i < 768; i++) {
    a[i] = Math.sin(i * 0.13)
    b[i] = Math.sin(i * 0.13 + 0.4)
  }
  const na = l2Normalize(a)
  const nb = l2Normalize(b)
  let exactDot = 0
  for (let i = 0; i < 768; i++) exactDot += na[i] * nb[i]

  const q = quantizeInt8(nb)
  assert.equal(q.data.byteLength, 768)
  const approx = cosineSimilarityInt8(na, q.data, 0, 768, q.scale)
  assert.ok(Math.abs(exactDot - approx) < 0.01, `expected error < 0.01, got ${Math.abs(exactDot - approx)}`)
})
