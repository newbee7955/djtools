# 豆角 2.0　Windows x64 原生预览版

## 第一次使用

1. 将便携包解压到单独目录，双击 **dj-core.exe**。请保留同目录的 `dj-desktop.exe` 和 `bundled` 文件夹。
2. 在插件中心安装 **开发者工具**，查看新增可选权限和包摘要后确认，点击 **打开工具**。
3. 左侧搜索工具，例如 JSON、哈希、二维码。可修改示例，点击 **运行** 或使用 Ctrl + Enter。输入和参数合计上限为 256 KiB。
4. 剪贴板和文件权限默认关闭，可单独开启。授权后点击 **复制结果** 只写入当前结果一次。编辑输入后旧结果作废。文件哈希最大 1 GiB，Base64 文件最大 256 KiB，二维码只能另存到新的 PNG 文件。
5. 返回插件中心会结束当前工具进程。关闭主窗口可回到托盘，点击图标再次打开。右键图标可退出。窗口关闭、切换版本、禁用或卸载会撤销当前授权。

本次交付仅包含开发者工具。2.0.0 和 2.0.1 是用于验证升级、回退的两个本地版本，功能相同。当前采用开发签名，不连接线上市场和更新服务。Windows 可执行文件没有 Authenticode 签名。请在测试环境使用。

## 包含的工具

| 分组 | 数量 | 示例 |
| --- | ---: | --- |
| JSON / YAML | 4 | 格式化、压缩、双向转换 |
| 编解码 | 7 | Base64、URL、HTML、JWT 解析 |
| 哈希 | 12 | 文本与文件摘要、HMAC、校验 |
| 时间 | 8 | 秒与毫秒、日期转换、Cron 推算 |
| 正则 | 8 | 自定义表达式、常用匹配示例 |
| 生成器 | 3 | UUID、随机密码、颜色换算 |
| 文本差异 | 3 | 按行、词或字符比较 |
| 二维码 | 1 | 纠错、尺寸、颜色、PNG 导出 |

JWT 仅解析，不验证签名。正则引擎使用 fancy-regex，与旧版 JavaScript 的语法和 Unicode 行为有差异。遇到无法安全表示的 YAML 键、标签或非有限数字时会报错。超长输出、过深文档和耗时过长的操作也可能被拒绝。

## 隔离与诊断

默认配置位于 `%LOCALAPPDATA%\Doujiao2\profiles\default`。用 `dj-core.exe --profile demo` 建立单独配置，用 `--hidden` 仅启动托盘。使用小写英文字母、数字和短横线作为配置名。程序不读取 1.x 用户目录，没有开机自启、注册表关联或 1.x 更新操作。无需卸载旧版。

每个配置包含插件目录、SQLite 版本记录和 `events.log`。日志只记时间、调用方、插件、版本、操作类别和结果。输入、文件内容和路径不写入这份日志。连续三次异常后暂停该版本，可在插件中心禁用再启用。重装前请确认当前便携包完整，替换文件时应先退出托盘。

在 PowerShell 中运行以下命令验证本地包。自测会使用临时目录，在内存中模拟收到获准的复制结果，不写系统剪贴板。退出码应为 0。

```powershell
& .\dj-core.exe --self-test 2>&1 | Out-Host
$LASTEXITCODE
```

## 从源码构建

进入独立工作树中的 `desktop-v2`。使用 Windows x64、rustup、Visual Studio 的 MSVC x64 工具和含 fxc 的 Windows SDK。工作区选用 Rust 1.100.1、GPUI 0.3.0、GPUI Kit 1.0.0。首次构建需下载依赖，运行不需要联网。

```powershell
.\build.ps1
cargo xtask plugin check dev-toys
cargo xtask plugin run dev-toys --profile fixture-a
cargo xtask plugin test dev-toys
cargo xtask plugin pack dev-toys --target x86_64-pc-windows-msvc
```

构建入口会核对锁文件、生成离线签名包、将对应公钥嵌入宿主、执行测试，再创建 `dist/Doujiao2-win-x64.zip`。使用 `-SkipTests` 可跳过完整测试，压缩前仍会执行整包自测。依赖与许可证标识列在 `dependencies.txt`，文件校验值列在 `SHA256SUMS.txt`。发布前仍需做许可证合规审查。

引擎新增命令时，先改 `plugins/dev-toys/engine` 和测例，再运行 `cargo xtask plugin manifest dev-toys`，审查 `plugin.json` 的差异。修改已签名包后应使用新版本。相同版本的新内容不会覆盖现有安装。更换本地开发密钥后请用全新测试配置。

开发私钥位于构建目录 `build/local.key`，不可提交或打包。该密钥仅限本机开发验证。不要用它签署正式发布包。
