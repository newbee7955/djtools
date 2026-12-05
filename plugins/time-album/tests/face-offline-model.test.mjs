import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright'

// DOUJIAO_FACE_MODEL_TEST=1 enables the real, offline InsightFace ONNX models (SCRFD + ArcFace 512d)
// in a disposable browser. CHROMIUM_PATH can point at a system Chromium if Playwright has none.
test('offline InsightFace ONNX models recognize two small faces across a group, a crop and a lightly edited crop', {
  skip: process.env.DOUJIAO_FACE_MODEL_TEST !== '1',
  timeout: 120000,
}, async t => {
  const src = fileURLToPath(new URL('../src/lib/', import.meta.url))
  const { outputFiles } = await build({
    stdin: { resolveDir: src, contents: `export * from './face-recognition';
      export { faceCatalog, groupPhotoFaces, cosineSimilarity } from './face-grouping';
      export { saveModelFile, FACE_MODEL_FILES } from './face-model-storage';` },
    bundle: true, write: false, format: 'iife', globalName: 'album',
  })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const externalRequests = []
  const ortDistDir = new URL('../../../node_modules/onnxruntime-web/dist/', import.meta.url)
  await page.route('**/*', async route => {
    const url = route.request().url()
    if (url === 'http://face.test/') {
      return route.fulfill({ contentType: 'text/html', body: '<html></html>' })
    }
    if (url.startsWith('http://face.test/album-assets/')) {
      const name = url.slice('http://face.test/album-assets/'.length)
      const buf = await readFile(new URL(name, ortDistDir))
      return route.fulfill({ contentType: name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript', body: buf })
    }
    externalRequests.push(url)
    return route.abort()
  })
  await page.goto('http://face.test/')
  await page.addScriptTag({ content: outputFiles[0].text })
  const modelDir = new URL('../../../registry/models/face/', import.meta.url)
  for (const name of await page.evaluate(() => album.FACE_MODEL_FILES.map(f => f.name))) {
    const bytes = await readFile(new URL(name, modelDir))
    await page.evaluate(([name, base64]) => album.saveModelFile(name, Uint8Array.from(atob(base64), x => x.charCodeAt(0)).buffer),
      [name, bytes.toString('base64')])
  }
  const jpg = await readFile(new URL('./fixtures/sample-group.jpg', import.meta.url))
  const stats = await page.evaluate(async base64 => {
    await album.loadFaceApiModels()
    const sample = new Image()
    sample.src = 'data:image/jpeg;base64,' + base64
    await sample.decode()
    const canvas = (width, height) => Object.assign(document.createElement('canvas'), { width, height })
    const crop = (x, y, width, height) => {
      const c = canvas(260, 320)
      c.getContext('2d').drawImage(sample, x, y, width, height, 0, 0, c.width, c.height)
      return c
    }
    // The first and fourth subjects in the supplied four-person picture.
    const left = crop(132, 290, 385, 474), right = crop(1405, 130, 412, 507)
    const group = canvas(1600, 960), gc = group.getContext('2d')
    gc.fillStyle = '#aaaaaa'
    gc.fillRect(0, 0, group.width, group.height)
    gc.drawImage(left, 310, 380, 120, 148)
    gc.drawImage(right, 1060, 350, 120, 148)
    const variant = canvas(260, 320), vc = variant.getContext('2d')
    vc.fillStyle = '#888888'
    vc.fillRect(0, 0, 260, 320)
    vc.translate(130, 160)
    vc.rotate(5 * Math.PI / 180)
    vc.filter = 'brightness(0.92)'
    vc.drawImage(left, -130, -160)
    const detect = c => album.detectFacesInImage(c.toDataURL('image/jpeg', .91))
    const a = await detect(left), b = await detect(right)
    let retries = 0
    // Simulate an expired remote original via an undecodable local payload.
    const av = await album.detectFacesInImage('data:image/jpeg;base64,AA==', async () => {
      retries++
      return variant.toDataURL('image/jpeg', .91)
    })
    const both = (await detect(group)).sort((l, r) => l.box.x - r.box.x)
    const original = await album.detectFacesInImage(sample)
    const closeup = canvas(1040, 1280)
    closeup.getContext('2d').drawImage(left, 0, 0, closeup.width, closeup.height)
    const big = await detect(closeup)
    const rows = [['left', a], ['right', b], ['variant', av], ['together', both]].flatMap(([photoId, faces]) =>
      faces.map(({ score, descriptor }, faceIndex) => ({ photoId, faceIndex, score, descriptor })))
    const groups = album.groupPhotoFaces(rows, [], album.faceCatalog(rows), true).people
      .map(p => p.photoIds.sort().join(',')).sort()
    const sim = (p, q) => p && q ? album.cosineSimilarity(p.descriptor, q.descriptor) : null
    return {
      counts: [a.length, b.length, av.length, both.length],
      boxes: both.map(f => f.box),
      scores: [...a, ...b, ...av, ...both].map(f => Number(f.score.toFixed(3))),
      lengths: [...a, ...b, ...av, ...both].map(f => f.descriptor.length),
      retries, groups, original: original.length, closeup: big.length,
      enlargedSim: sim(a[0], big[0]),
      variantSim: sim(a[0], av[0]),
      leftSim: sim(a[0], both[0]),
      rightSim: sim(b[0], both[1]),
      differentSim: sim(a[0], b[0])
    }
  }, jpg.toString('base64'))
  t.diagnostic(JSON.stringify(stats))
  assert.deepEqual(externalRequests, [], 'model analysis must make zero external network requests')
  assert.deepEqual(stats.counts, [1, 1, 1, 2])
  assert.equal(stats.retries, 1)
  assert.equal(stats.original, 4)
  assert.equal(stats.closeup, 1)
  assert.deepEqual(stats.groups, ['left,together,variant', 'right,together'])
  assert.deepEqual(stats.lengths, [512, 512, 512, 512, 512])
  assert.ok(stats.boxes[0].x > 300 && stats.boxes[0].x < 430 && stats.boxes[1].x > 1050 && stats.boxes[1].x < 1180)
  assert.ok([stats.enlargedSim, stats.variantSim, stats.leftSim, stats.rightSim].every(x => x > 0.65), 'same-person cosine sim must be high')
  assert.ok(stats.differentSim < 0.30, 'different-person cosine sim must be well separated')
})
