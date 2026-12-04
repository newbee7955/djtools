import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'

export type Operator = {name:string; role:'reader'|'manager'; salt:string; hash:string}
type Session = {user:Operator; csrf:string; until:number; idle:number}
export type ManagementCall = (op:string, args:Record<string,string>, actor:string)=>Promise<unknown>
type ManageHandler = (req:IncomingMessage,res:ServerResponse)=>Promise<void>
const namePattern=/^[a-zA-Z0-9._-]{1,40}$/
const derive=(password:string,salt:string)=>new Promise<Buffer>((ok,no)=>scrypt(password,Buffer.from(salt,'hex'),32,{N:32768,r:8,p:1,maxmem:64*1024*1024},(e,b)=>e?no(e):ok(b)))
export async function makeOperator(name:string,role:Operator['role'],password:string):Promise<Operator>{
 if(!namePattern.test(name)||!['reader','manager'].includes(role)||password.length<15||password.length>256)throw Error('Invalid operator or password')
 const salt=randomBytes(16).toString('hex')
 return {name,role,salt,hash:(await derive(password,salt)).toString('hex')}
}
export function readOperators(file:string):Operator[]{
 const data=JSON.parse(readFileSync(file,'utf8'))
 if(!Array.isArray(data)||!data.length||data.length>32||data.some(u=>!u||typeof u.name!=='string'||!namePattern.test(u.name)||!['reader','manager'].includes(u.role)||!/^[0-9a-f]{32}$/.test(u.salt)||!/^[0-9a-f]{64}$/.test(u.hash))||new Set(data.map(u=>u.name)).size!==data.length)throw Error('Invalid operator file')
 return data
}
export async function readJSON(req:IncomingMessage):Promise<Record<string,unknown>>{
 if(!/^application\/json\b/i.test(req.headers['content-type']??''))throw Error('body')
 let length=0;const chunks:Buffer[]=[]
 for await(const part of req){length+=part.length;if(length>8192)throw Error('body');chunks.push(part)}
 const v=JSON.parse(Buffer.concat(chunks).toString('utf8'))
 if(!v||Array.isArray(v)||typeof v!=='object')throw Error('body')
 return v
}
const actions=new Set(['disable','enable','unlock','reset','signout','unbind','revoke','terminate'])
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const dummy:Operator={name:'',role:'reader',salt:'00'.repeat(16),hash:'00'.repeat(32)}
export function createManagement(users:Operator[],invoke:ManagementCall):ManageHandler{
 const sessions=new Map<string,Session>()
 let tries:number[]=[]
 const record=(event:string,outcome:string,actor:string,subject='')=>invoke('security-event',{event,outcome,subject},actor).catch(()=>undefined)
 async function verify(u:Operator|undefined,p:unknown){
   // This endpoint is loopback-only, so cap total expensive work as well as sessions.
   tries=tries.filter(t=>Date.now()-t<60_000)
   if(tries.length>=20)return 'limited'
   tries.push(Date.now())
   if(typeof p!=='string'||p.length>256)return false
   const actual=await derive(p,(u??dummy).salt)
   return timingSafeEqual(actual,Buffer.from((u??dummy).hash,'hex'))&&!!u
 }
 return async(req,res)=>{
   const send=(n:number,v:unknown={})=>{res.writeHead(n,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(v))}
   const path=new URL(req.url||'/','http://127.0.0.1')
   if(req.headers['x-doujiao-admin']!=='1'){send(403);return}
   const post=req.method==='POST'
   if(post&&req.headers.origin!=='http://'+req.headers.host){send(403);return}
   const cookie=req.headers.cookie?.split(';').map(x=>x.trim()).find(x=>/^djAdmin=[0-9a-f]{64}$/.test(x))?.slice(8)
   for(const [k,s] of sessions)if(s.until<=Date.now()||s.idle<=Date.now())sessions.delete(k)
   let data:Record<string,unknown>={}
   if(post){try{data=await readJSON(req)}catch{send(400);return}}
   if(post&&path.pathname==='/api/admin/login'){
     const u=users.find(u=>u.name===data.name)
     const good=await verify(u,data.password)
     if(good!==true||!u){if(good!=='limited')await record('admin.login','denied',u?.name??'unrecognized');send(good==='limited'?429:401);return}
     await record('admin.login','ok',u.name)
     if(cookie)sessions.delete(cookie)
     if(sessions.size>=128)sessions.delete(sessions.keys().next().value!)
     const k=randomBytes(32).toString('hex'),csrf=randomBytes(24).toString('hex')
     sessions.set(k,{user:u,csrf,until:Date.now()+8*3600_000,idle:Date.now()+15*60_000})
     res.setHeader('Set-Cookie','djAdmin='+k+'; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=28800')
     send(200,{name:u.name,role:u.role,csrf});return
   }
   const s=cookie?sessions.get(cookie):undefined
   if(!s){send(401);return}
   s.idle=Date.now()+15*60_000
   try{
     if(req.method==='GET'){
       if(path.pathname==='/api/admin/session'){send(200,{name:s.user.name,role:s.user.role,csrf:s.csrf});return}
       const op=path.pathname.slice('/api/admin/'.length)
       if(!['accounts','devices','audit'].includes(op)){send(404);return}
       const id=path.searchParams.get('id')||'',q=(path.searchParams.get('q')||'').trim(),offset=path.searchParams.get('offset')||'0'
       if((op==='devices'&&!uuid.test(id))||q.length>200||!/^\d{1,7}$/.test(offset)){send(400);return}
       send(200,await invoke(op,{id,q,offset},s.user.name));return
     }
     if(!post||req.headers['x-csrf-token']!==s.csrf){send(403);return}
     if(path.pathname==='/api/admin/invite'){
       if(s.user.role!=='manager'){await record('admin.permission','denied',s.user.name,'invite');send(403);return}
       send(200,await invoke('invite',{},s.user.name));return
     }
     if(path.pathname==='/api/admin/logout'){
       sessions.delete(cookie!);res.setHeader('Set-Cookie','djAdmin=; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=0');send(200);return
     }
     if(path.pathname!=='/api/admin/action'){send(404);return}
     const {action,id,target=''}=data
     if(typeof action!=='string'||!actions.has(action)||typeof id!=='string'||!uuid.test(id)||typeof target!=='string'||target.length>128){send(400);return}
     const subject=[action,id,target].filter(Boolean).join(' ')
     if(s.user.role!=='manager'){await record('admin.permission','denied',s.user.name,subject);send(403);return}
     const good=await verify(s.user,data.password)
     if(good!==true){if(good!=='limited')await record('admin.confirm','denied',s.user.name,subject);send(good==='limited'?429:403);return}
     send(200,await invoke(action,{id,target},s.user.name))
   }catch{send(503,{error:'操作未完成，请重新读取当前状态。'})}
 }
}
