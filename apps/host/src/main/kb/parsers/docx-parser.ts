import mammoth from 'mammoth'
import { validateZipArchive, validateZipBuffer } from './zip-guard.ts'

/** Validate ZIP safety and extract raw text from a .docx document. */
export async function parseDocxFile(filePath: string, preloadedBytes?: Buffer): Promise<string> {
  if (preloadedBytes) {
    await validateZipBuffer(preloadedBytes)
    const result = await mammoth.extractRawText({ buffer: preloadedBytes })
    return (result.value ?? '').trim()
  }
  await validateZipArchive(filePath)
  const result = await mammoth.extractRawText({ path: filePath })
  return (result.value ?? '').trim()
}
