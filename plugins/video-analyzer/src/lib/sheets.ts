/** 分镜拼图布局与绘制（纯计算部分不依赖 DOM，便于单测） */

export interface SheetFrameInput {
  dataUrl: string
  timestamp: number
}

export interface SheetLayout {
  cols: number
  tileW: number
  tileH: number
  orientation: 'landscape' | 'portrait' | 'square'
}

export interface ContainRect {
  dx: number
  dy: number
  dw: number
  dh: number
}

function formatClockLocal(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`
}

/** 根据样例帧宽高比选择拼图格尺寸与列数，避免竖屏视频被强行压扁 */
export function computeSheetLayout(sampleWidth: number, sampleHeight: number): SheetLayout {
  if (sampleWidth > 0 && sampleHeight > 0) {
    const ratio = sampleWidth / sampleHeight
    if (ratio < 0.85) {
      return { cols: 4, tileW: 270, tileH: 480, orientation: 'portrait' }
    }
    if (ratio <= 1.15) {
      return { cols: 4, tileW: 360, tileH: 360, orientation: 'square' }
    }
  }
  return { cols: 3, tileW: 480, tileH: 270, orientation: 'landscape' }
}

/** 按比例缩放并居中落入目标格内，杜绝拉伸变形 */
export function computeContainRect(
  srcW: number,
  srcH: number,
  boxX: number,
  boxY: number,
  boxW: number,
  boxH: number
): ContainRect {
  if (srcW <= 0 || srcH <= 0 || boxW <= 0 || boxH <= 0) {
    return { dx: boxX, dy: boxY, dw: boxW, dh: boxH }
  }
  const scale = Math.min(boxW / srcW, boxH / srcH)
  const dw = Math.max(1, Math.round(srcW * scale))
  const dh = Math.max(1, Math.round(srcH * scale))
  return {
    dx: boxX + Math.floor((boxW - dw) / 2),
    dy: boxY + Math.floor((boxH - dh) / 2),
    dw,
    dh
  }
}

/** 每格左上角烧录标签：全局序号 + 源视频时间码（与提示词中的关键帧列表一一对应） */
export function formatTileBadge(globalIndex: number, timestamp: number): string {
  return `#${String(globalIndex + 1).padStart(2, '0')} ${formatClockLocal(timestamp)}`
}

/** 按均匀位置抽稀至最多 maxCount 项，首尾帧均保留 */
export function sampleEvenly<T>(items: readonly T[], maxCount: number): T[] {
  if (maxCount <= 0 || items.length === 0) return []
  if (items.length <= maxCount) return [...items]
  if (maxCount === 1) return [items[0]]
  const result: T[] = []
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.round((i * (items.length - 1)) / (maxCount - 1))
    result.push(items[idx])
  }
  return result
}

export function defaultPerSheet(frameCount: number, orientation: SheetLayout['orientation']): number {
  if (orientation === 'portrait') return 12
  if (orientation === 'square') return 16
  return frameCount > 48 ? 12 : 24
}

async function decodeBitmap(dataUrl: string): Promise<ImageBitmap | null> {
  try {
    const blob = await (await fetch(dataUrl)).blob()
    return await createImageBitmap(blob)
  } catch {
    return null
  }
}

function drawBadge(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  tileW: number,
  label: string
): void {
  const fontSize = tileW <= 300 ? 15 : 18
  const padX = 8
  const padY = 4
  const margin = 6
  ctx.save()
  ctx.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
  ctx.textBaseline = 'top'
  const textW = Math.ceil(ctx.measureText(label).width)
  const boxW = textW + padX * 2
  const boxH = fontSize + padY * 2
  ctx.fillStyle = 'rgba(15, 23, 42, 0.84)'
  ctx.fillRect(x + margin, y + margin, boxW, boxH)
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)'
  ctx.lineWidth = 1
  ctx.strokeRect(x + margin + 0.5, y + margin + 0.5, boxW - 1, boxH - 1)
  ctx.fillStyle = '#f8fafc'
  ctx.fillText(label, x + margin + padX, y + margin + padY)
  ctx.restore()
}

export interface BuildSheetsOptions {
  perSheet?: number
  quality?: number
  maxBytes?: number
}

/**
 * 将关键帧拼成宫格图，每格左上角烧录 `#序号 时间码`，并自适应横屏/竖屏比例。
 * 若总 base64 体积超出 maxBytes，会自动降低 JPEG 质量重编码，避免触发宿主/供应商上限。
 */
export async function buildSheets(
  frames: readonly SheetFrameInput[],
  options: BuildSheetsOptions = {}
): Promise<{ sheets: string[]; layout: SheetLayout; perSheet: number }> {
  let layout = computeSheetLayout(0, 0)
  if (frames.length === 0) return { sheets: [], layout, perSheet: 24 }

  // 探测第一张可读帧的尺寸以确定横/竖屏布局
  let firstBitmap: ImageBitmap | null = null
  let firstIndex = -1
  for (let i = 0; i < frames.length; i++) {
    const bmp = await decodeBitmap(frames[i].dataUrl)
    if (bmp) {
      layout = computeSheetLayout(bmp.width, bmp.height)
      firstBitmap = bmp
      firstIndex = i
      break
    }
  }

  const perSheet = options.perSheet ?? defaultPerSheet(frames.length, layout.orientation)
  const { cols, tileW, tileH } = layout

  const renderAtQuality = async (quality: number, reuseFirst: ImageBitmap | null): Promise<string[]> => {
    const sheets: string[] = []
    let pendingFirst = reuseFirst
    try {
      for (let start = 0; start < frames.length; start += perSheet) {
        const chunk = frames.slice(start, start + perSheet)
        const rows = Math.ceil(chunk.length / cols)
        const canvas = document.createElement('canvas')
        canvas.width = cols * tileW
        canvas.height = rows * tileH
        const ctx = canvas.getContext('2d')
        if (!ctx) return sheets
        ctx.fillStyle = '#0f172a'
        ctx.fillRect(0, 0, canvas.width, canvas.height)

        for (let i = 0; i < chunk.length; i++) {
          const globalIndex = start + i
          const x = (i % cols) * tileW
          const y = Math.floor(i / cols) * tileH
          let bitmap: ImageBitmap | null = null
          if (pendingFirst && globalIndex === firstIndex) {
            bitmap = pendingFirst
            pendingFirst = null
          } else {
            bitmap = await decodeBitmap(chunk[i].dataUrl)
          }
          try {
            if (bitmap) {
              const rect = computeContainRect(bitmap.width, bitmap.height, x, y, tileW, tileH)
              ctx.drawImage(bitmap, rect.dx, rect.dy, rect.dw, rect.dh)
            }
          } finally {
            bitmap?.close?.()
          }
          ctx.strokeStyle = '#1e293b'
          ctx.lineWidth = 1
          ctx.strokeRect(x + 0.5, y + 0.5, tileW - 1, tileH - 1)
          drawBadge(ctx, x, y, tileW, formatTileBadge(globalIndex, chunk[i].timestamp))
        }
        sheets.push(canvas.toDataURL('image/jpeg', quality))
      }
    } finally {
      pendingFirst?.close?.()
    }
    return sheets
  }

  let quality = options.quality ?? 0.82
  let sheets = await renderAtQuality(quality, firstBitmap)
  firstBitmap = null

  const maxBytes = options.maxBytes
  if (maxBytes && maxBytes > 0) {
    const totalSize = () => sheets.reduce((sum, url) => sum + url.length, 0)
    for (const fallbackQuality of [0.68, 0.55]) {
      if (totalSize() <= maxBytes) break
      if (fallbackQuality >= quality) continue
      quality = fallbackQuality
      sheets = await renderAtQuality(quality, null)
    }
  }

  return { sheets, layout, perSheet }
}
