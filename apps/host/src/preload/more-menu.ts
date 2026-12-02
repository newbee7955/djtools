import { ipcRenderer } from 'electron'
import type { ShowPopoverParams } from '../main/container/more-menu-popover'
import { renderMenuItems, type MenuAction } from './more-menu-render'

let current: Pick<ShowPopoverParams, 'activeTab' | 'plugins' | 'theme'> | undefined
const send = (action: MenuAction) => ipcRenderer.send('popover:action', action)
function render() {
  const list = document.getElementById('list'), card = document.getElementById('card'), count = document.getElementById('count')
  if (!list || !card || !count || !current) return
  card.className = 'card theme-' + (['light', 'cyber'].includes(current.theme) ? current.theme : 'dark')
  count.textContent = String(current.plugins.length)
  renderMenuItems(document, list, current.plugins, current.activeTab, send)
}
ipcRenderer.on('popover:render', (_event, data) => { current = data; render() })
window.addEventListener('DOMContentLoaded', () => {
  document.body.addEventListener('mouseenter', () => ipcRenderer.send('popover:mouse-enter'))
  document.body.addEventListener('mouseleave', () => ipcRenderer.send('popover:mouse-leave'))
  document.getElementById('market')?.addEventListener('click', () => send({ action: 'select', pluginId: 'market' }))
  render()
})
