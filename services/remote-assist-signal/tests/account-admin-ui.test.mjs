import test from 'node:test'
import assert from 'node:assert/strict'
import {createAdminServer} from '../src/admin-server.ts'
import {createManagement,makeOperator} from '../src/admin-management.ts'
async function checkInput(field, width) {
 const box=await field.evaluate(input=>{
  const r=input.getBoundingClientRect()
  return {opacity:getComputedStyle(input).opacity,width:r.width,height:r.height,
   inView:r.left>=0&&r.right<=innerWidth,hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===input}
 })
 assert.equal(box.opacity,'1','text field must be painted')
 assert.ok(box.width>=120&&box.height>=32&&box.inView&&box.hit,'field must be usable at '+width+'px')
}
test('administrator can look up an account, open its devices and confirm a destructive action in the browser',{skip:!process.env.CHROMIUM_PATH,timeout:30000},async t=>{
 const {chromium}=await import('playwright'),id='32113421-0982-46a5-a695-fe6e4493b86e',calls=[]
 const pass='local-test manager secret only'
 const ops=createManagement([await makeOperator('local','manager',pass)],async(op,args)=>{
  calls.push(op)
  if(op==='invite')return {mode:'invite',code:'QR7M2AX9'}
  if(op==='accounts')return {rows:[{id,email:'alice@example.test',devices:1,verified_at:new Date()}]}
  if(op==='devices')return {devices:[{name:'Lab PC',kind:'windows',device_code:'123456789',public_key:'demo',online:true}],grants:[],leases:[]}
  return {ok:true}
 })
 const srv=createAdminServer(async()=>({devices:[],sessions:[]}),async()=>({rows:[]}),ops)
 await new Promise(r=>srv.listen(0,'127.0.0.1',r));t.after(()=>srv.close())
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});t.after(()=>browser.close())
 const p=await browser.newPage({viewport:{width:580,height:820}}),errors=[]
 p.on('pageerror',e=>errors.push(String(e)));p.setDefaultTimeout(5000)
 await p.goto('http://127.0.0.1:'+srv.address().port+'/manage')
 const name=p.getByLabel('管理员名称'),password=p.getByLabel('管理员密码',{exact:true})
 for(const width of [803,360]){
  await p.setViewportSize({width,height:820})
  for(const field of [name,password])await checkInput(field,width)
 }
 await p.getByText('请输入管理员名称和密码。',{exact:true}).waitFor()
 await name.click();await p.keyboard.type('local');await p.keyboard.press('Tab')
 assert.equal(await password.evaluate(input=>input===document.activeElement&&input.type==='password'),true)
 await p.keyboard.type(pass);assert.equal(await name.inputValue(),'local');assert.equal(await password.inputValue(),pass)
 await p.getByRole('button',{name:'登录',exact:true}).click()
 await p.getByText('alice@example.test',{exact:true}).waitFor()
 await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async v=>{window.testCopied=v}}}))
 assert.ok(!calls.includes('invite'))
 await p.getByRole('button',{name:'查看邀请码'}).click()
 const invitation=p.getByLabel('当前邀请码')
 await invitation.waitFor();assert.equal(await invitation.inputValue(),'QR7M2AX9')
 await p.getByRole('button',{name:'复制邀请码'}).click()
 await p.getByText('邀请码已复制。',{exact:true}).waitFor();assert.equal(await p.evaluate(()=>window.testCopied),'QR7M2AX9')
 await checkInput(p.getByLabel('查找账号'),360)
 await p.getByRole('button',{name:'设备与授权'}).click()
 await p.getByText('Lab PC',{exact:true}).waitFor()
 await p.getByRole('button',{name:'解绑设备'}).click()
 await checkInput(p.getByLabel('再次输入管理员密码'),360)
 assert.ok(!calls.includes('unbind'))
 await p.getByRole('button',{name:'取消'}).click()
 await p.getByRole('button',{name:'解绑设备'}).click()
 await p.getByLabel('再次输入管理员密码').fill(pass);await p.getByRole('button',{name:'确认执行'}).click()
 await p.getByText('操作已完成。',{exact:true}).waitFor()
 assert.equal(calls.filter(op=>op==='unbind').length,1)
 await p.getByRole('button',{name:'退出管理'}).click()
 await p.getByRole('heading',{name:'管理员登录'}).waitFor()
 assert.equal(await invitation.inputValue(),'');assert.equal(await invitation.isVisible(),false)
 assert.equal(await p.getByText('Lab PC',{exact:true}).count(),0)
 assert.deepEqual(errors,[])
})
