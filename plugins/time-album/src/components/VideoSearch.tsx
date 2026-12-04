import { useEffect, useMemo, useRef, useState } from 'react'
import { frameTimes, rankFrames } from '../lib/memories'
import { embed, imageBytes, persist, readFeatures } from '../lib/visual'

type Frame = { file: string; name: string; sec: number; thumb: string; vector: Float32Array }
function waitVideo(video: HTMLVideoElement, event: string, action: () => void) {
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      window.clearTimeout(timer)
      video.removeEventListener(event, success)
      video.removeEventListener('error', error)
    }
    const success = () => {
      done()
      resolve()
    }
    const error = () => {
      done()
      reject(Error('解码失败或读取超时，请检查视频格式及连接'))
    }
    const timer = window.setTimeout(error, 30000)
    video.addEventListener(event, success)
    video.addEventListener('error', error)
    action()
  })
}
function timestamp(sec: number) {
  return Math.floor(sec / 60) + ':' + String(Math.floor(sec % 60)).padStart(2, '0')
}
export function VideoSearch({ scope }: { scope: string }) {
  const index = 'video-frames-v1:' + scope
  const [frames, load] = useState<Map<string, Frame>>()
  const files = useRef(new Map<string, File>())
  const active = useRef(true),
    paused = useRef(false)
  const [status, report] = useState('')
  const [error, fail] = useState('')
  const [working, busy] = useState(false)
  const [input, change] = useState('')
  const [query, search] = useState<Float32Array>()
  const [searching, pending] = useState(false)
  const [play, show] = useState<{ url: string; sec: number }>()
  const [limit, more] = useState(40)
  useEffect(() => {
    active.current = true
    readFeatures<Frame>(index)
      .then((data) => {
        if (active.current) load(data)
      })
      .catch((e) => fail(String(e)))
    return () => {
      active.current = false
      paused.current = true
    }
  }, [index])
  useEffect(
    () => () => {
      if (play) URL.revokeObjectURL(play.url)
    },
    [play]
  )
  const sorted = useMemo(
    () => (frames ? (query ? rankFrames([...frames.values()], query) : [...frames.values()]) : []),
    [query, frames]
  )
  async function add(list: File[]) {
    if (!frames || !list.length) return
    paused.current = false
    busy(true)
    fail('')
    const entries = new Map(frames)
    for (const file of list) {
      if (!active.current || paused.current) break
      const id = JSON.stringify([file.name, file.size, file.lastModified, file.webkitRelativePath])
      files.current.set(id, file)
      const video = document.createElement('video')
      video.muted = true
      const url = URL.createObjectURL(file)
      try {
        report('正在打开 ' + file.name)
        await waitVideo(video, 'loadeddata', () => {
          video.src = url
        })
        const times = frameTimes(video.duration)
        if (!times.length) throw Error('视频时长不可用')
        const canvas = document.createElement('canvas')
        const ratio = Math.min(1, 320 / Math.max(video.videoWidth, video.videoHeight))
        canvas.width = Math.max(1, Math.round(video.videoWidth * ratio))
        canvas.height = Math.max(1, Math.round(video.videoHeight * ratio))
        for (const [i, sec] of times.entries()) {
          if (!active.current || paused.current) break
          const key = id + '#' + i
          if (entries.has(key)) continue
          report(file.name + ' · 画面 ' + (i + 1) + ' / ' + times.length)
          await waitVideo(video, 'seeked', () => {
            video.currentTime = sec
          })
          if (!active.current || paused.current) break
          canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height)
          const thumb = canvas.toDataURL('image/jpeg', 0.84)
          const vector = await embed(await imageBytes(thumb))
          const row = { file: id, name: file.name, sec, thumb, vector }
          await persist(index, key, row)
          entries.set(key, row)
          if (active.current) load(new Map(entries))
        }
      } catch (err) {
        if (active.current) fail(file.name + ' · ' + String(err))
        if (String(err).includes('搜图模型未就绪')) break
      } finally {
        video.removeAttribute('src')
        video.load()
        URL.revokeObjectURL(url)
      }
    }
    if (active.current) {
      report(paused.current ? '已暂停，重新选择同一视频可续建' : '')
      busy(false)
    }
  }
  async function find() {
    if (!input.trim()) {
      search(undefined)
      return
    }
    pending(true)
    fail('')
    try {
      search(await embed(input.trim()))
    } catch (err) {
      fail(String(err))
    } finally {
      pending(false)
    }
  }
  function preview(f: Frame) {
    const file = files.current.get(f.file)
    if (!file) {
      fail('上次索引的视频仍可搜索，播放请重新选择原视频 ' + f.name)
      return
    }
    fail('')
    show({ url: URL.createObjectURL(file), sec: f.sec })
  }
  return (
    <>
      <p>
        选择本地或挂载目录中的视频，按画面内容搜索。约每 10 秒取一帧，每段最多 60
        帧。缩略图与索引保存在本机，重新选择可续建或恢复播放。
      </p>
      <div className="flex gap-3 items-center flex-wrap">
        <label className="chip">
          选择视频
          <input
            type="file"
            hidden
            multiple
            accept="video/*"
            disabled={!frames || working}
            onChange={(e) => {
              void add(Array.from(e.target.files || []))
              e.target.value = ''
            }}
          />
        </label>
        {working && (
          <button
            className="chip"
            onClick={() => {
              paused.current = true
              report('完成当前画面后暂停')
            }}
          >
            暂停
          </button>
        )}
        <span role="status">
          已索引 {frames?.size || 0} 个画面　{status}
        </span>
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void find()
        }}
      >
        <input
          type="search"
          className="flex-1"
          value={input}
          onChange={(e) => change(e.target.value)}
          placeholder="描述视频画面，比如 小狗在草地上奔跑"
        />
        <button disabled={searching || !frames?.size} className="chip primary">
          {searching ? '搜索中…' : '搜索视频'}
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {play && (
        <div className="space-y-2">
          <button className="chip" onClick={() => show(undefined)}>
            关闭播放
          </button>
          <video
            key={play.url}
            src={play.url}
            controls
            autoPlay
            muted
            className="w-full rounded-xl bg-black max-h-80"
            onLoadedMetadata={(e) => {
              e.currentTarget.currentTime = play.sec
            }}
          />
        </div>
      )}
      <div className="discover-grid">
        {sorted.slice(0, limit).map((f) => (
          <button
            className="text-left text-xs overflow-hidden"
            key={f.file + f.sec}
            onClick={() => preview(f)}
          >
            <img className="rounded-xl aspect-video w-full object-cover mb-1" src={f.thumb} alt={f.name} />
            <span className="block truncate">
              {timestamp(f.sec)} · {f.name}
            </span>
          </button>
        ))}
      </div>
      {sorted.length > limit && (
        <button className="chip" onClick={() => more(limit + 40)}>
          显示更多
        </button>
      )}
    </>
  )
}
