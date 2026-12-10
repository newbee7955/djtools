import { existsSync, lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { WebContents } from 'electron'

const documents = new WeakMap<object, Set<string>>()
export function grantFile(contents: WebContents, file: string): string {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !existsSync(file)) throw Error('未选择文件')
  const canonical = realpathSync(file)
  let grants = documents.get(contents.mainFrame)
  if (!grants) {
    grants = new Set()
    documents.set(contents.mainFrame, grants)
  }
  grants.add(canonical)
  return canonical
}
export function requireFile(contents: WebContents, file: string): string {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw Error('文件未获授权')
  const real = realpathSync(file)
  if (!documents.get(contents.mainFrame)?.has(real)) throw Error('文件未获授权')
  return real
}
export function mediaDestination(source: string, target: string): string {
  const extensions = new Set([
    '.mp4',
    '.mkv',
    '.mov',
    '.avi',
    '.webm',
    '.mp3',
    '.wav',
    '.flac',
    '.aac',
    '.m4a',
    '.ogg',
    '.gif',
    '.flv',
    '.wmv',
    '.ts',
    '.m4v',
  ])
  if (
    typeof target !== 'string' ||
    !path.isAbsolute(target) ||
    path.dirname(target) !== path.dirname(source) ||
    path.resolve(source) === path.resolve(target) ||
    !extensions.has(path.extname(target).toLowerCase()) ||
    existsSync(target)
  )
    throw Error('无效的转换输出位置')
  if (lstatSync(source).isDirectory()) throw Error('请选择文件')
  return target
}

const FRAME_ARTIFACT_EXTENSIONS = new Set(['.jpg', '.json', '.srt'])

/**
 * 帧/转写产物输出目录校验。
 * 与 mediaDestination（同目录 + 媒体扩展名）不同，帧类产物允许写入插件工作区，
 * 但必须落在 allowedRoots（插件工作区根）或源文件所在目录之内。
 */
export function framesDestination(source: string, outDir: string, allowedRoots: string[]): string {
  if (typeof outDir !== 'string' || !path.isAbsolute(outDir)) throw Error('无效的输出目录')
  if (!existsSync(outDir) || !lstatSync(outDir).isDirectory()) throw Error('输出目录不存在')
  const realOut = realpathSync(outDir)
  const roots = allowedRoots
    .filter((root) => typeof root === 'string' && root && existsSync(root))
    .map((root) => realpathSync(root))
  const sourceDir = realpathSync(path.dirname(source))
  const insideRoot = roots.some((root) => {
    const rel = path.relative(root, realOut)
    return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))
  })
  if (!insideRoot && realOut !== sourceDir) throw Error('输出目录不在插件工作区内')
  return realOut
}

/** 校验帧产物文件名的扩展名是否在允许集合内 */
export function isFrameArtifact(file: string): boolean {
  return FRAME_ARTIFACT_EXTENSIONS.has(path.extname(file).toLowerCase())
}
