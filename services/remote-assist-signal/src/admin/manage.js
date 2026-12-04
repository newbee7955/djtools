'use strict'
const el=id=>document.getElementById(id), msg=text=>{el('status').textContent=text}
let csrf='',role='',view='accounts',offset=0,account=null,action=null,seq=0
const labels={disable:'禁用账号',enable:'恢复账号',unlock:'解除账号登录限流',reset:'发送密码重置邮件',signout:'强制退出账号',unbind:'解绑设备',revoke:'撤销免确认授权',terminate:'终止账号远控会话'}
const date=v=>v?new Date(v).toLocaleString():'—'
async function api(path,data){
 const r=await fetch('/api/admin/'+path,{method:data?'POST':'GET',headers:{'Content-Type':'application/json','X-Doujiao-Admin':'1','X-CSRF-Token':csrf},body:data?JSON.stringify(data):undefined})
 if(r.status===401){
  lock()
  throw Error(path==='session'?'请输入管理员名称和密码。':path==='login'?'管理员名称或密码不正确。':'登录已过期，请重新登录。')
 }
 if(!r.ok)throw Error(({403:'权限不足或确认密码错误。',404:'未启用账号管理。',429:'尝试过于频繁，请稍后再试。',503:'服务暂不可用或数据已变化，请刷新后重试。'})[r.status]||'操作失败。')
 return r.json()
}
function lock(){++seq;csrf='';role='';account=null;action=null;clearInvite();el('invitePanel').hidden=true;el('list').replaceChildren();el('confirm').close();el('stepup').value='';el('console').hidden=true;el('logout').hidden=true;el('loginPanel').hidden=false}
function signed(s){csrf=s.csrf;role=s.role;clearInvite();el('invitePanel').hidden=role!=='manager';el('console').hidden=false;el('logout').hidden=false;el('loginPanel').hidden=true;msg(s.name+' · '+(role==='manager'?'管理员':'只读管理员'));return select('accounts')}
function run(fn){return async ev=>{ev?.preventDefault();try{await fn()}catch(e){msg(e.message)}}}
let inviteRequest=0,inviteTimer
function clearInvite(){
 ++inviteRequest;clearTimeout(inviteTimer);el('inviteValue').value='';el('inviteDetails').hidden=true;el('inviteStatus').textContent=''
 const show=el('showInvite');show.disabled=false;show.textContent='查看邀请码';show.setAttribute('aria-expanded','false')
}
el('showInvite').onclick=run(async()=>{
 if(!el('inviteDetails').hidden){clearInvite();return}
 const request=++inviteRequest,show=el('showInvite');show.disabled=true
 try{
  const {mode,code}=await api('invite',{})
  if(request!==inviteRequest||role!=='manager')return
  if(!code){el('inviteStatus').textContent=mode==='public'?'当前开放注册，无需邀请码。':mode==='closed'?'当前已关闭注册。':'尚未配置邀请码。';return}
  el('inviteValue').value=code;el('inviteDetails').hidden=false;show.textContent='隐藏邀请码';show.setAttribute('aria-expanded','true')
  el('inviteStatus').textContent='请只分享给受邀人。一分钟后自动隐藏。';inviteTimer=setTimeout(clearInvite,60000)
 }finally{if(request===inviteRequest)show.disabled=false}
})
el('copyInvite').onclick=run(async()=>{
 const input=el('inviteValue'),request=inviteRequest
 if(!input.value||role!=='manager')return
 try{await navigator.clipboard.writeText(input.value);if(request===inviteRequest)el('inviteStatus').textContent='邀请码已复制。'}
 catch{if(request===inviteRequest){input.focus();input.select();el('inviteStatus').textContent='已选中邀请码，请手动复制。'}}
})
document.addEventListener('visibilitychange',()=>{if(document.hidden)clearInvite()})
window.addEventListener('pagehide',clearInvite)
function button(title,fn){const b=document.createElement('button');b.type='button';b.textContent=title;b.onclick=run(fn);return b}
function command(op,id,target,description){return button(labels[op],()=>{action={action:op,id,target};el('detail').textContent=labels[op]+' · '+description;el('stepup').value='';el('confirm').showModal();el('stepup').focus()})}
function table(headers,rows){
 const t=document.createElement('table'),h=t.createTHead().insertRow()
 headers.forEach(v=>{const c=document.createElement('th');c.textContent=v;h.append(c)})
 const b=t.createTBody()
 for(const cells of rows){const row=b.insertRow();for(const data of cells){const c=row.insertCell();for(const v of Array.isArray(data)?data:[data]){if(v instanceof Node)c.append(v);else c.append(document.createTextNode(String(v??'—')))}}}
 if(!rows.length){const c=b.insertRow().insertCell();c.colSpan=headers.length;c.textContent='暂无记录'}
 return t
}
async function select(v){view=v;offset=0;await refresh()}
async function refresh(){
 const version=++seq, id=account?.id??'',query=new URLSearchParams({q:el('query').value,offset:String(offset),id})
 const data=await api(view+'?'+query);if(version!==seq)return
 el('search').hidden=view!=='accounts';el('pages').hidden=view==='devices';el('page').textContent='第 '+(1+Math.floor(offset/30))+' 页';el('back').disabled=offset===0;el('next').disabled=!data.more
 let result
 if(view==='accounts'){
   el('title').textContent='注册账号';result=[table(['邮箱','验证时间','账号状态','注册 / 最近登录','设备数','管理'],data.rows.map(a=>[a.email,date(a.verified_at),a.disabled_at?'已禁用':'正常',[date(a.created_at),' / ',date(a.last_login_at)],a.devices,[button('设备与授权',()=>{account=a;return select('devices')}),...(role==='manager'?[a.disabled_at?'enable':'disable','unlock','reset','signout'].map(op=>command(op,a.id,'',a.email)):[])]]))]
 }else if(view==='audit'){
   el('title').textContent='安全审计';result=[table(['时间','操作','结果','操作者','对象'],data.rows.map(a=>[date(a.created_at),a.action,a.outcome,a.actor,a.subject||a.email]))]
 }else{
   el('title').textContent=account.email+' 的设备与授权'
   const ops=(op,target,desc)=>role==='manager'?[command(op,account.id,target,desc)]:[]
   result=[button('返回账号列表',()=>select('accounts')),table(['设备','系统','设备码','状态','最近活动','操作'],data.devices.map(d=>[d.name,d.kind,d.device_code,d.online?'在线':'离线',date(d.lastSeenAt),ops('unbind',d.public_key,d.name)])),table(['已授权控制端','被控电脑','权限','操作'],data.grants.map(g=>[g.controller,g.target,g.permission==='control'?'键鼠控制':'仅查看',ops('revoke',g.id,g.controller+' → '+g.target)])),table(['账号会话','被控电脑','操作'],data.leases.map(l=>[l.controller,l.target,ops('terminate',l.id,l.controller+' → '+l.target)]))]
 }
 el('list').replaceChildren(...result)
}
el('accounts').onclick=run(()=>select('accounts'));el('audit').onclick=run(()=>select('audit'));el('search').onsubmit=run(()=>select('accounts'))
el('back').onclick=run(()=>{offset=Math.max(0,offset-30);return refresh()});el('next').onclick=run(()=>{offset+=30;return refresh()})
el('login').onsubmit=run(async()=>{const p=el('password').value;el('password').value='';await signed(await api('login',{name:el('name').value,password:p}))})
el('logout').onclick=run(async()=>{await api('logout',{});lock();msg('已退出管理。')})
el('cancel').onclick=()=>el('confirm').close();el('confirm').addEventListener('close',()=>{el('stepup').value='';action=null})
el('action').onsubmit=run(async()=>{const b=el('do');b.disabled=true;try{const payload={...action,password:el('stepup').value};el('stepup').value='';await api('action',payload);el('confirm').close();msg('操作已完成。');await refresh()}catch(e){el('confirm').close();throw e}finally{b.disabled=false}})
run(async()=>signed(await api('session')))()
