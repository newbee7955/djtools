const {app, BrowserWindow, protocol, net, ipcMain} = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const {join, basename} = require('node:path')
const {pathToFileURL} = require('node:url')
const delay = ms=>new Promise(r=>setTimeout(r,ms))
const root=process.env.ALBUM_TEST_ROOT, dist=process.env.ALBUM_TEST_DIST || join(root,'plugins/time-album/dist')
const {PluginViewContainerManager,setAlbumAnalysisActive}=require('./container.cjs')
const scheme='doujiao-plugin'
protocol.registerSchemesAsPrivileged([{scheme,privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}])
// The face model comes from the local npm package. By default only the visual
// embedding response is substituted. Set DOUJIAO_ALBUM_REAL_MODELS=1 to run both on CPU.
const real=process.env.DOUJIAO_ALBUM_REAL_MODELS==='1'
const photoCount=real ? 8 : 32
async function seed() {
  const files=['tiny_face_detector_model','face_landmark_68_tiny_model','face_recognition_model']
    .flatMap(name=>[name+'.bin',name+'-weights_manifest.json'])
  const models=await Promise.all(files.map(async filename=>{
    const response=await fetch('/models/'+filename)
    if(!response.ok)throw Error('Cannot seed '+filename+': '+response.status)
    return [filename,await response.arrayBuffer()]
  }))
  const db=await new Promise((ok,no)=>{const q=indexedDB.open('doujiao_face_ai_db',1);q.onupgradeneeded=()=>q.result.createObjectStore('face_models');q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)})
  await new Promise((ok,no)=>{const tx=db.transaction('face_models','readwrite');for(const [key,value] of models)tx.objectStore('face_models').put(value,key);tx.oncomplete=ok;tx.onabort=()=>no(tx.error)})
  db.close()
  localStorage.setItem('doujiao_album_idle_cluster_enabled','true')
}
async function counts() {
  async function count(database,store){
    if(!(await indexedDB.databases()).some(db=>db.name===database))return 0
    const db=await new Promise(ok=>{const r=indexedDB.open(database);r.onsuccess=()=>ok(r.result)})
    const size=await new Promise(ok=>{const r=db.transaction(store).objectStore(store).count();r.onsuccess=()=>ok(r.result)})
    db.close();return size
  }
  return Promise.all([count('doujiao_face_descriptors_db','photo_faces'),count('time_album_discovery','features')])
}
// Inspect the stored values as well as the counts. These synthetic pictures
// have no faces. A real image embedding must still be finite and non-zero.
async function verifyRecords(real,n) {
  async function rows(database,store) {
    const db=await new Promise((ok,no)=>{const q=indexedDB.open(database);q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)})
    try{return await new Promise((ok,no)=>{const q=db.transaction(store).objectStore(store).getAll();q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)})}
    finally{db.close()}
  }
  const faces=await rows('doujiao_face_descriptors_db','photo_faces')
  if(faces.length!==n || !faces.every(r=>!r.hasFace && r.faces.length===0 && r.analyzedAt>0))throw Error('Invalid face records')
  const vectors=(await rows('time_album_discovery','features')).map(r=>r.value)
  const dim=vectors[0]?.length
  if(vectors.length!==n || !(dim >= (real ? 2 : 1)) || !vectors.every(v=>
    v instanceof Float32Array && v.length===dim && v.every(Number.isFinite) && v.some(x=>x!==0)))throw Error('Invalid stored visual embedding')
  return dim
}
app.whenReady().then(async()=>{
  const manager=PluginViewContainerManager.getInstance()
  ipcMain.handle('fixture:list-album',()=>Array.from({length:photoCount},(_,i)=>({
    name:i+'.gif',relativePath:i+'.gif',size:35,updatedAt:1700000000000
  })))
  ipcMain.handle('plugin:lifecycle:set-album-analysis-active',(e,active)=>{
    assert.equal(e.sender,manager.getPluginContents('time-album'))
    assert.equal(typeof active,'boolean')
    setAlbumAnalysisActive(e.sender,active)
  })
  const local = path=>net.fetch(pathToFileURL(path).href)
  protocol.handle(scheme,async req=>{
    const u=new URL(req.url),p=u.pathname
    if(u.hostname!=='time-album')return new Response('<body>other plugin</body>',{headers:{'Content-Type':'text/html'}})
    if(p==='/index.html'){
      const html=(await fs.readFile(join(dist,'index.html'),'utf8')).replace(/<script type="module" crossorigin src="([^"]+)"><\/script>/,
        (_,url)=>'<script type="module">await ('+seed.toString()+')();await import('+JSON.stringify(url)+')</script>')
      return new Response(html,{headers:{'Content-Type':'text/html; charset=utf-8'}})
    }
    if(p.startsWith('/models/'))return local(join(root,'node_modules/@vladmandic/face-api/model',basename(p)))
    if(p.endsWith('/model-status.json'))return Response.json([{id:'vision',ready:true,busy:false}])
    if(p.startsWith('/album-assets/'))return local(join(root,'apps/host/release/album-assets',basename(p)))
    if(!real && /^\/assets\/visual\.worker-.*\.js$/.test(p))return new Response('onmessage=({data})=>setTimeout(()=>postMessage({id:data.id,vector:new Float32Array([1])}),45)',{headers:{'Content-Type':'application/javascript'}})
    if(p.startsWith('/assets/'))return local(join(dist,'assets',basename(p)))
    return new Response(null,{status:404})
  })
  const win=new BrowserWindow({width:1000,height:680,show:false})
  manager.init(win)
  win.showInactive()
  await manager.showPlugin('time-album')
  const page=manager.getPluginContents('time-album')
  const inferenceErrors=[]
  page.on('console-message', ({level,message})=>{
    if(level==='error'||level==='warning'||/\[FaceAI\]/.test(message))console.error('[album]',message.slice(0,240))
    if(/人脸提取(异常|失败)|Face detect error/.test(message))inferenceErrors.push(message)
  })
  const js=code=>page.executeJavaScript(code)
  const read=()=>js('('+counts.toString()+')()')
  async function until(check,label,ms=22000){
    const end=Date.now()+ms
    do{ if(await check())return;await delay(120) }while(Date.now()<end)
    throw Error(label+'; counts='+await read()+'; '+(await js('document.body.innerText')).slice(0,850))
  }
  const click=text=>js('(()=>{const b=Array.from(document.querySelectorAll("button")).find(b=>(b.getAttribute("aria-label")||b.textContent.trim())==='+JSON.stringify(text)+'); if(b&&!b.disabled){b.click();return true}return false})()')
  // Wait for the asynchronous directory listing, face model warm-up and one
  // actual cache write before asking either page to accelerate its work.
  await until(async()=>(await read())[0]>0,'automatic face scan warms up',30000)
  await until(()=>click('人物'),'open automatic face control')
  // Slow CI may need more time to initialize the visual model than it would
  // take the idle face scanner to finish the fixture. Resume faces manually
  // once the visual model has written its first result.
  await until(()=>js('(()=>{const b=document.querySelector(\'button[role="switch"][aria-checked="true"]\');if(!b)return false;b.click();return true})()'),'pause automatic face scans')
  await until(()=>click('智能搜图'),'open search')
  await until(()=>click('建立索引'),'start visual index')
  await until(async()=>(await read())[1]>0,'visual index writes its first embedding',real ? 120000 : 22000)
  await until(()=>click('人物'),'open people')
  await until(()=>js('(()=>{const b=document.querySelector("button[title*=跳过空闲等待]");if(b&&!b.disabled){b.click();return true}return false})()'),'start explicit face scan')
  await until(()=>click('时间轴'),'navigate inside album')
  await until(async()=>{const [f,v]=await read();return f>0&&v>0},'commit initial records',60000)
  const before=await read()
  assert.ok(before.every(v=>v<photoCount),'fixture must detach before either task finishes: '+before)
  await manager.showPlugin('other-plugin')
  assert.equal(manager.getActivePluginId(),'other-plugin')
  assert.equal(page.getBackgroundThrottling(),false,'the hidden album still has pending work; counts='+before)
  assert.equal(manager.getPluginContents('other-plugin').getBackgroundThrottling(),true)
  await until(async()=>{const now=await read();return now.every((v,i)=>v>before[i])},'both progress with another plugin open',45000)
  const after=await read()
  manager.hideCurrentPlugin() // settings/market, no plugin attached
  await until(async()=>(await read()).every(v=>v===photoCount),'finish while settings is visible',real ? 200000 : 60000)
  await until(()=>page.getBackgroundThrottling(),'restore normal scheduling')
  assert.deepEqual(inferenceErrors,[])
  const dimensions=await js('('+verifyRecords.toString()+')('+real+','+photoCount+')')
  console.log('completed both indexes while detached',JSON.stringify({real,before,otherPlugin:after,settings:await read(),dimensions}))
  await manager.showPlugin('time-album')
  assert.equal(manager.getPluginContents('time-album'),page)
  assert.deepEqual(await read(),[photoCount,photoCount])
  manager.destroyAll();win.destroy();app.quit()
}).catch(e=>{console.error(e);app.exit(1)})
