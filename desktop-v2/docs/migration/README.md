# 豆角 1.x → 2.0 插件功能迁移对照表

豆角功能迁移核对 · 2026-12-18　|　Windows x64　|　1.x 1.7.3 工作区 → 2.0 Preview 9 工作区及发行目录

**八个已有插件**　按 1.x 用户操作拆出 389 项，251 项在当前源码中有对应实现，104 项部分对应，31 项未找到对等功能，1 项需复验，2 项因版本隔离保留差异。另有 12 个旧插件尚无独立入口，共 256 项。宿主的 29 项公共能力另列。

**范围调整**　内置浏览器 `browser`、轻便记事本 `notepad` 和 C 盘清理 `disk-cleaner` 均已排除。三者不建功能页、不计缺口、不列开发任务。保留旧版文件。其他插件的外部链接、平台登录、Markdown 与知识库资料仍按各自用途核对。

这是源码核对文档。表内编号用于追溯和复验，不能换算成开发完成率。

**查阅入口**　[八个已有插件](#八个已有插件)　·　[其他十二个插件](#尚无独立入口的插件)　·　[宿主](#公共宿主)　·　[差异索引](gaps.md)　·　[接口反查](interfaces.md)　·　[知识库方法](knowledge-methods.md)　·　[核对口径](#核对口径)

## 八个已有插件

点击插件名查看每一项的旧版操作、现有行为、差异、复验条件与源码位置。功能编号如 [KB-002](knowledge-base.md#L22) 可直接搜索。

| 原范围 → 2.0 插件 | 1.x 来源或版本 | 核对项 | 有对应实现 | 部分对应 | 缺少功能 | 待核实 | 隔离保留 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [知识库](knowledge-base.md) `knowledge-base` | [1.7.3](D:/wjh/project/doujiao/plugins/knowledge-base/manifest.json) | 151 | 102 | 41 | 7 | 0 | 1 |
| [Markdown 编辑器](markdown-editor.md) `markdown-editor` | [1.5.4](D:/wjh/project/doujiao/plugins/markdown-editor/manifest.json) | 42 | 11 | 19 | 11 | 1 | 0 |
| [文件工作区](file-workspace.md) | 宿主与编辑器 | 23 | 7 | 10 | 6 | 0 | 0 |
| [开发者工具](dev-toys.md) `dev-toys` | [1.0.0](D:/wjh/project/doujiao/plugins/dev-toys/manifest.json) | 36 | 21 | 11 | 4 | 0 | 0 |
| [应用设置与全局 AI 服务](settings.md) | 宿主内设 | 60 | 40 | 16 | 3 | 0 | 1 |
| [视频下载器](downloader.md) `video-downloader` | [1.0.1](D:/wjh/project/doujiao/plugins/downloader/manifest.json) | 13 | 12 | 1 | 0 | 0 | 0 |
| [Samba 文件管理](samba-manager.md) `samba-manager` | [1.0.3](D:/wjh/project/doujiao/plugins/samba-manager/manifest.json) | 17 | 16 | 1 | 0 | 0 | 0 |
| [时光相册](time-album.md) `time-album` | [1.8.2](D:/wjh/project/doujiao/plugins/time-album/manifest.json) | 47 | 42 | 5 | 0 | 0 | 0 |
| **八个插件合计** |  | 389 | 251 | 104 | 31 | 1 | 2 |

### 最影响使用的差异

| 插件 | 操作路径与现状 | 核对项 |
| --- | --- | --- |
| 知识库 | 资源管理器右键已有菜单注册、收录队列、预览和待审链路。旧版解析失败时保留链接、悬浮确认卡、自动保存和合并整体撤销有缺口。 | [KB-001](knowledge-base.md#L21)、[KB-002](knowledge-base.md#L22)、[KB-012](knowledge-base.md#L32)、[KB-023](knowledge-base.md#L48)、[KB-024](knowledge-base.md#L49)、[KB-031](knowledge-base.md#L56) |
| 知识库 | 默认查证、全局模型、引用和追问都在知识库内。私密资料不能加入原有的本机问答，早期上下文改用最多 12 轮节选，冲突复核需离开问答。 | [KB-057](knowledge-base.md#L97)、[KB-058](knowledge-base.md#L98)、[KB-059](knowledge-base.md#L99)、[KB-062](knowledge-base.md#L102)、[KB-065](knowledge-base.md#L105) |
| Markdown 编辑器 | 可分栏预览和保存。草稿恢复与直接写回原文件不同。光标行即时渲染、Git 写操作和右键只收录选中文本缺失。 | [MD-013](markdown-editor.md#L33)、[MD-016](markdown-editor.md#L41)、[MD-038](markdown-editor.md#L68)、[MD-039](markdown-editor.md#L69)、[MD-042](markdown-editor.md#L72) |
| 文件工作区 | 可切换目录、读写、移动和恢复文件。目录定位、个别历史版本操作和 Git 签出缺失。收录时读取已保存内容。 | [FW-002](file-workspace.md#L20)、[FW-010](file-workspace.md#L28)、[FW-017](file-workspace.md#L40)、[FW-021](file-workspace.md#L44)、[FW-023](file-workspace.md#L46) |
| 开发者工具 | 常用转换和校验已有实现。仍缺上次工具恢复、结果互换及二维码图片复制。实时联动与按命令运行需分开看。 | [DT-002](dev-toys.md#L22)、[DT-010](dev-toys.md#L35)、[DT-019](dev-toys.md#L49)、[DT-034](dev-toys.md#L74)、[DT-035](dev-toys.md#L75) |
| 应用设置与全局 AI 服务 | 全局模型与用途分配、相册模型仓管理、抖音 Cookie 授权、低内存预警、OCR 语言切换与全屏截图、`clipboard_write` 及 `Merge/Overwrite` + Samba/对象存储分组备份均已实现。MCP 仍缺剪贴板历史查询，便携版更新需手动替换。 | [ST-019](settings.md#L42)、[ST-039](settings.md#L72)、[ST-046](settings.md#L79)、[ST-058](settings.md#L96) |
| 视频下载器 | 抖音与 B 站解析、多 P 选集、创作者搜索分页、画质选择与 FFmpeg 混流均已原生实现。抖音授权改用系统浏览器登录 + 本机 DPAPI 保存 Cookie，不内嵌浏览器。 | [DL-002](downloader.md#L22)、[DL-003](downloader.md#L23)、[DL-012](downloader.md#L32) |
| Samba 文件管理 | 内置 SMB2/NTLMv2 客户端、DPAPI 档案管理、异步缩略图、流式上传下载与文本/图片预览。视频流通过本机 HTTP Range 票据 + FFmpeg 解码播放与外链打开。 | [SM-003](samba-manager.md#L23)、[SM-015](samba-manager.md#L35)、[SM-016](samba-manager.md#L36) |
| 时光相册 | 内置 `dj-time-album` 与 SQLite WAL 库，支持本地目录及 S3/OSS/COS/MinIO/R2 只读扫描、EXIF 摆正、InsightFace 人物聚类与快照恢复、dHash/色彩搜图与重复优选、Windows OCR、内置 `places.json` 足迹地图、以及 FFmpeg 关键帧检索与窗内播放。 | [AL-016](time-album.md#L39)、[AL-025](time-album.md#L48)、[AL-043](time-album.md#L66) |

**复验时容易混淆的两个右键操作**　[KB-002](knowledge-base.md#L22) 是 Windows 资源管理器对文件发起收录，[MD-042](markdown-editor.md#L72) 是编辑器中仅收录选中的文字。前者有对应链路，后者未找到同等入口。

## 尚无独立入口的插件

以下 12 个插件以 1.x 源码为基准逐项列出。个别基础能力已被知识库、应用设置或其他插件使用，例如 OCR、文件读写或模型调用。这里统计能否从原插件完成相应流程。点击插件名可查看具体操作和复验条件。

| 1.x 插件及 ID | 源码版本 | 随包版本 | 市场最高记录 | 未迁移项 | 功能范围 |
| --- | --- | --- | --- | --- | --- |
| [智能助手](ai-assistant.md) `ai-assistant` | [1.0.4](D:/wjh/project/doujiao/plugins/ai-assistant/manifest.json) | 1.0.4 | 1.0.1 | 51 | 授权目录、会话、审批、场景、工具、审计、计划任务和撤销 |
| [剪贴板历史记录](clipboard-history.md) `clipboard-history` | [1.2.1](D:/wjh/project/doujiao/plugins/clipboard-history/manifest.json) | 1.2.1 | 1.0.3 | 12 | 监听与暂停、保留规则、图文回写、置顶、搜索及入库 |
| [桌面文件暂存岛](drop-shelf.md) `drop-shelf` | [1.0.1](D:/wjh/project/doujiao/plugins/drop-shelf/manifest.json) | 1.0.1 | 1.0.0 | 14 | 拖入拖出、暂存副本、浮窗侧边栏、粘贴和 ZIP |
| [轻量图片编辑](image-editor.md) `image-editor` | [1.1.0](D:/wjh/project/doujiao/plugins/image-editor/manifest.json) | — | 1.1.0 | 21 | 截图、画布、标注、裁剪、撤销、图库和输出 |
| [局域网快传](lan-transfer.md) `lan-transfer` | [1.1.0](D:/wjh/project/doujiao/plugins/lan-transfer/manifest.json) | 1.1.0 | 1.0.1 | 14 | 主机和手机网页、配对、共享、文件收发与文本 |
| [音视频转换](media-converter.md) `media-converter` | [1.0.0](D:/wjh/project/doujiao/plugins/media-converter/manifest.json) | — | 1.0.0 | 13 | 转码、音频、GIF、快剪、压缩、队列与取消 |
| [对象存储管理](object-storage.md) `object-storage` | [1.0.5](D:/wjh/project/doujiao/plugins/object-storage/manifest.json) | 1.0.5 | 1.0.4 | 20 | 多种连接、桶和对象、传输、预览与分享 |
| [OCR 文字识别](ocr-recognizer.md) `ocr-recognizer` | [1.0.0](D:/wjh/project/doujiao/plugins/ocr-recognizer/manifest.json) | — | 1.0.0 | 12 | 识别工作台、离线与视觉引擎、文字整理、历史和导出 |
| [远程协助](remote-assist.md) `remote-assist` | [1.2.1](D:/wjh/project/doujiao/plugins/remote-assist/manifest.json) | 1.2.1 | 1.0.2 | 33 | 账号、设备、授权、观看、控制、剪贴板、文件和消息 |
| [屏幕贴图标注](screen-pin.md) `screen-pin` | [1.1.0](D:/wjh/project/doujiao/plugins/screen-pin/manifest.json) | 1.1.0 | 1.0.1 | 19 | 创建、独立贴图、穿透、标注、输出与入库 |
| [屏幕录制与 GIF](screen-recorder.md) `screen-recorder` | [1.0.0](D:/wjh/project/doujiao/plugins/screen-recorder/manifest.json) | — | 1.0.0 | 16 | 屏幕或区域、音频、浮栏、批注、录制、取消及保存 |
| [AI 视频分析](video-analyzer.md) `video-analyzer` | [1.4.10](D:/wjh/project/doujiao/plugins/video-analyzer/manifest.json) | 1.4.10 | 1.4.9 | 31 | 来源、字幕与转写、分镜、报告、追问和收录 |
| **合计** | — | — | — | 256 | 逐项见各页 |

## 公共宿主

宿主的 [宿主、插件中心与公共接口](host.md) 单列，覆盖插件发现、市场、安装、升级、启停、授权、主窗口和托盘。2.0 可从本地安装签名包并独立升级、回滚。在线市场、权限增量提示、手动置顶排序和统一下载抽屉等流程存在缺口。

| 范围 | 核对项 | 有对应实现 | 部分对应 | 缺少功能 | 待核实 | 隔离保留 |
| --- | --- | --- | --- | --- | --- | --- |
| [宿主、插件中心与公共接口](host.md) | 29 | 9 | 8 | 11 | 0 | 1 |

本次共核对 **674 项**，包括现有八个插件的 389 项、其他 12 个插件的 256 项和公共宿主的 29 项。其中有相互依赖的操作，例如编辑器提交 Git 和工作区写入 Git，从两个入口分别核对。合计表示表格行数，不能当作去重的底层能力或独立开发任务数。

## 发行范围

1. 旧版以 [宿主 1.7.3](D:/wjh/project/doujiao/apps/host/package.json)、各插件源码和清单为准。原目录有 21 份插件清单。与 [随包清单](D:/wjh/project/doujiao/apps/host/src/main/plugins/bundled-plugins.json) 及 [市场清单](D:/wjh/project/doujiao/registry/plugins-registry.json) 取并集后没有新增 ID。两份清单原有 13 和 20 个 ID，按当前范围筛选后分别为 12 和 17 个。市场最高记录取本地清单里每个 ID 的最高版本，未请求在线市场。

2. 纳入的 18 个旧插件中，6 个存在同名 2.0 插件（含 `video-downloader`、`samba-manager` 与 `time-album`），另 12 个没有。文件工作区取自旧宿主工作区服务与编辑器，应用设置取自旧宿主设置和全局 AI，二者没有旧版同名独立清单。因此共有 20 个功能页，覆盖 18 个保留插件和 2 组从宿主拆出的功能，另附 1 个公共宿主页。

3. 2.0 按 [构建目标](../../build.ps1#L49)、[架构分工](../../ARCHITECTURE.md#L44)、八份 app.json 与本地 Preview 9 完整包中的实际 .djn 文件核对。`panel`、`runtime-window`、`runtime-service` 和文档处理组件按依赖归入业务功能。升级样例与旧版测试包不重复计数。

| 已交付插件 | 1.x 源码版本或归属 | 随包版本 | 市场最高记录 | 2.0 清单和包文件 | 界面方式 |
| --- | --- | --- | --- | --- | --- |
| [知识库](knowledge-base.md) | [1.7.3](D:/wjh/project/doujiao/plugins/knowledge-base/manifest.json) | 1.7.3 | — | [knowledge-base-2.4.0.djn](../../plugins/knowledge-base/app.json) | 原生模块 API 3 |
| [Markdown 编辑器](markdown-editor.md) | [1.5.4](D:/wjh/project/doujiao/plugins/markdown-editor/manifest.json) | 1.5.4 | 1.5.2 | [markdown-editor-2.4.0.djn](../../plugins/markdown-editor/app.json) | 原生模块 API 3 |
| [文件工作区](file-workspace.md) | 宿主与编辑器 | — | — | [file-workspace-2.4.0.djn](../../plugins/file-workspace/app.json) | 界面协议 API 2 |
| [开发者工具](dev-toys.md) | [1.0.0](D:/wjh/project/doujiao/plugins/dev-toys/manifest.json) | — | 1.0.0 | [dev-toys-2.4.0.djn](../../plugins/dev-toys/app.json) | 界面协议 API 2 |
| [应用设置与全局 AI 服务](settings.md) | 宿主内设 | — | — | [settings-2.4.0.djn](../../plugins/settings/app.json) | 原生模块 API 3 |
| [视频下载器](downloader.md) | [1.0.1](D:/wjh/project/doujiao/plugins/downloader/manifest.json) | 1.0.1 | 1.0.0 | [video-downloader-2.4.0.djn](../../plugins/video-downloader/app.json) | 原生模块 API 3 |
| [Samba 文件管理](samba-manager.md) | [1.0.3](D:/wjh/project/doujiao/plugins/samba-manager/manifest.json) | — | 1.0.3 | [samba-manager-2.4.0.djn](../../plugins/samba-manager/app.json) | 原生模块 API 3 |
| [时光相册](time-album.md) | [1.8.2](D:/wjh/project/doujiao/plugins/time-album/manifest.json) | 1.8.2 | 1.3.0 | [time-album-2.4.0.djn](../../plugins/time-album/app.json) | 原生模块 API 3 |

例如知识库随 1.x 主程序内置，在当前本地市场清单中缺席。Markdown 编辑器源码和随包为 1.5.4，市场只记录到 1.5.2。用户操作均以工作区源码为准。下载器清单 ID 为 `video-downloader`，源码文件夹为 `downloader`。

## 核对口径

每行围绕一项可观察的操作及其结果。先读 1.x 页面、菜单、快捷键、SDK、宿主处理或本机服务，再查 2.0 打包目标、界面事件、服务分发、计算模块和存储行为。相同入口下的参数分支可合成一行，关键流程、权限、持久化和失败恢复分行记录。每一项都有旧端定位、当前判断和可重复检查的条件。

| 状态 | 本表采用的判断方式 |
| --- | --- |
| 有对应实现 | 有对应入口和主要处理路径。仍需验证运行结果、边界条件和真实操作体验。 |
| 部分对应 | 部分步骤存在，旧版的模式、范围、触发条件、输出或交互有差异。 |
| 缺少功能 | 已有该插件或宿主能力，但在当前相应模块内未找到同等用户流程。隐私等有意改变的产品行为也记录差异。 |
| 未迁移 | 没有对应独立插件或可完成原工作流的入口。每个保留的旧功能仍列出复验要点。 |
| 待核实 | 已有相关控件或代码，静态证据不足以判断核心交互。目前为 [MD-027](markdown-editor.md#L52) 编辑撤销与重做。 |
| 按隔离约束保留差异 | 明确保持两版数据、配置、安装记录隔离。作为回归边界保留，不要求打通旧数据。 |

**读表方法**　源码列如 `旧K·1440` 表示该页文件索引中旧 K 文件的第 1440 行。点击编号或源码链接跳转。旧源码使用本机绝对路径，2.0 使用相对文档目录的路径。若查看器不支持行号锚点，可在文件索引找到路径，再按行号或功能 ID 搜索。未迁移项以旧源码、2.0 发行范围和现有入口交叉判断，缺失项给出的新端位置可能仅是相近实现。

**覆盖复核**　[知识库服务反查](knowledge-methods.md)将 78 个公开实例方法映射到功能项。[公共接口反查](interfaces.md)将迁移范围内的 20 组 266 个权限请求与注册处理函数配对，附保留范围内 13 个旧 MCP 工具和开发者工具 46 个新命令。接口可达性、实现范围和用户能否完成操作需分别核对。附表不计入 674 行。

## 证据与限制

- [Preview 9 验收记录](../../tests/reports/S9.md#验收证据)记载了此前的签名包安装、独立升级和回滚、窗口复用与弹出、工作区打开和保存，以及通过 `--kb-ingest` 发起的预览、收录和待审检查。这些证据仅对应报告列出的样本。

- [旧阶段知识库记录](../../tests/reports/S4-knowledge.md#与-1x-的行为差异及验证范围)涉及临时菜单注册及 Shell 调用。[AI 会话](../../tests/reports/S4-agents.md)和[来源同步](../../tests/reports/S4-sources.md)有合成数据或回环服务证据。需在当前版本分别补实机点击、不同来源格式、真实服务授权和结果验证。

- 本次没有逐条运行上述复验步骤。特别是 Windows 资源管理器实际点击、实体快捷键、中文输入、第三方模型与服务、远控设备、长时任务和恢复行为，仍需独立测试。表中“有对应实现”不能据此改写为测试通过。

- 仅用源码比较当前工作区。未连接用户账号，未读写用户配置、数据库和真实知识资料。后续如复验，沿用 [2.0 隔离规范](../../CONTRIBUTING.md#L28)，使用独立配置、合成样本和临时目录。

## 本次比对基线

两个工作区均有基线提交之外的文件，提交号仅用于定位。下列指纹按相对路径排序，依次拼接 UTF-8 相对路径、一个空字节及文件内容的 SHA-256 原始摘要，再对拼接结果取 SHA-256。指纹用于识别源码快照，文件数不代表逐行审阅量。

- 1.x 源码根目录为 `D:/wjh/project/doujiao`，main 基线 `aa9fc34`。宿主、SDK、视频解析及插件源码中的 TS、TSX、JS、JSON、CJS、MJS、Vue 文件，加各版清单、旧宿主版本文件和市场清单，共 473 份。原目录的完整指纹用于验证只读范围，不改变迁移排除项。
  `238610f7638c6860958e5e354d9acd19b768a1a7c04e81224c01bf9129a0fea2`

- 2.0 源码根目录为 `C:/Users/Admin/.codex/worktrees/doujiao-plugin-runtime/doujiao/desktop-v2`，`codex/doujiao-plugin-runtime` 基线 `37b6252`。统计 crates、runtime、native、plugins 中的 Rust、SQL、TOML、app.json，排除构建目录，另含构建脚本、README 和架构说明，共 229 份。
  `561e1c564c9aa12c000e0b5a2ce7b18fe933d773d9f3fc9327f59481a412fba6`

- 本地发行包 `Doujiao2-Preview9-win-x64.zip` 的 SHA-256 与 [发行记录](../../tests/reports/S9.md#L16) 一致。仅核对存档及其五个包名，未重新构建，也未证明当前每份工作区文件都与旧二进制逐字对应。
  `1a8648d44256212fb460187adca296ab2dab1d9e2946189ae077ab47702c110f`
