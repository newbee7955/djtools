import type { PhotoItem } from '../types/album'

// A photo can be visible twice, in the timeline and in the memories strip.
// Track the elements separately, but dispatch each photo only once per scan.
export class LocalThumbnailQueue {
  private pending = new Map<string, PhotoItem>()
  private visible = new Map<HTMLElement, string>()
  private active = 0
  private stopped = false
  private background = false
  private timer?: number
  private readonly read: (photo: PhotoItem) => Promise<void>
  private readonly observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const node = entry.target as HTMLElement
      if (entry.isIntersecting && node.isConnected) this.visible.set(node, node.dataset.photoId!)
      else this.visible.delete(node)
    }
    this.pump()
  })

  constructor(read: (photo: PhotoItem) => Promise<void>) {
    this.read = read
  }

  observe(node: HTMLElement) {
    this.observer.observe(node)
    return () => {
      this.observer.unobserve(node)
      this.visible.delete(node)
    }
  }

  add(items: PhotoItem[]) {
    if (this.stopped || !items.length) return
    for (const photo of items) this.pending.set(photo.id, photo)
    this.pump()
    // Wait for the first visibility report before committing any SMB reads.
    if (this.timer === undefined && !this.background) {
      this.timer = window.setTimeout(() => {
        this.background = true
        this.pump()
      }, 350)
    }
  }

  private next() {
    let grid: PhotoItem | undefined
    let memory: PhotoItem | undefined
    for (const [node, id] of this.visible) {
      const item = this.pending.get(id)
      if (!item) continue
      if (node.dataset.slide) return item
      if (node.dataset.memory) memory ??= item
      grid ??= item
    }
    // Reserve capacity for a newly visible row while warming the cache offscreen.
    if (memory || grid || !this.background || this.active > 0) return memory ?? grid
    return this.pending.values().next().value
  }

  private pump() {
    while (!this.stopped && this.active < 2) {
      const photo = this.next()
      if (!photo) return
      this.pending.delete(photo.id)
      this.active++
      void this.read(photo).finally(() => {
        this.active--
        this.pump()
      })
    }
  }

  dispose() {
    this.stopped = true
    window.clearTimeout(this.timer)
    this.observer.disconnect()
    this.pending.clear()
    this.visible.clear()
  }
}
