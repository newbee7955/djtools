import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  buildYtDlpDownloadArgs,
  buildYtDlpParseArgs,
  normalizeYtDlpMetadata,
  parseYtDlpProgressLine
} from '../src/main/media/ytdlp-helpers.ts'
import { AssistantToolRegistry } from '../src/main/assistant/tools/registry.ts'
import { detectVideoPlatform } from '../src/main/assistant/tools/video-parsers-main.ts'
import { createVideoTools } from '../src/main/assistant/tools/video-tools.ts'

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]

test('ytdlp-helpers enforces allowlisted flags, -- separator, progress parsing, and metadata normalization', () => {
  const parseArgs = buildYtDlpParseArgs('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  assert.ok(parseArgs.includes('--dump-single-json'))
  assert.ok(parseArgs.includes('--no-config'))
  assert.equal(parseArgs.includes('--exec'), false)
  assert.equal(parseArgs[parseArgs.length - 2], '--')

  const dlArgs = buildYtDlpDownloadArgs({
    url: 'https://www.youtube.com/watch?v=abc',
    outputTemplate: 'D:\\Downloads\\%(title)s.%(ext)s',
    quality: '720p',
    ffmpegDir: 'C:\\ffmpeg\\bin'
  })
  assert.ok(dlArgs.includes('--ffmpeg-location'))
  assert.ok(dlArgs.includes('bestvideo[height<=720]+bestaudio/best[height<=720]/best'))
  assert.equal(dlArgs.includes('--exec'), false)
  assert.equal(dlArgs[dlArgs.length - 2], '--')

  const prog = parseYtDlpProgressLine('[download]  45.2% of 25.30MiB at  3.12MiB/s ETA 00:05')
  assert.deepEqual(prog, { percent: 45.2, speed: '3.12MiB/s', eta: '00:05' })

  const norm = normalizeYtDlpMetadata(
    {
      extractor_key: 'Youtube',
      id: 'abc',
      title: 'Test Video',
      uploader: 'Author',
      duration: 125.4,
      formats: [{ height: 1080, vcodec: 'avc1', acodec: 'none', ext: 'mp4' }]
    },
    'https://www.youtube.com/watch?v=abc'
  )
  assert.equal(norm.platform, 'youtube')
  assert.equal(norm.engine, 'yt-dlp')
  assert.equal(norm.durationSec, 125)
  assert.equal(norm.qualities[0].label, '1080P')
})

test('video_parse & video_download route Bilibili/Douyin natively and fallback to yt-dlp for other platforms', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'dj-videotools-'))
  const workDir = path.join(root, 'office')
  const defaultDlDir = path.join(root, 'downloads')
  await mkdir(workDir, { recursive: true })
  await mkdir(defaultDlDir, { recursive: true })
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })

  assert.equal(detectVideoPlatform('BV1xx411c7mD'), 'bilibili')
  assert.equal(detectVideoPlatform('https://b23.tv/abc123'), 'bilibili')
  assert.equal(detectVideoPlatform('3.89 复制打开抖音 https://v.douyin.com/iRNB123/'), 'douyin')
  assert.equal(detectVideoPlatform('https://www.youtube.com/watch?v=abc'), 'other')

  const hostDownloadCalls = []
  const ytdlpCalls = []

  const reg = new AssistantToolRegistry({ isPluginEnabled: () => true })
  for (const tool of createVideoTools({
    getAuthorizedDirs: () => [workDir],
    getDefaultDownloadDir: () => defaultDlDir,
    dnsLookup: publicDns,
    getDouyinAuth: async () => ({ cookie: 'ttwid=mock', ttwid: 'mock' }),
    ensureYtDlp: async () => 'yt-dlp.exe',
    getFfmpegDir: async () => 'C:\\ffmpeg\\bin',
    fetchImpl: async (url) => {
      const u = String(url)
      if (u.startsWith('https://api.bilibili.com/x/web-interface/view')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              bvid: 'BV1xx411c7mD',
              title: 'B站测试视频',
              desc: '简介',
              pic: 'https://i0.hdslb.com/cover.jpg',
              duration: 90,
              owner: { name: '测试UP' },
              pages: [{ cid: 1001, page: 1, part: 'P1', duration: 90 }]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (u.startsWith('https://api.bilibili.com/x/player/playurl')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              accept_quality: [80, 64],
              accept_description: ['1080P 高清', '720P 高清'],
              dash: {
                video: [{ id: 80, baseUrl: 'https://upos-sz-mirror.bilivideo.com/v.m4s' }],
                audio: [{ baseUrl: 'https://upos-sz-mirror.bilivideo.com/a.m4s' }]
              }
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (u.startsWith('https://www.douyin.com/aweme/v1/web/aweme/detail')) {
        return new Response(
          JSON.stringify({
            aweme_detail: {
              aweme_id: '7312345678901234567',
              desc: '抖音测试视频',
              author: { nickname: '抖音作者' },
              video: {
                duration: 15000,
                play_addr: { url_list: ['https://v26.douyinvod.com/play/?id=1'] },
                bit_rate: [
                  { quality_type: 1080, gear_name: '1080p', play_addr: { url_list: ['https://v26.douyinvod.com/play1080'] } }
                ]
              }
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('', { status: 404 })
    },
    enqueueHostDownload: async (inp) => {
      hostDownloadCalls.push(inp)
      const dest = path.join(defaultDlDir, inp.filename)
      await writeFile(dest, 'fake-mp4-bytes', 'utf8')
      return dest
    },
    runYtDlp: async (args, opts) => {
      ytdlpCalls.push(args)
      if (args.includes('--dump-single-json')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            extractor_key: 'Youtube',
            id: 'yt123',
            title: 'YouTube Demo',
            uploader: 'YT Channel',
            duration: 60
          }),
          stderr: ''
        }
      }
      const outFile = path.join(workDir, 'YouTube Demo [yt123].mp4')
      await writeFile(outFile, 'fake-yt-mp4', 'utf8')
      opts?.onStdoutLine?.('[download] 100.0% of 1.00MiB at 1.00MiB/s ETA 00:00')
      opts?.onStdoutLine?.(outFile)
      return { exitCode: 0, stdout: `${outFile}\n`, stderr: '' }
    }
  })) {
    reg.register(tool)
  }

  const ctx = { runId: 'run-video', stepId: 's1' }

  // 1. Bilibili native parse & download (moves from defaultDlDir to authorized workDir)
  const biliParse = await reg.executeDirect('video_parse', { url: 'https://www.bilibili.com/video/BV1xx411c7mD' }, ctx)
  assert.equal(biliParse.output.engine, 'native-bilibili')
  assert.equal(biliParse.output.title, 'B站测试视频')

  const biliDl = await reg.executeDirect(
    'video_download',
    { url: 'BV1xx411c7mD', quality: '1080p', saveDir: workDir },
    ctx
  )
  assert.equal(hostDownloadCalls.length, 1)
  assert.equal(biliDl.output.engine, 'native-bilibili')
  assert.ok(biliDl.output.filePath.startsWith(workDir))
  assert.equal(await readFile(biliDl.output.filePath, 'utf8'), 'fake-mp4-bytes')
  assert.equal(biliDl.artifacts?.[0].kind, 'video')

  // 2. Douyin native parse & download
  const dyParse = await reg.executeDirect('video_parse', { url: 'https://www.douyin.com/video/7312345678901234567' }, ctx)
  assert.equal(dyParse.output.engine, 'native-douyin')
  assert.equal(dyParse.output.author, '抖音作者')

  // 3. Other platform via yt-dlp
  const ytParse = await reg.executeDirect('video_parse', { url: 'https://www.youtube.com/watch?v=yt123' }, ctx)
  assert.equal(ytParse.output.engine, 'yt-dlp')
  assert.equal(ytParse.output.title, 'YouTube Demo')

  const ytDl = await reg.executeDirect(
    'video_download',
    { url: 'https://www.youtube.com/watch?v=yt123', saveDir: workDir },
    ctx
  )
  assert.equal(ytDl.output.engine, 'yt-dlp')
  assert.equal(ytDl.artifacts?.[0].kind, 'video')
  assert.ok(ytdlpCalls.length >= 2)
})
