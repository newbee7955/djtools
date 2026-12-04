import { AccountService, type Presence } from './service.ts'
import { loginBucket } from './security.ts'
import type { ManagementCall } from '../admin-management.ts'

const actions=new Set(['enable','disable','signout','reset','unlock','revoke','terminate','unbind'])
const idFormat=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function accountAdministration(service:AccountService,presence:Presence):ManagementCall{
 const pool=service.options.db
 return async(op,args,actor)=>{
  const {id='',q='',target='',offset='0'}=args
  if(!/^[a-zA-Z0-9._-]{1,40}$/.test(actor))throw Error('Invalid actor')
  if(op==='invite'){
   const mode=service.options.registration
   await service.audit(pool,'admin.invite.view','ok',undefined,actor)
   return mode==='invite'?{mode,code:service.options.invite||null}:{mode}
  }
  if(op==='security-event'){
   if(!['admin.login','admin.confirm','admin.permission'].includes(args.event)||!['ok','denied'].includes(args.outcome)||(args.subject||'').length>190)throw Error('Invalid audit event')
   await service.audit(pool,args.event,args.outcome,undefined,actor,args.subject||undefined)
   return {ok:true}
  }
  if(op==='accounts'||op==='audit'){
   if(!/^\d{1,7}$/.test(offset)||q.length>200)throw Error('Invalid query')
   const rows=op==='accounts'?(await pool.query(`SELECT a.id,a.email,a.verified_at,a.disabled_at,a.created_at,a.last_login_at,
      (SELECT count(*)::int FROM ra_devices d WHERE d.account_id=a.id) AS devices
      FROM ra_accounts a WHERE strpos(lower(a.email),lower($1))>0 ORDER BY a.created_at DESC,a.id LIMIT 31 OFFSET $2`,[q,offset])).rows:
      (await pool.query(`SELECT r.action,r.outcome,r.actor,r.subject,r.created_at,a.email FROM ra_audit r
       LEFT JOIN ra_accounts a ON a.id=r.account_id ORDER BY r.id DESC LIMIT 31 OFFSET $1`,[offset])).rows
   return {rows:rows.slice(0,30),more:rows.length>30}
  }
  if(!idFormat.test(id))throw Error('Invalid account')
  if(op==='devices'){
   const rows=(await pool.query('SELECT public_key,device_code,kind,name,last_seen_at FROM ra_devices WHERE account_id=$1 ORDER BY created_at,public_key',[id])).rows
   const devices=rows.map(({last_seen_at,...d})=>{const live=presence(d.device_code),online=!!live&&live.publicKey===d.public_key;return {...d,online,lastSeenAt:online?live.lastSeenAt:last_seen_at?.getTime()??null}})
   const joins=' JOIN ra_devices c ON c.public_key=g.controller_key JOIN ra_devices t ON t.public_key=g.target_key '
   const grants=(await pool.query('SELECT g.id,c.name AS controller,t.name AS target,g.permission FROM ra_grants g'+joins+' WHERE g.account_id=$1 ORDER BY g.created_at',[id])).rows
   const leases=(await pool.query('SELECT l.id,c.name AS controller,t.name AS target FROM ra_leases l JOIN ra_grants g ON g.id=l.grant_id'+joins+' WHERE g.account_id=$1 AND LEAST(l.controller_until,l.target_until)>now() ORDER BY l.created_at',[id])).rows
   return {devices,grants,leases}
  }
  if(!actions.has(op)||target.length>128)throw Error('Invalid administrative action')
  try{
   if(op==='reset'){
    const a=(await pool.query('SELECT email FROM ra_accounts WHERE id=$1 AND disabled_at IS NULL',[id])).rows[0]
    if(!a)throw Error('Account unavailable')
    await service.adminReset(a.email)
    await service.audit(pool,'admin.reset','ok',id,actor,a.email)
    return {ok:true}
   }
   await service.transaction(async db=>{
    const a=(await db.query('SELECT email FROM ra_accounts WHERE id=$1 FOR UPDATE',[id])).rows[0]
    if(!a)throw Error('Account unavailable')
    let affected:number|null=1
    switch(op){
     case 'disable':
      await db.query('UPDATE ra_accounts SET disabled_at=now() WHERE id=$1',[id])
      await db.query('DELETE FROM ra_grants WHERE account_id=$1',[id])
      await db.query('DELETE FROM ra_sessions WHERE account_id=$1',[id])
      await db.query('DELETE FROM ra_email_codes WHERE email=$1',[a.email])
      break
     case 'enable': await db.query('UPDATE ra_accounts SET disabled_at=NULL WHERE id=$1',[id]);break
     case 'signout': await db.query('DELETE FROM ra_sessions WHERE account_id=$1',[id]);break
     case 'unlock': await db.query('DELETE FROM ra_login_failures WHERE account_key=$1',[loginBucket(service.options.secret,a.email)]);break
     case 'unbind': affected=(await db.query('DELETE FROM ra_devices WHERE account_id=$1 AND public_key=$2',[id,target])).rowCount;break
     case 'revoke': if(!idFormat.test(target))throw Error('Invalid grant');affected=(await db.query('DELETE FROM ra_grants WHERE account_id=$1 AND id=$2',[id,target])).rowCount;break
     case 'terminate': if(!idFormat.test(target))throw Error('Invalid lease');affected=(await db.query('DELETE FROM ra_leases l USING ra_grants g WHERE g.id=l.grant_id AND g.account_id=$1 AND l.id=$2',[id,target])).rowCount;break
    }
    if(!affected)throw Error('Target no longer exists')
    await service.audit(db,'admin.'+op,'ok',id,actor,target||a.email)
   })
   return {ok:true}
  }catch(e){
    await service.audit(pool,'admin.'+op,'denied',undefined,actor,[id,target].filter(Boolean).join(' '))
    throw e
  }
 }
}
