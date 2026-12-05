import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const deps = {
  'face-model-storage': ['isFaceModelReady'],
  'face-recognition': ['loadFaceApiModels', 'detectFacesInImage', 'clusterFaces', 'findBestMatchingPerson'],
  'face-cache-store': ['getAnalyzedPhotoIdSet', 'getAllCachedFaceRecords', 'getLegacyEmptyPhotoIds','getCachedPhotoFace', 'savePhotoFaces', 'deletePhotoFaces'],
  'thumbnail-cache': ['getThumbnail'],
  'people-store': ['getStoredPeople', 'createPerson', 'saveAllPeople','archiveLegacyPeople','getPeopleArchiveSourceKey'],
  'face-image-source': ['faceImageSource','faceImagePreview'],
}
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/lib/idle-cluster-service.ts', import.meta.url))],
  bundle: true, write: false, format: 'iife', globalName: 'album',
  plugins: [{ name: 'face-io', setup(api) {
    api.onResolve({ filter: /^\.\// }, args => {
      const path = args.path.slice(2)
      if (path in deps) return { path, namespace: 'face-io' }
    })
    api.onLoad({ filter: /.*/, namespace: 'face-io' }, ({ path }) => ({
      contents: 'export const {' + deps[path].join(',') + '} = globalThis.io',
    }))
  } }],
})
function gate() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}
function setup(options = {}) {
  const cache = new Set()
  const detections = []
  const io = {
    isFaceModelReady: async () => true, loadFaceApiModels: async () => {},
    getAnalyzedPhotoIdSet: async () => new Set(cache), getAllCachedFaceRecords: async () => [],
    getLegacyEmptyPhotoIds: async () => new Set(),
    savePhotoFaces: async id => { cache.add(id) },
    deletePhotoFaces: async ids => { for (const id of ids) cache.delete(id) },
    getStoredPeople: () => [], saveAllPeople: () => {},
    archiveLegacyPeople() {}, getPeopleArchiveSourceKey: () => 'test-source', faceImageSource: async p=>p.dataUrl, faceImagePreview: async()=>undefined,
    detectFacesInImage: async url => { detections.push(url); return [] },
    ...options,
  }
  // The test drives idle slices directly. Only the full-speed loop's short UI yield runs.
  const ctx = { io, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {} }, setInterval() {}, clearTimeout() {},
    setTimeout(fn, ms) { if (ms === 20) queueMicrotask(fn) }, console }
  runInNewContext(outputFiles[0].text, ctx)
  return { service: ctx.album.IdleClusterService.getInstance(), cache, detections }
}
const photos = ['one', 'two'].map(id => ({ id, name: id, dataUrl: id }))
const tick = () => new Promise(resolve => setImmediate(resolve))

test('automatic work stays active between slices and through final clustering, then releases', async () => {
  const finish = gate()
  let reads = 0
  const { service } = setup({ getAllCachedFaceRecords: async () => {
    if (++reads === 2) await finish.promise
    return []
  } })
  await service.setPhotos(photos)
  assert.equal(service.getState().backgroundActive, true)
  service.pause()
  assert.equal(service.getState().backgroundActive, false)
  assert.equal(service.getState().status, 'paused')
  service.resume()
  await tick()
  assert.equal(service.getState().processedCount, 1)
  assert.equal(service.getState().backgroundActive, true)
  const last = service.triggerNextSlice()
  await tick()
  assert.equal(service.getState().status, 'analyzing')
  assert.equal(service.getState().backgroundActive, true)
  finish.resolve()
  await last
  assert.equal(service.getState().status, 'completed')
  assert.equal(service.getState().backgroundActive, false)
  await service.triggerNextSlice()
  assert.equal(reads, 2, 'heartbeats must leave a completed album alone')
})

test('switching views and pressing full speed again joins the in-flight idle scan', async () => {
  const started = gate(), resume = gate()
  const detected = []
  const { service, cache } = setup({ detectFacesInImage: async url => {
    detected.push(url)
    if (url === 'one') { started.resolve(); await resume.promise }
    return []
  } })
  await service.setPhotos(photos)
  const idle = service.triggerNextSlice()
  await started.promise
  const full = service.forceRunAll()
  const states = []
  const unsub = service.subscribe(s => states.push(s))
  unsub()
  const secondView = []
  service.subscribe(s => secondView.push(s))
  assert.equal(secondView[0].isForceRunning, true)
  assert.equal(secondView[0].backgroundActive, true)
  service.setEnabled(false)
  assert.equal(service.getState().backgroundActive, true, 'turning off automatic scans leaves manual work active')
  const repeated = service.forceRunAll()
  const repeatedReset = service.resetAndReclusterAll()
  await service.triggerNextSlice()
  resume.resolve()
  await Promise.all([idle, full, repeated, repeatedReset])
  assert.deepEqual(detected, ['one', 'two'])
  assert.deepEqual([...cache], ['one', 'two'])
  assert.equal(service.getState().isForceRunning, false)
  assert.equal(service.getState().backgroundActive, false)
  assert.equal(service.getState().status, 'completed')
})

test('missing models, disabled automatic scans and failed manual scans release background activity', async () => {
  let ready = false
  const { service } = setup({ isFaceModelReady: async () => ready,
    loadFaceApiModels: async () => { throw Error('broken model') } })
  await service.setPhotos(photos)
  assert.equal(service.getState().status, 'no_model')
  assert.equal(service.getState().backgroundActive, false)
  service.setEnabled(false)
  ready = true
  const work = service.forceRunAll()
  assert.equal(service.getState().backgroundActive, true)
  await assert.rejects(work, /broken model/)
  assert.equal(service.getState().status, 'error')
  assert.equal(service.getState().isForceRunning, false)
  assert.equal(service.getState().backgroundActive, false)
})

test('a source change invalidates blocked full-speed work without blocking the next album', async () => {
  const started = gate(), resume = gate()
  const { service, cache } = setup({ detectFacesInImage: async url => {
    if (url === 'one') { started.resolve(); await resume.promise }
    return []
  } })
  await service.setPhotos(photos)
  const old = service.forceRunAll()
  await started.promise
  service.resetForSourceChange()
  assert.equal(service.getState().backgroundActive, false)
  await service.setPhotos([{ id: 'new', name: 'new', dataUrl: 'new' }])
  await service.forceRunAll()
  resume.resolve()
  await old
  assert.deepEqual([...cache], ['new'])
  assert.equal(service.getState().processedCount, 1)
  assert.equal(service.getState().status, 'completed')
})

test('concurrent heartbeats cannot claim the same unanalyzed photo', async () => {
  const { service, detections } = setup()
  await service.setPhotos(photos)
  await Promise.all([service.triggerNextSlice(), service.triggerNextSlice()])
  assert.deepEqual(detections, ['one'])
})

test('a freshly downloaded model acquires background activity before loading its weights', async () => {
  const loading = gate(), resume = gate()
  let ready = false
  const { service } = setup({
    isFaceModelReady: async () => ready,
    loadFaceApiModels: async () => { loading.resolve(); await resume.promise },
  })
  await service.setPhotos(photos)
  ready = true
  const slice = service.triggerNextSlice()
  await loading.promise
  assert.equal(service.getState().backgroundActive, true)
  service.pause()
  assert.equal(service.getState().backgroundActive, false)
  resume.resolve()
  await slice
  assert.equal(service.getState().status, 'paused')
})

test('pausing while validating an album stops the manual scan before the next photo', async () => {
  const started = gate(), finishFirst = gate()
  const detected = []
  const { service } = setup({ detectFacesInImage: async url => {
    detected.push(url)
    if (url === 'one') { started.resolve(); await finishFirst.promise }
    return []
  } })
  await service.setPhotos(photos)
  const work = service.forceRunAll()
  await started.promise
  service.pause()
  finishFirst.resolve()
  await tick()
  assert.deepEqual(detected, ['one'])
  assert.equal(service.getState().backgroundActive, false)
  assert.equal(service.getState().status, 'paused')
  service.resume()
  assert.equal(service.getState().backgroundActive, true)
  await work
  assert.deepEqual(detected, ['one', 'two'])
  assert.equal(service.getState().backgroundActive, false)
})
test('opt-in missed face scan retries old negatives and missing photos without touching identified faces',async()=>{
  const legacy = new Set(['old-empty','another-album'])
  const {cache,service,detections} = setup({getLegacyEmptyPhotoIds:async()=>new Set(legacy),
    savePhotoFaces:async id=>{legacy.delete(id);cache.add(id)}})
  for (const id of ['old-empty','known-face','current-negative']) cache.add(id)
  await service.setPhotos(['old-empty','known-face','current-negative','new'].map(id=>({id,name:id,dataUrl:id})))
  await service.forceRunAll()
  assert.deepEqual(detections,['new'])
  await service.retryLegacyEmptyPhotos()
  await service.retryLegacyEmptyPhotos()
  assert.deepEqual(detections,['new','old-empty'])
})
test('temporary read failure is never recorded as a no-face photo and can be retried',async()=>{
  let offline=true
  const {cache,service}=setup({faceImageSource:async p=>offline?undefined:p.dataUrl})
  await service.setPhotos(photos);await service.forceRunAll()
  assert.equal(cache.size,0);assert.equal(service.getState().unreadableCount,2)
  offline=false
  await service.forceRunAll()
  assert.deepEqual([...cache],['one','two']);assert.equal(service.getState().unreadableCount,0)
})
