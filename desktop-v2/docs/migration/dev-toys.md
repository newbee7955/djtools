# 开发者工具 · DT

[返回总表](README.md)　·　[源码与验收口径](README.md#核对口径)　·　[公共依赖](interfaces.md)

豆角功能迁移核对 · 2026-12-18 · 1.x 1.7.3 → 2.0 Preview 9

1.x 源码取自 [dev-toys 1.0.0](D:/wjh/project/doujiao/plugins/dev-toys/manifest.json)。不在随包内置清单中。声明的能力包括 `clipboard.history`、`workspace`。

2.0 对应 [dev-toys 2.4.0](../../plugins/dev-toys/app.json)。窗口、安装和升级的验证范围见 [Preview 9 验收记录](../../tests/reports/S9.md)。

1.x 的 8 个工作台与 2.0 的 46 条命令粒度不同。先按用户任务对应，再逐项看自动联动、交互和输出格式。

**共 36 项**　有对应实现 21　部分对应 11　缺少功能 4

复验要点是待执行的检查。源码行中“旧”指 1.x，“新”指 2.0，末尾数字为行号。缺少功能时，2.0 链接指向目前最接近的实现。

## 共用操作与结构化数据

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| DT-001 | 按名称与关键词检索工具 | 部分对应 | 按标题、命令 ID 和分组匹配，旧版自定义关键词未完全保留 | 输入中文名称、JWT、Cron 及别名 | [旧A·97](D:/wjh/project/doujiao/plugins/dev-toys/src/App.tsx#L97) [新X·351](../../plugins/dev-toys/ui/surface.rs#L351) [新UI·378](../../runtime/ui/src/main.rs#L378) [新UI·417](../../runtime/ui/src/main.rs#L417) |
| DT-002 | 重开恢复上一次选中的工具 | 缺少功能 | 当前界面模型初始化为首项 | 切到末项关闭后再打开 | [旧A·89](D:/wjh/project/doujiao/plugins/dev-toys/src/App.tsx#L89) [旧A·94](D:/wjh/project/doujiao/plugins/dev-toys/src/App.tsx#L94) [新X·30](../../plugins/dev-toys/ui/surface.rs#L30) [新X·43](../../plugins/dev-toys/ui/surface.rs#L43) |
| DT-003 | 粘贴、清空、复制结果 | 部分对应 | 有清空与授权后复制，未恢复所有独立粘贴按钮 | 在禁止剪贴板访问时再试 | [旧J·60](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/json-tools.tsx#L60) [旧J·129](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/json-tools.tsx#L129) [新X·360](../../plugins/dev-toys/ui/surface.rs#L360) |
| DT-004 | JSON 格式化与 2、4 空格或 Tab | 有对应实现 | 命令参数选择缩进 | 检查嵌套数组和 Unicode | [旧J·11](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/json-tools.tsx#L11) [新K·15](../../plugins/dev-toys/engine/src/catalog.rs#L15) |
| DT-005 | JSON 解析失败与错误位置 | 有对应实现 | 解析失败时返回行号、列号和错误消息 | 试多行缺引号、漏逗号和尾逗号 | [旧J·11](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/json-tools.tsx#L11) [旧J·18](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/json-tools.tsx#L18) [旧J·38](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/json-tools.tsx#L38) [新DOC·127](../../plugins/dev-toys/engine/src/document.rs#L127) [新DOC·128](../../plugins/dev-toys/engine/src/document.rs#L128) |
| DT-006 | JSON 压缩 | 有对应实现 | 独立压缩命令 | 检查转义和数值 | [旧J·22](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/json-tools.tsx#L22) [新K·36](../../plugins/dev-toys/engine/src/catalog.rs#L36) |
| DT-007 | JSON 转 YAML | 有对应实现 | 提供转换命令 | 嵌套数组、布尔、空值 | [旧J·32](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/json-tools.tsx#L32) [新K·37](../../plugins/dev-toys/engine/src/catalog.rs#L37) |
| DT-008 | YAML 转 JSON | 部分对应 | 特殊键、非有限值和标签有拒绝规则 | 比较普通映射和超出范围输入 | [旧J·42](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/json-tools.tsx#L42) [新K·38](../../plugins/dev-toys/engine/src/catalog.rs#L38) |

## 编解码

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| DT-009 | Base64 文本编码和解码 | 有对应实现 | 分为两条命令 | 中文与多字节原文往返 | [旧E·30](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/encoder-tools.tsx#L30) [旧E·41](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/encoder-tools.tsx#L41) [新K·40](../../plugins/dev-toys/engine/src/catalog.rs#L40) |
| DT-010 | 上下互换结果继续处理 | 缺少功能 | 未见一键将结果换回输入 | 连续编码与解码无手工复制 | [旧E·183](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/encoder-tools.tsx#L183) [新X·360](../../plugins/dev-toys/ui/surface.rs#L360) |
| DT-011 | URL 参数编码、解码及错误提示 | 有对应实现 | 两条命令 | 检查百分号、空格和非 ASCII | [旧E·52](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/encoder-tools.tsx#L52) [新K·42](../../plugins/dev-toys/engine/src/catalog.rs#L42) |
| DT-012 | HTML 实体转义和还原 | 有对应实现 | 提供双向转换 | 比较引号、尖括号与数字实体 | [旧E·64](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/encoder-tools.tsx#L64) [旧E·73](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/encoder-tools.tsx#L73) [新K·44](../../plugins/dev-toys/engine/src/catalog.rs#L44) |
| DT-013 | JWT 分段解析与过期提示 | 有对应实现 | 解析结构和过期时间，无签名验证 | 检查无过期时间、过期、格式错误 | [旧E·79](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/encoder-tools.tsx#L79) [旧E·107](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/encoder-tools.tsx#L107) [新CC·121](../../plugins/dev-toys/engine/src/codec.rs#L121) |
| DT-014 | 一键粘贴并解析 JWT | 缺少功能 | 需自行填入并运行 | 验证一次操作取得结果 | [旧E·311](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/encoder-tools.tsx#L311) [新X·360](../../plugins/dev-toys/ui/surface.rs#L360) |

## 哈希与时间

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| DT-015 | MD5、SHA-1、SHA-256、SHA-512 | 有对应实现 | 可单项或一次计算四种摘要 | 已知短字符串对照 | [旧H·34](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/hash-tools.tsx#L34) [新K·48](../../plugins/dev-toys/engine/src/catalog.rs#L48) |
| DT-016 | 大写及小写摘要 | 有对应实现 | 通过大小写参数控制 | 切换后字节值保持不变 | [旧H·150](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/hash-tools.tsx#L150) [新K·18](../../plugins/dev-toys/engine/src/catalog.rs#L18) |
| DT-017 | HMAC-SHA1、256、512 | 有对应实现 | 按算法和大小写拆分命令 | 含前后空格的测试密钥 | [旧H·82](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/hash-tools.tsx#L82) [新K·53](../../plugins/dev-toys/engine/src/catalog.rs#L53) |
| DT-018 | 校验值比对 | 有对应实现 | 忽略大小写及首尾空白 | 一致和不一致各一次 | [旧H·273](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/hash-tools.tsx#L273) [新K·59](../../plugins/dev-toys/engine/src/catalog.rs#L59) |
| DT-019 | 输入变化自动刷新哈希 | 部分对应 | 当前需要运行命令 | 连续编辑后检查结果是否仍属旧输入 | [旧H·34](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/hash-tools.tsx#L34) [新X·362](../../plugins/dev-toys/ui/surface.rs#L362) |
| DT-020 | 秒和毫秒实时时钟、暂停和继续 | 部分对应 | 命令可取当前时间，未见自动跳秒卡片 | 停留十秒，分别暂停、继续并复制 | [旧T·36](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/time-tools.tsx#L36) [旧T·239](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/time-tools.tsx#L239) [新K·61](../../plugins/dev-toys/engine/src/catalog.rs#L61) |
| DT-021 | 时间戳转本地、UTC、相对时间 | 有对应实现 | 支持秒、毫秒及自动判断 | 核对时区与负时间戳 | [旧T·244](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/time-tools.tsx#L244) [新TT·105](../../plugins/dev-toys/engine/src/time.rs#L105) |
| DT-022 | 日期转秒和毫秒 | 有对应实现 | 支持本地日期输入 | 核对午夜与跨日 | [旧T·289](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/time-tools.tsx#L289) [新K·63](../../plugins/dev-toys/engine/src/catalog.rs#L63) |
| DT-023 | Cron 解析、错误及后五次执行 | 部分对应 | 可计算执行时间，解析器与旧频率说明有差异 | 检查五或六字段、无效日期 | [旧T·109](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/time-tools.tsx#L109) [新TT·188](../../plugins/dev-toys/engine/src/time.rs#L188) |
| DT-024 | 每分钟、每小时、午夜、工作日预设 | 有对应实现 | 四条独立预设 | 核对周末边界与下一次执行 | [旧T·341](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/time-tools.tsx#L341) [新K·65](../../plugins/dev-toys/engine/src/catalog.rs#L65) |

## 正则与生成器

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| DT-025 | 自定义表达式、修饰符和匹配结果 | 部分对应 | 使用 fancy-regex，语法及回溯限制不同 | Unicode、捕获组、空匹配、复杂表达式 | [旧R·95](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/regex-tools.tsx#L95) [新K·70](../../plugins/dev-toys/engine/src/catalog.rs#L70) [新RR·92](../../plugins/dev-toys/engine/src/regex.rs#L92) |
| DT-026 | 邮箱、手机号、IPv4、网址、中文、日期、身份证模板 | 有对应实现 | 七条预设 | 普通和边界样本逐个验证 | [旧R·126](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/regex-tools.tsx#L126) [新K·71](../../plugins/dev-toys/engine/src/catalog.rs#L71) |
| DT-027 | 实时高亮和错误反馈 | 部分对应 | 运行后显示文本结果，缺逐键着色 | 连续输入表达式和无效修饰符 | [旧R·141](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/regex-tools.tsx#L141) [旧R·162](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/regex-tools.tsx#L162) [新X·362](../../plugins/dev-toys/ui/surface.rs#L362) |
| DT-028 | 批量 UUID、大小写和连字符 | 有对应实现 | 数量及格式参数 | 检查格式、数量和重复项 | [旧G·29](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/generator-tools.tsx#L29) [新K·79](../../plugins/dev-toys/engine/src/catalog.rs#L79) |
| DT-029 | 密码长度、字符集、排除易混字符 | 有对应实现 | 可控制大小写、数字、符号及排除项 | 逐个启用字符类别，检查批量个数 | [旧G·46](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/generator-tools.tsx#L46) [新K·80](../../plugins/dev-toys/engine/src/catalog.rs#L80) |
| DT-030 | 拾色器及 HEX、RGB、HSL 实时换算 | 部分对应 | 六位 HEX 输入后输出三种格式，缺原拾色交互 | 分别检查黑白与中间色 | [旧G·317](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/generator-tools.tsx#L317) [新GG·122](../../plugins/dev-toys/engine/src/generator.rs#L122) |

## 文本差异与二维码

| ID | 1.x 用户操作 | 2.0 状态 | 当前差异或可用范围 | 复验要点 | 源码行 |
| --- | --- | --- | --- | --- | --- |
| DT-031 | 按行、词、字符比较 | 有对应实现 | 三种差异命令 | 空字符串、中文及换行 | [旧D·52](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/diff-tools.tsx#L52) [新K·83](../../plugins/dev-toys/engine/src/catalog.rs#L83) |
| DT-032 | 增删统计与可视化 | 部分对应 | 提供文本差异与计数，未见原彩色对照视图 | 对照新增、删除及位置 | [旧D·102](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/diff-tools.tsx#L102) [新DD·60](../../plugins/dev-toys/engine/src/diff.rs#L60) |
| DT-033 | 二维码内容、纠错、尺寸与前背景色 | 有对应实现 | 将配置编码为参数 | 生成后核对尺寸和扫码内容 | [旧Q·19](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/qrcode-tools.tsx#L19) [旧Q·117](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/qrcode-tools.tsx#L117) [新QQ·20](../../plugins/dev-toys/engine/src/qr.rs#L20) |
| DT-034 | 二维码参数联动的图像预览 | 部分对应 | 运行后渲染 PNG，输入改变会清空旧图，需重新运行 | 连续更改文字、颜色和尺寸，核对重新生成前后的图像 | [旧Q·15](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/qrcode-tools.tsx#L15) [旧Q·172](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/qrcode-tools.tsx#L172) [新X·362](../../plugins/dev-toys/ui/surface.rs#L362) [新UI·121](../../runtime/ui/src/main.rs#L121) [新UI·220](../../runtime/ui/src/main.rs#L220) [新UI·529](../../runtime/ui/src/main.rs#L529) |
| DT-035 | 一键复制二维码图片 | 缺少功能 | 二维码结果仅提供另存 PNG | 粘贴到图像接收端应得到图片 | [旧Q·52](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/qrcode-tools.tsx#L52) [旧Q·183](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/qrcode-tools.tsx#L183) [新X·375](../../plugins/dev-toys/ui/surface.rs#L375) |
| DT-036 | 保存二维码 PNG | 有对应实现 | 需文件权限并指定新文件 | 检查扩展名、解码和同名冲突 | [旧Q·71](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/qrcode-tools.tsx#L71) [新X·375](../../plugins/dev-toys/ui/surface.rs#L375) |

## 源文件索引

| 标识 | 相对源码根目录的路径 |
| --- | --- |
| 旧A | [plugins/dev-toys/src/App.tsx](D:/wjh/project/doujiao/plugins/dev-toys/src/App.tsx) |
| 旧D | [plugins/dev-toys/src/tools/diff-tools.tsx](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/diff-tools.tsx) |
| 旧E | [plugins/dev-toys/src/tools/encoder-tools.tsx](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/encoder-tools.tsx) |
| 旧G | [plugins/dev-toys/src/tools/generator-tools.tsx](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/generator-tools.tsx) |
| 旧H | [plugins/dev-toys/src/tools/hash-tools.tsx](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/hash-tools.tsx) |
| 旧J | [plugins/dev-toys/src/tools/json-tools.tsx](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/json-tools.tsx) |
| 旧Q | [plugins/dev-toys/src/tools/qrcode-tools.tsx](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/qrcode-tools.tsx) |
| 旧R | [plugins/dev-toys/src/tools/regex-tools.tsx](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/regex-tools.tsx) |
| 旧T | [plugins/dev-toys/src/tools/time-tools.tsx](D:/wjh/project/doujiao/plugins/dev-toys/src/tools/time-tools.tsx) |
| 新CC | [plugins/dev-toys/engine/src/codec.rs](../../plugins/dev-toys/engine/src/codec.rs) |
| 新DD | [plugins/dev-toys/engine/src/diff.rs](../../plugins/dev-toys/engine/src/diff.rs) |
| 新DOC | [plugins/dev-toys/engine/src/document.rs](../../plugins/dev-toys/engine/src/document.rs) |
| 新GG | [plugins/dev-toys/engine/src/generator.rs](../../plugins/dev-toys/engine/src/generator.rs) |
| 新K | [plugins/dev-toys/engine/src/catalog.rs](../../plugins/dev-toys/engine/src/catalog.rs) |
| 新QQ | [plugins/dev-toys/engine/src/qr.rs](../../plugins/dev-toys/engine/src/qr.rs) |
| 新RR | [plugins/dev-toys/engine/src/regex.rs](../../plugins/dev-toys/engine/src/regex.rs) |
| 新TT | [plugins/dev-toys/engine/src/time.rs](../../plugins/dev-toys/engine/src/time.rs) |
| 新UI | [runtime/ui/src/main.rs](../../runtime/ui/src/main.rs) |
| 新X | [plugins/dev-toys/ui/surface.rs](../../plugins/dev-toys/ui/surface.rs) |
