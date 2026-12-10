/**
 * 选集 → 下载目标的纯逻辑。
 * 解析阶段产出的 EpisodeRef 直接带到入队阶段使用，
 * 避免两处各自推导 key 造成不匹配（曾导致“未能获取可下载的流地址”）。
 */

export type EpisodeSource = 'bilibili' | 'douyin'

export interface EpisodeRef {
  key: string
  title: string
  duration: number
  selected: boolean
  source: EpisodeSource
  /** B站 */
  bvid?: string
  /** B站分 P 的 cid；合集条目可能缺失，入队时再补 */
  cid?: number
  /** 抖音 */
  awemeId?: string
}

export interface BiliVideoLike {
  bvid: string
  title: string
  pages: { cid: number; page: number; part: string; duration: number }[]
}

export interface BiliSeasonLike {
  title: string
  episodes: { bvid: string; title: string; duration: number }[]
}

export interface DouyinItemLike {
  awemeId: string
  title: string
  desc: string
  duration: number
}

export interface DouyinResultLike {
  title: string
  items: DouyinItemLike[]
}

export function padIndex(index: number): string {
  return String(index + 1).padStart(2, '0')
}

/** 单 BV 视频（含多 P）→ 选集；每个分 P 带自己的 cid */
export function episodesFromBiliVideo(info: BiliVideoLike): EpisodeRef[] {
  return info.pages.map((page) => ({
    key: `bili:${info.bvid}:${page.cid}`,
    title: info.pages.length > 1 ? `P${page.page} ${page.part}` : info.title,
    duration: page.duration,
    selected: true,
    source: 'bilibili' as const,
    bvid: info.bvid,
    cid: page.cid
  }))
}

/** 合集 → 选集；条目只有 bvid，cid 在入队时按需补 */
export function episodesFromBiliSeason(season: BiliSeasonLike): EpisodeRef[] {
  return season.episodes.map((episode, index) => ({
    key: `bili:${episode.bvid}`,
    title: `${padIndex(index)} ${episode.title}`,
    duration: episode.duration,
    selected: true,
    source: 'bilibili' as const,
    bvid: episode.bvid
  }))
}

export function episodesFromDouyin(result: DouyinResultLike): EpisodeRef[] {
  return result.items.map((item, index) => ({
    key: `dy:${item.awemeId}`,
    title: `${padIndex(index)} ${item.title || item.desc || item.awemeId}`,
    duration: item.duration,
    selected: true,
    source: 'douyin' as const,
    awemeId: item.awemeId
  }))
}

export function selectEpisodes(episodes: EpisodeRef[]): EpisodeRef[] {
  return episodes.filter((episode) => episode.selected)
}

/**
 * B站条目在入队时需要遍历的分 P 列表。
 * 已有 cid 的直接复用（不再请求详情）；合集条目通过 detail 补全，失败则整条报错。
 */
export function resolveBiliTargets(
  episode: EpisodeRef,
  detailPages: { cid: number; page: number; part: string; duration: number }[]
): { cid: number; title: string; duration: number }[] {
  if (episode.cid) {
    return [{ cid: episode.cid, title: episode.title, duration: episode.duration }]
  }
  if (detailPages.length === 0) throw new Error(`「${episode.title}」没有可用的分集`)
  return detailPages.map((page) => ({
    cid: page.cid,
    title: detailPages.length > 1 ? `${episode.title} · P${page.page} ${page.part}` : episode.title,
    duration: page.duration || episode.duration
  }))
}
