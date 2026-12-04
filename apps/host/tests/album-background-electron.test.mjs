import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, copyFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url))
// A real CPU visual encoder can take several seconds per picture on CI.
const timeout = process.env.DOUJIAO_ALBUM_REAL_MODELS === '1' ? 480_000 : 180_000
test('the retained album writes face and visual records while other toolbox pages are open', {
  skip: process.env.DOUJIAO_ALBUM_ELECTRON_TEST !== '1', timeout
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'album-background-'))
  try {
    await mkdir(join(temp,'out/preload'), {recursive: true})
    await writeFile(join(temp,'package.json'), JSON.stringify({name:'album-background-smoke',version:'1.0.0',main:'main.cjs'}))
    await copyFile(join(fixtures, 'album-background-main.cjs'), join(temp, 'main.cjs'))
    await copyFile(join(fixtures, 'album-background-preload.cjs'), join(temp, 'out/preload/plugin.cjs'))
    await build({stdin:{contents:`
      export {PluginViewContainerManager} from './apps/host/src/main/container/plugin-view'
      export {setAlbumAnalysisActive} from './apps/host/src/main/container/album-analysis'
    `, resolveDir:root},bundle:true, platform:'node',format:'cjs',external:['electron'],outfile:join(temp,'container.cjs'),
    plugins:[{name:'local-protocol',setup(b) {
      b.onResolve({filter:/^\.\/protocol$/},()=>({path:'protocol',namespace:'fixture'}))
      b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:"export const PLUGIN_PROTOCOL='doujiao-plugin'"}))
    }}]})
    const env={...process.env,ALBUM_TEST_ROOT:root}
    delete env.ELECTRON_RUN_AS_NODE
    const {stdout,stderr} = await promisify(execFile)(createRequire(import.meta.url)('electron'),
      [temp, '--user-data-dir='+join(temp,'profile'),'--no-proxy-server','--disable-background-networking'],
      {env, windowsHide:true, timeout:timeout-12_000, maxBuffer:4*1024*1024})
    assert.match(stdout,/completed both indexes while detached/,stderr)
    console.log(stdout.trim())
  } finally { await rm(temp, {recursive:true,force:true,maxRetries:6,retryDelay:200}) }
})
