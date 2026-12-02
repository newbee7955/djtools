import { startSession } from './session.js'

window.remoteAssistSession.getSessionInfo().then(config => {
  if (!config) return
  document.body.dataset.role = config.isController ? 'controller' : 'controlled'
  document.body.dataset.permission = config.permission
  document.getElementById('peerCode').textContent = config.peerDeviceCode
  document.getElementById('permissionBadge').textContent = config.permission === 'control' ? '可控' : '仅看'
  startSession(config)
}).catch(() => window.remoteAssistSession.disconnect('session-config-failed'))
