import net from 'node:net'

export function parseTurnSessions(text: string) {
  const total = text.match(/^\s*Total sessions:\s*(\d+)\s*$/im)
  if (!total) throw new Error('Missing TURN summary')
  const blocks = text.split(/^\s*\d+\)\s+id=\d+,\s+user\s+</im).slice(1)
  const rows = blocks.map(block => {
    const usage = block.match(/^\s*usage:\s*rp=\d+,\s*rb=(\d+),\s*sp=\d+,\s*sb=(\d+)/im)
    const rate = block.match(/^\s*rate:.*?total=(\d+)/im)
    const age = block.match(/^\s*started\s+(\d+)\s+secs/im)
    return {
      code: block.match(/^\d+:(\d{9})>:/)?.[1] ?? null,
      protocol: block.match(/^\s*client protocol (TLS|DTLS|TCP|UDP)\b/im)?.[1].toUpperCase() ?? null,
      age: age ? Number(age[1]) : null,
      received: usage ? Number(usage[1]) : null,
      sent: usage ? Number(usage[2]) : null,
      rate: rate ? Number(rate[1]) : null
    }
  })
  const count = Number(total[1])
  if (count < rows.length || (count && !rows.length)) throw new Error('Unexpected TURN format')
  return { total: count, rows }
}

export type TurnSnapshot = ReturnType<typeof parseTurnSessions>

// Coturn's interface is powerful. The browser cannot supply a command, address or filter.
export function readTurnSessions(password: string, port: number): Promise<TurnSnapshot> {
  return new Promise((resolve, reject) => {
    if (!password || /[\r\n]/.test(password)) return reject(new Error('Invalid monitor configuration'))
    const socket = net.createConnection({ host: '127.0.0.1', port })
    let stage: 'login' | 'prompt' | 'list' = 'login'
    let buffer = ''
    const timeout = setTimeout(() => socket.destroy(), 2500)
    socket.on('error', reject)
    socket.on('close', () => {
      clearTimeout(timeout)
      reject(new Error('TURN monitor closed'))
    })
    socket.on('data', chunk => {
      buffer += chunk.toString('latin1')
      if (buffer.length > 2 * 1024 * 1024) { socket.destroy(); return }
      if (stage === 'login' && /Enter password:/i.test(buffer)) {
        buffer = ''
        stage = 'prompt'
        socket.write(password + '\r\n')
      } else if (stage === 'prompt' && />\s*$/.test(buffer)) {
        buffer = ''
        stage = 'list'
        socket.write('ps\r\n')
      } else if (stage === 'list' && /(?:^|\n)>\s*$/.test(buffer)) {
        try { resolve(parseTurnSessions(buffer)) } catch (err) { reject(err) }
        socket.destroy()
      }
    })
  })
}
