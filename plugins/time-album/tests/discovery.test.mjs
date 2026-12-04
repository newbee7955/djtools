import test from 'node:test'
import assert from 'node:assert/strict'
import { rank, photoKey, parseFilters } from '../src/lib/discovery.ts'

test('visual results exclude the reference, stale versions and other albums', () => {
  const a = { id: 'one', size: 23, updatedAt: 100 },
    b = { ...a, id: 'two' },
    c = { ...a, id: 'three' }
  const index = new Map([
    [photoKey(a), [1, 0]],
    [photoKey(b), [0.7, 0.4]],
    [photoKey(c), [0, 1]]
  ])
  assert.deepEqual(
    rank([a, b, c, { ...b, updatedAt: 101 }], index, [1, 0], 'one').map((x) => x.id),
    ['two', 'three']
  )
  assert.notEqual(photoKey({ ...a, thumbnailKey: 'other' }), photoKey(a))
})
test('Chinese search separates year and person filters from the visual query', () => {
  const f = parseFilters('2025 年妈妈在海边', [{ id: 'm', name: '妈妈', photoIds: ['a'] }])
  assert.equal(f.text, '在海边')
  assert.ok(f.accept({ id: 'a', year: 2025 }))
  assert.ok(!f.accept({ id: 'b', year: 2025 }))
  assert.ok(!f.accept({ id: 'a', year: 2024 }))
})
