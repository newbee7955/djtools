import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { load as loadYaml } from 'js-yaml'

const run = promisify(execFile)
const hostRoot = fileURLToPath(new URL('..', import.meta.url))
const config = loadYaml(await readFile(join(hostRoot, 'electron-builder.yml'), 'utf8'))

const excludedPrefixes = (config.files ?? [])
  .filter((entry) => typeof entry === 'string' && entry.startsWith('!node_modules/'))
  .map((entry) => entry.slice(1).replace(/\/\*\*$/, ''))

function isExcluded(relPath) {
  return excludedPrefixes.some((prefix) => relPath === prefix || relPath.startsWith(`${prefix}/`))
}

function resolvePackageDir(name) {
  let dir = resolve(hostRoot)
  while (true) {
    const candidate = join(dir, 'node_modules', ...name.split('/'))
    if (existsSync(join(candidate, 'package.json'))) return candidate
    const parent = dirname(dir)
    if (parent === dir) throw new Error(`Package not found in node_modules: ${name}`)
    dir = parent
  }
}

const root = await mkdtemp(join(tmpdir(), 'doujiao-kb-packaged-'))
const modules = join(root, 'resources', 'app.asar.unpacked', 'node_modules')
await mkdir(modules, { recursive: true })

await Promise.all(
  (config.asarUnpack ?? []).map(async (pattern) => {
    const match = /^node_modules\/((?:@[^/]+\/)?[^/]+)\/\*\*$/.exec(pattern)
    assert.ok(match, `Unsupported unpack pattern: ${pattern}`)
    const name = match[1]
    if (isExcluded(`node_modules/${name}`)) return
    const source = resolvePackageDir(name)
    const dest = join(modules, ...name.split('/'))
    await mkdir(dirname(dest), { recursive: true })
    await cp(source, dest, {
      recursive: true,
      filter: (srcPath) => {
        const rel = relative(source, srcPath).replace(/\\/g, '/')
        const normalized = rel ? `node_modules/${name}/${rel}` : `node_modules/${name}`
        return !isExcluded(normalized)
      }
    })
  })
)

test.after(() => rm(root, { recursive: true, force: true }))

test('electron-builder.yml excludes cross-platform ONNX binaries and unused onnxruntime-web bundles', () => {
  const files = config.files ?? []
  assert.ok(files.includes('!node_modules/onnxruntime-node/bin/napi-v6/darwin/**'))
  assert.ok(files.includes('!node_modules/onnxruntime-node/bin/napi-v6/linux/**'))
  assert.ok(files.includes('!node_modules/onnxruntime-node/bin/napi-v6/win32/arm64/**'))
  assert.ok(files.includes('!node_modules/onnxruntime-web/**'))
  assert.ok(files.includes('!node_modules/@huggingface/transformers/node_modules/onnxruntime-web/**'))

  const unpack = config.asarUnpack ?? []
  assert.ok(!unpack.includes('node_modules/onnxruntime-web/**'))
  assert.ok(unpack.includes('node_modules/@huggingface/transformers/**'))
  assert.ok(unpack.includes('node_modules/onnxruntime-node/**'))
  assert.ok(unpack.includes('node_modules/onnxruntime-common/**'))
  assert.ok(unpack.includes('node_modules/sharp/**'))
  assert.ok(unpack.includes('node_modules/@img/sharp-win32-x64/**'))

  // Verify staged directory actually omits excluded binaries and keeps win32/x64 native addon
  assert.equal(existsSync(join(modules, 'onnxruntime-node', 'bin', 'napi-v6', 'darwin')), false)
  assert.equal(existsSync(join(modules, 'onnxruntime-node', 'bin', 'napi-v6', 'linux')), false)
  assert.equal(existsSync(join(modules, 'onnxruntime-node', 'bin', 'napi-v6', 'win32', 'arm64')), false)
  assert.equal(existsSync(join(modules, 'onnxruntime-web')), false)
  assert.equal(existsSync(join(modules, '@huggingface', 'transformers', 'node_modules', 'onnxruntime-web')), false)
  assert.equal(
    existsSync(join(modules, 'onnxruntime-node', 'bin', 'napi-v6', 'win32', 'x64', 'onnxruntime_binding.node')),
    true
  )
  assert.equal(
    existsSync(join(modules, 'onnxruntime-node', 'bin', 'napi-v6', 'win32', 'x64', 'onnxruntime.dll')),
    true
  )
})

test(
  'Trimmed builder unpack layout loads @huggingface/transformers and initializes win32/x64 onnxruntime-node cleanly',
  { timeout: 20000 },
  async () => {
    const script = `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      import { join } from 'node:path';
      import { pathToFileURL } from 'node:url';

      globalThis.fetch = () => { throw new Error('Unexpected network access'); };

      const mods = process.argv[1];
      const transformersEntry = pathToFileURL(
        join(mods, '@huggingface', 'transformers', 'dist', 'transformers.node.mjs')
      ).href;
      const T = await import(transformersEntry);

      assert.equal(typeof T.env, 'object');
      assert.equal(typeof T.AutoTokenizer, 'function');
      assert.equal(typeof T.pipeline, 'function');
      assert.equal(typeof T.Tensor, 'function');

      T.env.allowRemoteModels = false;
      T.env.allowLocalModels = true;
      T.env.useBrowserCache = false;

      const devices = T.env.backends.onnx.getSupportedDevices();
      assert.ok(Array.isArray(devices) && devices.includes('cpu'), 'Expected CPU ONNX device');

      const tensor = new T.Tensor('float32', new Float32Array([1, 2, 3, 4]), [2, 2]);
      assert.deepEqual(tensor.dims, [2, 2]);

      const req = createRequire(join(mods, '@huggingface', 'transformers', 'package.json'));
      const ort = req('onnxruntime-node');
      assert.equal(typeof ort.InferenceSession?.create, 'function');
      const binding = req('onnxruntime-node/dist/binding.js');
      binding.initOrt();

      console.log('kb-runtime-loaded:' + T.env.version);
    `
    const result = await run(process.execPath, ['--input-type=module', '-e', script, modules], {
      cwd: root,
      env: { ...process.env, NODE_PATH: '' },
      timeout: 15000
    })
    assert.match(result.stdout, /kb-runtime-loaded:/)
  }
)
