import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdtemp, rm, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import * as archive from '../src/main/plugins/plugin-archive.ts'
const bundled = new URL('../../../registry/releases/screen-pin-v1.0.1.zip', import.meta.url)
const archiveBytes = await readFile(bundled)

test('an immutable bounded snapshot can be verified and extracted after the source path changes', async () => {
  assert.equal(typeof archive.readPluginArchive, 'function')
  const temp = await mkdtemp(path.join(os.tmpdir(), 'doujiao-archive-test-'))
  try {
    const source = path.join(temp, 'fixture.zip')
    const dest = path.join(temp, 'stage')
    await mkdir(dest)
    await writeFile(source, archiveBytes)
    const snapshot = await archive.readPluginArchive(source)
    await writeFile(source, 'changed')
    await archive.extractPluginArchive(snapshot, dest)
    const manifest = JSON.parse(await readFile(path.join(dest, 'manifest.json'), 'utf8'))
    assert.equal(manifest.id, 'screen-pin')
    assert.ok((await readFile(path.join(dest, manifest.entrypoints.ui), 'utf8')).includes('<html'))
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('import uses exclusive regular files and preserves existing destination contents', async () => {
  assert.equal(typeof archive.extractPluginArchive, 'function')
  const dest = await mkdtemp(path.join(os.tmpdir(), 'doujiao-archive-test-'))
  try {
    const marker = path.join(dest, 'manifest.json')
    await writeFile(marker, 'unchanged')
    await assert.rejects(archive.extractPluginArchive(archiveBytes, dest))
    assert.equal(await readFile(marker, 'utf8'), 'unchanged')
  } finally {
    await rm(dest, { recursive: true, force: true })
  }
})

test('entry validation admits regular files and rejects special types, executables and oversize metadata', () => {
  assert.equal(typeof archive.validateArchiveEntry, 'function')
  const normal = {
    fileName: 'dist/index.html',
    uncompressedSize: 100,
    externalFileAttributes: 0,
    generalPurposeBitFlag: 0
  }
  assert.doesNotThrow(() => archive.validateArchiveEntry(normal))
  for (const changes of [
    { externalFileAttributes: 0xa0000000 },
    { externalFileAttributes: 0x400 },
    { externalFileAttributes: 0x10000000 },
    { generalPurposeBitFlag: 1 },
    { fileName: 'dist/setup.exe' },
    { fileName: 'dist/index.' },
    { uncompressedSize: 26 * 1024 * 1024 }
  ]) {
    assert.throws(() => archive.validateArchiveEntry({ ...normal, ...changes }))
  }
})

test('registry downloads are collected only when the complete bounded body matches the expected length', async () => {
  assert.deepEqual(
    await archive.readPluginResponse(new Response(archiveBytes), archiveBytes.length),
    archiveBytes
  )
  for (const size of [0, archiveBytes.length - 1, archiveBytes.length + 1, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(archive.readPluginResponse(new Response(archiveBytes), size))
  }
})

test('the streaming ZIP writer handles a nested directory, file, and generated manifest with the production reader', async () => {
  const { ZipArchive } = await import('archiver')
  const { createWriteStream } = await import('node:fs')
  const { pipeline } = await import('node:stream/promises')
  const temp = await mkdtemp(path.join(os.tmpdir(), 'doujiao-archive-writer-'))
  try {
    const folder = path.join(temp, 'source'),
      dest = path.join(temp, 'stage'),
      file = path.join(temp, 'export.zip')
    await mkdir(path.join(folder, 'child'), { recursive: true })
    await mkdir(dest)
    await writeFile(path.join(folder, 'child', 'index.html'), 'fixture')
    const zip = new ZipArchive({ zlib: { level: 8 } })
    const output = pipeline(zip, createWriteStream(file, { flags: 'wx' }))
    zip.append('{"id":"fixture"}', { name: 'manifest.json' })
    zip.directory(folder, 'dist')
    zip.file(path.join(folder, 'child', 'index.html'), { name: 'copy.html' })
    await Promise.all([zip.finalize(), output])
    await archive.extractPluginArchive(await archive.readPluginArchive(file), dest)
    assert.equal(await readFile(path.join(dest, 'dist/child/index.html'), 'utf8'), 'fixture')
    assert.equal(await readFile(path.join(dest, 'copy.html'), 'utf8'), 'fixture')
    assert.equal(JSON.parse(await readFile(path.join(dest, 'manifest.json'), 'utf8')).id, 'fixture')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
