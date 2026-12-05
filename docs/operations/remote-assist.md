# 豆角远程协助打包、安装与运维手册

Windows 工具箱承担被控端，也可作为控制端；安卓应用只作控制端。两端使用同一个 WSS 地址。信令服务负责设备上线、授权和连接协商，账号数据保存在 PostgreSQL。会话优先尝试 WebRTC 直连，需要中继时使用 Coturn。管理后台只通过 SSH 隧道访问。

| 我想做什么 | 从哪里开始 |
|---|---|
| 给电脑和手机安装、配对 | [安装客户端](#install) |
| 从源码出 EXE、APK 或后端交付包 | [打包与发布](#build) |
| 在空白 Linux 服务器部署 | [端口与配置](#config) → [首次部署](#deploy) |
| 看在线设备、管理账号、复制邀请码 | [管理入口](#admin) |
| 升级、备份、恢复或排错 | [日常运维](#ops) · [故障排查](#troubleshoot) |

本文命令面向源码维护者。Windows 示例使用 PowerShell，服务器示例使用 Linux Bash。**已有生产环境先看运维人员持有的现网交接文件。** 仓库默认端口、数据库位置和 Compose 项目名不一定与现网相同。

<a id="install"></a>
## 1. 安装客户端和验证第一次连接

1. 从 [Windows Releases](https://github.com/newbee7955/djtools/releases) 下载 `djtools-Setup-<版本>.exe`，退出正在运行的豆角（包括托盘）后安装。安装包是 Windows x64 NSIS 程序，可选择目录。重新打开「远程协助」，在信令设置填 `wss://你的证书主机/v1/signal`，点「保存并连接」。保留 `%APPDATA%\doujiao` 和原 Windows 用户，正常覆盖升级无需清空设备身份。
2. 从 [安卓 Releases](https://github.com/newbee7955/doujiao-remote-android/releases) 下载正式签名的 APK。手机需 Android 8.0（API 26）或更新版本。在「账号与设置」填同一地址并连接。正式版可覆盖相同签名的旧版。调试版迁移到正式版需要卸载，先记下常用电脑，卸载会丢失本机身份和历史，之后重新绑定与授权。
3. 做一次有人确认的测试。手机在「手动连接」输入 Windows 显示的 9 位设备码，按需填写 6 位一次性配对码，请求「仅查看」。电脑批准并选择屏幕后，确认手机出了画面，再断开。
4. 给自己的设备启用免确认访问时，两端需登录同一邮箱账号并绑定本机。由 Windows 为指定手机、屏幕和权限创建授权，再从手机「设备」连接。普通请求仍由电脑确认。用一台测试设备撤销授权，验证现有会话结束。

**配套版本。** [Windows 1.4.6](https://github.com/newbee7955/djtools/releases/tag/v1.4.6) 和[安卓 0.13.0（versionCode 16）](https://github.com/newbee7955/doujiao-remote-android/releases/tag/v0.13.0) 分别由各自仓库交付。信令镜像按后端源码提交标识，这次客户端升级无需重新部署服务端。

<a id="build"></a>
## 2. 打包、验签与交付

### Windows 工具箱

在 [djtools 仓库](https://github.com/newbee7955/djtools) 根目录、干净的发布检出目录运行。准备 Windows x64、Node.js 24 和 npm。源码已包含本版四个原生辅助程序（剪贴板、相册、远控输入、DXGI 采集）；如果改过原生源码，先用对应 `apps/host/native/*` 下的 CMake 工程构建 Release x64，并更新对应 `bin`。

```powershell
npm.cmd ci
# 只在修改了随宿主交付的插件时重建，例如
# node scripts/build-bundled-plugins.cjs remote-assist time-album
npm.cmd run typecheck -w apps/host
node --test apps/host/tests/session-window-runtime.test.mjs
npm.cmd run package:win
```

输出在 `apps/host/release/djtools-Setup-<版本>.exe` 与 `win-unpacked/`。`package:win` 会准备相册运行时，再构建 Electron 和 NSIS。默认配置会复制 `registry/`，请使用干净检出目录，勿从含历史包、下载模型或临时凭据的工作目录直接发版。嵌入的当前插件版本、大小、SHA-256 以 [bundled-plugins.json](../../apps/host/src/main/plugins/bundled-plugins.json) 为准。相册检索大模型与 OCR 语言包按需下载；`registry/models/face` 内有随包交付的小型人脸模型。

```powershell
$v = (Get-Content apps/host/package.json -Raw | ConvertFrom-Json).version
$exe = "apps/host/release/djtools-Setup-$v.exe"
Get-FileHash $exe -Algorithm SHA256
$env:DOUJIAO_PACKAGED_EXE = (Resolve-Path apps/host/release/win-unpacked/doujiao.exe).Path
try { node --test apps/host/tests/remote-packaged-consent.test.mjs }
finally { Remove-Item Env:DOUJIAO_PACKAGED_EXE }
```

发版前同步根目录与 `apps/host` 的版本及锁文件。Windows 安装程序的 Authenticode、插件发布签名和应用更新清单签名用途不同。本地 1.4.6 EXE 没有 Authenticode 签名。发布自动更新时，以 [现有清单](../../registry/app-version.json) 的业务字段准备 `metadata.json`（版本、日期、产品名、变更说明、实际下载 URL 和回退 URL）。从受保护存储指定与宿主内置公钥匹配的 Ed25519 发布私钥。

```powershell
node scripts/sign-app-update.mjs --manifest metadata.json --installer $exe --key $env:DOUJIAO_PUBLISHER_KEY_FILE --out signed.json
node scripts/sign-app-update.mjs --verify --manifest signed.json --installer $exe --version $v
```

安装包上传至 `newbee7955/djtools` 对应版本的 GitHub Release 后，从公开下载入口校验文件大小和 SHA-256，再将验签通过的清单更新到 `registry/app-version.json`。不要让自动更新指向尚不可下载的附件。

### 安卓正式 APK

从 [doujiao-remote-android 仓库](https://github.com/newbee7955/doujiao-remote-android) 根目录运行。使用 JDK 17 或 21、Android SDK Platform 36、项目 Gradle Wrapper。通过 `ANDROID_HOME` 或本地 `local.properties` 的 `sdk.dir` 指定 SDK。先在 `app/build.gradle.kts` 递增 `versionCode` 并更新 `versionName`。正式包使用正常 ICE 模式。

```powershell
.\gradlew.bat -PrelayTest=false :app:testDebugUnitTest :app:testReleaseUnitTest :app:assembleRelease
$unsigned = "app/build/outputs/apk/release/app-release-unsigned.apk"
$bt = Join-Path $env:ANDROID_HOME "build-tools/36.1.0"  # 换成已安装且支持 -P 16 的版本
$v = "0.13.0"                                          # 与本次 Gradle 配置一致
$out = "delivery/DoujiaoRemote-$v.apk"
New-Item delivery -ItemType Directory -Force | Out-Null
& "$bt/zipalign.exe" -c -P 16 4 $unsigned
# DOUJIAO_ANDROID_KEYSTORE 指向既有正式 keystore。按提示输入密码，避免写入命令行。
& "$bt/apksigner.bat" sign --ks $env:DOUJIAO_ANDROID_KEYSTORE --out $out $unsigned
& "$bt/apksigner.bat" verify --verbose --print-certs $out
& "$bt/zipalign.exe" -c -P 16 4 $out
& "$bt/aapt.exe" dump badging $out | Select-String "^package:"
Get-FileHash $out -Algorithm SHA256
```

每一步均应成功后再继续。正式签名证书的 SHA-256 指纹为 `629b1cfc9b2ace386ec3104c19f7069097b3e03d980f0bd9d768c92e87002aa1`。核对包名 `com.doujiao.remote`、版本、签名和对齐后，在测试设备覆盖安装（`adb -s <序列号> install -r <正式APK>`）。确认配对和历史仍在，再将 APK 与 SHA-256 校验文件发到安卓仓库的 Release。`:app:assembleDebug` 和 `scripts/package-stage.ps1` 生成调试包。勿将调试包或 `-PrelayTest=true` 的强制中继包当作正式版发布。

### 后端源码包或离线镜像

在 Windows 仓库根目录运行以下命令。`git archive` 只提取指定提交的服务子目录，包内包含 Dockerfile、锁文件、数据库初始化和 Compose 文件。生产密钥、数据库备份均不随包交付。

```powershell
$rev = (git rev-parse --short HEAD).Trim()
$pkg = "remote-assist-signal-$rev.tgz"
git archive --format=tar.gz --output=$pkg HEAD:services/remote-assist-signal
Get-FileHash $pkg -Algorithm SHA256
```

在 Linux 新机创建独立目录，核对传输后的 `sha256sum` 再解包。若服务器无法访问 npm 仓库，可在与目标架构匹配的 Linux Docker 构建机提前制作镜像。以下示例面向 amd64，在服务源码包解开后的目录执行。

```bash
rev=YOUR_COMMIT   # 替换为实际后端提交短号
docker build --platform linux/amd64 -t "doujiao-local/signal:$rev" .
docker save -o "signal-$rev.tar" "doujiao-local/signal:$rev"
sha256sum "signal-$rev.tar" > "signal-$rev.tar.sha256"
# 将两份文件送达目标机后
sha256sum -c "signal-$rev.tar.sha256" && docker load -i "signal-$rev.tar"
```

`signal` 和 `admin` 使用同一套源码，启动命令不同。仓库 Compose 默认从源码构建；使用离线镜像时给这两个服务增加 `image: doujiao-local/signal:<提交>` 覆盖项并以 `--no-build` 启动。隔离网络还要提前准备所选 Coturn 和 PostgreSQL 镜像。记录实际标签及摘要，特别是仓库默认使用了 `coturn/coturn:latest`。

<a id="config"></a>
## 3. 配置和网络边界

| 服务 | 仓库默认入口 | 谁需要访问 |
|---|---|---|
| Nginx / 信令和账号 | TCP 443，`/v1/signal` 升级为 WebSocket，`/v1/account/` 走 HTTPS | Windows、安卓。用 IP 连接时证书须覆盖该 IP |
| ACME HTTP-01 | TCP 80，`/.well-known/acme-challenge/` | 使用 webroot 签发、续期证书时对公网开放 |
| 信令进程 | `127.0.0.1:8080` → 容器 `8080`，`/health` | 服务器本机、反向代理 |
| Coturn | `3478/UDP、3478/TCP`；中继分配 `49152–65535/UDP` | 需中继的客户端；主机防火墙和云安全组都须允许。当前服务下发 3478 的 TURN UDP/TCP |
| PostgreSQL | 容器网络 `account-db:5432`，无公网映射 | 信令进程 |
| 监控与账号管理 | `127.0.0.1:18081/`、`/manage` | 运维人员经 SSH 隧道访问 |
| Coturn CLI | `127.0.0.1:5766` | 仅服务器本机的管理容器。不要向公网开放或反代 |

从[完整配置模板](../../services/remote-assist-signal/deployment.env.example)复制一份权限为 600 的 `.env`。配置分工如下。

| 配置项 | 用途与变更影响 |
|---|---|
| `TURN_HOST`、`TURN_EXTERNAL_IP`、`TURN_SECRET` | 客户端能访问的主机名或 IP、公网 IPv4、两服务共享的随机密钥。信令用密钥签发短期凭据，Coturn 校验；轮换时两处协调更新。客户端不填写密钥 |
| `SIGNAL_AUTH_TOKEN` | 可选的信令注册限制，独立于邮箱账号。启用前验证全部目标客户端的支持。代理和日志不得记录带令牌的查询串 |
| `ACCOUNT_DB_ADMIN_PASSWORD`、`ACCOUNT_DB_PASSWORD`、`ACCOUNT_SECRET` | 标准部署的 PostgreSQL 引导密码、`ra_service` 业务密码、持久账号密钥。分别生成。数据库卷初始化后，单改环境文件不会改变数据库角色密码 |
| `ACCOUNT_REGISTRATION_MODE`、`ACCOUNT_INVITE` | `invite` 为默认，另支持 `closed` 和 `public`。邀请模式使用持久的 8 位码，同时仍需邮箱验证码。暂停注册不影响已有账号登录 |
| `ACCOUNT_SMTP_HOST/PORT/FROM/USER/PASSWORD` | 分别填写 SMTP 主机、端口、经验证的发件邮箱、登录名、邮箱服务的授权码。163 使用 `smtp.163.com:465` 隐式 TLS；587 使用 STARTTLS。不要提交授权码 |
| `ACCOUNT_TRUSTED_PROXY` | 只填写信令进程实际看到的直接代理 IP，Nginx 覆盖 `X-Real-IP`。错误配置可能让所有用户共享同一限额 |
| 容量、限流和人机验证 | 默认每邮箱发信间隔 60 秒、每小时最多 3 封；`ACCOUNT_MAIL_GLOBAL_HOURLY` 默认 500。设备数 100、有效登录数 64、审计保留 90 天可调。可选的 Turnstile 三项见模板。登录冷却、人工解锁与验证流程见[账号运维手册](../../services/remote-assist-signal/ACCOUNT-OPERATIONS.md) |

<a id="deploy"></a>
## 4. 在空白 Linux 主机首次部署

1. 准备 Docker Engine 和 Compose、Nginx、可信 TLS 证书、能收测试邮件的邮箱。以下从解包后的服务目录执行，使用有权操作 Docker 和设置文件属主的账号。**后续更新沿用同一目录和 Compose 项目名**，否则可能新建数据库卷。
2. `umask 077` 后执行 `install -m 600 deployment.env.example .env`，只在首次执行。用受保护的编辑器填写所需项，每个随机密钥可独立用 `openssl rand -hex 32` 生成。邀请码可在构建机用 Node 24 在服务目录运行 `node src/make-invite.ts` 生成。将输出直接保存到密码管理器或配置，避免共享终端记录。
3. 只需设备码协助时，运行 `docker compose config --quiet && docker compose up -d --build`。需要账号、邮件和管理台时，先按[监控初始化](../../services/remote-assist-signal/README.md#可选的只读连接后台)创建 `.monitor`、独立 CLI 密码和回环 Coturn 配置，再按[管理员初始化](../../services/remote-assist-signal/ACCOUNT-OPERATIONS.md#启用账号管理)创建 `.account-admin` 和首个 `manager`。两个目录是不同的权限边界，已有实例不要重新生成。
4. 完整部署使用同一组覆盖文件。下列 `dc` 为 Bash 函数，重新打开终端后需重新定义。

```bash
dc() {
  docker compose -f docker-compose.yml -f compose.accounts.yaml \
    -f compose.monitor.yaml -f compose.account-admin.yaml "$@"
}
dc config --quiet && dc up -d --build
dc ps
curl -fsS http://127.0.0.1:8080/health
```

5. 在同一 TLS 虚拟主机配置[信令和账号的两段 Nginx 转发规则](../../services/remote-assist-signal/README.md#部署)。`/v1/signal` 使用 HTTP/1.1 并转发 Upgrade，`/v1/account/` 限制请求体且覆盖来源地址。放行第三节的业务端口；`/health`、`/manage`、数据库与 CLI 留在内网。执行 `nginx -t && systemctl reload nginx`，再从客户端验证证书和信令注册。
6. 使用公网 IP 时，配置签发给 IP 的证书。使用 Certbot webroot 的步骤及最低版本见 [Let’s Encrypt 的 IP 证书说明](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)。为短期证书配置自动续期、续期成功后检查并重载 Nginx，并对证书到期和续期任务失败设告警。不要关闭客户端 TLS 校验。

<a id="admin"></a>
## 5. 管理后台与验收

管理电脑运行以下命令，将 `ops@example.org` 改成自己的 SSH 登录目标。保持终端打开；若本机端口占用，只改第一个 18081 和浏览器访问端口。

```powershell
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:18081:127.0.0.1:18081 ops@example.org
```

- 打开 [连接概览](http://127.0.0.1:18081/) 可看已验证在线设备、协助协商记录、实际 TURN 分配及流量。信令在线数按设备码去重，异常掉线最多约 90 秒才清理。一次 TURN 分配不能证明当前画面正走中继，线路以客户端实际选中的 ICE 候选对为准。
- 打开 [账号管理](http://127.0.0.1:18081/manage)。用独立管理员登录，`manager` 可查看、复制「注册邀请码」，管理账号、绑定和授权。`reader` 只读且不能看邀请码。管理登录与普通用户的邮箱登录彼此独立。
- 交付前用测试账号走一遍注册收信、登录、两端绑定、手动批准和明确授权后的免确认控制；再撤权确认会话停止。分别在同一主 Wi-Fi、不同网络检查选中线路和画面。测试结束后撤销临时授权。仅看 `/health` 不能验证邮件、授权或中继数据面。

<a id="ops"></a>
## 6. 日常运维、备份与回滚

**巡检。** 在标准部署目录运行 `dc ps`、`dc logs --since=15m --tail=100 signal admin`、`curl -fsS http://127.0.0.1:8080/health`、`dc exec -T account-db pg_isready -U postgres -d doujiao_accounts`。期望健康响应中 `status` 为 `ok`。再检查 TLS 证书到期时间、续期定时器、磁盘和备份可恢复性。日志在受限终端查看，分享前移除设备标识、地址及认证数据。使用 `config --quiet` 检查语法，直接输出完整 Compose 配置可能泄露密码。

**升级前备份。** 在服务器 Bash 执行。下面针对仓库自建的数据库容器，生产宿主机数据库使用另一套命令。备份含个人账号数据；以权限 600 保存并加密转存到另一台受控设备。

```bash
set -eu
umask 077
backup="$(mktemp -d "$HOME/doujiao-backup-XXXXXXXX")"
dc exec -T account-db pg_dump -U postgres -d doujiao_accounts -Fc > "$backup/accounts.dump"
dc exec -T account-db pg_dumpall -U postgres --globals-only > "$backup/roles.sql"
dc exec -T account-db pg_restore -l < "$backup/accounts.dump" > "$backup/contents.txt"
tar -czf "$backup/config.tgz" .env .monitor/turnserver.conf .monitor/turn-cli-password \
  .account-admin/operators.json docker-compose.yml compose.accounts.yaml \
  compose.monitor.yaml compose.account-admin.yaml
dc images > "$backup/images.txt"
# 在重新构建同名镜像前给当前镜像打本机回退标签。时间戳和引用保存在同一备份目录。
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
for service in signal admin; do
  id="$(docker inspect --format '{{.Image}}' "$(dc ps -q "$service")")"
  docker tag "$id" "doujiao-rollback/$service:$stamp"
done
printf 'services:\n  signal:\n    image: doujiao-rollback/signal:%s\n  admin:\n    image: doujiao-rollback/admin:%s\n' \
  "$stamp" "$stamp" > "$backup/rollback-images.yml"
```

同时保存反代、证书与续期配置、持久 `ACCOUNT_SECRET`、角色及必要的权限设置。独立保管 Android 正式签名资料、Windows 更新发布密钥。`pg_restore -l` 只验证备份目录可读。恢复演练应在隔离的新数据库实例中创建所需角色，用 `pg_restore --exit-on-error --single-transaction` 还原到**空的演练库**，然后验证服务能读取账号、审计和绑定记录。不要将生产邮件或公网信令接入演练环境。

**滚动到新版本。** 记录当前源码提交、镜像 ID 和可回退标签，保留原镜像。核对新旧数据库迁移和客户端协议兼容性。备份后，将新服务源码部署到同一项目，保留环境文件、套接字目录、操作员文件和数据卷。对标准完整部署执行 `dc config --quiet && dc build signal admin && dc up -d --no-deps signal admin`。仅后台界面更新时可单独升级 `admin`。信令重建会让设备重连；只有确需升级或修改 TURN 时才重建 Coturn，正在中继的会话可能中断。

**回滚。** 若新版本不健康，先确认旧代码兼容现有数据库结构。在原部署目录指定此次备份路径，执行 `dc -f "$backup/rollback-images.yml" up -d --no-build --no-deps signal admin`，重新检查健康、登录与授权。记录当前使用的回退覆盖文件，直到部署配置正式切回预期版本。需要恢复旧数据库时，先关闭账号入口、保留故障时数据库，在隔离环境验证恢复；重新开放前使旧登录、授权、租约、验证码和人机凭证失效，防止被撤销的权限复活。不要把 `down -v`、清空客户端资料或重新生成密钥作为升级、回滚的常规步骤。

<a id="troubleshoot"></a>
## 7. 故障排查

| 现象 | 先看哪里 |
|---|---|
| Windows 显示信令离线 | 两端和服务端时间是否同步；注册允许的时钟偏差为 5 分钟。核对 WSS 主机、`/v1/signal`、证书 SAN 和到期时间、Nginx Upgrade 和回环健康接口。保存并连接复测。Windows 日志通常在 `%APPDATA%\doujiao\logs\main.log` |
| 两端都在线，电脑没弹请求 | 确认是同一信令服务、目标设备当前在线，电脑没有待处理请求或进行中的会话。检查电脑是否锁屏、授权的屏幕是否可用、双方是否需升级。普通请求等待批准；免确认需要该手机的有效授权 |
| 同一 Wi-Fi 仍显示 TURN | 对照手机顶部实际线路和两端候选类型、Windows 会话 ICE 诊断。升级两端，确认安卓未编译为强制中继、Windows 未遗留 `DOUJIAO_REMOTE_ICE_MODE=relay-only`。再核实访客隔离、VPN 及应用的专用网络防火墙规则。保留 TURN 回退，无需关闭系统防火墙 |
| 能直连，跨网络失败 | 查信令和 Coturn 是否使用同一 `TURN_SECRET`、`TURN_HOST` 和公网映射是否正确，以及 3478 和整个中继 UDP 范围的可达性。在概览查 TURN 分配和流量，再看客户端选中线路 |
| 显示「未启用账号管理」或账号页面异常 | 检查四份 Compose 配置、`ACCOUNT_ENABLED`、两个服务的控制套接字挂载和操作员文件权限。首页能打开只说明只读后台可达。更新 admin 镜像后刷新 `/manage` |
| 邮件收不到、提示无效邀请码或限流 | 由 manager 核对当前邀请码与注册模式，检查 SMTP TLS、发件人及授权码、垃圾邮件和发送配额。不要连续重试；变更环境文件后重建信令容器使配置生效，单纯 restart 不会重读其环境 |
| SSH 后台启动脚本一闪而过 | 在已有 PowerShell 窗口执行第五节隧道命令保留错误。检查 SSH 用户、密钥、端口冲突，以及服务器回环 18081；不要为此开放公网后台 |

详细授权与数据权限见[远程协助安全说明](../remote-assistance-security.md)，邮箱风控、操作员和账号恢复见[账号服务与管理手册](../../services/remote-assist-signal/ACCOUNT-OPERATIONS.md)。
