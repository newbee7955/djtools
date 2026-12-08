/**
 * Pure viewport math for the album photo viewer (wheel zoom + drag pan).
 * Kept framework-free so it can be unit-tested with plain `node --test`.
 */

export const VIEWER_MIN_SCALE = 0.5
export const VIEWER_MAX_SCALE = 5
export const VIEWER_PAN_MARGIN = 40

export interface ViewerViewport {
  scale: number
  x: number
  y: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Clamp a scale into the supported viewer range. */
export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1
  return clamp(scale, VIEWER_MIN_SCALE, VIEWER_MAX_SCALE)
}

/**
 * Exponential wheel-zoom factor. Wheel down (`deltaY > 0`) zooms out,
 * wheel up zooms in. `deltaMode === 1` means line scrolling (Firefox).
 */
export function wheelZoomFactor(deltaY: number, deltaMode: number): number {
  const unit = deltaMode === 1 ? 0.05 : 0.0015
  const factor = Math.exp(-deltaY * unit)
  if (!Number.isFinite(factor) || factor <= 0) return 1
  return factor
}

/**
 * Zoom around the cursor point. `cursorX/cursorY` are relative to the
 * container center, so the content point under the cursor stays put.
 */
export function zoomAtCursor(
  viewport: ViewerViewport,
  cursorX: number,
  cursorY: number,
  factor: number
): ViewerViewport {
  if (!Number.isFinite(factor) || factor <= 0) return viewport
  const scale = clampScale(viewport.scale * factor)
  if (scale === viewport.scale) return viewport
  const k = scale / viewport.scale
  return {
    scale,
    x: cursorX - (cursorX - viewport.x) * k,
    y: cursorY - (cursorY - viewport.y) * k
  }
}

/**
 * Clamp pan offsets so the image can't be dragged away. When the scaled
 * content is smaller than the container the offset snaps to 0.
 */
export function clampViewport(
  viewport: ViewerViewport,
  containerW: number,
  containerH: number,
  contentW: number,
  contentH: number
): ViewerViewport {
  const overflowX = contentW * viewport.scale - containerW
  const overflowY = contentH * viewport.scale - containerH
  const halfX = overflowX > 0 ? overflowX / 2 + VIEWER_PAN_MARGIN : 0
  const halfY = overflowY > 0 ? overflowY / 2 + VIEWER_PAN_MARGIN : 0
  const x = clamp(viewport.x, -halfX, halfX)
  const y = clamp(viewport.y, -halfY, halfY)
  return {
    scale: viewport.scale,
    // Normalize -0 (Math.min/max can produce it at zero bounds) to +0
    x: x === 0 ? 0 : x,
    y: y === 0 ? 0 : y
  }
}
