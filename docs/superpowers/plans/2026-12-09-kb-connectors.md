# KB Confluence/Jira Connectors Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status (2026-12-09):** Tasks 1–14 implemented on branch `feat/kb-connectors`. Verified: `node --test "apps/host/tests/kb-*.test.mjs"` 201/201 green, host `typecheck:node`+`typecheck:web` clean, plugin `tsc && vite build` clean. Remaining: P0 真实实例验证（设计文档第 16 节）、插件重打包发布（registry）。

**Goal:** 按 `docs/superpowers/specs/2026-12-09-kb-connectors-final-design.md` 实现知识库 Confluence/Jira 只读连接器：配置与凭据、GET-only 客户端、内容转换、增量同步与全量对账、IPC/SDK、插件 UI。

**Architecture:** 宿主主进程新增 Electron-free 核心模块 `apps/host/src/main/kb/connectors/`（配置存储注入 encrypt/decrypt/fetch，仿 `AiServiceCore` 模式）；`kb-service.ts` 负责 safeStorage + `net.fetch` 接线与调度生命周期；拉取结果走现有 `entry-writer` 原子写与 `replaceRawContentSection`，kb-worker 保持零网络仅扩展类型白名单与两列索引。

**Tech Stack:** TypeScript（NodeNext ESM）、Electron `net.fetch`/safeStorage（仅 kb-service 接线层）、`node --test`、React 插件。

## Global Constraints

- Markdown 是唯一真相；`.kb/` 状态文件可重建、可删。
- HTTP 客户端只允许 GET；Confluence 路径限 `/rest/api/` 与 `/download/`，Jira 限 `/rest/api/2/`；同源 + 重定向逐跳校验。
- 凭据只经 safeStorage 加密存主进程，插件只见打码值，无读回通道；备份不含凭据。
- 条目默认 `privacy: private`、`ai.status: skipped`；敏感检测命中强制 private；禁止向云端发送 private 内容。
- 更新只替换「原文」节与 source 元数据；用户改过原文节时告警不静默覆盖；源删除不自动删本地条目。
- kb-worker 不联网；现有 KB 测试 `node --test apps/host/tests/kb-*.test.mjs` 必须全绿。

> 转换器选型说明：不新增 npm 依赖（离线打包风险），在本仓内实现针对 Confluence storage XHTML 子集与 Jira wiki markup 的确定性转换器，C1 夹具覆盖表格/代码宏/提示宏/图片/未知宏降级。

---

### Task 1: 共享类型与条目读写支持

**Files:**
- Modify: `apps/host/src/shared/kb.ts`（`KbSourceType`、`KbRemoteSourceRef`、`KbSourceMeta.remote`、连接器配置/视图/同步状态/进度类型）
- Modify: `packages/plugin-sdk/src/types.ts`（同步类型副本 + `KbPluginApi.connectors`）
- Modify: `apps/host/src/main/kb/entry-writer.ts`（`cleanSourceMeta`/`normalizeParsedFrontMatter` 支持 `remote`）
- Modify: `apps/host/src/main/kb/worker/watcher.ts`、`apps/host/src/main/kb/pending-entries.ts`（`VALID_SOURCE_TYPES` 增加两类型）
- Test: `apps/host/tests/kb-connectors-types.test.mjs`

**Interfaces:**
- Produces: `KbRemoteSourceRef { connectorId, provider, externalId, externalKey?, version?, updatedAt?, url?, rawSha256?, deletedAt?, detachedAt? }`；`serializeEntryMarkdown`/`parseEntryMarkdown` 往返保留 `source.remote` 全部字段。

- [ ] Step 1: 写失败测试（`remote` 往返 + 类型白名单 + 旧条目无 remote 兼容）
- [ ] Step 2: 运行 `node --test apps/host/tests/kb-connectors-types.test.mjs` 确认 FAIL
- [ ] Step 3: 实现类型与清洗/归一化逻辑
- [ ] Step 4: 运行测试 PASS，连同 `kb-entry-writer.test.mjs`
- [ ] Step 5: Commit `feat(kb): add remote source types and front-matter support`

### Task 2: 连接器配置存储（纯核心）

**Files:**
- Create: `apps/host/src/main/kb/connectors/connector-store.ts`
- Test: `apps/host/tests/kb-connector-store.test.mjs`

**Interfaces:**
- Produces: `KbConnectorStore({ configPath, encrypt, decrypt })`，方法 `init/listViews/getConfig(id, {secret})/save/findById/delete/exportForBackup()`；校验 baseUrl（拒绝内嵌凭据、http 仅内网主机、支持上下文路径规范化）、JQL 括号平衡、interval 5–1440；视图只含 `hasSecret/maskedSecret`。

- [ ] Step 1: 写失败测试（CRUD、打码、校验拒绝、损坏文件 `.bak` 容错、fetch 注入无关）
- [ ] Step 2: 运行确认 FAIL
- [ ] Step 3: 实现存储（原子写、逐字段容错归一化）
- [ ] Step 4: 运行 PASS
- [ ] Step 5: Commit `feat(kb): add connector config store with encrypted secrets`

### Task 3: GET-only HTTP 客户端

**Files:**
- Create: `apps/host/src/main/kb/connectors/connector-http.ts`
- Test: `apps/host/tests/kb-connector-http.test.mjs`

**Interfaces:**
- Produces: `KbConnectorHttpClient({ baseUrl, authHeader, fetchImpl, requestIntervalMs?, timeoutMs?, maxResponseBytes?, sleep? })`，方法 `getJson<T>(path, {signal?})`、`getText`、`getBinary`；错误类型 `ConnectorAuthError(401/403)`、`ConnectorNotFoundError(404)`、`ConnectorHttpError`；方法断言 GET-only、路径白名单、同源与重定向逐跳校验、429 `Retry-After` 与 5xx 指数退避最多 3 次、响应大小上限、URL 去敏日志回调。

- [ ] Step 1: 写失败测试（mock fetch：非 GET 不存在、跨源重定向拒绝、白名单外路径拒绝、429 重试、401 不重试映射、大小上限）
- [ ] Step 2: 运行确认 FAIL
- [ ] Step 3: 实现客户端（`fetchImpl` 注入，默认全局 fetch 仅供测试）
- [ ] Step 4: 运行 PASS
- [ ] Step 5: Commit `feat(kb): add read-only connector HTTP client`

### Task 4: URL 形态解析与查询构造

**Files:**
- Create: `apps/host/src/main/kb/connectors/url-forms.ts`
- Create: `apps/host/src/main/kb/connectors/queries.ts`（CQL/JQL 构造与转义）
- Test: `apps/host/tests/kb-connector-url-forms.test.mjs`

**Interfaces:**
- Produces: `parseConfluenceRef(input): { kind: 'pageId', pageId } | { kind: 'title', spaceKey, title } | null`（兼容 `viewpage.action?pageId=`、`/spaces/<k>/pages/<id>`、`/display/<Space>/<Title>`、纯数字）；`parseJiraRef(input): { kind: 'issue', issueKey } | { kind: 'jql', jql } | null`（`/browse/KEY`、纯 KEY、带 `jql=` 的搜索链接）；`buildConfluenceCql({spaceKeys, labels?, extra?, updatedSince?})`、`buildJiraJql({projectKeys, labels?, extra?, updatedSince?})`（用户片段仅 AND 拼接 + 括号平衡检查）。

- [ ] Step 1: 写失败测试（各 URL 形态、非法输入返回 null、引号转义防注入）
- [ ] Step 2: 运行确认 FAIL
- [ ] Step 3: 实现
- [ ] Step 4: 运行 PASS
- [ ] Step 5: Commit `feat(kb): add connector URL form parsers and query builders`

### Task 5: Confluence 客户端与 storage→Markdown

**Files:**
- Create: `apps/host/src/main/kb/connectors/confluence/client.ts`
- Create: `apps/host/src/main/kb/connectors/confluence/storage-to-md.ts`
- Test: `apps/host/tests/kb-confluence-convert.test.mjs`

**Interfaces:**
- Produces: `confluenceStorageToMarkdown(storage, ctx: { attachments?: Map<filename,{relPath|url}>, pageLinks?: (pageId,title)=>string }): { markdown, images: [{filename, downloadPath}] }`；`KbConfluenceClient(http)` 方法 `testConnection/listSpaces/listPages({spaceKey, start, limit})/searchByCql(cql, {start})/getPage(id)/resolveAttachmentDownload(pageId, filename)`，归一化结果 `{ externalId, title, spaceKey, version, updatedAt, ancestors: string[], storage, url }`。

- [ ] Step 1: 写失败测试（标题/表格/代码宏/info 宏/未知宏占位/图片引用改写/提及/实体解码；分页参数）
- [ ] Step 2: 运行确认 FAIL
- [ ] Step 3: 实现转换器（标签级状态机，宏规则表）与客户端（分页 helper）
- [ ] Step 4: 运行 PASS
- [ ] Step 5: Commit `feat(kb): add confluence client and storage converter`

### Task 6: Jira 客户端与 wiki→Markdown

**Files:**
- Create: `apps/host/src/main/kb/connectors/jira/client.ts`
- Create: `apps/host/src/main/kb/connectors/jira/wiki-to-md.ts`
- Test: `apps/host/tests/kb-jira-convert.test.mjs`

**Interfaces:**
- Produces: `jiraWikiToMarkdown(wiki, ctx?: { issueLinks? }): string`（标题/粗斜体/代码块/列表/表格/链接/图片/引用/面板/未识别宏取内容）；`KbJiraClient(http)` 方法 `testConnection/listProjects/search(jql, {startAt})/getIssue(id)/listComments(id, {startAt})`，归一化结果 `{ externalId(数字id), issueKey, summary, status, issueType, priority, assignee?, reporter?, labels, createdAt, updatedAt, description, comments: [{author, createdAt, body}], attachments: [{id, filename, url}] }`；描述为 ADF 对象时走 `adfToMarkdown` 基础分支。

- [ ] Step 1: 写失败测试（wiki 各语法、评论分页、ADF 对象降级）
- [ ] Step 2: 运行确认 FAIL
- [ ] Step 3: 实现
- [ ] Step 4: 运行 PASS
- [ ] Step 5: Commit `feat(kb): add jira client and wiki converter`

### Task 7: 导入写入器（新建/原地更新/图片归档）

**Files:**
- Create: `apps/host/src/main/kb/connectors/connector-import.ts`
- Test: `apps/host/tests/kb-connector-import.test.mjs`

**Interfaces:**
- Consumes: Task 1 类型、`entry-writer.ts` 的 `writeKbEntryAtomic`/`replaceRawContentSection`/`updateEntryFrontMatterAtomic`、`sensitive.ts` 的 `detectSensitiveContent`。
- Produces: `importRemoteEntry(rootDir, draft, deps): Promise<{action:'created'|'updated'|'unchanged'|'conflict', relativePath}>`；`findExistingRemoteEntry(rootDir, connectorId, externalId)`（扫 front-matter，screen 排除 `.kb/assets`）；`extractRawSectionSha(body)`（用户改动检测）；图片经 http.getBinary 下载后写 `assets/`（SHA 去重、阈值与每页上限复用参数）。

- [ ] Step 1: 写失败测试（新建文件落位与 front-matter、重复同步 unchanged 不重写、标题变不重命名、用户改原文节触发 conflict、图片落盘路径）
- [ ] Step 2: 运行确认 FAIL
- [ ] Step 3: 实现
- [ ] Step 4: 运行 PASS
- [ ] Step 5: Commit `feat(kb): add connector import writer with in-place updates`

### Task 8: 同步引擎（增量/对账/调度/进度）

**Files:**
- Create: `apps/host/src/main/kb/connectors/connector-sync.ts`
- Test: `apps/host/tests/kb-connector-sync.test.mjs`

**Interfaces:**
- Consumes: Task 2 store、Task 3 http、Task 5/6 clients、Task 7 import。
- Produces: `KbConnectorSyncService({ store, rootDirProvider, httpFactory, onEntryUpdated, onProgress })`，方法 `syncConnector(id, {full?, signal?})`、`syncEntry(relativePath)`、`reconcile(id)`、`tick()`（≥interval 触发）、`cancel(id)`、`getStates()`；状态落 `.kb/connectors/state.json`（cursor 重叠 10 分钟、整批推进、单飞锁、不同连接器并发 ≤2）；判变链：列表 version/updated 预筛 → 正文 SHA 终判；对账标 missing 写 `deletedAt`。

- [ ] Step 1: 写失败测试（`node:http` 假服务全链路：首次全量→增量→改原文告警→删除标 missing→幂等重跑；AI 调用次数 0 的断言以 spy 计数）
- [ ] Step 2: 运行确认 FAIL
- [ ] Step 3: 实现同步引擎与状态持久化
- [ ] Step 4: 运行 PASS
- [ ] Step 5: Commit `feat(kb): add connector sync engine with incremental and reconcile`

### Task 9: 索引侧两列（documents）

**Files:**
- Modify: `apps/host/src/main/kb/worker/store.ts`（建表加列 + 存量迁移 `ALTER TABLE ADD COLUMN` 容错 + upsert/search 读取）
- Modify: `apps/host/src/main/kb/worker/watcher.ts`（从 front-matter `remote` 提取写入）
- Test: `apps/host/tests/kb-store-search.test.mjs`（追加远程列断言）

**Interfaces:**
- Produces: `documents.source_remote_id TEXT`、`documents.connector_id TEXT` 可空列与索引 `idx_documents_connector_remote`；旧库迁移不丢数据。

- [ ] Step 1: 写失败测试（旧库结构上插入远程条目再打开，列存在且可按 connector 查）
- [ ] Step 2: 运行确认 FAIL
- [ ] Step 3: 实现迁移与读写
- [ ] Step 4: 运行 PASS（含既有 store 测试全绿）
- [ ] Step 5: Commit `feat(kb): index remote source identity in documents table`

### Task 10: IPC / 权限 / SDK / preload

**Files:**
- Modify: `apps/host/src/main/ipc/plugin-policy.ts`（`register('kb', 'connector-*', 'knowledge.base')` + shape/参数校验；secret 字段长度上限、无明文回读）
- Modify: `apps/host/src/main/ipc/bridge.ts`（`plugin:kb:connector-*` handlers 委托 KbService；进度转发 `plugin:kb:connector-progress`，复用 `canDeliver(wc, 'plugin:kb:get-status')` 守卫）
- Modify: `apps/host/src/preload/plugin.ts`（`kb.connectors.*` 封装）
- Modify: `packages/plugin-sdk/src/types.ts` + `packages/plugin-sdk/src/index.ts`（如有封装层同步）
- Test: `apps/host/tests/kb-ipc-policy.test.mjs`（追加连接器通道用例）

**Interfaces:**
- Channels: `connector-list/save/delete/test/remote-spaces/remote-projects/import-preview/import-url/sync/sync-entry/cancel/status/full-reconcile`。

- [ ] Step 1: 写失败测试（通道能力注册、参数校验拒绝超长 secret/非法 baseUrl）
- [ ] Step 2: 运行确认 FAIL
- [ ] Step 3: 实现策略、bridge、preload、SDK
- [ ] Step 4: 运行 PASS
- [ ] Step 5: Commit `feat(kb): wire connector IPC, policy and plugin SDK`

### Task 11: KbService 接线与调度生命周期

**Files:**
- Modify: `apps/host/src/main/kb/kb-service.ts`（构造 `KbConnectorStore`（safeStorage+net.fetch 注入）与 `KbConnectorSyncService`；公开连接器方法集；`ensureInitialized` 后启动 scheduler tick；目录切换时重启调度；`syncSourceEntry` 对远程条目分派到连接器单条同步；`listSourceStatuses` 合并远程状态）
- Modify: `apps/host/src/shared/kb.ts`（`KbProgressEvent` 增加 connector 变体，若 bridge 走独立通道则不改）

- [ ] Step 1: 写失败测试（以纯核心组合验证 KbService 方法签名存在性由 typecheck 把关；行为测试在 Task 8 已覆盖）
- [ ] Step 2: 运行 `npm run typecheck:node` 确认失败点
- [ ] Step 3: 实现接线（safeStorage 可用性检查仿 `ai-service.ts`，不可用时连接器保存凭据抛错并提示）
- [ ] Step 4: typecheck PASS
- [ ] Step 5: Commit `feat(kb): wire connectors into KbService lifecycle`

### Task 12: 配置备份模块

**Files:**
- Modify: `apps/host/src/main/kb/kb-config.ts`（`KbBackupPayload.kbConnectors`）、`apps/host/src/main/services/config-backup-service.ts`（`KbConfigBackupPayload.kbConnectors`，不含凭据）
- Test: `apps/host/tests/kb-config-backup.test.mjs`（追加：导出不含 secret 字段）

- [ ] Step 1: 写失败测试（导出→导入往返配置保留、凭据字段不存在）
- [ ] Step 2: 运行确认 FAIL
- [ ] Step 3: 实现
- [ ] Step 4: 运行 PASS
- [ ] Step 5: Commit `feat(kb): include connector configs (without secrets) in backup`

### Task 13: 插件 UI（连接器 Tab）

**Files:**
- Create: `plugins/knowledge-base/src/components/ConnectorsTab.tsx`（列表、创建/编辑向导四步、测试连接、范围预览勾选、单页粘贴、同步进度与详情）
- Modify: `plugins/knowledge-base/src/App.tsx`（新增 `connectors` Tab）
- Modify: `plugins/knowledge-base/src/components/RecordsTab.tsx`（远程条目徽标与「打开原文/立即同步」）
- Modify: `plugins/knowledge-base/src/components/SearchTab.tsx`（来源筛选增加 Confluence/Jira、状态徽标）

- [ ] Step 1: 实现 ConnectorsTab（复用现有按钮/卡片样式与 `DirectoryIngestModal` 预览交互模式）
- [ ] Step 2: 接入 App 路由与 Records/Search 标记
- [ ] Step 3: 插件构建通过（仓库既有插件构建命令）
- [ ] Step 4: Commit `feat(kb): add connectors tab to knowledge-base plugin`

### Task 14: 全量回归与收尾

- [ ] Step 1: 运行 KB 全套测试 `node --test apps/host/tests/kb-*.test.mjs`
- [ ] Step 2: 运行 host typecheck（node+web）
- [ ] Step 3: 插件构建 + 既有打包校验测试（`kb-packaging.test.mjs`）
- [ ] Step 4: 更新最终设计文档第 16 节 P0 清单状态（未验证项保留标注）
- [ ] Step 5: Commit `test(kb): full regression for connectors`
