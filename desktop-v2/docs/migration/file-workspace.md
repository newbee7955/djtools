# 文件工作区 · FW

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

2.0 对应 [file-workspace 2.4.0](../../plugins/file-workspace/app.json)。窗口、安装和升级的验证范围见 [Preview 9 验收记录](../../tests/reports/S9.md)。

1.x 没有同名独立插件。基准取宿主 WorkspaceService、SDK 桥和 Markdown 的文件入口。这里只核对公共文件能力，编辑细节见 [Markdown](markdown-editor.md)。

**共 23 项**　有对应实现 7　部分对应 10　缺少功能 6

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 目录和文件

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| FW-001 | 工作目录按作用域解析 | 部分对应 | 2.0 有独立文档目录，原业务插件专属作用域不齐 | 切换目录和配置，避免跨库混读 | [旧A·68](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L68) [旧A·76](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L76) [新Y·90](../../crates/workspace/src/lib.rs#L90) |
| FW-002 | 选择外部目录及恢复本机目录 | 有对应实现 | 区别只读和明确授权的读写模式 | 关闭窗口后重新检查授权 | [旧A·121](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L121) [旧A·159](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L159) [新X·343](../../plugins/file-workspace/ui/surface.rs#L343) |
| FW-003 | 目录列表、递归扫描和分批返回 | 部分对应 | 支持遍历与范围限制，原 SDK 回调语义不同 | 大目录、不可读子目录、截断提示 | [旧A·227](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L227) [旧A·291](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L291) [新B·52](../../crates/workspace/src/browse.rs#L52) |
| FW-004 | 工作目录边界和敏感路径保护 | 有对应实现 | 原生路径与目录项检查 | 禁用越界路径和目录联接绕行 | [旧A·345](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L345) [旧A·390](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L390) [新D·227](../../crates/workspace/src/disk.rs#L227) |
| FW-005 | 读取文本文件 | 部分对应 | UTF-8 与大小限制，非文本另行处理 | 中文、空文件及超过 512 KiB 样本 | [旧A·435](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L435) [新Y·194](../../crates/workspace/src/lib.rs#L194) |
| FW-006 | 写入、创建与替换文档 | 有对应实现 | 有创建、版本检查和受控写入 | 冲突时不覆盖外部改动 | [旧A·471](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L471) [新Y·335](../../crates/workspace/src/lib.rs#L335) [新D·304](../../crates/workspace/src/disk.rs#L304) |
| FW-007 | 新建子目录 | 有对应实现 | 文件夹入口 | 非法名称、重名、深层目录 | [旧A·558](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L558) [新Y·328](../../crates/workspace/src/lib.rs#L328) |
| FW-008 | 改名与移动 | 有对应实现 | 用户操作合并在同一入口 | 同目录改名再跨目录移动 | [旧A·539](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L539) [新X·400](../../plugins/file-workspace/ui/surface.rs#L400) |
| FW-009 | 文件删除和回收 | 部分对应 | 使用工作区内部回收站，可恢复 | 核对恢复位置、同名冲突和系统回收站边界 | [旧A·484](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L484) [旧A·501](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L501) [新C·99](../../crates/workspace/src/changes.rs#L99) |
| FW-010 | 打开系统目录并选中具体文件 | 缺少功能 | 未见直接调用本机文件管理器的对应命令 | 核对已有目录与文件定位 | [旧A·511](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L511) [旧A·570](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L570) [新X·341](../../plugins/file-workspace/ui/surface.rs#L341) |
| FW-011 | 另存内容并选择路径 | 部分对应 | 编辑文本另存与文件导出分开，大小限制不同 | 指定目标后检查原文件和副本 | [旧A·171](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L171) [新C·33](../../crates/workspace/src/changes.rs#L33) |
| FW-012 | 打开外部文件与拷贝导入 | 部分对应 | 工作区导入为副本，可另外挂载外部目录 | 重名拒绝覆盖，确认实际编辑对象 | [旧A·199](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L199) [新C·4](../../crates/workspace/src/changes.rs#L4) |
| FW-013 | 相册专用图像预览及 EXIF 头读取 | 缺少功能 | 工作区未提供旧相册专用调用 | 非文本图片不应当作普通正文读取 | [旧A·429](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L429) [新X·279](../../plugins/file-workspace/ui/surface.rs#L279) |
| FW-014 | 复制原图到系统剪贴板 | 缺少功能 | 未见原图复制链路 | 检查粘贴类型及分辨率 | [旧A·523](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L523) [新X·279](../../plugins/file-workspace/ui/surface.rs#L279) |

## 快照、版本与联动

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| FW-015 | 保存和列出文本快照 | 部分对应 | 保存时记录历史，未见独立命名快照接口 | 按文档检查排序及保留策略 | [旧A·599](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L599) [旧A·734](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L734) [新Y·261](../../crates/workspace/src/lib.rs#L261) |
| FW-016 | 读取历史与差异 | 有对应实现 | 编辑器可查看历史、比较与恢复 | 同名不同目录之间不串快照 | [旧A·770](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L770) [新Y·374](../../crates/workspace/src/lib.rs#L374) |
| FW-017 | 删除指定历史快照 | 缺少功能 | 未见独立删除接口 | 其余版本仍能恢复 | [旧A·783](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L783) [新Y·373](../../crates/workspace/src/lib.rs#L373) |
| FW-018 | Git 安装状态、仓库状态 | 部分对应 | 可读 Git 对象，不调用本机 Git 客户端 | 检验非仓库及不可读仓库 | [旧A·800](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L800) [旧A·844](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L844) [新G·1](../../crates/workspace/src/git.rs#L1) [新G·96](../../crates/workspace/src/git.rs#L96) [新G·102](../../crates/workspace/src/git.rs#L102) |
| FW-019 | Git 初始化与提交 | 缺少功能 | 无写入命令 | 临时副本中核对操作范围 | [旧A·901](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L901) [旧A·942](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L942) [新G·1](../../crates/workspace/src/git.rs#L1) [新G·96](../../crates/workspace/src/git.rs#L96) [新G·102](../../crates/workspace/src/git.rs#L102) |
| FW-020 | Git 日志和指定提交读取 | 部分对应 | 可沿当前分支首父链显示最多 20 条提交，仅取 HEAD 内容比较，要求本地松散对象 | 普通、打包对象和分支历史分别检查 | [旧A·966](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L966) [旧A·1002](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L1002) [新G·41](../../crates/workspace/src/git.rs#L41) [新G·106](../../crates/workspace/src/git.rs#L106) [新G·126](../../crates/workspace/src/git.rs#L126) [新G·133](../../crates/workspace/src/git.rs#L133) [新G·145](../../crates/workspace/src/git.rs#L145) |
| FW-021 | 按版本签出文件 | 缺少功能 | 未提供指定提交检出 | 不覆盖其他文件 | [旧A·1013](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts#L1013) [新G·1](../../crates/workspace/src/git.rs#L1) [新G·96](../../crates/workspace/src/git.rs#L96) [新G·102](../../crates/workspace/src/git.rs#L102) |
| FW-022 | 从列表打开 Markdown 并保存 | 有对应实现 | 独立插件间传递受控文档链接 | 弹出收回后内容仍可保存 | [旧M·684](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L684) [新X·116](../../plugins/file-workspace/ui/surface.rs#L116) [新Q·44](../../tests/reports/S9.md#L44) |
| FW-023 | 从工作区发往知识库 | 部分对应 | 选中文件或目录预览已保存内容，编辑器另有全文入口 | 未保存修改应能分清来源 | [旧M·1304](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1304) [新X·471](../../plugins/file-workspace/ui/surface.rs#L471) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [apps/host/src/main/services/workspace-service.ts](D:/wjh/project/doujiao/apps/host/src/main/services/workspace-service.ts) |
| 旧M | [plugins/markdown-editor/src/App.tsx](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx) |
| 新B | [crates/workspace/src/browse.rs](../../crates/workspace/src/browse.rs) |
| 新C | [crates/workspace/src/changes.rs](../../crates/workspace/src/changes.rs) |
| 新D | [crates/workspace/src/disk.rs](../../crates/workspace/src/disk.rs) |
| 新G | [crates/workspace/src/git.rs](../../crates/workspace/src/git.rs) |
| 新Q | [tests/reports/S9.md](../../tests/reports/S9.md) |
| 新X | [plugins/file-workspace/ui/surface.rs](../../plugins/file-workspace/ui/surface.rs) |
| 新Y | [crates/workspace/src/lib.rs](../../crates/workspace/src/lib.rs) |
