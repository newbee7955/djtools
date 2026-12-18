# 应用设置与全局 AI 服务 · ST

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

2.0 对应 [settings 2.4.0](../../plugins/settings/app.json)。窗口、安装和升级的验证范围见 [Preview 9 验收记录](../../tests/reports/S9.md)。

1.x 应用设置位于宿主。模型配置与知识问答分开核对。对外工具授权、更新渠道与配置备份都按实际范围判断。

**共 60 项**　有对应实现 40　部分对应 16　缺少功能 3　按隔离约束保留差异 1

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 应用行为、目录和网络

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| ST-001 | 设置分组、折叠和全部展开 | 部分对应 | 改为独立分区导航，未见统一折叠操作 | 逐区访问，往返保留编辑状态 | [旧A·194](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L194) [旧A·202](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L202) [新Y·335](../../plugins/settings/ui/mod.rs#L335) |
| ST-002 | 浅色、深色与蓝色主题 | 部分对应 | 保存主题，插件重开时生效 | 核对主窗口及已打开、重新打开的插件 | [旧A·331](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L331) [旧A·2166](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L2166) [新Y·63](../../plugins/settings/ui/mod.rs#L63) |
| ST-003 | 登录 Windows 后静默启动 | 有对应实现 | 当前用户独立启停 | 在隔离账号检查启动和取消 | [旧A·1351](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1351) [新X·254](../../plugins/settings/ui/prefs.rs#L254) |
| ST-004 | 系统代理、直连和自定义代理 | 有对应实现 | 系统环境、直连及手填 HTTP 或 SOCKS5 | 切换后核对实际请求路径 | [旧A·981](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L981) [新X·136](../../plugins/settings/ui/prefs.rs#L136) |
| ST-005 | 代理地址、认证和重置 | 有对应实现 | 可保存凭据并独立清除 | 重启检查脱敏显示及无效地址 | [旧A·987](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L987) [新X·169](../../plugins/settings/ui/prefs.rs#L169) |
| ST-006 | GitHub 连接测试 | 有对应实现 | 确认后对指定站点执行 HTTPS 测试 | 代理失效与直连结果可区分 | [旧A·1017](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1017) [新X·164](../../plugins/settings/ui/prefs.rs#L164) |
| ST-007 | 统一下载目录 | 有对应实现 | 默认回落系统 Downloads 目录并可自定义，支持直接打开 | 检查默认回落显示、打开与恢复默认 | [旧A·1094](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1094) [旧A·2564](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L2564) [新X·214](../../plugins/settings/ui/prefs.rs#L214) |
| ST-008 | Markdown 默认工作目录 | 有对应实现 | 文件工作区和编辑器共用默认目录 | 重开新建文件确认路径 | [旧A·1103](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1103) [旧A·2632](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L2632) [新X·197](../../plugins/settings/ui/prefs.rs#L197) |
| ST-009 | 打开目录、恢复默认及路径限制 | 有对应实现 | 可打开默认与自定义目录并重置，限制本地非系统目录，跨机导入保留本地设置 | 普通、只读、链接、网络目录及跨机导入 | [旧A·1115](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1115) [旧A·1123](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1123) [新X·225](../../plugins/settings/ui/prefs.rs#L225) |
| ST-010 | 抖音登录、重登和授权状态 | 有对应实现 | 系统浏览器登录 + DPAPI 加密保存 Cookie，支持状态检测与清除 | 保存 Cookie、重登提示与清除授权 | [旧A·1081](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1081) [旧A·2695](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L2695) [新X·243](../../plugins/settings/ui/prefs.rs#L243) |

## 组件和应用更新

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| ST-011 | FFmpeg 检测和导入本机文件 | 部分对应 | 支持路径检测与静态校验，导入独立程序 | 对普通单文件、依赖 DLL 的版本分别验收 | [旧A·607](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L607) [旧A·1060](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1060) [新X·100](../../plugins/settings/ui/prefs.rs#L100) [新X·104](../../plugins/settings/ui/prefs.rs#L104) [新X·109](../../plugins/settings/ui/prefs.rs#L109) |
| ST-012 | 在线获取并安装 FFmpeg | 部分对应 | 需自行指定可信 HTTPS 地址及摘要 | 下载校验失败不替换可用组件 | [旧A·1035](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1035) [新X·266](../../plugins/settings/ui/prefs.rs#L266) |
| ST-013 | 打开 FFmpeg 目录、重新检测 | 有对应实现 | 可打开目录、复核及清除配置 | 清除后原文件保留 | [旧A·1075](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1075) [新X·120](../../plugins/settings/ui/prefs.rs#L120) |
| ST-014 | 相册本地模型清单、下载进度 | 有对应实现 | 管理人脸识别、视觉理解与 OCR 模型清单，支持断点续传与进度显示 | 分别检查人脸、视觉与 OCR 模型下载进度 | [旧L·19](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AlbumModelPanel.tsx#L19) [旧L·66](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AlbumModelPanel.tsx#L66) [新X·273](../../plugins/settings/ui/prefs.rs#L273) |
| ST-015 | 相册模型校验、删除与离线导入 | 有对应实现 | 支持 SHA-256 校验、删除模型、ZIP/目录离线导入与打开目录 | 仅移除权重，照片与分析结果保留 | [旧L·29](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AlbumModelPanel.tsx#L29) [旧L·40](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AlbumModelPanel.tsx#L40) [新X·273](../../plugins/settings/ui/prefs.rs#L273) |
| ST-016 | 检查主程序新版本 | 部分对应 | 可手工设 HTTPS 更新清单，未预配官方 2.0 源 | 逐测无更新、可用、清单错误 | [旧A·1315](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1315) [新X·286](../../plugins/settings/ui/prefs.rs#L286) |
| ST-017 | 启动时自动在线检查更新 | 部分对应 | 自动检查仅针对用户选定的本地便携包 | 区分离线包检查及在线查询的触发时机 | [旧A·1344](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1344) [旧A·2244](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L2244) [新X·250](../../plugins/settings/ui/prefs.rs#L250) |
| ST-018 | 安装包下载及进度 | 部分对应 | 可下载 2.0 ZIP，续传与升级提示不等同 | 中断后核对是否可续传及完整性 | [旧A·1360](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1360) [新X·306](../../plugins/settings/ui/prefs.rs#L306) |
| ST-019 | 下载完成后安装并切换新版本 | 缺少功能 | 需退出托盘手工更换便携包 | 旧包可回退且不触及 1.x | [旧A·1379](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1379) [旧A·3021](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L3021) [新X·252](../../plugins/settings/ui/prefs.rs#L252) |

## 全局模型

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| ST-020 | 模型预设、新增和自定义服务名 | 有对应实现 | 可从预设创建或手填 | 按实际支持的预设逐项核对 URL 和模型 | [旧I·382](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L382) [旧I·447](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L447) [新V·91](../../plugins/settings/ui/ai/providers.rs#L91) |
| ST-021 | 密钥保留、更换、清除与加密存储 | 有对应实现 | 用户级保护，不显示保存的明文 | 编辑非密钥字段后检查调用 | [旧I·515](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L515) [旧I·521](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L521) [新V·269](../../plugins/settings/ui/ai/providers.rs#L269) |
| ST-022 | 获取服务模型列表并选择 | 有对应实现 | 可筛选及翻页 | 空列表、鉴权失败、中文模型名 | [旧I·470](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L470) [新V·338](../../plugins/settings/ui/ai/providers.rs#L338) |
| ST-023 | 超时、温度、最大输出、视觉能力 | 有对应实现 | 模型编辑页提供参数 | 核对模型请求与默认值 | [旧I·526](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L526) [旧I·554](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L554) [新V·344](../../plugins/settings/ui/ai/providers.rs#L344) |
| ST-024 | 编辑、停用和删除模型 | 有对应实现 | 停用与删除分开处理 | 删除后检查默认模型及引用 | [旧I·632](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L632) [旧I·640](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L640) [新V·173](../../plugins/settings/ui/ai/providers.rs#L173) |
| ST-025 | 对话和图片连接测试 | 有对应实现 | 分别测试两种能力 | 回环成功和失败样本，真实供应商仍需复验 | [旧I·614](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L614) [旧I·646](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L646) [新V·191](../../plugins/settings/ui/ai/providers.rs#L191) |
| ST-026 | 默认对话、图像模型和回退规则 | 有对应实现 | 设置中统一分配 | 未指定图片模型时检查能力回退 | [旧I·669](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L669) [旧I·688](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L688) [新C·109](../../plugins/settings/ui/ai/roles.rs#L109) |
| ST-027 | 归类、摘要、问答等实际调用场景 | 部分对应 | 知识库结果摘要已切至 `chat-summary` 场景；「视频分析」「助手」标注为预留 | 记录每类请求实际命中的服务和模型 | [旧I·28](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L28) [旧I·32](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L32) [新C·116](../../plugins/settings/ui/ai/roles.rs#L116) |
| ST-028 | 切换离线向量模型、权重与索引提醒 | 有对应实现 | 支持本地 ONNX、镜像回退下载、进度提示、模型删除与离线导入 | 校验下载、删除模型、离线导入与重建索引 | [旧I·705](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L705) [旧I·734](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L734) [新C·204](../../plugins/settings/ui/ai/roles.rs#L204) |
| ST-029 | 本机内存不足时的模型提示 | 有对应实现 | 读取本机物理内存，低于 8 GiB 时提示大模型风险并推荐 `bge-base-zh-v1.5` | 在低内存环境检查提示及模型选择 | [旧I·759](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L759) [新C·185](../../plugins/settings/ui/ai/roles.rs#L185) |
| ST-030 | 本机 Ollama 服务检测与回环地址 | 有对应实现 | 限制本机地址，可列模型及手填 | 非本机 URL 拒绝，断开显示状态 | [旧I·775](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L775) [旧I·803](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L803) [新C·247](../../plugins/settings/ui/ai/roles.rs#L247) |
| ST-031 | 向量测试和 GPU、混合运行提示 | 有对应实现 | 可显示运行状态及显存信息 | 分别模拟未上报、纯 GPU、混合 | [旧I·903](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L903) [旧I·44](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L44) [新GPU·407](../../plugins/runtime-service/src/ai/http.rs#L407) |
| ST-032 | 推荐模型与复制安装命令 | 有对应实现 | 提供推荐及安装文本 | 复制后不自动执行 | [旧I·925](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L925) [旧I·966](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L966) [新C·276](../../plugins/settings/ui/ai/roles.rs#L276) |
| ST-033 | 远程向量模型选择与连通测试 | 有对应实现 | 需先添加兼容服务并确认发送范围 | 核对批量顺序、维度和错误 | [旧I·1006](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L1006) [旧I·1027](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L1027) [新C·310](../../plugins/settings/ui/ai/roles.rs#L310) |
| ST-034 | 按场景的调用日志与用量统计 | 有对应实现 | 包含模型、成功状态和 token 汇总 | 对照已知调用及无用量响应 | [旧I·1051](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L1051) [新W·17](../../plugins/settings/ui/ai/usage.rs#L17) |
| ST-035 | 清空用量记录 | 有对应实现 | 有确认步骤 | 取消后保留，确认后统计归零 | [旧I·1068](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx#L1068) [新W·27](../../plugins/settings/ui/ai/usage.rs#L27) |

## AI 工具与本地 MCP

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| ST-036 | 本机服务开关、运行状态与失败 | 有对应实现 | 仅本机回环，需显式启用 | 测试未启动、端口占用及关闭 | [旧T·113](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L113) [旧T·119](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L119) [新TNEW·125](../../plugins/settings/ui/ai_tools.rs#L125) |
| ST-037 | 显示或复制连接配置及轮换凭据 | 有对应实现 | 支持确认后窗口内查看/隐藏 JSON、复制到剪贴板与轮换凭据 | 查看、隐藏、复制与轮换后旧令牌失效 | [旧T·125](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L125) [旧T·130](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L130) [新TNEW·142](../../plugins/settings/ui/ai_tools.rs#L142) |
| ST-038 | 工具逐项授权和外部调用审批 | 部分对应 | 有开关，部分权限有效期限本窗口，授权方式有变化 | 比较本机试用与外部请求的允许和拒绝 | [旧T·136](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L136) [旧T·144](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L144) [新TNEW·166](../../plugins/settings/ui/ai_tools.rs#L166) |
| ST-039 | 远程工具发起区域截图和全屏截图 | 部分对应 | 新增 `screen_capture_fullscreen` 工具与一键全屏截图识别；区域截图走系统 `Win+Shift+S` | 授权与拒绝全屏截图工具调用 | [旧M·62](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L62) [旧M·72](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L72) [新TOOL·35](../../plugins/runtime-service/src/ai_tools.rs#L35) |
| ST-040 | 导入图片、OCR 识别与语言选择 | 有对应实现 | 支持 PNG/JPG/WebP/BMP/GIF 与系统 Windows OCR 语言切换 | 多格式、指定语言、自动优先级与超限图片 | [旧M·83](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L83) [旧M·91](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L91) [新TNEW·261](../../plugins/settings/ui/ai_tools.rs#L261) |
| ST-041 | 本机识别与结果编辑 | 有对应实现 | 支持剪贴板、全屏截图与本地多格式图片识别及编辑保存 Markdown | 截图、选图、改正识别结果再保存 | [旧T·161](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L161) [旧T·169](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L169) [新TNEW·285](../../plugins/settings/ui/ai_tools.rs#L285) |
| ST-042 | 授权输出目录，识别结果转 Markdown | 部分对应 | 限定顶层、新建且不覆盖 | 核对同名与嵌套路径拒绝 | [旧T·157](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L157) [旧T·176](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L176) [新TNEW·322](../../plugins/settings/ui/ai_tools.rs#L322) |
| ST-043 | Markdown 清单 | 部分对应 | 仅所选目录顶层，依赖插件和授权 | 比较子目录、禁用插件及撤权 | [旧M·113](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L113) [新SCOPED·108](../../plugins/runtime-service/src/ai_tools/scoped.rs#L108) |
| ST-044 | Markdown 文件读取 | 部分对应 | 受控读取工具目录 | 非法路径、非文本和过期权限 | [旧M·118](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L118) [新SCOPED·125](../../plugins/runtime-service/src/ai_tools/scoped.rs#L125) |
| ST-045 | Markdown 新建 | 有对应实现 | Schema 与服务端统一为 512 KiB 上限，仅顶层不覆盖已有文档 | 已有文档不被改写与大文本上限校验 | [旧M·131](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L131) [新SCOPED·15](../../plugins/runtime-service/src/ai_tools/scoped.rs#L15) |
| ST-046 | 剪贴板历史最近记录与搜索工具 | 缺少功能 | 无历史插件对应工具 | 授权后查询最近和关键字，撤销后拒绝 | [旧M·151](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L151) [旧M·173](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L173) [新TOOL·22](../../plugins/runtime-service/src/ai_tools.rs#L22) |
| ST-047 | 外部工具写剪贴板 | 有对应实现 | 新增 `clipboard_write` 工具，仅在显式授权后写入系统剪贴板 | 外部请求未授权拒绝、授权后写入文本 | [旧M·206](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L206) [新TOOL·40](../../plugins/runtime-service/src/ai_tools.rs#L40) |
| ST-048 | 知识库搜索工具 | 有对应实现 | 支持 `query`、`limit` 与可选 `category` 分类筛选，仅查已发布非私密资料 | 按分类、数量和关键词筛选 | [旧M·261](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L261) [新SCOPED·25](../../plugins/runtime-service/src/ai_tools/scoped.rs#L25) |
| ST-049 | 知识库读取工具 | 部分对应 | 通过受控路径读合格版本 | 引用失效、暂停、私密均应拒绝 | [旧M·288](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L288) [新SCOPED·18](../../plugins/runtime-service/src/ai_tools/scoped.rs#L18) |
| ST-050 | 知识库收录文本工具 | 有对应实现 | 支持可选 `title` 与 `category` 参数，进入待审流程 | 检查来源、标题、分类和发布状态 | [旧M·302](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts#L302) [新SCOPED·19](../../plugins/runtime-service/src/ai_tools/scoped.rs#L19) |
| ST-051 | 调用历史、来源和清空 | 有对应实现 | 本进程保留最近 200 条脱敏调用记录并支持翻页与清空 | 200 条上限、脱敏审计及清空 | [旧T·180](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L180) [旧T·183](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx#L183) [新TOOL·79](../../plugins/runtime-service/src/ai_tools.rs#L79) |

## 加密备份与恢复

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| ST-052 | 勾选配置组，密码及确认后导出 | 有对应实现 | 独立 .dj2backup 文件 | 错误口令与空选择应拒绝 | [旧A·1129](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1129) [旧A·3149](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L3149) [新Y·258](../../plugins/settings/ui/mod.rs#L258) |
| ST-053 | 选择文件、解密预览、确认后恢复 | 有对应实现 | 预览和正式恢复分开 | 预览阶段原值不变 | [旧A·1186](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1186) [旧A·1242](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L1242) [新Y·331](../../plugins/settings/ui/mod.rs#L331) |
| ST-054 | 代理、工作目录与组件设置 | 部分对应 | 按 2.0 组合范围恢复 | 逐项核实是否过度覆盖 | [旧A·3099](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L3099) [旧A·3108](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L3108) [新Y·305](../../plugins/settings/ui/mod.rs#L305) |
| ST-055 | 应用偏好、主题和知识库设置 | 部分对应 | 不带来源凭据及自动执行授权 | 对比导入前后开关与安全范围 | [旧A·3126](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L3126) [旧A·3135](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L3135) [新Y·303](../../plugins/settings/ui/mod.rs#L303) |
| ST-056 | 模型、服务密钥和用途分配 | 有对应实现 | 按选择打包模型配置 | 确认导出加密，恢复后用测试服务检查 | [旧A·3144](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L3144) [新Y·304](../../plugins/settings/ui/mod.rs#L304) |
| ST-057 | Samba 和对象存储连接分组 | 有对应实现 | `Parts.samba` 与 `Parts.object_storage` 已接入加密导出、预览及恢复 | 分别导出并在空白配置预览与恢复 | [旧B·307](D:/wjh/project/doujiao/apps/host/src/main/services/config-backup-service.ts#L307) [旧B·325](D:/wjh/project/doujiao/apps/host/src/main/services/config-backup-service.ts#L325) [新Y·309](../../plugins/settings/ui/mod.rs#L309) |
| ST-058 | 局域网快传配置组 | 缺少功能 | 未提供局域网插件及其设置备份 | 后续仅核对所选配置 | [旧B·351](D:/wjh/project/doujiao/apps/host/src/main/services/config-backup-service.ts#L351) [新Y·303](../../plugins/settings/ui/mod.rs#L303) |
| ST-059 | 保留合并与整组替换两种策略 | 有对应实现 | 提供覆盖（Overwrite）与按 ID 合并（Merge）两种恢复模式 | 已有同名与额外项在合并模式下保留与补充 | [旧A·3435](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L3435) [旧A·3456](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx#L3456) [新Y·335](../../plugins/settings/ui/mod.rs#L335) |
| ST-060 | 复用旧版配置文件或默认数据 | 按隔离约束保留差异 | 遵守版本隔离，不自动导入 1.x | 空白配置启动时无旧密钥或目录 | [旧B·222](D:/wjh/project/doujiao/apps/host/src/main/services/config-backup-service.ts#L222) [新R·37](../../README.md#L37) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [apps/host/src/renderer/src/App.tsx](D:/wjh/project/doujiao/apps/host/src/renderer/src/App.tsx) |
| 旧B | [apps/host/src/main/services/config-backup-service.ts](D:/wjh/project/doujiao/apps/host/src/main/services/config-backup-service.ts) |
| 旧I | [apps/host/src/renderer/src/components/AiServicePanel.tsx](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiServicePanel.tsx) |
| 旧L | [apps/host/src/renderer/src/components/AlbumModelPanel.tsx](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AlbumModelPanel.tsx) |
| 旧M | [apps/host/src/main/mcp/host-tools.ts](D:/wjh/project/doujiao/apps/host/src/main/mcp/host-tools.ts) |
| 旧T | [apps/host/src/renderer/src/components/AiToolsPanel.tsx](D:/wjh/project/doujiao/apps/host/src/renderer/src/components/AiToolsPanel.tsx) |
| 新C | [plugins/settings/ui/ai/roles.rs](../../plugins/settings/ui/ai/roles.rs) |
| 新GPU | [plugins/runtime-service/src/ai/http.rs](../../plugins/runtime-service/src/ai/http.rs) |
| 新R | [README.md](../../README.md) |
| 新SCOPED | [plugins/runtime-service/src/ai_tools/scoped.rs](../../plugins/runtime-service/src/ai_tools/scoped.rs) |
| 新TNEW | [plugins/settings/ui/ai_tools.rs](../../plugins/settings/ui/ai_tools.rs) |
| 新TOOL | [plugins/runtime-service/src/ai_tools.rs](../../plugins/runtime-service/src/ai_tools.rs) |
| 新V | [plugins/settings/ui/ai/providers.rs](../../plugins/settings/ui/ai/providers.rs) |
| 新W | [plugins/settings/ui/ai/usage.rs](../../plugins/settings/ui/ai/usage.rs) |
| 新X | [plugins/settings/ui/prefs.rs](../../plugins/settings/ui/prefs.rs) |
| 新Y | [plugins/settings/ui/mod.rs](../../plugins/settings/ui/mod.rs) |
