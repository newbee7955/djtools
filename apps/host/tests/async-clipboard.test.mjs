import test from 'node:test'
import assert from 'node:assert/strict'

test('Electron clipboard adapter reads only requested MIME data and commits native file formats together', async () => {
  const { clipboardAccess } = await import('../src/main/services/system-clipboard.ts')
  const calls = []
  const clipboard = { read: async () => [{ types: ['text/html','image/png'], getType: async type => { calls.push(type); return new Blob(['html']) } }], write: async entries => calls.push(entries) }
  const api = clipboardAccess({ clipboard, ClipboardItem: class { constructor(data) { this.data=data } } })
  assert.equal(await api.readHTML(), 'html')
  assert.deepEqual(calls,['text/html'])
  await api.writeBuffers({ FileNameW: Buffer.from('a'), FileName: Buffer.from('b') })
  assert.equal(calls.length, 2)
  assert.deepEqual(Object.keys(calls[1][0].data), ['electron application/osclipboard;format="FileNameW"','electron application/osclipboard;format="FileName"'])
})
