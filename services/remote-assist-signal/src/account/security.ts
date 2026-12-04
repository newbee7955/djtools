import { createHmac } from 'node:crypto'
import { isIP } from 'node:net'

export function loginBucket(secret: Buffer, email: string) {
  return createHmac('sha256',secret).update(JSON.stringify(['login-failures',email])).digest('hex')
}

// Local offline screening. No password or fingerprint is sent to another service.
const common = new Set([
  'correcthorsebatterystaple','letmeinletmeinletmein','thisismypassword','thisisapassword',
  'mysecretpassword','thequickbrownfox','iloveyouforever','iloveyouiloveyou',
  'qwertyuiopasdfghjkl','abcdefghijklmnopqrstuvwxyz','12345678901234567890',
  'changemeplease','welcometodoujiao','doujiaoremoteassist','administrator'
])
export function weakPassword(value: string) {
  const compact = value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
  return !compact || common.has(compact) || /^(?:p[a@]ssw[o0]rd|qwerty|letmein|changeme|welcome|admin|1234567890?)\d*$/.test(compact) ||
    /^(.{1,8})\1+$/.test(compact) || new Set(compact).size < 4
}
export function networkPrefix(ip: string): string {
  if (isIP(ip) === 4) return ip.split('.').slice(0,3).join('.') + '.0/24'
  if (isIP(ip) !== 6) return 'unknown'
  // The WHATWG parser canonicalizes mapped IPv4 and compressed IPv6 forms.
  const normalized = new URL('http://['+ip.split('%')[0]+']/').hostname.slice(1,-1)
  const [front,back] = normalized.split('::')
  const a = front ? front.split(':') : [], b = back ? back.split(':') : []
  const groups = [...a,...Array(8-a.length-b.length).fill('0'),...b].map(n => parseInt(n,16))
  if (groups.slice(0,5).every(n=>n===0) && groups[5]===65535)
    return [groups[6]>>8,groups[6]&255,groups[7]>>8,0].join('.')+'/24'
  return groups.slice(0,4).map(n=>n.toString(16)).join(':')+'::/64'
}
