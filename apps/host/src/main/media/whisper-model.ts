import path from 'node:path'

/** whisper.cpp 命令行与模型注册表的纯逻辑（不依赖 Electron，便于单测） */

export interface WhisperModelSpec {
  id: WhisperModelId
  file: string
  /** 下载后校验；发布前必须填入官方 sha256 */
  sha256: string | null
  bytes: number
  label: string
}

// size / sha256 取自 HuggingFace 仓库 ggerganov/whisper.cpp 的 tree API（lfs.oid 即 sha256）
export const WHISPER_MODELS: readonly WhisperModelSpec[] = [
  {
    id: 'tiny-q5_1',
    file: 'ggml-tiny-q5_1.bin',
    sha256: '818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7',
    bytes: 32_152_673,
    label: 'Tiny（最快，粗转写）'
  },
  {
    id: 'base-q5_1',
    file: 'ggml-base-q5_1.bin',
    sha256: '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898',
    bytes: 59_707_625,
    label: 'Base（均衡，默认）'
  },
  {
    id: 'large-v3-turbo-q5_0',
    file: 'ggml-large-v3-turbo-q5_0.bin',
    sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
    bytes: 574_041_195,
    label: 'Large v3 Turbo（高精度，中文推荐）'
  }
  // 注：Silero VAD 的 ggml 完整模型官方已不再分发（HF 仓库无此文件，GitHub 仅有 CI 截断版），
  // 故不列入可下载注册表；WhisperManager 仍支持用户手动放置 ggml-silero-v6.2.0.bin 后自动启用 VAD。
] as const

export type WhisperModelId = 'tiny-q5_1' | 'base-q5_1' | 'large-v3-turbo-q5_0'

export const TRANSCRIBE_MODEL_IDS: readonly WhisperModelId[] = ['tiny-q5_1', 'base-q5_1', 'large-v3-turbo-q5_0']

export const WHISPER_LANGUAGES = ['auto', 'zh', 'en', 'ja', 'ko'] as const

export function isTranscribeModelId(value: unknown): value is WhisperModelId {
  return typeof value === 'string' && (TRANSCRIBE_MODEL_IDS as readonly string[]).includes(value)
}

export function findWhisperModel(modelId: string): WhisperModelSpec | undefined {
  return WHISPER_MODELS.find((model) => model.id === modelId)
}

// 必须钉在确实发布了预编译资产的版本上：v1.9.6 是源码版空 Release（0 assets），
// v1.9.1 起官方才在 Release 里放 whisper-bin-x64.zip。
export const WHISPER_VERSION = 'v1.9.1'
export const WHISPER_MODEL_MIRRORS = (file: string): string[] => [
  `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${file}`,
  `https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/${file}`
]

export const WHISPER_BINARY_MIRRORS = (asset: string): string[] => [
  `https://ghproxy.net/https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_VERSION}/${asset}`,
  `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_VERSION}/${asset}`,
  `https://ghfast.top/https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_VERSION}/${asset}`,
  `https://gh-proxy.com/https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_VERSION}/${asset}`
]

/**
 * 在候选文件名中选出真正的转写可执行文件。
 * zip 里同时存在 main.exe（官方废弃提示 shim，只打印警告并以退出码 1 退出）与
 * whisper-cli.exe，按目录顺序取第一个匹配会误选 shim，故必须优先 whisper-cli。
 */
export function pickWhisperBinaryName(names: readonly string[]): string | undefined {
  return (
    names.find((name) => /^whisper-cli(\.exe)?$/i.test(name)) ??
    names.find((name) => /^main(\.exe)?$/i.test(name))
  )
}

export function whisperBinaryAsset(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === 'win32' && (arch === 'x64' || arch === 'ia32')) return 'whisper-bin-x64.zip'
  if (platform === 'darwin' && arch === 'arm64') return 'whisper-bin-arm64.zip'
  if (platform === 'linux' && arch === 'x64') return 'whisper-bin-x64.zip'
  return null
}

/** 预编译包 sha256（v1.9.1 发布值，下载后校验） */
export const WHISPER_BINARY_SHA256: Readonly<Record<string, string>> = {
  'whisper-bin-x64.zip': '7d8be46ecd31828e1eb7a2ecdd0d6b314feafd82163038ab6092594b0a063539'
}

export function whisperBinaryCandidates({
  userDataDir,
  appDataDir,
  platform,
  arch,
  version = WHISPER_VERSION
}: {
  userDataDir: string
  appDataDir: string
  platform: NodeJS.Platform
  arch: string
  version?: string
}): string[] {
  const exeName = platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'
  const roots = [userDataDir, path.join(appDataDir, 'doujiao')]
  const candidates = roots.flatMap((root) => [
    path.join(root, 'bin', 'whisper', version, `${platform}-${arch}`, exeName),
    path.join(root, 'bin', 'whisper', exeName)
  ])
  return [...new Set(candidates)]
}

/** 序列化时间戳 `00:00:05,320` → 秒 */
export function parseTimestamp(raw: unknown): number {
  if (typeof raw !== 'string') return 0
  const match = raw.match(/(\d+):(\d+):(\d+)[,.](\d+)/)
  if (!match) return 0
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000
}

/**
 * 解析 whisper-cli `-oj` 输出为统一转写片段。
 * 兼容 offsets.from/to（毫秒）、offset/duration（毫秒）、timestamps 字符串三种形态。
 */
export function parseWhisperJson(raw: unknown): { language: string; segments: { start: number; end: number; text: string }[] } {
  const doc = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>
  const language =
    (typeof doc?.result?.language === 'string' && doc.result.language) ||
    (typeof doc?.params?.language === 'string' && doc.params.language) ||
    'unknown'
  const list: any[] = Array.isArray(doc?.transcription) ? doc.transcription : []
  const segments = list
    .map((item) => {
      const text = String(item?.text ?? '').trim()
      let start = 0
      let end = 0
      if (Number.isFinite(item?.offsets?.from) && Number.isFinite(item?.offsets?.to)) {
        start = Number(item.offsets.from) / 1000
        end = Number(item.offsets.to) / 1000
      } else if (Number.isFinite(item?.offset) && Number.isFinite(item?.duration)) {
        start = Number(item.offset) / 1000
        end = start + Number(item.duration) / 1000
      } else if (item?.timestamps?.from || item?.timestamps?.to) {
        start = parseTimestamp(item.timestamps.from)
        end = parseTimestamp(item.timestamps.to)
      }
      return { start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), text }
    })
    .filter((segment) => segment.text.length > 0)
  return { language, segments }
}

export const DEFAULT_ZH_PROMPT = '以下是普通话的句子，使用简体中文和标点符号。'

export function buildWhisperArgs(input: {
  modelPath: string
  wavPath: string
  outBase: string
  language: string
  vadModelPath?: string | null
  threads?: number
  prompt?: string
}): string[] {
  const args = [
    '-m', input.modelPath,
    '-f', input.wavPath,
    '-l', input.language,
    // whisper.cpp CLI 默认只用 min(4, cores) 线程，显式指定可提速 2~3 倍
    '-t', String(Math.max(1, Math.min(32, Math.floor(input.threads ?? 4)))),
    '-pp',
    '-otxt',
    '-oj',
    '-osrt',
    '-of', input.outBase
  ]
  const prompt = input.prompt ?? (input.language === 'zh' ? DEFAULT_ZH_PROMPT : undefined)
  if (prompt) args.push('--prompt', prompt)
  if (input.vadModelPath) args.push('--vad', '-vm', input.vadModelPath)
  return args
}

export function formatSrt(segments: { start: number; end: number; text: string }[]): string {
  const stamp = (seconds: number): string => {
    const ms = Math.max(0, Math.round(seconds * 1000))
    const h = Math.floor(ms / 3_600_000)
    const m = Math.floor((ms % 3_600_000) / 60_000)
    const s = Math.floor((ms % 60_000) / 1000)
    const milli = ms % 1000
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(milli).padStart(3, '0')}`
  }
  return (
    segments
      .map((segment, index) => `${index + 1}\n${stamp(segment.start)} --> ${stamp(segment.end)}\n${segment.text}\n`)
      .join('\n') + '\n'
  )
}

/** 原生 whisper-cli 不可用时的回退模型（transformers.js ONNX）：档位 → 模型名 */
export const FALLBACK_ASR_MODELS: Readonly<Record<WhisperModelId, string>> = {
  'tiny-q5_1': 'Xenova/whisper-tiny',
  'base-q5_1': 'Xenova/whisper-base',
  'large-v3-turbo-q5_0': 'Xenova/whisper-small'
}

/** transformers.js 的 language 参数接受语言全名（如 'french'） */
export const FALLBACK_LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  zh: 'chinese',
  en: 'english',
  ja: 'japanese',
  ko: 'korean'
}

/**
 * 判断原生转写失败是否为「可执行文件被系统拒绝加载」（STATUS_ACCESS_DENIED 0xC0000022，
 * 无符号 ggml DLL 在部分 Windows 上被 Defender 拦截）。命中时改走回退管线。
 */
export function isAccessDeniedTranscribeError(message: string): boolean {
  return /3221225506|-1073741790|0xC0000022|ACCESS_DENIED|EACCES/i.test(message)
}

/** 解析 16kHz 单声道 PCM16 WAV 为 Float32 样本（供回退管线使用） */
export function parseWavPcm16(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (offset: number): string =>
    String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
  if (bytes.length < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
    throw new Error('不是有效的 WAV 文件')
  }
  let channels = 1
  let bitsPerSample = 16
  let dataStart = -1
  let dataLength = 0
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const chunkId = tag(offset)
    const chunkSize = view.getUint32(offset + 4, true)
    if (chunkId === 'fmt ') {
      const audioFormat = view.getUint16(offset + 8, true)
      if (audioFormat !== 1) throw new Error('仅支持 PCM WAV 音频')
      channels = Math.max(1, view.getUint16(offset + 10, true))
      bitsPerSample = view.getUint16(offset + 22, true)
    } else if (chunkId === 'data') {
      dataStart = offset + 8
      dataLength = Math.min(chunkSize, bytes.length - dataStart)
      break
    }
    offset += 8 + chunkSize + (chunkSize % 2)
  }
  if (dataStart < 0) throw new Error('WAV 缺少数据块')
  if (bitsPerSample !== 16) throw new Error('仅支持 16 位 PCM WAV 音频')
  const frames = Math.floor(dataLength / (2 * channels))
  const samples = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    samples[i] = view.getInt16(dataStart + i * 2 * channels, true) / 32768
  }
  return samples
}
