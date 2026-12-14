import React, { useCallback, useEffect, useRef, useState } from 'react'

export interface SheetLightboxProps {
  images: readonly string[]
  labels?: readonly string[]
  index: number
  onIndexChange: (nextIndex: number) => void
  onClose: () => void
}

const MIN_SCALE = 0.25
const MAX_SCALE = 4
const BUTTON_ZOOM_FACTOR = 1.25
const WHEEL_ZOOM_FACTOR = 1.15
const STAGE_PADDING_PX = 32

function clampScale(value: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number(value.toFixed(3))))
}

function computeFitScale(
  stage: HTMLElement | null,
  naturalSize: { width: number; height: number } | null
): number {
  if (!stage || !naturalSize || naturalSize.width <= 0 || naturalSize.height <= 0) return 1
  const availW = Math.max(1, stage.clientWidth - STAGE_PADDING_PX)
  const availH = Math.max(1, stage.clientHeight - STAGE_PADDING_PX)
  return Math.min(1, availW / naturalSize.width, availH / naturalSize.height)
}

/** 分镜拼图全屏预览灯箱，支持适应窗口、1:1 原图、滚轮缩放、拖拽平移与键盘切换 */
export default function SheetLightbox({
  images,
  labels,
  index,
  onIndexChange,
  onClose
}: SheetLightboxProps): JSX.Element | null {
  const safeIndex = Math.max(0, Math.min(index, images.length - 1))
  const src = images[safeIndex]
  const rawLabel = labels?.[safeIndex] ?? ''
  const fileName = rawLabel ? rawLabel.replace(/\\/g, '/').split('/').pop() || '' : ''

  const [mode, setMode] = useState<'fit' | 'scale'>('fit')
  const [scale, setScale] = useState(1)
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null)
  const [fitScale, setFitScale] = useState(1)
  const [isDragging, setIsDragging] = useState(false)

  const stageRef = useRef<HTMLDivElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const modeRef = useRef(mode)
  const scaleRef = useRef(scale)
  const fitScaleRef = useRef(fitScale)
  const suppressBackdropCloseRef = useRef(false)
  const dragCleanupRef = useRef<(() => void) | null>(null)

  modeRef.current = mode
  scaleRef.current = scale
  fitScaleRef.current = fitScale

  useEffect(() => {
    setMode('fit')
    setScale(1)
    setIsDragging(false)
    dragCleanupRef.current?.()
    dragCleanupRef.current = null

    const img = imgRef.current
    if (img && img.complete && img.naturalWidth > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight })
    } else {
      setNaturalSize(null)
    }
  }, [safeIndex, src])

  useEffect(() => {
    const updateFit = () => {
      setFitScale(computeFitScale(stageRef.current, naturalSize))
    }
    updateFit()
    window.addEventListener('resize', updateFit)
    return () => window.removeEventListener('resize', updateFit)
  }, [naturalSize, src])

  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prevOverflow
      dragCleanupRef.current?.()
      dragCleanupRef.current = null
    }
  }, [])

  const zoomBy = useCallback((factor: number) => {
    const base = modeRef.current === 'scale' ? scaleRef.current : fitScaleRef.current
    const next = clampScale(base * factor)
    setMode('scale')
    setScale(next)
  }, [])

  const zoomToFit = useCallback(() => {
    setMode('fit')
  }, [])

  const zoomToOriginal = useCallback(() => {
    setMode('scale')
    setScale(1)
    window.requestAnimationFrame(() => {
      const stage = stageRef.current
      if (!stage) return
      stage.scrollLeft = Math.max(0, (stage.scrollWidth - stage.clientWidth) / 2)
      stage.scrollTop = 0
    })
  }, [])

  const toggleFitAndOriginal = useCallback(() => {
    if (modeRef.current === 'fit') {
      zoomToOriginal()
    } else {
      zoomToFit()
    }
  }, [zoomToFit, zoomToOriginal])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return
      event.preventDefault()
      zoomBy(event.deltaY < 0 ? WHEEL_ZOOM_FACTOR : 1 / WHEEL_ZOOM_FACTOR)
    }
    stage.addEventListener('wheel', handleWheel, { passive: false })
    return () => stage.removeEventListener('wheel', handleWheel)
  }, [src, zoomBy])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      } else if (event.key === 'ArrowLeft') {
        if (safeIndex > 0) {
          event.preventDefault()
          onIndexChange(safeIndex - 1)
        }
      } else if (event.key === 'ArrowRight') {
        if (safeIndex < images.length - 1) {
          event.preventDefault()
          onIndexChange(safeIndex + 1)
        }
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomBy(BUTTON_ZOOM_FACTOR)
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault()
        zoomBy(1 / BUTTON_ZOOM_FACTOR)
      } else if (event.key === '0') {
        event.preventDefault()
        zoomToFit()
      } else if (event.key === '1') {
        event.preventDefault()
        zoomToOriginal()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [images.length, onClose, onIndexChange, safeIndex, zoomBy, zoomToFit, zoomToOriginal])

  if (!src) return null

  const displayScale = mode === 'scale' ? scale : fitScale
  const isOriginalActive = mode === 'scale' && Math.abs(scale - 1) < 0.01
  const hasPrev = safeIndex > 0
  const hasNext = safeIndex < images.length - 1

  const handleStageMouseDown = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || mode !== 'scale') return
    const stage = stageRef.current
    if (!stage) return
    const overflows = stage.scrollWidth > stage.clientWidth || stage.scrollHeight > stage.clientHeight
    if (!overflows) return

    event.preventDefault()
    dragCleanupRef.current?.()

    const startX = event.clientX
    const startY = event.clientY
    const startLeft = stage.scrollLeft
    const startTop = stage.scrollTop
    let moved = false
    setIsDragging(true)

    const onMouseMove = (moveEvent: MouseEvent) => {
      const dx = moveEvent.clientX - startX
      const dy = moveEvent.clientY - startY
      if (!moved && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
        moved = true
      }
      stage.scrollLeft = startLeft - dx
      stage.scrollTop = startTop - dy
    }

    const cleanup = () => {
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
      dragCleanupRef.current = null
      setIsDragging(false)
    }

    const onMouseUp = () => {
      if (moved) {
        suppressBackdropCloseRef.current = true
      }
      cleanup()
    }

    dragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
  }

  const handleStageClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (suppressBackdropCloseRef.current) {
      suppressBackdropCloseRef.current = false
      return
    }
    if (event.target === stageRef.current) {
      onClose()
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`分镜拼图 ${safeIndex + 1}`}
      className="fixed inset-0 z-50 flex flex-col bg-slate-950/90 backdrop-blur-sm"
    >
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-800 bg-slate-900/95">
        <div className="flex items-center gap-3 min-w-0 text-xs">
          <span className="font-semibold text-slate-100 shrink-0">
            分镜拼图 {safeIndex + 1} / {images.length}
          </span>
          {fileName && (
            <span
              title={rawLabel}
              className="font-mono text-[11px] text-slate-400 truncate max-w-[260px]"
            >
              {fileName}
            </span>
          )}
          {naturalSize && (
            <span className="font-mono text-[11px] text-slate-500 shrink-0">
              {naturalSize.width} × {naturalSize.height}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="flex items-center rounded-lg border border-slate-700 bg-slate-800/80 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={zoomToFit}
              className={`px-2 py-1 rounded transition-colors ${
                mode === 'fit'
                  ? 'bg-emerald-600 text-white font-medium'
                  : 'text-slate-300 hover:bg-slate-700'
              }`}
              title="适应窗口 (快捷键 0)"
            >
              适应窗口
            </button>
            <button
              type="button"
              onClick={zoomToOriginal}
              className={`px-2 py-1 rounded transition-colors ${
                isOriginalActive
                  ? 'bg-emerald-600 text-white font-medium'
                  : 'text-slate-300 hover:bg-slate-700'
              }`}
              title="查看 1:1 原图 (快捷键 1)"
            >
              1:1 原图
            </button>
            <span className="mx-1 h-3.5 w-px bg-slate-700" />
            <button
              type="button"
              onClick={() => zoomBy(1 / BUTTON_ZOOM_FACTOR)}
              className="px-2 py-1 rounded text-slate-300 hover:bg-slate-700 transition-colors"
              title="缩小 (快捷键 -)"
            >
              -
            </button>
            <span className="px-1.5 font-mono text-slate-200 min-w-[3.2rem] text-center">
              {Math.round(displayScale * 100)}%
            </span>
            <button
              type="button"
              onClick={() => zoomBy(BUTTON_ZOOM_FACTOR)}
              className="px-2 py-1 rounded text-slate-300 hover:bg-slate-700 transition-colors"
              title="放大 (快捷键 +)"
            >
              +
            </button>
          </div>

          {images.length > 1 && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!hasPrev}
                onClick={() => onIndexChange(safeIndex - 1)}
                className="px-2.5 py-1 rounded-lg border border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white text-[11px] disabled:opacity-40 disabled:cursor-not-allowed"
              >
                上一张
              </button>
              <button
                type="button"
                disabled={!hasNext}
                onClick={() => onIndexChange(safeIndex + 1)}
                className="px-2.5 py-1 rounded-lg border border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white text-[11px] disabled:opacity-40 disabled:cursor-not-allowed"
              >
                下一张
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px]"
          >
            关闭
          </button>
        </div>
      </div>

      <div className="relative flex-1 min-h-0 flex">
        <div
          ref={stageRef}
          onMouseDown={handleStageMouseDown}
          onClick={handleStageClick}
          className={
            mode === 'fit'
              ? 'flex-1 min-h-0 overflow-hidden flex items-center justify-center p-4 select-none'
              : `flex-1 min-h-0 overflow-auto flex p-4 select-none ${isDragging ? 'cursor-grabbing' : 'cursor-grab'}`
          }
        >
          <img
            ref={imgRef}
            src={src}
            alt={`分镜拼图 ${safeIndex + 1}`}
            draggable={false}
            onLoad={(event) => {
              const target = event.currentTarget
              if (target.naturalWidth > 0 && target.naturalHeight > 0) {
                setNaturalSize({ width: target.naturalWidth, height: target.naturalHeight })
              }
            }}
            onDoubleClick={toggleFitAndOriginal}
            style={
              mode === 'scale' && naturalSize
                ? {
                    width: Math.round(naturalSize.width * scale),
                    height: Math.round(naturalSize.height * scale)
                  }
                : undefined
            }
            className={
              mode === 'fit'
                ? 'max-w-full max-h-full w-auto h-auto object-contain rounded border border-slate-800 bg-slate-950 shadow-2xl cursor-zoom-in'
                : 'm-auto shrink-0 max-w-none rounded border border-slate-800 bg-slate-950 shadow-2xl'
            }
          />
        </div>

        {images.length > 1 && hasPrev && (
          <button
            type="button"
            onClick={() => onIndexChange(safeIndex - 1)}
            aria-label="上一张"
            className="absolute left-3 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full border border-slate-700/80 bg-slate-900/80 hover:bg-slate-800 text-slate-200 flex items-center justify-center text-lg shadow-lg transition-colors"
          >
            ‹
          </button>
        )}

        {images.length > 1 && hasNext && (
          <button
            type="button"
            onClick={() => onIndexChange(safeIndex + 1)}
            aria-label="下一张"
            className="absolute right-3 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full border border-slate-700/80 bg-slate-900/80 hover:bg-slate-800 text-slate-200 flex items-center justify-center text-lg shadow-lg transition-colors"
          >
            ›
          </button>
        )}
      </div>

      <div className="shrink-0 px-4 py-1.5 border-t border-slate-800/80 bg-slate-900/90 text-center text-[11px] text-slate-400">
        滚轮缩放 · 双击切换 1:1 原图 · 放大后可拖拽平移{images.length > 1 ? ' · ←/→ 切换拼图' : ''} · 点击空白处或按 Esc 关闭
      </div>
    </div>
  )
}
