import { useState } from 'react'
import type { AssistantArtifactRecord } from '@doujiao/plugin-sdk'

interface ArtifactsBarProps {
  runId: string
  artifacts: AssistantArtifactRecord[]
  onOpenArtifact: (runId: string, artifactId: string, mode: 'open' | 'reveal') => Promise<void>
  onUndoOrganize: (batchId: string) => Promise<void>
}

export function ArtifactsBar({ runId, artifacts, onOpenArtifact, onUndoOrganize }: ArtifactsBarProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [undoneBatches, setUndoneBatches] = useState<Record<string, boolean>>({})

  if (!artifacts || artifacts.length === 0) return null

  return (
    <div className="aa-card mt-3 space-y-2 rounded-xl p-3">
      <div className="text-xs font-semibold aa-text-secondary">产出结果与快捷动作</div>
      <div className="space-y-2">
        {artifacts.map((art) => (
          <div
            key={art.id}
            className="aa-subcard flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-medium aa-text-heading">{art.title}</div>
              {art.path && <div className="truncate text-[11px] aa-text-muted">{art.path}</div>}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {(art.kind === 'markdown' || art.kind === 'xlsx' || art.kind === 'notepad' || art.kind === 'kb') && (
                <button
                  type="button"
                  onClick={() => void onOpenArtifact(runId, art.id, 'open')}
                  className="aa-btn aa-btn-sm aa-btn-soft"
                >
                  打开
                </button>
              )}
              {art.path && (
                <button
                  type="button"
                  onClick={() => void onOpenArtifact(runId, art.id, 'reveal')}
                  className="aa-btn aa-btn-sm"
                >
                  定位文件夹
                </button>
              )}
              {art.preview && (
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(art.preview || '').catch(() => {})
                    setCopiedId(art.id)
                    setTimeout(() => setCopiedId(null), 1500)
                  }}
                  className="aa-btn aa-btn-sm"
                >
                  {copiedId === art.id ? '已复制' : '复制摘要'}
                </button>
              )}
              {art.undoBatchId && (
                <button
                  type="button"
                  disabled={Boolean(undoneBatches[art.undoBatchId])}
                  onClick={async () => {
                    await onUndoOrganize(art.undoBatchId!)
                    setUndoneBatches((prev) => ({ ...prev, [art.undoBatchId!]: true }))
                  }}
                  className="aa-btn aa-btn-sm aa-btn-warn-soft"
                >
                  {undoneBatches[art.undoBatchId] ? '已撤销' : '一键撤销整理'}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
