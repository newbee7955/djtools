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
    <div className="mt-3 space-y-2 rounded-xl border border-slate-800 bg-slate-900/70 p-3">
      <div className="text-xs font-semibold text-slate-300">产出结果与快捷动作</div>
      <div className="space-y-2">
        {artifacts.map((art) => (
          <div
            key={art.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800/90 bg-slate-950/60 px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-medium text-slate-100">{art.title}</div>
              {art.path && <div className="truncate text-[11px] text-slate-400">{art.path}</div>}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {(art.kind === 'markdown' || art.kind === 'xlsx' || art.kind === 'notepad' || art.kind === 'kb') && (
                <button
                  type="button"
                  onClick={() => void onOpenArtifact(runId, art.id, 'open')}
                  className="rounded-md bg-sky-600/20 px-2.5 py-1 text-xs text-sky-300 hover:bg-sky-600/30"
                >
                  打开
                </button>
              )}
              {art.path && (
                <button
                  type="button"
                  onClick={() => void onOpenArtifact(runId, art.id, 'reveal')}
                  className="rounded-md bg-slate-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-700"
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
                  className="rounded-md bg-slate-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-700"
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
                  className="rounded-md bg-amber-600/20 px-2.5 py-1 text-xs text-amber-300 hover:bg-amber-600/30 disabled:opacity-40"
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
