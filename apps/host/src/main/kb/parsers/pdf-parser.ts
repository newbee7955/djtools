import { readFile } from 'node:fs/promises'

const MAX_PDF_PAGES = 500

/** Extract per-page text from an unencrypted PDF using pdfjs-dist; rejects password-protected PDFs. */
export async function parsePdfFile(filePath: string, preloadedBytes?: Buffer): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const raw = preloadedBytes ?? (await readFile(filePath))
  const data = new Uint8Array(raw)

  const task = pdfjs.getDocument({
    data,
    useSystemFonts: true,
    verbosity: pdfjs.VerbosityLevel?.ERRORS ?? 0
  })

  try {
    let doc: Awaited<typeof task.promise>
    try {
      doc = await task.promise
    } catch (err: unknown) {
      const e = err as { name?: string; message?: string } | null
      if (e?.name === 'PasswordException' || /password/i.test(String(e?.message ?? ''))) {
        throw new Error('暂不支持加密 PDF 文件')
      }
      throw new Error(`PDF 解析失败：${e?.message || '文件损坏'}`)
    }

    const pages: string[] = []
    const pageLimit = Math.min(doc.numPages, MAX_PDF_PAGES)
    for (let i = 1; i <= pageLimit; i += 1) {
      const page = await doc.getPage(i)
      try {
        const content = await page.getTextContent()
        const pageText = (content.items as Array<{ str?: unknown }>)
          .map((item) => (typeof item?.str === 'string' ? item.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
        if (pageText) pages.push(`## 第 ${i} 页\n${pageText}`)
      } finally {
        page.cleanup()
      }
    }
    if (doc.numPages > MAX_PDF_PAGES) {
      pages.push(`> 注：PDF 共 ${doc.numPages} 页，仅解析前 ${MAX_PDF_PAGES} 页。`)
    }
    return pages.join('\n\n')
  } finally {
    await task.destroy().catch(() => {})
  }
}
