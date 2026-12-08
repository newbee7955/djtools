import { app, BrowserWindow, dialog, ipcMain, screen, shell } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { confirmRemoteAction, requestRemoteConsent } from './remote-consent.ts'
import { AccountActionError, type HumanPurpose } from '../services/remote-assist/account-client.ts'
import { remoteAccountHtml } from './remote-account-html.ts'
import { RemoteAssistService } from '../services/remote-assist/remote-assist-service.ts'
import { shouldProtectAccountWindow, type RemoteAssistSessionStatus } from '../services/remote-assist/remote-assist-contract.ts'

let active: BrowserWindow | undefined

function presentAccountWindow(win: BrowserWindow, parent: BrowserWindow | null) {
  if (win.isMinimized()) win.restore()
  const bounds = win.getBounds()
  // A live window can still sit on the old virtual desktop after a monitor is disconnected.
  const reachable = screen.getAllDisplays().some(({workArea: area}) =>
    Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x) >= 64 &&
    bounds.y >= area.y && bounds.y + 24 <= area.y + area.height)
  if (!reachable) {
    const display = parent && !parent.isDestroyed() ? screen.getDisplayMatching(parent.getBounds()) : screen.getPrimaryDisplay()
    const area = display.workArea
    win.setPosition(area.x + Math.max(0,Math.floor((area.width-bounds.width)/2)),
      area.y + Math.max(0,Math.floor((area.height-bounds.height)/2)))
  }
  win.show()
  win.focus()
}

export async function openRemoteAccountWindow(parent: BrowserWindow | null) {
  if (active && !active.isDestroyed()) { presentAccountWindow(active, parent); return }
  const service = RemoteAssistService.getInstance()
  await service.initialize()
  if (active && !active.isDestroyed()) { presentAccountWindow(active, parent); return }
  const account = service.account
  const origin = account.origin()
  // Preload path must not depend on this module's chunk depth: electron-vite
  // code-splits this file into out/main/chunks/, where __dirname-relative
  // '../preload/…' no longer resolves. Anchor on the app path instead.
  const preloadCandidates = [
    join(app.getAppPath(), 'out/preload/remoteAccount.cjs'),
    join(__dirname, '../preload/remoteAccount.cjs'),
    join(__dirname, '../../preload/remoteAccount.cjs')
  ]
  const preloadPath = preloadCandidates.find((c) => existsSync(c))
  if (!preloadPath) throw new Error('账号窗口组件缺失(remoteAccount)，请重新安装豆角工具箱')
  const win = new BrowserWindow({
    ...(parent && !parent.isDestroyed() ? {parent} : {}), title:'豆角工具箱 · 账号与设备',
    width:550, height:660, minWidth:380, minHeight:360, show:false, autoHideMenuBar:true,
    webPreferences:{ sandbox: true, contextIsolation:true, nodeIntegration:false, devTools:false,
      preload:preloadPath }
  })
  let contentProtected = false
  const syncContentProtection = (status: Pick<RemoteAssistSessionStatus, 'role' | 'phase'>) => {
    const next = shouldProtectAccountWindow(status)
    if (next === contentProtected || win.isDestroyed()) return
    contentProtected = next
    win.setContentProtection(next)
  }
  syncContentProtection(service.getState())
  const unsubscribeProtection = service.onEvent((event) => {
    if (event.type === 'session-state') syncContentProtection(event.status)
    else if (event.type === 'session-ended') syncContentProtection({ role: 'controlled', phase: 'idle' })
  })
  active = win
  let busy = false
  let humanPurpose:HumanPurpose|undefined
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
      // A remotely controlled desktop must never authorize new controllers or change account credentials.
      if (['grant','code','complete','login','bind','unbind','human-page','trusted-connect'].includes(action)) service.requireLocalAccountUser()
      switch (action) {
        case 'status': {
          const info = await service.getDeviceInfo()
          return {origin, publicKey:service.localAccountKey(), deviceCode:info.deviceCode, displayName:info.displayName, email:await account.me(origin)}
        }
        case 'login': {
          service.stopAccountAccess('account-changed')
          const email=await account.login(origin,data.email,data.password,data.humanProof)
          humanPurpose=undefined
          await account.resumeBinding(origin)
          return email
        }
        case 'code': {
          await account.sendCode(origin,data.mode,data.email,data.invite,data.humanProof)
          humanPurpose=undefined
          return true
        }
        case 'human-page': {
          if (!humanPurpose || data.purpose!==humanPurpose) throw new Error('当前操作没有待完成的验证')
          await shell.openExternal(account.humanUrl(origin,humanPurpose))
          return true
        }
        case 'complete': return await account.complete(origin,data.mode,data.email,data.code,data.password)
        case 'logout': service.stopAccountAccess('logout'); return await account.logout(origin)
        case 'bind': return await account.bind(origin)
        case 'devices': return await account.devices(origin)
        case 'access': {
          const grants=await account.grants(origin), local=service.localGrants(origin)
          const displays=screen.getAllDisplays().filter(d=>d.id!==-1).map((d,i)=>({id:String(d.id),name:d.label||'显示器 '+(i+1)}))
          return {grants, local, displays}
        }
        case 'grant': {
          const epoch=service.requireLocalAccountUser()
          const devices=await account.devices(origin), peer=devices.find(d=>d.publicKey===data.controllerKey)
          const monitor=screen.getAllDisplays().find(d=>d.id!==-1 && String(d.id)===data.displayId)
          if(!peer || !monitor || !['view','control'].includes(data.permission)) throw new Error('请选择设备、权限和显示器')
          const fingerprint=peer.publicKey.slice(-18)
          if(!await confirmRemoteAction(win,{heading:'允许此设备免确认连接本机？',subject:peer.name+' · '+peer.deviceCode,
            detail:'控制端公钥尾段 '+fingerprint+'。可以在本机解锁时'+(data.permission==='control'?'查看并操作':'查看')+' '+(monitor.label||'显示器 '+monitor.id)+'。文件和剪贴板关闭。随时可在本窗口撤销。',action:'授权此设备'})) throw new Error('已取消授权')
          authorized()
          service.requireLocalAccountUser(epoch)
          return await service.trustController(origin,peer.publicKey,data.permission,String(monitor.id))
        }
        case 'unbind': {
          const epoch=service.requireLocalAccountUser()
          const row=(await account.devices(origin)).find(d=>d.publicKey===data.publicKey)
          if(!row) throw new Error('此设备已解绑，请刷新列表')
          if(!await confirmRemoteAction(win,{heading:'从账号移除此设备？',subject:row.name+' · '+row.deviceCode,
            detail:'此设备的免确认授权将撤销，相关账号远控会话将断开。要再次使用，需要在设备上重新绑定。',action:'解绑设备'})) throw new Error('已取消解绑')
          authorized();service.requireLocalAccountUser(epoch)
          return await service.unbindDevice(origin,row.publicKey)
        }
        case 'revoke': {
          const [devices,grants]=await Promise.all([account.devices(origin),account.grants(origin)])
          const grant=grants.find(g=>g.grantId===data.grantId)
          if(!grant) throw new Error('授权已撤销，请刷新列表')
          const label=(key:string)=>{const d=devices.find(row=>row.publicKey===key);return d?d.name+' ('+d.deviceCode+')':key.slice(-18)}
          if(!await confirmRemoteAction(win,{heading:'撤销此设备授权？',subject:label(grant.controllerKey)+' → '+label(grant.targetKey),detail:'使用此授权的会话会断开，以后需要重新授权。',action:'撤销授权'})) throw new Error('已取消撤销')
          authorized()
          return await service.revokeTrust(origin,data.grantId)
        }
        case 'pause': return service.pauseTrustedAccess(origin)
        case 'trusted-connect': return await service.requestTrustedSession(origin,data.targetKey,data.permission==='control'?'control':'view')
        case 'connect': {
          const devices = await account.devices(origin)
          const target = devices.find(row=>row.publicKey === data.publicKey && row.deviceCode === data.deviceCode && row.online && row.kind==='windows')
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
          await service.requestSession(target.deviceCode,grant.permission,data.pair || undefined,grant,target.publicKey)
          return true
        }
        default: throw new Error('未知账号操作')
      }
    } catch(error) {
      if (error instanceof AccountActionError) {
        if(error.code==='HUMAN_REQUIRED')humanPurpose=error.purpose
        if(error.code==='SESSION_EXPIRED')service.stopAccountAccess('login-expired')
        return {accountError:error.code,purpose:error.purpose}
      }
      throw error
    } finally { busy = false }
  })
  win.once('closed',()=>{ unsubscribeProtection(); ipcMain.removeHandler(channel); ipcMain.removeHandler(loadedChannel); if (active===win) active=undefined })
  win.webContents.on('preload-error', (_event, _preloadPath, error) => {
    console.error('[remote-account] preload failed:', error)
  })
  // Preload acks right after wiring the UI. No ack + no crash = silent dead
  // window, so escalate to a visible dialog instead of leaving dead buttons.
  let loadedAck = false
  const loadedChannel = 'remote-account:loaded'
  const onLoaded = (event: Electron.IpcMainEvent) => {
    if (win.isDestroyed() || event.sender !== win.webContents) return
    loadedAck = true
  }
  ipcMain.on(loadedChannel, onLoaded)
  const loadedTimer = setTimeout(() => {
    if (loadedAck || win.isDestroyed()) return
    void dialog.showMessageBox(win, {
      type: 'warning',
      title: '账号窗口初始化失败',
      message: '账号窗口界面未能正常初始化，按钮将无响应。',
      detail: '可能原因：安装包缺失组件或被安全软件拦截。请重启豆角工具箱后再试，仍失败请重新安装。',
      buttons: ['确定'],
      noLink: true,
    }).catch(() => {})
  }, 6000)
  if (loadedTimer.unref) loadedTimer.unref()
  win.once('closed', () => clearTimeout(loadedTimer))
  win.webContents.once('did-finish-load',()=>{
    win.webContents.send('remote-account:ready', {origin})
    presentAccountWindow(win, parent)
  })
  try { await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(remoteAccountHtml)) }
  catch (error) { if (!win.isDestroyed()) win.close(); throw error }
}
