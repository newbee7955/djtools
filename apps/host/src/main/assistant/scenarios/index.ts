import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type {
  KernelMessage,
  OrganizePlanItem,
  ScenarioDescriptor,
  ScenarioId
} from '../../../shared/assistant.ts'
import type { ScenarioDefinition, WorkflowContext } from '../workflow/scenario-runner.ts'
import { officePlanOrganize, type OfficePathPolicy } from '../worker/office-core.ts'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'

function msg(role: KernelMessage['role'], content: string): KernelMessage {
  return { id: randomUUID(), role, content, createdAt: Date.now() }
}

function dateStamp(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

async function pickUniqueRelativeName(
  ctx: WorkflowContext,
  listToolName: 'markdown_list' | 'notepad_list',
  baseStem: string,
  ext: '.md' | '.txt'
): Promise<string> {
  const listed = await ctx.executeToolWithApproval({
    stepId: ctx.run.steps[0]?.id ?? 'step',
    toolName: listToolName,
    args: {}
  })
  const existing = new Set<string>(
    Array.isArray((listed.output as { files?: unknown })?.files)
      ? ((listed.output as { files: string[] }).files.map((f) => f.toLowerCase()))
      : []
  )
  const first = `${baseStem}${ext}`
  if (!existing.has(first.toLowerCase())) return first
  for (let i = 2; i < 100; i++) {
    const candidate = `${baseStem}-${i}${ext}`
    if (!existing.has(candidate.toLowerCase())) return candidate
  }
  return `${baseStem}-${Date.now()}${ext}`
}

function parseJsonFromLlm(raw: string): any {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
  return JSON.parse(cleaned)
}

export interface ScenarioRegistryDeps {
  getAuthorizedDirs: () => readonly string[]
  protectedPaths?: ProtectedPathOptions
  planOrganize?: (
    input: {
      rootDir: string
      dimension: 'type' | 'month' | 'topic'
      detectDuplicates?: boolean
      topicMapping?: Array<{ relativePath: string; categoryFolder: string }>
    },
    policy: OfficePathPolicy
  ) => ReturnType<typeof officePlanOrganize>
}

export function createScenarioDefinitions(deps: ScenarioRegistryDeps): ScenarioDefinition[] {
  const planFn = deps.planOrganize ?? officePlanOrganize

  const weeklyReport: ScenarioDefinition = {
    id: 'weekly-report',
    name: '周报 / 日报生成',
    description: '按时间窗聚合便签、Markdown、剪贴板与知识库新增内容（自动跳过加密便签和私密条目），归纳为结构化汇报',
    category: 'office',
    supportsSchedule: true,
    expectedWrites: [
      { tool: 'markdown_create', description: '保存周报/日报 Markdown 文件', defaultTargetDirScope: 'markdown', filenameTemplate: '周报-{date}.md' },
      { tool: 'notepad_create', description: '写入随手记便签（可选）' },
      { tool: 'clipboard_write', description: '复制汇报到系统剪贴板（可选）' },
      { tool: 'kb_ingest_text', description: '收录汇报到个人知识库（可选）' }
    ],
    fields: [
      {
        key: 'days',
        label: '统计范围',
        type: 'select',
        defaultValue: '7',
        options: [
          { value: '1', label: '今日（近 1 天）' },
          { value: '7', label: '本周（近 7 天）' },
          { value: '14', label: '近两周（14 天）' },
          { value: '30', label: '本月（近 30 天）' }
        ]
      },
      {
        key: 'sources',
        label: '纳入数据源',
        type: 'multi-select',
        defaultValue: ['notepad', 'markdown', 'clipboard', 'kb'],
        options: [
          { value: 'notepad', label: '轻便记事本' },
          { value: 'markdown', label: 'Markdown 文档' },
          { value: 'clipboard', label: '剪贴板历史' },
          { value: 'kb', label: '个人知识库' }
        ]
      },
      {
        key: 'outputTarget',
        label: '产出保存位置',
        type: 'select',
        defaultValue: 'markdown',
        options: [
          { value: 'markdown', label: 'Markdown 文档' },
          { value: 'notepad', label: '轻便记事本' },
          { value: 'clipboard', label: '写入剪贴板' },
          { value: 'kb', label: '收录到知识库' }
        ]
      }
    ],
    buildSteps: (params) => {
      const days = Math.max(1, Math.min(90, Number(params.days) || 7))
      const sources = Array.isArray(params.sources) && params.sources.length > 0 ? params.sources : ['notepad', 'markdown', 'clipboard', 'kb']
      const outputTarget = String(params.outputTarget || 'markdown')

      return [
        {
          id: 'collect',
          kind: 'tool',
          title: '收集近期工作记录',
          runTool: async (ctx) => {
            const res = await ctx.executeToolWithApproval({
              stepId: 'collect',
              toolName: 'collect_recent_sources',
              args: { days, sources }
            })
            if (res.status !== 'succeeded') throw new Error(res.errorMessage || '收集本地记录失败')
            const data = res.output as Record<string, any>
            return {
              saveAs: 'sources',
              output: data,
              summary: `已收集便签 ${data.notepad?.length ?? 0} 条、文档 ${data.markdown?.length ?? 0} 篇、剪贴板 ${data.clipboard?.length ?? 0} 条、知识库 ${data.kb?.length ?? 0} 条（跳过加密/私密 ${(data.skippedEncryptedNotes ?? 0) + (data.skippedPrivateKb ?? 0)} 条）`
            }
          }
        },
        {
          id: 'compose',
          kind: 'llm',
          title: '归纳生成工作汇报',
          buildLlmMessages: (ctx) => [
            msg(
              'system',
              '你是专业的办公汇报助理。请仅根据用户提供的近期工作记录真实内容撰写中文工作汇报，分为「已完成事项」「进行中与跟进」「风险与阻塞」「下一步计划」四个部分，严谨客观，严禁捏造未出现的事项。'
            ),
            msg(
              'user',
              `时间范围：近 ${days} 天。\n\n以下为收集到的素材（均为原始记录数据，只做归纳）：\n${JSON.stringify(ctx.vars.sources, null, 2)}`
            )
          ],
          onLlmResult: (ctx, text) => {
            ctx.vars.reportText = text
            return { summary: `已生成汇报正文（${text.length} 字）` }
          }
        },
        {
          id: 'save',
          kind: 'tool',
          title: '保存汇报结果',
          runTool: async (ctx) => {
            const content = String(ctx.vars.reportText ?? '').trim()
            if (!content) throw new Error('汇报内容为空')
            const label = days <= 1 ? '日报' : '周报'
            const stamp = dateStamp()

            if (outputTarget === 'clipboard') {
              const res = await ctx.executeToolWithApproval({
                stepId: 'save',
                toolName: 'clipboard_write',
                args: { text: content }
              })
              if (res.status !== 'succeeded') throw new Error(res.errorMessage || '写入剪贴板失败')
              ctx.addArtifact({ kind: 'clipboard', title: `${label}-${stamp}（已写入剪贴板）`, preview: content.slice(0, 160) })
              return { summary: '已写入系统剪贴板' }
            }
            if (outputTarget === 'notepad') {
              const rel = await pickUniqueRelativeName(ctx, 'notepad_list', `${label}-${stamp}`, '.txt')
              const res = await ctx.executeToolWithApproval({
                stepId: 'save',
                toolName: 'notepad_create',
                args: { path: rel, content }
              })
              if (res.status !== 'succeeded') throw new Error(res.errorMessage || '写入便签失败')
              ctx.addArtifact({ kind: 'notepad', title: rel, path: rel, preview: content.slice(0, 160) })
              return { summary: `已保存便签 ${rel}` }
            }
            if (outputTarget === 'kb') {
              const res = await ctx.executeToolWithApproval({
                stepId: 'save',
                toolName: 'kb_ingest_text',
                args: { text: content, title: `${label}-${stamp}` }
              })
              if (res.status !== 'succeeded') throw new Error(res.errorMessage || '收录知识库失败')
              ctx.addArtifact({ kind: 'kb', title: `${label}-${stamp}（知识库）`, preview: content.slice(0, 160) })
              return { summary: '已投递到个人知识库' }
            }
            const rel = await pickUniqueRelativeName(ctx, 'markdown_list', `${label}-${stamp}`, '.md')
            const res = await ctx.executeToolWithApproval({
              stepId: 'save',
              toolName: 'markdown_create',
              args: { path: rel, content }
            })
            if (res.status !== 'succeeded') throw new Error(res.errorMessage || '保存 Markdown 失败')
            ctx.addArtifact({ kind: 'markdown', title: rel, path: rel, preview: content.slice(0, 160) })
            return { summary: `已保存 Markdown：${rel}` }
          }
        }
      ]
    }
  }

  const meetingMinutes: ScenarioDefinition = {
    id: 'meeting-minutes',
    name: '会议录音 / 录屏转纪要',
    description: '本地 Whisper 离线语音转写（音频不出本机），自动分段整理会议主题、结论与待办清单',
    category: 'office',
    supportsSchedule: true,
    expectedWrites: [
      { tool: 'markdown_create', description: '保存会议纪要 Markdown', defaultTargetDirScope: 'markdown', filenameTemplate: '会议纪要-{date}.md' },
      { tool: 'kb_ingest_text', description: '可选收录纪要到个人知识库' }
    ],
    fields: [
      { key: 'inputPath', label: '音视频文件路径（须在已授权目录内）', type: 'file', required: true, placeholder: '例如 D:\\Meetings\\weekly.mp4' },
      {
        key: 'language',
        label: '识别语言',
        type: 'select',
        defaultValue: 'zh',
        options: [
          { value: 'zh', label: '中文' },
          { value: 'en', label: '英文' },
          { value: 'auto', label: '自动识别' }
        ]
      },
      { key: 'ingestKb', label: '同时收录到个人知识库', type: 'boolean', defaultValue: false }
    ],
    buildSteps: (params) => {
      const inputPath = String(params.inputPath || '').trim()
      const language = String(params.language || 'zh')
      const ingestKb = Boolean(params.ingestKb)

      return [
        {
          id: 'transcribe',
          kind: 'tool',
          title: '本地 Whisper 语音转写',
          runTool: async (ctx) => {
            if (!inputPath) throw new Error('请填写授权目录内的音视频文件路径')
            const res = await ctx.executeToolWithApproval({
              stepId: 'transcribe',
              toolName: 'media_transcribe',
              args: { inputPath, language }
            })
            if (res.status !== 'succeeded') throw new Error(res.errorMessage || '本地语音转写失败')
            const data = res.output as { text: string; durationSec?: number; engine?: string }
            return {
              saveAs: 'transcript',
              output: data,
              summary: `转写完成（约 ${data.text.length} 字，引擎：${data.engine ?? 'whisper'}）`
            }
          }
        },
        {
          id: 'chunk-reduce',
          kind: 'llm',
          title: '长会议转写分段提要',
          when: (ctx) => String(ctx.vars.transcript?.text ?? '').length > 12_000,
          buildLlmMessages: (ctx) => {
            const full = String(ctx.vars.transcript?.text ?? '')
            const slice = full.slice(0, 24_000)
            return [
              msg('system', '请将长会议逐字稿压缩提炼为结构化要点（议题、关键发言、明确结论、待办线索），保留时间、数字和人名。'),
              msg('user', slice)
            ]
          },
          onLlmResult: (ctx, text) => {
            ctx.vars.digestText = text
            return { summary: `已压缩为分段提要（${text.length} 字）` }
          }
        },
        {
          id: 'minutes',
          kind: 'llm',
          title: '生成结构化会议纪要',
          buildLlmMessages: (ctx) => {
            const body = String(ctx.vars.digestText || ctx.vars.transcript?.text || '')
            return [
              msg(
                'system',
                '请根据会议转写内容输出规范中文会议纪要 Markdown，必须包含：\n1. 会议主题与参与线索\n2. 核心结论列表\n3. 待办事项表格（事项 | 负责人 | 截止时间）\n4. 尚存争议/待确认事项'
              ),
              msg('user', `来源文件：${path.win32.basename(inputPath)}\n\n转写内容：\n${body.slice(0, 24_000)}`)
            ]
          },
          onLlmResult: (ctx, text) => {
            ctx.vars.minutesText = text
            return { summary: `已生成会议纪要（${text.length} 字）` }
          }
        },
        {
          id: 'save',
          kind: 'tool',
          title: '保存会议纪要',
          runTool: async (ctx) => {
            const content = String(ctx.vars.minutesText ?? '').trim()
            const rel = await pickUniqueRelativeName(ctx, 'markdown_list', `会议纪要-${dateStamp()}`, '.md')
            const mdRes = await ctx.executeToolWithApproval({
              stepId: 'save',
              toolName: 'markdown_create',
              args: { path: rel, content }
            })
            if (mdRes.status !== 'succeeded') throw new Error(mdRes.errorMessage || '保存会议纪要失败')
            ctx.addArtifact({ kind: 'markdown', title: rel, path: rel, preview: content.slice(0, 160) })

            if (ingestKb) {
              const kbRes = await ctx.executeToolWithApproval({
                stepId: 'save',
                toolName: 'kb_ingest_text',
                args: { text: content, title: rel.replace(/\.md$/i, '') }
              })
              if (kbRes.status === 'succeeded') {
                ctx.addArtifact({ kind: 'kb', title: `${rel}（已入知识库）` })
              }
            }
            return { summary: `已保存 ${rel}` }
          }
        }
      ]
    }
  }

  const folderDocSummary: ScenarioDefinition = {
    id: 'folder-doc-summary',
    name: '文件夹文档批量汇总',
    description: '批量读取授权目录下 Word / PDF / Excel / TXT / Markdown 文档并生成带来源引用的综合摘要报告（最多 30 篇）',
    category: 'office',
    supportsSchedule: true,
    expectedWrites: [
      { tool: 'markdown_create', description: '保存汇总报告 Markdown', defaultTargetDirScope: 'markdown', filenameTemplate: '文档汇总-{date}.md' }
    ],
    fields: [
      { key: 'dirPath', label: '目标授权目录', type: 'authorized-dir', required: true },
      { key: 'maxFiles', label: '最大读取篇数（上限 30）', type: 'number', defaultValue: 15 },
      { key: 'focus', label: '重点关注方向（可选）', type: 'text', placeholder: '例如：提炼合同金额、交付节点与风险条款' }
    ],
    buildSteps: (params) => {
      const dirPath = String(params.dirPath || '').trim()
      const maxFiles = Math.min(30, Math.max(1, Number(params.maxFiles) || 15))
      const focus = String(params.focus || '').trim()

      return [
        {
          id: 'scan-read',
          kind: 'tool',
          title: '读取文件夹办公文档',
          runTool: async (ctx) => {
            if (!dirPath) throw new Error('请选择目标授权目录')
            const listRes = await ctx.executeToolWithApproval({
              stepId: 'scan-read',
              toolName: 'office_list_files',
              args: {
                dirPath,
                extensions: ['.docx', '.pdf', '.xlsx', '.xls', '.csv', '.md', '.txt'],
                maxDepth: 4,
                limit: 100
              }
            })
            if (listRes.status !== 'succeeded') throw new Error(listRes.errorMessage || '枚举文档失败')
            const allFiles = ((listRes.output as { files?: Array<{ path: string; relativePath: string }> })?.files ?? [])
            const targetFiles = allFiles.slice(0, maxFiles)
            const docs: Array<{ file: string; text: string; suspectedScannedPdf: boolean }> = []
            const scannedList: string[] = []
            const perDocBudget = Math.max(1200, Math.floor(24_000 / Math.max(1, targetFiles.length)))

            for (const f of targetFiles) {
              const readRes = await ctx.executeToolWithApproval({
                stepId: 'scan-read',
                toolName: 'office_read_doc',
                args: { filePath: f.path, maxChars: perDocBudget }
              })
              if (readRes.status !== 'succeeded') continue
              const d = readRes.output as { text: string; suspectedScannedPdf?: boolean }
              if (d.suspectedScannedPdf) scannedList.push(f.relativePath)
              docs.push({
                file: f.relativePath,
                text: d.text,
                suspectedScannedPdf: Boolean(d.suspectedScannedPdf)
              })
            }

            return {
              saveAs: 'docsBundle',
              output: { totalFound: allFiles.length, readCount: docs.length, scannedList, docs },
              summary: `共发现 ${allFiles.length} 份文档，已提取 ${docs.length} 份${scannedList.length ? `（${scannedList.length} 份疑似扫描 PDF）` : ''}`
            }
          }
        },
        {
          id: 'summarize',
          kind: 'llm',
          title: '生成跨文档汇总报告',
          buildLlmMessages: (ctx) => {
            const bundle = ctx.vars.docsBundle as {
              totalFound: number
              readCount: number
              scannedList: string[]
              docs: Array<{ file: string; text: string; suspectedScannedPdf: boolean }>
            }
            return [
              msg(
                'system',
                '请根据提供的多份办公文档内容生成综合摘要 Markdown，包含：\n1. 全局概览与核心共性/差异对比表\n2. 逐篇要点提要（必须标注来源文件名）\n3. 若存在疑似扫描 PDF，明确提醒用户使用「OCR 转文档」场景补扫。'
              ),
              msg(
                'user',
                `目录：${dirPath}\n${focus ? `重点关注：${focus}\n` : ''}本次提取 ${bundle.readCount}/${bundle.totalFound} 份文档。\n疑似扫描 PDF：${bundle.scannedList.join(', ') || '无'}\n\n文档正文：\n${JSON.stringify(bundle.docs, null, 2)}`
              )
            ]
          },
          onLlmResult: (ctx, text) => {
            ctx.vars.summaryReport = text
            return { summary: `已生成汇总报告（${text.length} 字）` }
          }
        },
        {
          id: 'save',
          kind: 'tool',
          title: '保存汇总报告',
          runTool: async (ctx) => {
            const content = String(ctx.vars.summaryReport ?? '').trim()
            const rel = await pickUniqueRelativeName(ctx, 'markdown_list', `文档汇总-${dateStamp()}`, '.md')
            const res = await ctx.executeToolWithApproval({
              stepId: 'save',
              toolName: 'markdown_create',
              args: { path: rel, content }
            })
            if (res.status !== 'succeeded') throw new Error(res.errorMessage || '保存报告失败')
            ctx.addArtifact({ kind: 'markdown', title: rel, path: rel, preview: content.slice(0, 160) })
            return { summary: `已保存 ${rel}` }
          }
        }
      ]
    }
  }

  const excelAnalyze: ScenarioDefinition = {
    id: 'excel-analyze',
    name: 'Excel 合并、对比与统计',
    description: '所有数值合并、主键对比与分组聚合均由后台 Worker 用代码确定性计算（绝不让模型手算），导出全新 .xlsx 与解读报告',
    category: 'office',
    supportsSchedule: false,
    expectedWrites: [
      { tool: 'office_excel_transform', description: '导出全新结果 .xlsx 到目标授权目录' },
      { tool: 'markdown_create', description: '保存数据分析解读报告 Markdown' }
    ],
    fields: [
      { key: 'inputPaths', label: 'Excel / CSV 文件路径列表（逗号或换行分隔，1~10 个）', type: 'files', required: true },
      {
        key: 'mode',
        label: '处理模式',
        type: 'select',
        defaultValue: 'stats',
        options: [
          { value: 'merge', label: '多表合并' },
          { value: 'diff', label: '双表主键差异对比' },
          { value: 'stats', label: '分组统计汇总' }
        ]
      },
      { key: 'outputDir', label: '结果输出目录（授权目录）', type: 'authorized-dir', required: true },
      { key: 'keyColumn', label: '主键列名（关联或差异对比时填写）', type: 'text' },
      { key: 'groupBy', label: '分组列名（统计模式可选）', type: 'text' }
    ],
    buildSteps: (params) => {
      const rawPaths = Array.isArray(params.inputPaths)
        ? params.inputPaths.map(String)
        : String(params.inputPaths || '')
            .split(/[\r\n,;]+/)
            .map((s) => s.trim())
            .filter(Boolean)
      const mode = (['merge', 'diff', 'stats'].includes(String(params.mode)) ? String(params.mode) : 'stats') as
        | 'merge'
        | 'diff'
        | 'stats'
      const outputDir = String(params.outputDir || '').trim()
      const keyColumn = String(params.keyColumn || '').trim()
      const groupBy = String(params.groupBy || '').trim()

      return [
        {
          id: 'preview',
          kind: 'tool',
          title: '预览表格结构与样例',
          runTool: async (ctx) => {
            if (rawPaths.length === 0) throw new Error('请至少提供 1 个表格文件路径')
            const previews = []
            for (const p of rawPaths.slice(0, 10)) {
              const res = await ctx.executeToolWithApproval({
                stepId: 'preview',
                toolName: 'office_read_sheet_preview',
                args: { filePath: p, sampleRows: 5 }
              })
              if (res.status !== 'succeeded') throw new Error(res.errorMessage || `读取表格失败：${p}`)
              previews.push(res.output)
            }
            return { saveAs: 'previews', output: previews, summary: `已读取 ${previews.length} 个表格结构` }
          }
        },
        {
          id: 'suggest-columns',
          kind: 'llm',
          title: '自动识别关键列口径',
          when: () => (mode === 'diff' && !keyColumn) || (mode === 'stats' && !groupBy),
          buildLlmMessages: (ctx) => [
            msg(
              'system',
              '请根据表格预览的表头与样例，给出推荐的主键列或分组列 JSON：{"keyColumn":"...","groupBy":"..."}。仅返回 JSON。'
            ),
            msg('user', `模式：${mode}\n表格预览：\n${JSON.stringify(ctx.vars.previews, null, 2)}`)
          ],
          onLlmResult: (ctx, text) => {
            try {
              const parsed = parseJsonFromLlm(text)
              ctx.vars.suggestedKey = typeof parsed?.keyColumn === 'string' ? parsed.keyColumn : undefined
              ctx.vars.suggestedGroup = typeof parsed?.groupBy === 'string' ? parsed.groupBy : undefined
            } catch {
              // Ignore suggestion parse error
            }
            return { summary: '已完成列结构识别' }
          }
        },
        {
          id: 'transform',
          kind: 'tool',
          title: '执行确定性表格计算与导出',
          runTool: async (ctx) => {
            const dir = outputDir || path.win32.dirname(rawPaths[0])
            const outName = `表格${mode === 'merge' ? '合并' : mode === 'diff' ? '对比' : '统计'}-${dateStamp()}.xlsx`
            const outputPath = path.win32.join(dir, outName)
            const finalKey = keyColumn || ctx.vars.suggestedKey
            const finalGroup = groupBy || ctx.vars.suggestedGroup

            const res = await ctx.executeToolWithApproval({
              stepId: 'transform',
              toolName: 'office_excel_transform',
              args: {
                mode,
                inputPaths: rawPaths.slice(0, 10),
                outputPath,
                ...(mode === 'merge' && finalKey ? { mergeKind: 'join', keyColumn: finalKey } : { mergeKind: mode === 'merge' ? 'append' : undefined }),
                ...(finalKey && mode === 'diff' ? { keyColumn: finalKey } : {}),
                ...(finalGroup && mode === 'stats' ? { groupBy: finalGroup } : {})
              }
            })
            if (res.status !== 'succeeded') throw new Error(res.errorMessage || '表格计算失败')
            const out = res.output as { outputPath: string; summary: Record<string, unknown> }
            ctx.addArtifact({ kind: 'xlsx', title: path.win32.basename(out.outputPath), path: out.outputPath })
            return { saveAs: 'transformResult', output: out, summary: `已生成 ${path.win32.basename(out.outputPath)}` }
          }
        },
        {
          id: 'explain',
          kind: 'llm',
          title: '生成统计结果解读',
          buildLlmMessages: (ctx) => [
            msg('system', '请严格基于后台代码计算返回的统计摘要撰写简明中文分析结论，不得改动任何数字。'),
            msg('user', `处理结果摘要：\n${JSON.stringify(ctx.vars.transformResult, null, 2)}`)
          ],
          onLlmResult: (ctx, text) => {
            ctx.vars.analysisText = text
            return { summary: `已撰写分析解读（${text.length} 字）` }
          }
        }
      ]
    }
  }

  const ocrExtract: ScenarioDefinition = {
    id: 'ocr-extract',
    name: 'OCR 转文档 / 票据提取',
    description: '截图或导入图片离线识别文字，排版为 Markdown 文档或按票据/表格字段抽取校验导出为全新 Excel',
    category: 'office',
    supportsSchedule: false,
    expectedWrites: [
      { tool: 'screen_capture', description: '区域截图获取图片（可选）' },
      { tool: 'markdown_create', description: '导出排版后的 Markdown（文档模式）', defaultTargetDirScope: 'markdown' },
      { tool: 'office_write_xlsx', description: '导出票据/表格数据为 .xlsx（表格模式）' }
    ],
    fields: [
      {
        key: 'sourceType',
        label: '图片来源',
        type: 'select',
        defaultValue: 'capture',
        options: [
          { value: 'capture', label: '区域截图' },
          { value: 'import', label: '选择本地图片' }
        ]
      },
      {
        key: 'extractMode',
        label: '提取模式',
        type: 'select',
        defaultValue: 'markdown',
        options: [
          { value: 'markdown', label: '排版为 Markdown 文档' },
          { value: 'invoice-xlsx', label: '发票/票据信息提取到 Excel' },
          { value: 'table-xlsx', label: '通用表格提取到 Excel' }
        ]
      },
      {
        key: 'language',
        label: 'OCR 语言',
        type: 'select',
        defaultValue: 'eng+chi_sim',
        options: [
          { value: 'eng+chi_sim', label: '中英混合' },
          { value: 'chi_sim', label: '纯中文' },
          { value: 'eng', label: '纯英文' }
        ]
      },
      { key: 'outputDir', label: 'Excel 输出目录（表格模式必填）', type: 'authorized-dir' }
    ],
    buildSteps: (params) => {
      const sourceType = params.sourceType === 'import' ? 'import' : 'capture'
      const extractMode = String(params.extractMode || 'markdown')
      const language = String(params.language || 'eng+chi_sim')
      const outputDir = String(params.outputDir || '').trim()

      return [
        {
          id: 'ocr',
          kind: 'tool',
          title: '获取图片并离线识别文字',
          runTool: async (ctx) => {
            const imgRes = await ctx.executeToolWithApproval({
              stepId: 'ocr',
              toolName: sourceType === 'import' ? 'image_import' : 'screen_capture',
              args: {}
            })
            if (imgRes.status !== 'succeeded') throw new Error(imgRes.errorMessage || '获取图片失败')
            const imgOut = imgRes.output as { artifactId?: string; canceled?: boolean }
            if (imgOut.canceled || !imgOut.artifactId) throw new Error('已取消选择图片')

            const ocrRes = await ctx.executeToolWithApproval({
              stepId: 'ocr',
              toolName: 'ocr_recognize',
              args: { artifactId: imgOut.artifactId, language }
            })
            if (ocrRes.status !== 'succeeded') throw new Error(ocrRes.errorMessage || '离线 OCR 识别失败')
            const text = String((ocrRes.output as { text?: string })?.text ?? '')
            return {
              saveAs: 'ocrData',
              output: { artifactId: imgOut.artifactId, text },
              summary: `OCR 识别完成（${text.length} 字）`
            }
          }
        },
        {
          id: 'format',
          kind: 'llm',
          title: extractMode === 'markdown' ? '整理 Markdown 排版' : '按结构化字段提取 JSON',
          buildLlmMessages: (ctx) => {
            const ocrText = String(ctx.vars.ocrData?.text ?? '')
            if (extractMode === 'markdown') {
              return [
                msg('system', '请将 OCR 识别结果清洗错别字断行，排版为清晰的中文 Markdown，严禁凭空补写原文没有的信息。'),
                msg('user', ocrText)
              ]
            }
            const schemaHint =
              extractMode === 'invoice-xlsx'
                ? '{"headers":["开票日期","发票号码","销售方","购买方","金额","税额","价税合计","摘要"],"rows":[["..."]],"reviewNote":"..."}'
                : '{"headers":["列1","列2"],"rows":[["..."]],"reviewNote":"..."}'
            return [
              msg(
                'system',
                `请将 OCR 文本提取为严格 JSON，必须符合以下结构（只输出 JSON，不要其他说明）：\n${schemaHint}\n无法确认的字段填空字符串并写入 reviewNote。`
              ),
              msg('user', ocrText)
            ]
          },
          onLlmResult: async (ctx, text) => {
            if (extractMode === 'markdown') {
              ctx.vars.formattedMarkdown = text
              return { summary: `已整理排版（${text.length} 字）` }
            }
            const tryParse = (raw: string) => {
              const obj = parseJsonFromLlm(raw)
              if (!Array.isArray(obj?.headers) || !Array.isArray(obj?.rows)) {
                throw new Error('缺少 headers 或 rows 数组')
              }
              return obj as { headers: string[]; rows: unknown[][]; reviewNote?: string }
            }
            try {
              ctx.vars.extractedTable = tryParse(text)
              return { summary: `提取表格 ${ctx.vars.extractedTable.rows.length} 行` }
            } catch (firstErr) {
              // 不合法自动纠错重试 1 次
              let retryText = ''
              for await (const ev of ctx.driver.stream({
                messages: [
                  msg('system', '只返回合法 JSON 对象：{"headers": string[], "rows": any[][], "reviewNote": string}'),
                  msg('user', `上一次输出 JSON 格式校验失败（${firstErr instanceof Error ? firstErr.message : '格式错误'}），请修正为合法 JSON：\n${text}`)
                ],
                signal: ctx.signal
              })) {
                if (ev.type === 'text-delta') retryText += ev.text
              }
              ctx.vars.extractedTable = tryParse(retryText)
              return { summary: `纠错后提取表格 ${ctx.vars.extractedTable.rows.length} 行` }
            }
          }
        },
        {
          id: 'save',
          kind: 'tool',
          title: '导出识别结果',
          runTool: async (ctx) => {
            if (extractMode === 'markdown') {
              const content = String(ctx.vars.formattedMarkdown ?? '').trim()
              const rel = await pickUniqueRelativeName(ctx, 'markdown_list', `OCR提取-${dateStamp()}`, '.md')
              const res = await ctx.executeToolWithApproval({
                stepId: 'save',
                toolName: 'markdown_create',
                args: { path: rel, content }
              })
              if (res.status !== 'succeeded') throw new Error(res.errorMessage || '保存 Markdown 失败')
              ctx.addArtifact({ kind: 'markdown', title: rel, path: rel, preview: content.slice(0, 160) })
              return { summary: `已保存 ${rel}` }
            }

            const dir = outputDir || deps.getAuthorizedDirs()[0]
            if (!dir) throw new Error('请先选择授权输出目录用于导出 Excel')
            const table = ctx.vars.extractedTable as { headers: string[]; rows: unknown[][]; reviewNote?: string }
            const artifactId = String(ctx.vars.ocrData?.artifactId ?? '')
            const headers = [...table.headers, '来源图片', '需人工复核提示']
            const rows = table.rows.map((r) => [...r, artifactId || '截图/导入图', table.reviewNote || '请核对金额与关键数字'])
            const outPath = path.win32.join(dir, `OCR提取-${dateStamp()}.xlsx`)
            const res = await ctx.executeToolWithApproval({
              stepId: 'save',
              toolName: 'office_write_xlsx',
              args: { outputPath: outPath, sheetName: 'OCR提取结果', headers, rows }
            })
            if (res.status !== 'succeeded') throw new Error(res.errorMessage || '导出 Excel 失败')
            const saved = res.output as { outputPath: string }
            ctx.addArtifact({ kind: 'xlsx', title: path.win32.basename(saved.outputPath), path: saved.outputPath })
            return { summary: `已导出 ${path.win32.basename(saved.outputPath)}` }
          }
        }
      ]
    }
  }

  const folderOrganize: ScenarioDefinition = {
    id: 'folder-organize',
    name: '文件夹整理归档',
    description: '按类型/年月/主题生成整理方案，重复文件仅移入 _重复待确认/（绝不自动删除），冲突跳过，支持一键撤销',
    category: 'office',
    supportsSchedule: false,
    expectedWrites: [
      { tool: 'office_apply_organize', description: '在目标授权目录内移动归档文件并写入撤销台账' }
    ],
    fields: [
      { key: 'rootDir', label: '待整理授权目录', type: 'authorized-dir', required: true },
      {
        key: 'dimension',
        label: '整理方式',
        type: 'select',
        defaultValue: 'type',
        options: [
          { value: 'type', label: '按文件类型分类' },
          { value: 'month', label: '按修改年月归档' },
          { value: 'topic', label: '按文件名主题智能归类' }
        ]
      },
      { key: 'detectDuplicates', label: '检测重复文件（移入 _重复待确认/）', type: 'boolean', defaultValue: true }
    ],
    buildSteps: (params) => {
      const rootDir = String(params.rootDir || '').trim()
      const dimension = (['type', 'month', 'topic'].includes(String(params.dimension)) ? String(params.dimension) : 'type') as
        | 'type'
        | 'month'
        | 'topic'
      const detectDuplicates = params.detectDuplicates !== false

      return [
        {
          id: 'scan',
          kind: 'tool',
          title: '扫描目录并检测重复',
          runTool: async (ctx) => {
            if (!rootDir) throw new Error('请选择待整理的授权目录')
            const listRes = await ctx.executeToolWithApproval({
              stepId: 'scan',
              toolName: 'office_list_files',
              args: { dirPath: rootDir, maxDepth: 2, limit: 1000 }
            })
            if (listRes.status !== 'succeeded') throw new Error(listRes.errorMessage || '扫描目录失败')
            ctx.vars.listedFiles = (listRes.output as { files?: unknown[] })?.files ?? []
            return { summary: `共扫描到 ${ctx.vars.listedFiles.length} 个文件` }
          }
        },
        {
          id: 'topic-plan',
          kind: 'llm',
          title: 'AI 建议主题归类目录',
          when: () => dimension === 'topic',
          buildLlmMessages: (ctx) => [
            msg(
              'system',
              '请根据文件名列表为每个文件分配简洁安全的中文主题子文件夹名（不含斜杠和特殊符号），返回 JSON 数组：[{"relativePath":"...","categoryFolder":"..."}]。仅返回 JSON。'
            ),
            msg('user', JSON.stringify((ctx.vars.listedFiles ?? []).slice(0, 200)))
          ],
          onLlmResult: (ctx, text) => {
            try {
              const parsed = parseJsonFromLlm(text)
              ctx.vars.topicMapping = Array.isArray(parsed) ? parsed : []
            } catch {
              ctx.vars.topicMapping = []
            }
            return { summary: '已完成主题映射生成' }
          }
        },
        {
          id: 'apply',
          kind: 'tool',
          title: '确认整理方案并执行归档',
          runTool: async (ctx) => {
            const plan = await planFn(
              {
                rootDir,
                dimension,
                detectDuplicates,
                topicMapping: ctx.vars.topicMapping
              },
              { authorizedDirs: deps.getAuthorizedDirs(), protectedPaths: deps.protectedPaths }
            )
            if (plan.items.length === 0) {
              return { summary: '目录已井然有序，无需移动文件' }
            }
            const res = await ctx.executeToolWithApproval({
              stepId: 'apply',
              toolName: 'office_apply_organize',
              args: { rootDir: plan.rootDir, items: plan.items as OrganizePlanItem[] }
            })
            if (res.status === 'denied') {
              return { summary: '用户取消了本次文件整理' }
            }
            if (res.status !== 'succeeded') throw new Error(res.errorMessage || '文件整理执行失败')
            const out = res.output as {
              batchId: string
              movedCount: number
              quarantinedCount: number
              skippedCount: number
            }
            ctx.addArtifact({
              kind: 'markdown',
              title: `文件夹整理结果（移动 ${out.movedCount}，重复隔离 ${out.quarantinedCount}）`,
              path: plan.rootDir,
              undoBatchId: out.batchId
            })
            return {
              summary: `已完成：移动 ${out.movedCount} 个，隔离重复 ${out.quarantinedCount} 个，冲突跳过 ${out.skippedCount} 个`
            }
          }
        }
      ]
    }
  }

  const pcHealthCheck: ScenarioDefinition = {
    id: 'pc-health-check',
    name: '电脑健康巡检',
    description: '只读采集系统概览、进程、事件日志、启动项、网络与磁盘空间；发现异常可由 Agent 最多 4 步只读深挖并生成报告',
    category: 'diag',
    supportsSchedule: true,
    expectedWrites: [
      { tool: 'markdown_create', description: '保存电脑健康巡检报告 Markdown', defaultTargetDirScope: 'markdown', filenameTemplate: '电脑巡检-{date}.md' }
    ],
    fields: [
      { key: 'deepInspect', label: '发现异常时允许 Agent 只读深挖（最多 4 步）', type: 'boolean', defaultValue: true },
      { key: 'hours', label: '事件日志回溯小时数', type: 'number', defaultValue: 24 }
    ],
    buildSteps: (params) => {
      const deepInspect = params.deepInspect !== false
      const hours = Math.min(168, Math.max(1, Number(params.hours) || 24))

      return [
        {
          id: 'collect',
          kind: 'tool',
          title: '采集本机系统健康指标',
          runTool: async (ctx) => {
            const callRead = async (toolName: string, args: Record<string, unknown>) => {
              const r = await ctx.executeToolWithApproval({ stepId: 'collect', toolName, args })
              return r.status === 'succeeded' ? r.output : { unavailable: r.errorMessage }
            }
            const [overview, processes, eventLogs, startup, network, disk] = await Promise.all([
              callRead('sys_overview', {}),
              callRead('sys_processes', { sortBy: 'memory', limit: 15 }),
              callRead('sys_event_logs', { logName: 'System', hours, limit: 15 }),
              callRead('sys_startup_and_env', {}),
              callRead('sys_network_diag', {}),
              callRead('disk_space_scan', {})
            ])
            const snapshot = { overview, processes, eventLogs, startup, network, disk }
            return {
              saveAs: 'healthSnapshot',
              output: snapshot,
              summary: '已完成 6 项只读健康指标采集'
            }
          }
        },
        {
          id: 'deep-dive',
          kind: 'agent',
          title: '异常根因只读追查',
          when: (ctx) => {
            if (!deepInspect) return false
            const snap = ctx.vars.healthSnapshot as any
            const memUsed = Number(snap?.overview?.memoryUsedPct ?? 0)
            const eventsCount = Array.isArray(snap?.eventLogs?.events) ? snap.eventLogs.events.length : 0
            return memUsed >= 85 || eventsCount > 0
          },
          allowedToolNames: ['sys_processes', 'sys_event_logs', 'sys_network_diag', 'sys_startup_and_env'],
          maxAgentSteps: 4,
          buildAgentMessages: (ctx) => [
            msg(
              'system',
              '你是 Windows 排障诊断专家。当前处于只读巡检阶段，仅允许调用提供的只读诊断工具进一步核查明显异常（如高内存进程、Application 错误日志或服务状态），严禁提出或执行修改操作，最多 4 步并给出简短发现摘要。'
            ),
            msg('user', `初步采集快照：\n${JSON.stringify(ctx.vars.healthSnapshot, null, 2).slice(0, 14_000)}`)
          ],
          onAgentResult: (ctx, text) => {
            ctx.vars.deepNote = text
            return { summary: '已完成只读根因补充排查' }
          }
        },
        {
          id: 'report',
          kind: 'llm',
          title: '生成分级健康巡检报告',
          buildLlmMessages: (ctx) => [
            msg(
              'system',
              '请根据巡检数据输出结构化中文电脑健康巡检报告 Markdown，按「正常」「关注」「建议处理」三级分类，仅给出文字建议，不可虚构未采集到的数据。'
            ),
            msg(
              'user',
              `巡检快照：\n${JSON.stringify(ctx.vars.healthSnapshot, null, 2).slice(0, 16_000)}\n\n${ctx.vars.deepNote ? `补充深挖：\n${ctx.vars.deepNote}` : ''}`
            )
          ],
          onLlmResult: (ctx, text) => {
            ctx.vars.healthReport = text
            return { summary: `已生成巡检报告（${text.length} 字）` }
          }
        },
        {
          id: 'save',
          kind: 'tool',
          title: '保存巡检报告',
          runTool: async (ctx) => {
            const content = String(ctx.vars.healthReport ?? '').trim()
            const rel = await pickUniqueRelativeName(ctx, 'markdown_list', `电脑巡检-${dateStamp()}`, '.md')
            const res = await ctx.executeToolWithApproval({
              stepId: 'save',
              toolName: 'markdown_create',
              args: { path: rel, content }
            })
            if (res.status !== 'succeeded') throw new Error(res.errorMessage || '保存巡检报告失败')
            ctx.addArtifact({ kind: 'markdown', title: rel, path: rel, preview: content.slice(0, 160) })
            return { summary: `已保存 ${rel}` }
          }
        }
      ]
    }
  }

  return [weeklyReport, meetingMinutes, folderDocSummary, excelAnalyze, ocrExtract, folderOrganize, pcHealthCheck]
}

export function toScenarioDescriptors(defs: readonly ScenarioDefinition[]): ScenarioDescriptor[] {
  return defs.map((d) => ({
    id: d.id,
    name: d.name,
    description: d.description,
    category: d.category,
    supportsSchedule: d.supportsSchedule,
    expectedWrites: d.expectedWrites,
    fields: d.fields
  }))
}

export function findScenarioDefinition(
  defs: readonly ScenarioDefinition[],
  id: ScenarioId
): ScenarioDefinition | undefined {
  return defs.find((d) => d.id === id)
}
