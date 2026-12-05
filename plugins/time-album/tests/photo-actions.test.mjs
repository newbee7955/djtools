import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/lib/photo-actions.ts', import.meta.url))],
  bundle: true, write: false, format: 'iife', globalName: 'actions',
})
const ctx = {}
runInNewContext(outputFiles[0].text, ctx)
const actions = ctx.actions
const plain = v => JSON.parse(JSON.stringify(v))

test('validatePhotoFileName rejects invalid, reserved, empty and unchanged names', () => {
  assert.equal(actions.validatePhotoFileName('', 'a.jpg').ok, false)
  assert.equal(actions.validatePhotoFileName('   ', 'a.jpg').ok, false)
  assert.equal(actions.validatePhotoFileName('a.jpg', 'a.jpg').ok, false)
  assert.equal(actions.validatePhotoFileName('bad/name.jpg', 'a.jpg').ok, false)
  assert.equal(actions.validatePhotoFileName('bad:name.jpg', 'a.jpg').ok, false)
  assert.equal(actions.validatePhotoFileName('CON.jpg', 'a.jpg').ok, false)
  assert.equal(actions.validatePhotoFileName('trail.', 'a.jpg').ok, false)
  assert.deepEqual(plain(actions.validatePhotoFileName('  vacation_01.jpg  ', 'a.jpg')), { ok: true, name: 'vacation_01.jpg' })
})

test('buildRenamedRelativePath and formatFullLocalPath preserve nested directories', () => {
  assert.equal(actions.buildRenamedRelativePath('2025/summer/IMG_1.jpg', 'beach.jpg'), '2025/summer/beach.jpg')
  assert.equal(actions.buildRenamedRelativePath('IMG_1.jpg', 'beach.jpg'), 'beach.jpg')
  assert.equal(actions.formatFullLocalPath('D:\\Photos\\', '2025/summer/beach.jpg'), 'D:\\Photos\\2025\\summer\\beach.jpg')
})

test('remapPeopleAfterRename and removePhotoFromPeople keep avatars, faceRefs and exclusions consistent', () => {
  const initial = [
    {
      id: 'p1', name: '妈妈', avatarPhotoId: 'sub/old.jpg',
      photoIds: ['sub/old.jpg', 'other.jpg'],
      faceRefs: [{ photoId: 'sub/old.jpg', faceIndex: 1 }, { photoId: 'other.jpg', faceIndex: 0 }],
      excludedPhotoIds: ['ignored.jpg'],
      createdAt: 1, updatedAt: 1
    },
    {
      id: 'p2', name: '朋友', avatarPhotoId: 'other.jpg',
      photoIds: ['other.jpg'],
      faceRefs: [{ photoId: 'other.jpg', faceIndex: 1 }],
      excludedPhotoIds: ['sub/old.jpg'],
      createdAt: 1, updatedAt: 1
    }
  ]

  const renamed = actions.remapPeopleAfterRename(initial, 'sub/old.jpg', 'sub/new.jpg')
  assert.equal(renamed.changed, true)
  const [r1, r2] = plain(renamed.people)
  assert.equal(r1.avatarPhotoId, 'sub/new.jpg')
  assert.deepEqual(r1.photoIds, ['sub/new.jpg', 'other.jpg'])
  assert.deepEqual(r1.faceRefs, [{ photoId: 'sub/new.jpg', faceIndex: 1 }, { photoId: 'other.jpg', faceIndex: 0 }])
  assert.deepEqual(r2.excludedPhotoIds, ['sub/new.jpg'])

  const removed = actions.removePhotoFromPeople(renamed.people, 'sub/new.jpg')
  assert.equal(removed.changed, true)
  const [d1, d2] = plain(removed.people)
  assert.equal(d1.avatarPhotoId, 'other.jpg')
  assert.deepEqual(d1.photoIds, ['other.jpg'])
  assert.deepEqual(d1.faceRefs, [{ photoId: 'other.jpg', faceIndex: 0 }])
  assert.deepEqual(d2.excludedPhotoIds, [])
})

test('remapUserTagsAfterRename and removePhotoFromUserTags update custom photo tags', () => {
  const tags = { 'sub/old.jpg': ['海边', '家庭'], 'keep.jpg': ['风景'] }
  const renamed = actions.remapUserTagsAfterRename(tags, 'sub/old.jpg', 'sub/new.jpg')
  assert.equal(renamed.changed, true)
  assert.deepEqual(plain(renamed.tagsMap), { 'sub/new.jpg': ['海边', '家庭'], 'keep.jpg': ['风景'] })
  const deleted = actions.removePhotoFromUserTags(renamed.tagsMap, 'sub/new.jpg')
  assert.equal(deleted.changed, true)
  assert.deepEqual(plain(deleted.tagsMap), { 'keep.jpg': ['风景'] })
})
