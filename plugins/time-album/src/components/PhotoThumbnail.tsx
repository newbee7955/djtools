import React, { createContext, useContext, useEffect, useRef, useState } from 'react'
import type { PhotoItem } from '../types/album'
import type { LocalThumbnailQueue } from '../lib/local-thumbnail-queue'

export const ThumbnailQueueContext = createContext<LocalThumbnailQueue | null>(null)

export const PhotoThumbnail = React.memo(function PhotoThumbnail({
  photo, memory = false, slide = false, alt = photo.name
}: { photo: PhotoItem; memory?: boolean; slide?: boolean; alt?: string }) {
  const queue = useContext(ThumbnailQueueContext)
  const placeholder = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState<string>()
  const src = photo.thumbnailUrl || photo.dataUrl
  useEffect(() => {
    if (!src && placeholder.current) return queue?.observe(placeholder.current)
  }, [queue, photo.id, src])

  if (src && src !== failed) {
    return (
      <img src={src} alt={alt} loading={memory ? 'eager' : 'lazy'}
        onError={() => setFailed(src)}
        className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105" />
    )
  }
  const unavailable = !!failed || photo.previewFailed
  return (
    <div ref={placeholder} data-photo-id={photo.id} data-memory={memory || undefined} data-slide={slide || undefined}
      role="img" aria-label={alt} title={unavailable ? '暂时无法预览，点击查看原图' : '正在加载缩略图'}
      className="w-full h-full flex items-center justify-center bg-slate-400/10 text-slate-400">
      <svg aria-hidden="true" className="w-6 h-6"
        viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="3" y="4" width="18" height="16" rx="3" />
        <circle cx="9" cy="9" r="1.5" />
        <path d="m4 17 4-4 3 3 5-6 5 6" />
        {unavailable && <path d="m3 3 18 18" />}
      </svg>
    </div>
  )
})
