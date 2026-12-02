import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractPluginArchive, readPluginArchive } from '../src/main/plugins/plugin-archive.ts'

import * as shelf from '../src/main/container/shelf-zip.ts'

test('shelf ZIP export preserves an empty selected directory and a nested file', async () => {
  assert.equal(typeof shelf.writeShelfZip, 'function')
  const temp = await mkdtemp(path.join(os.tmpdir(), 'doujiao-shelf-zip-'))
  try {
    const empty = path.join(temp, 'empty'),
      folder = path.join(temp, 'folder'),
      dest = path.join(temp, 'stage')
    await Promise.all([mkdir(empty), mkdir(folder), mkdir(dest)])
    await writeFile(path.join(folder, 'note.txt'), 'fixture')
    const zip = path.join(temp, 'result.zip')
    await shelf.writeShelfZip([empty, folder], zip)
    await extractPluginArchive(await readPluginArchive(zip), dest)
    assert.equal((await stat(path.join(dest, 'empty'))).isDirectory(), true)
    assert.equal(await readFile(path.join(dest, 'folder/note.txt'), 'utf8'), 'fixture')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('shelf ZIP output is exclusive and an unreadable input leaves no partial archive', async () => {
  assert.equal(typeof shelf.writeShelfZip, 'function')
  const temp = await mkdtemp(path.join(os.tmpdir(), 'doujiao-shelf-zip-'))
  try {
    const file = path.join(temp, 'note.txt'),
      kept = path.join(temp, 'existing.zip'),
      partial = path.join(temp, 'partial.zip')
    await writeFile(file, 'fixture')
    await writeFile(kept, 'keep')
    await assert.rejects(shelf.writeShelfZip([file], kept))
    assert.equal(await readFile(kept, 'utf8'), 'keep')
    await assert.rejects(shelf.writeShelfZip([path.join(temp, 'missing')], partial))
    await assert.rejects(stat(partial), { code: 'ENOENT' })
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
