import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { is } from '@electron-toolkit/utils'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PluginViewContainerManager } from '../container/plugin-view'
import { PluginManager } from '../plugins/plugin-manager'
import { isTrustedHostRequest } from '../mcp/host-request-guard'
import { permitsPluginFrame, validatePluginArguments } from './plugin-policy.ts'

const surfaces = new WeakMap<WebContents, { id: string; url: string; pinId?: string }>()
export function registerAuxiliaryPlugin(contents: WebContents, id: string, url: string, pinId?: string) {
  surfaces.set(contents, { id, url, pinId })
}
export function trustedHost(event: Pick<IpcMainInvokeEvent, 'sender'|'senderFrame'>, win: BrowserWindow | null) {
  if (!win || win.isDestroyed()) return false
  const url =
    is.dev && process.env.ELECTRON_RENDERER_URL
      ? new URL(process.env.ELECTRON_RENDERER_URL).href
      : pathToFileURL(join(__dirname, '../renderer/index.html')).href
  return isTrustedHostRequest(event, win.webContents, url)
}
export function authorizePlugin(
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  channel: string,
  args: unknown[] = [],
) {
  const wc = event.sender
  if (wc.isDestroyed()) throw Error('插件窗口已关闭')
  const aux = surfaces.get(wc)
  const id = aux?.id ?? PluginViewContainerManager.getInstance().getPluginIdByWebContentsId(wc.id)
  if (!id) throw Error('未登记插件窗口')
  if (channel.startsWith('plugin:remote-assist:') && id !== 'remote-assist') throw Error('远程协助仅供已登记的工作台使用')
  if (channel.startsWith('plugin:disk-cleaner:') && id !== 'disk-cleaner') throw Error('C 盘清理仅供官方插件使用')
  if (channel.startsWith('plugin:assistant:') && id !== 'ai-assistant') throw Error('智能助手仅供官方插件使用')
  if (
    channel.startsWith('plugin:kb:') &&
    channel !== 'plugin:kb:ingest-text' &&
    channel !== 'plugin:kb:ingest-image' &&
    id !== 'knowledge-base'
  )
    throw Error('知识库管理能力仅供官方知识库插件使用')
  const plugin = PluginManager.getInstance().getPlugin(id)
  if (!permitsPluginFrame(event, wc, plugin, channel, aux?.url)) throw Error('插件调用未获授权')
  if (aux) {
    const family = id === 'screen-pin' ? 'pin' : 'shelf'
    const isScreenPinKbIngest = id === 'screen-pin' && channel === 'plugin:kb:ingest-image'
    if (!channel.startsWith('plugin:' + family + ':') && channel !== 'plugin:files:grant-drop' && !isScreenPinKbIngest)
      throw Error('浮窗操作未获授权')
    if (aux.pinId && !isScreenPinKbIngest) {
      const name = channel.slice('plugin:pin:'.length)
      const target = ['get-data', 'move', 'resize', 'set-opacity', 'set-click-through', 'close']
      if (target.includes(name)) {
        if (args[0] !== aux.pinId) throw Error('贴图不属于此窗口')
      } else if (!['from-clipboard', 'copy-image', 'save-as'].includes(name))
        throw Error('贴图浮窗操作未获授权')
    }
  }
  if (
    ['get-settings', 'set-settings', 'pause'].some((op) => channel === 'plugin:clipboard:' + op) &&
    id !== 'clipboard-history'
  )
    throw Error('剪贴板设置仅供工作台使用')
  return plugin!
}
type Listener = (event: IpcMainInvokeEvent, ...args: any[]) => any
export function pluginHandler(channel: string, listener: Listener, host?: () => BrowserWindow | null) {
  ipcMain.handle(channel, (event, ...args) => {
    const hostShortcut = channel === 'plugin:pin:from-clipboard' || channel === 'plugin:shelf:toggle-window'
    if (!(host && hostShortcut && trustedHost(event, host()))) authorizePlugin(event, channel, args)
    validatePluginArguments(channel, args)
    return listener(event, ...args)
  })
}
export function canDeliver(wc: WebContents, channel: string): boolean {
  try {
    authorizePlugin({ sender: wc, senderFrame: wc.mainFrame }, channel)
    return true
  } catch {
    return false
  }
}

export function canDeliverHost(win:BrowserWindow|null):boolean{
  if(!win||win.isDestroyed()||win.webContents.isDestroyed())return false
  return trustedHost({sender:win.webContents,senderFrame:win.webContents.mainFrame},win)
}
