// Rebuild only the selected host-shipped plugins. Their digests are compiled into the host.
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { createWriteStream } = require('node:fs')
const root = path.resolve(__dirname, '..')
const catalogue = path.join(root, 'apps/host/src/main/plugins/bundled-plugins.json')
const fixedDate = new Date('2000-01-01T00:00:00Z')
async function entries(dir, prefix = '') {
  const result = []
  for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  )) {
    const full = path.join(dir, entry.name),
      name = prefix + entry.name
    if (entry.isDirectory()) result.push(...(await entries(full, name + '/')))
    else if (entry.isFile()) result.push([full, 'dist/' + name])
    else throw Error('Unsupported build output ' + name)
  }
  return result
}
async function pack(folder) {
  if (!/^[a-z][a-z0-9-]*$/.test(folder)) throw Error('Invalid plugin directory')
  const dir = path.join(root, 'plugins', folder)
  const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'))
  if (
    !/^[a-z][a-z0-9-]*$/.test(manifest.id) ||
    !/^\d+\.\d+\.\d+$/.test(manifest.version) ||
    manifest.publisher !== 'doujiao-official'
  )
    throw Error('Invalid bundled plugin identity')
  const npmCli =
    process.env.npm_execpath ||
    [
      path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
      path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
    ].find(require('node:fs').existsSync)
  if (!npmCli)
    throw Error('Cannot find npm CLI; start with npm exec -- node scripts/build-bundled-plugins.cjs ...')
  const build = spawnSync(process.execPath, [npmCli, 'run', 'build', '--workspace', 'plugins/' + folder], {
    cwd: root,
    stdio: 'inherit',
  })
  if (build.error || build.status !== 0) throw build.error ?? Error('Plugin build failed')
  const outDir = path.join(root, 'registry', 'bundled')
  await fs.mkdir(outDir, { recursive: true })
  const target = path.join(outDir, manifest.id + '-v' + manifest.version + '.zip')
  const { ZipArchive } = await import('archiver')
  const zip = new ZipArchive({ zlib: { level: 9 } })
  const output = createWriteStream(target + '.tmp')
  const done = new Promise((resolve, reject) => {
    output.once('close', resolve)
    output.once('error', reject)
    zip.once('error', reject)
  })
  zip.pipe(output)
  zip.append(JSON.stringify(manifest, null, 2) + '\n', {
    name: 'manifest.json',
    date: fixedDate,
    mode: 0o644,
  })
  for (const [full, name] of await entries(path.join(dir, 'dist'))) {
    zip.append(await fs.readFile(full), { name, date: fixedDate, mode: 0o644 })
  }
  await zip.finalize()
  await done
  await fs.rename(target + '.tmp', target)
  const bytes = await fs.readFile(target)
  const { id, version, publisher, name, description, icon, changelog, permissions, engines } = manifest
  return {
    id,
    version,
    publisher,
    name,
    description,
    icon,
    changelog,
    permissions,
    engines,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}
async function main() {
  const folders = process.argv.slice(2)
  if (!folders.length) throw Error('Specify one or more plugin directory names')
  const records = JSON.parse(await fs.readFile(catalogue, 'utf8'))
  for (const folder of folders) {
    const entry = await pack(folder)
    const i = records.findIndex((p) => p.id === entry.id)
    if (i < 0) records.push(entry)
    else records[i] = entry
  }
  records.sort((a, b) => (a.id < b.id ? -1 : 1))
  await fs.writeFile(catalogue, JSON.stringify(records, null, 2) + '\n')
}
main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
