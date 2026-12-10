/**
 * 从候选地址中选出宿主下载引擎能接受的流地址。
 * B 站现在常把主地址放在带非标准端口（:8082）的第三方 CDN 上
 * （*.bilivideo.cn / *.edge.mountaintoys.cn），宿主 URL 授权策略会拒绝；
 * 这类条目通常同时带一个 bilivideo.com 的备用地址，优先选标准端口的官方域名。
 */
export function pickPlayableUrl(candidates: Array<string | undefined | null>): string | undefined {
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
    let score = -1
    if (https && host.endsWith('.bilivideo.com') && standardPort) score = 100
    else if (https && host.endsWith('.bilivideo.cn') && standardPort) score = 80
    else if (https && standardPort) score = 60
    else if (https) score = 10
    else if (host.endsWith('.bilivideo.com') && standardPort) score = 5
    else score = 0
    if (score > bestScore) {
      bestScore = score
      best = candidate
    }
  }
  return best
}
