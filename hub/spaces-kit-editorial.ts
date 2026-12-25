export const SPACE_EDITORIAL_CSS = `
:root[data-paper="paper"]{
  --dz-bg:#f5f4ed;
  --dz-surface:#faf9f4;
  --dz-surface-2:#eceae0;
  --dz-text:#1f2429;
  --dz-text-2:#434b54;
  --dz-sub:#59636e;
  --dz-line:#dedbd0;
  --dz-line-2:#c7c3b5;
  --dz-accent:#2054b8;
  --dz-accent-soft:#e8eef9;
  color-scheme:light;
}
@media (prefers-color-scheme:dark){
  :root[data-paper="paper"]:not([data-theme="light"]){
    --dz-bg:#161513;
    --dz-surface:#1f1e1a;
    --dz-surface-2:#2a2823;
    --dz-text:#f3f1ea;
    --dz-text-2:#d2cec3;
    --dz-sub:#a7a295;
    --dz-line:#32302a;
    --dz-line-2:#47443c;
    --dz-accent:#7aa7ff;
    --dz-accent-soft:#1e293d;
    color-scheme:dark;
  }
}
:root[data-theme="dark"][data-paper="paper"]{
  --dz-bg:#161513;
  --dz-surface:#1f1e1a;
  --dz-surface-2:#2a2823;
  --dz-text:#f3f1ea;
  --dz-text-2:#d2cec3;
  --dz-sub:#a7a295;
  --dz-line:#32302a;
  --dz-line-2:#47443c;
  --dz-accent:#7aa7ff;
  --dz-accent-soft:#1e293d;
  color-scheme:dark;
}
:root[data-paper="paper"] .ed-title,:root[data-paper="paper"] .ed-h2{font-family:Charter,Georgia,"Noto Serif KR","AppleMyungjo",serif}
.ed-wrap{max-width:1080px}
.ed-layout{display:grid;grid-template-columns:220px minmax(0,1fr);gap:24px;align-items:start}
.ed-toc-box{position:sticky;top:16px;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:12px 14px}
.ed-toc-sum{font-size:13px;font-weight:700;color:var(--dz-text);cursor:pointer;list-style:none}
.ed-toc-list{list-style:none;margin:8px 0 0;padding:0;display:flex;flex-direction:column;gap:4px}
.ed-toc-link{display:block;padding:5px 8px;border-radius:6px;color:var(--dz-text-2);text-decoration:none;font-size:13px;line-height:1.45;overflow-wrap:anywhere}
@media (hover:hover){.ed-toc-link:hover{background:var(--dz-surface-2);color:var(--dz-text)}}
.ed-doc{min-width:0;max-width:600px}
.ed-meta{display:flex;gap:10px;flex-wrap:wrap;font-size:13px;color:var(--dz-sub);margin-top:6px}
.ed-summary{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:16px 18px;margin-bottom:16px;font-size:15px;line-height:1.7;color:var(--dz-text)}
.ed-summary p{margin:0;max-width:34em}
.ed-sec{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:18px 20px;margin-bottom:14px;min-width:0}
.ed-sec-hd{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:10px}
.ed-h2{margin:0;font-size:18px;font-weight:700;line-height:1.4;letter-spacing:-.015em;overflow-wrap:anywhere}
.ed-prose{font-size:15px;line-height:1.72;color:var(--dz-text);max-width:34em;overflow-wrap:anywhere}
.ed-prose p{margin:0 0 10px}
.ed-prose p:last-child{margin-bottom:0}
.ed-prose ul{margin:6px 0 10px;padding-left:20px}
.ed-prose li{margin-bottom:5px}
.ed-callout{margin-top:12px;padding:10px 14px;background:var(--dz-accent-soft);font-size:14px;line-height:1.65;color:var(--dz-text)}
.ed-table-wrap{margin-top:12px;overflow-x:auto;max-width:100%}
.ed-table{width:100%;border-collapse:collapse;font-size:13px;line-height:1.5;font-variant-numeric:tabular-nums}
.ed-table th,.ed-table td{padding:8px 10px;border-bottom:1px solid var(--dz-line);text-align:left;vertical-align:top;overflow-wrap:anywhere}
.ed-table th{font-size:12px;font-weight:700;color:var(--dz-sub);border-bottom-color:var(--dz-line-2)}
.ed-chart{margin-top:12px;min-height:120px}
.ed-chart svg{display:block;width:100%;height:auto}
.ed-fig{margin:12px 0 0}
.ed-fig img{display:block;max-width:100%;height:auto;border-radius:8px;border:1px solid var(--dz-line)}
.ed-figcap{margin-top:6px;font-size:12px;line-height:1.45;color:var(--dz-sub)}
.ed-sources{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.ed-source-item{font-size:13px;line-height:1.5;color:var(--dz-text-2);overflow-wrap:anywhere}
@media (max-width:960px){
  .ed-layout{grid-template-columns:1fr;gap:12px}
  .ed-toc-box{position:static}
  .ed-doc{max-width:none}
}
@media (pointer:coarse),(max-width:640px){
  .ed-toc-sum,.ed-toc-link{min-height:44px;display:flex;align-items:center}
}
@media print{
  @page{size:A4;margin:16mm}
  .ed-layout{display:block}
  .ed-toc-box{display:none!important}
  .ed-doc{max-width:none}
  .ed-sec,.ed-callout,.ed-fig,.ed-table-wrap{break-inside:avoid}
  .ed-h2{break-after:avoid}
}
`.trim();

export const SPACE_DECK_CSS = `
:root[data-deck-theme="paper"]{
  --dz-bg:#f5f4ed;
  --dz-surface:#faf9f4;
  --dz-surface-2:#eceae0;
  --dz-text:#1f2429;
  --dz-text-2:#434b54;
  --dz-sub:#59636e;
  --dz-line:#dedbd0;
  --dz-line-2:#c7c3b5;
  --dz-accent:#2054b8;
  --dz-accent-soft:#e8eef9;
  color-scheme:light;
}
:root[data-deck-theme="dark"]{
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
  color-scheme:dark;
}
.dk-wrap{max-width:1120px}
.dk-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px}
.dk-nav{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dk-count{font-size:13px;font-weight:700;color:var(--dz-text-2);min-width:56px;text-align:center}
.dk-stage{width:100%;aspect-ratio:16/9;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:clamp(14px,3.2vw,40px);display:flex;flex-direction:column;justify-content:center;gap:clamp(8px,1.5vw,18px);overflow:hidden;position:relative;min-width:0}
.dk-slide-title{margin:0;font-size:clamp(18px,2.8vw,34px);font-weight:700;line-height:1.28;letter-spacing:-.02em;overflow-wrap:anywhere}
.dk-slide-sub{margin:0;font-size:clamp(13px,1.5vw,18px);line-height:1.5;color:var(--dz-sub);overflow-wrap:anywhere}
.dk-cover{align-items:flex-start;justify-content:center}
.dk-cover .dk-slide-title{font-size:clamp(22px,3.6vw,44px)}
.dk-section{align-items:center;text-align:center}
.dk-bullets{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:clamp(5px,1vw,12px);font-size:clamp(13px,1.45vw,18px);line-height:1.5}
.dk-two{display:grid;grid-template-columns:1fr 1fr;gap:clamp(10px,2vw,24px);min-width:0}
.dk-col{background:var(--dz-surface-2);border:1px solid var(--dz-line);border-radius:10px;padding:clamp(10px,1.6vw,18px);min-width:0;overflow-wrap:anywhere;font-size:clamp(12px,1.35vw,16px);line-height:1.55}
.dk-col-h{font-weight:700;margin-bottom:6px;color:var(--dz-text)}
.dk-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;width:100%}
.dk-stat{background:var(--dz-surface-2);border:1px solid var(--dz-line);border-radius:10px;padding:clamp(10px,1.6vw,18px);min-width:0}
.dk-stat-v{font-size:clamp(18px,2.5vw,32px);font-weight:700;line-height:1.25;color:var(--dz-text)}
.dk-stat-l{font-size:clamp(12px,1.2vw,14px);color:var(--dz-sub);margin-top:4px}
.dk-quote{margin:0;padding:12px 16px;font-size:clamp(16px,2.2vw,26px);line-height:1.5;font-weight:600;color:var(--dz-text);text-align:center}
.dk-quote-by{font-size:clamp(12px,1.3vw,15px);color:var(--dz-sub);text-align:center}
.dk-media{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;overflow:hidden}
.dk-media img{max-width:100%;max-height:100%;object-fit:contain;border-radius:8px;border:1px solid var(--dz-line)}
.dk-media svg{max-width:100%;max-height:100%;height:auto}
.dk-table-wrap{overflow:auto;max-width:100%}
.dk-strip{display:flex;gap:8px;overflow-x:auto;padding:10px 2px 4px;margin-top:8px}
.dk-thumb{flex:0 0 132px;aspect-ratio:16/9;background:var(--dz-surface);border:1.5px solid var(--dz-line);border-radius:8px;padding:8px;text-align:left;cursor:pointer;display:flex;flex-direction:column;justify-content:space-between;color:var(--dz-text);font:inherit;overflow:hidden}
.dk-thumb[aria-current="true"]{border-color:var(--dz-accent);background:var(--dz-accent-soft)}
.dk-thumb-n{font-size:12px;font-weight:700;color:var(--dz-sub)}
.dk-thumb-t{font-size:12px;line-height:1.45;font-weight:600;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.dk-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:10px;margin-top:10px}
.dk-grid[hidden],.dk-notes[hidden],.dk-strip[hidden],.dk-stage[hidden]{display:none!important}
.dk-grid .dk-thumb{flex:none;width:100%;aspect-ratio:16/9}
.dk-notes{margin-top:10px;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:12px 14px;font-size:14px;line-height:1.6;color:var(--dz-text-2);white-space:pre-wrap;overflow-wrap:anywhere}
.dk-print-all{display:none}
@media (max-width:520px){
  .dk-stage{aspect-ratio:auto;min-height:240px}
  .dk-two{grid-template-columns:1fr}
}
@media print{
  @page{size:13.333in 7.5in;margin:0}
  .dk-bar,.dk-stage,.dk-strip,.dk-grid,.dk-notes,.dz-head{display:none!important}
  .dk-wrap{max-width:none;padding:0;margin:0}
  .dk-print-all{display:block!important}
  .dk-print-slide{width:13.333in;height:7.5in;padding:.55in .7in;border:0;border-radius:0;break-after:page;page-break-after:always;display:flex;flex-direction:column;justify-content:center;gap:18px;background:#ffffff;color:#111827}
  .dk-print-slide:last-child{break-after:auto;page-break-after:auto}
}
`.trim();
