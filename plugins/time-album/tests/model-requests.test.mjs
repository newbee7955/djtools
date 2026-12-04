import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'

test('two queued searches share a cancelled model load and later searches can retry',async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/lib/visual.worker.ts', import.meta.url))],
    platform: 'browser', format: 'iife', write: false, bundle: true,
    plugins: [{ name: 'runtime', setup(api) {
      api.onResolve({ filter: /@mediapipe/ }, () => ({path:'retrieval',namespace:'test'}))
      api.onLoad({filter: /.*/,namespace:'test'}, () => ({
        contents: 'export const FilesetResolver={forRetrievalTasks:async()=>({})},UniversalEmbedder={}'
      }))
    } }]
  })
  let count = 0
  const results = []
  const self = { location: { href: 'https://album.test/' }, postMessage: m=>results.push(m) }
  runInNewContext(result.outputFiles[0].text,{ self, URL, fetch: async ()=>{ count++; return {ok:false} } })
  const search = id=>self.onmessage({data:{id,input:'海边'}})
  search(1)
  search(2)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(results.length,2)
  assert.equal(count,1)
  search(3)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(count,2)
})
