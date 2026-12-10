# 豆角工具箱 AI 视频分析插件设计书（video-analyzer · 宿主能力扩展方案）

> 目标形态：官方插件 `video-analyzer` + 宿主三个受控通道 + AiService 官方代发。
> 本文沿用 [`PLUGIN_SYSTEM_DESIGN.md`](./PLUGIN_SYSTEM_DESIGN.md) 的工程规格书体例，所有宿主侧设计均以现有代码为锚点（`plugin-policy.ts` / `bridge.ts` / `ffmpeg-manager.ts` / `AiServiceCore`），不引入 Python 或任何插件侧 Node 特权。
> 对标调研结论见对话记录（bradautomates/claude-video、yanlinglabs/video-extract-mcp、Azerz/dsh-video-insight、volicano/video2doc 等），本文只沉淀设计结论。

---

## 1. 背景与目标

### 1.1 功能定位

把一个本地视频（或 downloader 下载的视频）在**本机**处理成三类 AI 可读素材，再交给用户配置的 AI 生成结构化报告：

```text
视频来源：本地文件 ── 或 ── B站/抖音链接（§4.5：解析[含合集] → 宿主下载引擎 → claim 认领）
   ↓
视频文件
 ├─ ① 元数据与字幕轨探测（ffprobe 式解析，宿主 FFmpegManager 扩展）
 ├─ ② 字幕优先链：内嵌字幕轨直提 → 无字幕轨时本地 whisper.cpp 转写（带时间戳）
 ├─ ③ 关键帧提取：场景切点检测 / 均匀采样 / 定点时间戳 三种模式，帧上时间戳命名
 └─ ④ AI 分析：transcript + 分镜拼图 → AiService vision 角色流式生成 Markdown 报告
       产物：runs/<视频名>_<时间>/transcript.json · frames/ · frames.json · report.md
```

三条硬边界（延续豆角隐私设计哲学，见 `AI_MCP.md`）：

1. **预处理 100% 本机**：在线来源仅在解析与下载阶段联网（复用下载引擎既有能力）；其后抽帧、抽音轨、转写全在宿主主进程完成，不上传任何音视频。
2. **只有最终素材进 AI**：仅转写文字与拼图后的帧图（dataURL）发给用户配置的模型，报告页明示发送范围。
3. **无内置聊天客户端**：不新增云 API Key 托管以外的密钥形态，AI 请求走宿主 `AiService` 加密 Key 池（vision 角色），与 knowledge-base 同模式。

### 1.2 现有能力复用清单（不重复造轮子）

| 环节 | 复用对象 | 增量工作 |
| :--- | :--- | :--- |
| 元数据探测 | `FFmpegManager.probeMedia` | 扩展解析字幕流行 |
| 音轨提取（转写前置） | `media.convert`（`audioCodec:'pcm_s16le'` 已在白名单） | 无（转写管道内部使用） |
| 帧画质信号 | ffmpeg `blurdetect` 滤镜 | 命令模板并入 |
| 帧近重复粗筛 | 插件 pHash（纯 JS 零依赖） | 新增（纯逻辑） |
| 画面文字新颖度 | `ocr-recognizer` 同款 tesseract.js 引擎 + 共享池 traineddata | 引擎 wasm 入包（先例） |
| 帧语义向量 | time-album `visual.litertlm`（album-models 池共享化） | protocol 路由泛化 |
| FFmpeg 下载/校验/进度 | `FFmpegManager`、`plugin:media:progress` | 无 |
| 在线视频解析 | downloader 的 `platforms/{bilibili,douyin}` 纯前端解析模块（parser/api/types，以注入函数取网络） | 抽为共享包 `packages/video-parsers` + 新增 B站合集解析 |
| 下载与 DASH 混流 | `DownloadTaskManager`：任务原生支持 `audioUrl` 双流，引擎 `merging` 状态自动 FFmpeg 混流输出完整 mp4 | 新增 `plugin:download:claim` 认领通道（宿主小改） |
| 抖音登录态 | `browser.login`（douyin.com Cookie 注入，downloader 先例） | manifest 声明 |
| 组件下载解压 | `yauzl` + `kb/parsers/zip-guard.ts` + `album-models.ts` 断点续传模式 | 复用 |
| AI 请求 | `AiServiceCore.chatStream`（`openai-compat.ts`，`AiChatMessage` 已支持 `image_url`） | 新增 usage purpose |
| 产物落盘 | `WorkspaceService`（插件独立工作区） | 新增帧目录校验 |
| 报告查看 | `markdown-editor` 工作区 | 无 |
| 报告沉淀 | `plugin:kb:ingest-text`（已开放） | 无 |
| 插件骨架 | `scripts/create-plugin.cjs` + `package-plugin.cjs` 签名链 | 无 |

### 1.3 与既有插件的关系

- **downloader**（一期反向复用）：本插件的在线来源直接复用其 B站/抖音解析层（抽为 `packages/video-parsers` 共享包）；「分析 downloader 已下载文件」的入口（跨插件任务认领）留二期，见 Q4。
- **samba-manager / time-album**（受益方）：`media.frames` 通道是通用能力，samba 视频缩略图、相册视频时间轴未来可直接声明该 capability 复用。
- **knowledge-base**：报告与转写可一键 `ingest-text`，视频内容进入可搜索知识库。

---

## 2. 总体架构

```text
+-------------------------------------------------------------------------------+
|  插件沙箱 (WebContentsView)  plugins/video-analyzer                            |
|   UI 状态机：来源选择 → 预检 → 预处理 → 帧打分 → AI 分析 → 报告                |
|   打分层（Web Worker · wasm）：pHash 粗筛 · Tesseract OCR 新颖度 ·              |
|     litertlm 帧向量 · 四信号融合 MMR 选择                                        |
|   Canvas 拼宫格图（含时间码烧录）· report.md 渲染                               |
+------------------------------▲------------------------------------------------+
                               │ doujiao-plugin:// + 受控 IPC（authorizePlugin +
                               │ validatePluginArguments + permitsPluginFrame）
+------------------------------▼-----------------------------------------------+
|  宿主主进程                                                                    |
|   plugin-policy.ts  ← 新增 4 个 capability 注册 + 深层参数校验                 |
|   bridge.ts         ← 新增 4 组 handle + mediaTasks 归属校验复用               |
|   FFmpegManager     ← 扩展 extractFrames / extractSubtitle / 字幕流探测          |
|   WhisperManager    ← 新建（media/whisper-manager.ts）                         |
|     · whisper-cli 二进制下载（yauzl 解压 + sha256 + 双镜像）                    |
|     · GGML 模型三档管理（显式确认下载 + sha256 校验）                           |
|     · 受控转写：16kHz wav → whisper-cli → transcript.json/.srt                 |
|   AiServiceCore     ← 官方代发 chatStream(purpose:'video-analyzer')            |
|   共享视觉模型池     ← album-models 泛化：litertlm / traineddata 多插件分发      |
+-------------------------------------------------------------------------------+
```

新增/修改文件清单：

| 文件 | 动作 |
| :--- | :--- |
| `apps/host/src/main/media/ffmpeg-manager.ts` | 修改：+ `extractFrames` + `extractSubtitle` + `probeMedia` 字幕流解析 |
| `apps/host/src/main/media/whisper-manager.ts` | **新建** |
| `apps/host/src/main/protocol.ts` | 修改：album-models 资产路由泛化为共享池（litertlm/traineddata 白名单分发，下载确认沿用） |
| `apps/host/src/main/ipc/plugin-policy.ts` | 修改：+4 capability 注册、shape、深层校验 |
| `packages/video-parsers/` | **新建**（workspace 包：从 downloader 抽取 B站/抖音解析层 + 新增 B站合集 `getUgcSeason`） |
| `plugins/downloader/src` | 修改：解析模块改 import 共享包（行为不变，回归既有用例） |
| `apps/host/src/main/tasks/download-manager.ts` | 修改：新增 claim 认领接口（owner + completed 校验 → grantFile） |
| `apps/host/src/main/ipc/bridge.ts` | 修改：+5 组 handle（media×3 / ai / download:claim），复用 `mediaTasks` / `grantFile` / `requireFile` |
| `apps/host/src/main/ipc/file-grants.ts` | 修改：+ `framesDestination` 校验函数 |
| `apps/host/src/preload/plugin.ts` | 修改：media / ai 命名空间新方法转发 |
| `apps/host/src/shared/ai-service.ts` | 修改：`AiUsagePurpose` + `'video-analyzer'`；opencode-go 预设 + `AiDiscoveredModel` + `aiServiceListModels` API |
| `apps/host/src/main/ai/{ai-service-core,openai-compat,ai-settings-ipc-core}.ts` | 修改：listModels 实现、Go 请求头注入、`host:ai-service:list-models` IPC |
| `apps/host/src/renderer/src/components/AiServicePanel.tsx` | 修改：opencode-go 预设项 + 「获取模型列表」下拉选择 + 结构化错误提示 |
| `packages/plugin-sdk/src/types.ts` | 修改：新接口 + `DoujiaoSDK` 扩展 |
| `plugins/video-analyzer/` | **新建**（`create-plugin.cjs` 起骨架；含打分层 Web Worker 与 wasm 引擎资产） |
| `registry/plugins-registry.json` | 修改：发布登记（`node scripts/package-plugin.cjs`） |

---

## 3. capability 与 IPC 通道定义

### 3.1 权限分层决策

| capability | 开放范围 | 理由 |
| :--- | :--- | :--- |
| `media.frames` | **通用**（同 `media.convert`） | 关键帧提取是多媒体通用能力，samba/time-album 可复用 |
| `media.subtitle` | **通用**（同上） | 字幕轨直提，纯只读导出 |
| `media.transcribe` | **通用**（同上） | 受控模板转写，风险面等同 `media.convert`（spawn 固定参数） |
| `ai.proxy` | **官方专属**（仅 `video-analyzer` + `doujiao-official`） | 代发用户 Key 池，任意插件可借用户 Key 无限聊天属于成本与隐私风险；仿 `knowledge.base` 限 `isOfficialKb` 的先例 |
| `vision.models` | **通用** | 共享视觉模型池（litertlm / traineddata）状态查询；资产经宿主协议分发并保留首次下载确认，time-album 已实质依赖该机制 |

官方专属的防线有双重：`assertPluginPackageIdentity` 已禁止第三方 ZIP 声明 `doujiao-official` 发布者；`permitsPluginFrame` 追加 id 校验（仿 `disk-cleaner` 分支）：

```ts
// plugin-policy.ts permitsPluginFrame 内追加
;(channel.startsWith('plugin:ai:') &&
  (plugin.id !== 'video-analyzer' || plugin.manifest.publisher !== 'doujiao-official'))
```

### 3.2 注册表（plugin-policy.ts）

```ts
// capability 注册
register('media', 'extract-frames read-frame cancel-frames', 'media.frames')
register('media', 'extract-subtitle', 'media.subtitle')
register('media', 'transcribe transcribe-status download-model cancel-transcribe', 'media.transcribe')
register('ai', 'chat-stream', 'ai.proxy')
register('vision', 'models-status', 'vision.models')

// 现有注册行修改：download 家族追加 claim 认领通道（§4.5.2）
// register('download', 'enqueue open-dir claim', 'download.enqueue')   // 原 'enqueue open-dir'

// 拖拽授权白名单追加新 capability（插件视频可拖入）
register('files', 'grant-drop', 'media.convert', 'media.frames', 'media.subtitle',
  'media.transcribe', 'drop.shelf', 'lan.transfer', 'object.storage', 'knowledge.base')

// shape 签名
shape('media', {
  'extract-frames': 'o', 'read-frame': 's', 'cancel-frames': 's',
  'extract-subtitle': 'o',
  transcribe: 'o', 'transcribe-status': '', 'download-model': 's', 'cancel-transcribe': 's',
})
shape('ai', { 'chat-stream': 'o' })
shape('vision', { 'models-status': '' })
// 现有 shape 修改：shape('download', { enqueue: 'o', 'open-dir': '', claim: 's' })   // 追加 claim
```

### 3.3 深层参数校验（仿 `validateDiskCleanerArguments` 模式）

所有新通道只接受**结构化白名单字段**，宿主拼命令行，插件无法传入任意 FFmpeg/whisper 参数：

- `plugin:media:extract-frames`：字段白名单 `inputPath / outDir / mode / maxFrames / width / sceneThreshold / timestamps / start / end`
  - `mode ∈ {scene, even, timestamps}`；`maxFrames` 整数 1~96；`width` 整数 320~1920；
  - `sceneThreshold` 0.1~0.9 数值；`timestamps` 数组 ≤16、每项非负有限数值；`start/end` 非负数值且 `end > start`
- `plugin:media:extract-subtitle`：`inputPath / outDir / streamIndex`，`streamIndex` 整数 0~15
- `plugin:media:transcribe`：`inputPath / outDir / modelId / language`
  - `modelId` 必须命中宿主模型注册表枚举；`language ∈ {auto, zh, en, ja, ko}`；`outDir` 走 `framesDestination` 校验
- `plugin:media:download-model`：`modelId` 枚举
- `plugin:ai:chat-stream`：`requestId / messages`，`requestId` 复用 KB 的 `^[A-Za-z0-9_-]{4,80}$`；`messages` 数组 ≤16 项、每项 content parts ≤12、`image_url` 仅允许 `data:image/jpeg` dataURL、单请求 dataURL 总量 ≤16 MiB（超限拒绝并提示降低拼图帧数）

---

## 4. 宿主侧实现设计

### 4.1 FFmpegManager 扩展

#### 4.1.1 字幕流探测（probeMedia 增强）

现有 `probeMedia` 用 `-hide_banner -i` 的 stderr 正则解析。追加一条解析规则，不新增进程开销：

```text
输入行样本: Stream #0:2(eng): Subtitle: subrip
解析结果:   subtitleStreams: [{ index: 2, language: 'eng', codec: 'subrip' }]
```

`MediaProbeInfo` 类型追加 `subtitleStreams?: SubtitleStreamInfo[]`。ass/srt/mov_text 编码均按原样上报，UI 展示「第 N 条字幕轨（语言）」。

#### 4.1.2 关键帧提取 `extractFrames(options)`

命令模板（宿主拼接，全部经既有校验风格）：

| mode | FFmpeg 参数模板 | 说明 |
| :--- | :--- | :--- |
| `scene` | `-i in -vf "select='gt(scene,T)',blurdetect,showinfo" -vsync vfr -q:v 3 out/frame_%04d.jpg` | **候选池模式**：候选上限 2× maxFrames（≤192）；stderr 解析 `showinfo` 的 `pts_time:([0-9.]+)` 与 `blurdetect` 的 blur 值一并入清单；模糊帧仅标记不删除，弃选由打分层决定（§4.1.6） |
| `even` | `-ss S -t D -i in -vf "fps=N,scale=W:-2" -q:v 3 out/frame_%04d.jpg` | `N = maxFrames / (end-start)` 上限 2fps；无 `start/end` 时以 probe 时长计算 |
| `timestamps` | 逐个执行 `-ss T -i in -frames:v 1 -q:v 3 out/frame_XXXXXX.jpg` | 单次 ≤16 帧，输出文件名携带时间戳后缀 |

统一行为：

- 进度：解析 stderr `time=` 计算 percent，走 `FFmpegConvertProgress` 同款结构复用 `plugin:media:progress`（`taskId` 区分任务类型）。
- 产物命名：`frame_<序号>_<hh-mm-ss>.jpg`（时间码嵌入文件名，报告与 UI 可直接溯源）。
- **manifest 生成**：宿主写 `outDir/frames.json` 候选清单；`selected / score / signals` 字段由插件打分层完成后经 `workspace.writeFile` 回写（同目录同文件，无新增通道）：

```jsonc
// frames.json（宿主生成候选清单 → 插件打分后回写 selected 字段）
{
  "source": "D:/videos/demo.mp4",
  "mode": "scene",
  "generatedAt": "ISO8601",
  "budget": 24,
  "frames": [
    { "file": "frame_000007_00-01-23.jpg", "timestamp": 83.2, "width": 960,
      "bytes": 104857, "blur": 412.6,          // 宿主回填 blurdetect 原始值（方向归一化在打分层）
      "selected": true, "score": 0.87,         // 打分层回写：四信号融合分
      "signals": { "ocrNovel": true, "dupOf": null } }
  ]
}
```

- even / timestamps 模式天然无冗余，全部帧直接 `selected: true`，跳过打分层。

- 取消：`activeTasks` 同款 `kill('SIGTERM')`。
- 完成后对每个帧文件 `grantFile` 回授权（`read-frame` 通道用 `requireFile` 校验）。

#### 4.1.3 输出目录校验 `framesDestination(source, outDir)`

新校验函数（`file-grants.ts`），与 `mediaDestination`（同目录约束）不同，帧类产物允许写**插件工作区**：

```text
规则（全部满足才放行）：
1. outDir 是绝对路径且已由插件 workspace 通道选定的目录（与 WorkspaceService 当前
   getDirectory(pluginId) 记录一致，或为其下一级子目录），或等于源文件所在目录；
2. outDir 必须已存在（宿主 mkdir，不要求插件先建）；
3. outDir 内由本任务生成的文件均符合白名单扩展名 .jpg / .json / .srt；
4. 目标目录内不允许覆盖任何已存在的同名 frames.json（复跑需插件先删）。
```

> 实现时与 `services/workspace-path.ts` 的 `ownWorkspace` 对齐，避免出现第二条目录信任链。

#### 4.1.4 字幕提取 `extractSubtitle(options)`

```text
ffmpeg -i in -map 0:s:<index> outDir/subtitle_<index>.srt
```

- 仅导出 `.srt`（`-c:s srt`，ass 转换一期不做，UI 提示 ass 轨会转基础样式）。
- 软字幕缺失/编码不支持时以结构化错误返回，**不抛裸 stderr**。

#### 4.1.5 单帧读取 `readFrame(path)`

- `requireFile` 校验（仅 `extractFrames` 产出的已授权 .jpg）→ 读文件 → `dataUrl` 返回。
- 单帧 ≤ 8 MiB，超出拒绝（提示降低 width 档位）。
- 用途：插件侧 canvas 拼宫格 + 预览，避免把全部帧一次性塞进 IPC。

#### 4.1.6 智能帧选择器（一期实现，宿主候选池 + 插件打分层）

一期即引入四信号帧选择器（对标 `video-extract-mcp` 的「场景边界 + 文字新颖度 + 画质 + embedding 相似度 → MMR」同构实现）。职责按豆角既有推理模式分层：**宿主只跑原生进程（ffmpeg），wasm 推理全部在插件沙箱 Web Worker**——与 time-album 模式 A（ORT wasm 人脸推理）、ocr-recognizer（Tesseract wasm 引擎入包）两个先例完全同构。

| 阶段 | 位置 | 实现 |
| :--- | :--- | :--- |
| ① 候选池生成 | 宿主 ffmpeg | scene 模式 + `blurdetect`，候选 ≤ 2× 预算（192） |
| ② pHash 粗筛 | 插件 Worker（零模型） | 64×64 灰度 dHash 汉明距离判近重复；候选超预算时先降规模 |
| ③ OCR 文字新颖度 | 插件 Worker（tesseract.js） | 与最近已选帧 OCR 文本差超阈值判「新帧」；烧录字幕条固定权重不误判 |
| ④ 语义向量 | 插件 Worker（MediaPipe UniversalEmbedder） | litertlm 图像 embedding，语义级近重复去重 |
| ⑤ MMR 融合选择 | 插件纯 JS | score = w1·scene 强度 + w2·文字新颖 + w3·清晰度（blur 归一）；迭代选择时多样性项 (1-λ)·max 相似度惩罚，直至预算 |
| ⑥ 结果回写 | 插件 → workspace | selected / score / signals 回写 frames.json（§4.1.2） |

模型与资产来源（**全部复用既有分发，无新增供应链**）：

| 资产 | 来源 | 量级 |
| :--- | :--- | :--- |
| pHash | 插件纯 JS（canvas 降采样） | 0 |
| Tesseract 引擎 wasm | 插件包 `public/tesseract/`（ocr-recognizer 先例；多指令集变体约 10 MB，插件体积指标对推理型插件例外，先例已存在） | 入包 |
| chi_sim/eng traineddata | **宿主共享池**：album-models 已管理 `chi_sim/eng.traineddata.gz`；tesseract.js `langPath` 指向共享协议 URL | 0（已装） |
| litertlm embedding 模型 | **宿主共享池**：album-models 的 `visual.litertlm`（387 MB）由 time-album 专属升级为多插件共享（`protocol.ts` 资产路由泛化，首次触达下载确认沿用 `albumModelResponse` 既有机制） | 0（已装） |
| Silero VAD | whisper.cpp 原生集成（见 §4.2） | ~2 MB |

降级链（管道永不因模型缺失而失败）：

```text
embedding 未就绪   → pHash + OCR + 时间均匀仍完成选择（语义级去重降级为感知级）
OCR 语言包未就绪   → 跳过文字新颖度信号
scene 检出 < 预算 1/4（录屏/PPT）→ UI 建议切「录屏模式」：even 采样 + OCR 权重主导
```

工程注意：

- Worker 内 tesseract.js 复用 ocr-recognizer 关键配置：`workerBlobURL: false`、`workerPath/corePath` 指向 `doujiao-plugin://video-analyzer/` 协议 origin；`create-plugin.cjs` 模板 CSP 已含 `wasm-unsafe-eval` 与 `doujiao-plugin:` scheme，**无需放宽**。
- OCR 与 embedding 串行跑在同一 Worker（避免双 wasm 内存峰值），逐帧流式推进，进度按「已打分帧 / 候选总数」汇报。
- 候选池全部帧文件保留（不删未选中帧）：用户可查看全部候选、AI 只吃 `selected` 集；磁盘代价约 2×（§8），产物体积常驻显示 + 一键清理沿用设计。

### 4.2 WhisperManager（新建 `apps/host/src/main/media/whisper-manager.ts`）

完全对齐 `FFmpegManager` 的工程模式：单例、`userData/bin/whisper/<version>/<platform>-<arch>/whisper-cli(.exe)`、`getStatus`、`install(onProgress)`、`activeTasks` 取消管理。

#### 4.2.1 二进制管理

| 项 | 设计 |
| :--- | :--- |
| 来源 | ggml-org/whisper.cpp 官方 GitHub Release 的 Windows x64 预编译 `whisper-bin-x64.zip` |
| 镜像 | GitHub 直连 + npmmirror 生态镜像（若发布同步包），失败提示手动导入 |
| 解压 | 复用 `yauzl` + `kb/parsers/zip-guard.ts` 的 `validateZipArchive`（ZipSlip / 炸弹 / 大小校验三防，与插件包安装同级安全） |
| 校验 | 官方 Release sha256 硬编码表随宿主发布比对；不匹配即删除并报错 |
| 导入 | `importCustomBinary` 仿 FFmpeg：选本地 `whisper-cli.exe`，验证可执行（`-h` 退出码） |
| 体积 | 约 2~4 MB（zip 解压后） |

#### 4.2.2 模型管理（GGML 量化档位）

模型注册表硬编码在 WhisperManager（含 sha256 与体积，发布前核对官方值）：

| modelId | 文件 | 体积量级 | 定位 |
| :--- | :--- | :--- | :--- |
| `tiny-q5_1` | `ggml-tiny-q5_1.bin` | ~40 MB | 试水/超长视频粗转写 |
| `base-q5_1` | `ggml-base-q5_1.bin` | ~75 MB | 默认均衡档 |
| `large-v3-turbo-q5_0` | `ggml-large-v3-turbo-q5_0.bin` | ~574 MB | 高精度档（中文推荐） |
| `silero-vad` | `ggml-silero-v6.2.0.bin` | ~2 MB | 转写 VAD 前置：静音段跳过提速（随所选 whisper 模型一并确认下载） |

- 存放：`userData/models/whisper/<modelId>.bin`，`.part` 临时文件 + 完成后 rename（对齐 `album-models.ts`）。
- 下载**必须显式确认**：`download-model` 通道在宿主侧弹 `dialog.showMessageBox` 列出模型名、体积与预计转写速度，用户确认才下载。与「准备离线 OCR 模型」同一哲学：不隐式拉大文件。
- 下载支持断点续传（Range），进度推 `plugin:media:progress` 同通道（`taskId` 前缀 `whmodel_`）。
- 校验失败即删除 `.part`，保留已装模型不动。

#### 4.2.3 受控转写管道 `transcribe(options)`

宿主内部三步，一次 IPC 完成，插件不接触中间文件：

```text
1. 抽音轨:  ffmpeg -i <input> -vn -ar 16000 -ac 1 -c:a pcm_s16le <tmp>/audio.wav
           （tmp = userData/tmp/whisper/<taskId>/，任务结束即删）
2. 转写:    whisper-cli -m <model.bin> -f audio.wav -l <language> -pp
           -oj -osrt -of <outDir>/transcript -otxt
           （silero-vad 就绪时启用 whisper.cpp 原生 VAD 前置，静音段跳过）
3. 规整:    解析 whisper -oj 的 JSON（transcription[].offset/duration 为毫秒）
           → 写 <outDir>/transcript.json（统一 Schema，见 §6.3）
```

- **并发 = 1**：同一时刻仅允许一个转写任务（CPU 密集），第二个请求直接结构化拒绝，UI 引导排队。
- 进度：解析 whisper stderr 的 `whisper_print_progress_callback: progress = N%` 行 → percent 推送，与 `media.convert` 共用 `plugin:media:progress`（`taskId` 前缀 `wh_`）。
- 取消：`cancel-transcribe`，校验 `mediaTasks` 归属后 `SIGTERM` + 清理 tmp。
- 输入大小防线：wav 阶段前 probe 时长，> 3 小时拒绝并提示分段（与 token / 磁盘双保护）。
- 产物 `grantFile` 回授权 transcript 三件套。

> 说明：whisper.cpp 官方 CLI 的 JSON 输出格式为其 `transcription[].offset/duration`（毫秒整数字符串）。WhisperManager 负责 ms→s 换算成下述统一 Schema，插件与未来 MCP 工具均消费该 Schema，不直接依赖 whisper 原始格式。

### 4.3 AI 官方代发通道 `plugin:ai:chat-stream`

- 前置：`aiCore.resolveVisionProvider()` 为空 → 结构化错误提示「应用设置 → AI 服务未配置视觉模型」（不静默降级发送文本，帧是分析质量的关键）。
- 调用：`aiCore.chatStream('video-analyzer', request, onDelta)`；`AiUsagePurpose` 枚举扩展后自动进入既有 200 条 usage 审计。
- 增量推送：SSE `onDelta` 经 `plugin:ai:progress` 推回，事件体 `{ requestId, kind: 'start'|'delta'|'done'|'error', delta?, error? }`——与 KB 的 `plugin:kb:progress` 中 `{type:'rag'}` 流事件完全同构，插件侧订阅模式零学习成本。
- Key 永不落插件：沙箱只拿到增量文本，`Authorization` 头由宿主拼装（`openai-compat.ts` 既有逻辑）。
- 频率防线：单插件同时仅 1 个在途 chat-stream（`mediaTasks` 同款 frame 归属表）；完成或失败即释放。
- 视觉角色模型来源：AiService 任意已配置 vision provider，含 OpenCode Go 订阅模型（§4.6）——如 `glm-5.3` / `deepseek-v4.1-flash` 等带 image modality 的模型；请求经统一通道自动附加 Go 要求的会话头。

### 4.4 降级路线（备选，不阻塞主方案）

宿主未配置 AiService 时，插件 UI 提供「自带 OpenAI 兼容接口」开关：manifest 已声明 `network.request`（`hosts:['*']`），沿用 `ocr-recognizer` 的 per-origin 授权弹窗模式，Key 存插件 localStorage、请求走 `sdk.network.request`。该路线 Key 不享受 `safeStorage` 加密，UI 需明示差别。一期先实现主路线，降级路线视用户反馈排期。

### 4.5 在线视频接入（B站 / 抖音 / B站合集，一期）

#### 4.5.1 解析层共享包 `packages/video-parsers`

downloader 的解析代码是干净的纯前端 TS 模块（`platforms/{bilibili,douyin}/{parser,api,types}.ts`，网络请求以参数注入）。抽为 monorepo workspace 共享包，两个插件共同依赖：

- **抽取**：bilibili（`extractBiliId` BV/av/b23 识别、`getVideoDetail` 多 P、`getPlayStream` 清晰度/流）与 douyin（`parseDouyinInput` 分享文本、`fetchVideoDetail`、`parseCollection` mix 合集、`parseZhuanti` 专题）；函数签名将注入参数从完整 `sdk: DoujiaoSDK` 收窄为 `fetchJson(url, init)` 依赖注入，与宿主网络代理解耦。
- **downloader 重构**：仅改 import 指向共享包，UI 与行为不变（回归既有用例，见 Q4）。
- **新增 B站合集（UgcSeason）解析**：downloader B站侧现仅覆盖单 BV 多 P（`BiliVideoInfo.pages`）；「合集」是跨 BV 的 UgcSeason，新增 `getUgcSeason(seasonId)`——合集链接（space 收藏夹 / medialist / 视频页内嵌 season）→ 列出全部 BV 及分集 → 逐个复用 `getVideoDetail` + `getPlayStream`。B站该接口非公开文档化、随平台变动，**抽包的首要动机就是接口变动时一处修复两个插件同时受益**。
- **抖音零新开发**：单视频与合集解析均已在模块内。

#### 4.5.2 下载与认领（宿主小改，两条）

- **复用宿主下载引擎**：`download.enqueue` 任务原生支持 `url + audioUrl` 双流（B站 DASH），引擎下载完成后进 `merging` 状态自动 FFmpeg 混流输出完整 mp4——video-analyzer 不直接调 `media.merge`，编排在插件侧完成：解析 → 选流 → enqueue → 等 `plugin:download:progress` 的 completed。
- **清晰度策略**：分析用途抽帧默认 960px，选低清视频流（如 480p）+音频即可，体积与带宽约为高清 1/3；UI 默认推荐「分析档」，可手动调高。
- **新增 `plugin:download:claim` 通道**（shape `'s'`）：`taskId` → 宿主校验任务 `pluginId === 发起插件` 且 `status === 'completed'` → `grantFile(savePath)` → 返回 `{ savePath }`。他人任务 / 未完成 / 未知 id 一律结构化拒绝。进度事件（`DownloadProgressInfo`）**不新增** savePath 字段，磁盘路径仅在认领时显式交付——与「显式授权」哲学一致，也避免进度广播扩大信息面。

#### 4.5.3 登录态与降级

- 抖音：解析与取流依赖登录 Cookie → manifest 声明 `browser.login`（domain `douyin.com`，downloader 先例）；未登录时 UI 引导先走登录流程，不静默失败。
- B站：沿用 downloader 同等匿名能力（不新增 B站登录），清晰度上限与其一致；登录增强列开放问题。
- 解析失败降级：合集接口变动/风控命中 → 结构化错误 + 「改用本地文件」引导，本地管线不受影响。

#### 4.5.4 合集批量编排

```text
解析清单卡片：合集/多P 分集列表 → 勾选（默认全选；>10 集显示预估总耗时）
   ↓
下载并行入队（宿主引擎自有队列）→ 完成即 claim 认领
   ↓
分析串行逐集（转写并发=1 天然串行；集间失败不中断，错误单集隔离）
   ↓
每集独立 runs 子目录 + 合集级 index.md（静态导航 + 各集报告首段）
   └─ 可选「AI 合集导览」按钮：把各集标题+摘要再喂一次 chatStream 生成合集总述（显式触发）
```

### 4.6 AiService 扩展：OpenCode Go 预设与模型发现（宿主配置层通用增强）

> 本节改的是豆角「应用设置 → AI 工具」的 AiService 配置层（`shared/ai-service.ts` / `ai-service-core.ts` / `openai-compat.ts` / `AiServicePanel.tsx`），不新增插件侧通道；video-analyzer 的 vision 角色是第一消费方，KB/chat 角色同样受益。

#### 4.6.1 OpenCode Go 接入契约（实测口径，以官方文档为准）

| 项 | 值 |
| :--- | :--- |
| OpenAI 兼容基址 | `https://opencode.ai/inference/go/openai/v1`（另有 Zen 形态 `https://opencode.ai/zen/go/v1`，预设锁定前者） |
| 对话端点 | `POST {base}/chat/completions`（标准 OpenAI 结构，现有 `openai-compat.ts` 直接可用） |
| 鉴权 | 仅 `Authorization: Bearer oc_sk_...`（`x-api-key` 不生效）；Key 所在 workspace 必须订阅 Go / Go Plus / Go Teams，否则 `403 EntitlementError` |
| **必带请求头** | `x-opencode-session: <稳定会话 ID>`（缺失直接 `400 MissingSessionID`）；`User-Agent` 必须为自家产品名（如 `DJTools/<version>`），通用库名可能被按非典型客户端处理 |
| 模型清单 | `GET https://opencode.ai/inference/go/v1/models`（OpenAI list shape；无 key 返回公开目录，带 key 只列该 workspace 可用模型）；每项附 models.dev 元数据：`type`、`modalities`（image/* 即视觉）、`limit.context`、`api`（**协议键**） |
| 订阅额度 | `GET /inference/go/v1/usage` → rolling(5h)/weekly/monthly 三档百分比与重置时间（可选增强） |

#### 4.6.2 预设与模型发现

- **预设注册表**（`AI_PROVIDER_PRESETS` 追加，既有 deepseek/openai/ollama 同款模式）：

```ts
{
  id: 'opencode-go',
  label: 'OpenCode Go 订阅（模型列表自动发现）',
  name: 'OpenCode Go',
  baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  model: '',            // 由模型发现选择填充，不再是手填死值
  supportsVision: true  // 选中模型后按 modalities 校正
}
```

- **新通道 `host:ai-service:list-models`**（`AiServiceHostAPI.aiServiceListModels`）：入参为已保存 `providerId` **或** 编辑中的 draft（表单当前 baseUrl+apiKey，Key 直传宿主比对、不落盘）→ 宿主 `GET {baseUrl}/models` → 归一化返回：

```ts
export interface AiDiscoveredModel {
  id: string            // 请求用 model ID
  name: string          // 展示名
  vision: boolean       // modalities 含 image/*
  contextLimit?: number // limit.context
}
```

- **协议分层过滤（关键）**：Go 的 `/models` 目录里只有 `api['chat-completions']` 键的模型能走豆角的 Chat Completions 客户端——`glm-*`/`kimi-*`/`deepseek-*`/`mimo-*`/`longcat-*` 属此族；`gpt-*`/`grok-*`（Responses）、`claude-*`/`qwen3.8-*`（Anthropic Messages）、`gemini-*`（generateContent）**直接过滤隐藏**，UI 提示「N 个其他协议模型已隐藏」。不硬编码白名单，以每次拉取的 `api` 元数据为准（模型目录会变）。
- 结果缓存进配置文件（provider 记录 lastModels），重开面板不重拉，提供刷新按钮。

#### 4.6.3 请求头注入（`openai-compat.ts` `buildHeaders` 扩展）

```text
buildHeaders(apiKey) → buildHeaders(provider)
规则表驱动：presetId === 'opencode-go'（或 baseUrl host 为 opencode.ai）时附加：
  x-opencode-session: <provider.sessionId>   // 保存 provider 时宿主生成一次 UUID，随配置持久化；
                                             // 官方允许无状态客户端使用稳定 ID，不放个人信息
  User-Agent: DJTools/<appVersion>            // 官方客户端接入要求
普通 OpenAI 兼容 provider 行为不变（仅 Content-Type + Bearer）。
```

`PersistedProvider` 追加可选 `presetId` / `sessionId` 两字段（向后兼容，存量配置缺省即普通 provider）。

#### 4.6.4 配置页 UI（`AiServicePanel.tsx`）

1. 预设下拉新增「OpenCode Go 订阅」→ baseUrl 预填，用户粘贴 Console API Key（safeStorage 加密沿用）。
2. 模型字段旁新增「获取模型列表」：下拉选择模型（展示名 + 视觉标记 + 上下文窗口）；选中带 image modality 的模型自动勾选 supportsVision，「测试视觉」沿用既有 `aiServiceTestVision`。
3. `403 EntitlementError` → 结构化提示「所在 workspace 未订阅 Go」；`401` → Key 无效。
4. （可选增强，见 Q7）opencode-go provider 卡展示三档额度条（/usage 端点），`rate-limited` 标红。

#### 4.6.5 边界与姿态

- **流量政策**：Go 明示面向 coding-agent 类流量并监控滥用。豆角接入姿态即官方指引本身：自定义 UA + 稳定 session ID + 正常频率的 chat/vision 请求（视频分析每视频数次请求，远低于 agent 循环）。
- **消费端**：video-analyzer 的 vision 角色选 Go 视觉模型后，`chatStream(purpose:'video-analyzer')` 走统一通道自动带头；usage 审计照常入 200 条记录。

---

## 5. SDK 扩展（packages/plugin-sdk/src/types.ts）

新增类型（全部挂 `DoujiaoSDK.media` / 新增 `DoujiaoSDK.ai`）：

```ts
export interface FrameExtractOptions {
  inputPath: string
  outDir: string
  mode: 'scene' | 'even' | 'timestamps'
  maxFrames?: number            // 1~96，默认 24
  width?: number                 // 320~1920，默认 960
  sceneThreshold?: number       // 仅 scene，默认 0.3
  timestamps?: number[]          // 仅 timestamps 模式，≤16
  start?: number
  end?: number
}
export interface ExtractedFrameInfo { file: string; timestamp: number; width?: number; bytes?: number }
export interface FrameExtractResult {
  success: boolean
  taskId: string
  outDir: string
  frames: ExtractedFrameInfo[]   // 与 frames.json 一致
}
export interface SubtitleStreamInfo { index: number; language?: string; codec: string }

export interface SubtitleExtractOptions { inputPath: string; outDir: string; streamIndex: number }

export interface TranscribeOptions {
  inputPath: string
  outDir: string
  modelId: 'tiny-q5_1' | 'base-q5_1' | 'large-v3-turbo-q5_0'
  language?: 'auto' | 'zh' | 'en' | 'ja' | 'ko'
}
export interface TranscriptSegment { start: number; end: number; text: string }  // 秒
export interface TranscribeResult {
  success: boolean
  taskId: string
  outDir: string
  transcriptPath: string          // transcript.json 绝对路径
  srtPath: string
  segments: TranscriptSegment[]
  language: string                // whisper 检测结果
  modelId: string
}
export interface TranscribeModelStatus {
  modelId: string
  installed: boolean
  bytes?: number
  progress?: number              // 下载中
}

// DoujiaoSDK.media 追加
extractFrames?(options: FrameExtractOptions): Promise<FrameExtractResult>
cancelExtractFrames?(taskId: string): Promise<boolean>
readFrame?(framePath: string): Promise<{ dataUrl: string }>
extractSubtitle?(options: SubtitleExtractOptions): Promise<{ success: boolean; outputPath: string }>
probe 返回的 MediaProbeInfo.subtitleStreams 透传

// DoujiaoSDK 追加命名空间
ai?: {
  transcribe?(options: TranscribeOptions): Promise<TranscribeResult>
  cancelTranscribe?(taskId: string): Promise<boolean>
  transcribeStatus?(): Promise<{ binaryInstalled: boolean; models: TranscribeModelStatus[]; busy: boolean }>
  downloadModel?(modelId: string): Promise<boolean>   // 宿主侧弹确认框
  chatStream?(request: { requestId: string; messages: AiChatMessage[] }): Promise<{ accepted: boolean }>
  onAiProgress?(callback: (e: { requestId: string; kind: 'start'|'delta'|'done'|'error'; delta?: string; error?: string }) => void): () => void
}
```

```ts
// 共享视觉模型池状态（litertlm / traineddata，见 §4.1.6；权重经 assetsUrl 协议分发）
export interface VisionModelsStatus {
  embedding: { installed: boolean; bytes?: number; progress?: number }
  ocrLanguages: string[]
  assetsUrl: string
}

// DoujiaoSDK 追加
vision?: { modelsStatus(): Promise<VisionModelsStatus> }
// 现有 download 命名空间追加（§4.5.2）
download.claim?(taskId: string): Promise<{ savePath: string }>
```

`preload/plugin.ts` 对应转发（每方法一行 `ipcRenderer.invoke`，与现有 media 段同构，`plugin:vision:models-status` 同理）；`plugin:ai:progress` 事件仿 `onProgress` 的订阅/退订闭包。

> 转写方法挂在 `ai` 命名空间而 capability 是 `media.transcribe`，命名空间 ≠ capability 分组（先例：`checkFFmpeg` 在 media 命名空间但 capability 是 `media.merge|media.convert` 双授权）。如评审认为应归入 media 命名空间，仅移动 SDK 方法位置，通道不动。

---

## 6. 插件设计（plugins/video-analyzer）

### 6.1 manifest.json

```json
{
  "$schema": "https://doujiao.app/schemas/plugin-manifest.v2.json",
  "id": "video-analyzer",
  "publisher": "doujiao-official",
  "name": "AI 视频分析",
  "version": "0.1.0",
  "description": "本地提取字幕、语音转写与关键帧，交给你的 AI 生成带时间戳的视频解读报告",
  "icon": "🎞️",
  "engines": { "doujiao": ">=1.6.0", "pluginApi": "^1.0.0" },
  "entrypoints": { "ui": "dist/index.html" },
  "permissions": [
    { "capability": "media.convert" },
    { "capability": "media.frames" },
    { "capability": "media.subtitle" },
    { "capability": "media.transcribe" },
    { "capability": "ai.proxy" },
    { "capability": "vision.models" },
    { "capability": "download.enqueue", "formats": ["mp4", "m4s", "flv"] },
    { "capability": "browser.login", "domain": "douyin.com" },
    { "capability": "workspace" },
    {
      "capability": "network.request",
      "hosts": [
        "www.douyin.com", "v.douyin.com", "m.douyin.com", "*.douyinvod.com", "*.amemv.com",
        "api.bilibili.com", "www.bilibili.com", "b23.tv", "*.bilivideo.com", "*.hdslb.com",
        "*"
      ],
      "methods": ["GET", "POST"]
    }
  ],
  "requires": { "host.media.ffmpeg": ">=6 <8" }
}
```

`engines.doujiao: ">=1.6.0"`：新 capability 要求宿主最低版本，旧宿主安装市场应过滤（见 §10 开放问题 Q1）。

### 6.2 UI 流程（五步状态机）

```text
[来源] 本地拖入/选择（getPathForFile + grant-drop）
       或粘贴链接：B站 BV/av/b23/合集、抖音分享文本 → 解析卡片
       （标题/UP/时长/清晰度档·默认分析低清/分集或合集清单勾选）
       → download.enqueue（DASH 双流引擎自动混流）→ 完成后 claim 认领落盘路径
   ↓
[预检] probe → 时长/分辨率/音轨/字幕轨卡片；
       有字幕轨 → 「直接提取」高亮；无 → 「本地转写」高亮（附模型三档选择与
       预计耗时：base-q5_1 约 1× 时长、large-v3-turbo 约 0.3~0.5× 时长，文案实测后修正）
   ↓
[预处理] 并行两条进度条：字幕/转写（taskId=wh_*）+ 关键帧（taskId=fx_*）；
       关键帧完成后自动接「打分」（已打分帧/候选数，Worker 内 OCR+embedding）；均可取消
   ↓
[分析] 拼宫格图（Canvas，每 24 帧 1 张、3 列、左上角烧录时间码）
       → ai.chatStream（视觉模型逐张读图 + transcript 全文）
       → 流式渲染 Markdown
   ↓
[报告] report.md 写入 workspace，双按钮：用 markdown-editor 打开 / kb ingest 收录
       帧与 transcript 保留在 runs/ 供二次定位
```

UI 原则：所有长任务可取消（进度条带取消按钮）、模型下载前明确体积与耗时、AI 未配置时引导去应用设置而不是插件内收 Key（降级路线除外）。

### 6.3 产物 Schema（workspace: runs/）

```text
单视频：<workspace>/runs/<视频名>_<yyyymmdd-hhmm>/
合集/多P：<workspace>/runs/<合集名>/<EPnn>_<分集名>_<yyyymmdd-hhmm>/
        同级 index.md = 合集导航 + 各集摘要；「AI 合集导览」可选生成（§4.5.4）
目录内容（两种形态一致）：
 ├── transcript.json     # 统一转写 Schema（来源: subtitle | whisper）
 ├── transcript.srt      # 播放器可挂的字幕
 ├── frames.json         # 帧清单（宿主生成）
 ├── frames/frame_*.jpg
 └── report.md           # AI 报告，时间戳引用与 frames.json 对齐
```

```jsonc
// transcript.json
{
  "schema": 1,
  "source": "D:/videos/demo.mp4",
  "engine": "whisper large-v3-turbo-q5_0",   // 或 "embedded-subtitle stream#2"
  "language": "zh",
  "generatedAt": "ISO8601",
  "segments": [{ "start": 0.0, "end": 5.32, "text": "大家好……" }]
}
```

该 Schema 是**跨阶段稳定契约**：MCP `video_analyze` 工具（方案 C 二期）直接复用，KB ingest 的来源解析也按它实现。

### 6.4 分析编排策略（token 成本控制，来自对标实测）

- 拼图省 token：24 帧 1 张宫格发 1 次请求，输入 token 相比逐帧 −86%（dsh-video-insight 实测口径）；宫格失败自动回退逐帧 ≤8 张。
- 帧预算与智能选择：默认「每 20 秒 1 帧、上限 96 帧」三档（8/24/96）；scene 模式先产出 2× 候选池，打分层（§4.1.6）四信号选出预算内帧集，**仅 `selected` 帧进拼图与 AI 请求**。
- transcript 全文随请求发送，长视频（>1 小时）按 30 分钟分窗多次分析后由模型合并摘要。
- 请求上限：单次 dataURL 总量 ≤16 MiB（§3.3 校验兜底）。

---

## 7. 安全模型（增量部分）

| 风险面 | 对策 | 锚点 |
| :--- | :--- | :--- |
| 命令注入 | 插件零字符串参数进命令行：mode/枚举/数字范围白名单，路径经 `requireFile`/`framesDestination` 规范化 | `validatePluginArguments` 深层校验 |
| 任意目录写入 | 帧与转写产物仅允许插件 workspace（或源文件同目录），扩展名白名单 .jpg/.json/.srt，不覆盖既有 frames.json | `framesDestination` |
| 大文件静默下载 | whisper 二进制与 GGML 模型下载均显式弹窗确认 + sha256 比对 + `.part` 原子落盘；镜像域名硬编码 | `album-models.ts` 模式 |
| zip 供应链 | whisper.zip 走 `validateZipArchive` 三防 + Release sha256 表 | `kb/parsers/zip-guard.ts` |
| Key 泄露 | `ai.proxy` 官方专属 + Key 仅宿主内存态使用 + usage 审计 200 条 | `AiServiceCore` / `permitsPluginFrame` |
| 进度串扰/越权取消 | `mediaTasks` frame 归属表同款：进度只推发起 frame，cancel 校验归属 | `bridge.ts` media 段 |
| CPU/磁盘耗尽 | 转写并发=1；>3h 视频拒转提示分段；tmp 目录任务结束即删；产物目录大小在 UI 常驻显示并提供一键清理 | WhisperManager |
| 下载文件越权访问 | `claim` 仅限本插件发起且已完成的任务（owner 校验）；进度事件不含磁盘路径，仅在认领时显式交付 | DownloadTaskManager / bridge |
| opencode-go 凭据与会话 | Key 复用 safeStorage 加密；`sessionId` 为宿主生成 UUID（官方要求稳定且不含个人信息）；list-models 的 draft Key 直传宿主比对、不落盘；Go 域名外不注入会话头 | AiServiceCore / openai-compat |
| 隐私透明 | 报告页固定展示「本次发送给 AI 的内容清单」（N 段转写 + M 张拼图）」；纯本机步骤显式标注「未联网」 | 插件 UI |

---

## 8. 量化预期（供文案与验收基线）

| 指标 | 预期 | 依据 |
| :--- | :--- | :--- |
| 软字幕提取 | < 3 s | remux 级操作 |
| 关键帧 scene 模式（10 分钟 1080p） | 10~30 s | ffmpeg 单遍解码 |
| base-q5_1 转写 10 分钟视频 | ~10 分钟（CPU int8） | whisper.cpp CPU RTF≈1，发布前实测修正文案 |
| large-v3-turbo-q5_0 转写 | 约 0.3~0.5× 时长（CPU） | 对标项目口径 |
| 96 帧 960px 产物体积 | 30~60 MB（候选池上限约 2×） | jpg q3 均值估算 |
| 打分层（192 候选） | pHash 秒级 · OCR ~0.5-1 s/帧 · embedding ~0.2 s/帧，总计 1~3 分钟 | Worker 串行流式，实测后修正文案 |
| 在线来源端到端 | 下载耗时随网络；分析档（低清流）体积约为高清 1/3；DASH 混流由下载引擎 `merging` 状态自动完成 | 引擎既有能力 |
| 单次 AI 请求 | ≤16 MiB 图 + transcript 全文 | §3.3 上限 |

---

## 9. 测试与验收

### 9.1 单元测试（`node --test apps/host/tests/*.mjs`，对齐现有用例风格）

1. `plugin-policy` 新通道 shape/深层校验：非法 mode、越界 maxFrames、注入式路径、超长 timestamps 全拒。
2. `framesDestination`：workspace 外目录、相对路径、符号链接逃逸、同名覆盖全拒。
3. FFmpegManager 命令模板：三种 mode 的参数拼接快照测试（spawn 打桩）。
4. showinfo `pts_time` 解析与超上限抽稀逻辑。
5. WhisperManager：whisper JSON→统一 Schema 换算、`progress = N%` stderr 解析、并发=1 拒绝、取消清理 tmp、模型 sha256 不匹配删除 `.part`。
6. `plugin:ai:chat-stream`：非官方插件拒绝、无 vision provider 结构化错误、dataURL 超限拒绝、onDelta 增量推送到正确 frame。
7. 帧选择打分层纯逻辑：dHash 汉明距离、OCR 差异阈值、MMR 迭代选择、降级链路径（OCR/embedding 打桩）；`blurdetect/showinfo` 的 stderr 解析快照测试。
8. 在线链路：解析包纯函数（`extractBiliId`、抖音分享文本、`getUgcSeason` mock JSON）；`claim` 通道（他人任务 / 未完成 / 未知 id 全拒）；合集批量编排状态机（下载 enqueue 打桩）；downloader 重构后回归其既有用例。
9. §4.6：list-models 归一化（chat-completions 族按 `api` 元数据过滤、modalities/limit 提取、`401/403` 错误映射）；`buildHeaders` 注入（opencode-go 附加 `x-opencode-session` + UA，普通 provider 头不变）；预设与 draft 拉取路径。

### 9.2 UI 回归（Playwright，对齐 `ai-tools-ui.test.mjs`）

五步状态机控制流：拖入 → 预检卡片 → 双进度条 → 流式渲染 → 报告落盘按钮；取消路径与失败重试路径。

### 9.3 真实链路验收清单（人工，学 `AI_MCP.md`「验证范围」写法）

- 隔离 Electron 中完成：真 mp4 → 字幕轨提取 / whisper 转写 → 帧提取 → AiService 流式报告 → workspace 落盘 → markdown-editor 打开 → kb ingest。
- 在线链路：真实 B站 BV 单视频 + 一条真实合集链接（抽查 3~5 集）→ 解析 → 下载混流 → claim → 全管线；抖音真实分享链先走登录。
- 打包 ASAR 后 whisper 二进制/模型路径仍可解析（`userData` 不在 asar 内，需验证 `pathToFileURL` 与 spawn）。
- 明确**未覆盖**：真实云端 vision 模型质量评估、>2h 超长视频、非 Windows 平台（豆角当前仅 Windows 发行）。

---

## 10. 里程碑与开放问题

### 里程碑（依赖顺序）

| 阶段 | 内容 | 出口标准 |
| :--- | :--- | :--- |
| M1 宿主通道 | FFmpegManager 扩展 + WhisperManager + `download:claim` + policy/bridge/preload/SDK + 全部单测 | 单测绿；隔离宿主手动走通三通道与认领 |
| M2 插件预处理与打分 | 插件骨架 + 预处理 UI + 打分层 Worker（pHash/OCR/embedding/MMR + 降级链）+ 产物落盘 | 无 AI 也能独立产出 transcript + selected 帧集 |
| M3 在线接入 | `packages/video-parsers` 抽取 + downloader 重构回归 + `getUgcSeason` + 下载/认领 + 合集批量 | B站合集链接端到端产出每集 runs |
| M4 AI 分析 | `ai.proxy` + 拼图 + 流式报告 + 合集导览 + KB ingest；**含 §4.6 配置页 opencode-go 预设与模型发现**（宿主侧独立可先行交付，不依赖插件 UI） | 端到端报告生成；opencode-go 视觉模型真实链路实测 |
| M5 发布 | 打包签名 + registry 登记 + 文档（README 插件清单第 18 项 + 本文档勾选实现差异） | 市场可安装 |

### 开放问题

- **Q1 engines 过滤**：确认 `registry-client.ts` 安装前是否校验 `engines.doujiao`；若否，M4 前需补「宿主版本低于插件要求时隐藏/禁装」逻辑，否则旧宿主会装到声明未知 capability 的插件。
- **Q2 modelId 可扩展性**：模型注册表是否开放「用户自定义本地 ggml 模型导入」（对齐 `kb:import-model` 的 zip/目录双模式）——建议 M3 后视需求。
- **Q3 录屏模式权重校准**：四信号权重（场景/文字/清晰/相似）一期先取对标项目经验值；「录屏模式」（OCR 主导）自动切换阈值需真实样本校准——验收时以剪辑/录屏/混合三类样本回归。
- **Q4 解析包重构回归**：downloader 改 import 共享包后必须回归 B站/抖音/短链既有用例（Playwright + 手动清单）；「分析 downloader 已下载文件」（跨插件任务认领需 owner 转移机制）留二期。
- **Q5 方案 C（MCP `video_analyze` 工具）**：本设计的产物 Schema 已为其预留；待 M3 稳定后按 `AI_MCP.md` 工具契约单独立项。
- **Q6 B站合集接口稳定性**：UgcSeason 相关接口非公开文档化，需 UA/Referer 策略与降级路径（§4.5.3）；接口变动时共享包一处修复两插件受益；是否补 B站登录 capability 提升清晰度上限，视用户反馈。
- **Q7 opencode-go 协议分层与端点变动**：Go 目录中 `gpt-*`/`grok-*`（Responses）、`claude-*`/`qwen3.8-*`（Messages）、`gemini-*`（generateContent）族模型豆角 Chat Completions 客户端不可用，模型发现按 `api` 元数据过滤隐藏（不硬编码白名单）；多协议适配二期评估。官方同时存在 `/inference/go/openai/v1` 与 `/zen/go/v1` 两种基址口径，预设锁定前者、失败时 UI 引导核对；`/usage` 三档订阅额度展示列为可选增强。

---

## 11. 实现差异与交付状态

> 本节记录代码实现与前述设计的实际差异，避免文档与代码漂移。

### 11.1 已落地

| 设计项 | 落地位置 |
| :--- | :--- |
| 字幕流探测 | `FFmpegManager.probeMedia` 增加 `subtitleStreams` 解析 |
| 关键帧三模式 | `FFmpegManager.extractFrames`（scene 候选池 / even / timestamps），统一 `frame_<seq>_<hh-mm-ss>.jpg` 命名 + `frames.json` |
| 字幕提取 | `FFmpegManager.extractSubtitle` |
| 帧目录校验 | `file-grants.ts` 的 `framesDestination` / `isFrameArtifact` |
| 本地转写 | 新建 `media/whisper-manager.ts` + `media/whisper-model.ts`（纯逻辑） |
| 通道与权限 | `plugin-policy.ts`：`media.frames` / `media.subtitle` / `media.transcribe` / `ai.proxy` / `vision.models` / `download:claim` |
| IPC | `bridge.ts` 6.6–6.16 段，进度/取消按 frame 归属校验 |
| SDK | `types.ts` 新增帧/转写/AI/视觉模型类型；`preload/plugin.ts` 与 `preload/index.ts` 转发 |
| 下载认领 | `DownloadTaskManager.claim(taskId, pluginId)` |
| 共享解析包 | 新建 `packages/video-parsers`，新增 `getUgcSeason` / `parseSeasonInput`；downloader 改为 re-export |
| OpenCode Go | 预设 + `listRemoteModels` + `buildHeaders` 会话头/UA + `host:ai-service:list-models` + 配置页下拉 |
| 智能帧选择 | 插件 `src/lib/scoring.ts`（纯逻辑）+ `scoring.worker.ts`（OCR / 向量 / MMR + 降级） |
| 报告编排 | `src/lib/prompt.ts` 拼宫格 prompt；`App.tsx` 全流程 + 流式渲染 |

### 11.2 与设计的差异（均有理由）

1. **画质信号改为 Worker 内 Laplacian 方差**，未使用 ffmpeg `blurdetect`。原因：`blurdetect` 的 stderr 与 `showinfo` 需要按帧配对，格式微变即失效；在已解码的帧上算方差只需一次解码、更稳。
2. **共享解析包保留 `sdk: DoujiaoSDK` 注入**，未收窄为 `fetchJson`。原因：零行为变更，downloader 回归风险最低；如需脱离 SDK 复用可后续再抽。
3. **Tesseract 引擎 / 语言包 / litertlm / MediaPipe wasm 全部走宿主 `album-assets` 共享池**（`protocol.ts` 路由按 `vision.models` 能力放行），插件包**不内置** wasm。比设计预估更省体积。
4. **合集批量实现为串行队列 + 每集独立 runs 目录**；合集级 `index.md` 与「AI 合集导览」按钮未实现（后续迭代）。
5. **转写产物**由 WhisperManager 直接写统一 `transcript.json`（含 `segments`），同时保留 `.srt`。

### 11.3 发布前必须人工补齐

- **whisper 模型 sha256**：`whisper-model.ts` 中 `sha256: null` 当前仅做体积与完整性校验；发布前需填入官方哈希（二进制 zip 同理）。
- **真实链路验收**：隔离 Electron 中的真 mp4 全流程、真实 B站合集（抽查 3~5 集）、抖音登录链路、OpenCode Go 视觉模型实测。
- **UI 回归**：`ai-tools-ui` 等 Playwright 用例在本机缺少可用浏览器 harness（与本功能无关），需在具备环境的机器上跑。
