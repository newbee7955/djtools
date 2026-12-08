import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { readFile } from 'node:fs/promises'

register('./electron-stub-loader.mjs', import.meta.url)
const { ipcRenderer, invokeCalls, sentMessages, onceHandlers, resetIpcStub } = await import('./electron-ipc-stub.mjs')

function makeElement(tag = 'div') {
  return {
    tagName: String(tag).toUpperCase(),
    children: [],
    textContent: '',
    hidden: false,
    value: '',
    disabled: false,
    checked: false,
    className: '',
    onclick: null,
    append(...nodes) {
      this.children.push(...nodes)
    },
    replaceChildren(...nodes) {
      this.children = [...nodes]
    },
    setAttribute() {},
    removeAttribute() {},
    focus() {},
  }
}

function installDom() {
  const byId = new Map()
  const body = makeElement('body')
  globalThis.document = {
    body,
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, makeElement('div'))
      return byId.get(id)
    },
    createElement(tag) {
      return makeElement(tag)
    },
  }
  globalThis.Option = function Option(text, value) {
    return { textContent: text ?? '', value: value ?? '' }
  }
  return byId
}

test('account window login click invokes login action and shows member session', async () => {
  resetIpcStub()
  const byId = installDom()
  await import('../src/preload/remote-account.ts')

  // initial status() call on ready — resolve it like the main process would
  ipcRenderer.__nextResult = { origin: 'https://acct.test:9443', publicKey: 'pk', deviceCode: 'DC', displayName: 'PC', email: null }
  const ready = onceHandlers.get('remote-account:ready')
  assert.equal(typeof ready, 'function', 'preload must listen for remote-account:ready')
  ready({}, { origin: 'https://acct.test:9443' })
  assert.equal(globalThis.document.getElementById('origin').textContent, 'https://acct.test:9443')
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(invokeCalls.some((c) => c.channel === 'remote-account:action' && c.args[0] === 'status'))
  invokeCalls.length = 0

  // submit a login (use the same factory the preload uses)
  const doc = globalThis.document
  doc.getElementById('email').value = 'me@test.dev'
  doc.getElementById('password').value = 'password-test'
  ipcRenderer.__nextResult = 'me@test.dev'
  doc.getElementById('submit').onclick()
  await new Promise((r) => setTimeout(r, 50))

  const loginCall = invokeCalls.find((c) => c.args[0] === 'login')
  assert.ok(loginCall, 'clicking 登录 must invoke the login action')
  assert.deepEqual(loginCall.args[1], { email: 'me@test.dev', password: 'password-test', humanProof: '' })
})

test('clicks during a slow initial load are acknowledged, not silently dropped', async () => {
  resetIpcStub()
  installDom()
  await import('../src/preload/remote-account.ts?isolate=busy')
  const ready = onceHandlers.get('remote-account:ready')
  assert.equal(typeof ready, 'function')

  // stall the initial status() call like a slow/unreachable account server would
  const stub = await import('./electron-ipc-stub.mjs')
  let releaseStatus
  const statusGate = new Promise((resolve) => { releaseStatus = resolve })
  stub.ipcRenderer.invoke = async (channel, ...args) => {
    invokeCalls.push({ channel, args })
    if (args[0] === 'status') return statusGate
    return undefined
  }
  try {
    ready({}, { origin: 'https://acct.test:9443' })
    await new Promise((r) => setTimeout(r, 20))

    const { document: doc } = globalThis
    doc.getElementById('email').value = 'me@test.dev'
    doc.getElementById('password').value = 'password-test'
    doc.getElementById('submit').onclick()
    await new Promise((r) => setTimeout(r, 20))

    // the login must NOT have been sent yet, but the user must be told why
    assert.ok(!invokeCalls.some((c) => c.args[0] === 'login'))
    assert.match(doc.getElementById('message').textContent, /处理中，请稍后再试/)

    // once the load finishes, the same click goes through
    releaseStatus({ origin: 'x', publicKey: '', deviceCode: '', displayName: '', email: null })
    await new Promise((r) => setTimeout(r, 20))
    doc.getElementById('submit').onclick()
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(invokeCalls.some((c) => c.args[0] === 'login'))
  } finally {
    releaseStatus({ origin: 'x', publicKey: '', deviceCode: '', displayName: '', email: null })
  }
})

test('account window surfaces invoke errors in the message line', async () => {
  resetIpcStub()
  installDom()
  // bust the module cache so the preload registers against the fresh stubs
  await import('../src/preload/remote-account.ts?isolate=errors')
  const ready = onceHandlers.get('remote-account:ready')
  assert.equal(typeof ready, 'function')
  ready({}, { origin: 'https://acct.test:9443' })
  invokeCalls.length = 0

  const { document: doc } = globalThis
  const getEl = (id) => doc.getElementById(id)
  // make every invoke throw like a real rejection
  const stub = await import('./electron-ipc-stub.mjs')
  const origInvoke = stub.ipcRenderer.invoke
  stub.ipcRenderer.invoke = async () => {
    throw new Error('boom')
  }
  try {
    getEl('email').value = 'a@b.c'
    getEl('password').value = 'x'
    getEl('submit').onclick()
    await new Promise((r) => setTimeout(r, 50))
    assert.match(getEl('message').textContent, /boom/)
  } finally {
    stub.ipcRenderer.invoke = origInvoke
  }
})

test('ready clears the boot indicator and acks the main process', async () => {
  resetIpcStub()
  installDom()
  await import('../src/preload/remote-account.ts?isolate=boot')
  const { document: doc } = globalThis
  assert.equal(doc.getElementById('bootmsg').hidden, false)
  ipcRenderer.__nextResult = { origin: 'x', publicKey: '', deviceCode: '', displayName: '', email: null }
  onceHandlers.get('remote-account:ready')({}, { origin: 'https://acct.test:9443' })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(doc.getElementById('bootmsg').hidden, true)
  assert.ok(sentMessages.some((m) => m.channel === 'remote-account:loaded'))
  await new Promise((r) => setTimeout(r, 60))
})
