import { useEffect } from 'react'
import type { DoujiaoSDK } from '@doujiao/plugin-sdk'

// Face analysis and visual indexing can overlap. Release the host override only
// once both are done. Coalesce effect cleanups/remounts within one React commit.
export class AlbumAnalysisActivity {
  private holders = 0
  private published = false
  private scheduled = false
  private idleListeners = new Set<() => void>()
  private publish: (active: boolean) => void

  constructor(publish: (active: boolean) => void) { this.publish = publish }
  get active() { return this.holders > 0 }

  acquire(): () => void {
    this.holders++
    this.changed()
    let released = false
    return () => {
      if (released) return
      released = true
      this.holders--
      this.changed()
    }
  }

  whenIdle(fn: () => void) {
    this.idleListeners.add(fn)
    this.changed()
    return () => this.idleListeners.delete(fn)
  }

  private changed() {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (this.active !== this.published) {
        this.published = this.active
        this.publish(this.active)
      }
      if (!this.active) {
        for (const fn of this.idleListeners) {
          this.idleListeners.delete(fn)
          fn()
        }
      }
    })
  }
}

export const albumAnalysis = new AlbumAnalysisActivity(active => {
  const sdk = (window as Window & { doujiaoSDK?: DoujiaoSDK }).doujiaoSDK
  void sdk?.lifecycle?.setAlbumAnalysisActive?.(active)?.catch(() => {
    // An older host can still run the index with its default scheduling.
  })
})

export function useAlbumAnalysisActivity(active: boolean) {
  useEffect(() => { if (active) return albumAnalysis.acquire() }, [active])
}

// Returning to the same mounted folder should not cancel its preview queue and
// pause face analysis for another full SMB listing. A new folder takes priority.
export function onAlbumViewShown(activity: AlbumAnalysisActivity, directory: string,
  getDirectory: () => Promise<string>, refresh: (changedDirectory?: string) => void) {
  let current = 0
  let cancel: (() => void) | undefined
  let refreshing = false
  const start = (changedDirectory?: string) => {
    if (!refreshing) { refreshing = true; refresh(changedDirectory) }
  }
  return {
    async notify() {
      const request = ++current
      cancel?.()
      if (refreshing) return
      let next: string | undefined
      try { next = await getDirectory() } catch { /* refresh reports the directory error */ }
      if (request !== current) return
      if (next && next !== directory) start(next)
      else if (next === directory && activity.active) cancel = activity.whenIdle(start)
      else start()
    },
    dispose() { current++; cancel?.() }
  }
}
