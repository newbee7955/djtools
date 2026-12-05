import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright'

test('legacy no-face retries and original face indexes survive an IndexedDB reopen', {
  skip: process.env.DOUJIAO_ALBUM_UI_TEST !== '1',
}, async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../src/lib/face-cache-store.ts', import.meta.url))],
    bundle: true, write: false, format: 'iife', globalName: 'faces',
  })
  const page = await browser.newPage()
  await page.route('http://album.test/', route => route.fulfill({ body: '<html></html>', contentType: 'text/html' }))
  await page.goto('http://album.test/')
  await page.addScriptTag({ content: outputFiles[0].text })
  const before = await page.evaluate(async () => {
    await faces.getAnalyzedPhotoIdSet()
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('doujiao_face_descriptors_db', 1)
      req.onsuccess = () => {
        const db = req.result, tx = db.transaction('photo_faces', 'readwrite'), store = tx.objectStore('photo_faces')
        const face = score => ({ descriptor: Array(128).fill(0.21), score, box: { x: 45, y: 23, width: 25, height: 30 } })
        store.put({ photoId: 'old-empty', hasFace: false, faces: [] })
        store.put({ photoId: 'old-pair', hasFace: true, faces: [face(0.14), face(0.95)] })
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onabort = () => reject(tx.error)
      }
    })
    return [...await faces.getLegacyEmptyPhotoIds()]
  })
  assert.deepEqual(before, ['old-empty'])
  await page.evaluate(() => faces.savePhotoFaces('old-empty', []))
  await page.reload()
  await page.addScriptTag({ content: outputFiles[0].text })
  const after = await page.evaluate(async () => ({
    legacy: [...await faces.getLegacyEmptyPhotoIds()], keys: [...await faces.getAnalyzedPhotoIdSet()],
    indexes: (await faces.getAllCachedFaceRecords()).map(f => [f.faceIndex, f.score]),
  }))
  assert.deepEqual(after, { legacy: [], keys: ['old-empty','old-pair'], indexes: [[0,0.14],[1,0.95]] })
})
