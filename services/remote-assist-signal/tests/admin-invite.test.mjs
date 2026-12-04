import assert from 'node:assert/strict'
import test from 'node:test'
import {accountAdministration} from '../src/account/administration.ts'
import {createAdminServer} from '../src/admin-server.ts'
import {createManagement,makeOperator} from '../src/admin-management.ts'

test('a manager can read only the active invitation, and audit records contain no code',async t=>{
 const code='QR7M2AX9', events=[], pass='local operator test password'
 const options={db:{},registration:'invite',invite:code}
 const invoke=accountAdministration({options,audit:async(...args)=>events.push(args.slice(1))},()=>undefined)
 const users=await Promise.all(['reader','manager'].map(role=>makeOperator(role,role,pass)))
 const server=createAdminServer(async()=>({}),async()=>({}),createManagement(users,invoke))
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));t.after(()=>server.close())
 const base='http://127.0.0.1:'+server.address().port
 const post=(route,headers={},body={})=>fetch(base+'/api/admin/'+route,{method:'POST',headers:{Origin:base,'Content-Type':'application/json','X-Doujiao-Admin':'1',...headers},body:JSON.stringify(body)})
 async function login(name){const r=await post('login',{},{name,password:pass});return {Cookie:r.headers.get('set-cookie').split(';')[0],'X-CSRF-Token':(await r.json()).csrf}}
 assert.equal((await post('invite')).status,401)
 const reader=await login('reader'),mgr=await login('manager')
 for(const headers of [reader,{...mgr,'X-CSRF-Token':'bad'},{...mgr,Origin:'https://example.invalid'}]){
  const r=await post('invite',headers);assert.equal(r.status,403);assert.ok(!(await r.text()).includes(code))
 }
 const result=await post('invite',mgr);assert.equal(result.status,200);assert.equal(result.headers.get('cache-control'),'no-store')
 assert.deepEqual(await result.json(),{mode:'invite',code})
 assert.ok(events.some(e=>e.includes('admin.invite.view')&&e.includes('manager')))
 assert.ok(!JSON.stringify(events).includes(code))
 for(const mode of ['closed','public']){options.registration=mode;assert.deepEqual(await (await post('invite',mgr)).json(),{mode})}
 options.registration='invite';options.invite=undefined
 assert.deepEqual(await (await post('invite',mgr)).json(),{mode:'invite',code:null})
 await post('logout',mgr);assert.equal((await post('invite',mgr)).status,401)
})

test('generated invitation codes are eight unambiguous uppercase letters or digits',async()=>{
 const {generateInvite}=await import('../src/make-invite.ts')
 const samples=Array.from({length:32},generateInvite)
 assert.ok(samples.every(v=>/^[A-HJKMNP-Z2-9]{8}$/.test(v)));assert.ok(new Set(samples).size>1)
})
