# 剪贴板历史记录 · CL

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [clipboard-history 1.2.1](D:/wjh/project/doujiao/plugins/clipboard-history/manifest.json)。随宿主内置 1.2.1。声明的能力包括 `clipboard.history`、`knowledge.base.ingest`。

2.0 未找到对应的独立插件。核对依据为 [发行目标](../../build.ps1) 和 [随包清单](README.md#发行范围)。表内“未迁移”指从该插件入口无法完成此流程。

2.0 的手动剪贴板收录、文字复制不提供剪贴板历史管理。

**共 12 项**　未迁移 12

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 功能明细

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| CL-001 | 记录开关与系统剪贴板监听 | 未迁移 | 无本插件入口 | 开关切换后验证仅记录开启后的项目 | [旧A·40](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L40) [旧A·341](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L341) |
| CL-002 | 暂停 15 分钟、1 小时与立即恢复 | 未迁移 | 无本插件入口 | 暂停期间复制无新记录，恢复后可采集 | [旧A·192](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L192) [旧A·344](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L344) |
| CL-003 | 未置顶保留期和数量上限 | 未迁移 | 无本插件入口 | 比较跨天及超量样本，验证不限天数与置顶例外 | [旧A·345](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L345) [旧H·268](D:/wjh/project/doujiao/apps/host/src/main/services/clipboard-history.ts#L268) |
| CL-004 | 排除应用与偏好持久化 | 未迁移 | 无本插件入口 | 设置排除项再重启，核对偏好和来源过滤 | [旧H·282](D:/wjh/project/doujiao/apps/host/src/main/services/clipboard-history.ts#L282) [旧A·186](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L186) |
| CL-005 | 文字和图片记录、持久化预览 | 未迁移 | 无本插件入口 | 重开后核对文字、缩略图与原图 | [旧H·312](D:/wjh/project/doujiao/apps/host/src/main/services/clipboard-history.ts#L312) [旧A·536](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L536) |
| CL-006 | 窗口聚焦、列表刷新及手动刷新 | 未迁移 | 无本插件入口 | 在其他应用复制后返回，内容更新且无重复 | [旧A·76](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L76) [旧A·92](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L92) |
| CL-007 | 关键词检索与类型过滤 | 未迁移 | 无本插件入口 | 混合文本图片和置顶记录，切换筛选再清空 | [旧A·330](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L330) [旧A·425](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L425) |
| CL-008 | 详情浮窗与完整内容查看 | 未迁移 | 无本插件入口 | 打开长文本和图片详情，核对关闭后选中项 | [旧A·198](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L198) [旧A·557](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L557) |
| CL-009 | 一键回写文本和图片 | 未迁移 | 无本插件入口 | 分别粘贴到测试接收端，比对类型与内容 | [旧A·104](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L104) |
| CL-010 | 历史记录收录到知识库 | 未迁移 | 无本插件入口 | 分别发送文本和图片，核对来源与隐私 | [旧A·133](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L133) [旧A·158](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L158) |
| CL-011 | 置顶与取消置顶 | 未迁移 | 无本插件入口 | 置顶后重开，取消后可被批量清理 | [旧A·209](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L209) [旧H·353](D:/wjh/project/doujiao/apps/host/src/main/services/clipboard-history.ts#L353) |
| CL-012 | 删除单条与清空未置顶记录 | 未迁移 | 无本插件入口 | 有置顶项时执行两种删除，确认保留范围 | [旧A·226](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L226) [旧A·245](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx#L245) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/clipboard-history/src/App.tsx](D:/wjh/project/doujiao/plugins/clipboard-history/src/App.tsx) |
| 旧H | [apps/host/src/main/services/clipboard-history.ts](D:/wjh/project/doujiao/apps/host/src/main/services/clipboard-history.ts) |
