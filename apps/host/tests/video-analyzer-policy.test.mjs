import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const policy = await import('../src/main/ipc/plugin-policy.ts')
const grants = await import('../src/main/ipc/file-grants.ts')
const requestPolicy = await import('../src/main/network/plugin-request.ts')

const { validatePluginArguments, permitsPluginFrame } = policy
const { framesDestination } = grants
const { downloadPolicy } = requestPolicy
const pluginManifest = JSON.parse(
  readFileSync(new URL('../../../plugins/video-analyzer/manifest.json', import.meta.url), 'utf8')
)

test('插件清单允许 B站 DASH 双流下载（必须声明 media.merge）', () => {
  const task = {
    url: 'https://upos-sz-mirror08c.bilivideo.com/video.m4s?e=1',
    audioUrl: 'https://upos-sz-mirror08c.bilivideo.com/audio.m4s?e=1',
    filename: '演示视频.mp4'
  }
  const result = downloadPolicy(task, pluginManifest.permissions)
  assert.equal(result.filename, '演示视频.mp4')

  const withoutMerge = pluginManifest.permissions.filter(
    (permission) => permission.capability !== 'media.merge'
  )
  assert.throws(() => downloadPolicy(task, withoutMerge), /混流未获授权/)
})

test('插件清单覆盖 B站流所需域名与下载类型', () => {
  for (const host of [
    'upos-sz-mirror08c.bilivideo.com',
    'xy1x2x3x4.mcdn.bilivideo.com',
    'api.bilibili.com',
    'space.bilibili.com',
    'v.douyin.com'
  ]) {
    assert.doesNotThrow(() =>
      requestPolicy.authorizeUrl(`https://${host}/x`, 'GET', pluginManifest.permissions)
    )
  }
  assert.throws(() =>
    downloadPolicy(
      { url: 'https://evil.example.com/v.mp4', filename: 'a.mp4' },
      pluginManifest.permissions
    )
  , /未获授权/)
  // B站新 CDN 的非标准端口（8082）在声明了通配域名时应放行
  assert.doesNotThrow(() =>
    requestPolicy.authorizeUrl('https://xy1x2x3.mcdn.bilivideo.cn:8082/v.m4s?e=1', 'GET', pluginManifest.permissions)
  )
  assert.doesNotThrow(() =>
    requestPolicy.authorizeUrl('https://xy.edge.mountaintoys.cn:8082/a.m4s?e=1', 'GET', pluginManifest.permissions)
  )
  // 未声明的域名即便带端口也拒绝
  assert.throws(() =>
    requestPolicy.authorizeUrl('https://cdn.example.com:8082/v.m4s', 'GET', pluginManifest.permissions)
  , /未获授权/)
})

const frameOptions = (patch = {}) => ({
  inputPath: 'C:/videos/demo.mp4',
  outDir: 'C:/workspace/runs/demo',
  mode: 'scene',
  ...patch
})

test('取帧参数接受合法结构', () => {
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:media:extract-frames', [
      frameOptions({ maxFrames: 24, width: 960, sceneThreshold: 0.3, start: 0, end: 120 })
    ])
  )
})

test('取帧参数拒绝未知字段与非法值', () => {
  assert.throws(
    () => validatePluginArguments('plugin:media:extract-frames', [frameOptions({ extraArgs: ['-vf', 'x'] })]),
    /字段无效/
  )
  assert.throws(() => validatePluginArguments('plugin:media:extract-frames', [frameOptions({ mode: 'random' })]), /模式无效/)
  assert.throws(() => validatePluginArguments('plugin:media:extract-frames', [frameOptions({ maxFrames: 501 })]), /帧数上限/)
  assert.doesNotThrow(() => validatePluginArguments('plugin:media:extract-frames', [frameOptions({ maxFrames: 500 })]))
  assert.throws(() => validatePluginArguments('plugin:media:extract-frames', [frameOptions({ width: 20 })]), /帧宽度/)
  assert.throws(
    () => validatePluginArguments('plugin:media:extract-frames', [frameOptions({ timestamps: new Array(17).fill(1) })]),
    /时间戳列表/
  )
  assert.throws(() => validatePluginArguments('plugin:media:extract-frames', [frameOptions({ start: 10, end: 5 })]), /结束时间/)
})

test('字幕与转写参数拒绝越权模型和非法轨号', () => {
  assert.throws(
    () =>
      validatePluginArguments('plugin:media:extract-subtitle', [
        { inputPath: 'C:/v.mp4', outDir: 'C:/w', streamIndex: 99 }
      ]),
    /字幕轨序号/
  )
  assert.throws(
    () =>
      validatePluginArguments('plugin:media:transcribe', [
        { inputPath: 'C:/v.mp4', outDir: 'C:/w', modelId: 'huge' }
      ]),
    /转写模型/
  )
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:media:transcribe', [
      { inputPath: 'C:/v.mp4', outDir: 'C:/w', modelId: 'base-q5_1', language: 'zh' }
    ])
  )
  assert.throws(() => validatePluginArguments('plugin:media:download-model', ['unknown-model']), /模型标识/)
  assert.doesNotThrow(() => validatePluginArguments('plugin:media:whisper-exclusion', []))
})

test('AI 流式通道拒绝非 JPEG 与超量图片', () => {
  const message = (url) => ({
    requestId: 'req-1234',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }]
  })
  assert.throws(() => validatePluginArguments('plugin:ai:chat-stream', [message('https://x/a.png')]), /JPEG/)
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:ai:chat-stream', [message('data:image/jpeg;base64,AAAA')])
  )
  const huge = 'data:image/jpeg;base64,' + 'A'.repeat(17 * 1024 * 1024)
  assert.throws(() => validatePluginArguments('plugin:ai:chat-stream', [message(huge)]), /图片总量/)
})

test('AI capability 仅限官方 video-analyzer', () => {
  const build = (id) => {
    const frame = { url: `doujiao-plugin://${id}/index.html` }
    const contents = { mainFrame: frame }
    return {
      event: { sender: contents, senderFrame: frame },
      registered: contents,
      plugin: { id, enabled: true, manifest: { id, publisher: 'doujiao-official', permissions: [{ capability: 'ai.proxy' }] } }
    }
  }

  const other = build('other')
  assert.equal(permitsPluginFrame(other.event, other.registered, other.plugin, 'plugin:ai:chat-stream'), false)

  const official = build('video-analyzer')
  assert.equal(permitsPluginFrame(official.event, official.registered, official.plugin, 'plugin:ai:chat-stream'), true)

  const disabled = build('video-analyzer')
  disabled.plugin.enabled = false
  assert.equal(permitsPluginFrame(disabled.event, disabled.registered, disabled.plugin, 'plugin:ai:chat-stream'), false)

  assert.equal(permitsPluginFrame(other.event, other.registered, other.plugin, 'plugin:ai:cancel-chat'), false)
  assert.equal(permitsPluginFrame(official.event, official.registered, official.plugin, 'plugin:ai:cancel-chat'), true)
})

test('AI 流式通道支持最多 64 条多轮消息，cancel-chat 校验 requestId', () => {
  const makeMsg = (role, text) => ({ role, content: text })
  const sixtyFour = Array.from({ length: 64 }, (_, i) => makeMsg(i % 2 === 0 ? 'user' : 'assistant', `m${i}`))
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:ai:chat-stream', [{ requestId: 'va-qa-1234', messages: sixtyFour }])
  )
  const sixtyFive = [...sixtyFour, makeMsg('user', 'extra')]
  assert.throws(
    () => validatePluginArguments('plugin:ai:chat-stream', [{ requestId: 'va-qa-1234', messages: sixtyFive }]),
    /AI 消息列表无效/
  )

  assert.doesNotThrow(() => validatePluginArguments('plugin:ai:cancel-chat', ['va-qa-1234']))
  assert.throws(() => validatePluginArguments('plugin:ai:cancel-chat', ['bad']), /AI 请求 ID 无效/)
  assert.throws(() => validatePluginArguments('plugin:ai:cancel-chat', ['bad id!']), /AI 请求 ID 无效/)
})

test('帧产物目录必须位于工作区或源文件同目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'dj-frames-'))
  const workspace = join(root, 'workspace')
  const inside = join(workspace, 'runs', 'demo')
  const outside = join(root, 'outside')
  const videoDir = join(root, 'videos')
  mkdirSync(inside, { recursive: true })
  mkdirSync(outside, { recursive: true })
  mkdirSync(videoDir, { recursive: true })
  const video = join(videoDir, 'demo.mp4')
  writeFileSync(video, 'x')

  try {
    assert.equal(framesDestination(video, inside, [workspace]), inside.replace(/\\/g, '\\'))
    assert.doesNotThrow(() => framesDestination(video, videoDir, [workspace]))
    assert.throws(() => framesDestination(video, outside, [workspace]), /不在插件工作区/)
    assert.throws(() => framesDestination(video, 'relative/dir', [workspace]), /无效的输出目录/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
