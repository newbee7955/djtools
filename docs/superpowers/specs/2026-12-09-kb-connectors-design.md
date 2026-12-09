# 豆角 AI 知识库：Confluence / Jira 连接器设计

- 日期：2026-12-09
- 宿主仓库：`D:\wjh\project\doujiao`
- 关联设计：`docs/superpowers/specs/2026-12-06-knowledge-base-design.md`
- 插件 ID：`knowledge-base`（UI），核心服务在宿主主进程
- 范围：本地部署的 Confluence / Jira（Server / Data Center）只读接入、按空间/项目导入、增量同步、正文图片归档、来源更新后同步

---

## 1. 目标与已定的取舍

| 问题 | 决定 |
| :--- | :--- |
| 部署形态 | 本地部署的 Confluence / Jira Server 或 Data Center；不做 Cloud OAuth |
| 读写权限 | 只读；HTTP 客户端只允许 GET / HEAD，不调用任何写接口 |
| 认证 | 同时支持 Personal Access Token 与账号密码（Basic Auth），按连接器选择 |
| 同步范围 | 选择若干空间 / 项目，可选标签、CQL、JQL 过滤 |
| 触发方式 | 应用运行期间自动定时 + 手动「立即同步」 |
| 源更新语义 | 只替换条目「原文 / 原始内容」节，保留用户编辑的摘要、要点、标签等；可选重跑 AI |
| 条目粒度 | 一个 Confluence 页面 = 一条；一个 Jira issue = 一条（含描述与评论） |
| 附件 | 正文图片下载到知识库 `assets/`；其它附件只记录名称与远程链接 |
| 批量导入 AI | 默认不跑 AI 归类与摘要（`ai.status: skipped`），可在收录记录里手动补做 |
| 数据规模 | 几百到几千条页面 / issue |
| 凭据存放 | 宿主主进程 + safeStorage 加密；插件只能看到打码值 |
| 网络出口 | 宿主主进程 `net.fetch`，走现有系统代理与局域网 bypass；`kb-worker` 不联网 |
| 实现形态 | 宿主内建连接器服务 + `knowledge-base` 插件新增「连接器」页 |

不做：双向写回、Cloud 版 OAuth 2.0 / ADF、实时 webhook、全量附件归档、Confluence / Jira 权限的细粒度映射、独立连接器插件。

---

## 2. 总体架构

```text
plugins/knowledge-base（UI：连接器配置、同步进度、记录页来源标记）
        │  plugin:kb:connector-*（IPC，仅官方 knowledge-base 插件）
        ▼
宿主主进程
├─ KbService
│   └─ ConnectorSyncService            调度、单飞锁、增量游标、全量对账、进度事件
│       ├─ ConnectorConfigStore        连接器配置 + safeStorage 加密凭据
│       ├─ ConnectorHttpClient        只读 GET/HEAD、限速、重试、超时、同源校验
│       ├─ ConfluenceConnector       空间/页面枚举、正文与图片拉取、XHTML→Markdown
│       ├─ JiraConnector             项目/issue 枚举、描述与评论、wiki markup→Markdown
│       └─ ConnectorImportWriter     写 Markdown 条目、下载图片附件、通知索引
└─ kb-worker                         继续负责解析/索引/检索，不联网
```

关键原则：连接器抓取、内容转换、条目写入都在宿主主进程完成，最终落成普通 `.md` 文件；`kb-worker` 通过现有目录监听 / 通知机制索引。索引、搜索、问答、MCP 均无需感知连接器。

### 2.1 文件布局

```text
apps/host/src/main/kb/connectors/
├─ connector-config.ts        # 配置读写、校验、safeStorage 凭据
├─ connector-http.ts          # 只读 HTTP 客户端、限速、重试、同源校验
├─ connector-types.ts         # 公共类型与 Provider 接口
├─ connector-sync.ts          # 调度、任务、游标、对账、进度事件
├─ connector-import.ts        # 条目写入、图片附件、更新原文
├─ confluence/
│   ├─ client.ts              # REST 调用、分页
│   ├─ mapper.ts              # 页面/空间 → 条目草稿
│   └─ storage-to-md.ts       # Confluence XHTML → Markdown
├─ jira/
│   ├─ client.ts
│   ├─ mapper.ts
│   └─ wiki-to-md.ts          # Jira wiki markup → Markdown
└─ html-to-md.ts              # 通用 HTML → Markdown（Confluence 用）

apps/host/src/shared/kb.ts             # 来源类型、远程元数据、连接器与同步状态类型
packages/plugin-sdk/src/types.ts       # KbPluginApi.connectors.*
apps/host/src/preload/plugin.ts        # IPC 封装
apps/host/src/main/ipc/bridge.ts       # plugin:kb:connector-* 注册
apps/host/src/main/ipc/plugin-policy.ts# 仅官方 knowledge-base 可用
plugins/knowledge-base/src/components/ConnectorsTab.tsx
```

---

## 3. 数据模型

### 3.1 来源类型与远程元数据

`apps/host/src/shared/kb.ts`：

```ts
export type KbSourceType =
  | 'screenshot'
  | 'clipboard'
  | 'file'
  | 'mcp'
  | 'confluence'
  | 'jira'

export interface KbRemoteSourceRef {
  connectorId: string            // 本地连接器 id
  provider: 'confluence' | 'jira'
  externalId: string             // Confluence page id / Jira issue id（稳定标识）
  externalKey?: string           // 空间 key / issue key（展示用）
  version?: string               // Confluence version.number / Jira updated
  updatedAt?: string             // 源端更新时间（ISO）
  url?: string                   // 浏览器可打开的源地址
}

export interface KbSourceMeta {
  type: KbSourceType
  name?: string
  path?: string                  // 远程源存 URL
  size?: number
  mtime?: number
  mode?: KbFileIngestMode
  sha256: string
  remote?: KbRemoteSourceRef     // 仅远程源
}
```

- `path` 对远程源保存源 URL，便于记录页展示与打开。
- `sha256` 为转换后原文内容的哈希，用于判断是否变化。
- 旧条目没有 `remote`，`normalizeParsedFrontMatter` 默认缺省，不影响已有数据。

条目 front-matter 示例：

```yaml
title: 支付网关接入指南
space: 开发
category: 团队文档/支付
type: reference
tags: [支付, 网关]
privacy: normal
status: active
supersedes: []
supersededBy: null
related: []
source:
  type: confluence
  name: 支付网关接入指南
  path: https://confluence.tngs.com/pages/viewpage.action?pageId=123456
  size: 18234
  mtime: 1765000000000
  sha256: 9f2c8e…
  remote:
    connectorId: 8f3c2a1d
    provider: confluence
    externalId: "123456"
    externalKey: PAY
    version: "17"
    updatedAt: 2026-12-01T02:00:00Z
    url: https://confluence.tngs.com/pages/viewpage.action?pageId=123456
capturedAt: 2026-12-09T10:00:00+08:00
updatedAt: 2026-12-09T10:00:00+08:00
ai: { status: skipped }
contentHash: …
```

### 3.2 连接器配置

存 `userData/kb-connectors.json`；token / 密码字段用 safeStorage 加密为 base64（沿用 `apps/host/src/main/ai/ai-service.ts` 的模式），插件只拿到 `hasSecret: true` 与打码值。

```ts
export interface KbConnectorConfig {
  id: string
  provider: 'confluence' | 'jira'
  label: string
  baseUrl: string
  auth: {
    mode: 'pat' | 'basic'
    username?: string            // basic 时需要
    // secret 单独加密存储，不在返回给插件的对象中出现
  }
  scope: {
    spaceKeys?: string[]         // Confluence
    projectKeys?: string[]       // Jira
    labels?: string[]
    extraCql?: string
    extraJql?: string
  }
  target: {
    space: string                // 写入的知识库空间
    category?: string
    entryType: KbEntryType       // 默认 reference
    privacy: KbPrivacy
  }
  sync: {
    enabled: boolean
    intervalMinutes: number      // 默认 30
    includeComments: boolean     // Jira，默认 true
    allowSelfSignedCert: boolean // 默认 false
  }
  createdAt: string
  updatedAt: string
}
```

校验约束：`baseUrl` 必须是 `http` / `https` 绝对地址且不含用户名密码；`spaceKeys` / `projectKeys` 至少一个（启用时）；`intervalMinutes` 5–1440；字符串字段长度与非法字符限制；分类走现有 `sanitizeCategoryPath`。

凭据不进配置备份明文；导入备份后需重新输入（与 AI Key 一致）。

### 3.3 同步状态

存 `.kb/connectors/state.json`（随知识库目录迁移，不进入 Markdown 索引）：

```ts
export interface KbConnectorSyncState {
  connectorId: string
  cursor?: string               // 上次成功同步的服务器时间（ISO）
  lastFullReconcileAt?: string
  lastResult?: {
    startedAt: string
    finishedAt: string
    created: number
    updated: number
    unchanged: number
    missing: number
    failed: number
    errors: Array<{ externalId?: string; message: string }>
  }
}
```

---

## 4. 只读 HTTP 客户端

`connector-http.ts`：

- 基于 Electron `net.fetch`，走系统代理；局域网地址由 `ProxyManager` 现有 bypass 规则直连。
- 对外只暴露 `getJson<T>()`、`getText()`、`getBinary()`；内部统一走 `request()` 并断言 `method === 'GET'`，连接器代码没有写方法可用。
- 每个连接器的 URL 必须与规范化后的 `baseUrl` **同源**（协议、主机、端口一致）；重定向逐跳校验，跨源重定向直接拒绝；只允许 `http:` / `https:`。
- 请求头：`Accept`、`User-Agent: Doujiao-KB-Connector/<version>`、认证头。
- 超时 30 秒（附件可单独放宽到 120 秒）；JSON / 文本响应上限 10MB；附件受 `maxAttachmentBytes`（默认 20MB）限制。
- 429 按 `Retry-After` 退避；5xx / 网络错误指数退避（1s / 5s / 15s），最多 3 次；401 / 403 不重试，直接上报认证错误。
- 日志只记录方法、去敏 URL（不含 query 中的 token）、状态码、耗时，不记录响应正文。
- 自签名证书：每个连接器一个显式开关（默认关）。实现优先使用独立 Electron session 的证书校验回调；若该路径不可行，则用 Node `https` + 自定义 agent 仅对该连接器生效。开启时 UI 红色警告。该技术选型在 C1 里程碑验证。
- 内网 `http://` 允许保存，但 UI 提示「凭据将以明文 HTTP 传输」。

---

## 5. Confluence 接入

### 5.1 API（Server / DC，`/rest/api`）

| 用途 | 请求 |
| :--- | :--- |
| 空间列表 | `GET /rest/api/space?limit=100&start=0` |
| 页面枚举 | `GET /rest/api/content?type=page&spaceKey=<key>&start=<n>&limit=100&expand=version,space,body.storage,history.lastUpdated` |
| 增量查询 | `GET /rest/api/content/search?cql=space in ("A","B") and type=page and lastmodified >= "yyyy-MM-dd HH:mm"&start=<n>&limit=100&expand=version,space,body.storage` |
| 单页刷新 | `GET /rest/api/content/<id>?expand=version,space,body.storage,history.lastUpdated` |
| 附件列表 | `GET /rest/api/content/<id>/child/attachment?limit=100&expand=version,metadata` |
| 附件下载 | `GET` 附件 `_links.download`（通常 `/download/attachments/<pageId>/<filename>`） |

认证头：PAT → `Authorization: Bearer <token>`；Basic → `Authorization: Basic base64(username:password)`。PAT 需要 Confluence 7.9+（以实际部署版本为准，连接测试会明确提示 401）。

### 5.2 范围

- 基础：所选空间的全部页面。
- 附加过滤：标签（CQL `label in (...)`）、用户自定义 CQL 片段（只做 `AND` 拼接，不允许改变 `type=page` 与空间条件）。
- 页面树镜像（可选）：开启后按父页面路径生成知识库分类层级；默认全部归入连接器配置的分类。

### 5.3 正文转换（`storage-to-md.ts`）

`body.storage` 是 Confluence XHTML，需转 Markdown：

- 常规标签：`p`、`h1-h6`、`ul/ol/li`、`table/thead/tbody/tr/th/td`、`pre`、`code`、`a`、`img`、`strong/em`、`blockquote`、`hr`。
- Confluence 宏：
  - `ac:structured-macro ac:name="code"` → 围栏代码块（保留 language 参数）；
  - `info / note / warning / tip` → 引用块；
  - `ac:image` + `ri:attachment ri:filename` → 下载图片并改写为本地相对路径；
  - `ac:link` / `ri:page` → Markdown 链接；
  - `toc`、`children`、`excerpt` 等导航/展示宏忽略或只保留内容。
- HTML 实体解码、空白规范化、连续空行压缩。
- 转换失败时降级为纯文本（去标签 + 实体解码），并在同步错误里记录警告，不阻塞整条。
- 转换器选型：首选 `node-html-markdown`（纯 JS、无 DOM 依赖）；若表格/宏质量不达标，改用 `turndown` + `@mixmark-io/domino`。C1 用真实页面样例对比后确定。

### 5.4 图片附件

- 只下载正文中被引用、且扩展名为图片（png/jpg/jpeg/gif/webp/svg/bmp）的附件。
- 路径：`assets/<年>/<月>/<sha256 前 16 位>-<安全文件名>`，沿用现有附件命名逻辑。
- 下载前检查大小阈值；失败时保留原始远程链接并在正文里标注。
- 其它附件在正文末尾生成「附件」小节，列出名称与远程链接。

---

## 6. Jira 接入

### 6.1 API（Server / DC，`/rest/api/2`）

| 用途 | 请求 |
| :--- | :--- |
| 项目列表 | `GET /rest/api/2/project` |
| 搜索 | `GET /rest/api/2/search?jql=<encoded>&fields=summary,description,updated,project,issuetype,status,labels,comment,attachment&startAt=<n>&maxResults=50` |
| 单 issue | `GET /rest/api/2/issue/<key>?fields=summary,description,updated,project,issuetype,status,labels,attachment` |
| 评论分页 | `GET /rest/api/2/issue/<key>/comment?startAt=<n>&maxResults=50` |

### 6.2 范围与 JQL

- 基础 JQL：`project in (K1,K2) AND updated >= "yyyy/MM/dd HH:mm" ORDER BY updated ASC`。
- 附加过滤：标签或用户 JQL 片段，用 `AND (<fragment>)` 拼接；保存前做括号平衡检查。
- 不做 issue 删除检测之外的写操作。

### 6.3 条目内容

一个 issue 一条，正文：

```markdown
# PAY-123 支付回调超时

- 项目：支付平台（PAY）
- 类型：Bug
- 状态：已完成
- 远程链接：https://jira.tngs.com/browse/PAY-123

## 描述
…

## 评论
### 张三 · 2026-12-01 10:20
…

### 李四 · 2026-12-02 09:05
…
```

- 评论按时间升序；评论分页拉全。
- `includeComments: false` 时省略评论节。

### 6.4 Jira wiki markup → Markdown（`wiki-to-md.ts`）

自研转换器（Server 格式固定），至少覆盖：

- 标题 `h1.`–`h6.`；
- 粗体 `*text*`、斜体 `_text_`、删除线 `-text-`、下划线 `+text+`、等宽 `{{code}}`；
- 代码块 `{code:lang}…{code}`、`{code}…{code}`、`{noformat}…{noformat}`；
- 有序/无序列表 `#`、`*`，嵌套；
- 表格 `||表头||` / `|单元格|`；
- 链接 `[文字|url]`、`[url]`、issue 链接 `PAY-123`；
- 图片 `!file.png!` → 下载附件后本地引用；
- 引用 `bq. text`、`{quote}`；
- 面板 `{panel:title=…}` → 引用块；
- 水平线 `----`；
- 未识别宏保留原文占位（如 `{color:red}…{color}` 取内容）。

转换器用夹具单测覆盖，真实 issue 样例作为回归集。

---

## 7. 同步引擎

### 7.1 触发与调度

- 应用启动后启动调度器，每分钟 tick 一次，对 `enabled && now - lastRun >= interval` 的连接器发起同步。
- 应用启动时若距上次同步已超过间隔，立即补一次。
- 手动「立即同步」不受间隔限制，但同一连接器受单飞锁约束。
- 知识库目录不可用、认证失效、连接器被禁用时不调度。

### 7.2 任务流程

```text
触发 → 单飞锁 → 加载配置与凭据
     → 枚举（首次/增量/全量核对）
     → 建立 externalId → 条目路径 映射（扫描 front-matter）
     → 逐条：拉取 → 转换 → 比对 → 新建 / 更新原文 / 跳过 / missing
     → 写入并通知索引
     → 更新游标与同步结果
     → 推送进度与完成事件
```

- **首次同步**：全量分页枚举范围内的页面 / issue。
- **增量同步**：CQL / JQL 以 `cursor - 10 分钟` 为下界（防服务器时钟偏差），内容哈希去重。
- **全量核对**：每日一次或手动触发，全量列表与本地映射对比，远程已不存在的标记 missing；不删除条目。
- **单条同步**：记录页对某条目「立即同步」时，按 `externalId` 拉取单���并更新。

### 7.3 映射与幂等

- 每次同步开始时扫描知识库所有条目的 front-matter，建立 `(connectorId, externalId) → relativePath` 映射；以文件为准，用户移动或改名条目后仍能匹配。
- 同一 externalId 出现多条时，取最近更新时间的一条作为主条目，其余在同步结果里报告冲突，不自动删除。
- 内容哈希（转换后原文的 SHA-256）未变则跳过，重复执行安全。
- 远程标题变化：只更新 front-matter `title` 与 `source.name`，不重命名文件。
- Jira issue 移动项目导致 key 变化：`externalId` 用 issue id，key 仅展示；Confluence 页面移动同理用 page id。

### 7.4 更新语义

复用 `source-sync.ts` 的「只更新原文」逻辑，抽出公共函数：

1. 解析现有条目，保留 front-matter 中用户可编辑字段（`space`、`category`、`type`、`tags`、`privacy`、`status`、`supersedes`、`related`）和正文中「原文」节之前的自定义节；
2. 替换「原文 / 原始内容」节为新版本；
3. 更新 `source.sha256 / size / mtime / remote.version / remote.updatedAt`、`updatedAt`、`contentHash`；
4. `ai.status` 保持原值；若连接器开启「同步后重跑 AI」且用户已授权，则走现有 `classifyWithFallback`，否则标记 `ai.status: pending`（可选提示）并保留旧摘要。

用户若删除了「原文」节，更新时在正文末尾重新追加，不影响其它内容。

### 7.5 新建条目

- 走 `ConnectorImportWriter` 直接写文件（不经过 AI 归类管道）：
  - 标题：远程标题（截断、过滤）；
  - 空间 / 分类 / 类型 / 隐私：连接器配置；
  - 正文：类型模板的「原文」节 + 元信息；
  - `ai: { status: 'skipped' }`；
  - 文件名 `<YYYY-MM-DD>-<标题>.md`（首次导入日期），重名加后缀。
- 写入后通过现有 `onEntryUpdated` 通知 worker 索引。

### 7.6 限速与并发

- 同一连接器串行；不同连接器最多同时 2 个。
- 请求间隔默认 150ms，可配置。
- 429 / 5xx 退避时保留进度，不丢已写入条目。

### 7.7 进度与取消

- 事件 `plugin:kb:connector-progress`：
  ```ts
  { connectorId, phase: 'listing' | 'fetching' | 'writing' | 'done' | 'error',
    processed, total, created, updated, skipped, failed, message? }
  ```
- AbortController 支持「取消」；游标只在整页 / 整批成功后推进，取消后下次续跑。

---

## 8. 与现有知识库的集成

| 模块 | 改动 |
| :--- | :--- |
| `apps/host/src/shared/kb.ts` | `KbSourceType` 扩展；`KbSourceMeta.remote`；连接器配置、同步状态、进度事件、IPC 请求/响应类型 |
| `apps/host/src/main/kb/source-sync.ts` | `syncSourceEntry` 按来源类型分派；远程条目调用连接器抓取单条；「只更新原文」逻辑抽为公共函数；`scanSourceSyncStatuses` 纳入远程条目（状态来自连接器最近结果，不逐条打网络） |
| `apps/host/src/main/kb/kb-service.ts` | 创建并启动 `ConnectorSyncService`；暴露连接器方法；随 KB 目录切换重启调度 |
| `apps/host/src/main/kb/worker/watcher.ts` | `VALID_SOURCE_TYPES` 加入 `confluence`、`jira` |
| `apps/host/src/main/kb/pending-entries.ts` | 同上 |
| `apps/host/src/main/ipc/bridge.ts` | 注册 `plugin:kb:connector-*` |
| `apps/host/src/main/ipc/plugin-policy.ts` | 新通道仅官方 `knowledge-base` 插件可用；参数校验；无凭据读取接口 |
| `apps/host/src/preload/plugin.ts` | 封装 IPC |
| `packages/plugin-sdk/src/types.ts` | `KbPluginApi.connectors.*` |
| `plugins/knowledge-base` | 新增「连接器」Tab；记录页 / 搜索页来源徽标与操作 |
| `apps/host/src/main/services/config-backup-service.ts` | 新增连接器配置模块（不含密钥） |
| `registry/bundled/knowledge-base-*.zip` + 索引 | 插件版本提升后重新打包签名 |

### 8.1 IPC 契约（`plugin:kb:connector-*`）

| 通道 | 参数 | 返回 |
| :--- | :--- | :--- |
| `connector-list` | — | `KbConnectorView[]`（无密钥） |
| `connector-save` | `KbConnectorInput` | `KbConnectorView` |
| `connector-delete` | `id` | `boolean` |
| `connector-test` | `KbConnectorInput` | `{ ok, serverVersion?, user?, error? }` |
| `connector-remote-spaces` | `id` 或临时凭据 | `{ key, name }[]` |
| `connector-remote-projects` | 同上 | `{ key, name }[]` |
| `connector-sync` | `id` | `{ started: boolean }` |
| `connector-sync-entry` | `relativePath` | `KbSourceSyncResult` |
| `connector-cancel` | `id` | `boolean` |
| `connector-status` | `id?` | `KbConnectorSyncState[]` |
| `connector-full-reconcile` | `id` | `{ started: boolean }` |
| `onConnectorProgress` | callback | 取消订阅函数 |

所有参数在 `plugin-policy.ts` 做长度、类型、枚举校验；`connector-test` 允许未保存的临时配置，但凭据只在主进程内存中使用。

---

## 9. UI

`knowledge-base` 插件新增「连接器」Tab：

- 空状态：「接入 Confluence」「接入 Jira」两张卡片。
- 新建 / 编辑向导四步：
  1. 地址与认证：baseUrl、PAT 或账号密码、「测试连接」（显示服务器版本、当前用户）；
  2. 同步范围：空间 / 项目多选（从服务器拉取），可选标签、CQL / JQL；
  3. 归档位置：知识库空间、分类、条目类型、隐私级别；
  4. 同步策略：自动间隔、是否立即首次同步。
- 连接器卡片：启用状态、上次同步时间、进度条、条目数、错误摘要；按钮「立即同步 / 全量核对 / 暂停 / 编辑 / 删除」。
- 同步详情抽屉：本次新增 / 更新 / 跳过 / 失败 / 缺失统计与错误列表（不含凭据）。
- 记录页：远程条目显示来源徽标（Confluence / Jira）、版本、源链接；操作为「打开源链接」「立即同步」，替代本地文件的「打开 / 定位源文件」。
- 搜索页筛选：来源类型增加 Confluence / Jira。
- 设置页：全局默认同步间隔、请求间隔、单次同步上限；附件阈值复用现有 `maxAttachmentBytes`。

---

## 10. 安全

| 方面 | 措施 |
| :--- | :--- |
| 只读 | HTTP 客户端方法白名单 GET / HEAD；连接器不暴露写接口 |
| 凭据 | safeStorage 加密；只存主进程；插件仅见打码值；不进日志、不进明文备份 |
| 网络 | 同源校验、重定向逐跳校验、仅 http(s)；超时与响应大小限制；复用系统代理与 bypass |
| 自签名 | 每连接器显式开关，默认关，开启时警告 |
| SSRF | baseUrl 由用户提供，但仍拒绝非 http(s)、带用户信息的 URL、跨源重定向 |
| 内容 | 导入内容视为不可信数据；Markdown 安全渲染；AI 补做沿用现有提示词注入防护 |
| 隐私 | 连接器可设 `privacy: private`；private 条目不出本机、不参与云端问答、MCP 不可读 |
| 权限 | 仅有官方 `knowledge-base` 插件可调用连接器 IPC；无凭据读取通道 |
| 日志 | 不记录响应正文、认证头、token |

---

## 11. 错误处理

| 场景 | 处理 |
| :--- | :--- |
| 401 / 403 | 停止同步，连接器状态置「认证失败」，提示重新输入凭据 |
| 404 / 无权限 | 标记 missing，不删除条目 |
| 429 | 按 `Retry-After` 退避 |
| 5xx / 超时 / 网络错误 | 指数退避最多 3 次；仍失败则记录并继续下一条 |
| 附件下载失败 | 保留远程链接占位，不阻塞条目 |
| 页面 / issue 过大 | 文本截断（2MB）并记录警告 |
| 服务器时钟偏差 | 游标重叠 10 分钟 + 内容哈希去重 |
| 同步中断 / 取消 | 游标停在最后成功批次，下次续跑 |
| 知识库目录不可用 | 暂停调度并提示 |
| 配置损坏 | 逐字段容错；损坏文件改名 `.bak`，不静默覆盖 |
| 同一 externalId 多条 | 取最近更新者为主，报告冲突，不自动删除 |
| 转换失败 | 降级纯文本并记录警告 |

---

## 12. 测试

- 单元：
  - Confluence XHTML → Markdown：常规标签、代码宏、提示宏、表格、图片附件、链接、HTML 实体、异常输入降级；
  - Jira wiki → Markdown：标题、格式、代码块、列表、表格、链接、图片、面板、未识别宏；
  - URL 规范化与同源校验、重定向拒绝；
  - 只读断言：客户端不存在非 GET 方法；
  - 连接器配置校验、凭据加解密（mock safeStorage）、损坏配置容错；
  - front-matter 新旧兼容往返（含 `remote` 缺省）。
- 集成（本地假 HTTP 服务器）：
  - 分页、PAT / Basic 认证头、429 重试、401、超时、增量 CQL / JQL 参数、附件下载与大小限制。
- 同步引擎（临时知识库目录）：
  - 首次导入 → 源修改 → 只更新原文且保留用户编辑 → 源删除 → missing；
  - 中断续跑、幂等重跑、标题变化不重命名、externalId 冲突报告；
  - 断言批量导入 AI 调用次数为 0。
- 管道：临时知识库 + 假 embedder，导入后可检索。
- 手工：真实 Confluence / Jira Server、自签名证书、系统代理、千级页面性能与内存。

---

## 13. 里程碑

| 里程碑 | 内容 | 验收 |
| :--- | :--- | :--- |
| C1 基础 | 类型与配置、safeStorage 凭据、只读 HTTP 客户端、连接测试、HTML 转换器选型 | 能连上并列出空间 / 项目 |
| C2 Confluence 导入 | 枚举、正文转换、图片附件、条目写入、索引 | 选一个空间导入 N 页后可搜 |
| C3 Jira 导入 | JQL、描述与评论、图片附件 | 选一个项目导入后可搜 |
| C4 增量同步 | 游标、单条 / 批量同步、全量核对、missing、定时调度、进度事件 | 源页面修改后自动 / 手动同步只更新原文 |
| C5 UI | 连接器 Tab、状态与详情、记录页 / 搜索页标记 | 全流程可操作 |
| C6 加固 | 自签名、限速、错误、备份、测试、打包 | 打包与回归通过 |

---

## 14. 开放项（在对应里程碑验证后定论）

1. **自签名证书实现**：独立 Electron session 证书回调 vs Node https agent；C1 验证，接口不变。
2. **HTML → Markdown 转换器**：`node-html-markdown` vs `turndown + domino`；C1 用真实 Confluence 页面样例对比。
3. **PAT 最低版本**：Confluence / Jira 7.9+ 的说法以实际部署版本为准；连接测试会明确提示 401 时改用 Basic Auth。
