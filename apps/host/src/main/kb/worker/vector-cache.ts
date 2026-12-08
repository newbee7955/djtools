import type { VectorMemoryCache } from './store.ts';

export interface CachedVectorRow {
  chunkId: number;
  docId: number;
  scale: number;
  data: Int8Array;
}

/** Remove all cached rows belonging to docId (pure, returns new cache). */
export function removeDocFromVectorCache(
  cache: VectorMemoryCache,
  docId: number
): VectorMemoryCache {
  const { chunkIds, docIds, scales, matrix, dims, count } = cache;
  if (count === 0 || dims <= 0) return cache;
  let keep = 0;
  for (let i = 0; i < count; i += 1) {
    if (docIds[i] !== docId) keep += 1;
  }
  if (keep === count) return cache;
  if (keep === 0) {
    return {
      chunkIds: new Int32Array(0),
      docIds: new Int32Array(0),
      scales: new Float32Array(0),
      matrix: new Int8Array(0),
      dims,
      count: 0,
    };
  }
  const nextChunkIds = new Int32Array(keep);
  const nextDocIds = new Int32Array(keep);
  const nextScales = new Float32Array(keep);
  const nextMatrix = new Int8Array(keep * dims);
  let w = 0;
  for (let i = 0; i < count; i += 1) {
    if (docIds[i] === docId) continue;
    nextChunkIds[w] = chunkIds[i];
    nextDocIds[w] = docIds[i];
    nextScales[w] = scales[i];
    nextMatrix.set(
      matrix.subarray(i * dims, i * dims + dims),
      w * dims
    );
    w += 1;
  }
  return {
    chunkIds: nextChunkIds,
    docIds: nextDocIds,
    scales: nextScales,
    matrix: nextMatrix,
    dims,
    count: keep,
  };
}

/**
 * Patch cache for a single doc: remove stale rows for affected docIds,
 * then append fresh rows. Caller must ensure dims match.
 */
export function patchVectorCacheForDoc(
  cache: VectorMemoryCache,
  freshRows: CachedVectorRow[]
): VectorMemoryCache {
  if (freshRows.length === 0) return cache;
  const dims = cache.dims > 0 ? cache.dims : freshRows[0].data.length;
  let next: VectorMemoryCache = cache;
  const affected = [...new Set(freshRows.map((r) => r.docId))];
  for (const docId of affected) {
    next = removeDocFromVectorCache(next, docId);
  }
  const valid = freshRows.filter((r) => r.data.length === dims);
  if (valid.length === 0) return { ...next, dims };
  const total = next.count + valid.length;
  const nextChunkIds = new Int32Array(total);
  const nextDocIds = new Int32Array(total);
  const nextScales = new Float32Array(total);
  const nextMatrix = new Int8Array(total * dims);
  nextChunkIds.set(next.chunkIds.subarray(0, next.count), 0);
  nextDocIds.set(next.docIds.subarray(0, next.count), 0);
  nextScales.set(next.scales.subarray(0, next.count), 0);
  nextMatrix.set(next.matrix.subarray(0, next.count * dims), 0);
  for (let i = 0; i < valid.length; i += 1) {
    const r = valid[i];
    const idx = next.count + i;
    nextChunkIds[idx] = r.chunkId;
    nextDocIds[idx] = r.docId;
    nextScales[idx] = r.scale;
    nextMatrix.set(r.data.subarray(0, dims), idx * dims);
  }
  return {
    chunkIds: nextChunkIds,
    docIds: nextDocIds,
    scales: nextScales,
    matrix: nextMatrix,
    dims,
    count: total,
  };
}
