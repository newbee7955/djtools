// The preload inserts all peer-supplied values as text and owns the decision buttons.
export const remoteDialogHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<style>
:root{color-scheme:light dark;--bg:#f5f7fb;--card:#fff;--text:#192840;--muted:#50637c;--border:#dce3ee;--brand:#235ccb;--tint:#e6efff;--good:#087558;--warn:#97500a}
@media(prefers-color-scheme:dark){:root{--bg:#101823;--card:#1a2637;--text:#f4f7ff;--muted:#bfccdc;--border:#35455b;--brand:#99baff;--tint:#213964;--good:#72dbbc;--warn:#ffd28a}}
*{box-sizing:border-box} [hidden]{display:none!important}
body{margin:0;font:14px/1.5 system-ui,"Microsoft YaHei",sans-serif;color:var(--text);background:var(--bg);display:flex;flex-direction:column;height:100vh}
main{overflow:auto;padding:22px 24px 18px;flex:1}
header,footer,.row{display:flex;align-items:center;gap:12px}
header{margin-bottom:16px}
svg{width:44px;height:44px;color:var(--brand);background:var(--tint);border-radius:13px;padding:10px;flex-shrink:0}
h1{font-size:20px;line-height:1.4;margin:0;letter-spacing:.2px}
#peer{font-weight:600;letter-spacing:.6px;overflow-wrap:anywhere;margin-top:3px;color:var(--muted)}
#verification{color:var(--warn);font-size:13px;margin:-4px 0 14px}
#verification:empty{display:none}#verification.verified{color:var(--good)}
.card,fieldset{border:1px solid var(--border);background:var(--card);border-radius:13px;padding:14px 16px;margin:0;min-width:0}
.row{justify-content:space-between;font-weight:600}.row+.row{margin-top:12px}
select,button{font:inherit;color:var(--text);border:1px solid var(--border);background:var(--card);padding:8px 12px;border-radius:8px}
select{width:72%;text-overflow:ellipsis}button{font-weight:600;min-width:88px;cursor:pointer}
button:hover{background:var(--tint)}button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid var(--brand);outline-offset:3px}
h2{font-size:14px;margin:16px 0 8px}h2 span{font-weight:400;color:var(--muted);font-size:12px;margin-left:8px}
#policies{display:grid;grid-template-columns:1fr 1fr;gap:12px}
fieldset{display:grid;gap:9px}fieldset strong{font-size:13px;color:var(--muted)}
fieldset label{display:flex;align-items:center;gap:9px;cursor:pointer;font-size:13px}
input{margin:0;width:16px;height:16px;accent-color:#245bcc}
label:has(input:disabled){cursor:default;color:var(--muted)}
footer{flex-wrap:wrap;justify-content:flex-end;padding:14px 24px;border-top:1px solid var(--border);background:var(--card)}
#allow{background:#235ac9;color:white;border-color:transparent;min-width:126px}
#allow:hover{background:#1748ac}#allow:disabled{background:var(--bg);color:var(--muted);border-color:var(--border);cursor:default}
#note{color:var(--muted);font-size:12px;margin-right:auto}
#detail{margin:0;line-height:1.8;color:var(--muted);overflow-wrap:anywhere}
@media(max-width:440px){main{padding:16px}#policies{grid-template-columns:1fr}footer{padding:12px 16px}#note{display:none}}
</style></head><body>
<main><header>
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="3"/><path d="M12 17v4M8 21h8M8 10l3 3 5-6"/></svg>
<div><h1 id="heading"></h1><div id="peer"></div></div></header>
<p id="detail" hidden></p>
<section id="grant"><p id="verification"></p>
<div class="card">
<label class="row">会话权限<select id="permission"><option value="view">仅查看屏幕</option></select></label>
<label class="row" id="displayRow" hidden>共享屏幕<select id="display"></select></label>
</div>
<h2>文件与剪贴板<span>可选，仅本次有效</span></h2><div id="policies"></div></section>
</main>
<footer><span id="note">超时将自动取消</span><button id="cancel" autofocus>取消</button><button id="allow" disabled>同意本次会话</button></footer>
</body></html>`
