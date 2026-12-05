export interface DeviceGrant {
  grantId:string
  controllerKey:string
  targetKey:string
  permission:'view'|'control'
}
export interface LocalAccountGrant extends DeviceGrant {
  displayId:string
}
export interface LeaseReview extends DeviceGrant {
  sessionId:string
  expiresAt:number
}
export interface AccountRun extends DeviceGrant {
  role:'controller'|'controlled'
  origin:string
  sessionId:string
  leaseId:string
  peerKey:string
  displayId?:string
  monoDeadline?:number
  expiresAt:number
  hardTimer?:ReturnType<typeof setTimeout>
  poll?:ReturnType<typeof setInterval>
  checking?:boolean
  repeatedAccepts?:number
}
export function validGrant(row:any):row is DeviceGrant {
  return !!row && validAccessId(row.grantId) && [row.targetKey,row.controllerKey].every(k=>typeof k==='string' && /^[a-zA-Z0-9+/]{59}=$|^[a-zA-Z0-9+/]{58}==$|^[a-zA-Z0-9+/]{60}$/.test(k)) &&
    row.targetKey!==row.controllerKey && ['view','control'].includes(row.permission)
}
export function validAccessId(id:unknown):id is string {
  return typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)
}
export function permits(ceiling:'view'|'control',permission:'view'|'control'){
  return ceiling==='control'||permission==='view'
}
