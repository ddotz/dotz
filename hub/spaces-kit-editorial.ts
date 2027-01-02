export const SPACE_EDITORIAL_CSS = `
@layer dotz-kit{
:root[data-paper="paper"]{
  --dz-bg:#f5f4ed;
  --dz-surface:#fbfaf5;
  --dz-surface-2:#ece9de;
  --dz-text:#1c2127;
  --dz-text-2:#3d4650;
  --dz-sub:#545d66;
  --dz-line:#dedbd0;
  --dz-line-2:#c7c3b5;
  --dz-accent:#2054b8;
  --dz-accent-soft:#e8eef9;
  color-scheme:light;
}
@media (prefers-color-scheme:dark){
  :root[data-paper="paper"]:not([data-theme="light"]){
    --dz-bg:#151411;
    --dz-surface:#1e1c18;
    --dz-surface-2:#292620;
    --dz-text:#f3f1ea;
    --dz-text-2:#d2cec3;
    --dz-sub:#a8a397;
    --dz-line:#333029;
    --dz-line-2:#49453c;
    --dz-accent:#7aa7ff;
    --dz-accent-soft:#1e293d;
    color-scheme:dark;
  }
}
:root[data-theme="dark"][data-paper="paper"]{
  --dz-bg:#151411;
  --dz-surface:#1e1c18;
  --dz-surface-2:#292620;
  --dz-text:#f3f1ea;
  --dz-text-2:#d2cec3;
  --dz-sub:#a8a397;
  --dz-line:#333029;
  --dz-line-2:#49453c;
  --dz-accent:#7aa7ff;
  --dz-accent-soft:#1e293d;
  color-scheme:dark;
}
:root[data-paper="paper"] .dz-title,:root[data-paper="paper"] .ed-h2,:root[data-paper="paper"] .ed-summary-body,:root[data-paper="paper"] .ed-callout-tx{font-family:Charter,Georgia,"Noto Serif KR","AppleMyungjo",serif}
.ed-wrap{max-width:1120px}
.ed-wrap .dz-head{padding-bottom:18px;margin-bottom:16px;border-bottom:1px solid var(--dz-line)}
.ed-wrap .dz-title{font-size:32px;line-height:1.26;letter-spacing:-.03em}
.ed-wrap .dz-sub{font-size:15px;line-height:1.55;color:var(--dz-text-2);max-width:34em;margin-top:8px}
.ed-eyebrow{font-size:12px;font-weight:700;color:var(--dz-sub);margin:0 0 8px;display:flex;align-items:center;gap:8px}
.ed-eyebrow-rule{width:24px;height:1.5px;background:var(--dz-line-2);display:inline-block}
.ed-meta{display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:13px;line-height:1.45;color:var(--dz-sub);padding-bottom:16px;margin-bottom:18px;border-bottom:1px solid var(--dz-line)}
.ed-meta:empty{display:none}
.ed-meta-item{display:inline-flex;align-items:center;gap:5px}
.ed-meta-item .dz-svg{width:14px;height:14px}
.ed-kpi-strip{margin-bottom:22px}
.ed-layout{display:grid;grid-template-columns:224px minmax(0,1fr);gap:36px;align-items:start}
.ed-toc-box{position:sticky;top:18px;padding:8px 0}
.ed-toc-sum{font-size:12px;font-weight:700;color:var(--dz-sub);cursor:pointer;list-style:none;padding:0 10px 8px;display:flex;align-items:center;justify-content:space-between}
.ed-toc-prog{height:2px;background:var(--dz-surface-2);border-radius:999px;margin:0 10px 10px;overflow:hidden}
.ed-toc-prog-bar{height:100%;background:var(--dz-accent);transform-origin:left center;transform:scaleX(0);transition:transform .2s ease-out}
.ed-toc-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.ed-toc-link{display:flex;align-items:baseline;gap:8px;padding:7px 10px;border-radius:6px;color:var(--dz-text-2);text-decoration:none;font-size:13px;line-height:1.45;overflow-wrap:anywhere;touch-action:manipulation}
.ed-toc-link[aria-current="true"]{background:var(--dz-accent-soft);color:var(--dz-accent);font-weight:700}
.ed-toc-num{font-family:var(--dz-mono);font-size:12px;color:var(--dz-sub);flex-shrink:0}
.ed-toc-link[aria-current="true"] .ed-toc-num{color:var(--dz-accent)}
.ed-doc{min-width:0;max-width:700px}
.ed-summary{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:22px 26px;margin-bottom:24px}
.ed-summary-kicker{font-size:12px;font-weight:700;color:var(--dz-sub);padding-bottom:10px;margin-bottom:12px;border-bottom:1px solid var(--dz-line);display:flex;align-items:center;justify-content:space-between}
.ed-summary-body{font-size:16px;line-height:1.8;color:var(--dz-text);max-width:30em;word-break:keep-all;overflow-wrap:break-word;text-wrap:pretty}
.ed-summary-body p{margin:0 0 10px}
.ed-summary-body p:last-child{margin-bottom:0}
.ed-sec{padding:26px 0;border-top:1px solid var(--dz-line);min-width:0}
.ed-sec:first-child{border-top:0;padding-top:4px}
.ed-sec-hd{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:14px}
.ed-sec-title{display:flex;align-items:baseline;gap:10px;min-width:0}
.ed-sec-num{font-family:var(--dz-mono);font-size:13px;font-weight:600;color:var(--dz-sub);flex-shrink:0}
.ed-h2{margin:0;font-size:21px;font-weight:700;line-height:1.34;letter-spacing:-.02em;text-wrap:balance;overflow-wrap:anywhere;color:var(--dz-text)}
.ed-prose{font-size:15px;line-height:1.8;color:var(--dz-text);max-width:30em;word-break:keep-all;overflow-wrap:break-word;text-wrap:pretty}
.ed-prose p{margin:0 0 13px}
.ed-prose p:last-child{margin-bottom:0}
.ed-prose ul{margin:8px 0 13px;padding-left:20px}
.ed-prose li{margin-bottom:6px}
.ed-callout{margin-top:16px;padding:15px 18px;border-radius:8px;background:var(--dz-surface-2);display:flex;align-items:flex-start;gap:10px;max-width:30em}
.ed-callout-q{font-family:Charter,Georgia,serif;font-size:22px;line-height:1.1;color:var(--dz-sub);flex-shrink:0}
.ed-callout-tx{font-size:14px;line-height:1.72;color:var(--dz-text);word-break:keep-all;overflow-wrap:break-word;text-wrap:pretty}
.ed-table-wrap{margin-top:16px;overflow-x:auto;max-width:100%}
.ed-table{width:100%;border-collapse:collapse;font-size:13px;line-height:1.5;font-variant-numeric:tabular-nums}
.ed-table th,.ed-table td{padding:10px 10px;border-bottom:1px solid var(--dz-line);text-align:left;vertical-align:top;overflow-wrap:anywhere}
.ed-table th{font-size:12px;font-weight:700;color:var(--dz-sub);border-bottom-color:var(--dz-line-2)}
.ed-chart{margin-top:16px;min-height:120px}
.ed-chart svg{display:block;width:100%;height:auto}
.ed-fig{margin:16px 0 0}
.ed-fig img{display:block;max-width:100%;height:auto;border-radius:8px;border:1px solid var(--dz-line)}
.ed-figcap{margin-top:6px;font-size:12px;line-height:1.45;color:var(--dz-sub)}
.ed-sources{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.ed-source-item{font-size:13px;line-height:1.55;color:var(--dz-text-2);display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;overflow-wrap:anywhere}
.ed-source-idx{font-family:var(--dz-mono);font-size:12px;color:var(--dz-sub)}
@media (hover:hover) and (pointer:fine){
  .ed-toc-link:hover:not([aria-current="true"]){background:var(--dz-surface-2);color:var(--dz-text)}
}
@media (max-width:920px){
  .ed-layout{grid-template-columns:1fr;gap:16px}
  .ed-toc-box{position:static;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:12px 14px}
  .ed-doc{max-width:none}
}
@media (pointer:coarse),(max-width:640px){
  .ed-toc-sum,.ed-toc-link{min-height:44px;display:flex;align-items:center}
  .ed-wrap .dz-title{font-size:24px}
  .ed-summary{padding:16px 18px}
}
}
@media print{
  @page{size:A4;margin:16mm}
  .ed-layout{display:block}
  .ed-toc-box,.ed-toc-prog{display:none!important}
  .ed-doc{max-width:none;border:0;padding:0}
  .ed-sec,.ed-callout,.ed-fig,.ed-table-wrap,.ed-summary{break-inside:avoid}
  .ed-h2{break-after:avoid}
}
`.trim();

export const SPACE_DECK_CSS = `
@layer dotz-kit{
:root[data-deck-theme="paper"]:not([data-theme="dark"]){
  --dz-bg:#f5f4ed;
  --dz-surface:#fbfaf5;
  --dz-surface-2:#ece9de;
  --dz-text:#1c2127;
  --dz-text-2:#3d4650;
  --dz-sub:#545d66;
  --dz-line:#dedbd0;
  --dz-line-2:#c7c3b5;
  --dz-accent:#2054b8;
  --dz-on-accent:#ffffff;
  --dz-accent-soft:#e8eef9;
  color-scheme:light;
}
:root[data-deck-theme="paper"] .dk-slide-title,:root[data-deck-theme="paper"] .dk-quote{font-family:Charter,Georgia,"Noto Serif KR","AppleMyungjo",serif}
:root[data-deck-theme="dark"]:not([data-theme="light"]){
  --dz-bg:#0d1017;
  --dz-surface:#141924;
  --dz-surface-2:#1e2534;
  --dz-text:#f4f6fb;
  --dz-text-2:#cbd3e1;
  --dz-sub:#98a4b8;
  --dz-line:#242d3e;
  --dz-line-2:#36435a;
  --dz-accent:#7aaeff;
  --dz-on-accent:#0b1220;
  --dz-accent-soft:rgba(122,174,255,.16);
  color-scheme:dark;
}
.dk-wrap{max-width:980px}
.dk-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:6px 10px}
.dk-nav{display:flex;align-items:center;gap:6px}
.dk-tools{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.dk-count{font-family:var(--dz-mono);font-size:13px;font-weight:700;color:var(--dz-text);min-width:56px;text-align:center}
.dk-kind-pill{font-size:12px;font-weight:600;color:var(--dz-sub);padding:2px 8px;border-radius:999px;background:var(--dz-surface-2)}
.dk-stage{width:100%;aspect-ratio:16/9;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:clamp(22px,4vw,56px) clamp(22px,4.8vw,64px) clamp(38px,5vw,60px);display:flex;flex-direction:column;justify-content:center;gap:clamp(12px,2vw,24px);overflow:hidden;position:relative;min-width:0}
.dk-slide-title{margin:0;font-size:clamp(22px,3vw,38px);font-weight:700;line-height:1.24;letter-spacing:-.025em;text-wrap:balance;overflow-wrap:anywhere;color:var(--dz-text)}
.dk-slide-sub{margin:0;font-size:clamp(13px,1.5vw,18px);line-height:1.58;color:var(--dz-sub);max-width:34em;overflow-wrap:anywhere;text-wrap:pretty}
.dk-cover{align-items:flex-start;justify-content:center}
.dk-cover-top{display:flex;align-items:center;gap:12px;margin-bottom:4px}
.dk-cover-rule{width:56px;height:2.5px;background:var(--dz-text);border-radius:2px}
.dk-cover-meta{font-family:var(--dz-mono);font-size:12px;font-weight:600;color:var(--dz-sub);padding:2px 9px;border-radius:999px;background:var(--dz-surface-2)}
.dk-cover .dk-slide-title{font-size:clamp(26px,4vw,48px);max-width:18ch;line-height:1.18}
.dk-section{align-items:center;text-align:center}
.dk-section-num{font-family:var(--dz-mono);font-size:15px;font-weight:700;color:var(--dz-sub);letter-spacing:.04em}
.dk-section-rule{width:40px;height:1.5px;background:var(--dz-line-2)}
.dk-bullets{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:0;font-size:clamp(14px,1.5vw,18px);line-height:1.58;max-width:34em;width:100%}
.dk-bullet-item{display:flex;align-items:baseline;gap:14px;padding:clamp(7px,1vw,11px) 0;border-bottom:1px solid var(--dz-line)}
.dk-bullet-item:last-child{border-bottom:0}
.dk-bullet-idx{font-family:var(--dz-mono);font-size:13px;font-weight:700;color:var(--dz-sub);min-width:24px;flex-shrink:0}
.dk-two{display:grid;grid-template-columns:1fr 1fr;gap:clamp(14px,2.2vw,28px);min-width:0;width:100%}
.dk-col{background:transparent;border:0;border-top:2px solid var(--dz-line-2);border-radius:0;padding:clamp(14px,2vw,22px) 4px 4px;min-width:0;overflow-wrap:anywhere;font-size:clamp(13px,1.35vw,16px);line-height:1.58;display:flex;flex-direction:column;gap:10px}
.dk-col-h{font-weight:700;font-size:clamp(14px,1.5vw,17px);color:var(--dz-text);padding-bottom:6px}
.dk-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:clamp(16px,2.4vw,28px);width:100%}
.dk-stat{background:transparent;border:0;border-top:2px solid var(--dz-line-2);border-radius:0;padding:clamp(16px,2.2vw,24px) 4px 4px;min-width:0;display:flex;flex-direction:column;gap:8px}
.dk-stat-v{font-size:clamp(20px,2.6vw,34px);font-weight:700;line-height:1.15;letter-spacing:-.03em;color:var(--dz-text);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.dk-stat-l{font-size:clamp(12px,1.25vw,14px);color:var(--dz-sub);font-weight:600;line-height:1.4}
.dk-quote-wrap{display:flex;flex-direction:column;align-items:center;gap:14px;max-width:30em;margin:0 auto}
.dk-quote-mark{font-family:Charter,Georgia,serif;font-size:40px;line-height:.8;color:var(--dz-line-2)}
.dk-quote{margin:0;font-size:clamp(18px,2.4vw,28px);line-height:1.5;font-weight:600;color:var(--dz-text);text-align:center;text-wrap:balance}
.dk-quote-rule{width:36px;height:1.5px;background:var(--dz-line-2)}
.dk-quote-by{font-size:clamp(12px,1.3vw,15px);color:var(--dz-sub);text-align:center;font-weight:600}
.dk-media{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;overflow:hidden}
.dk-media img{max-width:100%;max-height:100%;object-fit:contain;border-radius:8px;border:1px solid var(--dz-line)}
.dk-media svg{max-width:100%;max-height:100%;height:auto}
.dk-table-wrap{overflow:auto;max-width:100%}
.dk-stage-foot{position:absolute;left:clamp(22px,4.8vw,64px);right:clamp(22px,4.8vw,64px);bottom:14px;display:flex;align-items:center;gap:12px}
.dk-stage-prog{flex:1;height:3px;border-radius:999px;background:var(--dz-surface-2);overflow:hidden}
.dk-stage-prog-bar{height:100%;background:var(--dz-accent);border-radius:999px;transform-origin:left center;transition:transform .2s ease-out}
.dk-stage-num{font-family:var(--dz-mono);font-size:12px;color:var(--dz-sub);white-space:nowrap}
.dk-strip{display:flex;gap:10px;overflow-x:auto;padding:12px 2px 6px;margin-top:4px;touch-action:pan-y}
.dk-thumb{flex:0 0 172px;width:172px;height:102px;min-height:102px;background:var(--dz-surface);border:1.5px solid var(--dz-line);border-radius:8px;padding:9px 11px;text-align:left;cursor:pointer;display:flex;flex-direction:column;justify-content:space-between;gap:5px;color:var(--dz-text);font:inherit;overflow:hidden;touch-action:manipulation;user-select:none}
.dk-thumb[aria-current="true"]{border-color:var(--dz-accent);background:var(--dz-accent-soft)}
.dk-thumb-hd{display:flex;align-items:center;justify-content:space-between;gap:6px;width:100%}
.dk-thumb-n{font-family:var(--dz-mono);font-size:12px;font-weight:700;color:var(--dz-sub)}
.dk-thumb[aria-current="true"] .dk-thumb-n{color:var(--dz-accent)}
.dk-thumb-kind{font-size:12px;color:var(--dz-sub);white-space:nowrap}
.dk-thumb-t{font-size:12px;line-height:1.45;font-weight:600;color:var(--dz-text);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;width:100%}
.dk-thumb-viz{display:flex;align-items:center;gap:3px;height:6px;width:100%}
.dk-viz-bar{height:100%;border-radius:2px;background:var(--dz-line-2);display:block}
.dk-thumb[aria-current="true"] .dk-viz-bar{background:var(--dz-accent);opacity:.55}
.dk-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(196px,1fr));gap:10px;margin-top:10px}
.dk-grid[hidden],.dk-notes[hidden],.dk-strip[hidden],.dk-stage[hidden]{display:none!important}
.dk-grid .dk-thumb{flex:none;width:100%;height:112px;min-height:112px}
.dk-notes{margin-top:10px;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:14px 18px;font-size:14px;line-height:1.7;color:var(--dz-text-2);white-space:pre-wrap;overflow-wrap:anywhere;max-width:46em}
.dk-print-all{display:none}
:root[data-deck-fs="1"] body{overflow:hidden}
:root[data-deck-fs="1"] .dz-head,:root[data-deck-fs="1"] .dk-strip,:root[data-deck-fs="1"] .dk-grid{display:none!important}
:root[data-deck-fs="1"] .dk-wrap{position:fixed;inset:0;height:100dvh;max-width:none;padding:12px 20px 18px;background:var(--dz-bg);z-index:900;display:flex;flex-direction:column;gap:10px}
:root[data-deck-fs="1"] .dk-bar{margin-bottom:0;flex-shrink:0}
:root[data-deck-fs="1"] .dk-stage{flex:1;min-height:0;width:min(100%,calc((100dvh - 88px) * 16 / 9));max-height:100%;margin:auto}
@media (hover:hover) and (pointer:fine){
  .dk-thumb:hover:not([aria-current="true"]){border-color:var(--dz-line-2)}
}
@media (max-width:600px){
  .dk-stage{aspect-ratio:auto;min-height:270px;padding-bottom:44px}
  .dk-two{grid-template-columns:1fr}
  .dk-bar{padding:8px}
  .dk-thumb{flex:0 0 136px;width:136px;height:90px;min-height:90px;padding:8px 9px}
  .dk-kind-pill{display:none}
}
}
@media print{
  @page{size:13.333in 7.5in;margin:0}
  .dk-bar,.dk-stage,.dk-strip,.dk-grid,.dk-notes,.dz-head{display:none!important}
  .dk-wrap{max-width:none;padding:0;margin:0}
  .dk-print-all{display:block!important}
  .dk-print-slide{width:13.333in;height:7.5in;padding:.6in .75in;border:0;border-radius:0;break-after:page;page-break-after:always;display:flex;flex-direction:column;justify-content:center;gap:20px;background:#ffffff;color:#111827}
  .dk-print-slide:last-child{break-after:auto;page-break-after:auto}
}
`.trim();
