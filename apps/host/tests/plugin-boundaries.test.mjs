import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

async function implementation(path) {
  try {
    return await import(path)
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') return {}
    throw error
  }
}
const policy = await implementation('../src/main/ipc/plugin-policy.ts')
const network = await implementation('../src/main/network/plugin-request.ts')
const workspace = await implementation('../src/main/services/workspace-path.ts')
const storage = await implementation('../src/main/services/object-profile-vault.ts')
const s3 = await implementation('../src/main/services/object-operations.ts')

test('each registered plugin bridge method has an explicit capability', async () => {
  assert.equal(typeof policy.requiredCapabilities, 'function')
  const src = await readFile(new URL('../src/main/ipc/bridge.ts', import.meta.url), 'utf8')
  const channels = [...src.matchAll(/(?:ipcMain\.handle|handle)\(\s*'(plugin:[^']+)'/g)].map((m) => m[1])
  assert.ok(channels.length >= 100)
  for (const channel of channels) assert.ok(policy.requiredCapabilities(channel).length, channel)
  assert.deepEqual(policy.requiredCapabilities('plugin:unregistered'), [])
})
test('plugin actions require enabled identity, its registered main frame and its manifest', () => {
  assert.equal(typeof policy.permitsPluginFrame, 'function')
  const frame = { url: 'doujiao-plugin://notepad/index.html' }
  const contents = { mainFrame: frame }
  const plugin = {
    id: 'notepad',
    enabled: true,
    manifest: { id: 'notepad', permissions: [{ capability: 'workspace' }] },
  }
  const event = { sender: contents, senderFrame: frame }
  assert.equal(policy.permitsPluginFrame(event, contents, plugin, 'plugin:workspace:read-file'), true)
  assert.equal(policy.permitsPluginFrame(event, contents, plugin, 'plugin:screen:capture'), false)
  assert.equal(
    policy.permitsPluginFrame(
      { ...event, senderFrame: { ...frame } },
      contents,
      plugin,
      'plugin:workspace:read-file',
    ),
    false,
  )
  assert.equal(
    policy.permitsPluginFrame(event, contents, { ...plugin, enabled: false }, 'plugin:workspace:read-file'),
    false,
  )
})
test('directory selection authorizes one change for exactly its plugin document and selected directory', async () => {
  assert.equal(typeof workspace.DirectorySelections, 'function')
  const grants = new workspace.DirectorySelections()
  const frame = {},
    other = {}
  await grants.remember(frame, 'notepad', process.cwd())
  assert.equal(await grants.consume(other, 'notepad', process.cwd()), undefined)
  assert.equal(await grants.consume(frame, 'markdown-editor', process.cwd()), undefined)
  assert.equal(await grants.consume(frame, 'notepad', tmpdir()), undefined)
  const first = grants.consume(frame, 'notepad', process.cwd())
  const second = grants.consume(frame, 'notepad', process.cwd())
  const accepted = (await Promise.all([first, second])).filter(Boolean)
  assert.deepEqual(accepted, [await realpath(process.cwd())])
  assert.equal(await grants.consume(frame, 'notepad', process.cwd()), undefined)
  await grants.remember(frame, 'notepad', process.cwd())
  const stale = grants.consume(frame, 'notepad', process.cwd())
  grants.clear(frame)
  assert.equal(await stale, undefined)
  assert.equal(workspace.ownWorkspace('notepad', undefined), 'notepad')
  assert.throws(() => workspace.ownWorkspace('notepad', 'markdown-editor'))
})
test('workspace paths accept real children and validate mutations without granting the root', async () => {
  assert.equal(typeof workspace.workspaceChild, 'function')
  const root = await mkdtemp(join(tmpdir(), 'doujiao-path-'))
  try {
    await mkdir(join(root, 'notes'))
    assert.equal(workspace.workspaceChild(root, 'notes/first.txt'), join(root, 'notes', 'first.txt'))
    assert.throws(() => workspace.workspaceChild(root, '.'))
    assert.throws(() => workspace.workspaceChild(root, '.git/config'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
const grants = [
  { capability: 'network.request', hosts: ['media.example', '*.cdn.example'], methods: ['GET'] },
  { capability: 'download.enqueue', formats: ['mp4'] },
]
test('validated network transport handles each explicitly permitted redirect without forwarding credentials across origins', async () => {
  assert.equal(typeof network.requestWithPolicy, 'function')
  const seen = []
  const result = await network.requestWithPolicy(
    { url: 'https://media.example/start', headers: { Authorization: 'Bearer fixture' } },
    grants,
    {
      fetch: async (url, init) => {
        seen.push([url, new Headers(init.headers)])
        return seen.length === 1
          ? new Response(null, { status: 302, headers: { Location: 'https://a.cdn.example/video' } })
          : new Response('ok', { headers: { 'Set-Cookie': 'fixture=true' } })
      },
    },
  )
  assert.equal(result.data, 'ok')
  assert.equal(seen.length, 2)
  assert.equal(seen[1][1].get('authorization'), null)
  assert.equal(result.headers['set-cookie'], undefined)
  assert.throws(() => network.authorizeUrl('https://media.example', 'POST', grants))
})
test('download policy validates format and both media streams before enqueuing', () => {
  assert.equal(typeof network.downloadPolicy, 'function')
  const both = [...grants, { capability: 'media.merge' }]
  const request = {
    url: 'https://media.example/video',
    audioUrl: 'https://a.cdn.example/audio',
    filename: 'clip.mp4',
  }
  assert.equal(network.downloadPolicy(request, both).filename, 'clip.mp4')
  assert.throws(() => network.downloadPolicy({ ...request, filename: 'clip.txt' }, both))
  assert.throws(() => network.downloadPolicy(request, grants))
})
function example(id = 'common') {
  return {
    id,
    name: 'fixture',
    provider: 's3',
    endpoint: 'https://storage.example',
    region: 'us-east-1',
    pathStyle: true,
    accessKeyId: 'demo-access',
    secretAccessKey: 'example-private-secret',
    createdAt: 1,
  }
}
test('vault imports old host and per-origin records once, isolates owners and rotates without returning credentials', async () => {
  assert.equal(typeof storage.ObjectProfileVault, 'function')
  const root = await mkdtemp(join(tmpdir(), 'doujiao-vault-'))
  const file = join(root, 'profiles.json')
  const protect = {
    encrypt: (s) => Buffer.from(s).toString('base64'),
    decrypt: (s) => Buffer.from(s, 'base64').toString(),
  }
  try {
    await writeFile(file, JSON.stringify([example()]))
    const vault = new storage.ObjectProfileVault(file, protect)
    const [pub] = await vault.list('object-storage')
    assert.equal(pub.hasCredentials, true)
    assert.equal('secretAccessKey' in pub, false)
    await vault.migrate('time-album', [{ ...example(), name: 'album' }])
    assert.equal((await vault.list('time-album'))[0].name, 'album')
    assert.equal((await vault.list('object-storage'))[0].name, 'fixture')
    await vault.save('object-storage', {
      ...pub,
      accessKeyId: 'rotation-access',
      secretAccessKey: 'rotation-example',
    })
    await vault.migrate('object-storage', [example()])
    assert.equal((await vault.credentials('object-storage', 'common')).secretAccessKey, 'rotation-example')
    await vault.remove('time-album', 'common')
    await vault.migrate('time-album', [example()])
    assert.deepEqual(await vault.list('time-album'), [])
    assert.equal((await readFile(file, 'utf8')).includes('example-private-secret'), false)
    await assert.rejects(
      vault.save('object-storage', {
        ...(await vault.list('object-storage'))[0],
        endpoint: 'https://other.example',
      }),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test('only typed S3 operations use the saved profile endpoint and album access stays read-only', async () => {
  assert.equal(typeof s3.performObjectOperation, 'function')
  const seen = []
  const endpoint = example()
  const transport = async (url, init) => {
    seen.push([url, init])
    return new Response('<ListBucketResult/>', { status: 200 })
  }
  const result = await s3.performObjectOperation(
    'time-album',
    endpoint,
    { op: 'listObjects', bucket: 'photos', prefix: '2026/' },
    transport,
  )
  assert.equal(result.text, '<ListBucketResult/>')
  assert.equal(new URL(seen[0][0]).hostname, 'storage.example')
  assert.ok(new Headers(seen[0][1].headers).get('authorization'))
  assert.equal(JSON.stringify(result).includes(endpoint.secretAccessKey), false)
  await assert.rejects(
    s3.performObjectOperation(
      'time-album',
      endpoint,
      { op: 'deleteObject', bucket: 'photos', key: 'a.jpg' },
      transport,
    ),
  )
  assert.equal(seen.length, 1)
})

test('IPC request shapes validate at the native boundary before a service is invoked', () => {
  assert.equal(typeof policy.validatePluginArguments, 'function')
  assert.doesNotThrow(() =>
    policy.validatePluginArguments('plugin:workspace:list-files', ['time-album', ['jpg'], '', true]),
  )
  assert.throws(() => policy.validatePluginArguments('plugin:workspace:list-files', ['time-album', 'jpg']))
  assert.doesNotThrow(() => policy.validatePluginArguments('plugin:workspace:list-files', ['time-album', ['jpg'], '', true, 7]))
  assert.throws(() => policy.validatePluginArguments('plugin:workspace:list-files', ['time-album', ['jpg'], '', true, {}]))
  assert.doesNotThrow(() => policy.validatePluginArguments('plugin:workspace:read-photo-preview', ['photo.jpg']))
  assert.throws(() => policy.validatePluginArguments('plugin:pin:set-opacity', ['pin-fixture', Infinity]))
  assert.doesNotThrow(() =>
    policy.validatePluginArguments('plugin:remote-assist:request-session', ['123456789', 'view', undefined]),
  )
})
test('stored login cookies are reserved for declared official data operations', () => {
  assert.equal(typeof network.usesDouyinLogin, 'function')
  const granted = [{ capability: 'browser.login', domain: 'douyin.com' }]
  assert.equal(
    network.usesDouyinLogin(new URL('https://www.douyin.com/aweme/v1/web/aweme/detail/'), granted),
    true,
  )
  assert.equal(network.usesDouyinLogin(new URL('https://www.douyin.com/settings/'), granted), false)
  assert.equal(
    network.usesDouyinLogin(new URL('https://www.douyin.com/aweme/v1/web/aweme/detail/'), []),
    false,
  )
})
test('large native uploads use a streaming request for the selected file', async () => {
  assert.equal(typeof s3.uploadSelectedFile, 'function')
  const root = await mkdtemp(join(tmpdir(), 'doujiao-upload-'))
  try {
    const file = join(root, 'photo.jpg')
    await writeFile(file, 'image fixture')
    let uploaded = ''
    await s3.uploadSelectedFile(
      example(),
      { op: 'putObject', bucket: 'photos', key: 'sample.jpg' },
      file,
      async (url, init) => {
        assert.equal(new URL(url).pathname, '/photos/sample.jpg')
        for await (const chunk of init.body) uploaded += chunk.toString()
        return new Response(null, { status: 200 })
      },
    )
    assert.equal(uploaded, 'image fixture')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an explicit deletion is retained when an older renderer profile is migrated later', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doujiao-retired-'))
  try {
    const protect = {
      encrypt: (s) => Buffer.from(s).toString('base64'),
      decrypt: (s) => Buffer.from(s, 'base64').toString(),
    }
    const vault = new storage.ObjectProfileVault(join(dir, 'profiles.json'), protect)
    await vault.save('time-album', example())
    await vault.remove('time-album', 'common')
    await vault.migrate('time-album', [example(), example('second')])
    assert.deepEqual(
      (await vault.list('time-album')).map((p) => p.id),
      ['second'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('clipboard settings accept only typed preferences and a finite pause interval', () => {
  for (const args of [[], [-1], [10081]])
    assert.throws(() => policy.validatePluginArguments('plugin:clipboard:pause', args))
  assert.doesNotThrow(() => policy.validatePluginArguments('plugin:clipboard:pause', [0]))
  assert.throws(() =>
    policy.validatePluginArguments('plugin:clipboard:set-settings', [{ retentionDays: 3651 }]),
  )
  assert.throws(() =>
    policy.validatePluginArguments('plugin:clipboard:set-settings', [{ excludedApps: [0] }]),
  )
  assert.doesNotThrow(() =>
    policy.validatePluginArguments('plugin:clipboard:set-settings', [
      { retentionDays: 1, excludedApps: ['program.exe'] },
    ]),
  )
})

test('wildcard network manifests require an approved origin for private endpoints and nonstandard ports', () => {
  const grants = [{ capability: 'network.request', hosts: ['*'], methods: ['GET', 'POST'] }]
  assert.throws(() => network.authorizeUrl('https://127.0.0.1:9443/vision', 'POST', grants))
  assert.equal(
    network.authorizeUrl('https://127.0.0.1:9443/vision', 'POST', grants, 'https://127.0.0.1:9443').port,
    '9443',
  )
  assert.throws(() => network.authorizeUrl('https://localhost/', 'GET', grants))
  assert.throws(() => network.authorizeUrl('https://host.example:9443/', 'GET', grants))
})
test('the Samba editor keeps a secret on its original connection only and canonicalizes remote file names', async () => {
  const api = await implementation('../src/main/services/samba-permissions.ts')
  assert.equal(typeof api.sambaEditorConfig, 'function')
  const config = { host: 'nas.example', share: 'photos', username: 'reader', password: 'illustrative' }
  assert.equal(api.sambaEditorConfig({ ...config, password: '' }, [config]).password, 'illustrative')
  assert.equal(
    api.sambaEditorConfig({ ...config, host: 'other.example', password: '' }, [config]).password,
    '',
  )
  assert.equal(api.sambaRelativePath('photos/2026'), 'photos\\2026')
  assert.throws(() => api.sambaRelativePath('photos/../2026'))
})

test('all host shell IPC actions have an argument policy and only accept the declared inputs', async () => {
  assert.equal(typeof policy.validateHostArguments, 'function')
  const source = await readFile(new URL('../src/main/ipc/host-api.ts', import.meta.url), 'utf8')
  for (const [, channel] of source.matchAll(/handle\(\s*'(host:[^']+)'/g))
    assert.equal(policy.hasHostAction(channel), true, channel)
  assert.throws(() => policy.validateHostArguments('host:window:minimize', ['extra']))
  assert.throws(() =>
    policy.validateHostArguments('host:plugins:toggle', [{ pluginId: 'notepad', enabled: 1 }]),
  )
  assert.doesNotThrow(() =>
    policy.validateHostArguments('host:workspace:select-directory', ['markdown', 'C:/Work']),
  )
})
