# 局域网快传 · LAN

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [lan-transfer 1.1.0](D:/wjh/project/doujiao/plugins/lan-transfer/manifest.json)。随宿主内置 1.1.0。声明的能力包括 `lan.transfer`。

2.0 未找到对应的独立插件。核对依据为 [发行目标](../../build.ps1) 和 [随包清单](README.md#发行范围)。表内“未迁移”指从该插件入口无法完成此流程。

局域网收发、手机网页端和电脑客户端共同组成一条链。测试建议使用隔离网络和合成文件。

**共 14 项**　未迁移 14

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 功能明细

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| LAN-001 | 服务启停与网卡选择 | 未迁移 | 无本插件入口 | 切换网卡后检查新地址与停止后的可达性 | [旧A·130](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L130) [旧A·145](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L145) |
| LAN-002 | 连接二维码、放大与复制访问地址 | 未迁移 | 无本插件入口 | 解码与当前服务地址比对 | [旧A·379](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L379) [旧A·406](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L406) |
| LAN-003 | 一次性配对码、复制与撤销换码 | 未迁移 | 无本插件入口 | 旧连接和旧码失效，新码能建立会话 | [旧A·153](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L153) [旧A·439](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L439) |
| LAN-004 | 扫码直接配对开关 | 未迁移 | 无本插件入口 | 关闭后确认必须手动配对 | [旧A·161](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L161) [旧A·461](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L461) |
| LAN-005 | 手机网页与已连接设备状态 | 未迁移 | 无本插件入口 | 新设备接入、离开后状态变化 | [旧A·495](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L495) [旧H·1327](D:/wjh/project/doujiao/apps/host/src/main/services/lan-transfer-service.ts#L1327) |
| LAN-006 | 接收目录选择及定位 | 未迁移 | 无本插件入口 | 更换后新文件进入指定目录 | [旧A·170](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L170) [旧A·181](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L181) |
| LAN-007 | 手机拍摄、选择与上传进度 | 未迁移 | 无本插件入口 | 图片和普通文件上传后核对大小及失败说明 | [旧H·1438](D:/wjh/project/doujiao/apps/host/src/main/services/lan-transfer-service.ts#L1438) [旧H·1502](D:/wjh/project/doujiao/apps/host/src/main/services/lan-transfer-service.ts#L1502) |
| LAN-008 | 上传大小与并发边界 | 未迁移 | 无本插件入口 | 异常请求不覆盖已接收内容 | [旧H·725](D:/wjh/project/doujiao/apps/host/src/main/services/lan-transfer-service.ts#L725) [旧H·726](D:/wjh/project/doujiao/apps/host/src/main/services/lan-transfer-service.ts#L726) |
| LAN-009 | 电脑端接收清单、打开和定位 | 未迁移 | 无本插件入口 | 核对名称、大小、时间和路径 | [旧A·235](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L235) [旧A·242](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L242) |
| LAN-010 | 删除接收项 | 未迁移 | 无本插件入口 | 核对实际文件和记录的删除范围 | [旧A·249](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L249) [旧H·857](D:/wjh/project/doujiao/apps/host/src/main/services/lan-transfer-service.ts#L857) |
| LAN-011 | 电脑选择或拖入共享文件 | 未迁移 | 无本插件入口 | 手机端显示新增项目并可下载 | [旧A·187](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L187) [旧A·198](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L198) |
| LAN-012 | 撤销共享 | 未迁移 | 无本插件入口 | 取消后旧链接及手机端条目失效 | [旧A·227](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L227) [旧H·1537](D:/wjh/project/doujiao/apps/host/src/main/services/lan-transfer-service.ts#L1537) |
| LAN-013 | 电脑与手机双向文本消息 | 未迁移 | 无本插件入口 | 两端分别发送多行文本并检查顺序 | [旧A·259](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L259) [旧A·748](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L748) |
| LAN-014 | 消息复制和清空 | 未迁移 | 无本插件入口 | 清空后核对消息与文件相互独立 | [旧A·123](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L123) [旧A·272](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx#L272) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/lan-transfer/src/App.tsx](D:/wjh/project/doujiao/plugins/lan-transfer/src/App.tsx) |
| 旧H | [apps/host/src/main/services/lan-transfer-service.ts](D:/wjh/project/doujiao/apps/host/src/main/services/lan-transfer-service.ts) |
