// Controllable fake for `import { ipcRenderer } from 'electron'`.
export const invokeCalls = []
export const onceHandlers = new Map()

export const ipcRenderer = {
  once(channel, listener) {
    onceHandlers.set(channel, listener)
  },
  on(channel, listener) {
    onceHandlers.set(channel, listener)
  },
  send(channel, ...args) {
    sentMessages.push({ channel, args })
  },
  async invoke(channel, ...args) {
    invokeCalls.push({ channel, args })
    return ipcRenderer.__nextResult
  },
  __nextResult: undefined,
}
export const sentMessages = []

export function resetIpcStub() {
  invokeCalls.length = 0
  sentMessages.length = 0
  onceHandlers.clear()
  ipcRenderer.__nextResult = undefined
}
