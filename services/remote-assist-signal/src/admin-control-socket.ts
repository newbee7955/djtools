import http from 'node:http'
import { chmod, lstat, unlink, realpath } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { readJSON, type ManagementCall } from './admin-management.ts'
async function privateDir(path:string) {
 if(process.platform==='win32'||!isAbsolute(path))throw Error('Management requires a private absolute Unix socket path')
 const parent=dirname(path),s=await lstat(parent)
 if(!s.isDirectory()||await realpath(parent)!==parent||(s.mode&0o077)!==0||s.uid!==process.getuid?.())throw Error('Account control socket directory must belong to service uid, mode 0700')
}
export async function listenAccountAdmin(path:string,invoke:ManagementCall) {
 await privateDir(path)
 try{const s=await lstat(path);if(!s.isSocket()||s.uid!==process.getuid?.())throw Error('Unsafe control socket path');await unlink(path)}
 catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
 const server=http.createServer(async(req,res)=>{
  if(req.method!=='POST'||req.url!=='/'||req.headers['x-doujiao-control']!=='1'){res.writeHead(404).end();return}
  try{
   const {op,args,actor}=await readJSON(req)
   if(typeof op!=='string'||typeof actor!=='string'||!/^[a-zA-Z0-9._-]{1,40}$/.test(actor)||!args||Array.isArray(args)||typeof args!=='object'||Object.values(args).some(x=>typeof x!=='string'||x.length>512))throw Error('Invalid command')
   const out=await invoke(op,args as Record<string,string>,actor)
   res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(out))
  }catch{res.writeHead(400).end()}
 })
 server.requestTimeout=10_000;server.headersTimeout=10_000
 await new Promise<void>((ok,no)=>{server.once('error',no);server.listen(path,ok)})
 try{await chmod(path,0o600)}catch(e){server.close();throw e}
 return server
}
export function viaAccountSocket(path:string):ManagementCall{
 return (op,args,actor)=>new Promise((resolve,reject)=>{
  const req=http.request({socketPath:path,method:'POST',path:'/',agent:false,signal:AbortSignal.timeout(10000),headers:{'Content-Type':'application/json','X-Doujiao-Control':'1'}},res=>{
   if(res.statusCode!==200){res.resume();reject(Error('Account admin unavailable'));return}
   let n=0;const chunks:Buffer[]=[];res.on('data',b=>{n+=b.length;if(n>2*1024*1024)req.destroy(Error('Account result too large'));else chunks.push(b)})
   res.on('error',reject);res.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks).toString()))}catch{reject(Error('Invalid account result'))}})
  })
  req.on('error',reject);req.end(JSON.stringify({op,args,actor}))
 })
}
