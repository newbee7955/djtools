# 豆角 2.0 原生架构

本页描述 Windows x64 Preview 9 发行路径。开发约束见 [项目规范](CONTRIBUTING.md)，交付证据见 [验收报告](tests/reports/S9.md)。

## 架构决策记录

### ADR 001 · 保留 Preview 8 的进程与插件边界

2026-12-18 确定为豆角 2.x 基线。轻量 Win32 宿主管理导航、标签、弹出与插件生命周期。插件独立安装、签名、升级、回滚。插件按需启动各自的原生渲染进程，共享一份 GPUI 和 GPUI Kit。控制器与受限计算模块保持原职责，1.x 数据与进程完全独立。

[Preview 6](tests/reports/S6-performance.md) 和 [Preview 8](tests/reports/S8-performance.md) 已验证安装体积收益。[窗口验收](tests/reports/S8.md) 已验证独立升级时同伴窗口存活。三个复杂插件同时打开的私有提交量仅下降约 0.5%。合并全部进程会扩大原生界面故障范围，也需处理 DLL 卸载、未保存状态和输入隔离。混合进程方案会增加双路径维护成本。多窗口仍各有渲染资源，尚无同场景原型证明收益足够。维持现状并优先减少重复校验、首屏阻塞和非活动视图开销。

仅当可复现的瓶颈经局部优化仍未解决，且独立原型在同条件下证明净收益、隔离与兼容性满足要求时，按[决策原则](CONTRIBUTING.md#架构决策原则)复评。后续版本更新功能与实现细节，不改写本记录。

## 从程序到界面

用户看到一个主窗口。Win32 宿主管理导航、标签、独立外框、托盘与插件生命周期。每个插件独立签名、安装、升级。七个插件复用同一套渲染程序和动态库。打开一个界面时启动单独的渲染进程，保留各自的线程、显存和输入状态。窗口弹出时只改变视图的父窗口。

```text
dj-core.exe
├─ 左侧导航、插件中心、右侧标签和独立外框
├─ API 2 控制器 app.exe                  文件工作区、开发者工具
│  └─ dj-ui.exe --surface-v1              渲染插件提供的 Screen
└─ API 3 控制器 app.exe                  知识库、Markdown 编辑器、应用设置、视频下载器、Samba 文件管理
   └─ dj-ui.exe --native-view-v1          加载本插件已签名的 view.dll

以上两种方式均由 runtime/2.1.0/ 提供
  dj-ui.exe + dj_gpui_v1.dll + std-<工具链标识>.dll + ui.sig
```

应用清单的 `api` 描述控制器提供界面的方式。`runtime.api` 描述公共运行时主版本。`--surface-v1` 和 `--native-view-v1` 分别表示通用界面协议、原生视图入口的版本。`native-v1` 是 2.0 内部安装索引格式，与 1.x 产品无关。历史 API 1 包的解析逻辑仍保留，本版内置包只使用 API 2 和 API 3。

| 模块 | 对应代码 | 职责 |
| --- | --- | --- |
| 轻量宿主 | [dj-core](native/src/bin/dj-core.rs)、[Store](native/src/lib.rs) | 解析配置，校验签名和版本，初始化目录，启动与管理插件。独立 Cargo 工作区。 |
| 工作区 | [管理器](native/src/center.rs)、[绘制](native/src/paint.rs)、[窗口绑定](native/src/panes.rs) | GDI 绘制外框和标签，处理导航、焦点、托盘、DPI、弹出和回收。 |
| 窗口适配 | [dock](runtime/dock.rs) | 两个 GPUI 后端共用。注册视图、激活、路由快捷键。 |
| API 2 | [控制器入口](plugins/panel/src/main.rs)、[协议](runtime/protocol/src/lib.rs)、[渲染程序](runtime/ui/src/main.rs) | 用 `files` 或 `tools` feature 分包。控制器按业务生成界面，渲染层提供通用控件、输入和选择。 |
| API 3 | [原生界面入口](plugins/runtime-window/src/main.rs)、[控制器](plugins/runtime-service/src/main.rs)、[业务服务](plugins/runtime-service/) | 每个 feature 独立生成 `view.dll` 与 `app.exe`，沿用插件拥有的布局、事件、状态和服务。 |
| GPUI 共享库 | [GPUI 封装](runtime/gpui/src/lib.rs)、[链接配置](tools/ui-rustc.rs) | 统一发布 GPUI、GPUI Kit 与匹配的 Rust 标准库。 |
| 独立计算 | [supervisor](crates/supervisor/)、[plugin-sdk](crates/plugin-sdk/) | 管理随插件分发的签名 `.djp` 受限计算模块。 |
| 发行 | [build.ps1](build.ps1)、[xtask](tools/xtask/)、[dj-pack](native/src/bin/dj-pack.rs) | 编译、签名、生成样本和便携包。仅构建机需要私钥。 |

### 当前插件

| 插件 | 包版本 | 启动 | 功能所有者 |
| --- | --- | --- | --- |
| [知识库](plugins/knowledge-base/) | 2.4.0 | API 3，允许后台 | 本地资料、收录、审核、搜索、问答、引用和资源管理器入口 |
| [文件工作区](plugins/file-workspace/ui/surface.rs) | 2.4.0 | API 2，按需 | 文件操作、草稿、目录和回收站 |
| [Markdown 编辑器](plugins/markdown-editor/) | 2.4.0 | API 3，按需 | 编写、预览、导出和编辑状态 |
| [开发者工具](plugins/dev-toys/ui/surface.rs) | 2.4.0 | API 2，按需 | 工具清单、参数、转换、结果和导出 |
| [应用设置](plugins/settings/) | 2.4.0 | API 3，允许后台 | 偏好、系统集成、备份、全局模型、服务和场景 |
| [视频下载器](plugins/video-downloader/) | 2.4.0 | API 3，按需 | 抖音/B站解析、作者搜索与主页分页、清晰度、FFmpeg 混流、下载队列（[核心库](crates/video-downloader/)） |
| [Samba 文件管理](plugins/samba-manager/) | 2.4.0 | API 3，按需 | SMB2/NTLMv2 客户端、连接管理、目录浏览、缩略图、流式传输、预览与范围流（[核心库](crates/smb2/)） |
| [时光相册](plugins/time-album/) | 2.4.0 | API 3，按需 | 本地与 S3/OSS/COS/MinIO/R2 只读相册、EXIF/地理轨迹、以图搜图与重复整理、InsightFace 人物分组及视频检索（[核心库](crates/time-album/)） |

## 打开、切换和弹出

1. 宿主按 profile 获取 `Local\Doujiao2.Manager.<profile>` 互斥体。首次运行从相邻 `plugins/` 目录读取签名清单，检查运行时，安装内置包。已有索引时保留安装和启用状态。`--center` 打开插件中心，`--open <id>` 定位指定插件，`--hidden` 用于后台启动。
2. 左侧按 `app.json` 的 `order` 展示目录和已安装项。点击未安装或停用项时引导至管理页面。已打开则定位原标签或弹出窗口。首次启动通过 `DOUJIAO_HOST`、`DOUJIAO_PROFILE`、`DOUJIAO_ID`、`DOUJIAO_DOCK` 建立上下文，API 2 和 API 3 均传入已校验的 `DOUJIAO_UI` 路径。
3. 控制器的隐藏窗口类名为 `Doujiao2.Native.<profile>.<id>`。视图先隐藏，再经 `WM_APP + 81` 上报视图和控制器句柄。宿主核对已启用插件、当前配置的控制器、双方进程映像及直接父子关系，绑定后按 PID 追踪存活状态。
4. `Pane` 将 GPUI 原生窗口改成 `WS_CHILD`，用 `SetParent` 放入右侧内容区。页面切换先隐藏原视图，再显示并聚焦选中视图。已打开的非活动页面保留进程。管理页面隐藏所有停靠视图，保留标签。
5. 弹出时宿主创建 `Doujiao2.Floating.<profile>` 外框，移动原 HWND，主窗口选择相邻可用标签。收回时先移回原窗口，再销毁空外框。相同插件再次打开会定位现有界面。关闭标签和独立窗口都向插件请求关闭，由插件处理未保存内容。
6. 主窗口系统关闭按钮隐藏到托盘，独立窗口可继续工作。托盘退出请求逐个关闭插件。管理操作由后台线程执行，界面线程通过通道收取结果。窗口回调先排队，主消息循环处理注册和操作，定时器补充唤醒、清理失效视图并刷新索引。

| 窗口消息 | 操作 | 键盘入口 |
| --- | --- | --- |
| `WM_APP + 81 / 82` | 注册 / 激活 | 左侧、标签、外部打开 |
| `WM_APP + 83` | 关闭当前视图 | Ctrl + W |
| `WM_APP + 84 / 85` | 上一 / 下一停靠标签 | Ctrl + Shift + Tab / Ctrl + Tab |
| `WM_APP + 86` | 弹出 / 收回 | Ctrl + Shift + Enter |

窗口消息只传递句柄和操作。不要通过此协议传入跨进程指针、文档、凭据或业务命令。

## Preview 9 的局部优化

- Win32 宿主刷新清单并显示主窗口后，在后台启动服务。首次点击标签时异步完成校验和启动，保留打开中的去重与最新选择。安装、升级、退出先等待尚在创建进程的任务结束。已有控制器的普通激活请求会核对进程和文件路径后通知原窗口。带参数的文档和收录请求沿用原路径。
- [运行时验证会话](native/src/ui_session.rs) 只保存在宿主进程内。首次验签前持有运行时目录和文件的只读句柄，禁止替换和改写。后续仍逐次检查选定版本、最低版本、ABI 和 DLL 清单。进程退出后失效。独立调用的宿主、新界面 DLL、插件安装和回滚仍需各自校验。
- [插件服务](plugins/runtime-service/src/studio.rs) 在需要计算时按签名清单准备受限模块。安装预检仍执行实际启动和健康检查。知识库和应用设置初始数据不再附带用不到的工作区目录列表。同一个服务刚建立后，首次启动沿用刚读取的选项，后续刷新照常重读。
- [窗口接入](runtime/dock.rs) 为 API 2 和 API 3 复用 GPUI 初始化、窗口初始尺寸、焦点策略、关闭策略和键盘路由。Ctrl + 1 至 9 按停靠顺序选中，Ctrl + Shift + P 打开插件中心。宿主只响应已注册的控制器和窗口配对。
- [非活动标签](native/src/panes.rs) 隐藏满 12 秒后发一次回收提示。控制器在自己的消息队列内检查视图仍隐藏并属于原渲染进程，再回收健康的受限计算进程。正在处理的命令先结束，收录预览、授权、编辑缓冲区和输出凭据留在原控制器。可见或已弹出的窗口不回收。切回及输入无需重建渲染进程，下一次计算重新验签并加载。没有计算模块的窗口无需处理提示。
- [计时](native/src/timing.rs) 仅在随机 perf- 测试配置并显式设置 DJ_BENCH_TIMING=1 时启用。在配置目录写入时间、固定阶段名和耗时，不记录命令、文档或密钥。常规运行关闭。诊断分段可能重叠，不允许相加推算总延迟。

## 共享运行时

- 锁定 GPUI 0.3.0、GPUI Kit 1.0.0，本包运行时 2.1.0，运行时主版本 2，最低 2.0.0。控制器独立编译，无 GPUI 依赖。渲染程序和五个原生视图动态链接同一份 GPUI 和标准库。`ui.sig` 覆盖程序版本、长度与文件摘要、GPUI 摘要及 Rust 标准库文件名、长度和摘要，目录不接受额外 DLL。
- 宿主查找满足最低要求和主版本的最高版本，校验签名和原生模块的 `runtime.abi`。当前原生模块精确匹配编译时使用的 GPUI 动态库摘要。版本单独发布时应保留原 SDK。若最高版本不匹配会明确拒绝，避免运行错配的 Rust 模块。

### 通用控件路径

- 控制器以 `--surface-v1` 启动 `dj-ui.exe`。双向标准管道传输 JSON，前缀为 4 字节小端长度，单帧上限 12 MiB。`Message::View` 携带 `api`、`seq` 和 `Screen`，还支持 `Focus`、`Quit`。`Event` 返回 `seq`、动作 ID、字段值和可选路径。控制器仅消费当前序号的动作。
- 插件决定页面结构、工具、文件、权限和业务状态。渲染器维护输入、光标、选择、滚动等本地交互。共享程序的独立升级需要满足现有协议，无法兼容的版本通过新的主版本目录并存。共享一份可执行文件能减少重复分发，实际内存与启动时间另行测试。

### 原生界面路径

1. `dj-plugin-service` 每次只包含 `knowledge`、`markdown`、`settings`、`downloader` 或 `samba` 的一种服务。收到打开请求后启动已验证的相同 `dj-ui.exe`，传入 `--native-view-v1` 及插件目录和标识。知识库和应用设置保留原来的后台服务、快捷入口和系统集成。
2. 渲染程序验证插件目录的签名清单、ID、模块摘要和 GPUI 构建标识，以只读共享文件句柄保持模块，使用绝对路径加载 `view.dll`。依赖库查找限于程序目录与系统目录。仅调用固定的 C 入口 `dj_open_view_v1`，界面模块一直保留到渲染进程结束，宿主不加载插件 DLL。
3. [界面](plugins/runtime-window/src/main.rs) 复用原来的 GPUI 控件、事件和状态，沿用 [Studio 消息](crates/studio/) 的 `Client` 和 `Server` 管道，含进度、取消、捕获、跨插件激活、保存确认和退出。链接桥接与控制器使用同一套类型与本机凭据保护实现。升级后原生模块随新目录切换。
4. C 入口只规定调用方式。GPUI 动态库内部仍有工具链关联的 Rust 符号。`tools/ui-rustc.rs` 限定动态链接范围，构建和测试必须复用同一 UI 依赖图。后续更换 SDK 要发布匹配版本并验证全套插件。

## 插件协作和数据

[链接](plugins/runtime-service/src/links.rs) 处理打开文档、知识收录和问答等跨插件跳转。发送方检查目标是否启用，将有类型的 `Link` 经当前 Windows 用户的 DPAPI 保护后保存在目标收件目录，用 `--receive` 唤醒目标。接收端按时间顺序取出并删除记录，忽略到达 120 秒的旧项。文件工作区打开文档时，Markdown 编辑器收到请求，已开的编辑器定位到对应标签或独立窗口。资源管理器显式收录文件时另有 `--kb-ingest=<路径>` 入口。

[服务调用](plugins/runtime-service/src/bridge.rs) 使用已安装且验证过的目标程序、`--rpc` 和管道。由接收插件按 feature 选择提供的操作。应用设置持有全局配置入口，[AI 服务](plugins/runtime-service/src/ai.rs) 读取同一 2.0 配置内的模型、授权和用量。知识库提供资料、问答和引用，保留与其他业务插件的边界。

```text
解压目录/
  dj-core.exe
  plugins/<id>-<版本>.djn
  runtime/2.1.0/dj-ui.exe + dj_gpui_v1.dll + std-<标识>.dll + ui.sig
  README.md、version.txt、dependencies.txt、SHA256SUMS.txt

%LOCALAPPDATA%\Doujiao2\profiles\stable9/
  native-v1/apps.json                         当前版本、上个版本、启用状态
  native-v1/apps/<id>/<版本>/                 app.exe、index.sig、可选 view.dll 和 bundled/
  worker-cache/<id>/<摘要>/                   受限模块缓存
  links/<id>/                                 跨插件待接收项目
  general.dat、ai-v2.dat、ai-usage-v2.dat     本地偏好和 AI 配置
  documents/、workspace-v2/                   默认文件和工作区状态
```

默认配置不导入 1.x 或旧预览版本数据。配置名拒绝 `phase2`、`plugins5`、`shared6`、`workspace7`、`shared8` 及非法路径。存储与安装路径分离。文件保存以同目录临时文件写入并同步，草稿索引用普通原子替换，正在编辑的文档按已打开的文件身份校验后替换。Windows 临时拒绝重命名或报告共享冲突时，最多额外尝试五次，每次重新核对被编辑文件。遇到文件身份变化立即终止。卸载插件保留业务数据。

## 安装与升级

1. `.djn` 由 `DJNATV01` 头、签名清单和文件内容组成。安装器校验 Ed25519 签名、应用 ID、API、版本、允许的文件名、长度、摘要和尾部。元数据上限 64 KiB，内容合计上限 160 MiB。插件带一个 `app.exe`、API 3 必需的 `view.dll` 和可选的已签名 `.djp` 计算模块。
2. 手动安装和升级走同一个流程。宿主验证候选插件和运行时，在安装锁内按目标版本的同一文件系统暂存，拒绝同版本或低版本。API 2 对暂存程序运行 `--check`，API 3 使用 `--check-ui` 验证实际界面启动和握手，最长等待 45 秒。首装自带目录使用清单和文件校验，未执行这一步单包运行预检。
3. 预检通过才请求关闭目标插件，其他插件照常运行。目标未关闭时保留原版本并提示处理未保存内容。版本目录就绪后用临时索引同步落盘并替换 `apps.json`。安装锁保护索引切换，按插件保留上一个版本。
4. 回滚前校验上一版本的文件和运行时，交换当前与上一个版本。卸载先移除索引项，再清理对应程序。回滚不会恢复已改动的业务数据。升级样本需要单独从插件中心安装，完整包不自动安装样本。
5. API 2 与 API 3 的 `app.exe` 是受信任的当前用户原生程序，签名验证来源和完整性。受限 worker 另有 AppContainer 和资源限制。原生插件本身具有当前用户权限。包签名独立于 Windows Authenticode。凭据保护不覆盖全部知识库正文、附件和文档。

## 变更与验收

新增插件看 [开发步骤](CONTRIBUTING.md#增加或升级插件)。涉及窗口、协议和安装路径时，使用 [脚本](tests/perf/tabs.py) 在独立桌面上验证实际发行包。当前自动化检查覆盖的组合和人工复测项见 [Preview 9 记录](tests/reports/S9.md)。实测数据见 [与 Preview 8 的对比](tests/reports/S9-performance.md)。
