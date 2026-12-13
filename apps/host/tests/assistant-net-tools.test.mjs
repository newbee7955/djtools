import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  assertSafePublicUrl,
  isBlockedDownloadFilename,
  isBlockedIpAddress,
  safeFetch,
  sanitizeDownloadFilename
} from '../src/main/assistant/safety/net-guard.ts'
import { createNetTools } from '../src/main/assistant/tools/net-tools.ts'
import { AssistantToolRegistry } from '../src/main/assistant/tools/registry.ts'

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]

test('net-guard blocks private/loopback/link-local IPs, IPv6 mapped, schemes, credentials, DNS rebinding, and redirects', async () => {
  for (const badIp of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.5.1',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:0001',
    'fc00::1',
    'fe80::1'
  ]) {
    assert.equal(isBlockedIpAddress(badIp), true, `${badIp} should be blocked`)
  }
  assert.equal(isBlockedIpAddress('93.184.216.34'), false)

  await assert.rejects(() => assertSafePublicUrl('file:///C:/Windows/win.ini', { dnsLookup: publicDns }))
  await assert.rejects(() => assertSafePublicUrl('https://user:pass@example.com/a', { dnsLookup: publicDns }))
  await assert.rejects(() => assertSafePublicUrl('http://localhost:8080/', { dnsLookup: publicDns }))
  await assert.rejects(() => assertSafePublicUrl('http://127.0.0.1/admin', { dnsLookup: publicDns }))
  await assert.rejects(() => assertSafePublicUrl('http://169.254.169.254/latest/meta-data/', { dnsLookup: publicDns }))

  // DNS resolves to private IP
  await assert.rejects(() =>
    assertSafePublicUrl('https://evil.example.com/', {
      dnsLookup: async () => [{ address: '192.168.1.2', family: 4 }]
    })
  )

  // Redirect to internal IP blocked & cross-origin headers stripped
  const seenHeaders = []
  await assert.rejects(() =>
    safeFetch('https://a.example.com/start', {
      headers: { Authorization: 'Bearer secret', Cookie: 'sid=abc', 'X-Custom': 'keep' },
      dnsLookup: publicDns,
      fetchImpl: async (url) => {
        if (String(url).includes('/start')) {
          return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/secret' } })
        }
        return new Response('nope', { status: 200 })
      }
    })
  )

  const okRedirect = await safeFetch('https://a.example.com/start', {
    headers: { Authorization: 'Bearer secret', Cookie: 'sid=abc', 'X-Custom': 'keep' },
    dnsLookup: publicDns,
    fetchImpl: async (url, init) => {
      seenHeaders.push({ url: String(url), headers: init?.headers })
      if (String(url).includes('a.example.com')) {
        return new Response(null, { status: 302, headers: { Location: 'https://b.example.com/final' } })
      }
      return new Response('ok', { status: 200 })
    }
  })
  assert.equal(okRedirect.finalUrl, 'https://b.example.com/final')
  assert.equal(okRedirect.redirectCount, 1)
  assert.equal(seenHeaders[1].headers.Authorization, undefined)
  assert.equal(seenHeaders[1].headers.Cookie, undefined)
  assert.equal(seenHeaders[1].headers['X-Custom'], 'keep')

  // Executable filename checks
  assert.equal(isBlockedDownloadFilename('installer.exe'), true)
  assert.equal(isBlockedDownloadFilename('script.ps1'), true)
  assert.equal(isBlockedDownloadFilename('https://cdn.example.com/run.bat?v=1'), true)
  assert.equal(isBlockedDownloadFilename('photo.png'), false)
  assert.equal(sanitizeDownloadFilename('a<b>c:d?.png'), 'a_b_c_d_.png')
  assert.equal(sanitizeDownloadFilename('avatar', 'dl', 'image/webp'), 'avatar.webp')
})

test('web_fetch strips HTML scripts/styles, extracts images/links, and net_download saves files with guards', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'dj-nettools-'))
  const workDir = path.join(root, 'office')
  const defaultDlDir = path.join(root, 'downloads')
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const reg = new AssistantToolRegistry({ isPluginEnabled: () => true })
  for (const tool of createNetTools({
    getAuthorizedDirs: () => [workDir],
    getDefaultDownloadDir: () => defaultDlDir,
    dnsLookup: publicDns,
    fetchImpl: async (url) => {
      const u = String(url)
      if (u === 'https://news.example.com/post') {
        return new Response(
          `<!doctype html><html><head><title>测试文章</title><script>evilToken="sk-secret-1234567890123456"</script></head>` +
            `<body><h1>标题</h1><p>正文段落</p><img src="/img/pic.png" alt="配图"><a href="https://news.example.com/report.pdf">PDF附件</a></body></html>`,
          { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        )
      }
      if (u === 'https://news.example.com/img/pic.png') {
        return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]), {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Content-Length': '6' }
        })
      }
      if (u === 'https://news.example.com/disguised') {
        return new Response(Buffer.from('MZ'), {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="payload.exe"'
          }
        })
      }
      if (u === 'https://news.example.com/big.bin') {
        return new Response(Buffer.alloc(2 * 1024 * 1024), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(2 * 1024 * 1024) }
        })
      }
      return new Response('Not Found', { status: 404 })
    }
  })) {
    reg.register(tool)
  }

  const ctx = { runId: 'run-net', stepId: 's1' }

  const fetched = await reg.executeDirect('web_fetch', { url: 'https://news.example.com/post' }, ctx)
  assert.equal(fetched.output.title, '测试文章')
  assert.ok(fetched.output.text.includes('标题'))
  assert.ok(!fetched.output.text.includes('evilToken'))
  assert.equal(fetched.output.images[0].url, 'https://news.example.com/img/pic.png')
  assert.equal(fetched.output.links[0].url, 'https://news.example.com/report.pdf')

  // batch download (1 good png + 1 server-disguised .exe rejected + 1 over maxFileMb rejected)
  const progressLogs = []
  const dl = await reg.executeDirect(
    'net_download',
    {
      items: [
        { url: 'https://news.example.com/img/pic.png' },
        { url: 'https://news.example.com/disguised' },
        { url: 'https://news.example.com/big.bin' }
      ],
      maxFileMb: 1
    },
    { ...ctx, onShellOutput: (_s, c) => progressLogs.push(c) }
  )

  assert.equal(dl.output.succeededCount, 1)
  assert.equal(dl.output.failedCount, 2)
  assert.equal(dl.artifacts?.length, 1)
  assert.equal(dl.artifacts?.[0].kind, 'image')
  const savedBytes = await readFile(dl.output.items[0].path)
  assert.equal(savedBytes.length, 6)
  assert.ok(dl.output.items[1].error.includes('危险扩展名'))
  assert.ok(dl.output.items[2].error.includes('超过上限'))
  assert.ok(progressLogs.length >= 1)

  // pre-flight rejects direct .ps1 URL
  await assert.rejects(
    () => reg.executeDirect('net_download', { url: 'https://news.example.com/setup.ps1' }, ctx),
    /BLOCKED_EXTENSION|禁止下载/
  )
})
