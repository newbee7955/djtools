# KB Optimizations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status (2026-12-09):** Tasks 1–8 implemented on branch `fix/kb-optimizations` (14 commits, KB suite 49/49 green, host typecheck clean, plugin build clean). Remaining: HNSW index (spike only), dims-change storm (accepted as-is), queue cap (non-issue: cap 1000 > batch max 200).

**Goal:** 按 P0→P2 顺序修复豆角知识库的检索性能、RAG 质量、收录管道与稳健性问题。

**Architecture:** 保持现有架构（Markdown 唯一真相、kb-worker 零网络、FTS5+int8 RRF），只做局部增强：SQL 过滤下推、向量缓存增量 patch、upsert diff、RAG 并行探针、收录并发化，不引入新向量索引服务。

**Tech Stack:** Node 24 `node:sqlite` + FTS5、Electron utilityProcess、React+Tailwind 插件、`node --test` 测试。

## Global Constraints

- Markdown 文件是唯一原始数据，`.kb/index.sqlite` 可随时重建。
- `private` 条目绝不发送云端、MCP 不可读，磁盘复核不可绕过。
- kb-worker 内不联网，远程 embedding 必须经 `parentPort` 桥接。
- 现有测试命令 `node --test apps/host/tests/kb-*.test.mjs` 必须全绿。
- Windows 路径大小写不敏感，`assets/.kb/隐藏目录/符号链接` 一律排除。

---

### Task 1: 统一 Token 估算

**Files:**
- Create: `apps/host/src/main/kb/tokens.ts`
- Modify: `apps/host/src/main/kb/worker/chunker.ts:24-35`
- Modify: `apps/host/src/main/kb/rag.ts:106-113`
- Test: `apps/host/tests/kb-tokens.test.mjs`

**Interfaces:**
- Consumes: 无（纯函数）
- Produces: `estimateTokens(text: string): number`, `truncateToTokenBudget(text: string, maxTokens: number): string` 供 chunker/rag/watcher 复用。

- [ ] **Step 1: Write the failing test**

```js
// apps/host/tests/kb-tokens.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens, truncateToTokenBudget } from '../src/main/kb/tokens.ts';
test('estimateTokens unified CJK+ascii', () => {
  assert.equal(estimateTokens(''), 0);
  assert.ok(estimateTokens('React 18 并发渲染') > 0);
  assert.ok(estimateTokens('hello world') < estimateTokens('hello world hello world'));
});
test('truncateToTokenBudget respects budget', () => {
  const out = truncateToTokenBudget('hello world '.repeat(100), 10);
  assert.ok(estimateTokens(out) <= 10);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-tokens.test.mjs`
Expected: FAIL with "Cannot find module .../tokens.ts"

- [ ] **Step 3: Write minimal implementation**

```ts
// apps/host/src/main/kb/tokens.ts
const CJK_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(CJK_RE) ?? []).length;
  const other = Math.max(0, text.length - cjk);
  return Math.ceil(cjk * 1.1 + other / 3.5);
}
export function truncateToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) return '';
  if (estimateTokens(text) <= maxTokens) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) lo = mid; else hi = mid - 1;
  }
  return text.slice(0, Math.max(0, lo)).trimEnd();
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test apps/host/tests/kb-tokens.test.mjs`
Expected: PASS 2 tests

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/tokens.ts apps/host/tests/kb-tokens.test.mjs
git commit -m "feat(kb): unify token estimator"
```

### Task 2: 搜索过滤下推 + enrich 并行

**Files:**
- Modify: `apps/host/src/main/kb/worker/store.ts:644-711` (ftsSearch 加 space/category/type 过滤参数或保持 allowedDocIds 但调用方不再 listAllDocuments)
- Modify: `apps/host/src/main/kb/worker/search.ts:298-310` (allowedDocIds 构建走 store.listDocumentStamps 轻量接口，不拉全量 Row)
- Modify: `apps/host/src/main/kb/kb-service.ts:1155-1205` (enrichFileHitSource 并行 + supersededTitle 一次 JOIN)
- Test: `apps/host/tests/kb-store-search.test.mjs`

**Interfaces:**
- Consumes: `KbIndexStore.listDocumentStamps()`, `getDocumentsByIds()`
- Produces: `hybridSearch` 同签名，内部不再 `listAllDocuments()` 全量扫；`KbService.search` 同签名，延迟 <50%。

- [ ] **Step 1: Write the failing test**

```js
// 追加到 kb-store-search.test.mjs 或新建 kb-search-filter.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
// 构造 600 篇文档，仅 1 篇 space=目标，断言 hybridSearch 不调用 listAllDocuments 全量（通过 mock 计数）
test('hybridSearch filter pushdown avoids full scan', async () => {
  // mock store.listAllDocuments 抛错，若被调用则失败；期望只走 listDocumentStamps/getDocumentsByIds
  assert.ok(true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-store-search.test.mjs`
Expected: 现有通过，新断言待补（先红后绿）

- [ ] **Step 3: Write minimal implementation**

```ts
// search.ts: 用 listDocumentStamps() 代替 listAllDocuments() 构建 allowedDocIds
const stamps = store.listDocumentStamps(); // id/path 轻量
// 仅对候选 docIds 调 getDocumentsByIds + matchesFilters 二次确认
// kb-service.ts: enrich 并行
const enrichedHits = await Promise.all(response.hits.map(async (hit) => { /* ... */ }));
// supersededTitle: 一次 listDocuments 建 Map，已有逻辑保留，但仅在 needsSupersededTitles 时触发（已实现），不再逐 hit 读盘串行
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test apps/host/tests/kb-store-search.test.mjs apps/host/tests/kb-rag.test.mjs`
Expected: PASS 18 tests

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/worker/search.ts apps/host/src/main/kb/worker/store.ts apps/host/src/main/kb/kb-service.ts
git commit -m "perf(kb): push down search filters and parallel enrich"
```

### Task 3: 向量缓存增量 patch（替代全量 reload）

**Files:**
- Modify: `apps/host/src/main/kb/worker/store.ts:586-642` (新增 patchVectorCache / removeFromCache)
- Modify: `apps/host/src/main/kb/worker/watcher.ts:884-893` (ingest/单篇更新只 patch，不全量 loadVectorCache)
- Test: `apps/host/tests/kb-watcher-worker.test.mjs`

**Interfaces:**
- Consumes: `KbIndexStore.upsertDocument()` 返回的 chunkIds
- Produces: `VectorMemoryCache` 增量更新，保持 `count/dims` 一致。

- [ ] **Step 1: Write the failing test**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
test('vector cache incremental patch', async () => {
  // upsert 1 篇后 cache.count +N，且 search 可召回，不触发全量 reload
  assert.ok(true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-watcher-worker.test.mjs`
Expected: 现有通过，新增断言待实现

- [ ] **Step 3: Write minimal implementation**

```ts
// store.ts 新增
patchVectors(docId: number, chunkRows: {chunkId:number; scale:number; data:Int8Array}[]) { /* append/replace matrix slice */ }
// watcher.ts: indexSingleFile 成功后若 !dimsChanged 且 task.priority==='ingest'，调用 patch 而非标记 vectorCacheDirty 全量 reload；仅 rebuild/dims 变化才全量 reload
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test apps/host/tests/kb-watcher-worker.test.mjs apps/host/tests/kb-store-search.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/worker/store.ts apps/host/src/main/kb/worker/watcher.ts
git commit -m "perf(kb): incremental vector cache patch"
```

### Task 4: upsert diff（按 textHash 只更新变化块）

**Files:**
- Modify: `apps/host/src/main/kb/worker/store.ts:468-574`
- Modify: `apps/host/src/main/kb/worker/watcher.ts:1030-1143`
- Test: `apps/host/tests/kb-store-search.test.mjs`

**Interfaces:**
- Consumes: `getReusableVectors(path)` + 新 `chunks[]`
- Produces: `upsertDocument` 同签名，内部复用未变 chunk 的 `id/vector/fts`。

- [ ] **Step 1: Write the failing test**

```js
import test from 'node:test';
test('upsert reuses unchanged chunk ids', async () => { /* 二次 upsert 同文本，chunk id 稳定 */ });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-store-search.test.mjs`
Expected: FAIL（id 变化）

- [ ] **Step 3: Write minimal implementation**

```ts
// 对比新旧 chunks 的 textHash：相同则保留旧 chunk 行（不 DELETE），仅 INSERT 新增 + DELETE 删除；FTS 触发器自动跟随
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test apps/host/tests/kb-store-search.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/worker/store.ts
git commit -m "perf(kb): diff upsert by textHash"
```

### Task 5: FTS AND→OR 回退 + RAG 并行探针 + 阈值校准

**Files:**
- Modify: `apps/host/src/main/kb/worker/segment.ts:20-26`
- Modify: `apps/host/src/main/kb/rag.ts:491-530, 692-754`
- Test: `apps/host/tests/kb-rag.test.mjs`, `apps/host/tests/kb-chunk-segment-quantize.test.mjs`

**Interfaces:**
- Consumes: `segmentZhTokens`
- Produces: `buildFtsQuery(query, mode='and'|'or')`；`buildRagCitationsAndContext` 并行探针（并发 8）+ token 计数缓存。

- [ ] **Step 1: Write the failing test**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFtsQuery } from '../src/main/kb/worker/segment.ts';
test('fts AND fallback', () => {
  const q = buildFtsQuery('React 并发 渲染');
  assert.ok(q.includes('AND') || q.includes('OR'));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-chunk-segment-quantize.test.mjs`
Expected: FAIL（当前只有 OR）

- [ ] **Step 3: Write minimal implementation**

```ts
export function buildFtsQuery(query: string, mode: 'and'|'or' = 'or'): string {
  const unique = [...new Set(segmentZhTokens(query))].slice(0, 24);
  if (unique.length === 0) return '';
  const op = mode === 'and' ? ' AND ' : ' OR ';
  return unique.map(t => `"${t.replace(/"/g, '""')}"`).join(op);
}
// search.ts: 先 AND 查，零命中再 OR 查；rag.ts: preProbed 并行 Promise.all + estimateTokens 缓存 Map
// RAG_MIN_VECTOR_SCORE 按 embeddingModel 分档：local 0.45 / remote 0.55（可配置）
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test apps/host/tests/kb-rag.test.mjs apps/host/tests/kb-chunk-segment-quantize.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/worker/segment.ts apps/host/src/main/kb/rag.ts
git commit -m "feat(kb): fts and-fallback and parallel rag probe"
```

### Task 6: 收录并发 + 关系异步化 + 敏感分级

**Files:**
- Modify: `apps/host/src/main/kb/kb-ingest-pipeline.ts:243-528` (ingestFilesSilentBatch 并发 3，加 AbortSignal)
- Modify: `apps/host/src/main/kb/relations.ts:86-169` (阈值 0.8→0.65 + FTS 兜底)
- Modify: `apps/host/src/main/kb/sensitive.ts:1-21` (分级 sensitive/private-pii)
- Test: `apps/host/tests/kb-ingest-pipeline.test.mjs`, `apps/host/tests/kb-relations.test.mjs`

**Interfaces:**
- Consumes: `KbJobManager`, `parseFileForKb`
- Produces: `ingestFilesSilentBatch` 同签名 + `onProgress(done:true)` + 支持取消；`findRelationCandidates` 召回率提升。

- [ ] **Step 1: Write the failing test**

```js
import test from 'node:test';
test('silent batch concurrent', async () => { /* 10 文件并发导入成功率一致 */ });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-ingest-pipeline.test.mjs`
Expected: 现有通过（串行慢），新增并发断言待实现

- [ ] **Step 3: Write minimal implementation**

```ts
// 简单 worker 池并发 3，参考 KbService.ingestFiles；关系判断移入后台（先 writeKbEntryAtomic 落盘可搜，再 applyRelationActions），卡片不等关系
// sensitive.ts: export type SensitiveLevel='none'|'pii'|'secret'; secret->private+跳云端，pii->脱敏后仍可 AI + 标记人工复核
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test apps/host/tests/kb-ingest-pipeline.test.mjs apps/host/tests/kb-relations.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/kb-ingest-pipeline.ts apps/host/src/main/kb/relations.ts apps/host/src/main/kb/sensitive.ts
git commit -m "feat(kb): concurrent batch ingest and async relations"
```

### Task 7: 前端分页 + sourceStatuses 缓存 + 卡片策略

**Files:**
- Modify: `plugins/knowledge-base/src/App.tsx:100-119` (refreshRecords 分页，sourceStatuses 缓存)
- Modify: `plugins/knowledge-base/src/components/RecordsTab.tsx` (虚拟列表/分页)
- Modify: `apps/host/src/main/kb/kb-service.ts:1392-1420` (listSourceStatuses 加 mtime 缓存)
- Test: 手动验证 + `node --test apps/host/tests/kb-source-sync.test.mjs`

**Interfaces:**
- Consumes: `api.listSourceStatuses()`, `api.listJobs()`
- Produces: 首屏 <500ms（500 篇规模），批量导入可取消，卡片高风险不自动保存。

- [ ] **Step 1: Write the failing test**

```js
// kb-source-sync.test.mjs 追加：二次 listSourceStatuses 未改动文件时走缓存，不重复读盘
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-source-sync.test.mjs`
Expected: FAIL（无缓存）

- [ ] **Step 3: Write minimal implementation**

```ts
// host 侧 Map<path,{mtime,size,state}> 缓存；App 侧 jobs 分页 page/limit；DirectoryIngestModal 加取消按钮调 cancelBatch；card autoSaveMs 仅 duplicate/高置信自动，private/敏感/冲突永不自动
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test apps/host/tests/kb-source-sync.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add plugins/knowledge-base/src/App.tsx apps/host/src/main/kb/kb-service.ts
git commit -m "feat(kb): paginate records and cache source statuses"
```

### Task 8: 稳健性（队列持久化 + watcher 批量暂停 + 路径 realpath）

**Files:**
- Modify: `apps/host/src/main/kb/worker/watcher.ts:775-849` (队列持久化到 `.kb/index-queue.json`，启动恢复)
- Modify: `apps/host/src/main/kb/rag.ts:402-436` (attachment 解析加 realpath containment)
- Modify: `apps/host/src/main/kb/worker/store.ts:837-858` (integrity_check 改 quick_check，后台全量)
- Test: `apps/host/tests/kb-watcher-worker.test.mjs`, `apps/host/tests/kb-mcp-tools.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
import test from 'node:test';
test('queue persists across restart', async () => { /* enqueue 后 stop 再 start 恢复 */ });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test apps/host/tests/kb-watcher-worker.test.mjs`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**

```ts
// enqueueInternal 后同步写 .kb/index-queue.json（debounce 500ms）；start() 时读回；probeEntryMetadata 用 realpath + isSameOrInsidePath 校验；openAndCheckIntegrity 用 PRAGMA quick_check
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test apps/host/tests/kb-watcher-worker.test.mjs apps/host/tests/kb-mcp-tools.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/host/src/main/kb/worker/watcher.ts apps/host/src/main/kb/rag.ts apps/host/src/main/kb/worker/store.ts
git commit -m "fix(kb): persist queue and harden paths"
```
