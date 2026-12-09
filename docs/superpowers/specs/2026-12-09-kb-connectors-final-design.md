# 豆角知识库 Confluence / Jira 连接器最终设计

- 日期：2026-12-09
- 宿主仓库：`D:\wjh\project\doujiao`
- 背景：本文为三份候选设计合并后的最终方案（初版设计存于 git `0fbca3b`），后续以本文为准
- 范围：从本地部署（Server / Data Center 8.x+）的 Confluence 与 Jira 只读拉取文档入库、按空间/项目批量导入、单页粘贴导入、增量同步与删除检测；不修改源站任何数据

---

## 1. 已定的取舍

| 问题 | 决定 |
| :--- | :--- |
| 部署与认证 | Server / DC 8.x+；PAT（Bearer）首选、Basic Auth 兜底；凭据 safeStorage 加密，仅存主进程 |
| 只读保证 | 三层：代码 GET-only + 路径白名单 + 同源校验；服务端专用只读账号（引导创建）；UA 标识可审计 |
| 采集范围 | 按空间 / 项目勾选 + 可选标签、CQL / JQL 过滤；另有单页粘贴入口 |
| 隐私与 AI | 默认 `private` 不出本机；批量导入 `ai.status: skipped`；确定性摘要照常生成（保证检索质量）；用户可对条目 / 连接器解除 private 后手动补做 AI |
| 同步触发 | 手动「立即同步」+ 打开插件轻检查（默认开）+ 定时轮询（默认关；开启后默认 60 分钟，范围 5–1440） |
| 增量判变 | 列表 version / updated 预筛 → 归一化正文 SHA-256 终判（SHA 相同则跳过） |
| 删除检测 | 周期全量对账（距上次 >24h 自动、可手动）+ 单条 GET 404 确认；missing 不自动删除本地副本 |
| 更新写入 | 原地更新：只替换「原文」节与 source 元数据；用户改过原文节则告警、不静默覆盖 |
| 外部身份 | Confluence pageId；Jira **数字 issue id**（KEY 仅展示——跨项目移动会变 KEY）；连接器 UUID + externalId 共同构成同步身份 |
| 已有条目查找 | `documents` 表加列 O(1) 查找；索引不可用时降级为 front-matter 扫描 |
| 附件 | 正文图片下载（阈值复用现有 `maxAttachmentBytes`，每页 ≤20 张，超限 / 失败保留远程链接）；Jira 附件与其余附件只列名称与链接 |
| 网络出口 | 主进程 `net.fetch` 走系统代理与现有 bypass；内网主机名代理风险 P0 验证，必要时每连接器「直连」开关 |
| URL 校验 | 拒绝内嵌用户名密码；支持上下文路径（`http://host/jira`）；http 仅限内网主机（私有 IP / localhost / 内网域名），公网主机强制 https |
| 自签证书 | 一期严格校验（建议运维把内部 CA 加入系统信任库）；P0 确认存在未受信实例后，加每连接器开关（默认关 + 红色警告） |
| 备份 | 连接器配置不含凭据；换机后重新输入 PAT |
| 中断恢复 | 游标整批推进；取消 / 中断后从最后成功批次续跑，重跑全程幂等 |
| MCP | 不新增工具；连接器条目默认 private，现有 `kb_search` / `kb_read` 按 private 规则天然排除 |
| 实现形态 | 宿主主进程 `kb/connectors/` 模块；插件独立「连接器」Tab |

不做：webhook 推送（桌面端不可达）、双向写回、Cloud 版 OAuth / ADF、SSO / Cookie 会话模拟、Jira 附件下载、全量附件归档、权限细粒度映射、MCP 新工具、全局快捷键 / 右键菜单、独立连接器插件。

---

## 2. 总体架构

连接器是主进程内有状态模块：配置持久化、凭据加密、分页拉取、转换、增量比对都在主进程完成；内容落为普通 `.md` 条目后，索引 / 搜索 / 问答 / MCP 无需任何感知（watcher 自动增量索引）。

```text
plugins/knowledge-base（连接器 Tab：配置向导、导入预览、进度；记录页远程同步区）
        │  plugin:kb:connector-*（IPC，仅官方 knowledge-base 插件）
        ▼
宿主主进程（唯一联网方；kb-worker 保持零网络）
├─ ConnectorConfigStore        连接器配置 CRUD、safeStorage 凭据、校验
├─ ConnectorHttpClient        GET-only、路径白名单、同源与重定向校验、限速、退避
├─ ConfluenceConnector        空间/页面枚举、CQL、storage → Markdown、图片附件
├─ JiraConnector               项目/issue 枚举、JQL、wiki markup → Markdown、评论分页
├─ ConnectorImportWriter       新建条目（复用现有模板与原子写）、更新原文节、附件落盘
└─ ConnectorSyncService       调度、单飞锁、增量游标、全量对账、进度与取消事件
        ▼
现有机制全部复用：entry-writer 原子写 / source-sync 分节模型 / kb-worker watcher 索引 / 敏感检测 / 确认卡片（单页入口）
```

### 2.1 文件布局

```text
apps/host/src/main/kb/connectors/
├─ connector-config.ts        # 配置读写、校验、safeStorage 凭据
├─ connector-http.ts          # 只读 HTTP 客户端、限速、重试、同源校验
├─ connector-types.ts         # 公共类型与 Provider 接口
├─ connector-sync.ts          # 调度、任务、游标、对账、进度事件、单飞锁
├─ connector-import.ts        # 条目写入、图片附件、更新原文节
├─ confluence/
│  ├─ client.ts               # REST 调用、分页、URL 形态解析
│  ├─ mapper.ts               # 页面/空间 → 条目草稿
│  └─ storage-to-md.ts        # Confluence XHTML → Markdown（基于转换库定制宏规则）
├─ jira/
│  ├─ client.ts               # 搜索、单 issue、评论分页
│  ├─ mapper.ts
│  └─ wiki-to-md.ts           # Jira wiki markup → Markdown（自研，格式固定）
└─ url-forms.ts               # Confluence/Jira URL 形态解析（单页粘贴入口用）
```

改动点见第 9 节集成表。

---

## 3. 数据模型

### 3.1 类型扩展（`apps/host/src/shared/kb.ts` 与 `packages/plugin-sdk/src/types.ts` 两份副本同步）

```ts
export type KbSourceType = 'screenshot' | 'clipboard' | 'file' | 'mcp' | 'confluence' | 'jira'

export interface KbRemoteSourceRef {
  connectorId: string             // 连接器 UUID，身份键之一
  provider: 'confluence' | 'jira'
  externalId: string              // Confluence pageId / Jira 数字 issue id（稳定）
  externalKey?: string            // spaceKey / issueKey，仅展示
  version?: string                // Confluence version.number（Jira 不用此字段）
  updatedAt?: string              // 源端更新时间（ISO）
  url?: string                    // 浏览器可打开的源地址；打开前校验 origin == 连接器 baseUrl
  rawSha256?: string              // 上次同步时「原文」节内容哈希（判变 + 用户改动检测）
  deletedAt?: string              // 服务端 404 确认后写入
  detachedAt?: string             // 用户解除关联后写入，此后不再同步
}

export interface KbSourceMeta {
  type: KbSourceType
  name?: string
  path?: string                   // 远程源存 URL（记录页「打开原文」一致体验）
  size?: number
  mtime?: number                  // 源端更新时间毫秒值
  mode?: KbFileIngestMode
  sha256: string
  remote?: KbRemoteSourceRef      // 仅远程源；旧条目缺省，normalizeParsedFrontMatter 兼容
}
```

### 3.2 条目 front-matter 示例

```yaml
title: 支付网关接入指南
space: 工作
category: Confluence/PAY
type: reference
tags: [支付, 网关]
privacy: private
status: active
source:
  type: confluence
  name: 支付网关接入指南
  path: http://confluence.internal/pages/viewpage.action?pageId=123456
  sha256: 9f2c8e…
  remote:
    connectorId: 8f3c2a1d
    provider: confluence
    externalId: '123456'
    externalKey: PAY
    version: '17'
    updatedAt: 2026-12-01T02:00:00+08:00
    url: http://confluence.internal/pages/viewpage.action?pageId=123456
    rawSha256: a1b2…
capturedAt: 2026-12-09T10:00:00+08:00     # 首次导入时间
updatedAt: 2026-12-09T10:00:00+08:00      # 本地最后同步时间
ai: { status: skipped }
contentHash: …
```

- `capturedAt` 固定为首次导入时间；远端时间只存 `remote.updatedAt`，时间线语义不乱。
- 远程标题变化：只更新 front-matter `title` 与 `source.name`，**不重命名文件**（引用 / 关系不断裂）。

### 3.3 连接器配置

明文配置存 `userData/kb-connectors.json`；PAT / 密码经 safeStorage 加密为 base64 单独存（沿用 `ai/ai-service.ts` 模式），返回插件的对象只含 `hasSecret: true` 与打码值，**没有读回明文的通道**。

```ts
export interface KbConnectorConfig {
  id: string
  provider: 'confluence' | 'jira'
  label: string
  baseUrl: string                   // 支持上下文路径；规范化去尾斜杠；拒绝内嵌凭据
  auth: { mode: 'pat' | 'basic'; username?: string }
  scope: {
    spaceKeys?: string[]            // Confluence
    projectKeys?: string[]          // Jira
    labels?: string[]               // 可选，CQL label in (...) / JQL labels
    extraCql?: string               // 可选，仅 AND 拼接，不允许改写 type=page 与空间条件
    extraJql?: string               // 可选，AND (...) 拼接，保存前括号平衡检查
  }
  target: {
    space: string                   // 目标 KB 空间
    category?: string                // 分类模板前缀，如 'Confluence' 或开启树镜像时的根
    entryType: KbEntryType           // 默认 reference
    privacy: KbPrivacy              // 默认 private
    mirrorPageTree: boolean          // Confluence 可选：按父页面路径生成分类层级（受 3 层上限）
  }
  sync: {
    enabled: boolean                 // 轮询开关，默认 false
    intervalMinutes: number          // 默认 60，范围 5–1440
    includeComments: boolean         // Jira，默认 true
    reprocessAiOnSync: boolean       // 默认 false；仅对非 private 条目生效且需已授权
    directConnection: boolean        // 绕过系统代理直连，默认 false；P0 后按需暴露
    allowSelfSignedCert: boolean      // 默认 false；P0 后按需暴露，开启时红色警告
    maxItems: number                  // 单连接器条数上限，默认 5000
    requestIntervalMs: number        // 请求节流，默认 150
  }
  createdAt: string
  updatedAt: string
}
```

### 3.4 同步状态（`.kb/connectors/state.json`，随知识库目录迁移）

```ts
export interface KbConnectorSyncState {
  connectorId: string
  cursor?: string                  // 上次成功批次后的源端 max(updated)（ISO）
  lastFullReconcileAt?: string
  lastResult?: {
    startedAt: string
    finishedAt: string
    created: number; updated: number; unchanged: number; missing: number; failed: number
    errors: Array<{ externalId?: string; message: string }>
  }
}
```

### 3.5 索引侧

`documents` 表新增可空列 `source_remote_id`、`connector_id` 并建索引；迁移与全量重建时从 front-matter `remote` 回填（Markdown 唯一真相不变）。同步时 SQL 直查定位已有条目；索引不可用时降级为 front-matter 扫描建映射（A/B 的机制兜底）。同一 externalId 映射多条时取最近更新者为主条目，同步结果报告冲突、不自动删除。

---

## 4. 只读保证（三层）

1. **代码层**：`connector-http.ts` 只暴露 `getJson / getText / getBinary`，内部断言 `method === 'GET'`；路径白名单：Confluence 限 `/rest/api/` 与 `/download/`（附件下载），Jira 限 `/rest/api/2/`；URL 必须与规范化 `baseUrl` **同源**，重定向逐跳校验，跨源拒绝。单元测试用 mock fetch 断言永不发出写请求。
2. **账号层（真正的兜底）**：设置向导与文档明确建议管理员创建专用账号、仅授予目标空间 / 项目的 View 权限；测试连接成功后展示账号身份，便于管理员在服务端权限与访问日志上核查——即便程序有 bug，服务端也写不了任何东西。
3. **审计层**：请求头 `User-Agent: Doujiao-KB-Connector/<version>`；服务端访问日志可验证应用只发 GET。

若新版 Jira DC 的搜索接口要求 POST（P0 验证），做成**签名固定的只读搜索封装**（白名单单一 URL + 固定 body schema），不开放通用 POST 能力。

---

## 5. 网络与 TLS

- `net.fetch` 走 Electron session 系统代理与现有私有网段 bypass；**内网主机名（如 `jira.internal`）可能误走外网代理**——P0 必须验证，必要时暴露每连接器 `directConnection` 开关。
- `baseUrl` 校验：http/https 绝对地址、拒绝 `user:pass@host`、支持上下文路径；`http://` 仅允许私有 IP / localhost / 内网域名后缀，公网主机强制 https（凭据不明文出公网）。
- 超时 30s（附件下载放宽至 120s）；JSON / 文本响应 ≤10MB；单页 storage ≤2MB（超限截断并计警告）；附件受现有 `maxAttachmentBytes`（默认 20MB）约束。
- 429 按 `Retry-After` 退避；5xx / 网络错误指数退避（1s / 5s / 15s）最多 3 次；401 / 403 不重试直接上报认证错误。
- 自签证书：一期 `net.fetch` 严格校验，建议运维将内部 CA 加入 Windows 系统信任库；P0 确认存在未受信实例后加 `allowSelfSignedCert` 每连接器开关（默认关、开启时红色警告），实现优先走独立 Electron session 的证书回调。

---

## 6. Confluence 接入

### 6.1 API（`/rest/api`，PAT → `Authorization: Bearer`；Basic → `Authorization: Basic`）

| 用途 | 请求 |
| :--- | :--- |
| 测试连接 | `GET /rest/api/user/current` |
| 空间列表 | `GET /rest/api/space?type=global&limit=500` |
| 首次全量 | `GET /rest/api/content?type=page&spaceKey=X&limit=50&start=N&expand=version,space,ancestors` |
| 增量候选 | `GET /rest/api/content/search?cql=type=page and space in ("A","B") and lastmodified >= "yyyy-MM-dd HH:mm"&limit=50` |
| 单页详情 / 删除确认 | `GET /rest/api/content/{id}?expand=body.storage,version,space,ancestors,history.lastUpdated`（404 = 已删除） |
| 附件定位 | `GET /rest/api/content/{id}/child/attachment?filename=X` → `_links.download` |

### 6.2 范围

- 基础：所选空间的全部页面；附加：标签（CQL `label in (...)`）与用户 CQL 片段（只做 `AND` 拼接，不改写 `type=page` 与空间条件）。
- 可选页面树镜像：开启后按父页面路径生成分类层级（`<category>/<父页面>/<父页面>`，受现有 3 层分类上限约束）；默认关闭，全部归入配置分类。
- 单页粘贴入口兼容 URL 形态：`viewpage.action?pageId=`、`/spaces/<key>/pages/<id>`、`/display/<Space>/<Title>`（标题形态按 Space + 标题查询定位）、纯 pageId。

### 6.3 正文转换（storage XHTML → Markdown）

- 转换器选型：C1 用真实页面样例对 `node-html-markdown` 与 `turndown + @mixmark-io/domino` 做 bake-off，选定后定制 Confluence 规则；纯字符串解析、无脚本执行。
- 常规标签：标题、段落、粗斜体、链接、表格、有序 / 无序列表、引用、水平线、`pre`。
- 宏：`ac:structured-macro code` → 围栏代码块（保留 language）；info / note / warning / tip / panel → blockquote + 提示语；`ac:image` + `ri:attachment` → 下载图片改写本地相对路径；`ac:link` / `ri:page` → Markdown 链接；`@user` 提及 → 纯文本；`toc` / `children` 等导航宏忽略；**未知宏 → `⚠️ 不支持的宏：<名称>` 占位，内容不丢**；drawio / 图表宏 → 原文链接兜底。
- 转换整体失败 → 降级纯文本（去标签 + 实体解码）并计警告，不阻塞条目。
- 正文顶部加面包屑引用 `> {空间名} / {父页面路径}`；其它附件在文末「附件」小节列名称与远程链接。
- 摘要确定性生成：首段文本前 200 字（保证 summary 检索块质量，不依赖 AI）。

### 6.4 图片附件

- 只下载正文引用、扩展名为图片的附件；路径 `assets/<年>/<月>/<sha 前 16>-<安全文件名>`，按 SHA 去重（沿用现有原子附件写）。
- 单图受 `maxAttachmentBytes` 约束、每页 ≤20 张；超限 / 失败保留远程链接并在正文标注。

---

## 7. Jira 接入

### 7.1 API（`/rest/api/2`）

| 用途 | 请求 |
| :--- | :--- |
| 测试连接 | `GET /rest/api/2/myself` |
| 项目列表 | `GET /rest/api/2/project` |
| 搜索（全量 / 增量同一端点） | `GET /rest/api/2/search?jql=<encoded>&fields=summary,description,created,updated,project,issuetype,status,priority,assignee,reporter,labels,comment,attachment&startAt=N&maxResults=50` |
| 单 issue / 删除确认 | `GET /rest/api/2/issue/{id}?fields=…`（404 = 已删除） |
| 评论分页 | `GET /rest/api/2/issue/{id}/comment?startAt=N&maxResults=50` |

- 基础 JQL：`project in (K1,K2) [AND labels…] [AND (<用户片段>)] [AND updated >= "yyyy-MM-dd HH:mm"] ORDER BY updated ASC`；保存前做括号平衡检查。
- `externalId` 用数字 issue id；KEY 仅展示（跨项目移动会变 KEY）。若实例描述 / 评论返回 ADF 对象（新版 DC），做 ADF 基础转换（段落 / 标题 / 列表 / 代码 / 引用），未知节点降级纯文本。

### 7.2 条目正文

```markdown
# PAY-123 支付回调超时

- 项目：支付平台（PAY） · 类型：Bug · 状态：已完成 · 优先级：P1
- 经办人：张三 · 报告人：李四
- 创建：2026-11-30 · 更新：2026-12-01
- 远程链接：http://jira.internal/browse/PAY-123

## 描述
…（wiki markup → Markdown）

## 评论
### 张三 · 2026-12-01 10:20
…
```

- 评论按时间升序、分页拉全；`includeComments: false` 时省略。
- 自定义字段一期只取固定白名单（上表 fields），避免字段爆炸。
- Jira 图片附件语法 `!file.png!` → 下载后本地引用；其它附件只列链接。
- 摘要确定性生成：「{状态} · {类型} · {优先级}」+ 描述首行。
- 单页粘贴入口兼容 `/browse/KEY`、纯 KEY、带 `jql=` 的搜索链接（识别为查询导入）。

---

## 8. 同步引擎

### 8.1 触发与调度

- 调度器每分钟 tick，对 `enabled && now - lastRun >= interval` 的连接器发起；应用启动时距上次已超间隔则立即补一次。
- 手动「立即同步」不受间隔限制；同一连接器单飞锁；不同连接器并发 ≤2，同连接器内请求串行 + 节流（默认 150ms）。
- 打开知识库插件时轻量检查（全局设置，默认开；仅一次增量查询，受单飞锁约束不与手动同步叠加）。
- 知识库目录不可用、认证失效、连接器禁用时暂停调度。

### 8.2 任务流程

```text
触发 → 单飞锁 → 加载配置与凭据
     → 枚举（首次全量 / 增量 CQL、JQL）
     → SQL 按 (connectorId, externalId) 定位已有条目（索引不可用则扫 front-matter 建映射）
     → 逐条：拉取 → 转换 → 判变 → 新建 / 更新原文 / 跳过
     → 通知索引 → 游标整批推进 → 推进度事件
     → （距上次对账 >24h 或手动）全量对账 → 标记 missing
```

### 8.3 判变链（B 的双层机制）

```text
列表预筛：version != 本地 remote.version（Jira: updated != remote.updatedAt）→ 候选
终判：    归一化正文 SHA-256 == remote.rawSha256 → 跳过（unchanged）
          不同 → 拉详情 → 更新
游标：    cursor = 本批成功处理条目的源端 max(updated)；重叠窗口 10 分钟防时钟偏差
```

- 预筛省流量（评论 / 附件变动导致的 lastModified 误报由 SHA 终判吸收）；重跑幂等。

### 8.4 原地更新与用户改动保护

- 只替换「原文 / 原始内容」节 + `source.sha256 / size / mtime` + `remote.version / updatedAt / rawSha256` + `updatedAt / contentHash`；原文节之上的用户笔记、改过的 type / tags / title / privacy 完全不动。
- **用户改动检测**：同步前比当前文件原文节 SHA 与 `remote.rawSha256`，不一致 = 用户改过原文节 → UI 告警（单条列出，用户选择覆盖 / 跳过），**不静默覆盖**。
- 用户删除了原文节 → 在正文末尾重新追加。
- AI：默认保持旧摘要；`reprocessAiOnSync` 开启且条目非 private 且已授权时才重跑 `classifyWithFallback`；同步结果里提示可手动「补做 AI」（基于已存原文重新归类，不重新访问源站）。

### 8.5 新建条目

- `ConnectorImportWriter` 直接写文件（不进 AI 归类管道）：标题取远程标题（过滤 / 截断）；空间 / 分类 / 类型 / 隐私按连接器配置；正文 = 元信息 + 类型模板「原文」节 + 确定性摘要；`ai: { status: 'skipped' }`；文件名 `<YYYY-MM-DD>-<标题>.md`、重名加后缀；`capturedAt` = 首次导入时间。
- 敏感检测照跑（内网文档也可能贴着密钥）：命中强制 private（覆盖连接器默认）。
- private 条目跳过关系判断与云端处理（与现有规则一致）。
- 写入后经现有 `onEntryUpdated` 通知 worker 索引；worker `VALID_SOURCE_TYPES` 加入 `confluence` / `jira`。

### 8.6 删除与失权

- **全量对账**：全量列表与本地映射 diff，远程不存在的标 missing；距上次对账 >24h 自动在下一次增量后追加，也可手动「全量核对」。
- 单条同步时 GET 404 双重确认后写 `remote.deletedAt`；403（权限被收回）同样标 missing。
- missing / deletedAt **不自动删除本地副本**；UI 列出让用户「删除本地条目」或「解除关联」（写 `detachedAt`，条目变普通条目不再同步）。
- 删除连接器：只删配置与同步状态，已导入条目全部保留为普通条目。

### 8.7 进度与取消

```ts
// 事件 plugin:kb:connector-progress
{ connectorId, phase: 'listing' | 'fetching' | 'writing' | 'reconciling' | 'done' | 'error',
  processed, total, created, updated, unchanged, missing, failed, message? }
```

- AbortController 支持「取消」；游标只在整批成功后推进，取消后从最后成功批次续跑。

---

## 9. 与现有知识库的集成

| 模块 | 改动 |
| :--- | :--- |
| `shared/kb.ts` + `packages/plugin-sdk/src/types.ts` | `KbSourceType` 扩展；`KbSourceMeta.remote`；连接器配置 / 同步状态 / 进度事件 / IPC 类型（两份副本同步改） |
| `kb/entry-writer.ts` | `cleanSourceMeta` / `normalizeParsedFrontMatter` 支持 `remote`；「只更新原文」抽为与 source-sync 共用的公共函数 |
| `kb/source-sync.ts` | `syncSourceEntry` 按来源类型分派，远程条目转连接器单条同步；`scanSourceSyncStatuses` 纳入远程条目（状态读最近同步结果，不逐条联网） |
| `kb/kb-service.ts` | 创建并启动 `ConnectorSyncService`；暴露连接器方法；随 KB 目录切换重启调度 |
| `kb/worker/watcher.ts`、`pending-entries.ts` | `VALID_SOURCE_TYPES` 加入 `confluence`、`jira` |
| `kb/worker/store.ts` | `documents` 加 `source_remote_id` / `connector_id` 列 + 迁移回填 |
| `ipc/bridge.ts`、`ipc/plugin-policy.ts`、`preload/plugin.ts` | `plugin:kb:connector-*` 通道；限官方 `knowledge-base` 插件 + `knowledge.base` 能力；参数 shape / 长度 / 枚举校验；无凭据读取通道 |
| `services/config-backup-service.ts` | 新增「KB 连接器」模块（不含凭据） |
| `plugins/knowledge-base` | 新增「连接器」Tab；记录页 / 搜索页来源徽标与操作 |
| `registry/bundled/knowledge-base-*.zip` + 索引 | 插件版本提升后重打包签名 |

### 9.1 IPC 契约（`plugin:kb:connector-*`）

| 通道 | 参数 | 返回 |
| :--- | :--- | :--- |
| `connector-list` | — | `KbConnectorView[]`（无凭据） |
| `connector-save` | `KbConnectorInput`（secret 只在保存时传入一次） | `KbConnectorView` |
| `connector-delete` | `id` | `boolean`（条目保留） |
| `connector-test` | `KbConnectorInput`（允许未保存草稿） | `{ ok, serverVersion?, user?, error? }` |
| `connector-remote-spaces` / `connector-remote-projects` | `{ connectorId } \| { draft }` | `{ key, name }[]` |
| `connector-import-preview` | `{ connectorId, scope }` | `{ items: [{ externalId, title, updatedAt, version, existingPath? }] }` |
| `connector-import-url` | `{ connectorId, urlOrKey, target }` | `{ jobId }`（单篇，走现有确认卡片） |
| `connector-sync` | `id` | `{ started: boolean }` |
| `connector-sync-entry` | `relativePath` | `KbSourceSyncResult` |
| `connector-cancel` | `id` | `boolean` |
| `connector-status` | `id?` | `KbConnectorSyncState[]` |
| `connector-full-reconcile` | `id` | `{ started: boolean }` |
| `onConnectorProgress` | callback | 取消订阅函数 |

---

## 10. UI（knowledge-base 插件）

### 10.1 连接器 Tab（新增）

- 空状态：「接入 Confluence」「接入 Jira」卡片；顶部常驻**单页粘贴输入框**（URL / pageId / issue KEY → 走确认卡片，单篇可选择隐私、可用 AI 归类）。
- 新建 / 编辑向导四步：① 地址与认证（baseUrl、PAT / Basic、「测试连接」显示服务器版本与当前用户）→ ② 同步范围（空间 / 项目多选，可选标签、CQL / JQL）→ ③ 归档位置（空间、分类、树镜像开关、类型、隐私默认值）→ ④ 同步策略（轮询开关与间隔、是否立即首次同步）。
- 连接器卡片：状态（正常 / 同步中 / 认证失败 / 内网不可达 / 已暂停）、上次同步、条目数、进度条；按钮「立即同步 / 全量核对 / 暂停 / 编辑 / 删除」。
- 批量导入预览：仿 `DirectoryIngestModal` 的扫描-勾选体验（标题、远端更新时间、版本、是否已收录）；勾选后静默批量收录，进度条可取消、单批上限与截断提示复用现有做法。
- 同步详情抽屉：新增 / 更新 / 跳过 / 失败 / missing 计数与错误列表（不含凭据）。

### 10.2 记录页与搜索页

- 记录页：远程条目显示来源徽标、版本、源链接；操作为「打开原文（origin 校验后交系统打开）」「立即同步」，与现有本地源文件同步区并列；「源已删除 / 用户已改动原文节」单独分组告警。
- 搜索页：来源类型筛选增加 Confluence / Jira；命中显示「上次检查时的已知状态 + lastCheckedAt」，不做实时联网校验（与现有 `enrichFileHitSource` 延迟探测策略一致）。

### 10.3 设置页

- 全局项：打开插件时轻检查开关、默认请求间隔、单次同步条数上限；附件阈值复用现有 `maxAttachmentBytes`。

---

## 11. 安全

| 方面 | 措施 |
| :--- | :--- |
| 只读 | GET-only 客户端 + 路径白名单 + 同源与逐跳重定向校验；专用只读账号引导；UA 可审计 |
| 凭据 | safeStorage；仅存主进程；插件只见打码值；不进日志、不进备份明文、无读回通道 |
| SSRF | baseUrl 用户显式配置但仍拒绝非 http(s)、内嵌凭据、跨源重定向；http 仅限内网、公网强制 https |
| 内容 | 导入内容视为不可信数据：转换器纯字符串解析；Markdown 安全渲染；AI 补做沿用现有提示词注入防护 |
| 隐私 | 默认 private 不出本机、不进云端问答、MCP 不可读；敏感命中强制 private |
| 权限 | 连接器 IPC 限官方 `knowledge-base` 插件 + `knowledge.base` 能力 |
| 日志 | 不记录响应正文、认证头、token；URL 记录去敏 |

---

## 12. 错误处理

| 场景 | 处理 |
| :--- | :--- |
| 401 / 403（认证） | 停止本轮，连接器置「认证失败」、暂停轮询，提示重设凭据 |
| 404 / 无权限（单条） | 标 missing，不删除条目 |
| 429 | 按 `Retry-After` 退避 |
| 5xx / 超时 / 网络错误 | 指数退避最多 3 次；仍失败记录并继续下一条 |
| 内网不可达 / VPN 断开 | 标记状态、轮询自动重试，不惊扰用户 |
| 附件下载失败 | 保留远程链接占位，不阻塞条目 |
| 页面 / issue 过大 | 2MB 截断 + 警告 |
| 转换失败 | 降级纯文本 + 警告 |
| 服务器时钟偏差 | 游标重叠 10 分钟 + version + SHA 双重去重 |
| 同步中断 / 取消 | 游标停在最后成功批次，下次续跑；重跑幂等 |
| 条数超限 | 达到 maxItems 停止并在结果说明，提示缩小范围 |
| 同一 externalId 多条本地条目 | 取最近更新者为主，报告冲突，不自动删除 |
| 用户改过原文节 | 告警、单条让用户选择，不静默覆盖 |
| 知识库目录不可用 | 暂停调度（沿用知识库整体暂停语义） |
| 配置损坏 | 逐字段容错；损坏文件改名 `.bak`，不静默覆盖 |

---

## 13. 备份迁移

- 配置备份新增「KB 连接器」模块：连接器配置 + 范围 + 目标位置，**不含凭据**（换机后重输 PAT，UI 注明）。
- 条目本体在知识库目录随目录迁移；同步状态 `.kb/connectors/state.json` 随目录走，游标可继续。

---

## 14. 测试

沿用 `node --test apps/host/tests/kb-*.test.mjs`。

- 单元：XHTML→MD（常规标签、代码 / 提示宏、表格、图片、未知宏、实体、异常输入降级、转换库 bake-off 夹具）；wiki→MD（标题、格式、代码块、列表、表格、链接、图片、面板、未识别宏）；URL 形态解析（三种 Confluence 形态 + KEY + jql 链接）；URL 规范化与同源 / 重定向拒绝；**GET-only 断言（mock fetch 收到非 GET 直接失败）**；PAT / Basic 头拼装且日志与错误不含 secret；分页翻完不漏不重；version + SHA 双层判变；用户改原文节的告警路径；按身份键更新不生成 `-2` 文件；配置校验（http 公网拒绝、内嵌凭据拒绝、上下文路径规范化、JQL 括号平衡）；凭据加解密（mock safeStorage）与损坏配置容错；front-matter 新旧兼容往返（`remote` 缺省）。
- 集成（`node:http` 假服务模拟两套 API）：分页、429 退避、401、超时、增量 CQL / JQL 参数、附件下载与大小限制。
- 同步引擎（临时知识库目录）：首次导入 → 源修改 → 只更新原文且保留用户小节 → **断言用户改过的原文节触发告警** → 源删除 → 对账标 missing → 中断续跑 / 幂等重跑 / 标题变化不重命名 / externalId 冲突报告 → 断言批量导入 AI 调用次数为 0。
- 管道：临时知识库 + 假 embedder，导入后可检索、来源筛选可用。
- 手动：真实 Server / DC 实例（只读账号、服务端日志确认只有 GET、自签证书、系统代理与主机名 bypass、千级页面性能、断开 VPN 的错误提示）。

---

## 15. 里程碑

| 里程碑 | 内容 | 验收 |
| :--- | :--- | :--- |
| **P0 真实实例验证** | 版本号与形态、上下文路径、可用认证、搜索 / 详情端点分页与版本字段、内网代理直连、样本页面 / issue 夹具（表格、代码宏、图片、评论） | 端点清单 + 样本夹具落库，后续不再假设版本 |
| C1 连接基础 | 类型扩展、配置与 safeStorage、GET-only 客户端、测试连接、转换器 bake-off 选型 | 能连真实实例并列出空间 / 项目；服务端日志只有 GET |
| C2 Confluence 导入 | 枚举、转换、图片附件、预览勾选、条目写入、索引 | 选一个空间导入后可搜；含表格 / 代码宏 / 图片的页面转换可读、图片离线可看 |
| C3 Jira 导入 | JQL、描述与评论、图片附件、单页 KEY 导入 | 选一个项目导入后可搜；重复导入同 issue 只更新不新增 |
| C4 同步引擎 | 增量判变链、单条 / 批量同步、全量对账、missing、轮询调度、进度与取消、用户改动告警 | 远端改一段 → 同步后仍是同一文件、本地笔记保留、命中新内容；改过的原文节触发告警 |
| C5 UI 与单页入口 | 连接器 Tab、向导、详情抽屉、记录页 / 搜索页标记、单页粘贴入口 | 全流程可操作；单页粘贴走确认卡片 |
| C6 加固 | 备份模块、限速、错误映射完善、自签证书决策落地、测试补齐、插件重打包 | 测试清单全过；打包与回归通过 |

---

## 16. P0 待验证清单（结论写回本文）

> 状态（2026-12-09）：C1–C6 已按本文实现并通过自动化测试（KB 套件 201/201、host 类型检查、插件构建全绿，见实施计划）。以下 6 项需在真实实例上验证后回填结论；如结论与假设不符，按各条注明的调整点处理。

1. 实例确切版本（是否 DC 9.x+、搜索 API 是否仍为 GET `/rest/api/2/search`）；若必须 POST，按第 4 节做签名只读封装例外。
2. PAT 可用性；能否创建专用只读账号；是否强制 SSO（禁本地认证时需管理员侧例外）。
3. 内网地址是 IP 还是主机名；主机名是否被系统代理误路由（必要时启用 `directConnection`）。
4. http 还是内部 CA https 还是未受信自签（决定 `allowSelfSignedCert` 是否交付）。
5. 真实页面 storage 样本中的宏分布（决定转换器选型与降级规则覆盖面）。
6. Jira 描述 / 评论格式是 wiki markup 还是 ADF。
