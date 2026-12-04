import { useEffect, useMemo, useRef, useState } from 'react'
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
  enabled = true,
  scanFailed = false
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
  const latest = useRef({ photos, analyze, running })
  latest.current = { photos, analyze, running }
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
    if (!enabled || !items) return
    let disposed = false
    let busy = false
    let timer: number | undefined
    const schedule = (delay: number) => {
      if (!disposed && latest.current.running && !busy && timer === undefined)
        timer = window.setTimeout(tick, delay)
    }
    const tick = async () => {
      timer = undefined
      if (!latest.current.running || disposed) return
      const p = latest.current.photos.find((x) => (x.thumbnailUrl || x.dataUrl) && !items.has(photoKey(x)))
      if (!p) return
      busy = true
      try {
        const key = photoKey(p)
        const value = await latest.current.analyze(p)
        if (disposed) return
        await persist(scope, key, value)
        if (disposed) return
        items.set(key, value)
        refresh((v) => v + 1)
      } catch (err) {
        if (!disposed && latest.current.running) {
          setError(p.name + ' · ' + String(err))
          run(false)
        }
        return
      } finally {
        busy = false
      }
      schedule(60)
    }
    // Pausing stops dispatch. Leave the single in-flight inference attached so its
    // durable result updates the count even if the user pauses and resumes midway.
    wake.current = () => schedule(60)
    schedule(150)
    return () => {
      disposed = true
      wake.current = undefined
      window.clearTimeout(timer)
    }
  }, [scope, items, enabled])
  useEffect(() => { wake.current?.() }, [photos, running])
  const { count, waiting, unavailable } = useMemo(() => {
    let count = 0, waiting = 0, unavailable = 0
    for (const p of photos) {
      if (items?.has(photoKey(p))) count++
      else if (!p.thumbnailUrl && !p.dataUrl) {
        if (p.previewFailed || scanFailed) unavailable++
        else waiting++
      }
    }
    return { count, waiting, unavailable }
  }, [photos, items, revision, scanFailed])
  const remaining = photos.length - count - unavailable
  const active = enabled && running && !!items && !error && remaining > 0
  return { items, count, waiting, unavailable, remaining, active, error, running, run, revision }
}
