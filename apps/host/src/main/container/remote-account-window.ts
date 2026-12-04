import { BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { requestRemoteConsent } from './remote-consent.ts'
import { remoteAccountHtml } from './remote-account-html.ts'
import { RemoteAssistService } from '../services/remote-assist/remote-assist-service.ts'

let active: BrowserWindow | undefined

export async function openRemoteAccountWindow(parent: BrowserWindow | null) {
  if (active && !active.isDestroyed()) { active.show(); active.focus(); return }
  const service = RemoteAssistService.getInstance()
  await service.initialize()
  if (active && !active.isDestroyed()) { active.show(); active.focus(); return }
  const account = service.account
  const origin = account.origin()
  const win = new BrowserWindow({
    ...(parent && !parent.isDestroyed() ? {parent} : {}), title:'豆角工具箱 · 账号与设备',
    width:550, height:660, minWidth:380, minHeight:360, show:false, autoHideMenuBar:true,
    webPreferences:{ sandbox: true, contextIsolation:true, nodeIntegration:false, devTools:false,
      preload:join(__dirname,'../preload/remoteAccount.cjs') }
  })
  active = win
  let busy = false
  const channel = 'remote-account:action'
  win.webContents.on('will-navigate',event=>event.preventDefault())
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  ipcMain.handle(channel, async (event, action, data = {}) => {
    const authorized = () => {
      if (win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('来源无效')
      account.ensureOrigin(origin)
    }
    authorized()
    if (busy) throw new Error('上一操作仍在进行')
    busy = true
    try {
      switch (action) {
        case 'status': {
          const info = await service.getDeviceInfo()
          return {origin, deviceCode:info.deviceCode, displayName:info.displayName, email:await account.me(origin)}
        }
        case 'login': return await account.login(origin,data.email,data.password)
        case 'code': return await account.sendCode(origin,data.mode,data.email,data.invite)
        case 'complete': return await account.complete(origin,data.mode,data.email,data.code,data.password)
        case 'logout': return await account.logout(origin)
        case 'bind': return await account.bind(origin)
        case 'devices': return await account.devices(origin)
        case 'connect': {
          const devices = await account.devices(origin)
          const target = devices.find(row=>row.deviceCode === data.deviceCode && row.online && row.kind==='windows')
          if (!target) throw new Error('目标电脑已离线或不在账号设备列表中')
          if (data.pair && !/^\d{6}$/.test(data.pair)) throw new Error('配对码应为六位数字')
          authorized()
          const grant = await requestRemoteConsent(win,{peer:target.deviceCode,permission:data.permission==='control'?'control':'view',shareDisplay:false})
          if (!grant) throw new Error('已取消连接')
          authorized()
          // Verify current account membership and presence after the user's prompt.
          const current = await account.devices(origin)
          if (!current.some(row=>row.online && row.kind==='windows' && row.publicKey===target.publicKey && row.deviceCode===target.deviceCode)) throw new Error('设备状态已变化，请刷新')
          authorized()
          await service.requestSession(target.deviceCode,grant.permission,data.pair || undefined,grant)
          return true
        }
        default: throw new Error('未知账号操作')
      }
    } finally { busy = false }
  })
  win.once('closed',()=>{ ipcMain.removeHandler(channel); if (active===win) active=undefined })
  win.webContents.once('did-finish-load',()=>{
    win.webContents.send('remote-account:ready', {origin})
    win.show()
  })
  try { await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(remoteAccountHtml)) }
  catch (error) { if (!win.isDestroyed()) win.close(); throw error }
}
