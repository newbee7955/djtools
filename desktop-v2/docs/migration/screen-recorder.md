# 屏幕录制与 GIF · REC

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [screen-recorder 1.0.0](D:/wjh/project/doujiao/plugins/screen-recorder/manifest.json)。不在随包内置清单中。声明的能力包括 `screen.record`、`workspace`。

2.0 未找到对应的独立插件。核对依据为 [发行目标](../../build.ps1) 和 [随包清单](README.md#发行范围)。表内“未迁移”指从该插件入口无法完成此流程。

独立录制控制、区域选择和录后处理为同一个插件的不同阶段。

**共 16 项**　未迁移 16

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 功能明细

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| REC-001 | 环境探测、录制支持及重新检测 | 未迁移 | 无本插件入口 | 依赖缺失时明确提示，恢复后可重检 | [旧A·56](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L56) [旧H·365](D:/wjh/project/doujiao/apps/host/src/main/services/screen-recording-service.ts#L365) |
| REC-002 | 启动及返回窗口时同步录制状态 | 未迁移 | 无本插件入口 | 切出应用再返回，计时和控制项不重置 | [旧A·73](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L73) [旧A·89](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L89) |
| REC-003 | 区域录制和当前屏幕录制 | 未迁移 | 无本插件入口 | 多屏、不同缩放和取消选区 | [旧A·245](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L245) [旧H·413](D:/wjh/project/doujiao/apps/host/src/main/services/screen-recording-service.ts#L413) |
| REC-004 | MP4 与 GIF 输出模式 | 未迁移 | 无本插件入口 | 切换后音频选项按模式约束 | [旧A·257](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L257) [旧A·273](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L273) |
| REC-005 | 录制系统声音 | 未迁移 | 无本插件入口 | 有声样本对照音轨与时长 | [旧A·284](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L284) [旧O·570](D:/wjh/project/doujiao/apps/host/src/main/services/recording-overlay-manager.ts#L570) |
| REC-006 | 麦克风选择、授权失败与静音 | 未迁移 | 无本插件入口 | 拒绝授权或中途静音时状态同步 | [旧A·294](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L294) [旧O·585](D:/wjh/project/doujiao/apps/host/src/main/services/recording-overlay-manager.ts#L585) |
| REC-007 | 混合音轨和悬浮栏音频控制 | 未迁移 | 无本插件入口 | 回放核对同步及静音片段 | [旧O·598](D:/wjh/project/doujiao/apps/host/src/main/services/recording-overlay-manager.ts#L598) [旧O·631](D:/wjh/project/doujiao/apps/host/src/main/services/recording-overlay-manager.ts#L631) |
| REC-008 | 帧率、时间上限、指针可见性 | 未迁移 | 无本插件入口 | 检查实际帧率、到时结束和光标 | [旧A·302](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L302) [旧A·308](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L308) |
| REC-009 | 输出目录选择 | 未迁移 | 无本插件入口 | 更换后核对新生成文件位置 | [旧A·209](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L209) [旧A·313](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L313) |
| REC-010 | 开始录制与重复启动限制 | 未迁移 | 无本插件入口 | 已有录制时不能重复占用 | [旧A·144](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L144) [旧H·64](D:/wjh/project/doujiao/apps/host/src/main/services/screen-recording-service.ts#L64) |
| REC-011 | 可拖动悬浮控制栏、计时与折叠 | 未迁移 | 无本插件入口 | 移动控制条后停止入口可达 | [旧O·82](D:/wjh/project/doujiao/apps/host/src/main/services/recording-overlay-manager.ts#L82) [旧O·525](D:/wjh/project/doujiao/apps/host/src/main/services/recording-overlay-manager.ts#L525) |
| REC-012 | 透明画板、指针模式、画笔和颜色 | 未迁移 | 无本插件入口 | 核对操作穿透与输出批注 | [旧O·447](D:/wjh/project/doujiao/apps/host/src/main/services/recording-overlay-manager.ts#L447) [旧O·477](D:/wjh/project/doujiao/apps/host/src/main/services/recording-overlay-manager.ts#L477) |
| REC-013 | 批注撤销、清屏和快捷键 | 未迁移 | 无本插件入口 | 只移除批注，录制继续 | [旧O·486](D:/wjh/project/doujiao/apps/host/src/main/services/recording-overlay-manager.ts#L486) [旧O·748](D:/wjh/project/doujiao/apps/host/src/main/services/recording-overlay-manager.ts#L748) |
| REC-014 | 从工作台或悬浮栏停止保存 | 未迁移 | 无本插件入口 | 核对可播放文件与完成提示 | [旧A·173](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L173) [旧H·205](D:/wjh/project/doujiao/apps/host/src/main/services/screen-recording-service.ts#L205) |
| REC-015 | 取消录制及退出清理 | 未迁移 | 无本插件入口 | 临时文件清理，不删除已有输出 | [旧A·196](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L196) [旧H·326](D:/wjh/project/doujiao/apps/host/src/main/services/screen-recording-service.ts#L326) |
| REC-016 | 打开成品及所在目录 | 未迁移 | 无本插件入口 | 仅定位当前任务产生的文件 | [旧A·357](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx#L357) [旧H·388](D:/wjh/project/doujiao/apps/host/src/main/services/screen-recording-service.ts#L388) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/screen-recorder/src/App.tsx](D:/wjh/project/doujiao/plugins/screen-recorder/src/App.tsx) |
| 旧H | [apps/host/src/main/services/screen-recording-service.ts](D:/wjh/project/doujiao/apps/host/src/main/services/screen-recording-service.ts) |
| 旧O | [apps/host/src/main/services/recording-overlay-manager.ts](D:/wjh/project/doujiao/apps/host/src/main/services/recording-overlay-manager.ts) |
