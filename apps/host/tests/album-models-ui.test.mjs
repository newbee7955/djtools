import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

test('settings offers manual download, pause, resume, verification, removal and ZIP import without auto-download', {
  skip: !process.env.CHROMIUM_PATH, timeout: 40000
}, async t => {
  const root = resolve(import.meta.dirname, '../../..')
  const result = await build({ write:false, bundle:true, platform:'browser', stdin:{
    resolveDir:root, loader:'jsx', contents:`
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import Panel from './apps/host/src/renderer/src/components/AlbumModelPanel.tsx'
        createRoot(document.querySelector('#app')).render(<Panel theme={{}} />)
      `
  } })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const p = await browser.newPage()
  p.setDefaultTimeout(7000)
  await p.addInitScript(() => {
    window.calls=[]
    const row = {id:'vision',name:'智能搜图',total:100,bytes:0,ready:false,busy:false}
    window.hostAPI = {
      albumModelStatus: async () => [structuredClone(row)],
      albumModelAction: async (action,id) => {
        window.calls.push([action,id])
        if(action==='download')Object.assign(row,{busy:true,bytes:48})
        if(action==='pause')row.busy=false
        if(action==='remove')Object.assign(row,{ready:false,bytes:0})
      },
      albumModelImport: async () => {Object.assign(row,{ready:true,bytes:100});return true}
    }
  })
  p.on('dialog', d => d.accept())
  await p.goto('data:text/html,<div id="app"></div>')
  await p.addScriptTag({ content:result.outputFiles[0].text })
  const button=name=>p.getByRole('button',{name,exact:true})
  await button('下载').waitFor()
  assert.deepEqual(await p.evaluate(()=>window.calls),[])
  await button('下载').click()
  await button('暂停').click()
  await button('继续下载').waitFor()
  await button('导入离线包').click()
  await button('校验并修复').click()
  await button('删除').click()
  await button('下载').waitFor()
  assert.deepEqual(await p.evaluate(()=>window.calls.map(c=>c[0])),['download','pause','verify','remove'])
})
