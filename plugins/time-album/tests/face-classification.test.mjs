import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'
import {runInNewContext} from 'node:vm'
import {fileURLToPath} from 'node:url'

// The cache and model I/O are isolated. Both the grouping service and person store are real.
const root=fileURLToPath(new URL('../src/lib/',import.meta.url))
const bundle=await build({stdin:{resolveDir:root,contents:`export * from './idle-cluster-service'; export * from './people-store'`},
  bundle:true,write:false,format:'iife',globalName:'api',plugins:[{name:'fixtures',setup(b){
    b.onResolve({filter:/^(\.\/face-cache-store|\.\/face-model-storage|\.\/face-recognition)$/},a=>({path:a.path,namespace:'fixtures'}))
    b.onLoad({filter:/.*/,namespace:'fixtures'},a=>({contents:a.path.includes('face-recognition')?
      'export const loadFaceApiModels=()=>{throw Error("unwanted model load")},detectFacesInImage=()=>{throw Error("unwanted inference")}' :a.path.includes('model-storage')?
      'export const isFaceModelReady=async()=>true,getModelFile=async()=>null':`export const getAnalyzedPhotoIdSet=async()=>new Set(rows.map(r=>r.photoId)), getAllCachedFaceRecords=async()=>rows,
        getLegacyEmptyPhotoIds=async()=>new Set(), getCachedPhotoFace=async id=>({faces:rows.filter(r=>r.photoId===id)}), deletePhotoFaces=()=>{throw Error('cache deleted')}, savePhotoFaces=()=>{}`}))
  }}]})

/** Build a 512-d unit vector on the (dim0, dim1, dim2) sphere at angle theta (radians) in the (0,1) plane + optional phi in dim2. */
function vec512(theta, phi = 0) {
  const out = new Float32Array(512)
  out[0] = Math.cos(theta) * Math.cos(phi)
  out[1] = Math.sin(theta) * Math.cos(phi)
  out[2] = Math.sin(phi)
  return out
}
const row=(photoId,faceIndex,theta,score=.95,phi=0)=>({photoId,faceIndex,score,descriptor:vec512(theta,phi)})
// Person A around angle 0.0, Person B around angle 1.5 (orthogonal -> cosine ~ 0.07)
const group=[row('together',0,0,1),row('together',1,1.5,.99),row('solo-A',0,.15),row('solo-B',0,1.42)]

function fixture(rows,initial=[]) {
  const data=new Map([['doujiao_album_people_v1',JSON.stringify(initial)]])
  const ctx={rows,console,window:{addEventListener(){}},localStorage:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)},setTimeout(){},clearTimeout(){},setInterval(){}}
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
  const again=fixture([...group,row('later-B',0,1.46)],f.api.getStoredPeople());await again.prepare()
  // The last detection was saved just before closing the app. Opening must reconcile it.
  assert.deepEqual(again.memberships(),['later-B,solo-B,together','solo-A,together'])
})

test('similar faces in the same picture and a chain of near neighbours cannot collapse into one person',async()=>{
  // Co-occurring look-alikes in same photo: MUST stay 2 separate people
  const pair = fixture([row('pair',0,.1),row('pair',1,.14)])
  await pair.prepare()
  assert.equal(pair.memberships().length,2)
  // 3-face chain a (0.0) ~ b (1.05 rad, cos=0.50) ~ c (2.10 rad, cos(b,c)=0.50, cos(a,c)=-0.50): MUST NOT collapse into 1 person
  const chain = fixture([row('a',0,0,.99),row('b',0,1.05,.92),row('c',0,2.10,.89)])
  await chain.prepare()
  assert.equal(chain.memberships().length,2)
})

test('one person across 120 varied pose/lighting photos consolidates into 1 cluster instead of exploding',async()=>{
  // Simulate 120 photos of the same person spanning two lighting/pose sub-modes (~0.6 rad apart, cos ~0.82)
  // with realistic per-photo noise. The legacy AMBIGUITY_MARGIN rule exploded this into dozens/hundreds of clusters.
  const rows = []
  for (let i = 0; i < 120; i++) {
    const mode = i % 2 === 0 ? -0.28 : 0.28
    const jitter = ((i * 37) % 21 - 10) * 0.025
    const phi = ((i * 13) % 15 - 7) * 0.03
    rows.push(row(`p-${String(i).padStart(3,'0')}`, 0, mode + jitter, 0.92 - (i % 5) * 0.03, phi))
  }
  const f = fixture(rows)
  await f.prepare()
  assert.equal(f.api.getStoredPeople().length, 1, 'same person across 120 varied shots must stay 1 person')
  assert.equal(f.api.getStoredPeople()[0].photoIds.length, 120)
})

test('upgrading from fragmented legacy auto clusters wipes old auto groups and consolidates into 1 person while keeping manual groups', async () => {
  const rows = []
  const fragmentedLegacyAuto = []
  for (let i = 0; i < 60; i++) {
    const pid = `p-${String(i).padStart(3, '0')}`
    rows.push(row(pid, 0, ((i % 5) - 2) * 0.12, 0.9))
    // Simulate 60 broken auto clusters left behind by old face-api
    fragmentedLegacyAuto.push({
      id: `old_auto_${i}`, name: `人物 ${i + 1}`, grouping: 'auto',
      avatarPhotoId: pid, photoIds: [pid], faceRefs: [{ photoId: pid, faceIndex: 0 }],
      createdAt: 1, updatedAt: 1
    })
  }
  const manual = {
    id: 'manual_mom', name: '妈妈', grouping: 'manual',
    avatarPhotoId: 'manual-only', photoIds: ['manual-only'], faceRefs: [],
    createdAt: 1, updatedAt: 1
  }
  const f = fixture(rows, [...fragmentedLegacyAuto, manual])
  await f.prepare()
  const stored = f.api.getStoredPeople()
  assert.equal(stored.length, 2, '60 stale auto clusters must be replaced by 1 consolidated auto cluster + 1 manual person')
  assert.ok(stored.some(p => p.id === 'manual_mom' && p.name === '妈妈'))
  const autoCluster = stored.find(p => p.grouping === 'auto')
  assert.equal(autoCluster.photoIds.length, 60)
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
