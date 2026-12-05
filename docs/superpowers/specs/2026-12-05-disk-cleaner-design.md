# 豆角 C 盘清理插件（disk-cleaner）设计

- 日期：2026-12-05
- 宿主仓库：`D:\wjh\project\doujiao`
- 插件 ID：`disk-cleaner`，名称「C 盘清理」
- 范围：删除无用缓存、列出大文件、给出删除建议和迁移建议、受控迁移与回滚

---

## 1. 已定的取舍

| 问题 | 决定 |
| :--- | :--- |
| 权限 | 默认普通权限运行。系统级清理项勾选后合并为一次 UAC 提权执行 |
| 迁移深度 | 开发缓存类目录：受控一键迁移（目录联接 + 回滚）。系统文件夹、专有软件：首版只给指引或官方命令 |
| 建议来源 | 纯离线规则库 + 启发式分级，不联网，覆盖办公与开发场景 |
| 扫描方式 | Node `worker_threads` 遍历目录，不读 NTFS MFT（读 MFT 必须管理员权限） |
| 删除方式 | 规则认定的缓存：直接永久删除。用户大文件：默认进回收站，并提示"清空回收站后才腾出空间" |

不做：联网或 AI 辅助判断、重复文件查找、注册表清理、常驻后台自动清理、系统文件夹自动重定向（留到第二版）。

---

## 2. 架构

插件只负责 UI，没有 Node 权限。扫描、删除、提权、迁移全部在宿主主进程完成，与现有 bizmap、samba 插件做法一致。

```text
plugins/disk-cleaner (WebContentsView 沙箱，React + Tailwind)
   │  SDK: diskCleaner.*
   ▼
apps/host/src/preload/plugin.ts  →  ipcRenderer.invoke('plugin:disk-cleaner:*')
   ▼
plugin-policy.ts：用 event.sender 反查插件，要求 id = disk-cleaner、publisher = doujiao-official、已声明 disk.clean
   ▼
DiskCleanerService（宿主主进程，持有扫描结果、写操作锁、迁移台账）
   ├─ scanner-worker（worker_threads）：两阶段扫描，推送进度
   ├─ 普通清理：path-guard 检查 → 自写递归删除 / shell.trashItem
   ├─ elevated：固定脚本 + -EncodedCommand + RunAs，合并执行白名单动作
   └─ migrator：robocopy 复制 → 校验 → 改名 → fs.symlink(junction) → 台账
```

### 2.1 文件布局

```text
plugins/disk-cleaner/
├── manifest.json                 # permissions: [{ "capability": "disk.clean" }]
└── src/                          # 概览 / 垃圾清理 / 大文件 / 迁移建议 / 历史与回滚

packages/plugin-sdk/src/types.ts  # 新增 'disk.clean' 能力和相关类型
packages/plugin-sdk/src/index.ts  # 新增 diskCleaner.* 封装

apps/host/src/main/services/disk-cleaner/
├── rules.ts            # 规则库（纯 TS）
├── advisor.ts          # 大文件建议（纯 TS）
├── path-guard.ts       # 保护名单、链接检测、删除前复核（纯 TS）
├── scanner-worker.ts   # 扫描 Worker
├── elevated.ts         # 提权动作白名单与固定脚本
├── migrator.ts         # 迁移状态机、台账、启动时恢复
├── service.ts          # 任务互斥、宿主确认框、事件推送
└── ipc.ts              # IPC 注册，由 bridge.ts 调用（bridge.ts 已超过 1000 行，不再往里加）
```

`rules.ts`、`advisor.ts`、`path-guard.ts`、`migrator.ts` 的核心逻辑不依赖 Electron，用 `node --test` 直接测。扫描 Worker 沿用 `mcp/tesseract-worker.ts` 的 `worker_threads` 写法。

### 2.2 IPC 契约（`plugin:disk-cleaner:*`）

| 动作 | 参数 | 约束 |
| :--- | :--- | :--- |
| `get-drive-overview` | 无 | 只读。返回各盘容量、剩余空间、文件系统、是否固定盘 |
| `start-scan` / `cancel-scan` | 大文件阈值（默认 100 MB，最小 10 MB） | 同时只允许一个扫描。返回 `scanId` |
| `clean-items` | `{ ruleIds }` 或 `{ scanId, indices, mode: 'trash' \| 'permanent' }` | 不接受路径字符串。`scanId` 10 分钟后失效 |
| `clean-elevated` | `{ actionIds }` | 只接受白名单动作 ID |
| `list-migration-candidates` | 无 | 只读 |
| `run-migration` | `{ candidateId, targetDrive }` | 候选必须来自迁移白名单。目标盘见 5.1 预检 |
| `rollback-migration` / `cleanup-migration-backup` | `{ migrationId }` | 只能操作台账里的记录 |
| `open-in-explorer` | `{ scanId, index }` 或 `{ ruleId }` 或 `{ migrationId }` | 只打开宿主登记过的路径 |
| `open-system-setting` | `{ target }` | 固定白名单，如 `ms-settings:storagesense`、`ms-settings:appsfeatures` |
| `get-history` | 无 | 只读 |
| 事件 `scan-progress` / `task-progress` | — | 宿主推送到发起任务的插件页面 |

写操作（清理、提权、迁移、回滚、删除备份）同一时间只允许一个，可以和扫描并行；正在处理的路径会被锁住。

---

## 3. 规则库

### 3.1 规则结构

```ts
interface CleanRule {
  id: string                       // 'browser.chrome.cache'
  name: string                     // 'Chrome 网页缓存'
  category: 'system' | 'browser' | 'im' | 'dev' | 'app'
  paths: string[]                  // 支持 %LOCALAPPDATA% 等环境变量和 * 通配
  risk: 'safe' | 'caution' | 'migrate' | 'protected'
  clean:
    | { kind: 'contents'; olderThanDays?: number }
    | { kind: 'command'; exe: string; args: string[]; fallback?: 'contents' }
    | { kind: 'elevated'; action: ElevatedActionId }
    | { kind: 'guide'; steps: string[]; openTarget?: string }
  lockedBy?: string[]              // 这些进程运行时禁止勾选，并提示先关闭
  reason: string                   // 中文：这是什么、删了会怎样、会不会重新生成
  migrate?: MigrateTemplate
}
```

执行约定：

- 被占用的文件跳过，结果里列出跳过的文件和原因。
- `command` 类：先用 `where.exe` 确认程序存在，再用 `spawn` 参数数组直接启动（不经过 shell），超时 5 分钟。程序不存在时按 `fallback` 清空目录，没有 `fallback` 就标为不可用。
- 所有路径删除前经过 `path-guard`（第 6 节）。
- 第三方软件路径发布前必须在真机上逐条核对（第 8.2 节）。

### 3.2 首版规则清单

**系统（普通权限）**

| 清理项 | 风险 | 方式 |
| :--- | :--- | :--- |
| 用户临时目录 `%TEMP%` | 安全 | 只删 1 天前的文件 |
| `%LOCALAPPDATA%\CrashDumps`、`%LOCALAPPDATA%\Microsoft\Windows\WER` | 安全 | 清空内容 |
| 显卡着色器缓存（`D3DSCache`、NVIDIA/AMD 缓存） | 安全 | 清空内容 |
| 缩略图缓存 `thumbcache_*.db` | 安全 | 资源管理器占用时跳过 |
| 回收站 | 谨慎 | 按盘符分别清空，先列出各盘占用 |

**系统（需要 UAC，勾选项合并为一次提权）**

| 动作 ID | 清理项 | 风险 | 方式 |
| :--- | :--- | :--- | :--- |
| `windows-temp` | `C:\Windows\Temp` | 安全 | 只删 1 天前的文件 |
| `memory-dumps` | `C:\Windows\MEMORY.DMP`、`C:\Windows\Minidump` | 安全 | 删除 |
| `windows-update-download` | `C:\Windows\SoftwareDistribution\Download` | 谨慎 | 停止 `wuauserv` → 删除 → 启动 |
| `delivery-optimization` | 传递优化缓存 | 安全 | `Delete-DeliveryOptimizationCache -Force` |
| `component-cleanup` | WinSxS 旧组件 | 谨慎 | `DISM /Online /Cleanup-Image /StartComponentCleanup`，提示耗时较长 |
| `hibernate-off` | `hiberfil.sys` | 谨慎 | `powercfg /h off`，确认框写明"快速启动"会同时关闭 |

**只给指引或永不清理**

| 项 | 处理 |
| :--- | :--- |
| `Windows.old`、系统还原点 | 打开 `ms-settings:storagesense` 并给出步骤 |
| `C:\Windows\Installer` | 系统保护，永不清理（删除会导致软件无法卸载或修复） |
| `C:\Windows\Prefetch` | 不清理（腾出空间很少，还会拖慢启动） |

**浏览器（Chrome / Edge / Brave / Firefox，每个用户配置都扫）**

- 只清 `Cache`、`Code Cache`、`GPUCache`（Firefox 为 `cache2`），风险为安全，`lockedBy` 为对应浏览器进程。
- 永不清理 Cookie、历史记录、保存的密码、站点离线数据。

**聊天软件（微信 / QQ / 钉钉 / 飞书）**

- 只清明确的缓存目录（缩略图、临时文件），风险为谨慎，软件必须先关闭。
- 用户收发的文件、图片、视频永不自动删除：只显示占用，并给出软件内"设置 → 文件管理 → 更改位置"的迁移指引。

**开发工具**

| 清理项 | 风险 | 方式 |
| :--- | :--- | :--- |
| npm 缓存 | 安全 | `npm cache clean --force`，回退为清空 `%LOCALAPPDATA%\npm-cache` |
| yarn / pip / uv 缓存 | 安全 | `yarn cache clean` / `pip cache purge` / `uv cache clean`，均可回退为清空目录 |
| pnpm 存储 | 安全 | `pnpm store prune`（只删没有项目在用的包），不回退 |
| Gradle `caches` | 安全 | `lockedBy` Gradle 后台进程，提示 `gradle --stop` |
| Gradle `wrapper/dists` 旧版本 | 谨慎 | 按版本列出，逐个勾选 |
| Maven 下载残留 `*.lastUpdated` | 安全 | 删除这些文件 |
| Maven `.m2\repository` 整库 | 谨慎（优先迁移） | 删除前提示其中可能有本地 `mvn install` 生成的包 |
| NuGet / Go / Conda 缓存 | 谨慎 | `dotnet nuget locals all --clear` / `go clean -modcache` / `conda clean -a -y` |
| Cargo 下载缓存 `~/.cargo/registry/cache` | 谨慎 | 清空内容（Cargo 没有内置清理命令，删除后按需重新下载） |
| VS Code `Cache`、`CachedData`、`CachedExtensionVSIXs` | 安全 | VS Code 必须先关闭 |
| JetBrains `caches`、旧版本 IDE 配置目录 | 安全 / 谨慎 | IDE 必须先关闭，旧版本目录逐个确认 |
| 闲置 `node_modules`（C 盘用户目录下，90 天未修改） | 谨慎 | 按项目列出，逐个勾选 |
| HuggingFace、Ollama 模型、Android 模拟器镜像 | 迁移 | 不建议删除 |
| Docker / WSL 虚拟磁盘 | 只给指引 | 先在软件内清理，再压缩虚拟磁盘或整体迁移（第 5 节） |

---

## 4. 大文件建议

扫描分两阶段：

1. **规则路径扫描**：只统计第 3 节规则涉及的目录，几秒内给出可清理总量。
2. **全盘扫描**：后台遍历 C 盘，产出大于阈值的文件 Top 200 和目录占用树。显示进度、可以取消；切换标签页或重载插件不中断。

扫描约束：

- 不进入符号链接和目录联接（Node 在 Windows 上把联接识别为符号链接），避免重复计算和死循环。
- 跳过 OneDrive 根目录（`%OneDrive%`、`%OneDriveCommercial%`、`%OneDriveConsumer%`）。`fs.stat` 拿不到实际占盘大小，只在云端的文件会按完整大小显示，造成误报。
- 对 Top N 候选，用一次 PowerShell 批量查询文件属性，过滤掉只在云端（`RecallOnDataAccess` / `Offline`）的文件。
- 无权访问的目录跳过，计入"无法访问"统计。
- 只用最后修改时间。Windows 默认不更新"最后访问时间"，不可靠。

判断顺序，命中第一条即停：

1. **系统保护名单**（第 6 节）→ "系统保护"，只显示占用。位于 `Program Files` 下时提示去 `ms-settings:appsfeatures` 卸载。
2. **命中第 3 节规则** → 按规则处理。
3. **按类型判断**：

| 条件 | 分级 | 理由 |
| :--- | :--- | :--- |
| `.exe` / `.msi` / `.iso` / `.img` 在"下载"中且超过 30 天未修改 | 谨慎确认 | 安装包或镜像，装完通常不再需要 |
| 压缩包旁边有同名文件夹 | 谨慎确认 | 看起来已经解压过 |
| `.log` / `.dmp` / `.etl` / `.tmp` / `.bak` / `.old` | 谨慎确认 | 日志、转储或备份文件，通常可以删 |
| 视频、照片、文档、音乐 | 建议迁移 | 个人资料，绝不建议删除 |
| `.vhdx` / `.vmdk` / `.qcow2` | 建议迁移 | 虚拟磁盘，按对应软件的官方方式迁移 |
| 位于 `AppData` 但没有规则 | 谨慎确认 | 显示所属厂商目录，建议在该软件内清理 |
| 其他 | 谨慎确认 | 只提供"在资源管理器中打开" |

每条建议输出 `{ level, reason, actions }`，`actions` 取自：进回收站、永久删除、迁移、在资源管理器中打开。

硬性约束："安全清理"只会出现在规则命中的缓存上；启发式判断最多给到"谨慎确认"；个人资料类型永远不会出现删除建议。

---

## 5. 迁移

### 5.1 三类迁移

| 类型 | 适用对象 | 首版做法 |
| :--- | :--- | :--- |
| 目录联接 | `.m2`、`.gradle`、npm/pnpm/pip/uv 缓存、HuggingFace、Ollama 模型、Android 模拟器镜像 | 自动执行，可一键回滚 |
| 系统文件夹重定向 | 下载、文档、桌面、图片、视频 | 只给指引：打开文件夹，引导使用"属性 → 位置 → 移动"。自动化（`SHSetKnownFolderPath`）留到第二版 |
| 专有软件 | 微信、QQ、钉钉、Docker Desktop、WSL | 只给指引或官方命令。Docker：设置里改磁盘镜像位置。WSL：`wsl --manage <发行版> --move <目录>`，旧版 WSL 用 `--export` / `--import` |

开发工具的官方位置配置（`GRADLE_USER_HOME`、`OLLAMA_MODELS`、`HF_HOME`、Maven `localRepository`、`npm config set cache`、`pnpm config set store-dir`、`PIP_CACHE_DIR`）作为备选方案展示。默认用目录联接，因为 IDE 内置工具也能透明使用新位置，且回滚方式统一。

目标盘预检（所有自动迁移都要过）：

- 本地固定盘，文件系统为 NTFS 或 ReFS，且不是 C 盘（排除 U 盘、网络盘、FAT32、exFAT）。
- 剩余空间 ≥ 源大小 × 1.2 + 2 GB。
- 源目录在迁移白名单里，且本身不是链接。
- 目标路径不存在或为空目录。
- 规则 `lockedBy` 中的进程没有运行。

### 5.2 目录联接迁移流程

每一步执行前先写入台账 `userData/plugin-data/disk-cleaner/migrations.json`（写临时文件后原子替换）。

| 步骤 | 状态 | 动作 | 失败时 |
| :--- | :--- | :--- | :--- |
| 0 | `planned` | 预检（5.1） | 拒绝并说明原因 |
| 1 | `copying` | `robocopy <源> <目标> /E /COPY:DAT /DCOPY:DAT /XJ /R:1 /W:1 /NP`，参数数组启动，退出码小于 8 为成功 | 删除已复制的副本 |
| 2 | `copied` | 核对文件数和总字节数，随机抽查 20 个文件的 SHA-256 | 删除副本 |
| 3 | `renamed` | 源目录改名为 `<源>.djbak-<时间戳>`。有文件被占用时改名失败，兼作占用检测 | 删除副本，原目录不变 |
| 4 | `linked` | `fs.symlink(<目标>, <源>, 'junction')`，通过联接写入并读回测试文件 | 删除联接，备份改回原名，删除副本 |
| 5 | `pending-cleanup` | 迁移已生效，C 盘备份仍在，空间尚未腾出 | — |
| 6 | `done` | 用户确认后删除备份，空间腾出。7 天后提醒一次 | — |

### 5.3 回滚

- 备份还在：删除联接本身（只删链接，严禁递归删除），备份改回原名，状态记为 `rolled-back`。
- 备份已删：把目标盘数据 robocopy 到 `<源>.djrestore`，校验后删除联接，改名为 `<源>`。目标盘上的数据保留，由用户自行处理。

### 5.4 启动时恢复

宿主启动时读取台账：

| 停留状态 | 处理 |
| :--- | :--- |
| `planned` / `copying` / `copied` | 删除副本，状态记为 `rolled-back` |
| `renamed` | 联接不存在：备份改回原名，删除副本 |
| `linked` | 检查联接指向和可读写性；正常则进入 `pending-cleanup`，异常则按 5.3 回滚 |

恢复结果写入历史，插件打开时提示用户。

---

## 6. 安全防护

每次删除前，宿主依次检查：

1. **只认宿主登记过的内容**：缓存项只能传规则 ID，大文件只能传 `scanId + 序号`，不接受插件传来的路径字符串。扫描结果保存在宿主内存，10 分钟后失效。
2. **路径规范化后查保护名单**：用 `realpath` 规范化，统一大小写，去掉 `\\?\` 前缀。保护名单：`C:\Windows`、`C:\Program Files`、`C:\Program Files (x86)`、`C:\ProgramData\Microsoft`、`System Volume Information`、`$Recycle.Bin`（只能通过清空回收站处理）、`pagefile.sys`、`swapfile.sys`、`hiberfil.sys`、`C:\Users\*` 各用户根目录本身、豆角自己的 `userData`。例外只有第 3.2 节的提权白名单动作。
3. **不跟随任何链接**：递归删除使用自写遍历，每层先 `lstat`，遇到链接只删链接本身。不使用 `fs.rm({ recursive: true })`。
4. **删除前复核**：重新检查大小、修改时间、是否为链接，不一致则跳过并标为"文件已变化"。
5. **宿主原生确认框**：永久删除、提权、迁移、删除迁移备份，由宿主 `dialog.showMessageBox` 汇总条数、总大小和风险最高的 3 项。插件 UI 无法绕过。

提权：

- 脚本内容写死在宿主代码中，通过 `Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile -NonInteractive -EncodedCommand <base64>'` 内联传入。不在 `%TEMP%` 写任何 `.ps1` 或参数文件，防止同用户的其他程序在 UAC 弹窗前篡改脚本。
- 一次提权只执行一批动作 ID。结果写入 `userData` 下的结果文件，宿主按格式校验后读取。
- 用户取消 UAC 弹窗时返回"用户取消"，不算错误。

权限：

- `plugin-policy.ts` 注册 `disk-cleaner` 系列 IPC，要求 `disk.clean` 能力，并限定插件 ID 为 `disk-cleaner`、发布者为 `doujiao-official`（做法同 `time-album` 的专属限制）。

日志：

- 每次操作追加一行到 `plugin-data/disk-cleaner/history.jsonl`：时间、规则 ID 或动作 ID、条数、实际腾出的空间、跳过的文件及原因。只存本机。

---

## 7. 界面

| 页面 | 内容 |
| :--- | :--- |
| 概览 | 各盘容量条；C 盘占用分布（系统 / 应用 / 缓存 / 用户文件 / 其他）；"一键扫描"；扫完后显示可安全清理、建议迁移、需谨慎确认三个总量 |
| 垃圾清理 | 按系统 / 浏览器 / 聊天 / 开发分组，每项显示大小、风险标签，展开看中文理由。默认只勾选安全项。提权项带盾牌图标。相关进程运行时显示"请先关闭 X"并禁止勾选 |
| 大文件 | "文件 Top 200"和"目录占用树"两个视图，可按分级、类型、修改时间筛选。每行：进回收站、永久删除、迁移、打开位置 |
| 迁移建议 | 卡片按可腾出空间排序，分三类。点"迁移"弹出抽屉：选目标盘（默认推荐剩余空间最大的合格盘）→ 预检结果 → 步骤进度 |
| 历史与回滚 | 清理记录；迁移台账（状态、回滚、删除 C 盘备份）；启动恢复结果 |

- 清理后显示的腾出空间，由清理前后 `fs.statfs` 得到的 C 盘剩余空间相减得出。与估算差距大时说明可能原因：回收站、文件被占用、文件属于其他用户。
- 首次使用显示简短说明：哪些内容插件绝不自动删除；回收站不腾出空间。

---

## 8. 测试与验证

### 8.1 自动化测试

沿用 `apps/host/tests/*.test.mjs`，直接导入 `.ts`，在临时目录造数据。Windows 上不需要管理员即可创建目录联接，链接相关用例可本地运行。

| 测试文件 | 覆盖内容 |
| :--- | :--- |
| `disk-cleaner-path-guard.test.mjs` | 大小写、`\\?\` 前缀、`..`、尾部点和空格、8.3 短名、UNC 路径都被保护名单拦截；不跟随联接和符号链接；复核发现变化时跳过 |
| `disk-cleaner-rules.test.mjs` | 环境变量与通配符展开；天数过滤；被占用文件跳过；程序不存在时的 `fallback`；所有规则都有中文理由和合法风险等级 |
| `disk-cleaner-advisor.test.mjs` | 第 4 节判断表每行一个用例；个人资料永不出现删除建议；启发式结果不出现"安全清理" |
| `disk-cleaner-scanner.test.mjs` | 跳过链接和不可访问目录；Top N 与目录汇总正确；可取消；定期推送进度 |
| `disk-cleaner-migrator.test.mjs` | 两个临时目录之间完整迁移；每一步注入失败后回滚，结果与迁移前一致；模拟崩溃后启动恢复；占用时第 3 步失败且原目录不变；回滚只删链接不删目标数据 |
| `disk-cleaner-policy.test.mjs` | 其他插件调用被拒；传路径字符串被拒；过期 `scanId` 被拒；未登记的提权动作 ID 被拒 |

### 8.2 真机验证（交付前逐项勾选）

- [ ] Windows 11 上装好微信、QQ、钉钉、飞书、Chrome、Edge、Firefox、VS Code、IDEA、Docker Desktop、WSL、Maven、Gradle、npm、pnpm、pip，逐条核对规则路径和 `lockedBy` 进程名。
- [ ] 记录规则路径扫描和全盘扫描的实际耗时、文件数。
- [ ] UAC 确认与取消两条路径都走通；每个提权动作单独执行一次。
- [ ] 迁移 `.m2` 到 D 盘后 IDEA 能构建；回滚后能构建；删除备份后能构建。
- [ ] 迁移过程中强制结束豆角进程，重启后自动恢复正确。
- [ ] OneDrive 开启"文件按需"时，大文件列表不出现只在云端的文件。
