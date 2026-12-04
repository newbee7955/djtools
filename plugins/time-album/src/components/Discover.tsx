import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import type { PhotoItem, PersonProfile } from '../types/album'
import { parseFilters, photoKey, rank } from '../lib/discovery'
import { embed, imageBytes, stopModel } from '../lib/visual'
import { createThumbnail } from '../lib/thumbnail-cache'
import { useFeatureIndex } from '../lib/use-feature-index'
import { useAlbumAnalysisActivity } from '../lib/album-analysis-activity'
import { PhotoThumbnail } from './PhotoThumbnail'
import type { DiscoveryPanel } from './AlbumNavigation'
import { Organize } from './Organize'
import { ModelProgress } from './ModelProgress'
import './discover.css'

const Memories = lazy(() => import('./Memories').then((m) => ({ default: m.Memories })))
const VideoSearch = lazy(() => import('./VideoSearch').then((m) => ({ default: m.VideoSearch })))

export interface Library {
  photos: PhotoItem[]
  people: PersonProfile[]
  scope: string
  view: (p: PhotoItem, list: PhotoItem[]) => void
}

export function Grid({ photos, view }: { photos: PhotoItem[]; view: Library['view'] }) {
  const [limit, more] = useState(120)
  return (
    <>
      <div className="discover-grid">
        {photos.slice(0, limit).map((p) => (
          <button
            key={p.id}
            title={p.name + ' · ' + p.dateStr}
            className="group aspect-square overflow-hidden rounded-xl bg-muted"
            onClick={() => view(p, photos)}
          >
            <PhotoThumbnail photo={p} />
          </button>
        ))}
      </div>
      {limit < photos.length && (
        <button className="chip" onClick={() => more(limit + 120)}>
          显示更多 · 余 {photos.length - limit} 张
        </button>
      )}
    </>
  )
}

type Query = { label: string; text?: string; vector?: Float32Array; refId?: string }
const organizeTabs = ['重复与优选', '场景', '照片文字', '多人合照'] as const

export function Discover(props: Library & { open: DiscoveryPanel | null; scanFailed?: boolean }) {
  const { photos, scope, open, people, view, scanFailed } = props
  const scroll = useRef<HTMLElement>(null)
  const [organizeTab, setOrganizeTab] = useState<(typeof organizeTabs)[number]>('重复与优选')
  const tab = open?.section === '智能整理' ? organizeTab : open?.section
  const index = useFeatureIndex('vision-v1:' + scope, photos,
    async (p) => embed(await imageBytes(p.thumbnailUrl || p.dataUrl!)), true, scanFailed
  )
  useAlbumAnalysisActivity(index.active)
  const [input, setInput] = useState('')
  const [query, setQuery] = useState<Query>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const token = useRef(0)
  async function search(ref?: PhotoItem, file?: File) {
    const current = ++token.current
    const label = ref?.name || file?.name || input.trim()
    if (!label) return
    setBusy(true)
    setError('')
    setQuery(undefined)
    try {
      let vector: Float32Array | undefined
      let text: string | undefined
      if (ref)
        vector =
          index.items?.get(photoKey(ref)) ?? (await embed(await imageBytes(ref.thumbnailUrl || ref.dataUrl!)))
      else if (file) {
        const url = URL.createObjectURL(file)
        try {
          vector = await embed(await imageBytes(await createThumbnail(url)))
        } finally {
          URL.revokeObjectURL(url)
        }
      } else {
        text = input.trim()
        const visual = parseFilters(text, people).text
        if (visual) vector = await embed(visual)
      }
      if (token.current === current) {
        if (vector) index.run(true)
        setQuery({ label, text, vector, refId: ref?.id })
      }
    } catch (e) {
      if (token.current === current) setError(String(e))
    } finally {
      if (token.current === current) setBusy(false)
    }
  }
  useEffect(() => {
    if (open?.section === '智能搜图' && open.reference) {
      void search(open.reference)
    }
  }, [open])
  useEffect(() => {
    scroll.current?.scrollTo({ top: 0 })
  }, [tab, open])
  useEffect(
    () => () => {
      token.current++
      stopModel()
    },
    []
  )
  const list = useMemo(() => {
    if (tab !== '智能搜图' || !query) return []
    const filter = parseFilters(query.text || '', people)
    const candidates = photos.filter(filter.accept)
    return query.vector
      ? rank(candidates, index.items ?? new Map(), query.vector, query.refId).slice(0, 100)
      : candidates
  }, [tab, query, photos, people, index.items, index.revision])
  if (!open || !tab) return null
  const usesIndex = tab === '智能搜图' || tab === '场景'
  return (
    <section ref={scroll} className="discover flex-1 min-h-0 overflow-y-auto" aria-label={open.section}>
      <div className="mx-auto max-w-6xl px-4 sm:px-6 py-4 space-y-4">
        {open.section === '智能整理' && (
          <nav className="flex flex-wrap gap-2" aria-label="整理工具">
            {organizeTabs.map((name) => (
              <button
                key={name}
                aria-pressed={name === tab}
                className={'chip ' + (name === tab ? 'primary' : '')}
                onClick={() => {
                  setOrganizeTab(name)
                  if (name === '场景') index.run(true)
                }}
              >
                {name}
              </button>
            ))}
          </nav>
        )}
        {(usesIndex || tab === '视频') && <ModelProgress group="vision" />}
        {tab === '照片文字' && <ModelProgress group="ocr" />}
        {usesIndex && (
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span>本地图像索引 {index.count} / {photos.length}</span>
            {index.items && photos.length > 0 && !index.remaining && (
              <span>{index.unavailable ? '可索引照片已处理' : '索引已完成'}</span>
            )}
            {index.active && index.waiting > 0 && <span>等待缩略图 {index.waiting} 张</span>}
            {index.unavailable > 0 && <span>缩略图不可用 {index.unavailable} 张，重新扫描可重试。</span>}
            <button className="chip" onClick={() => index.run(!index.running)}>
              {index.running ? (index.active ? '暂停索引' : '关闭自动索引') :
                photos.length && index.items && !index.remaining ? '启用自动索引' : index.count ? '继续索引' : '建立索引'}
            </button>
            {index.error && <p role="alert">索引已暂停，继续索引可重试。{index.error}</p>}
          </div>
        )}
        <div className="text-sm space-y-4">
          <Organize library={props} tab={tab} index={index} />
          <Suspense fallback={<p>正在加载…</p>}>
            {['地图', '旅行', '成长'].includes(tab) && <Memories library={props} tab={tab} />}
            {tab === '视频' && <VideoSearch scope={scope} />}
          </Suspense>
        </div>
        {tab === '智能搜图' && (
          <>
            <form
              className="flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                void search()
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault()
                if (e.dataTransfer.files[0]) void search(undefined, e.dataTransfer.files[0])
              }}
            >
              <input
                type="search"
                className="min-w-44 flex-1"
                placeholder="描述画面，比如 2025 年海边的日落"
                value={input}
                onChange={(e) => setInput(e.target.value)}
              />
              <label className="chip">
                以图搜图
                <input
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) void search(undefined, f)
                    e.target.value = ''
                  }}
                />
              </label>
              <button className="chip primary" disabled={!input.trim()}>
                搜索
              </button>
            </form>
            {error && <p role="alert">{error}</p>}
            <div className="text-sm text-muted-foreground" role="status">
              {busy
                ? '正在本机分析查询…'
                : query
                  ? query.label +
                    ' · ' +
                    (query.vector ? '按相似度排列，最多显示 100 张' : '符合条件') +
                    ' · ' +
                    list.length +
                    ' 张'
                  : '可输入人物名、年份和画面描述，也可以把参考图片拖到搜索框。首次搜索会在本机建立索引，已完成的照片可立即搜索。'}
              {index.active && (
                <p>后台索引已启用，可切换到其他页面。新生成的缩略图会自动加入。</p>
              )}
            </div>
            <Grid photos={list} view={view} />
          </>
        )}
      </div>
    </section>
  )
}
