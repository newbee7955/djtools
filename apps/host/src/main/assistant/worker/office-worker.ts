import { parentPort } from 'node:worker_threads'
import {
  officeApplyOrganize,
  officeExcelTransform,
  officeListFiles,
  officePlanOrganize,
  officeReadDoc,
  officeReadSheetPreview,
  officeUndoOrganize,
  officeWriteXlsx,
  type OfficePathPolicy
} from './office-core.ts'

export type OfficeWorkerOp =
  | 'listFiles'
  | 'readDoc'
  | 'readSheetPreview'
  | 'excelTransform'
  | 'writeXlsx'
  | 'planOrganize'
  | 'applyOrganize'
  | 'undoOrganize'

export interface OfficeWorkerRequest {
  id: number
  op: OfficeWorkerOp
  payload: any
  policy: OfficePathPolicy
}

export async function dispatchOfficeOp(op: OfficeWorkerOp, payload: any, policy: OfficePathPolicy): Promise<unknown> {
  switch (op) {
    case 'listFiles':
      return await officeListFiles(payload, policy)
    case 'readDoc':
      return await officeReadDoc(payload, policy)
    case 'readSheetPreview':
      return await officeReadSheetPreview(payload, policy)
    case 'excelTransform':
      return await officeExcelTransform(payload, policy)
    case 'writeXlsx':
      return await officeWriteXlsx(payload, policy)
    case 'planOrganize':
      return await officePlanOrganize(payload, policy)
    case 'applyOrganize':
      return await officeApplyOrganize(payload, policy)
    case 'undoOrganize':
      return await officeUndoOrganize(payload, policy)
    default:
      throw new Error(`未知办公 Worker 操作：${String(op)}`)
  }
}

if (parentPort) {
  parentPort.on('message', async (req: OfficeWorkerRequest) => {
    try {
      const value = await dispatchOfficeOp(req.op, req.payload, req.policy)
      parentPort?.postMessage({ id: req.id, ok: true, value })
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '办公文件处理失败'
      parentPort?.postMessage({ id: req.id, ok: false, error: message })
    }
  })
}
