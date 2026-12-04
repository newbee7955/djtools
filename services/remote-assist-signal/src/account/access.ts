import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { AccountError, type Presence, type Session } from './service.ts'

export const ACCESS_ROUTES = new Set(['GET grants','POST grants','POST grants/revoke','POST leases','POST leases/check','POST leases/end'])
const uuid = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)
const sessionId = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s)
const permission = (v: unknown): v is 'view'|'control' => v === 'view' || v === 'control'
const allowed = (grant: string, requested: string) => grant === requested || grant === 'control' && requested === 'view'
function forbidden(): never { throw new AccountError(403,'ACCESS_DENIED') }
function invalid(): never { throw new AccountError(400,'INVALID_ACCESS_REQUEST') }
function conflict(): never { throw new AccountError(409,'SESSION_CONFLICT') }
const grantFields = 'g.id AS "grantId",g.target_key AS "targetKey",g.controller_key AS "controllerKey",g.permission'
const lifetime = "clock_timestamp()+interval '30 seconds'"

export async function accessRoute(db: PoolClient, route: string, body: Record<string,unknown>, s: Session, presence: Presence) {
  if (route === 'GET grants') {
    const result = await db.query(`SELECT ${grantFields} FROM ra_grants g WHERE account_id=$1 ORDER BY created_at,id`,[s.id])
    return {grants:result.rows}
  }
  if (route === 'POST grants/revoke') {
    if (!uuid(body.grantId)) return invalid()
    const r=await db.query('DELETE FROM ra_grants WHERE id=$1 AND account_id=$2',[body.grantId,s.id])
    if (!r.rowCount) return forbidden()
    return {ok:true}
  }
  if (!s.device_key) return forbidden()
  if (route === 'POST grants') {
    if (!permission(body.permission) || typeof body.controllerKey!=='string' || body.controllerKey.length!==60) return invalid()
    if (body.controllerKey===s.device_key) return forbidden()
    const hosts=await db.query("SELECT 1 FROM ra_devices WHERE account_id=$1 AND public_key=$2 AND kind='windows' FOR UPDATE",[s.id,s.device_key])
    const peers=await db.query('SELECT 1 FROM ra_devices WHERE account_id=$1 AND public_key=$2 FOR SHARE',[s.id,body.controllerKey])
    if (!hosts.rowCount || !peers.rowCount) return forbidden()
    // Explicitly replacing a local trust decision invalidates every previous lease.
    await db.query('DELETE FROM ra_grants WHERE account_id=$1 AND controller_key=$2 AND target_key=$3',[s.id,body.controllerKey,s.device_key])
    const grantId=randomUUID()
    await db.query('INSERT INTO ra_grants(id,account_id,controller_key,target_key,permission) VALUES($1,$2,$3,$4,$5)',[grantId,s.id,body.controllerKey,s.device_key,body.permission])
    return {grantId}
  }
  if (route === 'POST leases') {
    if (!uuid(body.grantId) || !sessionId(body.sessionId) || !permission(body.permission)) return invalid()
    const grant=(await db.query(`SELECT g.*,c.device_code AS controller_code,t.device_code AS target_code FROM ra_grants g
      JOIN ra_devices c ON c.public_key=g.controller_key AND c.account_id=g.account_id
      JOIN ra_devices t ON t.public_key=g.target_key AND t.account_id=g.account_id AND t.kind='windows'
      WHERE g.id=$1 AND g.account_id=$2 AND g.controller_key=$3 FOR UPDATE OF g`,[body.grantId,s.id,s.device_key])).rows[0]
    if (!grant || !allowed(grant.permission,body.permission)) return forbidden()
    const target=(await db.query(`SELECT token_hash FROM ra_sessions WHERE account_id=$1 AND device_key=$2
      AND expires_at>clock_timestamp() ORDER BY created_at DESC,token_hash LIMIT 1 FOR SHARE`,[s.id,grant.target_key])).rows[0]
    const c=presence(grant.controller_code), t=presence(grant.target_code)
    if (!target || !c?.connectionId || c.publicKey!==grant.controller_key || !t?.connectionId || t.publicKey!==grant.target_key) return forbidden()
    const id=randomUUID()
    const r=await db.query(`INSERT INTO ra_leases(id,grant_id,session_id,permission,controller_token_hash,target_token_hash,
      controller_connection,target_connection,controller_key,target_key,controller_until,target_until)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,${lifetime},${lifetime} WHERE
        (SELECT count(*) FROM ra_leases WHERE grant_id=$2 AND LEAST(controller_until,target_until)>clock_timestamp())<8
      ON CONFLICT(grant_id,session_id) DO NOTHING RETURNING LEAST(controller_until,target_until) AS deadline`,
      [id,grant.id,body.sessionId,body.permission,s.token_hash,target.token_hash,c.connectionId,t.connectionId,c.publicKey,t.publicKey])
    if (!r.rowCount) return conflict()
    return {leaseId:id,expiresAt:r.rows[0].deadline.getTime()}
  }
  if (!uuid(body.leaseId)) return invalid()
  if (route === 'POST leases/end') {
    const r=await db.query('DELETE FROM ra_leases WHERE id=$1 AND (controller_token_hash=$2 OR target_token_hash=$2)',[body.leaseId,s.token_hash])
    if (!r.rowCount) return forbidden()
    return {ok:true}
  }
  if (!sessionId(body.sessionId)) return invalid()
  const row=(await db.query(`SELECT l.*,g.permission AS grant_permission,c.device_code AS controller_code,t.device_code AS target_code
    FROM ra_leases l JOIN ra_grants g ON g.id=l.grant_id AND g.controller_key=l.controller_key AND g.target_key=l.target_key
    JOIN ra_devices c ON c.public_key=g.controller_key AND c.account_id=g.account_id
    JOIN ra_devices t ON t.public_key=g.target_key AND t.account_id=g.account_id AND t.kind='windows'
    JOIN ra_sessions cs ON cs.token_hash=l.controller_token_hash AND cs.device_key=c.public_key AND cs.account_id=g.account_id
    JOIN ra_sessions ts ON ts.token_hash=l.target_token_hash AND ts.device_key=t.public_key AND ts.account_id=g.account_id
    WHERE l.id=$1 AND g.account_id=$2 AND l.session_id=$3 AND (cs.token_hash=$4 OR ts.token_hash=$4)
      AND LEAST(cs.expires_at,ts.expires_at,l.controller_until,l.target_until)>clock_timestamp()
    FOR UPDATE OF l`,[body.leaseId,s.id,body.sessionId,s.token_hash])).rows[0]
  if (!row || !allowed(row.grant_permission,row.permission)) return forbidden()
  const c=presence(row.controller_code), t=presence(row.target_code)
  if (!c || c.publicKey!==row.controller_key || c.connectionId!==row.controller_connection ||
      !t || t.publicKey!==row.target_key || t.connectionId!==row.target_connection) return forbidden()
  const deadline=s.token_hash===row.controller_token_hash ? 'controller_until':'target_until'
  const result=await db.query(`UPDATE ra_leases SET ${deadline}=${lifetime} WHERE id=$1 AND
    LEAST(controller_until,target_until)>clock_timestamp() RETURNING LEAST(controller_until,target_until) AS deadline`,[row.id])
  if (!result.rowCount) return forbidden()
  return {grantId:row.grant_id,controllerKey:row.controller_key,targetKey:row.target_key,permission:row.permission,
    sessionId:row.session_id,expiresAt:result.rows[0].deadline.getTime()}
}
