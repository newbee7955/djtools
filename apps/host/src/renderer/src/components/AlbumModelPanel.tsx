import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { ThemeConfig } from '../App'
import type { AlbumGroup, AlbumModelStatus } from '../../../shared/album-models'

const size = (n: number) => (n / 1048576).toFixed(1) + ' MB'

export default function AlbumModelPanel({ theme, embedded = false }: { theme: ThemeConfig; embedded?: boolean }) {
  const api = window.hostAPI
  const [rows, setRows] = useState<AlbumModelStatus[]>([])
  const [message, setMessage] = useState('')
  const [importing, setImporting] = useState(false)
  const seq = useRef(0)
  const refresh = useCallback(async () => {
    if (!api?.albumModelStatus) return
    const request = ++seq.current
    try {
      const list = await api.albumModelStatus()
      if (seq.current === request) setRows(list)
    } catch { setMessage('无法读取本地模型状态，请稍后重试。') }
  }, [api])
  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), 1000)
    return () => { window.clearInterval(timer); seq.current++ }
  }, [refresh])
  if (!api?.albumModelStatus) return null
  const button = 'rounded-lg border px-3 py-1.5 text-xs font-medium disabled:opacity-60 ' + theme.border + ' ' + theme.btnGhost
  async function act(action: 'download' | 'pause' | 'remove' | 'verify', id: AlbumGroup) {
    if (action === 'remove' && !window.confirm('删除此模型和未完成的下载？照片、识别结果和索引都会保留。')) return
    setMessage('')
    try {
      await api!.albumModelAction(action, id)
      if (action === 'verify') setMessage('模型已通过校验。')
    } catch { setMessage('操作未完成，可稍后重试或导入离线包。') }
    finally { await refresh() }
  }
  async function importPack() {
    setImporting(true)
    setMessage('')
    try { if (await api!.albumModelImport()) setMessage('离线包已校验并导入。') }
    catch { setMessage('导入失败，请选择官方相册模型 ZIP 包并检查可用空间。') }
    finally { setImporting(false); await refresh() }
  }
  return (
    <section
      className={
        embedded
          ? 'space-y-4 ' + theme.textPrimary
          : 'rounded-xl border p-5 space-y-4 ' + theme.cardBg + ' ' + theme.border + ' ' + theme.textPrimary
      }
    >
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h2 className="text-base font-semibold">相册模型</h2>
        <button className={button} onClick={importPack} disabled={importing || rows.some(r => r.busy)}>
          {importing ? '正在导入…' : '导入离线包'}
        </button>
      </div>
      <p className={'text-xs leading-relaxed ' + theme.textSecondary}>首次使用时按需下载，升级后可复用。离线电脑可直接导入发布页的相册模型 ZIP 包。</p>
      {rows.map(row => {
        const percent = Math.min(100, Math.floor(100 * row.bytes / row.total))
        return <div key={row.id} className={'border-t pt-3 space-y-2 ' + theme.border}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium">{row.name}</div>
              <div className={'mt-1 text-xs ' + theme.textSecondary}>
                {row.busy ? (importing ? '正在导入' : percent === 100 ? '正在校验' : '正在准备 ' + percent + '%') :
                  row.ready ? '已就绪' : row.bytes ? '未完成' : '未下载'} · {size(row.bytes)} / {size(row.total)}
              </div>
            </div>
            <div className="flex gap-2">
              {row.busy ? <button className={button} disabled={importing} onClick={() => act('pause', row.id)}>暂停</button> :
                <button className={button} disabled={importing} onClick={() => act(row.ready ? 'verify' : 'download', row.id)}>
                  {row.ready ? '校验并修复' : row.bytes ? '继续下载' : '下载'}
                </button>}
              {!row.busy && row.bytes > 0 && <button className={button} disabled={importing} onClick={() => act('remove', row.id)}>删除</button>}
            </div>
          </div>
          {!row.ready && (row.busy || row.bytes > 0) && <progress aria-label={row.name} className="w-full h-2 accent-emerald-600" value={percent} max={100} />}
          {row.error && <p className={'text-xs ' + theme.textSecondary}>{row.error}</p>}
        </div>
      })}
      {message && <p role="status" className="text-xs">{message}</p>}
    </section>
  )
}
