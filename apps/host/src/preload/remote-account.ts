/// <reference lib="dom" />
import { ipcRenderer } from 'electron'
import type { AccountDevice } from '../main/services/remote-assist/account-client.ts'

ipcRenderer.once('remote-account:ready', (_event, model) => {
  const el = <T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T
  const input = (id:string)=>el<HTMLInputElement>(id)
  const button = (id:string)=>el<HTMLButtonElement>(id)
  const show = (id:string,shown:boolean)=>{el(id).hidden=!shown}
  const select = (id:string)=>el<HTMLSelectElement>(id)
  let access:{grants:{grantId:string;controllerKey:string;targetKey:string;permission:'view'|'control'}[];local:{grantId:string}[];displays:{id:string;name:string}[]}|undefined
  let ownKey='',localKey='',selectedKey=''
  let humanPurpose=''
  const clearHuman=()=>{humanPurpose='';input('humanProof').value='';show('humanRow',false)}
  const api = async(op:string,data?:unknown)=>{
    const result=await ipcRenderer.invoke('remote-account:action',op,data)
    if(result?.accountError==='HUMAN_REQUIRED'){
      humanPurpose=result.purpose;input('humanProof').value='';show('humanRow',true)
      throw new Error('当前服务需要人机验证，请完成后重试。')
    }
    if(result?.accountError==='SESSION_EXPIRED'){
      session(null);form('login')
      throw new Error('登录已过期或被撤销，请重新登录。')
    }
    return result
  }
  let mode:'login'|'register'|'reset'='login', selected='', busy=false
  el('bootmsg').hidden = true
  try { ipcRenderer.send('remote-account:loaded') } catch {}
  el('origin').textContent = model.origin
  function form(next:typeof mode) {
    mode=next;clearHuman()
    show('codeRow',mode!=='login'); show('inviteRow',mode==='register')
    el('formTitle').textContent={login:'邮箱登录',register:'验证邮箱并注册',reset:'用邮箱重设密码'}[mode]
    el('submit').textContent={login:'登录',register:'完成注册',reset:'重设密码'}[mode]
    el('pwLabel').textContent=mode==='login'?'密码':'新密码（至少 15 个字符，建议使用独特的长口令）'
    input('password').autocomplete=mode==='login'?'current-password':'new-password'
    input('password').value=''; input('code').value=''; input('invite').value=''
    el('message').textContent=''
  }
  function session(email:string|null) {
    show('guest',!email); show('member',!!email)
    el('user').textContent=email ?? ''
    selected=localKey=selectedKey=''; access=undefined; show('access',false); input('pair').value=''; show('connectRow',false); el('devices').replaceChildren()
  }
  const run=async(fn:()=>Promise<void>)=>{
    if (busy) {
      // Never swallow clicks silently: a click during the initial status()
      // flight (or any in-flight action) must tell the user what is happening.
      el('message').textContent='处理中，请稍后再试。'
      return
    }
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
    localKey=rows.find(row=>row.publicKey===ownKey)?.publicKey || ''
    try { access=await api('access') } catch(error) { access=undefined; if(el('member').hidden) throw error }
    show('access',!!access)
    if(access){
      const list=el('trustList');list.replaceChildren()
      const label=(key:string)=>{const row=rows.find(d=>d.publicKey===key);return row?row.name+' ('+row.deviceCode+')':key.slice(-18)}
      for(const grant of access.grants){
        const line=document.createElement('div'), caption=document.createElement('span'), revoke=document.createElement('button')
        line.className='device'; caption.textContent=label(grant.controllerKey)+' → '+label(grant.targetKey)+' · '+(grant.permission==='view'?'仅查看':'可操作')+
          (grant.targetKey===localKey&&!access.local.some(g=>g.grantId===grant.grantId)?' · 本机未启用':'')
        revoke.textContent='撤销'; revoke.onclick=()=>void run(async()=>{await api('revoke',{grantId:grant.grantId});await devices()})
        line.append(caption,revoke);list.append(line)
      }
      select('controller').replaceChildren(...rows.filter(r=>r.publicKey!==localKey).map(r=>new Option(label(r.publicKey),r.publicKey)))
      select('display').replaceChildren(...access.displays.map(d=>new Option(d.name,d.id)))
      button('trust').disabled=!localKey || !select('controller').value || !select('display').value
    }
    const bound=!!localKey
    button('bind').disabled=bound
    button('bind').textContent=bound?'本机已绑定':'将本机绑定到账号'
    if (!rows.length) list.textContent='账号下还没有设备。可以先绑定这台电脑。'
    for (const row of rows) {
      const div=document.createElement('div'), label=document.createElement('span'), detail=document.createElement('small')
      div.className='device'
      label.textContent=row.name+(row.publicKey===ownKey?'（本机）':'')
      detail.textContent=[row.kind==='windows'?'Windows':'Android',row.deviceCode,row.online?'在线':'离线',
        row.lastSeenAt!==null?'最近在线 '+new Date(row.lastSeenAt).toLocaleString():''].filter(Boolean).join(' · ')
      label.append(detail); div.append(label)
      if (row.online && row.kind==='windows' && row.publicKey!==ownKey) {
        const select=document.createElement('button'); select.textContent='选择电脑'
        select.onclick=()=>{
          selectedKey=row.publicKey
          const g=access?.grants.find(g=>g.targetKey===row.publicKey&&g.controllerKey===localKey)
          show('oneClick',!!g);el<HTMLSelectElement>('permission').value='view'
          selected=row.deviceCode; input('pair').value=''; el('target').textContent='连接 '+row.name; show('connectRow',true); input('pair').focus()}
        div.append(select)
      }
      const unbind=document.createElement('button');unbind.textContent='解绑'
      unbind.onclick=()=>void run(async()=>{await api('unbind',{publicKey:row.publicKey});await devices();el('message').textContent='设备已解绑。'})
      div.append(unbind);list.append(div)
    }
    el('message').textContent=''
  }
  async function status() {
    const model=await api('status'); session(model.email)
    ownKey=model.publicKey
    el('thisDevice').textContent='本机　'+model.displayName+' · '+model.deviceCode
    if (model.email) await devices()
    else el('message').textContent=''
  }
  for (const next of ['login','register','reset'] as const) button(next+'Tab').onclick=()=>form(next)
  button('openHuman').onclick=()=>void run(async()=>{await api('human-page',{purpose:humanPurpose});el('message').textContent='在浏览器完成验证后，将凭证粘贴回来。'})
  button('send').onclick=()=>void run(async()=>{
    await api('code',{mode,email:input('email').value.trim(),invite:input('invite').value,humanProof:input('humanProof').value.trim()});clearHuman()
    el('message').textContent='如果邮箱符合条件，验证码将发送至邮箱，请同时检查垃圾邮件。'
  })
  button('submit').onclick=()=>void run(async()=>{
    const email=input('email').value.trim(), password=input('password').value
    if (mode==='login') {
      session(await api('login',{email,password,humanProof:input('humanProof').value.trim()}));clearHuman(); input('password').value=''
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
  button('trust').onclick=()=>void run(async()=>{await api('grant',{controllerKey:select('controller').value,displayId:select('display').value,permission:select('ceiling').value});await devices();el('message').textContent='授权已保存。'})
  button('pause').onclick=()=>void run(async()=>{
    await api('pause')
    if(!el('member').hidden) { try{await devices()}catch{/* Local access was successfully disabled even if offline. */} }
    el('message').textContent='本机免确认访问已停止。要恢复，请重新逐台授权。'
  })
  button('oneClick').onclick=()=>void run(async()=>{
    const permission=select('permission').value
    const grant=access?.grants.find(g=>g.targetKey===selectedKey && g.controllerKey===localKey)
    if(!grant || (permission==='control'&&grant.permission!=='control'))throw new Error('目标电脑没有授予此权限。')
    await api('trusted-connect',{targetKey:selectedKey,permission});el('message').textContent='正在使用设备授权连接。'
  })
  button('refresh').onclick=()=>void run(devices)
  button('bind').onclick=()=>void run(async()=>{await api('bind'); await devices(); el('message').textContent='本机已绑定。'})
  button('connect').onclick=()=>void run(async()=>{
    await api('connect',{deviceCode:selected,publicKey:selectedKey,pair:input('pair').value.trim(),permission:el<HTMLSelectElement>('permission').value})
    input('pair').value=''; el('message').textContent='请求已发送，请等待对方确认。'
  })
  void run(status)
})
