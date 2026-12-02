import { TransferSession } from '../src/main/services/remote-assist/transfer/transfer-session.ts'

export const approvedTransfer = { receiveFiles: true, clipboard: { text: true, image: true, file: true } }
export function approvedSession(options) {
  const session = new TransferSession(options)
  session.setOutgoingPolicy(approvedTransfer)
  session.setPolicy(approvedTransfer)
  session.handleControl({ t: 'receive-policy', ...approvedTransfer })
  return session
}
