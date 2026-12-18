# 豆角 2.0 项目规范

适用于 `desktop-v2/` 内的 Windows 原生版本。先看 [开发入口](AGENTS.md) 和 [当前架构](ARCHITECTURE.md)。以下约定用于新开发和评审，已经测过的项目以对应版本的 [验收报告](tests/reports/S9.md) 为准。

## 架构决策原则

2.x 沿用 [ADR 001](ARCHITECTURE.md#架构决策记录)。Win32 轻量宿主提供统一主窗口、标签页和可选独立窗口。插件拥有业务和界面，按需启动独立的渲染进程，复用一套签名的 GPUI 运行时。保持 1.x 完全隔离。功能完善、故障修复和局部性能优化直接在这个边界内完成。

涉及宿主职责、渲染进程模型、插件接口或安装升级边界的重大调整，按以下顺序作出决定。

1. 用可复现的用户场景和基线数据量化问题。列出性能、稳定性、兼容性和交付成本，说明样本限制。
2. 利用分段测量、日志和可重现测试确认根因，分清假设、源码推断和实测。不得用未经验证的数字承诺收益。
3. 先尝试现有边界内的局部优化，说明仍不能满足的具体需求。
4. 在独立原型验证备选方案。沿用原发行包、硬件、样本和指标，比较相同操作，保留原始数据和失败样本。
5. 用相同标准比较维持现状、局部改动和迁移。把性能收益与迁移代价、维护成本、故障范围和用户体验放在一起评估。
6. 验证功能、未保存状态、版本兼容、故障隔离、安装升级与回滚，以及 1.x 隔离。保留可恢复的上一版本和回退步骤。
7. 在架构文档追加决策记录，写明日期、问题、证据、备选、取舍、结论、复评条件与验收结果。保留旧记录。重大重构取得用户明确确认后再实施。证据不足时维持基线。

## 共享运行时变更规则

- 业务布局、交互回调、文档状态、模型配置和数据所有权随插件升级。共享层只承载通用 UI 能力。不得把插件特有的页面或业务判断编进宿主和公共渲染器。
- 新增的运行时组成文件、界面模块和控制器都要经过签名与内容校验。核对兼容版本，避免依靠系统搜索路径选择未经验证的动态库。运行时不可用时保留原安装。
- 迁移复杂界面时保留原编辑、预览、设置和知识操作。新旧版使用独立配置、同一组临时样本和相同测量条件。逐插件验证安装、启动、更新、回滚、损坏拒绝和同伴窗口存活。
- 测量使用完整发行包，启动、内存和交互分别说明计时起止、进程范围、采样与局限。按版本留存原始读数和结果，不以包变小代替运行表现。

## 工作区与数据

- 在独立工作树开发。开始前确认当前路径、分支和已有修改。所有源码、构建脚本、锁文件、测试和产物都属于 2.0。对照 1.x 功能时只读源码，不在旧工程运行构建、迁移或安装，也不覆盖旧包。
- 通过统一的 profile 解析函数获取数据根目录。当前默认 `%LOCALAPPDATA%\Doujiao2\profiles\stable9`。不扫描或导入旧配置，不复用 1.x 的应用标识、系统菜单、启动项、互斥体和数据目录。更换持久化格式时写明兼容、备份和恢复方案。
- 自动化使用临时 `APPDATA` 和 `LOCALAPPDATA`、独立配置名、合成文件、可清理的进程。测试系统集成要有针对测试项的清理路径。不得用真实用户文档、密钥和数据库做可写夹具。
- 保留其他人的改动。只交付当前任务所需文件。排除 `build/local.key`、令牌、真实内容、调试输出、构建缓存和分发二进制。签名密钥由发行方保管，不同密钥构建的包不能混装。

## 分层和界面

| 改动 | 归属 | 约束 |
| --- | --- | --- |
| 系统窗口、导航、标签、托盘和插件管理 | `native/` | 按清单生成导航，保持独立 Cargo 工作区。不得链接 GPUI、数据库或业务 crate。 |
| 通用控件和事件 | `runtime/protocol`、`runtime/ui` | 只表达可复用能力。严禁按插件 ID 判断业务行为。 |
| 窗口接入 | `runtime/dock.rs`、`native/src/center.rs`、`native/src/panes.rs` | 接入时验证窗口身份和生命周期。不得在窗口回调里重入可变工作区。 |
| 插件布局、动作、命令和服务 | `plugins/<id>/ui`、`plugins/<id>/service` 和对应业务 crate | 入口使用明确的 feature。按实际打包路径测试，避免只修改旧入口。 |
| 受限计算 | `crates/plugin-sdk`、`crates/supervisor` 和对应 worker | 限制输入、输出、耗时与访问能力。异常不得结束宿主。 |

1. 默认从左侧切换，右侧每个插件一个标签。应用设置同样处理。重复激活应定位已有界面，已弹出的保持独立。弹出和收回移动原视图，保留文档、选区、输入、滚动和任务状态。关闭前让插件处理未保存内容。
2. 主窗口负责全局导航，插件内部只展示自身操作。知识问答归知识库，全局模型和 AI 服务归应用设置。插件中心负责安装和升级。避免在业务页面重复实现这些入口。
3. 保持中文可读、键盘和鼠标可操作、缩放后边界可见。为加载中、空数据、禁用、权限不足和失败提供可执行的中文提示。长操作离开 UI 线程，处理超时、取消、过期结果和窗口被关闭的情况。
4. 在 Rust 中优先用有类型的数据、受控资源生命周期和明确错误。Win32 的 `unsafe` 集中在边界，说明句柄归属、跨线程与销毁顺序。日志不输出正文、令牌或私密路径。协议输出流留给协议，诊断使用独立通道。
5. 使用 Rust + Win32 + GPUI + GPUI Kit。保留 Cargo 锁文件，限定依赖和 feature。禁止引入 Electron、WebView2 或内置浏览器。依赖变动要评估打包大小、许可证和运行时兼容性。

## 增加或升级插件

1. 确定唯一、稳定的 `id`，小写字母开头，后续可用小写字母、数字和连字符，总长 1 至 60，避开 Windows 保留设备名。填写 `plugins/<id>/app.json` 的标题、摘要、顺序、后台策略和数字三段版本。参考 [文件工作区](plugins/file-workspace/app.json)。
2. 当前内置插件统一使用共享运行时。通用表单或列表采用 API 2。补充 `runtime.api` 和 `runtime.min`，通过 `ui/surface.rs` 构造界面，控制器校验动作并管理业务状态。需要新控件时先扩展通用协议和双向测试，再声明新的最低运行时。复杂原生界面采用 API 3。视图编译为独立 `view.dll`，只通过 `dj_open_view_v1` 入口接入。模块和控制器同包升级，完整保留主窗口接入协议。打包器写入经校验的 GPUI 文件摘要。
3. 接入控制器或窗口和服务的 feature、入口及依赖，核对 [构建脚本](build.ps1) 的 `ValidateSet`、`$modes`、构建目标和配套 worker。如果有受限模块，补齐 `tools/xtask`、打包版本和签名。同步内置清单、测试枚举、数量断言和文档。新安装的插件无需向宿主添加业务分支。
4. 在接收端重新校验来源、动作、参数、权限和数据路径。用有时效的链接传递跨插件请求，避免把正文或密钥放在命令行。插件不存在、未启用、协议不兼容或签名无效应明确报错。
5. 更新时增加版本号，用同一发行密钥签名。禁止覆盖同版本的不同内容。保持旧版本可读的数据格式或提供迁移与恢复路径。回滚只切换程序版本。对运行中的目标、其他插件和后台任务分别验证。
6. `-UpgradeSample` 生成五个 2.4.1 验收样本。它们保留 2.4.0 的功能，用独立编译的程序验证替换。下次正式发版同步调整样本版本和测试断言，避免与正式版本混用。

## 原生界面兼容性

- `runtime/gpui` 提供共享的 Rust 动态库。`tools/ui-rustc.rs` 在 UI 编译时为 GPUI、渲染进程和视图指定动态标准库。窗口测试同样使用这套编译选项。使用 `build.ps1` 生成完整版本或单独插件。避免在整个工作区设置 `prefer-dynamic`，控制器、沙箱任务和宿主需要能独立启动。
- 原生界面只用固定 C 入口启动，不传递 Rust 对象。视图内部链接的 Rust 符号受编译器、feature 和依赖锁影响。复用已发布 SDK，保留 Rust 版本、依赖锁、编译选项和 GPUI 文件 SHA-256。签名清单的 `runtime.abi` 由打包脚本生成，禁止手填摘要绕开兼容性检查。
- 不同 GPUI 构建不能直接互换。若打包报 SDK 不匹配，确认编译环境和锁文件。确需更换 SDK 时，发布独立版本的运行时、与其匹配的原生界面包和回退说明，复测原有插件。不要仅替换某一个 DLL。
- 功能迭代与性能测量分开。将两份 ZIP 分别解压，按下方命令交替测试。先停止编译和其他占用测试硬件的负载。

## 公共组件和性能验证

- 两种界面接入都使用 [窗口 SDK](runtime/dock.rs) 中的 `options`、`register`、`activate`、`shortcut`。初始化、键盘冲突处理、窗口最小尺寸和收回逻辑保持统一。插件仍决定控件、状态与业务，不能在 SDK 里判断插件 ID。
- 窗口激活、标签切换和输入需要真实窗口复测。保留旧版 ZIP，使用上个发行包与当前发行包各自的宿主和完整运行时。安装与校验不得仅依赖时间戳。每次解析都校验版本和兼容性，只有持有签名文件和全部被验证文件的只读锁、目录内容仍匹配时才可复用验签结果。
- 业务服务按需加载。耗时工作移出主线程后，还应测量后台服务可响应、第一次实际使用和再次使用的耗时。闲置释放只允许处理可重建的计算资源，不能清空编辑缓冲区、撤回已授予的权限、丢弃待审核数据或打断正在进行的任务。
- 分段计时仅在独立临时配置中显式开启，日志只能包含时间和固定阶段名。不要在成品默认开启。真实负载对比关闭诊断日志，保留各轮数据、慢样本和测试限制。

## 开发命令

从 `desktop-v2` 运行。需要 Windows x64、MSVC C++ 构建工具、带 `fxc.exe` 的 Windows SDK、Rust MSVC、PowerShell 7.2 以上。窗口测试使用 Python 3，截图额外需要 Pillow。当前验证环境的 Rust 版本见报告。

```powershell
# 完整发行构建，自动准备签名、公钥和测试
./build.ps1 -UpgradeSample

# 按需单独构建
./build.ps1 -Plugin host
./build.ps1 -Plugin runtime
./build.ps1 -Plugin dev-toys
./build.ps1 -Plugin file-workspace
./build.ps1 -Plugin knowledge-base
./build.ps1 -Plugin markdown-editor
./build.ps1 -Plugin settings
```

`CARGO_TARGET_DIR` 控制业务工作区输出，`DJ_HOST_TARGET` 控制宿主输出。增量构建不会重新生成完整 ZIP。可用 `-SkipTests` 缩短开发时的编译周期，不能据此声称完成发行验证。

## 验证矩阵

| 改动 | 应执行的检查 |
| --- | --- |
| 全部代码 | 检查变更范围、格式、相关单元测试和回归用例。保留失败原因和未验证项。 |
| 宿主与窗口 | `tests/native-split.ps1`、独立宿主测试、真实便携包激活、`tests/perf/tabs.py`。检查单实例、标签复用、切换、弹出、收回、关闭、托盘和退出。 |
| 控制器、服务和控件 | 业务工作区测试及实际出包 feature 测试。覆盖协议异常、状态保留、文件跳转、目标缺失和失败恢复。 |
| 签名、安装和更新 | `tests/portable.ps1`、真实新版本与回滚、损坏包拒绝、同伴进程不变、独立卸载和重装。 |
| 配置与发行 | 新目录解压，核对 ZIP 文件清单和 SHA-256。用解压副本执行隔离、窗口和升级验证。手工复核输入法、多显示器 DPI、键盘与长时间运行。 |

```powershell
# 直接运行 Rust 检查前，准备与发行构建一致的公钥
$env:DJ_VERIFY_KEY = (cargo run --release --locked -q -p xtask -- public-key).Trim()
cargo fmt --manifest-path native/Cargo.toml --check
cargo fmt --all --check
./tests/native-split.ps1
cargo test --manifest-path native/Cargo.toml --locked
# 完整测试由 build.ps1 调用。非界面工作区可单独验证
cargo test --release --locked --workspace --exclude dj-gpui --exclude dj-ui --exclude dj-plugin-window
ruff check --no-cache tests/perf
ruff format --check --no-cache tests/perf

# 先校验内容并解压发行包，目标目录须不存在。旧版使用原始 ZIP 另行解压
py -3 -B tests/perf/archive.py dist ./解压目录
$env:DJ_PORTABLE_FIXTURE = (Resolve-Path './解压目录/Doujiao2-Preview9/dj-core.exe').Path
py -3 -B tests/perf/isolation.py $env:DJ_PORTABLE_FIXTURE
cargo test --manifest-path native/Cargo.toml --locked --test activation -- --ignored
py -3 -B tests/perf/tabs.py $env:DJ_PORTABLE_FIXTURE dist/Preview9-Packages
py -3 -B tests/perf/rich.py $env:DJ_PORTABLE_FIXTURE --screens ./build/screens9
$before = (Resolve-Path './前版解压目录/Doujiao2-Preview8/dj-core.exe').Path
py -3 -B tests/perf/compat.py $before $env:DJ_PORTABLE_FIXTURE
py -3 -B tests/perf/idle.py $before ./build/idle-before.json ./build/idle-before-shots
py -3 -B tests/perf/idle.py $env:DJ_PORTABLE_FIXTURE ./build/idle-after.json ./build/idle-after-shots
py -3 -B tests/perf/paired.py ./build/对比新记录.jsonl $before $env:DJ_PORTABLE_FIXTURE --rounds 6 --actions 16
py -3 -B tests/perf/sidebar.py ./build/左侧导航新记录.jsonl $before $env:DJ_PORTABLE_FIXTURE
py -3 -B tests/perf/sidebar.py ./build/主窗口响应新记录.jsonl $before $env:DJ_PORTABLE_FIXTURE --probe
py -3 -X utf8 -B tests/perf/compare.py ./build/对比新记录.jsonl dist ./build/左侧导航新记录.jsonl ./build/主窗口响应新记录.jsonl
```

单独构建并比较发行版时，应保留两版原始 ZIP 和对应安装包。上述发行包检查要求本次构建使用 `-UpgradeSample`。`tabs.py` 可追加一个空目录作为截图输出。脚本使用隔离 Windows 桌面，文件点击与输入断言针对 96 DPI，其他 DPI 需单独复核。记录宿主、运行时、插件真实版本和测量条件，分开描述静态检查、自动化实测和人工体验。修改架构与协议时更新 [架构说明](ARCHITECTURE.md)，用户操作变化同步 [使用说明](README.md)。
