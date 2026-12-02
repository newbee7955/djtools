import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { PartWriter } from '../src/main/services/remote-assist/transfer/transfer-fs.ts'

test('sessions clean only locally allocated subdirectories and keep concurrent jobs independent', async t => {
  const api = await import('../src/main/services/remote-assist/transfer/staging.ts').catch(() => ({}))
  assert.equal(typeof api.TransferStaging,'function','missing local staging ownership')
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'dj-owned-'))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const first=new api.TransferStaging(root), second=new api.TransferStaging(root)
  const a=first.allocate(), b=second.allocate()
  await fs.writeFile(path.join(b,'keep.txt'),'keep')
  await first.release(b)
  await first.close()
  assert.equal(await fs.stat(a).catch(()=>null),null)
  assert.equal(await fs.readFile(path.join(b,'keep.txt'),'utf8'),'keep')
  await second.close()
})

test('concurrent incoming files never overwrite an existing document or share a part file', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'dj-parts-'))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const original=path.join(root,'notes.txt')
  await fs.writeFile(original,'saved')
  const a=await PartWriter.open(root,'notes.txt'), b=await PartWriter.open(root,'notes.txt')
  t.after(async()=>{await Promise.all([a.abort(),b.abort()])})
  assert.notEqual(a.partPath,b.partPath)
  await a.write(Buffer.from('new'))
  await assert.rejects(a.finalize())
  assert.equal(await fs.readFile(original,'utf8'),'saved')
})
