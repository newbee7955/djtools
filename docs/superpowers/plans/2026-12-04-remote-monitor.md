# Remote assistance monitor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 通过 SSH 本地转发查看在线设备、协助协商记录和实际 TURN 分配。

**Architecture:** 信令进程通过私有 Unix 套接字提供内存快照。独立只读页面进程访问该套接字和回环上的 Coturn，采集失败时标明不可用。

**Tech Stack:** Node.js 22、TypeScript、原生 HTML/CSS/JS、Docker Compose、Playwright。

## Global Constraints

管理页面仅监听 127.0.0.1，沿用现有 WSS 和 TURN 配置。不采集配对凭据、SDP、地址和远控内容。以下路径相对 services/remote-assist-signal。

---

### Task 1: Device and negotiation snapshots

- [ ] 在 tests/signal-server.test.mjs 注册两端，通过真实 WebSocket 发起请求并断开，用 `assert.equal(snapshot.sessions.length, 0)` 验证清理。运行 `node --test tests/signal-server.test.mjs` 确认新测试失败。
- [ ] 在 src/session-registry.ts、src/server.ts、src/monitor.ts 实现 `snapshot(): {devices, sessions, idleTimeoutMs}`，由已验签的转发事件推进协商状态，未应答请求限时清理。使用 `node --test tests/*.test.mjs` 验证替换、心跳和超时。

### Task 2: Coturn and private dashboard

- [ ] 在 tests/admin.test.mjs 检查 `parseTurnSessions('Total sessions: 0').total === 0`、分包、截断、失败降级及回环限制。运行 `node --test tests/admin.test.mjs` 确认尚无对应实现。
- [ ] 在 src/turn-monitor.ts 实现 `readTurnSessions(password, port)`，仅发送固定查询。在 src/admin-server.ts 合并两个数据源，独立返回 signal 和 turn，失败用 null。
- [ ] 在 tests/admin-ui.test.mjs 先检查 `page.getByRole('tab', { name: /TURN/ })` 和过滤行为，再创建 src/admin/ 下的页面资源。运行 `npm run typecheck && npm test`，用 Chromium 验证桌面和手机布局。

### Task 3: Deployment

- [ ] 在 README.md 和 compose.monitor.yaml 记录独立进程、密码文件和本机转发。检查配置，备份线上文件并保留原部署及证书。
- [ ] 仅重启用户批准的 Coturn 和信令，启动后台。通过 SSH 转发验证真实计数、信令重新注册、监听地址和页面，不推送或发布新版本。
