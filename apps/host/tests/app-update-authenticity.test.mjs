import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const protocol = await import('../src/main/services/app-update-manifest.ts')
const packages = await import('../src/main/services/app-update-package.ts')
const transport = await import('../src/main/services/app-update-transport.ts')
const keys = crypto.generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' })
const body = Buffer.from('Synthetic installer fixture. It is never executed.')
const digest = crypto.createHash('sha256').update(body).digest('hex')
const runtime = { currentVersion: '1.1.0', platform: 'win32', arch: 'x64', publicKey }
const metadata = {
  schemaVersion: 1,
  appId: 'com.doujiao.app',
  productName: '豆角工具箱',
  version: '1.2.3',
  platform: 'win32',
  arch: 'x64',
  releaseDate: '2026-12-02',
  changelog: 'test release',
  downloadUrl: 'https://downloads.example.test/app.exe',
  fallbackUrls: ['https://mirror.example.test/app.exe'],
  size: body.length,
  sha256: digest
}
function signed(changes = {}) {
  const value = { ...metadata, ...changes }
  return {
    ...value,
    signature: crypto.sign(null, protocol.updateSigningBytes(value), keys.privateKey).toString('base64')
  }
}
const temp = () => fs.mkdtemp(path.join(os.tmpdir(), 'dj-update-test-'))

test('publisher signature binds product, release, binary identity, presentation and all mirror URLs', () => {
  assert.equal(typeof protocol.verifyUpdateManifest, 'function')
  const good = signed()
  assert.equal(protocol.verifyUpdateManifest(good, runtime).version, '1.2.3')
  for (const change of [
    { version: '1.9.0' },
    { size: 1 },
    { sha256: '0'.repeat(64) },
    { changelog: 'changed' },
    { fallbackUrls: [] },
    { downloadUrl: 'https://other.example.test/p.exe' },
    { releaseDate: '2026-12-03' },
    { productName: 'changed' }
  ]) {
    assert.throws(() => protocol.verifyUpdateManifest({ ...good, ...change }, runtime))
  }
  for (const change of [
    { platform: 'linux' },
    { arch: 'arm64' },
    { appId: 'different' },
    { downloadUrl: 'http://example.test/x' }
  ]) {
    assert.throws(() => protocol.verifyUpdateManifest(signed(change), runtime))
  }
  assert.throws(() => protocol.verifyUpdateManifest({ ...good, signature: undefined }, runtime))
  assert.throws(() => protocol.verifyUpdateManifest({ ...good, version: '../../bad' }, runtime))
  assert.throws(() =>
    protocol.verifyUpdateManifest(good, {
      ...runtime,
      publicKey: crypto.generateKeyPairSync('ed25519').publicKey
    })
  )
})

test('signed older releases cannot be downloaded; one corrupted mirror falls back to a verified mirror', async () => {
  assert.equal(typeof packages.VerifiedUpdatePackage, 'function')
  const dir = await temp(),
    urls = [],
    events = []
  const download = async (url) => {
    urls.push(url)
    return new Response(url === metadata.downloadUrl ? Buffer.alloc(body.length) : body)
  }
  const cache = new packages.VerifiedUpdatePackage(dir, runtime, download)
  try {
    await assert.rejects(cache.download(signed({ version: '1.0.0' }), () => {}))
    assert.equal(urls.length, 0)
    const installer = await cache.download(signed(), (p) => events.push(p))
    assert.deepEqual(urls, [metadata.downloadUrl, ...metadata.fallbackUrls])
    assert.deepEqual(await fs.readFile(installer), body)
    assert.equal(events.at(-1).transferred, body.length)
    assert.equal((await fs.readdir(path.dirname(installer))).length, 1)
    let invoked = 0
    await cache.install(
      async () => {},
      async (file) => {
        assert.equal(file, installer)
        invoked++
      }
    )
    assert.equal(invoked, 1)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('short, oversized or interrupted downloads are cleaned up and never made installable', async () => {
  assert.equal(typeof packages.VerifiedUpdatePackage, 'function')
  const dir = await temp()
  try {
    for (const response of [
      () => new Response(body.subarray(1)),
      () => new Response(Buffer.concat([body, body])),
      () => new Response(body, { headers: { 'content-length': '2' } }),
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(Error('connection lost'))
            }
          })
        )
    ]) {
      const cache = new packages.VerifiedUpdatePackage(dir, runtime, async () => response())
      await assert.rejects(cache.download(signed(), () => {}))
      assert.deepEqual(await fs.readdir(dir), [])
      await assert.rejects(
        cache.install(
          async () => {},
          async () => assert.fail('launched')
        )
      )
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('installation rehashes the exact recorded package immediately before launch and rejects substitution', async () => {
  assert.equal(typeof packages.VerifiedUpdatePackage, 'function')
  const dir = await temp()
  const cache = new packages.VerifiedUpdatePackage(dir, runtime, async () => new Response(body))
  try {
    const installer = await cache.download(signed(), () => {})
    let launches = 0
    await assert.rejects(
      cache.install(
        async () => fs.writeFile(installer, Buffer.alloc(body.length)),
        async () => launches++
      )
    )
    assert.equal(launches, 0)
    assert.deepEqual(await fs.readdir(dir), [])
    const again = await cache.download(signed(), () => {})
    await fs.rename(again, again + '.original')
    await fs.writeFile(again, body)
    await assert.rejects(
      cache.install(
        async () => {},
        async () => launches++
      )
    )
    assert.equal(launches, 0)
    // The substituted file stays outside the updater's cleanup authority.
    assert.deepEqual(await fs.readFile(again), body)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('release command streams the supplied installer, signs the canonical fields and leaves input metadata intact', async () => {
  const dir = await temp()
  try {
    const signer = fileURLToPath(new URL('../../../scripts/sign-app-update.mjs', import.meta.url))
    const source = path.join(dir, 'metadata.json'),
      installer = path.join(dir, 'fake.exe'),
      key = path.join(dir, 'key.pem'),
      pub = path.join(dir, 'pub.pem'),
      out = path.join(dir, 'signed.json')
    await Promise.all([
      fs.writeFile(source, JSON.stringify({ ...metadata, size: 1, sha256: '' })),
      fs.writeFile(installer, body),
      fs.writeFile(key, keys.privateKey.export({ type: 'pkcs8', format: 'pem' })),
      fs.writeFile(pub, publicKey)
    ])
    const cmd = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        signer,
        '--manifest',
        source,
        '--installer',
        installer,
        '--key',
        key,
        '--public-key',
        pub,
        '--out',
        out
      ],
      { encoding: 'utf8' }
    )
    assert.equal(cmd.status, 0, cmd.stderr)
    assert.equal(JSON.parse(await fs.readFile(source, 'utf8')).size, 1)
    assert.equal(
      protocol.verifyUpdateManifest(JSON.parse(await fs.readFile(out, 'utf8')), runtime).sha256,
      digest
    )
    const verify = (...target) =>
      spawnSync(
        process.execPath,
        [
          '--experimental-strip-types',
          signer,
          '--verify',
          '--manifest',
          out,
          '--installer',
          installer,
          '--public-key',
          pub,
          ...target
        ],
        { encoding: 'utf8' }
      )
    const checked = verify('--version', metadata.version)
    assert.equal(checked.status, 0, checked.stderr)
    assert.notEqual(verify('--version', '1.2.4').status, 0)
    assert.notEqual(verify('--arch', 'arm64').status, 0)
    await fs.writeFile(installer, Buffer.alloc(body.length))
    assert.notEqual(verify().status, 0)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('next startup cleans the previous updater-owned installer and leaves adjacent user files intact', async () => {
  const dir = await temp(),
    journal = path.join(dir, 'journal')
  try {
    const opts = [dir, runtime, async () => new Response(body), journal]
    const first = new packages.VerifiedUpdatePackage(...opts)
    const file = await first.download(signed(), () => {})
    await first.install(
      async () => {},
      async () => {}
    )
    const userFile = path.join(path.dirname(file), 'notes.txt')
    await fs.writeFile(userFile, 'keep')
    const restarted = new packages.VerifiedUpdatePackage(...opts)
    assert.equal(typeof restarted.recover, 'function')
    await restarted.recover()
    assert.deepEqual(await fs.readFile(userFile, 'utf8'), 'keep')
    await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const require = createRequire(import.meta.url)
const serviceSource = await fs.readFile(
  new URL('../src/main/services/app-update-service.ts', import.meta.url),
  'utf8'
)
const serviceJs = ts.transpileModule(serviceSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true
  }
}).outputText

function chromiumRequest(fetch, options) {
  const request = new EventEmitter()
  let aborted = false,
    allowed = false
  request.abort = () => {
    aborted = true
    request.emit('close')
  }
  request.followRedirect = () => {
    allowed = true
  }
  request.end = async () => {
    try {
      let url = options.url
      while (!aborted) {
        const result = await fetch(url, options)
        if ([301, 302, 303, 307, 308].includes(result.status)) {
          const target = new URL(result.headers.get('location'), url).href
          allowed = false
          request.emit('redirect', result.status, 'GET', target, {})
          if (!allowed) throw Error('Redirect was cancelled')
          url = target
          continue
        }
        const incoming = Readable.fromWeb(result.body)
        incoming.statusCode = result.status
        incoming.headers = Object.fromEntries(result.headers)
        incoming.once('end', () => request.emit('close'))
        request.emit('response', incoming)
        return
      }
    } catch (error) {
      if (!aborted) request.emit('error', error)
    }
  }
  return request
}

function makeService(dir, fetch) {
  const launched = [],
    events = []
  const app = {
    isPackaged: true,
    getVersion: () => runtime.currentVersion,
    getPath: () => dir,
    getAppPath: () => dir,
    exit: (code) => events.push('exit ' + code)
  }
  const modules = {
    electron: { app, net: { request: (options) => chromiumRequest(fetch, options) } },
    './app-update-transport.ts': transport,
    './app-update-manifest.ts': {
      ...protocol,
      verifyUpdateManifest: (raw, actual) => protocol.verifyUpdateManifest(raw, { ...actual, publicKey })
    },
    './app-update-package.ts': {
      VerifiedUpdatePackage: class extends packages.VerifiedUpdatePackage {
        constructor(root, actual, request, journal) {
          super(root, { ...actual, publicKey }, request, journal)
        }
      }
    },
    './remote-assist/remote-assist-service': {
      RemoteAssistService: {
        getInstance: () => ({
          disconnect: async (reason) => events.push(reason)
        })
      }
    },
    '../tray': {
      AppTrayManager: {
        getInstance: () => ({
          setQuitting: () => {},
          destroy: () => events.push('tray closed')
        })
      }
    },
    'node:child_process': {
      spawn(file, args, options) {
        const child = new EventEmitter()
        child.unref = () => {}
        launched.push({ file, args: [...args], options })
        events.push('spawn')
        process.nextTick(() => child.emit('spawn'))
        return child
      }
    }
  }
  const module = { exports: {} }
  vm.runInNewContext(serviceJs, {
    module,
    exports: module.exports,
    require: (name) => modules[name] ?? require(name),
    process: { resourcesPath: dir, platform: runtime.platform, arch: runtime.arch },
    AbortSignal,
    Buffer,
    URL,
    console,
    setTimeout
  })
  return { app: module.exports.AppUpdateService.getInstance(), launched, events }
}

test('normal host entry falls back to signed sources, verifies download then launches the chosen installer directly', async () => {
  const dir = await temp(),
    urls = [],
    progress = []
  const { app, launched, events } = makeService(dir, async (url, options) => {
    assert.equal(options.redirect, 'manual')
    assert.equal(options.credentials, 'omit')
    urls.push(url)
    if (url.includes('raw.githubusercontent.com')) return Response.json(metadata)
    if (url.includes('cdn.jsdelivr.net')) return Response.json(signed())
    if (url === metadata.downloadUrl) return Response.redirect('http://rejected.example.test/file')
    if (url === metadata.fallbackUrls[0]) return new Response(body)
    throw Error('unexpected source ' + url)
  })
  try {
    const info = await app.checkForUpdates()
    assert.equal(info.hasUpdate, true)
    assert.equal(info.changelog, metadata.changelog)
    const result = await app.downloadUpdate((event) => progress.push(event))
    assert.equal(result.success, true, result.error)
    assert.deepEqual(await fs.readFile(result.installerPath), body)
    assert.equal(progress.at(-1).status, 'completed')
    assert.deepEqual(urls.slice(-2), [metadata.downloadUrl, metadata.fallbackUrls[0]])
    assert.equal(await app.installAndRestart(), true)
    assert.equal(launched.length, 1)
    assert.equal(launched[0].file, result.installerPath)
    assert.deepEqual(launched[0].args, [])
    assert.equal(launched[0].options.shell, false)
    assert.notEqual(launched[0].options.windowsHide, true, 'the interactive setup wizard must remain visible')
    assert.deepEqual(events, ['update-restart', 'spawn', 'tray closed', 'exit 0'])
    assert.deepEqual(await fs.readFile(result.installerPath), body)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('unsigned network and local manifests fail with no downloadable package or installer launch', async () => {
  const dir = await temp(),
    progress = []
  await fs.mkdir(path.join(dir, 'registry'))
  await fs.writeFile(path.join(dir, 'registry/app-version.json'), JSON.stringify(metadata))
  const { app, launched } = makeService(dir, async () => Response.json(metadata))
  try {
    await assert.rejects(app.checkForUpdates(), /签名/)
    assert.equal((await app.downloadUpdate((event) => progress.push(event))).success, false)
    assert.equal(progress.at(-1).status, 'failed')
    await assert.rejects(app.installAndRestart())
    assert.deepEqual(launched, [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('canonical signed SemVer also accepts release build metadata and rejects alternate spellings', () => {
  assert.equal(
    protocol.verifyUpdateManifest(signed({ version: '1.2.3-beta.1+win.4' }), runtime).version,
    '1.2.3-beta.1+win.4'
  )
  for (const version of ['v1.2.3', ' 1.2.3', '01.2.3', '../1.2.3']) {
    assert.throws(() => protocol.verifyUpdateManifest(signed({ version }), runtime))
  }
})

test('the release command preserves the private key when output aliases the key', async () => {
  const dir = await temp()
  try {
    const signer = fileURLToPath(new URL('../../../scripts/sign-app-update.mjs', import.meta.url))
    const source = path.join(dir, 'metadata.json'),
      installer = path.join(dir, 'fake.exe')
    const key = path.join(dir, 'key.pem'),
      alias = path.join(dir, 'output.json'),
      pub = path.join(dir, 'pub.pem')
    const secret = keys.privateKey.export({ type: 'pkcs8', format: 'pem' })
    await Promise.all([
      fs.writeFile(source, JSON.stringify(metadata)),
      fs.writeFile(installer, body),
      fs.writeFile(key, secret),
      fs.writeFile(pub, publicKey)
    ])
    await fs.link(key, alias)
    const cmd = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        signer,
        '--manifest',
        source,
        '--installer',
        installer,
        '--key',
        key,
        '--public-key',
        pub,
        '--out',
        alias
      ],
      { encoding: 'utf8' }
    )
    assert.notEqual(cmd.status, 0)
    assert.equal(await fs.readFile(key, 'utf8'), secret)
    assert.equal(await fs.readFile(alias, 'utf8'), secret)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('concurrent downloads share no files, multi-chunk content verifies, and a modified cached copy is repaired', async () => {
  const dir = await temp()
  let entered,
    release,
    requests = 0
  const waiting = new Promise((resolve) => {
    entered = resolve
  })
  const released = new Promise((resolve) => {
    release = resolve
  })
  const cache = new packages.VerifiedUpdatePackage(dir, runtime, async () => {
    requests++
    entered()
    await released
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(body.subarray(0, 10))
        controller.enqueue(body.subarray(10))
        controller.close()
      }
    })
    return new Response(stream)
  })
  try {
    const first = cache.download(signed(), () => {})
    await waiting
    await assert.rejects(
      cache.download(signed(), () => {}),
      /另一个更新操作/
    )
    await assert.rejects(
      cache.install(
        async () => {},
        async () => assert.fail('launched')
      )
    )
    release()
    const file = await first
    assert.deepEqual(await fs.readFile(file), body)
    assert.equal(await cache.download(signed(), () => {}), file)
    assert.equal(requests, 1)
    await fs.writeFile(file, Buffer.alloc(body.length))
    const repaired = await cache.download(signed(), () => {})
    assert.notEqual(repaired, file)
    assert.equal(requests, 2)
    assert.deepEqual(await fs.readFile(repaired), body)
    await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  } finally {
    release()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a different signed release requires another check before the displayed offer can be downloaded', async () => {
  const dir = await temp(),
    events = []
  let latest = signed(),
    binaryRequests = 0
  const { app, launched } = makeService(dir, async (url) => {
    if (url === metadata.downloadUrl) {
      binaryRequests++
      return new Response(body)
    }
    return Response.json(latest)
  })
  try {
    assert.equal((await app.checkForUpdates()).latestVersion, metadata.version)
    latest = signed({ version: '1.3.0', changelog: 'another release' })
    const changed = await app.downloadUpdate((event) => events.push(event))
    assert.equal(changed.success, false)
    assert.equal(binaryRequests, 0)
    assert.deepEqual(launched, [])
    assert.equal((await app.checkForUpdates()).latestVersion, '1.3.0')
    assert.equal((await app.downloadUpdate((event) => events.push(event))).success, true)
    assert.equal(binaryRequests, 1)
    latest = signed({ version: '1.4.0' })
    await app.checkForUpdates()
    await assert.rejects(app.installAndRestart(), /下载/)
    assert.deepEqual(launched, [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a closed request write stream can still receive headers and a silent peer still times out', async () => {
  const makeRequest = (provideResponse) => {
    const request = new EventEmitter()
    request.abort = () => request.emit('abort')
    request.end = () => {
      request.emit('close')
      if (provideResponse)
        queueMicrotask(() => {
          const incoming = Readable.from([body])
          incoming.statusCode = 200
          incoming.headers = {}
          request.emit('response', incoming)
        })
    }
    return request
  }
  const pending = transport.requestUpdate(
    { request: () => makeRequest(true) },
    metadata.downloadUrl,
    '1.2.0',
    200
  )
  assert.deepEqual(Buffer.from(await (await pending).arrayBuffer()), body)
  const stalled = transport.requestUpdate(
    { request: () => makeRequest(false) },
    metadata.downloadUrl,
    '1.2.0',
    20
  )
  const deadline = setTimeout(() => {}, 150)
  try {
    await assert.rejects(stalled, /超时/)
  } finally {
    clearTimeout(deadline)
  }
})
