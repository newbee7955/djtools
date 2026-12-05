import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright'

test('legacy 128d caches trigger upgrade rescan while revision-3 512d face indexes survive IndexedDB reopen', {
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
        const legacyFace = score => ({ descriptor: Array(128).fill(0.21), score, box: { x: 45, y: 23, width: 25, height: 30 } })
        store.put({ photoId: 'old-empty', hasFace: false, faces: [] })
        store.put({ photoId: 'old-128d', hasFace: true, faces: [legacyFace(0.95)], detectorRevision: 2 })
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onabort = () => reject(tx.error)
      }
    })
    return {
      legacyEmpty: [...await faces.getLegacyEmptyPhotoIds()],
      analyzed: [...await faces.getAnalyzedPhotoIdSet()],
      cached: await faces.getAllCachedFaceRecords()
    }
  })
  assert.deepEqual(before.legacyEmpty, ['old-empty'])
  assert.deepEqual(before.analyzed, [], 'legacy v1/v2 records must not block InsightFace v3 re-scan')
  assert.deepEqual(before.cached, [], 'legacy 128d descriptors must not leak into 512d clustering')

  await page.evaluate(async () => {
    const face512 = score => ({ descriptor: Float32Array.from({ length: 512 }, (_, i) => i === 0 ? 1 : 0), score, box: { x: 10, y: 20, width: 30, height: 40 } })
    await faces.savePhotoFaces('old-empty', [])
    await faces.savePhotoFaces('new-pair', [face512(0.14), face512(0.95)])
  })
  await page.reload()
  await page.addScriptTag({ content: outputFiles[0].text })
  const after = await page.evaluate(async () => ({
    legacy: [...await faces.getLegacyEmptyPhotoIds()],
    keys: [...await faces.getAnalyzedPhotoIdSet()].sort(),
    indexes: (await faces.getAllCachedFaceRecords()).map(f => [f.faceIndex, f.score, f.descriptor.length]),
  }))
  assert.deepEqual(after, { legacy: [], keys: ['new-pair', 'old-empty'], indexes: [[0, 0.14, 512], [1, 0.95, 512]] })
})
