import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'
import {runInNewContext} from 'node:vm'
import {fileURLToPath} from 'node:url'

// The cache and model I/O are isolated. Both the grouping service and person store are real.
const root=fileURLToPath(new URL('../src/lib/',import.meta.url))
const bundle=await build({stdin:{resolveDir:root,contents:`export * from './idle-cluster-service'; export * from './people-store'`},
  bundle:true,write:false,format:'iife',globalName:'api',plugins:[{name:'fixtures',setup(b){
    b.onResolve({filter:/^(@vladmandic\/face-api|\.\/face-cache-store|\.\/face-model-storage|\.\/face-recognition)$/},a=>({path:a.path,namespace:'fixtures'}))
    b.onLoad({filter:/.*/,namespace:'fixtures'},a=>({contents:a.path.includes('face-api')?
      'export const euclideanDistance=(a,b)=>Math.hypot(...a.map((x,i)=>x-b[i]))':a.path.includes('face-recognition')?
      'export const loadFaceApiModels=()=>{throw Error("unwanted model load")},detectFacesInImage=()=>{throw Error("unwanted inference")}' :a.path.includes('model-storage')?
      'export const isFaceModelReady=async()=>true,getModelFile=async()=>null':`export const getAnalyzedPhotoIdSet=async()=>new Set(rows.map(r=>r.photoId)), getAllCachedFaceRecords=async()=>rows,
        getLegacyEmptyPhotoIds=async()=>new Set(), getCachedPhotoFace=async id=>({faces:rows.filter(r=>r.photoId===id)}), deletePhotoFaces=()=>{throw Error('cache deleted')}, savePhotoFaces=()=>{}`}))
  }}]})
const row=(photoId,faceIndex,value,score=.95)=>({photoId,faceIndex,score,descriptor:Float32Array.from({length:128},(_,i)=>i===0?value:.02)})
const group=[row('together',0,0,1),row('together',1,1.4,.99),row('solo-A',0,.08),row('solo-B',0,1.35)]
function fixture(rows,initial=[]) {
  const data=new Map([['doujiao_album_people_v1',JSON.stringify(initial)]])
  const ctx={rows,console,window:{addEventListener(){}},localStorage:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)},setTimeout(){},clearTimeout(){},setInterval(){}}
  runInNewContext(bundle.outputFiles[0].text,ctx)
  const api=ctx.api, service=api.IdleClusterService.getInstance()
  api.setPeopleArchiveSource({type:'local',path:'test-album'})
  const prepare=()=>service.setPhotos([...new Set(rows.map(r=>r.photoId))].map(id=>({id,name:id})))
  const memberships=()=>Array.from(api.getStoredPeople(),p=>Array.from(p.photoIds).sort().join(',')).sort()
  return {api,service,prepare,memberships}
}
test('two co-occurring faces link to their own solo pictures and stay separate after reopening',async()=>{
  const f=fixture(group);await f.prepare()
  assert.deepEqual(f.memberships(),['solo-A,together','solo-B,together'])
  const again=fixture([...group,row('later-B',0,1.38)],f.api.getStoredPeople());await again.prepare()
  // The last detection was saved just before closing the app. Opening must reconcile it.
  assert.deepEqual(again.memberships(),['later-B,solo-B,together','solo-A,together'])
})
test('similar faces in the same picture and a chain of near neighbours cannot collapse into one person',async()=>{
  for(const rows of [[row('pair',0,.1),row('pair',1,.16)], [row('a',0,.1,.99),row('b',0,.55,.92),row('c',0,1.01,.89)]]){
    const f=fixture(rows);await f.prepare()
    assert.equal(f.memberships().length,2)
  }
})
test('explicit regroup uses cached faces and preserves manually created people, names and photos',async()=>{
  const f=fixture(group);const manual=f.api.createPerson('家人',['together'])
  await f.prepare();await f.service.resetAndReclusterAll()
  const kept=f.api.getStoredPeople().find(p=>p.id===manual.id)
  assert.equal(kept.name,'家人');assert.deepEqual(Array.from(kept.photoIds),['together'])
  assert.ok(f.memberships().includes('solo-A,together'));assert.ok(f.memberships().includes('solo-B,together'))
})
test('regroup on unusable cached detections keeps every existing group untouched',async()=>{
  const f=fixture([row('only',0,1,.1)]);const person=f.api.createPerson('旧照片',['only'])
  await f.prepare()
  await assert.rejects(f.service.resetAndReclusterAll(),/没有可用于分组的人脸/)
  assert.equal(f.api.getStoredPeople()[0].id,person.id)
})
