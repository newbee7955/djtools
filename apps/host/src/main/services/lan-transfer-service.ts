import { app, dialog, shell } from 'electron'
import http from 'http'
import os from 'os'
import path from 'path'
import fs from 'fs'
import { EventEmitter } from 'events'
import QRCode from 'qrcode'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { LanPairing, sessionLifetime } from './lan-pairing.ts'
import { LanHttpError, receiveUpload, readJson, textLimit, uploadLimits } from './lan-upload.ts'
import type {
  LanTransferServerStatus,
  LanTransferSharedFile,
  LanTransferReceivedFile,
  LanTransferMessage
} from '@doujiao/plugin-sdk'

interface NicItem {
  name: string
  ip: string
  isDefault: boolean
}

interface ConnectedDevice {
  id: string
  deviceName: string
  ip: string
  lastSeen: number
  sseCount: number
}

export class LanTransferService extends EventEmitter {
  private static instance: LanTransferService
  private server: http.Server | null = null
  private running = false
  private currentPort = 8899
  private currentIp = ''
  private saveDirectory: string
  private configFile: string

  private sharedFiles: LanTransferSharedFile[] = []
  private receivedFiles: LanTransferReceivedFile[] = []
  private messages: LanTransferMessage[] = []
  private connectedDevices = new Map<string, ConnectedDevice>()
  private sseClients = new Set<http.ServerResponse>()
  private deviceSseMap = new Map<http.ServerResponse, string>()
  private cleanupTimer: NodeJS.Timeout | null = null

  private readonly pairing = new LanPairing()
  private autoPinInQr = true
  private lifecycle = Promise.resolve()
  private activeUploads = 0
  private readonly uploadTasks = new Set<Promise<unknown>>()
  private qrCache?: { url: string; svg: Promise<string> }

  private constructor() {
    super()
    this.configFile = path.join(app.getPath('userData'), 'lan-transfer-config.json')
    this.saveDirectory = path.join(app.getPath('downloads'), '豆角快传')
    this.loadConfig()
    this.ensureSaveDirectory()
  }

  public static getInstance(): LanTransferService {
    if (!LanTransferService.instance) {
      LanTransferService.instance = new LanTransferService()
    }
    return LanTransferService.instance
  }

  // --- 配置加载与持久化 ---
  private loadConfig(): void {
    if (fs.existsSync(this.configFile)) {
      try {
        const raw = fs.readFileSync(this.configFile, 'utf-8')
        const data = JSON.parse(raw)
        if (data.saveDirectory && fs.existsSync(data.saveDirectory)) {
          this.saveDirectory = data.saveDirectory
        }
        if (data.receivedFiles && Array.isArray(data.receivedFiles)) {
          this.receivedFiles = data.receivedFiles.filter((f: any) => fs.existsSync(f.localPath))
        }
        if (data.messages && Array.isArray(data.messages)) {
          this.messages = data.messages.slice(-50)
        }
        if (data.autoPinInQr !== undefined) {
          this.autoPinInQr = !!data.autoPinInQr
        }
        if ('authPin' in data || 'authEnabled' in data) this.saveConfig()
      } catch (err) {
        console.warn('[LanTransferService] 加载配置文件失败:', err)
      }
    }
  }

  private saveConfig(): void {
    try {
      const data = {
        saveDirectory: this.saveDirectory,
        receivedFiles: this.receivedFiles,
        messages: this.messages.slice(-50),
        autoPinInQr: this.autoPinInQr
      }
      const pending = this.configFile + '.tmp'
      try {
        fs.writeFileSync(pending, JSON.stringify(data), { encoding: 'utf-8', mode: 0o600 })
        fs.renameSync(pending, this.configFile)
      } finally {
        fs.rmSync(pending, { force: true })
      }
    } catch (err) {
      console.error('[LanTransferService] 写入配置文件失败:', err)
    }
  }

  private ensureSaveDirectory(): void {
    if (!fs.existsSync(this.saveDirectory)) {
      try {
        fs.mkdirSync(this.saveDirectory, { recursive: true })
      } catch (err) {
        console.error('[LanTransferService] 创建接收目录失败:', err)
      }
    }
  }

  // --- 智能多网卡 IPv4 探测 ---
  public getAvailableIps(): NicItem[] {
    const interfaces = os.networkInterfaces()
    const results: NicItem[] = []

    const virtualKeywords = [
      'wsl',
      'vethernet',
      'virtual',
      'vmware',
      'hyper-v',
      'loopback',
      'docker',
      'tailscale',
      'zerotier',
      'tap',
      'tun',
      'pseudo',
      'npcap'
    ]

    for (const [name, addrs] of Object.entries(interfaces)) {
      if (!addrs) continue
      const lowerName = name.toLowerCase()
      const isVirtual = virtualKeywords.some((k) => lowerName.includes(k))
      if (isVirtual) continue

      for (const addr of addrs) {
        // 过滤 IPv6 与回环接口
        if (addr.family !== 'IPv4' || addr.internal) continue
        const ip = addr.address
        if (!ip || ip.startsWith('127.')) continue

        // 仅收录常见局域网 IP
        if (ip.startsWith('192.168.') || ip.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) {
          results.push({
            name: `${name} (${ip})`,
            ip,
            isDefault: false
          })
        }
      }
    }

    // 智能排序：Wi-Fi / WLAN 优先，192.168.x.x 优先
    results.sort((a, b) => {
      const aLower = a.name.toLowerCase()
      const bLower = b.name.toLowerCase()
      const aWifi = aLower.includes('wi-fi') || aLower.includes('wlan') || aLower.includes('wireless')
      const bWifi = bLower.includes('wi-fi') || bLower.includes('wlan') || bLower.includes('wireless')
      if (aWifi && !bWifi) return -1
      if (!aWifi && bWifi) return 1

      const a192 = a.ip.startsWith('192.168.')
      const b192 = b.ip.startsWith('192.168.')
      if (a192 && !b192) return -1
      if (!a192 && b192) return 1
      return 0
    })

    if (results.length > 0) {
      results[0].isDefault = true
    } else {
      // 兜底回退
      results.push({
        name: '本地回环 (127.0.0.1)',
        ip: '127.0.0.1',
        isDefault: true
      })
    }

    return results
  }

  // --- 二维码生成 ---
  private async generateQrCodeSvg(text: string): Promise<string> {
    try {
      return await QRCode.toString(text, {
        type: 'svg',
        margin: 1,
        color: {
          dark: '#0f172a',
          light: '#ffffff'
        }
      })
    } catch (err) {
      console.error('[LanTransferService] 生成二维码失败:', err)
      return ''
    }
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.lifecycle.then(action)
    this.lifecycle = operation.then(
      () => {},
      () => {}
    )
    return operation
  }

  private selectedIp(ip?: string): string {
    const available = this.getAvailableIps()
    const recorded = available.find((a) => a.ip === this.currentIp)
    const selected = ip || (recorded || available.find((a) => a.isDefault) || available[0])?.ip || '127.0.0.1'
    if (selected !== '127.0.0.1' && !available.some((a) => a.ip === selected))
      throw Error('请选择本机可用的局域网网卡')
    return selected
  }

  public startServer(options?: {
    port?: number
    ip?: string
    saveDirectory?: string
  }): Promise<LanTransferServerStatus> {
    return this.serialize(async () => {
      const ip = this.selectedIp(options?.ip)
      if (
        this.server &&
        ip === this.currentIp &&
        (options?.port === undefined || options.port === 0 || options.port === this.currentPort)
      )
        return this.getStatus()
      const port = options?.port ?? (this.running ? this.currentPort : 8899)
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('无效的端口')
      if (options?.saveDirectory && fs.existsSync(options.saveDirectory))
        this.saveDirectory = options.saveDirectory
      await this.closeListener()
      return this.bind(ip, port)
    })
  }

  private async bind(ip: string, requestedPort: number): Promise<LanTransferServerStatus> {
    this.ensureSaveDirectory()
    for (let port = requestedPort; port <= Math.min(65535, requestedPort + 15); port++) {
      const server = http.createServer(
        { maxHeaderSize: 16384, headersTimeout: 10000, requestTimeout: 120000 },
        (req, res) => {
          void this.handleHttpRequest(req, res).catch((e: unknown) => {
            if (res.destroyed || res.writableEnded) return
            if (res.headersSent) {
              res.destroy()
              return
            }
            const status = e instanceof LanHttpError ? e.status : 500
            res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(
              JSON.stringify({ success: false, error: e instanceof LanHttpError ? e.message : '请求未完成' })
            )
          })
        }
      )
      server.maxConnections = 64
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(port, ip, () => {
            server.off('error', reject)
            resolve()
          })
        })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE' && port < Math.min(65535, requestedPort + 15))
          continue
        throw e
      }
      this.server = server
      this.running = true
      this.currentIp = ip
      this.currentPort = (server.address() as { port: number }).port
      this.startHousekeeping()
      this.emitEvent({ type: 'server-status', payload: { running: true, ip, port: this.currentPort } })
      return this.getStatus()
    }
    throw Error('没有可用的监听端口')
  }

  private async closeListener(): Promise<boolean> {
    const server = this.server
    this.server = null
    this.running = false
    this.stopHousekeeping()
    this.revokeSessions()
    if (server) {
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()))
      server.closeAllConnections()
      await stopped
      await Promise.allSettled([...this.uploadTasks])
      this.emitEvent({ type: 'server-status', payload: { running: false } })
    }
    return true
  }
  private revokeSessions() {
    for (const client of this.sseClients) client.end()
    this.sseClients.clear()
    this.deviceSseMap.clear()
    this.connectedDevices.clear()
    this.pairing.revoke()
    this.qrCache = undefined
  }
  public stopServer() {
    return this.serialize(() => this.closeListener())
  }
  public switchIp(newIp: string): Promise<LanTransferServerStatus> {
    return this.serialize(async () => {
      const ip = this.selectedIp(newIp)
      if (ip === this.currentIp) return this.getStatus()
      if (!this.running) {
        this.currentIp = ip
        return this.getStatus()
      }
      const port = this.currentPort
      await this.closeListener()
      return this.bind(ip, port)
    })
  }
  // Kept for older installed plugins. All current listeners require pairing.
  public async setAuthEnabled(_enabled: boolean) {
    return this.getStatus()
  }
  public async refreshPin(): Promise<LanTransferServerStatus> {
    this.broadcastSse('auth-changed', { pinRefreshed: true })
    this.revokeSessions()
    this.emitEvent({ type: 'server-status', payload: { running: this.running } })
    return this.getStatus()
  }
  public async setAutoPinInQr(enabled: boolean): Promise<LanTransferServerStatus> {
    this.autoPinInQr = enabled
    this.pairing.rotateInvitation()
    this.saveConfig()
    this.emitEvent({ type: 'server-status', payload: { running: this.running } })
    return this.getStatus()
  }

  // --- 心跳保活与自动清理定时器 ---
  private startHousekeeping(): void {
    if (this.cleanupTimer) return
    this.cleanupTimer = setInterval(() => {
      this.housekeeping()
    }, 2000)
  }

  private stopHousekeeping(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
  }

  private housekeeping(): void {
    this.pairing.expire()
    const now = Date.now()
    const toRemove: string[] = []

    for (const [id, dev] of this.connectedDevices.entries()) {
      // 若无活跃 SSE 连接且超过 7 秒无心跳，或者有活跃 SSE 但超过 15 秒无任何交互
      const timeoutLimit = (dev.sseCount || 0) > 0 ? 15000 : 7000
      if (now - dev.lastSeen > timeoutLimit) {
        toRemove.push(id)
      }
    }

    for (const id of toRemove) {
      const dev = this.connectedDevices.get(id)
      if (dev) {
        this.connectedDevices.delete(id)
        console.log(`[LanTransferService] 设备下线 (超时清理): ${dev.deviceName} (${dev.ip})`)
        this.emitEvent({
          type: 'device-disconnected',
          payload: { deviceId: dev.id, deviceName: dev.deviceName, ip: dev.ip }
        })
        this.broadcastSse('device-count', { count: this.connectedDevices.size })
      }
    }
  }

  // --- 获取当前服务状态 ---
  public async getStatus(): Promise<LanTransferServerStatus> {
    const allIps = this.getAvailableIps()
    if (!this.currentIp && allIps.length > 0) {
      this.currentIp = (allIps.find((i) => i.isDefault) || allIps[0]).ip
    }

    const baseUrl = `http://${this.currentIp}:${this.currentPort}`
    const invitation = this.running ? this.pairing.invitation() : undefined
    const url = invitation && this.autoPinInQr ? baseUrl + '/#pair=' + invitation.ticket : baseUrl
    if (this.running && this.qrCache?.url !== url) this.qrCache = { url, svg: this.generateQrCodeSvg(url) }
    const qrCodeSvg = this.running ? await this.qrCache!.svg : ''
    const devices = Array.from(this.connectedDevices.values())

    return {
      running: this.running,
      port: this.currentPort,
      ip: this.currentIp,
      allIps,
      url,
      qrCodeSvg,
      connectedDevices: devices,
      saveDirectory: this.saveDirectory,
      authEnabled: true,
      authPin: invitation?.pin || '',
      pairExpiresAt: invitation?.expiresAt,
      autoPinInQr: this.autoPinInQr
    }
  }

  // --- 设备识别辅助 ---
  private identifyDevice(userAgent: string): string {
    const ua = userAgent || ''
    if (/iPhone/i.test(ua)) return 'iPhone'
    if (/iPad/i.test(ua)) return 'iPad'
    if (/Android/i.test(ua)) {
      const match = ua.match(/;\s*([^;]+?)\s*Build/i)
      return match ? match[1].trim() : 'Android 手机'
    }
    if (/Macintosh/i.test(ua)) return 'Mac 电脑'
    if (/Windows/i.test(ua)) return 'Windows 电脑'
    return '移动设备'
  }

  private recordDevice(req: http.IncomingMessage, explicitId?: string, customName?: string): ConnectedDevice {
    const ip = req.socket.remoteAddress?.replace(/^.*:/, '') || '127.0.0.1'
    const ua = req.headers['user-agent'] || ''
    const deviceName = (customName || this.identifyDevice(ua)).slice(0, 64)
    const deviceId = explicitId || `${ip}_${deviceName}`

    const existing = this.connectedDevices.get(deviceId)
    if (!existing) {
      const dev: ConnectedDevice = {
        id: deviceId,
        deviceName,
        ip,
        lastSeen: Date.now(),
        sseCount: 0
      }
      this.connectedDevices.set(deviceId, dev)
      console.log(`[LanTransferService] 设备上线: ${deviceName} (${ip}) id=${deviceId}`)
      this.emitEvent({
        type: 'device-connected',
        payload: { deviceId, deviceName, ip }
      })
      this.broadcastSse('device-count', { count: this.connectedDevices.size })
      return dev
    } else {
      existing.lastSeen = Date.now()
      if (customName && customName !== existing.deviceName) {
        existing.deviceName = customName
      }
      return existing
    }
  }

  // --- SSE 实时推送 ---
  private broadcastSse(eventType: string, data: any): void {
    const payload = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of this.sseClients) {
      try {
        if (client.writableLength > 128 * 1024) {
          client.destroy()
          continue
        }
        client.write(payload)
      } catch {
        this.sseClients.delete(client)
      }
    }
  }

  private emitEvent(event: any): void {
    this.emit('lan-event', event)
  }

  // --- HTTP 请求分发 ---
  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const origin = 'http://' + this.currentIp + ':' + this.currentPort
    const urlObj = new URL(req.url || '/', origin)
    const { pathname } = urlObj
    const method = req.method || 'GET'
    const ip = req.socket.remoteAddress || ''
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    }
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (
      !this.running ||
      req.headers.host !== this.currentIp + ':' + this.currentPort ||
      urlObj.origin !== origin ||
      (req.headers.origin && req.headers.origin !== origin) ||
      (req.headers['sec-fetch-site'] === 'cross-site' && method !== 'GET')
    ) {
      json(403, { error: '请求来源不匹配' })
      return
    }
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
      })
      res.end(this.getMobileH5Html())
      return
    }
    if (method === 'GET' && pathname === '/api/status') {
      json(200, { authRequired: true })
      return
    }
    if (method === 'POST' && pathname === '/api/auth/verify') {
      const payload = await readJson(req, 4096)
      if (!this.running || this.currentIp !== req.socket.localAddress) {
        json(403, { error: '监听已结束' })
        return
      }
      const result = this.pairing.exchange(ip, {
        pin: payload.pin,
        ticket: this.autoPinInQr ? payload.ticket : undefined
      })
      if (result.status !== 200) {
        if (result.status === 429) res.setHeader('Retry-After', '60')
        json(result.status, {
          success: false,
          error: result.status === 429 ? '配对尝试过多，请稍后重试' : '配对码已失效，请使用电脑上的新码'
        })
        return
      }
      const session = result.session
      const name = typeof payload.deviceName === 'string' ? payload.deviceName.trim().slice(0, 64) : undefined
      const device = this.recordDevice(req, session.id, name)
      res.setHeader(
        'Set-Cookie',
        'doujiao_lan_' +
          this.currentPort +
          '=' +
          session.token +
          '; HttpOnly; SameSite=Strict; Path=/api/; Max-Age=' +
          sessionLifetime / 1000
      )
      // Older local API clients can still use Authorization. The H5 relies solely on the HttpOnly cookie.
      json(200, {
        success: true,
        token: session.token,
        deviceId: device.id,
        deviceName: device.deviceName,
        pcName: os.hostname()
      })
      return
    }
    const cookiePrefix = 'doujiao_lan_' + this.currentPort + '='
    const cookie = (req.headers.cookie || '')
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(cookiePrefix))
      ?.slice(cookiePrefix.length)
    const bearer = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(req.headers.authorization || '')?.[1]
    const session = this.pairing.authorize(bearer || cookie || '', ip)
    if (!session) {
      json(401, { success: false, needPin: true, error: '请先配对' })
      return
    }
    const write = method === 'POST' && (pathname === '/api/messages' || pathname === '/api/upload')
    if (!this.pairing.allowRequest(session, write)) {
      req.resume()
      res.setHeader('Retry-After', '60')
      json(429, { error: '请求过于频繁，请稍后重试' })
      return
    }
    const signal = session.controller.signal
    const revoked = () => res.destroy()
    signal.addEventListener('abort', revoked, { once: true })
    res.once('close', () => signal.removeEventListener('abort', revoked))
    const currentDevice = this.recordDevice(req, session.id)
    const deviceName = currentDevice.deviceName
    if (pathname === '/api/leave' && method === 'POST') {
      this.connectedDevices.delete(session.id)
      this.emitEvent({ type: 'device-disconnected', payload: { deviceId: session.id, deviceName, ip } })
      json(200, { success: true })
      return
    }
    if (pathname === '/api/heartbeat' && method === 'GET') {
      json(200, { success: true, timestamp: Date.now() })
      return
    }

    // 6. SSE 实时事件流
    if (pathname === '/api/events' && method === 'GET') {
      if (this.sseClients.size >= 32 || currentDevice.sseCount >= 3) {
        json(429, { error: '连接数已达上限' })
        return
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      })
      res.write(`event: init\ndata: ${JSON.stringify({ connected: true })}\n\n`)
      this.sseClients.add(res)
      this.deviceSseMap.set(res, currentDevice.id)
      currentDevice.sseCount = (currentDevice.sseCount || 0) + 1

      res.on('close', () => {
        this.sseClients.delete(res)
        const dId = this.deviceSseMap.get(res)
        this.deviceSseMap.delete(res)
        if (dId && this.connectedDevices.has(dId)) {
          const target = this.connectedDevices.get(dId)!
          target.sseCount = Math.max(0, (target.sseCount || 1) - 1)
          if (target.sseCount === 0) {
            // 当 SSE 连接断开且无其它活跃连接时，将 lastSeen 提前以触发快速离线清理
            target.lastSeen = Date.now() - 5000
          }
        }
      })
      return
    }

    // 4. 获取电脑端待发/共享文件列表
    if (pathname === '/api/files' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          files: this.sharedFiles.map((f) => ({
            id: f.id,
            name: f.name,
            size: f.size,
            mimeType: f.mimeType,
            createdAt: f.createdAt,
            downloadCount: f.downloadCount
          }))
        })
      )
      return
    }

    // 5. 手机端下载电脑文件 (支持 HTTP Range 断点续传与媒体播放)
    if (pathname.startsWith('/api/download/') && method === 'GET') {
      const fileId = pathname.replace('/api/download/', '').trim()
      const target = this.sharedFiles.find((f) => f.id === fileId)
      const stat = target && (await fs.promises.stat(target.localPath).catch(() => undefined))
      if (!target || !stat?.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('文件不存在或已被移除')
        return
      }

      const filePath = target.localPath
      const fileSize = stat.size
      const range = req.headers.range

      const encodedName = encodeURIComponent(target.name)
      const disposition = `attachment; filename="${encodedName}"; filename*=UTF-8''${encodedName}`

      let start = 0,
        end = fileSize - 1
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range)
        if (match && (match[1] || match[2])) {
          start = match[1] ? Number(match[1]) : Math.max(0, fileSize - Number(match[2]))
          end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end
        }
        if (
          !match ||
          (!match[1] && !match[2]) ||
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start > end ||
          start >= fileSize
        ) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + fileSize })
          res.end()
          return
        }
        res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + fileSize)
      }
      target.downloadCount = (target.downloadCount || 0) + 1
      this.emitEvent({
        type: 'share-downloaded',
        payload: { fileId: target.id, fileName: target.name, deviceName }
      })
      this.broadcastSse('files-updated', { count: this.sharedFiles.length })

      res.writeHead(range ? 206 : 200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': Math.max(0, end - start + 1),
        'Content-Type': target.mimeType || 'application/octet-stream',
        'Content-Disposition': disposition
      })
      if (!fileSize) {
        res.end()
        return
      }
      await pipeline(fs.createReadStream(filePath, { start, end }), res, { signal })
      return
    }

    if (pathname === '/api/upload' && method === 'POST') {
      if (this.activeUploads >= 2) {
        req.resume()
        json(429, { error: '正在接收其他文件，请稍后重试' })
        return
      }
      this.activeUploads++
      let lastProgress = 0
      const task = receiveUpload(req, this.saveDirectory, uploadLimits, signal, (fileName, bytesReceived) => {
        if (Date.now() - lastProgress < 100) return
        lastProgress = Date.now()
        this.emitEvent({ type: 'upload-progress', payload: { fileName, bytesReceived, deviceName } })
      })
      this.uploadTasks.add(task)
      try {
        const received = await task
        const records = received.map((file) => ({
          ...file,
          id: randomUUID(),
          senderDevice: deviceName,
          senderIp: ip,
          receivedAt: Date.now()
        }))
        this.receivedFiles.unshift(...records)
        this.receivedFiles = this.receivedFiles.slice(0, 1000)
        this.saveConfig()
        for (const record of records) this.emitEvent({ type: 'file-received', payload: record })
        json(200, {
          success: true,
          files: records.map(({ id, name, size, mimeType }) => ({ id, name, size, mimeType }))
        })
      } finally {
        this.uploadTasks.delete(task)
        this.activeUploads--
      }
      return
    }
    if (pathname === '/api/messages') {
      if (method === 'GET') {
        json(200, { messages: this.messages })
        return
      }
      if (method === 'POST') {
        const input = await readJson(req, 6 * textLimit + 1024)
        signal.throwIfAborted()
        const text = typeof input.text === 'string' ? input.text.trim() : ''
        if (!text) {
          json(400, { success: false, error: '请输入文字' })
          return
        }
        if (Buffer.byteLength(text) > textLimit) {
          json(413, { error: '文字超过大小限制' })
          return
        }
        const message: LanTransferMessage = {
          id: randomUUID(),
          text,
          sender: 'mobile',
          senderDevice: deviceName,
          timestamp: Date.now()
        }
        this.messages = [...this.messages.slice(-49), message]
        this.saveConfig()
        this.broadcastSse('message-received', message)
        this.emitEvent({ type: 'message-received', payload: message })
        json(200, { success: true, message })
        return
      }
    }

    // 未匹配路由
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('Not Found')
  }

  // --- PC 端操作接口 ---
  public addShareFiles(filePaths: string[]): LanTransferSharedFile[] {
    const added: LanTransferSharedFile[] = []
    for (const fp of filePaths) {
      if (!fs.existsSync(fp)) continue
      const stat = fs.statSync(fp)
      if (stat.isDirectory()) continue // 暂不支持直接分享整个目录，建议打包后分享

      const name = path.basename(fp)
      const ext = path.extname(name).toLowerCase()
      let mimeType = 'application/octet-stream'
      if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'].includes(ext)) {
        mimeType = `image/${ext.replace('.', '')}`
      } else if (['.mp4', '.mov', '.mkv', '.webm', '.avi'].includes(ext)) {
        mimeType = `video/${ext.replace('.', '')}`
      } else if (['.mp3', '.m4a', '.flac', '.wav', '.aac'].includes(ext)) {
        mimeType = `audio/${ext.replace('.', '')}`
      } else if (['.txt', '.md', '.json', '.js', '.ts'].includes(ext)) {
        mimeType = 'text/plain'
      } else if (ext === '.pdf') {
        mimeType = 'application/pdf'
      }

      const item: LanTransferSharedFile = {
        id: `share_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name,
        size: stat.size,
        localPath: fp,
        mimeType,
        downloadCount: 0,
        createdAt: Date.now()
      }
      if (this.sharedFiles.length >= 1000) break
      this.sharedFiles.push(item)
      added.push(item)
    }

    this.broadcastSse('files-updated', { count: this.sharedFiles.length })
    return added
  }

  public removeShareFile(id: string): boolean {
    const index = this.sharedFiles.findIndex((f) => f.id === id)
    if (index >= 0) {
      this.sharedFiles.splice(index, 1)
      this.broadcastSse('files-updated', { count: this.sharedFiles.length })
      return true
    }
    return false
  }

  public getShareFiles(): LanTransferSharedFile[] {
    return this.sharedFiles
  }

  public getReceivedFiles(): LanTransferReceivedFile[] {
    return this.receivedFiles
  }

  public deleteReceivedFile(id: string): boolean {
    const index = this.receivedFiles.findIndex((f) => f.id === id)
    if (index >= 0) {
      const [removed] = this.receivedFiles.splice(index, 1)
      try {
        if (fs.existsSync(removed.localPath)) {
          fs.unlinkSync(removed.localPath)
        }
      } catch (err) {
        console.warn('[LanTransferService] 删除本地接收文件失败:', err)
      }
      this.saveConfig()
      return true
    }
    return false
  }

  public async openFile(localPath: string): Promise<boolean> {
    if (fs.existsSync(localPath)) {
      await shell.openPath(localPath)
      return true
    }
    return false
  }

  public showItemInFolder(localPath: string): boolean {
    if (fs.existsSync(localPath)) {
      shell.showItemInFolder(localPath)
      return true
    }
    return false
  }

  public async selectFilesToSend(): Promise<{ canceled: boolean; filePaths: string[] }> {
    const res = await dialog.showOpenDialog({
      title: '选择要发送给手机的文件',
      properties: ['openFile', 'multiSelections']
    })
    return {
      canceled: res.canceled,
      filePaths: res.filePaths
    }
  }

  public async selectSaveDirectory(): Promise<{ canceled: boolean; directoryPath?: string }> {
    const res = await dialog.showOpenDialog({
      title: '选择手机文件接收保存目录',
      defaultPath: this.saveDirectory,
      properties: ['openDirectory', 'createDirectory']
    })
    if (!res.canceled && res.filePaths.length > 0) {
      this.saveDirectory = res.filePaths[0]
      this.saveConfig()
      return { canceled: false, directoryPath: this.saveDirectory }
    }
    return { canceled: true }
  }

  public async openSaveDirectory(): Promise<void> {
    this.ensureSaveDirectory()
    await shell.openPath(this.saveDirectory)
  }

  public sendTextMessage(text: string): LanTransferMessage {
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > textLimit)
      throw Error('文字为空或超过 64 KiB')
    const msg: LanTransferMessage = {
      id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      text: text.trim(),
      sender: 'pc',
      senderDevice: `${os.hostname()} (电脑)`,
      timestamp: Date.now()
    }
    this.messages = [...this.messages.slice(-49), msg]
    this.saveConfig()

    this.broadcastSse('message-received', msg)
    this.emitEvent({
      type: 'message-received',
      payload: msg
    })
    return msg
  }

  public getMessages(): LanTransferMessage[] {
    return this.messages
  }

  public clearMessages(): boolean {
    this.messages = []
    this.saveConfig()
    this.broadcastSse('messages-cleared', {})
    return true
  }

  public async setSaveDirectory(dirPath: string): Promise<boolean> {
    if (!dirPath || typeof dirPath !== 'string') return false
    try {
      this.saveDirectory = dirPath
      this.ensureSaveDirectory()
      this.saveConfig()
      return true
    } catch {
      return false
    }
  }

  // --- 移动端 H5 完整单页代码 (零外部网络依赖，离线 Wi-Fi 亦可流畅秒开) ---
  private getMobileH5Html(): string {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>豆角快传 - 手机传输助手</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; -webkit-tap-highlight-color: transparent; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      background: #0f172a;
      color: #f8fafc;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    header {
      background: #1e293b;
      padding: 14px 16px;
      border-bottom: 1px solid #334155;
      display: flex;
      align-items: center;
      justify-content: space-between;
      position: sticky;
      top: 0;
      z-index: 50;
    }
    .logo-area { display: flex; align-items: center; gap: 8px; }
    .logo-icon { font-size: 20px; }
    .logo-title { font-weight: 700; font-size: 16px; color: #38bdf8; }
    .status-badge {
      font-size: 12px;
      display: flex;
      align-items: center;
      gap: 6px;
      background: rgba(16, 185, 129, 0.15);
      color: #34d399;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid rgba(16, 185, 129, 0.3);
    }
    .status-dot { width: 7px; height: 7px; border-radius: 50%; background: #10b981; }

    nav {
      display: flex;
      background: #1e293b;
      border-bottom: 1px solid #334155;
    }
    .nav-btn {
      flex: 1;
      padding: 12px 0;
      text-align: center;
      font-size: 14px;
      font-weight: 600;
      color: #94a3b8;
      border: none;
      background: none;
      cursor: pointer;
      position: relative;
    }
    .nav-btn.active { color: #38bdf8; }
    .nav-btn.active::after {
      content: '';
      position: absolute;
      bottom: 0;
      left: 20%;
      right: 20%;
      height: 3px;
      background: #38bdf8;
      border-radius: 3px;
    }

    main { flex: 1; padding: 16px; max-width: 600px; margin: 0 auto; width: 100%; }
    .tab-pane { display: none; }
    .tab-pane.active { display: block; }

    /* 上传区域 */
    .upload-card {
      background: #1e293b;
      border: 2px dashed #475569;
      border-radius: 16px;
      padding: 24px 16px;
      text-align: center;
      margin-bottom: 20px;
    }
    .upload-btns {
      display: flex;
      flex-direction: column;
      gap: 12px;
      margin-top: 16px;
    }
    .btn-action {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 14px;
      font-size: 15px;
      font-weight: 600;
      border-radius: 12px;
      border: none;
      cursor: pointer;
      width: 100%;
    }
    .btn-primary { background: #0284c7; color: #fff; box-shadow: 0 4px 12px rgba(2, 132, 199, 0.3); }
    .btn-secondary { background: #334155; color: #e2e8f0; }

    /* 进度条与状态 */
    .progress-box {
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 12px;
      padding: 14px;
      margin-top: 16px;
      display: none;
    }
    .progress-header { display: flex; justify-content: space-between; font-size: 13px; margin-bottom: 8px; }
    .progress-bar-bg { width: 100%; height: 8px; background: #334155; border-radius: 999px; overflow: hidden; }
    .progress-bar-fill { height: 100%; width: 0%; background: #38bdf8; transition: width 0.15s ease; }

    /* 文件卡片 */
    .file-item {
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 12px;
      padding: 12px 14px;
      margin-bottom: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .file-info { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
    .file-icon { font-size: 24px; flex-shrink: 0; }
    .file-name { font-size: 14px; font-weight: 600; color: #f1f5f9; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .file-meta { font-size: 11px; color: #94a3b8; margin-top: 2px; }
    .file-dl-btn {
      background: #0284c7;
      color: white;
      text-decoration: none;
      padding: 7px 14px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      flex-shrink: 0;
    }

    /* 文本互传 */
    .chat-box {
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin-bottom: 70px;
    }
    .chat-bubble {
      max-width: 85%;
      padding: 10px 14px;
      border-radius: 14px;
      font-size: 14px;
      line-height: 1.5;
      word-break: break-all;
      position: relative;
    }
    .chat-bubble.pc {
      align-self: flex-start;
      background: #1e293b;
      border: 1px solid #334155;
      color: #f1f5f9;
    }
    .chat-bubble.mobile {
      align-self: flex-end;
      background: #0284c7;
      color: #fff;
    }
    .chat-time { font-size: 10px; opacity: 0.7; margin-top: 4px; text-align: right; }
    .chat-copy-btn {
      display: inline-block;
      margin-top: 6px;
      font-size: 11px;
      padding: 3px 8px;
      border-radius: 6px;
      background: rgba(255,255,255,0.15);
      color: #e2e8f0;
      cursor: pointer;
      border: none;
    }

    .chat-input-bar {
      position: fixed;
      bottom: 0;
      left: 0;
      right: 0;
      background: #1e293b;
      border-top: 1px solid #334155;
      padding: 10px 14px;
      display: flex;
      gap: 8px;
      max-width: 600px;
      margin: 0 auto;
    }
    .chat-input {
      flex: 1;
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 10px;
      padding: 10px 12px;
      color: #fff;
      font-size: 14px;
      outline: none;
    }
    .chat-send-btn {
      background: #0284c7;
      color: #fff;
      border: none;
      padding: 0 16px;
      border-radius: 10px;
      font-weight: 600;
      font-size: 14px;
    }

    .empty-tip {
      text-align: center;
      padding: 40px 0;
      color: #64748b;
      font-size: 14px;
    }
    .toast {
      position: fixed;
      top: 70px;
      left: 50%;
      transform: translateX(-50%);
      background: rgba(15, 23, 42, 0.9);
      color: #38bdf8;
      border: 1px solid #0284c7;
      padding: 8px 16px;
      border-radius: 999px;
      font-size: 13px;
      z-index: 100;
      display: none;
    }
    .auth-modal {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.96);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 1000;
      padding: 20px;
    }
    .auth-card {
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 20px;
      padding: 28px 22px;
      width: 100%;
      max-width: 360px;
      text-align: center;
      box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5);
    }
    .auth-icon { font-size: 40px; margin-bottom: 12px; }
    .auth-title { font-size: 18px; font-weight: 700; color: #f8fafc; margin-bottom: 6px; }
    .auth-desc { font-size: 13px; color: #94a3b8; margin-bottom: 20px; line-height: 1.5; }
    .pin-input {
      width: 100%;
      height: 52px;
      background: #0f172a;
      border: 2px solid #38bdf8;
      border-radius: 12px;
      color: #38bdf8;
      font-size: 26px;
      font-weight: 700;
      text-align: center;
      letter-spacing: 8px;
      outline: none;
      margin-bottom: 12px;
      box-sizing: border-box;
    }
    .auth-error {
      color: #f43f5e;
      font-size: 12px;
      margin-bottom: 14px;
      display: none;
    }
  </style>
</head>
<body>
  <div id="toast" class="toast"></div>

  <!-- 连接验证码模态窗 -->
  <div id="authModal" class="auth-modal" style="display: none;">
    <div class="auth-card">
      <div class="auth-icon">🔒</div>
      <div class="auth-title">局域网连接验证</div>
      <div class="auth-desc">为保障文件与剪贴板安全，请输入电脑屏幕上显示的 6 位连接验证码</div>
      <input type="tel" id="pinInput" maxlength="6" pattern="[0-9]*" class="pin-input" placeholder="000000" onkeydown="if(event.key==='Enter') submitPin()">
      <div id="authError" class="auth-error">验证码错误，请核对电脑端 PIN 码</div>
      <button class="btn-action btn-primary" onclick="submitPin()">立即配对连接</button>
    </div>
  </div>

  <header>
    <div class="logo-area">
      <span class="logo-icon">🫛</span>
      <span class="logo-title">豆角快传</span>
    </div>
    <div class="status-badge">
      <span class="status-dot"></span>
      <span id="pcNameDisplay">电脑已在线</span>
    </div>
  </header>

  <nav>
    <button class="nav-btn active" onclick="switchTab('upload', this)">📤 发给电脑</button>
    <button class="nav-btn" onclick="switchTab('download', this)">📥 来自电脑 (<span id="pcFileCount">0</span>)</button>
    <button class="nav-btn" onclick="switchTab('text', this)">💬 文本互传</button>
  </nav>

  <main>
    <!-- Tab 1: 发给电脑 -->
    <div id="tab-upload" class="tab-pane active">
      <div class="upload-card">
        <div style="font-size: 36px; margin-bottom: 8px;">📱 ➔ 💻</div>
        <div style="font-weight: 600; font-size: 16px; color: #f8fafc;">向电脑快速发送文件</div>
        <div style="font-size: 12px; color: #94a3b8; margin-top: 4px;">局域网直连，零外网流量，支持大视频</div>
        
        <input type="file" id="mediaInput" accept="image/*,video/*" multiple style="display: none;" onchange="handleFileSelect(this)">
        <input type="file" id="docInput" multiple style="display: none;" onchange="handleFileSelect(this)">

        <div class="upload-btns">
          <button class="btn-action btn-primary" onclick="document.getElementById('mediaInput').click()">
            📷 选取相册照片 / 视频
          </button>
          <button class="btn-action btn-secondary" onclick="document.getElementById('docInput').click()">
            📁 选取手机文档 / 其它文件
          </button>
        </div>
      </div>

      <div id="progressBox" class="progress-box">
        <div class="progress-header">
          <span id="uploadFileName">正在上传...</span>
          <span id="uploadSpeed">0 MB/s</span>
        </div>
        <div class="progress-bar-bg">
          <div id="progressBar" class="progress-bar-fill"></div>
        </div>
      </div>

      <div style="font-size: 13px; font-weight: 600; color: #94a3b8; margin-bottom: 8px; margin-top: 16px;">本次已发送</div>
      <div id="sentList">
        <div class="empty-tip">暂无发送记录，快选张照片试试吧！</div>
      </div>
    </div>

    <!-- Tab 2: 来自电脑 -->
    <div id="tab-download" class="tab-pane">
      <div style="font-size: 12px; color: #94a3b8; margin-bottom: 12px;">电脑端拖放的文件会实时显示在这里，点击直接保存：</div>
      <div id="downloadFileList">
        <div class="empty-tip">电脑端当前暂未共享文件<br><small style="color:#475569">在电脑豆角快传中拖入文件即可</small></div>
      </div>
    </div>

    <!-- Tab 3: 文本互传 -->
    <div id="tab-text" class="tab-pane">
      <div id="chatBox" class="chat-box">
        <div class="empty-tip">在下方输入文字、验证码或网址，即可秒发至电脑！</div>
      </div>
      <div class="chat-input-bar">
        <input type="text" id="msgInput" class="chat-input" placeholder="输入内容发给电脑..." onkeydown="if(event.key==='Enter') sendTextMessage()">
        <button class="chat-send-btn" onclick="sendTextMessage()">发送</button>
      </div>
    </div>
  </main>

  <script>
    let wakeLock = null;
    // Remove credentials left by the earlier H5. Current sessions use an HttpOnly cookie.
    try {
      sessionStorage.removeItem('doujiao_lan_token');
      localStorage.removeItem('doujiao_lan_dev_id');
    } catch {}

    async function requestWakeLock() {
      if ('wakeLock' in navigator) {
        try { wakeLock = await navigator.wakeLock.request('screen'); } catch(e){}
      }
    }
    function releaseWakeLock() {
      if (wakeLock) { wakeLock.release(); wakeLock = null; }
    }

    function showToast(msg) {
      const t = document.getElementById('toast');
      t.innerText = msg;
      t.style.display = 'block';
      setTimeout(() => { t.style.display = 'none'; }, 2500);
    }

    function switchTab(tabId, button) {
      document.querySelectorAll('.tab-pane').forEach(el => el.classList.remove('active'));
      document.querySelectorAll('.nav-btn').forEach(el => el.classList.remove('active'));
      document.getElementById('tab-' + tabId).classList.add('active');
      button.classList.add('active');
      if (tabId === 'download') fetchFiles();
      if (tabId === 'text') fetchMessages();
    }

    function formatSize(bytes) {
      if (!bytes || bytes === 0) return '0 B';
      const k = 1024;
      const sizes = ['B', 'KB', 'MB', 'GB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return (bytes / Math.pow(k, i)).toFixed(1) + ' ' + sizes[i];
    }

    function getIcon(name) {
      const ext = name.split('.').pop().toLowerCase();
      if (['jpg','jpeg','png','gif','webp'].includes(ext)) return '🖼️';
      if (['mp4','mov','mkv','webm'].includes(ext)) return '🎬';
      if (['mp3','m4a','wav'].includes(ext)) return '🎵';
      if (['zip','rar','7z'].includes(ext)) return '📦';
      if (['pdf','doc','docx','txt','md'].includes(ext)) return '📄';
      return '📁';
    }

    // --- 认证请求封装 ---
    let heartbeatTimer = null, es = null;
    function showPairing() {
      clearInterval(heartbeatTimer);
      if (es) { es.close(); es = null; }
      document.getElementById('downloadFileList').replaceChildren();
      document.getElementById('chatBox').replaceChildren();
      document.getElementById('pcFileCount').textContent='0';
      document.getElementById('authModal').style.display = 'flex';
    }
    async function authFetch(url, options = {}) {
      const response = await fetch(url, options);
      if (response.status === 401) showPairing();
      return response;
    }
    async function submitPin(ticket) {
      const pin = document.getElementById('pinInput').value.trim();
      const err = document.getElementById('authError');
      if (!ticket && !pin) { err.textContent='请输入验证码'; err.style.display='block'; return; }
      try {
        const res=await fetch('/api/auth/verify',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify(ticket ? {ticket} : {pin})});
        const response=await res.json();
        if (!res.ok) { err.textContent=response.error || '配对失败'; err.style.display='block'; showPairing();return; }
        document.getElementById('pinInput').value='';
        document.getElementById('pcNameDisplay').textContent=response.pcName || '电脑已在线';
        err.style.display='none';
        onAuthenticated();
      } catch { err.textContent='连接中断，请重试';err.style.display='block';showPairing(); }
    }
    function startHeartbeat() {
      clearInterval(heartbeatTimer);
      heartbeatTimer=setInterval(()=>authFetch('/api/heartbeat').catch(()=>{}),4000);
    }
    window.addEventListener('pagehide',()=>{
      if (es) es.close();
      clearInterval(heartbeatTimer);
      if (navigator.sendBeacon) navigator.sendBeacon('/api/leave');
    });
    window.addEventListener('pageshow',e=>{if(e.persisted) restoreSession();});
    document.addEventListener('visibilitychange',()=>{
      if (document.visibilityState==='visible') authFetch('/api/heartbeat').catch(()=>{});
    });

    // --- 上传处理 ---
    async function handleFileSelect(input) {
      const files = input.files;
      if (!files || files.length === 0) return;
      const selected=Array.from(files);
      if (selected.length > ${uploadLimits.files} || selected.some(file=>file.size > ${uploadLimits.fileBytes}) ||
          selected.reduce((bytes,file)=>bytes+file.size,0) > ${uploadLimits.totalBytes}) {
        input.value='';
        showToast('每次最多 16 个文件，单个 256 MiB，合计 512 MiB');
        return;
      }
      await requestWakeLock();
      const progressBox = document.getElementById('progressBox');
      const progressBar = document.getElementById('progressBar');
      const uploadFileName = document.getElementById('uploadFileName');
      const uploadSpeed = document.getElementById('uploadSpeed');

      progressBox.style.display = 'block';

      try {
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          uploadFileName.innerText = '正在上传 (' + (i + 1) + '/' + files.length + '): ' + file.name;
          progressBar.style.width = '0%';

          await new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            const formData = new FormData();
            formData.append('file', file);

            let startTime = Date.now();

            xhr.upload.onprogress = (e) => {
              if (e.lengthComputable) {
                const percent = Math.round((e.loaded / e.total) * 100);
                progressBar.style.width = percent + '%';

                const now = Date.now();
                const elapsedSec = (now - startTime) / 1000;
                if (elapsedSec > 0.3) {
                  const speedMB = ((e.loaded / 1024 / 1024) / elapsedSec).toFixed(1);
                  uploadSpeed.innerText = speedMB + ' MB/s (' + percent + '%)';
                }
              }
            };

            xhr.onload = () => {
              if (xhr.status === 200) {
                addSentRecord(file.name, file.size);
                resolve();
              } else if (xhr.status === 401) {
                document.getElementById('authModal').style.display = 'flex';
                reject(new Error('未授权'));
              } else {
                reject(new Error('上传失败'));
              }
            };

            xhr.onerror = () => reject(new Error('网络错误'));
            xhr.open('POST','/api/upload',true);
            xhr.send(formData);
          });
        }

        showToast('上传成功，电脑端已保存');
      } catch { showToast('上传未完成，请检查文件大小及连接'); }
      finally { progressBox.style.display='none';input.value='';releaseWakeLock(); }
    }

    function element(tag, className, text) {
      const node=document.createElement(tag);
      if (className) node.className=className;
      if (text !== undefined) node.textContent=text;
      return node;
    }
    function fileRow(name,size) {
      const row=element('div','file-item'), info=element('div','file-info'), details=element('div');
      details.append(element('div','file-name',name),element('div','file-meta',formatSize(size)));
      info.append(element('span','file-icon',getIcon(name)),details);row.append(info);return row;
    }
    function addSentRecord(name,size) {
      const list=document.getElementById('sentList');
      list.querySelector('.empty-tip')?.remove();
      const row=fileRow(name,size);row.append(element('span','file-meta','已完成'));list.prepend(row);
    }

    // --- 获取电脑文件 ---
    async function fetchFiles() {
      try {
        const res = await authFetch('/api/files');
        if (res.status === 401) {
          document.getElementById('authModal').style.display = 'flex';
          return;
        }
        const data = await res.json();
        const list = document.getElementById('downloadFileList');
        document.getElementById('pcFileCount').innerText = data.files ? data.files.length : 0;

        if (!data.files || data.files.length === 0) {
          list.innerHTML = '<div class="empty-tip">电脑端当前暂未共享文件<br><small style="color:#475569">在电脑豆角快传中拖入文件即可</small></div>';
          return;
        }

        list.replaceChildren(...data.files.map(f=>{
          const row=fileRow(f.name,f.size),link=element('a','file-dl-btn','下载');
          link.href='/api/download/'+encodeURIComponent(f.id);link.download=f.name;
          row.append(link);return row;
        }));
      } catch (err) {
        console.error(err);
      }
    }

    // --- 文本互传 ---
    async function fetchMessages() {
      try {
        const res = await authFetch('/api/messages');
        if (res.status === 401) {
          document.getElementById('authModal').style.display = 'flex';
          return;
        }
        const data = await res.json();
        renderMessages(data.messages || []);
      } catch (err) {}
    }

    function renderMessages(msgs) {
      const box = document.getElementById('chatBox');
      if (msgs.length === 0) {
        box.innerHTML = '<div class="empty-tip">在下方输入文字、验证码或网址，即可秒发至电脑！</div>';
        return;
      }
      box.replaceChildren(...msgs.map(m=>{
        const mobile=m.sender==='mobile',row=element('div','chat-bubble '+(mobile?'mobile':'pc'));
        const actions=element('div'),copy=element('button','chat-copy-btn','复制');
        copy.addEventListener('click',()=>copyText(m.text));
        actions.append(copy,element('span','chat-time',mobile?'手机':(m.senderDevice || '电脑')));
        row.append(element('div','',m.text),actions);return row;
      }));
      box.scrollTop = box.scrollHeight;
    }

    async function sendTextMessage() {
      const input = document.getElementById('msgInput');
      const text = input.value.trim();
      if (!text) return;
      try {
        const res = await authFetch('/api/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text })
        });
        if (res.status === 401) {
          document.getElementById('authModal').style.display = 'flex';
          return;
        }
        const data = await res.json();
        if (data.success) {
          input.value='';
          fetchMessages();
          showToast('已发往电脑');
        } else { showToast(data.error || '发送失败'); }
      } catch (err) {
        showToast('发送失败');
      }
    }

    function copyText(txt) {
      if (navigator.clipboard) {
        navigator.clipboard.writeText(txt).then(() => showToast('已复制到剪贴板'));
      } else {
        const t = document.createElement('textarea');
        t.value = txt;
        document.body.appendChild(t);
        t.select();
        document.execCommand('copy');
        document.body.removeChild(t);
        showToast('已复制到剪贴板');
      }
    }

    function initEventSource() {
      if (es) es.close();
      es=new EventSource('/api/events');
      es.addEventListener('files-updated',()=>fetchFiles());
      es.addEventListener('message-received',()=>fetchMessages());
      es.addEventListener('messages-cleared',()=>renderMessages([]));
      es.addEventListener('auth-changed',()=>{showPairing();showToast('请使用电脑上的新配对码');});
      // EventSource reconnects after transient loss; heartbeat handles a revoked cookie.
    }
    function onAuthenticated() {
      document.getElementById('authModal').style.display='none';
      startHeartbeat();initEventSource();fetchFiles();fetchMessages();
    }
    async function restoreSession() {
      try { if((await authFetch('/api/heartbeat')).ok) onAuthenticated();else showPairing(); }
      catch { showPairing(); }
    }
    const ticket=new URLSearchParams(window.location.hash.slice(1)).get('pair');
    if (window.location.hash || window.location.search) window.history.replaceState({},'',window.location.pathname);
    if (ticket) submitPin(ticket); else restoreSession();
  </script>
</body>
</html>`
  }
}
