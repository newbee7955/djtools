import { copyFile, mkdir, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'
import {
  buildYtDlpDownloadArgs,
  buildYtDlpParseArgs,
  normalizeYtDlpMetadata,
  parseYtDlpProgressLine,
  type VideoQualityPreference
} from '../../media/ytdlp-helpers.ts'
import { assertSafePublicUrl, sanitizeDownloadFilename, type DnsLookupFn } from '../safety/net-guard.ts'
import { redactSensitiveText } from '../safety/redact.ts'
import { inferArtifactKindFromPath } from './fs-tools.ts'
import { pickUniqueDestPath, resolveDownloadSaveDir } from './net-tools.ts'
import { AssistantToolError, type AssistantToolDefinition } from './registry.ts'
import {
  detectVideoPlatform,
  extractVideoUrl,
  parseBilibiliVideo,
  parseDouyinVideo
} from './video-parsers-main.ts'

export interface HostDownloadEnqueueInput {
  url: string
  audioUrl?: string
  filename: string
  headers?: Record<string, string>
  signal?: AbortSignal
  onProgress?: (text: string) => void
}

export interface VideoToolsDeps {
  getAuthorizedDirs: () => readonly string[]
  getDefaultDownloadDir: () => string
  protectedPaths?: ProtectedPathOptions
  dnsLookup?: DnsLookupFn
  fetchImpl?: typeof fetch
  getDouyinAuth: () => Promise<{ cookie: string; ttwid: string }>
  ensureYtDlp: (options?: { onProgress?: (text: string) => void; signal?: AbortSignal }) => Promise<string>
  runYtDlp: (
    args: string[],
    options?: {
      cwd?: string
      timeoutSec?: number
      signal?: AbortSignal
      onStdoutLine?: (line: string) => void
      onStderrLine?: (line: string) => void
    }
  ) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>
  getFfmpegDir: () => Promise<string | undefined>
  enqueueHostDownload: (input: HostDownloadEnqueueInput) => Promise<string>
}

async function moveFileAcrossDirs(srcPath: string, destPath: string): Promise<void> {
  if (path.resolve(srcPath).toLowerCase() === path.resolve(destPath).toLowerCase()) return
  await mkdir(path.dirname(destPath), { recursive: true })
  try {
    await rename(srcPath, destPath)
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err
    await copyFile(srcPath, destPath)
    await unlink(srcPath).catch(() => {})
  }
}

export function createVideoTools(deps: VideoToolsDeps): AssistantToolDefinition[] {
  const videoParseTool: AssistantToolDefinition = {
    name: 'video_parse',
    title: '解析视频链接信息',
    description:
      '统一解析视频链接或分享口令的标题、作者、时长、分P与可用画质。B站/抖音优先使用豆角内置原生解析器；YouTube、小红书、微博、X 等平台自动使用 yt-dlp。',
    pluginId: 'ai-assistant',
    riskClass: 'read',
    trustBoundary: 'untrusted_data',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', minLength: 4, maxLength: 2048 },
        page: { type: 'integer', minimum: 1, maximum: 500 }
      },
      required: ['url'],
      additionalProperties: false
    },
    execute: async (args, context) => {
      const rawUrl = String(args.url ?? '').trim()
      const page = typeof args.page === 'number' ? args.page : 1
      const platform = detectVideoPlatform(rawUrl)

      if (platform === 'bilibili') {
        const res = await parseBilibiliVideo(rawUrl, {
          page,
          dnsLookup: deps.dnsLookup,
          fetchImpl: deps.fetchImpl,
          signal: context.signal
        })
        return { output: res.metadata }
      }

      if (platform === 'douyin') {
        try {
          const res = await parseDouyinVideo(rawUrl, {
            dnsLookup: deps.dnsLookup,
            fetchImpl: deps.fetchImpl,
            signal: context.signal,
            getDouyinAuth: deps.getDouyinAuth
          })
          return { output: res.metadata }
        } catch (nativeErr) {
          // 抖音原生解析受风控时，若显式有标准链接则尝试 yt-dlp 兜底，否则返回原生提示
          const targetUrl = extractVideoUrl(rawUrl)
          try {
            await assertSafePublicUrl(targetUrl, { dnsLookup: deps.dnsLookup })
            await deps.ensureYtDlp({ signal: context.signal })
            const runRes = await deps.runYtDlp(buildYtDlpParseArgs(targetUrl), {
              timeoutSec: 60,
              signal: context.signal
            })
            if (runRes.exitCode === 0 && runRes.stdout.trim()) {
              const parsed = JSON.parse(runRes.stdout.trim().split(/\r?\n/).pop() || '{}') as Record<string, unknown>
              return { output: normalizeYtDlpMetadata(parsed, targetUrl) }
            }
          } catch {
            // Fall through to native error
          }
          throw nativeErr
        }
      }

      const targetUrl = extractVideoUrl(rawUrl)
      await assertSafePublicUrl(targetUrl, { dnsLookup: deps.dnsLookup })
      await deps.ensureYtDlp({
        onProgress: (text) => context.onShellOutput?.('stdout', text),
        signal: context.signal
      })
      const runRes = await deps.runYtDlp(buildYtDlpParseArgs(targetUrl), {
        timeoutSec: 60,
        signal: context.signal,
        onStderrLine: (line) => context.onShellOutput?.('stderr', `${redactSensitiveText(line)}\n`)
      })
      if (runRes.exitCode !== 0 || !runRes.stdout.trim()) {
        throw new AssistantToolError(
          'YTDLP_PARSE_FAILED',
          redactSensitiveText(runRes.stderr || 'yt-dlp 未能解析该视频链接')
        )
      }
      const lastLine = runRes.stdout.trim().split(/\r?\n/).pop() || ''
      const rawJson = JSON.parse(lastLine) as Record<string, unknown>
      return { output: normalizeYtDlpMetadata(rawJson, targetUrl) }
    }
  }

  const videoDownloadTool: AssistantToolDefinition = {
    name: 'video_download',
    title: '下载在线视频或音频',
    description:
      '下载 B站、抖音（走豆角内置下载与 FFmpeg DASH 混流引擎）及 YouTube/小红书/微博等 1000+ 站点（yt-dlp）的视频或纯音频到默认下载目录或已授权办公目录。',
    pluginId: 'ai-assistant',
    riskClass: 'write',
    trustBoundary: 'trusted_meta',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', minLength: 4, maxLength: 2048 },
        quality: { type: 'string', enum: ['best', '1080p', '720p', 'audio'] },
        page: { type: 'integer', minimum: 1, maximum: 500 },
        saveDir: { type: 'string', maxLength: 600 },
        filename: { type: 'string', maxLength: 200 }
      },
      required: ['url'],
      additionalProperties: false
    },
    execute: async (args, context) => {
      const rawUrl = String(args.url ?? '').trim()
      const quality = (typeof args.quality === 'string' ? args.quality : 'best') as VideoQualityPreference
      const page = typeof args.page === 'number' ? args.page : 1
      const requestedFilename = typeof args.filename === 'string' && args.filename.trim() ? args.filename.trim() : undefined

      const targetDir = await resolveDownloadSaveDir(
        typeof args.saveDir === 'string' ? args.saveDir : undefined,
        deps,
        context.workspaceDir
      )
      const defaultDir = path.resolve(deps.getDefaultDownloadDir())
      const platform = detectVideoPlatform(rawUrl)

      if (platform === 'bilibili' || platform === 'douyin') {
        const parsed =
          platform === 'bilibili'
            ? await parseBilibiliVideo(rawUrl, {
                page,
                quality,
                dnsLookup: deps.dnsLookup,
                fetchImpl: deps.fetchImpl,
                signal: context.signal
              })
            : await parseDouyinVideo(rawUrl, {
                quality,
                dnsLookup: deps.dnsLookup,
                fetchImpl: deps.fetchImpl,
                signal: context.signal,
                getDouyinAuth: deps.getDouyinAuth
              })

        if (!parsed.stream?.videoUrl) {
          throw new AssistantToolError('STREAM_NOT_FOUND', '未获取到可下载的视频流地址')
        }

        const ext = parsed.stream.extension || '.mp4'
        const rawName = requestedFilename || `${parsed.metadata.title}${ext}`
        const safeName = sanitizeDownloadFilename(rawName, `${platform}-${parsed.metadata.id || 'video'}`)
        const finalFilename = path.extname(safeName) ? safeName : `${safeName}${ext}`

        context.onShellOutput?.('stdout', `[video_download] 开始下载 ${parsed.metadata.title} (${platform})...\n`)
        const claimedPath = await deps.enqueueHostDownload({
          url: parsed.stream.videoUrl,
          audioUrl: parsed.stream.audioUrl,
          filename: finalFilename,
          headers: parsed.stream.headers,
          signal: context.signal,
          onProgress: (line) => context.onShellOutput?.('stdout', line)
        })

        let finalPath = claimedPath
        if (path.resolve(path.dirname(claimedPath)).toLowerCase() !== path.resolve(targetDir).toLowerCase()) {
          const destPath = await pickUniqueDestPath(targetDir, path.basename(claimedPath), false)
          await moveFileAcrossDirs(claimedPath, destPath)
          finalPath = destPath
        } else if (path.resolve(targetDir).toLowerCase() === defaultDir.toLowerCase()) {
          finalPath = claimedPath
        }

        const finalStat = await stat(finalPath)
        const artifactKind = quality === 'audio' ? 'file' : inferArtifactKindFromPath(finalPath)
        return {
          output: {
            platform: parsed.metadata.platform,
            engine: parsed.metadata.engine,
            title: parsed.metadata.title,
            filePath: finalPath,
            sizeBytes: finalStat.size
          },
          artifacts: [
            {
              kind: artifactKind,
              title: path.basename(finalPath),
              path: finalPath
            }
          ]
        }
      }

      // 其它平台：yt-dlp
      const targetUrl = extractVideoUrl(rawUrl)
      await assertSafePublicUrl(targetUrl, { dnsLookup: deps.dnsLookup })
      await deps.ensureYtDlp({
        onProgress: (text) => context.onShellOutput?.('stdout', text),
        signal: context.signal
      })

      const ffmpegDir = await deps.getFfmpegDir().catch(() => undefined)
      const templateName = requestedFilename
        ? `${path.parse(sanitizeDownloadFilename(requestedFilename)).name}.%(ext)s`
        : '%(title).120B [%(id)s].%(ext)s'
      const outputTemplate = path.join(targetDir, templateName)
      const ytArgs = buildYtDlpDownloadArgs({
        url: targetUrl,
        outputTemplate,
        quality,
        ffmpegDir
      })

      let lastPrintedPath = ''
      const runRes = await deps.runYtDlp(ytArgs, {
        cwd: targetDir,
        timeoutSec: 600,
        signal: context.signal,
        onStdoutLine: (line) => {
          const prog = parseYtDlpProgressLine(line)
          if (prog) {
            context.onShellOutput?.(
              'stdout',
              `[yt-dlp] ${prog.percent ?? 0}%${prog.speed ? ` ${prog.speed}` : ''}${prog.eta ? ` ETA ${prog.eta}` : ''}\n`
            )
            return
          }
          const trimmed = line.trim()
          if (trimmed && !trimmed.startsWith('[')) {
            lastPrintedPath = trimmed
          }
        },
        onStderrLine: (line) => context.onShellOutput?.('stderr', `${redactSensitiveText(line)}\n`)
      })

      if (runRes.exitCode !== 0) {
        throw new AssistantToolError(
          'YTDLP_DOWNLOAD_FAILED',
          redactSensitiveText(runRes.stderr || 'yt-dlp 下载视频失败')
        )
      }

      const resolvedOut = path.resolve(lastPrintedPath)
      const targetDirResolved = path.resolve(targetDir)
      const insideTarget =
        process.platform === 'win32'
          ? resolvedOut.toLowerCase().startsWith(targetDirResolved.toLowerCase() + '\\')
          : resolvedOut.startsWith(targetDirResolved + path.sep)

      if (!lastPrintedPath || !insideTarget) {
        throw new AssistantToolError('OUTPUT_NOT_FOUND', '未能定位 yt-dlp 输出文件路径')
      }

      const st = await stat(resolvedOut)
      return {
        output: {
          platform: 'generic',
          engine: 'yt-dlp',
          title: path.basename(resolvedOut),
          filePath: resolvedOut,
          sizeBytes: st.size
        },
        artifacts: [
          {
            kind: quality === 'audio' ? 'file' : 'video',
            title: path.basename(resolvedOut),
            path: resolvedOut
          }
        ]
      }
    }
  }

  return [videoParseTool, videoDownloadTool]
}
