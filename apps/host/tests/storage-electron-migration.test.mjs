import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire, isBuiltin } from 'node:module'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '../../..')
const require = createRequire(import.meta.url)

// Opt in on a desktop with a usable OS credential store and installed Electron.
test(
  'Electron migrates each old plugin origin into the system-protected vault and erases only its old key',
  {
    skip: process.env.DOUJIAO_ELECTRON_STORAGE_TEST !== '1',
    timeout: 90000,
  },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'doujiao-native-vault-'))
    try {
      const script = join(temp, 'smoke.cjs')
      await writeFile(join(temp,'package.json'),JSON.stringify({name:'doujiao-storage-smoke',main:'smoke.cjs',version:'1.2.0'}))
      await cp(join(root, 'registry/bundled'), join(temp, 'registry/bundled'), { recursive: true })
      const contents = `
      import assert from 'node:assert/strict'
      import {readFile,writeFile} from 'node:fs/promises'
      import {createServer} from 'node:http'
      import {join} from 'node:path'
      import {app, BrowserWindow, session} from 'electron'
      import {PluginManager} from './apps/host/src/main/plugins/plugin-manager'
      import {bundledPlugins,installBundled,upgradeInstalledBundles} from './apps/host/src/main/plugins/bundled-install'
      import {registerPluginScheme,registerPluginProtocol} from './apps/host/src/main/protocol'
      import {migrateLegacyStorageOrigins} from './apps/host/src/main/services/object-storage-resources'
      import {ObjectStorageService} from './apps/host/src/main/services/object-storage-service'
      app.setPath('userData',process.env.DOUJIAO_SMOKE_DATA)
      app.setPath('sessionData',process.env.DOUJIAO_SMOKE_DATA)
      app.disableHardwareAcceleration()
      registerPluginScheme()
      app.on('window-all-closed',()=>{})
      const owners=[['object-storage','doujiao_obj_storage_profiles_v1'],['time-album','doujiao_album_s3_profiles_v1']]
      async function document(owner, action) {
        const win=new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}})
        try{
          await win.loadURL('doujiao-plugin://'+owner+'/.doujiao-migrate-storage')
          return await win.webContents.executeJavaScript(action)
        }finally{win.destroy()}
      }
      app.whenReady().then(async()=>{
        session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(_,callback)=>callback({cancel:true}))
        assert.equal(app.getVersion(),'1.2.0')
        registerPluginProtocol()
        const observed=[]
        const server=createServer((req,res)=>{observed.push({path:req.url,auth:req.headers.authorization});if(req.url.includes('list-type'))res.end('<ListBucketResult/>');else{res.setHeader('content-type','image/png');res.end('pixels')}})
        await new Promise(done=>server.listen(0,'127.0.0.1',done))
        const endpoint='http://127.0.0.1:'+server.address().port
        await writeFile(join(process.env.DOUJIAO_SMOKE_DATA,'object-storage-profiles.json'),JSON.stringify([{id:'host-old',name:'host',provider:'s3',endpoint,region:'us-east-1',accessKeyId:'host-fixture',secretAccessKey:'only-test-secret-host',createdAt:1}]))
        for(const [owner,key] of owners){
          const sample={id:'synthetic',name:owner,provider:'s3',endpoint,pathStyle:true,region:'us-east-1',accessKeyId:'test-id',secretAccessKey:'only-test-secret-'+owner,createdAt:1}
          await document(owner,'localStorage.setItem("keep","yes");localStorage.setItem('+JSON.stringify(key)+','+JSON.stringify(JSON.stringify([sample]))+')')
        }
        await migrateLegacyStorageOrigins()
        const service=ObjectStorageService.getInstance()
        for(const [owner,key] of owners){
          assert.deepEqual(await document(owner,'[localStorage.getItem('+JSON.stringify(key)+'),localStorage.getItem("keep")]'),[null,'yes'])
          const profile=(await service.list(owner)).find(p=>p.id==='synthetic')
          assert.equal(profile.name,owner)
          assert.equal(profile.hasCredentials,true)
          assert.equal(profile.secretAccessKey,undefined)
        }
        assert.ok((await service.list('object-storage')).some(p=>p.id==='host-old'))
        const before=(await service.list('time-album'))[0]
        await service.operate('time-album','synthetic',{op:'listObjects',bucket:'photos',prefix:'a b/'})
        assert.ok(observed[0].auth.includes('Credential=test-id/'))
        assert.ok(observed[0].path.includes('prefix=a%20b%2F'))
        const rotated=await service.save('time-album',{...before,accessKeyId:'rotated-fixture',secretAccessKey:'only-test-secret-new'})
        await assert.rejects(service.readAlbumImage('synthetic',before.revision,'photos','file.png'))
        const pixels=await service.readAlbumImage('synthetic',rotated.revision,'photos','file.png')
        assert.equal(Buffer.from(pixels.bytes).toString(),'pixels')
        assert.ok(observed[1].auth.includes('Credential=rotated-fixture/'))
        await new Promise(done=>server.close(done))
        const disk=await readFile(service.getProfilesPath(),'utf8')
        assert.equal(JSON.parse(disk).version,2)
        assert.ok(!disk.includes('only-test-secret'))
        const manager=PluginManager.getInstance()
        const older=await manager.installFromZip(process.env.DOUJIAO_SMOKE_OLD_ZIP)
        manager.togglePlugin(older.pluginId,false)
        await upgradeInstalledBundles()
        const state=manager.getPluginState('object-storage')
        assert.equal(state.activeVersion,bundledPlugins.find(p=>p.id==='object-storage').version)
        assert.equal(state.enabled,false)
        assert.equal(state.previousVersion,older.version)
        assert.equal(manager.getPluginState('screen-pin'),null)
        await installBundled(bundledPlugins.find(p=>p.id==='screen-pin'))
        assert.equal(manager.getPluginState('screen-pin').enabled,true)
        console.log('verified-origin-migration')
        app.exit(0)
      }).catch(error=>{console.error(error);app.exit(1)})
    `
      await build({
        stdin: { contents, resolveDir: root, loader: 'ts' },
        bundle: true,
        platform: 'node',
        format: 'cjs',
        plugins: [
          {
            name: 'installed-workspace-dependencies',
            setup(builder) {
              builder.onResolve({ filter: /^[^./]/ }, (args) => {
                if (args.path === 'electron' || isBuiltin(args.path))
                  return { path: args.path, external: true }
                return {
                  path: createRequire(join(args.resolveDir, 'smoke.cjs')).resolve(args.path),
                  external: true,
                }
              })
            },
          },
        ],
        outfile: script,
        logLevel: 'silent',
      })
      const env = {
        ...process.env,
        NODE_PATH: join(root, 'node_modules'),
        DOUJIAO_SMOKE_DATA: temp,
        DOUJIAO_SMOKE_OLD_ZIP: join(root, 'registry/releases/object-storage-v1.0.4.zip'),
      }
      delete env.ELECTRON_RUN_AS_NODE
      const { stdout } = await promisify(execFile)(
        require('electron'),
        [temp, '--user-data-dir=' + temp, '--disable-background-networking', '--no-proxy-server'],
        { env, cwd: temp, windowsHide: true, timeout: 70000, maxBuffer: 1024 * 1024 },
      )
      assert.match(stdout, /verified-origin-migration/)
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
    }
  },
)
