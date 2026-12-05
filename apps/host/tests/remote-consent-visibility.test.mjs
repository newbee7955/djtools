import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolveConsentParent } from '../src/main/container/remote-consent-policy.ts'

test('incoming consent prompt floats independently when main window is minimized or hidden to tray', async () => {
  assert.deepEqual(
    resolveConsentParent({ exists: true, visible: false, minimized: false }, true),
    { attachParent: false, alwaysOnTop: true }
  )
  assert.deepEqual(
    resolveConsentParent({ exists: true, visible: true, minimized: true }, true),
    { attachParent: false, alwaysOnTop: true }
  )
  assert.deepEqual(
    resolveConsentParent({ exists: true, visible: true, minimized: false }, true),
    { attachParent: true, alwaysOnTop: true }
  )
  assert.deepEqual(
    resolveConsentParent({ exists: true, visible: true, minimized: false }, false),
    { attachParent: true, alwaysOnTop: false }
  )
  assert.deepEqual(
    resolveConsentParent({ exists: false, visible: false, minimized: false }, true),
    { attachParent: false, alwaysOnTop: true }
  )
  const src = await readFile(new URL('../src/main/container/remote-consent.ts', import.meta.url), 'utf8')
  assert.match(src, /resolveConsentParent/)
  assert.match(src, /win\.moveTop\(\)/)
  assert.match(src, /win\.flashFrame\(true\)/)
})
