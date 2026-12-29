export const SPACE_STUDIO_CSS = `
@layer dotz-kit{
.st-shell{display:grid;grid-template-columns:300px minmax(0,1fr);gap:16px;align-items:start}
.st-shell:not(:has(.st-sidebar)){grid-template-columns:minmax(0,1fr)}
.st-sidebar{position:sticky;top:16px;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:16px;display:flex;flex-direction:column;gap:16px;min-width:0}
.st-sidebar-title{margin:0;font-size:15px;font-weight:700;letter-spacing:-.01em;line-height:1.35;color:var(--dz-text);word-break:keep-all}
.st-stage{display:flex;flex-direction:column;gap:16px;min-width:0}
.st-hero{background:var(--dz-tint);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:20px 24px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;min-width:0}
.st-hero-main{display:flex;flex-direction:column;gap:8px;min-width:0;flex:1 1 240px}
.st-hero-title{margin:0;font-size:20px;font-weight:700;letter-spacing:-.025em;line-height:1.3;color:var(--dz-text);text-wrap:balance;word-break:keep-all;overflow-wrap:break-word}
.st-hero-sub{margin:0;font-size:13px;line-height:1.5;color:var(--dz-sub);text-wrap:pretty;word-break:keep-all;overflow-wrap:break-word}
.st-hero-aside{display:flex;align-items:center;gap:16px;flex-wrap:wrap;min-width:0}
.st-bento{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:16px;min-width:0}
.st-bento>*{min-width:0;margin-bottom:0}
.st-span-3{grid-column:span 3}
.st-span-4{grid-column:span 4}
.st-span-5{grid-column:span 5}
.st-span-6{grid-column:span 6}
.st-span-7{grid-column:span 7}
.st-span-8{grid-column:span 8}
.st-span-12{grid-column:span 12}
.st-slider-row{display:flex;flex-direction:column;gap:8px;min-width:0}
.st-slider-hd{display:flex;align-items:baseline;justify-content:space-between;gap:10px;min-width:0}
.st-slider-lbl{font-size:13px;font-weight:500;line-height:1.4;color:var(--dz-text-2);word-break:keep-all}
.st-slider-val{font-size:13px;font-weight:600;line-height:1.4;color:var(--dz-text);font-variant-numeric:tabular-nums;white-space:nowrap}
.st-slider-hint{font-size:12px;line-height:1.45;color:var(--dz-sub);display:flex;justify-content:space-between;gap:8px}
.st-range,.st-slider-row input[type="range"]{width:100%;margin:0;height:28px;background:transparent;cursor:pointer;appearance:none;-webkit-appearance:none;touch-action:manipulation;accent-color:var(--dz-accent)}
.st-range::-webkit-slider-runnable-track,.st-slider-row input[type="range"]::-webkit-slider-runnable-track{height:6px;border-radius:999px;background:var(--dz-surface-2);border:1px solid var(--dz-line)}
.st-range::-webkit-slider-thumb,.st-slider-row input[type="range"]::-webkit-slider-thumb{-webkit-appearance:none;width:18px;height:18px;border-radius:50%;background:var(--dz-accent);border:2px solid var(--dz-surface);margin-top:-7px}
.st-range::-moz-range-track,.st-slider-row input[type="range"]::-moz-range-track{height:6px;border-radius:999px;background:var(--dz-surface-2);border:1px solid var(--dz-line)}
.st-range::-moz-range-thumb,.st-slider-row input[type="range"]::-moz-range-thumb{width:18px;height:18px;border-radius:50%;background:var(--dz-accent);border:2px solid var(--dz-surface)}
.st-range:focus-visible,.st-slider-row input[type="range"]:focus-visible{outline:2px solid var(--dz-accent);outline-offset:2px;border-radius:6px}
.st-calc-card{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:16px 18px;display:flex;flex-direction:column;gap:8px;min-width:0;text-align:left;color:var(--dz-text);font:inherit;transition:opacity .16s ease-out,transform .16s ease-out}
button.st-calc-card,[role="button"].st-calc-card{cursor:pointer;touch-action:manipulation;user-select:none}
.st-calc-card.is-active,.st-calc-card[aria-pressed="true"],.st-calc-card[aria-selected="true"]{border:1.5px solid var(--dz-accent);background:var(--dz-accent-soft)}
.st-calc-title{font-size:15px;font-weight:700;line-height:1.35;color:var(--dz-text);text-wrap:balance;word-break:keep-all}
.st-calc-sub{font-size:13px;line-height:1.5;color:var(--dz-sub);margin:0;text-wrap:pretty;word-break:keep-all}
.st-calc-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:auto;padding-top:8px;border-top:1px solid var(--dz-line);font-size:12px;color:var(--dz-sub);font-variant-numeric:tabular-nums}
.st-metric-lg{font-size:28px;font-weight:700;letter-spacing:-.03em;line-height:1.2;color:var(--dz-text);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.st-metric-lbl{font-size:12px;font-weight:600;line-height:1.45;color:var(--dz-sub);word-break:keep-all}
.st-metric-sub{font-size:13px;line-height:1.45;color:var(--dz-text-2);font-variant-numeric:tabular-nums}
.st-svg-bar,.st-svg-spark{display:block;width:100%;max-width:100%;height:auto}
.st-donut-layout{display:flex;align-items:center;gap:18px;flex-wrap:wrap;min-width:0}
.st-svg-donut{display:block;flex:0 0 auto;max-width:100%;height:auto}
.st-donut-legend{flex:1 1 160px;min-width:0;display:flex;flex-direction:column;gap:8px;list-style:none;margin:0;padding:0;font-variant-numeric:tabular-nums}
.st-donut-row{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:13px;line-height:1.45;min-width:0}
.st-donut-left{display:flex;align-items:center;gap:8px;min-width:0}
.st-donut-swatch{width:10px;height:10px;border-radius:3px;flex-shrink:0}
.st-donut-lbl{color:var(--dz-text);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.st-donut-val{color:var(--dz-sub);font-weight:600;white-space:nowrap;flex-shrink:0}
.st-empty{padding:20px 12px;text-align:center;font-size:13px;color:var(--dz-sub)}
.st-kpi-strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);overflow:hidden;margin-bottom:14px}
.st-kpi-item{padding:12px 16px;min-width:0;display:flex;flex-direction:column;gap:3px;border-right:1px solid var(--dz-line)}
.st-kpi-item:last-child{border-right:0}
.st-kpi-label{font-size:11.5px;font-weight:600;color:var(--dz-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.st-kpi-val{font-size:20px;font-weight:700;letter-spacing:-.025em;line-height:1.25;color:var(--dz-text);font-variant-numeric:tabular-nums}
.st-kpi-sub{font-size:11.5px;color:var(--dz-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.st-section-hd{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin:20px 0 10px}
.st-section-title{margin:0;font-size:15px;font-weight:700;letter-spacing:-.015em;color:var(--dz-text)}
.st-section-meta{font-size:12px;color:var(--dz-sub);flex-shrink:0}
.st-filter-bar{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;margin-bottom:14px}
.st-filter-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.st-item-card{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:16px 18px;display:flex;flex-direction:column;gap:10px;min-width:0;height:100%;text-align:left;color:var(--dz-text);font:inherit;cursor:pointer;touch-action:manipulation;transition:border-color .16s ease-out,background-color .16s ease-out}
.st-item-hd{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;min-width:0}
.st-item-title{margin:0;font-size:16px;font-weight:700;letter-spacing:-.015em;line-height:1.35;color:var(--dz-text);text-wrap:balance;min-width:0}
.st-item-sub{font-size:12px;line-height:1.45;color:var(--dz-sub)}
.st-item-price{font-size:20px;font-weight:700;letter-spacing:-.025em;line-height:1.25;color:var(--dz-text);font-variant-numeric:tabular-nums}
.st-item-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.st-item-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;padding-top:10px;border-top:1px solid var(--dz-line);font-size:12px;color:var(--dz-sub)}
.st-kv-list{display:flex;flex-direction:column}
.st-kv-row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:9px 0;border-bottom:1px solid var(--dz-line);font-size:13px;line-height:1.5}
.st-kv-row:last-child{border-bottom:0}
.st-kv-k{color:var(--dz-sub);font-weight:600;flex:none}
.st-kv-v{color:var(--dz-text);text-align:right;min-width:0;overflow-wrap:break-word}
.st-drawer-backdrop{position:fixed;inset:0;z-index:80;background:rgba(17,17,19,.42);display:flex;justify-content:flex-end;align-items:stretch}
.st-drawer-backdrop[hidden]{display:none}
.st-drawer{width:min(440px,100%);height:100%;background:var(--dz-surface);border-left:1px solid var(--dz-line);display:flex;flex-direction:column;min-width:0;box-shadow:0 16px 48px rgba(0,0,0,.22)}
.st-drawer-hd{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 20px;border-bottom:1px solid var(--dz-line);flex:none}
.st-drawer-title{margin:0;font-size:17px;font-weight:700;letter-spacing:-.015em;line-height:1.35;color:var(--dz-text)}
.st-drawer-sub{margin:3px 0 0;font-size:12px;line-height:1.45;color:var(--dz-sub)}
.st-drawer-body{flex:1;min-height:0;overflow-y:auto;padding:16px 20px;display:flex;flex-direction:column;gap:14px}
.st-drawer-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding:12px 20px;border-top:1px solid var(--dz-line);flex:none}
@media (hover:hover) and (pointer:fine){
  button.st-calc-card:hover:not(.is-active):not([aria-pressed="true"]):not([aria-selected="true"]),[role="button"].st-calc-card:hover:not(.is-active):not([aria-pressed="true"]):not([aria-selected="true"]),.st-item-card:hover{border-color:var(--dz-line-2)}
}
@media (max-width:900px){
  .st-shell{grid-template-columns:minmax(0,1fr)}
  .st-sidebar{position:static}
  .st-span-3,.st-span-4,.st-span-5{grid-column:span 6}
  .st-span-7,.st-span-8{grid-column:span 12}
}
@media (max-width:640px){
  .st-hero{padding:16px}
  .st-bento{gap:12px}
  .st-span-3,.st-span-4,.st-span-5,.st-span-6,.st-span-7,.st-span-8,.st-span-12{grid-column:span 12}
  .st-metric-lg{font-size:24px}
  .st-drawer-backdrop{align-items:flex-end}
  .st-drawer{width:100%;height:88dvh;border-left:0;border-top:1px solid var(--dz-line);border-radius:16px 16px 0 0}
  .st-kpi-strip{grid-template-columns:repeat(2,minmax(0,1fr))}
  .st-kpi-item{border-right:0;border-bottom:1px solid var(--dz-line)}
  .st-kpi-item:nth-child(odd){border-right:1px solid var(--dz-line)}
  .st-kpi-item:last-child,.st-kpi-item:nth-last-child(2):nth-child(odd){border-bottom:0}
}
@media (pointer:coarse),(max-width:640px){
  .st-range,.st-slider-row input[type="range"]{min-height:44px;height:44px}
  .st-range::-webkit-slider-thumb,.st-slider-row input[type="range"]::-webkit-slider-thumb{width:24px;height:24px;margin-top:-9px}
  .st-range::-moz-range-thumb,.st-slider-row input[type="range"]::-moz-range-thumb{width:24px;height:24px}
  button.st-calc-card,[role="button"].st-calc-card{min-height:46px}
}
@media (prefers-reduced-motion:reduce){
  .st-calc-card{transition:none!important}
}
}
@media print{
  .st-drawer-backdrop,.st-filter-bar{display:none!important}
}
`.trim();

export const SPACE_STUDIO_JS = `(function(){
var PALETTE=["var(--dz-accent)","var(--dz-ok)","var(--dz-warn)","#6366f1","var(--dz-sub)"];
function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");}
function safeColor(c,fallback){
  var s=typeof c==="string"?c.trim():"";
  if(!s||/["'<>\\\\;{}]/.test(s)||/url\\s*\\(/i.test(s))return fallback;
  return s;
}
function fmtKRW(n){
  var v=Number(n);
  if(!isFinite(v))return "0원";
  var sign=v<0?"-":"";
  var abs=Math.round(Math.abs(v));
  if(abs>=100000000){
    var eok=Math.floor(abs/100000000);
    var remMan=Math.round((abs%100000000)/10000);
    if(remMan>=10000){eok+=1;remMan=0;}
    return sign+eok.toLocaleString("ko-KR")+"억"+(remMan>0?" "+remMan.toLocaleString("ko-KR")+"만":"")+"원";
  }
  if(abs>=10000&&abs%10000===0){
    return sign+(abs/10000).toLocaleString("ko-KR")+"만원";
  }
  return sign+abs.toLocaleString("ko-KR")+"원";
}
function fmtPct(n,digits){
  var v=Number(n);
  if(!isFinite(v))return "0%";
  if(typeof digits==="number"&&isFinite(digits)){
    var d=Math.max(0,Math.min(4,Math.floor(digits)));
    return v.toFixed(d)+"%";
  }
  var r=Math.round(v*10)/10;
  return (Math.abs(r-Math.round(r))<1e-9?String(Math.round(r)):r.toFixed(1))+"%";
}
function svgBar(items,opts){
  var list=Array.isArray(items)?items:[];
  if(!list.length)return '<div class="st-empty">표시할 항목이 없어요</div>';
  var o=opts&&typeof opts==="object"?opts:{};
  var w=Math.max(240,Number(o.width)||520);
  var barH=Math.max(6,Math.min(18,Number(o.barHeight)||10));
  var rowH=barH+28;
  var padY=4;
  var h=list.length*rowH+padY*2;
  var fmt=typeof o.format==="function"?o.format:function(v){return Number(v).toLocaleString("ko-KR");};
  var maxVal=typeof o.max==="number"&&isFinite(o.max)&&o.max>0?o.max:0;
  var clean=[];
  for(var i=0;i<list.length;i++){
    var raw=list[i]||{};
    var val=Number(raw.value);
    var safeVal=isFinite(val)?val:0;
    if(safeVal>maxVal)maxVal=safeVal;
    clean.push({label:String(raw.label==null?"":raw.label),value:safeVal,color:raw.color,format:raw.format,accent:!!raw.accent});
  }
  if(maxVal<=0)maxVal=1;
  var topIdx=0;
  for(var t=1;t<clean.length;t++){if(clean[t].value>clean[topIdx].value)topIdx=t;}
  var body=[];
  for(var j=0;j<clean.length;j++){
    var it=clean[j];
    var y=padY+j*rowH;
    var ratio=Math.max(0,Math.min(1,it.value/maxVal));
    var fillW=it.value>0?Math.max(4,Math.round(ratio*w)):0;
    var fillColor=safeColor(it.color,(it.accent||j===topIdx)?"var(--dz-accent)":"var(--dz-sub)");
    var valText=typeof it.format==="function"?String(it.format(it.value)):String(fmt(it.value));
    body.push('<g transform="translate(0,'+y+')">');
    body.push('<text x="0" y="13" fill="var(--dz-text)" font-size="12.5" font-weight="600">'+esc(it.label)+'</text>');
    body.push('<text x="'+w+'" y="13" text-anchor="end" fill="var(--dz-text-2)" font-size="12.5" font-weight="600">'+esc(valText)+'</text>');
    body.push('<rect x="0" y="20" width="'+w+'" height="'+barH+'" rx="'+Math.round(barH/2)+'" fill="var(--dz-surface-2)"/>');
    if(fillW>0)body.push('<rect x="0" y="20" width="'+fillW+'" height="'+barH+'" rx="'+Math.round(barH/2)+'" fill="'+fillColor+'"/>');
    body.push('</g>');
  }
  var aria=esc(o.title||"막대 차트");
  return '<svg class="st-svg-bar" viewBox="0 0 '+w+' '+h+'" role="img" aria-label="'+aria+'">'+body.join("")+'</svg>';
}
function svgDonut(slices,opts){
  var list=Array.isArray(slices)?slices:[];
  var o=opts&&typeof opts==="object"?opts:{};
  var size=Math.max(104,Math.min(260,Number(o.size)||148));
  var thick=Math.max(10,Math.min(30,Number(o.thickness)||18));
  var cx=size/2,cy=size/2,r=(size-thick)/2,circ=2*Math.PI*r;
  var fmt=typeof o.format==="function"?o.format:function(v){return Number(v).toLocaleString("ko-KR");};
  var clean=[],total=0;
  for(var i=0;i<list.length;i++){
    var raw=list[i]||{};
    var val=Number(raw.value);
    var safeVal=isFinite(val)&&val>0?val:0;
    total+=safeVal;
    clean.push({label:String(raw.label==null?"":raw.label),value:safeVal,color:safeColor(raw.color,PALETTE[i%PALETTE.length])});
  }
  var segs=['<circle cx="'+cx+'" cy="'+cy+'" r="'+r.toFixed(2)+'" fill="none" stroke="var(--dz-surface-2)" stroke-width="'+thick+'"/>'];
  var acc=0;
  if(total>0){
    for(var j=0;j<clean.length;j++){
      var s=clean[j];
      if(s.value<=0)continue;
      var len=(s.value/total)*circ;
      var off=-acc;
      acc+=len;
      segs.push('<circle cx="'+cx+'" cy="'+cy+'" r="'+r.toFixed(2)+'" fill="none" stroke="'+s.color+'" stroke-width="'+thick+'" stroke-dasharray="'+len.toFixed(2)+' '+circ.toFixed(2)+'" stroke-dashoffset="'+off.toFixed(2)+'" transform="rotate(-90 '+cx+' '+cy+')"/>');
    }
  }
  var cVal=o.centerValue!=null?String(o.centerValue):String(fmt(total));
  var cLbl=o.centerLabel!=null?String(o.centerLabel):"";
  var centerSvg=cLbl
    ?'<text x="'+cx+'" y="'+(cy-3)+'" text-anchor="middle" fill="var(--dz-text)" font-size="14" font-weight="700">'+esc(cVal)+'</text><text x="'+cx+'" y="'+(cy+13)+'" text-anchor="middle" fill="var(--dz-sub)" font-size="11">'+esc(cLbl)+'</text>'
    :'<text x="'+cx+'" y="'+(cy+5)+'" text-anchor="middle" fill="var(--dz-text)" font-size="14" font-weight="700">'+esc(cVal)+'</text>';
  var aria=esc(o.title||"비율 도넛 차트");
  var svg='<svg class="st-svg-donut" width="'+size+'" height="'+size+'" viewBox="0 0 '+size+' '+size+'" role="img" aria-label="'+aria+'">'+segs.join("")+centerSvg+'</svg>';
  if(!clean.length)return '<div class="st-donut-layout">'+svg+'<div class="st-empty">표시할 항목이 없어요</div></div>';
  var rows=[];
  for(var k=0;k<clean.length;k++){
    var item=clean[k];
    var pct=total>0?fmtPct((item.value/total)*100):"0%";
    rows.push('<li class="st-donut-row"><span class="st-donut-left"><span class="st-donut-swatch" style="background:'+item.color+'" aria-hidden="true"></span><span class="st-donut-lbl">'+esc(item.label)+'</span></span><span class="st-donut-val">'+esc(String(fmt(item.value)))+' ('+esc(pct)+')</span></li>');
  }
  return '<div class="st-donut-layout">'+svg+'<ul class="st-donut-legend">'+rows.join("")+'</ul></div>';
}
function svgSpark(values,opts){
  var raw=Array.isArray(values)?values:[];
  var o=opts&&typeof opts==="object"?opts:{};
  var w=Math.max(60,Number(o.width)||200);
  var h=Math.max(24,Number(o.height)||44);
  var pad=5;
  var color=safeColor(o.color,"var(--dz-accent)");
  var aria=esc(o.label||"추세 차트");
  var vals=[];
  for(var i=0;i<raw.length;i++){
    var n=Number(raw[i]);
    if(isFinite(n))vals.push(n);
  }
  if(!vals.length){
    var mid=(h/2).toFixed(1);
    return '<svg class="st-svg-spark" viewBox="0 0 '+w+' '+h+'" role="img" aria-label="'+aria+'"><line x1="'+pad+'" y1="'+mid+'" x2="'+(w-pad)+'" y2="'+mid+'" stroke="var(--dz-line-2)" stroke-width="1.5" stroke-dasharray="3 3"/></svg>';
  }
  if(vals.length===1){
    var my=(h/2).toFixed(1),mx=(w/2).toFixed(1);
    return '<svg class="st-svg-spark" viewBox="0 0 '+w+' '+h+'" role="img" aria-label="'+aria+'"><line x1="'+pad+'" y1="'+my+'" x2="'+(w-pad)+'" y2="'+my+'" stroke="'+color+'" stroke-width="2"/><circle cx="'+mx+'" cy="'+my+'" r="3" fill="'+color+'"/></svg>';
  }
  var minV=typeof o.min==="number"&&isFinite(o.min)?o.min:vals[0];
  var maxV=typeof o.max==="number"&&isFinite(o.max)?o.max:vals[0];
  for(var j=1;j<vals.length;j++){
    if(vals[j]<minV)minV=vals[j];
    if(vals[j]>maxV)maxV=vals[j];
  }
  var span=maxV-minV;
  var innerW=w-pad*2,innerH=h-pad*2;
  var pts=[];
  for(var k=0;k<vals.length;k++){
    var px=pad+(k/(vals.length-1))*innerW;
    var py=span===0?(h/2):(pad+innerH-((vals[k]-minV)/span)*innerH);
    pts.push(px.toFixed(1)+","+py.toFixed(1));
  }
  var last=pts[pts.length-1].split(",");
  var area="";
  if(o.fill!==false){
    var base=(h-pad).toFixed(1);
    area='<polygon points="'+pad+','+base+' '+pts.join(" ")+' '+(w-pad)+','+base+'" fill="'+color+'" fill-opacity="0.12"/>';
  }
  return '<svg class="st-svg-spark" viewBox="0 0 '+w+' '+h+'" role="img" aria-label="'+aria+'">'+area+'<polyline fill="none" stroke="'+color+'" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="'+pts.join(" ")+'"/><circle cx="'+last[0]+'" cy="'+last[1]+'" r="3" fill="'+color+'"/></svg>';
}
function bindSliders(root,onChange){
  var el=typeof root==="string"?document.querySelector(root):(root||document);
  if(!el||typeof el.querySelectorAll!=="function")return {values:function(){return {};},sync:function(){return {};},set:function(){},destroy:function(){}};
  var inputs=Array.prototype.slice.call(el.querySelectorAll('input[type="range"]'));
  var handlers=[];
  function keyOf(inp,idx){return inp.getAttribute("data-key")||inp.name||inp.id||("slider_"+idx);}
  function formatSlider(inp,val){
    var fmt=inp.getAttribute("data-fmt")||"";
    var unit=inp.getAttribute("data-unit")||"";
    if(fmt==="krw")return fmtKRW(val);
    if(fmt==="pct")return fmtPct(val);
    return Number(val).toLocaleString("ko-KR")+unit;
  }
  function updateOutput(inp,key,val){
    var out=null;
    if(/^[A-Za-z0-9_-]+$/.test(key)&&typeof el.querySelector==="function")out=el.querySelector('[data-out="'+key+'"]');
    if(!out&&typeof inp.closest==="function"){
      var row=inp.closest(".st-slider-row");
      if(row)out=row.querySelector(".st-slider-val");
    }
    if(out)out.textContent=formatSlider(inp,val);
  }
  function readAll(){
    var map={};
    for(var i=0;i<inputs.length;i++){
      var inp=inputs[i];
      var k=keyOf(inp,i);
      var v=Number(inp.value);
      var safe=isFinite(v)?v:0;
      map[k]=safe;
      updateOutput(inp,k,safe);
    }
    return map;
  }
  for(var i=0;i<inputs.length;i++){
    (function(inp,idx){
      var fn=function(){
        var vals=readAll();
        if(typeof onChange==="function")onChange(vals,keyOf(inp,idx),inp);
      };
      inp.addEventListener("input",fn);
      handlers.push({inp:inp,fn:fn});
    })(inputs[i],i);
  }
  readAll();
  return {
    values:readAll,
    sync:readAll,
    set:function(key,val){
      for(var j=0;j<inputs.length;j++){
        if(keyOf(inputs[j],j)===key){
          inputs[j].value=String(val);
          var vals=readAll();
          if(typeof onChange==="function")onChange(vals,key,inputs[j]);
          return vals;
        }
      }
      return readAll();
    },
    destroy:function(){
      for(var j=0;j<handlers.length;j++)handlers[j].inp.removeEventListener("input",handlers[j].fn);
    }
  };
}
function svgRange(items,opts){
  var list=Array.isArray(items)?items:[];
  if(!list.length)return '<div class="st-empty">표시할 항목이 없어요</div>';
  var o=opts&&typeof opts==="object"?opts:{};
  var w=Math.max(280,Number(o.width)||560);
  var barH=Math.max(8,Math.min(14,Number(o.barHeight)||10));
  var fmt=typeof o.format==="function"?o.format:function(v){return Number(v).toLocaleString("ko-KR");};
  var markersRaw=Array.isArray(o.markers)?o.markers:[];
  var maxVal=typeof o.max==="number"&&isFinite(o.max)&&o.max>0?o.max:0;
  var clean=[];
  for(var i=0;i<list.length;i++){
    var raw=list[i]||{};
    var val=Number(raw.value);
    var safeVal=isFinite(val)?val:0;
    if(safeVal>maxVal)maxVal=safeVal;
    clean.push({label:String(raw.label==null?"":raw.label),value:safeVal,sub:raw.sub==null?"":String(raw.sub),color:raw.color,format:raw.format});
  }
  var markers=[];
  for(var m=0;m<markersRaw.length;m++){
    var mk=markersRaw[m]||{};
    var mv=Number(mk.value);
    if(!isFinite(mv)||mv<=0)continue;
    if(mv>maxVal)maxVal=mv;
    markers.push({value:mv,label:String(mk.label||fmt(mv)),color:safeColor(mk.color,"var(--dz-warn)")});
  }
  if(maxVal<=0)maxVal=1;
  markers.sort(function(a,b){return a.value-b.value;});
  var topPad=4;
  var laneLastX=[-999,-999];
  var markerSvg=[];
  var lanesUsed=0;
  for(var k=0;k<markers.length;k++){
    var cur=markers[k];
    var mx=Math.max(4,Math.min(w-4,Math.round((cur.value/maxVal)*w)));
    var anchor=mx>w-76?"end":mx<76?"start":"middle";
    var midX=anchor==="start"?mx+44:anchor==="end"?mx-44:mx;
    var lane=0;
    if(Math.abs(midX-laneLastX[0])<96){lane=1;}
    laneLastX[lane]=midX;
    if(lane+1>lanesUsed)lanesUsed=lane+1;
    cur._x=mx;cur._anchor=anchor;cur._lane=lane;
  }
  if(markers.length)topPad=18*lanesUsed+8;
  var rowH=barH+28;
  var h=topPad+clean.length*rowH+6;
  for(var km=0;km<markers.length;km++){
    var mm=markers[km];
    var ly=13+mm._lane*17;
    markerSvg.push('<line x1="'+mm._x+'" y1="'+(topPad-2)+'" x2="'+mm._x+'" y2="'+(h-4)+'" stroke="'+mm.color+'" stroke-width="1.25" stroke-dasharray="3 3" opacity="0.75"/>');
    markerSvg.push('<text x="'+mm._x+'" y="'+ly+'" text-anchor="'+mm._anchor+'" fill="'+mm.color+'" font-size="11.5" font-weight="600">'+esc(mm.label)+'</text>');
  }
  var body=[];
  for(var j=0;j<clean.length;j++){
    var it=clean[j];
    var y=topPad+j*rowH;
    var ratio=Math.max(0,Math.min(1,it.value/maxVal));
    var fillW=it.value>0?Math.max(4,Math.round(ratio*w)):0;
    var fillColor=safeColor(it.color,"var(--dz-accent)");
    var valText=it.value>0?(typeof it.format==="function"?String(it.format(it.value)):String(fmt(it.value))):(it.sub||"—");
    body.push('<g transform="translate(0,'+y+')">');
    body.push('<text x="0" y="13" fill="var(--dz-text)" font-size="12.5" font-weight="600">'+esc(it.label)+'</text>');
    body.push('<text x="'+w+'" y="13" text-anchor="end" fill="'+(it.value>0?"var(--dz-text-2)":"var(--dz-sub)")+'" font-size="12.5" font-weight="600">'+esc(valText)+'</text>');
    body.push('<rect x="0" y="20" width="'+w+'" height="'+barH+'" rx="'+Math.round(barH/2)+'" fill="var(--dz-surface-2)"/>');
    if(fillW>0)body.push('<rect x="0" y="20" width="'+fillW+'" height="'+barH+'" rx="'+Math.round(barH/2)+'" fill="'+fillColor+'"/>');
    body.push('</g>');
  }
  var aria=esc(o.title||"기준선 비교 차트");
  return '<svg class="st-svg-bar" viewBox="0 0 '+w+' '+h+'" role="img" aria-label="'+aria+'">'+body.join("")+markerSvg.join("")+'</svg>';
}
var drawerHost=null;
function closeDrawer(){if(drawerHost)drawerHost.hidden=true;}
function openDrawer(opts){
  if(!document.body)return;
  var o=opts&&typeof opts==="object"?opts:{};
  if(!drawerHost){
    drawerHost=document.createElement("div");
    drawerHost.className="st-drawer-backdrop";
    drawerHost.setAttribute("role","dialog");
    drawerHost.setAttribute("aria-modal","true");
    drawerHost.addEventListener("click",function(ev){if(ev.target===drawerHost)closeDrawer();});
    document.addEventListener("keydown",function(ev){if(ev.key==="Escape"&&drawerHost&&!drawerHost.hidden)closeDrawer();});
    document.body.appendChild(drawerHost);
  }
  drawerHost.innerHTML='<aside class="st-drawer"><div class="st-drawer-hd"><div><h3 class="st-drawer-title">'+esc(o.title||"상세 정보")+'</h3>'+(o.subtitle?'<p class="st-drawer-sub">'+esc(o.subtitle)+'</p>':"")+'</div><button type="button" class="dz-icon-btn" data-st-drawer-close="1" aria-label="닫기" title="닫기">✕</button></div><div class="st-drawer-body">'+(o.html||"")+'</div>'+(o.footer?'<div class="st-drawer-foot">'+o.footer+'</div>':"")+'</aside>';
  var xBtn=drawerHost.querySelector('[data-st-drawer-close]');
  if(xBtn)xBtn.addEventListener("click",closeDrawer);
  drawerHost.hidden=false;
  return drawerHost.querySelector(".st-drawer-body");
}
var studio={svgBar:svgBar,svgRange:svgRange,svgDonut:svgDonut,svgSpark:svgSpark,fmtKRW:fmtKRW,fmtPct:fmtPct,bindSliders:bindSliders,openDrawer:openDrawer,closeDrawer:closeDrawer};
window.dotzStudio=Object.freeze(studio);
try{Object.defineProperty(window,"dotzStudio",{value:window.dotzStudio,writable:false,configurable:false});}catch(err){void err;}
})();`;

export const STUDIO_KIT_SPEC = Object.freeze({
	htmlAttr: 'data-dotz-kit="studio"',
	kitClasses: Object.freeze([
		".dz-grid-2",
		".dz-grid-3",
		".dz-grid-4",
		".dz-status-strip",
		".dz-status-more",
	] as const),
	layoutClasses: Object.freeze([
		".st-shell",
		".st-sidebar",
		".st-stage",
		".st-hero",
		".st-bento",
		".st-span-3",
		".st-span-4",
		".st-span-5",
		".st-span-6",
		".st-span-7",
		".st-span-8",
		".st-span-12",
		".st-slider-row",
		".st-calc-card",
		".st-metric-lg",
		".st-metric-lbl",
		".st-metric-sub",
		".st-kpi-strip",
		".st-section-hd",
		".st-filter-bar",
		".st-item-card",
		".st-kv-list",
		".st-drawer",
	] as const),
	designRules: Object.freeze([
		"Use .dz-grid-2/.dz-grid-3/.dz-grid-4 or grid-auto-rows:1fr with align-items:stretch so cards in the same row share equal height",
		"Use .st-kpi-strip for top summary numbers instead of 4 tall boxed KPI cards; use .st-section-hd for clean section headers",
		"Use window.dotzStudio (svgRange/svgBar/svgDonut/svgSpark) or dotzSpace.renderChart instead of hand-coding overlapping SVG text labels",
		"Show primary data cards in the first 900px viewport; collapse blocked/uncollected source notes into a 1-line .dz-status-strip + <details> without raw HTTP logs",
		"Keep each .st-item-card scannable (3-4 key metrics); move long details and memo forms into dotzStudio.openDrawer()",
		"Fix any visual violations (svg-overlap, grid-align, card-density, card-void, raw-value, overflow-x) and inspect visual.shots before finalizing",
	] as const),
	jsApi: Object.freeze({
		global: "window.dotzStudio",
		svgBar: "svgBar(items: { label: string; value: number; color?: string; format?: (v: number) => string; accent?: boolean }[], opts?: { width?: number; barHeight?: number; max?: number; format?: (v: number) => string; title?: string }) => string",
		svgRange: "svgRange(items: { label: string; value: number; sub?: string; color?: string; format?: (v: number) => string }[], opts?: { width?: number; barHeight?: number; max?: number; markers?: { value: number; label: string; color?: string }[]; format?: (v: number) => string; title?: string }) => string",
		svgDonut: "svgDonut(slices: { label: string; value: number; color?: string }[], opts?: { size?: number; thickness?: number; format?: (v: number) => string; centerValue?: string; centerLabel?: string; title?: string }) => string",
		svgSpark: "svgSpark(values: number[], opts?: { width?: number; height?: number; color?: string; min?: number; max?: number; fill?: boolean; label?: string }) => string",
		bindSliders: "bindSliders(root?: Element | Document | string, onChange?: (values: Record<string, number>, key: string, input: HTMLInputElement) => void) => { values(): Record<string, number>; sync(): Record<string, number>; set(key: string, val: number): Record<string, number>; destroy(): void }",
		openDrawer: "openDrawer(opts: { title: string; subtitle?: string; html: string; footer?: string }) => Element | null",
		closeDrawer: "closeDrawer() => void",
		fmtKRW: "fmtKRW(n: number) => string",
		fmtPct: "fmtPct(n: number, digits?: number) => string",
	}),
	actionsApi: Object.freeze({
		method: "window.dotzSpace.runAction(action)",
		create_ledger: "{ kind: 'create_ledger', title: string, detail?: string, due?: 'YYYY-MM-DD', itemId?: string }",
		draft_mail: "{ kind: 'draft_mail', title: string, to?: string, detail?: string, due?: 'YYYY-MM-DD', itemId?: string }",
		schedule_reminder: "{ kind: 'schedule_reminder', title: string, detail?: string, due?: 'YYYY-MM-DD', itemId?: string }",
		share_to_peer: "{ kind: 'share_to_peer', title: string, contactId: string, detail?: string, due?: 'YYYY-MM-DD', itemId?: string }",
	}),
});
