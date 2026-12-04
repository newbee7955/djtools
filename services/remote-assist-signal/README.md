# 远程协助信令与 TURN

完整交付流程见[客户端和服务端运维手册](../../docs/operations/remote-assist.md)。首次自建可以从[配置模板](deployment.env.example)开始。本文中的 8080 是仓库默认的回环端口，已有部署请先核对实际端口。

桌面端 1.2 与本目录的服务端配套升级。每条 WebSocket 连接先完成随机挑战和 Ed25519 设备身份验证，接着才接受会话请求。客户端验证对端设备码、公钥和信令签名，签名覆盖会话信息及包含 DTLS 指纹的 SDP。双方电脑分别批准本次文件和剪贴板权限，被控端在宿主窗口选择显示器。六位配对码五分钟有效，完成批准后失效。

## 部署

给信令服务配置可验证的 HTTPS 证书，通过反向代理转发 WebSocket。Compose 将信令服务发布在服务器本机的 127.0.0.1:8080。两台桌面端在远程协助页填写同一个 WSS 地址，也可以通过进程环境变量 `DOUJIAO_SIGNAL_URL` 为新配置指定地址。兼容本机测试的明文连接限于回环地址。

启动前设置 `TURN_HOST`（中继域名）、`TURN_EXTERNAL_IP`（公网 IPv4 地址）和 `TURN_SECRET`。使用密码生成器为每次部署生成独立的随机密钥，例如运行 `openssl rand -hex 32`，并将结果存入部署系统的密钥管理。环境变量 `SIGNAL_AUTH_TOKEN` 可额外限制哪些客户端能够注册。使用此选项时，客户端在地址查询参数中提供 token，代理访问日志应省略查询参数。

```sh
docker compose up -d
curl --fail http://127.0.0.1:8080/health
```

Nginx 的 TLS 虚拟主机内可使用以下路径。将证书签发给桌面端实际配置的域名。

```nginx
location /v1/signal {
    access_log off;
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
}
```

开放 443/TCP 供 WSS 使用，3478/UDP 与 3478/TCP 供中继鉴权，49152–65535/UDP 供中继分配。本地 Node 服务默认绑定回环，容器通过 `SIGNAL_BIND_HOST` 显式选择内部监听地址。健康接口仅表示信令服务运行，使用桌面端的链路诊断检查实际选定的 ICE 候选对。

### 在线统计

`/health` 的 `onlineDevices` 统计当前已注册的设备码。同一设备码重新连接时只计一次。连接正常关闭时立即注销。异常断网时，连续 90 秒未收到该连接的任何数据就注销，期间统计可能滞后。桌面端默认每 25 秒发送一次心跳。

## 可选的邮箱账号服务

旧设备码协助可以独立运行。账号服务还需要 PostgreSQL 和可投递邮件的 SMTP 发件账号。合并 `docker-compose.yml` 和 `compose.accounts.yaml` 会在容器网络内启动数据库。数据库不发布公网端口。首次启动前分别配置 `ACCOUNT_DB_ADMIN_PASSWORD`、`ACCOUNT_DB_PASSWORD` 和至少 32 字节的 `ACCOUNT_SECRET`，升级时保持这些值不变并备份数据库。

设置 `ACCOUNT_SMTP_HOST`、`ACCOUNT_SMTP_FROM`，按邮件服务商要求设置 `ACCOUNT_SMTP_USER`、`ACCOUNT_SMTP_PASSWORD` 和端口。465 使用隐式 TLS，587 要求 STARTTLS。默认使用邀请注册，需配置 `ACCOUNT_INVITE`。设置 `ACCOUNT_REGISTRATION_MODE=closed` 可暂停新注册，不影响既有用户登录。

在同一个 HTTPS 虚拟主机中加入账号接口。反向代理必须覆盖客户端传入的来源地址。只将实际直接连接到信令进程的可信代理 IP 配置为 `ACCOUNT_TRUSTED_PROXY`，禁止将任意来源设为可信代理。日志不得记录请求体、密码、Cookie 或 Authorization 头。

```nginx
location ^~ /v1/account/ {
    client_max_body_size 8k;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_pass http://127.0.0.1:8080;
}
```

Windows 在远程协助页打开「账号与设备」，Android 在连接页打开账号入口。先收取验证码、设置密码，然后登录并选择绑定本机。账号服务和信令必须属于同一个受信服务地址。设备列表按完整公钥和当前心跳判断在线状态。只有临时协助权限的连接仍然需要电脑端确认。

### 自有设备免确认连接

先让两端登录同一账号并绑定本机。在 Windows 的账号窗口选择受信控制端，指定允许共享的显示器和「仅查看」或「键鼠控制」。普通协助仍按次确认。Android 或另一台 Windows 电脑只有在已获得授权后才能选择免确认连接。重装后生成新密钥，必须重新授权。只有短设备码相同不能继承授权。

接入时同时核对两端的公钥、每次协助的会话标识、本机保存的授权、显示器和登录状态。文件和剪贴板不会因开启免确认自动开放。会话开始时电脑会显示提示和停止入口，锁屏、睡眠或失去授权将停止该账号会话。撤销消息使用当前信令连接推送，两端每 5 秒复核，租约有效期不超过 30 秒。若使用者暂停使用安卓，回前台时须通过复核后才恢复输入与画面。

启用可写账号后台、设置管理员、受信设备访问、风控和恢复流程，见 [账号服务与管理手册](ACCOUNT-OPERATIONS.md)。

## 可选的只读连接后台

后台使用 SSH 本地转发。信令进程只在专用 Unix 套接字输出设备和协商状态，独立后台通过回环连接读取 [Coturn 的 ps 统计](https://github.com/coturn/coturn/blob/master/src/apps/relay/turn_admin_server.c)。浏览器不接触 Coturn 管理密码，后台不保存历史、配对码、SDP、IP 地址或远控内容。默认部署不开启后台。

以下首次安装步骤适用于 Linux Docker Compose 和 Coturn 4.18。先按上文准备 TURN 环境变量。以管理员身份在本目录执行，已有配置不要重复初始化。更新容器会让设备重连，并中断已有中继。

```sh
set -eu
umask 077
mkdir .monitor
install -d -m 700 -o 1000 -g 1000 .monitor/run
openssl rand -hex 32 > .monitor/turn-cli-password
sed '/^no-cli$/d' coturn/turnserver.conf > .monitor/turnserver.conf
printf '\ncli\ncli-ip=127.0.0.1\ncli-port=5766\ncli-password=' >> .monitor/turnserver.conf
cat .monitor/turn-cli-password >> .monitor/turnserver.conf
chown 1000:1000 .monitor/turn-cli-password
chown 65534:65534 .monitor/turnserver.conf
chmod 400 .monitor/turn-cli-password .monitor/turnserver.conf
docker compose -f docker-compose.yml -f compose.monitor.yaml up -d --build
```

示例假定 Coturn 容器进程 UID 为 65534，部署前按实际 UID 调整文件所有者。后续更新继续带上两个 Compose 文件。禁止将 18081 或 5766 暴露到公网，禁止将它们加入公开的反代。回环访问依赖服务器和管理电脑上的本地账号可信，无额外网页登录。在管理电脑运行以下命令并保持终端打开，将 user@server 换成 SSH 登录地址。

```sh
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:18081:127.0.0.1:18081 user@server
```

浏览器打开 [连接概览](http://127.0.0.1:18081/)。关闭 SSH 进程即可断开本机入口。后台每 5 秒读取一次当前数据，可暂停或手动刷新。某个数据源失败时，该栏会标明不可用。

- **在线设备**按已验证注册的设备码去重。名称由客户端提供，最近活动按收到数据的时间计算。
- **协助会话**显示已转发的请求和应答。等待确认最长 60 秒，接受后等待应答最长 30 秒。已交换应答的记录在正常断开、任一设备注销或发起方新请求时移除。服务重启或信令重连后无法重建先前协商，缺失断开信令也可能保留旧记录。实际画面和直连状态请看客户端诊断。
- **TURN 分配**显示 Coturn 上的分配及服务器侧收发量、速率。客户端可以预分配多个候选，不能据此判定某次协助是否最终选用中继。接入协议指客户端连到 Coturn 的传输协议。明细被截断时显示总条数并隐藏合计速率。

## 本机验证

仓库根目录运行 `npm test --workspace @doujiao/remote-assist-signal`。回环服务测试使用临时端口和临时密钥。在支持分阶段协商的客户端组合中，自动模式优先尝试直连，必要时加入 TURN 再协商。Windows 诊断时可设置 `DOUJIAO_REMOTE_ICE_MODE=direct-only` 或 `relay-only`；测试结束后清除环境变量并完全重启客户端。
