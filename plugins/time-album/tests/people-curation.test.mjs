import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const { outputFiles } = await build({
  stdin: { resolveDir: fileURLToPath(new URL('../src/lib/', import.meta.url)),
    contents: "export * from './people-store'; export * from './face-grouping'" },
  bundle: true, write: false, format: 'iife', globalName: 'store',
})
let store, storage, data
const local = path => ({ type: 'local', path })
const s3 = (bucket, prefix) => ({ type: 's3', profileId: 'family', bucket, prefix })
const group = (id, name, photoIds, details = {}) => ({
  id, name, photoIds, avatarPhotoId: photoIds[0], createdAt: 1, updatedAt: 1, ...details,
})
const ref = (photoId, faceIndex) => ({ photoId, faceIndex })
const plain = value => JSON.parse(JSON.stringify(value))
beforeEach(() => {
  data = new Map()
  storage = { getItem: k => data.get(k) ?? null, setItem: (k,v) => data.set(k,v) }
  const ctx = { localStorage: storage, console }
  runInNewContext(outputFiles[0].text, ctx)
  store = ctx.store
})

test('creating, renaming and choosing a cover each protect the person from automatic replacement', () => {
  assert.equal(store.createPerson('新人物').grouping, 'manual')
  for (const edit of [() => store.renamePerson('a', '新名字'), () => store.setPersonAvatar('a', 'b')]) {
    store.saveAllPeople([group('a', '人物 1', ['a','b'], {grouping:'auto'})])
    edit()
    assert.equal(store.getStoredPeople()[0].grouping, 'manual')
  }
})

test('removing a mistaken photo releases its exact face, chooses a surviving cover and remembers the exclusion', () => {
  store.saveAllPeople([group('p', '甲', ['wrong','keep'], { grouping:'auto', faceRefs:[ref('wrong',1),ref('keep',0)] })])
  store.removePhotoFromPerson('p','wrong')
  let [p] = store.getStoredPeople()
  assert.equal(p.grouping,'manual')
  assert.deepEqual(plain(p.photoIds),['keep'])
  assert.deepEqual(plain(p.faceRefs),[ref('keep',0)])
  assert.equal(p.avatarPhotoId,'keep')
  assert.deepEqual(plain(p.excludedPhotoIds),['wrong'])
  store.createPerson('乙',['wrong'])
  assert.deepEqual(plain(store.getStoredPeople()[0].excludedPhotoIds),['wrong'])
  store.addPhotoToPerson('p','wrong')
  ;[p] = store.getStoredPeople()
  assert.deepEqual(plain(p.excludedPhotoIds),[])
  assert.deepEqual(plain(p.faceRefs),[ref('keep',0)])
})

test('merging into the selected target preserves its identity and cover and unions photos, known faces and exclusions', () => {
  const target = group('a','妈妈',['cover','also'],{faceRefs:[ref('also',1)],excludedPhotoIds:['bad']})
  const source = group('b','人物 2',['also','solo'],{faceRefs:[ref('also',1),ref('solo',0)],excludedPhotoIds:['other']})
  store.saveAllPeople([source,target,group('c','旁人',[])])
  assert.equal(typeof store.mergePeople,'function')
  store.mergePeople('a','b')
  const [p,c] = store.getStoredPeople()
  assert.equal(p.id,'a')
  assert.equal(p.name,'妈妈')
  assert.equal(p.avatarPhotoId,'cover')
  assert.equal(p.grouping,'manual')
  assert.deepEqual(plain(p.photoIds),['cover','also','solo'])
  assert.deepEqual(plain(p.faceRefs),[ref('also',1),ref('solo',0)])
  assert.deepEqual(plain(p.excludedPhotoIds),['bad','other'])
  assert.equal(c.id,'c')
})

test('merge rejects co-occurring different faces and contradicting manual exclusions without changing either group', () => {
  assert.equal(typeof store.mergePeople,'function')
  for (const [other, warning] of [
    [group('b','乙',['pair'],{faceRefs:[ref('pair',1)]}), /pair.*不同面孔/],
    [group('b','乙',['removed']), /removed.*移除/],
  ]) {
    const original = [group('a','甲',['pair'],{faceRefs:[ref('pair',0)],excludedPhotoIds:['removed']}),other]
    store.saveAllPeople(original)
    assert.throws(() => store.mergePeople('a','b'),warning)
    assert.deepEqual(plain(store.getStoredPeople()),original)
  }
})

test('splitting a mistaken identity moves only selected photos and their face links and excludes them from the old person', () => {
  assert.equal(typeof store.splitPerson,'function')
  store.saveAllPeople([group('a','妈妈',['wrong','family','keep'],{faceRefs:[ref('wrong',1),ref('family',0),ref('keep',0)]})])
  const daughter = store.splitPerson('a',['wrong','family'],'女儿')
  const [mom, child] = store.getStoredPeople()
  assert.equal(child.id,daughter.id)
  assert.equal(child.name,'女儿')
  assert.equal(child.avatarPhotoId,'wrong')
  assert.deepEqual(plain(child.faceRefs),[ref('wrong',1),ref('family',0)])
  assert.deepEqual(plain(mom.photoIds),['keep'])
  assert.equal(mom.avatarPhotoId,'keep')
  assert.deepEqual(plain(mom.faceRefs),[ref('keep',0)])
  assert.deepEqual(plain(mom.excludedPhotoIds),['wrong','family'])
  assert.equal(mom.grouping, 'manual')
  assert.equal(child.grouping, 'manual')
})

test('legacy snapshots are source-specific, write once, and restore a single chosen person with their original contents', () => {
  assert.equal(typeof store.archiveLegacyPeople,'function')
  const old = group('old','人物 1',['a','b'],{avatarPhotoId:'b'})
  for (const [i,source] of [local('D:/one'),local('D:/two'),s3('x','y:z'),s3('x:y','z')].entries()) {
    store.setPeopleArchiveSource(source)
    assert.deepEqual(plain(store.getArchivedPeople()),[])
    store.archiveLegacyPeople([i === 0 ? old : {...old, name:'来源 '+i}, group('new','新组',[],{grouping:'auto'})])
  }
  store.setPeopleArchiveSource(local('D:/one'))
  store.archiveLegacyPeople([{...old,name:'被篡改'}])
  assert.deepEqual(plain(store.getArchivedPeople()),[old])
  store.restoreArchivedPerson('old')
  store.restoreArchivedPerson('old')
  const [p] = store.getStoredPeople()
  assert.equal(store.getStoredPeople().length,1)
  assert.equal(p.name,old.name)
  assert.equal(p.avatarPhotoId,old.avatarPhotoId)
  assert.deepEqual(plain(p.photoIds),old.photoIds)
  assert.equal(p.grouping,'manual')
  store.renamePerson(p.id,'后来改名')
  store.restoreArchivedPerson('old')
  assert.equal(store.getStoredPeople()[0].name,'后来改名')
})

test('an unbound source, a failed archive write or an unreadable existing snapshot blocks replacement', () => {
  assert.equal(typeof store.archiveLegacyPeople,'function')
  const old = group('old','人物 1',['a'])
  assert.throws(() => store.archiveLegacyPeople([old]), /相册来源/)
  store.setPeopleArchiveSource(local('D:/one'))
  storage.setItem = () => { throw new Error('quota') }
  assert.throws(() => store.archiveLegacyPeople([old]), /备份/)
  storage.setItem = (k,v) => data.set(k,v)
  store.archiveLegacyPeople([old])
  const key = [...data.keys()][0]
  data.set(key,'broken')
  assert.throws(() => store.archiveLegacyPeople([old]), /备份/)
  assert.equal(data.get(key),'broken')
})

test('newly discovered legacy IDs are appended without replacing any original backup', () => {
  store.setPeopleArchiveSource(local('D:/one'))
  const first = group('one','原名',['a']), second = group('two','另一人',['b'])
  store.archiveLegacyPeople([first])
  const [key,original] = [...data.entries()][0]
  store.archiveLegacyPeople([{...first,name:'重命名'},second])
  assert.equal(data.get(key),original)
  assert.deepEqual(plain(store.getArchivedPeople()),[first,second])
})

test('damaged people storage can still be displayed without allowing an edit to overwrite the damaged original', () => {
  data.set('doujiao_album_people_v1','broken')
  assert.deepEqual(plain(store.getStoredPeople()),[])
  assert.throws(() => store.createPerson('甲'), /读取/)
  assert.equal(data.get('doujiao_album_people_v1'),'broken')
  data.set('doujiao_album_people_v1','[]')
  assert.equal(store.createPerson('甲').grouping,'manual')
})

test('repeat incremental and full grouping cannot put an excluded look-alike back into the corrected group', () => {
  const rows = ['keep','removed','new'].map((photoId,i) => {
    const theta = i * 0.04
    const descriptor = new Float32Array(512)
    descriptor[0] = Math.cos(theta)
    descriptor[1] = Math.sin(theta)
    return { photoId, faceIndex:0, score:.9, descriptor }
  })
  const catalog = store.faceCatalog(rows)
  store.saveAllPeople([group('a','甲',['keep','removed'], {faceRefs:[ref('keep',0),ref('removed',0)]})])
  store.removePhotoFromPerson('a','removed')
  for (const full of [false,true,true]) {
    const {people} = store.groupPhotoFaces(rows,store.getStoredPeople(),catalog,full)
    store.saveAllPeople(people)
    const p=store.getStoredPeople().find(p=>p.id==='a')
    assert.deepEqual(plain(p.photoIds),['keep','new'])
    assert.deepEqual(plain(p.excludedPhotoIds),['removed'])
  }
})
