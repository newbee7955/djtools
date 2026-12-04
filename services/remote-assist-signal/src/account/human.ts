import { createHmac, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import { loginBucket } from './security.ts'
export type HumanOptions={site:string; secret:string; host:string}
export function humanOptions(env:NodeJS.ProcessEnv):HumanOptions|undefined{
 const {ACCOUNT_HUMAN_SITEKEY:site,ACCOUNT_HUMAN_SECRET:secret,ACCOUNT_HUMAN_HOST:host}=env
 if(!site&&!secret&&!host)return
 if(!site||!/^[\w-]{1,200}$/.test(site)||!secret||!host||!/^[a-z0-9.-]{1,253}$/i.test(host))throw Error('Invalid human verification configuration')
 return {site,secret,host:host.toLowerCase()}
}
type Purpose='register'|'reset'|'login'
const valid=(x:unknown):x is Purpose=>x==='login'||x==='reset'||x==='register'
const hash=(secret:Buffer,...parts:string[])=>createHmac('sha256',secret).update(JSON.stringify(parts)).digest('hex')
export async function verifyWidget(opt:HumanOptions,purpose:Purpose,response:string,ip:string,net=fetch){
 if(!response||response.length>2048)return false
 try{
  const r=await net('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',redirect:'error',signal:AbortSignal.timeout(6000),body:new URLSearchParams({secret:opt.secret,response,remoteip:ip})})
  if(!r.ok)return false
  const v=await r.json()
  return v.success===true&&v.hostname===opt.host&&v.action==='doujiao_'+purpose
 }catch{return false}
}
type Context={db:Pool;secret:Buffer}
export class HumanCheck {
 private ctx:Context
 private net:typeof fetch
 private opt:HumanOptions
 constructor(ctx:Context,opt:HumanOptions,net:typeof fetch=fetch){this.ctx=ctx;this.opt=opt;this.net=net}
 async quota(ip:string,scope:string,limit:number){
  const bucket=hash(this.ctx.secret,'human-quota',scope,ip)
  const q=await this.ctx.db.query(`INSERT INTO ra_limits(bucket,hits,expires_at) VALUES($1,1,now()+interval '15 minutes')
    ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN ra_limits.expires_at<=now() THEN 1 ELSE ra_limits.hits+1 END,
    expires_at=CASE WHEN ra_limits.expires_at<=now() THEN EXCLUDED.expires_at ELSE ra_limits.expires_at END
    WHERE ra_limits.expires_at<=now() OR ra_limits.hits<$2 RETURNING hits`,[bucket,limit])
  return q.rows[0]?.hits??limit+1
 }
 async required(route:string,ip:string,email:string,proof:unknown){
  const purpose=route==='POST login'?'login':route==='POST register/code'?'register':route==='POST reset/code'?'reset':null
  if(!purpose)return false
  const hits=await this.quota(ip,'attempt-'+purpose,100)
  const repeated=purpose==='login'&&(await this.ctx.db.query("SELECT 1 FROM ra_login_failures WHERE account_key=$1 AND failures>=3 AND last_failure>now()-interval '15 minutes'",[loginBucket(this.ctx.secret,email)])).rowCount
  if(!repeated&&hits<=(purpose==='login'?12:4))return false
  if(typeof proof!=='string'||!/^[a-f0-9]{24}$/i.test(proof))return true
  const used=await this.ctx.db.query('DELETE FROM ra_human_proofs WHERE key=$1 AND expires_at>now() RETURNING key',[hash(this.ctx.secret,'human-proof',purpose,ip,proof.toLowerCase())])
  return !used.rowCount
 }
 async page(req:IncomingMessage,res:ServerResponse,ip:string){
  const u=new URL(req.url||'/','http://localhost'),p=u.searchParams.get('purpose')
  if(!valid(p)){res.writeHead(400).end();return}
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('Cache-Control','no-store')
  res.setHeader('X-Content-Type-Options','nosniff')
  const html=(n:number,s:string)=>res.writeHead(n,{'Content-Type':'text/html; charset=utf-8'}).end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>豆角账号安全验证</title><style>body{font:17px/1.6 system-ui;color:#163e33;background:#f4faf6;max-width:36em;margin:10vh auto;padding:1.4em}button{padding:.6em 1em;color:white;background:#175d45;border:0;border-radius:8px}code{font-size:1.35em;overflow-wrap:anywhere}</style></head><body><h1>账号安全验证</h1>'+s+'</body></html>')
  if(req.method==='GET'&&u.pathname==='/v1/account/human'){
   html(200,'<p>完成验证后将凭证复制回豆角。本页不会要求输入密码。</p><form method="post" action="/v1/account/human/verify?purpose='+p+'"><div class="cf-turnstile" data-sitekey="'+this.opt.site+'" data-action="doujiao_'+p+'"></div><button>领取一次性凭证</button></form><script async defer src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>');return
  }
  if(req.method!=='POST'||u.pathname!=='/v1/account/human/verify'||req.headers.origin!=='https://'+this.opt.host||!(req.headers['content-type']||'').startsWith('application/x-www-form-urlencoded')){html(403,'请求无效。');return}
  if(await this.quota(ip,'redeem',20)>20){html(429,'尝试次数过多，请稍后重试。');return}
  let body=Buffer.alloc(0)
  for await(const part of req){if(body.length+part.length>4096){html(413,'请求过大。');return}body=Buffer.concat([body,part])}
  if(!await verifyWidget(this.opt,p,new URLSearchParams(body.toString()).get('cf-turnstile-response')||'',ip,this.net)){html(403,'验证未通过，请返回重试。');return}
  const proof=randomBytes(12).toString('hex')
  await this.ctx.db.query("INSERT INTO ra_human_proofs(key,expires_at) VALUES($1,now()+interval '5 minutes')",[hash(this.ctx.secret,'human-proof',p,ip,proof)])
  html(200,'<p>将下面的凭证复制回豆角，再试一次。凭证仅限本次操作、当前网络使用，5 分钟后失效。</p><code>'+proof+'</code>')
 }
}
