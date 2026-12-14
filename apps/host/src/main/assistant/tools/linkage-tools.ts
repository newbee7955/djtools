import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AssistantToolDefinition } from './registry.ts'
import type { ArtifactKind, ScenarioId } from '../../../shared/assistant.ts'
import { assertPathInsideAuthorizedDirs, mergeAuthorizedDirs } from '../safety/authorized-dirs.ts'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'

export const ENCRYPTED_NOTE_HEADER = '---BEGIN DOUJIAO ENCRYPTED NOTE v1---'

export interface RecentSourcesProvider {
  listNotes?: (sinceMs: number) => Promise<Array<{ path: string; updatedAt: number; content: string }>>
  listMarkdown?: (sinceMs: number) => Promise<Array<{ path: string; updatedAt: number; content: string }>>
  listClipboard?: (sinceMs: number) => Promise<Array<{ id: string; text: string; timestamp: number }>>
  listKbEntries?: (sinceMs: number) => Promise<Array<{ path: string; title: string; updatedAt: number; snippet: string; privacy?: string }>>
}

export interface LinkageDeps {
  getAuthorizedDirs: () => readonly string[]
  protectedPaths?: ProtectedPathOptions
  transcribe?: (input: {
    inputPath: string
    language?: string
    onProgress?: (percent: number) => void
    signal?: AbortSignal
  }) => Promise<{ text: string; srt?: string; durationSec?: number; engine?: string }>
  checkWhisperReady?: () => { installed: boolean; hasReadyModel: boolean; message?: string }
  scanDiskSpace?: () => Promise<{
    drives: Array<{ drive?: string; totalBytes?: number; freeBytes?: number; usedPct?: number; isSystemDrive?: boolean }>
    cleanableSummary?: Array<{ category: string; count: number; bytes: number }>
  }>
  recentSources?: RecentSourcesProvider
  openPluginTarget?: (input: {
    kind: ArtifactKind | 'folder' | 'plugin'
    path?: string
    pluginId?: string
    scenarioId?: ScenarioId
  }) => Promise<{ opened: boolean }>
}

export function createLinkageTools(deps: LinkageDeps): AssistantToolDefinition[] {
  return [
    {
      name: 'media_transcribe',
      title: '本地音视频语音转写',
      description: '使用宿主本地 Whisper 引擎转写授权目录内的会议录音或录屏，音频全程不出本机',
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'untrusted_data',
      inputSchema: {
        type: 'object',
        properties: {
          inputPath: { type: 'string', minLength: 1, maxLength: 500 },
          language: { type: 'string', enum: ['auto', 'zh', 'en'] }
        },
        required: ['inputPath'],
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        const checked = await assertPathInsideAuthorizedDirs(
          String(args.inputPath),
          mergeAuthorizedDirs(deps.getAuthorizedDirs(), ctx.workspaceDir),
          deps.protectedPaths
        )
        if (!deps.transcribe) {
          throw new Error('当前环境未装配本地语音转写服务')
        }
        const status = deps.checkWhisperReady?.()
        if (status && (!status.installed || !status.hasReadyModel)) {
          throw new Error(status.message || '尚未安装 Whisper 本地转写引擎或模型，请先在「AI 视频分析」或设置中下载安装')
        }
        const res = await deps.transcribe({
          inputPath: checked.canonical,
          language: typeof args.language === 'string' ? args.language : 'zh',
          onProgress: (percent) => {
            ctx.onShellOutput?.('stdout', `[转写进度] ${Math.round(percent)}%\n`)
          },
          signal: ctx.signal
        })
        return {
          filePath: checked.canonical,
          text: res.text,
          durationSec: res.durationSec,
          engine: res.engine,
          outTmpHint: path.join(tmpdir(), `whisper-${randomUUID().slice(0, 6)}`)
        }
      }
    },

    {
      name: 'disk_space_scan',
      title: '磁盘空间只读分析',
      description: '复用 C 盘清理扫描能力查看各磁盘容量与常见可清理缓存汇总（纯只读，绝不自动删除）',
      pluginId: 'disk-cleaner',
      riskClass: 'read',
      trustBoundary: 'trusted_meta',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      execute: async () => {
        if (!deps.scanDiskSpace) {
          return { available: false, drives: [], cleanableSummary: [], message: '磁盘清理服务未初始化' }
        }
        return await deps.scanDiskSpace()
      }
    },

    {
      name: 'collect_recent_sources',
      title: '按时间窗汇总本地记录',
      description: '按指定天数聚合便签、Markdown 文档、剪贴板历史与个人知识库近期条目，自动跳过加密便签和私密知识库条目',
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'untrusted_data',
      inputSchema: {
        type: 'object',
        properties: {
          days: { type: 'integer', minimum: 1, maximum: 90 },
          sources: {
            type: 'array',
            items: { type: 'string', enum: ['notepad', 'markdown', 'clipboard', 'kb'] },
            minItems: 1
          },
          maxItemsPerSource: { type: 'integer', minimum: 1, maximum: 50 },
          maxTotalChars: { type: 'integer', minimum: 1000, maximum: 40000 }
        },
        additionalProperties: false
      },
      execute: async (args) => {
        const days = typeof args.days === 'number' ? args.days : 7
        const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000
        const selected = new Set<string>(
          Array.isArray(args.sources) && args.sources.length > 0
            ? args.sources.map(String)
            : ['notepad', 'markdown', 'clipboard', 'kb']
        )
        const maxPerSource = typeof args.maxItemsPerSource === 'number' ? args.maxItemsPerSource : 20
        const maxTotalChars = typeof args.maxTotalChars === 'number' ? args.maxTotalChars : 18_000

        let usedChars = 0
        let skippedEncryptedNotes = 0
        let skippedPrivateKb = 0
        const collected: {
          notepad: Array<{ path: string; updatedAt: number; excerpt: string }>
          markdown: Array<{ path: string; updatedAt: number; excerpt: string }>
          clipboard: Array<{ timestamp: number; text: string }>
          kb: Array<{ path: string; title: string; updatedAt: number; excerpt: string }>
        } = { notepad: [], markdown: [], clipboard: [], kb: [] }

        const takeExcerpt = (raw: string, itemLimit = 1200): string | null => {
          if (usedChars >= maxTotalChars) return null
          const slice = raw.slice(0, Math.min(itemLimit, maxTotalChars - usedChars))
          usedChars += slice.length
          return slice
        }

        if (selected.has('notepad') && deps.recentSources?.listNotes) {
          const notes = (await deps.recentSources.listNotes(sinceMs).catch(() => []))
            .sort((a, b) => b.updatedAt - a.updatedAt)
          for (const n of notes) {
            if (collected.notepad.length >= maxPerSource) break
            if (n.content.trim().startsWith(ENCRYPTED_NOTE_HEADER)) {
              skippedEncryptedNotes += 1
              continue
            }
            const excerpt = takeExcerpt(n.content)
            if (!excerpt) break
            collected.notepad.push({ path: n.path, updatedAt: n.updatedAt, excerpt })
          }
        }

        if (selected.has('markdown') && deps.recentSources?.listMarkdown) {
          const docs = (await deps.recentSources.listMarkdown(sinceMs).catch(() => []))
            .sort((a, b) => b.updatedAt - a.updatedAt)
          for (const d of docs) {
            if (collected.markdown.length >= maxPerSource) break
            const excerpt = takeExcerpt(d.content)
            if (!excerpt) break
            collected.markdown.push({ path: d.path, updatedAt: d.updatedAt, excerpt })
          }
        }

        if (selected.has('clipboard') && deps.recentSources?.listClipboard) {
          const clips = (await deps.recentSources.listClipboard(sinceMs).catch(() => []))
            .sort((a, b) => b.timestamp - a.timestamp)
          for (const c of clips) {
            if (collected.clipboard.length >= maxPerSource) break
            const excerpt = takeExcerpt(c.text, 600)
            if (!excerpt) break
            collected.clipboard.push({ timestamp: c.timestamp, text: excerpt })
          }
        }

        if (selected.has('kb') && deps.recentSources?.listKbEntries) {
          const entries = (await deps.recentSources.listKbEntries(sinceMs).catch(() => []))
            .sort((a, b) => b.updatedAt - a.updatedAt)
          for (const k of entries) {
            if (collected.kb.length >= maxPerSource) break
            if (k.privacy === 'private') {
              skippedPrivateKb += 1
              continue
            }
            const excerpt = takeExcerpt(k.snippet)
            if (!excerpt) break
            collected.kb.push({ path: k.path, title: k.title, updatedAt: k.updatedAt, excerpt })
          }
        }

        return {
          days,
          sinceIso: new Date(sinceMs).toISOString(),
          skippedEncryptedNotes,
          skippedPrivateKb,
          usedChars,
          ...collected
        }
      }
    },

    {
      name: 'open_result_in_plugin',
      title: '在豆角插件或文件夹中打开结果',
      description: '调用宿主 PluginIntent 打开 Markdown 编辑器、知识库条目或定位资源管理器文件',
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'trusted_meta',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['markdown', 'kb', 'folder'] },
          path: { type: 'string', minLength: 1, maxLength: 500 }
        },
        required: ['kind', 'path'],
        additionalProperties: false
      },
      execute: async (args) => {
        if (!deps.openPluginTarget) {
          return { opened: false }
        }
        return await deps.openPluginTarget({
          kind: args.kind === 'kb' ? 'kb' : args.kind === 'folder' ? 'folder' : 'markdown',
          path: String(args.path)
        })
      }
    }
  ]
}
