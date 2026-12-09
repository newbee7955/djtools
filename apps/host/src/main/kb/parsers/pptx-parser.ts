import yauzl, { type Entry, type ZipFile } from 'yauzl'
import { validateZipArchive, validateZipBuffer } from './zip-guard.ts'

const MAX_XML_ENTRY_BYTES = 10 * 1024 * 1024
const MAX_PPTX_SLIDES = 500

function decodeXmlCodePoint(raw: string, radix: number, fallback: string): string {
  const code = Number.parseInt(raw, radix)
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => decodeXmlCodePoint(hex, 16, m))
    .replace(/&#(\d+);/g, (m, dec) => decodeXmlCodePoint(dec, 10, m))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function extractXmlTextRuns(xml: string): string {
  const runs: string[] = []
  const re = /<a:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:t>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    const text = decodeXmlEntities(match[1]).trim()
    if (text) runs.push(text)
  }
  return runs.join('\n')
}

function openPptxZip(filePath: string, preloadedBytes?: Buffer): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    const cb = (err: Error | null, zipfile?: ZipFile) => {
      if (err || !zipfile) {
        reject(new Error('PPTX 文件损坏或无法打开'))
        return
      }
      resolve(zipfile)
    }
    if (preloadedBytes) {
      yauzl.fromBuffer(preloadedBytes, { lazyEntries: true, validateEntrySizes: true }, cb)
    } else {
      yauzl.open(filePath, { lazyEntries: true, validateEntrySizes: true }, cb)
    }
  })
}

/** Validate ZIP safety and extract ordered slide text and speaker notes from a .pptx archive. */
export async function parsePptxFile(filePath: string, preloadedBytes?: Buffer): Promise<string> {
  if (preloadedBytes) {
    await validateZipBuffer(preloadedBytes)
  } else {
    await validateZipArchive(filePath)
  }

  const slides = new Map<number, string>()
  const notes = new Map<number, string>()
  const zipfile = await openPptxZip(filePath, preloadedBytes)

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      zipfile.close()
      reject(err)
    }

    zipfile.on('entry', (entry: Entry) => {
      if (settled) return
      const slideMatch = entry.fileName.match(/^ppt\/slides\/slide(\d+)\.xml$/i)
      const noteMatch = entry.fileName.match(/^ppt\/notesSlides\/notesSlide(\d+)\.xml$/i)
      if (!slideMatch && !noteMatch) {
        zipfile.readEntry()
        return
      }
      const pageNo = Number(slideMatch?.[1] ?? noteMatch?.[1] ?? 0)
      if (pageNo > MAX_PPTX_SLIDES) {
        zipfile.readEntry()
        return
      }
      zipfile.openReadStream(entry, (streamErr, stream) => {
        if (streamErr || !stream) {
          fail(new Error('读取 PPTX 幻灯片失败'))
          return
        }
        const chunks: Buffer[] = []
        let bytes = 0
        stream.on('data', (c: Buffer) => {
          bytes += c.length
          if (bytes > MAX_XML_ENTRY_BYTES) {
            stream.destroy()
            fail(new Error('PPTX 单页 XML 超过安全上限'))
            return
          }
          chunks.push(c)
        })
        stream.on('error', (e) => fail(e instanceof Error ? e : new Error(String(e))))
        stream.on('end', () => {
          const text = extractXmlTextRuns(Buffer.concat(chunks).toString('utf8'))
          if (slideMatch) slides.set(Number(slideMatch[1]), text)
          if (noteMatch) notes.set(Number(noteMatch[1]), text)
          zipfile.readEntry()
        })
      })
    })
    zipfile.on('end', () => {
      if (settled) return
      settled = true
      resolve()
    })
    zipfile.on('error', (e) => fail(e instanceof Error ? e : new Error(String(e))))
    zipfile.readEntry()
  })

  const pageNumbers = [...new Set([...slides.keys(), ...notes.keys()])].sort((a, b) => a - b)
  const sections: string[] = []
  for (const num of pageNumbers) {
    const body = slides.get(num) || ''
    const note = notes.get(num) || ''
    if (!body && !note) continue
    sections.push(`## 第 ${num} 页\n${body}${note ? `\n\n> 备注：${note}` : ''}`)
  }
  return sections.join('\n\n')
}
