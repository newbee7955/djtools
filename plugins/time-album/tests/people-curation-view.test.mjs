import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright'

test('people and photo views retain stored corrections, merge into a chosen person, split photos and restore a legacy group', {
  skip: process.env.DOUJIAO_ALBUM_UI_TEST !== '1', timeout: 30000,
}, async t => {
  const dir = fileURLToPath(new URL('../src/', import.meta.url))
  const { outputFiles } = await build({
    stdin: { resolveDir: dir, loader: 'tsx', contents: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {PeopleView} from './components/PeopleView'
      import {PhotoViewerModal} from './components/PhotoViewerModal'
      import * as store from './lib/people-store'
      const profiles = ['甲','乙'].map((name,i)=>({id:name,name,photoIds:[name],avatarPhotoId:name,
        faceRefs:[{photoId:name,faceIndex:i}], grouping:'auto',createdAt:1,updatedAt:1}))
      const photos = ['甲','乙','丙'].map(id=>({id,name:id,date:new Date(),size:20,relativePath:id,tags:['人像'],peopleIds:[]}))
      const root = createRoot(document.getElementById('root'))
      const noop = ()=>{}
      const update = (p)=>{store.saveAllPeople(p); render()}
      let viewing = false, incomplete = false, status = 'completed'
      function render() {
        const people = store.getStoredPeople()
        const idleState = {enabled:false,isForceRunning:false,backgroundActive:false,status,processedCount:0,totalCount:3,facesFoundCount:0}
        root.render(viewing ? <PhotoViewerModal photo={photos[0]} photos={photos} people={people} onUpdatePeople={update} onUpdatePhoto={noop} onClose={noop}/> :
          <PeopleView photos={photos} people={people} idleState={idleState} scanIncomplete={incomplete}
            onUpdatePeople={update} onToast={msg=>window.notice=msg} onSelectPhoto={noop} onPlaySlideshow={noop}/>)
      }
      store.saveAllPeople(profiles)
      store.setPeopleArchiveSource?.({type:'local',path:'D:/real'})
      store.archiveLegacyPeople?.([{...profiles[0],id:'old',name:'旧甲',grouping:undefined}])
      window.people = store.getStoredPeople
      window.incomplete = (next)=>{incomplete=next; render()}
      window.noModel = ()=>{status='no_model';render()}
      window.ready = ()=>{window.hasModel=true;status='idle';render()}
      window.viewer = ()=>{viewing=true;render()}
      window.external = ()=>store.createPerson('后台新增',['丙'])
      render()
    ` }, bundle: true, write: false, format: 'iife', define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name:'service',setup(api){
      api.onResolve({filter:/\/idle-cluster-service$/},()=>({path:'idle',namespace:'fake'}))
      api.onResolve({filter:/\/face-model-storage$/},()=>({path:'model',namespace:'fake'}))
      api.onResolve({filter:/\/FaceModelModal$/},()=>({path:'dialog',namespace:'fake'}))
      api.onLoad({filter:/.*/,namespace:'fake'},({path})=>({contents:path==='idle'
        ? 'export const IdleClusterService={getInstance(){return {getState(){return {}},async retryLegacyEmptyPhotos(){window.retryCount=(window.retryCount||0)+1},subscribe(){return ()=>{}}}}}'
        : path==='model' ? 'export const isFaceModelReady=async()=>!!window.hasModel'
        : 'import React from "react";export const FaceModelModal=({onClose})=>React.createElement("button",{onClick:()=>{window.hasModel=true;onClose()}},"下载并关闭")',
        resolveDir:dir}))
    }}]
  })
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  page.setDefaultTimeout(3000)
  const errors=[]
  page.on('pageerror',err=>errors.push(err.message))
  page.on('dialog',d=>d.accept())
  await page.route('http://album.test/**',r=>r.fulfill(r.request().url().endsWith('.js')
    ? {body:outputFiles[0].text,contentType:'text/javascript'}
    : {body:'<div id="root"></div><script src="/test.js"></script>',contentType:'text/html'}))
  await page.goto('http://album.test/')
  const btn=name=>page.getByRole('button',{name,exact:true})
  await page.getByRole('heading',{name:'甲',exact:true}).waitFor()
  assert.equal(await btn('一键归入新人物').count(),0)
  const regroup=btn('用缓存重新分组')
  assert.equal(await regroup.isEnabled(),true)
  // All photos can already be cached on a machine with no recognition model installed.
  assert.equal(await btn('补扫旧版漏检').isDisabled(),true)
  await page.evaluate(()=>window.noModel())
  await page.getByText('离线人脸识别模型未就绪').waitFor()
  assert.equal(await btn('补扫旧版漏检').isDisabled(),true)
  await btn('下载模型').click()
  await btn('下载并关闭').click()
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='补扫旧版漏检' && !b.disabled))
  await page.evaluate(()=>window.ready())
  await btn('补扫旧版漏检').click()
  assert.equal(await page.evaluate(()=>window.retryCount),1)
  await page.evaluate(()=>window.incomplete(true))
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='用缓存重新分组' && b.disabled))
  await page.evaluate(()=>window.incomplete(false))
  await page.getByRole('heading',{name:'甲',exact:true}).click()
  await btn('合并其他人物').click()
  await page.getByLabel('要并入的人物').selectOption('乙')
  await btn('确认合并').click()
  assert.deepEqual(await page.evaluate(()=>window.people().map(p=>[p.name,p.photoIds,p.grouping])),[['甲',['甲','乙'],'manual']])
  await btn('拆出新人物').click()
  await page.getByRole('checkbox',{name:'乙',exact:true}).check()
  await page.getByLabel('新人物姓名').fill('女儿')
  await btn('确认拆分').click()
  assert.deepEqual(await page.evaluate(()=>window.people().map(p=>[p.name,p.photoIds,p.excludedPhotoIds||[]])),[['甲',['甲'],['乙']],['女儿',['乙'],[]]])
  await page.getByTitle('返回所有人物').click()
  await btn('查看旧分组备份').click()
  await page.getByText('旧甲 · 1 张照片').click()
  await btn('恢复为手动人物').click()
  const restored = await page.evaluate(()=>window.people().find(p=>p.name==='旧甲'))
  assert.equal(restored.grouping,'manual')
  assert.equal(restored.avatarPhotoId,'甲')
  await page.evaluate(()=>window.viewer())
  await page.getByTitle('移除关联').first().waitFor()
  await page.evaluate(()=>window.external())
  await page.getByTitle('移除关联').first().click()
  assert.deepEqual(await page.evaluate(()=>window.people().find(p=>p.name==='甲').faceRefs),[])
  assert.deepEqual(await page.evaluate(()=>window.people().find(p=>p.name==='甲').excludedPhotoIds),['乙','甲'])
  assert.ok(await page.evaluate(()=>window.people().some(p=>p.name==='后台新增')))
  assert.deepEqual(errors,[])
})
