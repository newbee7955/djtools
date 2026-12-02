/// <reference lib="dom" />
import type { PopoverPluginItem } from '../main/container/more-menu-popover'

export type MenuAction =
  | { action: 'select' | 'pin'; pluginId: string }
  | { action: 'toggle'; pluginId: string; enabled: boolean }
  | { action: 'uninstall'; pluginId: string; name: string }

const icons: Record<string, string> = {
  'video-downloader': '📥', 'markdown-editor': '📝', notepad: '🗒️', 'clipboard-history': '📋',
  browser: '🌐', 'samba-manager': '🗄️', 'dev-toys': '🛠️', 'ocr-recognizer': '🔍',
  'media-converter': '🎬', 'time-album': '📸', 'image-editor': '🎨'
}

export function renderMenuItems(doc: Document, list: HTMLElement, plugins: PopoverPluginItem[], active: string, send: (action: MenuAction) => void): void {
  function element(tag: string, className: string, text = '') {
    const node = doc.createElement(tag)
    node.className = className
    node.textContent = text
    return node
  }

  list.replaceChildren()
  if (!plugins.length) list.append(element('div', 'empty', '暂无未置顶插件'))
  for (const p of plugins) {
    const disabled = p.enabled === false
    const item = element('div', ['item', active === p.id && 'active', disabled && 'disabled'].filter(Boolean).join(' '))
    item.addEventListener('click', () => send({ action: 'select', pluginId: p.id }))
    const info = element('div', 'item-info')
    const icon = p.icon && !p.icon.includes('/') ? p.icon : icons[p.id] || '🧩'
    info.append(element('span', 'item-emoji', icon), element('span', 'item-name', p.name))
    if (disabled) info.append(element('span', 'tag tag-disabled', '已禁用'))
    if (p.isDev) info.append(element('span', 'tag tag-dev', '开发'))
    const actions = element('div', 'actions')
    function button(className: string, title: string, label: string, action: MenuAction) {
      const control = element('button', className, label)
      control.title = title
      control.addEventListener('click', event => { event.stopPropagation(); send(action) })
      actions.append(control)
    }
    button('action-btn', disabled ? '启用插件' : '禁用插件', disabled ? '▶️' : '⏸️', { action: 'toggle', pluginId: p.id, enabled: disabled })
    button('action-btn pin', '置顶到主侧边栏', '📌', { action: 'pin', pluginId: p.id })
    if (!p.isDev) button('action-btn uninstall', '卸载插件', '🗑️', { action: 'uninstall', pluginId: p.id, name: p.name })
    item.append(info, actions)
    list.append(item)
  }
}
