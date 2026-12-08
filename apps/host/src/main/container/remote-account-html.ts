export const remoteAccountHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'">
<title>豆角工具箱 · 账号与设备</title>
<style>
:root{color-scheme:light dark;--accent:#2860ca;--line:#ccd7e5;--mute:#4c5c70} @media(prefers-color-scheme:dark){:root{--accent:#8bb4ff;--line:#45566c;--mute:#b9c7da}}
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;padding:22px 26px;font:14px/1.5 system-ui,"Microsoft YaHei",sans-serif;background:Canvas;color:CanvasText}
h1{font-size:22px;margin:0}h2{font-size:17px;margin:12px 0 6px}p{margin:5px 0 12px;color:var(--mute)}button,input,select{font:inherit;color:inherit;background:Canvas;border:1px solid var(--line);padding:7px 10px;border-radius:7px}
button{cursor:pointer}button:disabled{opacity:.55;cursor:default}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
#origin{font-family:monospace;overflow-wrap:anywhere}section{border-top:1px solid var(--line);padding-top:8px;margin-top:14px}label{display:grid;gap:4px;margin:8px 0}nav,.actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:10px 0}.primary{background:#245bc2;color:white}
#message{min-height:25px;color:var(--accent);overflow-wrap:anywhere}.device{padding:8px 0;border-top:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:8px}.device span{overflow-wrap:anywhere}small{display:block;color:var(--mute)}
</style></head><body><h1>账号与设备</h1><p>当前账号服务　<strong id="origin"></strong><small>请先核对服务地址，再输入邮箱、密码或验证码。</small></p>
<button id="pause">停止本机全部免确认访问</button><p id="bootmsg" role="status">正在初始化账号窗口…</p><section id="guest"><nav><button id="loginTab">登录</button><button id="registerTab">注册</button><button id="resetTab">重设密码</button></nav>
<h2 id="formTitle">邮箱登录</h2>
<label>邮箱<input id="email" type="email" autocomplete="username" maxlength="254" required></label>
<label id="inviteRow" hidden>邀请码（服务要求时填写）<input id="invite" maxlength="512" autocomplete="off"></label>
<div id="codeRow" hidden><label>邮件验证码<input id="code" inputmode="numeric" maxlength="6" autocomplete="one-time-code"></label><button id="send">发送验证码</button></div>
<label><span id="pwLabel">密码</span><input id="password" type="password" autocomplete="current-password" maxlength="512"></label>
<div id="humanRow" hidden><p>本次操作需要验证。在浏览器完成后，将一次性凭证粘贴到这里，再重新提交。</p>
<button id="openHuman">打开当前服务的验证页</button><label>人机验证凭证<input id="humanProof" maxlength="24" autocomplete="off" spellcheck="false"></label></div>
<button class="primary" id="submit">登录</button></section>
<section id="member" hidden><div class="actions"><strong id="user"></strong><button id="logout">退出登录</button></div>
<h2>我的设备</h2><p id="thisDevice"></p><div class="actions"><button id="bind">将本机绑定到账号</button><button id="refresh">刷新设备列表</button></div><div id="devices"></div>
<div id="connectRow" hidden><h2 id="target"></h2><label>对端临时配对码（如有）<input id="pair" inputmode="numeric" maxlength="6" autocomplete="off"></label>
<label>请求权限<select id="permission"><option value="view">仅查看</option><option value="control">查看及控制</option></select></label><p>连接前仍会要求双方确认本次会话。</p><button class="primary" id="connect">请求本次协助</button> <button id="oneClick" hidden>使用设备授权直接连接</button></div>
<section id="access" hidden><h2>受信设备</h2><p>只向你控制的设备授权。双方登录且本机解锁时，指定设备可以直接连接所选屏幕。文件和剪贴板始终关闭。</p>
<div id="trustList"></div><label>允许哪台设备连接本机<select id="controller"></select></label>
<label>共享显示器<select id="display"></select></label><label>最高权限<select id="ceiling"><option value="view">仅查看</option><option value="control">查看及键鼠控制</option></select></label>
<div class="actions"><button id="trust">授权此设备</button></div></section>
</section><p id="message" role="status" aria-live="polite"></p></body></html>`
