import { existsSync } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'
import { mergeAuthorizedDirs } from '../safety/authorized-dirs.ts'
import type { AssistantToolContext, AssistantToolDefinition } from './registry.ts'
import type { OfficePathPolicy } from '../worker/office-core.ts'
import { dispatchOfficeOp, type OfficeWorkerOp } from '../worker/office-worker.ts'
import type { UndoBatchRecord } from '../../../shared/assistant.ts'

export class OfficeWorkerClient {
  private worker: Worker | null = null
  private seq = 0
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private readonly workerPath?: string
  private readonly inProcessFallback: boolean

  constructor(options?: { workerPath?: string; inProcessFallback?: boolean }) {
    this.workerPath = options?.workerPath
    this.inProcessFallback = options?.inProcessFallback ?? false
  }

  private resolveWorkerPath(): string | null {
    if (this.workerPath && existsSync(this.workerPath)) return this.workerPath
    const compiled = path.join(import.meta.dirname, '..', '..', 'out', 'main', 'assistantOfficeWorker.js')
    if (existsSync(compiled)) return compiled
    const siblingJs = path.join(import.meta.dirname, 'assistantOfficeWorker.js')
    if (existsSync(siblingJs)) return siblingJs
    const tsPath = path.join(import.meta.dirname, '..', 'worker', 'office-worker.ts')
    if (existsSync(tsPath)) return tsPath
    return null
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker
    const resolved = this.resolveWorkerPath()
    if (!resolved) {
      throw new Error('找不到 officeWorker 入口文件')
    }
    const worker = new Worker(resolved)
    this.worker = worker
    const onFail = (err?: Error) => {
      if (this.worker !== worker) return
      this.worker = null
      for (const item of this.pending.values()) {
        item.reject(err ?? new Error('officeWorker 意外退出'))
      }
      this.pending.clear()
    }
    worker.on('error', onFail)
    worker.on('exit', () => onFail())
    worker.on('message', (msg: { id: number; ok: boolean; value?: unknown; error?: string }) => {
      const item = this.pending.get(msg.id)
      if (!item) return
      this.pending.delete(msg.id)
      if (msg.ok) item.resolve(msg.value)
      else item.reject(new Error(msg.error || '办公文件处理失败'))
    })
    return worker
  }

  public async call<T = any>(
    op: OfficeWorkerOp,
    payload: unknown,
    policy: OfficePathPolicy,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) throw new Error('操作已取消')
    if (this.inProcessFallback) {
      return (await dispatchOfficeOp(op, payload, policy)) as T
    }
    const worker = this.ensureWorker()
    const id = ++this.seq
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (this.pending.delete(id)) {
          reject(new Error('操作已取消'))
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (v) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(v as T)
        },
        reject: (e) => {
          signal?.removeEventListener('abort', onAbort)
          reject(e)
        }
      })
      worker.postMessage({ id, op, payload, policy })
    })
  }

  public async close(): Promise<void> {
    const w = this.worker
    this.worker = null
    for (const item of this.pending.values()) {
      item.reject(new Error('办公 Worker 已关闭'))
    }
    this.pending.clear()
    if (w) await w.terminate()
  }
}

export function createOfficeTools(deps: {
  workerClient: OfficeWorkerClient
  getAuthorizedDirs: () => readonly string[]
  protectedPaths?: ProtectedPathOptions
  saveUndoBatch: (batch: UndoBatchRecord) => Promise<void>
}): AssistantToolDefinition[] {
  const policy = (ctx: AssistantToolContext): OfficePathPolicy => ({
    authorizedDirs: mergeAuthorizedDirs(deps.getAuthorizedDirs(), ctx.workspaceDir),
    protectedPaths: deps.protectedPaths
  })

  return [
    {
      name: 'office_list_files',
      title: '列出授权目录文件',
      description: '枚举已授权办公目录下的文件大小、扩展名与修改时间（最多 2000 条）',
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'trusted_meta',
      inputSchema: {
        type: 'object',
        properties: {
          dirPath: { type: 'string', minLength: 1, maxLength: 500 },
          extensions: { type: 'array', items: { type: 'string', maxLength: 16 }, maxItems: 30 },
          maxDepth: { type: 'integer', minimum: 0, maximum: 8 },
          limit: { type: 'integer', minimum: 1, maximum: 2000 }
        },
        required: ['dirPath'],
        additionalProperties: false
      },
      execute: (args, ctx) => deps.workerClient.call('listFiles', args, policy(ctx), ctx.signal)
    },

    {
      name: 'office_read_doc',
      title: '读取办公文档正文',
      description: '读取授权目录内的 Word (.docx)、PDF、Excel (.xlsx/.xls)、CSV 或纯文本文件内容',
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'untrusted_data',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', minLength: 1, maxLength: 500 },
          maxChars: { type: 'integer', minimum: 500, maximum: 60000 }
        },
        required: ['filePath'],
        additionalProperties: false
      },
      execute: (args, ctx) => deps.workerClient.call('readDoc', args, policy(ctx), ctx.signal)
    },

    {
      name: 'office_read_sheet_preview',
      title: '预览 Excel 表结构与样例',
      description: '读取 Excel 或 CSV 的所有工作表名、表头列名、前 N 行样例与总行数',
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'untrusted_data',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', minLength: 1, maxLength: 500 },
          sampleRows: { type: 'integer', minimum: 1, maximum: 20 }
        },
        required: ['filePath'],
        additionalProperties: false
      },
      execute: (args, ctx) => deps.workerClient.call('readSheetPreview', args, policy(ctx), ctx.signal)
    },

    {
      name: 'office_excel_transform',
      title: '确定性 Excel 合并/对比/统计',
      description: '在隔离 Worker 中按代码确定性执行多表合并、双表差异对比或分组统计求和，输出全新 .xlsx 文件',
      pluginId: 'ai-assistant',
      riskClass: 'write',
      trustBoundary: 'trusted_meta',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['merge', 'diff', 'stats'] },
          inputPaths: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 10 },
          outputPath: { type: 'string', minLength: 1, maxLength: 500 },
          sheetName: { type: 'string', maxLength: 64 },
          mergeKind: { type: 'string', enum: ['append', 'join'] },
          keyColumn: { type: 'string', maxLength: 120 },
          groupBy: { type: 'string', maxLength: 120 },
          valueColumns: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 30 }
        },
        required: ['mode', 'inputPaths', 'outputPath'],
        additionalProperties: false
      },
      execute: (args, ctx) => deps.workerClient.call('excelTransform', args, policy(ctx), ctx.signal)
    },

    {
      name: 'office_write_xlsx',
      title: '导出结构化数据为 Excel',
      description: '将结构化表头与二维行数据写入授权目录下的全新 .xlsx 文件',
      pluginId: 'ai-assistant',
      riskClass: 'write',
      trustBoundary: 'trusted_meta',
      inputSchema: {
        type: 'object',
        properties: {
          outputPath: { type: 'string', minLength: 1, maxLength: 500 },
          sheetName: { type: 'string', maxLength: 31 },
          headers: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64 },
          rows: { type: 'array', items: { type: 'array' }, maxItems: 10000 }
        },
        required: ['outputPath', 'headers', 'rows'],
        additionalProperties: false
      },
      execute: (args, ctx) => deps.workerClient.call('writeXlsx', args, policy(ctx), ctx.signal)
    },

    {
      name: 'office_apply_organize',
      title: '执行文件夹整理并记录撤销清单',
      description: '按已确认方案在授权目录内移动文件（重复文件隔离至 _重复待确认，冲突跳过），并生成可撤销记录',
      pluginId: 'ai-assistant',
      riskClass: 'write',
      trustBoundary: 'trusted_meta',
      inputSchema: {
        type: 'object',
        properties: {
          rootDir: { type: 'string', minLength: 1, maxLength: 500 },
          items: { type: 'array', maxItems: 2000 }
        },
        required: ['rootDir', 'items'],
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        const res = await deps.workerClient.call<{
          batchId: string
          movedCount: number
          quarantinedCount: number
          skippedCount: number
          errors: string[]
          undoBatch: UndoBatchRecord
        }>('applyOrganize', args, policy(ctx), ctx.signal)
        if (res.undoBatch.entries.length > 0) {
          await deps.saveUndoBatch(res.undoBatch)
        }
        return {
          batchId: res.batchId,
          movedCount: res.movedCount,
          quarantinedCount: res.quarantinedCount,
          skippedCount: res.skippedCount,
          errors: res.errors
        }
      }
    }
  ]
}
