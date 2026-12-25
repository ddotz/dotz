export const SPACE_DESIGN_CSS = `
:root{
  --dz-bg:#f2f4f6;
  --dz-surface:#ffffff;
  --dz-surface-2:#eef1f5;
  --dz-text:#191f28;
  --dz-text-2:#4e5968;
  --dz-sub:#5f6976;
  --dz-line:#e5e8eb;
  --dz-line-2:#d1d6db;
  --dz-accent:#2762d4;
  --dz-on-accent:#ffffff;
  --dz-accent-soft:#eef3fc;
  --dz-ok:#047857;
  --dz-ok-soft:rgba(4,120,87,.10);
  --dz-warn:#9a4506;
  --dz-warn-soft:rgba(154,69,6,.10);
  --dz-err:#d82626;
  --dz-err-soft:rgba(216,38,38,.10);
  --dz-radius:12px;
  --dz-radius-ctl:8px;
  --dz-font:"SUIT Variable","Pretendard","Noto Sans KR",-apple-system,BlinkMacSystemFont,system-ui,"Apple SD Gothic Neo",sans-serif;
  --dz-mono:"JetBrains Mono",ui-monospace,"SF Mono",Menlo,Consolas,monospace;
  color-scheme:light;
}
@media (prefers-color-scheme:dark){
  :root:not([data-theme="light"]){
    --dz-bg:#111113;
    --dz-surface:#18181b;
    --dz-surface-2:#27272a;
    --dz-text:#f4f4f5;
    --dz-text-2:#d4d4d8;
    --dz-sub:#a1a1aa;
    --dz-line:#27272a;
    --dz-line-2:#3f3f46;
    --dz-accent:#60a5fa;
    --dz-on-accent:#0f172a;
    --dz-accent-soft:rgba(96,165,250,.16);
    --dz-ok:#34d399;
    --dz-ok-soft:rgba(52,211,153,.14);
    --dz-warn:#fbbf24;
    --dz-warn-soft:rgba(251,191,36,.14);
    --dz-err:#f87171;
    --dz-err-soft:rgba(248,113,113,.14);
    color-scheme:dark;
  }
}
:root[data-theme="dark"]{
  --dz-bg:#111113;
  --dz-surface:#18181b;
  --dz-surface-2:#27272a;
  --dz-text:#f4f4f5;
  --dz-text-2:#d4d4d8;
  --dz-sub:#a1a1aa;
  --dz-line:#27272a;
  --dz-line-2:#3f3f46;
  --dz-accent:#60a5fa;
  --dz-on-accent:#0f172a;
  --dz-accent-soft:rgba(96,165,250,.16);
  --dz-ok:#34d399;
  --dz-ok-soft:rgba(52,211,153,.14);
  --dz-warn:#fbbf24;
  --dz-warn-soft:rgba(251,191,36,.14);
  --dz-err:#f87171;
  --dz-err-soft:rgba(248,113,113,.14);
  color-scheme:dark;
}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--dz-bg);color:var(--dz-text);font-family:var(--dz-font);font-size:14px;line-height:1.55;font-variant-numeric:tabular-nums;word-break:keep-all;overflow-wrap:break-word;-webkit-font-smoothing:antialiased}
:root[data-readonly="1"] [data-edit-only]{display:none!important}
.dz-wrap{max-width:860px;margin:0 auto;padding:18px 16px 48px}
.dz-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.dz-head-main{flex:1 1 220px;min-width:0}
.dz-head-acts{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dz-title{margin:0;font-size:20px;font-weight:700;letter-spacing:-.02em;line-height:1.45;overflow-wrap:anywhere}
@media (max-width:560px){.dz-head{flex-direction:column;align-items:stretch}.dz-head-main{flex:none;width:100%}}
.dz-sub{margin:4px 0 0;font-size:13px;line-height:1.45;color:var(--dz-sub);overflow-wrap:anywhere}
.dz-card{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:14px 16px;margin-bottom:12px}
.dz-list{display:flex;flex-direction:column}
.dz-row{display:flex;align-items:center;gap:10px;padding:10px 2px;border-bottom:1px solid var(--dz-line);min-width:0}
.dz-row:last-child{border-bottom:0}
.dz-check{width:24px;height:24px;border-radius:6px;border:1.5px solid var(--dz-line-2);background:transparent;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;cursor:pointer;color:var(--dz-on-accent);font-size:12px;line-height:1;padding:0}
.dz-check[aria-checked="true"]{background:var(--dz-accent);border-color:var(--dz-accent)}
.dz-tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}
.dz-tab{border:1px solid transparent;background:var(--dz-surface-2);color:var(--dz-text-2);border-radius:999px;padding:7px 13px;font-size:13px;line-height:1.4;font-weight:600;cursor:pointer;min-height:36px}
.dz-tab[aria-selected="true"],.dz-tab.is-active{background:var(--dz-accent);color:var(--dz-on-accent)}
.dz-pill{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:2px 9px;font-size:12px;line-height:1.4;font-weight:600;background:var(--dz-surface-2);color:var(--dz-text-2);white-space:nowrap}
.dz-pill-ok{background:var(--dz-ok-soft);color:var(--dz-ok)}
.dz-pill-warn{background:var(--dz-warn-soft);color:var(--dz-warn)}
.dz-pill-err{background:var(--dz-err-soft);color:var(--dz-err)}
.dz-dot{display:inline-block;width:7px;height:7px;border-radius:50%;vertical-align:middle;margin-left:4px;background:var(--dz-sub)}
.dz-dot-ok{background:var(--dz-ok)}
.dz-dot-warn{background:var(--dz-warn)}
.dz-dot-err{background:var(--dz-err)}
.dz-kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-bottom:12px}
.dz-kpi{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:12px 14px;min-width:0}
.dz-kpi-val{font-size:20px;font-weight:700;letter-spacing:-.02em;line-height:1.3;overflow-wrap:anywhere}
.dz-kpi-lbl{font-size:12px;line-height:1.45;color:var(--dz-sub);margin-top:4px}
.dz-table{width:100%;border-collapse:collapse;font-size:13px;line-height:1.5}
.dz-table th,.dz-table td{padding:9px 8px;border-bottom:1px solid var(--dz-line);text-align:left;vertical-align:top;overflow-wrap:anywhere}
.dz-table th{color:var(--dz-sub);font-weight:600;font-size:12px}
.dz-input{width:100%;min-width:0;border:1px solid var(--dz-line-2);background:var(--dz-surface-2);color:var(--dz-text);border-radius:var(--dz-radius-ctl);padding:8px 11px;font:inherit;font-size:14px;line-height:1.45;outline:none}
.dz-input:focus{border-color:var(--dz-accent);background:var(--dz-surface)}
.dz-btn{border:1px solid var(--dz-line-2);border-radius:var(--dz-radius-ctl);padding:8px 13px;font:inherit;font-size:13px;line-height:1.4;font-weight:600;cursor:pointer;background:var(--dz-surface);color:var(--dz-text);display:inline-flex;align-items:center;justify-content:center;gap:5px;white-space:nowrap;min-height:36px}
.dz-btn-primary{background:var(--dz-accent);border-color:var(--dz-accent);color:var(--dz-on-accent)}
.dz-btn-ghost{background:transparent;border-color:transparent;color:var(--dz-sub);padding:6px 10px}
.dz-inline-edit{cursor:text;border-radius:6px;padding:1px 3px;margin:-1px -3px}
.dz-inline-input{width:100%;border:1px solid var(--dz-accent);background:var(--dz-surface);color:var(--dz-text);border-radius:6px;padding:4px 8px;font:inherit;font-size:14px;line-height:1.45;outline:none}
@media (hover:hover){
  .dz-btn:hover{opacity:.88}
  .dz-btn-ghost:hover{background:var(--dz-surface-2);color:var(--dz-text);opacity:1}
  .dz-inline-edit:hover{background:var(--dz-surface-2)}
}
@media (pointer:coarse),(max-width:640px){
  .dz-btn,.dz-tab{min-height:44px;padding:10px 14px}
  .dz-check{min-width:44px;min-height:44px;width:44px;height:44px;border-color:transparent;background:transparent;position:relative}
  .dz-check::before{content:"";width:20px;height:20px;border-radius:6px;border:1.5px solid var(--dz-line-2);position:absolute;inset:0;margin:auto}
  .dz-check[aria-checked="true"]{background:transparent;border-color:transparent}
  .dz-check[aria-checked="true"]::before{background:var(--dz-accent);border-color:var(--dz-accent)}
  .dz-check-glyph{position:relative;z-index:1}
  .dz-input,.dz-inline-input{font-size:16px;min-height:44px}
}
.dz-empty{text-align:center;color:var(--dz-sub);padding:26px 12px;font-size:13px;line-height:1.5}
.dz-diff{display:inline-flex;align-items:baseline;gap:6px;flex-wrap:wrap}
.dz-old,.dz-arr{color:var(--dz-sub);font-size:13px;font-weight:500}
.dz-old{text-decoration:line-through}
.dz-new{color:var(--dz-text);font-weight:700}
.dz-progress{height:7px;border-radius:999px;background:var(--dz-surface-2);overflow:hidden;margin:8px 0 4px}
.dz-bar{height:100%;background:var(--dz-accent);border-radius:999px;transition:transform .2s ease;transform-origin:left center}
.dz-toast{position:fixed;left:50%;bottom:18px;transform:translate(-50%,8px);opacity:0;pointer-events:none;background:var(--dz-text);color:var(--dz-bg);padding:9px 14px;border-radius:999px;font-size:13px;line-height:1.4;font-weight:600;z-index:9999;transition:opacity .18s ease,transform .18s ease;max-width:90vw;display:inline-flex;align-items:center;gap:10px;text-align:center}
.dz-toast.is-show{opacity:1;transform:translate(-50%,0)}
.dz-toast.has-act{pointer-events:auto}
.dz-toast-act{border:0;background:transparent;color:var(--dz-accent);font:inherit;font-weight:700;cursor:pointer;padding:2px 4px;text-decoration:underline}
:root:not([data-theme="dark"]) .dz-toast-act{color:#93c5fd}
@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{transition:none!important;animation:none!important;scroll-behavior:auto!important}
}
@media print{
  :root,:root[data-theme="dark"]{--dz-bg:#ffffff;--dz-surface:#ffffff;--dz-surface-2:#f4f5f7;--dz-text:#111827;--dz-text-2:#374151;--dz-sub:#4b5563;--dz-line:#d1d5db;--dz-line-2:#9ca3af;color-scheme:light}
  body{background:#ffffff!important;color:#111827!important}
  [data-no-print],.dz-toast,.dz-btn,[data-edit-only]{display:none!important}
  .dz-wrap{max-width:none;padding:0}
  .dz-card,.dz-kpi{break-inside:avoid;border-color:#d1d5db}
}
`.trim();

export const SPACE_KIT_HELPER_JS = `var toastEl=null,toastTimer=null;function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");}function toast(msg,opts){if(!document.body)return;if(!toastEl){toastEl=document.createElement("div");toastEl.className="dz-toast";document.body.appendChild(toastEl);}toastEl.textContent="";var span=document.createElement("span");span.textContent=String(msg||"");toastEl.appendChild(span);var hasAct=opts&&typeof opts.undo==="function";if(hasAct){var btn=document.createElement("button");btn.type="button";btn.className="dz-toast-act";btn.textContent=String(opts.undoLabel||"되돌리기");btn.addEventListener("click",function(){toastEl.className="dz-toast";try{opts.undo();}catch(err){void err;}});toastEl.appendChild(btn);}toastEl.className="dz-toast is-show"+(hasAct?" has-act":"");if(toastTimer)clearTimeout(toastTimer);toastTimer=setTimeout(function(){if(toastEl)toastEl.className="dz-toast";},hasAct?5000:2400);}function cloneObj(o){try{return JSON.parse(JSON.stringify(o||{}));}catch(err){void err;return {};}}function bind(renderFn){var cur={rev:0,data:{}},ready=false,prevSnap=null,inFlight=false,dirtyQueue=[];function paint(){if(typeof renderFn==="function"){try{renderFn(cur.data||{},cur);}catch(err){void err;}}}function emit(st){if(!st||typeof st!=="object")return;cur=st;ready=true;paint();}onState(emit);getState().then(emit,function(err){void err;});function runMutator(baseData,fn){var draft=cloneObj(baseData);var res=typeof fn==="function"?fn(draft):draft;return res&&typeof res==="object"&&!Array.isArray(res)?res:draft;}function flush(){if(inFlight||!dirtyQueue.length)return;inFlight=true;var batch=dirtyQueue.splice(0,dirtyQueue.length);var applyBatch=function(baseData){var d=cloneObj(baseData);for(var i=0;i<batch.length;i++)d=runMutator(d,batch[i].fn);return d;};var commit=function(st,canRetry){prevSnap=cloneObj(st.data||{});var next=applyBatch(st.data||{});var ops={replace:next};if(st.rev>0)ops.baseRev=st.rev;return patchState(ops).then(function(updated){emit(updated);return updated;},function(err){if(canRetry&&err&&err.conflict&&err.current){emit(err.current);return commit(err.current,false);}throw err;});};var start=!ready?getState().then(function(st){emit(st);return commit(st,true);}):commit(cur,true);start.then(function(updated){for(var i=0;i<batch.length;i++)batch[i].resolve(updated);},function(err){for(var i=0;i<batch.length;i++)batch[i].reject(err);}).finally(function(){inFlight=false;if(dirtyQueue.length)flush();});}function update(mutatorFn){if(isReadOnly()){toast("보기 전용 스페이스예요");return Promise.reject(new Error("read-only space"));}return new Promise(function(resolve,reject){dirtyQueue.push({fn:mutatorFn,resolve:resolve,reject:reject});flush();});}function undo(){if(!prevSnap)return Promise.resolve(cur);var snap=cloneObj(prevSnap);prevSnap=null;return update(function(){return snap;});}return {get:function(){return cur;},update:update,undo:undo,rerender:paint,isReadOnly:isReadOnly};}`;
