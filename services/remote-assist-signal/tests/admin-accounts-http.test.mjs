import test from 'node:test'
import assert from 'node:assert/strict'
import { createAdminServer } from '../src/admin-server.ts'
import { createManagement, makeOperator } from '../src/admin-management.ts'
const pass='test-only long local password'
test('account administration requires separate login, origin, csrf, role and step-up', async t=>{
 const calls=[]
 const users=await Promise.all(['reader','manager'].map(role=>makeOperator(role,role,pass)))
 const management=createManagement(users,async (op,args,actor)=>{calls.push({op,args,actor});return {ok:true}})
 const server=createAdminServer(async()=>({devices:[],sessions:[]}),async()=>({rows:[]}),management)
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close())
 const url='http://127.0.0.1:'+server.address().port
 const request=(path,method='GET',body,headers={})=>fetch(url+'/api/admin/'+path,{method,headers:{Origin:url,'Content-Type':'application/json','X-Doujiao-Admin':'1',...headers},body:body&&JSON.stringify(body)})
 assert.equal((await request('accounts')).status,401)
 const login=async(name,password=pass)=>request('login','POST',{name,password})
 assert.equal((await login('unlisted','wrong')).status,401)
 const enter=async name=>{const r=await login(name);assert.equal(r.status,200);assert.match(r.headers.get('set-cookie'),/HttpOnly/);return {Cookie:r.headers.get('set-cookie').split(';')[0],'X-CSRF-Token':(await r.json()).csrf}}
 const reader=await enter('reader'), manager=await enter('manager')
 assert.equal((await request('accounts?q=abc','GET',null,reader)).status,200)
 const body={action:'disable',id:'2bdd9885-1366-4929-9348-5f044da261df',password:pass}
 for(const [headers,expected] of [[reader,403],[{...manager,'X-CSRF-Token':'wrong'},403],[{...manager,Origin:'https://invalid.test'},403]]){
   assert.equal((await request('action','POST',body,headers)).status,expected)
 }
 assert.equal((await request('action','POST',{...body,password:'wrong'},manager)).status,403)
 assert.equal((await request('action','POST',body,manager)).status,200)
 const commands=calls.filter(c=>c.op==='disable')
 assert.ok(calls.some(c=>c.op==='security-event'&&c.args.event==='admin.login'&&c.args.outcome==='denied'))
 assert.ok(calls.some(c=>c.op==='security-event'&&c.args.event==='admin.permission'&&c.actor==='reader'&&c.args.subject.includes(body.id)))
 assert.ok(calls.some(c=>c.op==='security-event'&&c.args.event==='admin.confirm'&&c.args.outcome==='denied'&&c.actor==='manager'))
 assert.equal(commands.length,1);assert.equal(commands[0].actor,'manager')
 assert.doesNotMatch(JSON.stringify(calls),/test-only long|wrong/)
 assert.equal((await request('logout','POST',{},manager)).status,200)
 assert.equal((await request('accounts','GET',null,manager)).status,401)
})
