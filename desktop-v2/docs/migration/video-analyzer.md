# AI 视频分析 · VA

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [video-analyzer 1.4.10](D:/wjh/project/doujiao/plugins/video-analyzer/manifest.json)。随宿主内置 1.4.10。声明的能力包括 `media.convert`、`media.merge`、`media.frames`、`media.subtitle`、`media.transcribe`、`ai.proxy`、`vision.models`、`knowledge.base.ingest`、`download.enqueue`、`browser.login`、`workspace`、`network.request`。

2.0 未找到对应的独立插件。核对依据为 [发行目标](../../build.ps1) 和 [随包清单](README.md#发行范围)。表内“未迁移”指从该插件入口无法完成此流程。

视频分析依赖链接解析、媒体处理、转写、模型与文档出口。共用模型入口不会自动提供分析任务。

**共 31 项**　未迁移 31

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 来源与任务

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| VA-001 | 选择及拖入多个本地视频 | 未迁移 | 无本插件入口 | 混合格式文件核对任务数及异常输入 | [旧A·410](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L410) [旧A·1770](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1770) |
| VA-002 | 解析 BV、短链、B 站合集及抖音链接 | 未迁移 | 无本插件入口 | 采用允许使用的素材核对集数、顺序和标题 | [旧A·437](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L437) [旧A·1780](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1780) |
| VA-003 | 选集、全选、全不选及清晰度选择 | 未迁移 | 无本插件入口 | 仅将指定条目和清晰度加入列表 | [旧A·503](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L503) [旧A·1823](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1823) |
| VA-004 | 下载认领、进度与失败超时 | 未迁移 | 无本插件入口 | 下载结束后可用本地文件继续处理 | [旧A·590](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L590) [旧A·631](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L631) |
| VA-005 | 视频完整性检查及备用源重试 | 未迁移 | 无本插件入口 | 截断文件不可作为有效完成项 | [旧A·672](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L672) [旧A·695](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L695) |
| VA-006 | 逐项或整批运行、移除和清理已结束任务 | 未迁移 | 无本插件入口 | 移除队列项不删除磁盘产物 | [旧A·1371](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1371) [旧A·2007](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2007) |

## 本机预处理

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| VA-007 | 检测、安装或离线导入转写组件 | 未迁移 | 无本插件入口 | 分别检查组件缺失、导入、失败恢复 | [旧A·359](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L359) [旧A·1427](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1427) |
| VA-008 | 视觉打分模型与运行库提示 | 未迁移 | 无本插件入口 | 下载中断可恢复，缺失时提示明确 | [旧A·389](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L389) [旧A·1709](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1709) |
| VA-009 | 选择并下载转写模型 | 未迁移 | 无本插件入口 | 检查精度选择、下载进度和失败说明 | [旧A·1417](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1417) [旧A·1945](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1945) |
| VA-010 | 转写引擎及中文、英文、日语、韩语、自动语言 | 未迁移 | 无本插件入口 | 更改后核对实际调用的参数 | [旧A·1903](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1903) [旧A·1925](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1925) |
| VA-011 | 提取内嵌字幕和解析 SRT 时间段 | 未迁移 | 无本插件入口 | 逐段对照起止时间与文本 | [旧A·993](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L993) [旧A·2554](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2554) |
| VA-012 | 无字幕时本地语音转写及引擎回退 | 未迁移 | 无本插件入口 | 无字幕样本确认走转写，组件缺失走备用路径 | [旧A·1006](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1006) [旧A·1026](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1026) |
| VA-013 | 关键帧提取、损坏来源处理 | 未迁移 | 无本插件入口 | 坏输入有明确错误或重新获取 | [旧A·1043](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1043) [旧A·1058](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1058) |
| VA-014 | 快速、均衡、精细与上限帧预算 | 未迁移 | 无本插件入口 | 检查 8、24、96 与最高 500 帧档位 | [旧A·129](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L129) [旧A·1881](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1881) |
| VA-015 | 完整和快速打分、OCR 与语义去重 | 未迁移 | 无本插件入口 | 比较重复片段与画面文字变化 | [旧A·730](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L730) [旧A·1898](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1898) |
| VA-016 | 分镜拼图、均匀抽稀及首尾保留 | 未迁移 | 无本插件入口 | 超出请求限制仍保留完整本地结果 | [旧A·1117](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1117) [旧A·1129](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1129) |
| VA-017 | 拼图保存及落盘失败处理 | 未迁移 | 无本插件入口 | 失败后仍可预览待发送内容 | [旧A·1137](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1137) [旧A·1151](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1151) |
| VA-018 | 大图查看、适应、原尺寸、拖动与键盘缩放 | 未迁移 | 无本插件入口 | 核对放大中心和关闭后原页面 | [旧S·96](D:/wjh/project/doujiao/plugins/video-analyzer/src/components/SheetLightbox.tsx#L96) [旧S·178](D:/wjh/project/doujiao/plugins/video-analyzer/src/components/SheetLightbox.tsx#L178) |

## 发送确认、分析和追问

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| VA-019 | 发送前核对字幕、转写与分镜 | 未迁移 | 无本插件入口 | 取消时不调用远程模型 | [旧A·2098](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2098) [旧A·2118](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2118) |
| VA-020 | 持久系统提示词和单次任务提示词 | 未迁移 | 无本插件入口 | 更换任务检查作用范围 | [旧A·2180](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2180) [旧A·2190](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2190) |
| VA-021 | 长上下文提示与同批复用确认 | 未迁移 | 无本插件入口 | 超长内容可调整，跨批次不能误套用 | [旧A·2207](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2207) [旧A·2218](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2218) |
| VA-022 | 仅保存预处理结果 | 未迁移 | 无本插件入口 | 核对文件且不产生分析调用 | [旧A·1221](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1221) [旧A·2228](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2228) |
| VA-023 | 视觉模型路由和请求兼容降级 | 未迁移 | 无本插件入口 | 模型未配置时提示配置，超限时核对降级 | [旧A·788](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L788) [旧A·1292](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1292) |
| VA-024 | 增量展示思考和报告、执行耗时 | 未迁移 | 无本插件入口 | 正文与思考分区，折叠不丢失内容 | [旧A·829](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L829) [旧T·47](D:/wjh/project/doujiao/plugins/video-analyzer/src/components/ThinkingPanel.tsx#L47) |
| VA-025 | 停止生成、保留部分报告 | 未迁移 | 无本插件入口 | 停止后不再追加，正确标记未完成结果 | [旧A·925](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L925) [旧A·1320](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1320) |
| VA-026 | 报告预览、原文及打开结果目录 | 未迁移 | 无本插件入口 | 核对 Markdown、时间戳和磁盘产物 | [旧A·114](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L114) [旧A·2306](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2306) |
| VA-027 | 将首版报告收录到知识库 | 未迁移 | 无本插件入口 | 核对来源和正文 | [旧A·1406](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1406) [旧A·2081](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2081) |
| VA-028 | 基于报告追问、可选附带最近视频的拼图 | 未迁移 | 无本插件入口 | 有无缓存各一次，核对发送范围和上下文估算 | [旧A·1523](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1523) [旧A·2489](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2489) |
| VA-029 | 保存、复制和清空追问 | 未迁移 | 无本插件入口 | 各视频记录隔离，清空不删除首版报告 | [旧A·1641](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1641) [旧A·1660](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1660) |
| VA-030 | 追问记录单独收录 | 未迁移 | 无本插件入口 | 核对收录内容与所选会话一致 | [旧A·1649](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1649) [旧A·2359](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L2359) |

## 组件恢复

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| VA-031 | 诊断 VC++ 运行库缺失并打开官方获取入口 | 未迁移 | 无本插件入口 | 核对缺失提示与入口，运行库可用时重新探测 | [旧A·1447](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1447) [旧A·1707](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1707) [旧A·1717](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx#L1717) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/video-analyzer/src/App.tsx](D:/wjh/project/doujiao/plugins/video-analyzer/src/App.tsx) |
| 旧S | [plugins/video-analyzer/src/components/SheetLightbox.tsx](D:/wjh/project/doujiao/plugins/video-analyzer/src/components/SheetLightbox.tsx) |
| 旧T | [plugins/video-analyzer/src/components/ThinkingPanel.tsx](D:/wjh/project/doujiao/plugins/video-analyzer/src/components/ThinkingPanel.tsx) |
