# 时光相册 · AL

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [time-album 1.8.2](D:/wjh/project/doujiao/plugins/time-album/manifest.json)。随宿主内置 1.8.2。声明的能力包括 `workspace`、`object.storage`、`network.request`。

2.0 未找到对应的独立插件。核对依据为 [发行目标](../../build.ps1) 和 [随包清单](README.md#发行范围)。表内“未迁移”指从该插件入口无法完成此流程。

相册包括本地与对象存储来源、图库、人物、地图、回忆、检索和整理。按旧版实际入口分组，未使用用户照片或真实远端。

**共 47 项**　未迁移 47

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 来源、索引与时间轴

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| AL-001 | 选择、定位及切换本地目录 | 未迁移 | 无本插件入口 | 空目录、挂载路径、中文路径分别核对 | [旧A·1137](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1137) [旧A·1157](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1157) |
| AL-002 | 新增、编辑、删除对象存储来源 | 未迁移 | 无本插件入口 | 重开后配置与权限按来源隔离 | [旧R·109](D:/wjh/project/doujiao/plugins/time-album/src/components/StorageSourceModal.tsx#L109) [旧R·144](D:/wjh/project/doujiao/plugins/time-album/src/components/StorageSourceModal.tsx#L144) |
| AL-003 | 连接测试、获取存储桶和错误提示 | 未迁移 | 无本插件入口 | 无列桶权限时仍有明确处理方式 | [旧R·158](D:/wjh/project/doujiao/plugins/time-album/src/components/StorageSourceModal.tsx#L158) [旧R·191](D:/wjh/project/doujiao/plugins/time-album/src/components/StorageSourceModal.tsx#L191) |
| AL-004 | 云相册连接、桶选择与切换 | 未迁移 | 无本插件入口 | 切换后照片与人物不得串源 | [旧R·204](D:/wjh/project/doujiao/plugins/time-album/src/components/StorageSourceModal.tsx#L204) [旧A·1130](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1130) |
| AL-005 | 切换源时中止旧源后台任务 | 未迁移 | 无本插件入口 | 旧结果返回时不覆盖新源 | [旧A·1099](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1099) [旧A·221](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L221) |
| AL-006 | 云端元信息、照片加载和重新扫描 | 未迁移 | 无本插件入口 | 核对更新、删除与新增对象 | [旧A·272](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L272) [旧A·347](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L347) |
| AL-007 | 本地缩略图队列与增量更新 | 未迁移 | 无本插件入口 | 快速滚动后可见项先显示，坏图不阻塞其他项目 | [旧A·537](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L537) [旧A·558](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L558) |
| AL-008 | 读取缓存、后台检查与失联重试 | 未迁移 | 无本插件入口 | 断开来源仍可看到缓存，恢复后可重扫 | [旧A·1605](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1605) [旧A·1620](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1620) |
| AL-009 | 按拍摄时间分组浏览与网格切换 | 未迁移 | 无本插件入口 | 日期跨月、跨年和无拍摄时间的照片均可定位 | [旧N·4](D:/wjh/project/doujiao/plugins/time-album/src/components/AlbumNavigation.tsx#L4) [旧T·83](D:/wjh/project/doujiao/plugins/time-album/src/components/TimelineGallery.tsx#L83) [旧T·89](D:/wjh/project/doujiao/plugins/time-album/src/components/TimelineGallery.tsx#L89) |
| AL-010 | 往年今日横幅与时间轴定位 | 未迁移 | 无本插件入口 | 有历史照片时从横幅进入对应图片 | [旧B·21](D:/wjh/project/doujiao/plugins/time-album/src/components/OnThisDayBanner.tsx#L21) [旧B·44](D:/wjh/project/doujiao/plugins/time-album/src/components/OnThisDayBanner.tsx#L44) [旧A·141](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L141) |
| AL-011 | 照片、人物、标签和时间段组合检索 | 未迁移 | 无本插件入口 | 按多个条件缩小范围后恢复全部 | [旧A·1291](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1291) [旧A·1310](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1310) |
| AL-012 | 自定义日期、今年、去年与清除 | 未迁移 | 无本插件入口 | 覆盖起止日期及跨年边界 | [旧A·1447](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1447) [旧A·1460](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1460) |
| AL-013 | 端侧智能识别开关、颜色和智能筛选 | 未迁移 | 无本插件入口 | 按标签筛选并一键重置 | [旧A·1343](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1343) [旧A·1499](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1499) |
| AL-014 | 批量识别、后台状态与结果更新 | 未迁移 | 无本插件入口 | 未开通时不处理，开启后检查进度与标签 | [旧A·708](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L708) [旧A·753](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L753) |

## 浏览、编辑与放映

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| AL-015 | 原图查看、前后切换及键盘操作 | 未迁移 | 无本插件入口 | 首尾、退回和缩略图定位 | [旧V·104](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L104) [旧V·189](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L189) |
| AL-016 | 滚轮缩放、拖移、旋转和复位 | 未迁移 | 无本插件入口 | 放大后移动，切图时恢复正确视口 | [旧V·128](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L128) [旧V·197](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L197) |
| AL-017 | 拍摄时间、文件详情与 EXIF | 未迁移 | 无本插件入口 | 检查相机、镜头、光圈、快门及缺失值 | [旧V·437](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L437) [旧V·647](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L647) |
| AL-018 | 关联、移除或新建人物 | 未迁移 | 无本插件入口 | 人物页与图片详情双向一致 | [旧V·239](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L239) [旧V·247](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L247) |
| AL-019 | 自定义标签增删与智能标签查看 | 未迁移 | 无本插件入口 | 重开保留，检索能找到变动 | [旧V·254](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L254) [旧V·622](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx#L622) |
| AL-020 | 从当前相册或某张照片开始放映 | 未迁移 | 无本插件入口 | 播放、暂停、前后切换与 Esc 退出 | [旧C·89](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoContextMenu.tsx#L89) [旧S·110](D:/wjh/project/doujiao/plugins/time-album/src/components/SlideshowModal.tsx#L110) |
| AL-021 | 复制图片、文件名与完整路径 | 未迁移 | 无本插件入口 | 按来源核对可用操作及复制内容 | [旧C·95](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoContextMenu.tsx#L95) [旧A·934](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L934) |
| AL-022 | 资源管理器定位与重命名 | 未迁移 | 无本插件入口 | 冲突提示，不误改其他文件 | [旧C·100](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoContextMenu.tsx#L100) [旧C·108](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoContextMenu.tsx#L108) |
| AL-023 | 删除照片和索引刷新 | 未迁移 | 无本插件入口 | 取消操作保留，删除后索引不回显 | [旧C·109](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoContextMenu.tsx#L109) [旧A·998](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L998) |

## 人物

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| AL-024 | 离线人脸模型准备及状态提示 | 未迁移 | 无本插件入口 | 模型缺失、下载失败、就绪状态 | [旧P·750](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L750) [旧A·1238](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx#L1238) |
| AL-025 | 空闲扫描、避让与异常图片处理 | 未迁移 | 无本插件入口 | 前台操作后让出资源，切到其他页可继续 | [旧P·739](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L739) [旧I·88](D:/wjh/project/doujiao/plugins/time-album/src/lib/idle-cluster-service.ts#L88) [旧I·417](D:/wjh/project/doujiao/plugins/time-album/src/lib/idle-cluster-service.ts#L417) |
| AL-026 | 手动全速增量扫描 | 未迁移 | 无本插件入口 | 只处理需要扫描的内容，可观察进度 | [旧P·82](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L82) [旧P·754](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L754) |
| AL-027 | 补扫旧版未检出面孔 | 未迁移 | 无本插件入口 | 仅重读符合条件的照片 | [旧P·97](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L97) [旧P·769](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L769) |
| AL-028 | 使用缓存重新分组 | 未迁移 | 无本插件入口 | 保留手动关联，更新自动分类 | [旧P·110](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L110) [旧P·744](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L744) |
| AL-029 | 清空自动归类再扫描 | 未迁移 | 无本插件入口 | 确认后检查旧标记清理范围 | [旧P·123](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L123) [旧P·746](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L746) |
| AL-030 | 旧分组备份查看 | 未迁移 | 无本插件入口 | 备份按相册区分并可定位原头像 | [旧P·765](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L765) [旧P·783](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L783) |
| AL-031 | 建立、重命名和删除人物 | 未迁移 | 无本插件入口 | 重名和取消删除不破坏其他分组 | [旧P·178](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L178) [旧P·186](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L186) |
| AL-032 | 合并人物与拆出新人物 | 未迁移 | 无本插件入口 | 比较处理前后的照片集合及头像 | [旧P·300](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L300) [旧P·345](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L345) |
| AL-033 | 批量添加照片和移除关联 | 未迁移 | 无本插件入口 | 移除后原照片仍在图库 | [旧P·206](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L206) [旧P·446](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L446) |
| AL-034 | 设置封面与人物画卷 | 未迁移 | 无本插件入口 | 重开后保留头像与照片顺序 | [旧P·202](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L202) [旧P·319](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx#L319) |

## 智能搜索、整理和回忆

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| AL-035 | 本地图像索引进度、暂停、续建及失败 | 未迁移 | 无本插件入口 | 新增缩略图后可继续建立索引 | [旧D·150](D:/wjh/project/doujiao/plugins/time-album/src/components/Discover.tsx#L150) [旧D·157](D:/wjh/project/doujiao/plugins/time-album/src/components/Discover.tsx#L157) |
| AL-036 | 自然语言、人物、年份和画面组合搜图 | 未迁移 | 无本插件入口 | 已知样例核对相似度和过滤条件 | [旧D·187](D:/wjh/project/doujiao/plugins/time-album/src/components/Discover.tsx#L187) [旧D·219](D:/wjh/project/doujiao/plugins/time-album/src/components/Discover.tsx#L219) |
| AL-037 | 拖入参考图、以图搜图和查找相似照片 | 未迁移 | 无本插件入口 | 两种入口结果可返回原图 | [旧D·192](D:/wjh/project/doujiao/plugins/time-album/src/components/Discover.tsx#L192) [旧C·90](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoContextMenu.tsx#L90) |
| AL-038 | 重复照片分组及优选建议 | 未迁移 | 无本插件入口 | 近似图片可人工核对，不自动删除 | [旧O·160](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L160) [旧O·173](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L173) |
| AL-039 | 场景归类 | 未迁移 | 无本插件入口 | 检查不同场景标签及模型缺失提示 | [旧O·10](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L10) [旧O·100](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L100) |
| AL-040 | 选择多个人物查合照 | 未迁移 | 无本插件入口 | 只展示含全部所选人物的照片 | [旧O·118](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L118) [旧O·121](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L121) |
| AL-041 | 中英文照片文字识别与检索 | 未迁移 | 无本插件入口 | 检索票据或截图文字，暂停后恢复 | [旧O·140](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L140) [旧O·148](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx#L148) |
| AL-042 | 旧照片位置信息补读及暂停 | 未迁移 | 无本插件入口 | 核对带位置信息的数量与缺失提示 | [旧M·40](D:/wjh/project/doujiao/plugins/time-album/src/components/Memories.tsx#L40) [旧M·45](D:/wjh/project/doujiao/plugins/time-album/src/components/Memories.tsx#L45) |
| AL-043 | 照片地图、定位、选择及地图加载异常 | 未迁移 | 无本插件入口 | 检查地点分组、清除选择和无坐标状态 | [旧G·81](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoMap.tsx#L81) [旧G·284](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoMap.tsx#L284) |
| AL-044 | 旅行分组浏览 | 未迁移 | 无本插件入口 | 从旅行分组返回对应照片 | [旧M·52](D:/wjh/project/doujiao/plugins/time-album/src/components/Memories.tsx#L52) [旧N·12](D:/wjh/project/doujiao/plugins/time-album/src/components/AlbumNavigation.tsx#L12) |
| AL-045 | 家庭成员与成长时间轴 | 未迁移 | 无本插件入口 | 设置可选生日，核对时间线和本机保存范围 | [旧M·61](D:/wjh/project/doujiao/plugins/time-album/src/components/Memories.tsx#L61) [旧M·82](D:/wjh/project/doujiao/plugins/time-album/src/components/Memories.tsx#L82) |
| AL-046 | 本地视频选取、抽帧索引、暂停续建 | 未迁移 | 无本插件入口 | 重选同一视频能续建且有错误反馈 | [旧Q·66](D:/wjh/project/doujiao/plugins/time-album/src/components/VideoSearch.tsx#L66) [旧Q·117](D:/wjh/project/doujiao/plugins/time-album/src/components/VideoSearch.tsx#L117) |
| AL-047 | 视频画面搜索、按时间定位与播放 | 未迁移 | 无本插件入口 | 搜索结果定位相应片段，源不可用时提示重选 | [旧Q·121](D:/wjh/project/doujiao/plugins/time-album/src/components/VideoSearch.tsx#L121) [旧Q·193](D:/wjh/project/doujiao/plugins/time-album/src/components/VideoSearch.tsx#L193) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/time-album/src/App.tsx](D:/wjh/project/doujiao/plugins/time-album/src/App.tsx) |
| 旧B | [plugins/time-album/src/components/OnThisDayBanner.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/OnThisDayBanner.tsx) |
| 旧C | [plugins/time-album/src/components/PhotoContextMenu.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoContextMenu.tsx) |
| 旧D | [plugins/time-album/src/components/Discover.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/Discover.tsx) |
| 旧G | [plugins/time-album/src/components/PhotoMap.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoMap.tsx) |
| 旧I | [plugins/time-album/src/lib/idle-cluster-service.ts](D:/wjh/project/doujiao/plugins/time-album/src/lib/idle-cluster-service.ts) |
| 旧M | [plugins/time-album/src/components/Memories.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/Memories.tsx) |
| 旧N | [plugins/time-album/src/components/AlbumNavigation.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/AlbumNavigation.tsx) |
| 旧O | [plugins/time-album/src/components/Organize.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/Organize.tsx) |
| 旧P | [plugins/time-album/src/components/PeopleView.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/PeopleView.tsx) |
| 旧Q | [plugins/time-album/src/components/VideoSearch.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/VideoSearch.tsx) |
| 旧R | [plugins/time-album/src/components/StorageSourceModal.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/StorageSourceModal.tsx) |
| 旧S | [plugins/time-album/src/components/SlideshowModal.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/SlideshowModal.tsx) |
| 旧T | [plugins/time-album/src/components/TimelineGallery.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/TimelineGallery.tsx) |
| 旧V | [plugins/time-album/src/components/PhotoViewerModal.tsx](D:/wjh/project/doujiao/plugins/time-album/src/components/PhotoViewerModal.tsx) |
