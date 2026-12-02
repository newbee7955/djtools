import test from 'node:test'
import assert from 'node:assert/strict'
const display = await import('../src/main/services/remote-assist/display-grant.ts').catch(()=>({}))
test('capture and native input select exactly the approved source and convert its center through Windows DPI mapping',()=>{
  assert.equal(typeof display.resolveDisplayGrant,'function')
  const screens = [{id:51,bounds:{x:-1280,y:120,width:1280,height:720},scaleFactor:1.5},{id:22,bounds:{x:0,y:0,width:1920,height:1080},scaleFactor:1}]
  const result = display.resolveDisplayGrant('51',screens, p=>({x:p.x*1.5,y:p.y*1.5}))
  assert.deepEqual(result,{displayId:'51',point:{x:-960,y:720}})
  assert.equal(display.resolveDisplayGrant('99',screens,p=>p),null)
  const list=[{display_id:'22',id:'screen:0:0'},{display_id:'51',id:'screen:1:0'}]
  assert.equal(display.approvedSource(list,'51'),list[1])
  assert.equal(display.approvedSource(list,'99'),undefined)
})

test('browser capture is armed for one screened request, including the Electron 33 permission shape',()=>{
  assert.equal(typeof display.BrowserCapturePermit,'function')
  const gate=new display.BrowserCapturePermit()
  assert.equal(gate.permission('media',{mediaTypes:[]},100),false)
  gate.arm(100)
  assert.equal(gate.permission('media',{mediaTypes:['audio']},101),false)
  assert.equal(gate.permission('media',{mediaTypes:['video']},101),false)
  assert.equal(gate.permission('media',{mediaTypes:[]},101),true)
  assert.equal(gate.permission('media',{mediaTypes:[]},102),false)
  assert.equal(gate.take(102),true)
  assert.equal(gate.take(103),false)
  gate.arm(200)
  assert.equal(gate.permission('display-capture',{},201),true)
  assert.equal(gate.take(10000),false)
})
