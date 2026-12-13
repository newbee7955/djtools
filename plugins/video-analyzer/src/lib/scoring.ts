/** 帧选择打分纯逻辑（无 DOM / 模型依赖，便于单测） */

export interface FrameSignals {
  /** 场景切点强度 0~1（scene 模式来自 ffmpeg，even 模式为 0） */
  scene: number
  /** 与上一帧相比的文字新颖度 0~1 */
  ocrNovel: number
  /** 清晰度 0~1（Laplacian 方差归一化） */
  sharpness: number
  /** 与上一帧的感知哈希距离 0~1（越大越不同） */
  perceptualDiff: number
}

export interface FrameCandidate {
  file: string
  timestamp: number
  signals: FrameSignals
  /** 语义向量；缺失时降级到感知哈希 */
  embedding?: Float32Array
  hash?: bigint
}

export interface SelectedFrame {
  file: string
  timestamp: number
  score: number
  relevance: number
  diversity: number
}

/** 汉明距离（64 位感知哈希） */
export function hammingDistance(a: bigint, b: bigint): number {
  let x = a ^ b
  let count = 0
  while (x) {
    x &= x - 1n
    count++
  }
  return count
}

export function normalize(values: number[]): number[] {
  if (values.length === 0) return []
  const min = Math.min(...values)
  const max = Math.max(...values)
  if (!Number.isFinite(min) || !Number.isFinite(max) || max - min < 1e-9) {
    return values.map(() => 0.5)
  }
  return values.map((value) => (value - min) / (max - min))
}

/** 字符二元组 Jaccard 相似度，用于比较两帧 OCR 文本 */
export function textSimilarity(a: string, b: string): number {
  const grams = (text: string): Set<string> => {
    const clean = text.replace(/\s+/g, '')
    const set = new Set<string>()
    for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2))
    return set
  }
  const setA = grams(a)
  const setB = grams(b)
  if (setA.size === 0 && setB.size === 0) return 1
  if (setA.size === 0 || setB.size === 0) return 0
  let shared = 0
  for (const gram of setA) if (setB.has(gram)) shared++
  return shared / (setA.size + setB.size - shared)
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

export function similarity(a: FrameCandidate, b: FrameCandidate): number {
  if (a.embedding && b.embedding) return Math.max(0, Math.min(1, cosine(a.embedding, b.embedding)))
  if (a.hash !== undefined && b.hash !== undefined) return 1 - hammingDistance(a.hash, b.hash) / 64
  return 0
}

export const DEFAULT_WEIGHTS = { scene: 0.35, ocr: 0.25, sharpness: 0.25, perceptualDiff: 0.15 }

export function relevance(candidate: FrameCandidate, weights = DEFAULT_WEIGHTS): number {
  const s = candidate.signals
  return (
    weights.scene * s.scene +
    weights.ocr * s.ocrNovel +
    weights.sharpness * s.sharpness +
    weights.perceptualDiff * s.perceptualDiff
  )
}

/**
 * 最大边际相关（MMR）多样性选择。
 * 每轮选 relevance 最高、同时与已选帧最不相似的候选。
 */
export function mmrSelect(
  candidates: FrameCandidate[],
  budget: number,
  lambda = 0.7,
  weights = DEFAULT_WEIGHTS
): SelectedFrame[] {
  const limit = Math.max(0, Math.min(budget, candidates.length))
  const remaining = candidates.map((candidate, index) => ({
    candidate,
    index,
    score: relevance(candidate, weights)
  }))
  // 维护每个候选与当前已选集合的最大相似度，把 MMR 复杂度从 O(K²·N·D) 降到 O(K·N·D)
  const maxSimToChosen = new Float64Array(candidates.length)
  const chosen: SelectedFrame[] = []

  while (chosen.length < limit && remaining.length > 0) {
    let bestIndex = 0
    let bestValue = Number.NEGATIVE_INFINITY
    let bestDiversity = 0
    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i]
      const maxSim = maxSimToChosen[item.index]
      const value = lambda * item.score - (1 - lambda) * maxSim
      if (value > bestValue) {
        bestValue = value
        bestIndex = i
        bestDiversity = 1 - maxSim
      }
    }
    const picked = remaining.splice(bestIndex, 1)[0]
    chosen.push({
      file: picked.candidate.file,
      timestamp: picked.candidate.timestamp,
      score: Number(picked.score.toFixed(4)),
      relevance: Number(picked.score.toFixed(4)),
      diversity: Number(Math.max(0, bestDiversity).toFixed(4))
    })
    if (chosen.length < limit) {
      for (let i = 0; i < remaining.length; i++) {
        const item = remaining[i]
        const sim = similarity(item.candidate, picked.candidate)
        if (sim > maxSimToChosen[item.index]) maxSimToChosen[item.index] = sim
      }
    }
  }
  return chosen.sort((a, b) => a.timestamp - b.timestamp)
}
