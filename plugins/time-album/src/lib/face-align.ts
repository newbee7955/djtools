/**
 * Pure-math utilities for InsightFace SCRFD (det_500m) decoding,
 * 5-point Umeyama similarity alignment to 112x112, and ArcFace L2 normalization.
 */

export type Point2D = readonly [number, number]

export interface FaceBox {
  x: number
  y: number
  width: number
  height: number
}

export interface RawFaceDetection {
  box: FaceBox
  landmarks: [Point2D, Point2D, Point2D, Point2D, Point2D]
  score: number
}

export interface TensorLike {
  dims: readonly number[]
  data: Float32Array | ArrayLike<number>
}

/** Standard ArcFace 112x112 canonical 5-point reference landmarks. */
export const ARCFACE_REF_LANDMARKS: readonly [Point2D, Point2D, Point2D, Point2D, Point2D] = [
  [38.2946, 51.6963], // left eye
  [73.5318, 51.5014], // right eye
  [56.0252, 71.7366], // nose tip
  [41.5493, 92.3655], // left mouth corner
  [70.7299, 92.2041]  // right mouth corner
]

export const ARCFACE_INPUT_SIZE = 112
export const SCRFD_INPUT_SIZE = 640
const SCRFD_STRIDES = [8, 16, 32] as const
const SCRFD_NUM_ANCHORS = 2

/**
 * Solve closed-form 2D similarity transform mapping dst -> src (or src -> dst):
 *   x' = a * x - b * y + tx
 *   y' = b * x + a * y + ty
 * minimizing sum_i || T(from[i]) - to[i] ||^2.
 */
export function estimateSimilarityTransform(
  from: readonly Point2D[],
  to: readonly Point2D[]
): { a: number; b: number; tx: number; ty: number } {
  const n = Math.min(from.length, to.length)
  if (n < 2) return { a: 1, b: 0, tx: 0, ty: 0 }

  let mx = 0, my = 0, ux = 0, uy = 0
  for (let i = 0; i < n; i++) {
    mx += from[i][0]
    my += from[i][1]
    ux += to[i][0]
    uy += to[i][1]
  }
  mx /= n
  my /= n
  ux /= n
  uy /= n

  let denom = 0
  let numA = 0
  let numB = 0
  for (let i = 0; i < n; i++) {
    const dx = from[i][0] - mx
    const dy = from[i][1] - my
    const ex = to[i][0] - ux
    const ey = to[i][1] - uy
    denom += dx * dx + dy * dy
    numA += dx * ex + dy * ey
    numB += dx * ey - dy * ex
  }

  if (denom < 1e-8) {
    return { a: 1, b: 0, tx: ux - mx, ty: uy - my }
  }

  const a = numA / denom
  const b = numB / denom
  const tx = ux - (a * mx - b * my)
  const ty = uy - (b * mx + a * my)
  return { a, b, tx, ty }
}

/**
 * Warp a detected face from an RGBA image buffer to a 112x112 RGB NCHW Float32 tensor
 * normalized with (pixel - 127.5) / 127.5 (official InsightFace ArcFace preprocessing).
 */
export function warpFaceToArcFaceTensor(
  rgba: Uint8ClampedArray,
  imgWidth: number,
  imgHeight: number,
  landmarks: readonly Point2D[]
): Float32Array {
  // Estimate inverse mapping directly: canonical 112x112 dst -> source canvas coords
  const { a, b, tx, ty } = estimateSimilarityTransform(ARCFACE_REF_LANDMARKS, landmarks)
  const size = ARCFACE_INPUT_SIZE
  const planeSize = size * size
  const tensor = new Float32Array(3 * planeSize)
  const invNorm = 1 / 127.5

  for (let y = 0; y < size; y++) {
    const rowOffset = y * size
    const baseSrcX = -b * y + tx
    const baseSrcY = a * y + ty
    for (let x = 0; x < size; x++) {
      const sx = a * x + baseSrcX
      const sy = b * x + baseSrcY

      const x0 = Math.floor(sx)
      const y0 = Math.floor(sy)
      const fx = sx - x0
      const fy = sy - y0

      const cx0 = x0 < 0 ? 0 : x0 >= imgWidth ? imgWidth - 1 : x0
      const cy0 = y0 < 0 ? 0 : y0 >= imgHeight ? imgHeight - 1 : y0
      const cx1 = x0 + 1 < 0 ? 0 : x0 + 1 >= imgWidth ? imgWidth - 1 : x0 + 1
      const cy1 = y0 + 1 < 0 ? 0 : y0 + 1 >= imgHeight ? imgHeight - 1 : y0 + 1

      const w00 = (1 - fx) * (1 - fy)
      const w10 = fx * (1 - fy)
      const w01 = (1 - fx) * fy
      const w11 = fx * fy

      const i00 = (cy0 * imgWidth + cx0) * 4
      const i10 = (cy0 * imgWidth + cx1) * 4
      const i01 = (cy1 * imgWidth + cx0) * 4
      const i11 = (cy1 * imgWidth + cx1) * 4

      const r = rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11
      const g = rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11
      const bl = rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11

      const dstIdx = rowOffset + x
      tensor[dstIdx] = (r - 127.5) * invNorm
      tensor[planeSize + dstIdx] = (g - 127.5) * invNorm
      tensor[planeSize * 2 + dstIdx] = (bl - 127.5) * invNorm
    }
  }
  return tensor
}

/**
 * Convert a 640x640 RGBA buffer into an RGB NCHW Float32 tensor
 * normalized with (pixel - 127.5) / 128.0 (official InsightFace SCRFD preprocessing).
 */
export function rgbaToScrfdTensor(rgba: Uint8ClampedArray, size = SCRFD_INPUT_SIZE): Float32Array {
  const planeSize = size * size
  const tensor = new Float32Array(3 * planeSize)
  const invStd = 1 / 128.0
  for (let i = 0; i < planeSize; i++) {
    const off = i * 4
    tensor[i] = (rgba[off] - 127.5) * invStd
    tensor[planeSize + i] = (rgba[off + 1] - 127.5) * invStd
    tensor[planeSize * 2 + i] = (rgba[off + 2] - 127.5) * invStd
  }
  return tensor
}

function boxIou(a: FaceBox, b: FaceBox): number {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.width, b.x + b.width)
  const y2 = Math.min(a.y + a.height, b.y + b.height)
  const interW = Math.max(0, x2 - x1)
  const interH = Math.max(0, y2 - y1)
  const inter = interW * interH
  if (inter <= 0) return 0
  const union = a.width * a.height + b.width * b.height - inter
  return union > 0 ? inter / union : 0
}

/**
 * Decode SCRFD det_500m ONNX outputs across strides 8/16/32 and run IoU NMS.
 * Output coordinates are mapped back to the source canvas space via `detScale`.
 */
export function decodeScrfdOutputs(
  outputs: Record<string, TensorLike>,
  inputSize: number,
  detScale: number,
  canvasWidth: number,
  canvasHeight: number,
  scoreThreshold = 0.45,
  iouThreshold = 0.4
): RawFaceDetection[] {
  const byAnchorCount = new Map<number, { scores?: TensorLike; bboxes?: TensorLike; kps?: TensorLike }>()
  for (const tensor of Object.values(outputs)) {
    const dims = tensor.dims
    if (!dims || dims.length < 2) continue
    const count = dims[dims.length - 2]
    const cols = dims[dims.length - 1]
    const entry = byAnchorCount.get(count) ?? {}
    if (cols === 1) entry.scores = tensor
    else if (cols === 4) entry.bboxes = tensor
    else if (cols === 10) entry.kps = tensor
    byAnchorCount.set(count, entry)
  }

  const proposals: RawFaceDetection[] = []
  const invScale = detScale > 0 ? 1 / detScale : 1

  for (const stride of SCRFD_STRIDES) {
    const gridW = Math.floor(inputSize / stride)
    const gridH = Math.floor(inputSize / stride)
    const expectedCount = gridW * gridH * SCRFD_NUM_ANCHORS
    const level = byAnchorCount.get(expectedCount)
    if (!level?.scores || !level.bboxes || !level.kps) continue

    const scores = level.scores.data
    const bboxes = level.bboxes.data
    const kps = level.kps.data

    for (let idx = 0; idx < expectedCount; idx++) {
      const score = Number(scores[idx])
      if (!(score >= scoreThreshold)) continue

      const cell = Math.floor(idx / SCRFD_NUM_ANCHORS)
      const cy = Math.floor(cell / gridW) * stride
      const cx = (cell % gridW) * stride

      const bOff = idx * 4
      const x1 = Math.max(0, Math.min(canvasWidth, (cx - Number(bboxes[bOff]) * stride) * invScale))
      const y1 = Math.max(0, Math.min(canvasHeight, (cy - Number(bboxes[bOff + 1]) * stride) * invScale))
      const x2 = Math.max(0, Math.min(canvasWidth, (cx + Number(bboxes[bOff + 2]) * stride) * invScale))
      const y2 = Math.max(0, Math.min(canvasHeight, (cy + Number(bboxes[bOff + 3]) * stride) * invScale))
      const width = x2 - x1
      const height = y2 - y1
      if (width < 4 || height < 4) continue

      const kOff = idx * 10
      const landmarks: [Point2D, Point2D, Point2D, Point2D, Point2D] = [
        [(cx + Number(kps[kOff]) * stride) * invScale, (cy + Number(kps[kOff + 1]) * stride) * invScale],
        [(cx + Number(kps[kOff + 2]) * stride) * invScale, (cy + Number(kps[kOff + 3]) * stride) * invScale],
        [(cx + Number(kps[kOff + 4]) * stride) * invScale, (cy + Number(kps[kOff + 5]) * stride) * invScale],
        [(cx + Number(kps[kOff + 6]) * stride) * invScale, (cy + Number(kps[kOff + 7]) * stride) * invScale],
        [(cx + Number(kps[kOff + 8]) * stride) * invScale, (cy + Number(kps[kOff + 9]) * stride) * invScale]
      ]

      proposals.push({
        box: { x: x1, y: y1, width, height },
        landmarks,
        score
      })
    }
  }

  proposals.sort((a, b) => b.score - a.score)

  const kept: RawFaceDetection[] = []
  for (const cand of proposals) {
    let suppressed = false
    for (const prev of kept) {
      if (boxIou(cand.box, prev.box) > iouThreshold) {
        suppressed = true
        break
      }
    }
    if (!suppressed) kept.push(cand)
  }
  return kept
}

/** L2-normalize an embedding vector in place or as a fresh Float32Array. */
export function l2Normalize(raw: ArrayLike<number>): Float32Array {
  const out = new Float32Array(raw.length)
  let normSq = 0
  for (let i = 0; i < raw.length; i++) {
    const v = Number(raw[i])
    out[i] = v
    normSq += v * v
  }
  const norm = Math.sqrt(normSq)
  if (norm > 1e-12 && Number.isFinite(norm)) {
    const inv = 1 / norm
    for (let i = 0; i < out.length; i++) out[i] *= inv
  }
  return out
}
