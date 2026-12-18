# 桌面文件暂存岛 · DS

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [drop-shelf 1.0.1](D:/wjh/project/doujiao/plugins/drop-shelf/manifest.json)。随宿主内置 1.0.1。声明的能力包括 `drop.shelf`、`clipboard.history`。

2.0 未找到对应的独立插件。核对依据为 [发行目标](../../build.ps1) 和 [随包清单](README.md#发行范围)。表内“未迁移”指从该插件入口无法完成此流程。

主窗口与屏幕边缘的抽屉是两个入口，还需核对拖动时对原文件的影响。

**共 14 项**　未迁移 14

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 功能明细

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| DS-001 | 工作台呼出、收起和关闭浮窗抽屉 | 未迁移 | 无本插件入口 | 切换后两个入口显示同一批项目 | [旧W·184](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx#L184) [旧A·149](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L149) |
| DS-002 | 拖入文件、图片与文本 | 未迁移 | 无本插件入口 | 核对混合内容及无效输入提示 | [旧A·158](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L158) [旧A·172](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L172) |
| DS-003 | 剪贴板按钮与快捷键粘贴 | 未迁移 | 无本插件入口 | 文本输入框内粘贴不触发外部收纳 | [旧A·73](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L73) [旧A·136](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L136) |
| DS-004 | 选择文件加入暂存 | 未迁移 | 无本插件入口 | 多选后核对项目数、名称、路径和大小 | [旧A·259](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L259) [旧W·134](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx#L134) |
| DS-005 | 原路径引用与复制为独立副本 | 未迁移 | 无本插件入口 | 移动源文件后比较两种模式可用性 | [旧W·309](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx#L309) [旧W·326](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx#L326) |
| DS-006 | 单项及全部原生拖出 | 未迁移 | 无本插件入口 | 拖到测试目录并比对输出 | [旧A·210](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L210) [旧A·217](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L217) |
| DS-007 | 悬停唤起和侧边标签投放 | 未迁移 | 无本插件入口 | 折叠状态拖入后核对接收与展开 | [旧A·282](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L282) [旧A·301](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L301) |
| DS-008 | 标签移动、边缘停靠与跨屏 | 未迁移 | 无本插件入口 | 拖动后核对停靠位置及缩放变化 | [旧A·309](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L309) [旧A·322](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L322) |
| DS-009 | 快捷键与自动折叠配置 | 未迁移 | 无本插件入口 | 修改后重开并验证按键冲突提示 | [旧A·335](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L335) [旧A·574](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L574) |
| DS-010 | 容量统计、列表与过滤检索 | 未迁移 | 无本插件入口 | 混合项目检索后核对统计口径 | [旧W·259](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx#L259) [旧W·380](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx#L380) |
| DS-011 | 打开项目与单条移除 | 未迁移 | 无本插件入口 | 双击打开后移除引用，原文件保留 | [旧A·636](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L636) [旧W·431](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx#L431) |
| DS-012 | 复制路径清单 | 未迁移 | 无本插件入口 | 多项复制后逐行核对路径 | [旧A·248](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L248) [旧W·163](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx#L163) |
| DS-013 | 打包 ZIP 与保存 | 未迁移 | 无本插件入口 | 解压核对数量、内容和同名项 | [旧A·225](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L225) [旧W·141](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx#L141) |
| DS-014 | 二次确认清空 | 未迁移 | 无本插件入口 | 取消时保留暂存，确认后两处列表同步 | [旧A·275](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx#L275) [旧W·502](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx#L502) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/drop-shelf/src/components/ShelfDrawerView.tsx](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfDrawerView.tsx) |
| 旧W | [plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx](D:/wjh/project/doujiao/plugins/drop-shelf/src/components/ShelfWorkbenchView.tsx) |
