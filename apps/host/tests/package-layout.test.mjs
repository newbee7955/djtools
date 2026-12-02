import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('packages use canonical names and commit an immutable version without replacing a prior install', async t => {
  const api = await import('../src/main/plugins/package-layout.ts').catch(() => ({}))
  assert.equal(typeof api.commitPackage, 'function', 'missing immutable package installer')
  const root = mkdtempSync(join(tmpdir(), 'doujiao-package-'))
  t.after(() => rmSync(root, {recursive:true,force:true}))
  const plugins = join(root,'plugins'); mkdirSync(plugins)
  const stage = () => {
    const dir = mkdtempSync(join(root,'staged-'))
    writeFileSync(join(dir,'index.html'),'one')
    return dir
  }
  for (const id of ['Demo App', 'COM1', 'a:b', 'two/parts']) assert.throws(() => api.validatePackageIdentity(id,'1.2.3'))
  for (const v of ['latest','1','1.02.3','1.2.3/x']) assert.throws(() => api.validatePackageIdentity('demo',v))
  const manifest = {id:'demo', version:'1.2.3', entrypoints:{ui:'index.html'}}
  const old = await api.commitPackage(plugins, stage(), manifest)
  assert.deepEqual(await Promise.all([api.commitPackage(plugins,stage(),manifest), api.commitPackage(plugins,stage(),manifest)]),[old,old])
  const next=stage(); writeFileSync(join(next,'index.html'),'two')
  await assert.rejects(() => api.commitPackage(plugins,next,manifest))
  assert.equal(readFileSync(join(old,'index.html'),'utf8'),'one')
})

test('static plugin resources must be regular descendants of their active package', async t => {
  const api = await import('../src/main/security/local-path.ts').catch(() => ({}))
  assert.equal(typeof api.resolveChildPath,'function','missing safe path resolver')
  const root=mkdtempSync(join(tmpdir(),'doujiao-root-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,'assets'))
  assert.equal(api.resolveChildPath(root,'assets/文件.txt'),join(root,'assets','文件.txt'))
  assert.throws(()=>api.resolveChildPath(root,'C:other'))
  assert.throws(()=>api.resolveChildPath(root,''))
})
