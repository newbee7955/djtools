import assert from 'node:assert/strict'
import {test} from 'node:test'
import {chmod,lstat,mkdtemp,rmdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {listenAccountAdmin,viaAccountSocket} from '../src/admin-control-socket.ts'
test('administrative control uses a separate owner-only Unix socket and refuses shared directories',{skip:process.platform==='win32'},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'doujiao-account-ops-')),socket=join(dir,'control.sock')
 let s
 try{
  await chmod(dir,0o755)
  await assert.rejects(listenAccountAdmin(socket,async()=>({})),/0700/)
  await chmod(dir,0o700)
  s=await listenAccountAdmin(socket,async(op,args,actor)=>({op,id:args.id,actor}))
  assert.equal((await lstat(socket)).mode&0o777,0o600)
  assert.deepEqual(await viaAccountSocket(socket)('accounts',{id:'test'},'viewer'),{op:'accounts',id:'test',actor:'viewer'})
 }finally{if(s)await new Promise(r=>s.close(r));await rmdir(dir)}
})
