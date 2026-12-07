import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { ownWorkspace } from '../src/main/services/workspace-path.ts'

async function loadOptionalTs(relPath) {
  try {
    return await import(relPath)
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') return {}
    throw error
  }
}

function compileTs(sourceText) {
  return ts.transpileModule(sourceText, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  }).outputText
}

async function createWorkspaceServiceFixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'doujiao-kb-ws-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const documentsDir = join(home, 'Documents')
  await mkdir(documentsDir, { recursive: true })

  const sourceUrl = new URL('../src/main/services/workspace-service.ts', import.meta.url)
  const require = createRequire(sourceUrl)
  const compiled = compileTs(await readFile(sourceUrl, 'utf8'))

  const electron = {
    app: {
      getPath: (name) => (name === 'documents' ? documentsDir : home),
      getAppPath: () => home,
      isPackaged: false
    },
    shell: { openPath: async () => '', trashItem: async () => {}, showItemInFolder: () => {} },
    dialog: {},
    nativeImage: {}
  }

  const exports = {}
  const module = { exports }
  vm.runInNewContext(compiled, {
    module,
    exports,
    require: (id) => (id === 'electron' ? electron : require(id)),
    process,
    Buffer,
    console,
    setTimeout,
    clearTimeout,
    AbortController
  })
  return { home, documentsDir, service: module.exports.WorkspaceService.getInstance() }
}

test('ownWorkspace grants knowledge-base scope only to markdown-editor', () => {
  assert.equal(ownWorkspace('markdown-editor', 'knowledge-base'), 'knowledge-base')
  assert.equal(ownWorkspace('markdown-editor', undefined), 'markdown-editor')
  assert.equal(ownWorkspace('markdown-editor', 'markdown-editor'), 'markdown-editor')
  assert.throws(() => ownWorkspace('notepad', 'knowledge-base'), /工作区未获授权/)
  assert.throws(() => ownWorkspace('other', 'knowledge-base'), /工作区未获授权/)
  assert.throws(() => ownWorkspace('knowledge-base', 'markdown-editor'), /工作区未获授权/)
})

test('WorkspaceService supports knowledge-base scope, dynamic resolver, read-only root, and excludes .kb and assets', async (t) => {
  const { home, documentsDir, service } = await createWorkspaceServiceFixture(t)

  // Default fallback to <Documents>/豆角知识库
  assert.equal(service.getDirectory('knowledge-base'), join(documentsDir, '豆角知识库'))

  // Dynamic resolver overrides default and tracks KB root changes
  let activeKbRoot = join(home, 'kb-root-1')
  await mkdir(join(activeKbRoot, '.kb', 'jobs'), { recursive: true })
  await mkdir(join(activeKbRoot, 'assets'), { recursive: true })
  await mkdir(join(activeKbRoot, '.hidden'), { recursive: true })
  await mkdir(join(activeKbRoot, '开发', '前端'), { recursive: true })
  await mkdir(join(activeKbRoot, '开发', 'assets'), { recursive: true })
  await writeFile(join(activeKbRoot, '.kb', 'kb.json'), '{}', 'utf8')
  await writeFile(join(activeKbRoot, '.kb', 'secret.md'), '# internal', 'utf8')
  await writeFile(join(activeKbRoot, 'assets', 'pic.png'), 'png', 'utf8')
  await writeFile(join(activeKbRoot, 'assets', 'note.md'), '# asset note', 'utf8')
  await writeFile(join(activeKbRoot, '.hidden', 'dot.md'), '# dot', 'utf8')
  await writeFile(join(activeKbRoot, '开发', 'assets', 'nested-asset.md'), '# nested', 'utf8')
  await writeFile(join(activeKbRoot, '开发', '前端', 'react.md'), '# React', 'utf8')
  await writeFile(join(activeKbRoot, 'root-note.md'), '# Root', 'utf8')

  assert.equal(typeof service.setScopeResolver, 'function')
  service.setScopeResolver('knowledge-base', () => activeKbRoot)
  assert.equal(service.getDirectory('knowledge-base'), activeKbRoot)

  // Non-recursive listFiles excludes .kb, assets, and dot-prefixed dirs
  const topItems = await service.listFiles('knowledge-base', ['.md', '.markdown'], '', false)
  const topNames = Array.from(topItems, (item) => item.name).sort()
  assert.deepEqual(topNames, ['开发', 'root-note.md'].sort())

  // Recursive listFiles excludes .kb and assets contents as well
  const recursiveItems = await service.listFiles('knowledge-base', ['.md', '.markdown'], '', true)
  const recursivePaths = Array.from(recursiveItems, (item) => item.relativePath).sort()
  assert.deepEqual(recursivePaths, ['开发/前端/react.md', 'root-note.md'].sort())

  // Direct subPath targeting .kb, assets, nested assets, or ./.kb returns [] or is rejected
  assert.deepEqual(Array.from(await service.listFiles('knowledge-base', ['.md'], '.kb')), [])
  assert.deepEqual(Array.from(await service.listFiles('knowledge-base', ['.md'], 'assets')), [])
  assert.deepEqual(Array.from(await service.listFiles('knowledge-base', ['.md'], '开发/assets')), [])
  await assert.rejects(service.listFiles('knowledge-base', ['.md'], './.kb'), /无效的工作区相对路径/)

  // KB root cannot be overwritten or reset via WorkspaceService
  assert.throws(() => service.setDirectory('knowledge-base', join(home, 'hijack')))
  assert.throws(() => service.setSelectedDirectory('knowledge-base', join(home, 'hijack')))
  assert.throws(() => service.resetDirectory('knowledge-base'))
  assert.equal(service.getDirectory('knowledge-base'), activeKbRoot)

  // Updating KB root reflected dynamically
  const secondRoot = join(home, 'kb-root-2')
  await mkdir(secondRoot, { recursive: true })
  activeKbRoot = secondRoot
  assert.equal(service.getDirectory('knowledge-base'), secondRoot)
})

test('WorkspaceService rejects .kb/, top-level assets/, and dot-prefixed paths across all operations under knowledge-base scope', async (t) => {
  const { home, service } = await createWorkspaceServiceFixture(t)
  const kbRoot = join(home, 'kb-guard-root')
  await mkdir(join(kbRoot, '.kb'), { recursive: true })
  await mkdir(join(kbRoot, 'assets'), { recursive: true })
  await mkdir(join(kbRoot, '开发', '.kb'), { recursive: true })
  await mkdir(join(kbRoot, '.hidden'), { recursive: true })
  await writeFile(join(kbRoot, '.kb', 'index.sqlite'), 'sqlite', 'utf8')
  await writeFile(join(kbRoot, '.kb', 'kb.json'), '{}', 'utf8')
  await writeFile(join(kbRoot, 'assets', 'img.png'), 'png', 'utf8')
  await writeFile(join(kbRoot, '开发', '.kb', 'nested.json'), '{}', 'utf8')
  await writeFile(join(kbRoot, '.hidden', 'secret.md'), '# secret', 'utf8')
  await writeFile(join(kbRoot, 'valid.md'), '# Valid', 'utf8')

  service.setScopeResolver('knowledge-base', () => kbRoot)

  // Normal KB document read/write works
  assert.equal(await service.readFile('knowledge-base', 'valid.md'), '# Valid')

  const forbiddenTargets = [
    '.kb/index.sqlite',
    '.kb/kb.json',
    'assets/img.png',
    'Assets/img.png',
    '开发/.kb/nested.json',
    '.hidden/secret.md'
  ]

  for (const rel of forbiddenTargets) {
    await assert.rejects(service.readFile('knowledge-base', rel), /禁止访问/, `readFile should reject ${rel}`)
    assert.throws(() => service.writeFile('knowledge-base', rel, 'evil'), /禁止访问/, `writeFile should reject ${rel}`)
    assert.throws(() => service.deleteFile('knowledge-base', rel), /禁止访问/, `deleteFile should reject ${rel}`)
    await assert.rejects(service.trashFile('knowledge-base', rel), /禁止访问/, `trashFile should reject ${rel}`)
    assert.throws(() => service.renameFile('knowledge-base', rel, 'escaped.md'), /禁止访问/, `renameFile(old) should reject ${rel}`)
    assert.throws(() => service.renameFile('knowledge-base', 'valid.md', rel), /禁止访问/, `renameFile(new) should reject ${rel}`)
    assert.throws(() => service.createDirectory('knowledge-base', rel), /禁止访问/, `createDirectory should reject ${rel}`)
    assert.throws(() => service.showItemInFolder('knowledge-base', rel), /禁止访问/, `showItemInFolder should reject ${rel}`)
    await assert.rejects(service.copyImage('knowledge-base', rel), /禁止访问/, `copyImage should reject ${rel}`)
    assert.throws(() => service.saveSnapshot('knowledge-base', rel, 'snap'), /禁止访问/, `saveSnapshot should reject ${rel}`)
  }

  // Non-existent paths inside .kb/ or assets/ are also rejected
  await assert.rejects(service.readFile('knowledge-base', '.kb/missing.sqlite'), /禁止访问/)
  await assert.rejects(service.readFile('knowledge-base', 'assets/missing.png'), /禁止访问/)
  assert.throws(() => service.createDirectory('knowledge-base', '.kb/newdir'), /禁止访问/)
  assert.throws(() => service.createDirectory('knowledge-base', 'assets/2026'), /禁止访问/)
})

test('PluginIntentQueue buffers intents until plugin frame finishes loading, then flushes once', async () => {
  const mod = await loadOptionalTs('../src/main/container/plugin-intent.ts')
  assert.equal(typeof mod.PluginIntentQueue, 'function')

  const queue = new mod.PluginIntentQueue()
  const delivered = []
  let loaded = false
  let destroyed = false

  const target = {
    isLoaded: () => loaded,
    isDestroyed: () => destroyed,
    sendIntent: (intent) => delivered.push(intent)
  }

  const firstIntent = {
    type: 'open-file',
    root: 'knowledge-base',
    path: '开发/前端/React/2026-12-06-hooks.md',
    heading: '核心结论'
  }
  const secondIntent = {
    type: 'open-file',
    root: 'knowledge-base',
    path: '开发/前端/React/2026-12-06-fiber.md',
    heading: '调度流程'
  }

  // Buffered before load finishes
  assert.equal(queue.dispatch('markdown-editor', firstIntent, target), 'queued')
  assert.equal(queue.hasPending('markdown-editor'), true)
  assert.equal(delivered.length, 0)

  // Replaced by newer intent while still loading
  assert.equal(queue.dispatch('markdown-editor', secondIntent, target), 'queued')
  assert.equal(delivered.length, 0)

  // Flush before load does nothing
  assert.equal(queue.flush('markdown-editor', target), false)
  assert.equal(delivered.length, 0)

  // Finish loading -> flush delivers once
  loaded = true
  assert.equal(queue.flush('markdown-editor', target), true)
  assert.deepEqual(delivered, [secondIntent])
  assert.equal(queue.hasPending('markdown-editor'), false)

  // Subsequent flush does not re-send
  assert.equal(queue.flush('markdown-editor', target), false)
  assert.equal(delivered.length, 1)

  // Already loaded -> delivers immediately
  const immediateIntent = {
    type: 'open-file',
    root: 'markdown-editor',
    path: 'notes/todo.md'
  }
  assert.equal(queue.dispatch('markdown-editor', immediateIntent, target), 'delivered')
  assert.deepEqual(delivered, [secondIntent, immediateIntent])
  assert.equal(queue.hasPending('markdown-editor'), false)

  // Destroyed target drops intent
  destroyed = true
  assert.equal(queue.dispatch('markdown-editor', firstIntent, target), 'dropped')
  assert.equal(queue.hasPending('markdown-editor'), false)
})

test('preload sdk.lifecycle.onIntent delivers buffered and live intents and supports unsubscribe', async () => {
  const preloadUrl = new URL('../src/preload/plugin.ts', import.meta.url)
  const compiled = compileTs(await readFile(preloadUrl, 'utf8'))

  const ipcRenderer = new EventEmitter()
  ipcRenderer.invoke = async () => undefined
  ipcRenderer.send = () => {}
  ipcRenderer.sendSync = () => ''

  let exposedSdk = null
  const electron = {
    contextBridge: {
      exposeInMainWorld: (name, api) => {
        if (name === 'doujiaoSDK') exposedSdk = api
      }
    },
    ipcRenderer,
    webUtils: { getPathForFile: () => '' }
  }

  const module = { exports: {} }
  vm.runInNewContext(compiled, {
    module,
    exports: module.exports,
    require: (id) => {
      if (id === 'electron') return electron
      if (id === './remote-pairing') return { displayPairingCode: async () => {}, hidePairingCode: () => {} }
      throw new Error('Unexpected require: ' + id)
    },
    globalThis: { window: { location: { hostname: 'markdown-editor' } } },
    document: { getElementById: () => null },
    console,
    Promise
  })

  assert.ok(exposedSdk?.lifecycle)
  assert.equal(typeof exposedSdk.lifecycle.onIntent, 'function')

  const earlyIntent = { type: 'open-file', root: 'knowledge-base', path: '收件箱/early.md', heading: '摘要' }
  const liveIntent = { type: 'open-file', root: 'knowledge-base', path: '开发/live.md' }

  // Emitted before React useEffect attaches onIntent
  ipcRenderer.emit('plugin:lifecycle:intent', {}, earlyIntent)

  const received = []
  const unsubscribe = exposedSdk.lifecycle.onIntent((intent) => received.push(intent))
  assert.deepEqual(received, [earlyIntent])

  ipcRenderer.emit('plugin:lifecycle:intent', {}, liveIntent)
  assert.deepEqual(received, [earlyIntent, liveIntent])

  unsubscribe()
  ipcRenderer.emit('plugin:lifecycle:intent', {}, { type: 'open-file', root: 'markdown-editor', path: 'ignored.md' })
  assert.deepEqual(received, [earlyIntent, liveIntent])
})
