export interface BiliPage {
  cid: number
  page: number
  part: string
  duration: number
  selected?: boolean
}

export interface BiliVideoInfo {
  bvid: string
  aid: number
  title: string
  desc: string
  pic: string
  duration: number
  owner: {
    mid: number
    name: string
    face: string
  }
  ugcSeason?: { id: number; mid: number; title: string }
  pages: BiliPage[]
}

export interface BiliStreamResult {
  quality: number
  videoUrl: string
  audioUrl?: string
  /** 备用候选地址（主地址下载失败时换线路重试），与 videoUrl 不同 */
  videoBackupUrl?: string
  audioBackupUrl?: string
}

export interface BiliSeasonEpisode {
  bvid: string
  aid: number
  title: string
  duration: number
  cover?: string
}

export interface BiliSeasonInfo {
  id: number
  mid: number
  title: string
  episodes: BiliSeasonEpisode[]
}
