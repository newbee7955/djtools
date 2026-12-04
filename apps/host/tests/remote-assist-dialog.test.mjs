import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { remoteDialogHtml } from '../src/main/container/remote-dialog.ts'

async function preload(name, context) {
  const source = await readFile(new URL('../src/preload/' + name + '.ts', import.meta.url), 'utf8')
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS })
  const api = {}
  vm.runInNewContext(js, { exports: api, require: () => ({ ipcRenderer: context.ipcRenderer }), ...context })
  return api
}

test('inline pairing code expires, hides during sharing and drops late refresh responses', async () => {
  const fields = []
  const slot = {
    isConnected: true,
    attachShadow({ mode }) {
      assert.equal(mode, 'closed')
      return { append: (...children) => fields.push(...children) }
    }
  }
  let tick, finish, now = 0
  const api = await preload('remote-pairing', {
    document: { getElementById: () => slot, createElement: () => ({ style: {} }) },
    ipcRenderer: { invoke: () => new Promise(resolve => { finish = resolve }) },
    setInterval(fn) { tick = fn }, clearInterval() { tick = undefined },
    Date: { now: () => now }
  })
  const pending = api.displayPairingCode(false)
  finish({ value: '123456', expires: 300000 })
  assert.equal(await pending, undefined)
  assert.equal(fields[0].textContent, '123 456')
  assert.match(fields[1].textContent, /^5:00/)
  now = 300000
  tick()
  assert.doesNotMatch(fields[0].textContent, /\d/)
  assert.match(fields[1].textContent, /过期/)
  const refresh = api.displayPairingCode(true)
  api.hidePairingCode()
  finish({ value: '654321', expires: 600000 })
  await refresh
  assert.doesNotMatch(fields[0].textContent, /\d/)
  assert.equal(tick, undefined)
})

test('confirmation uses text-only fields and Escape cancels once without a session grant', async () => {
  const elements = new Map()
  const byId = id => {
    if (!elements.has(id)) elements.set(id, { focus() {} })
    return elements.get(id)
  }
  let render, keydown
  const decisions = []
  await preload('remote-consent', {
    document: { getElementById: byId, addEventListener: (_, fn) => { keydown = fn } },
    ipcRenderer: { once: (_, fn) => { render = fn }, send: (_, value) => decisions.push(value) }
  })
  render(null, { confirm: { heading: '确认更改', subject: 'example.invalid', action: '继续', detail: '详情' } })
  assert.equal(byId('grant').hidden, true)
  assert.equal(byId('peer').textContent, 'example.invalid')
  assert.match(remoteDialogHtml, /script-src 'none'/)
  keydown({ key: 'Escape' })
  byId('allow').onclick()
  assert.deepEqual(decisions, [null])
})
