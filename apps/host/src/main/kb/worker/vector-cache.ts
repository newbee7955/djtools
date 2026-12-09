import type { VectorMemoryCache } from './store.ts';

export interface CachedVectorRow {
  chunkId: number;
  docId: number;
  scale: number;
  data: Int8Array;
}

function capacityOf(cache: VectorMemoryCache): number {
  return Math.max(cache.count, cache.capacity ?? cache.count);
}

function ensureCapacity(cache: VectorMemoryCache, neededRows: number): VectorMemoryCache {
  const current = capacityOf(cache);
  if (current >= neededRows) return cache;
  let nextCapacity = Math.max(8, current);
  while (nextCapacity < neededRows) nextCapacity *= 2;
  const dims = cache.dims;
  const chunkIds = new Int32Array(nextCapacity);
  const docIds = new Int32Array(nextCapacity);
  const scales = new Float32Array(nextCapacity);
  const matrix = new Int8Array(nextCapacity * dims);
  chunkIds.set(cache.chunkIds.subarray(0, cache.count), 0);
  docIds.set(cache.docIds.subarray(0, cache.count), 0);
  scales.set(cache.scales.subarray(0, cache.count), 0);
  matrix.set(cache.matrix.subarray(0, cache.count * dims), 0);
  return {
    chunkIds,
    docIds,
    scales,
    matrix,
    dims,
    count: cache.count,
    capacity: nextCapacity
  };
}

/** Remove all cached rows belonging to docId by compacting the existing arrays in place. */
export function removeDocFromVectorCache(
  cache: VectorMemoryCache,
  docId: number
): VectorMemoryCache {
  const { chunkIds, docIds, scales, matrix, dims, count } = cache;
  if (count === 0 || dims <= 0) return cache;
  let write = 0;
  for (let read = 0; read < count; read += 1) {
    if (docIds[read] === docId) continue;
    if (write !== read) {
      chunkIds[write] = chunkIds[read];
      docIds[write] = docIds[read];
      scales[write] = scales[read];
      matrix.copyWithin(write * dims, read * dims, read * dims + dims);
    }
    write += 1;
  }
  if (write === count) return cache;
  cache.count = write;
  return cache;
}

/**
 * Patch cache for a single doc: remove stale rows for affected docIds,
 * then append fresh rows using amortized capacity growth instead of copying
 * the whole matrix once per document.
 */
export function patchVectorCacheForDoc(
  cache: VectorMemoryCache,
  freshRows: CachedVectorRow[]
): VectorMemoryCache {
  if (freshRows.length === 0) return cache;
  const dims = cache.dims > 0 ? cache.dims : freshRows[0].data.length;
  if (dims <= 0) return cache;

  let next: VectorMemoryCache = cache.dims > 0 ? cache : { ...cache, dims };
  const affected = [...new Set(freshRows.map((r) => r.docId))];
  for (const docId of affected) {
    next = removeDocFromVectorCache(next, docId);
  }

  const valid = freshRows.filter((r) => r.data.length === dims);
  if (valid.length === 0) return next;

  const needed = next.count + valid.length;
  next = ensureCapacity(next, needed);
  for (let i = 0; i < valid.length; i += 1) {
    const row = valid[i];
    const index = next.count + i;
    next.chunkIds[index] = row.chunkId;
    next.docIds[index] = row.docId;
    next.scales[index] = row.scale;
    next.matrix.set(row.data.subarray(0, dims), index * dims);
  }
  next.count = needed;
  return next;
}
