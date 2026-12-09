import { spawn } from 'node:child_process'
import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import type {
  DiskCleanCategory,
  DiskCleanElevatedActionId,
  DiskCleanRisk,
  DiskCleanSystemSettingTarget,
  DiskMigrationKind,
} from '@doujiao/plugin-sdk'

export type RuleCleanSpec =
  | { kind: 'contents'; olderThanDays?: number; filePattern?: string }
  | { kind: 'command'; exe: string; args: string[]; fallback?: 'contents' }
  | { kind: 'elevated'; action: DiskCleanElevatedActionId }
  | { kind: 'recycle-bin' }
  | { kind: 'guide'; steps: string[]; openTarget?: DiskCleanSystemSettingTarget }

export interface MigrationTemplate {
  id: string
  name: string
  kind: DiskMigrationKind
  sourcePattern: string
  targetSubdir: string
  lockedBy?: string[]
  reason: string
  officialConfigHint?: string
  guideSteps?: string[]
  guideCommand?: string
}

export interface CleanRule {
  id: string
  name: string
  category: DiskCleanCategory
  paths: string[]
  risk: DiskCleanRisk
  clean: RuleCleanSpec
  lockedBy?: string[]
  reason: string
  migrateId?: string
  /** 标记由扫描器特殊发现（如闲置 node_modules、旧版 IDE） */
  specialDetector?: 'idle-node-modules' | 'jetbrains-old-versions'
}

export const CLEAN_RULES: CleanRule[] = [
  // ==================== 系统（普通权限） ====================
  {
    id: 'system.user-temp',
    name: '用户临时目录 (%TEMP%)',
    category: 'system',
    paths: ['%TEMP%'],
    risk: 'safe',
    clean: { kind: 'contents', olderThanDays: 1 },
    reason: '程序运行与安装时生成的临时文件，仅删除超过 1 天的旧文件，正在使用的文件自动跳过。',
  },
  {
    id: 'system.crash-dumps',
    name: '应用崩溃转储 (CrashDumps)',
    category: 'system',
    paths: ['%LOCALAPPDATA%\\CrashDumps'],
    risk: 'safe',
    clean: { kind: 'contents' },
    reason: '应用程序崩溃时自动留下的调试转储文件，普通用户排查完后可安全删除。',
  },
  {
    id: 'system.wer',
    name: 'Windows 错误报告缓存 (WER)',
    category: 'system',
    paths: [
      '%LOCALAPPDATA%\\Microsoft\\Windows\\WER\\ReportQueue',
      '%LOCALAPPDATA%\\Microsoft\\Windows\\WER\\ReportArchive',
    ],
    risk: 'safe',
    clean: { kind: 'contents' },
    reason: 'Windows 错误报告收集的历史诊断报告，删除不影响系统运行。',
  },
  {
    id: 'system.shader-cache',
    name: '显卡着色器缓存 (DirectX / NVIDIA / AMD)',
    category: 'system',
    paths: [
      '%LOCALAPPDATA%\\D3DSCache',
      '%LOCALAPPDATA%\\NVIDIA\\DXCache',
      '%LOCALAPPDATA%\\NVIDIA\\GLCache',
      '%LOCALAPPDATA%\\AMD\\DxCache',
      '%LOCALAPPDATA%\\AMD\\GLCache',
    ],
    risk: 'safe',
    clean: { kind: 'contents' },
    reason: '游戏与图形程序预编译的着色器缓存，清理后下次启动会自动重新生成。',
  },
  {
    id: 'system.thumbnails',
    name: '资源管理器缩略图缓存',
    category: 'system',
    paths: ['%LOCALAPPDATA%\\Microsoft\\Windows\\Explorer'],
    risk: 'safe',
    clean: { kind: 'contents', filePattern: '^thumbcache_.*\\.db$' },
    reason: '文件夹图片和视频预览生成的缩略图数据库，删后会自动重建，被资源管理器占用时自动跳过。',
  },
  {
    id: 'system.recycle-bin',
    name: '回收站',
    category: 'system',
    paths: [],
    risk: 'caution',
    clean: { kind: 'recycle-bin' },
    reason: '回收站中仍占用各磁盘空间的已删文件，清空后将无法还原，请确认无需恢复。',
  },

  // ==================== 系统（需要 UAC，合并为一次提权） ====================
  {
    id: 'elevated.windows-temp',
    name: '系统临时目录 (Windows\\Temp)',
    category: 'system',
    paths: ['%SystemRoot%\\Temp'],
    risk: 'safe',
    clean: { kind: 'elevated', action: 'windows-temp' },
    reason: '系统服务与安装程序产生的临时文件，仅删除超过 1 天的文件，需要管理员权限。',
  },
  {
    id: 'elevated.memory-dumps',
    name: '系统蓝屏内存转储',
    category: 'system',
    paths: ['%SystemRoot%\\MEMORY.DMP', '%SystemRoot%\\Minidump'],
    risk: 'safe',
    clean: { kind: 'elevated', action: 'memory-dumps' },
    reason: '系统蓝屏时保存的内存转储，单文件常达数 GB，无需排查故障时可安全清理。',
  },
  {
    id: 'elevated.windows-update-download',
    name: 'Windows 更新下载缓存',
    category: 'system',
    paths: ['%SystemRoot%\\SoftwareDistribution\\Download'],
    risk: 'caution',
    clean: { kind: 'elevated', action: 'windows-update-download' },
    reason: '已下载的 Windows 更新安装包残留，清理时会短暂停止再重启更新服务。',
  },
  {
    id: 'elevated.delivery-optimization',
    name: 'Windows 传递优化缓存',
    category: 'system',
    paths: ['%SystemRoot%\\ServiceProfiles\\NetworkService\\AppData\\Local\\Microsoft\\Windows\\DeliveryOptimization\\Cache'],
    risk: 'safe',
    clean: { kind: 'elevated', action: 'delivery-optimization' },
    reason: '微软商店和系统更新用于局域网分发的缓存文件，调用系统命令安全清空。',
  },
  {
    id: 'elevated.component-cleanup',
    name: 'WinSxS 旧版系统组件',
    category: 'system',
    paths: [],
    risk: 'caution',
    clean: { kind: 'elevated', action: 'component-cleanup' },
    reason: '通过 DISM 清理已取代的旧系统组件版本，耗时较长（数分钟），执行后无法卸载旧补丁。',
  },
  {
    id: 'elevated.hibernate-off',
    name: '休眠文件 (hiberfil.sys)',
    category: 'system',
    paths: ['%SystemDrive%\\hiberfil.sys'],
    risk: 'caution',
    clean: { kind: 'elevated', action: 'hibernate-off' },
    reason: '关闭休眠功能释放数 GB 空间，注意：此操作会同时关闭 Windows「快速启动」。',
  },

  // ==================== 系统（指引 / 永不清理） ====================
  {
    id: 'system.windows-old',
    name: '旧版 Windows (Windows.old) 与还原点',
    category: 'system',
    paths: ['%SystemDrive%\\Windows.old'],
    risk: 'caution',
    clean: {
      kind: 'guide',
      openTarget: 'ms-settings:storagesense',
      steps: [
        '点击「打开存储感知」进入 Windows 系统存储设置。',
        '进入「临时文件」，勾选「以前的 Windows 安装」后点击删除文件。',
        '如需缩减系统还原点占用，可在「系统属性 → 系统保护 → 配置」中调整上限。',
      ],
    },
    reason: '升级系统留下的回滚备份，必须由 Windows 自带存储感知清理，避免权限残留。',
  },
  {
    id: 'system.windows-installer',
    name: 'Windows Installer 缓存',
    category: 'system',
    paths: ['%SystemRoot%\\Installer'],
    risk: 'protected',
    clean: {
      kind: 'guide',
      steps: ['此目录存放已安装软件的卸载与修复元数据，严禁手动删除。'],
    },
    reason: '系统保护目录：删除会导致已安装软件无法卸载、更新或修复。',
  },
  {
    id: 'system.prefetch',
    name: 'Windows 预读取目录 (Prefetch)',
    category: 'system',
    paths: ['%SystemRoot%\\Prefetch'],
    risk: 'protected',
    clean: {
      kind: 'guide',
      steps: ['Prefetch 占用很小且用于加速程序冷启动，无需清理。'],
    },
    reason: '系统保护目录：占用极少且清理后会拖慢程序启动速度。',
  },

  // ==================== 浏览器 ====================
  {
    id: 'browser.chrome.cache',
    name: 'Chrome 网页与 GPU 缓存',
    category: 'browser',
    paths: [
      '%LOCALAPPDATA%\\Google\\Chrome\\User Data\\*\\Cache\\Cache_Data',
      '%LOCALAPPDATA%\\Google\\Chrome\\User Data\\*\\Code Cache',
      '%LOCALAPPDATA%\\Google\\Chrome\\User Data\\*\\GPUCache',
    ],
    risk: 'safe',
    clean: { kind: 'contents' },
    lockedBy: ['chrome.exe'],
    reason: 'Chrome 网页静态资源与着色器缓存，不影响 Cookie、密码、书签和历史记录。',
  },
  {
    id: 'browser.edge.cache',
    name: 'Edge 网页与 GPU 缓存',
    category: 'browser',
    paths: [
      '%LOCALAPPDATA%\\Microsoft\\Edge\\User Data\\*\\Cache\\Cache_Data',
      '%LOCALAPPDATA%\\Microsoft\\Edge\\User Data\\*\\Code Cache',
      '%LOCALAPPDATA%\\Microsoft\\Edge\\User Data\\*\\GPUCache',
    ],
    risk: 'safe',
    clean: { kind: 'contents' },
    lockedBy: ['msedge.exe'],
    reason: 'Edge 网页资源缓存，不影响登录状态、密码与收藏夹，清理前请先关闭 Edge。',
  },
  {
    id: 'browser.brave.cache',
    name: 'Brave 网页与 GPU 缓存',
    category: 'browser',
    paths: [
      '%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\User Data\\*\\Cache\\Cache_Data',
      '%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\User Data\\*\\Code Cache',
      '%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\User Data\\*\\GPUCache',
    ],
    risk: 'safe',
    clean: { kind: 'contents' },
    lockedBy: ['brave.exe'],
    reason: 'Brave 浏览器网页与脚本缓存，删除不影响个人配置和书签。',
  },
  {
    id: 'browser.firefox.cache',
    name: 'Firefox 网页缓存 (cache2)',
    category: 'browser',
    paths: ['%LOCALAPPDATA%\\Mozilla\\Firefox\\Profiles\\*\\cache2'],
    risk: 'safe',
    clean: { kind: 'contents' },
    lockedBy: ['firefox.exe'],
    reason: 'Firefox 网页离线缓存目录，删除不影响书签、历史与密码。',
  },

  // ==================== 聊天软件 ====================
  {
    id: 'im.wechat.cache',
    name: '微信临时与缩略图缓存',
    category: 'im',
    paths: [
      '%APPDATA%\\Tencent\\WeChat\\xweb\\cache',
      '%USERPROFILE%\\Documents\\WeChat Files\\*\\FileStorage\\Cache',
    ],
    risk: 'caution',
    clean: { kind: 'contents' },
    lockedBy: ['WeChat.exe', 'Weixin.exe'],
    reason: '微信内嵌浏览器与临时缩略图缓存，不触碰聊天收发的文件、图片与视频。',
  },
  {
    id: 'im.wechat.files',
    name: '微信聊天文件与媒体目录',
    category: 'im',
    paths: ['%USERPROFILE%\\Documents\\WeChat Files'],
    risk: 'migrate',
    migrateId: 'migrate.wechat',
    clean: {
      kind: 'guide',
      steps: [
        '打开微信客户端 → 左下角「设置」→「文件管理」。',
        '点击「更改」选择非 C 盘目录，微信会自动迁移历史聊天文件。',
        '也可在「存储空间管理」内按会话清理不需要的缓存和视频。',
      ],
    },
    reason: '包含你收发的聊天文件、图片和视频，本插件永不自动删除，请通过微信官方设置迁移到其他盘。',
  },
  {
    id: 'im.qq.cache',
    name: 'QQ 临时缓存',
    category: 'im',
    paths: [
      '%APPDATA%\\Tencent\\QQ\\Temp',
      '%LOCALAPPDATA%\\Tencent\\QQNT\\Cache',
    ],
    risk: 'caution',
    clean: { kind: 'contents' },
    lockedBy: ['QQ.exe'],
    reason: 'QQ 运行产生的临时缓存文件，不删除聊天收发的个人文件，清理前请先退出 QQ。',
  },
  {
    id: 'im.qq.files',
    name: 'QQ 聊天数据与文件目录',
    category: 'im',
    paths: ['%USERPROFILE%\\Documents\\Tencent Files'],
    risk: 'migrate',
    migrateId: 'migrate.qq',
    clean: {
      kind: 'guide',
      steps: [
        '打开 QQ →「设置」→「存储管理」→「文件管理」。',
        '更改个人文件夹保存位置到 D 盘或其他数据盘。',
      ],
    },
    reason: '包含 QQ 聊天记录与接收文件，永不自动删除，请通过 QQ 内置设置迁移位置。',
  },
  {
    id: 'im.dingtalk.cache',
    name: '钉钉缓存目录',
    category: 'im',
    paths: ['%APPDATA%\\DingTalk\\cache', '%LOCALAPPDATA%\\DingTalk\\Cache'],
    risk: 'caution',
    clean: { kind: 'contents' },
    lockedBy: ['DingTalk.exe'],
    reason: '钉钉界面与媒体缓存，不删除工作文档，清理前请先退出钉钉。',
  },
  {
    id: 'im.feishu.cache',
    name: '飞书缓存目录',
    category: 'im',
    paths: ['%APPDATA%\\LarkShell\\Cache', '%LOCALAPPDATA%\\Feishu\\Cache'],
    risk: 'caution',
    clean: { kind: 'contents' },
    lockedBy: ['Feishu.exe', 'Lark.exe'],
    reason: '飞书客户端网页与图片缓存，不删除本地下载文件，清理前请先退出飞书。',
  },

  // ==================== 开发工具 ====================
  {
    id: 'dev.npm.cache',
    name: 'npm 包缓存',
    category: 'dev',
    paths: ['%LOCALAPPDATA%\\npm-cache', '%APPDATA%\\npm-cache'],
    risk: 'safe',
    clean: { kind: 'command', exe: 'npm', args: ['cache', 'clean', '--force'], fallback: 'contents' },
    migrateId: 'dev.npm.cache',
    reason: 'npm 下载依赖时保留的压缩包缓存，清理后安装依赖会重新从源拉取。',
  },
  {
    id: 'dev.yarn.cache',
    name: 'Yarn 包缓存',
    category: 'dev',
    paths: ['%LOCALAPPDATA%\\Yarn\\Cache'],
    risk: 'safe',
    clean: { kind: 'command', exe: 'yarn', args: ['cache', 'clean'], fallback: 'contents' },
    reason: 'Yarn 全局包缓存，清理后按需重新下载，不影响已有项目的 node_modules。',
  },
  {
    id: 'dev.pip.cache',
    name: 'Python pip 缓存',
    category: 'dev',
    paths: ['%LOCALAPPDATA%\\pip\\Cache'],
    risk: 'safe',
    clean: { kind: 'command', exe: 'pip', args: ['cache', 'purge'], fallback: 'contents' },
    migrateId: 'dev.pip.cache',
    reason: 'pip 下载的 wheel 与源码包缓存，删除不影响已安装的 Python 环境。',
  },
  {
    id: 'dev.uv.cache',
    name: 'Python uv 缓存',
    category: 'dev',
    paths: ['%LOCALAPPDATA%\\uv\\cache'],
    risk: 'safe',
    clean: { kind: 'command', exe: 'uv', args: ['cache', 'clean'], fallback: 'contents' },
    migrateId: 'dev.uv.cache',
    reason: 'uv 包管理器下载与构建缓存，可安全清理或迁移至其他盘。',
  },
  {
    id: 'dev.pnpm.store',
    name: 'pnpm 无引用包修剪',
    category: 'dev',
    paths: ['%LOCALAPPDATA%\\pnpm\\store'],
    risk: 'safe',
    clean: { kind: 'command', exe: 'pnpm', args: ['store', 'prune'] },
    migrateId: 'dev.pnpm.store',
    reason: '调用 pnpm store prune 仅清理已无任何项目引用的孤立依赖包，不会破坏现有项目。',
  },
  {
    id: 'dev.gradle.caches',
    name: 'Gradle 构建缓存 (caches)',
    category: 'dev',
    paths: ['%USERPROFILE%\\.gradle\\caches'],
    risk: 'safe',
    clean: { kind: 'contents' },
    lockedBy: ['java.exe'],
    migrateId: 'dev.gradle.caches',
    reason: 'Gradle 依赖与转换缓存，常占数 GB。清理前建议先执行 gradle --stop 停止守护进程。',
  },
  {
    id: 'dev.gradle.wrapper',
    name: 'Gradle Wrapper 旧版本发行包',
    category: 'dev',
    paths: ['%USERPROFILE%\\.gradle\\wrapper\\dists'],
    risk: 'caution',
    clean: { kind: 'contents' },
    lockedBy: ['java.exe'],
    reason: '不同项目下载的历史 Gradle 发行版本，清空后构建时会自动重下当前项目所需版本。',
  },
  {
    id: 'dev.maven.last-updated',
    name: 'Maven 下载失败残留 (*.lastUpdated)',
    category: 'dev',
    paths: ['%USERPROFILE%\\.m2\\repository'],
    risk: 'safe',
    clean: { kind: 'contents', filePattern: '\\.lastUpdated$' },
    reason: '仅删除 Maven 拉取依赖失败时留下的 .lastUpdated 标记文件，不触碰正常 jar 包。',
  },
  {
    id: 'dev.maven.repo',
    name: 'Maven 本地仓库 (.m2\\repository)',
    category: 'dev',
    paths: ['%USERPROFILE%\\.m2\\repository'],
    risk: 'caution',
    clean: { kind: 'contents' },
    migrateId: 'dev.maven.repo',
    reason: '包含历史拉取的依赖及本地 mvn install 生成的 SNAPSHOT 包，更建议迁移至其他盘而非直接清空。',
  },
  {
    id: 'dev.nuget.cache',
    name: '.NET NuGet 全局缓存',
    category: 'dev',
    paths: ['%USERPROFILE%\\.nuget\\packages'],
    risk: 'caution',
    clean: { kind: 'command', exe: 'dotnet', args: ['nuget', 'locals', 'all', '--clear'] },
    reason: 'NuGet 下载的 .NET 依赖包缓存，清空后下次还原项目会重新拉取。',
  },
  {
    id: 'dev.go.modcache',
    name: 'Go 模块缓存 (go modcache)',
    category: 'dev',
    paths: ['%USERPROFILE%\\go\\pkg\\mod'],
    risk: 'caution',
    clean: { kind: 'command', exe: 'go', args: ['clean', '-modcache'] },
    reason: 'Go 模块下载缓存，通过 go clean -modcache 安全清理只读依赖目录。',
  },
  {
    id: 'dev.conda.cache',
    name: 'Conda 包与索引缓存',
    category: 'dev',
    paths: ['%USERPROFILE%\\.conda\\pkgs', '%USERPROFILE%\\miniconda3\\pkgs', '%USERPROFILE%\\anaconda3\\pkgs'],
    risk: 'caution',
    clean: { kind: 'command', exe: 'conda', args: ['clean', '-a', '-y'] },
    reason: 'Conda 下载的 tarballs 与未引用包缓存，使用 conda clean -a -y 安全回收空间。',
  },
  {
    id: 'dev.cargo.cache',
    name: 'Cargo 下载缓存 (registry/cache)',
    category: 'dev',
    paths: ['%USERPROFILE%\\.cargo\\registry\\cache'],
    risk: 'caution',
    clean: { kind: 'contents' },
    reason: 'Rust Cargo 下载的 .crate 压缩包缓存，Cargo 无内置清理命令，删除后按需重新下载。',
  },
  {
    id: 'dev.vscode.cache',
    name: 'VS Code 缓存与扩展安装包',
    category: 'dev',
    paths: [
      '%APPDATA%\\Code\\Cache',
      '%APPDATA%\\Code\\CachedData',
      '%APPDATA%\\Code\\CachedExtensionVSIXs',
    ],
    risk: 'safe',
    clean: { kind: 'contents' },
    lockedBy: ['Code.exe'],
    reason: 'VS Code 界面缓存与已安装扩展的旧 VSIX 包，不删除设置和已装扩展，清理前请关闭 VS Code。',
  },
  {
    id: 'dev.jetbrains.cache',
    name: 'JetBrains IDE 索引与系统缓存',
    category: 'dev',
    paths: ['%LOCALAPPDATA%\\JetBrains\\*\\caches', '%LOCALAPPDATA%\\JetBrains\\*\\index'],
    risk: 'safe',
    clean: { kind: 'contents' },
    lockedBy: ['idea64.exe', 'webstorm64.exe', 'pycharm64.exe', 'goland64.exe', 'rider64.exe'],
    reason: 'JetBrains 系列 IDE 的索引与缓存目录，清理后重新打开项目会自动重建索引，清理前请关闭 IDE。',
  },
  {
    id: 'dev.jetbrains.old-configs',
    name: 'JetBrains 历史旧版本目录',
    category: 'dev',
    // specialDetector 规则的删除目标只能来自探测器结果：paths 故意置空，
    // 防止扫描无命中时消费端兜底展开原始路径误删全部版本目录
    paths: [],
    risk: 'caution',
    clean: { kind: 'contents' },
    lockedBy: ['idea64.exe', 'webstorm64.exe', 'pycharm64.exe', 'goland64.exe', 'rider64.exe'],
    specialDetector: 'jetbrains-old-versions',
    reason: '升级 JetBrains IDE 后遗留的旧大版本缓存目录，请确认不再使用对应旧版本。',
  },
  {
    id: 'dev.idle-node-modules',
    name: '闲置项目 node_modules（90 天未修改）',
    category: 'dev',
    // 同上：目标只能来自闲置探测器结果，绝不回退展开 %USERPROFILE%
    paths: [],
    risk: 'caution',
    clean: { kind: 'contents' },
    specialDetector: 'idle-node-modules',
    reason: 'C 盘用户目录下超过 90 天未修改的 node_modules 目录，删后随时可通过 npm/pnpm install 还原。',
  },
  {
    id: 'dev.huggingface.cache',
    name: 'HuggingFace 模型缓存',
    category: 'dev',
    paths: ['%USERPROFILE%\\.cache\\huggingface'],
    risk: 'migrate',
    migrateId: 'dev.huggingface.cache',
    clean: {
      kind: 'guide',
      steps: ['模型文件重新下载耗时极长，建议在「迁移建议」中使用一键目录联接迁移到非 C 盘，或设置环境变量 HF_HOME。'],
    },
    reason: '本地 AI 模型权重缓存，体积通常达数十 GB，建议迁移到其他数据盘而非删除。',
  },
  {
    id: 'dev.ollama.models',
    name: 'Ollama 本地大模型',
    category: 'dev',
    paths: ['%USERPROFILE%\\.ollama\\models'],
    risk: 'migrate',
    migrateId: 'dev.ollama.models',
    clean: {
      kind: 'guide',
      steps: ['建议先退出 Ollama，再在「迁移建议」中迁移至其他盘，或设置系统环境变量 OLLAMA_MODELS。'],
    },
    reason: 'Ollama 下载的大模型权重，建议迁移至空间充裕的数据盘。',
  },
  {
    id: 'dev.android.avd',
    name: 'Android 模拟器镜像 (.android\\avd)',
    category: 'dev',
    paths: ['%USERPROFILE%\\.android\\avd'],
    risk: 'migrate',
    migrateId: 'dev.android.avd',
    clean: {
      kind: 'guide',
      steps: ['建议关闭模拟器后在「迁移建议」中通过目录联接迁移至非 C 盘，或设置 ANDROID_AVD_HOME。'],
    },
    reason: 'Android 虚拟设备磁盘镜像，单镜像常占 5–20 GB，建议迁移而非直接删除。',
  },
  {
    id: 'dev.docker.wsl',
    name: 'Docker / WSL 虚拟磁盘 (.vhdx)',
    category: 'dev',
    paths: [
      '%LOCALAPPDATA%\\Docker\\wsl',
      '%LOCALAPPDATA%\\Packages\\*\\LocalState\\ext4.vhdx',
    ],
    risk: 'migrate',
    migrateId: 'migrate.docker',
    clean: {
      kind: 'guide',
      steps: [
        '先在终端执行 docker system prune -a 清理无用镜像与构建缓存（直接删容器数据不会自动缩小 vhdx）。',
        'Docker Desktop 可在 Settings → Resources → Disk image location 直接修改存放位置。',
        'WSL 发行版可执行：wsl --manage <发行版名> --move D:\\WSL\\<发行版名>（旧版 WSL 使用 --export 与 --import）。',
      ],
    },
    reason: '虚拟磁盘文件不会在删除内部数据后自动收缩，请通过官方设置移动或使用 WSL 命令迁移。',
  },
]

export const MIGRATION_TEMPLATES: MigrationTemplate[] = [
  // 1. 目录联接（受控一键迁移）
  {
    id: 'dev.maven.repo',
    name: 'Maven 本地仓库 (.m2\\repository)',
    kind: 'junction',
    sourcePattern: '%USERPROFILE%\\.m2\\repository',
    targetSubdir: 'DoujiaoMigrated\\m2-repository',
    lockedBy: ['java.exe', 'idea64.exe'],
    reason: 'Maven 依赖库动辄数 GB 且持续增长，使用目录联接迁移后 IDEA 与命令行均透明可用。',
    officialConfigHint: '也可在 ~/.m2/settings.xml 中配置 <localRepository> 指向新路径。',
  },
  {
    id: 'dev.gradle.caches',
    name: 'Gradle 缓存 (.gradle\\caches)',
    kind: 'junction',
    sourcePattern: '%USERPROFILE%\\.gradle\\caches',
    targetSubdir: 'DoujiaoMigrated\\gradle-caches',
    lockedBy: ['java.exe', 'idea64.exe'],
    reason: 'Gradle 缓存常年占据大量 C 盘空间，迁移前请先执行 gradle --stop。',
    officialConfigHint: '也可配置系统环境变量 GRADLE_USER_HOME。',
  },
  {
    id: 'dev.npm.cache',
    name: 'npm 缓存目录',
    kind: 'junction',
    sourcePattern: '%LOCALAPPDATA%\\npm-cache',
    targetSubdir: 'DoujiaoMigrated\\npm-cache',
    reason: 'npm 全局缓存可无缝迁移到其他数据盘，保留离线加速能力。',
    officialConfigHint: '也可执行 npm config set cache D:\\npm-cache。',
  },
  {
    id: 'dev.pnpm.store',
    name: 'pnpm 全局内容寻址仓库',
    kind: 'junction',
    sourcePattern: '%LOCALAPPDATA%\\pnpm\\store',
    targetSubdir: 'DoujiaoMigrated\\pnpm-store',
    reason: 'pnpm 仓库集中存放所有项目依赖，建议迁至非 C 盘（注意：跨盘硬链接会退化为复制）。',
    officialConfigHint: '也可执行 pnpm config set store-dir D:\\pnpm-store。',
  },
  {
    id: 'dev.pip.cache',
    name: 'Python pip 缓存',
    kind: 'junction',
    sourcePattern: '%LOCALAPPDATA%\\pip\\Cache',
    targetSubdir: 'DoujiaoMigrated\\pip-cache',
    reason: '机器学习 wheel 安装包体积庞大，适合迁移到数据盘。',
    officialConfigHint: '也可配置环境变量 PIP_CACHE_DIR。',
  },
  {
    id: 'dev.uv.cache',
    name: 'Python uv 缓存',
    kind: 'junction',
    sourcePattern: '%LOCALAPPDATA%\\uv\\cache',
    targetSubdir: 'DoujiaoMigrated\\uv-cache',
    reason: 'uv 全局包缓存迁移后可释放可观 C 盘空间。',
    officialConfigHint: '也可配置环境变量 UV_CACHE_DIR。',
  },
  {
    id: 'dev.huggingface.cache',
    name: 'HuggingFace 模型缓存',
    kind: 'junction',
    sourcePattern: '%USERPROFILE%\\.cache\\huggingface',
    targetSubdir: 'DoujiaoMigrated\\huggingface-cache',
    reason: 'AI 模型权重动辄数十 GB，目录联接迁移无需修改任何代码或环境变量。',
    officialConfigHint: '也可配置环境变量 HF_HOME。',
  },
  {
    id: 'dev.ollama.models',
    name: 'Ollama 本地模型目录',
    kind: 'junction',
    sourcePattern: '%USERPROFILE%\\.ollama\\models',
    targetSubdir: 'DoujiaoMigrated\\ollama-models',
    lockedBy: ['ollama.exe', 'ollama app.exe'],
    reason: '本地大模型文件极大，退出 Ollama 后一键迁移即可释放大量 C 盘空间。',
    officialConfigHint: '也可配置环境变量 OLLAMA_MODELS。',
  },
  {
    id: 'dev.android.avd',
    name: 'Android 模拟器镜像 (.android\\avd)',
    kind: 'junction',
    sourcePattern: '%USERPROFILE%\\.android\\avd',
    targetSubdir: 'DoujiaoMigrated\\android-avd',
    lockedBy: ['qemu-system-x86_64.exe', 'emulator.exe'],
    reason: 'Android 模拟器磁盘镜像极大，关闭模拟器后可安全迁移。',
    officialConfigHint: '也可配置环境变量 ANDROID_AVD_HOME。',
  },

  // 2. 系统已知文件夹（首版指引）
  {
    id: 'migrate.downloads',
    name: '「下载」文件夹 (Downloads)',
    kind: 'known-folder-guide',
    sourcePattern: '%USERPROFILE%\\Downloads',
    targetSubdir: 'Downloads',
    reason: '浏览器与安装包默认落在 C 盘「下载」，使用系统原生重定向最安全，避免影响 OneDrive 或其他软件。',
    guideSteps: [
      '点击「打开所在位置」定位到「下载」文件夹（或在其父目录中右键「下载」）。',
      '选择「属性」→ 切换到「位置」标签页 → 点击「移动」。',
      '在非 C 盘（如 D:\\Downloads）新建或选择目标目录，确定后按提示移动现有文件。',
    ],
  },
  {
    id: 'migrate.documents',
    name: '「文档」文件夹 (Documents)',
    kind: 'known-folder-guide',
    sourcePattern: '%USERPROFILE%\\Documents',
    targetSubdir: 'Documents',
    reason: '办公文档与部分软件配置保存在「文档」，请使用系统原生「位置 → 移动」重定向。',
    guideSteps: [
      '在资源管理器右键「文档」→「属性」→「位置」→「移动」。',
      '选择 D 盘等非系统盘目录（如 D:\\Documents）并确认移动。',
    ],
  },
  {
    id: 'migrate.desktop',
    name: '「桌面」文件夹 (Desktop)',
    kind: 'known-folder-guide',
    sourcePattern: '%USERPROFILE%\\Desktop',
    targetSubdir: 'Desktop',
    reason: '桌面大文件直接占用 C 盘，建议通过系统「属性 → 位置 → 移动」迁移。',
    guideSteps: [
      '在资源管理器右键「桌面」→「属性」→「位置」→「移动」。',
      '选择目标数据盘路径（如 D:\\Desktop）并确认。',
    ],
  },
  {
    id: 'migrate.pictures',
    name: '「图片」文件夹 (Pictures)',
    kind: 'known-folder-guide',
    sourcePattern: '%USERPROFILE%\\Pictures',
    targetSubdir: 'Pictures',
    reason: '相册与截图占用较大，建议使用系统原生位置重定向。',
    guideSteps: [
      '右键「图片」→「属性」→「位置」→「移动」，选择非 C 盘目录并确认。',
    ],
  },
  {
    id: 'migrate.videos',
    name: '「视频」文件夹 (Videos)',
    kind: 'known-folder-guide',
    sourcePattern: '%USERPROFILE%\\Videos',
    targetSubdir: 'Videos',
    reason: '录屏与视频素材体积最大，建议迁移至数据盘。',
    guideSteps: [
      '右键「视频」→「属性」→「位置」→「移动」，选择非 C 盘目录并确认。',
    ],
  },

  // 3. 专有软件（指引 / 官方命令）
  {
    id: 'migrate.wechat',
    name: '微信文件存储目录 (WeChat Files)',
    kind: 'app-guide',
    sourcePattern: '%USERPROFILE%\\Documents\\WeChat Files',
    targetSubdir: 'WeChat Files',
    reason: '微信强绑定自身索引与目录配置，务必使用微信内置「更改文件位置」迁移，切勿直接搬移。',
    guideSteps: [
      '打开微信 → 左下角「设置」→「文件管理」。',
      '点击「更改」选择 D 盘等非系统盘目录，等待微信自动完成迁移并重启。',
    ],
  },
  {
    id: 'migrate.qq',
    name: 'QQ 个人数据目录 (Tencent Files)',
    kind: 'app-guide',
    sourcePattern: '%USERPROFILE%\\Documents\\Tencent Files',
    targetSubdir: 'Tencent Files',
    reason: '请使用 QQ 内置设置迁移数据目录，确保聊天记录与接收文件完整。',
    guideSteps: [
      '打开 QQ →「设置」→「存储管理 / 文件管理」→ 更改保存路径至非 C 盘。',
    ],
  },
  {
    id: 'migrate.docker',
    name: 'Docker Desktop 虚拟磁盘',
    kind: 'app-guide',
    sourcePattern: '%LOCALAPPDATA%\\Docker\\wsl',
    targetSubdir: 'DockerData',
    reason: 'Docker Desktop 虚拟磁盘不会自动缩小，可通过官方设置直接迁移到数据盘。',
    guideSteps: [
      '先运行 docker system prune -a 释放未使用的镜像与构建缓存。',
      '打开 Docker Desktop → Settings → Resources → Disk image location，改为 D:\\DockerData 并点 Apply & Restart。',
    ],
    guideCommand: 'docker system prune -a',
  },
  {
    id: 'migrate.wsl',
    name: 'WSL Linux 发行版磁盘',
    kind: 'app-guide',
    sourcePattern: '%LOCALAPPDATA%\\Packages',
    targetSubdir: 'WSL',
    reason: '新版 WSL 原生支持无损移动发行版磁盘镜像，先关闭 WSL 再执行官方迁移命令。',
    guideSteps: [
      '在终端查看发行版名称：wsl -l -v',
      '先关闭所有发行版：wsl --shutdown',
      '新版 WSL 直接移动：wsl --manage <发行版名> --move D:\\WSL\\<发行版名>',
      '旧版 WSL 可用：wsl --export <名> D:\\wsl.tar 后 wsl --unregister <名> 再 wsl --import <名> D:\\WSL\\<名> D:\\wsl.tar',
    ],
    guideCommand: 'wsl --shutdown && wsl --manage Ubuntu --move D:\\WSL\\Ubuntu',
  },
]

const VALID_RISKS = new Set<DiskCleanRisk>(['safe', 'caution', 'migrate', 'protected'])
const VALID_CATEGORIES = new Set<DiskCleanCategory>(['system', 'browser', 'im', 'dev', 'app'])

/**
 * 静态校验规则库完整性（用于单测保障）。
 */
export function validateRuleCatalog(rules: CleanRule[]): string[] {
  const errors: string[] = []
  const seen = new Set<string>()
  for (const rule of rules) {
    if (!rule.id || seen.has(rule.id)) {
      errors.push(`重复或空规则 ID: ${rule.id}`)
    }
    seen.add(rule.id)
    if (!rule.name || !rule.name.trim()) errors.push(`规则 ${rule.id} 缺少名称`)
    if (!VALID_CATEGORIES.has(rule.category)) errors.push(`规则 ${rule.id} 分类非法: ${rule.category}`)
    if (!VALID_RISKS.has(rule.risk)) errors.push(`规则 ${rule.id} 风险等级非法: ${rule.risk}`)
    if (!rule.reason || !/[\u4e00-\u9fa5]/.test(rule.reason)) {
      errors.push(`规则 ${rule.id} 缺少中文理由说明`)
    }
    if (!rule.clean || !rule.clean.kind) {
      errors.push(`规则 ${rule.id} 缺少清理方式定义`)
    }
  }
  return errors
}

function expandEnvVars(pattern: string, env: Record<string, string | undefined>): string | null {
  let unresolved = false
  const out = pattern.replace(/%([^%]+)%/g, (_m, varName: string) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === varName.toLowerCase())
    const val = key ? env[key] : undefined
    if (!val) {
      unresolved = true
      return ''
    }
    return val
  })
  return unresolved ? null : out
}

/**
 * 展开 %ENV% 与 * 通配符路径，过程中绝不跟随符号链接或目录联接。
 */
export async function expandEnvAndWildcards(
  patterns: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<string[]> {
  const results = new Set<string>()

  for (const pattern of patterns) {
    const expanded = expandEnvVars(pattern, env)
    if (!expanded) continue
    const normalized = expanded.replace(/\//g, '\\')
    const segments = normalized.split('\\')
    const drive = segments[0]
    if (!/^[a-zA-Z]:$/.test(drive)) continue

    let frontier: string[] = [drive + '\\']
    let failed = false

    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i]
      if (!seg) continue
      const nextFrontier: string[] = []

      for (const base of frontier) {
        if (seg.includes('*')) {
          const regex = new RegExp(
            '^' + seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
            'i',
          )
          let entries
          try {
            entries = await readdir(base, { withFileTypes: true })
          } catch {
            continue
          }
          for (const entry of entries) {
            if (!regex.test(entry.name)) continue
            const candidate = path.win32.join(base, entry.name)
            try {
              const st = await lstat(candidate)
              if (st.isSymbolicLink()) continue
              nextFrontier.push(candidate)
            } catch {
              // ignore unreadable entries
            }
          }
        } else {
          const candidate = path.win32.join(base, seg)
          try {
            const st = await lstat(candidate)
            if (st.isSymbolicLink()) continue
            nextFrontier.push(candidate)
          } catch {
            // does not exist
          }
        }
      }

      frontier = nextFrontier
      if (frontier.length === 0) {
        failed = true
        break
      }
    }

    if (!failed) {
      for (const p of frontier) results.add(p)
    }
  }

  return Array.from(results)
}

function executablePriority(p: string): number {
  const lower = p.toLowerCase()
  if (lower.endsWith('.exe')) return 0
  if (lower.endsWith('.cmd')) return 1
  if (lower.endsWith('.bat')) return 2
  if (lower.endsWith('.ps1')) return 4
  return 3 // 无扩展名（如 nodejs 目录里的 unix shim）排在 .bat 之后、.ps1 之前
}

export async function findExecutableOnWindows(exe: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('where.exe', [exe], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += String(chunk)
    })
    child.on('error', () => resolve(null))
    child.on('close', (code) => {
      if (code !== 0) return resolve(null)
      const candidates = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      candidates.sort((a, b) => executablePriority(a) - executablePriority(b))
      resolve(candidates[0] ?? null)
    })
  })
}

/**
 * 决定命令型清理的实际 spawn 方式（纯函数，可测）。
 * Windows 上 .cmd/.bat 不能被 spawn(shell:false) 直接执行（CVE-2024-27980 后 Node 直接拒绝），
 * 必须经 cmd.exe /d /s /c 转发；无扩展名的 where 结果按同名 .cmd 处理；.exe 直接启动；
 * .ps1 经 powershell -File 启动。参数均为内置规则的静态常量，不含用户输入。
 */
export function buildCommandSpawn(exePath: string, args: string[]): { command: string; args: string[] } {
  const lower = exePath.toLowerCase()
  if (lower.endsWith('.ps1')) {
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', exePath, ...args],
    }
  }
  if (lower.endsWith('.exe')) {
    return { command: exePath, args }
  }
  const cmdTarget = lower.endsWith('.cmd') || lower.endsWith('.bat') ? exePath : `${exePath}.cmd`
  // 注意：实测 `cmd.exe /c <exe> <args>` 数组形式可正确处理带空格路径；
  // 单字符串拼接引号会被 libuv 转义破坏，/s 会拆开带空格的程序路径，均不可用
  return { command: 'cmd.exe', args: ['/c', cmdTarget, ...args] }
}

export interface CommandCleanOptions {
  resolvedPaths: string[]
  timeoutMs?: number
  which?: (exe: string) => Promise<string | null>
  fallbackClean?: (paths: string[]) => Promise<{
    deletedFiles: number
    freedBytes?: number
    skipped: Array<{ path: string; reason: string }>
    errors: string[]
  }>
  spawnExec?: (exePath: string, args: string[], timeoutMs: number) => Promise<{ code: number; stderr: string }>
}

export interface CommandCleanResult {
  ok: boolean
  usedFallback: boolean
  unavailable: boolean
  deletedFiles: number
  freedBytes: number
  skipped: Array<{ path: string; reason: string }>
  errors: string[]
}

function defaultSpawnExec(
  exePath: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const launch = buildCommandSpawn(exePath, args)
    const child = spawn(launch.command, launch.args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        try {
          child.kill()
        } catch {}
        resolve({ code: -1, stderr: '命令执行超时' })
      }
    }, timeoutMs)

    child.stderr.on('data', (c) => {
      stderr += String(c)
    })
    child.on('error', (err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve({ code: -1, stderr: err.message })
      }
    })
    child.on('close', (code) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve({ code: code ?? -1, stderr })
      }
    })
  })
}

/**
 * 执行 command 类缓存清理：先 where.exe 检查（优先 .exe/.cmd），再直启执行
 * （.cmd/.bat 经 cmd.exe 转发，参数为内置静态常量、无用户输入），缺失时按 fallback 降级。
 */
export async function executeCommandClean(
  spec: Extract<RuleCleanSpec, { kind: 'command' }>,
  options: CommandCleanOptions,
): Promise<CommandCleanResult> {
  const which = options.which ?? findExecutableOnWindows
  const exePath = await which(spec.exe)

  if (!exePath) {
    if (spec.fallback === 'contents' && options.fallbackClean) {
      const fb = await options.fallbackClean(options.resolvedPaths)
      return {
        ok: fb.errors.length === 0,
        usedFallback: true,
        unavailable: false,
        deletedFiles: fb.deletedFiles,
        freedBytes: fb.freedBytes ?? 0,
        skipped: fb.skipped,
        errors: fb.errors,
      }
    }
    return {
      ok: false,
      usedFallback: false,
      unavailable: true,
      deletedFiles: 0,
      freedBytes: 0,
      skipped: [],
      errors: [`未检测到命令 ${spec.exe}，该项不可用`],
    }
  }

  const runner = options.spawnExec ?? defaultSpawnExec
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000
  const execRes = await runner(exePath, spec.args, timeoutMs)
  if (execRes.code !== 0) {
    return {
      ok: false,
      usedFallback: false,
      unavailable: false,
      deletedFiles: 0,
      freedBytes: 0,
      skipped: [],
      errors: [`${spec.exe} 执行失败 (退出码 ${execRes.code}): ${execRes.stderr.trim().slice(0, 200)}`],
    }
  }

  return {
    ok: true,
    usedFallback: false,
    unavailable: false,
    deletedFiles: 1,
    freedBytes: 0,
    skipped: [],
    errors: [],
  }
}
