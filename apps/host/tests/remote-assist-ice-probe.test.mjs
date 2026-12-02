import test from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import {
  parseIceUrlHostPort,
  probeStunReachable,
  buildIceServers,
  DOMESTIC_STUN_URLS
} from '../src/main/services/remote-assist/ice-probe.ts'

const urlsOf = (servers) => servers.flatMap((server) => (Array.isArray(server.urls) ? server.urls : [server.urls]))

test('parseIceUrlHostPort: parses stun / turn / turn-with-transport / turns', () => {
  assert.deepEqual(parseIceUrlHostPort('stun:stun.douyucdn.cn:18000'), {
    host: 'stun.douyucdn.cn',
    port: 18000
  })
  assert.deepEqual(parseIceUrlHostPort('turn:117.72.108.46:3478'), {
    host: '117.72.108.46',
    port: 3478
  })
  assert.deepEqual(parseIceUrlHostPort('turn:117.72.108.46:3478?transport=udp'), {
    host: '117.72.108.46',
    port: 3478
  })
  assert.deepEqual(parseIceUrlHostPort('turn:117.72.108.46:3478?transport=tcp'), {
    host: '117.72.108.46',
    port: 3478
  })
  assert.deepEqual(parseIceUrlHostPort('turns:turn.example.com:5349'), {
    host: 'turn.example.com',
    port: 5349
  })
})

test('parseIceUrlHostPort: returns null for malformed URLs', () => {
  assert.equal(parseIceUrlHostPort('stun:stun.douyucdn.cn'), null)
  assert.equal(parseIceUrlHostPort('stun:'), null)
  assert.equal(parseIceUrlHostPort(''), null)
  assert.equal(parseIceUrlHostPort('stun:host:not-a-port'), null)
})

test('probeStunReachable: rejects an arbitrary UDP reply that is not a STUN response', async () => {
  const server = dgram.createSocket('udp4')
  server.on('message', (msg, rinfo) => {
    try {
      server.send(Buffer.from('pong'), rinfo.port, rinfo.address)
    } catch {}
  })
  await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve))
  const { port } = server.address()

  try {
    const reachable = await probeStunReachable('127.0.0.1', port, 150)
    assert.equal(reachable, false)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('probeStunReachable: accepts a valid binding success with the matching transaction ID', async () => {
  const server = dgram.createSocket('udp4')
  server.on('message', (request, rinfo) => {
    try {
      const response = Buffer.alloc(20)
      response.writeUInt16BE(0x0101, 0)
      response.writeUInt16BE(0, 2)
      response.writeUInt32BE(0x2112a442, 4)
      request.copy(response, 8, 8, 20)
      server.send(response, rinfo.port, rinfo.address)
    } catch {}
  })
  await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve))
  const { port } = server.address()

  try {
    const reachable = await probeStunReachable('127.0.0.1', port, 1000)
    assert.equal(reachable, true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('probeStunReachable: returns false for a closed UDP port', async () => {
  const temp = dgram.createSocket('udp4')
  await new Promise((resolve) => temp.bind(0, '127.0.0.1', resolve))
  const { port } = temp.address()
  await new Promise((resolve) => temp.close(resolve))

  const reachable = await probeStunReachable('127.0.0.1', port, 300)
  assert.equal(reachable, false)
})

const turn = {
  username: 'synthetic-user', credential: 'synthetic-password',
  urls: ['turn:relay.example:3478?transport=udp', 'turn:relay.example:3478?transport=tcp', 'turn:backup.example:3478']
}

test('without a registered relay no additional deployment endpoint is contacted', () => {
  assert.deepEqual(urlsOf(buildIceServers({ turn: null })), DOMESTIC_STUN_URLS)
})

test('registered UDP endpoints supply their own STUN fallback and keep the given credentials', () => {
  const servers = buildIceServers({ turn })
  assert.ok(urlsOf(servers).includes('stun:relay.example:3478'))
  assert.ok(urlsOf(servers).includes('stun:backup.example:3478'))
  const relay = servers.find((entry) => entry.username === turn.username)
  assert.deepEqual(relay.urls, turn.urls)
  assert.equal(relay.credential, turn.credential)
})

test('a failed UDP binding probe affects only the tested UDP endpoint', () => {
  const servers = buildIceServers({ turn, udpReachability: new Map([['stun:relay.example:3478', false]]) })
  const urls = urlsOf(servers)
  assert.ok(!urls.includes(turn.urls[0]))
  assert.ok(!urls.includes('stun:relay.example:3478'))
  assert.ok(urls.includes(turn.urls[1]) && urls.includes(turn.urls[2]))
})

test('a deployment STUN entry bundled with TURN appears once, and TLS-only relays are never UDP probed', () => {
  const servers = buildIceServers({ turn: { ...turn,
    urls: ['stun:relay.example:3478', ...turn.urls, 'turns:tls.example:5349'] } })
  const urls = urlsOf(servers)
  assert.equal(urls.filter((url) => url === 'stun:relay.example:3478').length, 1)
  assert.equal(urls.includes('stun:tls.example:5349'), false)
  assert.ok(urls.includes('turns:tls.example:5349'))
})

test('the last relay still gets an authenticated ICE allocation even when public binding is disabled', () => {
  const urls = [turn.urls[0]]
  const servers = buildIceServers({ turn: { ...turn, urls }, udpReachability: new Map([['stun:relay.example:3478', false]]) })
  assert.deepEqual(servers.find((entry) => entry.username)?.urls, urls)
  assert.ok(!urlsOf(servers).includes('stun:relay.example:3478'))
})
