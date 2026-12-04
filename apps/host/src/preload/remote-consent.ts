/// <reference lib="dom" />
import { ipcRenderer } from 'electron'

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

ipcRenderer.once('remote-consent:model', (_event, model) => {
  const cancel = byId<HTMLButtonElement>('cancel')
  const allow = byId<HTMLButtonElement>('allow')
  const finish = (decision: unknown) => {
    if (cancel.disabled) return
    cancel.disabled = allow.disabled = true
    ipcRenderer.send('remote-consent:decision', decision)
  }
  cancel.onclick = () => finish(null)
  document.addEventListener('keydown', e => { if (e.key === 'Escape') finish(null) })
  cancel.focus()
  if (model.confirm) {
    byId('grant').hidden = true
    byId('heading').textContent = model.confirm.heading
    byId('peer').textContent = model.confirm.subject || ''
    byId('detail').hidden = false
    byId('detail').textContent = model.confirm.detail
    allow.textContent = model.confirm.action
    allow.disabled = false
    allow.onclick = () => finish({ confirmed: true })
    return
  }
  const permission = byId<HTMLSelectElement>('permission')
  const display = byId<HTMLSelectElement>('display')
  byId('heading').textContent = model.shareDisplay ? '是否允许本次远程协助？' : '确认连接远端电脑'
  byId('verification').classList.toggle('verified', !!model.paired)
  byId('peer').textContent = '对端设备　' + model.peer
  byId('verification').textContent = model.shareDisplay ? (model.paired ? '一次性配对码已核对。' : '请通过可信渠道核对对端设备代码。') : ''
  if (model.permission === 'control') { permission.add(new Option('允许键鼠控制', 'control')); if (!model.shareDisplay) permission.value = 'control' }
  if (model.displays) {
    byId('displayRow').hidden = false
    for (const item of model.displays) display.add(new Option(item.title, item.id))
  }
  const policies = byId('policies')
  const readPolicy = (name: string) => {
    const checked = (key: string) => byId<HTMLInputElement>(name + '-' + key).checked
    return { receiveFiles: checked('files'), clipboard: { text: checked('text'), image: checked('image'), file: checked('file') } }
  }
  for (const [name, title] of [['incoming','允许接收'], ['outgoing','允许发送']]) {
    const group = document.createElement('fieldset')
    const legend = document.createElement('strong')
    group.setAttribute('aria-label', title)
    legend.textContent = title
    group.append(legend)
    for (const [key, text] of [['files','主动传输文件'], ['text','剪贴板文字'], ['image','剪贴板图片'], ['file','剪贴板文件']]) {
      const label = document.createElement('label')
      const input = document.createElement('input')
      input.type = 'checkbox'
      input.id = name + '-' + key
      label.append(input, document.createTextNode(text))
      group.append(label)
    }
    policies.append(group)
  }
  const syncFileControls = () => {
    for (const dir of ['incoming','outgoing']) for (const key of ['files','file']) {
      const input = byId<HTMLInputElement>(dir + '-' + key)
      input.disabled = permission.value === 'view'
      if (input.disabled) input.checked = false
    }
  }
  permission.onchange = syncFileControls
  syncFileControls()
  allow.disabled = !!model.displays && !display.value
  allow.onclick = () => {
    finish({ permission: permission.value, displayId: display.value,
      incoming: readPolicy('incoming'), outgoing: readPolicy('outgoing') })
  }
})
