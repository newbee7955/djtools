# 视频下载器 · DL

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [video-downloader 1.0.1](D:/wjh/project/doujiao/plugins/downloader/manifest.json)。随宿主内置 1.0.1。声明的能力包括 `network.request`、`download.enqueue`、`media.merge`、`browser.login`。

2.0 未找到对应的独立插件。核对依据为 [发行目标](../../build.ps1) 和 [随包清单](README.md#发行范围)。表内“未迁移”指从该插件入口无法完成此流程。

目录名 downloader 对应清单 ID video-downloader。相同链接在视频分析器中属于不同操作。

**共 13 项**　未迁移 13

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 功能明细

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| DL-001 | 平台切换与下载任务进度面板 | 未迁移 | 无本插件入口 | 切换页面后仍能看到正确任务进度及失败信息 | [旧A·21](D:/wjh/project/doujiao/plugins/downloader/src/App.tsx#L21) [旧P·25](D:/wjh/project/doujiao/plugins/downloader/src/shared/DownloadProgressPanel.tsx#L25) |
| DL-002 | 抖音授权与状态检查 | 未迁移 | 无本插件入口 | 验证登录、失效及取消后的状态 | [旧D·45](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L45) [旧D·62](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L62) |
| DL-003 | 抖音单作品、合集和专题解析 | 未迁移 | 无本插件入口 | 使用获授权的样例，核对标题、作者、时长与分辨率 | [旧D·82](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L82) [旧D·337](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L337) |
| DL-004 | 解析作品逐项选择与全选 | 未迁移 | 无本插件入口 | 反选后任务仅含勾选作品 | [旧D·106](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L106) [旧D·113](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L113) |
| DL-005 | 每项清晰度选择与加入下载 | 未迁移 | 无本插件入口 | 确认所选清晰度及任务数量 | [旧D·120](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L120) [旧D·136](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L136) |
| DL-006 | 按创作者查找与结果预览 | 未迁移 | 无本插件入口 | 同名作者可按账号与作品数区分 | [旧D·173](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L173) [旧D·479](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L479) |
| DL-007 | 作者主页分页加载 | 未迁移 | 无本插件入口 | 连续加载核对顺序、去重与末页 | [旧D·200](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L200) [旧D·220](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L220) |
| DL-008 | 主页作品批选、清晰度与下载 | 未迁移 | 无本插件入口 | 混合清晰度选择后核对输出 | [旧D·128](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L128) [旧D·237](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx#L237) |
| DL-009 | B 站视频地址解析与回车触发 | 未迁移 | 无本插件入口 | 正常及失效地址分别给出选集和错误 | [旧B·35](D:/wjh/project/doujiao/plugins/downloader/src/platforms/bilibili/BilibiliTab.tsx#L35) [旧B·177](D:/wjh/project/doujiao/plugins/downloader/src/platforms/bilibili/BilibiliTab.tsx#L177) |
| DL-010 | 多 P 选集、全选与取消 | 未迁移 | 无本插件入口 | 任务仅含指定分集 | [旧B·77](D:/wjh/project/doujiao/plugins/downloader/src/platforms/bilibili/BilibiliTab.tsx#L77) [旧B·259](D:/wjh/project/doujiao/plugins/downloader/src/platforms/bilibili/BilibiliTab.tsx#L259) |
| DL-011 | 分辨率选择与批量下载 | 未迁移 | 无本插件入口 | 检查实际可用档位与输出顺序 | [旧B·89](D:/wjh/project/doujiao/plugins/downloader/src/platforms/bilibili/BilibiliTab.tsx#L89) [旧B·241](D:/wjh/project/doujiao/plugins/downloader/src/platforms/bilibili/BilibiliTab.tsx#L241) |
| DL-012 | FFmpeg 可用时混流及不可用时单流降级 | 未迁移 | 无本插件入口 | 分别检查带音轨文件和降级提示 | [旧B·22](D:/wjh/project/doujiao/plugins/downloader/src/platforms/bilibili/BilibiliTab.tsx#L22) [旧B·162](D:/wjh/project/doujiao/plugins/downloader/src/platforms/bilibili/BilibiliTab.tsx#L162) |
| DL-013 | 进度百分比、状态与失败原因 | 未迁移 | 无本插件入口 | 并发任务的错误与进度互不串用 | [旧P·31](D:/wjh/project/doujiao/plugins/downloader/src/shared/DownloadProgressPanel.tsx#L31) [旧P·64](D:/wjh/project/doujiao/plugins/downloader/src/shared/DownloadProgressPanel.tsx#L64) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/downloader/src/App.tsx](D:/wjh/project/doujiao/plugins/downloader/src/App.tsx) |
| 旧B | [plugins/downloader/src/platforms/bilibili/BilibiliTab.tsx](D:/wjh/project/doujiao/plugins/downloader/src/platforms/bilibili/BilibiliTab.tsx) |
| 旧D | [plugins/downloader/src/platforms/douyin/DouyinTab.tsx](D:/wjh/project/doujiao/plugins/downloader/src/platforms/douyin/DouyinTab.tsx) |
| 旧P | [plugins/downloader/src/shared/DownloadProgressPanel.tsx](D:/wjh/project/doujiao/plugins/downloader/src/shared/DownloadProgressPanel.tsx) |
