import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, opendir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import * as XLSX from 'xlsx'
import { parseDocxFile } from '../../kb/parsers/docx-parser.ts'
import { parsePdfFile } from '../../kb/parsers/pdf-parser.ts'
import { parseXlsxFile } from '../../kb/parsers/xlsx-parser.ts'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'
import { assertPathInsideAuthorizedDirs } from '../safety/authorized-dirs.ts'
import { decodeOutputBytes } from '../safety/shell-executor.ts'
import type { OrganizePlanItem, UndoBatchRecord } from '../../../shared/assistant.ts'

const MAX_LIST_FILES = 2000
const MAX_READ_BYTES = 50 * 1024 * 1024
const SAFE_FOLDER_RE = /^[a-zA-Z0-9\u4e00-\u9fff _().\-]{1,64}$/

export interface OfficePathPolicy {
  authorizedDirs: readonly string[]
  protectedPaths?: ProtectedPathOptions
}

export interface OfficeFileEntry {
  name: string
  path: string
  relativePath: string
  ext: string
  size: number
  mtimeMs: number
}

function formatUniqueTimestamp(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

async function ensureNonOverwritingOutputPath(
  rawPath: string,
  requiredExt: '.xlsx' | '.md',
  policy: OfficePathPolicy,
  forbiddenInputs: readonly string[] = []
): Promise<string> {
  const checked = await assertPathInsideAuthorizedDirs(rawPath, policy.authorizedDirs, policy.protectedPaths)
  let target = checked.normalized
  if (path.win32.extname(target).toLowerCase() !== requiredExt) {
    target = `${target}${requiredExt}`
  }
  const inputSet = new Set(forbiddenInputs.map((p) => path.win32.resolve(p).toLowerCase()))
  const exists = async (p: string) => {
    try {
      await lstat(p)
      return true
    } catch {
      return false
    }
  }
  if (inputSet.has(target.toLowerCase()) || (await exists(target))) {
    const dir = path.win32.dirname(target)
    const stem = path.win32.basename(target, requiredExt)
    target = path.win32.join(dir, `${stem}-${formatUniqueTimestamp()}-${randomUUID().slice(0, 4)}${requiredExt}`)
  }
  await mkdir(path.win32.dirname(target), { recursive: true })
  return target
}

async function writeBufferAtomic(filePath: string, buf: Buffer): Promise<void> {
  await mkdir(path.win32.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomUUID()}.tmp`
  await writeFile(tmp, buf)
  try {
    await rename(tmp, filePath)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

export async function officeListFiles(
  input: {
    dirPath: string
    extensions?: string[]
    maxDepth?: number
    limit?: number
  },
  policy: OfficePathPolicy
): Promise<{ rootDir: string; files: OfficeFileEntry[]; truncated: boolean }> {
  const checked = await assertPathInsideAuthorizedDirs(input.dirPath, policy.authorizedDirs, policy.protectedPaths)
  const root = checked.canonical
  const maxDepth = Math.min(8, Math.max(0, input.maxDepth ?? 4))
  const limit = Math.min(MAX_LIST_FILES, Math.max(1, input.limit ?? 500))
  const extFilter =
    Array.isArray(input.extensions) && input.extensions.length > 0
      ? new Set(input.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`)))
      : null

  const files: OfficeFileEntry[] = []
  let truncated = false

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (files.length >= limit) {
      truncated = true
      return
    }
    const entries = await opendir(dir)
    for await (const entry of entries) {
      if (files.length >= limit) {
        truncated = true
        break
      }
      if (entry.isSymbolicLink()) continue
      const full = path.win32.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '_重复待确认' || entry.name === 'node_modules' || entry.name === '.git') continue
        if (depth < maxDepth) {
          await walk(full, depth + 1)
        }
      } else if (entry.isFile()) {
        const ext = path.win32.extname(entry.name).toLowerCase()
        if (extFilter && !extFilter.has(ext)) continue
        const st = await stat(full).catch(() => null)
        if (!st) continue
        files.push({
          name: entry.name,
          path: full,
          relativePath: path.win32.relative(root, full),
          ext,
          size: st.size,
          mtimeMs: st.mtimeMs
        })
      }
    }
  }

  await walk(root, 0)
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  return { rootDir: root, files, truncated }
}

export async function officeReadDoc(
  input: { filePath: string; maxChars?: number },
  policy: OfficePathPolicy
): Promise<{
  filePath: string
  ext: string
  text: string
  truncated: boolean
  suspectedScannedPdf: boolean
  charCount: number
}> {
  const checked = await assertPathInsideAuthorizedDirs(input.filePath, policy.authorizedDirs, policy.protectedPaths)
  const full = checked.canonical
  const st = await lstat(full)
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('目标不是普通文件')
  if (st.size > MAX_READ_BYTES) throw new Error('文件超过 50MB 读取上限')

  const ext = path.win32.extname(full).toLowerCase()
  const maxChars = Math.min(60_000, Math.max(500, input.maxChars ?? 24_000))
  const bytes = await readFile(full)
  let text = ''
  let suspectedScannedPdf = false

  if (ext === '.docx') {
    text = await parseDocxFile(full, bytes)
  } else if (ext === '.pdf') {
    text = await parsePdfFile(full, bytes)
    if (text.replace(/\s+/g, '').length < 30 && st.size > 2048) {
      suspectedScannedPdf = true
    }
  } else if (ext === '.xlsx' || ext === '.xls') {
    text = await parseXlsxFile(full, bytes)
  } else if (ext === '.csv') {
    const decoded = decodeOutputBytes(bytes)
    const wb = XLSX.read(decoded, { type: 'string', sheetRows: 201 })
    const sheet = wb.Sheets[wb.SheetNames[0]]
    const rows = sheet ? XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' }) : []
    text = rows.map((r) => r.map((c) => String(c ?? '')).join('\t')).join('\n')
  } else {
    text = decodeOutputBytes(bytes)
  }

  const truncated = text.length > maxChars
  const sliced = truncated ? text.slice(0, maxChars) + `\n...[已截断，原文共 ${text.length} 字符]` : text
  return {
    filePath: full,
    ext,
    text: sliced,
    truncated,
    suspectedScannedPdf,
    charCount: text.length
  }
}

async function readWorkbookFromPath(filePath: string): Promise<XLSX.WorkBook> {
  const ext = path.win32.extname(filePath).toLowerCase()
  const bytes = await readFile(filePath)
  if (ext === '.csv') {
    return XLSX.read(decodeOutputBytes(bytes), { type: 'string' })
  }
  return XLSX.read(bytes, { type: 'buffer' })
}

export async function officeReadSheetPreview(
  input: { filePath: string; sampleRows?: number },
  policy: OfficePathPolicy
): Promise<{
  filePath: string
  sheets: Array<{
    name: string
    headers: string[]
    sampleRows: Record<string, unknown>[]
    totalRows: number
  }>
}> {
  const checked = await assertPathInsideAuthorizedDirs(input.filePath, policy.authorizedDirs, policy.protectedPaths)
  const sampleLimit = Math.min(20, Math.max(1, input.sampleRows ?? 10))
  const wb = await readWorkbookFromPath(checked.canonical)

  const sheets = wb.SheetNames.map((name) => {
    const sheet = wb.Sheets[name]
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' })
    if (aoa.length === 0) {
      return { name, headers: [], sampleRows: [], totalRows: 0 }
    }
    const headers = aoa[0].map((cell, i) => {
      const s = String(cell ?? '').trim()
      return s || `列${i + 1}`
    })
    const objects = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' })
    return {
      name,
      headers,
      sampleRows: objects.slice(0, sampleLimit),
      totalRows: Math.max(0, aoa.length - 1)
    }
  })

  return { filePath: checked.canonical, sheets }
}

function readSheetObjects(wb: XLSX.WorkBook, sheetName?: string): { name: string; headers: string[]; rows: Record<string, unknown>[] } {
  const targetName = sheetName && wb.SheetNames.includes(sheetName) ? sheetName : wb.SheetNames[0]
  if (!targetName) throw new Error('工作簿不含任何工作表')
  const sheet = wb.Sheets[targetName]
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' })
  const headers = (aoa[0] ?? []).map((cell, i) => String(cell ?? '').trim() || `列${i + 1}`)
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' })
  return { name: targetName, headers, rows }
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(/,/g, '')
    if (!cleaned) return null
    const num = Number(cleaned)
    return Number.isFinite(num) ? num : null
  }
  return null
}

export async function officeExcelTransform(
  input: {
    mode: 'merge' | 'diff' | 'stats'
    inputPaths: string[]
    outputPath: string
    sheetName?: string
    mergeKind?: 'append' | 'join'
    keyColumn?: string
    groupBy?: string
    valueColumns?: string[]
  },
  policy: OfficePathPolicy
): Promise<{
  outputPath: string
  mode: string
  summary: Record<string, unknown>
}> {
  if (!Array.isArray(input.inputPaths) || input.inputPaths.length === 0 || input.inputPaths.length > 10) {
    throw new Error('输入表格数量必须在 1 到 10 个之间')
  }
  const resolvedInputs: string[] = []
  for (const p of input.inputPaths) {
    const checked = await assertPathInsideAuthorizedDirs(p, policy.authorizedDirs, policy.protectedPaths)
    resolvedInputs.push(checked.canonical)
  }
  const outputPath = await ensureNonOverwritingOutputPath(input.outputPath, '.xlsx', policy, resolvedInputs)
  const outWb = XLSX.utils.book_new()
  let summary: Record<string, unknown> = {}

  if (input.mode === 'merge') {
    const tables = await Promise.all(
      resolvedInputs.map(async (p) => ({ file: path.win32.basename(p), ...readSheetObjects(await readWorkbookFromPath(p), input.sheetName) }))
    )
    if (input.mergeKind === 'join') {
      const keyCol = input.keyColumn?.trim()
      if (!keyCol) throw new Error('关联拼接模式必须提供 keyColumn 主键列名')
      const base = tables[0]
      const rightLookups = tables.slice(1).map((tbl) => {
        const map = new Map<string, Record<string, unknown>>()
        for (const r of tbl.rows) {
          const k = String(r[keyCol] ?? '').trim()
          if (k && !map.has(k)) map.set(k, r)
        }
        return { file: tbl.file, headers: tbl.headers.filter((h) => h !== keyCol), map }
      })

      const mergedHeaders = [...base.headers]
      for (const right of rightLookups) {
        for (const h of right.headers) {
          mergedHeaders.push(mergedHeaders.includes(h) ? `${h}(${right.file})` : h)
        }
      }

      const mergedRows = base.rows.map((row) => {
        const k = String(row[keyCol] ?? '').trim()
        const out: Record<string, unknown> = {}
        for (const h of base.headers) out[h] = row[h] ?? ''
        for (const right of rightLookups) {
          const matched = k ? right.map.get(k) : undefined
          for (const h of right.headers) {
            const targetKey = base.headers.includes(h) ? `${h}(${right.file})` : h
            out[targetKey] = matched ? matched[h] ?? '' : ''
          }
        }
        return out
      })
      const sheet = XLSX.utils.json_to_sheet(mergedRows, { header: mergedHeaders })
      XLSX.utils.book_append_sheet(outWb, sheet, '关联结果')
      summary = { mergeKind: 'join', keyColumn: keyCol, inputFiles: tables.length, outputRows: mergedRows.length }
    } else {
      const allHeaders: string[] = ['_来源文件']
      const headerSet = new Set(allHeaders)
      const mergedRows: Record<string, unknown>[] = []
      for (const tbl of tables) {
        for (const h of tbl.headers) {
          if (!headerSet.has(h)) {
            headerSet.add(h)
            allHeaders.push(h)
          }
        }
        for (const row of tbl.rows) {
          mergedRows.push({ _来源文件: tbl.file, ...row })
        }
      }
      const sheet = XLSX.utils.json_to_sheet(mergedRows, { header: allHeaders })
      XLSX.utils.book_append_sheet(outWb, sheet, '合并汇总')
      summary = { mergeKind: 'append', inputFiles: tables.length, outputRows: mergedRows.length, columns: allHeaders.length }
    }
  } else if (input.mode === 'diff') {
    if (resolvedInputs.length !== 2) throw new Error('差异对比模式必须传入 2 个表格文件（基准表与目标表）')
    const keyCol = input.keyColumn?.trim()
    if (!keyCol) throw new Error('差异对比模式必须提供 keyColumn 主键列名')
    const baseTbl = readSheetObjects(await readWorkbookFromPath(resolvedInputs[0]), input.sheetName)
    const nextTbl = readSheetObjects(await readWorkbookFromPath(resolvedInputs[1]), input.sheetName)

    const baseMap = new Map<string, Record<string, unknown>>()
    for (const r of baseTbl.rows) {
      const k = String(r[keyCol] ?? '').trim()
      if (k) baseMap.set(k, r)
    }
    const nextMap = new Map<string, Record<string, unknown>>()
    for (const r of nextTbl.rows) {
      const k = String(r[keyCol] ?? '').trim()
      if (k) nextMap.set(k, r)
    }

    const added: Record<string, unknown>[] = []
    const removed: Record<string, unknown>[] = []
    const changed: Array<{ 主键: string; 字段: string; 原值: unknown; 新值: unknown }> = []
    let changedRowCount = 0
    let unchangedCount = 0

    const allCols = [...new Set([...baseTbl.headers, ...nextTbl.headers])].filter((c) => c !== keyCol)

    for (const [k, row] of nextMap.entries()) {
      if (!baseMap.has(k)) {
        added.push(row)
      } else {
        const oldRow = baseMap.get(k)!
        let rowChanged = false
        for (const col of allCols) {
          const v1 = String(oldRow[col] ?? '')
          const v2 = String(row[col] ?? '')
          if (v1 !== v2) {
            rowChanged = true
            changed.push({ 主键: k, 字段: col, 原值: oldRow[col] ?? '', 新值: row[col] ?? '' })
          }
        }
        if (rowChanged) changedRowCount += 1
        else unchangedCount += 1
      }
    }

    for (const [k, row] of baseMap.entries()) {
      if (!nextMap.has(k)) removed.push(row)
    }

    summary = {
      keyColumn: keyCol,
      baseRows: baseMap.size,
      targetRows: nextMap.size,
      addedCount: added.length,
      removedCount: removed.length,
      changedRowCount,
      changedFieldCount: changed.length,
      unchangedCount
    }

    XLSX.utils.book_append_sheet(outWb, XLSX.utils.json_to_sheet([summary]), '差异统计')
    XLSX.utils.book_append_sheet(outWb, XLSX.utils.json_to_sheet(added.length ? added : [{ 说明: '无新增行' }]), '新增行')
    XLSX.utils.book_append_sheet(outWb, XLSX.utils.json_to_sheet(removed.length ? removed : [{ 说明: '无删除行' }]), '删除行')
    XLSX.utils.book_append_sheet(outWb, XLSX.utils.json_to_sheet(changed.length ? changed : [{ 说明: '无字段变更' }]), '变更明细')
  } else {
    // stats 确定性分组聚合
    const tables = await Promise.all(resolvedInputs.map(async (p) => readSheetObjects(await readWorkbookFromPath(p), input.sheetName)))
    const allRows = tables.flatMap((t) => t.rows)
    const candidateCols = tables[0]?.headers ?? []
    const valueCols =
      input.valueColumns && input.valueColumns.length > 0
        ? input.valueColumns
        : candidateCols.filter((c) => c !== input.groupBy && allRows.some((r) => toFiniteNumber(r[c]) !== null))

    const groupKeyName = input.groupBy?.trim() || ''
    const groups = new Map<string, Record<string, unknown>[]>()
    for (const r of allRows) {
      const gk = groupKeyName ? String(r[groupKeyName] ?? '(空)') : '全部合计'
      const list = groups.get(gk) ?? []
      list.push(r)
      groups.set(gk, list)
    }

    const statRows: Record<string, unknown>[] = []
    for (const [gk, rows] of groups.entries()) {
      const record: Record<string, unknown> = {
        ...(groupKeyName ? { [groupKeyName]: gk } : { 分组: gk }),
        行数: rows.length
      }
      for (const col of valueCols) {
        let sum = 0
        let validCount = 0
        let invalidCount = 0
        let min = Infinity
        let max = -Infinity
        for (const row of rows) {
          const num = toFiniteNumber(row[col])
          if (num === null) {
            if (String(row[col] ?? '').trim() !== '') invalidCount += 1
            continue
          }
          validCount += 1
          sum += num
          if (num < min) min = num
          if (num > max) max = num
        }
        record[`${col}_有效数`] = validCount
        record[`${col}_合计`] = Number(sum.toFixed(4))
        record[`${col}_均值`] = validCount > 0 ? Number((sum / validCount).toFixed(4)) : 0
        record[`${col}_最小`] = validCount > 0 ? min : ''
        record[`${col}_最大`] = validCount > 0 ? max : ''
        if (invalidCount > 0) record[`${col}_非数值忽略`] = invalidCount
      }
      statRows.push(record)
    }

    XLSX.utils.book_append_sheet(outWb, XLSX.utils.json_to_sheet(statRows), '统计汇总')
    summary = {
      inputFiles: resolvedInputs.length,
      totalRows: allRows.length,
      groupBy: groupKeyName || '(全体)',
      groupCount: statRows.length,
      valueColumns: valueCols
    }
  }

  const outBuf = XLSX.write(outWb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  await writeBufferAtomic(outputPath, outBuf)
  return { outputPath, mode: input.mode, summary }
}

export async function officeWriteXlsx(
  input: {
    outputPath: string
    sheetName?: string
    headers: string[]
    rows: unknown[][]
  },
  policy: OfficePathPolicy
): Promise<{ outputPath: string; rowCount: number }> {
  const outputPath = await ensureNonOverwritingOutputPath(input.outputPath, '.xlsx', policy)
  const wb = XLSX.utils.book_new()
  const aoa: unknown[][] = [input.headers, ...input.rows]
  const sheet = XLSX.utils.aoa_to_sheet(aoa)
  XLSX.utils.book_append_sheet(wb, sheet, (input.sheetName || '提取结果').slice(0, 31))
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  await writeBufferAtomic(outputPath, buf)
  return { outputPath, rowCount: input.rows.length }
}

function classifyByExtension(ext: string): string {
  const e = ext.toLowerCase()
  if (['.doc', '.docx', '.pdf', '.txt', '.md', '.rtf'].includes(e)) return '文档'
  if (['.xls', '.xlsx', '.csv'].includes(e)) return '表格'
  if (['.ppt', '.pptx'].includes(e)) return '演示文稿'
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'].includes(e)) return '图片'
  if (['.mp4', '.mov', '.mkv', '.avi', '.mp3', '.wav', '.m4a', '.flac'].includes(e)) return '音视频'
  if (['.zip', '.rar', '.7z', '.tar', '.gz'].includes(e)) return '压缩包'
  return '其他'
}

async function hashFileSha256(filePath: string): Promise<string> {
  const bytes = await readFile(filePath)
  return createHash('sha256').update(bytes).digest('hex')
}

export async function officePlanOrganize(
  input: {
    rootDir: string
    dimension: 'type' | 'month' | 'topic'
    detectDuplicates?: boolean
    topicMapping?: Array<{ relativePath: string; categoryFolder: string }>
  },
  policy: OfficePathPolicy
): Promise<{ rootDir: string; items: OrganizePlanItem[]; duplicateCount: number; conflictCount: number }> {
  const listed = await officeListFiles({ dirPath: input.rootDir, maxDepth: 2, limit: 1000 }, policy)
  const root = listed.rootDir
  const topicMap = new Map<string, string>()
  if (input.dimension === 'topic' && Array.isArray(input.topicMapping)) {
    for (const m of input.topicMapping) {
      const folder = String(m.categoryFolder ?? '').trim()
      if (SAFE_FOLDER_RE.test(folder) && !folder.includes('..')) {
        topicMap.set(m.relativePath.toLowerCase(), folder)
      }
    }
  }

  const seenHashes = new Map<string, string>()
  const plannedTargets = new Set<string>()
  const items: OrganizePlanItem[] = []
  let duplicateCount = 0
  let conflictCount = 0

  for (const file of listed.files) {
    let sha256: string | undefined
    let isDuplicate = false
    if (input.detectDuplicates && file.size <= 50 * 1024 * 1024) {
      sha256 = await hashFileSha256(file.path)
      const hashKey = `${file.size}:${sha256}`
      if (seenHashes.has(hashKey)) {
        isDuplicate = true
      } else {
        seenHashes.set(hashKey, file.path)
      }
    }

    let folder: string
    let reason: string
    if (isDuplicate) {
      folder = '_重复待确认'
      reason = '内容 SHA-256 与已有文件完全一致，移入隔离目录等待人工复核（不自动删除）'
    } else if (input.dimension === 'month') {
      const d = new Date(file.mtimeMs)
      folder = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
      reason = `按修改月份归类到 ${folder}`
    } else if (input.dimension === 'topic') {
      folder = topicMap.get(file.relativePath.toLowerCase()) ?? classifyByExtension(file.ext)
      reason = `按主题归类到 ${folder}`
    } else {
      folder = classifyByExtension(file.ext)
      reason = `按扩展名归类到 ${folder}`
    }

    const targetPath = path.win32.join(root, folder, file.name)
    if (targetPath.toLowerCase() === file.path.toLowerCase()) continue

    let targetExists = false
    try {
      await lstat(targetPath)
      targetExists = true
    } catch {
      targetExists = false
    }

    if (targetExists || plannedTargets.has(targetPath.toLowerCase())) {
      conflictCount += 1
      items.push({
        sourcePath: file.path,
        targetPath,
        action: 'skip-conflict',
        reason: '目标位置已存在同名文件，按安全策略跳过不覆盖',
        size: file.size,
        ...(sha256 ? { sha256 } : {})
      })
      continue
    }

    plannedTargets.add(targetPath.toLowerCase())
    if (isDuplicate) duplicateCount += 1
    items.push({
      sourcePath: file.path,
      targetPath,
      action: isDuplicate ? 'duplicate-quarantine' : 'move',
      reason,
      size: file.size,
      ...(sha256 ? { sha256 } : {})
    })
  }

  return { rootDir: root, items, duplicateCount, conflictCount }
}

async function moveFileSafe(fromPath: string, toPath: string): Promise<void> {
  await mkdir(path.win32.dirname(toPath), { recursive: true })
  try {
    await rename(fromPath, toPath)
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err
    await copyFile(fromPath, toPath)
    const [s1, s2] = await Promise.all([stat(fromPath), stat(toPath)])
    if (s1.size !== s2.size) {
      await unlink(toPath).catch(() => {})
      throw new Error('跨区复制校验失败')
    }
    await unlink(fromPath)
  }
}

export async function officeApplyOrganize(
  input: { rootDir: string; items: OrganizePlanItem[] },
  policy: OfficePathPolicy
): Promise<{
  batchId: string
  movedCount: number
  quarantinedCount: number
  skippedCount: number
  errors: string[]
  undoBatch: UndoBatchRecord
}> {
  const checkedRoot = await assertPathInsideAuthorizedDirs(input.rootDir, policy.authorizedDirs, policy.protectedPaths)
  const batchId = `org_${randomUUID().slice(0, 12)}`
  const entries: UndoBatchRecord['entries'] = []
  const errors: string[] = []
  let movedCount = 0
  let quarantinedCount = 0
  let skippedCount = 0

  for (const item of input.items) {
    if (item.action === 'skip-conflict') {
      skippedCount += 1
      continue
    }
    try {
      const src = await assertPathInsideAuthorizedDirs(item.sourcePath, [checkedRoot.canonical], policy.protectedPaths)
      const dst = await assertPathInsideAuthorizedDirs(item.targetPath, [checkedRoot.canonical], policy.protectedPaths)
      const dstExists = await lstat(dst.normalized).then(() => true).catch(() => false)
      if (dstExists) {
        skippedCount += 1
        continue
      }
      await moveFileSafe(src.canonical, dst.normalized)
      entries.push({ fromPath: src.canonical, toPath: dst.normalized, action: item.action })
      if (item.action === 'duplicate-quarantine') quarantinedCount += 1
      else movedCount += 1
    } catch (err: unknown) {
      errors.push(`${path.win32.basename(item.sourcePath)}: ${err instanceof Error ? err.message : '移动失败'}`)
    }
  }

  const undoBatch: UndoBatchRecord = {
    batchId,
    rootDir: checkedRoot.canonical,
    createdAt: Date.now(),
    entries
  }

  return { batchId, movedCount, quarantinedCount, skippedCount, errors, undoBatch }
}

export async function officeUndoOrganize(
  batch: UndoBatchRecord,
  policy: OfficePathPolicy
): Promise<{ restoredCount: number; skippedCount: number; errors: string[] }> {
  if (batch.undoneAt) {
    throw new Error('该整理批次已经撤销过')
  }
  await assertPathInsideAuthorizedDirs(batch.rootDir, policy.authorizedDirs, policy.protectedPaths)
  let restoredCount = 0
  let skippedCount = 0
  const errors: string[] = []

  for (const entry of [...batch.entries].reverse()) {
    try {
      const cur = await assertPathInsideAuthorizedDirs(entry.toPath, [batch.rootDir], policy.protectedPaths)
      const orig = await assertPathInsideAuthorizedDirs(entry.fromPath, [batch.rootDir], policy.protectedPaths)
      const curExists = await lstat(cur.normalized).then(() => true).catch(() => false)
      const origExists = await lstat(orig.normalized).then(() => true).catch(() => false)
      if (!curExists || origExists) {
        skippedCount += 1
        continue
      }
      await moveFileSafe(cur.canonical, orig.normalized)
      restoredCount += 1
    } catch (err: unknown) {
      errors.push(`${path.win32.basename(entry.toPath)}: ${err instanceof Error ? err.message : '恢复失败'}`)
    }
  }

  return { restoredCount, skippedCount, errors }
}
