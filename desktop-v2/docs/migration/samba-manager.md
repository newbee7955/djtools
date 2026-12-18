# Samba 文件管理 · SM

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [samba-manager 1.0.3](D:/wjh/project/doujiao/plugins/samba-manager/manifest.json)。不在随包内置清单中。声明的能力包括 `samba.client`、`media.merge`。

2.0 已完成独立迁移，对应独立原生插件 [samba-manager 2.4.0](../../plugins/samba-manager/app.json)（API 3，`dj-plugin-service` `--features samba` + `view.dll` `--features samba`），内置纯 Rust SMB2/NTLMv2 客户端协议库 [dj-smb2](../../crates/smb2/src/lib.rs)，IPC 契约位于 [studio/samba](../../crates/studio/src/samba.rs)。遵循 2.0 原生约束，不使用 Electron/HTML `<video>`。

**共 17 项**　有对应实现 16　·　部分对应 1

源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。

## 功能明细

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| SM-001 | 新增、连接、编辑及删除配置 | 有对应实现 | 侧边栏连接列表、新增/编辑弹窗（含保留未改密码）、连接/断开/删除 | 切换预设并确认重启后配置文件经 DPAPI 持久化保留 | [旧A·286](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L286) [新US·1](../../plugins/samba-manager/ui/sidebar.rs#L1) |
| SM-002 | 主机、端口、共享名和初始子路径 | 有对应实现 | 支持非默认端口与共享连接后自动定位初始子目录 | 通过 `dj-smb2` 回环测试服务器验证非默认端口进入指定子目录 | [旧A·1450](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1450) [新ST·1](../../plugins/samba-manager/service/store.rs#L1) |
| SM-003 | 匿名登录、用户密码和域 | 有对应实现 | 支持匿名（空用户名/口令）、NTLMv2、可选域及 HMAC-SHA256 会话签名 | 核对匿名拒绝与错误凭据 5-tuple 状态码区分 | [旧A·1502](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1502) [新CL·1](../../crates/smb2/src/client.rs#L1) |
| SM-004 | 连接测试与错误诊断 | 有对应实现 | 独立诊断弹窗区分主机不可达、认证失败、共享不存在与子路径无效 | 测试三类错误输入并确认报告精准提示 | [旧A·726](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L726) [新UM·1](../../plugins/samba-manager/ui/modals.rs#L1) |
| SM-005 | 列目录与刷新 | 有对应实现 | 异步读取目录项（大小、mtime、扩展名）并自动递增目录代次 `dir_gen` | 新增远端文件后刷新可见 | [旧A·310](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L310) [新SM·1](../../plugins/samba-manager/service/mod.rs#L1) |
| SM-006 | 面包屑、返回上级与键盘导航 | 有对应实现 | 可点击面包屑分段、上级按钮及 `Alt+ArrowUp` / `Escape` 快捷键 | 到根目录后不越界，模态框内按 Esc 正常退出 | [旧A·353](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L353) [新UB·78](../../plugins/samba-manager/ui/browser.rs#L78) |
| SM-007 | 路径跳转与文件搜索 | 有对应实现 | 工具栏路径直接编辑跳转与当前目录关键词实时过滤 | 深层目录路径跳转、搜索过滤与清空恢复 | [旧A·1007](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1007) [新UB·122](../../plugins/samba-manager/ui/browser.rs#L122) |
| SM-008 | 排序及列表、网格切换 | 有对应实现 | 目录优先置顶，支持按名称、大小、修改时间升降序及网格/列表切换 | 切换排序字段与视图模式并核对顺序 | [旧A·1036](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1036) [新UB·5](../../plugins/samba-manager/ui/browser.rs#L5) |
| SM-009 | 图片与视频缩略图异步加载 | 有对应实现 | 4 线程工作池异步提取（EXIF IFD1 + `image` + FFmpeg 抽帧）并按 `dir_gen` 取消过期请求 | 快速切目录时旧目录缩略图不串用 | [旧A·470](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L470) [新TH·1](../../plugins/samba-manager/service/thumb.rs#L1) |
| SM-010 | 创建文件夹及重命名 | 有对应实现 | 新建目录与重命名模态框，路径规范化校验与不覆盖重名碰撞处理 | 重名新建/改名不覆盖已有条目 | [旧A·684](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L684) [新GD·1](../../crates/smb2/src/guard.rs#L1) |
| SM-011 | 删除文件或文件夹与确认 | 有对应实现 | 弹窗二次确认后执行文件或递归目录删除，完成后刷新目录 | 取消保留原条目，确认删除后刷新列表 | [旧A·714](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L714) [新UB·378](../../plugins/samba-manager/ui/browser.rs#L378) |
| SM-012 | 流式下载和上传 | 有对应实现 | 独立后台工作线程流式分块传输，无重名覆盖（`persist_noclobber`） | 大文件上传下载完成后比对内容与字节长度 | [旧A·651](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L651) [新TR·1](../../plugins/samba-manager/service/transfer.rs#L1) |
| SM-013 | 传输队列、进度和错误 | 有对应实现 | 底部抽屉显示传输队列、百分比、速度、取消与已完成清理 | 并发任务可区分成功、取消与失败错误 | [旧A·1342](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1342) [新UB·480](../../plugins/samba-manager/ui/browser.rs#L480) |
| SM-014 | 文本、代码与图片预览 | 有对应实现 | 只读文本框支持 UTF-8 / UTF-16 / GB18030 解码，图片预览上限 16 MiB | 中文文本不乱码，大图片安全加载/拦截提示 | [旧A·1686](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1686) [新UP·59](../../plugins/samba-manager/ui/preview.rs#L59) |
| SM-015 | 流式视频播放与跳转 | 部分对应 | 通过本机 `127.0.0.1` HTTP 206 Range 流 + FFmpeg 解码 MJPEG 帧与音频播放，含暂停、±15s、0/25/50/75% 与精确跳转；无浏览器 `<video>` 标签 | 跨时间点跳转后画面与进度条继续播放；无 FFmpeg 时提示使用外部播放器 | [旧A·1755](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1755) [新PL·1](../../plugins/samba-manager/service/player.rs#L1) |
| SM-016 | 播放器链接复制与流授权 | 有对应实现 | 一键复制票据串流 URL、系统外部播放器打开及按配置文件撤销旧票据（`RevokeStreams`） | 撤销授权后检查旧串流 URL 返回 403/404 | [旧A·1788](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1788) [新SR·1](../../plugins/samba-manager/service/stream.rs#L1) |
| SM-017 | 预览中下载及关闭 | 有对应实现 | 文本/图片/视频预览模态内均可独立触发后台下载，`Esc`/关闭不影响已入队下载 | 关闭预览窗口后下载队列继续运行 | [旧A·1802](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1802) [新UP·227](../../plugins/samba-manager/ui/preview.rs#L227) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/samba-manager/src/App.tsx](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx) |
| 旧H | [apps/host/src/main/services/samba-service.ts](D:/wjh/project/doujiao/apps/host/src/main/services/samba-service.ts) |
| 新CL | [crates/smb2/src/client.rs](../../crates/smb2/src/client.rs) |
| 新GD | [crates/smb2/src/guard.rs](../../crates/smb2/src/guard.rs) |
| 新SM | [plugins/samba-manager/service/mod.rs](../../plugins/samba-manager/service/mod.rs) |
| 新ST | [plugins/samba-manager/service/store.rs](../../plugins/samba-manager/service/store.rs) |
| 新SR | [plugins/samba-manager/service/stream.rs](../../plugins/samba-manager/service/stream.rs) |
| 新TH | [plugins/samba-manager/service/thumb.rs](../../plugins/samba-manager/service/thumb.rs) |
| 新TR | [plugins/samba-manager/service/transfer.rs](../../plugins/samba-manager/service/transfer.rs) |
| 新PL | [plugins/samba-manager/service/player.rs](../../plugins/samba-manager/service/player.rs) |
| 新US | [plugins/samba-manager/ui/sidebar.rs](../../plugins/samba-manager/ui/sidebar.rs) |
| 新UB | [plugins/samba-manager/ui/browser.rs](../../plugins/samba-manager/ui/browser.rs) |
| 新UM | [plugins/samba-manager/ui/modals.rs](../../plugins/samba-manager/ui/modals.rs) |
| 新UP | [plugins/samba-manager/ui/preview.rs](../../plugins/samba-manager/ui/preview.rs) |
