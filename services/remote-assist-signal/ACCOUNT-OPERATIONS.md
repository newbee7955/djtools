# 远程协助账号服务与管理

## 部署前准备

已有设备码协助、账号 API 和管理员后台可以独立启用。以下步骤用于 Linux Docker Compose。先备份原部署配置和数据库，在测试实例验证再切换。远程桌面开启自有设备访问后，电脑端仍需登录 Windows 并运行新版豆角。锁屏和 UAC 安全桌面不提供免确认控制。

1. 阅读 [服务说明](README.md) 并完成 WSS 和 TURN 配置。HTTPS 反向代理只额外公开 `/v1/account/`。管理服务继续监听服务器回环，两个 Unix 套接字均不得反代到公网。
2. 准备独立的数据库引导密码、业务数据库密码和持久的账号密钥，以及支持认证 TLS 的 SMTP 发件账号。不要提交 `.env` 文件。数据库按需创建，账号服务启动前会运行迁移。首次创建数据库卷后要按 PostgreSQL 的改密流程轮换业务密码。
3. 默认邀请注册，设置 `ACCOUNT_REGISTRATION_MODE=invite`。首次部署或轮换时可用 `node src/make-invite.ts` 生成 8 位随机邀请码，保存为部署配置中的 `ACCOUNT_INVITE`。保留这个值，避免每次重启都改变邀请码。管理员登录后台后可在「注册邀请码」中查看和复制当前生效的码，只读管理员不能查看。只通过私下渠道发给受邀者。设置 `closed` 可暂停注册。确认邮件投递、限流、重置及撤销有效后，才由运营者设置 `public`。
4. 按 README 中的 Nginx 示例覆盖 X-Real-IP，确保 `ACCOUNT_TRUSTED_PROXY` 精确匹配信令进程看到的最近一级代理 IP。未配置时以 TCP 来源限流，在反向代理之后可能把多个用户计入同一个来源。

## 启用账号管理

先按 [监控说明](README.md) 初始化只读连接监控。再创建**独立**的管理员和控制套接字目录。下面的命令使用已构建的服务镜像，读取密码时关闭终端回显。示例从服务部署目录、在 Bash 下执行。管理员密码至少 15 个字符。权限文件只保存加盐派生值，请在受保护的系统上备份。

```bash
umask 077
install -d -m 700 .account-admin
install -d -m 700 -o 1000 -g 1000 .account-admin/run
docker compose -f docker-compose.yml -f compose.accounts.yaml build signal
read -rs -p '请输入新的管理员密码：' pass && echo
printf '%s' "$pass" | docker compose -f docker-compose.yml -f compose.accounts.yaml run --rm -T --no-deps \
  -v "$PWD/.account-admin:/provision" signal node src/make-admin.ts /provision/operators.json operator manager
unset pass
chown 1000:1000 .account-admin/operators.json
chmod 400 .account-admin/operators.json
docker compose -f docker-compose.yml -f compose.accounts.yaml -f compose.monitor.yaml \
  -f compose.account-admin.yaml up -d --build
```

在管理员电脑按现有方法打开 SSH 隧道，到 [本机管理入口](http://127.0.0.1:18081/manage) 使用独立管理员账号登录。只看账号和审计的人员使用 `reader` 角色，操作员使用 `manager`。第二个账号再次运行 `make-admin.ts` 并选择不同的名字即可。密码变更或删除操作员后重新创建 admin 容器，会使已有管理员登录失效。管理页面仅使用同源请求、短期 HttpOnly Cookie 和 CSRF 校验。禁用、强制退出和解绑等操作都需要再次输入管理员密码。监控首页仍可在原 SSH 隧道内只读查看。

## 做一次完整验收

- 使用两个测试邮箱注册，确认 A 只能看到 A 的绑定设备，历史临时协助设备不会自动得到免确认权限。重复提交旧验证码和绑定挑战应失败。
- 在电脑上授权一台有独立设备密钥的手机、选定显示器和权限，再由手机一键连接。尝试以另一台同账号手机连接时，应要求人工批准。普通文件、剪贴板能力不随免确认访问自动开启。
- 管理员在「注册账号 → 设备与授权」中终止正在运行的免确认会话。验证 P2P 和中继两种情形，画面、键鼠和桌面采集均结束。拔网后撤销时，客户端的本地期限也必须生效。恢复网络不应自动恢复旧会话。
- 管理员禁用测试账号再恢复，检查旧令牌和旧免确认授权都不能复用。发送重置邮件时管理员只能触发邮件，无法取得验证码。审核「安全审计」中对应的操作员、对象和结果。
- 管理员的「解除限流」仅解除指定账号的登录冷却，不会清空邮件、网段和全站配额。个人账号可自行解绑设备和撤销免确认授权。

## 邮件与防滥用

每个地址发信间隔 60 秒，每小时合计最多 3 封，验证码 10 分钟有效、最多尝试 5 次。另有来源 IP、网段和全站发信配额；`ACCOUNT_MAIL_GLOBAL_HOURLY` 默认为 500。账号连续 5 次密码错误触发 15 分钟冷却，后续重复错误可延长至 60 分钟。无论账号是否存在，对外反馈一致。请监控服务健康、SMTP 投递失败、发信配额告警与异常登录。服务不记录邮件正文、验证码、密码或令牌。

如果有可用的 Turnstile 站点，可同时配置 `ACCOUNT_HUMAN_SITEKEY`、`ACCOUNT_HUMAN_SECRET` 和受保护站点的 `ACCOUNT_HUMAN_HOST`。页面应位于同一 HTTPS 站点的默认 443 端口，浏览器须能访问 Cloudflare。风险升高时客户端会提示打开同源验证页面，再将领取的凭证粘贴回客户端。凭证绑定当前来源和操作种类，5 分钟有效、只能用一次。即使验证成功也不豁免硬性配额或账号冷却。未配置时继续使用本地限流、邮箱验证和注册模式开关。验证邮箱只能确认邮箱的控制权，无法保证一个自然人只有一个账号。

## 容量与保留期

`ACCOUNT_MAX_DEVICES` 默认每个账号 100 台，重复验证已绑定的同一公钥不会多占名额。`ACCOUNT_MAX_SESSIONS` 默认每个账号 64 个有效登录，达到上限时新登录会被拒绝。用户可退出其他设备，管理员可强制退出；找回密码也会撤销已有登录。安全审计默认保留 90 天，可通过 `ACCOUNT_AUDIT_RETENTION_DAYS` 调整。邮件服务商的投递与退信策略、可选人机验证在用户所在网络的可达性，需用自己的发件账号和域名实测。

## 本地联测

将 `ACCOUNT_TEST_DATABASE_URL` 指向独立的本机测试库，并在仓库根目录运行 `npm test -w services/remote-assist-signal`。测试创建各自的随机 schema，完成后删除。若安卓仓库位于同级目录且已准备 Android SDK/Gradle，设置 `ACCOUNT_ANDROID_INTEROP=1` 可运行真实两端账号客户端的回环联测。设置 `CHROMIUM_PATH` 可额外运行后台浏览器测试。管理套接字权限用例需要 Linux。所有联测都不应使用生产邮箱、生产数据库或真实桌面内容。

## 数据与恢复

PostgreSQL 持久卷保存账号、绑定关系、免确认授权、短期租约和审计。备份采用 pg_dump 或数据库自己的备份工具，同时保存部署中的 ACCOUNT_SECRET 并保护恢复权限。恢复过旧备份会回退撤销记录。恢复前暂停账号入口，备份恢复后作废所有历史登录、授权、租约、邮箱验证码和人机凭证，让用户重新验证并授权，再开放入口。不要运行会删除数据库卷的 Compose 命令作为常规升级或回滚步骤。
