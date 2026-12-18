# Samba 文件管理 · SM

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [samba-manager 1.0.3](D:/wjh/project/doujiao/plugins/samba-manager/manifest.json)。不在随包内置清单中。声明的能力包括 `samba.client`、`media.merge`。

2.0 未找到对应的独立插件。核对依据为 [发行目标](../../build.ps1) 和 [随包清单](README.md#发行范围)。表内“未迁移”指从该插件入口无法完成此流程。

按旧应用内 SMB 浏览及文件处理功能核对。Windows 资源管理器访问共享路径不代表已有该插件。

**共 17 项**　未迁移 17

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 功能明细

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| SM-001 | 新增、连接、编辑及删除配置 | 未迁移 | 无本插件入口 | 切换预设并确认重开状态 | [旧A·286](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L286) [旧A·749](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L749) |
| SM-002 | 主机、端口、共享名和初始子路径 | 未迁移 | 无本插件入口 | 从非默认端口进入指定子目录 | [旧A·1450](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1450) [旧A·1486](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1486) |
| SM-003 | 匿名登录、用户密码和域 | 未迁移 | 无本插件入口 | 使用测试账户，核对拒绝访问提示 | [旧A·1502](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1502) [旧A·1524](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1524) |
| SM-004 | 连接测试与错误诊断 | 未迁移 | 无本插件入口 | 错误目标、错误共享、错误口令可区分 | [旧A·726](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L726) [旧H·194](D:/wjh/project/doujiao/apps/host/src/main/services/samba-service.ts#L194) |
| SM-005 | 列目录与刷新 | 未迁移 | 无本插件入口 | 新增远端文件后刷新可见 | [旧A·310](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L310) [旧A·346](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L346) |
| SM-006 | 面包屑、返回上级与键盘导航 | 未迁移 | 无本插件入口 | 到根目录后不越界 | [旧A·353](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L353) [旧A·951](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L951) |
| SM-007 | 路径跳转与文件搜索 | 未迁移 | 无本插件入口 | 深层目录搜索与清空恢复 | [旧A·1007](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1007) [旧A·1017](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1017) |
| SM-008 | 排序及列表、网格切换 | 未迁移 | 无本插件入口 | 核对名称、大小、修改时间 | [旧A·1036](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1036) [旧A·1076](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1076) |
| SM-009 | 图片与视频缩略图异步加载 | 未迁移 | 无本插件入口 | 快速切目录时旧缩略图不串用 | [旧A·470](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L470) [旧A·546](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L546) |
| SM-010 | 创建文件夹及重命名 | 未迁移 | 无本插件入口 | 重名时不覆盖已有条目 | [旧A·684](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L684) [旧A·698](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L698) |
| SM-011 | 删除文件或文件夹与确认 | 未迁移 | 无本插件入口 | 取消保留，成功后刷新 | [旧A·714](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L714) [旧A·1653](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1653) |
| SM-012 | 流式下载和上传 | 未迁移 | 无本插件入口 | 大文件完成后比对内容 | [旧A·651](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L651) [旧A·667](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L667) |
| SM-013 | 传输队列、进度和错误 | 未迁移 | 无本插件入口 | 并发任务可区分成功、失败 | [旧A·1342](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1342) [旧H·56](D:/wjh/project/doujiao/apps/host/src/main/services/samba-service.ts#L56) |
| SM-014 | 文本、代码与图片预览 | 未迁移 | 无本插件入口 | 中文文件正常显示，图片清晰 | [旧A·1686](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1686) [旧A·1725](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1725) |
| SM-015 | 流式视频播放与跳转 | 未迁移 | 无本插件入口 | 跨时间点定位后能继续播放 | [旧A·1755](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1755) [旧A·1873](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1873) |
| SM-016 | 播放器链接复制与流授权 | 未迁移 | 无本插件入口 | 结束授权后检查旧链接失效 | [旧A·1788](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1788) [旧H·623](D:/wjh/project/doujiao/apps/host/src/main/services/samba-service.ts#L623) |
| SM-017 | 预览中下载及关闭 | 未迁移 | 无本插件入口 | 关闭预览不影响独立的下载任务 | [旧A·1802](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1802) [旧A·1812](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx#L1812) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/samba-manager/src/App.tsx](D:/wjh/project/doujiao/plugins/samba-manager/src/App.tsx) |
| 旧H | [apps/host/src/main/services/samba-service.ts](D:/wjh/project/doujiao/apps/host/src/main/services/samba-service.ts) |
