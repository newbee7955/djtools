import http from 'node:http'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { readTurnSessions, type TurnSnapshot } from './turn-monitor.ts'
import { viaAccountSocket } from './admin-control-socket.ts'
import { createManagement, readOperators } from './admin-management.ts'
import type { SignalSnapshot } from './monitor.ts'

export function readSignal(socketPath: string): Promise<SignalSnapshot> {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path: '/', agent: false, signal: AbortSignal.timeout(2000) }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('error', reject)
      res.on('data', chunk => {
        body += chunk
        if (body.length > 4 * 1024 * 1024) req.destroy(new Error('Snapshot too large'))
      })
      res.on('end', () => {
        try {
          const data = JSON.parse(body)
          if (!Array.isArray(data.devices) || !Array.isArray(data.sessions)) throw new Error('Invalid snapshot')
          resolve(data)
        } catch (err) { reject(err) }
      })
    })
    req.on('error', reject)
  })
}

export function createAdminServer(signal: () => Promise<SignalSnapshot>, turn: () => Promise<TurnSnapshot>, management?: ReturnType<typeof createManagement>) {
  const assets = new Map([
    ['/', ['index.html', 'text/html']],
    ['/admin.css', ['admin.css', 'text/css']],
    ['/manage', ['manage.html', 'text/html']],
    ['/manage.js', ['manage.js','text/javascript']],
    ['/manage.css', ['manage.css','text/css']],
    ['/admin.js', ['admin.js', 'text/javascript']]
  ].map(([url, [file, type]]) => [url, { type, bytes: readFileSync(new URL('./admin/' + file, import.meta.url)) }] as const))
  async function collect() {
    const [a, b] = await Promise.allSettled([signal(), turn()])
    return {
      at: Date.now(),
      signal: a.status === 'fulfilled' ? a.value : null,
      turn: b.status === 'fulfilled' ? b.value : null
    }
  }
  let inFlight: ReturnType<typeof collect> | undefined
  return http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'")
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const host = req.headers.host ?? ''
    const site = req.headers['sec-fetch-site']
    if (!/^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host) ||
        (site && site !== 'same-origin' && site !== 'none') ||
        (req.headers.origin && req.headers.origin !== 'http://' + host)) {
      res.writeHead(403).end()
      return
    }
    if (req.url?.startsWith('/api/admin/')) {
      if (!management) {res.writeHead(404).end();return}
      await management(req,res)
      return
    }
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    if (req.url === '/api/status') {
      if (req.headers['x-doujiao-monitor'] !== '1') { res.writeHead(403).end(); return }
      try {
        inFlight ??= collect().finally(() => { inFlight = undefined })
        const data = await inFlight
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
      } catch { res.writeHead(503).end() }
      return
    }
    const asset = assets.get(req.url || '')
    if (!asset) { res.writeHead(404).end(); return }
    res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' }).end(asset.bytes)
  })
}

export function createConfiguredAdmin(signal: () => Promise<SignalSnapshot>, passwordFile: string | undefined, port: number, management?: ReturnType<typeof createManagement>) {
  return createAdminServer(signal, async () => {
    if (!passwordFile) throw new Error('TURN monitoring not configured')
    const password = (await readFile(passwordFile, 'utf8')).trim()
    return readTurnSessions(password, port)
  }, management)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const socket = process.env.SIGNAL_MONITOR_SOCKET
  if (!socket) throw new Error('SIGNAL_MONITOR_SOCKET is required')
  const file=process.env.ACCOUNT_ADMIN_OPERATORS, control=process.env.ACCOUNT_ADMIN_SOCKET
  if(!!file!==!!control)throw Error('Both ACCOUNT_ADMIN_OPERATORS and ACCOUNT_ADMIN_SOCKET are required')
  const management=file&&control?createManagement(readOperators(file),viaAccountSocket(control)):undefined
  const server = createConfiguredAdmin(() => readSignal(socket),
    process.env.TURN_CLI_PASSWORD_FILE, Number(process.env.TURN_CLI_PORT || 5766),management)
  server.listen(Number(process.env.ADMIN_PORT || 18081), '127.0.0.1')
}
