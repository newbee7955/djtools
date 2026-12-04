import test from 'node:test'
import assert from 'node:assert/strict'
import { fingerprint, duplicateGroups, jointPhotos, sceneFor, containsText } from '../src/lib/organize.ts'

const pixels = (r, g, b) => new Uint8ClampedArray(32 * 32 * 4).map((_, i) => [r, g, b, 255][i % 4])
test('near duplicates are grouped by visual detail and colour, with best candidate first', () => {
  const a = fingerprint(pixels(149, 0, 0)),
    b = fingerprint(pixels(155, 0, 0)),
    c = fingerprint(pixels(0, 155, 0))
  const photos = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]
  const groups = duplicateGroups(photos, (p) => ({ a, b: { ...b, quality: 999 }, c })[p.id])
  assert.deepEqual(
    groups.map((g) => g.map((p) => p.id)),
    [['b', 'a']]
  )
})
test('multi-person photos must contain every selected profile', () => {
  const people = [
    { id: '1', photoIds: ['a', 'b'] },
    { id: '2', photoIds: ['b', 'c'] }
  ]
  assert.deepEqual(jointPhotos([{ id: 'a' }, { id: 'b' }], people, ['1', '2']), [{ id: 'b' }])
  assert.deepEqual(jointPhotos([{ id: 'a' }], people, ['removed']), [])
})
test('scene uses the strongest visual match and OCR ignores spacing, width and case', () => {
  assert.equal(
    sceneFor(
      [1, 0],
      new Map([
        ['雪地', [0, 1]],
        ['海滩', [1, 0]]
      ])
    ),
    '海滩'
  )
  assert.ok(containsText('发 票\nＡBC 012', '发票abc0'))
  assert.ok(!containsText('', '123'))
})
