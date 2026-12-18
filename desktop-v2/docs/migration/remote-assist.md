# 远程协助 · RA

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [remote-assist 1.2.1](D:/wjh/project/doujiao/plugins/remote-assist/manifest.json)。随宿主内置 1.2.1。声明的能力包括 `remote.desktop.view`、`remote.desktop.control`、`remote.file.transfer`、`remote.clipboard.sync`。

2.0 未找到对应的独立插件。核对依据为 [发行目标](../../build.ps1) 和 [随包清单](README.md#发行范围)。表内“未迁移”指从该插件入口无法完成此流程。

以 1.x 桌面端为边界，涵盖账号设备、观看、被控、会话授权、文件与剪贴板。未读取真实设备资料，未拨号或运行远控。

**共 33 项**　未迁移 33

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 身份、设备与授权

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| RA-001 | 独立账号与设备窗口、服务地址提示 | 未迁移 | 无本插件入口 | 重复打开定位原窗口，核对服务地址 | [旧A·103](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L103) [旧R·11](D:/wjh/project/doujiao/apps/host/src/main/container/remote-account-html.ts#L11) |
| RA-002 | 邮箱注册、邀请、验证码与重设密码 | 未迁移 | 无本插件入口 | 使用测试账号分别走过期码及有效码 | [旧R·12](D:/wjh/project/doujiao/apps/host/src/main/container/remote-account-html.ts#L12) [旧R·16](D:/wjh/project/doujiao/apps/host/src/main/container/remote-account-html.ts#L16) |
| RA-003 | 人机验证、登录和退出 | 未迁移 | 无本插件入口 | 退出后账号信息和可用操作随之变化 | [旧R·18](D:/wjh/project/doujiao/apps/host/src/main/container/remote-account-html.ts#L18) [旧R·21](D:/wjh/project/doujiao/apps/host/src/main/container/remote-account-html.ts#L21) |
| RA-004 | 绑定本机、刷新设备与解除绑定 | 未迁移 | 无本插件入口 | 设备列表刷新，已解绑设备不可直连 | [旧R·22](D:/wjh/project/doujiao/apps/host/src/main/container/remote-account-html.ts#L22) [旧H·293](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L293) |
| RA-005 | 设备列表发起会话与权限选择 | 未迁移 | 无本插件入口 | 临时码、查看、控制三种入口按授权处理 | [旧R·23](D:/wjh/project/doujiao/apps/host/src/main/container/remote-account-html.ts#L23) [旧R·24](D:/wjh/project/doujiao/apps/host/src/main/container/remote-account-html.ts#L24) |
| RA-006 | 受信设备授权、权限和显示器范围 | 未迁移 | 无本插件入口 | 只可请求获准的权限和屏幕 | [旧R·25](D:/wjh/project/doujiao/apps/host/src/main/container/remote-account-html.ts#L25) [旧H·270](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L270) |
| RA-007 | 逐设备撤销或暂停全部免确认访问 | 未迁移 | 无本插件入口 | 撤销后新的直连请求不能继续 | [旧H·286](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L286) [旧H·301](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L301) |
| RA-008 | 已授权设备直连与被控端校验 | 未迁移 | 无本插件入口 | 授权有效与失效各一次，核对结果 | [旧H·354](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L354) [旧H·382](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L382) |
| RA-009 | 授权续期、过期和账号状态变化 | 未迁移 | 无本插件入口 | 失效后及时终止对应访问 | [旧H·315](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L315) [旧H·345](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L345) |

## 会话建立和结束

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| RA-010 | 信令服务器地址、令牌清除和在线状态 | 未迁移 | 无本插件入口 | 地址切换后旧身份不混用 | [旧A·454](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L454) [旧H·251](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L251) |
| RA-011 | 本机标识、配对码复制与刷新 | 未迁移 | 无本插件入口 | 旧码不能建立新会话 | [旧A·287](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L287) [旧A·295](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L295) |
| RA-012 | 输入伙伴信息发起请求 | 未迁移 | 无本插件入口 | 核对等待、拒绝及失败原因 | [旧A·307](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L307) [旧H·565](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L565) |
| RA-013 | 被控端单次确认、拒绝与显示器选择 | 未迁移 | 无本插件入口 | 同意前无画面和输入，拒绝后回到空闲 | [旧H·613](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L613) [旧H·618](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L618) |
| RA-014 | 握手、请求、同意超时及清理 | 未迁移 | 无本插件入口 | 异常结束后可再次发起会话 | [旧H·477](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L477) [旧H·512](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L512) |
| RA-015 | 直连和中继可达性、连接诊断 | 未迁移 | 无本插件入口 | 不同受控网络条件下检查连接状态与错误说明 | [旧H·461](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L461) [旧S·847](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L847) |
| RA-016 | 主动断开、对端中断与资源释放 | 未迁移 | 无本插件入口 | 双方恢复待机，旧会话不再响应 | [旧A·331](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L331) [旧H·767](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L767) |

## 画面、控制与交互

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| RA-017 | 帧率偏好保存与会话中同步 | 未迁移 | 无本插件入口 | 重启后恢复默认值，在线切换两端一致 | [旧A·126](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L126) [旧S·1078](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L1078) |
| RA-018 | 画质档位、低延迟与状态指标 | 未迁移 | 无本插件入口 | 切换档位后检查实收分辨率和统计 | [旧S·33](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L33) [旧S·695](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L695) |
| RA-019 | 桌面捕获、指定显示器与捕获失败反馈 | 未迁移 | 无本插件入口 | 多屏授权只返回选定桌面 | [旧S·1151](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L1151) [旧H·704](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L704) |
| RA-020 | 全屏、窗口内降级、F11 与退出 | 未迁移 | 无本插件入口 | 两种全屏下都可退出及断开 | [旧S·412](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L412) [旧S·479](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L479) |
| RA-021 | 全屏悬浮控制与自动隐藏 | 未迁移 | 无本插件入口 | 移到顶部唤出控制栏 | [旧S·448](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L448) [旧S·461](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L461) |
| RA-022 | 鼠标移动、按键与滚轮输入 | 未迁移 | 无本插件入口 | 仅控制模式生效，缩放后坐标正确 | [旧S·1072](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L1072) [旧H·650](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L650) |
| RA-023 | 键盘透传、失焦释放和输入不可用提示 | 未迁移 | 无本插件入口 | 切出窗口或断开后不出现按键残留 | [旧H·692](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L692) [旧H·711](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L711) |
| RA-024 | 被控端本地操作优先 | 未迁移 | 无本插件入口 | 本地操作时远程输入让位并有提示 | [旧A·138](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L138) [旧H·734](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L734) |
| RA-025 | 本地光标、隐藏与形状同步 | 未迁移 | 无本插件入口 | 移动、文本选择和隐藏状态可辨 | [旧S·1465](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L1465) [旧H·725](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts#L725) |
| RA-026 | 仅查看时限制输入、发送文件与聊天 | 未迁移 | 无本插件入口 | 检查界面限制和会话层拒绝 | [旧S·1370](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L1370) [旧T·159](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/transfer/transfer-session.ts#L159) |

## 传输、剪贴板与消息

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| RA-027 | 文件接收策略按会话生效 | 未迁移 | 无本插件入口 | 关闭接收时新文件不能写入 | [旧A·343](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L343) [旧A·367](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L367) |
| RA-028 | 选择、保存和打开接收目录 | 未迁移 | 无本插件入口 | 接收文件落在当前授权目录 | [旧A·378](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L378) [旧A·394](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L394) |
| RA-029 | 选择文件、队列、分块和完整性校验 | 未迁移 | 无本插件入口 | 双端比对文件，断开不留下完整假文件 | [旧A·403](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L403) [旧T·259](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/transfer/transfer-session.ts#L259) [旧T·475](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/transfer/transfer-session.ts#L475) [旧T·840](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/transfer/transfer-session.ts#L840) |
| RA-030 | 中止、拒绝、失败与任务历史 | 未迁移 | 无本插件入口 | 核对双方终态及剩余任务 | [旧A·419](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L419) [旧S·1433](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L1433) |
| RA-031 | 文本、图片和文件剪贴板独立开关 | 未迁移 | 无本插件入口 | 逐一禁用再尝试相应类型 | [旧A·371](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L371) [旧A·728](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L728) |
| RA-032 | 同步状态指示和独立传输通道 | 未迁移 | 无本插件入口 | 双向同步不反复回写，传输时可继续控制 | [旧S·1661](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L1661) [旧T·234](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/transfer/transfer-session.ts#L234) [旧T·241](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/transfer/transfer-session.ts#L241) [旧T·253](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/transfer/transfer-session.ts#L253) |
| RA-033 | 会话文字消息及侧栏历史 | 未迁移 | 无本插件入口 | 两端核对顺序，断开后不投递旧内容 | [旧A·428](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx#L428) [旧S·1105](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js#L1105) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/remote-assist/src/App.tsx](D:/wjh/project/doujiao/plugins/remote-assist/src/App.tsx) |
| 旧H | [apps/host/src/main/services/remote-assist/remote-assist-service.ts](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/remote-assist-service.ts) |
| 旧R | [apps/host/src/main/container/remote-account-html.ts](D:/wjh/project/doujiao/apps/host/src/main/container/remote-account-html.ts) |
| 旧S | [apps/host/src/renderer/remote-assist/session.js](D:/wjh/project/doujiao/apps/host/src/renderer/remote-assist/session.js) |
| 旧T | [apps/host/src/main/services/remote-assist/transfer/transfer-session.ts](D:/wjh/project/doujiao/apps/host/src/main/services/remote-assist/transfer/transfer-session.ts) |
