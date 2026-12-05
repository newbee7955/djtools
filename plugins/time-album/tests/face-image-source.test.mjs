import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const entry = fileURLToPath(new URL('../src/lib/face-image-source.ts', import.meta.url))
async function fixture(readFile, getThumbnail) {
  assert.ok(existsSync(entry), 'both scans need one shared original-image selector')
  const { outputFiles } = await build({
    entryPoints: [entry], bundle: true, write: false, format: 'iife', globalName: 'faces',
    plugins: [{ name: 'cache', setup(b) {
      b.onResolve({ filter: /^\.\/thumbnail-cache$/ }, () => ({ path: 'cache', namespace: 'test' }))
      b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export const getThumbnail = globalThis.getThumbnail' }))
    } }],
  })
  const ctx = { getThumbnail, window: { doujiaoSDK: { workspace: { readFile } } } }
  runInNewContext(outputFiles[0].text, ctx)
  return ctx.faces
}
const original = 'data:image/jpeg;base64,b3JpZ2luYWw=', preview = 'data:image/jpeg;base64,cHJldmlldw=='
const photo = { id: 'album/a.jpg', relativePath: 'album/a.jpg', thumbnailKey: 'directory+file+version', thumbnailUrl: preview }
test('local or mounted photos use the album-scoped original, even with a grid preview', async () => {
  const reads = []
  const { faceImageSource } = await fixture(async (...args) => { reads.push(args); return original }, assert.fail)
  assert.equal(await faceImageSource(photo), original)
  assert.deepEqual(reads, [[photo.relativePath, 'time-album']])
})
test('an S3 image keeps the authorized resource URL and never opens an object key as a local path', async () => {
  const reads = []
  const api = await fixture(async (...args) => { reads.push(args) }, async () => preview)
  const url = 'doujiao-plugin://time-album/.doujiao-album/token?key=folder%2Fa.jpg'
  assert.equal(await api.faceImageSource({ ...photo, dataUrl: url }), url)
  assert.equal(await api.faceImagePreview({ ...photo, dataUrl: url, thumbnailUrl: url }), preview)
  assert.deepEqual(reads, [])
})
test('an unavailable original falls back to the existing thumbnail or the versioned cache', async () => {
  const keys = []
  const api = await fixture(async () => { throw new Error('offline mount') }, async key => { keys.push(key); return preview })
  assert.equal(await api.faceImageSource(photo), preview)
  assert.equal(await api.faceImageSource({ ...photo, thumbnailUrl: undefined }), preview)
  assert.deepEqual(keys, [photo.thumbnailKey])
})
