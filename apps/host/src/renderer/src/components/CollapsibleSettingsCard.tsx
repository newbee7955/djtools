import React from 'react'
import type { ThemeConfig } from '../App'

export interface CollapsibleSettingsCardProps {
  title: string
  description?: string
  icon?: string
  badge?: React.ReactNode
  open: boolean
  onToggle: () => void
  theme: ThemeConfig
  children: React.ReactNode
}

export default function CollapsibleSettingsCard({
  title,
  description,
  icon,
  badge,
  open,
  onToggle,
  theme,
  children
}: CollapsibleSettingsCardProps): JSX.Element {
  return (
    <section className={`rounded-xl border overflow-hidden transition-colors ${theme.cardBg} ${theme.border}`}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={`w-full px-5 py-4 text-left flex items-center justify-between gap-3 transition-colors cursor-pointer ${theme.hoverBg}`}
      >
        <div className="min-w-0 flex-1">
          <div className={`text-sm font-medium ${theme.textPrimary} flex items-center gap-2 flex-wrap`}>
            {icon && <span aria-hidden="true">{icon}</span>}
            <span>{title}</span>
            {badge}
          </div>
          {description && (
            <div className={`text-xs ${theme.textMuted} mt-1 leading-relaxed truncate`} title={description}>
              {description}
            </div>
          )}
        </div>
        <span
          aria-hidden="true"
          className={`shrink-0 w-6 h-6 rounded-lg flex items-center justify-center text-xs transition-transform duration-150 ${theme.textMuted} ${
            open ? 'rotate-90' : ''
          }`}
        >
          ▸
        </span>
      </button>
      {open && <div className={`px-5 py-4 border-t ${theme.border}`}>{children}</div>}
    </section>
  )
}
