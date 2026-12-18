# 对象存储管理 · OS

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [object-storage 1.0.5](D:/wjh/project/doujiao/plugins/object-storage/manifest.json)。随宿主内置 1.0.5。声明的能力包括 `download.enqueue`、`object.storage`。

2.0 未找到对应的独立插件。核对依据为 [发行目标](../../build.ps1) 和 [随包清单](README.md#发行范围)。表内“未迁移”指从该插件入口无法完成此流程。

多厂商对象存储管理与时光相册中的云相册是不同入口。相同底层服务在两处分别核对。

**共 20 项**　未迁移 20

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 连接和浏览

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| OS-001 | S3、MinIO、OSS、COS、R2 连接模板 | 未迁移 | 无本插件入口 | 逐项核对默认服务地址与参数 | [旧P·83](D:/wjh/project/doujiao/plugins/object-storage/src/components/ProfileModal.tsx#L83) [旧P·209](D:/wjh/project/doujiao/plugins/object-storage/src/components/ProfileModal.tsx#L209) |
| OS-002 | 新增、编辑、切换、删除连接 | 未迁移 | 无本插件入口 | 重开后核对保留项和敏感字段 | [旧P·55](D:/wjh/project/doujiao/plugins/object-storage/src/components/ProfileModal.tsx#L55) [旧P·116](D:/wjh/project/doujiao/plugins/object-storage/src/components/ProfileModal.tsx#L116) |
| OS-003 | 路径样式、SSL 和 CDN 域名 | 未迁移 | 无本插件入口 | 分别核对连接与外链构造 | [旧P·348](D:/wjh/project/doujiao/plugins/object-storage/src/components/ProfileModal.tsx#L348) [旧P·368](D:/wjh/project/doujiao/plugins/object-storage/src/components/ProfileModal.tsx#L368) |
| OS-004 | 测试连接与列出存储桶 | 未迁移 | 无本插件入口 | 失败不污染原配置，限定桶仍可访问 | [旧P·96](D:/wjh/project/doujiao/plugins/object-storage/src/components/ProfileModal.tsx#L96) [旧A·132](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L132) |
| OS-005 | 对象列表、前缀目录、面包屑与返回上层 | 未迁移 | 无本插件入口 | 跨桶切换后不显示上一桶内容 | [旧A·155](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L155) [旧A·194](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L194) |
| OS-006 | 列表、网格与缩略图 | 未迁移 | 无本插件入口 | 切换视图核对选中项和缩略图 | [旧A·523](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L523) [旧A·641](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L641) |
| OS-007 | 名称、大小、时间排序 | 未迁移 | 无本插件入口 | 逐项升降序并验证目录位置 | [旧A·727](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L727) [旧A·747](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L747) |
| OS-008 | 多选、全选和容量统计 | 未迁移 | 无本插件入口 | 选择变化后核对数量与字节汇总 | [旧A·232](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L232) [旧A·878](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L878) |

## 对象操作

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| OS-009 | 选择文件、拖入与上传准备 | 未迁移 | 无本插件入口 | 目录切换后核对目标前缀 | [旧A·514](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L514) [旧U·37](D:/wjh/project/doujiao/plugins/object-storage/src/components/UploadModal.tsx#L37) |
| OS-010 | 批量上传、单项进度与清理 | 未迁移 | 无本插件入口 | 检查部分失败、成功刷新与队列清理 | [旧U·66](D:/wjh/project/doujiao/plugins/object-storage/src/components/UploadModal.tsx#L66) [旧U·107](D:/wjh/project/doujiao/plugins/object-storage/src/components/UploadModal.tsx#L107) |
| OS-011 | 新建文件夹 | 未迁移 | 无本插件入口 | 重名与非法名称均有反馈 | [旧A·514](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L514) [旧N·22](D:/wjh/project/doujiao/plugins/object-storage/src/components/NewFolderModal.tsx#L22) |
| OS-012 | 重命名对象 | 未迁移 | 无本插件入口 | 检查新旧键和内容，失败保留原对象 | [旧A·695](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L695) [旧R·25](D:/wjh/project/doujiao/plugins/object-storage/src/components/RenameModal.tsx#L25) |
| OS-013 | 下载文件 | 未迁移 | 无本插件入口 | 核对任务记录与下载内容 | [旧A·252](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L252) [旧A·678](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L678) |
| OS-014 | 单项及批量删除 | 未迁移 | 无本插件入口 | 取消时无副作用，失败项仍可定位 | [旧A·264](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L264) [旧A·280](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx#L280) |
| OS-015 | 限时预签名链接及复制 | 未迁移 | 无本插件入口 | 到期不可继续访问，重建后可用 | [旧S·33](D:/wjh/project/doujiao/plugins/object-storage/src/components/ShareModal.tsx#L33) [旧S·96](D:/wjh/project/doujiao/plugins/object-storage/src/components/ShareModal.tsx#L96) |
| OS-016 | 公共或 CDN 直链 | 未迁移 | 无本插件入口 | 核对自定义域名及中文对象键 | [旧S·131](D:/wjh/project/doujiao/plugins/object-storage/src/components/ShareModal.tsx#L131) [旧S·53](D:/wjh/project/doujiao/plugins/object-storage/src/components/ShareModal.tsx#L53) |

## 在线预览

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| OS-017 | 图片预览、缩放、旋转和复位 | 未迁移 | 无本插件入口 | 核对分辨率与视图重置 | [旧V·78](D:/wjh/project/doujiao/plugins/object-storage/src/components/PreviewModal.tsx#L78) [旧V·144](D:/wjh/project/doujiao/plugins/object-storage/src/components/PreviewModal.tsx#L144) |
| OS-018 | 媒体预览、视频倍速与不支持格式降级 | 未迁移 | 无本插件入口 | 播放失败仍可下载 | [旧V·184](D:/wjh/project/doujiao/plugins/object-storage/src/components/PreviewModal.tsx#L184) [旧V·302](D:/wjh/project/doujiao/plugins/object-storage/src/components/PreviewModal.tsx#L302) |
| OS-019 | 文本、代码预览与复制 | 未迁移 | 无本插件入口 | 多行文本与复制内容一致 | [旧V·112](D:/wjh/project/doujiao/plugins/object-storage/src/components/PreviewModal.tsx#L112) [旧V·201](D:/wjh/project/doujiao/plugins/object-storage/src/components/PreviewModal.tsx#L201) |
| OS-020 | 临时链接、下载与元信息 | 未迁移 | 无本插件入口 | 核对类型、时间、大小和时长 | [旧V·217](D:/wjh/project/doujiao/plugins/object-storage/src/components/PreviewModal.tsx#L217) [旧V·365](D:/wjh/project/doujiao/plugins/object-storage/src/components/PreviewModal.tsx#L365) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/object-storage/src/App.tsx](D:/wjh/project/doujiao/plugins/object-storage/src/App.tsx) |
| 旧N | [plugins/object-storage/src/components/NewFolderModal.tsx](D:/wjh/project/doujiao/plugins/object-storage/src/components/NewFolderModal.tsx) |
| 旧P | [plugins/object-storage/src/components/ProfileModal.tsx](D:/wjh/project/doujiao/plugins/object-storage/src/components/ProfileModal.tsx) |
| 旧R | [plugins/object-storage/src/components/RenameModal.tsx](D:/wjh/project/doujiao/plugins/object-storage/src/components/RenameModal.tsx) |
| 旧S | [plugins/object-storage/src/components/ShareModal.tsx](D:/wjh/project/doujiao/plugins/object-storage/src/components/ShareModal.tsx) |
| 旧U | [plugins/object-storage/src/components/UploadModal.tsx](D:/wjh/project/doujiao/plugins/object-storage/src/components/UploadModal.tsx) |
| 旧V | [plugins/object-storage/src/components/PreviewModal.tsx](D:/wjh/project/doujiao/plugins/object-storage/src/components/PreviewModal.tsx) |
