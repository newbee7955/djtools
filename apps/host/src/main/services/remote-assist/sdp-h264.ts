/** Seed the media encoder on its own payload. VP8 often has no format parameters at all. */
export function withVideoStartBitrate(sdp: string, kbps: number): string {
  if (!sdp || !Number.isSafeInteger(kbps) || kbps <= 0) return sdp
  const newline = sdp.includes('\r\n') ? '\r\n' : '\n'
  return sdp.split(/(?=^m=)/m).map(section => {
    if (!section.startsWith('m=video ')) return section
    const lines = section.split(newline)
    const media = new Map<string, number>()
    const formats = new Map<string, number>()
    for (const [i, line] of lines.entries()) {
      const video = /^a=rtpmap:(\d+) (?:H264|H265|VP8|VP9|AV1)\//i.exec(line)
      if (video) media.set(video[1],i)
      const params = /^a=fmtp:(\d+) /.exec(line)
      if (params) formats.set(params[1],i)
    }
    for (const [pt, mapIndex] of media) {
      const index = formats.get(pt)
      const hint = 'x-google-start-bitrate=' + kbps
      if (index === undefined) lines[mapIndex] += newline + 'a=fmtp:' + pt + ' ' + hint
      else if (!/\bx-google-start-bitrate=/i.test(lines[index])) lines[index] += ';' + hint
    }
    return lines.join(newline)
  }).join('')
}

/**
 * 把 H264 payload type 挪到 video m-line 最前，并带上对应 RTX。
 * setCodecPreferences 在 recvonly transceiver 上经常被 Chromium 忽略，SDP 重排更可靠。
 */
export function preferH264InSdp(sdp: string): string {
  if (!sdp || typeof sdp !== 'string') return sdp

  const parts = sdp.split('m=')
  for (let i = 1; i < parts.length; i++) {
    if (parts[i].indexOf('video') !== 0) continue

    const match = parts[i].match(/^(.*?)(\r\n|\n)/)
    if (!match) continue
    const header = match[1]
    const rest = parts[i].slice(match[0].length)
    const headerParts = header.split(' ')
    if (headerParts.length < 4) continue

    const payloadTypes = headerParts.slice(3)
    const codecByPt: Record<string, string> = {}
    const aptByPt: Record<string, string> = {}
    rest.replace(/a=rtpmap:(\d+) ([^\s/]+)/g, (_all, pt, name) => {
      codecByPt[pt] = String(name).toUpperCase()
      return _all
    })
    rest.replace(/a=fmtp:(\d+) (.*)/g, (_all, pt, params) => {
      const apt = String(params).match(/(?:^|;)\s*apt=(\d+)/)
      if (apt) aptByPt[pt] = apt[1]
      return _all
    })

    const h264Pts = payloadTypes.filter((pt) => codecByPt[pt] === 'H264')
    if (h264Pts.length === 0) continue

    const h264RtxPts = payloadTypes.filter(
      (pt) => codecByPt[pt] === 'RTX' && h264Pts.indexOf(aptByPt[pt]) >= 0
    )
    const used: Record<string, boolean> = {}
    h264Pts.concat(h264RtxPts).forEach((pt) => {
      used[pt] = true
    })
    const others = payloadTypes.filter((pt) => !used[pt])
    const reordered = h264Pts.concat(h264RtxPts, others)
    parts[i] = headerParts.slice(0, 3).concat(reordered).join(' ') + match[2] + rest
  }

  return parts.join('m=')
}
