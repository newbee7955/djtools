import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { parseTurnSessions, readTurnSessions } from '../src/turn-monitor.ts'
import { createAdminServer, createConfiguredAdmin } from '../src/admin-server.ts'

test('missing TURN password does not block device monitoring', async t => {
  const server = createConfiguredAdmin(async () => ({ devices: [], sessions: [], idleTimeoutMs: 90000 }),
    'missing-directory/absent-password', 5766)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const data = await (await fetch('http://127.0.0.1:' + server.address().port + '/api/status',
    { headers: { 'X-Doujiao-Monitor': '1' } })).json()
  assert.equal(data.turn, null)
  assert.deepEqual(data.signal.devices, [])
})

const listing = [
  '    1) id=000100000000000004, user <1800000000:123456789>:',
  '      realm: not-exported.example',
  '      started 40 secs ago',
  '      expiring in 83 secs',
  '      client protocol TCP, relay protocol UDP',
  '      client addr 192.0.2.1:4321, server addr 192.0.2.2:3478',
  '      usage: rp=10, rb=12000, sp=14, sb=64000',
  '       rate: r=300, s=1600, total=1900 (bytes per sec)',
  '    2) id=000100000000000005, user <unknown>:',
  '      client protocol UDP, relay protocol UDP',
  ' Total sessions: 3', ' Warning: too many output sessions', '> '
].join('\r\n')

test('TURN rows include only device and measured counters, retain partial totals and unknown fields', () => {
  const turn = parseTurnSessions(listing)
  assert.equal(turn.total, 3)
  assert.equal(turn.rows.length, 2)
  assert.deepEqual(turn.rows[0], { code: '123456789', protocol: 'TCP', age: 40, received: 12000, sent: 64000, rate: 1900 })
  assert.equal(turn.rows[1].rate, null)
  assert.equal(turn.rows[1].code, null)
  assert.doesNotMatch(JSON.stringify(turn), /1800000000|192\.0|not-exported|unknown|00010000/)
  assert.deepEqual(parseTurnSessions('Total sessions: 0\n'), { total: 0, rows: [] })
  assert.throws(() => parseTurnSessions('partial'))
  assert.throws(() => parseTurnSessions('unsupported format\n Total sessions: 1\n'))
})

test('loopback collector handles fragmented Telnet prompts and only requests ps', async t => {
  const commands = []
  const fake = net.createServer(socket => {
    socket.write(Buffer.from([255, 251, 1]))
    socket.write('TURN Server\r\nEnter pass')
    setTimeout(() => socket.write('word: \r\n'), 20)
    socket.on('data', d => {
      const line = d.toString().trim()
      commands.push(line)
      if (line === 'example-only') socket.write('> ')
      if (line === 'ps') {
        socket.write(listing.slice(0, -3))
        setTimeout(() => socket.write(listing.slice(-3)), 10)
      }
    })
  })
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve))
  t.after(() => fake.close())
  assert.deepEqual(await readTurnSessions('example-only', fake.address().port), parseTurnSessions(listing))
  assert.deepEqual(commands, ['example-only', 'ps'])
})

test('dashboard refuses foreign hosts, cross-site and writes, isolates failed data sources', async t => {
  const server = createAdminServer(async () => { throw Error('private source') }, async () => parseTurnSessions(listing))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = 'http://127.0.0.1:' + server.address().port
  const headers = { 'X-Doujiao-Monitor': '1' }
  const get = (path, init = {}) => fetch(url + path, { headers, ...init })
  assert.equal((await get('/api/status', { method: 'POST' })).status, 405)
  assert.equal((await get('/api/status', { headers: {} })).status, 403)
  assert.equal((await get('/api/status', { headers: { ...headers, origin: 'https://example.org' } })).status, 403)
  assert.equal((await get('/api/status?token=test')).status, 404)
  const bad = await new Promise(resolve => {
    import('node:http').then(({ get }) => get(url + '/', { headers: { host: 'example.org' } }, res => {
      res.resume()
      resolve(res.statusCode)
    }))
  })
  assert.equal(bad, 403)
  const res = await get('/api/status')
  assert.equal(res.headers.get('cache-control'), 'no-store')
  const data = await res.json()
  assert.equal(data.signal, null)
  assert.equal(data.turn.total, 3)
  assert.doesNotMatch(JSON.stringify(data), /private source/)
  const index = await get('/')
  assert.equal(index.status, 200)
  assert.match(index.headers.get('content-security-policy'), /frame-ancestors 'none'/)
})
