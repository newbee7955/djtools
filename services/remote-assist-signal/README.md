# 远程协助信令与 TURN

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

## 本机验证

仓库根目录运行 `npm test --workspace @doujiao/remote-assist-signal`。回环服务测试使用临时端口和临时密钥。两端的自动 ICE 模式同时收集直连和中继候选。诊断时设置 `DOUJIAO_REMOTE_ICE_MODE=direct-only` 或 `relay-only` 可仅测试指定路径。
