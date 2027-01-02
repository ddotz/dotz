export const SPACE_DESIGN_CSS = `
@font-face{font-family:"SUIT Variable";font-weight:100 900;font-display:swap;src:url("https://cdn.jsdelivr.net/gh/sun-typeface/SUIT/fonts/variable/woff2/SUIT-Variable.woff2") format("woff2-variations")}
:root[data-readonly="1"] [data-edit-only]{display:none!important}
[hidden]{display:none!important}
@layer dotz-kit{
:root{
  --dz-bg:#f2f4f6;
  --dz-surface:#ffffff;
  --dz-surface-2:#eef1f5;
  --dz-tint:#eef3fc;
  --dz-text:#191f28;
  --dz-text-2:#4e5968;
  --dz-sub:#5f6976;
  --dz-line:#e5e8eb;
  --dz-line-2:#d1d6db;
  --dz-accent:#2762d4;
  --dz-on-accent:#ffffff;
  --dz-accent-soft:#eef3fc;
  --dz-ok:#047857;
  --dz-ok-soft:rgba(4,120,87,.11);
  --dz-warn:#9a4506;
  --dz-warn-soft:rgba(154,69,6,.11);
  --dz-err:#d82626;
  --dz-err-soft:rgba(216,38,38,.10);
  --dz-radius:12px;
  --dz-radius-ctl:8px;
  --dz-font:"SUIT Variable","Noto Sans KR",-apple-system,BlinkMacSystemFont,system-ui,"Apple SD Gothic Neo","Segoe UI",sans-serif;
  --dz-mono:"JetBrains Mono",ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;
  color-scheme:light;
}
:root[data-mood="commerce"]{--dz-tint:#eef3fc;--dz-accent:#1d4ed8;--dz-accent-soft:rgba(29,78,216,.10)}
:root[data-mood="travel"]{--dz-tint:#f6f3ed;--dz-accent:#0f766e;--dz-on-accent:#ffffff;--dz-accent-soft:rgba(15,118,110,.11)}
:root[data-mood="focus"]{--dz-tint:#f2f3f8;--dz-accent:#4338ca;--dz-on-accent:#ffffff;--dz-accent-soft:rgba(67,56,202,.10)}
:root[data-mood="library"]{--dz-bg:#f6f5f1;--dz-tint:#efede6;--dz-surface-2:#eceae2;--dz-line:#e3e0d6;--dz-line-2:#ccc8bc}
:root[data-mood="analytics"]{--dz-tint:#eef2f8}
@media (prefers-color-scheme:dark){
  :root:not([data-theme="light"]){
    --dz-bg:#111113;
    --dz-surface:#18181b;
    --dz-surface-2:#27272a;
    --dz-tint:#1e293b;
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
    --dz-warn-soft:rgba(251,191,36,.15);
    --dz-err:#f87171;
    --dz-err-soft:rgba(248,113,113,.15);
    color-scheme:dark;
  }
  :root:not([data-theme="light"])[data-mood="commerce"]{--dz-tint:#1e293b;--dz-accent:#60a5fa;--dz-on-accent:#0f172a}
  :root:not([data-theme="light"])[data-mood="travel"]{--dz-tint:#151a1c;--dz-accent:#2dd4bf;--dz-on-accent:#042f2e;--dz-accent-soft:rgba(45,212,191,.15)}
  :root:not([data-theme="light"])[data-mood="focus"]{--dz-tint:#161824;--dz-accent:#818cf8;--dz-on-accent:#0f172a;--dz-accent-soft:rgba(129,140,248,.16)}
  :root:not([data-theme="light"])[data-mood="library"]{--dz-bg:#111113;--dz-surface:#18181b;--dz-tint:#1e1f24;--dz-surface-2:#27272a;--dz-line:#27272a;--dz-line-2:#3f3f46}
  :root:not([data-theme="light"])[data-mood="analytics"]{--dz-tint:#182030}
}
:root[data-theme="dark"]{
  --dz-bg:#111113;
  --dz-surface:#18181b;
  --dz-surface-2:#27272a;
  --dz-tint:#1e293b;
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
  --dz-warn-soft:rgba(251,191,36,.15);
  --dz-err:#f87171;
  --dz-err-soft:rgba(248,113,113,.15);
  color-scheme:dark;
}
:root[data-theme="dark"][data-mood="commerce"]{--dz-tint:#1e293b;--dz-accent:#60a5fa;--dz-on-accent:#0f172a}
:root[data-theme="dark"][data-mood="travel"]{--dz-tint:#151a1c;--dz-accent:#2dd4bf;--dz-on-accent:#042f2e;--dz-accent-soft:rgba(45,212,191,.15)}
:root[data-theme="dark"][data-mood="focus"]{--dz-tint:#161824;--dz-accent:#818cf8;--dz-on-accent:#0f172a;--dz-accent-soft:rgba(129,140,248,.16)}
:root[data-theme="dark"][data-mood="library"]{--dz-bg:#111113;--dz-surface:#18181b;--dz-tint:#1e1f24;--dz-surface-2:#27272a;--dz-line:#27272a;--dz-line-2:#3f3f46}
:root[data-theme="dark"][data-mood="analytics"]{--dz-tint:#182030}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--dz-bg);color:var(--dz-text);font-family:var(--dz-font);font-size:14px;line-height:1.55;font-variant-numeric:tabular-nums;font-feature-settings:"cv11","ss01";word-break:keep-all;overflow-wrap:break-word;line-break:strict;text-wrap:pretty;-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent}
.dz-wrap{max-width:1160px;margin:0 auto;padding:20px 24px 48px}
.dz-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:16px;flex-wrap:wrap}
.dz-head-main{flex:1 1 220px;min-width:0}
.dz-head-acts{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dz-title{margin:0;font-size:22px;font-weight:700;letter-spacing:-.025em;line-height:1.35;text-wrap:balance;overflow-wrap:anywhere}
.dz-sub{margin:4px 0 0;font-size:13px;line-height:1.45;color:var(--dz-sub);overflow-wrap:anywhere}
:root[data-embed="1"] .dz-wrap{padding:12px 18px 36px}
:root[data-embed="1"] .dz-title{display:none}
:root[data-embed="1"] .dz-head{align-items:center;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid var(--dz-line)}
:root[data-embed="1"] .dz-head:not(:has(.dz-sub)):not(:has(.dz-head-acts > *)){display:none}
:root[data-embed="1"] .dz-head .dz-btn{height:32px;min-height:32px;padding:0 12px}
:root[data-embed="1"] .dz-sub{margin:0}
:root[data-embed="1"] .dz-head-main:not(:has(.dz-sub)){display:none}
@media (max-width:640px){.dz-wrap{padding:16px 16px 40px}:root[data-embed="1"] .dz-wrap{padding:12px 16px 32px}}
@media (max-width:560px){.dz-head{flex-direction:column;align-items:stretch}.dz-head-main{flex:none;width:100%}.dz-head-acts{width:100%}}
.dz-svg{width:16px;height:16px;flex-shrink:0;display:inline-block;vertical-align:middle}
.dz-card{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:16px 20px;margin-bottom:16px}
.dz-grid-2,.dz-grid-3,.dz-grid-4{display:grid;grid-auto-rows:1fr;align-items:stretch;gap:14px;margin-bottom:16px}
.dz-grid-2{grid-template-columns:repeat(2,minmax(0,1fr))}
.dz-grid-3{grid-template-columns:repeat(3,minmax(0,1fr))}
.dz-grid-4{grid-template-columns:repeat(4,minmax(0,1fr))}
.dz-grid-2>*,.dz-grid-3>*,.dz-grid-4>*{min-width:0;height:100%;margin-bottom:0;display:flex;flex-direction:column}
.dz-status-strip{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;padding:8px 14px;margin-bottom:14px;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius-ctl);font-size:12px;line-height:1.45;color:var(--dz-sub)}
.dz-status-more{width:100%}
.dz-status-more>summary{cursor:pointer;list-style:none;display:flex;align-items:center;justify-content:space-between;gap:8px;font-weight:600;color:var(--dz-text-2)}
.dz-status-more>summary::-webkit-details-marker{display:none}
.dz-status-more-body{margin-top:8px;padding-top:8px;border-top:1px solid var(--dz-line);display:flex;flex-direction:column;gap:6px}
.dz-panel-hd{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px;flex-wrap:wrap}
.dz-panel-title{margin:0;font-size:15px;font-weight:700;letter-spacing:-.01em;line-height:1.4;color:var(--dz-text)}
.dz-list{display:flex;flex-direction:column}
.dz-row{display:flex;align-items:center;gap:12px;min-height:44px;padding:10px 4px;border-bottom:1px solid var(--dz-line);min-width:0}
.dz-row:last-child{border-bottom:0}
.dz-check{width:22px;height:22px;border-radius:6px;border:1.5px solid var(--dz-line-2);background:transparent;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;cursor:pointer;color:var(--dz-on-accent);padding:0;touch-action:manipulation;user-select:none}
.dz-check .dz-svg{width:13px;height:13px;stroke-width:2.5}
.dz-check[aria-checked="true"]{background:var(--dz-accent);border-color:var(--dz-accent)}
.dz-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}
.dz-tab{border:1px solid var(--dz-line);background:var(--dz-surface);color:var(--dz-text-2);border-radius:var(--dz-radius-ctl);padding:0 12px;font:inherit;font-size:13px;line-height:1.4;font-weight:600;cursor:pointer;height:32px;min-height:32px;display:inline-flex;align-items:center;gap:6px;touch-action:manipulation;user-select:none}
.dz-tab[aria-selected="true"],.dz-tab.is-active{background:var(--dz-accent-soft);border-color:var(--dz-accent);color:var(--dz-accent)}
.dz-seg{display:inline-flex;align-items:center;background:var(--dz-surface-2);border:1px solid var(--dz-line);border-radius:var(--dz-radius-ctl);height:36px;padding:2px;gap:2px}
.dz-seg-btn{border:0;background:transparent;color:var(--dz-text-2);border-radius:6px;padding:0 10px;font:inherit;font-size:13px;line-height:1.4;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:5px;height:30px;min-height:30px;white-space:nowrap;touch-action:manipulation;user-select:none}
.dz-seg-btn[aria-selected="true"],.dz-seg-btn[aria-pressed="true"]{background:var(--dz-surface);color:var(--dz-text);box-shadow:0 1px 2px rgba(0,0,0,.06)}
.dz-pill{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:2px 9px;font-size:12px;line-height:1.45;font-weight:600;background:var(--dz-surface-2);color:var(--dz-text-2);white-space:nowrap}
.dz-pill .dz-svg{width:13px;height:13px}
.dz-pill-ok{background:var(--dz-ok-soft);color:var(--dz-ok)}
.dz-pill-warn{background:var(--dz-warn-soft);color:var(--dz-warn)}
.dz-pill-err{background:var(--dz-err-soft);color:var(--dz-err)}
.dz-dot{display:inline-block;width:8px;height:8px;border-radius:50%;vertical-align:middle;flex-shrink:0;background:var(--dz-sub)}
.dz-dot-ok{background:var(--dz-ok)}
.dz-dot-warn{background:var(--dz-warn)}
.dz-dot-err{background:var(--dz-err)}
.dz-dot-accent{background:var(--dz-accent)}
.dz-kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));grid-auto-rows:1fr;gap:10px;margin-bottom:14px}
.dz-kpi{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:14px 16px;min-width:0;display:flex;flex-direction:column;gap:4px}
.dz-kpi-val{font-size:22px;font-weight:700;letter-spacing:-.025em;line-height:1.25;overflow-wrap:anywhere}
.dz-kpi-lbl{font-size:12px;line-height:1.45;color:var(--dz-sub);display:flex;align-items:center;gap:6px}
.dz-table{width:100%;border-collapse:collapse;font-size:13px;line-height:1.5}
.dz-table th,.dz-table td{padding:10px 10px;border-bottom:1px solid var(--dz-line);text-align:left;vertical-align:top;overflow-wrap:anywhere}
.dz-table th{color:var(--dz-sub);font-weight:600;font-size:12px}
.dz-input,.dz-select{width:100%;min-width:0;border:1px solid var(--dz-line-2);background:var(--dz-bg);color:var(--dz-text);border-radius:var(--dz-radius-ctl);height:36px;padding:0 11px;font:inherit;font-size:14px;line-height:1.45;outline:none}
textarea.dz-input{height:auto;padding:8px 11px}
.dz-select{width:auto;background:var(--dz-surface) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%2357606a' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E") no-repeat right 10px center;appearance:none;-webkit-appearance:none;cursor:pointer;height:36px;padding:0 30px 0 12px;font-size:13px;font-weight:600}
:root[data-theme="dark"] .dz-select{background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%23a1a1aa' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E")}
.dz-input:focus,.dz-select:focus{border-color:var(--dz-accent);background:var(--dz-surface)}
.dz-btn{border:1px solid var(--dz-line-2);border-radius:var(--dz-radius-ctl);height:36px;min-height:36px;padding:0 12px;font:inherit;font-size:13px;line-height:1.4;font-weight:600;cursor:pointer;background:var(--dz-surface);color:var(--dz-text);display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;touch-action:manipulation;user-select:none}
.dz-btn-primary{background:var(--dz-accent);border-color:var(--dz-accent);color:var(--dz-on-accent)}
.dz-btn-ghost{background:transparent;border-color:transparent;color:var(--dz-sub);padding:0 10px}
.dz-btn-sm{height:28px;min-height:28px;padding:0 9px;font-size:12px;border-radius:6px}
.dz-icon-btn{width:32px;height:32px;border:0;border-radius:6px;background:transparent;color:var(--dz-sub);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0;flex-shrink:0;touch-action:manipulation;user-select:none}
.dz-icon-btn:disabled{opacity:.35;cursor:default;pointer-events:none}
.dz-icon-btn[aria-pressed="true"]{color:var(--dz-accent)}
.dz-drawer{background:var(--dz-surface);border:1px solid var(--dz-line-2);border-radius:var(--dz-radius);padding:16px 18px;margin-bottom:14px}
.dz-drawer-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px}
.dz-drawer-title{font-size:14px;font-weight:700;color:var(--dz-text)}
.dz-drawer-acts{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}
.dz-inline-edit{cursor:text;border-radius:5px;padding:1px 3px;margin:-1px -3px}
.dz-inline-input{width:100%;border:1px solid var(--dz-accent);background:var(--dz-surface);color:var(--dz-text);border-radius:6px;padding:4px 8px;font:inherit;font-size:14px;line-height:1.45;outline:none}
.dz-empty{text-align:center;color:var(--dz-sub);padding:28px 14px;font-size:13px;line-height:1.55}
.dz-diff{display:inline-flex;align-items:baseline;gap:6px;flex-wrap:wrap}
.dz-old,.dz-arr{color:var(--dz-sub);font-size:13px;font-weight:500}
.dz-old{text-decoration:line-through}
.dz-new{color:var(--dz-text);font-weight:700}
.dz-progress,.dz-meter{height:6px;border-radius:999px;background:var(--dz-surface-2);overflow:hidden}
.dz-bar,.dz-meter-fill{height:100%;background:var(--dz-accent);border-radius:999px;transition:transform .2s ease-out;transform-origin:left center}
.dz-meter-ok{background:var(--dz-ok)}
.dz-meter-err{background:var(--dz-err)}
.dz-host-pill{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--dz-line);background:var(--dz-surface-2);color:var(--dz-text-2);border-radius:999px;padding:3px 10px;font:inherit;font-size:12px;line-height:1.4;font-weight:600;cursor:pointer;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;touch-action:manipulation}
.dz-host-pill .dz-svg{width:13px;height:13px;color:var(--dz-sub)}
.dz-toast{position:fixed;left:50%;bottom:18px;transform:translate(-50%,8px);opacity:0;pointer-events:none;background:var(--dz-text);color:var(--dz-bg);padding:9px 14px;border-radius:999px;font-size:13px;line-height:1.4;font-weight:600;z-index:9999;transition:opacity .18s ease-out,transform .18s ease-out;max-width:90vw;display:inline-flex;align-items:center;gap:10px;text-align:center}
.dz-toast.is-show{opacity:1;transform:translate(-50%,0)}
.dz-toast.has-act{pointer-events:auto}
.dz-toast-act{border:0;background:transparent;color:#1d4ed8;font:inherit;font-weight:700;cursor:pointer;padding:2px 4px;text-decoration:underline}
@media (prefers-color-scheme:light){:root:not([data-theme="dark"]) .dz-toast-act{color:#93c5fd}}
:root[data-theme="light"] .dz-toast-act{color:#93c5fd}

.tr-hero{background:var(--dz-tint);display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.tr-ring-wrap{display:flex;align-items:center;gap:14px;min-width:0}
.tr-ring{position:relative;width:56px;height:56px;flex-shrink:0;display:grid;place-items:center}
.tr-ring svg{width:56px;height:56px;transform:rotate(-90deg)}
.tr-ring-bg{fill:none;stroke:var(--dz-line-2);stroke-width:5}
.tr-ring-fg{fill:none;stroke:var(--dz-accent);stroke-width:5;stroke-linecap:round}
.tr-ring-pct{position:absolute;font-size:12px;font-weight:700;color:var(--dz-text)}
.tr-stat-main{font-size:19px;font-weight:700;letter-spacing:-.02em;line-height:1.3;color:var(--dz-text)}
.tr-stat-sub{font-size:13px;color:var(--dz-sub);margin-top:3px}
.tr-quick{display:grid;grid-template-columns:1fr 128px 144px auto;gap:8px;align-items:center;padding:12px 14px}
.tr-main{flex:1;min-width:0;overflow-wrap:anywhere}
.tr-text{font-size:14px;font-weight:600;line-height:1.45;color:var(--dz-text)}
.tr-done{text-decoration:line-through;color:var(--dz-sub);font-weight:500}
.tr-note{font-size:12px;line-height:1.5;color:var(--dz-sub);margin-top:4px;overflow-wrap:anywhere}
.tr-meta{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;font-size:12px;color:var(--dz-sub);align-items:center}
.tr-row-acts{display:flex;align-items:center;gap:4px;flex-shrink:0}
.tr-board{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;align-items:start}
.tr-col{min-width:0;display:flex;flex-direction:column;gap:10px}
.tr-col-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 2px 10px;border-bottom:1.5px solid var(--dz-line-2)}
.tr-col-t{margin:0;font-size:14px;font-weight:700;color:var(--dz-text);display:flex;align-items:center;gap:7px}
.tr-col-stack{display:flex;flex-direction:column;gap:10px}
.tr-card{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:14px 15px;display:flex;flex-direction:column;gap:8px;min-width:0}
.tr-card-acts{display:flex;align-items:center;justify-content:space-between;gap:6px;padding-top:8px;border-top:1px solid var(--dz-line);margin-top:2px}
.tr-stage-grp{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.tr-stage-btn{border:1px solid var(--dz-line);background:var(--dz-bg);color:var(--dz-text-2);border-radius:6px;padding:4px 8px;font:inherit;font-size:12px;line-height:1.35;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;min-height:28px;touch-action:manipulation;user-select:none}
.tr-stage-btn .dz-svg{width:13px;height:13px}
.tr-col-empty{border:1px dashed var(--dz-line-2);border-radius:var(--dz-radius);padding:20px 12px;text-align:center;color:var(--dz-sub);font-size:12px}

.pl-cover{background:var(--dz-tint);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:20px;margin-bottom:16px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.25fr);gap:20px;align-items:center}
.pl-cov-blk{min-width:0;display:flex;flex-direction:column;gap:8px}
.pl-cov-bud{border-left:1px solid var(--dz-line);padding-left:20px}
.pl-cov-eyebrow{font-size:12px;font-weight:600;color:var(--dz-sub);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.pl-cov-lead{font-size:22px;font-weight:700;letter-spacing:-.025em;line-height:1.25;color:var(--dz-text)}
.pl-cov-val{font-size:16px;font-weight:700;letter-spacing:-.015em;line-height:1.35;color:var(--dz-text);display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}
.pl-cov-sub{font-size:12px;color:var(--dz-sub);font-weight:500}
.pl-seg-bar{display:flex;height:8px;border-radius:999px;background:var(--dz-surface-2);overflow:hidden;gap:2px}
.pl-seg-slice{height:100%;background:var(--dz-accent);min-width:4px}
.pl-seg-slice:nth-child(even){opacity:.62}
.pl-seg-slice:nth-child(3n){opacity:.42}
.pl-seg-legend{display:flex;gap:10px;flex-wrap:wrap;font-size:12px;color:var(--dz-sub)}
.pl-layout{display:grid;grid-template-columns:260px minmax(0,1fr);gap:16px;align-items:start}
.pl-rail-nav{position:sticky;top:16px;display:flex;flex-direction:column;gap:6px;min-width:0}
.pl-day-btn{width:100%;text-align:left;border:1px solid var(--dz-line);background:var(--dz-surface);color:var(--dz-text);border-radius:var(--dz-radius);padding:12px;font:inherit;cursor:pointer;display:flex;flex-direction:column;gap:4px;touch-action:manipulation;user-select:none}
.pl-day-btn[aria-selected="true"]{border-color:var(--dz-accent);background:var(--dz-accent-soft);color:var(--dz-accent)}
.pl-day-top{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:14px;font-weight:700;line-height:1.45}
.pl-day-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--dz-sub)}
.pl-day-btn[aria-selected="true"] .pl-day-meta{color:var(--dz-text-2);opacity:1}
.pl-add-day{justify-content:center;border-style:dashed;color:var(--dz-sub);font-weight:600;flex-direction:row;align-items:center;gap:6px;padding:10px 12px;font-size:13px}
.pl-main{min-width:0;margin-bottom:0}
.pl-timeline{display:flex;flex-direction:column}
.pl-stop{display:grid;grid-template-columns:56px 28px minmax(0,1fr) auto;gap:10px;align-items:start;position:relative;padding:12px 0;border-bottom:1px solid var(--dz-line)}
.pl-stop:last-child{border-bottom:0}
.pl-time{font-family:var(--dz-mono);font-size:13px;font-weight:700;color:var(--dz-text);padding-top:2px;white-space:nowrap}
.pl-rail{display:flex;flex-direction:column;align-items:center;align-self:stretch;position:relative}
.pl-rail::after{content:"";width:1.5px;flex:1;background:var(--dz-line-2);margin-top:6px;min-height:16px}
.pl-stop:last-child .pl-rail::after{display:none}
.pl-node{border-radius:50%}
.pl-body{min-width:0;padding-top:1px}
.pl-title{font-size:14px;font-weight:600;line-height:1.45;color:var(--dz-text)}
.pl-done{text-decoration:line-through;color:var(--dz-sub);font-weight:500}
.pl-meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:5px;font-size:12px;color:var(--dz-sub)}
.pl-loc{display:inline-flex;align-items:center;gap:4px}
.pl-loc .dz-svg{width:13px;height:13px}
.pl-stop-acts{display:flex;align-items:center;gap:2px;flex-shrink:0}
.pl-form-grid{display:grid;grid-template-columns:92px 1fr 140px 110px;gap:8px}

.cp-verdict{background:var(--dz-tint);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:16px 20px;margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.cp-verdict-left{display:flex;flex-direction:column;gap:5px;min-width:0;flex:1 1 240px}
.cp-verdict-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.cp-verdict-name{font-size:20px;font-weight:700;letter-spacing:-.025em;line-height:1.3;color:var(--dz-text)}
.cp-verdict-note{font-size:13px;color:var(--dz-sub);margin:0;line-height:1.5}
.cp-verdict-right{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.cp-verdict-price{font-size:16px;font-weight:700;color:var(--dz-text)}
.cp-ring{position:relative;display:grid;place-items:center;flex-shrink:0}
.cp-ring svg{transform:rotate(-90deg)}
.cp-ring-bg{fill:none;stroke:var(--dz-line-2)}
.cp-ring-fg{fill:none;stroke:var(--dz-ok);stroke-linecap:round}
.cp-ring-lg{width:62px;height:62px}
.cp-ring-lg svg{width:62px;height:62px}
.cp-ring-lg .cp-ring-val{font-size:15px;font-weight:700;color:var(--dz-text);position:absolute}
.cp-ring-sm{width:46px;height:46px}
.cp-ring-sm svg{width:46px;height:46px}
.cp-ring-sm .cp-ring-val{font-size:13px;font-weight:700;color:var(--dz-text);position:absolute}
.cp-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:14px}
.cp-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.cp-chip{border:1px solid var(--dz-line);background:var(--dz-surface);color:var(--dz-text-2);border-radius:999px;height:32px;min-height:32px;padding:0 12px;font:inherit;font-size:13px;line-height:1.4;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:5px;touch-action:manipulation;user-select:none}
.cp-chip[aria-pressed="true"]{background:var(--dz-accent);border-color:var(--dz-accent);color:var(--dz-on-accent)}
.cp-sort-wrap{display:flex;align-items:center;gap:6px;margin-left:auto}
.cp-sort-wrap .dz-select{height:32px}
.cp-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));grid-auto-rows:1fr;gap:14px;margin-bottom:14px}
.cp-card{background:var(--dz-surface);border-radius:var(--dz-radius);padding:18px;border:1px solid var(--dz-line);display:flex;flex-direction:column;gap:12px;min-width:0}
.cp-card.is-picked{border:1.5px solid var(--dz-accent)}
.cp-top{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;min-width:0}
.cp-top-info{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1}
.cp-name{font-weight:700;font-size:16px;line-height:1.35;letter-spacing:-.015em;min-width:0;overflow-wrap:anywhere;color:var(--dz-text)}
.cp-badges{display:flex;gap:5px;flex-wrap:wrap}
.cp-price-row{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding-bottom:10px;border-bottom:1px solid var(--dz-line)}
.cp-price{font-size:21px;font-weight:700;letter-spacing:-.025em;line-height:1.25;color:var(--dz-text)}
.cp-score-row{display:flex;flex-direction:column;gap:5px}
.cp-score-hd{display:flex;justify-content:space-between;font-size:12px;color:var(--dz-sub);font-weight:600}
.cp-sec{display:flex;flex-direction:column;gap:6px}
.cp-sec-lbl{font-size:12px;font-weight:700;color:var(--dz-sub)}
.cp-pts{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:5px;font-size:13px;line-height:1.45}
.cp-pt{display:flex;align-items:flex-start;gap:7px;border-radius:6px;padding:2px 4px;margin:0 -4px}
.cp-pt.is-hit{background:var(--dz-accent-soft);font-weight:600;color:var(--dz-text)}
.cp-pt.is-dim{opacity:.52}
.cp-pt .dz-svg{width:14px;height:14px;margin-top:2px;flex-shrink:0}
.cp-pt-pro .dz-svg{color:var(--dz-ok)}
.cp-pt-con .dz-svg{color:var(--dz-err)}
.cp-note{font-size:13px;line-height:1.55;color:var(--dz-text-2);margin:0;padding-top:6px;border-top:1px solid var(--dz-line)}
.cp-foot{display:flex;align-items:center;gap:6px;margin-top:auto;padding-top:10px;border-top:1px solid var(--dz-line)}
.cp-matrix-wrap{overflow-x:auto;max-width:100%}
.cp-matrix{width:100%;border-collapse:collapse;font-size:13px;line-height:1.5;min-width:520px}
.cp-matrix th,.cp-matrix td{padding:11px 12px;border-bottom:1px solid var(--dz-line);text-align:left;vertical-align:top}
.cp-matrix thead th{font-size:14px;font-weight:700;color:var(--dz-text);border-bottom-color:var(--dz-line-2)}
.cp-matrix th:first-child{position:sticky;left:0;background:var(--dz-surface);z-index:1;width:88px;font-size:12px;font-weight:600;color:var(--dz-sub);white-space:nowrap;border-right:1px solid var(--dz-line)}
.cp-form-grid{display:grid;grid-template-columns:1fr 120px 90px 1fr;gap:8px}
.cp-form-grid .cp-span2{grid-column:span 2}

.rs-toolbar{display:flex;flex-direction:column;gap:10px;margin-bottom:14px}
.rs-search-row{display:flex;align-items:center;gap:8px;height:36px;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:0 12px}
.rs-search-row .dz-svg{color:var(--dz-sub)}
.rs-search-in{border:0;background:transparent;color:var(--dz-text);font:inherit;font-size:14px;flex:1;min-width:0;outline:none;padding:0;height:100%}
.rs-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-auto-rows:1fr;gap:12px}
.rs-card{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:16px 18px;display:flex;flex-direction:column;gap:10px;min-width:0}
.rs-card.is-pinned{border-color:var(--dz-line-2)}
.rs-hd{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.rs-title{font-size:16px;font-weight:700;line-height:1.4;letter-spacing:-.015em;color:var(--dz-text);overflow-wrap:anywhere}
.rs-acts{display:flex;align-items:center;gap:2px;flex-shrink:0}
.rs-sum{margin:0;font-size:14px;line-height:1.62;color:var(--dz-text-2);max-width:44ch}
.rs-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:auto;padding-top:4px}
.rs-tags-row{display:flex;gap:5px;flex-wrap:wrap}
.rs-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.rs-form-grid textarea{grid-column:1/-1;min-height:76px;resize:vertical}

.db-kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));grid-auto-rows:1fr;gap:10px;margin-bottom:14px}
.db-kpi{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:15px 16px;min-width:0;display:flex;flex-direction:column;gap:6px}
.db-kpi-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.db-kpi-lbl{font-size:12px;font-weight:600;color:var(--dz-sub);overflow-wrap:anywhere}
.db-kpi-val{font-size:24px;font-weight:700;letter-spacing:-.025em;line-height:1.2;color:var(--dz-text)}
.db-kpi-sub{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--dz-sub)}
.db-chart-svg{display:block;width:100%;height:auto}
.db-item-row{display:flex;align-items:center;gap:10px;min-height:44px;padding:10px 2px;border-bottom:1px solid var(--dz-line);min-width:0}
.db-item-row:last-child{border-bottom:0}
.db-item-main{flex:1;min-width:0}
.db-item-title{font-size:14px;font-weight:600;color:var(--dz-text);line-height:1.4}
.db-detail{font-size:13px;color:var(--dz-sub);margin-top:2px;line-height:1.45}
.db-item-right{display:flex;align-items:center;gap:8px;flex-shrink:0}
.db-time{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--dz-sub);white-space:nowrap}
.db-time .dz-svg{width:13px;height:13px}

@media (hover:hover) and (pointer:fine){
  .dz-btn:hover{opacity:.88}
  .dz-btn-ghost:hover,.dz-icon-btn:hover{background:var(--dz-surface-2);color:var(--dz-text);opacity:1}
  .dz-tab:hover:not([aria-selected="true"]),.cp-chip:hover:not([aria-pressed="true"]),.pl-day-btn:hover:not([aria-selected="true"]),.tr-stage-btn:hover{border-color:var(--dz-line-2);color:var(--dz-text)}
  .dz-host-pill:hover{border-color:var(--dz-line-2);color:var(--dz-text)}
  .dz-inline-edit:hover{background:var(--dz-surface-2)}
}
@media (max-width:860px){
  .dz-grid-3,.dz-grid-4{grid-template-columns:repeat(2,minmax(0,1fr))}
  .pl-cover{grid-template-columns:1fr;gap:14px}
  .pl-cov-bud{border-left:0;border-top:1px solid var(--dz-line);padding-left:0;padding-top:14px}
  .pl-layout{grid-template-columns:1fr}
  .pl-rail-nav{position:static;flex-direction:row;flex-wrap:wrap}
  .pl-day-btn{width:auto;flex:1 1 130px}
  .tr-board{grid-template-columns:1fr}
}
@media (max-width:680px){
  .rs-grid{grid-template-columns:1fr}
  .pl-form-grid{grid-template-columns:1fr 1fr}
  .cp-form-grid{grid-template-columns:1fr}
  .cp-form-grid .cp-span2{grid-column:auto}
}
@media (max-width:640px){
  .dz-grid-2,.dz-grid-3,.dz-grid-4{grid-template-columns:1fr;grid-auto-rows:auto}
  .dz-grid-2>*,.dz-grid-3>*,.dz-grid-4>*{height:auto}
  .tr-hero{padding:12px 14px;gap:10px}
  .tr-card{padding:12px 14px}
  .tr-quick{grid-template-columns:1fr 1fr;padding:10px 12px}
  .tr-quick input:first-child,.tr-quick button{grid-column:1/-1}
  .rs-form-grid{grid-template-columns:1fr}
  .pl-stop{grid-template-columns:52px 46px minmax(0,1fr);gap:6px;padding:10px 0}
  .pl-rail::after{margin-top:-6px}
  .pl-stop-acts{grid-column:1/-1;justify-content:flex-end}
  .cp-grid{grid-template-columns:1fr}
}
@media (pointer:coarse),(max-width:640px){
  .dz-btn,.dz-tab,.dz-seg-btn,.dz-host-pill,.cp-chip,.tr-stage-btn{min-height:46px;min-width:46px;padding:10px 14px}
  .pl-day-btn{min-height:46px;min-width:46px}
  .dz-icon-btn{width:46px;height:46px;min-width:46px;min-height:46px}
  .dz-check{min-width:46px;min-height:46px;width:46px;height:46px;border-color:transparent;background:transparent;position:relative}
  .dz-check::before{content:"";width:22px;height:22px;border-radius:6px;border:1.5px solid var(--dz-line-2);position:absolute;inset:0;margin:auto}
  .dz-check.pl-node::before{border-radius:50%}
  .dz-check[aria-checked="true"]{background:transparent;border-color:transparent}
  .dz-check[aria-checked="true"]::before{background:var(--dz-accent);border-color:var(--dz-accent)}
  .dz-check .dz-svg{position:relative;z-index:1}
  .dz-input,.dz-inline-input,.rs-search-in{font-size:16px;min-height:46px}
  .dz-select{font-size:16px;height:46px;min-height:46px;min-width:46px;padding:10px 32px 10px 14px}
}
@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{transition:none!important;animation:none!important;scroll-behavior:auto!important}
}
}
@media print{
  :root,:root[data-theme="dark"],:root[data-paper="paper"],:root[data-deck-theme="dark"]{--dz-bg:#ffffff;--dz-surface:#ffffff;--dz-surface-2:#f4f5f7;--dz-layer:#f4f5f7;--dz-tint:#f4f5f7;--dz-text:#111827;--dz-text-2:#374151;--dz-text-3:#4b5563;--dz-sub:#4b5563;--dz-line:#d1d5db;--dz-line-2:#9ca3af;--dz-accent:#2762d4;--dz-on-accent:#ffffff;--dz-accent-soft:#eef3fc;--dz-ok:#047857;--dz-ok-soft:rgba(4,120,87,.11);--dz-warn:#9a4506;--dz-warn-soft:rgba(154,69,6,.11);--dz-err:#d82626;--dz-err-soft:rgba(216,38,38,.10);color-scheme:light}
  body{background:#ffffff!important;color:#111827!important}
  :root[data-embed="1"] .dz-title{display:block}
  :root[data-embed="1"] .dz-head-main:not(:has(.dz-sub)){display:block}
  [data-no-print],.dz-toast,.dz-btn,.dz-icon-btn,.dz-drawer,[data-edit-only],.st-drawer-backdrop,.st-filter-bar,.dz-seg,.dz-tabs,.cp-toolbar{display:none!important}
  .dz-wrap{max-width:none;padding:0}
  .dz-card,.dz-kpi,.cp-card,.rs-card,.db-kpi,.tr-card,.pl-cover{break-inside:avoid;border-color:#d1d5db}
}
`.trim();

export const SPACE_KIT_HELPER_JS = `var toastEl=null,toastTimer=null;function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");}function toast(msg,opts){if(!document.body)return;if(!toastEl){toastEl=document.createElement("div");toastEl.className="dz-toast";document.body.appendChild(toastEl);}toastEl.textContent="";var span=document.createElement("span");span.textContent=String(msg||"");toastEl.appendChild(span);var hasAct=opts&&typeof opts.undo==="function";if(hasAct){var btn=document.createElement("button");btn.type="button";btn.className="dz-toast-act";btn.textContent=String(opts.undoLabel||"되돌리기");btn.addEventListener("click",function(){toastEl.className="dz-toast";try{opts.undo();}catch(err){void err;}});toastEl.appendChild(btn);}toastEl.className="dz-toast is-show"+(hasAct?" has-act":"");if(toastTimer)clearTimeout(toastTimer);toastTimer=setTimeout(function(){if(toastEl)toastEl.className="dz-toast";},hasAct?5000:2400);}function cloneObj(o){try{return JSON.parse(JSON.stringify(o||{}));}catch(err){void err;return {};}}function bind(renderFn){var cur={rev:0,data:{}},ready=false,prevSnap=null,inFlight=false,dirtyQueue=[];function paint(){if(typeof renderFn==="function"){try{renderFn(cur.data||{},cur);}catch(err){void err;}}}function emit(st){if(!st||typeof st!=="object")return;cur=st;ready=true;paint();}onState(emit);getState().then(emit,function(err){void err;});function runMutator(baseData,fn){var draft=cloneObj(baseData);var res=typeof fn==="function"?fn(draft):draft;return res&&typeof res==="object"&&!Array.isArray(res)?res:draft;}function flush(){if(inFlight||!dirtyQueue.length)return;inFlight=true;var batch=dirtyQueue.splice(0,dirtyQueue.length);var applyBatch=function(baseData){var d=cloneObj(baseData);for(var i=0;i<batch.length;i++)d=runMutator(d,batch[i].fn);return d;};var commit=function(st,canRetry){prevSnap=cloneObj(st.data||{});var next=applyBatch(st.data||{});var ops={replace:next};if(st.rev>0)ops.baseRev=st.rev;return patchState(ops).then(function(updated){emit(updated);return updated;},function(err){if(canRetry&&err&&err.conflict&&err.current){emit(err.current);return commit(err.current,false);}throw err;});};var start=!ready?getState().then(function(st){emit(st);return commit(st,true);}):commit(cur,true);start.then(function(updated){for(var i=0;i<batch.length;i++)batch[i].resolve(updated);},function(err){for(var i=0;i<batch.length;i++)batch[i].reject(err);}).finally(function(){inFlight=false;if(dirtyQueue.length)flush();});}function update(mutatorFn){if(isReadOnly()){toast("보기 전용 스페이스예요");return Promise.reject(new Error("read-only space"));}return new Promise(function(resolve,reject){dirtyQueue.push({fn:mutatorFn,resolve:resolve,reject:reject});flush();});}function undo(){if(!prevSnap)return Promise.resolve(cur);var snap=cloneObj(prevSnap);prevSnap=null;return update(function(){return snap;});}return {get:function(){return cur;},update:update,undo:undo,rerender:paint,isReadOnly:isReadOnly};}`;
