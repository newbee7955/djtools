/** Return an L2-normalized copy of a Float32Array vector (or zero vector if norm is 0). */
export function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0
  for (let i = 0; i < vec.length; i += 1) {
    sumSq += vec[i] * vec[i]
  }
  const out = new Float32Array(vec.length)
  if (sumSq === 0) return out
  const inv = 1 / Math.sqrt(sumSq)
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = vec[i] * inv
  }
  return out
}

/** Symmetric absmax quantize an L2-normalized Float32Array into int8 plus scale factor. */
export function quantizeInt8(normalizedVec: Float32Array): { scale: number; data: Int8Array } {
  let maxAbs = 0
  for (let i = 0; i < normalizedVec.length; i += 1) {
    const a = Math.abs(normalizedVec[i])
    if (a > maxAbs) maxAbs = a
  }
  const data = new Int8Array(normalizedVec.length)
  if (maxAbs === 0) return { scale: 0, data }
  const scale = maxAbs / 127
  const invScale = 127 / maxAbs
  for (let i = 0; i < normalizedVec.length; i += 1) {
    const v = Math.round(normalizedVec[i] * invScale)
    data[i] = v > 127 ? 127 : v < -127 ? -127 : v
  }
  return { scale, data }
}

/** Compute approximate cosine similarity between a normalized query vector and an int8-quantized row. */
export function cosineSimilarityInt8(
  queryNorm: Float32Array,
  matrix: Int8Array,
  offset: number,
  dims: number,
  scale: number
): number {
  if (scale === 0) return 0
  let d0 = 0
  let d1 = 0
  let d2 = 0
  let d3 = 0
  const limit = dims - 7
  let i = 0
  for (; i < limit; i += 8) {
    const o = offset + i
    d0 += queryNorm[i] * matrix[o] + queryNorm[i + 4] * matrix[o + 4]
    d1 += queryNorm[i + 1] * matrix[o + 1] + queryNorm[i + 5] * matrix[o + 5]
    d2 += queryNorm[i + 2] * matrix[o + 2] + queryNorm[i + 6] * matrix[o + 6]
    d3 += queryNorm[i + 3] * matrix[o + 3] + queryNorm[i + 7] * matrix[o + 7]
  }
  let dot = d0 + d1 + d2 + d3
  for (; i < dims; i += 1) {
    dot += queryNorm[i] * matrix[offset + i]
  }
  return dot * scale
}
