import { open } from 'node:fs/promises'
import { createHash, createHmac } from 'node:crypto'
import type { ObjectStorageProfile, StorageOwner } from './object-profile-vault.ts'
import { boundedBody } from '../network/plugin-request.ts'

export interface ObjectOperation {
  op: string
  bucket?: string
  key?: string
  fromKey?: string
  prefix?: string
  delimiter?: string
  continuation?: string
  maxKeys?: number
  keys?: string[]
  contentType?: string
  bytes?: Uint8Array | string
  expires?: number
}
function encode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
function keyPath(s: unknown): string {
  if (
    typeof s !== 'string' ||
    !s ||
    Buffer.byteLength(s) > 1024 ||
    /[\u0000-\u001f\\]/.test(s) ||
    s.split('/').some((part) => part === '.' || part === '..')
  )
    throw Error('对象键无效')
  return s.split('/').map(encode).join('/')
}
function hash(s: string | Uint8Array) {
  return createHash('sha256').update(s).digest('hex')
}
function hmac(key: string | Buffer, s: string) {
  return createHmac('sha256', key).update(s).digest()
}
function sign(
  p: ObjectStorageProfile,
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: Uint8Array | string | undefined,
  presign: number | undefined,
  unsignedPayload = false,
) {
  const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, ''),
    day = date.slice(0, 8),
    region = p.region
  const scope = `${day}/${region}/s3/aws4_request`
  const payload = presign || unsignedPayload ? 'UNSIGNED-PAYLOAD' : hash(body ?? '')
  headers.host = url.host
  if (!presign) {
    headers['x-amz-date'] = date
    headers['x-amz-content-sha256'] = payload
  }
  const names = Object.keys(headers).sort(),
    signed = names.join(';')
  if (presign) {
    for (const [k, v] of Object.entries({
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': p.accessKeyId + '/' + scope,
      'X-Amz-Date': date,
      'X-Amz-Expires': String(presign),
      'X-Amz-SignedHeaders': signed,
    }))
      url.searchParams.set(k, v)
  }
  const query = Array.from(url.searchParams, ([k, v]) => encode(k) + '=' + encode(v))
    .sort()
    .join('&')
  const canonical = [
    method,
    url.pathname || '/',
    query,
    names.map((k) => k + ':' + headers[k].trim().replace(/\s+/g, ' ') + '\n').join(''),
    signed,
    payload,
  ].join('\n')
  const signing = hmac(hmac(hmac(hmac('AWS4' + p.secretAccessKey, day), region), 's3'), 'aws4_request')
  const signature = hmac(signing, ['AWS4-HMAC-SHA256', date, scope, hash(canonical)].join('\n')).toString(
    'hex',
  )
  url.search = query
  if (presign) {
    url.search = query + '&X-Amz-Signature=' + signature
  } else {
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${p.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`
  }
  delete headers.host
}
function escapeXml(s: string) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}
export function objectUrl(p: ObjectStorageProfile, bucket?: string, key?: string): URL {
  const url = new URL(
    p.endpoint.includes('://') ? p.endpoint : (p.useSSL === false ? 'http://' : 'https://') + p.endpoint,
  )
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw Error('存储端点无效')
  if (bucket !== undefined) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,253}$/.test(bucket) || bucket.includes('..')) throw Error('存储桶无效')
    if (p.pathStyle) url.pathname = '/' + encode(bucket)
    else if (!url.hostname.toLowerCase().startsWith(bucket.toLowerCase() + '.'))
      url.hostname = bucket + '.' + url.hostname
  }
  if (key !== undefined) url.pathname = url.pathname.replace(/\/$/, '') + '/' + keyPath(key)
  return url
}
export async function performObjectOperation(
  owner: StorageOwner,
  p: ObjectStorageProfile,
  action: ObjectOperation,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<{ text: string; url?: string; bytes?: Uint8Array; contentType?: string }> {
  if (
    !action ||
    ![
      'listBuckets',
      'listObjects',
      'putObject',
      'deleteObject',
      'deleteObjects',
      'copyObject',
      'presign',
      'readText',
      'readImage',
    ].includes(action.op)
  )
    throw Error('未知对象操作')
  const op = action.op
  if (owner === 'time-album' && !['listBuckets', 'listObjects', 'readImage'].includes(op))
    throw Error('相册仅能读取对象')
  if (op !== 'listBuckets' && !action.bucket) throw Error('缺少桶名')
  const needsKey = ['putObject', 'deleteObject', 'copyObject', 'presign', 'readText', 'readImage'].includes(
    op,
  )
  if (needsKey) keyPath(action.key)
  const url = objectUrl(
    p,
    op === 'listBuckets' ? undefined : action.bucket,
    needsKey ? action.key : undefined,
  )
  const headers: Record<string, string> = {}
  let method = 'GET',
    body: Uint8Array | string | undefined
  if (op === 'listObjects') {
    url.searchParams.set('list-type', '2')
    if (action.prefix) {
      if (typeof action.prefix !== 'string' || Buffer.byteLength(action.prefix) > 1024)
        throw Error('目录前缀无效')
      url.searchParams.set('prefix', action.prefix)
    }
    if (action.delimiter === '/') url.searchParams.set('delimiter', '/')
    if (action.continuation) {
      if (typeof action.continuation !== 'string' || action.continuation.length > 8192)
        throw Error('分页标识无效')
      url.searchParams.set('continuation-token', action.continuation)
    }
    url.searchParams.set('max-keys', String(Math.max(1, Math.min(1000, action.maxKeys ?? 1000))))
  } else if (op === 'putObject') {
    method = 'PUT'
    body = action.bytes ?? ''
    if (
      (typeof body !== 'string' && !(body instanceof Uint8Array)) ||
      (typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength) > 128 * 1024 * 1024
    )
      throw Error('上传大小无效')
    headers['content-type'] = action.contentType ?? 'application/octet-stream'
    if (headers['content-type'].length > 180 || /[\r\n]/.test(headers['content-type']))
      throw Error('文件类型无效')
  } else if (op === 'deleteObject') {
    method = 'DELETE'
  } else if (op === 'deleteObjects') {
    if (!Array.isArray(action.keys) || !action.keys.length || action.keys.length > 1000)
      throw Error('批量大小无效')
    for (const key of action.keys) keyPath(key)
    method = 'POST'
    url.searchParams.set('delete', '')
    body =
      '<Delete>' +
      action.keys.map((k) => '<Object><Key>' + escapeXml(k) + '</Key></Object>').join('') +
      '</Delete>'
    headers['content-type'] = 'application/xml'
    headers['content-md5'] = createHash('md5').update(body).digest('base64')
  } else if (op === 'copyObject') {
    method = 'PUT'
    headers['x-amz-copy-source'] = '/' + encode(action.bucket!) + '/' + keyPath(action.fromKey)
  } else if (op === 'readText') {
    headers.range = 'bytes=0-499999'
  }
  const expiry = op === 'presign' ? (action.expires ?? 3600) : undefined
  if (
    expiry !== undefined &&
    (!Number.isInteger(expiry) || expiry < 1 || expiry > (owner === 'time-album' ? 86400 : 604800))
  )
    throw Error('链接有效期无效')
  sign(p, url, method, headers, body, expiry)
  if (expiry) return { text: '', url: url.href }
  const response = await fetcher(url.href, {
    method,
    headers,
    body: body as RequestInit['body'],
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(op === 'putObject' ? 600000 : 60000),
  })
  if (!response.ok && !(op === 'deleteObject' && response.status === 404)) {
    await response.body?.cancel()
    throw Error('对象存储请求失败 (HTTP ' + response.status + ')')
  }
  const bytes = await boundedBody(
    response,
    op === 'readImage' ? 64 * 1024 * 1024 : op === 'readText' ? 512 * 1024 : 8 * 1024 * 1024,
  )
  if (op === 'readImage') {
    const type = (response.headers.get('content-type') ?? '').split(';')[0]
    return {
      text: '',
      bytes,
      contentType: /^image\/(png|jpeg|webp|gif|bmp|avif)$/i.test(type) ? type : 'application/octet-stream',
    }
  }
  const text = Buffer.from(bytes).toString('utf8')
  if ((op === 'copyObject' || op === 'deleteObjects') && /<Error(?:>| )/.test(text))
    throw Error('对象存储操作未完成')
  return { text }
}

export async function uploadSelectedFile(
  profile: ObjectStorageProfile,
  op: ObjectOperation,
  file: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  if (op.op !== 'putObject' || !op.bucket || !op.key) throw Error('上传目标无效')
  const url = objectUrl(profile, op.bucket, op.key)
  const type = op.contentType || 'application/octet-stream'
  if (type.length > 180 || /[\r\n]/.test(type)) throw Error('文件类型无效')
  const input = await open(file, 'r')
  try {
    const info = await input.stat()
    if (!info.isFile()) throw Error('请选择一个文件')
    const headers: Record<string, string> = { 'content-type': type, 'content-length': String(info.size) }
    sign(profile, url, 'PUT', headers, undefined, undefined, true)
    const body = input.createReadStream({ autoClose: false })
    try {
      const init = {
        method: 'PUT',
        headers,
        body,
        redirect: 'error',
        credentials: 'omit',
        duplex: 'half',
        signal: AbortSignal.timeout(60 * 60 * 1000),
      }
      const response = await fetcher(url.href, init as unknown as RequestInit)
      await response.body?.cancel()
      if (!response.ok) throw Error('对象上传失败 (HTTP ' + response.status + ')')
      return { text: '' }
    } finally {
      body.destroy()
    }
  } finally {
    await input.close()
  }
}
