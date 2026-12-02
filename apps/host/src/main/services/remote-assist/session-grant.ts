import type { TransferPolicy } from './transfer/transfer-session.ts'

export interface SessionGrant {
  permission: 'view' | 'control'
  approvedDisplayId?: string
  incoming: TransferPolicy
  outgoing: TransferPolicy
}

export function transferPolicy(value?: Partial<TransferPolicy>, cap?: TransferPolicy): TransferPolicy {
  const allowed = (field: unknown, limit: boolean | undefined) => field === true && limit !== false
  return {
    receiveFiles: allowed(value?.receiveFiles, cap?.receiveFiles),
    clipboard: {
      text: allowed(value?.clipboard?.text, cap?.clipboard.text),
      image: allowed(value?.clipboard?.image, cap?.clipboard.image),
      file: allowed(value?.clipboard?.file, cap?.clipboard.file)
    }
  }
}

interface ConsentFields {
  permission?: string
  displayId?: string
  incoming?: TransferPolicy
  outgoing?: TransferPolicy
}

export function readSessionGrant(fields: ConsentFields, requested: 'view' | 'control', displayIds?: string[]): SessionGrant | null {
  if (!fields || !['view', 'control'].includes(fields.permission || '')) return null
  if (displayIds && (!fields.displayId || !displayIds.includes(fields.displayId))) return null
  return {
    permission: requested === 'control' && fields.permission === 'control' ? 'control' : 'view',
    approvedDisplayId: displayIds ? fields.displayId : undefined,
    incoming: transferPolicy(fields.incoming),
    outgoing: transferPolicy(fields.outgoing)
  }
}
