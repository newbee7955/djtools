import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright'

// Real components, service and IndexedDB. Only the neural model is replaced to hold one photo in flight.
test('a model-dialog scan survives leaving and reopening the people page', {
  skip: process.env.DOUJIAO_ALBUM_UI_TEST !== '1', timeout: 20000,
}, async t => {
  const dir = fileURLToPath(new URL('../src/', import.meta.url))
  const { outputFiles } = await build({
    stdin: { resolveDir: dir, loader: 'tsx', contents: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {PeopleView} from './components/PeopleView'
      import {IdleClusterService} from './lib/idle-cluster-service'
      const service = window.service = IdleClusterService.getInstance()
      service.setEnabled(false)
      const photos = ['one', 'two'].map(id => ({ id, name:id, dataUrl:id, tags:[], userTags:[], peopleIds:[] }))
      const root = createRoot(document.getElementById('root'))
      window.showPeople = () => root.render(<PeopleView photos={photos} people={[]} onUpdatePeople={()=>{}} onToast={()=>{}} />)
      window.hidePeople = () => root.render(<p>时间轴</p>)
      service.setPhotos(photos).then(window.showPeople)
    ` }, bundle: true, write: false, format: 'iife', define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'face-model', setup(api) {
      api.onResolve({ filter: /\/face-(recognition|model-storage)$/ }, args => ({
        path: args.path.split('/').pop(), namespace: 'face-model',
      }))
      api.onLoad({ filter: /.*/, namespace: 'face-model' }, ({path}) => ({
        contents: path === 'face-recognition' ? `
          export async function loadFaceApiModels() {}
          export async function detectFacesInImage(photo) {
            window.detected ||= []
            window.detected.push(photo)
            if (photo === 'one') await new Promise(r => { window.finishFirst = r })
            return []
          }
          export function clusterFaces() { return [] }
          export function findBestMatchingPerson() { return null }
        ` : 'export const isFaceModelReady=async()=>true, downloadFaceModels=async()=>{}, clearFaceModelCache=async()=>{}, TOTAL_MODEL_BYTES=1',
      }))
    } }],
  })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(3500)
  await page.route('http://album.test/**', route => route.fulfill(route.request().url().endsWith('.js')
    ? { body: outputFiles[0].text, contentType: 'text/javascript' }
    : { body: '<body><div id="root"></div><script src="/test.js"></script></body>', contentType: 'text/html' }))
  await page.goto('http://album.test/')
  await page.getByRole('button', { name: /深度人脸聚类/ }).click()
  await page.getByRole('button', { name: /启动全自动人脸聚类/ }).click()
  await page.waitForFunction(() => window.finishFirst)
  await page.evaluate(() => window.hidePeople())
  await page.getByText('时间轴').waitFor()
  await page.evaluate(() => window.showPeople())
  const full = page.getByTitle('跳过空闲等待，全速增量分析剩余照片并实时归入人物库')
  await full.waitFor()
  assert.equal(await full.isDisabled(), true, 'the reopened page must see the active scan')
  assert.equal(await page.evaluate(() => window.service.getState().backgroundActive), true)
  await page.evaluate(() => window.finishFirst())
  await page.getByText(/人脸扫描与聚类已全部完成/).waitFor()
  assert.equal(await full.isEnabled(), true)
  assert.deepEqual(await page.evaluate(() => window.detected), ['one', 'two'])
  assert.equal(await page.evaluate(() => window.service.getState().backgroundActive), false)
})
