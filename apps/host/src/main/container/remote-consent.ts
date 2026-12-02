import { BrowserWindow, ipcMain, screen } from 'electron'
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

export function requestRemoteConsent(parent: BrowserWindow | null, request: ConsentRequest): Promise<SessionGrant | null> {
  if (active) return Promise.resolve(null)
  const win = new BrowserWindow({
    ...(parent && !parent.isDestroyed() ? { parent, modal: true } : {}),
    title: '豆角工具箱 · 远程协助授权', width: 520, height: 556, show: false, autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: join(__dirname, '../preload/remoteConsent.cjs') }
  })
  active = win
  const displays = request.shareDisplay ? screen.getAllDisplays().map((d, i) => ({
    id: String(d.id), title: (d.label || '显示器 ' + (i + 1)) + ' · ' + d.size.width + ' × ' + d.size.height
  })) : undefined
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  return new Promise(resolve => {
    let decision: SessionGrant | null = null
    const onDecision = (event: Electron.IpcMainEvent, fields: any) => {
      if (win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return
      if (fields && fields.permission) {
        const current = screen.getAllDisplays().map(item => String(item.id))
        decision = readSessionGrant(fields, request.permission, displays?.map(d => d.id).filter(id => current.includes(id)))
      }
      win.close()
    }
    ipcMain.on('remote-consent:decision', onDecision)
    const deadline = setTimeout(() => { if (!win.isDestroyed()) win.close() }, 60_000)
    win.once('closed', () => {
      clearTimeout(deadline)
      ipcMain.removeListener('remote-consent:decision', onDecision)
      if (active === win) active = undefined
      resolve(decision)
    })
    win.webContents.once('did-finish-load', () => {
      win.webContents.send('remote-consent:model', { ...request, displays })
      win.show()
    })
    const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
      <style>body{font:15px system-ui,sans-serif;margin:26px;color:#172030;background:#fafbfd}h1{font-size:21px}select,button{font:inherit;padding:6px;margin:5px 0}fieldset{margin:12px 0;border:1px solid #c8ced8;border-radius:6px}label{display:inline-block;margin:5px}footer{display:flex;gap:12px;justify-content:flex-end}#peer{overflow-wrap:anywhere}</style>
      <h1 id="heading"></h1><p id="peer"></p><p id="verification"></p><label>会话权限 <select id="permission"><option value="view">仅查看</option></select></label>
      <label id="displayRow" hidden>共享屏幕 <select id="display"></select></label><div id="policies"></div>
      <footer><button id="cancel" autofocus>取消</button><button id="allow" disabled>同意本次会话</button></footer></html>`
    void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => { if (!win.isDestroyed()) win.close() })
  })
}
