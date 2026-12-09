import React, { useMemo, useRef, useState } from 'react'
import type {
  DiskCleanCategory,
  DiskCleanElevatedActionId,
  DiskCleanRuleHit,
  DiskCleanSystemSettingTarget,
} from '@doujiao/plugin-sdk'
import { CATEGORY_LABEL, RISK_LABEL, formatBytes } from '../utils/format'

interface CacheCleanTabProps {
  rules: DiskCleanRuleHit[]
  busy: boolean
  onCleanNormal: (ruleIds: string[]) => void
  onCleanElevated: (actionIds: DiskCleanElevatedActionId[]) => void
  onOpenRulePath: (ruleId: string) => void
  onOpenSetting: (target: DiskCleanSystemSettingTarget) => void
  onGoMigrate: () => void
}

const CATEGORY_ORDER: DiskCleanCategory[] = ['system', 'browser', 'im', 'dev', 'app']

export const CacheCleanTab: React.FC<CacheCleanTabProps> = ({
  rules,
  busy,
  onCleanNormal,
  onCleanElevated,
  onOpenRulePath,
  onOpenSetting,
  onGoMigrate,
}) => {
  const [checkedNormal, setCheckedNormal] = useState<Set<string>>(() => {
    const init = new Set<string>()
    for (const r of rules) {
      if (r.defaultChecked && r.cleanKind !== 'elevated') init.add(r.id)
    }
    return init
  })
  const [checkedElevated, setCheckedElevated] = useState<Set<DiskCleanElevatedActionId>>(new Set())
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  // rules 数组更新（扫描分段推送/清理后复测）时做增量合并：
  // 保留用户已手动勾选/取消的状态，仅对新出现的规则应用默认勾选，避免勾选被静默重置
  const knownRuleIdsRef = useRef<Set<string>>(new Set(rules.map((r) => r.id)))
  React.useEffect(() => {
    const known = knownRuleIdsRef.current
    const currentIds = new Set(rules.map((r) => r.id))
    setCheckedNormal((prev) => {
      const next = new Set<string>()
      for (const id of prev) {
        if (currentIds.has(id)) next.add(id)
      }
      for (const r of rules) {
        if (!known.has(r.id) && r.defaultChecked && r.cleanKind !== 'elevated') next.add(r.id)
      }
      return next
    })
    setCheckedElevated((prev) => {
      const validActions = new Set(
        rules.map((r) => r.elevatedActionId).filter((a): a is DiskCleanElevatedActionId => Boolean(a)),
      )
      const next = new Set<DiskCleanElevatedActionId>()
      for (const a of prev) {
        if (validActions.has(a)) next.add(a)
      }
      return next
    })
    knownRuleIdsRef.current = currentIds
  }, [rules])

  const grouped = useMemo(() => {
    const map = new Map<DiskCleanCategory, DiskCleanRuleHit[]>()
    for (const cat of CATEGORY_ORDER) map.set(cat, [])
    for (const r of rules) {
      const list = map.get(r.category) ?? []
      list.push(r)
      map.set(r.category, list)
    }
    return CATEGORY_ORDER.map((cat) => ({ cat, items: map.get(cat) ?? [] })).filter((g) => g.items.length > 0)
  }, [rules])

  const selectedNormalBytes = rules
    .filter((r) => checkedNormal.has(r.id))
    .reduce((s, r) => s + r.sizeBytes, 0)

  const selectedElevatedBytes = rules
    .filter((r) => r.elevatedActionId && checkedElevated.has(r.elevatedActionId))
    .reduce((s, r) => s + r.sizeBytes, 0)

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  if (rules.length === 0) {
    return (
      <div className="dc-card dc-empty">
        尚未扫描缓存规则，请点击右上角「一键扫描」。
      </div>
    )
  }

  return (
    <div>
      <div className="dc-card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
        <div style={{ fontSize: 13 }}>
          已选普通清理 <strong>{checkedNormal.size}</strong> 项（预计{' '}
          <strong style={{ color: 'var(--dc-green)' }}>{formatBytes(selectedNormalBytes)}</strong>）
          {checkedElevated.size > 0 && (
            <>
              {' '}· 管理员提权项 <strong>{checkedElevated.size}</strong> 项（预计{' '}
              <strong style={{ color: 'var(--dc-purple)' }}>{formatBytes(selectedElevatedBytes)}</strong>）
            </>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            className="dc-btn dc-btn-primary"
            disabled={busy || checkedNormal.size === 0}
            onClick={() => onCleanNormal(Array.from(checkedNormal))}
          >
            清理已选缓存（永久删除）
          </button>
          <button
            className="dc-btn dc-btn-warn"
            disabled={busy || checkedElevated.size === 0}
            onClick={() => onCleanElevated(Array.from(checkedElevated))}
          >
            🛡️ 一次 UAC 清理系统项 ({checkedElevated.size})
          </button>
        </div>
      </div>

      {grouped.map(({ cat, items }) => (
        <div key={cat} className="dc-card">
          <h2>{CATEGORY_LABEL[cat]}</h2>
          <div className="dc-list">
            {items.map((r) => {
              const isElevated = r.cleanKind === 'elevated' && Boolean(r.elevatedActionId)
              const isGuideOrProtected = r.cleanKind === 'guide' || r.risk === 'protected'
              const locked = r.lockedByRunning.length > 0
              const canCheck = !isGuideOrProtected && !locked
              const isChecked = isElevated
                ? Boolean(r.elevatedActionId && checkedElevated.has(r.elevatedActionId))
                : checkedNormal.has(r.id)
              const isOpen = expanded.has(r.id)

              return (
                <div key={r.id} className="dc-row">
                  <div className="dc-row-head">
                    <div className="dc-row-left">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        disabled={!canCheck || busy}
                        onChange={() => {
                          if (!canCheck) return
                          if (isElevated && r.elevatedActionId) {
                            setCheckedElevated((prev) => {
                              const next = new Set(prev)
                              if (next.has(r.elevatedActionId!)) next.delete(r.elevatedActionId!)
                              else next.add(r.elevatedActionId!)
                              return next
                            })
                          } else {
                            setCheckedNormal((prev) => {
                              const next = new Set(prev)
                              if (next.has(r.id)) next.delete(r.id)
                              else next.add(r.id)
                              return next
                            })
                          }
                        }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span className="dc-row-title">{r.name}</span>
                          <span className={`dc-badge dc-badge-${r.risk}`}>{RISK_LABEL[r.risk]}</span>
                          {!isGuideOrProtected && r.sizeBytes === 0 && r.fileCount === 0 && r.elevatedActionId !== 'component-cleanup' && (
                            <span className="dc-badge dc-badge-safe">已清空</span>
                          )}
                          {isElevated && <span className="dc-badge dc-badge-uac">🛡️ 需管理员</span>}
                          {locked && (
                            <span className="dc-badge dc-badge-caution">
                              请先关闭 {r.lockedByRunning.join(' / ')}
                            </span>
                          )}
                        </div>
                        {r.matchedPaths.length > 0 && (
                          <div className="dc-row-path">{r.matchedPaths[0]}</div>
                        )}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                      <div style={{ textAlign: 'right' }}>
                        <div style={{ fontSize: 13, fontWeight: 700 }}>{formatBytes(r.sizeBytes)}</div>
                        <div style={{ fontSize: 11, color: 'var(--dc-text-subtle)' }}>{r.fileCount.toLocaleString()} 文件</div>
                      </div>
                      <button className="dc-btn dc-btn-sm" onClick={() => toggleExpand(r.id)}>
                        {isOpen ? '收起' : '说明'}
                      </button>
                      {r.risk === 'migrate' && (
                        <button className="dc-btn dc-btn-sm" onClick={onGoMigrate}>去迁移</button>
                      )}
                      {r.openSettingTarget && (
                        <button className="dc-btn dc-btn-sm" onClick={() => onOpenSetting(r.openSettingTarget!)}>
                          系统设置
                        </button>
                      )}
                      {r.matchedPaths.length > 0 && (
                        <button className="dc-btn dc-btn-sm" onClick={() => onOpenRulePath(r.id)}>定位</button>
                      )}
                    </div>
                  </div>

                  {isOpen && (
                    <div className="dc-row-reason">
                      <div>{r.reason}</div>
                      {r.guideSteps && r.guideSteps.length > 0 && (
                        <ol style={{ margin: '8px 0 0', paddingLeft: 18 }}>
                          {r.guideSteps.map((s, idx) => (
                            <li key={idx}>{s}</li>
                          ))}
                        </ol>
                      )}
                      {r.matchedPaths.length > 1 && (
                        <div style={{ marginTop: 6, fontSize: 11, color: 'var(--dc-text-subtle)' }}>
                          匹配路径（共 {r.matchedPaths.length} 处）：{r.matchedPaths.slice(0, 4).join(' ； ')}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}
