# 时光相册 · AL

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.8.2 → 2.0 Preview 9

1.x 源码取自 [time-album 1.8.2](D:/wjh/project/doujiao/plugins/time-album/manifest.json)。2.0 已完成独立原生迁移，对应 [time-album 2.4.0](../../plugins/time-album/app.json)，由纯 Rust 离线核心库 [dj-time-album](../../crates/time-album/src/lib.rs)、模型管理库 [dj-album-models](../../crates/album-models/src/lib.rs)、[服务控制器](../../plugins/time-album/service/mod.rs) 与 [原生 GPUI 界面](../../plugins/time-album/ui/mod.rs) 组成。

**共 47 项**　有对应实现 42　部分对应 5　未迁移 0

## 来源、索引与时间轴

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| AL-001 | 选择、定位及切换本地目录 | 有对应实现 | `AddLocalSource` / `SelectSource` 支持本机、挂载盘及中文路径 | 空目录、挂载路径、中文路径分别核对 | [旧A·1137](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1137) [新UI·52](../../plugins/time-album/ui/timeline.rs#L52) |
| AL-002 | 新增、编辑、删除对象存储来源 | 有对应实现 | S3/OSS/COS/MinIO/R2/Custom 配置使用 DPAPI 加密存储于 `album-s3-profiles.dat`，按来源隔离 | 重开后配置与密钥按来源隔离 | [旧R·109](D:/wjh/project/doujiao/plugins/time-album/src/components/StorageSourceModal.tsx#L109) [新SM·46](../../plugins/time-album/ui/source_modal.rs#L46) |
| AL-003 | 连接测试、获取存储桶和错误提示 | 有对应实现 | `TestS3Connection` 支持桶级 `max-keys=1` 测试，`ListAllMyBuckets` 返回 403 时给出明确手填桶名提示 | 无列桶权限时仍有明确处理方式 | [旧R·158](D:/wjh/project/doujiao/plugins/time-album/src/components/StorageSourceModal.tsx#L158) [新S3·210](../../crates/time-album/src/s3.rs#L210) |
| AL-004 | 云相册连接、桶选择与切换 | 有对应实现 | `ConnectS3Source` 与数据库 `source_id` 严格隔离照片、人物与备份 | 切换后照片与人物不得串源 | [旧R·204](D:/wjh/project/doujiao/plugins/time-album/src/components/StorageSourceModal.tsx#L204) [新DB·33](../../crates/time-album/src/db.rs#L33) |
| AL-005 | 切换源时中止旧源后台任务 | 有对应实现 | `source_gen` 世代校验 + `cancel_job` 在切换来源时立即终止旧缩略图与后台扫描 | 旧结果返回时不覆盖新源 | [旧A·1099](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1099) [新AC·561](../../plugins/time-album/service/actions.rs#L561) |
| AL-006 | 云端元信息、照片加载和重新扫描 | 有对应实现 | `ListObjectsV2` 分页扫描、Range `0-131071` 拉取 EXIF、`prune_missing_keys` 清理已删除对象 | 核对更新、删除与新增对象 | [旧A·272](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L272) [新AC·700](../../plugins/time-album/service/actions.rs#L700) |
| AL-007 | 本地缩略图队列与增量更新 | 有对应实现 | `RequestThumbs` 按当前页批量异步生成并缓存 JPEG 缩略图，坏图跳过不阻塞队列 | 快速切换页面后缩略图先显示 | [旧A·537](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L537) [新TH·66](../../plugins/time-album/service/thumb.rs#L66) |
| AL-008 | 读取缓存、后台检查与失联重试 | 有对应实现 | 原目录脱机时保留 SQLite 元信息与 `thumbs/` 缓存并标示离线缓存，恢复后可重扫 | 断开来源仍可看缓存，恢复后可重扫 | [旧A·1605](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1605) [新DB·172](../../crates/time-album/src/db.rs#L172) |
| AL-009 | 按拍摄时间分组浏览与网格切换 | 有对应实现 | `group_timeline` 按日聚合时间轴，支持紧凑/标准/大图三种密度切换 | 跨月、跨年与无 EXIF 照片可定位 | [旧T·83](D:/wjh/project/doujiao/plugins/time-album/src/components/TimelineGallery.tsx#L83) [新TL·120](../../plugins/time-album/ui/timeline.rs#L120) |
| AL-010 | 往年今日横幅与时间轴定位 | 有对应实现 | `on_this_day` 查询同月同日历史年份照片并直接点开查看 | 有历史照片时可从横幅直达图片 | [旧B·21](D:/wjh/project/doujiao/plugins/time-album/src/components/OnThisDayBanner.tsx#L21) [新TL·95](../../plugins/time-album/ui/timeline.rs#L95) |
| AL-011 | 照片、人物、标签和时间段组合检索 | 有对应实现 | `query_photos` 支持关键词、人物交集、地点、颜色、标签与日期组合筛选及重置 | 多条件叠加及一键恢复全部 | [旧A·1291](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1291) [新QR·16](../../crates/time-album/src/query.rs#L16) |
| AL-012 | 自定义日期、今年、去年与清除 | 有对应实现 | `DatePreset::{All, ThisYear, LastYear, Custom}` 覆盖起止日期边界 | 覆盖起止日期与跨年边界 | [旧A·1447](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1447) [新TL·132](../../plugins/time-album/ui/timeline.rs#L132) |
| AL-013 | 端侧智能识别开关、颜色和智能筛选 | 有对应实现 | 主色调 10 色筛选 + 仅看截图 + `ToggleAiConsent` 开关约束 | 按颜色与截图筛选及重置 | [旧A·1343](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1343) [新TL·150](../../plugins/time-album/ui/timeline.rs#L150) |
| AL-014 | 批量识别、后台状态与结果更新 | 有对应实现 | 需先同意授权，支持批量视觉标签更新与后台索引进度条及 Pause/Cancel | 未开通时不处理，开启后更新标签 | [旧A·708](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L708) [新JB·135](../../plugins/time-album/service/jobs.rs#L135) |

## 浏览、编辑与放映

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| AL-015 | 原图查看、前后切换及键盘操作 | 有对应实现 | 全屏查看器支持上下张切换、异步原图加载与 `Esc` 退出 | 首尾、退回与原图分辨率加载 | [旧V·104](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L104) [新VW·42](../../plugins/time-album/ui/viewer.rs#L42) |
| AL-016 | 滚轮缩放、拖移、旋转和复位 | 部分对应 | 支持按钮缩放 50%–200% 与复位，按 EXIF Orientation 1–8 自动摆正；暂缺自由拖拽和临时角度旋转 | 放大、复位及不同 Orientation 照片 | [旧V·128](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L128) [新EX·23](../../crates/time-album/src/exif.rs#L23) |
| AL-017 | 拍摄时间、文件详情与 EXIF | 有对应实现 | 纯 Rust TIFF/EXIF 解析相机机型、光圈、快门、ISO、焦距、尺寸及地点 | 相机参数完整与缺失字段展示 | [旧V·437](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L437) [新EX·90](../../crates/time-album/src/exif.rs#L90) |
| AL-018 | 关联、移除或新建人物 | 有对应实现 | 查看器侧栏直接关联或取消人物关联，与人物页双向同步 | 人物页与图片详情双向一致 | [旧V·239](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L239) [新VW·48](../../plugins/time-album/ui/viewer.rs#L48) |
| AL-019 | 自定义标签增删与智能标签查看 | 有对应实现 | `AddCustomTag` / `RemoveCustomTag` 与智能标签展示持久化到 SQLite | 重开保留，搜索可命中 | [旧V·254](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L254) [新VW·128](../../plugins/time-album/ui/viewer.rs#L128) |
| AL-020 | 从当前相册或某张照片开始放映 | 部分对应 | 查看器内置顺序前后切换与状态标记；暂未拆出独立定时自动全屏轮播弹框 | 连续翻页浏览与 `Esc` 退出 | [旧S·110](D:/wjh/project/doujiao/plugins/time-album/src/components/SlideshowModal.tsx#L110) [新VW·76](../../plugins/time-album/ui/viewer.rs#L76) |
| AL-021 | 复制图片、文件名与完整路径 | 有对应实现 | `CopyFilePath` 复制完整本地路径或对象存储 Key 到系统剪贴板 | 分别检查本地来源与 S3 来源 | [旧C·95](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoContextMenu.tsx#L95) [新AC·245](../../plugins/time-album/service/actions.rs#L245) |
| AL-022 | 资源管理器定位与重命名 | 有对应实现 | `RevealInExplorer` 定位文件，`RenamePhoto` 检查重名冲突并保护路径边界（S3 只读禁止重命名） | 冲突提示与安全校验 | [旧C·100](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoContextMenu.tsx#L100) [新AC·260](../../plugins/time-album/service/actions.rs#L260) |
| AL-023 | 删除照片和索引刷新 | 有对应实现 | `TrashPhotos` 移入回收站、`RestorePhotos` 恢复、`PurgePhotos` 仅清理本地索引（不删源磁盘） | 取消与恢复前后列表一致 | [旧C·109](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoContextMenu.tsx#L109) [新AC·285](../../plugins/time-album/service/actions.rs#L285) |

## 人物

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| AL-024 | 离线人脸模型准备及状态提示 | 有对应实现 | 接入 `dj-album-models`（SCRFD `det_500m.onnx` + ArcFace `w600k_mbf.onnx`），缺失时阻断扫描并引导至设置页 | 模型缺失、就绪状态识别 | [旧P·750](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L750) [新PP·18](../../plugins/time-album/ui/people.rs#L18) |
| AL-025 | 空闲扫描、避让与异常图片处理 | 部分对应 | 保留闲时扫描开关、可随时暂停/中止任务与坏图跳过；后台工作线程按协作取消点退让，无系统空闲定时器 | 切换来源及后台暂停中止表现 | [旧P·739](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L739) [新PP·24](../../plugins/time-album/ui/people.rs#L24) |
| AL-026 | 手动全速增量扫描 | 有对应实现 | `ScanFaces { only_missing: false }` 仅处理未扫描照片并实时推送进度 | 仅扫描新增照片并显示进度 | [旧P·82](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L82) [新JB·175](../../plugins/time-album/service/jobs.rs#L175) |
| AL-027 | 补扫旧版未检出面孔 | 有对应实现 | `ScanFaces { only_missing: true }` 仅重扫尚未检出人脸的图像 | 只重读符合条件照片 | [旧P·97](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L97) [新JB·186](../../plugins/time-album/service/jobs.rs#L186) |
| AL-028 | 使用缓存重新分组 | 有对应实现 | `ReclusterCachedFaces` 按阈值 0.30–0.80 重聚未锁定人脸，严格保留手动关联 `is_manual` | 保留手动关联并更新自动分组 | [旧P·110](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L110) [新FC·202](../../crates/time-album/src/face.rs#L202) |
| AL-029 | 清空自动归类再扫描 | 有对应实现 | `ResetAndRescanFaces` 先创建备份快照再清空自动标记重新扫描 | 确认后保留手动标记并重建 | [旧P·123](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L123) [新DB·592](../../crates/time-album/src/db.rs#L592) |
| AL-030 | 旧分组备份查看 | 有对应实现 | `list_cluster_backups` 与 `RestoreClusterBackup` 按来源区分并可恢复快照 | 按来源列出摘要并恢复 | [旧P·765](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L765) [新PP·188](../../plugins/time-album/ui/people.rs#L188) |
| AL-031 | 建立、重命名和删除人物 | 有对应实现 | `CreatePerson`、`RenamePerson`、`DeletePerson` 支持生日与家庭成员标记 | 删除分组后照片仍在图库 | [旧P·178](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L178) [新PP·68](../../plugins/time-album/ui/people.rs#L68) |
| AL-032 | 合并人物与拆出新人物 | 有对应实现 | `MergePeople` 与 `SplitPersonPhotos` 在界面直接操作并迁移手动标记 | 比较前后照片集合与头像 | [旧P·300](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L300) [新PP·115](../../plugins/time-album/ui/people.rs#L115) |
| AL-033 | 批量添加照片和移除关联 | 有对应实现 | 时间线选中多张照片后批量加入人物或从查看器移除单张关联 | 批量加入与移除后保留原图 | [旧P·206](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L206) [新PP·159](../../plugins/time-album/ui/people.rs#L159) |
| AL-034 | 设置封面与人物画卷 | 有对应实现 | `SetPersonCover` 持久化 `cover_photo_id` 并展示人物专属照片画廊 | 重开保留封面与关联列表 | [旧P·202](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L202) [新PP·156](../../plugins/time-album/ui/people.rs#L156) |

## 智能搜索、整理和回忆

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| AL-035 | 本地图像索引进度、暂停、续建及失败 | 有对应实现 | `RunVisualIndex` 支持后台暂停/续建/中止与实时计数 | 新增图片后可断点续建 | [旧D·150](D:/wjh/project/doujiao/plugins/time-album/src/components/Discover.tsx#L150) [新DS·25](../../plugins/time-album/ui/discover.rs#L25) |
| AL-036 | 自然语言、人物、年份和画面组合搜图 | 有对应实现 | `VisualSearchText` 支持文本描述/标签/OCR + 多人物 + 年份联合查询，另支持确认后调用全局视觉 AI | 过滤条件组合检索结果 | [旧D·187](D:/wjh/project/doujiao/plugins/time-album/src/components/Discover.tsx#L187) [新DS·53](../../plugins/time-album/ui/discover.rs#L53) |
| AL-037 | 拖入参考图、以图搜图和查找相似照片 | 有对应实现 | `VisualSearchImage`（选参考图）与 `FindSimilarToPhoto`（查看器查找相似）基于 12 维颜色余弦相似度 | 两种入口均可返回相似照片 | [旧D·192](D:/wjh/project/doujiao/plugins/time-album/src/components/Discover.tsx#L192) [新FP·170](../../crates/time-album/src/fingerprint.rs#L170) |
| AL-038 | 重复照片分组及优选建议 | 有对应实现 | dHash 汉明距离 ≤ 6 与 3 秒连拍聚类，综合清晰度（Laplacian）+ 分辨率给出优选标记，仅人工移入回收站 | 不自动删除，手动移出非最佳 | [旧O·160](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L160) [新OR·14](../../plugins/time-album/ui/organize.rs#L14) |
| AL-039 | 场景归类 | 部分对应 | 离线按颜色/构图/EXIF 自动归入场景桶；若已配置视觉模型与 `ai_consent_enabled`，可确认后对单张照片做 AI 解读标签 | 不同场景筛选结果一致 | [旧O·10](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L10) [新OR·50](../../plugins/time-album/ui/organize.rs#L50) |
| AL-040 | 选择多个人物查合照 | 有对应实现 | `QueryGroupPhotos` 对所选多人计算照片 ID 交集 | 只显示同时出现所有人物的照片 | [旧O·118](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L118) [新OR·69](../../plugins/time-album/ui/organize.rs#L69) |
| AL-041 | 中英文照片文字识别与检索 | 有对应实现 | 复用 Windows WinRT OCR 对相册内照片后台识别、暂停与 `SearchPhotoOcr` 原文检索 | 识别截图文字后检索命中 | [旧O·140](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L140) [新OR·100](../../plugins/time-album/ui/organize.rs#L100) |
| AL-042 | 旧照片位置信息补读及暂停 | 有对应实现 | `BackfillMissingGps` 使用 S3 Range 或本地文件头补读 GPS 坐标并离线匹配 `places.json` | 补读前后有坐标照片数量增加 | [旧M·40](D:/wjh/project/doujiao/plugins/time-album/src/components/Memories.tsx#L40) [新MM·46](../../plugins/time-album/ui/memories.rs#L46) |
| AL-043 | 照片地图、定位、选择及地图加载异常 | 部分对应 | 内置 27,424 条 `places.json` 离线地点分组与坐标列表，OSM 瓦片默认关闭并可显式开启缓存；无独立 WebGL 瓦片地图画布 | 按地点筛选与纯离线模式检查 | [旧G·81](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoMap.tsx#L81) [新MM·14](../../plugins/time-album/ui/memories.rs#L14) |
| AL-044 | 旅行分组浏览 | 有对应实现 | `group_trips` 按 48 小时 / 120 公里阈值自动聚合旅行卡片并一键筛选时间线 | 从旅行卡片跳转对应照片 | [旧M·52](D:/wjh/project/doujiao/plugins/time-album/src/components/Memories.tsx#L52) [新MM·55](../../plugins/time-album/ui/memories.rs#L55) |
| AL-045 | 家庭成员与成长时间轴 | 有对应实现 | 标记家庭成员并填写生日后，按拍摄年龄（0 岁、1 岁…）聚合成长轨迹 | 设定生日后查看年龄分段记录 | [旧M·61](D:/wjh/project/doujiao/plugins/time-album/src/components/Memories.tsx#L61) [新MM·79](../../plugins/time-album/ui/memories.rs#L79) |
| AL-046 | 本地视频选取、抽帧索引、暂停续建 | 有对应实现 | `AddLocalVideo` + FFmpeg 按 0.5 fps 抽帧并融合色彩与 OCR 建立关键帧索引，支持暂停与续建 | 重选视频抽帧及断点中止 | [旧Q·66](D:/wjh/project/doujiao/plugins/time-album/src/components/VideoSearch.tsx#L66) [新VS·18](../../plugins/time-album/ui/video_search.rs#L18) |
| AL-047 | 视频画面搜索、按时间定位与播放 | 有对应实现 | `SearchVideos` 按描述/OCR 定位时间戳，点选命中帧后调用窗口内 FFmpeg MJPEG + WinMM waveOut 播放器播放/暂停/跳转 | 搜索命中时间点并在窗内定位播放 | [旧Q·121](D:/wjh/project/doujiao/plugins/time-album/src/components/VideoSearch.tsx#L121) [新VS·58](../../plugins/time-album/ui/video_search.rs#L58) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/time-album/src/App.tsx](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx) |
| 旧B | [plugins/time-album/src/components/OnThisDayBanner.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/OnThisDayBanner.tsx) |
| 旧C | [plugins/time-album/src/components/PhotoContextMenu.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoContextMenu.tsx) |
| 旧D | [plugins/time-album/src/components/Discover.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/Discover.tsx) |
| 旧G | [plugins/time-album/src/components/PhotoMap.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoMap.tsx) |
| 旧M | [plugins/time-album/src/components/Memories.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/Memories.tsx) |
| 旧O | [plugins/time-album/src/components/Organize.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx) |
| 旧P | [plugins/time-album/src/components/PeopleView.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx) |
| 旧Q | [plugins/time-album/src/components/VideoSearch.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/VideoSearch.tsx) |
| 旧R | [plugins/time-album/src/components/StorageSourceModal.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/StorageSourceModal.tsx) |
| 旧S | [plugins/time-album/src/components/SlideshowModal.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/SlideshowModal.tsx) |
| 旧T | [plugins/time-album/src/components/TimelineGallery.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/TimelineGallery.tsx) |
| 旧V | [plugins/time-album/src/components/PhotoViewerModal.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx) |
| 新AC | [plugins/time-album/service/actions.rs](../../plugins/time-album/service/actions.rs) |
| 新DB | [crates/time-album/src/db.rs](../../crates/time-album/src/db.rs) |
| 新DS | [plugins/time-album/ui/discover.rs](../../plugins/time-album/ui/discover.rs) |
| 新EX | [crates/time-album/src/exif.rs](../../crates/time-album/src/exif.rs) |
| 新FC | [crates/time-album/src/face.rs](../../crates/time-album/src/face.rs) |
| 新FP | [crates/time-album/src/fingerprint.rs](../../crates/time-album/src/fingerprint.rs) |
| 新JB | [plugins/time-album/service/jobs.rs](../../plugins/time-album/service/jobs.rs) |
| 新MM | [plugins/time-album/ui/memories.rs](../../plugins/time-album/ui/memories.rs) |
| 新OR | [plugins/time-album/ui/organize.rs](../../plugins/time-album/ui/organize.rs) |
| 新PP | [plugins/time-album/ui/people.rs](../../plugins/time-album/ui/people.rs) |
| 新QR | [crates/time-album/src/query.rs](../../crates/time-album/src/query.rs) |
| 新S3 | [crates/time-album/src/s3.rs](../../crates/time-album/src/s3.rs) |
| 新SM | [plugins/time-album/ui/source_modal.rs](../../plugins/time-album/ui/source_modal.rs) |
| 新TH | [plugins/time-album/service/thumb.rs](../../plugins/time-album/service/thumb.rs) |
| 新TL | [plugins/time-album/ui/timeline.rs](../../plugins/time-album/ui/timeline.rs) |
| 新UI | [plugins/time-album/ui/mod.rs](../../plugins/time-album/ui/mod.rs) |
| 新VS | [plugins/time-album/ui/video_search.rs](../../plugins/time-album/ui/video_search.rs) |
| 新VW | [plugins/time-album/ui/viewer.rs](../../plugins/time-album/ui/viewer.rs) |
