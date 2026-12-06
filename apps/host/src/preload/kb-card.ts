import { contextBridge, ipcRenderer } from 'electron'
import type { KbCardDecision, KbCardPayload } from '../shared/kb'

const kbCardAPI = {
  onState: (cb: (cards: KbCardPayload[], queuedMore: number) => void) => {
    const listener = (_: unknown, payload: { cards: KbCardPayload[]; queuedMore: number }) => {
      if (payload && Array.isArray(payload.cards)) {
        cb(payload.cards, typeof payload.queuedMore === 'number' ? payload.queuedMore : 0)
      }
    }
    ipcRenderer.on('kb:card:state', listener)
    return () => ipcRenderer.removeListener('kb:card:state', listener)
  },
  decide: (decision: KbCardDecision) => ipcRenderer.invoke('kb:card:decide', decision),
  ready: () => ipcRenderer.invoke('kb:card:ready')
}

contextBridge.exposeInMainWorld('kbCardAPI', kbCardAPI)

export type KbCardAPI = typeof kbCardAPI
