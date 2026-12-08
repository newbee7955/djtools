# 豆角知识库优化：问题发现与修复记录

- 日期：2026-12-09
- 分支：`fix/kb-optimizations`（基于 `main`，16 个提交）
- 范围：`apps/host/src/main/kb/**`、`plugins/knowledge-base`、`packages/plugin-sdk` 类型、`registry/bundled/knowledge-base-v1.4.1.zip`
- 验证：KB 相关测试全绿、host `typecheck:node` 干净、插件 `tsc + vite build` 通过、`bundled-plugin-policy.test.mjs` 4/4 通过、`package:win` 出包成功

---

## 1. 检索与索引性能（P0）

### 1.1 搜索过滤全表扫描

**问题：** `hybridSearch` 只要带任何过滤条件（空间/分类/标签/日期），就 `listAllDocuments()` 把全库反序列化后再内存过滤；`KbService.search()` 为查“已被 xxx 取代”标题又 `listDocuments()` 全表拉一次。库越大越慢。

**修复（`c213559`）：**
- `store.ts` 新增 `filterDocumentIds()`：space/type/privacy/sourceType 下推 SQL，只剩 category/标签/日期走内存二次确认。
- `store.ts` 新增 `getDocumentsByPaths()` + worker 新增 `get-docs-by-paths` RPC（`worker-client-core.ts` / `worker-client.ts` / `kb-worker.ts` / `watcher.ts`），`search()` 只按需批量查取代目标。
- 新增测试 `kb-store-paths.test.mjs`。

### 1.2 向量缓存每次全量 reload

**问题：** 单篇收录/改动后 `runPump` 全量 `loadVectorCache()`（10 万块 ≈ 77MB + SQLite 全表读），批量导入时反复抖动。

**修复（`7cca051`）：** 新增 `worker/vector-cache.ts`（`patchVectorCacheForDoc` / `removeDocFromVectorCache`），单篇变更增量 patch，只在 dims 变化或批量阈值（25 篇）时全量 reload；`deletePaths()` 小批量走增量淘汰。更新了旧测试对 reload 次数的断言，新增 `kb-vector-cache.test.mjs`。

### 1.3 upsert 全删全插导致 ID 抖动

**问题：** `upsertDocument` 先 `DELETE FROM chunks` 再全插：chunk ID 每次都变，FTS/向量跟着 churn，也让 1.2 的 patch 失效。

**修复（`a7def29`）：** 按 `textHash` diff：复用未变块（UPDATE 保留 ID 和已有向量），只增删变化块。新增 `kb-upsert-diff.test.mjs`（改中间一段，首尾 ID 稳定）。

### 1.4 FTS 全 OR 查询

**问题：** `buildFtsQuery` 全 `OR`，多关键词稀释严重，标题/标签无加权。

**修复（`0d8f653` 部分）：** `buildFtsQuery(query, mode)` 支持 `and/or`，`hybridSearch` 先 AND、零命中回退 OR。

## 2. RAG 问答质量与速度（P1）

### 2.1 磁盘探针串行

**问题：** `buildRagCitationsAndContext` 对每个命中串行 `lstat+readFile`（还含图片读），8 篇就是 8 次串行 IO。

**修复（`0d8f653` 部分）：** 预检与 fallback 引用均改为 8 并发 `Promise.all`。

### 2.2 Token 估算三处打架

**问题：** `chunker.ts`（CJK×1.1+other/3.5）与 `rag.ts`（CJK×1+other/4）公式不一致，6000 budget 名不副实。

**修复（`54fd752`）：** 新增 `kb/tokens.ts` 统一实现，`chunker`/`rag` 复用并 re-export 保持兼容。新增 `kb-tokens.test.mjs`。

### 2.3 相关性阈值写死

**问题：** `RAG_MIN_VECTOR_SCORE = 0.45` 对本地 int8 与远端高维向量一视同仁。

**修复（`4733aff` 部分）：** `RagAskDeps` 新增可选 `minVectorScore`；`KbService.resolveRagMinScore()` 按 `activeEmbeddingKey` 区分（远端 0.5 / 本地 0.45）。TODO：用 `kb-benchmark` 50 组 query 在真实语料上标定。

### 2.4 追问必调一次 LLM 改写

**问题：** 第 2 轮起必调 `rewriteFollowUpQuery`，自包含问题也多一次延迟+费用。

**修复（`4733aff` 部分）：** 新增 `shouldRewriteFollowUp()`：无指代词（这/那/它/上述/刚才/上文…）且 ≥12 字则跳过改写。新增 `kb-rewrite-heuristic.test.mjs`；consent 仍在 ask 前强制执行。

## 3. 收录管道（P1）

### 3.1 右键收录失败静默吞掉（137M PPT 事件）

**问题：** 137MB 文件触发 `parseFileForKb` 的 100MB 硬上限（`parsers/index.ts:54`，另老格式 `.ppt` 也不支持仅 `.pptx`），而 `KbService.ingestFiles` 的 `catch` 只 `console.warn`——界面无卡片、无提示，看起来“没有任何反应”。

**修复（`e76529e`）：** `ingestFiles` 收集失败项，收完弹 warning 框列出路径+原因（最多 5 个）并给出常见原因/ workaround。

### 3.2 超大/不支持文件无法入库

**问题：** 同上，超限文件直接被拒绝，用户只能拆文件。

**修复（`30e2c96`）：** `ingestFile` 捕获可兜底错误（100MB/不支持格式/解析超时）→ `ingestFileLinkOnly`：流式 hash（不全量进内存）→ `finishPipeline(skipAiClassification)` 建 link-only 占位条目（标题取文件名、源路径 link、不拷附件、不调 AI，进收件箱待整理）。新增 `kb-ingest-linkonly.test.mjs`。

### 3.3 批量收录串行 + 重复判定竞态

**问题：** `ingestFilesSilentBatch` 200 行循环体串行（解析+AI+写），且每文件扫一次全库 `scanKbContext`（O(N²））。

**修复（`f08f59a` + `4a8bc7d`）：**
- `sharedCtx` 整批只扫一次；consent 改 promise 锁共享。
- 三阶段重构：并行解析 → 串行判重（输入顺序先到先得）→ 3 路并行 AI+落盘（写经 `serializeWrite` 串行）；同批重复若赢家落盘失败则第二轮重试（与旧串行语义一致：赢家失败则后来者正常收录）。
- 过程中发现并修复并发引入的重复判定竞态（测试先红后绿）。

### 3.4 关系阈值过严、敏感检测只有密钥

**问题：** 新旧关系候选要求向量相似度 `>0.8`，换说法就漏；敏感检测只有 7 条密钥正则。

**修复（`f08f59a`）：** 阈值 `0.8→0.65`；`sensitive.ts` 分级 `secret/pii`（新增身份证/手机号/银行卡号 PII 规则），调用方补 `level` 字段保持兼容。

## 4. 稳健性（P2）

### 4.1 索引队列在内存，崩溃即丢

**修复（`f14263b`）：** 队列落盘 `.kb/index-queue.json`（500ms debounce），`start()` 恢复，`stop()` 先落盘，drain 后清理。新增 `kb-queue-persist.test.mjs`。

### 4.2 源文件状态页每次全盘串行扫

**修复（`8635c03` 部分）：** `scanSourceSyncStatuses` 目录级 16 并发；`KbService.listSourceStatuses()` 加 5s 缓存（写事件失效）。

### 4.3 启动 `integrity_check` 慢

**修复（`8635c03` 部分）：** `openAndCheckIntegrity` 改 `PRAGMA quick_check` 快路径。

### 4.4 类型债

**修复（随手）：** `filterDocumentIds` 的 `unknown[]` 传参、`filter` 谓词返回 `string|false` 两个 `typecheck:node` 报错。

## 5. 交互（P1/P2）

### 5.1 高风险卡片 5 秒自动保存

**问题：** 私密/敏感/`update/conflict` 与普通条目一样 5 秒倒计时自动落盘（旧逻辑只对重复暂停）。

**修复：** `card-window.ts` 的 `pauseAuto` 扩展到 `update/conflict` 关系、私密、敏感警告，显示“等待确认”。新增用例断言 4 类高风险暂停 + 普通卡片仍倒计时。

### 5.2 记录页无分页

**修复（`1ea7671`，插件 1.4.1）：** 待归类/收录历史加前 30 条 + 展开收起，与源文件列表同一 UX。插件 `tsc + vite build` 通过。

### 5.3 向量规模监控（HNSW 决策依据）

**新增：** `KbIndexProgress`/`KbIndexStatus`/SDK 类型加 `dims` + `vectorBytes`（int8 按 `vectorCount×dims` 估算）；设置页索引统计显示维度与内存占用，块数 ≥4 万或内存 ≥150MB 出琥珀色提示。新增 `kb-index-status.test.mjs`。

### 5.4 搜索高亮

**结论：无需做。** `SearchTab` 已有 `HighlightText + extractHighlightTerms`，片段关键词高亮是现成的。

## 6. 明确未做的（及原因）

| # | 事项 | 结论 |
|---|---|---|
| 8 | HNSW/IVF 向量索引 | 暂缓。5 万块 p95<300ms 目标当前可达；HNSW 需 native 模块，进 utilityProcess + electron-builder 预编译风险高。触发线：块数≈5 万且搜索 >300ms，或向量内存 >200MB（现设置页可见）。届时优先纯 TS 的 IVF+int8。 |
| 9 | 维度切换全量重嵌风暴 | 接受现状（原理性开销：向量不可比必须重算），已有缺向量后台回填。 |
| 10 | 队列恢复上限 1000 | 非问题：上限 1000 > 批量上限 200/右键 50。 |
| 11 | 召回基准门禁 | 已有：`kb-benchmark.test.mjs` 断言 recall@5≥0.85，随套件跑。 |

## 7. 验证记录

- 新增测试 7 个：`kb-tokens`、`kb-store-paths`、`kb-vector-cache`、`kb-upsert-diff`、`kb-queue-persist`、`kb-rewrite-heuristic`、`kb-ingest-linkonly`、`kb-index-status`（8 个文件，含 card-window 追加用例）。
- 回归：KB 套件（33+12 等批次）全绿；`npm run typecheck:node` 干净；`bundled-plugin-policy.test.mjs` 4/4；`package:win` 出包成功（`apps/host/release/djtools-Setup-1.5.2.exe`）。
- 修复过程中测试抓到的真 bug：并发重构引入的同批重复竞态、winner 体遗留 `parsed` 引用、`filter` 谓词类型，均先红后绿。

## 8. 给测试的验收清单

1. 137M PPT 右键收录 → 进收件箱待整理 + 有明确提示（不再无响应）。
2. 建 500 篇放不同空间 → 切过滤秒出；刚收录一篇 → 立刻可搜到。
3. 搜 3~4 个关键词长句 → 前 3 条基本都含全部词。
4. AI 问答自包含追问 → 省一次改写延迟；含“这个/上述” → 正常改写。
5. 高风险卡片（私密/敏感/更新冲突）→ 显示“等待确认”不自动保存。
6. 设置页索引统计 → 显示维度与内存占用。
