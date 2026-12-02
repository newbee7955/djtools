/**
 * 远程协助 ICE 服务器探测 (ICE Probe)
 * 负责解析 ICE URL、探测 STUN/TURN 可达性，并按可达性构建 WebRTC iceServers 列表。
 * 背景：信令服务会下发 TURN 临时凭据，但 coturn 中继可能整机不可达，
 * 若仍把死掉的 turn: 候选塞进 ICE，会导致 701 建连失败、握手显著变慢。
 */

import crypto from 'node:crypto'
import dgram from 'node:dgram'
import { isIPv6 } from 'node:net'

export interface HostPort {
  host: string
  port: number
}

export interface IceServerSpec {
  urls: string | string[]
  username?: string
  credential?: string
}

/** 当前内置的五个国内高可用 STUN 节点（保持不变） */
export const DOMESTIC_STUN_URLS: string[] = [
  'stun:stun.douyucdn.cn:18000',
  'stun:stun.hitv.com:3478',
  'stun:stun.miwifi.com:3478',
  'stun:stun.chat.bilibili.com:3478',
  'stun:stun.cloudflare.com:3478'
]

/**
 * 解析 ICE URL 中的 host 与 port。
 * 支持 stun:/turns:/turn: 等 scheme，忽略 ?query（如 ?transport=udp|tcp）；
 * 无 host 或无数字端口时返回 null。
 */
export function parseIceUrlHostPort(url: string): HostPort | null {
  if (typeof url !== 'string') return null

  let rest = url.trim()
  if (!rest) return null

  // 去掉 scheme（stun: / stuns: / turn: / turns:）
  const schemeMatch = rest.match(/^(?:stun|stuns|turn|turns):/i)
  if (schemeMatch) {
    rest = rest.slice(schemeMatch[0].length)
  }
  // 兼容 stun://host:port 形式的双斜杠
  if (rest.startsWith('//')) {
    rest = rest.slice(2)
  }
  // 忽略查询串（transport 等）
  const queryIndex = rest.indexOf('?')
  if (queryIndex >= 0) {
    rest = rest.slice(0, queryIndex)
  }

  // host:port —— 取最后一个冒号作为分隔，兼容 IPv4 / 主机名
  const lastColon = rest.lastIndexOf(':')
  if (lastColon <= 0) return null

  const host = rest.slice(0, lastColon).trim()
  const portText = rest.slice(lastColon + 1).trim()
  if (!host) return null
  if (!/^\d+$/.test(portText)) return null

  const port = Number.parseInt(portText, 10)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null

  return { host: host.replace(/^\[|\]$/g, ''), port }
}

/**
 * 通过 UDP 发送最小 STUN Binding Request 探测目标是否可达。
 * 仅接受事务 ID 匹配的 STUN Binding Success；任意 UDP 回包不能证明 STUN 可用。
 * 无论成功失败都会关闭 socket。
 */
export function probeStunReachable(host: string, port: number, timeoutMs: number = 2000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let socket: dgram.Socket | null = null

    const finish = (result: boolean): void => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (socket) {
        try {
          socket.close()
        } catch {}
        socket = null
      }
      resolve(result)
    }

    try {
      socket = dgram.createSocket(isIPv6(host) ? 'udp6' : 'udp4')
    } catch {
      resolve(false)
      return
    }

    // STUN Binding Request: type 0x0001, length 0x0000, magic cookie 0x2112A442, 12 字节随机事务 ID
    const request = Buffer.alloc(20)
    request.writeUInt16BE(0x0001, 0)
    request.writeUInt16BE(0x0000, 2)
    request.writeUInt32BE(0x2112a442, 4)
    crypto.randomBytes(12).copy(request, 8)

    socket.on('message', (message) => {
      if (message.length < 20) return
      if (message.readUInt16BE(0) !== 0x0101) return
      if (message.readUInt32BE(4) !== 0x2112a442) return
      const declaredLength = message.readUInt16BE(2)
      if (declaredLength > message.length - 20) return
      if (!message.subarray(8, 20).equals(request.subarray(8, 20))) return
      finish(true)
    })
    socket.on('error', () => finish(false))

    timer = setTimeout(() => finish(false), timeoutMs)

    try {
      socket.send(request, port, host, (err) => {
        if (err) finish(false)
      })
    } catch {
      finish(false)
    }
  })
}

export interface TurnConfig {
  username: string
  credential: string
  urls: string[]
}

// A UDP TURN server can also supply the deployment's STUN fallback.
export function udpStunEndpoint(url: string): string | undefined {
  if (!/^(?:stun|turn):/i.test(url) || /[?&]transport=(?!udp(?:&|$))/i.test(url)) return
  const endpoint = parseIceUrlHostPort(url)
  if (!endpoint) return
  const host = isIPv6(endpoint.host) ? '[' + endpoint.host + ']' : endpoint.host.toLowerCase()
  return 'stun:' + host + ':' + endpoint.port
}

export function buildIceServers(opts: {
  turn: TurnConfig | null
  udpReachability?: ReadonlyMap<string, boolean>
}): IceServerSpec[] {
  const stunUrls = new Set(DOMESTIC_STUN_URLS)
  const turnUrls = new Set<string>()
  const unresponsiveRelays = new Set<string>()
  for (const raw of opts.turn?.urls ?? []) {
    const url = raw.trim()
    const endpoint = udpStunEndpoint(url)
    if (endpoint) {
      if (opts.udpReachability?.get(endpoint) === false) {
        if (/^turn:/i.test(url)) unresponsiveRelays.add(url)
        continue
      }
      stunUrls.add(endpoint)
    }
    if (/^turns?:/i.test(url)) turnUrls.add(url)
    else if (/^stuns?:/i.test(url) && !endpoint) stunUrls.add(url)
  }
  const servers: IceServerSpec[] = Array.from(stunUrls, (urls) => ({ urls }))
  // A TURN server may allow authenticated allocations while refusing anonymous STUN Binding.
  const relayUrls = turnUrls.size ? turnUrls : unresponsiveRelays
  if (opts.turn && relayUrls.size) {
    servers.push({ urls: [...relayUrls], username: opts.turn.username, credential: opts.turn.credential })
  }
  return servers
}
