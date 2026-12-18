# 轻量图片编辑 · IM

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [image-editor 1.1.0](D:/wjh/project/doujiao/plugins/image-editor/manifest.json)。不在随包内置清单中。声明的能力包括 `workspace`、`clipboard.history`、`screen.capture`。

2.0 未找到对应的独立插件。核对依据为 [发行目标](../../build.ps1) 和 [随包清单](README.md#发行范围)。表内“未迁移”指从该插件入口无法完成此流程。

截图与编辑后的图像输出属于图片编辑器。知识库截图收录只覆盖图像入口。

**共 21 项**　未迁移 21

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 画布和图片来源

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| IM-001 | 打开本地图片与拖放导入 | 未迁移 | 无本插件入口 | 检查覆盖提示、尺寸和无效文件 | [旧A·131](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L131) [旧A·834](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L834) |
| IM-002 | 创建空白 1080p 画布 | 未迁移 | 无本插件入口 | 核对新建大小及再次新建清空范围 | [旧A·145](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L145) |
| IM-003 | 划选截图、全屏直截 | 未迁移 | 无本插件入口 | 分别核对边界，取消截图后保留原图 | [旧A·621](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L621) [旧T·275](D:/wjh/project/doujiao/plugins/image-editor/src/components/Toolbar.tsx#L275) |
| IM-004 | 宿主全局截图与窗口内按键 | 未迁移 | 无本插件入口 | 热键触发一次，失焦后按预期处理 | [旧A·642](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L642) [旧A·721](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L721) |
| IM-005 | 剪贴板粘贴图片 | 未迁移 | 无本插件入口 | 区分普通文本和图像，粘贴后可继续标注 | [旧A·659](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L659) |
| IM-006 | 缩放、原始比例、自适应和平移 | 未迁移 | 无本插件入口 | 缩放后鼠标指向与标注坐标一致 | [旧A·80](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L80) [旧A·772](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L772) |

## 标注与变换

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| IM-007 | 矩形、圆形和填充 | 未迁移 | 无本插件入口 | 分别切换描边和填充，核对导出 | [旧R·67](D:/wjh/project/doujiao/plugins/image-editor/src/lib/canvas-renderer.ts#L67) [旧R·98](D:/wjh/project/doujiao/plugins/image-editor/src/lib/canvas-renderer.ts#L98) |
| IM-008 | 箭头与直线 | 未迁移 | 无本插件入口 | 反方向拖动后核对端点与箭头 | [旧R·19](D:/wjh/project/doujiao/plugins/image-editor/src/lib/canvas-renderer.ts#L19) [旧R·122](D:/wjh/project/doujiao/plugins/image-editor/src/lib/canvas-renderer.ts#L122) |
| IM-009 | 自由画笔与荧光笔 | 未迁移 | 无本插件入口 | 连续笔画及透明叠色正确 | [旧R·139](D:/wjh/project/doujiao/plugins/image-editor/src/lib/canvas-renderer.ts#L139) [旧R·170](D:/wjh/project/doujiao/plugins/image-editor/src/lib/canvas-renderer.ts#L170) |
| IM-010 | 序号标记与重新编号 | 未迁移 | 无本插件入口 | 连续标记、重置后观察下一个编号 | [旧R·195](D:/wjh/project/doujiao/plugins/image-editor/src/lib/canvas-renderer.ts#L195) [旧T·610](D:/wjh/project/doujiao/plugins/image-editor/src/components/Toolbar.tsx#L610) |
| IM-011 | 文字输入与字号 | 未迁移 | 无本插件入口 | 中文、多行与取消输入正确 | [旧R·229](D:/wjh/project/doujiao/plugins/image-editor/src/lib/canvas-renderer.ts#L229) [旧A·421](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L421) |
| IM-012 | 区域马赛克与涂抹打码 | 未迁移 | 无本插件入口 | 不同粒度的结果在导出时保持 | [旧R·274](D:/wjh/project/doujiao/plugins/image-editor/src/lib/canvas-renderer.ts#L274) [旧R·332](D:/wjh/project/doujiao/plugins/image-editor/src/lib/canvas-renderer.ts#L332) |
| IM-013 | 颜色和线宽设置 | 未迁移 | 无本插件入口 | 修改后新标注使用新样式 | [旧T·542](D:/wjh/project/doujiao/plugins/image-editor/src/components/Toolbar.tsx#L542) [旧T·561](D:/wjh/project/doujiao/plugins/image-editor/src/components/Toolbar.tsx#L561) |
| IM-014 | 比例裁剪及确认、取消 | 未迁移 | 无本插件入口 | 拖动控制点，核对画布与标注变换 | [旧C·43](D:/wjh/project/doujiao/plugins/image-editor/src/components/CropOverlay.tsx#L43) [旧T·508](D:/wjh/project/doujiao/plugins/image-editor/src/components/Toolbar.tsx#L508) |
| IM-015 | 顺时针旋转与水平翻转 | 未迁移 | 无本插件入口 | 检查叠加图层跟随变换 | [旧A·475](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L475) [旧A·499](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L499) |
| IM-016 | 撤销、重做与快捷键 | 未迁移 | 无本插件入口 | 连续绘制后按栈回退和重做 | [旧A·179](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L179) [旧A·186](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L186) |
| IM-017 | 清空标注与清空画布 | 未迁移 | 无本插件入口 | 前者保留底图，后者返回空状态 | [旧A·193](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L193) [旧A·201](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L201) |

## 输出

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| IM-018 | 复制合成图片 | 未迁移 | 无本插件入口 | 在测试接收端粘贴，核对图层合并 | [旧A·529](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L529) |
| IM-019 | 工作目录保存与另存文件 | 未迁移 | 无本插件入口 | 检验实际文件编码、透明度和取消路径 | [旧A·564](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L564) [旧A·595](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx#L595) |
| IM-020 | 工作区图库、重开及定位 | 未迁移 | 无本插件入口 | 从图库找回产物并定位文件 | [旧W·21](D:/wjh/project/doujiao/plugins/image-editor/src/components/WorkspaceDrawer.tsx#L21) [旧W·49](D:/wjh/project/doujiao/plugins/image-editor/src/components/WorkspaceDrawer.tsx#L49) |
| IM-021 | 图库单删与批量清空 | 未迁移 | 无本插件入口 | 核对确认及取消后残留文件 | [旧W·62](D:/wjh/project/doujiao/plugins/image-editor/src/components/WorkspaceDrawer.tsx#L62) [旧W·75](D:/wjh/project/doujiao/plugins/image-editor/src/components/WorkspaceDrawer.tsx#L75) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/image-editor/src/App.tsx](D:/wjh/project/doujiao/plugins/image-editor/src/App.tsx) |
| 旧C | [plugins/image-editor/src/components/CropOverlay.tsx](D:/wjh/project/doujiao/plugins/image-editor/src/components/CropOverlay.tsx) |
| 旧R | [plugins/image-editor/src/lib/canvas-renderer.ts](D:/wjh/project/doujiao/plugins/image-editor/src/lib/canvas-renderer.ts) |
| 旧T | [plugins/image-editor/src/components/Toolbar.tsx](D:/wjh/project/doujiao/plugins/image-editor/src/components/Toolbar.tsx) |
| 旧W | [plugins/image-editor/src/components/WorkspaceDrawer.tsx](D:/wjh/project/doujiao/plugins/image-editor/src/components/WorkspaceDrawer.tsx) |
