export type VideoQualityPreference = 'best' | '1080p' | '720p' | 'audio'

export function buildYtDlpParseArgs(url: string): string[] {
  return [
    '--dump-single-json',
    '--no-playlist',
    '--no-warnings',
    '--no-config',
    '--ignore-config',
    '--no-call-home',
    '--skip-download',
    '--',
    url
  ]
}

export function buildYtDlpDownloadArgs(opts: {
  url: string
  outputTemplate: string
  quality?: VideoQualityPreference
  ffmpegDir?: string
}): string[] {
  const quality = opts.quality ?? 'best'
  const args: string[] = [
    '--no-playlist',
    '--newline',
    '--no-warnings',
    '--no-config',
    '--ignore-config',
    '--no-call-home',
    '--print',
    'after_move:filepath',
    '-o',
    opts.outputTemplate
  ]

  if (quality === 'audio') {
    args.push('-f', 'bestaudio/best')
    if (opts.ffmpegDir) {
      args.push('-x', '--audio-format', 'mp3', '--ffmpeg-location', opts.ffmpegDir)
    }
  } else {
    if (quality === '720p') {
      args.push('-f', 'bestvideo[height<=720]+bestaudio/best[height<=720]/best')
    } else if (quality === '1080p') {
      args.push('-f', 'bestvideo[height<=1080]+bestaudio/best[height<=1080]/best')
    } else {
      args.push('-f', 'bestvideo+bestaudio/best')
    }
    if (opts.ffmpegDir) {
      args.push('--ffmpeg-location', opts.ffmpegDir, '--merge-output-format', 'mp4')
    }
  }

  args.push('--', opts.url)
  return args
}

export function parseYtDlpProgressLine(line: string): { percent?: number; speed?: string; eta?: string } | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('[download]')) return null
  const pctMatch = /(\d+(?:\.\d+)?)%/.exec(trimmed)
  if (!pctMatch) return null
  const percent = Number(pctMatch[1])
  const speedMatch = /\bat\s+([^\s]+)\s/i.exec(trimmed)
  const etaMatch = /\bETA\s+([^\s]+)/i.exec(trimmed)
  return {
    percent: Number.isFinite(percent) ? percent : undefined,
    speed: speedMatch?.[1],
    eta: etaMatch?.[1]
  }
}

export interface NormalizedVideoMetadata {
  platform: string
  engine: 'native-bilibili' | 'native-douyin' | 'yt-dlp'
  id: string
  title: string
  author: string
  durationSec: number
  thumbnail: string
  webpageUrl: string
  description: string
  qualities: Array<{ label: string; height?: number; ext?: string }>
  pages?: Array<{ page: number; title: string; durationSec: number }>
}

export function normalizeYtDlpMetadata(
  rawJson: Record<string, unknown>,
  originalUrl: string
): NormalizedVideoMetadata {
  const extractor = String(rawJson.extractor_key || rawJson.extractor || 'generic').toLowerCase()
  const platform = extractor.replace(/:.*$/, '') || 'generic'
  const id = String(rawJson.id ?? '')
  const title = String(rawJson.title ?? rawJson.fulltitle ?? id ?? '未命名视频')
  const author = String(rawJson.uploader ?? rawJson.channel ?? rawJson.creator ?? '未知作者')
  const durationSec = typeof rawJson.duration === 'number' && Number.isFinite(rawJson.duration)
    ? Math.round(rawJson.duration)
    : 0
  const thumbnail = String(rawJson.thumbnail ?? '')
  const webpageUrl = String(rawJson.webpage_url ?? originalUrl)
  const description = String(rawJson.description ?? '').slice(0, 600)

  const qualities: Array<{ label: string; height?: number; ext?: string }> = []
  const seenLabels = new Set<string>()
  const formats = Array.isArray(rawJson.formats) ? rawJson.formats : []
  for (const fmt of formats) {
    if (!fmt || typeof fmt !== 'object') continue
    const f = fmt as Record<string, unknown>
    const height = typeof f.height === 'number' ? f.height : undefined
    const vcodec = typeof f.vcodec === 'string' ? f.vcodec : ''
    const acodec = typeof f.acodec === 'string' ? f.acodec : ''
    const ext = typeof f.ext === 'string' ? f.ext : undefined
    let label = ''
    if (height && height > 0) {
      label = `${height}P`
    } else if (vcodec === 'none' && acodec && acodec !== 'none') {
      label = `仅音频 (${ext || 'audio'})`
    } else if (typeof f.format_note === 'string' && f.format_note) {
      label = f.format_note
    }
    if (!label || seenLabels.has(label)) continue
    seenLabels.add(label)
    qualities.push({ label, height, ext })
  }
  qualities.sort((a, b) => (b.height ?? 0) - (a.height ?? 0))

  return {
    platform,
    engine: 'yt-dlp',
    id,
    title,
    author,
    durationSec,
    thumbnail,
    webpageUrl,
    description,
    qualities: qualities.slice(0, 12)
  }
}
