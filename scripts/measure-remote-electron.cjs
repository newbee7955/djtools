// Isolated fixture for measuring the shipped Electron engine. It only loads routed product pages.
if (process.versions.electron) {
  const {app} = require('electron')
  if (process.env.REMOTE_SOFTWARE==='1') app.disableHardwareAcceleration()
  app.setPath('userData', process.env.DOUJIAO_MEASUREMENT_PROFILE)
  app.on('window-all-closed', () => {})
} else {
  const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os')
  module.exports = async (playwright, flags, viewport) => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(),'doujiao-rtc-profile-'))
    let app
    try {
      app = await playwright._electron.launch({executablePath:require('electron'),args:[...flags,'--user-data-dir='+profile,__filename],
        env:{...process.env,DOUJIAO_MEASUREMENT_PROFILE:profile}, timeout:30000})
      const version = await app.evaluate(() => process.versions.chrome)
      const context = app.context()
      const openPage = async () => {
        const created = app.waitForEvent('window')
        await app.evaluate(({BrowserWindow}, size) => {
          const shared=process.platform==='win32' && process.env.REMOTE_SOFTWARE!=='1'
          const win = new BrowserWindow({...size,show:false,frame:false,focusable:false,skipTaskbar:true,
            webPreferences:{offscreen:{useSharedTexture:shared},backgroundThrottling:false,sandbox:true,contextIsolation:true}})
          win.webContents.setFrameRate(60)
          win.webContents.on('paint',event=>event.texture?.release())
          globalThis.measurementWindows ??= []
          globalThis.measurementWindows.push(win)
          void win.loadURL('about:blank')
        },viewport)
        return created
      }
      return {version:()=>version, newContext:async()=>({addInitScript:context.addInitScript.bind(context),
        route:context.route.bind(context),newPage:openPage}), close:async()=>{try {await app.close()} finally {await fs.rm(profile,{recursive:true,force:true,maxRetries:3,retryDelay:150})}}}
    } catch (e) {if(app) await app.close(); await fs.rm(profile,{recursive:true,force:true,maxRetries:3,retryDelay:150}); throw e}
  }
}
