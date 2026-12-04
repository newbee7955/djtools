import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { generateKeyPairSync, createHash } from 'node:crypto'
import { createRequire, isBuiltin } from 'node:module'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { _electron } from 'playwright'
import { WebSocketServer } from 'ws'
const root=resolve(import.meta.dirname,'../../..'), require=createRequire(import.meta.url)
test('trusted Electron window registers, logs in, binds, lists, selects for manual consent, logs out and resets using loopback only',{
  skip:process.env.DOUJIAO_ELECTRON_ACCOUNT_TEST!=='1',timeout:65000
},async()=>{
  const temp=await mkdtemp(join(tmpdir(),'doujiao-account-window-'))
  const requests=[]
  let requireHuman=true, expired=false
  const peerKey=generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'})
  const peer={deviceCode:String(BigInt('0x'+createHash('sha256').update(peerKey).digest('hex').slice(0,12))%900000000n+100000000n),
    publicKey:peerKey.toString('base64'),name:'Offline Lab PC',kind:'windows',online:true,lastSeenAt:Date.now()}
  const devices=[peer], grants=[]
  const mail='demo@example.test', pw='a demo password 123'
  const server=createServer(async(req,res)=>{
    let body=''; for await(const chunk of req) body+=chunk
    const route=req.url.slice('/v1/account/'.length), args=body?JSON.parse(body):{}
    requests.push(route)
    const reply = data=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(data))}
    if (route==='login') {
      if(requireHuman && args.humanProof!=='c'.repeat(24)){res.writeHead(428,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'HUMAN_REQUIRED'}))}
      requireHuman=false;expired=false;return reply({email:mail,token:'testLoopbackAccountToken'})
    }
    if (['register/code','register/complete','reset/code','reset/complete'].includes(route)) return reply({ok:true})
    if(expired || req.headers.authorization!=='Bearer testLoopbackAccountToken'){res.writeHead(401);return res.end()}
    if(route==='me') return reply({email:mail})
    if(route==='grants' && req.method==='GET')return reply({grants})
    if(route==='grants' && req.method==='POST'){
      const grantId='00000000-1010-4000-8000-000000000001'
      grants.push({grantId,controllerKey:args.controllerKey,targetKey:devices[1].publicKey,permission:args.permission})
      return reply({grantId})
    }
    if(route==='grants/revoke')grants.length=0
    if(route==='devices/unbind'){const i=devices.findIndex(d=>d.publicKey===args.publicKey);if(i>=0)devices.splice(i,1);return reply({ok:true})}
    if(route==='devices') return reply({devices})
    if(route==='devices/challenge') return reply({challenge:'one-time-test'})
    if(route==='devices/bind') devices.push({...args,online:true,lastSeenAt:Date.now()})
    reply({ok:true})
  })
  const ws=new WebSocketServer({server})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  let app
  try{
    await mkdir(join(temp,'main')); await mkdir(join(temp,'preload'))
    await writeFile(join(temp,'package.json'),JSON.stringify({name:'remote-account-smoke',version:'0.0.1',main:'main/start.cjs'}))
    const common={bundle:true,platform:'node',format:'cjs',target:'node22',external:['electron'],logLevel:'silent'}
    await Promise.all(['remote-account','remote-consent'].map(n=>build({...common,
      entryPoints:[join(root,'apps/host/src/preload',n+'.ts')],outfile:join(temp,'preload',n==='remote-account'?'remoteAccount.cjs':'remoteConsent.cjs')})))
    await build({...common,stdin:{contents:`
      import {app} from 'electron';
      import {openRemoteAccountWindow} from './apps/host/src/main/container/remote-account-window.ts';
      app.whenReady().then(()=>openRemoteAccountWindow(null)).catch(e=>{console.error(e);app.exit(2)})
    `,resolveDir:root},outfile:join(temp,'main/start.cjs'),plugins:[{name:'runtime',setup(b){ b.onResolve({filter:/^[^./]/},a=>
      a.path==='electron'||isBuiltin(a.path)?{path:a.path,external:true}:{path:require.resolve(a.path),external:true}) }}]})
    const env={...process.env,DOUJIAO_SIGNAL_URL:'ws://127.0.0.1:'+server.address().port+'/v1/signal'}
    delete env.ELECTRON_RUN_AS_NODE
    app=await _electron.launch({args:[temp,'--user-data-dir='+join(temp,'profile'),'--disable-background-networking','--no-proxy-server'],env,
      executablePath:require('electron'), timeout:18000})
    const page=await app.firstWindow()
    const idle=await app.evaluate(({powerMonitor})=>powerMonitor.getSystemIdleState(1))
    console.info('Windows/Electron lock sensor during smoke:',idle)
    assert.ok(['idle','active'].includes(idle),'Smoke grant creation requires an unlocked desktop. Locked/unknown fail closed.')

    const closeByClick=async(win,button)=>{
      // Windows can close between mouse-down/up. The parent page assertion verifies the decision.
      try{await button.click({timeout:6000})}catch(e){if(!win.isClosed())throw e}
    }
    const click=id=>page.locator('#'+id).click({timeout:8000})
    const fill=(id,v)=>page.locator('#'+id).fill(v)
    const contains=(id,v)=>page.waitForFunction(([id,v])=>document.getElementById(id)?.textContent.includes(v),[id,v],{timeout:8000})
    await contains('origin','127.0.0.1');await click('pause');await contains('message','已停止')
    await click('registerTab'); await fill('email',mail); await click('send')
    await contains('message','发送'); await fill('code','123456'); await fill('password',pw); await click('submit')
    await contains('message','已完成'); await fill('password',pw); await click('submit')
    await contains('message','需要人机验证')
    await click('openHuman'); await contains('message','HTTPS')
    await fill('humanProof','c'.repeat(24)); await click('submit')
    await contains('user',mail); await click('bind'); await contains('bind','已绑定')
    const grantDialog=app.waitForEvent('window');await click('trust')
    const native=await grantDialog;await closeByClick(native,native.locator('#allow'))
    await contains('trustList','仅查看')
    const revokeDialog=app.waitForEvent('window');await page.locator('#trustList button').click()
    const revoke=await revokeDialog;await closeByClick(revoke,revoke.locator('#allow'))
    await page.waitForFunction(()=>document.getElementById('trustList').children.length===0)
    await page.getByRole('button',{name:'选择电脑'}).click()
    const prompt=app.waitForEvent('window'); await click('connect')
    const consent=await prompt
    await closeByClick(consent,consent.getByRole('button',{name:'取消'}))
    await contains('message','已取消')
    const unbindPrompt=app.waitForEvent('window');await page.locator('#devices .device').filter({hasText:peer.name}).getByText('解绑').click()
    const unbind=await unbindPrompt;assert.match(await unbind.locator('#peer').textContent(),/Offline Lab PC/)
    await closeByClick(unbind,unbind.locator('#allow'));await contains('message','已解绑')
    assert.ok(!devices.some(d=>d.publicKey===peer.publicKey))
    expired=true;await click('refresh');await contains('message','已过期')
    await fill('password',pw);await click('submit');await contains('user',mail)
    await click('logout'); await contains('message','已退出')
    await click('resetTab'); await click('send'); await contains('message','发送')
    await fill('code','123456'); await fill('password','new demo password 456'); await click('submit'); await contains('message','已完成')
    assert.ok(['register/code','register/complete','login','me','devices','devices/challenge','devices/bind','grants','grants/revoke','devices/unbind','logout','reset/code','reset/complete'].every(route=>requests.includes(route)))
  } finally {
    await app?.close().catch(()=>{})
    for (const socket of ws.clients) socket.terminate()
    ws.close(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve))
    await rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:120})
  }
})
