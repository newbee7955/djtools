/// <reference lib="dom" />
import { ipcRenderer } from 'electron'
import type { AccountDevice } from '../main/services/remote-assist/account-client.ts'

ipcRenderer.once('remote-account:ready', (_event, model) => {
  const el = <T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T
  const input = (id:string)=>el<HTMLInputElement>(id)
  const button = (id:string)=>el<HTMLButtonElement>(id)
  const show = (id:string,shown:boolean)=>{el(id).hidden=!shown}
  const api = (op:string, data?:unknown)=>ipcRenderer.invoke('remote-account:action',op,data)
  let mode:'login'|'register'|'reset'='login', localCode='', selected='', busy=false
  el('origin').textContent = model.origin
  function form(next:typeof mode) {
    mode=next
    show('codeRow',mode!=='login'); show('inviteRow',mode==='register')
    el('formTitle').textContent={login:'邮箱登录',register:'验证邮箱并注册',reset:'用邮箱重设密码'}[mode]
    el('submit').textContent={login:'登录',register:'完成注册',reset:'重设密码'}[mode]
    el('pwLabel').textContent=mode==='login'?'密码':'新密码'
    input('password').autocomplete=mode==='login'?'current-password':'new-password'
    input('password').value=''; input('code').value=''; input('invite').value=''
    el('message').textContent=''
  }
  function session(email:string|null) {
    show('guest',!email); show('member',!!email)
    el('user').textContent=email ?? ''
    selected=''; input('pair').value=''; show('connectRow',false); el('devices').replaceChildren()
  }
  const run=async(fn:()=>Promise<void>)=>{
    if (busy) return
    busy=true; el('message').textContent='处理中…'
    document.body.setAttribute('inert','')
    try { await fn() }
    catch (error) { el('message').textContent=String((error as Error)?.message||error).replace(/^Error invoking remote method '[^']+': Error: /,'') }
    finally { busy=false; document.body.removeAttribute('inert') }
  }
  async function devices() {
    const rows:AccountDevice[]=await api('devices')
    const list=el('devices'); list.replaceChildren()
    selected=''; input('pair').value=''; show('connectRow',false)
    const bound=rows.some(row=>row.deviceCode===localCode)
    button('bind').disabled=bound
    button('bind').textContent=bound?'本机已绑定':'将本机绑定到账号'
    if (!rows.length) list.textContent='账号下还没有设备。可以先绑定这台电脑。'
    for (const row of rows) {
      const div=document.createElement('div'), label=document.createElement('span'), detail=document.createElement('small')
      div.className='device'
      label.textContent=row.name+(row.deviceCode===localCode?'（本机）':'')
      detail.textContent=[row.kind==='windows'?'Windows':'Android',row.deviceCode,row.online?'在线':'离线',
        row.lastSeenAt!==null?'最近在线 '+new Date(row.lastSeenAt).toLocaleString():''].filter(Boolean).join(' · ')
      label.append(detail); div.append(label)
      if (row.online && row.kind==='windows' && row.deviceCode!==localCode) {
        const select=document.createElement('button'); select.textContent='选择电脑'
        select.onclick=()=>{selected=row.deviceCode; input('pair').value=''; el('target').textContent='连接 '+row.name; show('connectRow',true); input('pair').focus()}
        div.append(select)
      }
      list.append(div)
    }
    el('message').textContent=''
  }
  async function status() {
    const model=await api('status'); session(model.email)
    localCode=String(model.deviceCode).replace(/\s/g,'')
    el('thisDevice').textContent='本机　'+model.displayName+' · '+model.deviceCode
    if (model.email) await devices()
    else el('message').textContent=''
  }
  for (const next of ['login','register','reset'] as const) button(next+'Tab').onclick=()=>form(next)
  button('send').onclick=()=>void run(async()=>{
    await api('code',{mode,email:input('email').value.trim(),invite:input('invite').value})
    el('message').textContent='如果邮箱符合条件，验证码将发送至邮箱，请同时检查垃圾邮件。'
  })
  button('submit').onclick=()=>void run(async()=>{
    const email=input('email').value.trim(), password=input('password').value
    if (mode==='login') {
      session(await api('login',{email,password})); input('password').value=''
      await status()
    } else {
      await api('complete',{mode,email,password,code:input('code').value.trim()})
      form('login'); el('message').textContent='已完成，请使用新密码登录。'
    }
  })
  button('logout').onclick=()=>void run(async()=>{
    try { await api('logout') } finally { session(null); form('login') }
    el('message').textContent='已退出账号。'
  })
  button('refresh').onclick=()=>void run(devices)
  button('bind').onclick=()=>void run(async()=>{await api('bind'); await devices(); el('message').textContent='本机已绑定。'})
  button('connect').onclick=()=>void run(async()=>{
    await api('connect',{deviceCode:selected,pair:input('pair').value.trim(),permission:el<HTMLSelectElement>('permission').value})
    input('pair').value=''; el('message').textContent='请求已发送，请等待对方确认。'
  })
  void run(status)
})
