/// <reference lib="dom" />
import { ipcRenderer } from 'electron'

// Keep the digits in the isolated preload and out of the plugin SDK, DOM attributes and event stream.
let sequence = 0
let tick: ReturnType<typeof setInterval> | undefined
let current: { slot: HTMLElement; digits: HTMLElement; time: HTMLElement } | undefined

export function hidePairingCode() {
  ++sequence
  clearInterval(tick)
  if (current) {
    current.digits.textContent = '••• •••'
    current.time.textContent = '协助期间已隐藏'
  }
}

export async function displayPairingCode(refresh: boolean) {
  const slot = document.getElementById('local-pairing-code')
  if (!slot) return
  if (!current || current.slot !== slot) {
    hidePairingCode()
    const root = slot.attachShadow({ mode: 'closed' })
    const digits = document.createElement('strong')
    const time = document.createElement('span')
    digits.style.cssText = 'display:block;font:700 24px/1.35 Consolas,monospace;letter-spacing:2px;color:var(--text-primary);user-select:none'
    time.style.cssText = 'display:block;font-size:12px;line-height:1.6;color:var(--text-secondary);font-variant-numeric:tabular-nums'
    root.append(digits, time)
    current = { slot, digits, time }
  }
  const { digits, time } = current
  const request = ++sequence
  clearInterval(tick)
  digits.textContent = '••• •••'
  time.textContent = '正在读取…'
  try {
    const result = await ipcRenderer.invoke('plugin:remote-assist:refresh-safety-code', refresh)
    if (request !== sequence || !slot.isConnected) return
    if (!result) { hidePairingCode(); return }
    const render = () => {
      const seconds = Math.ceil((result.expires - Date.now()) / 1000)
      if (!slot.isConnected || seconds <= 0) {
        clearInterval(tick)
        digits.textContent = '••• •••'
        time.textContent = '已过期，请刷新'
        return
      }
      digits.textContent = result.value.slice(0, 3) + ' ' + result.value.slice(3)
      time.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') + ' 后失效 · 仅限一次'
    }
    tick = setInterval(render, 1000)
    render()
  } catch (err) {
    if (request === sequence) time.textContent = '读取失败，请刷新'
    throw err
  }
}
