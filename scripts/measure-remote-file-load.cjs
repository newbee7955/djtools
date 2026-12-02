const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

// This adapter replaces Electron IPC. Frames still pass through the shipped renderer's
// doujiao-data channel and TransferSession reads, writes and verifies actual temporary files.
async function endpoint(page, TransferSession, root, label) {
  let receiver,
    open = false,
    mtu = 0,
    buffered = 0,
    pending = 0,
    lastInput = -Infinity,
    failure
  let chain = Promise.resolve()
  const listeners = new Set()
  const wake = () => {
    for (const listener of [...listeners]) listener()
  }
  const transport = {
    send(bytes) {
      pending += bytes.length
      const encoded = Buffer.from(bytes).toString('base64')
      chain = chain
        .then(() => page.evaluate((data) => window.benchmarkSendFileFrame(data), encoded))
        .catch((e) => {
          failure = e
          open = false
        })
        .finally(() => {
          pending -= bytes.length
          wake()
        })
    },
    bufferedAmount: () => pending + buffered,
    isOpen: () => open,
    maxMessageSize: () => mtu,
    isInteracting: () => performance.now() - lastInput < 300,
    onBufferChange(cb) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    onFrame(cb) {
      receiver = cb
    }
  }
  const session = new TransferSession({
    transport,
    receiveDir: path.join(root, label),
    stagingDir: path.join(root, label + '-staging')
  })
  const policy = { receiveFiles: true, clipboard: { text: false, image: false, file: false } }
  let peerAcceptsFiles = false
  session.onPolicyBroadcast((value) => { peerAcceptsFiles = value.receiveFiles })
  session.setPolicy(policy)
  session.setOutgoingPolicy(policy)
  await page.exposeFunction('benchmarkFileEvent', (event, value) => {
    if (event === 'ready') {
      mtu = value
      open = true
      session.broadcastPolicy()
    }
    if (event === 'closed') {
      open = false
      wake()
    }
    if (event === 'input') lastInput = performance.now()
    if (event === 'buffer') {
      buffered = value
      wake()
    }
    if (event === 'frame') receiver(Buffer.from(value, 'base64'))
  })
  return {
    session,
    ready: () => open && peerAcceptsFiles,
    check() {
      if (failure) throw failure
    }
  }
}

async function createFileLoad(controller, controlled, mib) {
  const { TransferSession } = await import(
    '../apps/host/src/main/services/remote-assist/transfer/transfer-session.ts'
  )
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'doujiao-remote-bench-'))
  const source = path.join(root, 'fixture.bin')
  const bytes = mib * 1024 * 1024
  const fixture = Buffer.alloc(bytes, 0x6d)
  const digest = createHash('sha256').update(fixture).digest('hex')
  let sender, receiver
  try {
    await fs.writeFile(source, fixture)
    sender = await endpoint(controller, TransferSession, root, 'controller')
    receiver = await endpoint(controlled, TransferSession, root, 'controlled')
  } catch (e) {
    sender?.session.dispose()
    await fs.rm(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 })
    throw e
  }
  const timeout = 60_000
  let closing = false,
    running = true,
    task,
    activeBytes = 0,
    completed = 0,
    failure
  let firstProgress, measurementStart, startingBytes, endingBytes, measurementEnd
  const first = new Promise((resolve) => {
    firstProgress = resolve
  })
  receiver.session.onState((state) => {
    if (state.direction === 'incoming') {
      activeBytes = state.transferredBytes
      if (activeBytes > 0) firstProgress()
    }
  })

  function check() {
    sender.check()
    receiver.check()
    if (failure) throw failure
    if (closing) throw Error('File benchmark closed')
  }

  async function poll(predicate, description) {
    const deadline = performance.now() + timeout
    while (!predicate()) {
      check()
      if (performance.now() >= deadline) throw Error('Timed out waiting for ' + description)
      await delay(10)
    }
  }

  async function sendFiles() {
    await poll(() => sender.ready() && receiver.ready(), 'file channel')
    sender.session.broadcastPolicy()
    receiver.session.broadcastPolicy()
    while (running) {
      activeBytes = 0
      const id = await sender.session.enqueueSend([source])
      await poll(() => {
        const state = sender.session.list().find((s) => s.transferId === id)
        if (state && ['failed', 'cancelled', 'rejected'].includes(state.status))
          throw Error('File transfer ' + state.status + ': ' + state.message)
        return state?.status === 'done'
      }, 'file confirmation')
      const file = path.join(root, 'controlled', 'fixture.bin')
      const received = await fs.readFile(file)
      if (received.length !== bytes || createHash('sha256').update(received).digest('hex') !== digest) {
        throw Error('Concurrent file verification failed')
      }
      completed++
      activeBytes = 0
      await fs.unlink(file)
    }
  }
  return {
    async start() {
      task = sendFiles().catch((e) => {
        failure = e
      })
      await Promise.race([first, task])
      check()
      measurementStart = performance.now()
      startingBytes = completed * bytes + activeBytes
    },
    async finish() {
      measurementEnd = performance.now()
      endingBytes = completed * bytes + activeBytes
      running = false
      await task
      check()
      const measuredBytes = endingBytes - startingBytes,
        seconds = (measurementEnd - measurementStart) / 1000
      if (!completed || measuredBytes <= 0) throw Error('File transfer did not overlap the measured inputs')
      return {
        fileMiB: mib,
        completedFiles: completed,
        verifiedBytes: completed * bytes,
        duringSamplesBytes: measuredBytes,
        duringSamplesMiBps: Number((measuredBytes / 1048576 / seconds).toFixed(2)),
        sha256Verified: true,
        transport: 'production TransferSession over doujiao-data; Playwright IPC adapter'
      }
    },
    async close() {
      closing = true
      running = false
      sender.session.dispose()
      receiver.session.dispose()
      if (task) await task
      await fs.rm(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 })
    }
  }
}
module.exports = { createFileLoad }
