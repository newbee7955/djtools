import { readFile } from 'node:fs/promises'
import path from 'node:path'
import * as XLSX from 'xlsx'
import { validateZipArchive, validateZipBuffer } from './zip-guard.ts'

const MAX_ROWS_PER_SHEET = 200

function isZipHeader(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b
}

function escapeCell(value: unknown): string {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim()
}

/** Validate ZIP safety and convert Excel sheets into Markdown tables (capped at 200 rows per sheet). */
export async function parseXlsxFile(filePath: string, preloadedBytes?: Buffer): Promise<string> {
  const isLegacyXls = path.extname(filePath).toLowerCase() === '.xls'
  const buf = preloadedBytes ?? (await readFile(filePath))
  if (!isLegacyXls || isZipHeader(buf)) {
    if (preloadedBytes) {
      await validateZipBuffer(preloadedBytes)
    } else {
      await validateZipArchive(filePath)
    }
  }
  const wb = XLSX.read(buf, { type: 'buffer', sheetRows: MAX_ROWS_PER_SHEET + 1 })
  const sections: string[] = []

  for (const name of wb.SheetNames) {
    const sheet = wb.Sheets[name]
    if (!sheet) continue
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' })
    if (rows.length === 0) continue
    let totalRows = rows.length
    const fullRef = (sheet as { '!fullref'?: string })['!fullref'] ?? sheet['!ref']
    if (fullRef) {
      try {
        totalRows = XLSX.utils.decode_range(fullRef).e.r + 1
      } catch {
        // Fall back to materialized row count.
      }
    }
    const truncated = totalRows > MAX_ROWS_PER_SHEET
    const slice = rows.slice(0, MAX_ROWS_PER_SHEET)
    const colCount = Math.max(...slice.map((r) => r.length), 1)
    const header = Array.from({ length: colCount }, (_, i) => escapeCell(slice[0]?.[i]) || `列${i + 1}`)
    const sep = header.map(() => '---')
    const body = slice
      .slice(1)
      .map((r) => `| ${Array.from({ length: colCount }, (_, i) => escapeCell(r[i])).join(' | ')} |`)
    const table = [`| ${header.join(' | ')} |`, `| ${sep.join(' | ')} |`, ...body].join('\n')
    sections.push(
      `## 工作表：${name}\n${table}${truncated ? `\n\n> 注：共 ${totalRows} 行，仅展示前 ${MAX_ROWS_PER_SHEET} 行。` : ''}`
    )
  }

  return sections.join('\n\n')
}
