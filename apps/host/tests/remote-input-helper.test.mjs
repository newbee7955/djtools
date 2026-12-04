import test from 'node:test'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { RemoteInputHelper } from '../src/main/services/remote-assist/remote-input-helper.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function createFakeChild(acknowledge = true) {
  const emitter = new EventEmitter()
  const messages = []
  let stdinClosed = false

  const child = {
    stdin: {
      write(chunk) {
        const lines = chunk.toString('utf8').split('\n').filter(Boolean)
        for (const line of lines) {
          try {
            const message = JSON.parse(line)
            messages.push(message)
            if (acknowledge && message.type === 'hello') {
              queueMicrotask(() => child.stdout.emit('data', Buffer.from('{"type":"ack","op":"hello","success":true}\n')))
            }
          } catch {}
        }
        return true
      },
      end() {
        stdinClosed = true
        emitter.emit('stdin-end')
      }
    },
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill() {
      emitter.emit('exit', 0, null)
    },
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    messages,
    get isStdinClosed() {
      return stdinClosed
    }
  }

  return child
}

test('IME uses a lossless UTF-16 frame and only reports focus for the latest requested click', async () => {
  const child = createFakeChild()
  const helper = new RemoteInputHelper({spawnHelper: () => child})
  const hints = []
  helper.onKeyboardFocus((seq, editable) => hints.push([seq,editable]))
  await helper.start('test-session')
  const text = '你好🙂 "a"\\\n下一行'
  helper.send({type:'text', sessionId:'s', seq:1, text})
  const frame = child.messages.at(-1)
  assert.equal(frame.text, undefined)
  assert.equal(Buffer.from(frame.utf16, 'hex').swap16().toString('utf16le'), text)
  const reply = seq => child.stdout.emit('data', Buffer.from(JSON.stringify({type:'keyboard-focus',seq,editable:true})+'\n'))
  const click = {type:'pointer-button',sessionId:'s',seq:2,button:'left',pressed:false,keyboardHint:true,x:.5,y:.5}
  helper.send(click)
  helper.send({...click,seq:3})
  reply(2)
  reply(3)
  reply(3)
  assert.deepEqual(hints, [[3,true]])
  helper.send({...click,seq:4})
  await helper.releaseAll()
  reply(4)
  assert.equal(hints.length,1)
  await helper.stop()
})

test('RemoteInputHelper: sends hello with token and sends input events', async () => {
  const fakeChild = createFakeChild()
  const helper = new RemoteInputHelper({
    spawnHelper: () => fakeChild
  })

  await helper.start('token_secret_256')
  assert.equal(helper.isStarted(), true)

  helper.send({
    type: 'pointer-move',
    sessionId: 's_1',
    seq: 1,
    x: 0.5,
    y: 0.5
  })

  helper.send({
    type: 'pointer-button',
    sessionId: 's_1',
    seq: 2,
    button: 'left',
    pressed: true
  })

  helper.setCursorHidden(true)
  helper.setCursorHidden(false)

  await helper.releaseAll()
  await helper.stop()

  assert.equal(helper.isStarted(), false)
  assert.equal(fakeChild.isStdinClosed, true)

  const types = fakeChild.messages.map((m) => m.type)
  assert.deepEqual(types, ['hello', 'pointer-move', 'pointer-button', 'hide-cursor', 'hide-cursor', 'release-all', 'release-all', 'shutdown'])
  assert.equal(fakeChild.messages[3].hidden, true)
  assert.equal(fakeChild.messages[4].hidden, false)

  // Check all messages contain the session token
  for (const msg of fakeChild.messages) {
    assert.equal(msg.token, 'token_secret_256')
  }
})

test('control stays unavailable until the current native process acknowledges the session', async () => {
  const child = createFakeChild(false)
  const helper = new RemoteInputHelper({ spawnHelper: () => child })
  const pending = helper.start('synthetic-session')
  assert.equal(helper.isStarted(), false)
  child.stdout.emit('data', Buffer.from('{"type":"ack","op":"hello","success":false}\n'))
  await assert.rejects(pending)
  assert.equal(helper.isStarted(), false)
  assert.equal(child.isStdinClosed, true)
})

test('missing and prematurely exited input helpers fail session startup', async () => {
  const missing = new RemoteInputHelper({ helperPath: path.join(__dirname, 'absent-input-helper.exe') })
  await assert.rejects(() => missing.start('synthetic-session'))
  const child = createFakeChild(false)
  const helper = new RemoteInputHelper({ spawnHelper: () => child })
  const pending = helper.start('synthetic-session')
  child.kill()
  await assert.rejects(pending)
  assert.equal(helper.isStarted(), false)
})

test('RemoteInputHelper: ignores input before start and after stop', async () => {
  const fakeChild = createFakeChild()
  const helper = new RemoteInputHelper({
    spawnHelper: () => fakeChild
  })

  // Send before start
  assert.throws(() => {
    helper.send({
      type: 'pointer-move',
      sessionId: 's_1',
      seq: 1,
      x: 0.5,
      y: 0.5
    })
  }, /not started/)

  await helper.start('token_secret_256')
  await helper.stop()

  // Send after stop
  assert.throws(() => {
    helper.send({
      type: 'pointer-move',
      sessionId: 's_1',
      seq: 2,
      x: 0.5,
      y: 0.5
    })
  }, /not started/)
})

test('RemoteInputHelper: handles helper stdout events such as local override', async () => {
  const fakeChild = createFakeChild()
  const helper = new RemoteInputHelper({
    spawnHelper: () => fakeChild
  })

  let overrideDetected = false
  helper.onOverride(() => {
    overrideDetected = true
  })

  await helper.start('token_secret_256')

  // Simulate helper emitting local-override event on stdout
  fakeChild.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'local-override', durationMs: 1500 }) + '\n'))

  assert.equal(overrideDetected, true)
  await helper.stop()
})

test('unexpected loss of a confirmed native helper is reported once and normal shutdown stays quiet', async () => {
  const first = createFakeChild(), second = createFakeChild()
  const pending = [first, second]
  const helper = new RemoteInputHelper({ spawnHelper: () => pending.shift() })
  let losses = 0
  helper.onUnavailable(() => { losses++ })
  await helper.start('first-session')
  first.kill()
  first.kill()
  assert.equal(losses, 1)
  await helper.start('second-session')
  await helper.stop()
  second.kill()
  assert.equal(losses, 1)
})

test('RemoteInputHelper: successfully spawns real native binary and handshakes', async () => {
  const helper = new RemoteInputHelper()
  await helper.start('test_token_live')
  assert.equal(helper.isStarted(), true)
  await helper.releaseAll()
  await helper.stop()
  assert.equal(helper.isStarted(), false)
})

test('the packaged helper validates multi-monitor coordinates without using the physical desktop', () => {
  const binary = path.resolve(__dirname, '../native/remote-input-helper/bin/doujiao-remote-input.exe')
  const result = spawnSync(binary, ['--self-test'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /mixed-DPI.*negative-origin.*click/i)
  assert.match(result.stdout, /approved-display wheel batches: PASS/)
  assert.match(result.stdout, /approved-display wheel focus routing: PASS/)
})
