import { useEffect, useState } from 'react'
import { modelStatus, type ModelId, type ModelStatus } from '../lib/model-status'

export function ModelProgress({ group }: { group: ModelId }) {
  const [status, setStatus] = useState<ModelStatus>()
  useEffect(() => {
    let stopped = false
    let timer: number
    async function refresh() {
      const next = await modelStatus(group)
      if (stopped) return
      setStatus(next)
      if (next) timer = window.setTimeout(refresh, next.busy ? 700 : 2000)
    }
    void refresh()
    return () => { stopped = true; window.clearTimeout(timer) }
  }, [group])
  if (!status || status.id !== group || (status.ready && !status.busy)) return null
  const percent = Math.floor(status.bytes * 100 / status.total)
  return (
    <div role="status" className="text-xs leading-relaxed text-muted-foreground">
      {status.busy ? (
        <>
          正在准备{status.name}模型 · {percent}% · 可在应用设置中暂停
          <progress className="block w-full mt-2 h-2" max={100} value={percent} />
        </>
      ) : (
        <>
          {status.error || (group === 'vision'
            ? '首次使用画面搜索或建立图像索引时，需下载约 370 MB 的模型。'
            : '首次识字需下载约 4.5 MB 的中英文语言包。')}
          可在「应用设置 → 相册模型」下载或导入离线包。
        </>
      )}
    </div>
  )
}
