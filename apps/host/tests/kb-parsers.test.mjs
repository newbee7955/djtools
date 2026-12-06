import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, mkdirSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import * as XLSX from 'xlsx'
import { MAX_PARSE_FILE_BYTES } from '../src/shared/kb.ts'
import { validateZipArchive } from '../src/main/kb/parsers/zip-guard.ts'
import { parseTextFile } from '../src/main/kb/parsers/text-parser.ts'
import { parsePdfFile } from '../src/main/kb/parsers/pdf-parser.ts'
import { parseDocxFile } from '../src/main/kb/parsers/docx-parser.ts'
import { parseXlsxFile } from '../src/main/kb/parsers/xlsx-parser.ts'
import { parsePptxFile } from '../src/main/kb/parsers/pptx-parser.ts'
import { parseFileForKb, withTimeout } from '../src/main/kb/parsers/index.ts'

// Minimal valid ZIP builder (store or deflate) for deterministic OOXML & zip-bomb tests
function buildZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const { name, data, compress, spoofUncompressedSize } of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
    const body = compress ? deflateRawSync(raw) : raw
    const method = compress ? 8 : 0
    const declaredSize = spoofUncompressedSize ?? raw.length

    let crc = 0xffffffff
    for (let i = 0; i < raw.length; i++) {
      crc ^= raw[i]
      for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
    crc = (crc ^ 0xffffffff) >>> 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(declaredSize, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(declaredSize, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)

    offset += local.length + nameBuf.length + body.length
  }
  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, centralBuf, eocd])
}

function buildMinimalDocx(paragraphs) {
  const bodyXml = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('')
  return buildZip([
    {
      name: '[Content_Types].xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>'
    },
    {
      name: '_rels/.rels',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>'
    },
    {
      name: 'word/document.xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`
    }
  ])
}

function buildMinimalPdf(text, { encrypted = false } = {}) {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
  ]
  if (encrypted) {
    const hash64 = 'aa'.repeat(32)
    objs.push(`6 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <${hash64}> /U <${hash64}> /P -4 >>\nendobj\n`)
  }
  const chunks = ['%PDF-1.4\n']
  const offsets = [0]
  let pos = Buffer.byteLength(chunks[0], 'ascii')
  for (const obj of objs) {
    offsets.push(pos)
    chunks.push(obj)
    pos += Buffer.byteLength(obj, 'ascii')
  }
  const xrefPos = pos
  chunks.push(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`)
  for (let i = 1; i < offsets.length; i++) {
    chunks.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`)
  }
  const encryptRef = encrypted
    ? ' /Encrypt 6 0 R /ID [<0123456789abcdef0123456789abcdef> <0123456789abcdef0123456789abcdef>]'
    : ''
  chunks.push(`trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${encryptRef} >>\nstartxref\n${xrefPos}\n%%EOF\n`)
  return Buffer.from(chunks.join(''), 'ascii')
}

test('zip-guard accepts valid archives and rejects zip bombs (ratio, entries, uncompressed size, corrupt)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-zip-'))
  try {
    const okPath = join(dir, 'ok.zip')
    writeFileSync(okPath, buildZip([{ name: 'a.txt', data: 'hello world', compress: true }]))
    const okStats = await validateZipArchive(okPath)
    assert.equal(okStats.entryCount, 1)
    assert.equal(okStats.totalUncompressedBytes, 11)

    const bombPath = join(dir, 'bomb.pptx')
    // 2MB of zeros compresses to ~2KB (~1000x ratio)
    writeFileSync(bombPath, buildZip([{ name: 'ppt/slides/slide1.xml', data: Buffer.alloc(2 * 1024 * 1024, 0), compress: true }]))
    await assert.rejects(
      validateZipArchive(bombPath, { maxEntries: 100, maxUncompressedBytes: 512 * 1024, maxRatio: 50 }),
      /压缩包|解压/
    )

    // Ratio-only bomb: 2MB compressed to ~2KB, with uncompressed limit raised above 2MB
    await assert.rejects(
      validateZipArchive(bombPath, { maxEntries: 100, maxUncompressedBytes: 10 * 1024 * 1024, maxRatio: 50 }),
      /压缩比异常/
    )

    // Entry count limit
    const manyPath = join(dir, 'many.zip')
    writeFileSync(
      manyPath,
      buildZip([
        { name: '1.txt', data: 'a' },
        { name: '2.txt', data: 'b' },
        { name: '3.txt', data: 'c' },
        { name: '4.txt', data: 'd' }
      ])
    )
    await assert.rejects(validateZipArchive(manyPath, { maxEntries: 3 }), /条目数超过安全上限/)

    // Uncompressed size limit without high compression ratio
    const largePath = join(dir, 'large.zip')
    writeFileSync(largePath, buildZip([{ name: 'big.bin', data: Buffer.alloc(600 * 1024, 1), compress: false }]))
    await assert.rejects(
      validateZipArchive(largePath, { maxUncompressedBytes: 512 * 1024 }),
      /解压后总大小超过安全上限/
    )

    // Spoofed Central Directory uncompressedSize header (claims 10 bytes, actually inflates > 512KB)
    const spoofPath = join(dir, 'spoof.zip')
    writeFileSync(
      spoofPath,
      buildZip([
        {
          name: 'payload.txt',
          data: Buffer.alloc(600 * 1024, 65),
          compress: true,
          spoofUncompressedSize: 10
        }
      ])
    )
    await assert.rejects(
      validateZipArchive(spoofPath, { maxUncompressedBytes: 512 * 1024, maxRatio: 10000 }),
      /解压后总大小超过安全上限/
    )

    // Corrupt archive
    const badPath = join(dir, 'bad.zip')
    writeFileSync(badPath, Buffer.from('not a zip'))
    await assert.rejects(validateZipArchive(badPath), /压缩包/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseFileForKb handles txt/md with UTF-8 BOM stripping and metadata hash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-txt-'))
  try {
    const mdPath = join(dir, 'readme.md')
    const raw = Buffer.from('\uFEFF# 标题\n正文内容', 'utf8')
    writeFileSync(mdPath, raw)
    const mdRes = await parseFileForKb(mdPath)
    assert.equal(mdRes.kind, 'text')
    assert.equal(mdRes.fileName, 'readme.md')
    assert.equal(mdRes.size, raw.length)
    assert.equal(mdRes.sha256, createHash('sha256').update(raw).digest('hex'))
    assert.equal(mdRes.text, '# 标题\n正文内容')

    const txtPath = join(dir, 'notes.txt')
    writeFileSync(txtPath, '第一行\n第二行', 'utf8')
    const txtRes = await parseFileForKb(txtPath)
    assert.equal(txtRes.kind, 'text')
    assert.equal(txtRes.text, '第一行\n第二行')
    assert.equal(await parseTextFile(txtPath), '第一行\n第二行')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseFileForKb handles pptx slides + speaker notes in numeric page order and rejects pptx zip-bomb', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-pptx-'))
  try {
    const pptxPath = join(dir, 'deck.pptx')
    writeFileSync(
      pptxPath,
      buildZip([
        { name: 'ppt/slides/slide10.xml', data: '<p:sld><a:t>第十页</a:t></p:sld>' },
        { name: 'ppt/slides/slide1.xml', data: '<p:sld><a:t>第一页 &amp; 标题</a:t><a:t>要点A</a:t></p:sld>' },
        { name: 'ppt/notesSlides/notesSlide1.xml', data: '<p:notes><a:t>演讲备注一</a:t></p:notes>' },
        { name: 'ppt/slides/slide2.xml', data: '<p:sld><a:t>第二页内容</a:t></p:sld>' }
      ])
    )
    const pptxRes = await parseFileForKb(pptxPath)
    assert.equal(pptxRes.kind, 'text')
    assert.match(pptxRes.text, /## 第 1 页/)
    assert.match(pptxRes.text, /第一页 & 标题/)
    assert.match(pptxRes.text, /演讲备注一/)
    assert.match(pptxRes.text, /## 第 2 页/)
    assert.ok(pptxRes.text.indexOf('## 第 2 页') < pptxRes.text.indexOf('## 第 10 页'))
    assert.match(await parsePptxFile(pptxPath), /演讲备注一/)

    const bombPptx = join(dir, 'bomb.pptx')
    writeFileSync(
      bombPptx,
      buildZip([{ name: 'ppt/slides/slide1.xml', data: Buffer.alloc(2 * 1024 * 1024, 0), compress: true }])
    )
    await assert.rejects(parseFileForKb(bombPptx), /压缩包|解压/)

    // Tables, text boxes, and self-closing <a:tab/> must not leak raw XML tags
    const tablePptx = join(dir, 'table.pptx')
    writeFileSync(
      tablePptx,
      buildZip([
        {
          name: 'ppt/slides/slide1.xml',
          data: '<p:sld><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>单元格内容</a:t></a:r><a:r><a:tab/></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></p:sld>'
        }
      ])
    )
    const tableRes = await parseFileForKb(tablePptx)
    assert.equal(tableRes.kind, 'text')
    assert.match(tableRes.text, /单元格内容/)
    assert.doesNotMatch(tableRes.text, /<a:/)

    const entityPptx = join(dir, 'entity.pptx')
    writeFileSync(
      entityPptx,
      buildZip([{ name: 'ppt/slides/slide1.xml', data: '<p:sld><a:t>安全&#65;&#x42;&#99999999;</a:t></p:sld>' }])
    )
    const entityRes = await parseFileForKb(entityPptx)
    assert.match(entityRes.text, /安全AB&#99999999;/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseFileForKb converts xlsx workbooks into Markdown tables and escapes pipe/newlines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-xlsx-'))
  try {
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.aoa_to_sheet([
      [0, '说明'],
      ['张三', 'A|B\n换行'],
      ['李四', '正常']
    ])
    XLSX.utils.book_append_sheet(wb, ws, '人员表')
    const bigRows = [['序号', '值'], ...Array.from({ length: 204 }, (_, i) => [i + 1, `v${i + 1}`])]
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(bigRows), '大数据表')
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([]), '空表')
    const xlsxPath = join(dir, 'roster.xlsx')
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
    writeFileSync(xlsxPath, buf)

    const res = await parseFileForKb(xlsxPath)
    assert.equal(res.kind, 'text')
    assert.match(res.text, /## 工作表：人员表/)
    assert.match(res.text, /\| 0 \| 说明 \|/)
    assert.match(res.text, /\| --- \| --- \|/)
    assert.match(res.text, /\| 张三 \| A\\\|B 换行 \|/)
    assert.match(res.text, /\| 李四 \| 正常 \|/)
    assert.match(res.text, /共 205 行，仅展示前 200 行/)
    assert.equal(res.text.includes('空表'), false)
    assert.match(await parseXlsxFile(xlsxPath), /## 工作表：人员表/)

    const bombXlsx = join(dir, 'bomb.xlsx')
    writeFileSync(
      bombXlsx,
      buildZip([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(2 * 1024 * 1024, 0), compress: true }])
    )
    await assert.rejects(parseFileForKb(bombXlsx), /压缩包|解压/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseFileForKb extracts text from docx via mammoth after zip-guard check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-docx-'))
  try {
    const docxPath = join(dir, 'doc.docx')
    writeFileSync(docxPath, buildMinimalDocx(['第一段 Word 正文', '第二段内容']))

    const res = await parseFileForKb(docxPath)
    assert.equal(res.kind, 'text')
    assert.match(res.text, /第一段 Word 正文/)
    assert.match(res.text, /第二段内容/)
    assert.match(await parseDocxFile(docxPath), /第一段 Word 正文/)

    const bombDocx = join(dir, 'bomb.docx')
    writeFileSync(
      bombDocx,
      buildZip([{ name: 'word/document.xml', data: Buffer.alloc(2 * 1024 * 1024, 0), compress: true }])
    )
    await assert.rejects(parseFileForKb(bombDocx), /压缩包|解压/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseFileForKb extracts text from valid PDF and rejects encrypted PDFs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-pdf-'))
  try {
    const pdfPath = join(dir, 'sample.pdf')
    writeFileSync(pdfPath, buildMinimalPdf('Hello KB PDF'))
    const pdfRes = await parseFileForKb(pdfPath)
    assert.equal(pdfRes.kind, 'text')
    assert.equal(pdfRes.rawBytes.byteLength, pdfRes.size)
    assert.match(pdfRes.text, /## 第 1 页/)
    assert.match(pdfRes.text, /Hello KB PDF/)
    assert.match(await parsePdfFile(pdfPath), /Hello KB PDF/)

    const encPath = join(dir, 'secret.pdf')
    writeFileSync(encPath, buildMinimalPdf('Secret', { encrypted: true }))
    await assert.rejects(parseFileForKb(encPath), /暂不支持加密 PDF 文件/)

    const corruptPdf = join(dir, 'broken.pdf')
    writeFileSync(corruptPdf, Buffer.from('%PDF-1.4\nnot valid pdf objects'))
    await assert.rejects(parseFileForKb(corruptPdf), /PDF 解析失败/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseFileForKb passes images through without OCR and rejects invalid image bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-img-'))
  try {
    const pngPath = join(dir, 'snap.png')
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
    writeFileSync(pngPath, pngBytes)
    const imgRes = await parseFileForKb(pngPath)
    assert.equal(imgRes.kind, 'image')
    assert.equal(imgRes.mimeType, 'image/png')
    assert.equal(imgRes.fileName, 'snap.png')
    assert.equal(imgRes.size, pngBytes.length)
    assert.equal(imgRes.sha256, createHash('sha256').update(pngBytes).digest('hex'))
    assert.ok(Buffer.isBuffer(imgRes.bytes))

    const jpgPath = join(dir, 'photo.jpg')
    writeFileSync(jpgPath, Buffer.from('ffd8ffe000104a46494600010101', 'hex'))
    const jpgRes = await parseFileForKb(jpgPath)
    assert.equal(jpgRes.kind, 'image')
    assert.equal(jpgRes.mimeType, 'image/jpeg')

    const fakePngPath = join(dir, 'fake.png')
    writeFileSync(fakePngPath, Buffer.from('not really a png file'))
    await assert.rejects(parseFileForKb(fakePngPath), /图片文件格式无效或已损坏/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseFileForKb rejects symlinks, directories, oversized files, unsupported extensions, and timeouts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-guard-'))
  try {
    const targetPath = join(dir, 'target.txt')
    writeFileSync(targetPath, 'hello')
    const linkPath = join(dir, 'link.txt')
    symlinkSync(targetPath, linkPath)
    await assert.rejects(parseFileForKb(linkPath), /符号链接/)

    const subDir = join(dir, 'folder')
    mkdirSync(subDir)
    await assert.rejects(parseFileForKb(subDir), /仅支持收录普通文件/)

    const bigPath = join(dir, 'too-big.txt')
    writeFileSync(bigPath, Buffer.alloc(0))
    truncateSync(bigPath, MAX_PARSE_FILE_BYTES + 1)
    await assert.rejects(parseFileForKb(bigPath), /100MB/)

    const binPath = join(dir, 'archive.exe')
    writeFileSync(binPath, Buffer.from('MZ'))
    await assert.rejects(parseFileForKb(binPath), /不支持的文件格式/)

    const noExtPath = join(dir, 'README')
    writeFileSync(noExtPath, 'plain')
    await assert.rejects(parseFileForKb(noExtPath), /无扩展名/)

    await assert.rejects(withTimeout(new Promise(() => {}), 20), /超时/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
