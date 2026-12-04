import { useEffect, useRef, useState } from 'react'
import type { PhotoItem } from '../types/album'
import { photoKey } from './discovery'
import { readFeatures, persist } from './visual'
import { modelStatus } from './model-status'

// One in-flight item per task. Persist before reporting progress so closing the view
// or restarting the app never discards a completed batch.
export function useFeatureIndex<T>(
  scope: string,
  photos: PhotoItem[],
  analyze: (p: PhotoItem) => Promise<T>,
  enabled = true
) {
  const group = scope.startsWith('vision-v1:') ? 'vision' : scope.startsWith('ocr-v1:') ? 'ocr' : undefined
  const [running, setRunning] = useState(() => !group && localStorage.getItem(scope) === 'on')
  const manual = useRef(false)
  useEffect(() => {
    if (!group || localStorage.getItem(scope) !== 'on') return
    let canceled = false
    void modelStatus(group).then(status => {
      // A saved indexing preference must never prompt to download on startup.
      if (!canceled && !manual.current && status?.ready) setRunning(true)
    })
    return () => { canceled = true }
  }, [scope, group])
  const [items, setItems] = useState<Map<string, T>>()
  const [error, setError] = useState('')
  const [revision, refresh] = useState(0)
  const wake = useRef<() => void>()
  useEffect(() => {
    wake.current?.()
  }, [photos])
  const latest = useRef({ photos, analyze })
  latest.current = { photos, analyze }
  function run(next: boolean) {
    manual.current = true
    localStorage.setItem(scope, next ? 'on' : 'off')
    setRunning(next)
    if (next) setError('')
  }
  useEffect(() => {
    if (!enabled || items || (!running && !photos.length)) return
    let disposed = false
    readFeatures<T>(scope)
      .then((data) => {
        if (!disposed) setItems(data)
      })
      .catch((err) => {
        if (!disposed) {
          setError(String(err))
          run(false)
        }
      })
    return () => {
      disposed = true
    }
  }, [enabled, scope, running, items, !!photos.length])
  useEffect(() => {
    if (!running || !enabled || !items) return
    let disposed = false,
      timer: number
    const tick = async () => {
      const p = latest.current.photos.find((x) => (x.thumbnailUrl || x.dataUrl) && !items.has(photoKey(x)))
      if (!p) {
        wake.current = () => {
          wake.current = undefined
          timer = window.setTimeout(tick, 60)
        }
        return
      }
      try {
        const key = photoKey(p)
        const value = await latest.current.analyze(p)
        await persist(scope, key, value)
        items.set(key, value)
        if (!disposed) refresh((v) => v + 1)
      } catch (err) {
        if (!disposed) {
          setError(p.name + ' · ' + String(err))
          run(false)
        }
        return
      }
      if (!disposed) timer = window.setTimeout(tick, 60)
    }
    timer = window.setTimeout(tick, 150)
    return () => {
      disposed = true
      wake.current = undefined
      window.clearTimeout(timer)
    }
  }, [scope, items, running, enabled])
  const count = items ? photos.reduce((n, p) => n + Number(items.has(photoKey(p))), 0) : 0
  return { items, count, error, running, run, revision }
}
