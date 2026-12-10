/**
 * 解析用户输入的 Bilibili 链接或 BV/AV 号
 */
export function extractBiliId(input: string): { bvid?: string; aid?: string; shortUrl?: string } | null {
  const text = input.trim()
  if (!text) return null

  // 1. 匹配短链 b23.tv
  const shortMatch = text.match(/(https?:\/\/b23\.tv\/[a-zA-Z0-9]+)/i)
  if (shortMatch) {
    return { shortUrl: shortMatch[1] }
  }

  // 2. 匹配 BV 号 (标准 12 位: BV 开头 + 10位字母数字)
  const bvMatch = text.match(/(BV[a-zA-Z0-9]{10})/i)
  if (bvMatch) {
    return { bvid: bvMatch[1] }
  }

  // 3. 匹配 AV 号 (av 开头 + 纯数字)
  const avMatch = text.match(/av(\d+)/i)
  if (avMatch) {
    return { aid: avMatch[1] }
  }

  return null
}

/**
 * 从合集链接中解析 UP 主 mid 与 season_id。
 * 支持 space.bilibili.com/{mid}/lists/{sid}、channel/seriesdetail?sid= 与 /list/{mid}?sid=。
 */
export function parseSeasonInput(input: string): { mid: number; seasonId: number } | null {
  const text = typeof input === 'string' ? input : ''
  const list = text.match(/space\.bilibili\.com\/(\d+)\/lists\/(\d+)/i)
  if (list) return { mid: Number(list[1]), seasonId: Number(list[2]) }
  const series = text.match(/space\.bilibili\.com\/(\d+)\/channel\/(?:seriesdetail|collectiondetail)[^#]*[?&]sid=(\d+)/i)
  if (series) return { mid: Number(series[1]), seasonId: Number(series[2]) }
  const shared = text.match(/bilibili\.com\/list\/(\d+)[^#]*[?&]sid=(\d+)/i)
  if (shared) return { mid: Number(shared[1]), seasonId: Number(shared[2]) }
  return null
}
