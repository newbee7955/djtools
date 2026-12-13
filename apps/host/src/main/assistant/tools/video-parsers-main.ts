import type { NormalizedVideoMetadata, VideoQualityPreference } from '../../media/ytdlp-helpers.ts'
import { safeFetch, type DnsLookupFn } from '../safety/net-guard.ts'

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'

export interface NativeVideoParseResult {
  metadata: NormalizedVideoMetadata
  stream?: {
    videoUrl: string
    audioUrl?: string
    headers: Record<string, string>
    extension: string
  }
}

export interface VideoParserNetworkDeps {
  dnsLookup?: DnsLookupFn
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  getDouyinAuth?: () => Promise<{ cookie: string; ttwid: string }>
}

export function extractVideoUrl(rawInput: string): string {
  const trimmed = rawInput.trim()
  const urlMatch = trimmed.match(/https?:\/\/[a-zA-Z0-9][-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b[-a-zA-Z0-9()@:%_+.~#?&/=]*/i)
  if (urlMatch) return urlMatch[0]
  if (/^BV[a-zA-Z0-9]{10}$/i.test(trimmed)) {
    return `https://www.bilibili.com/video/${trimmed}`
  }
  if (/^av\d+$/i.test(trimmed)) {
    return `https://www.bilibili.com/video/${trimmed}`
  }
  return trimmed
}

export function detectVideoPlatform(rawInput: string): 'bilibili' | 'douyin' | 'other' {
  const trimmed = rawInput.trim()
  if (/^(?:BV[a-zA-Z0-9]{10}|av\d+)$/i.test(trimmed)) {
    return 'bilibili'
  }
  const urlStr = extractVideoUrl(trimmed)
  try {
    const host = new URL(urlStr).hostname.toLowerCase()
    if (
      host === 'bilibili.com' ||
      host.endsWith('.bilibili.com') ||
      host === 'b23.tv' ||
      host.endsWith('.b23.tv') ||
      host === 'bili2233.cn' ||
      host.endsWith('.bili2233.cn')
    ) {
      return 'bilibili'
    }
    if (
      host === 'douyin.com' ||
      host.endsWith('.douyin.com') ||
      host === 'iesdouyin.com' ||
      host.endsWith('.iesdouyin.com')
    ) {
      return 'douyin'
    }
  } catch {
    // Check substring hints when pasted text has non-standard URL formatting
    if (/b23\.tv|bilibili\.com/i.test(trimmed)) return 'bilibili'
    if (/douyin\.com|iesdouyin\.com/i.test(trimmed)) return 'douyin'
  }
  return 'other'
}

export function pickPlayableBiliUrl(candidates: Array<string | undefined | null>): string | undefined {
  let best: string | undefined
  let bestScore = -1
  for (const candidate of candidates) {
    if (!candidate) continue
    let url: URL
    try {
      url = new URL(candidate)
    } catch {
      continue
    }
    const host = url.hostname.toLowerCase()
    const standardPort = url.port === '' || url.port === '443'
    const https = url.protocol === 'https:'
    let score = 0
    if (https && host.endsWith('.bilivideo.com') && standardPort) score = 100
    else if (https && host.endsWith('.bilivideo.cn') && standardPort) score = 80
    else if (https && standardPort) score = 60
    else if (https) score = 10
    else if (host.endsWith('.bilivideo.com') && standardPort) score = 5
    if (score > bestScore) {
      bestScore = score
      best = candidate
    }
  }
  return best
}

function extractBiliIds(text: string): { bvid?: string; aid?: string; shortUrl?: string } | null {
  const shortMatch = text.match(/(https?:\/\/(?:b23\.tv|bili2233\.cn)\/[a-zA-Z0-9]+)/i)
  if (shortMatch) return { shortUrl: shortMatch[1] }
  const bvMatch = text.match(/(BV[a-zA-Z0-9]{10})/i)
  if (bvMatch) return { bvid: bvMatch[1] }
  const avMatch = text.match(/\bav(\d+)/i)
  if (avMatch) return { aid: avMatch[1] }
  return null
}

function qualityPreferenceToBiliQn(pref?: VideoQualityPreference): number {
  if (pref === '720p') return 64
  if (pref === '1080p') return 80
  return 116
}

export async function parseBilibiliVideo(
  rawInput: string,
  options: VideoParserNetworkDeps & { page?: number; quality?: VideoQualityPreference } = {}
): Promise<NativeVideoParseResult> {
  const biliHeaders = {
    'User-Agent': DESKTOP_UA,
    Referer: 'https://www.bilibili.com/'
  }

  let ids = extractBiliIds(rawInput)
  if (ids?.shortUrl) {
    const resolved = await safeFetch(ids.shortUrl, {
      headers: biliHeaders,
      timeoutMs: 15_000,
      signal: options.signal,
      dnsLookup: options.dnsLookup,
      fetchImpl: options.fetchImpl
    })
    const fromFinal = extractBiliIds(resolved.finalUrl)
    if (fromFinal?.bvid || fromFinal?.aid) {
      ids = fromFinal
    } else {
      const html = await resolved.response.text()
      const fromHtml = extractBiliIds(html)
      if (fromHtml?.bvid || fromHtml?.aid) ids = fromHtml
    }
  }

  if (!ids || (!ids.bvid && !ids.aid)) {
    throw new Error('未能从链接中识别 B站 BV 或 AV 号')
  }

  const queryParam = ids.bvid ? `bvid=${encodeURIComponent(ids.bvid)}` : `aid=${encodeURIComponent(ids.aid!)}`
  const viewRes = await safeFetch(`https://api.bilibili.com/x/web-interface/view?${queryParam}`, {
    headers: biliHeaders,
    timeoutMs: 15_000,
    signal: options.signal,
    dnsLookup: options.dnsLookup,
    fetchImpl: options.fetchImpl
  })
  const viewJson = (await viewRes.response.json()) as { code?: number; message?: string; data?: any }
  if (viewJson?.code !== 0 || !viewJson?.data) {
    throw new Error(viewJson?.message || '获取 B站视频详情失败')
  }

  const d = viewJson.data
  const bvid = String(d.bvid)
  const pages: Array<{ page: number; title: string; durationSec: number; cid: number }> = (d.pages || []).map(
    (p: any) => ({
      page: Number(p.page || 1),
      title: String(p.part || `第 ${p.page || 1} 集`),
      durationSec: Number(p.duration || 0),
      cid: Number(p.cid)
    })
  )

  const pageNum = Math.max(1, options.page ?? 1)
  const chosenPage = pages.find((p) => p.page === pageNum) ?? pages[0]
  if (!chosenPage || !chosenPage.cid) {
    throw new Error('未找到可用 B站视频分P')
  }

  const targetQn = qualityPreferenceToBiliQn(options.quality)
  const playRes = await safeFetch(
    `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${chosenPage.cid}&qn=${targetQn}&fnval=16&fourk=1`,
    {
      headers: biliHeaders,
      timeoutMs: 15_000,
      signal: options.signal,
      dnsLookup: options.dnsLookup,
      fetchImpl: options.fetchImpl
    }
  )
  const playJson = (await playRes.response.json()) as { code?: number; message?: string; data?: any }
  const playData = playJson?.data

  let videoUrl: string | undefined
  let audioUrl: string | undefined
  const qualities: Array<{ label: string; height?: number; ext?: string }> = []

  if (playData?.dash) {
    const videoList: any[] = Array.isArray(playData.dash.video) ? playData.dash.video : []
    const acceptDesc: string[] = Array.isArray(playData.accept_description) ? playData.accept_description : []
    const acceptQn: number[] = Array.isArray(playData.accept_quality) ? playData.accept_quality : []
    for (let i = 0; i < acceptQn.length; i++) {
      qualities.push({ label: acceptDesc[i] || `${acceptQn[i]}P`, ext: 'mp4' })
    }

    const pickedAudio = playData.dash.audio?.[0]
    const audioCandidate = pickPlayableBiliUrl([pickedAudio?.baseUrl, ...(pickedAudio?.backupUrl ?? [])])

    if (options.quality === 'audio' && audioCandidate) {
      videoUrl = audioCandidate
    } else {
      const pickedVideo =
        videoList.find((v) => v.id === targetQn) ??
        videoList.find((v) => v.id <= targetQn) ??
        videoList[0]
      videoUrl = pickPlayableBiliUrl([pickedVideo?.baseUrl, ...(pickedVideo?.backupUrl ?? [])])
      audioUrl = audioCandidate
    }
  } else if (Array.isArray(playData?.durl) && playData.durl[0]?.url) {
    videoUrl = pickPlayableBiliUrl([playData.durl[0].url, ...(playData.durl[0].backup_url ?? [])])
    qualities.push({ label: `${playData.quality || 80}P`, ext: 'mp4' })
  }

  return {
    metadata: {
      platform: 'bilibili',
      engine: 'native-bilibili',
      id: bvid,
      title: String(d.title || bvid),
      author: String(d.owner?.name || 'B站UP主'),
      durationSec: Number(d.duration || chosenPage.durationSec || 0),
      thumbnail: String(d.pic || ''),
      webpageUrl: `https://www.bilibili.com/video/${bvid}`,
      description: String(d.desc || '').slice(0, 600),
      qualities,
      pages: pages.map(({ page, title, durationSec }) => ({ page, title, durationSec }))
    },
    ...(videoUrl
      ? {
          stream: {
            videoUrl,
            ...(audioUrl ? { audioUrl } : {}),
            headers: biliHeaders,
            extension: options.quality === 'audio' && !audioUrl ? '.m4a' : '.mp4'
          }
        }
      : {})
  }
}

function extractDouyinAwemeId(text: string): string | null {
  const pureDigits = text.trim().match(/^\d{15,21}$/)
  if (pureDigits) return pureDigits[0]
  const m =
    /\/video\/(\d{15,21})/.exec(text) ??
    /\/note\/(\d{15,21})/.exec(text) ??
    /modal_id=(\d{15,21})/.exec(text) ??
    /item_ids?=(\d{15,21})/.exec(text) ??
    /\/slides\/(\d{15,21})/.exec(text)
  return m ? m[1] : null
}

function sanitizeNoWatermarkDouyinUrl(raw: string): string {
  return raw.replace(/playwm/g, 'play')
}

export async function parseDouyinVideo(
  rawInput: string,
  options: VideoParserNetworkDeps & { quality?: VideoQualityPreference } = {}
): Promise<NativeVideoParseResult> {
  let targetUrl = extractVideoUrl(rawInput)
  let awemeId = extractDouyinAwemeId(targetUrl) || extractDouyinAwemeId(rawInput)

  if (!awemeId && targetUrl.includes('v.douyin.com')) {
    const resolved = await safeFetch(targetUrl, {
      headers: { 'User-Agent': MOBILE_UA },
      timeoutMs: 15_000,
      signal: options.signal,
      dnsLookup: options.dnsLookup,
      fetchImpl: options.fetchImpl
    })
    targetUrl = resolved.finalUrl
    awemeId = extractDouyinAwemeId(targetUrl)
    if (!awemeId) {
      const html = await resolved.response.text()
      awemeId = extractDouyinAwemeId(html)
    }
  }

  if (!awemeId) {
    throw new Error('未能识别抖音视频 ID，请提供完整视频链接或包含短链的分享文本')
  }

  const auth = await options.getDouyinAuth?.().catch(() => ({ cookie: '', ttwid: '' }))
  const cookieHeader = auth?.cookie?.trim()
    ? auth.cookie.trim()
    : auth?.ttwid?.trim()
      ? `ttwid=${auth.ttwid.trim()}`
      : ''

  // 1. 尝试官方 web detail API（登录态 / ttwid 下可用）
  try {
    const detailUrl = `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${encodeURIComponent(awemeId)}&device_platform=webapp&aid=6383&channel=channel_pc_web`
    const headers: Record<string, string> = {
      'User-Agent': DESKTOP_UA,
      Referer: 'https://www.douyin.com/'
    }
    if (cookieHeader) headers.Cookie = cookieHeader

    const detailRes = await safeFetch(detailUrl, {
      headers,
      timeoutMs: 15_000,
      signal: options.signal,
      dnsLookup: options.dnsLookup,
      fetchImpl: options.fetchImpl
    })
    const rawText = await detailRes.response.text()
    if (rawText.trim().startsWith('{')) {
      const json = JSON.parse(rawText) as { aweme_detail?: any }
      const item = json.aweme_detail
      if (item) {
        const desc = String(item.desc || '')
        const title = desc ? desc.split('\n')[0].slice(0, 120) : `抖音视频_${awemeId}`
        const cover = String(item.video?.cover?.url_list?.[0] || item.video?.origin_cover?.url_list?.[0] || '')
        const rawUrlList: string[] = item.video?.play_addr?.url_list || []
        const qualities: Array<{ label: string; height?: number; url: string }> = []
        if (Array.isArray(item.video?.bit_rate)) {
          for (const br of item.video.bit_rate) {
            const list: string[] = br?.play_addr?.url_list || []
            const url = list.find((u) => u.includes('aweme/v1/play')) || list[0]
            if (!url) continue
            const qType = Number(br.quality_type || 0)
            const height = qType >= 1080 ? 1080 : qType >= 720 ? 720 : qType >= 540 ? 540 : undefined
            qualities.push({
              label: height ? `${height}P` : String(br.gear_name || '高清'),
              height,
              url: sanitizeNoWatermarkDouyinUrl(url)
            })
          }
        }
        qualities.sort((a, b) => (b.height ?? 0) - (a.height ?? 0))
        const fallbackUrl = rawUrlList.find((u) => u.includes('aweme/v1/play')) || rawUrlList[0] || ''
        const pickedUrl =
          (options.quality === '720p'
            ? qualities.find((q) => (q.height ?? 9999) <= 720)?.url
            : options.quality === '1080p'
              ? qualities.find((q) => (q.height ?? 9999) <= 1080)?.url
              : undefined) ||
          qualities[0]?.url ||
          (fallbackUrl ? sanitizeNoWatermarkDouyinUrl(fallbackUrl) : '')

        if (pickedUrl) {
          return {
            metadata: {
              platform: 'douyin',
              engine: 'native-douyin',
              id: awemeId,
              title,
              author: String(item.author?.nickname || '抖音创作者'),
              durationSec: Math.round(Number(item.video?.duration || 0) / 1000),
              thumbnail: cover,
              webpageUrl: `https://www.douyin.com/video/${awemeId}`,
              description: desc.slice(0, 600),
              qualities:
                qualities.length > 0
                  ? qualities.map((q) => ({ label: q.label, height: q.height, ext: 'mp4' }))
                  : [{ label: '默认原画', ext: 'mp4' }]
            },
            stream: {
              videoUrl: pickedUrl,
              headers: { 'User-Agent': DESKTOP_UA, Referer: 'https://www.douyin.com/' },
              extension: '.mp4'
            }
          }
        }
      }
    }
  } catch {
    // Fallback to share page parsing below
  }

  // 2. 兜底解析 m.douyin.com / iesdouyin 分享页
  const shareRes = await safeFetch(`https://m.douyin.com/share/video/${encodeURIComponent(awemeId)}`, {
    headers: { 'User-Agent': MOBILE_UA },
    timeoutMs: 15_000,
    signal: options.signal,
    dnsLookup: options.dnsLookup,
    fetchImpl: options.fetchImpl
  })
  const html = await shareRes.response.text()
  const playMatch = /"play_addr"\s*:\s*\{[^}]*"url_list"\s*:\s*\["([^"]+)"/.exec(html)
  if (!playMatch) {
    throw new Error('抖音解析未获取到播放地址（可能需先在豆角视频下载插件中登录抖音账号，或触发了风控验证）')
  }
  const titleMatch = /<title>([^<]+)<\/title>/i.exec(html)
  const title = titleMatch ? titleMatch[1].replace(/\s*-\s*抖音.*$/, '').trim() : `抖音视频_${awemeId}`
  const coverMatch = /"cover"\s*:\s*\{[^}]*"url_list"\s*:\s*\["([^"]+)"/.exec(html)
  const videoUrl = sanitizeNoWatermarkDouyinUrl(playMatch[1].replace(/\\u0026/g, '&'))

  return {
    metadata: {
      platform: 'douyin',
      engine: 'native-douyin',
      id: awemeId,
      title: title || `抖音视频_${awemeId}`,
      author: '抖音创作者',
      durationSec: 0,
      thumbnail: coverMatch ? coverMatch[1].replace(/\\u0026/g, '&') : '',
      webpageUrl: `https://www.douyin.com/video/${awemeId}`,
      description: '',
      qualities: [{ label: '默认原画', ext: 'mp4' }]
    },
    stream: {
      videoUrl,
      headers: { 'User-Agent': DESKTOP_UA, Referer: 'https://www.douyin.com/' },
      extension: '.mp4'
    }
  }
}
