import { readFile } from 'node:fs/promises'

/** Read a plain-text/code file as UTF-8 and strip any leading BOM. */
export async function parseTextFile(filePath: string, preloadedBytes?: Buffer): Promise<string> {
  const buf = preloadedBytes ?? (await readFile(filePath))
  return buf.toString('utf8').replace(/^\uFEFF/, '')
}
