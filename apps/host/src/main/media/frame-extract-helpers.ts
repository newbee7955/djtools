/** 关键帧场景检测滤镜与 stderr 元数据解析纯逻辑（无 Electron 依赖，便于单测） */

export interface SceneMetadataEntry {
  timestamp: number
  sceneScore?: number
}

/**
 * 计算场景切点最小间隔，防止长视频在前几分钟就打满 candidateCap 导致后半段完全无帧。
 * 按 span * 0.85 / candidateCap 取值，保证安全上限内覆盖整段视频。
 */
export function computeSceneMinGap(spanSeconds: number, candidateCap: number): number {
  if (!Number.isFinite(spanSeconds) || spanSeconds <= 0 || candidateCap <= 1) return 0
  return Number(Math.max(0.5, (spanSeconds * 0.85) / candidateCap).toFixed(3))
}

export function buildSceneSelectFilter(options: {
  threshold: number
  width: number
  spanSeconds: number
  candidateCap: number
}): string {
  const threshold = Math.min(0.9, Math.max(0.1, options.threshold))
  const minGap = computeSceneMinGap(options.spanSeconds, options.candidateCap)
  const expr =
    minGap > 0
      ? `gt(scene,${threshold})*(isnan(prev_selected_t)+gte(t-prev_selected_t,${minGap}))`
      : `gt(scene,${threshold})`
  // metadata=print 在 setpts 重编号前执行，既输出源 pts_time 又输出真实 lavfi.scene_score
  return `select='${expr}',metadata=print:key=lavfi.scene_score,setpts=N/(30*TB),scale=${options.width}:-2`
}

/** 解析 FFmpeg metadata=print（以及兼容旧版 showinfo）stderr 中的时间戳与真实场景分数 */
export function parseSceneMetadata(stderr: string, startOffset = 0): SceneMetadataEntry[] {
  const entries: SceneMetadataEntry[] = []
  const lines = stderr.split(/\r?\n/)
  for (const line of lines) {
    const ptsMatch = line.match(/pts_time:([0-9.]+)/)
    if (ptsMatch) {
      const ts = startOffset + Number(ptsMatch[1])
      if (Number.isFinite(ts)) {
        entries.push({ timestamp: Number(ts.toFixed(3)) })
      }
      continue
    }
    const scoreMatch = line.match(/lavfi\.scene_score=([0-9.]+)/)
    if (scoreMatch && entries.length > 0) {
      const score = Number(scoreMatch[1])
      if (Number.isFinite(score)) {
        entries[entries.length - 1].sceneScore = Number(Math.max(0, Math.min(1, score)).toFixed(4))
      }
    }
  }
  return entries
}
