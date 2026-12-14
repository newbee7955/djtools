import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getSDK } from '@doujiao/plugin-sdk'
import type { MediaProbeInfo, TranscriptSegment, FrameExtractResult } from '@doujiao/plugin-sdk'
import {
  extractBiliId,
  resolveBiliShortLink,
  getVideoDetail,
  getPlayStream,
  parseSeasonInput,
  getUgcSeason,
  BILI_QUALITY_OPTIONS
} from '@doujiao/video-parsers/bilibili'
import { parseDouyinInput, parseDouyin } from '@doujiao/video-parsers/douyin'
import {
  formatClock,
  buildMessages,
  buildUserPromptText,
  buildFollowUpMessages,
  estimateFollowUpTokens,
  formatFollowUpMarkdown,
  compactTranscript,
  estimatePromptTokens,
  DEFAULT_SYSTEM_PROMPT,
  type FollowUpTurn
} from './lib/prompt'
import ThinkingPanel from './components/ThinkingPanel'
import SheetLightbox from './components/SheetLightbox'
import { buildSheets, computeSheetLayout, defaultPerSheet, sampleEvenly } from './lib/sheets'
import { Marked } from 'marked'
import DOMPurify from 'dompurify'
import {
  episodesFromBiliSeason,
  episodesFromBiliVideo,
  episodesFromDouyin,
  resolveBiliTargets,
  selectEpisodes,
  type EpisodeRef
} from './lib/episodes'

type Source = 'local' | 'bilibili' | 'douyin'
type ItemStatus = 'pending' | 'downloading' | 'ready' | 'processing' | 'awaiting' | 'done' | 'failed'

interface WorkItem {
  key: string
  title: string
  source: Source
  bvid?: string
  cid?: number
  awemeId?: string
  sourceUrl?: string
  videoPath?: string
  downloadUrl?: string
  audioUrl?: string
  videoAltUrl?: string
  audioAltUrl?: string
  duration?: number
  status: ItemStatus
  detail: string
  progress: number
  error?: string
  reportPath?: string
  transcriptPath?: string
  selectedCount?: number
  candidateCount?: number
}

interface PendingAnalysis {
  key: string
  title: string
  workDirLabel: string
  transcriptRelPath: string
  transcriptMeta: string
  transcriptPreview: string
  framesRelPath: string
  candidateCount: number
  selectedFrames: { file: string; label: string }[]
  sheetRelPaths: string[]
  sheetPreviews: string[]
}

interface AnalysisSession {
  key: string
  relDir: string
  title: string
  systemPrompt: string
  userPromptText: string
  sheets: string[]
  report: string
  reportReasoning: string
  reportDurationMs?: number
  reportReasoningMs?: number
  reportStopped?: boolean
  turns: FollowUpTurn[]
  qaPath?: string
  updatedAt: number
}

interface ActiveAiStream {
  requestId: string
  itemKey: string
  target: 'report' | 'followup'
  turnId?: string
  phase: 'waiting' | 'thinking' | 'answering'
  startedAt: number
  firstReasoningAt?: number
  firstContentAt?: number
  reasoningChars: number
  contentChars: number
  stopping: boolean
}

const MAX_CACHED_SHEETS_SESSIONS = 5

function renderMarkdownHtml(markdown: string): string {
  if (!markdown) return ''
  try {
    const marked = new Marked({ breaks: true })
    const raw = marked.parse(markdown) as string
    return DOMPurify.sanitize(raw)
  } catch {
    return ''
  }
}

const QUALITY_FOR_ANALYSIS = 32 // 480P，抽帧 960px 足够，体积约为高清 1/3

type FrameBudget = 8 | 24 | 96 | 500

function loadFrameBudget(): FrameBudget {
  try {
    const saved = Number(localStorage.getItem('va-frame-budget'))
    if (saved === 8 || saved === 24 || saved === 96 || saved === 500) return saved
  } catch {}
  return 24
}

function safeName(input: string): string {
  // % 会被 ffmpeg 当作 image2 序列占位符解析（标题里的「100%」曾导致抽帧直接失败）
  return (input || 'video').replace(/[\\/:*?"<>|%]/g, '_').replace(/[. ]+$/, '').slice(0, 60) || 'video'
}

function stamp(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
}

type TranscribeModelId = 'tiny-q5_1' | 'base-q5_1' | 'large-v3-turbo-q5_0'

function loadTranscribeModel(): TranscribeModelId {
  try {
    const saved = localStorage.getItem('va-transcribe-model')
    if (saved === 'tiny-q5_1' || saved === 'base-q5_1' || saved === 'large-v3-turbo-q5_0') return saved
  } catch {}
  return 'base-q5_1'
}

/** 受控并发映射，保持原顺序返回 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++
      results[idx] = await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
  return results
}

export default function App(): JSX.Element {
  const sdk = useMemo(() => getSDK(), [])
  const [items, setItems] = useState<WorkItem[]>([])
  const [activeKey, setActiveKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [link, setLink] = useState('')
  const [episodes, setEpisodes] = useState<EpisodeRef[]>([])
  const [linkTitle, setLinkTitle] = useState('')
  const [quality, setQuality] = useState(QUALITY_FOR_ANALYSIS)
  const [modelId, setModelId] = useState<TranscribeModelId>(() => loadTranscribeModel())
  type TranscribeLang = 'auto' | 'zh' | 'en' | 'ja' | 'ko'
  const [transcribeLanguage, setTranscribeLanguage] = useState<TranscribeLang>(() => {
    try {
      const saved = localStorage.getItem('va-transcribe-lang')
      if (saved === 'auto' || saved === 'zh' || saved === 'en' || saved === 'ja' || saved === 'ko') return saved
    } catch {}
    // 默认中文：auto 只看开头几十秒，前奏音乐/中英混说极易误判为英语，导致整篇按英文转写
    return 'zh'
  })
  type TranscribeEngine = 'auto' | 'builtin'
  const [transcribeEngine, setTranscribeEngine] = useState<TranscribeEngine>(() => {
    try {
      return localStorage.getItem('va-transcribe-engine') === 'builtin' ? 'builtin' : 'auto'
    } catch {}
    return 'auto'
  })
  type ScoringMode = 'full' | 'fast'
  const [scoringMode, setScoringMode] = useState<ScoringMode>(() => {
    try {
      return localStorage.getItem('va-scoring-mode') === 'fast' ? 'fast' : 'full'
    } catch {}
    return 'full'
  })
  const [frameBudget, setFrameBudget] = useState<FrameBudget>(() => loadFrameBudget())
  const [engine, setEngine] = useState<{ binaryInstalled: boolean; models: any[]; busy: boolean; blocked?: boolean; binaryDir?: string; baseDir?: string; avThirdParty?: string; missingRuntime?: string[] } | null>(null)
  const [transcribeReady, setTranscribeReady] = useState(false)
  const [sessions, setSessions] = useState<Record<string, AnalysisSession>>({})
  const sessionsRef = useRef<Record<string, AnalysisSession>>({})
  const [pending, setPending] = useState<PendingAnalysis | null>(null)
  const [previewSheetIndex, setPreviewSheetIndex] = useState<number | null>(null)
  const [systemDraft, setSystemDraft] = useState('')
  const [userDraft, setUserDraft] = useState('')
  const analysisGateRef = useRef<{ resolve: (approved: boolean) => void } | null>(null)
  const approvedPromptsRef = useRef<{ system: string; user: string } | null>(null)
  const [activeStream, setActiveStream] = useState<ActiveAiStream | null>(null)
  const activeStreamRef = useRef<ActiveAiStream | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [followUpDrafts, setFollowUpDrafts] = useState<Record<string, string>>({})
  const [followUpWithSheets, setFollowUpWithSheets] = useState(false)
  const [copiedTurnId, setCopiedTurnId] = useState('')
  const [aiGuide, setAiGuide] = useState(false)
  const [visionState, setVisionState] = useState<{ ocr: boolean; embedding: boolean } | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [autoApproveRest, setAutoApproveRest] = useState(false)
  const autoApproveRestRef = useRef(false)
  const parsedDouyinRef = useRef<{ link: string; result: Awaited<ReturnType<typeof parseDouyin>> } | null>(null)
  const itemSeqRef = useRef(0)
  const itemsRef = useRef<WorkItem[]>([])
  const activeItemKeyRef = useRef('')
  const stageRef = useRef('处理中')
  const canceledRequestsRef = useRef<Set<string>>(new Set())
  const batchStoppedRef = useRef(false)

  useEffect(() => {
    itemsRef.current = items
  }, [items])

  useEffect(() => {
    setPreviewSheetIndex(null)
  }, [pending])

  useEffect(() => {
    if (!activeStream) return
    setNowMs(Date.now())
    const timer = window.setInterval(() => setNowMs(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [activeStream?.requestId])

  const setActiveStreamState = useCallback(
    (next: ActiveAiStream | null | ((prev: ActiveAiStream | null) => ActiveAiStream | null)) => {
      const resolved = typeof next === 'function' ? next(activeStreamRef.current) : next
      activeStreamRef.current = resolved
      setActiveStream(resolved)
    },
    []
  )

  const updateSession = useCallback(
    (key: string, updater: (prev: AnalysisSession | undefined) => AnalysisSession | undefined) => {
      const current = sessionsRef.current
      const updated = updater(current[key])
      const next: Record<string, AnalysisSession> = { ...current }
      if (updated === undefined) {
        delete next[key]
      } else {
        next[key] = updated
        // 仅保留最近 5 个已分析视频的拼图缓存，防止批量分析时内存持续增长
        if (updated.sheets.length > 0) {
          const withSheets = Object.values(next)
            .filter((entry) => entry.sheets.length > 0)
            .sort((a, b) => b.updatedAt - a.updatedAt)
          for (const stale of withSheets.slice(MAX_CACHED_SHEETS_SESSIONS)) {
            if (stale.key !== key) {
              next[stale.key] = { ...stale, sheets: [] }
            }
          }
        }
      }
      sessionsRef.current = next
      setSessions(next)
    },
    []
  )

  // 订阅宿主的媒体进度（下载/取帧/转写/模型下载），否则长任务看起来像卡死
  useEffect(() => {
    const unsubscribe = sdk.media?.onProgress?.((progress: any) => {
      const key = activeItemKeyRef.current
      if (!key) return
      const percent = typeof progress?.percent === 'number' ? Math.max(0, Math.min(100, progress.percent)) : 0
      const extra = progress?.timemark ? ` · ${progress.timemark}` : progress?.speed ? ` · ${progress.speed}` : ''
      const detail = `${stageRef.current} ${percent}%${extra}`.trim()
      setItems((prev) => prev.map((it) => (it.key === key ? { ...it, progress: percent, detail } : it)))
    })
    return () => unsubscribe?.()
  }, [sdk])

  const active = items.find((item) => item.key === activeKey) ?? items[0]
  const activeSession = active ? sessions[active.key] : undefined
  const isAnyStreaming = activeStream !== null
  const isInitialStreaming = Boolean(
    activeStream && activeStream.target === 'report' && activeStream.itemKey === active?.key
  )
  const isFollowUpStreaming = Boolean(
    activeStream && activeStream.target === 'followup' && activeStream.itemKey === active?.key
  )
  const activeReportText = activeSession?.report ?? ''

  const [reportMode, setReportMode] = useState<'preview' | 'raw'>('preview')
  const reportPreviewRef = useRef<HTMLDivElement | null>(null)
  const sanitizedReportHtml = useMemo(() => {
    // 流式阶段只渲染纯文本原文，避免每个 token 都触发全文 marked + DOMPurify 解析
    if (!activeReportText || isInitialStreaming || reportMode !== 'preview') return ''
    return renderMarkdownHtml(activeReportText)
  }, [activeReportText, isInitialStreaming, reportMode])

  // 报告流式结束且处于预览模式时，把 mermaid 代码块渲染为 SVG 图（失败保留源码）
  useEffect(() => {
    if (isInitialStreaming || reportMode !== 'preview' || !activeReportText) return
    let cancelled = false
    void (async () => {
      const root = reportPreviewRef.current
      if (!root) return
      const blocks = Array.from(root.querySelectorAll<HTMLElement>('pre')).filter((pre) =>
        pre.querySelector('code.language-mermaid')
      )
      if (blocks.length === 0) return
      const { default: mermaid } = await import('mermaid')
      if (cancelled) return
      mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict' })
      for (const [index, pre] of blocks.entries()) {
        const code = pre.querySelector('code')?.textContent ?? ''
        try {
          const { svg } = await mermaid.render(`va-mermaid-${Date.now()}-${index}`, code)
          if (cancelled) return
          const wrap = document.createElement('div')
          wrap.className = 'va-mermaid-wrap my-3 flex justify-center overflow-x-auto'
          wrap.innerHTML = svg
          pre.replaceWith(wrap)
        } catch {}
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeReportText, isInitialStreaming, reportMode, active?.key])

  const patch = useCallback((key: string, update: Partial<WorkItem>) => {
    setItems((prev) => prev.map((item) => (item.key === key ? { ...item, ...update } : item)))
  }, [])

  const refreshTranscribe = useCallback(async () => {
    try {
      const status = await sdk.ai?.transcribeStatus?.()
      if (status) {
        setEngine(status)
        setTranscribeReady(Boolean(status.binaryInstalled) && status.models.some((m: any) => m.modelId === modelId && m.installed))
      }
    } catch {}
  }, [sdk, modelId])

  useEffect(() => {
    void refreshTranscribe()
  }, [refreshTranscribe])

  const refreshVision = useCallback(async () => {
    try {
      const status = await sdk.vision?.modelsStatus()
      if (status) {
        setVisionState({ ocr: status.ocrLanguages.length > 0, embedding: status.embedding.installed })
      }
    } catch {
      setVisionState({ ocr: false, embedding: false })
    }
  }, [sdk])

  useEffect(() => {
    void refreshVision()
  }, [refreshVision])

  // 触发宿主共享池下载（宿主在经协议取文件时会先弹窗确认并把模型落盘到共享池），随即取消响应体避免大文件进内存
  const downloadVisionModels = useCallback(async () => {
    setError('')
    try {
      const status = await sdk.vision?.modelsStatus()
      const base = status?.assetsUrl ?? `doujiao-plugin://video-analyzer/album-assets/`
      if (!status?.ocrLanguages.length) {
        const res = await fetch(`${base}chi_sim.traineddata.gz`)
        await res.body?.cancel().catch(() => {})
      }
      if (!status?.embedding.installed) {
        const res = await fetch(`${base}visual.litertlm`)
        await res.body?.cancel().catch(() => {})
      }
      await refreshVision()
      setNotice('本地视觉模型已就绪，帧打分将使用 OCR 与向量去重')
    } catch (err) {
      setError((err as Error).message || '视觉模型下载失败')
      await refreshVision()
    }
  }, [sdk, refreshVision])

  const addLocalFiles = useCallback(
    (files: FileList | File[]) => {
      const next: WorkItem[] = []
      for (const file of Array.from(files)) {
        const path = sdk.getPathForFile?.(file)
        if (!path) continue
        next.push({
          key: `local-${++itemSeqRef.current}-${Date.now()}`,
          title: file.name,
          source: 'local',
          videoPath: path,
          status: 'ready',
          detail: '已选择本地文件',
          progress: 0
        })
      }
      if (next.length === 0) {
        setError('未能解析拖入文件的本地路径，请改用在线链接')
        return
      }
      setItems((prev) => [...prev, ...next])
      setActiveKey(next[0].key)
      setNotice(`已加入 ${next.length} 个本地视频`)
    },
    [sdk]
  )

  const parseLink = async (): Promise<void> => {
    const text = link.trim()
    if (!text) return
    setBusy(true)
    setError('')
    setNotice('')
    setEpisodes([])
    setLinkTitle('')
    parsedDouyinRef.current = null
    try {
      const season = parseSeasonInput(text)
      if (season) {
        const info = await getUgcSeason(season.mid, season.seasonId)
        const list = episodesFromBiliSeason(info)
        setLinkTitle(info.title)
        setEpisodes(list)
        setNotice(`已解析 B站合集「${info.title}」，共 ${list.length} 集`)
        return
      }
      const bili = extractBiliId(text)
      if (bili) {
        let bvid = bili.bvid
        if (!bvid && bili.shortUrl) bvid = (await resolveBiliShortLink(bili.shortUrl)) ?? undefined
        if (!bvid) throw new Error('无法识别 BV 号')
        const info = await getVideoDetail(bvid)
        if (info.ugcSeason) {
          const seasonInfo = await getUgcSeason(info.ugcSeason.mid, info.ugcSeason.id)
          const list = episodesFromBiliSeason(seasonInfo)
          setLinkTitle(seasonInfo.title)
          setEpisodes(list)
          setNotice(`该视频属于合集「${seasonInfo.title}」，共 ${list.length} 集`)
          return
        }
        const list = episodesFromBiliVideo(info)
        setLinkTitle(info.title)
        setEpisodes(list)
        setNotice(
          list.length > 1 ? `已解析「${info.title}」，共 ${list.length} 个分 P` : `已解析「${info.title}」`
        )
        return
      }
      const parsed = await parseDouyinInput(text, sdk)
      if (parsed.type === 'unknown' || parsed.type === 'user') {
        throw new Error('暂不支持该链接类型，请粘贴抖音作品、合集或专题链接')
      }
      if (parsed.type !== 'video') {
        const logged = await sdk.auth.getStatus('douyin.com')
        if (!logged.loggedIn) {
          setNotice('抖音合集需要登录状态，请先在插件内完成登录')
          await sdk.auth.requestLogin('douyin.com')
        }
      }
      const result = await parseDouyin(text, sdk)
      if (result.items.length === 0) throw new Error('未解析到可下载的视频')
      parsedDouyinRef.current = { link: text, result }
      const list = episodesFromDouyin(result)
      setLinkTitle(result.title)
      setEpisodes(list)
      setNotice(`已解析抖音内容，共 ${list.length} 个作品`)
    } catch (err) {
      setError((err as Error).message || '解析失败')
    } finally {
      setBusy(false)
    }
  }

  const enqueueParsed = async (): Promise<void> => {
    const picked = selectEpisodes(episodes)
    if (picked.length === 0) return
    setBusy(true)
    setError('')
    try {
      const next: WorkItem[] = []
      const failures: string[] = []
      const trimmedLink = link.trim()
      let douyinItems: Awaited<ReturnType<typeof parseDouyin>> | null =
        parsedDouyinRef.current?.link === trimmedLink ? parsedDouyinRef.current.result : null

      for (const episode of picked) {
        try {
          if (episode.source === 'douyin') {
            if (!douyinItems) douyinItems = await parseDouyin(trimmedLink, sdk)
            const item = douyinItems.items.find((entry) => entry.awemeId === episode.awemeId)
            if (!item) throw new Error('抖音作品已失效或不可见')
            const url = item.selectedQualityUrl || item.videoUrl
            if (!url) throw new Error('未取到播放地址')
            next.push({
              key: `dy-${item.awemeId}-${++itemSeqRef.current}`,
              title: item.title || item.desc || item.awemeId,
              source: 'douyin',
              awemeId: item.awemeId,
              sourceUrl: trimmedLink,
              downloadUrl: url,
              duration: item.duration,
              status: 'pending',
              detail: '等待下载',
              progress: 0
            })
            continue
          }

          if (!episode.bvid) throw new Error('缺少 BV 号')
          const detailPages = episode.cid ? [] : (await getVideoDetail(episode.bvid)).pages
          const targets = resolveBiliTargets(episode, detailPages)
          for (const target of targets) {
            const stream = await getPlayStream(episode.bvid, target.cid, quality, true)
            if (!stream?.videoUrl) throw new Error('未取到播放地址')
            next.push({
              key: `bili-${episode.bvid}-${target.cid}-${++itemSeqRef.current}`,
              title: target.title,
              source: 'bilibili',
              bvid: episode.bvid,
              cid: target.cid,
              downloadUrl: stream.videoUrl,
              audioUrl: stream.audioUrl,
              videoAltUrl: stream.videoBackupUrl,
              audioAltUrl: stream.audioBackupUrl,
              duration: target.duration,
              status: 'pending',
              detail: '等待下载',
              progress: 0
            })
          }
        } catch (err) {
          failures.push(`${episode.title}：${(err as Error).message || '取流失败'}`)
        }
      }

      if (next.length === 0) {
        const reason = failures.slice(0, 3).join('；')
        throw new Error(
          reason
            ? `未能获取可下载的流地址（${reason}）`
            : '未能获取可下载的流地址，请确认视频可公开播放后重试'
        )
      }
      setItems((prev) => [...prev, ...next])
      setActiveKey(next[0].key)
      setEpisodes([])
      setNotice(
        failures.length > 0
          ? `已加入 ${next.length} 个待处理视频，${failures.length} 集取流失败`
          : `已加入 ${next.length} 个待处理视频，开始分析`
      )
      if (failures.length > 0) setError(failures.slice(0, 3).join('；'))
      // 加入队列后立即开始处理，不再要求用户手动再点一次「开始分析全部」
      await processItems(next)
    } catch (err) {
      setError((err as Error).message || '加入队列失败')
      setBusy(false)
    }
  }

  const ensureDownloaded = async (
    item: WorkItem,
    override?: { url: string; audioUrl?: string }
  ): Promise<string> => {
    if (!override && item.videoPath) return item.videoPath
    const firstUrl = override?.url ?? item.downloadUrl
    if (!firstUrl) throw new Error('缺少下载地址')

    // B站 CDN 要求带 Referer（与下载器插件完全一致的头），缺 Referer 会直接 403
    const headers =
      item.source === 'bilibili'
        ? {
            Referer: 'https://www.bilibili.com/',
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
          }
        : undefined

    const attempt = async (url: string, audioUrl?: string): Promise<string> => {
      patch(item.key, { status: 'downloading', detail: '正在加入下载队列', progress: 0 })
      // 先订阅进度再入队，避免完成事件在订阅之前发出而错过；同时定时轮询 claim 兜底
      let taskId = ''
      let settled = false
      let unsubscribe: () => void = () => {}
      let pollTimer = 0
      let timeoutTimer = 0
      const path = await new Promise<string>((resolve, reject) => {
        const finish = (complete: () => void) => {
          if (settled) return
          settled = true
          window.clearInterval(pollTimer)
          window.clearTimeout(timeoutTimer)
          unsubscribe()
          complete()
        }
        unsubscribe = sdk.download.onProgress(async (info) => {
          if (!taskId || info.taskId !== taskId) return
          const sizeHint =
            info.totalBytes > 0
              ? `（${Math.round((info.downloadedBytes / 1048576) * 10) / 10}/${Math.round((info.totalBytes / 1048576) * 10) / 10} MB）`
              : ''
          patch(item.key, { progress: info.progress, detail: `下载中 ${info.progress}%${sizeHint}` })
          if (info.status === 'completed') {
            try {
              const claimed = await sdk.download.claim?.(taskId)
              if (claimed?.savePath) finish(() => resolve(claimed.savePath))
              else finish(() => reject(new Error('下载完成但无法认领文件')))
            } catch (err) {
              finish(() => reject(err))
            }
          } else if (info.status === 'failed') {
            finish(() => reject(new Error(info.error || '下载失败')))
          }
        })
        pollTimer = window.setInterval(async () => {
          if (!taskId || settled) return
          try {
            const claimed = await sdk.download.claim?.(taskId)
            if (claimed?.savePath) finish(() => resolve(claimed.savePath))
          } catch {
            // 未完成时 claim 会抛错，忽略继续等
          }
        }, 3000)
        timeoutTimer = window.setTimeout(
          () => finish(() => reject(new Error('下载超时（30 分钟未完成），请检查网络后重试'))),
          30 * 60 * 1000
        )
        void (async () => {
          try {
            const enqueued = await sdk.download.enqueue({
              url,
              audioUrl,
              filename: `${safeName(item.title)}.mp4`,
              headers
            })
            taskId = enqueued.taskId
            patch(item.key, { detail: '正在下载 0%' })
          } catch (err) {
            finish(() => reject(err))
          }
        })()
      })
      // 下载完整性校验：时长远小于元数据时长多半是流被截断，抛错触发外层重新取流重试
      if (item.source === 'bilibili' && item.duration && item.duration > 60) {
        const probed = await sdk.media?.probe?.(path).catch(() => undefined)
        const actual = probed?.duration ?? 0
        if (actual > 0 && actual < item.duration * 0.6) {
          throw new Error(
            `下载文件不完整（期望约 ${Math.round(item.duration)} 秒，实际 ${Math.round(actual)} 秒）`
          )
        }
      }
      return path
    }

    try {
      const path = await attempt(firstUrl, override?.audioUrl ?? item.audioUrl)
      patch(item.key, { videoPath: path })
      return path
    } catch (err) {
      if (override) throw err
      const message = (err as Error).message
      if (!/403|HTTP 状态异常|不完整|下载失败|超时/.test(message)) throw err
      // 先换入队时保留的备用线路（不同 CDN 节点），仍失败再重新取流
      if (item.videoAltUrl) {
        patch(item.key, { detail: '下载失败，换备用线路重试', progress: 0 })
        try {
          const path = await attempt(item.videoAltUrl, item.audioAltUrl)
          patch(item.key, { videoPath: path })
          return path
        } catch {
          // 继续走重新取流
        }
      }
      // 签名地址过期/被拒时重新取一次新鲜流地址再试一次（B站 & 抖音均支持）
      if (item.source === 'bilibili') {
        const bvid = item.bvid ?? item.key.match(/^bili-(BV[0-9A-Za-z]{10})-(\d+)/)?.[1]
        const cid = item.cid ?? Number(item.key.match(/^bili-(BV[0-9A-Za-z]{10})-(\d+)/)?.[2])
        if (!bvid || !Number.isFinite(cid)) throw err
        patch(item.key, { detail: '地址已过期，正在重新获取', progress: 0 })
        const stream = await getPlayStream(bvid, cid, quality, true)
        if (!stream?.videoUrl) throw err
        const path = await attempt(stream.videoUrl, stream.audioUrl)
        patch(item.key, { videoPath: path })
        return path
      }
      if (item.source === 'douyin' && item.sourceUrl && item.awemeId) {
        patch(item.key, { detail: '抖音地址已过期，正在重新获取', progress: 0 })
        const refreshed = await parseDouyin(item.sourceUrl, sdk)
        const target = refreshed.items.find((entry) => entry.awemeId === item.awemeId)
        const freshUrl = target?.selectedQualityUrl || target?.videoUrl
        if (!freshUrl) throw err
        const path = await attempt(freshUrl)
        patch(item.key, { videoPath: path })
        return path
      }
      throw err
    }
  }

  const scoreFrames = async (
    key: string,
    dataUrls: { file: string; dataUrl: string; timestamp: number; sceneScore?: number }[],
    assetsUrl: string,
    budget: number,
    mode: 'full' | 'fast'
  ): Promise<{ selected: string[]; scores: any[] }> => {
    return await new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./lib/scoring.worker.ts', import.meta.url), { type: 'module' })
      const timer = window.setTimeout(() => {
        worker.terminate()
        reject(new Error('帧打分超时'))
      }, 40 * 60 * 1000)
      worker.onmessage = (event: MessageEvent<any>) => {
        const data = event.data
        if (data?.type === 'progress') {
          const eta = typeof data.etaSeconds === 'number' && data.etaSeconds > 0
            ? ` · 剩余约 ${Math.floor(data.etaSeconds / 60)}:${String(data.etaSeconds % 60).padStart(2, '0')}`
            : ''
          const skipped = data.skipped ? ` · 跳过重复 ${data.skipped}` : ''
          patch(key, { detail: `打分中 ${data.done}/${data.total}${eta}${skipped}` })
          return
        }
        if (data?.type === 'error') {
          window.clearTimeout(timer)
          worker.terminate()
          reject(new Error(data.message || '帧打分失败'))
          return
        }
        if (data?.type === 'done') {
          window.clearTimeout(timer)
          worker.terminate()
          resolve({
            selected: data.selected.map((item: any) => item.file),
            scores: data.scores
          })
        }
      }
      worker.onerror = (event) => {
        window.clearTimeout(timer)
        worker.terminate()
        reject(new Error(event.message || '帧打分失败'))
      }
      worker.postMessage({
        frames: dataUrls.map((frame, index) => ({
          file: frame.file,
          timestamp: frame.timestamp,
          dataUrl: frame.dataUrl,
          scene: typeof frame.sceneScore === 'number' ? frame.sceneScore : index === 0 ? 1 : 0.5
        })),
        budget,
        assetsUrl,
        lambda: 0.7,
        mode
      })
    })
  }

  const runChatAttempt = async (
    requestId: string,
    itemKey: string,
    target: 'report' | 'followup',
    turnId: string | undefined,
    sendFn: (resetBuffers: () => void) => Promise<void>,
    onUpdate: (
      content: string,
      reasoning: string,
      meta: {
        phase: ActiveAiStream['phase']
        startedAt: number
        firstReasoningAt?: number
        firstContentAt?: number
      }
    ) => void
  ): Promise<{
    content: string
    reasoning: string
    canceled: boolean
    legacyDetached: boolean
    durationMs: number
    reasoningMs?: number
  }> => {
    let contentAcc = ''
    let reasoningAcc = ''
    const startedAt = Date.now()
    let firstReasoningAt: number | undefined
    let firstContentAt: number | undefined
    let phase: ActiveAiStream['phase'] = 'waiting'
    let flushTimer = 0

    const flush = () => {
      flushTimer = 0
      onUpdate(contentAcc, reasoningAcc, { phase, startedAt, firstReasoningAt, firstContentAt })
    }
    const scheduleFlush = () => {
      if (!flushTimer) {
        flushTimer = window.setTimeout(flush, 70)
      }
    }
    const syncStreamMeta = () => {
      setActiveStreamState((prev) => {
        if (!prev || prev.requestId !== requestId) return prev
        return {
          ...prev,
          phase,
          firstReasoningAt,
          firstContentAt,
          reasoningChars: reasoningAcc.length,
          contentChars: contentAcc.length
        }
      })
    }

    setActiveStreamState({
      requestId,
      itemKey,
      target,
      turnId,
      phase: 'waiting',
      startedAt,
      reasoningChars: 0,
      contentChars: 0,
      stopping: false
    })

    const unsubscribe = sdk.ai?.onAiProgress?.((event) => {
      if (event.requestId !== requestId) return
      if (canceledRequestsRef.current.has(requestId)) return
      if (event.kind === 'reasoning' && event.delta) {
        if (!firstReasoningAt) firstReasoningAt = Date.now()
        if (phase === 'waiting') phase = 'thinking'
        reasoningAcc += event.delta
        syncStreamMeta()
        scheduleFlush()
      } else if (event.kind === 'delta' && event.delta) {
        if (!firstContentAt) firstContentAt = Date.now()
        phase = 'answering'
        contentAcc += event.delta
        syncStreamMeta()
        scheduleFlush()
      }
    })

    const resetBuffers = () => {
      contentAcc = ''
      reasoningAcc = ''
      firstReasoningAt = undefined
      firstContentAt = undefined
      phase = 'waiting'
      if (flushTimer) {
        window.clearTimeout(flushTimer)
        flushTimer = 0
      }
      syncStreamMeta()
      flush()
    }

    let canceled = false
    let legacyDetached = false
    try {
      await sendFn(resetBuffers)
      if (canceledRequestsRef.current.has(requestId)) {
        canceled = true
        legacyDetached = typeof sdk.ai?.cancelChat !== 'function'
      }
    } catch (err) {
      if (canceledRequestsRef.current.has(requestId) || /请求已取消/.test((err as Error).message)) {
        canceled = true
        legacyDetached = typeof sdk.ai?.cancelChat !== 'function' && canceledRequestsRef.current.has(requestId)
      } else {
        throw err
      }
    } finally {
      if (flushTimer) window.clearTimeout(flushTimer)
      unsubscribe?.()
      if (!legacyDetached) {
        flush()
      }
      if (activeStreamRef.current?.requestId === requestId) {
        setActiveStreamState(null)
      }
      canceledRequestsRef.current.delete(requestId)
    }

    const endMs = Date.now()
    return {
      content: contentAcc,
      reasoning: reasoningAcc,
      canceled,
      legacyDetached,
      durationMs: endMs - startedAt,
      reasoningMs: firstReasoningAt ? (firstContentAt ?? endMs) - firstReasoningAt : undefined
    }
  }

  const stopGeneration = async (): Promise<void> => {
    const stream = activeStreamRef.current
    if (!stream) return
    canceledRequestsRef.current.add(stream.requestId)
    if (stream.target === 'report') {
      batchStoppedRef.current = true
    }
    setActiveStreamState({ ...stream, stopping: true })
    if (typeof sdk.ai?.cancelChat === 'function') {
      try {
        await sdk.ai.cancelChat(stream.requestId)
      } catch {
        // Ignore cancel IPC error; stream completion/rejection will still settle
      }
      return
    }
    // 兼容旧宿主（无 cancelChat IPC）：立即从前端脱钩，停止展示并保存已收到内容
    const session = sessionsRef.current[stream.itemKey]
    if (stream.target === 'report' && session) {
      const hasContent = session.report.trim().length > 0
      updateSession(stream.itemKey, (prev) =>
        prev ? { ...prev, reportStopped: true, updatedAt: Date.now() } : prev
      )
      if (hasContent) {
        await sdk.workspace?.writeFile?.(`${session.relDir}/report.md`, session.report).catch(() => {})
        patch(stream.itemKey, {
          status: 'done',
          detail: '已停止生成（已保留部分报告）',
          progress: 100,
          reportPath: `${session.relDir}/report.md`
        })
      } else {
        patch(stream.itemKey, { status: 'ready', detail: '已停止 AI 分析', progress: 0 })
      }
    } else if (stream.target === 'followup' && stream.turnId && session) {
      updateSession(stream.itemKey, (prev) => {
        if (!prev) return prev
        return {
          ...prev,
          turns: prev.turns.map((t) => (t.id === stream.turnId ? { ...t, stopped: true } : t)),
          updatedAt: Date.now()
        }
      })
    }
    setActiveStreamState(null)
    setNotice('已停止接收输出（更新主程序后可即时中断底层请求）')
  }

  const runItem = async (item: WorkItem): Promise<void> => {
    setActiveKey(item.key)
    activeItemKeyRef.current = item.key
    stageRef.current = '准备中'
    patch(item.key, { status: 'processing', detail: '准备中', progress: 0, error: undefined })
    try {
      let videoPath = await ensureDownloaded(item)
      const probe = (await sdk.media?.probe?.(videoPath)) as MediaProbeInfo | undefined
      const duration = probe?.duration ?? item.duration ?? 0

      const baseDir = await sdk.workspace!.getDirectory()
      const relDir = `runs/${safeName(item.title)}_${stamp()}`
      await sdk.workspace!.createDirectory(relDir)
      const outDir = `${baseDir.replace(/[\\/]+$/, '')}/${relDir}`

      let segments: TranscriptSegment[] = []
      let transcriptPath = ''
      let transcriptMeta = ''
      const subtitleStreams = probe?.subtitleStreams ?? []
      if (subtitleStreams.length > 0) {
        patch(item.key, { detail: '提取内嵌字幕' })
        try {
          const sub = await sdk.media?.extractSubtitle?.({ inputPath: videoPath, outDir, streamIndex: subtitleStreams[0].index })
          if (sub?.outputPath) {
            segments = await readSrtSegments(sdk, relDir, sub.outputPath)
            transcriptPath = sub.outputPath
            transcriptMeta = '内嵌字幕轨'
          }
        } catch {
          segments = []
        }
      }
      if (segments.length === 0) {
        stageRef.current = '本地语音转写'
        patch(item.key, { detail: '本地语音转写', progress: 0 })
        if (!transcribeReady) {
          let status = await sdk.ai?.transcribeStatus?.()
          if (status && !status.binaryInstalled) {
            patch(item.key, { detail: '安装转写组件' })
            try {
              await sdk.ai?.installTranscribe?.()
            } catch {
              // 原生组件装不上（网络/拦截）时继续走宿主内置回退转写，不中断分析
              patch(item.key, { detail: '内置回退转写' })
            }
            status = await sdk.ai?.transcribeStatus?.()
          }
          if (!status?.models.some((m: any) => m.modelId === modelId && m.installed)) {
            patch(item.key, { detail: '下载转写模型' })
            try {
              await sdk.ai?.downloadModel?.(modelId)
            } catch {
              // 模型下不了时同样由回退管线自行下载 ONNX 模型
              patch(item.key, { detail: '内置回退转写' })
            }
          }
          await refreshTranscribe()
        }
        const result = await sdk.ai!.transcribe!({
          inputPath: videoPath,
          outDir,
          modelId,
          language: transcribeLanguage,
          engine: transcribeEngine
        })
        segments = result.segments
        transcriptPath = result.transcriptPath
        transcriptMeta = `${result.language} · ${result.modelId} · ${result.segments.length} 段`
      }

      stageRef.current = '提取关键帧'
      patch(item.key, { detail: '提取关键帧', progress: 0 })
      const frameOptions = {
        outDir,
        mode: 'scene' as const,
        maxFrames: frameBudget,
        width: 960,
        sceneThreshold: 0.3
      }
      let frames: FrameExtractResult
      try {
        frames = await sdk.media!.extractFrames!({ ...frameOptions, inputPath: videoPath })
      } catch (framesErr) {
        // 源文件本身损坏（备用 CDN 节点数据不完整）时换备用线路重新下载再抽帧一次
        if (!item.videoAltUrl) throw framesErr
        patch(item.key, { detail: '关键帧提取失败，换备用线路重新下载' })
        videoPath = await ensureDownloaded(item, { url: item.videoAltUrl, audioUrl: item.audioAltUrl })
        frames = await sdk.media!.extractFrames!({ ...frameOptions, inputPath: videoPath })
      }

      patch(item.key, { detail: '读取候选帧' })
      const rawLoaded = await mapWithConcurrency(frames.frames, 8, async (frame) => {
        const read = await sdk.media?.readFrame?.(`${outDir}/${frame.file}`).catch(() => undefined)
        if (!read?.dataUrl) return null
        return {
          file: frame.file,
          dataUrl: read.dataUrl,
          timestamp: frame.timestamp,
          sceneScore: frame.sceneScore
        }
      })
      const loaded = rawLoaded.filter((entry): entry is NonNullable<typeof entry> => entry !== null)

      let scored: { selected: string[]; scores: any[] }
      if (loaded.length <= frameBudget) {
        // 候选帧数未超预算（含「不限制 500 帧」场景），直接全选跳过耗时的 OCR/向量打分
        scored = {
          selected: loaded.map((f) => f.file),
          scores: loaded.map((f) => ({ file: f.file, timestamp: f.timestamp, score: 1, selected: true }))
        }
      } else {
        stageRef.current = '智能帧打分'
        patch(item.key, { detail: '智能帧打分', progress: 0 })
        const models = await sdk.vision?.modelsStatus()
        scored = await scoreFrames(
          item.key,
          loaded,
          models?.assetsUrl ?? `doujiao-plugin://video-analyzer/album-assets/`,
          frameBudget,
          scoringMode
        )
      }

      const selectedSet = new Set(scored.selected.length > 0 ? scored.selected : loaded.map((f) => f.file))
      const selectedFrames = loaded.filter((frame) => selectedSet.has(frame.file))

      await sdk.workspace!.writeFile(
        `${relDir}/frames.json`,
        JSON.stringify(
          {
            source: videoPath,
            mode: 'scene',
            generatedAt: new Date().toISOString(),
            budget: frameBudget,
            frames: frames.frames.map((frame) => {
              const score = scored.scores.find((s: any) => s.file === frame.file)
              return { ...frame, selected: selectedSet.has(frame.file), score: score?.score, signals: score?.signals }
            })
          },
          null,
          2
        )
      )

      patch(item.key, { detail: '生成分镜拼图' })
      // 宿主单条消息最多接受 64 个片段（含每张拼图的说明文字），限制在 16 张拼图；
      // 超出时按均匀位置抽稀并保留首尾帧，磁盘仍保留全部帧；体积上限在编码后按真实拼图大小控制
      const MAX_SHEET_BYTES = 14 * 1024 * 1024
      const MAX_SHEETS = 16
      const probeLayout = computeSheetLayout(probe?.width ?? 0, probe?.height ?? 0)
      const perSheet = defaultPerSheet(selectedFrames.length, probeLayout.orientation)
      const maxFramesForAi = MAX_SHEETS * perSheet
      let framesForAi = selectedFrames
      if (framesForAi.length > maxFramesForAi) {
        framesForAi = sampleEvenly(selectedFrames, maxFramesForAi)
        patch(item.key, {
          detail: `拼图超过 ${MAX_SHEETS} 张，已均匀抽稀发送（磁盘保留全部 ${selectedFrames.length} 帧，本次发送 ${framesForAi.length} 帧）`
        })
      }
      const { sheets } = await buildSheets(
        framesForAi.map((frame) => ({ dataUrl: frame.dataUrl, timestamp: frame.timestamp })),
        { perSheet, maxBytes: MAX_SHEET_BYTES }
      )

      // 拼图先落盘，用户在发送前确认页能看到真实文件再决定是否发给 AI
      const sheetRelPaths: string[] = []
      try {
        await sdk.workspace!.createDirectory(`${relDir}/sheets`)
        for (let i = 0; i < sheets.length; i++) {
          const name = `sheet_${String(i + 1).padStart(3, '0')}.jpg`
          const saved = await sdk.media?.saveSheet?.({
            inputPath: videoPath,
            outPath: `${outDir}/sheets/${name}`,
            dataUrl: sheets[i]
          })
          if (saved?.outputPath) sheetRelPaths.push(`${relDir}/sheets/${name}`)
        }
      } catch {
        // 落盘失败不阻断分析，页面仍会展示内存拼图预览
      }

      const transcriptRelPath = transcriptPath
        ? `${relDir}/${transcriptPath.replace(/\\/g, '/').split('/').pop()}`
        : `${relDir}/transcript.json`
      const transcriptText = compactTranscript(segments)
      const frameTimes = framesForAi.map((frame) => ({
        timestamp: frame.timestamp,
        label: formatClock(frame.timestamp)
      }))
      const defaultUser = buildUserPromptText(
        {
          title: item.title,
          durationLabel: formatClock(duration),
          transcript: transcriptText,
          frameTimes,
          sheetCount: sheets.length
        },
        sheets.length
      )
      const savedSystem = (() => {
        try {
          return localStorage.getItem('va-system-prompt')
        } catch {
          return null
        }
      })()

      let prompts: { system: string; user: string }
      if (autoApproveRestRef.current) {
        prompts = {
          system: approvedPromptsRef.current?.system || savedSystem || DEFAULT_SYSTEM_PROMPT,
          user: defaultUser
        }
      } else {
        setSystemDraft(savedSystem || DEFAULT_SYSTEM_PROMPT)
        setUserDraft(defaultUser)
        const previewLines = segments
          .slice(0, 12)
          .map((segment) => `[${formatClock(segment.start)}] ${segment.text}`)
          .join('\n')
        setPending({
          key: item.key,
          title: item.title,
          workDirLabel: `${baseDir.replace(/[\\/]+$/, '')}/${relDir}`,
          transcriptRelPath,
          transcriptMeta: transcriptMeta || `${segments.length} 段`,
          transcriptPreview:
            (previewLines || '（无转写内容）') + (segments.length > 12 ? `\n……共 ${segments.length} 段` : ''),
          framesRelPath: `${relDir}/frames.json`,
          candidateCount: frames.frames.length,
          selectedFrames: framesForAi.map((frame) => ({ file: frame.file, label: formatClock(frame.timestamp) })),
          sheetRelPaths,
          sheetPreviews: sheets
        })
        patch(item.key, {
          status: 'awaiting',
          detail: `等待确认后发送 AI（选中 ${framesForAi.length} 帧 / 候选 ${frames.frames.length} 帧）`,
          selectedCount: framesForAi.length,
          candidateCount: frames.frames.length
        })
        const approved = await new Promise<boolean>((resolve) => {
          analysisGateRef.current = { resolve }
        })
        analysisGateRef.current = null
        setPending(null)
        if (!approved) {
          patch(item.key, {
            status: 'done',
            detail: '仅预处理完成',
            progress: 100,
            transcriptPath: transcriptPath ? transcriptRelPath : undefined,
            candidateCount: frames.frames.length,
            selectedCount: framesForAi.length
          })
          setNotice(`「${item.title}」预处理结果已保存，未调用 AI`)
          return
        }
        prompts = approvedPromptsRef.current ?? {
          system: savedSystem || DEFAULT_SYSTEM_PROMPT,
          user: defaultUser
        }
      }
      const messages = buildMessages(prompts.system, prompts.user, sheets)

      updateSession(item.key, () => ({
        key: item.key,
        relDir,
        title: item.title,
        systemPrompt: prompts.system,
        userPromptText: prompts.user,
        sheets,
        report: '',
        reportReasoning: '',
        turns: [],
        updatedAt: Date.now()
      }))

      patch(item.key, { detail: 'AI 分析中', progress: 0, selectedCount: framesForAi.length, candidateCount: frames.frames.length })
      const requestId = `va-${Date.now()}`
      let streamResult: Awaited<ReturnType<typeof runChatAttempt>>
      try {
        streamResult = await runChatAttempt(
          requestId,
          item.key,
          'report',
          undefined,
          async (resetBuffers) => {
            try {
              await sdk.ai!.chatStream!({ requestId, messages })
            } catch (err) {
              if (canceledRequestsRef.current.has(requestId) || /请求已取消/.test((err as Error).message)) {
                throw err
              }
              // 兼容旧宿主：1.6.1 及以前单条消息最多 12 个片段，16 张拼图（33 个片段）会被直接拒绝。
              // 自动退回 5 张均匀抽稀的拼图重试，避免用户必须升级宿主才能生成报告。
              if (sheets.length > 5 && /AI 消息内容无效/.test((err as Error).message)) {
                const retrySheets = sampleEvenly(sheets, 5)
                const retryUser = prompts.user.replace(
                  /分镜拼图数量：\d+ 张/,
                  `分镜拼图数量：${retrySheets.length} 张`
                )
                resetBuffers()
                patch(item.key, { detail: `宿主限制，改用 ${retrySheets.length} 张拼图重试` })
                await sdk.ai!.chatStream!({
                  requestId,
                  messages: buildMessages(prompts.system, retryUser, retrySheets)
                })
              } else {
                throw err
              }
            }
          },
          (content, reasoning) => {
            updateSession(item.key, (prev) =>
              prev ? { ...prev, report: content, reportReasoning: reasoning, updatedAt: Date.now() } : prev
            )
          }
        )
      } catch (err) {
        if (/配置|视觉模型|AI 服务|大模型/.test((err as Error).message)) setAiGuide(true)
        throw err
      }

      if (streamResult.legacyDetached) {
        return
      }

      if (streamResult.canceled) {
        batchStoppedRef.current = true
        const partial = streamResult.content
        updateSession(item.key, (prev) =>
          prev
            ? {
                ...prev,
                report: partial,
                reportReasoning: streamResult.reasoning,
                reportDurationMs: streamResult.durationMs,
                reportReasoningMs: streamResult.reasoningMs,
                reportStopped: true,
                updatedAt: Date.now()
              }
            : prev
        )
        if (partial.trim().length > 0) {
          await sdk.workspace!.writeFile(`${relDir}/report.md`, partial)
          patch(item.key, {
            status: 'done',
            detail: '已停止生成（已保留部分报告）',
            progress: 100,
            reportPath: `${relDir}/report.md`,
            transcriptPath: transcriptPath ? transcriptRelPath : undefined
          })
          setNotice(`「${item.title}」已停止生成，已保存部分报告`)
        } else {
          patch(item.key, {
            status: 'ready',
            detail: '已停止 AI 分析',
            progress: 0,
            transcriptPath: transcriptPath ? transcriptRelPath : undefined
          })
          setNotice(`「${item.title}」已停止 AI 分析`)
        }
        return
      }

      const finalReport = streamResult.content || '（模型未返回内容）'
      updateSession(item.key, (prev) =>
        prev
          ? {
              ...prev,
              report: finalReport,
              reportReasoning: streamResult.reasoning,
              reportDurationMs: streamResult.durationMs,
              reportReasoningMs: streamResult.reasoningMs,
              reportStopped: false,
              updatedAt: Date.now()
            }
          : prev
      )

      await sdk.workspace!.writeFile(`${relDir}/report.md`, finalReport)
      patch(item.key, {
        status: 'done',
        detail: '已完成',
        progress: 100,
        reportPath: `${relDir}/report.md`,
        transcriptPath: transcriptPath ? transcriptRelPath : undefined
      })
      setNotice(`「${item.title}」分析完成`)
    } catch (err) {
      const message = (err as Error).message || '处理失败'
      patch(item.key, { status: 'failed', detail: '失败', error: message })
      setError(message)
    } finally {
      activeItemKeyRef.current = ''
    }
  }

  const processItems = async (queue: WorkItem[]): Promise<void> => {
    if (queue.length === 0) return
    setBusy(true)
    setError('')
    batchStoppedRef.current = false
    autoApproveRestRef.current = false
    setAutoApproveRest(false)
    try {
      for (const item of queue) {
        if (batchStoppedRef.current) break
        const current = itemsRef.current.find((entry) => entry.key === item.key) ?? item
        await runItem(current)
        if (batchStoppedRef.current) break
      }
    } finally {
      batchStoppedRef.current = false
      autoApproveRestRef.current = false
      setAutoApproveRest(false)
      setBusy(false)
    }
  }

  const runAll = async (): Promise<void> => {
    if (busy || isAnyStreaming) return
    const queue = itemsRef.current.filter(
      (item) => item.status === 'ready' || item.status === 'pending' || item.status === 'failed'
    )
    await processItems(queue)
  }

  const openFolder = async (item: WorkItem): Promise<void> => {
    if (!item.reportPath) return
    await sdk.workspace?.showItemInFolder?.(item.reportPath)
  }

  const ingest = async (item: WorkItem): Promise<void> => {
    if (!item.reportPath) return
    try {
      const content = await sdk.workspace!.readFile(item.reportPath)
      await sdk.kb?.ingestText({ text: content, sourceName: `视频分析：${item.title}` })
      setNotice('已收录到知识库')
    } catch (err) {
      setError((err as Error).message || '收录失败')
    }
  }

  const downloadModel = async (): Promise<void> => {
    try {
      await sdk.ai?.downloadModel?.(modelId)
      await refreshTranscribe()
      setNotice('转写模型已下载')
    } catch (err) {
      setError((err as Error).message || '模型下载失败')
    }
  }

  const installComponent = async (): Promise<void> => {
    try {
      await sdk.ai?.installTranscribe?.()
      await refreshTranscribe()
      setNotice('本地转写组件已安装')
    } catch (err) {
      setError((err as Error).message || '组件安装失败')
    }
  }

  const importComponent = async (): Promise<void> => {
    try {
      await sdk.ai?.importTranscribe?.()
      await refreshTranscribe()
      setNotice('已导入本地转写组件')
    } catch (err) {
      setError((err as Error).message || '导入失败')
    }
  }

  const openVcRedist = async (): Promise<void> => {
    try {
      await sdk.ai?.openVcRedist?.()
      setNotice('已打开微软官方 VC++ 运行库下载页，安装完成后重新开始分析即可')
    } catch (err) {
      setError(
        `无法自动打开下载页（${(err as Error).message}）。请手动下载安装：https://aka.ms/vs/17/release/vc_redist.x64.exe`
      )
    }
  }

  const estimatedTokens = useMemo(
    () => (pending ? estimatePromptTokens(systemDraft, userDraft, pending.sheetPreviews.length) : 0),
    [pending, systemDraft, userDraft]
  )

  const approveAnalysis = (): void => {
    approvedPromptsRef.current = { system: systemDraft, user: userDraft }
    autoApproveRestRef.current = autoApproveRest
    try {
      localStorage.setItem('va-system-prompt', systemDraft)
    } catch {}
    analysisGateRef.current?.resolve(true)
  }

  const skipAnalysis = (): void => {
    analysisGateRef.current?.resolve(false)
  }

  const removeItem = (key: string): void => {
    if (pending?.key === key) analysisGateRef.current?.resolve(false)
    if (activeStreamRef.current?.itemKey === key) {
      void stopGeneration()
    }
    updateSession(key, () => undefined)
    setFollowUpDrafts((prev) => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    setItems((prev) => prev.filter((entry) => entry.key !== key))
    setActiveKey((prev) => (prev === key ? '' : prev))
  }

  const clearFinished = (): void => {
    const removableKeys = new Set(
      itemsRef.current
        .filter((entry) => entry.status === 'done' || entry.status === 'failed')
        .map((entry) => entry.key)
    )
    for (const key of removableKeys) {
      updateSession(key, () => undefined)
    }
    setItems((prev) => prev.filter((entry) => entry.status !== 'done' && entry.status !== 'failed'))
  }

  const followUpDraft = active ? (followUpDrafts[active.key] ?? '') : ''
  const setFollowUpDraft = (value: string) => {
    if (!active) return
    const key = active.key
    setFollowUpDrafts((prev) => ({ ...prev, [key]: value }))
  }

  const followUpEstimatedTokens = useMemo(() => {
    if (!activeSession) return 0
    return estimateFollowUpTokens({
      userPromptText: activeSession.userPromptText,
      report: activeSession.report,
      sheets: activeSession.sheets,
      history: activeSession.turns,
      question: followUpDraft,
      includeSheets: followUpWithSheets
    })
  }, [activeSession, followUpDraft, followUpWithSheets])

  const sendFollowUp = async (): Promise<void> => {
    if (!activeSession || busy || isAnyStreaming) return
    const question = followUpDraft.trim()
    if (!question) return
    const withSheets = followUpWithSheets && activeSession.sheets.length > 0
    const sessionKey = activeSession.key
    const turnId = `qa-${Date.now()}`
    const priorHistory = activeSession.turns.map((t) => ({ question: t.question, answer: t.answer }))
    const initialTurn: FollowUpTurn = {
      id: turnId,
      question,
      answer: '',
      reasoning: '',
      withSheets,
      createdAt: Date.now()
    }

    setError('')
    setFollowUpDraft('')
    updateSession(sessionKey, (prev) =>
      prev ? { ...prev, turns: [...prev.turns, initialTurn], updatedAt: Date.now() } : prev
    )

    const patchTurn = (update: Partial<FollowUpTurn>) => {
      updateSession(sessionKey, (prev) => {
        if (!prev) return prev
        return {
          ...prev,
          turns: prev.turns.map((t) => (t.id === turnId ? { ...t, ...update } : t)),
          updatedAt: Date.now()
        }
      })
    }

    const requestId = `va-qa-${Date.now()}`
    try {
      const buildArgs = (sheetsArg: readonly string[], maxHistoryTurns?: number) =>
        buildFollowUpMessages({
          userPromptText: activeSession.userPromptText,
          report: activeSession.report,
          sheets: sheetsArg,
          history: priorHistory,
          question,
          includeSheets: withSheets,
          maxHistoryTurns
        })

      const result = await runChatAttempt(
        requestId,
        sessionKey,
        'followup',
        turnId,
        async (resetBuffers) => {
          const primaryMessages = buildArgs(activeSession.sheets)
          try {
            await sdk.ai!.chatStream!({ requestId, messages: primaryMessages })
          } catch (err) {
            if (canceledRequestsRef.current.has(requestId) || /请求已取消/.test((err as Error).message)) {
              throw err
            }
            const msg = (err as Error).message || ''
            if (/AI 消息列表无效/.test(msg) && priorHistory.length > 6) {
              resetBuffers()
              await sdk.ai!.chatStream!({ requestId, messages: buildArgs(activeSession.sheets, 6) })
            } else if (withSheets && activeSession.sheets.length > 5 && /AI 消息内容无效/.test(msg)) {
              resetBuffers()
              const retrySheets = sampleEvenly(activeSession.sheets, 5)
              await sdk.ai!.chatStream!({ requestId, messages: buildArgs(retrySheets, 6) })
            } else {
              throw err
            }
          }
        },
        (content, reasoning) => {
          patchTurn({ answer: content, reasoning })
        }
      )

      if (result.legacyDetached) return

      if (result.canceled) {
        patchTurn({
          answer: result.content,
          reasoning: result.reasoning,
          durationMs: result.durationMs,
          reasoningMs: result.reasoningMs,
          stopped: true
        })
        setNotice('已停止追问生成')
      } else {
        patchTurn({
          answer: result.content || '（模型未返回内容）',
          reasoning: result.reasoning,
          durationMs: result.durationMs,
          reasoningMs: result.reasoningMs
        })
      }

      const latestSession = sessionsRef.current[sessionKey]
      if (latestSession) {
        const answered = latestSession.turns.filter((t) => t.answer.trim().length > 0)
        if (answered.length > 0) {
          const qaRelPath = `${latestSession.relDir}/qa.md`
          const md = formatFollowUpMarkdown(latestSession.title, latestSession.turns)
          await sdk.workspace?.writeFile?.(qaRelPath, md)
          updateSession(sessionKey, (prev) =>
            prev ? { ...prev, qaPath: qaRelPath, updatedAt: Date.now() } : prev
          )
        }
      }
    } catch (err) {
      const msg = (err as Error).message || '追问失败'
      if (/配置|视觉模型|AI 服务|大模型/.test(msg)) setAiGuide(true)
      patchTurn({ error: msg })
      setError(msg)
    }
  }

  const clearFollowUps = async (session: AnalysisSession): Promise<void> => {
    if (isFollowUpStreaming) return
    updateSession(session.key, (prev) =>
      prev ? { ...prev, turns: [], qaPath: undefined, updatedAt: Date.now() } : prev
    )
    setNotice('已清空当前视频的追问记录')
  }

  const ingestFollowUp = async (session: AnalysisSession): Promise<void> => {
    const md = formatFollowUpMarkdown(session.title, session.turns)
    if (!session.turns.some((t) => t.answer.trim().length > 0)) return
    try {
      await sdk.kb?.ingestText({ text: md, sourceName: `视频追问：${session.title}` })
      setNotice('已将追问记录收录到知识库')
    } catch (err) {
      setError((err as Error).message || '收录追问失败')
    }
  }

  const copyTurnAnswer = async (turn: FollowUpTurn): Promise<void> => {
    if (!turn.answer) return
    try {
      await navigator.clipboard.writeText(turn.answer)
      setCopiedTurnId(turn.id)
      window.setTimeout(() => {
        setCopiedTurnId((cur) => (cur === turn.id ? '' : cur))
      }, 2000)
    } catch {
      setError('无法写入剪贴板，请手动复制')
    }
  }

  return (
    <div className="min-h-full bg-slate-900 text-slate-100 p-6 space-y-5">
      <header className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-lg font-bold flex items-center gap-2">
            <span>🎞️</span> AI 视频分析
          </h1>
          <p className="text-xs text-slate-400 mt-1">
            字幕、语音转写与关键帧均在本机完成；仅转写文字与分镜拼图会发送给你配置的 AI 模型。
          </p>
        </div>
        <div className="text-[11px] text-slate-400 text-right space-y-1">
          <div>
            本地视觉：{visionState === null ? '检测中…' : `${visionState.ocr ? 'OCR 就绪' : 'OCR 未就绪'} · ${visionState.embedding ? '向量就绪' : '向量未就绪'}`}
          </div>
          {visionState !== null && (!visionState.ocr || !visionState.embedding) && (
            <button
              type="button"
              onClick={() => void downloadVisionModels()}
              className="px-2 py-0.5 rounded border border-amber-600/50 text-amber-300 hover:bg-amber-500/10"
            >
              下载本地视觉模型
            </button>
          )}
          <div>
            转写组件：
            {engine?.binaryInstalled
              ? engine.blocked
                ? <span className="text-amber-300">缺少系统运行库</span>
                : '已安装'
              : '未安装'}
            {engine?.blocked && (engine.missingRuntime?.length ?? 0) > 0 && (
              <button
                type="button"
                onClick={() => void openVcRedist()}
                className="ml-2 px-2 py-0.5 rounded border border-amber-600/60 text-amber-300 hover:bg-amber-500/10"
                title="打开微软官方 VC++ 运行库下载页，安装后即可恢复原生转写"
              >
                安装运行库
              </button>
            )}
          </div>
          {engine?.blocked && (engine.missingRuntime?.length ?? 0) > 0 && (
            <div className="text-amber-300/90 max-w-[430px] leading-relaxed break-all">
              系统 VC++ 运行库不可用（{engine.missingRuntime?.join('、')}），导致转写组件加载失败。
              安装「Microsoft Visual C++ 2015-2022 Redistributable (x64)」即可修复；期间可把「引擎」切换为内置引擎使用。
            </div>
          )}
          <div className="text-slate-500">AI 分析模型：主程序「应用设置 → AI 服务」</div>
        </div>
      </header>

      {error && (
        <div className="text-xs px-3 py-2 rounded-lg bg-rose-500/10 text-rose-300 border border-rose-500/30">{error}</div>
      )}
      {notice && (
        <div className="text-xs px-3 py-2 rounded-lg bg-emerald-500/10 text-emerald-300 border border-emerald-500/30">{notice}</div>
      )}

      {aiGuide && (
        <div className="text-xs px-4 py-3 rounded-lg bg-amber-500/10 text-amber-200 border border-amber-500/40 space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-semibold">还没配置「AI 分析模型」（在主程序里配置，不在本插件里）</span>
            <button type="button" onClick={() => setAiGuide(false)} className="text-amber-300 hover:text-white text-[11px]">
              知道了
            </button>
          </div>
          <ol className="list-decimal pl-5 space-y-1 text-amber-100/90">
            <li>打开豆角主程序，点击左侧栏底部的「⚙️ 应用设置」</li>
            <li>展开「AI 服务（大模型与向量配置）」卡片，点右上角「+ 添加模型」</li>
            <li>选预设（DeepSeek / OpenAI / OpenAI 兼容 / OpenCode Go 订阅等），粘贴 API Key，点「获取列表」选模型，并勾选「支持图片输入」</li>
            <li>在卡片下半部分的「图片模型」下拉里选中这个模型（留空则跟随对话模型）</li>
            <li>回到本插件，重新开始分析即可</li>
          </ol>
          <p className="text-amber-100/70">
            说明：右上角的「本地视觉（OCR/向量）」只是帧打分用的本地小模型，和这里的大模型不是一回事。
          </p>
        </div>
      )}

      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div
          onDragOver={(event) => {
            event.preventDefault()
            setDragOver(true)
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => {
            event.preventDefault()
            setDragOver(false)
            if (event.dataTransfer?.files?.length) addLocalFiles(event.dataTransfer.files)
          }}
          className={`rounded-xl border-2 border-dashed p-6 text-center transition-colors ${
            dragOver ? 'border-emerald-400 bg-emerald-500/5' : 'border-slate-700 bg-slate-950/40'
          }`}
        >
          <div className="text-3xl mb-2">📂</div>
          <div className="text-sm text-slate-200">拖入本地视频</div>
          <div className="text-[11px] text-slate-500 mt-1">支持 mp4 / mkv / mov / webm</div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-950/40 p-4 space-y-3">
          <div className="text-xs font-semibold text-slate-300">B站 / 抖音链接</div>
          <div className="flex gap-2">
            <input
              value={link}
              onChange={(event) => setLink(event.target.value)}
              placeholder="粘贴 BV 号、b23.tv、B站合集或抖音分享链接"
              className="flex-1 bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
            />
            <button
              type="button"
              disabled={busy || !link.trim()}
              onClick={() => void parseLink()}
              className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs disabled:opacity-50"
            >
              解析
            </button>
          </div>
          <div className="flex items-center gap-2 text-[11px] text-slate-400">
            <span>清晰度</span>
            <select
              value={quality}
              onChange={(event) => setQuality(Number(event.target.value))}
              className="bg-slate-900 border border-slate-800 rounded px-2 py-1 text-[11px]"
            >
              {BILI_QUALITY_OPTIONS.map((option) => (
                <option key={option.qn} value={option.qn}>
                  {option.label}
                  {option.qn === QUALITY_FOR_ANALYSIS ? '（分析推荐）' : ''}
                </option>
              ))}
            </select>
            <span className="text-slate-500">分析只需 960px 帧，低清更省流量</span>
          </div>
        </div>
      </section>

      {episodes.length > 0 && (
        <section className="rounded-xl border border-slate-800 bg-slate-950/40 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-xs font-semibold text-slate-300">
              {linkTitle || '解析结果'} · 共 {episodes.length} 集
            </div>
            <div className="flex gap-2 text-[11px]">
              <button
                type="button"
                className="px-2 py-1 rounded border border-slate-700 text-slate-300"
                onClick={() => setEpisodes((prev) => prev.map((item) => ({ ...item, selected: true })))}
              >
                全选
              </button>
              <button
                type="button"
                className="px-2 py-1 rounded border border-slate-700 text-slate-300"
                onClick={() => setEpisodes((prev) => prev.map((item) => ({ ...item, selected: false })))}
              >
                全不选
              </button>
            </div>
          </div>
          <div className="max-h-56 overflow-auto space-y-1">
            {episodes.map((episode) => (
              <label key={episode.key} className="flex items-center gap-2 text-[11px] text-slate-300 hover:bg-slate-900/60 px-2 py-1 rounded">
                <input
                  type="checkbox"
                  className="accent-emerald-500"
                  checked={episode.selected}
                  onChange={(event) =>
                    setEpisodes((prev) =>
                      prev.map((item) => (item.key === episode.key ? { ...item, selected: event.target.checked } : item))
                    )
                  }
                />
                <span className="flex-1 truncate">{episode.title}</span>
                <span className="text-slate-500">{formatClock(episode.duration)}</span>
              </label>
            ))}
          </div>
          <button
            type="button"
            disabled={busy || isAnyStreaming}
            onClick={() => void enqueueParsed()}
            className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs disabled:opacity-50"
          >
            加入分析队列
          </button>
        </section>
      )}

      <section className="rounded-xl border border-slate-800 bg-slate-950/40 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-semibold text-slate-300">处理队列</div>
          <div className="flex items-center gap-2 text-[11px]">
            <span className="text-slate-400">关键帧</span>
            <select
              value={frameBudget}
              disabled={busy}
              onChange={(event) => {
                const value = Number(event.target.value) as FrameBudget
                setFrameBudget(value)
                try {
                  localStorage.setItem('va-frame-budget', String(value))
                } catch {}
              }}
              className="bg-slate-900 border border-slate-800 rounded px-2 py-1 text-[11px] disabled:opacity-50"
              title="帧数越多覆盖越全，但打分更久、拼图更多、token 更高；「不限制」会保留全部场景切换帧（最多 500），发送前按体积自动抽稀"
            >
              <option value={8}>快速 8 帧</option>
              <option value={24}>均衡 24 帧</option>
              <option value={96}>精细 96 帧</option>
              <option value={500}>不限制（最多 500 帧）</option>
            </select>
            <span className="text-slate-400">打分</span>
            <select
              value={scoringMode}
              disabled={busy}
              onChange={(event) => {
                const value = event.target.value as ScoringMode
                setScoringMode(value)
                try {
                  localStorage.setItem('va-scoring-mode', value)
                } catch {}
              }}
              className="bg-slate-900 border border-slate-800 rounded px-2 py-1 text-[11px] disabled:opacity-50"
              title="完整：OCR 文字新颖度 + 语义向量去重（慢）；快速：仅感知哈希 + 清晰度（快，静态画面略差）"
            >
              <option value="full">完整</option>
              <option value="fast">快速</option>
            </select>
            <span className="text-slate-400">引擎</span>
            <select
              value={transcribeEngine}
              disabled={busy}
              onChange={(event) => {
                const value = event.target.value as TranscribeEngine
                setTranscribeEngine(value)
                try {
                  localStorage.setItem('va-transcribe-engine', value)
                } catch {}
              }}
              className="bg-slate-900 border border-slate-800 rounded px-2 py-1 text-[11px] disabled:opacity-50"
              title="原生引擎速度快；若被安全软件拦截请选「内置引擎」"
            >
              <option value="auto">自动</option>
              <option value="builtin">内置引擎</option>
            </select>
            {transcribeEngine === 'builtin' && !engine?.blocked && (
              <span className="text-amber-300/90" title="内置引擎首次需下载数百 MB ONNX 模型，且推理速度约为原生的 1/20">
                原生可用，建议改回「自动」
              </span>
            )}
            <span className="text-slate-400">转写语言</span>
            <select
              value={transcribeLanguage}
              disabled={busy}
              onChange={(event) => {
                const value = event.target.value as TranscribeLang
                setTranscribeLanguage(value)
                try {
                  localStorage.setItem('va-transcribe-lang', value)
                } catch {}
              }}
              className="bg-slate-900 border border-slate-800 rounded px-2 py-1 text-[11px] disabled:opacity-50"
              title="指定语言比自动识别更稳：自动识别只看开头几十秒，前奏音乐容易判错语种"
            >
              <option value="zh">中文</option>
              <option value="en">英文</option>
              <option value="ja">日语</option>
              <option value="ko">韩语</option>
              <option value="auto">自动识别</option>
            </select>
            <span className="text-slate-400">转写模型</span>
            <select
              value={modelId}
              disabled={busy}
              onChange={(event) => {
                const value = event.target.value as TranscribeModelId
                setModelId(value)
                try {
                  localStorage.setItem('va-transcribe-model', value)
                } catch {}
              }}
              className="bg-slate-900 border border-slate-800 rounded px-2 py-1 text-[11px] disabled:opacity-50"
            >
              <option value="base-q5_1">Base（默认）</option>
              <option value="tiny-q5_1">Tiny（最快）</option>
              <option value="large-v3-turbo-q5_0">Large v3 Turbo（高精度）</option>
            </select>
            {!transcribeReady && (
              <>
                {!engine?.binaryInstalled && (
                  <>
                    <button
                      type="button"
                      onClick={() => void installComponent()}
                      className="px-2 py-1 rounded border border-amber-600/50 text-amber-300"
                    >
                      安装转写组件
                    </button>
                    <button
                      type="button"
                      onClick={() => void importComponent()}
                      className="px-2 py-1 rounded border border-slate-700 text-slate-300"
                    >
                      手动导入
                    </button>
                  </>
                )}
                {!engine?.models.some((m: any) => m.modelId === modelId && m.installed) && (
                  <button
                    type="button"
                    onClick={() => void downloadModel()}
                    className="px-2 py-1 rounded border border-amber-600/50 text-amber-300"
                  >
                    下载模型
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              disabled={busy || isAnyStreaming || items.length === 0}
              onClick={() => void runAll()}
              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs disabled:opacity-50"
            >
              {busy ? '处理中…' : '开始分析全部'}
            </button>
            <button
              type="button"
              disabled={busy || isAnyStreaming || !items.some((entry) => entry.status === 'done' || entry.status === 'failed')}
              onClick={clearFinished}
              className="px-3 py-1.5 rounded-lg border border-slate-700 text-slate-300 text-xs disabled:opacity-50 hover:text-rose-300"
            >
              清除已完成/失败
            </button>
          </div>
        </div>

        {items.length === 0 ? (
          <div className="text-[11px] text-slate-500 py-6 text-center">拖入视频或解析链接后，任务会出现在这里</div>
        ) : (
          <div className="space-y-2">
            {items.map((item) => (
              <div
                key={item.key}
                onClick={() => setActiveKey(item.key)}
                className={`p-3 rounded-lg border cursor-pointer transition-colors ${
                  active?.key === item.key ? 'border-emerald-600/60 bg-emerald-500/5' : 'border-slate-800 hover:bg-slate-900/60'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="truncate text-slate-200">{item.title}</span>
                  <span className="flex items-center gap-1.5 shrink-0">
                    <span
                      className={`text-[11px] ${
                        item.status === 'failed'
                          ? 'text-rose-400'
                          : item.status === 'awaiting'
                            ? 'text-amber-300'
                            : item.status === 'done'
                              ? 'text-emerald-400'
                              : 'text-slate-400'
                      }`}
                    >
                      {item.detail}
                    </span>
                    {item.status !== 'downloading' && item.status !== 'processing' && activeStream?.itemKey !== item.key && (
                      <button
                        type="button"
                        title="从队列删除（不删除磁盘上的下载/分析文件）"
                        onClick={(event) => {
                          event.stopPropagation()
                          removeItem(item.key)
                        }}
                        className="text-[11px] px-1.5 py-0.5 rounded border border-slate-700 text-slate-400 hover:text-rose-300 hover:border-rose-600/60"
                      >
                        删除
                      </button>
                    )}
                  </span>
                </div>
                {item.progress > 0 && item.status !== 'done' && (
                  <div className="mt-2 h-1 rounded bg-slate-800 overflow-hidden">
                    <div className="h-full bg-emerald-500 transition-all" style={{ width: `${item.progress}%` }} />
                  </div>
                )}
                {item.error && <div className="mt-1 text-[11px] text-rose-400">{item.error}</div>}
                {item.status === 'done' && (
                  <div className="mt-2 flex gap-2 text-[11px]">
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation()
                        void openFolder(item)
                      }}
                      className="px-2 py-0.5 rounded border border-slate-700 text-slate-300"
                    >
                      打开报告目录
                    </button>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation()
                        void ingest(item)
                      }}
                      className="px-2 py-0.5 rounded border border-slate-700 text-slate-300"
                    >
                      收录知识库
                    </button>
                    <span className="text-slate-500">
                      候选 {item.candidateCount ?? 0} · 选中 {item.selectedCount ?? 0}
                    </span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {pending && (
        <section className="rounded-xl border border-amber-600/50 bg-amber-500/5 p-4 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-sm font-semibold text-amber-200">发送前确认 · {pending.title}</div>
              <p className="text-[11px] text-slate-400 mt-1">
                预处理已完成。确认下方内容无误（尤其是提示词）后再发送给 AI；不同视频可以改不同的关注点。
              </p>
            </div>
            <button
              type="button"
              onClick={() => void sdk.workspace?.openDirectory?.()}
              className="shrink-0 px-2 py-1 rounded border border-slate-700 text-[11px] text-slate-300 hover:text-emerald-400"
            >
              打开工作目录
            </button>
          </div>

          <div className="text-[11px] text-slate-400 break-all">
            本次产物目录：<span className="font-mono text-slate-300">{pending.workDirLabel}</span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2">
              <div className="text-xs font-semibold text-slate-300">字幕 / 转写稿</div>
              <div className="text-[11px] text-slate-400 break-all">
                <span className="font-mono text-emerald-300">{pending.transcriptRelPath}</span>
                <span className="ml-2">{pending.transcriptMeta}</span>
              </div>
              <pre className="whitespace-pre-wrap text-[11px] leading-relaxed text-slate-300 font-mono max-h-44 overflow-auto">
                {pending.transcriptPreview}
              </pre>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2">
              <div className="text-xs font-semibold text-slate-300">
                关键帧清单 · 候选 {pending.candidateCount} 帧 → 选中发送 {pending.selectedFrames.length} 帧
              </div>
              <div className="text-[11px] text-slate-400 break-all font-mono">{pending.framesRelPath}</div>
              <div className="max-h-44 overflow-auto space-y-1 text-[11px] text-slate-300">
                {pending.selectedFrames.map((frame, index) => (
                  <div key={frame.file} className="flex gap-2">
                    <span className="text-slate-500 font-mono shrink-0">#{String(index + 1).padStart(2, '0')}</span>
                    <span className="text-amber-300 font-mono shrink-0">{frame.label}</span>
                    <span className="font-mono truncate">{frame.file}</span>
                  </div>
                ))}
                {pending.selectedFrames.length === 0 && <div className="text-slate-500">（无选中帧）</div>}
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <div className="text-xs font-semibold text-slate-300">分镜拼图（将随请求发送）</div>
              <span className="text-[11px] text-slate-500">点击图片查看原图</span>
            </div>
            {pending.sheetRelPaths.length > 0 ? (
              <div className="text-[11px] text-slate-400 font-mono break-all">
                {pending.sheetRelPaths.join('　')}
              </div>
            ) : (
              <div className="text-[11px] text-slate-500">拼图未能落盘，将直接用内存图片发送</div>
            )}
            <div className="flex flex-wrap gap-2">
              {pending.sheetPreviews.map((src, index) => (
                <button
                  key={index}
                  type="button"
                  onClick={() => setPreviewSheetIndex(index)}
                  title={`点击查看原图 · 分镜拼图 ${index + 1}`}
                  className="group relative rounded border border-slate-700 hover:border-emerald-500/80 bg-slate-950 overflow-hidden cursor-zoom-in transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-500/70"
                >
                  <img
                    src={src}
                    alt={`分镜拼图 ${index + 1}`}
                    className="block h-32 object-contain bg-slate-950"
                  />
                  <span className="pointer-events-none absolute bottom-1 right-1 rounded bg-slate-950/80 px-1.5 py-0.5 text-[10px] text-slate-200 border border-slate-700/80 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity">
                    查看原图
                  </span>
                </button>
              ))}
            </div>
          </div>

          <label className="block space-y-1">
            <span className="text-xs font-semibold text-slate-300">系统提示词（修改后会自动记住，下次默认使用）</span>
            <textarea
              value={systemDraft}
              onChange={(event) => setSystemDraft(event.target.value)}
              rows={6}
              className="w-full bg-slate-950/80 border border-slate-800 rounded-lg px-3 py-2 text-[12px] leading-relaxed text-slate-200 focus:outline-none focus:border-emerald-600"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs font-semibold text-slate-300">本次任务提示词（可按视频改关注点，如“重点分析准考证涂卡步骤”）</span>
            <textarea
              value={userDraft}
              onChange={(event) => setUserDraft(event.target.value)}
              rows={12}
              className="w-full bg-slate-950/80 border border-slate-800 rounded-lg px-3 py-2 text-[12px] leading-relaxed text-slate-200 font-mono focus:outline-none focus:border-emerald-600"
            />
          </label>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1 text-[11px]">
              <p className="text-slate-400">
                发送内容：编辑后的提示词 + 转写文字 + {pending.sheetPreviews.length} 张拼图 ·{' '}
                <span className={estimatedTokens > 60_000 ? 'text-amber-300 font-medium' : 'text-slate-300'}>
                  预估约 {(estimatedTokens / 1000).toFixed(1)}k tokens
                </span>
                {estimatedTokens > 60_000 && (
                  <span className="text-amber-300/90 ml-1">（上下文较长，建议精简转写或降低关键帧档位）</span>
                )}
              </p>
              {items.filter((entry) => entry.status === 'pending' || entry.status === 'ready').length > 0 && (
                <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    className="accent-emerald-500"
                    checked={autoApproveRest}
                    onChange={(event) => setAutoApproveRest(event.target.checked)}
                  />
                  <span>本批后续视频沿用本次系统提示词，不再逐个确认</span>
                </label>
              )}
            </div>
            <div className="flex gap-2 shrink-0">
              <button
                type="button"
                onClick={skipAnalysis}
                className="px-3 py-1.5 rounded-lg border border-slate-700 text-slate-300 text-xs hover:text-white"
              >
                仅保存预处理结果
              </button>
              <button
                type="button"
                onClick={approveAnalysis}
                className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium"
              >
                开始 AI 分析
              </button>
            </div>
          </div>
        </section>
      )}

      {active && (activeSession?.report || activeSession?.reportReasoning || isInitialStreaming) && (() => {
        const reportElapsedSec = isInitialStreaming && activeStream
          ? Math.max(0, Math.floor((nowMs - activeStream.startedAt) / 1000))
          : 0
        const reportThinkingMs = isInitialStreaming && activeStream
          ? activeStream.firstContentAt
            ? activeStream.firstContentAt - (activeStream.firstReasoningAt ?? activeStream.startedAt)
            : activeStream.firstReasoningAt
              ? Math.max(0, nowMs - activeStream.firstReasoningAt)
              : 0
          : activeSession?.reportReasoningMs
        const reportPhaseLabel =
          isInitialStreaming && activeStream
            ? activeStream.stopping
              ? '正在停止…'
              : activeStream.phase === 'waiting'
                ? `等待模型响应 · ${reportElapsedSec}s`
                : activeStream.phase === 'thinking'
                  ? `模型思考中 · ${reportElapsedSec}s`
                  : `生成报告中 · ${reportElapsedSec}s`
            : ''
        const waitingPlaceholder =
          isInitialStreaming && activeStream?.phase === 'waiting'
            ? `已发送请求（含 ${activeSession?.sheets.length ?? 0} 张拼图），等待模型响应… ${reportElapsedSec}s`
            : isInitialStreaming && activeStream?.phase === 'thinking'
              ? '模型正在思考中，正文将在思考结束后输出…'
              : '（等待模型输出）'

        return (
          <section className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="text-xs font-semibold text-slate-300">分析报告 · {active.title}</div>
                {!isInitialStreaming && activeSession?.reportStopped && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                    已停止生成
                  </span>
                )}
                {!isInitialStreaming && typeof activeSession?.reportDurationMs === 'number' && activeSession.reportDurationMs > 0 && (
                  <span className="text-[11px] text-slate-500">
                    耗时 {Math.max(1, Math.round(activeSession.reportDurationMs / 1000))}s
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {isInitialStreaming && (
                  <>
                    <span className="text-[11px] text-emerald-400">{reportPhaseLabel}</span>
                    <button
                      type="button"
                      disabled={activeStream?.stopping}
                      onClick={() => void stopGeneration()}
                      className="px-2.5 py-1 rounded border border-rose-500/50 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20 text-[11px] disabled:opacity-50"
                    >
                      {activeStream?.stopping ? '停止中…' : '停止生成'}
                    </button>
                  </>
                )}
                <div className="flex rounded overflow-hidden border border-slate-700 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setReportMode('preview')}
                    className={`px-2 py-0.5 ${reportMode === 'preview' ? 'bg-emerald-600 text-white' : 'text-slate-300'}`}
                  >
                    预览
                  </button>
                  <button
                    type="button"
                    onClick={() => setReportMode('raw')}
                    className={`px-2 py-0.5 ${reportMode === 'raw' ? 'bg-emerald-600 text-white' : 'text-slate-300'}`}
                  >
                    原文
                  </button>
                </div>
              </div>
            </div>

            <ThinkingPanel
              reasoning={activeSession?.reportReasoning ?? ''}
              isThinking={Boolean(isInitialStreaming && activeStream?.phase === 'thinking')}
              elapsedMs={reportThinkingMs}
            />

            {reportMode === 'preview' && !isInitialStreaming ? (
              <div
                ref={reportPreviewRef}
                className="va-report max-h-[620px] overflow-auto text-slate-200 select-text"
                dangerouslySetInnerHTML={{
                  __html: sanitizedReportHtml || `<p class="text-slate-500 text-xs">${waitingPlaceholder}</p>`
                }}
              />
            ) : (
              <pre className="whitespace-pre-wrap text-[12px] leading-relaxed text-slate-200 font-sans max-h-[520px] overflow-auto select-text">
                {activeReportText || waitingPlaceholder}
              </pre>
            )}
          </section>
        )
      })()}

      {active && activeSession && activeSession.report.trim().length > 0 && !isInitialStreaming && (
        <section className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="text-xs font-semibold text-slate-300">继续追问</div>
              {activeSession.qaPath && (
                <span className="text-[11px] text-slate-500 font-mono">已保存 {activeSession.qaPath.split('/').pop()}</span>
              )}
            </div>
            {activeSession.turns.length > 0 && (
              <div className="flex items-center gap-2 text-[11px]">
                <button
                  type="button"
                  disabled={isFollowUpStreaming || !activeSession.turns.some((t) => t.answer.trim().length > 0)}
                  onClick={() => void ingestFollowUp(activeSession)}
                  className="px-2 py-0.5 rounded border border-slate-700 text-slate-300 hover:text-emerald-300 disabled:opacity-50"
                >
                  收录追问到知识库
                </button>
                <button
                  type="button"
                  disabled={isFollowUpStreaming}
                  onClick={() => void clearFollowUps(activeSession)}
                  className="px-2 py-0.5 rounded border border-slate-700 text-slate-400 hover:text-rose-300 disabled:opacity-50"
                >
                  清空追问
                </button>
              </div>
            )}
          </div>

          {activeSession.turns.length > 0 && (
            <div className="space-y-3">
              {activeSession.turns.map((turn, idx) => {
                const turnStreaming = isFollowUpStreaming && activeStream?.turnId === turn.id
                const turnElapsedSec = turnStreaming && activeStream
                  ? Math.max(0, Math.floor((nowMs - activeStream.startedAt) / 1000))
                  : 0
                const turnThinkingMs = turnStreaming && activeStream
                  ? activeStream.firstContentAt
                    ? activeStream.firstContentAt - (activeStream.firstReasoningAt ?? activeStream.startedAt)
                    : activeStream.firstReasoningAt
                      ? Math.max(0, nowMs - activeStream.firstReasoningAt)
                      : 0
                  : turn.reasoningMs
                const turnStatusLabel = turnStreaming && activeStream
                  ? activeStream.stopping
                    ? '正在停止…'
                    : activeStream.phase === 'waiting'
                      ? `已发送追问${turn.withSheets ? `（含 ${activeSession.sheets.length} 张拼图）` : ''}，等待模型响应… ${turnElapsedSec}s`
                      : activeStream.phase === 'thinking'
                        ? `模型思考中… ${turnElapsedSec}s`
                        : `正在输出回答… ${turnElapsedSec}s`
                  : ''

                return (
                  <div key={turn.id} className="rounded-lg border border-slate-800 bg-slate-900/50 p-3 space-y-2.5">
                    <div className="flex items-start justify-between gap-2 text-xs">
                      <div className="text-slate-100 whitespace-pre-wrap leading-relaxed select-text">
                        <span className="font-mono text-emerald-400 mr-1.5">Q{idx + 1}</span>
                        {turn.question}
                      </div>
                      <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">
                        {turn.withSheets ? '附带分镜拼图' : '仅文字上下文'}
                      </span>
                    </div>

                    <ThinkingPanel
                      reasoning={turn.reasoning}
                      isThinking={Boolean(turnStreaming && activeStream?.phase === 'thinking')}
                      elapsedMs={turnThinkingMs}
                    />

                    {turnStreaming ? (
                      <div className="space-y-1.5">
                        <div className="text-[11px] text-emerald-400">{turnStatusLabel}</div>
                        <pre className="whitespace-pre-wrap text-[12px] leading-relaxed text-slate-200 font-sans max-h-[420px] overflow-auto select-text">
                          {turn.answer || (activeStream?.phase === 'thinking' ? '思考结束后将输出回答…' : '（等待模型输出）')}
                        </pre>
                      </div>
                    ) : turn.error ? (
                      <div className="text-xs px-3 py-2 rounded bg-rose-500/10 text-rose-300 border border-rose-500/30">
                        {turn.error}
                      </div>
                    ) : turn.answer ? (
                      <div
                        className="va-report max-h-[460px] overflow-auto text-slate-200 select-text"
                        dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(turn.answer) }}
                      />
                    ) : turn.stopped ? (
                      <div className="text-[11px] text-slate-500">（已手动停止生成，未产生正文内容）</div>
                    ) : null}

                    {!turnStreaming && (turn.answer || turn.stopped) && (
                      <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-800/80 text-[11px] text-slate-500">
                        <div className="flex items-center gap-2">
                          {typeof turn.durationMs === 'number' && turn.durationMs > 0 && (
                            <span>耗时 {Math.max(1, Math.round(turn.durationMs / 1000))}s</span>
                          )}
                          {turn.stopped && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                              已停止生成
                            </span>
                          )}
                        </div>
                        {turn.answer && (
                          <button
                            type="button"
                            onClick={() => void copyTurnAnswer(turn)}
                            className="px-2 py-0.5 rounded border border-slate-700 text-slate-300 hover:text-emerald-300"
                          >
                            {copiedTurnId === turn.id ? '已复制' : '复制回答'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          <div className="space-y-2 pt-1">
            <textarea
              value={followUpDraft}
              disabled={busy || isAnyStreaming}
              onChange={(event) => setFollowUpDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void sendFollowUp()
                }
              }}
              rows={2}
              placeholder="针对本视频继续追问，例如：把第 2 节的操作步骤再展开讲讲…（Enter 发送，Shift+Enter 换行）"
              className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500 disabled:opacity-50"
            />
            <div className="flex flex-wrap items-center justify-between gap-3 text-[11px]">
              <div className="flex flex-wrap items-center gap-3">
                <label
                  className={`inline-flex items-center gap-1.5 select-none ${
                    activeSession.sheets.length === 0 || isAnyStreaming
                      ? 'text-slate-500 cursor-not-allowed'
                      : 'text-slate-300 cursor-pointer'
                  }`}
                  title={
                    activeSession.sheets.length > 0
                      ? '默认仅发送转写文字与首版报告，速度更快；需要让模型重新查看画面细节时再勾选'
                      : '当前会话无可用分镜拼图缓存（仅保留最近 5 个视频的拼图）'
                  }
                >
                  <input
                    type="checkbox"
                    className="accent-emerald-500"
                    checked={followUpWithSheets && activeSession.sheets.length > 0}
                    disabled={activeSession.sheets.length === 0 || isAnyStreaming}
                    onChange={(event) => setFollowUpWithSheets(event.target.checked)}
                  />
                  <span>附带分镜拼图</span>
                  <span className="text-slate-500">
                    {activeSession.sheets.length > 0
                      ? `（默认不带；共 ${activeSession.sheets.length} 张）`
                      : '（无可用拼图）'}
                  </span>
                </label>
                <span className={followUpEstimatedTokens > 60_000 ? 'text-amber-300 font-medium' : 'text-slate-400'}>
                  预估上下文 ~{(followUpEstimatedTokens / 1000).toFixed(1)}k tokens
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {isFollowUpStreaming ? (
                  <button
                    type="button"
                    disabled={activeStream?.stopping}
                    onClick={() => void stopGeneration()}
                    className="px-3 py-1.5 rounded-lg border border-rose-500/50 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20 text-xs font-medium disabled:opacity-50"
                  >
                    {activeStream?.stopping ? '停止中…' : '停止生成'}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy || isAnyStreaming || !followUpDraft.trim()}
                    onClick={() => void sendFollowUp()}
                    className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium disabled:opacity-50"
                  >
                    发送追问
                  </button>
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      <footer className="text-[10px] text-slate-500">
        本机完成：音轨提取 · whisper 转写 · 关键帧 · 帧打分（pHash / OCR / 向量）。发送给 AI：转写文字 + 分镜拼图。
      </footer>

      {pending && previewSheetIndex !== null && pending.sheetPreviews.length > 0 && (
        <SheetLightbox
          images={pending.sheetPreviews}
          labels={pending.sheetRelPaths}
          index={previewSheetIndex}
          onIndexChange={setPreviewSheetIndex}
          onClose={() => setPreviewSheetIndex(null)}
        />
      )}
    </div>
  )
}

async function readSrtSegments(
  sdk: ReturnType<typeof getSDK>,
  relDir: string,
  absoluteSrtPath: string
): Promise<TranscriptSegment[]> {
  try {
    const base = absoluteSrtPath.replace(/\\/g, '/').split('/').pop()
    if (!base) return []
    const text = await sdk.workspace!.readFile(`${relDir}/${base}`)
    const segments: TranscriptSegment[] = []
    const blocks = text.split(/\r?\n\r?\n/)
    for (const block of blocks) {
      const lines = block.split(/\r?\n/).filter(Boolean)
      const time = lines.find((line) => line.includes('-->'))
      if (!time) continue
      const [from, to] = time.split('-->').map((part) => part.trim())
      const parse = (value: string): number => {
        const match = value.match(/(\d+):(\d+):(\d+)[,.](\d+)/)
        if (!match) return 0
        return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000
      }
      const body = lines.filter((line) => line !== time && !/^\d+$/.test(line)).join(' ')
      if (body) segments.push({ start: parse(from), end: parse(to), text: body })
    }
    return segments
  } catch {
    return []
  }
}
