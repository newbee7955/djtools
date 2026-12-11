# 知识库插件代码审查报告

- 日期：2026-12-09
- 审查对象：`plugins/knowledge-base`（前端 v1.4.1）+ 宿主 `apps/host/src/main/kb/**`（后端 35 个文件，约 1.6 万行）+ 相关 IPC/安全边界
- 审查方法：5 路并行深审（编排与收录管道、检索/RAG/关系、索引 worker 与模型下载、安全面、前端 React），全部关键发现逐条对照源码复核；高风险项（正则破坏代码、测试基线、发布包哈希一致性）另做独立运行实证
- 基线状态：宿主与插件 `tsc --noEmit` 均干净；`registry/bundled` 发布包哈希与 `bundled-plugins.json` 一致且为最新构建
- 范围说明：已剔除 `docs/kb-optimization-report.md` 中记录的 16 个已修复项（检索 SQL 下推、向量缓存增量 patch、FTS AND/OR、队列落盘等），以下均为当前 `main` 分支仍存在的问题

---

## 〇、测试基线本身就是红的（已实证）

1. **`apps/host/tests/kb-entry-writer.test.mjs:22`** — `f08f59a` 给 `detectSensitiveContent` 加了 `level` 字段，但该 `deepEqual` 断言未同步更新，KB 套件 158 个测试 **2 个失败**，main 当前是红的（优化报告称"全绿"应是只跑了子集）。
2. **`apps/host/tests/kb-benchmark.test.mjs:20`** — 5 万块基准在与其他测试**并行执行**时必然超时（实测 798ms > 300ms 预算；单独跑 268ms 勉强通过）。说明：
   - 该性能测试缺乏隔离，全量回归时是噪音；
   - 线性扫描在 5 万块规模余量仅 ~11%，`kb-optimization-report.md` §6 自己写的 IVF/HNSW「触发线」事实上已经贴线。

---

## 一、严重（数据丢失 / 损坏 / 安全）

### S1. `sanitizeCitations` 会系统性破坏回答中的代码（已实证）

**位置：** `apps/host/src/main/kb/rag.ts:227`（应用于 `rag.ts:1203` / `rag.ts:1363`）

```ts
return String(answer ?? '').replace(/([ \t]*)(?<!\!)\[(\d+)\](?!\s*[\(:])/g, (full, _ws, rawNum) => {
  const num = Number.parseInt(rawNum, 10)
  if (Number.isInteger(num) && num >= 1 && num <= max) return full
  return ''
})
```

对**整段回答**做全局替换，不排除代码块/行内代码。实测结果：

```
const first = arr[0];   →  const first = arr;      （0 必然越界）
const last = list[12];  →  const last = list;      （max=3 时）
```

被破坏的文本还会**持久化进会话历史**（`assistantMessage.content`），无法恢复。开发类知识库 RAG 问答中数组下标写法极常见。
**建议：** 先按 fenced code block 与行内 code span 切分回答，仅对非代码片段清洗；或将"越界"行为从"删除"改为"保留原文"。

### S2. 目录切换与在途收录竞态 → 条目写入旧库静默丢失

**位置：** `apps/host/src/main/kb/kb-ingest-pipeline.ts:748`（捕获 `cfg`）→ `:1007`（用旧 `rootDir` 写入）；批量路径 `:320` → `:601`；切换入口 `kb-service.ts:1721-1732`

`finishPipeline` 在捕获 `cfg` 之后有多个长等待点：`scanKbContext`、AI 分类网络调用、`confirmCard`（重复/敏感/私密卡 `pauseAuto=true` 时**无限等待**）。此期间用户切换 KB 目录，条目仍写入旧根目录；随后 `onEntryWritten`（`kb-service.ts:530-539`）在调用时刻读取已是新库的 worker，把旧库路径投给新索引（ENOENT 后被 worker 静默删除）。job 记录与撤销也全部指向旧库。200 文件批量窗口可持续数分钟。
**建议：** pipeline 每次写盘前重新读取 `configStore.getConfig().rootDir` 并与 job 创建时比对，不一致则标记 `canceled`；或引入 rootDir generation 计数校验。

### S3. 批量收录全量并行解析 + 原始字节全驻留 → 宿主主进程 OOM

**位置：** `kb-ingest-pipeline.ts:489`（`Promise.all(dedupedPaths.map(parseBatchFile))`）、`:393`（`attachmentBytes: Buffer` 全量驻留）；zip 类解析每文件 100MB 解压预算在并发下叠加

一次解析全部 ≤200 个 ≤100MB 文件，`rawBytes` + `extractedText` + base64 图片（再放大 1.33×）驻留到 Phase C 全部写完。200 × 50MB ≈ 10GB 峰值，崩溃的是**整个宿主**。对照：卡片路径 `ingestFiles` 用并发 3 的池（`kb-service.ts:105`）是正确做法。
**建议：** Phase A 限并发（4~8）并对批内总字节做预算（如 1GB），超限转 link-only。

### S4. 「打开源文件」可执行任意本地程序（条件性 RCE）

**位置：** `kb-service.ts:694-708`（`resolveVerifiedSourceFilePath`）+ `:1477-1483`（`shell.openPath`）；同链路 `source-sync.ts:298-338`

`source.path` 来自条目 front-matter（KB 根目录是用户可写、且常被云同步的目录——代码自带 `detectCloudSyncWarning`）。校验仅覆盖绝对路径/非 UNC/非软链/是普通文件，**无任何扩展名校验**即 `shell.openPath`（= ShellExecute，`.exe/.bat/.lnk` 直接执行）。同链路 `syncSourceEntry` 会读取该路径指向的任意本地文件全文，并在 `reprocessAi` + 云端授权下送云端模型，构成「任意本地文件 → 云端」外泄链。
**建议：** 扩展名白名单（仅收录时登记的扩展）；未知扩展一律 `showItemInFolder`；`.exe/.bat/.cmd/.lnk/.msi/.scr` 直接拒绝；`syncSourceEntry` 读取前同样校验来源合法性。

### S5. 嵌入失败的重建仍被 `markRebuilt` → 模型元数据与向量永久错配、无自愈

**位置：** `worker/watcher.ts:1028-1035`（drain 后无条件 `markRebuilt`）、`:964`（`hadNonFatalEmbedErrorInPump` 已采集但未参与判断）、`store.ts:640-642`（`chunk.vector=null` 时复用路径保留旧模型向量行）

切模型重建期间 provider 故障（401/断网）时：`upsertDocument` 复用路径跳过 `insertVector`，**旧模型向量行原样保留**；pump 排空却把**新**模型名写入 meta。此后 `needsRebuild()` 恒 false，`listDocumentsMissingVectors()` 也查不出（旧向量都在）——旧模型向量配新模型查询向量，语义检索静默输出垃圾结果，**永不恢复**（仅手动 rebuild 可解）。
**建议：** drain 时若 `hadNonFatalEmbedErrorInPump` 为真则跳过 `markRebuilt`（保留 `needsRebuildFlag` 供下次重试）；或嵌入失败时删除旧向量行走 backfill。同根因：`setEmbedder(null)` 把 model/dims 重置为 BGE 默认值（`watcher.ts:315-318`），模式来回切换各触发一次全量重嵌。

### S6. 前端流式渲染：每个 token / 每次按键全量重解析所有历史消息 Markdown

**位置：** `plugins/knowledge-base/src/components/ChatTab.tsx:541`（内联箭头 `onCitationClick`）+ `src/utils/safe-markdown.tsx:374`（`useMemo` 依赖含 `onCitationClick`）；SearchTab 总结面板同病（`SearchTab.tsx:911-915`）

`onCitationClick` 每次渲染都是新引用，直接击穿 `renderBlocks` 的 `useMemo`。流式期间每个 `delta` 一次 setState、输入框每键一次 setState、App 层每个索引进度事件一次重渲染——每一次都导致**全部历史消息**的逐行正则解析 + React 元素树重建完整重跑。多轮长会话时 CPU 持续打满、输入明显卡顿。
**建议：** `useCallback` 固化引用；`SafeMarkdown` 内部把回调存 ref 并移出依赖；`SafeMarkdown`/`SearchResultCard` 加 `React.memo` 隔离父层高频重渲染。

---

## 二、中（功能错误 / 竞态 / 一致性）

### 提示注入（LLM 链路）

**M1. 不可信内容分隔符未转义（三条链路，与 relations.ts 防御不一致）**
- `rag.ts:606-608`（RAG 材料 `<<<UNTRUSTED_KB_MATERIALS>>>`）、`rag.ts:167-171`（改写历史）、`classify.ts:124`（归类摘录，`classify.ts:73` 的 topTags 同样未转义）
- `relations.ts:69-74` 已有现成 `sanitizeUntrustedText`（且其正则连 KB 变体名都匹配不上），但以上三条链路均未复用。收录内容含 `<<<END_UNTRUSTED_KB_MATERIALS>>>` 字面量即可提前"闭合"不可信区，把后半段伪装成顶层指令。
- **建议：** 提取公共转义函数，统一在 `formatDocMaterialBlock`/`historyLines`/`extractPromptExcerpt` 中应用。

### 数据一致性 / 撤销

**M2. `undoJob` 非原子且对"文件已不存在"零容忍**（`jobs.ts:424-427`）——用户手动删过条目、或上次撤销中途崩溃后，每次撤销都抛错，job 永久停 `written`；`hashes.json` 留下死映射，后续同内容收录被判"已收录"且指向空路径。建议 trashItem 前检查存在性，ENOENT 视为已删除继续。

**M3. 撤销盲目覆盖用户手工编辑**（`relations.ts:582-593`）——`restoreRelationSnapshots` 无条件回写快照，存了 `previousContentHash` 却从不校验当前内容；用户 24h 内对目标条目的手工编辑会在 undo 另一 job 时被静默销毁。

**M4. 关系写操作半完成无补偿**——`markEntrySuperseded` 两步写（`relations.ts:545-560`）第二步失败留下单向悬空链接；`applyRelationActions` 末尾新条目回写不在 try 内（`:427-443`），失败即丢失全部 undo 快照且新条目成为孤儿文件。

**M5. 分类整理移动循环无逐文件容错**（`taxonomy.ts:621-660`，对照同文件 `:671-690` 引用重映射有逐项容错）——任一文件被杀软/编辑器锁定即整体抛出：引用重映射整块未执行、`onEntriesChanged` 未调用，索引里死路径与缺路径并存。建议逐文件 try/catch + 返回 `failedItems`。

**M6. 配置损坏整体静默重置后被覆写**（`kb-config.ts:396-397` `validateSpaces` 单字段抛异常 → `:436-439` catch 吞掉 → 内存保持构造默认值 → `:508-514` 任何一次 updateConfig 把默认值覆盖写回）——用户 rootDir 永久丢失，表现为"知识库消失"。建议逐字段容错 + 首次检测损坏时改名 `.bak`。

**M7. `search()` 与目录切换竞态无兜底**（`kb-service.ts:1196-1201`）——切目录瞬间并发搜索直接向渲染层抛错（对照 `searchRaw:610-612` 有 catch 返回 fts-only）。

### 前端竞态

**M8. ChatTab「新建对话」与回答落地窗口竞态**（`ChatTab.tsx:262-270`、`:168-182`）——`handleNewChat` 在流式期间把 `activeRequestIdRef` 置空，而 `handleSubmit` 的守卫在 `await onGetChat`（:266）之前已通过，:267 无二次校验直接 `setActiveSession` → 新建对话被旧会话覆盖。另：每次提问成功后用户消息**必现双气泡**（乐观版 :244 与服务端版 :264 并存至 :285 才清除）。

**M9. 组件卸载（切 KB 目录重挂载）不取消进行中的 ask / summarize**（`ChatTab.tsx:144-160`、`SearchTab.tsx:151/428-482`、`App.tsx:843` `key={kbRootKey}`）——主进程继续消耗云端 token，回答静默写入旧库会话，用户永远看不到。

**M10. TimelineTab 分页与筛选刷新竞态**（`TimelineTab.tsx:406` 按钮只判 `loadingMore`）——筛选 A→B 刷新在途时点「加载更多」，旧列表 + 新筛选分页错误合并。建议 `disabled={loadingMore || loadingTimeline}`。

**M11. 流式自动滚动无条件置底**（`ChatTab.tsx:163-166`）——用户上滚被每个 token 强行拽回无法阅读；每 delta 重启 smooth 滚动动画造成卡顿。建议检测"接近底部"才跟随。

### 索引 worker 可用性

**M12. 超时预算错配一组：**
- RPC 默认 30s（`worker-client-core.ts:122`）< 宿主嵌入 60s（`kb-worker.ts:28`）——远程嵌入稍慢 `search` 即客户端假超时（worker 侧实际成功，重试重复消耗 API 配额）；
- init 每轮固定支付 quick_check 全库扫描 + 100MB SHA-256（`verifiedCache` 每次新实例清空）+ 全量向量载入（`store.ts:988-992`、`embedding-models.ts:163-177`）——大库可击穿 30s init 超时 → 崩溃→重启→再超时→**熔断**循环；
- `flushPendingEnqueues` 在 `spawnPromise` 关键路径上串行等每个 ingest 完整嵌入（`worker-client-core.ts:470,492-502`），恢复期阻塞全部 `search`/`rebuild`。

**M13. 整目录移入不索引 + watcher 出错不重建**（`watcher.ts:740-743` 回调丢弃一切非 `.md` 事件名 + `isIgnoredRelPath:103`；`:761-765` error 只记日志）——Windows 对目录整体移动只报目录名 → 拖文件夹进知识库后其中文件全部不入索引，要等下次启动扫描；KB 根目录被外部移动后监听**永久失效**。建议目录事件触发局部 rescan，error 后延迟重建监听。（依据 ReadDirectoryChangesW 语义推断，建议实测确认）

**M14. 重建期逐文档 patch 向量缓存 = O(N²) 矩阵拷贝**（`watcher.ts:979-1005` patch 成功即把 `processedSinceCacheLoad` 归零，`>=25` 全量重载阈值形同虚设；`vector-cache.ts:75-91` 每次全矩阵拷贝）——万库重建约数百 GB 级 memcpy + 等量临时分配。

**M15. `deletePaths` 与 in-flight 索引竞态**（`watcher.ts:493-509` 不检查 `inFlightRelPath`）——刚删除的文档被 in-flight 任务重新 upsert，搜索返回幽灵文档。建议 tombstone 集合。

**M16. 模型下载无断点续传、无磁盘空间预检**（`embedding-models.ts:412,471-473` 每次先删 `.part`）——103MB 断网即从零重下。

**M17. pptx 文本提取正则灾难性回溯**（`pptx-parser.ts:22` 多个未闭合 `<a:t>` + 懒惰量词 → O(k·n) 回溯；在 zip-guard 允许的 100MB 解压预算内足以同步冻结主进程，`withTimeout`（`parsers/index.ts:26-40`）无法中断同步 CPU）。建议逐段扫描或限制单条目 XML 大小，解析挪进 worker 线程。

### 安全（条件性）

**M18. 本地 zip 旁加载可冒用官方插件身份**（`host-api.ts:111-133` 不传 `expected` 身份；registry 在线安装有 Ed25519 验签（`registry-client.ts:317`），本地路径没有）——manifest 自报 `id: knowledge-base, publisher: doujiao-official` 即通过 `isOfficialKb`（`plugin-policy.ts:119-128`）拿到全部 `plugin:kb:*`；自报 `markdown-editor` 获得 KB 工作区写权限（`workspace-path.ts:10`）。需用户主动选包（社工前提）。建议对内置插件 id 硬编码保留，特权判定改校验签名/内置指纹。

**M19. `reprocess-entry` 可读取 `.kb/jobs/*.json` 内部文件**（`kb-ingest-pipeline.ts:1085-1087` 用 `workspaceChild(..., false)` 不挡 `.kb`，`workspace-path.ts:60` 非 internal 模式只挡 `.git/.history`）——`.kb/jobs` 里持久化了**私密收录全文**（`:756`）；被攻破的渲染层可借该入口把私密内容送云端并把任务 JSON 改写成 .md、删除原文件（破坏 24h undo）。建议改用与 `openSourceFile` 一致的 `assertSafeKbEntryPath`（拒绝一切点前缀段）。

**M20. `knowledge.base.ingest` 持有方可无限量收录**（`plugin-policy.ts:476-484` 仅单次 2MB 无频率限制；`card-window.ts:67-74` 队列无上限、`:630` 普通卡片 5s 自动保存）——第三方插件可循环灌库耗尽磁盘与云端 token。建议每插件速率/并发上限 + pending 队列上限。

---

## 三、轻（节选）

| 问题 | 位置 |
|------|------|
| 撤销只回收 .md，copy 模式 `assets/` 附件永久残留磁盘（job 里记录了 `attachmentPath` 却未用于清理） | `jobs.ts:424` vs `entry-writer.ts:403-416` |
| `.kb/inbox/<jobId>/` 失败任务载荷永不清理；`listResumableJobs`/`scheduleRetry` 恢复机制**生产代码零调用**（纯开销） | `kb-ingest-pipeline.ts:1074-1078`、`jobs.ts:238,249` |
| 附件去重键 sha256 截断为 8 hex（32bit），同月同名同扩展的不同内容静默错配（概率低但不可逆） | `entry-writer.ts:407-414` |
| `.kb/jobs`+`hashes.json` 无界增长、每次列表全量重读；hash 从不与实际文件对账 → 手动删条目后同内容收录被判"已收录"指向空路径 | `jobs.ts:211-229,295-301` |
| `excludePrivate` 下取代目标查询失败时泄露私密条目文件名（含标题） | `kb-service.ts:1210-1229` |
| 卡片窗口渲染进程**崩溃**（非关闭）时 `confirmCard` 永久挂起，快捷键收录无响应 | `card-window.ts:133-144` |
| 未闭合 `<!--CONFLICT` 标记穿透清洗闪现并持久化；`\n{3,}` 折叠破坏代码块空行 | `rag.ts:237-243,920-925` |
| 会话文件 `role` 无结构校验，被篡改后原样发给 AI 供应商 | `chat-store.ts:36-44`、`rag.ts:1153-1157` |
| 时间线按 UTC 切天，东八区凌晨事件归前一天 | `timeline.ts:84-90` |
| `truncateToTokenBudget` 可切断 UTF-16 代理对 | `tokens.ts:22-30` |
| classify 输出 title/tags 缺控制字符校验，可伪造多行材料头 | `classify.ts:209-224` |
| 点目录防护不一致：`validateEditableEntryPath` 只挡 `.kb/assets`，`.vscode` 等点目录可被 merge/sync/supersede 写入 | `entry-writer.ts:313-323` |
| 剪贴板快捷键收录无 2MB/50 文件上限（与 IPC 2MB / MCP 200k / 右键 50 上限不一致） | `kb-service.ts:1052-1058,1031-1093` |
| PDF 无页数上限、xlsx 全量物化后才截断；`withTimeout` 无法真正取消底层解析 | `pdf-parser.ts:28-37`、`xlsx-parser.ts:36-39` |
| `summarize-search` 的 `req.hits` 分支是死代码（IPC 白名单已拒 `hits` 字段），但属潜在注入面，建议删除 | `rag.ts:1270-1272` |
| 前端：错误横幅被新操作清空；提问失败输入丢失；`searchError` 无关闭按钮；SettingsTab 切页丢草稿；收录记录第三个徽章是死代码；取消识别依赖错误文案字符串匹配 | `App.tsx:302,731,803-805`、`ChatTab.tsx:236,272-277`、`SearchTab.tsx:763` |
| `buildFtsQuery` 静默截断 24 词，长查询 AND 语义被弱化 | `segment.ts:24` |
| chat-store/atomicWrite 崩溃遗留 `*.tmp` 永不清理 | `chat-store.ts:48` 等四处同模式 |

---

## 四、优化建议（性能 / 可维护性）

- **收录热路径**：单条收录每次执行 `initKbDirectory`（9×mkdir + 重写 kb.json + fsync）与 `scanKbContext` 全库扫描（读取所有 ≤512KB 的 .md 全文统计标签）——几千条目时每次剪贴板收录都是 O(N) 次文件读。建议 TTL 缓存（参照 `sourceStatusesCache`）。`kb-ingest-pipeline.ts:762`、`entry-writer.ts:465-526`
- **搜索 enrich**：每个 file 命中都走 `workspaceChild`（逐段 `realpathSync`+`lstatSync` 同步 IO 阻塞主进程事件循环）+ 全文读 + 无缓存。建议 mtime+size 为键缓存 front-matter 解析，改用异步校验路径。`kb-service.ts:1234-1239,615-670`
- **批量收录**：`hashes.json` 被全量读改写约 2N 次；`createJob` 把载荷双写 `.kb/inbox`（含 fsync）而恢复流程未接线——当前纯开销。`kb-ingest-pipeline.ts:505,629`、`jobs.ts:148-153`
- **worker**：变更文件双读双哈希双解析（scan 阶段与索引阶段各一次）；int8 点积两套实现漂移风险（`quantize.ts:35-61` vs `search.ts:177-189` 内联版）；`listSessions` 每次全量读解析所有会话文件；向量加载全量物化峰值内存翻倍（`store.ts:709-716`）
- **前端**：大列表行组件 `React.memo`；`setStatus` 对索引进度事件节流（每 chunk 一次全树重渲染）；横幅自动淡出；流式期间放开输入框预输入（仅禁用发送）；裸 URL 自动链接；模态焦点圈禁、`role="tablist"` 改 `role="group"` 等可访问性
- **重复代码**：4 份相同的 `atomicWrite*`（`kb-config.ts:279`/`jobs.ts:16`/`entry-writer.ts:297`/`kb-ingest-pipeline.ts:83`）、2 份 `computeFileSha256Stream`，建议抽公共 util

---

## 五、已验证为安全的面（正面结论）

| 领域 | 结论 |
|------|------|
| XSS / Markdown 渲染 | safe-markdown 不解析原始 HTML、无 `dangerouslySetInnerHTML`、URL 协议白名单（http/https）、嵌套链接拦截、无灾难性回溯 |
| 路径穿越 | `workspaceChild`/MCP 入口/`workspace-service` KB 分支防穿越完备（逐段 lstat + realpath 拒软链） |
| MCP 服务器 | 仅 127.0.0.1、Host/Origin 校验、Bearer `timingSafeEqual`、1MB body 上限、`kb_ingest_text` 逐次审批、private fail-closed 剥离 |
| zip-guard | 单文件场景完备（条目数 2000 / 解压 100MB 实测 / 压缩比 100 / fail 即销流） |
| `plugin:kb:*` IPC | `pluginHandler` 强制 `authorizePlugin` + capability 白名单 + `validatePluginArguments` 参数 shape 校验相当完备；`knowledge.base` 仅限官方插件 |
| FTS5 / SQLite | 外部内容表三触发器覆盖、事务原子性实测（Electron 45 / Node 24.23.0）、WAL 崩溃无半写、损坏恢复链路完整 |
| int8 量化数学 | scale/反量化、8 路展开边界、近似余弦均正确（查询也量化是精度换速度的设计取舍） |
| 索引忽略 | `.history/`、`.kb/`、`assets/` 不入索引（`watcher.ts:101-112` 拒绝一切点前缀段） |
| 原型污染 | `kb-config` 逐字段类型化拷贝、`card-logic` 白名单重建、插件 id 正则天然排除 `__proto__` |
| 发布产物 | `registry/bundled/knowledge-base-v1.4.1.zip` 哈希/大小与 `bundled-plugins.json` 一致，构建时间晚于最后代码提交 |

---

## 六、修复优先级建议

1. **先修测试基线**（0 成本）：`kb-entry-writer.test.mjs:22` 断言更新 + benchmark 测试隔离。
2. **一行/小改动高收益**：S1（先切分代码块再清洗）、S5（drain 时 embed 失败跳过 markRebuilt）、S6（`useCallback` 固化引用）、M1（复用 `sanitizeUntrustedText`）。
3. **数据安全**：S4（openPath 扩展名白名单）、S2（rootDir generation 校验）、S3/M12（批量限并发 + 超时预算对齐）、M6（配置逐字段容错 + `.bak`）。
4. **一致性债务**：M2-M5（撤销/关系/整理统一引入快照-回滚或变更日志机制）。
5. **功能缺口**：M13（目录事件局部 rescan + watcher 重建）、M14（patch 计数器归零 bug）、M8/M9/M10/M11（前端竞态与流式交互一批修）。
