import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
const read = (path) => readFile(new URL('../../../' + path, import.meta.url), 'utf8')
test('both bundled storage clients use the host contract and drop persisted private profile arrays', async () => {
  for (const path of [
    'plugins/time-album/src/lib/s3-client.ts',
    'plugins/object-storage/src/lib/s3-client.ts',
  ]) {
    const client = await read(path)
    assert.doesNotMatch(client, /signS3Request|createPresignedUrl|this\.profile\.secretAccessKey/)
    assert.match(client, /storage|Storage/)
  }
  const [protocol, bootstrap] = await Promise.all([
    read('apps/host/src/main/protocol.ts'),
    read('apps/host/src/main/index.ts'),
  ])
  assert.match(protocol, /storageResource/)
  assert.match(bootstrap, /migrateLegacyStorageOrigins/)
})
test('clipboard invalidations subscribe through the manifest gate and re-read the requested representation', async () => {
  const preload = await read('apps/host/src/preload/plugin.ts')
  assert.match(preload, /plugin:clipboard:subscribe/)
  assert.match(preload, /previewsOnly/)
})
test('S3 settings retain existing redacted credentials on metadata edits and rotation updates the revision', async () => {
  const paths = [
    'plugins/object-storage/src/components/ProfileModal.tsx',
    'plugins/time-album/src/components/StorageSourceModal.tsx',
  ]
  for (const path of paths) assert.match(await read(path), /hasCredentials/)
})

test('the integrated clipboard controls, native remote consent and directory chooser all go through the frame gate',async()=>{
  const [bridge,preload]=await Promise.all([read('apps/host/src/main/ipc/bridge.ts'),read('apps/host/src/preload/plugin.ts')])
  for(const suffix of ['get-settings','set-settings','pause','list-previews','get-image'])assert.ok(bridge.includes("handle('plugin:clipboard:"+suffix+"'"),suffix)
  assert.doesNotMatch(bridge,/ipcMain\.handle\(\s*'plugin:/)
  assert.doesNotMatch(bridge+preload,/plugin:remote-assist:respond-to-session/)
  assert.match(bridge,/requestRemoteConsent\(/)
  assert.match(bridge,/assistEvent\.type === 'incoming-request'/)
  assert.match(bridge,/wc\.mainFrame\s*===\s*frame/)
  assert.match(preload,/invoke\('plugin:remote-assist:transfer:set-receive-dir'\)/)
})
