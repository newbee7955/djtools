# 豆角 AI 知识库（knowledge-base）设计

- 日期：2026-12-06
- 宿主仓库：`D:\wjh\project\doujiao`
- 插件 ID：`knowledge-base`，名称「知识库」
- 范围：AI 服务层、三入口收录（截图 / 剪贴板 / 资源管理器右键）、AI 归类与总结、空间与类型模板、新旧知识关系、本地向量与全文混合检索、多轮 RAG 问答、时间线、MCP 工具、配置备份迁移

---

## 1. 已定的取舍

| 问题 | 决定 |
| :--- | :--- |
| 存放位置 | 独立知识库目录（默认 `文档/豆角知识库/`），Markdown 编辑器可切换为该工作区浏览编辑 |
| 原始数据 | Markdown 文件是唯一原始数据；`.kb/` 下的索引是派生数据，可随时重建 |
| 收录确认 | 轻确认卡片：右下角显示 AI 建议，约 5 秒后自动保存，可修改 / 撤销 |
| 文件格式 | txt / md / 代码 / json / csv / png / jpg / pdf（文字层）/ docx / xlsx / pptx |
| 原文件处理 | 复制到 `assets/`；超过阈值（默认 20MB，可配置）只记录原路径、大小和 SHA-256 |
| 剪贴板入口 | 全局快捷键收录当前剪贴板 + 剪贴板历史里的「收录」按钮；不自动监听收录 |
| 图片处理 | 所有图片（截图、剪贴板图片、图片文件）直接发给支持图片输入的模型，**不经过 OCR** |
| 图片失败降级 | 原图保存进收件箱，标记 `ai: pending`，恢复后一键补做；不退回 OCR |
| 模型 | 对话与图片默认 DeepSeek-V4.1-Flash（OpenAI 兼容）；embedding 本地 bge-base-zh-v1.5 int8 |
| 分类体系 | 空间（用户定义的一级目录）+ 类型（5 种固定模板）+ 自由标签 + 隐私两级 |
| 新旧冲突 | 默认新建条目并把旧条目标记为已过时（只改 front-matter）；合并只能手动选择 |
| 问答 | 多轮对话；只依据知识库回答，附引用；找不到就明确说没找到 |
| 产品形态 | 新建 `knowledge-base` 插件负责界面；核心服务在宿主主进程 + `kb-worker` utilityProcess |
| 存储方案 | SQLite（FTS5 + int8 向量 BLOB）+ JS 暴力余弦；不用 sqlite-vec / LanceDB |
| 迁移 | 复用配置备份（新增「知识库」「AI 服务」模块）+ 手动复制知识库目录；新电脑「打开已有知识库」后自检复用索引 |
| 交付范围 | 一次完成全部功能，按里程碑 M0–M6 分阶段实现与验证 |

不做：自动监听所有复制、划词模拟 Ctrl+C、Windows 11 新版右键菜单（需打包签名的 Shell 扩展）、OCR 降级、重排序模型、`kb_ask` MCP 工具、后台定期全库冲突扫描、一键迁移包、局域网直连迁移、重要程度 / 成熟度分级（用标签代替）。

---

## 2. 架构

插件只负责 UI。模型调用、文件写入、窗口、右键菜单、快捷键、MCP 都在宿主主进程；CPU 密集的解析、embedding、检索在 `kb-worker`（不联网）。

```text
plugins/knowledge-base (WebContentsView 沙箱，React + Tailwind)
   │  SDK: kb.*
   ▼
apps/host/src/preload/plugin.ts → ipcRenderer.invoke('plugin:kb:*')
   ▼
plugin-policy.ts：knowledge.base（完整）/ knowledge.base.ingest（仅提交收录）
   ▼
宿主主进程
├─ AiService            模型配置、safeStorage 存 Key、ProxyManager 发请求、流式、用量记录
├─ KnowledgeBaseService 收录编排、任务状态机、入口（快捷键 / 截图 / 右键）、确认卡片窗口、
│                       关系判断、问答编排、MCP 工具、备份模块、插件意图分发
└─ MessagePort
   ▼
kb-worker（Electron utilityProcess）
├─ 解析器：txt/md/代码/json/csv/pdf/docx/xlsx/pptx
├─ 切块 → embedding（@huggingface/transformers + bge-base-zh-v1.5 int8）
├─ SQLite：<知识库>/.kb/index.sqlite
├─ 混合检索（向量 + FTS5，RRF 融合）
└─ 目录监听、增量索引
```

### 2.1 文件布局

```text
plugins/knowledge-base/
├── manifest.json        # permissions: [{ "capability": "knowledge.base" }]
└── src/                 # 搜索 / 问答 / 时间线 / 收录记录 / 设置

packages/plugin-sdk/src/types.ts   # 新增 knowledge.base、knowledge.base.ingest 能力与类型
packages/plugin-sdk/src/index.ts   # 新增 kb.* 封装

apps/host/src/main/ai/
├── ai-service.ts        # 模型配置、Key 加密、请求、流式、用量
├── openai-compat.ts     # OpenAI 兼容客户端（chat、图片 content、JSON 输出、embedding）
└── ai-settings-ipc.ts   # 应用设置「AI 服务」页 IPC

apps/host/src/main/kb/
├── kb-service.ts        # 编排入口，单例
├── kb-config.ts         # 目录、空间、快捷键、阈值等设置
├── jobs.ts              # 收录任务状态机与持久化
├── capture.ts           # 快捷键、截图、剪贴板、右键参数合批
├── shell-menu.ts        # HKCU 右键菜单注册 / 修正 / 移除
├── classify.ts          # 归类与总结的提示词、结构校验、降级
├── relations.ts         # 新旧关系判断与动作
├── entry-writer.ts      # front-matter 序列化、模板渲染、原子写入、附件
├── card-window.ts       # 轻确认卡片窗口
├── ask.ts               # 问题改写、相关性门槛、生成、引用校验、对话历史
├── kb-mcp-tools.ts      # kb_search / kb_read / kb_ingest_text
├── sensitive.ts         # 文本敏感内容检测
└── worker-client.ts     # worker 生命周期、退避重启、RPC

apps/host/src/main/kb/worker/
├── kb-worker.ts         # utilityProcess 入口
├── parsers/             # 各格式解析器
├── chunker.ts           # Markdown 结构切块
├── embedder.ts          # transformers.js 推理
├── store.ts             # SQLite 读写、迁移、完整性检查
├── segment.ts           # Intl.Segmenter 中文分词
├── search.ts            # 向量检索、FTS、RRF、聚合、过滤
└── watcher.ts           # 扫描与 fs.watch 增量
```

### 2.2 对现有模块的改动

| 模块 | 改动 |
| :--- | :--- |
| `container/plugin-view.ts`、`ipc/host-api.ts` | `showPlugin(pluginId)` 扩展为 `showPlugin(pluginId, intent?)`，把意图推送给目标插件 |
| `markdown-editor` 插件 | 工作区切换「我的笔记 / 知识库」；处理 `{ type: 'open-file', root: 'knowledge-base', path, heading? }`；检测文件被外部修改并提示重新加载 |
| `clipboard-history` 插件 | 条目上增加「收录到知识库」，需要 `knowledge.base.ingest` |
| `screen-pin` 插件 | 截图完成后增加「收录」动作，需要 `knowledge.base.ingest` |
| `workspace-service.ts` | 新增 `knowledge-base` 工作区，markdown-editor 可读写该工作区 |
| `config-backup-service.ts` | 新增 `knowledgeBase`、`aiProviders` 两个导出模块 |
| `mcp/tool-registry.ts` | 注册 3 个知识库工具 |
| `index.ts` | `second-instance` 处理 `--kb-ingest` 参数；启动时按设置注册右键菜单 |

---

## 3. AI 服务层

- 设置位置：应用设置 →「AI 服务」，供知识库和以后的其它 AI 功能共用。
- 模型配置项：名称、Base URL、API Key、模型 ID、「支持图片输入」开关、超时。提供「测试连接」和「测试图片输入」（发送内置小图）。
- 用途分配：
  - 对话模型：归类、总结、关系判断、问题改写、问答。默认 DeepSeek-V4.1-Flash。
  - 图片模型：可选；未指定时沿用对话模型（需开启「支持图片输入」）。
  - embedding：默认本地 bge-base-zh-v1.5；可切换为云端 OpenAI 兼容 `/embeddings`（切换后需全量重建索引）。
- 协议：OpenAI 兼容 Chat Completions；图片以 `content` 数组中的 `image_url`（base64 data URL）传入，只放在 `user` 消息里，`detail: original`。DeepSeek 模型 ID 与图片参数在 M0 对照官方文档确认。
- Key 只保存在主进程（safeStorage），插件只能拿到打码值。请求一律由主进程经 ProxyManager 发出。Base URL 必须是 https，localhost 除外。
- 用量记录：时间、用途、模型、输入 / 输出 token、耗时、成功与否；不记录内容。

---

## 4. 知识库目录与条目格式

### 4.1 目录结构

```text
<知识库>/
├── 开发/                       # 空间（用户定义，AI 不能新建）
│   └── 前端/React/2026-12-06-React 18 并发渲染要点.md
├── 工作/
├── 生活/
├── 收件箱/                     # AI 未处理或降级的条目
├── assets/2026/12/a1b2c3d4-react18.pdf
└── .kb/                        # 自动加入 .gitignore
    ├── index.sqlite
    ├── jobs/<jobId>.json
    ├── inbox/<jobId>/          # 任务原始内容
    ├── chats/<chatId>.json
    └── kb.json                 # 知识库自身信息（ID、创建时间、空间列表）
```

- 分类在空间下最多 3 层；文件名 `<YYYY-MM-DD>-<标题>.md`，重名加后缀。
- 附件：`assets/<年>/<月>/<SHA-256 前 8 位>-<文件名>`，Markdown 中用相对路径引用。
- 文件收录策略：
  - 截图 / 剪贴板图片（无持久化源路径）默认归档原图到 `assets/`；
  - 本地文件默认采用**引用源文件**模式（不复制到 `assets/`，在 `source` 中记录 `path`、`mtime`、`size`、`sha256`、`mode: link`），支持一键「打开源文件 / 定位源文件」；
  - 全局设置与轻确认卡片均支持勾选「同时归档副本到知识库 `assets/`」（`mode: copy`，受单附件大小阈值约束，默认 20MB），便于临时下载文件的留档；
  - 变更检测与同步：启动扫描、打开「收录记录」或手动点击「检查更新」时比对引用源文件的 `mtime + size`（有变动再比对 `sha256`），标出「源文件已更新 / 源文件失效」，由用户手动一键同步或批量同步（重新解析正文、刷新索引，并可选同步重跑 AI 摘要）。

### 4.2 front-matter

```yaml
title: React 18 并发渲染要点
space: 开发
category: 前端/React
type: knowledge          # problem | knowledge | reference | journal | idea
tags: [React, 并发, Suspense]
privacy: normal          # normal | private
status: active           # active | superseded
supersedes: []           # 知识库内相对路径
supersededBy: null
related: []
source: { type: file, name: react18.pdf, path: 'D:\docs\react18.pdf', size: 1832144, mtime: 1765019100000, sha256: '…', mode: link }
attachment: ../../../assets/2026/12/a1b2c3d4-react18.pdf   # 引用模式或超过阈值时省略
capturedAt: 2026-12-06T19:05:00+08:00
updatedAt: 2026-12-06T19:05:00+08:00
ai: { model: deepseek-flash, status: done }   # done | pending | skipped
contentHash: '…'
```

用 js-yaml 序列化。用户在 Markdown 编辑器里修改任何字段或正文都以文件为准。宿主只在自己修改条目时（标记过时、合并、补做 AI）写入 `updatedAt`，不改动用户保存的文件；索引中的更新时间取 `updatedAt` 与文件 mtime 的较大值。

`收件箱` 是保留空间，不出现在用户空间列表中，AI 不会把条目归入它；降级条目的 `space` 为 `收件箱`，`category` 为空。

### 4.3 类型模板

| 类型 | `type` | 正文结构 |
| :--- | :--- | :--- |
| 问题解决 | `problem` | 摘要 / 现象 / 环境 / 原因 / 解决方案 / 参考 / 原文 |
| 知识笔记 | `knowledge` | 摘要 / 要点 / 详细内容 / 原文 |
| 参考资料 | `reference` | 摘要 / 适用场景 / 原文 |
| 日志总结 | `journal` | 日期 / 事项 / 结论或感想 / 待跟进 / 原文 |
| 想法待办 | `idea` | 内容 / 下一步 / 原文 |

图片条目的「原文」节先插入原图，再写模型输出的 `content`（图中文字转写 + 画面描述）。

### 4.4 隐私两级

- `normal`：可参与云端问答，MCP 可读。
- `private`：不发送给任何云端模型（收录时跳过 AI 处理，问答时不进入上下文），MCP 不可读，只能本地搜索。收录卡片和插件里可切换。空间可设置默认隐私级别。

---

## 5. 收录流程

### 5.1 入口

| 入口 | 触发 | 内容 |
| :--- | :--- | :--- |
| 截图 | 全局快捷键（默认 `Ctrl+Alt+Shift+K`）；屏幕贴图里点「收录」 | 图片 |
| 剪贴板 | 全局快捷键（默认 `Ctrl+Alt+K`）；剪贴板历史里点「收录」 | 文本 / 图片 / 文件列表 |
| 右键文件 | `HKCU\Software\Classes\*\shell\DoujiaoKB`，命令 `"<exe>" --kb-ingest="%1"` | 文件 |
| MCP | `kb_ingest_text` | 文本 |

- 右键多选时每个文件各启动一次命令；主进程在 `second-instance` 中合并 500ms 内的路径为一批，单批最多 50 个。
- 每次启动按设置重新写入右键菜单，安装路径变化时自动修正；关闭设置时删除注册项。
- 快捷键冲突时在设置页提示并允许修改。

### 5.2 管道

```text
入口 → 建任务（原始内容写入 .kb/inbox/<jobId>/）
     → 提取：文本直接用；文件交给 worker 解析；图片不提取，直接进下一步
     → 去重：内容 SHA-256 已存在 → 卡片提示「已收录过」（打开已有 / 仍然保存）
     → 敏感检测（仅文本）：命中私钥头、常见 API Key / 令牌格式 → 跳过云端 AI，进收件箱，卡片警告
     → AI 归类与总结（一次调用）
     → 关系判断（见第 6 节）
     → 轻确认卡片
     → 原子写入 Markdown 与附件（临时文件 + rename）
     → 通知 worker 建索引
```

### 5.3 AI 归类与总结

- 输入：空间列表与各空间目录树（前 3 层 + 条目数）、最常用的 100 个标签、来源信息、内容（文本超长时取前 8000 字 + 全部标题；图片压缩到长边 ≤ 2048px）。内容用分隔符包裹并声明为资料。
- 输出 JSON：`{ space, category, isNewCategory, type, title, tags, summary, fields, content? }`
  - `fields`：按 `type` 模板要求的各节内容（如 `problem` 的现象 / 原因 / 解决方案）。
  - `content`：仅图片，图中文字转写 + 画面描述。
- 约束：`space` 必须是已有空间；优先使用已有分类；分类最多 3 层；标签最多 5 个；摘要 200 字以内。
- 校验：结构校验 + 路径过滤（禁止 `..`、绝对路径、Windows 非法字符和保留名）。失败重试一次。
- 降级：AI 不可用 / 未配置 / 两次校验失败 / 模型不支持图片 → 放入「收件箱」，标题取首行或文件名（截图为「截图 <时间>」），`ai.status: pending`。插件「收录记录」里可一键补做。

### 5.4 轻确认卡片

- 右下角置顶无边框窗口（参考 `recording-overlay-manager.ts`），显示空间、分类（下拉选择已有树或新建）、类型、标题、标签、隐私级别、摘要首行、关系判断结果。
- 5 秒倒计时，鼠标悬停暂停；按钮「保存」「修改」「撤销」。判断为「重复」时倒计时暂停，等待手动确认。
- 同时最多叠 3 张，其余合并为「还有 N 条」。保存后提示，点击在 Markdown 编辑器中打开。
- 首次启用云端 AI 处理时，弹窗说明内容会发送给哪个模型，确认后才启用。设置中可关闭「AI 处理」，关闭后全部进收件箱。

---

## 6. 新旧知识关系

### 6.1 收录时判断

1. 在同一空间内，用新条目摘要做向量检索，取相似度 > 0.8 的已有条目，最多 3 篇。`private` 条目不参与云端关系判断；新条目本身为 `private` 时跳过关系判断。
2. 有候选时，把新旧内容交给对话模型，输出每个候选的关系：`duplicate | supplement | update | conflict | unrelated` 及一句理由。
3. 默认动作：

| 关系 | 默认动作 | 对旧条目 | 卡片 |
| :--- | :--- | :--- | :--- |
| 重复 | 不保存 | 无 | 倒计时暂停 |
| 补充 | 新建，互相关联 | 双方 `related` 加入对方 | 正常倒计时 |
| 更新 / 冲突 | 新建，旧条目标记已过时 | 旧条目 `status: superseded`、`supersededBy`；新条目 `supersedes` | 正常倒计时 |
| 无关 | 正常保存 | 无 | 正常倒计时 |

- 卡片可手动改为「合并到旧条目」：在旧文档末尾追加 `## 更新（YYYY-MM-DD）`，不新建文件。该动作修改旧正文，永不作为默认。
- 标记过时只改 front-matter，正文不动；撤销时恢复。

### 6.2 检索与问答

- 搜索：已过时条目带标记，融合分数 × 0.5，显示「已被《xxx》取代」链接。
- 问答：每条资料附日期和状态；要求优先采用较新、未过时的资料，新旧同时命中时说明变化。
- 问答时发现未关联的冲突：回答列出双方和日期，默认以较新的为准，并提供「把旧条目标记为已过时」按钮。

### 6.3 时间线

- 数据全部来自 front-matter（`capturedAt`、`updatedAt`、`supersedes`、`supersededBy`、`related`），可随索引重建。
- 全局时间线：按天分组的收录 / 更新 / 标记过时事件，按空间和类型筛选。
- 主题演变：从某条目出发沿 `supersedes` / `related` 展开，按时间排列同一问题的各个版本。

---

## 7. 索引

### 7.1 范围

知识库目录下所有 `.md`，排除 `.kb/`、`assets/`、隐藏目录。

### 7.2 embedding

- `@huggingface/transformers`（底层 onnxruntime-web WASM），在 `kb-worker` 中运行。
- bge-base-zh-v1.5 int8：768 维，单块最多 512 token；CLS 池化 + L2 归一化。查询加前缀「为这个句子生成表示以用于检索相关文章：」，文档块不加。
- 模型按需下载，复用 `album-models.ts` 的下载机制（临时目录 → SHA-256 校验 → 原子替换），下载源需保证国内可访问；支持从本地文件导入。
- 用时加载，闲置 5 分钟释放 worker 内的模型。

### 7.3 切块

- 按 Markdown 标题层级切；单块 ≤ 约 400 token，相邻重叠约 50 token；代码块尽量不拆；表格按行切并重复表头。
- 每块嵌入文本 = 「标题 / 空间 / 分类 / 小节」+ 块文本。
- 每篇另生成一个摘要块：标题 + 标签 + 摘要 + 要点（或类型模板的关键节）。

### 7.4 SQLite 结构（`.kb/index.sqlite`）

| 表 | 字段 |
| :--- | :--- |
| `meta` | `schemaVersion`、`embeddingModel`、`dims`、`chunkerVersion`、`kbId` |
| `documents` | `id`、`path`、`contentHash`、`mtime`、`size`、`title`、`space`、`category`、`type`、`tags`、`privacy`、`status`、`supersedes`、`supersededBy`、`related`、`capturedAt`、`updatedAt`、`aiStatus` |
| `chunks` | `id`、`docId`、`ord`、`heading`、`text`、`textHash`、`isSummary` |
| `chunks_fts` | FTS5（外部内容表，存分词后文本） |
| `vectors` | `chunkId`、`scale`、`data`（int8 BLOB，768 字节） |

- 中文全文：入库与查询都先用 `Intl.Segmenter('zh', { granularity: 'word' })` 分词，以空格连接后存入 FTS5（`unicode61` 分词器）。
- 向量：int8 标量量化，启动时全部加载到内存矩阵（10 万块约 77MB）。

### 7.5 增量更新

- 启动扫描：比较 mtime + 大小，变化的再比内容哈希。运行期 `fs.watch` 递归监听，2 秒防抖。
- 文档变化只重新切块；`textHash` 未变的块复用旧向量。
- `embeddingModel`、`dims`、`chunkerVersion` 或 `schemaVersion` 变化 → 提示全量重建。
- 优先级：新收录 > 用户编辑 > 批量重建；批量重建可暂停 / 继续，插件显示进度。

---

## 8. 检索

```text
查询 → 向量：查询向量 × 内存 int8 矩阵 → 前 50
     → FTS5：分词查询，bm25 → 前 50
     → RRF 融合（k = 60）；已过时条目 × 0.5
     → 按文档聚合（最高块分数，每篇保留 3 个片段）
     → 过滤：空间、分类前缀、类型、标签、时间范围、来源类型、隐私
     → 前 20 篇
```

- 模型未就绪时退化为纯 FTS 检索，并提示。
- 性能目标：5 万块搜索 p95 < 300ms；单条目收录后 3 秒内可搜（不含 AI 时间）。
- 搜索界面：搜索框 + 筛选；结果显示标题、空间 / 分类、类型、片段高亮、日期、过时标记、源文件快捷操作（打开/定位及变更状态）；点击在 Markdown 编辑器中打开并定位到小节。顶部提供「AI 总结当前结果」快捷入口，基于本次命中的非 `private` 条目流式生成带 `[n]` 引用的总结（可一键转入多轮「AI 问答」继续追问）。

---

## 9. 问答（RAG）

```text
提问 → 问题改写（第 2 轮起，结合最近 6 轮）
     → 混合检索（排除 private）：前 8 块，同一文档最多 3 块，必要时补相邻块，上下文 ≤ 约 6000 token
     → 相关性门槛：无 FTS 命中且最高向量相似度 < 0.45（实测校准）→ 不调用模型，回答没找到 + 最接近的 3 篇
     → 生成（流式）
     → 引用校验：删除不在来源列表中的编号
```

- 系统提示词：只依据资料回答；关键结论标注 `[n]`；资料不足时说明缺什么，不用通用知识补充；新旧冲突按第 6.2 节处理。资料格式：编号、标题、空间 / 分类、类型、小节、日期、状态、内容。
- 范围：可限定空间或分类。
- 界面：引用为可点击标签（图片条目带缩略图），点击在 Markdown 编辑器中定位；每个回答显示 token 用量。
- 对话历史：`.kb/chats/<id>.json`，支持列表、重命名、删除。

---

## 10. MCP 工具

归属 `knowledge-base` 插件，接入现有注册表、开关和逐次确认机制。

| 工具 | 输入 | 返回 | 外部调用确认 |
| :--- | :--- | :--- | :--- |
| `kb_search` | `{query, limit?, space?, category?}` | `{results:[{path,title,space,category,type,status,snippets,score}]}` | 无逐次确认 |
| `kb_read` | `{path}`（知识库相对路径） | `{path, frontMatter, content}` | 无逐次确认 |
| `kb_ingest_text` | `{text, title?, space?}` | `{jobId}` | 需要；走同一管道并弹出确认卡片 |

`kb_search` 结果和 `kb_read` 均排除 `private` 条目；`kb_read` 拒绝 `.kb/` 与知识库外路径。

---

## 11. 迁移

| 数据 | 位置 | 迁移方式 |
| :--- | :--- | :--- |
| 条目、附件 | 知识库目录 | 用户复制目录 |
| 索引、任务、对话历史 | `.kb/` | 随目录复制 |
| 知识库设置（目录、空间默认值、快捷键、阈值、AI 处理开关） | userData | 配置备份「知识库」模块 |
| 模型配置与 API Key | safeStorage | 配置备份「AI 服务」模块（备份密码加密，导入时用新机 safeStorage 重新加密） |
| embedding 模型文件 | userData | 不迁移；重新下载或从本地文件导入 |
| 右键菜单 | 注册表 | 启动时按设置重新注册 |
| 引用模式的源文件原路径 | 原位置 | 「收录记录 → 源文件变更 / 失效引用」：提示变更并支持单条/批量同步；路径失效时选择新根目录批量重映射，用大小 + SHA-256 校验 |

「打开已有知识库」流程：读取 `.kb/kb.json` 与 `meta` → `integrity_check` → 模型与版本一致则复用索引，只增量补齐 mtime / 哈希变化的文档 → 列出失效引用。知识库目录位于网盘同步文件夹时提示 SQLite 被并发写入可能损坏（损坏会自动重建）。

---

## 12. 安全

| 方面 | 措施 |
| :--- | :--- |
| API Key | safeStorage；不传给插件；请求只从主进程经 ProxyManager 发出；https（localhost 例外） |
| 插件权限 | `knowledge.base` 仅 `knowledge-base`（publisher `doujiao-official`）；`knowledge.base.ingest` 给 `clipboard-history`、`screen-pin`；markdown-editor 获得 `knowledge-base` 工作区读写 |
| 路径 | `workspaceChild` / `local-path` 校验；分类与附件名过滤；拒绝符号链接 |
| 右键参数 | 仅存在的普通文件；单批 ≤ 50；> 100MB 拒绝解析 |
| 解析 | worker 内执行；单文件 60 秒超时；OOXML 解压限制条目数与解压后总大小；加密 PDF 提示不支持；xlsx 用 SheetJS 官方 CDN 发布版本 |
| 提示词注入 | 内容以分隔符声明为资料；模型输出只当数据并经结构校验；回答按 Markdown 渲染，禁止原始 HTML，外链点击需确认 |
| 隐私 | `private` 不出本机、MCP 不可读；首次云端处理需授权；日志不记内容 |

---

## 13. 错误处理

| 场景 | 处理 |
| :--- | :--- |
| 任务中断 | `.kb/jobs/<id>.json` 状态机：captured → extracted → classified → confirmed → written → indexed；启动续跑 |
| AI 401/403 | 提示检查配置，不重试，任务进收件箱 |
| AI 429 / 5xx / 超时 | 1 分钟 / 5 分钟 / 30 分钟退避，仍失败进收件箱 |
| AI 输出不合法 | 重试一次，仍失败进收件箱 |
| worker 崩溃 | 退避重启；5 分钟内 3 次则暂停索引并提示；收录写文件不受影响 |
| SQLite 损坏 | 改名 `.corrupt`，全量重建 |
| 模型未下载 / 下载失败 | 搜索与问答退化为纯 FTS，提示下载 |
| 知识库目录不可用 | 服务暂停，各入口提示 |
| 撤销 | 卡片期内丢弃任务；保存后 24 小时内可在「收录记录」撤销：文件进回收站，恢复被标记过时的旧条目 |
| 外部修改冲突 | markdown-editor 检测外部修改并提示重新加载；宿主写文件均为原子替换 |

---

## 14. 测试

沿用 `apps/host/tests/*.test.mjs`。

- 单元：切块；分词 + FTS；RRF；int8 量化误差；front-matter 往返；分类与路径过滤；关系 → 动作映射；任务状态机续跑；各解析器（夹具含压缩炸弹、加密 PDF）；OpenAI 兼容客户端（模拟服务：流式、429、非法 JSON、图片 content）；右键参数合批；敏感检测；配置备份新模块往返。
- 管道：确定性假 embedder 跑通「收录 → 写入 → 索引 → 检索 → 问答引用」。真实 bge 测试需环境变量开启，记录耗时与内存。
- 检索质量：约 50 组中文问题 → 期望文档，断言 recall@5 不低于阈值（向量 / FTS / 混合三种模式）。
- 迁移：建知识库 → 复制到新路径 + 新 userData → 打开，断言 embedding 调用次数为 0；修改一篇后断言只重算该篇。
- 手动清单：Win10 / Win11 右键菜单；全局快捷键与冲突提示；确认卡片交互；视觉模型收录截图；完整迁移流程。

---

## 15. 里程碑

| 里程碑 | 内容 | 验收 |
| :--- | :--- | :--- |
| M0 技术验证 | `node:sqlite` 与 `better-sqlite3` 选型（含 FTS5、打包）；`Intl.Segmenter` 中文分词效果；transformers.js 在 utilityProcess 中运行 bge-base；DeepSeek 图片输入的模型 ID 与参数 | 验证记录与选型结论 |
| M1 AI 服务层 | 设置页、Key 存储、OpenAI 兼容客户端、测试按钮、用量记录 | 能用 DeepSeek 完成文本与图片测试 |
| M2 收录基础 | 知识库目录、空间、类型模板、文本 / 剪贴板收录、归类总结、确认卡片、任务状态机 | 快捷键收录文本生成正确 Markdown |
| M3 图片与文件 | 截图 / 图片走视觉模型、各格式解析器、附件与阈值、右键菜单 | 三入口全部可用 |
| M4 索引与搜索 | kb-worker、切块、embedding、SQLite、增量、混合检索、搜索界面、markdown-editor 打开意图 | 性能目标与 recall 基准达标 |
| M5 关系、问答、时间线与源文件同步 | 新旧关系、多轮问答、搜索页 AI 总结、时间线、主题演变、文件默认引用源文件 + 变更提示与手动单条/批量同步 | 冲突场景回答正确说明新旧；源文件修改后可检测提示并一键/批量同步 |
| M6 MCP、迁移、加固 | 3 个 MCP 工具、备份模块、打开已有知识库、失效引用修复、安全加固、打包 | 迁移测试通过；安装包验证 |
