import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Negotiations } from '../src/monitor.ts'

test('only matching peers can advance a request, unanswered negotiations expire, memory is bounded', () => {
  const m = new Negotiations()
  const a = '123456789', b = '987654321', c = '123123123'
  const data = { sessionId: 's', accepted: true }
  m.observe('session-request', a, b, data, 0)
  m.observe('session-response', c, a, data, 5)
  m.observe('session-response', a, b, data, 5)
  assert.equal(m.list(30)[0].phase, 'pending')
  assert.deepEqual(m.list(61000), [])
  m.observe('session-request', a, b, data, 62000)
  m.observe('session-response', b, a, data, 63000)
  assert.equal(m.list(64000)[0].phase, 'accepted')
  assert.deepEqual(m.list(100000), [])
  for (let i = 0; i < 2000; i++) m.observe('session-request', a, b, { sessionId: String(i) }, 101000)
  assert.equal(m.list(102000).length, 1)
  m.remove(a)
  assert.deepEqual(m.list(102000), [])
})
