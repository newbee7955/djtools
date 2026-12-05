import { BrowserWindow, ipcMain, screen } from 'electron'
import { remoteDialogHtml } from './remote-dialog.ts'
import { resolveConsentParent } from './remote-consent-policy.ts'
import { join } from 'node:path'
import { readSessionGrant, type SessionGrant } from '../services/remote-assist/session-grant.ts'

interface ConsentRequest {
  peer: string
  permission: 'view' | 'control'
  shareDisplay: boolean
  paired?: boolean
}

let active: BrowserWindow | undefined

export function cancelRemoteConsent(): void {
  active?.close()
}

interface Confirmation {
  heading: string
  detail: string
  action: string
  subject?: string
}

export async function confirmRemoteAction(parent: BrowserWindow | null, confirm: Confirmation) {
  return (await openPrompt(parent, { confirm })) === true
}

export async function requestRemoteConsent(parent: BrowserWindow | null, request: ConsentRequest): Promise<SessionGrant | null> {
  const result = await openPrompt(parent, request)
  return result === true ? null : result
}

function openPrompt(parent: BrowserWindow | null, request: ConsentRequest | { confirm: Confirmation }): Promise<SessionGrant | true | null> {
  if (active) return Promise.resolve(null)
  const grant = 'confirm' in request ? null : request
  const isIncomingShare = grant?.shareDisplay === true
  const parentValid = Boolean(parent && !parent.isDestroyed())
  const policy = resolveConsentParent({
    exists: parentValid,
    visible: parentValid ? parent!.isVisible() : false,
    minimized: parentValid ? parent!.isMinimized() : false
  }, isIncomingShare)
  const targetDisplay = policy.attachParent ? screen.getDisplayMatching(parent!.getBounds()) : screen.getPrimaryDisplay()
  const area = targetDisplay.workArea
  const width = Math.min(500, area.width)
  const height = Math.min(grant ? (grant.shareDisplay ? 556 : 475) : 246, Math.max(200, area.height - 54))
  const win = new BrowserWindow({
    ...(policy.attachParent ? { parent: parent!, modal: true } : {
      x: area.x + Math.max(0, Math.floor((area.width - width) / 2)),
      y: area.y + Math.max(0, Math.floor((area.height - height) / 2))
    }),
    alwaysOnTop: policy.alwaysOnTop,
    title: '豆角工具箱 · 远程协助', useContentSize: true, width, height,
    show: false, autoHideMenuBar: true, minimizable: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: join(__dirname, '../preload/remoteConsent.cjs') }
  })
  active = win
  const displays = grant?.shareDisplay ? screen.getAllDisplays().map((d, i) => ({
    id: String(d.id), title: (d.label || '显示器 ' + (i + 1)) + ' · ' + d.size.width + ' × ' + d.size.height
  })) : undefined
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  return new Promise(resolve => {
    let decision: SessionGrant | true | null = null
    const onDecision = (event: Electron.IpcMainEvent, fields: any) => {
      if (win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return
      if (!grant) {
        decision = fields?.confirmed === true ? true : null
      } else if (fields && fields.permission) {
        const current = screen.getAllDisplays().map(item => String(item.id))
        decision = readSessionGrant(fields, grant.permission, displays?.map(d => d.id).filter(id => current.includes(id)))
      }
      win.close()
    }
    ipcMain.on('remote-consent:decision', onDecision)
    const deadline = setTimeout(() => { if (!win.isDestroyed()) win.close() }, 60_000)
    win.once('focus', () => { if (!win.isDestroyed()) win.flashFrame(false) })
    win.once('closed', () => {
      clearTimeout(deadline)
      ipcMain.removeListener('remote-consent:decision', onDecision)
      if (active === win) active = undefined
      resolve(decision)
    })
    win.webContents.once('did-finish-load', () => {
      win.webContents.send('remote-consent:model', { ...request, displays })
      if (policy.alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver')
      win.show()
      win.moveTop()
      win.focus()
      if (isIncomingShare) win.flashFrame(true)
    })
    void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(remoteDialogHtml)).catch(() => { if (!win.isDestroyed()) win.close() })
  })
}
