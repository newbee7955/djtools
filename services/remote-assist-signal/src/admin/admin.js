const $ = selector => document.querySelector(selector)
const tabs = Array.from(document.querySelectorAll('[role=tab]'))
const columns = [
  ['设备名称', '设备码', '信令状态', '在线时长', '最近活动', '注册时间'],
  ['发起设备', '接收设备', '协商阶段', '权限', '发起时间', '经过时长'],
  ['设备', '接入协议', '分配时长', '服务器接收', '服务器发送', '收发速率']
]
const phases = { pending: '等待确认', accepted: '已接受', answered: '已交换应答' }
const blank = ['暂无在线设备', '暂无协助会话', '暂无 TURN 分配']
const missing = ['信令数据暂不可用', '信令数据暂不可用', '中继数据暂不可用']
const search = $('#filter')
let current = 0
let snapshot
let timer

function element(tag, value, style) {
  const node = document.createElement(tag)
  node.textContent = value ?? '—'
  if (style) node.className = style
  return node
}
const duration = seconds => {
  if (seconds == null) return '—'
  const n = Math.max(0, Math.floor(seconds))
  if (n < 60) return n + ' 秒'
  if (n < 3600) return Math.floor(n / 60) + ' 分 ' + n % 60 + ' 秒'
  if (n < 86400) return Math.floor(n / 3600) + ' 小时 ' + Math.floor(n / 60) % 60 + ' 分'
  return Math.floor(n / 86400) + ' 天 ' + Math.floor(n / 3600) % 24 + ' 小时'
}
function size(bytes) {
  if (bytes == null) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++ }
  return Number(bytes.toFixed(1)) + ' ' + units[unit]
}
const time = value => new Date(value).toLocaleTimeString('zh-CN', { hour12: false })
const stamp = value => new Date(value).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }) + ' ' + time(value)
const codeText = code => code ? code.match(/.{1,3}/g).join(' ') : '—'
const badge = (text, wait) => element('span', text, wait ? 'badge wait' : 'badge')
const normalized = s => s.toLowerCase().replace(/\s/g, '')

function render() {
  if (!snapshot) return
  const { at, signal, turn } = snapshot
  const counts = [signal?.devices.length, signal?.sessions.length, turn?.total]
  const names = new Map(signal?.devices.map(d => [d.code, d.name]))
  const sessions = signal?.sessions ?? []
  const answered = sessions.filter(row => row.phase === 'answered').length
  $('#online').textContent = counts[0] ?? '—'
  $('#pairs').textContent = counts[1] ?? '—'
  $('#phases').textContent = signal ? answered + ' 已应答 · ' + (sessions.length - answered) + ' 协商中' : '信令数据暂不可用'
  $('#allocations').textContent = counts[2] ?? '—'
  const rate = $('#rate')
  if (turn && turn.rows.length === turn.total && turn.rows.every(row => row.rate != null)) {
    const [amount, unit] = size(turn.rows.reduce((sum, row) => sum + row.rate, 0)).split(' ')
    rate.replaceChildren(amount, element('span', unit + '/s'))
  } else rate.textContent = '—'
  tabs.forEach((tab, i) => {
    tab.setAttribute('aria-selected', String(i === current))
    tab.querySelector('span').textContent = counts[i] ?? '—'
  })
  const notes = [
    '最近活动指服务器收到数据的时间。连续 ' + (signal?.idleTimeoutMs / 1000) + ' 秒未收到数据后移除设备。',
    '已交换应答仅表示双方完成信令应答。实际连接状态以桌面端为准。',
    '同一设备可有多条分配，预留通道也会计入。速率来自 Coturn 最近一次统计。'
  ]
  const source = [signal?.devices, signal?.sessions, turn?.rows][current]
  const query = normalized(search.value)
  const rows = (source ?? []).filter(row => {
    const codes = current === 1 ? [row.from, row.to] : [row.code]
    return !query || codes.some(code => normalized((names.get(code) || '') + (code || '')).includes(query))
  })
  function device(code, detail = true) {
    const name = names.get(code) || (code ? '未命名设备' : '未识别设备')
    const box = element('div', '', 'device')
    const text = element('div', name)
    if (detail && code) text.append(element('small', codeText(code), 'code'))
    box.append(element('i', Array.from(name)[0].toUpperCase()), text)
    return box
  }
  const header = element('tr', '')
  for (const title of columns[current]) header.append(element('th', title))
  $('thead').replaceChildren(header)
  const body = document.createDocumentFragment()
  for (const row of rows) {
    const elapsed = timestamp => duration((at - timestamp) / 1000)
    let cells
    if (current === 0) {
      const quiet = at - row.lastSeenAt >= signal.idleTimeoutMs * 2 / 3
      cells = [device(row.code, false), element('span', codeText(row.code), 'code'),
        badge(quiet ? '等待心跳' : '在线', quiet), elapsed(row.registeredAt),
        elapsed(row.lastSeenAt) + '前', stamp(row.registeredAt)]
    } else if (current === 1) {
      cells = [device(row.from), device(row.to), badge(phases[row.phase], row.phase !== 'answered'),
        row.permission === 'control' ? '远程控制' : '仅查看', stamp(row.startedAt), elapsed(row.startedAt)]
    } else {
      cells = [device(row.code), row.protocol ?? '—', duration(row.age),
        size(row.received), size(row.sent), row.rate == null ? '—' : size(row.rate) + '/s']
    }
    const tr = element('tr', '')
    cells.forEach((cell, i) => {
      const td = element('td', '')
      td.dataset.title = columns[current][i]
      td.append(cell)
      tr.append(td)
    })
    body.append(tr)
  }
  $('tbody').replaceChildren(body)
  $('#empty').hidden = rows.length !== 0
  $('#empty b').textContent = !source ? missing[current] : query ? '没有匹配的设备' : blank[current]
  $('#empty p').textContent = !source ? '请检查服务状态，稍后刷新重试。' : query ? '请更换设备名或设备码。' : '收到新的连接信息后会显示在这里。'
  $('#count').textContent = !source ? '数据不可用' : rows.length === counts[current] ?
    '共 ' + rows.length + ' 条' : '显示 ' + rows.length + ' / ' + counts[current] + ' 条'
  const partial = current === 2 && turn && turn.total > turn.rows.length
  $('#note').textContent = !source ? '' : (partial ? 'Coturn 仅返回部分明细。' : '') + notes[current]
}

function schedule() {
  clearTimeout(timer)
  if ($('#auto').checked && !document.hidden) timer = setTimeout(refresh, 5000)
}
async function refresh() {
  if ($('#refresh').disabled) return
  clearTimeout(timer)
  $('#refresh').disabled = true
  try {
    const res = await fetch('/api/status', { headers: { 'X-Doujiao-Monitor': '1' }, signal: AbortSignal.timeout(6000) })
    if (!res.ok) throw Error()
    snapshot = await res.json()
    const { signal, turn, at } = snapshot
    const issues = [!signal && '信令', !turn && '中继'].filter(Boolean)
    $('#status').className = issues.length ? 'warn' : 'live'
    $('#status').textContent = (issues.length ? issues.join('和') + '数据暂不可用' : '数据正常') + ' · 更新于 ' + time(at)
  } catch {
    snapshot = { at: Date.now(), signal: null, turn: null }
    $('#status').className = 'warn'
    $('#status').textContent = '无法连接后台，请检查 SSH 隧道'
  } finally {
    $('#refresh').disabled = false
    schedule()
  }
  render()
}
tabs.forEach((tab, i) => {
  tab.onclick = () => { current = i; render() }
  tab.onkeydown = e => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length]
    next.focus()
    next.click()
  }
})
$('#refresh').onclick = refresh
$('#auto').onchange = () => $('#auto').checked ? refresh() : schedule()
document.addEventListener('visibilitychange', () => !document.hidden && $('#auto').checked ? refresh() : schedule())
search.oninput = render
refresh()
