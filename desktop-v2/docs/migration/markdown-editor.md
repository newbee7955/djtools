# Markdown 编辑器 · MD

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [markdown-editor 1.5.4](D:/wjh/project/doujiao/plugins/markdown-editor/manifest.json)。随宿主内置 1.5.4。声明的能力包括 `workspace`、`knowledge.base.ingest`。

2.0 对应 [markdown-editor 2.4.0](../../plugins/markdown-editor/app.json)。窗口、安装和升级的验证范围见 [Preview 9 验收记录](../../tests/reports/S9.md)。

对照 1.x 编辑器 1.5.4。编辑模式、文件保存、Git 与知识库联动分别判断。文件目录操作另见[文件工作区](file-workspace.md)。

**共 42 项**　有对应实现 11　部分对应 19　缺少功能 11　待核实 1

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 文件、切换与保存

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| MD-001 | 新建 Markdown 笔记 | 有对应实现 | 可在本机创建空文档 | 连续新建两篇，检查名称与路径 | [旧A·1136](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1136) [新X·208](../../plugins/markdown-editor/ui/mod.rs#L208) |
| MD-002 | 多工作区切换 | 部分对应 | 通过文件工作区选文档，未见编辑器内原有多作用域切换 | 切换后核对文档、工作区和已修改内容 | [旧A·347](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L347) [新X·220](../../plugins/markdown-editor/ui/mod.rs#L220) |
| MD-003 | 子目录创建、进入、返回和删除 | 部分对应 | 目录操作移到文件工作区，删除走回收站 | 多层目录下新建并恢复 | [旧A·375](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L375) [旧A·395](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L395) [新Y·214](../../plugins/file-workspace/ui/surface.rs#L214) |
| MD-004 | 编辑标题即联动磁盘改名 | 部分对应 | 工作区可改名，编辑器标题当前只展示 | 重命名后检查历史、草稿和打开路径 | [旧A·1096](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1096) [新Y·215](../../plugins/file-workspace/ui/surface.rs#L215) |
| MD-005 | 在文档列表删除 | 部分对应 | 文件工作区可移到回收站 | 确认与取消各一次，已编辑状态不得丢失 | [旧A·1172](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1172) [新Y·402](../../plugins/file-workspace/ui/surface.rs#L402) |
| MD-006 | 外部打开与导入本地文件 | 部分对应 | 经工作区挂载目录或导入副本 | 同名文件不覆盖，核对是否关联外部原件 | [旧A·684](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L684) [旧A·1219](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1219) [新Y·356](../../plugins/file-workspace/ui/surface.rs#L356) |
| MD-007 | 选择默认保存目录与恢复默认 | 部分对应 | 本机路径、外部授权及设置分开处理 | 重开后检查实际新文件位置 | [旧A·602](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L602) [旧A·638](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L638) [新Y·342](../../plugins/file-workspace/ui/surface.rs#L342) |
| MD-008 | 从编辑器调出系统资源管理器打开当前目录 | 部分对应 | 可经全局目录设置操作，未见原编辑器内快捷入口 | 定位当前子目录，不弹选择器 | [旧A·626](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L626) [新Y·341](../../plugins/file-workspace/ui/surface.rs#L341) [新ST·224](../../plugins/settings/ui/prefs.rs#L224) |
| MD-009 | 另存为 | 部分对应 | 保存副本后仍编辑原文档 | 另存后继续保存，核对两个文件 | [旧A·659](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L659) [新B·12](../../plugins/markdown-editor/service/ops.rs#L12) |
| MD-010 | 导出当前 Markdown | 部分对应 | 可另存正文及导出 HTML，缺少原独立导出入口 | 比对中文、换行和扩展名 | [旧A·1201](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1201) [新X·261](../../plugins/markdown-editor/ui/mod.rs#L261) |
| MD-011 | 一键复制完整 Markdown | 缺少功能 | 未见原整篇复制按钮 | 有选区时仍能一键复制全文 | [旧A·1243](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1243) [新X·264](../../plugins/markdown-editor/ui/mod.rs#L264) |
| MD-012 | 本机草稿与重启恢复 | 有对应实现 | 保存恢复草稿，重开提示选择 | 强制离开后恢复，未确认前原文不变 | [旧A·517](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L517) [新X·51](../../plugins/markdown-editor/ui/mod.rs#L51) |
| MD-013 | 停输后自动写回原文件 | 部分对应 | 默认只写恢复草稿，原文件需手工保存 | 停输后从外部读文件，再执行保存 | [旧A·528](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L528) [旧A·548](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L548) [新R·44](../../README.md#L44) |
| MD-014 | 快捷键保存及已保存状态 | 有对应实现 | 可保存并区分只读、已修改与已保存 | 保存一次只写一次新增文本 | [旧A·567](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L567) [新X·80](../../plugins/markdown-editor/ui/mod.rs#L80) [新Q·44](../../tests/reports/S9.md#L44) |
| MD-015 | 检测外部修改、重载或忽略 | 部分对应 | 保存冲突保护与另存副本，未确认聚焦即重载的同等流程 | 外部改写后返回，确认不会静默覆盖 | [旧A·411](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L411) [旧A·434](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L434) [新R·44](../../README.md#L44) |

## 编辑和预览

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| MD-016 | Typora 风格光标所在行即时渲染 | 缺少功能 | 目前为源码、双栏、纯预览三种模式 | 移开光标后检查当前行富文本和选区 | [旧A·1738](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1738) [新X·242](../../plugins/markdown-editor/ui/mod.rs#L242) |
| MD-017 | 双栏源码和实时预览 | 有对应实现 | 原生分栏显示 | 编辑后核对两栏内容 | [旧A·1747](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1747) [新X·243](../../plugins/markdown-editor/ui/mod.rs#L243) |
| MD-018 | 隐藏编辑区的独立阅读预览 | 有对应实现 | 可切换预览 | 切回后光标与滚动位置仍需体验 | [旧A·1756](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1756) [新X·244](../../plugins/markdown-editor/ui/mod.rs#L244) |
| MD-019 | 复杂数学公式、Mermaid 与表内 HTML | 部分对应 | 有公式、图表插入，复杂内容可能显示为源码 | 逐类对照块、行内公式和图表 | [旧A·142](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L142) [旧A·761](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L761) [新R·45](../../README.md#L45) |
| MD-020 | 代码语法着色、脚注和富文本细节 | 部分对应 | 支持脚注和简化代码着色，着色要求指定语言、代码不超过 64 KiB 且有匹配数量限制 | 带语言和无语言的代码、长代码及多次引用同一脚注 | [旧A·158](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L158) [旧A·162](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L162) [旧A·757](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L757) [新X·490](../../plugins/markdown-editor/ui/mod.rs#L490) [新REND·194](../../crates/markdown/src/native.rs#L194) [新MODEL·105](../../crates/markdown/src/model.rs#L105) [新MODEL·113](../../crates/markdown/src/model.rs#L113) [新MODEL·262](../../crates/markdown/src/model.rs#L262) [新MODEL·360](../../crates/markdown/src/model.rs#L360) |
| MD-021 | 编辑和预览随宿主主题切换 | 部分对应 | 原生主题在重新打开插件时生效 | 切换主题后比较正在打开与重开页面 | [旧A·855](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L855) [新R·43](../../README.md#L43) |
| MD-022 | 各级标题、加粗、斜体和删除线 | 部分对应 | 有 H1 至 H3 和行内标记，层级入口有差异 | 分别检查 H1 至 H6 与跨行选区 | [旧A·778](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L778) [新X·169](../../plugins/markdown-editor/ui/mod.rs#L169) |
| MD-023 | 列表、有序、待办、引用与分隔线 | 有对应实现 | 写作工具栏提供主要标记 | 混合中英文列表对照生成源码 | [旧A·784](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L784) [新X·176](../../plugins/markdown-editor/ui/mod.rs#L176) |
| MD-024 | 列表缩进与反缩进按钮 | 缺少功能 | 未见独立按钮 | 检查多行嵌套与撤销 | [旧A·788](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L788) [新X·176](../../plugins/markdown-editor/ui/mod.rs#L176) |
| MD-025 | 链接、行内代码和代码块 | 有对应实现 | 原生插入 Markdown 标记 | 跨行代码和已有链接分别处理 | [旧A·793](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L793) [新X·179](../../plugins/markdown-editor/ui/mod.rs#L179) |
| MD-026 | 当前块前后插入、全屏编辑 | 缺少功能 | 未见对应操作，弹出窗口用途不同 | 切换全屏后保持原选区 | [旧A·795](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L795) [新X·155](../../plugins/markdown-editor/ui/mod.rs#L155) |
| MD-027 | 撤销与重做 | 待核实 | 底层编辑控件的历史边界尚未复验 | 打字、格式化及替换后逐次回退 | [旧A·799](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L799) [新X·119](../../plugins/markdown-editor/ui/mod.rs#L119) |
| MD-028 | 插入表格模板 | 有对应实现 | 表格工具栏提供插入 | 核对光标位置和表头行 | [旧A·1012](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1012) [新X·159](../../plugins/markdown-editor/ui/mod.rs#L159) |
| MD-029 | 表格右键增删行列 | 部分对应 | 有六个行列命令，未复现原表格右键菜单 | 两张表中只修改选定的一张 | [旧A·918](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L918) [旧A·1018](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1018) [新X·160](../../plugins/markdown-editor/ui/mod.rs#L160) |
| MD-030 | 字数等编辑状态提示 | 部分对应 | 显示字符、行数及阅读时间，计数口径有差异 | 中文、空行和 emoji 核对 | [旧A·1867](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1867) [新X·318](../../plugins/markdown-editor/ui/mod.rs#L318) |

## 历史版本与收录

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| MD-031 | 版本快照时间线 | 部分对应 | 保存修改保留上一版本，生成时机不同 | 两次保存后检查可用版本 | [旧V·74](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx#L74) [新X·416](../../plugins/markdown-editor/ui/mod.rs#L416) |
| MD-032 | 手动创建并命名里程碑 | 缺少功能 | 未见命名快照入口 | 创建后重开仍可定位 | [旧V·174](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx#L174) [新X·416](../../plugins/markdown-editor/ui/mod.rs#L416) |
| MD-033 | 删除指定快照 | 缺少功能 | 仅见比较、恢复等操作 | 只删除所选版本 | [旧V·233](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx#L233) [新X·416](../../plugins/markdown-editor/ui/mod.rs#L416) |
| MD-034 | 历史版本差异比较 | 有对应实现 | 可选择本地快照比较 | 检查中文、换行和空文件 | [旧V·515](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx#L515) [新X·432](../../plugins/markdown-editor/ui/mod.rs#L432) |
| MD-035 | 一键复制历史版本正文 | 缺少功能 | 未见独立复制入口 | 复制不替换当前内容 | [旧V·536](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx#L536) [新X·432](../../plugins/markdown-editor/ui/mod.rs#L432) |
| MD-036 | 确认后恢复历史版本 | 有对应实现 | 恢复前要求先处理未保存修改 | 取消不改内容，恢复后核对磁盘 | [旧V·544](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx#L544) [新X·448](../../plugins/markdown-editor/ui/mod.rs#L448) |
| MD-037 | Git 状态及本地 HEAD 对照 | 部分对应 | 只支持可读取的本地松散对象 | 普通和打包对象仓库分开检查 | [旧V·91](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx#L91) [新X·411](../../plugins/markdown-editor/ui/mod.rs#L411) [新C·41](../../crates/workspace/src/git.rs#L41) |
| MD-038 | 初始化本地 Git 仓库 | 缺少功能 | 当前只读，不执行初始化 | 仅用临时仓库复验 | [旧V·191](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx#L191) [新C·1](../../crates/workspace/src/git.rs#L1) [新C·96](../../crates/workspace/src/git.rs#L96) [新X·411](../../plugins/markdown-editor/ui/mod.rs#L411) |
| MD-039 | 填写说明并提交当前文件 | 缺少功能 | 没有 Git 写入入口 | 其他文件变更不进入本次提交 | [旧V·207](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx#L207) [新C·1](../../crates/workspace/src/git.rs#L1) [新C·96](../../crates/workspace/src/git.rs#L96) [新X·411](../../plugins/markdown-editor/ui/mod.rs#L411) |
| MD-040 | 按文件查看提交列表、取任意版本比较和恢复 | 缺少功能 | 可显示近期分支日志，未见当前文件专属历史、任意选取提交和还原 | 至少三次提交间选择及还原 | [旧V·98](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx#L98) [旧V·147](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx#L147) [新C·106](../../crates/workspace/src/git.rs#L106) [新C·126](../../crates/workspace/src/git.rs#L126) [新C·145](../../crates/workspace/src/git.rs#L145) [新X·411](../../plugins/markdown-editor/ui/mod.rs#L411) |
| MD-041 | 整篇文档收录到知识库 | 有对应实现 | 确认后传递编辑区当前正文进入待审 | 未保存文本进入预览，原文件不变 | [旧A·1304](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1304) [新X·267](../../plugins/markdown-editor/ui/mod.rs#L267) |
| MD-042 | 右键仅收录选中文字 | 缺少功能 | 当前收录按钮发送整篇正文 | 选中一句并核对未包含其他内容 | [旧A·1024](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1024) [旧A·1294](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx#L1294) [新X·272](../../plugins/markdown-editor/ui/mod.rs#L272) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/markdown-editor/src/App.tsx](D:/wjh/project/doujiao/plugins/markdown-editor/src/App.tsx) |
| 旧V | [plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx](D:/wjh/project/doujiao/plugins/markdown-editor/src/components/VersionHistoryDrawer.tsx) |
| 新B | [plugins/markdown-editor/service/ops.rs](../../plugins/markdown-editor/service/ops.rs) |
| 新C | [crates/workspace/src/git.rs](../../crates/workspace/src/git.rs) |
| 新MODEL | [crates/markdown/src/model.rs](../../crates/markdown/src/model.rs) |
| 新Q | [tests/reports/S9.md](../../tests/reports/S9.md) |
| 新R | [README.md](../../README.md) |
| 新REND | [crates/markdown/src/native.rs](../../crates/markdown/src/native.rs) |
| 新ST | [plugins/settings/ui/prefs.rs](../../plugins/settings/ui/prefs.rs) |
| 新X | [plugins/markdown-editor/ui/mod.rs](../../plugins/markdown-editor/ui/mod.rs) |
| 新Y | [plugins/file-workspace/ui/surface.rs](../../plugins/file-workspace/ui/surface.rs) |
