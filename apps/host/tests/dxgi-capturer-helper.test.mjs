import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { DxgiCapturerHelper } from '../src/main/services/remote-assist/dxgi-capturer-helper.ts'

const binary = fileURLToPath(new URL('../native/dxgi-screen-capturer/bin/doujiao-dxgi-capturer.exe',import.meta.url))
const display = {x:-1000,y:500}
test('static source emits one current sample through the private pipe when explicitly requested',async()=>{
  const helper=new DxgiCapturerHelper({spawnHelper:()=>spawn(binary,['--synthetic-static'],{stdio:'pipe',windowsHide:true})})
  const profile={width:64,height:36,fps:30}
  try {
    await helper.start(display)
    const first=await helper.readFrame(profile)
    assert.equal(first.width,64)
    assert.equal((await helper.readFrame(profile)).width,0)
    const fresh=await helper.readFrame({...profile,refresh:true})
    assert.ok(fresh.timestamp>first.timestamp)
    assert.deepEqual(first.pixels,fresh.pixels)
    assert.equal((await helper.readFrame(profile)).width,0)
  } finally {await helper.stop()}
})
test('packaged helper self-tests authentication, resizing and pointer-only updates without opening DXGI', () => {
  const r = spawnSync(binary,['--self-test'],{encoding:'utf8'})
  assert.equal(r.status,0,r.stderr)
  assert.match(r.stdout,/private-pipe.*1280x720.*30fps/)
})
test('synthetic frames use the production private pipe, limit in-flight work, and change dimensions', async () => {
  const helper = new DxgiCapturerHelper({spawnHelper:()=>spawn(binary,['--synthetic'],{stdio:'pipe',windowsHide:true})})
  assert.equal(typeof helper.readFrame,'function')
  try {
    await helper.start(display)
    const pending = helper.readFrame({width:1280,height:720,fps:30})
    await assert.rejects(helper.readFrame({width:1280,height:720,fps:30}),/in.flight/)
    const f = await pending
    assert.equal(f.width,1280);assert.equal(f.height,720);assert.equal(f.pixels.byteLength,1280*720*4)
    const next = await helper.readFrame({width:640,height:360,fps:15})
    assert.equal(next.pixels.byteLength,640*360*4);assert.ok(next.timestamp > f.timestamp)
  } finally { await helper.stop() }
})
test('missing native helper results in a capture failure that the browser path can recover from',async()=>{
  const helper=new DxgiCapturerHelper({helperPath:path.join(path.dirname(binary),'absent.exe')})
  assert.equal(typeof helper.readFrame,'function')
  await assert.rejects(helper.start(display))
})
