#!/usr/bin/env node
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto'
import { parseArgs } from 'node:util'
import {
  UPDATE_APP_ID,
  updateSigningBytes,
  verifyUpdateManifest
} from '../apps/host/src/main/services/app-update-manifest.ts'

const command = 'node --experimental-strip-types scripts/sign-app-update.mjs'
const usage = [
  command + ' --manifest metadata.json --installer setup.exe --key publisher.pem --out signed.json',
  command + ' --verify --manifest signed.json --installer setup.exe',
  'Optional target checks: --version 1.2.0 --platform win32 --arch x64.',
  'The host publisher public key is pinned by default. Use --public-key staging-public.pem for staging.'
].join('\n')

async function installerIdentity(installer) {
  const file = await fs.open(installer, 'r')
  const hash = createHash('sha256')
  let size = 0
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile()) throw Error('Installer must be a regular file')
    for await (const bytes of file.createReadStream({ autoClose: false })) {
      hash.update(bytes)
      size += bytes.length
    }
    const after = await fs.stat(installer, { bigint: true })
    if (
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.size !== BigInt(size) ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs
    ) {
      throw Error('Installer changed during verification')
    }
  } finally {
    await file.close()
  }
  return { size, sha256: hash.digest('hex') }
}

async function writeManifest(value, out, protectedFiles) {
  const dest = path.resolve(out)
  const destStat = await fs.stat(dest, { bigint: true }).catch((error) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  for (const file of protectedFiles.filter(Boolean)) {
    const stat = await fs.stat(file, { bigint: true })
    if (path.resolve(file) === dest || (destStat && stat.dev === destStat.dev && stat.ino === destStat.ino)) {
      throw Error('The signed manifest needs a separate output path')
    }
  }
  const temp = path.join(path.dirname(dest), '.update-manifest-' + randomUUID() + '.tmp')
  try {
    await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await fs.rename(temp, dest)
  } finally {
    await fs.unlink(temp).catch(() => {})
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      manifest: { type: 'string' },
      installer: { type: 'string' },
      key: { type: 'string' },
      out: { type: 'string' },
      'public-key': { type: 'string' },
      version: { type: 'string' },
      platform: { type: 'string' },
      arch: { type: 'string' },
      verify: { type: 'boolean' },
      help: { type: 'boolean' }
    }
  })
  if (values.help) {
    console.log(usage)
    return
  }
  if (
    !values.manifest ||
    !values.installer ||
    (values.verify ? values.key || values.out : !values.key || !values.out)
  )
    throw Error(usage)
  const metadata = JSON.parse(await fs.readFile(values.manifest, 'utf8'))
  const publicKey = values['public-key'] ? await fs.readFile(values['public-key'], 'utf8') : undefined
  const target = {
    platform: values.platform ?? 'win32',
    arch: values.arch ?? 'x64',
    publicKey,
    currentVersion: '0.0.0'
  }
  if (values.version && values.version !== metadata.version) throw Error('Unexpected release version')
  let verified
  if (values.verify) {
    verified = verifyUpdateManifest(metadata, target)
    const binary = await installerIdentity(values.installer)
    if (binary.size !== verified.size || binary.sha256 !== verified.sha256)
      throw Error('Signed installer digest or length mismatch')
  } else {
    const key = createPrivateKey(await fs.readFile(values.key))
    if (key.asymmetricKeyType !== 'ed25519') throw Error('An Ed25519 publisher key is required')
    const binary = await installerIdentity(values.installer)
    const value = {
      schemaVersion: 1,
      appId: UPDATE_APP_ID,
      platform: target.platform,
      arch: target.arch,
      fallbackUrls: [],
      ...metadata,
      ...binary
    }
    value.signature = sign(null, updateSigningBytes(value), key).toString('base64')
    verified = verifyUpdateManifest(value, target)
    await writeManifest(verified, values.out, [values.installer, values.key, values['public-key']])
  }
  console.log(
    [
      values.verify ? 'Verified' : 'Signed',
      verified.version,
      verified.platform + '/' + verified.arch,
      '(' + verified.size + ' bytes)'
    ].join(' ')
  )
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
