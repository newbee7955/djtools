# 豆角 AI 知识库 — 阶段三（M4 向量索引、混合检索与知识库搜索插件）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver M4 — the `kb-worker` `utilityProcess` indexing engine (`node:sqlite` + FTS5 + `Intl.Segmenter` Chinese segmentation + Markdown structural chunker + int8 quantized vectors + local `bge-base-zh-v1.5` embedder with on-demand download/import + incremental watcher), hybrid RRF search, `markdown-editor` knowledge-base workspace switching / open-file-at-heading intent / external-change detection, and the official `knowledge-base` plugin UI (搜索 / 收录记录 / 设置).

**Architecture:** All CPU-intensive indexing, embedding, SQLite storage (`.kb/index.sqlite`), directory watching, and hybrid search run inside an Electron `utilityProcess` (`apps/host/src/main/kb/worker/kb-worker.ts`) with zero network access. Pure-TS worker modules (`segment.ts`, `chunker.ts`, `quantize.ts`, `store.ts`, `search.ts`, `watcher.ts`, `embedder.ts`) contain zero Electron imports so every unit test, 50-query Chinese recall@5 benchmark, and 50k-chunk latency test runs natively on Node 24 (`node --test`). The host main process (`KbService` + `KbWorkerClient` + `EmbeddingModels`) manages model downloads, worker crash-limit circuit breaking, `plugin:kb:*` IPC (gated strictly to `knowledge-base`), and cross-plugin navigation intents to `markdown-editor`.

**Tech Stack:** Electron 45.6.0 (`utilityProcess`), Node 24.11.1 (`node:sqlite` `DatabaseSync` + FTS5, `Intl.Segmenter`), `@huggingface/transformers` (ONNX Runtime Web WASM, `bge-base-zh-v1.5` int8 768d), TypeScript 5.7, React 18, Tailwind CSS 3, Vite 7, `electron-vite` 5.

## Global Constraints

- Design spec: `docs/superpowers/specs/2026-12-06-knowledge-base-design.md` (Sections 7, 8, 12, 13, 15 — M4).
- Built on top of M0+M1 (`1265096`) and M2+M3 (`feat/kb-m2-m3-ingest`, `3126b84`).
- SQLite engine: Node 24 built-in `node:sqlite` (`DatabaseSync`, verified in M0 in both Node 24 and Electron 45 `utilityProcess`), stored at `<知识库>/.kb/index.sqlite`.
- Index scope: all `.md` files under `<知识库>`, excluding `.kb/`, `assets/`, hidden directories (leading `.`), and symlinks.
- Embedding model: `bge-base-zh-v1.5` int8 (768 dims, 512 token max), CLS pooling + L2 normalization. Official query prefix `'为这个句子生成表示以用于检索相关文章：'` is prepended ONLY to search queries, NEVER to document chunks. Model is downloaded on demand with SHA-256 verification and domestic mirror fallback, supports local file/zip import, and unloads after 5 minutes idle.
- Chunking: Markdown heading hierarchy, `<= ~400` tokens per chunk, `~50` token overlap, keep fenced code blocks intact where possible, split tables by row repeating header + separator, prepend `标题 / 空间 / 分类 / 小节` to chunk embedding text, plus 1 dedicated summary chunk per document (`isSummary: true`).
- Vector storage & search: int8 scalar quantization (768 bytes/chunk) loaded into memory; vector top-50 + FTS5 (`Intl.Segmenter('zh')` + `unicode61`) BM25 top-50 -> RRF (`k = 60`) -> superseded penalty (`× 0.5`) -> per-document aggregation (max chunk score, up to 3 snippets) -> metadata filters -> top-20. When embedding model is not ready, search degrades gracefully to FTS-only with a UI notice.
- Incremental updates: startup scan compares `(mtime, size)` then `contentHash`; runtime `fs.watch` uses 2s debounce; edited documents reuse existing chunk vectors whenever `textHash` is unchanged; priority queue (`ingest` > `edit` > `rebuild`, pause/resume supported).
- Crash & corruption handling: SQLite `PRAGMA integrity_check` failure renames corrupt file to `.corrupt.<ts>` and triggers full rebuild; worker crashes auto-restart with backoff, pausing indexing after 3 crashes in 5 minutes without blocking ingestion.
- Performance targets: 50,000 chunks search p95 `< 300ms`; newly ingested entry searchable within `3s` (excluding AI time).
- Security: `plugin:kb:*` management/search channels strictly gated to `id === 'knowledge-base' && publisher === 'doujiao-official'` (`knowledge.base`); `markdown-editor` gains read/write workspace access to `'knowledge-base'` root (excluding `.kb/` and `assets/`).
- All relative imports between pure-TS host/shared modules (`src/main/**`, `src/shared/**`) use explicit `.ts` extensions and `import type`.

---

## File Structure

| Action | Path | Responsibility |
| :--- | :--- | :--- |
| Create | `apps/host/src/main/kb/worker/segment.ts` | `Intl.Segmenter('zh')` word segmentation + safe FTS5 query builder |
| Create | `apps/host/src/main/kb/worker/chunker.ts` | Markdown structural chunker (headings, code blocks, repeating-header tables, summary chunk, `textHash`) |
| Create | `apps/host/src/main/kb/worker/quantize.ts` | L2 normalization, int8 scalar quantization, and fast flat-array int8 cosine similarity |
| Create | `apps/host/tests/kb-chunk-segment-quantize.test.mjs` | Unit tests for segmentation, chunking, code/table preservation, and quantization accuracy |
| Create | `apps/host/src/main/kb/worker/store.ts` | `KbIndexStore` (`node:sqlite`, schema v1, `integrity_check` + `.corrupt` recovery, vector reuse by `textHash`, flat memory vector cache) |
| Create | `apps/host/src/main/kb/worker/search.ts` | `hybridSearch` (int8 vector top-50 + FTS5 top-50 + RRF `k=60` + `0.5x` superseded + doc aggregation + filters + FTS-only fallback) |
| Create | `apps/host/tests/kb-store-search.test.mjs` | Unit & integration tests for SQLite store, corruption recovery, vector reuse, RRF, filters, and 50-query Chinese recall@5 benchmark |
| Modify | `apps/host/package.json` | Add `@huggingface/transformers` |
| Create | `apps/host/src/main/kb/embedding-models.ts` | On-demand `bge-base-zh-v1.5` int8 downloader (HF mirror + official fallback, SHA-256 atomic `.part`, progress, cancel, local import) |
| Create | `apps/host/src/main/kb/worker/embedder.ts` | `LocalBgeEmbedder` (CLS pooling, L2 norm, query prefix, 5m idle unload) + `EmbedderLike` interface |
| Create | `apps/host/tests/kb-embedder.test.mjs` | Unit tests for model download/verify/mirror/import, query prefix, and idle unload |
| Create | `apps/host/src/main/kb/worker/watcher.ts` | `KbIndexCoordinator` (startup scan, 2s debounced `fs.watch`, priority queue, pause/resume, progress snapshots) |
| Create | `apps/host/src/main/kb/worker/kb-worker.ts` | Electron `utilityProcess` entry point (`process.parentPort` RPC dispatcher) |
| Create | `apps/host/src/main/kb/worker-client.ts` | `KbWorkerClient` (`utilityProcess.fork`, typed RPC, crash backoff, 3-in-5m circuit breaker) |
| Modify | `apps/host/electron.vite.config.ts` | Add `kbWorker` entry to main build so `out/main/kbWorker.js` is bundled |
| Create | `apps/host/tests/kb-watcher-worker.test.mjs` | Unit tests for incremental indexing, chunk reuse, priority ordering, pause/resume, and crash circuit breaker |
| Modify | `apps/host/src/main/container/plugin-view.ts` | Extend `showPlugin(pluginId, intent?)` with buffered `plugin:lifecycle:intent` delivery |
| Modify | `apps/host/src/main/services/workspace-path.ts` & `workspace-service.ts` | Authorize `markdown-editor` to access `'knowledge-base'` workspace root (excluding `.kb/` & `assets/`) |
| Modify | `packages/plugin-sdk/src/types.ts` & `apps/host/src/preload/plugin.ts` | Add `PluginIntent`, `sdk.lifecycle.onIntent`, and full `sdk.kb.*` API |
| Modify | `plugins/markdown-editor/src/App.tsx` | Add「我的笔记 / 知识库」workspace toggle, `open-file` intent + heading scroll, and external-modification banner |
| Create | `apps/host/tests/kb-workspace-intent.test.mjs` | Unit tests for `ownWorkspace` authorization, KB workspace listing exclusions, and intent buffering |
| Modify | `apps/host/src/shared/kb.ts`, `main/kb/kb-service.ts`, `plugin-policy.ts`, `plugin-sender.ts`, `bridge.ts` | Wire full `plugin:kb:*` IPC (search, status, config, jobs, reprocess, undo, open-entry, index control, model download/import) + auto-index on write |
| Create | `apps/host/tests/kb-ipc-policy.test.mjs` | Unit tests for `knowledge.base` vs `knowledge.base.ingest` enforcement and all new IPC argument shapes |
| Create | `plugins/knowledge-base/*` | Official `knowledge-base` plugin (`manifest.json` + React/Tailwind UI: 搜索 / 收录记录 / 设置) |
| Create | `apps/host/tests/kb-benchmark.test.mjs` | 50,000-chunk int8 cosine search latency test (`p95 < 300ms`) + 50-query Chinese recall@5 test |

---

### Task 1: Chinese Segmentation, Markdown Structural Chunker & int8 Quantization

**Files:**
- Create: `apps/host/src/main/kb/worker/segment.ts`
- Create: `apps/host/src/main/kb/worker/chunker.ts`
- Create: `apps/host/src/main/kb/worker/quantize.ts`
- Test: `apps/host/tests/kb-chunk-segment-quantize.test.mjs`

**Interfaces:**
- Consumes: `../entry-writer.ts` (`parseEntryMarkdown`)
- Produces:
  - `segmentZh(text: string): string` & `buildFtsQuery(query: string): string` in `segment.ts`
  - `ChunkItem` (`ord`, `heading`, `text`, `embedText`, `textHash`, `isSummary`) & `chunkMarkdownEntry(input): ChunkItem[]` in `chunker.ts`
  - `l2Normalize(vec: Float32Array): Float32Array`, `quantizeInt8(vec: Float32Array): { scale: number; data: Int8Array }`, `cosineSimilarityInt8(queryNorm: Float32Array, data: Int8Array, offset: number, dims: number, scale: number): number` in `quantize.ts`

- [ ] **Step 1: Write failing unit tests**

Create `apps/host/tests/kb-chunk-segment-quantize.test.mjs`:

```javascript
import test from 'node:test'
import assert from 'node:assert/strict'
import { segmentZh, buildFtsQuery } from '../src/main/kb/worker/segment.ts'
import { chunkMarkdownEntry, estimateTokens } from '../src/main/kb/worker/chunker.ts'
import { l2Normalize, quantizeInt8, cosineSimilarityInt8 } from '../src/main/kb/worker/quantize.ts'

test('segmentZh and buildFtsQuery tokenize Chinese/English safely and strip FTS operators', () => {
  const seg = segmentZh('React 18 并发渲染与知识库索引')
  assert.match(seg, /react/)
  assert.match(seg, /并发/)
  const fts = buildFtsQuery('并发渲染 "OR" NOT (test)')
  assert.equal(fts.includes('OR'), false)
  assert.match(fts, /"并发"/)
  assert.match(fts, /"test"/)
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-chunk-segment-quantize.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 3: Implement `segment.ts`, `chunker.ts`, and `quantize.ts`**

Create `apps/host/src/main/kb/worker/segment.ts`:

```typescript
const zhSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })

export function segmentZhTokens(text: string): string[] {
  if (!text) return []
  const tokens: string[] = []
  for (const seg of zhSegmenter.segment(text)) {
    if (!seg.isWordLike) continue
    const token = seg.segment.trim().toLowerCase()
    if (token) tokens.push(token)
  }
  return tokens
}

export function segmentZh(text: string): string {
  return segmentZhTokens(text).join(' ')
}

export function buildFtsQuery(query: string): string {
  const tokens = segmentZhTokens(query)
  if (tokens.length === 0) return ''
  const unique = [...new Set(tokens)].slice(0, 24)
  return unique.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ')
}
```

Create `apps/host/src/main/kb/worker/quantize.ts`:

```typescript
export function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0
  for (let i = 0; i < vec.length; i += 1) {
    sumSq += vec[i] * vec[i]
  }
  const out = new Float32Array(vec.length)
  if (sumSq === 0) return out
  const inv = 1 / Math.sqrt(sumSq)
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = vec[i] * inv
  }
  return out
}

export function quantizeInt8(normalizedVec: Float32Array): { scale: number; data: Int8Array } {
  let maxAbs = 0
  for (let i = 0; i < normalizedVec.length; i += 1) {
    const a = Math.abs(normalizedVec[i])
    if (a > maxAbs) maxAbs = a
  }
  const data = new Int8Array(normalizedVec.length)
  if (maxAbs === 0) return { scale: 0, data }
  const scale = maxAbs / 127
  const invScale = 127 / maxAbs
  for (let i = 0; i < normalizedVec.length; i += 1) {
    const v = Math.round(normalizedVec[i] * invScale)
    data[i] = v > 127 ? 127 : v < -127 ? -127 : v
  }
  return { scale, data }
}

export function cosineSimilarityInt8(
  queryNorm: Float32Array,
  matrix: Int8Array,
  offset: number,
  dims: number,
  scale: number
): number {
  if (scale === 0) return 0
  let dot = 0
  for (let i = 0; i < dims; i += 1) {
    dot += queryNorm[i] * matrix[offset + i]
  }
  return dot * scale
}
```

Create `apps/host/src/main/kb/worker/chunker.ts`:

```typescript
import { createHash } from 'node:crypto'
import { parseEntryMarkdown } from '../entry-writer.ts'

export interface ChunkItem {
  ord: number
  heading: string
  text: string
  embedText: string
  textHash: string
  isSummary: boolean
}

export interface ChunkMarkdownInput {
  markdown: string
  fallbackTitle?: string
  fallbackSpace?: string
  fallbackCategory?: string
  maxTokens?: number
  overlapTokens?: number
}

export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let nonCjk = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1
    else nonCjk += 1
  }
  return Math.ceil(cjk * 1.1 + nonCjk / 3.5)
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

interface Section {
  heading: string
  lines: string[]
}

function splitByHeadings(body: string): Section[] {
  const lines = body.split(/\r?\n/)
  const sections: Section[] = []
  let current: Section = { heading: '', lines: [] }
  let inFence = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (/^```/.test(trimmed)) {
      inFence = !inFence
      current.lines.push(line)
      continue
    }
    if (!inFence) {
      const m = line.match(/^#{1,6}\s+(.+)$/)
      if (m) {
        if (current.lines.join('\n').trim()) sections.push(current)
        current = { heading: m[1].trim(), lines: [] }
        continue
      }
    }
    current.lines.push(line)
  }
  if (current.lines.join('\n').trim()) sections.push(current)
  return sections
}

interface Block {
  kind: 'code' | 'table' | 'paragraph'
  text: string
}

function splitSectionBlocks(lines: string[]): Block[] {
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      i += 1
      continue
    }
    // Fenced code block
    if (/^```/.test(trimmed)) {
      const buf = [line]
      i += 1
      while (i < lines.length) {
        buf.push(lines[i])
        if (/^```/.test(lines[i].trim())) {
          i += 1
          break
        }
        i += 1
      }
      blocks.push({ kind: 'code', text: buf.join('\n') })
      continue
    }
    // Markdown table (header + separator)
    if (trimmed.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const buf = [line, lines[i + 1]]
      i += 2
      while (i < lines.length && lines[i].trim().includes('|')) {
        buf.push(lines[i])
        i += 1
      }
      blocks.push({ kind: 'table', text: buf.join('\n') })
      continue
    }
    // Regular paragraph
    const buf = [line]
    i += 1
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^```/.test(lines[i].trim()) &&
      !(lines[i].trim().includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]))
    ) {
      buf.push(lines[i])
      i += 1
    }
    blocks.push({ kind: 'paragraph', text: buf.join('\n') })
  }
  return blocks
}

function splitTableByRows(tableText: string, maxTokens: number): string[] {
  const lines = tableText.split(/\r?\n/)
  if (lines.length <= 2) return [tableText]
  const header = `${lines[0]}\n${lines[1]}`
  const headerTokens = estimateTokens(header)
  const chunks: string[] = []
  let cur = [lines[0], lines[1]]
  let curTokens = headerTokens

  for (let i = 2; i < lines.length; i += 1) {
    const rowTokens = estimateTokens(lines[i])
    if (cur.length > 2 && curTokens + rowTokens > maxTokens) {
      chunks.push(cur.join('\n'))
      cur = [lines[0], lines[1], lines[i]]
      curTokens = headerTokens + rowTokens
    } else {
      cur.push(lines[i])
      curTokens += rowTokens
    }
  }
  if (cur.length > 2) chunks.push(cur.join('\n'))
  return chunks.length > 0 ? chunks : [tableText]
}

function splitOversizedParagraph(text: string, maxTokens: number, overlapTokens: number): string[] {
  if (estimateTokens(text) <= maxTokens) return [text]
  const sentences = text.split(/(?<=[。！？.!?\n])\s*/).filter(Boolean)
  const units = sentences.length > 1 ? sentences : [text]
  const out: string[] = []
  let buf = ''

  const flushByCharWindow = (longStr: string) => {
    const approxChars = Math.max(80, Math.floor(maxTokens * 1.6))
    const step = Math.max(40, approxChars - Math.floor(overlapTokens * 1.6))
    for (let start = 0; start < longStr.length; start += step) {
      out.push(longStr.slice(start, start + approxChars).trim())
      if (start + approxChars >= longStr.length) break
    }
  }

  for (const u of units) {
    if (estimateTokens(u) > maxTokens) {
      if (buf.trim()) {
        out.push(buf.trim())
        buf = ''
      }
      flushByCharWindow(u)
      continue
    }
    const candidate = buf ? `${buf}\n${u}` : u
    if (estimateTokens(candidate) > maxTokens && buf.trim()) {
      out.push(buf.trim())
      const overlapChars = Math.floor(overlapTokens * 1.6)
      const tail = overlapChars > 0 ? buf.slice(-overlapChars).trim() : ''
      buf = tail ? `${tail}\n${u}` : u
    } else {
      buf = candidate
    }
  }
  if (buf.trim()) out.push(buf.trim())
  return out
}

export function chunkMarkdownEntry(input: ChunkMarkdownInput): ChunkItem[] {
  const maxTokens = input.maxTokens ?? 400
  const overlapTokens = input.overlapTokens ?? 50
  let frontMatter: Record<string, unknown> = {}
  let body = input.markdown
  try {
    const parsed = parseEntryMarkdown(input.markdown)
    frontMatter = parsed.frontMatter
    body = parsed.body
  } catch {
    body = input.markdown
  }

  const title = (typeof frontMatter.title === 'string' && frontMatter.title.trim()) || input.fallbackTitle || '未命名条目'
  const space = (typeof frontMatter.space === 'string' && frontMatter.space.trim()) || input.fallbackSpace || ''
  const category = (typeof frontMatter.category === 'string' && frontMatter.category.trim()) || input.fallbackCategory || ''
  const tags = Array.isArray(frontMatter.tags) ? frontMatter.tags.filter((t): t is string => typeof t === 'string') : []

  const headerParts = [title, space, category].filter(Boolean)
  const makeContextPrefix = (heading: string) => [...headerParts, heading].filter(Boolean).join(' / ')

  const sections = splitByHeadings(body)
  const chunks: ChunkItem[] = []
  let ord = 0

  // 1. Dedicated summary chunk (title + tags + blockquote summary + key points / solution highlights)
  const summaryLines: string[] = [`标题：${title}`]
  if (tags.length > 0) summaryLines.push(`标签：${tags.join(', ')}`)
  const quoteMatch = body.match(/^>\s*\*\*摘要\*\*[：:]\s*(.+)$/m)
  if (quoteMatch) summaryLines.push(`摘要：${quoteMatch[1].trim()}`)
  for (const sec of sections) {
    if (['要点', '解决方案', '结论或感想', '适用场景', '内容'].includes(sec.heading)) {
      const snippet = sec.lines.join('\n').trim().slice(0, 300)
      if (snippet && snippet !== '无') summaryLines.push(`${sec.heading}：${snippet}`)
    }
  }
  const summaryText = summaryLines.join('\n').trim()
  if (summaryText) {
    const embedText = `${makeContextPrefix('摘要')}\n${summaryText}`
    chunks.push({
      ord: ord++,
      heading: '摘要',
      text: summaryText,
      embedText,
      textHash: sha256(embedText),
      isSummary: true
    })
  }

  // 2. Structural content chunks
  for (const sec of sections) {
    const blocks = splitSectionBlocks(sec.lines)
    const prefix = makeContextPrefix(sec.heading)
    const prefixTokens = estimateTokens(prefix) + 4
    const budget = Math.max(80, maxTokens - prefixTokens)

    let currentTexts: string[] = []
    let currentTokens = 0

    const flush = () => {
      const text = currentTexts.join('\n\n').trim()
      if (!text) return
      const embedText = `${prefix}\n${text}`
      chunks.push({
        ord: ord++,
        heading: sec.heading,
        text,
        embedText,
        textHash: sha256(embedText),
        isSummary: false
      })
      currentTexts = []
      currentTokens = 0
    }

    for (const block of blocks) {
      if (block.kind === 'table') {
        const tableParts = splitTableByRows(block.text, budget)
        for (const tp of tableParts) {
          const tTokens = estimateTokens(tp)
          if (currentTexts.length > 0 && currentTokens + tTokens > budget) flush()
          currentTexts.push(tp)
          currentTokens += tTokens
          if (tableParts.length > 1) flush()
        }
        continue
      }
      if (block.kind === 'code') {
        const cTokens = estimateTokens(block.text)
        if (currentTexts.length > 0 && currentTokens + cTokens > budget) flush()
        currentTexts.push(block.text)
        currentTokens += cTokens
        if (cTokens >= budget) flush()
        continue
      }
      const paraParts = splitOversizedParagraph(block.text, budget, overlapTokens)
      for (const pp of paraParts) {
        const pTokens = estimateTokens(pp)
        if (currentTexts.length > 0 && currentTokens + pTokens > budget) {
          const prevText = currentTexts[currentTexts.length - 1]
          flush()
          const overlapChars = Math.floor(overlapTokens * 1.6)
          if (overlapChars > 0 && prevText.length > 0 && paraParts.length === 1) {
            const tail = prevText.slice(-overlapChars).trim()
            if (tail && estimateTokens(tail) + pTokens <= budget) {
              currentTexts.push(tail)
              currentTokens += estimateTokens(tail)
            }
          }
        }
        currentTexts.push(pp)
        currentTokens += pTokens
      }
    }
    flush()
  }

  return chunks
}
```

- [ ] **Step 4: Run tests and typecheck**

Run:
```powershell
node --test apps/host/tests/kb-chunk-segment-quantize.test.mjs
npm run typecheck:node -w apps/host
```
Expected: PASS (3/3), typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/worker/segment.ts apps/host/src/main/kb/worker/chunker.ts apps/host/src/main/kb/worker/quantize.ts apps/host/tests/kb-chunk-segment-quantize.test.mjs
git commit -m "feat(kb): add Chinese segmenter, structural Markdown chunker, and int8 quantizer"
```

---

### Task 2: SQLite Index Store & Hybrid Search Engine (`worker/store.ts`, `worker/search.ts`)

**Files:**
- Create: `apps/host/src/main/kb/worker/store.ts`
- Create: `apps/host/src/main/kb/worker/search.ts`
- Test: `apps/host/tests/kb-store-search.test.mjs`

**Interfaces:**
- Consumes: `./segment.ts`, `./chunker.ts`, `./quantize.ts`, `node:sqlite` (`DatabaseSync`)
- Produces:
  - `KB_INDEX_SCHEMA_VERSION = 1`, `KB_CHUNKER_VERSION = 1`, `KbIndexStore` (`open`, `close`, `getMeta`, `needsRebuild`, `getDocumentByPath`, `listDocumentStamps`, `getReusableVectors`, `upsertDocument`, `deleteDocument`, `loadVectorCache`, `ftsSearch`, `getStats`)
  - `VectorMemoryCache` (`chunkIds: Int32Array`, `docIds: Int32Array`, `scales: Float32Array`, `matrix: Int8Array`, `dims: number`, `count: number`)
  - `KbSearchFilters`, `KbSearchHit`, `KbSearchResponse`, `hybridSearch(store, vectorCache, params)`

- [ ] **Step 1: Write failing tests covering SQLite store, corruption recovery, vector reuse, superseded 0.5x penalty, FTS-only fallback, and RRF hybrid search**

Create `apps/host/tests/kb-store-search.test.mjs` testing:
1. Opening `.kb/index.sqlite`, `upsertDocument`, chunk vector reuse (`getReusableVectors` returns old vectors for unchanged `textHash`), and `deleteDocument` cascading cleanly to `chunks`, `chunks_fts`, and `vectors`.
2. Corrupt SQLite file detection via `PRAGMA integrity_check`: corrupt bytes are renamed to `index.sqlite.corrupt.*` and a fresh valid DB is created with `recoveredFromCorruption === true`.
3. `hybridSearch`: RRF (`k=60`) combines vector + FTS hits, applies `× 0.5` to `status === 'superseded'` docs, aggregates max 3 snippets per doc, filters by `space`/`categoryPrefix`/`type`/`tags`/`privacy`/`excludePrivate`, and falls back to FTS-only when `queryVector` is `null`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-store-search.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 3: Implement `apps/host/src/main/kb/worker/store.ts` and `apps/host/src/main/kb/worker/search.ts`**

Implement `store.ts` using `DatabaseSync` from `node:sqlite` with:
- Tables: `meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)`, `documents(...)` matching Spec Section 7.4, `chunks(id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id INTEGER NOT NULL, ord INTEGER NOT NULL, heading TEXT NOT NULL, text TEXT NOT NULL, segmented TEXT NOT NULL, text_hash TEXT NOT NULL, is_summary INTEGER NOT NULL)`, `chunks_fts USING fts5(segmented, content='chunks', content_rowid='id', tokenize='unicode61')` with `AFTER INSERT`/`AFTER DELETE`/`AFTER UPDATE` triggers keeping FTS5 synced automatically, and `vectors(chunk_id INTEGER PRIMARY KEY, scale REAL NOT NULL, data BLOB NOT NULL)`.
- `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL`, `PRAGMA integrity_check` on open; on corruption rename DB (+ `-wal`/`-shm` cleanup) to `.corrupt.<timestamp>` and recreate fresh DB.
- `loadVectorCache()` builds packed typed arrays (`chunkIds`, `docIds`, `scales`, `matrix`) so 50k chunks scan in a single tight JS loop without object allocations!

Implement `search.ts` (`hybridSearch`):
- Vector branch (when `queryVector && vectorCache.count > 0`): scans `vectorCache` via `cosineSimilarityInt8`, keeps top 50 chunks.
- FTS branch: `buildFtsQuery(query)` -> `store.ftsSearch(ftsQuery, 50)` ordered by `bm25(chunks_fts) ASC`.
- RRF fusion (`k = 60`): `rrfScore = (vecRank ? 1/(60+vecRank) : 0) + (ftsRank ? 1/(60+ftsRank) : 0)`.
- Join document metadata, apply filters (`space`, `categoryPrefix`, `type`, `tags`, `dateFrom`, `dateTo`, `sourceType`, `privacy`, `excludePrivate`), multiply superseded docs by `0.5`, aggregate per doc (max chunk score + up to 3 snippets ordered by chunk score), return top `limit` (default 20) + `mode: 'hybrid' | 'fts-only'`.

- [ ] **Step 4: Run tests and typecheck**

Run:
```powershell
node --test apps/host/tests/kb-store-search.test.mjs
npm run typecheck:node -w apps/host
```
Expected: PASS cleanly, typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/worker/store.ts apps/host/src/main/kb/worker/search.ts apps/host/tests/kb-store-search.test.mjs
git commit -m "feat(kb): add node:sqlite index store with corruption recovery and RRF hybrid search"
```

---

### Task 3: Local `bge-base-zh-v1.5` Embedding Model Manager & Embedder

**Files:**
- Modify: `apps/host/package.json` (install `@huggingface/transformers`)
- Create: `apps/host/src/main/kb/embedding-models.ts`
- Create: `apps/host/src/main/kb/worker/embedder.ts`
- Test: `apps/host/tests/kb-embedder.test.mjs`

**Interfaces:**
- Consumes: `yauzl`, `./quantize.ts` (`l2Normalize`)
- Produces:
  - `BGE_MODEL_ID = 'bge-base-zh-v1.5'`, `BGE_DIMS = 768`, `BGE_QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：'`
  - `EmbeddingModelManager` (`getStatus`, `download`, `cancel`, `importLocal`, `isReady`, `getModelDir`) in `embedding-models.ts`
  - `EmbedderLike` (`modelId`, `dims`, `embedDocuments(texts)`, `embedQuery(query)`, `dispose()`) & `LocalBgeEmbedder` in `worker/embedder.ts`

- [ ] **Step 1: Install `@huggingface/transformers` into `apps/host`**

Run: `npm install -w apps/host @huggingface/transformers`
Expected: Exits 0 cleanly.

- [ ] **Step 2: Write failing unit tests (`apps/host/tests/kb-embedder.test.mjs`)**

Test:
1. `EmbeddingModelManager`: downloads required files (`onnx/model_quantized.onnx`, `tokenizer.json`, `tokenizer_config.json`, `config.json`) via injected `fetchImpl`, verifies SHA-256 (or size + non-empty check when manifest provides SHA-256), falls back from primary mirror (`https://hf-mirror.com/...`) to secondary (`https://huggingface.co/...`) when primary returns 503, writes atomically via `.part` + `rename`, supports cancellation, and supports local zip/folder import.
2. `LocalBgeEmbedder`: prepends `BGE_QUERY_PREFIX` ONLY on `embedQuery()` (never `embedDocuments()`), applies CLS pooling + L2 normalization via injected pipeline factory in unit tests, and releases pipeline after `idleUnloadMs` timeout!

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-embedder.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 4: Implement `embedding-models.ts` and `worker/embedder.ts`**

Implement `embedding-models.ts` mirroring `album-models.ts` (temp `.part` streaming download, optional SHA-256 check, mirror fallback, progress callbacks, abort signal, local ZIP or directory import with `zip-guard` check).
Implement `worker/embedder.ts`:
- `LocalBgeEmbedder` loads `@huggingface/transformers` lazily on first embed call with `env.allowRemoteModels = false`, `env.allowLocalModels = true`, `env.localModelPath = modelsBaseDir`, `pipeline('feature-extraction', BGE_MODEL_ID, { dtype: 'q8' })`, runs `{ pooling: 'cls', normalize: true }`, and resets an idle timer (`idleUnloadMs = 5 * 60_000`) that disposes the pipeline when idle.

- [ ] **Step 5: Run tests and typecheck**

Run:
```powershell
node --test apps/host/tests/kb-embedder.test.mjs
npm run typecheck:node -w apps/host
```
Expected: PASS cleanly, typecheck exits 0.

- [ ] **Step 6: Commit**

```bash
git add apps/host/package.json package-lock.json apps/host/src/main/kb/embedding-models.ts apps/host/src/main/kb/worker/embedder.ts apps/host/tests/kb-embedder.test.mjs
git commit -m "feat(kb): add on-demand bge-base-zh-v1.5 model manager and local embedder"
```

---

### Task 4: Incremental Watcher, `kb-worker` utilityProcess & `KbWorkerClient`

**Files:**
- Create: `apps/host/src/main/kb/worker/watcher.ts`
- Create: `apps/host/src/main/kb/worker/kb-worker.ts`
- Create: `apps/host/src/main/kb/worker-client.ts`
- Modify: `apps/host/electron.vite.config.ts` (add `kbWorker` entry to `main.build.rollupOptions.input`)
- Test: `apps/host/tests/kb-watcher-worker.test.mjs`

**Interfaces:**
- Consumes: `./store.ts`, `./chunker.ts`, `./quantize.ts`, `./search.ts`, `./embedder.ts`, `../entry-writer.ts`
- Produces:
  - `KbIndexCoordinator` (`start`, `stop`, `enqueue`, `rebuildAll`, `pause`, `resume`, `search`, `getStatus`) in `watcher.ts`
  - `KbWorkerClient` (`start`, `stop`, `search`, `enqueueFile`, `rebuildAll`, `pause`, `resume`, `getStatus`, `onProgress`) in `worker-client.ts`

- [ ] **Step 1: Write failing unit tests (`apps/host/tests/kb-watcher-worker.test.mjs`)**

Test:
1. `KbIndexCoordinator` startup scan indexes all `.md` files excluding `.kb/`, `assets/`, and hidden dirs; re-running scan with unchanged files calls `embedDocuments` 0 times!
2. Editing 1 paragraph of an existing `.md` file calls `embedDocuments` ONLY for the changed chunk (`textHash` reuse for unchanged chunks!).
3. Priority ordering: `'ingest'` tasks preempt queued `'rebuild'` tasks; `pause()` halts background rebuild while `'resume()'` continues.
4. `KbWorkerClient` crash recovery circuit breaker: after 3 crashes within 5 minutes, marks indexing paused with error status instead of crash-looping!

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-watcher-worker.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 3: Implement `watcher.ts`, `kb-worker.ts`, `worker-client.ts`, and update `apps/host/electron.vite.config.ts`**

- In `watcher.ts`: startup scan comparing `(mtimeMs, size)` then SHA-256 `contentHash`; `fs.watch(rootDir, { recursive: true })` with `debounceMs` (default `2000ms`); priority queue (`ingest` = 0, `edit` = 1, `rebuild` = 2); graceful FTS-only indexing when embedder is unavailable (`modelReady: false`), upgrading vectors once model is ready; emits `KbIndexProgress` snapshots.
- In `kb-worker.ts`: `process.parentPort.on('message', ...)` RPC router handling `init`, `search`, `enqueue`, `rebuild`, `pause`, `resume`, `status`, `reload-model`, `shutdown`, and forwarding progress notifications back to host.
- In `worker-client.ts`: pure-TS testable state/backoff/circuit-breaker logic + Electron `utilityProcess.fork(join(__dirname, 'kbWorker.js'))` wrapper; 3 crashes in 5 min -> pause indexing with user-facing warning while keeping ingestion unaffected.
- In `apps/host/electron.vite.config.ts`: configure `main.build.rollupOptions.input` with `{ index: resolve('src/main/index.ts'), kbWorker: resolve('src/main/kb/worker/kb-worker.ts') }` (ensuring `out/main/index.js` and `out/main/kbWorker.js` both build cleanly).

- [ ] **Step 4: Run tests, typecheck, and host build**

Run:
```powershell
node --test apps/host/tests/kb-watcher-worker.test.mjs
npm run typecheck -w apps/host
npm run build -w apps/host
```
Expected: PASS cleanly, `out/main/kbWorker.js` emitted cleanly.

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/worker/watcher.ts apps/host/src/main/kb/worker/kb-worker.ts apps/host/src/main/kb/worker-client.ts apps/host/electron.vite.config.ts apps/host/tests/kb-watcher-worker.test.mjs
git commit -m "feat(kb): add incremental index coordinator, utilityProcess kb-worker, and resilient worker client"
```

---

### Task 5: Cross-Plugin Open Intent & `markdown-editor` Knowledge Base Workspace

**Files:**
- Modify: `packages/plugin-sdk/src/types.ts`
- Modify: `apps/host/src/main/container/plugin-view.ts`
- Modify: `apps/host/src/main/services/workspace-path.ts`
- Modify: `apps/host/src/main/services/workspace-service.ts`
- Modify: `apps/host/src/preload/plugin.ts`
- Modify: `apps/host/src/main/kb/kb-service.ts` (wire `onOpenEntry` -> `showPlugin('markdown-editor', intent)`)
- Modify: `plugins/markdown-editor/src/App.tsx`
- Test: `apps/host/tests/kb-workspace-intent.test.mjs`

**Interfaces:**
- Produces:
  - `PluginIntent = { type: 'open-file'; root: 'knowledge-base' | 'markdown-editor'; path: string; heading?: string }`
  - `PluginViewContainerManager.showPlugin(pluginId: string, intent?: PluginIntent)`
  - `sdk.lifecycle.onIntent(cb: (intent: PluginIntent) => void): () => void`
  - `ownWorkspace('markdown-editor', 'knowledge-base') === 'knowledge-base'`
  - `markdown-editor` workspace switcher（「我的笔记 / 知识库」）, `open-file` intent + heading jump, and external-modification reload banner

- [ ] **Step 1: Write failing unit tests (`apps/host/tests/kb-workspace-intent.test.mjs`)**

Test:
1. `ownWorkspace('markdown-editor', 'knowledge-base')` returns `'knowledge-base'`; `ownWorkspace('notepad', 'knowledge-base')` and `ownWorkspace('other', 'knowledge-base')` throw `'工作区未获授权'`.
2. `WorkspaceService` listing `'knowledge-base'` excludes `.kb` and `assets` directories.
3. Intent delivery queue helper buffers an intent until plugin frame finishes loading, then flushes once (and delivers immediately when already loaded).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-workspace-intent.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement cross-plugin intent, KB workspace scope, and `markdown-editor` upgrades**

- Update `ownWorkspace` in `apps/host/src/main/services/workspace-path.ts` so `id === 'markdown-editor' && requested === 'knowledge-base'` returns `'knowledge-base'`.
- Update `WorkspaceService` in `apps/host/src/main/services/workspace-service.ts`: register dynamic root resolver for `'knowledge-base'` (set by `KbService` / defaulting to `<Documents>/豆角知识库`), and skip `.kb` / `assets` folders in `listFiles('knowledge-base', ...)`.
- Extend `PluginViewContainerManager.showPlugin(pluginId, intent?)` to buffer `pendingIntent` until `did-finish-load` and emit `plugin:lifecycle:intent`.
- Expose `sdk.lifecycle.onIntent` in `packages/plugin-sdk/src/types.ts` and `apps/host/src/preload/plugin.ts`.
- Update `plugins/markdown-editor/src/App.tsx`:
  - Add `activeScope` state (`'markdown-editor' | 'knowledge-base'`) with a clean two-pill toggle「我的笔记 / 知识库」.
  - Subscribe to `sdk.lifecycle?.onIntent`: switch scope, open file (including nested relative paths like `开发/前端/React/2026-12-06-xxx.md`), and scroll matching heading into view in Vditor.
  - Add external-modification detection (on `plugin:lifecycle:shown` and window `focus`, compare `readFile` content against `lastKnownDiskContentRef.current` — if different, show a clean top banner「文件已被外部修改」with「重新加载」and「忽略」buttons!).

- [ ] **Step 4: Run tests, typecheck, and builds**

Run:
```powershell
node --test apps/host/tests/kb-workspace-intent.test.mjs
npm run typecheck -w apps/host
npm run build -w apps/host
npm run build -w plugins/markdown-editor
```
Expected: PASS cleanly, `markdown-editor` builds with 0 errors.

- [ ] **Step 5: Commit**

```bash
git add packages/plugin-sdk/src/types.ts apps/host/src/main/container/plugin-view.ts apps/host/src/main/services/workspace-path.ts apps/host/src/main/services/workspace-service.ts apps/host/src/preload/plugin.ts apps/host/src/main/kb/kb-service.ts plugins/markdown-editor/src/App.tsx apps/host/tests/kb-workspace-intent.test.mjs
git commit -m "feat(kb): add cross-plugin open-file intent and markdown-editor KB workspace support"
```

---

### Task 6: Host Full `plugin:kb:*` IPC, SDK API & Auto-Indexing Integration

**Files:**
- Modify: `apps/host/src/shared/kb.ts` (add search, status, index progress, model status types)
- Modify: `packages/plugin-sdk/src/types.ts` (expand `KbPluginApi` with search/status/config/jobs/model/index/openEntry/onProgress)
- Modify: `apps/host/src/main/kb/kb-service.ts` (integrate `KbWorkerClient` + `EmbeddingModelManager` + `onEntryWritten` -> `workerClient.enqueueFile(relPath, 'ingest')`)
- Modify: `apps/host/src/main/ipc/plugin-policy.ts` (register all `plugin:kb:*` management/search channels under `knowledge.base` + argument shapes)
- Modify: `apps/host/src/main/ipc/bridge.ts` (wire all `plugin:kb:*` handlers + push `plugin:kb:progress` events to `knowledge-base` view)
- Modify: `apps/host/src/preload/plugin.ts` (expose full `sdk.kb.*` API)
- Test: `apps/host/tests/kb-ipc-policy.test.mjs`

**Interfaces:**
- Produces: Complete `window.doujiaoSDK.kb.*` contract (`search`, `getStatus`, `updateConfig`, `selectDirectory`, `openExistingDirectory`, `listJobs`, `listPendingEntries`, `reprocessEntry`, `undoJob`, `openEntry`, `captureClipboard`, `captureScreenshot`, `rebuildIndex`, `pauseIndex`, `resumeIndex`, `downloadModel`, `cancelModelDownload`, `importModel`, `onProgress`, plus existing `ingestText`, `ingestImage`, `ingestFile`).

- [ ] **Step 1: Write failing policy & argument-shape tests (`apps/host/tests/kb-ipc-policy.test.mjs`)**

Test that:
- All management/search channels (`plugin:kb:search`, `get-status`, `update-config`, `select-directory`, `open-existing-directory`, `list-jobs`, `list-pending-entries`, `reprocess-entry`, `undo-job`, `open-entry`, `capture-clipboard`, `capture-screenshot`, `rebuild-index`, `pause-index`, `resume-index`, `download-model`, `cancel-model-download`, `import-model`) require `knowledge.base` AND strictly `id === 'knowledge-base' && publisher === 'doujiao-official'`.
- `clipboard-history` / `screen-pin` (with `knowledge.base.ingest`) are DENIED from calling `plugin:kb:search`, `update-config`, `open-entry`, etc., and ALLOWED only on `ingest-text` / `ingest-image`.
- Argument shapes reject malformed search filters, non-string paths, or oversized queries.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-ipc-policy.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Wire `KbWorkerClient` + `EmbeddingModelManager` into `KbService` and register all `plugin:kb:*` IPC & SDK methods**

- When `KbService.init()` runs: start `KbWorkerClient`, sync `WorkspaceService` `'knowledge-base'` root, and on every `onEntryWritten(relPath)` call `workerClient.enqueueFile(relPath, 'ingest')` so new items are indexed immediately (< 3s).
- When `EmbeddingModelManager` finishes download or local import, notify `KbWorkerClient` to load the model and re-index any FTS-only chunks that are missing vectors!
- Register all `plugin:kb:*` channels in `plugin-policy.ts`, `bridge.ts`, `preload/plugin.ts`, and `packages/plugin-sdk/src/types.ts`.

- [ ] **Step 4: Run tests, typecheck, and host build**

Run:
```powershell
node --test apps/host/tests/kb-*.test.mjs apps/host/tests/disk-cleaner-policy.test.mjs
npm run typecheck -w apps/host
npm run build -w apps/host
```
Expected: All tests PASS, typecheck & host build exit 0.

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/shared/kb.ts packages/plugin-sdk/src/types.ts apps/host/src/main/kb/kb-service.ts apps/host/src/main/ipc/plugin-policy.ts apps/host/src/main/ipc/bridge.ts apps/host/src/preload/plugin.ts apps/host/tests/kb-ipc-policy.test.mjs
git commit -m "feat(kb): wire kb-worker indexing, model manager, and full plugin:kb IPC/SDK surface"
```

---

### Task 7: Official `knowledge-base` Plugin UI (搜索 / 收录记录 / 设置) & 50k/50-Query Benchmarks

**Files:**
- Create: `plugins/knowledge-base/manifest.json`
- Create: `plugins/knowledge-base/package.json`
- Create: `plugins/knowledge-base/tsconfig.json`
- Create: `plugins/knowledge-base/vite.config.ts`
- Create: `plugins/knowledge-base/postcss.config.js`
- Create: `plugins/knowledge-base/tailwind.config.js`
- Create: `plugins/knowledge-base/index.html`
- Create: `plugins/knowledge-base/src/main.tsx`
- Create: `plugins/knowledge-base/src/index.css`
- Create: `plugins/knowledge-base/src/App.tsx`
- Create: `plugins/knowledge-base/src/components/SearchTab.tsx`
- Create: `plugins/knowledge-base/src/components/RecordsTab.tsx`
- Create: `plugins/knowledge-base/src/components/SettingsTab.tsx`
- Create: `apps/host/tests/kb-benchmark.test.mjs`

**Interfaces:**
- Consumes: `window.doujiaoSDK.kb.*` (Task 6)
- Produces: Built official plugin `plugins/knowledge-base/dist/index.html` + automated performance & recall verification (`kb-benchmark.test.mjs`)

- [ ] **Step 1: Write the 50-query Chinese recall@5 & 50k-chunk latency benchmark test**

Create `apps/host/tests/kb-benchmark.test.mjs`:
1. **50,000-chunk int8 cosine search benchmark**: builds a 50,000 × 768 `Int8Array` matrix + scales, runs 20 random normalized queries, asserts `p95 < 300ms` (Spec Section 8 target!).
2. **50-query Chinese recall@5 benchmark**: indexes 50 distinct Chinese KB documents covering 开发/工作/生活 topics with deterministic semantic-hash + FTS embedder, runs 50 natural Chinese queries in `fts-only`, `vector-only`, and `hybrid` modes, and asserts `hybrid` `recall@5 >= 0.85`!

- [ ] **Step 2: Run benchmark test**

Run: `node --test apps/host/tests/kb-benchmark.test.mjs`
Expected: PASS with measured `p95` well under 300ms and `recall@5 >= 0.85`.

- [ ] **Step 3: Scaffold and implement `plugins/knowledge-base/`**

Create `plugins/knowledge-base/manifest.json`:
```json
{
  "$schema": "https://doujiao.app/schemas/plugin-manifest.v2.json",
  "id": "knowledge-base",
  "publisher": "doujiao-official",
  "name": "知识库",
  "version": "1.0.0",
  "description": "AI 个人知识库：支持多入口自动归类收录、本地 bge-base 向量与中文全文混合检索、条目管理与一键跳转编辑",
  "icon": "📚",
  "engines": {
    "doujiao": ">=1.4.0",
    "pluginApi": "^1.0.0"
  },
  "entrypoints": {
    "ui": "dist/index.html"
  },
  "permissions": [
    {
      "capability": "knowledge.base"
    }
  ]
}
```
Build the clean 3-tab React + Tailwind UI (theme-aware via host theme tokens, matching `plugins/disk-cleaner/`):
- **`SearchTab.tsx`**: search input (Enter or debounced), filter row (空间 / 类型 / 标签 / 隐私 / 日期), FTS-only degradation notice banner when `modelReady === false` with quick link to Settings, result cards showing title, space/category path, type label, highlighted snippet matches, date, `已过时` badge + `已被《xxx》取代` button, click to call `sdk.kb.openEntry(hit.path, snippet.heading)`.
- **`RecordsTab.tsx`**: quick capture toolbar（「收录剪贴板」「截图收录」), pending AI entries section with one-click「补做 AI 归类」, recent ingest jobs list with state badges and 24h「撤销」button.
- **`SettingsTab.tsx`**: KB directory path +「切换目录」/「打开已有知识库」, spaces list (add/remove/defaultPrivacy toggle), shortcuts, max attachment MB threshold, AI processing toggle, Explorer context menu toggle, local `bge-base-zh-v1.5` model download/cancel/import card with live progress bar, index stats (documents / chunks / vectors) + pause / resume / rebuild buttons.

- [ ] **Step 4: Run full verification across host and plugins**

Run:
```powershell
node --test apps/host/tests/kb-*.test.mjs apps/host/tests/ai-service*.test.mjs apps/host/tests/openai-compat.test.mjs apps/host/tests/pin-startup.test.mjs apps/host/tests/disk-cleaner-policy.test.mjs
npm run typecheck -w apps/host
npm run build -w apps/host
npm run build -w plugins/knowledge-base
npm run build -w plugins/markdown-editor
```
Expected: All tests PASS (0 failures), typecheck exits 0, host + `knowledge-base` + `markdown-editor` builds exit 0 cleanly.

- [ ] **Step 5: Commit**

```bash
git add plugins/knowledge-base/ apps/host/tests/kb-benchmark.test.mjs
git commit -m "feat(kb): add official knowledge-base plugin UI and 50k/50-query search benchmarks"
```
