import { buildShell, svgIcon } from "./spaces-shell.ts";

export const DECK_LAYOUTS = ["cover", "section", "bullets", "twoCol", "stats", "table", "chart", "image", "quote"] as const;
export type DeckLayout = (typeof DECK_LAYOUTS)[number];

const DECK_LAYOUT_SET = new Set<string>(DECK_LAYOUTS);

const FS_ICON = `<svg class="dz-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3"/></svg>`;

function isObj(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function normalizeCol(raw: unknown): { heading?: string; bullets: string[]; body?: string } | undefined {
	if (typeof raw === "string" && raw.trim()) return { bullets: [], body: raw.trim() };
	if (Array.isArray(raw)) return { bullets: raw.map(String).filter(Boolean) };
	if (!isObj(raw)) return undefined;
	const heading = typeof raw.heading === "string" && raw.heading.trim() ? raw.heading.trim() : typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : undefined;
	const bullets = Array.isArray(raw.bullets) ? raw.bullets.map(String).filter(Boolean) : Array.isArray(raw.items) ? raw.items.map(String).filter(Boolean) : [];
	const body = typeof raw.body === "string" && raw.body.trim() ? raw.body.trim() : undefined;
	return { ...(heading ? { heading } : {}), bullets, ...(body ? { body } : {}) };
}

export function normalizeDeckState(title: string, subtitle?: string, data?: Record<string, unknown>): Record<string, unknown> {
	const rawSlides = Array.isArray(data?.slides) ? data.slides : [];
	const slides = rawSlides
		.filter(isObj)
		.map((x, idx) => {
			const rawLayout = typeof x.layout === "string" ? x.layout.trim() : "";
			const layout: DeckLayout = DECK_LAYOUT_SET.has(rawLayout)
				? (rawLayout as DeckLayout)
				: idx === 0
					? "cover"
					: "bullets";
			const sTitle = typeof x.title === "string" && x.title.trim() ? x.title.trim() : `슬라이드 ${idx + 1}`;
			const bullets = Array.isArray(x.bullets) ? x.bullets.map(String).filter(Boolean) : undefined;
			const left = normalizeCol(x.left);
			const right = normalizeCol(x.right);
			const kpis = Array.isArray(x.kpis)
				? x.kpis
					.filter(isObj)
					.map(k => ({
						label: typeof k.label === "string" ? k.label.trim() : "",
						value: k.value !== undefined && k.value !== null ? String(k.value) : "",
						...(typeof k.unit === "string" && k.unit.trim() ? { unit: k.unit.trim() } : {}),
					}))
					.filter(k => k.label.length > 0)
				: undefined;
			const table = isObj(x.table)
				? {
					headers: Array.isArray(x.table.headers) ? x.table.headers.map(String) : [],
					rows: Array.isArray(x.table.rows) ? x.table.rows.filter(Array.isArray).map(r => (r as unknown[]).map(String)) : [],
				}
				: undefined;
			const chart = isObj(x.chart) ? x.chart : undefined;
			return {
				id: typeof x.id === "string" && x.id.trim() ? x.id.trim() : `s-${idx + 1}`,
				layout,
				title: sTitle,
				...(typeof x.subtitle === "string" && x.subtitle.trim() ? { subtitle: x.subtitle.trim() } : {}),
				...(bullets && bullets.length ? { bullets } : {}),
				...(left ? { left } : {}),
				...(right ? { right } : {}),
				...(kpis && kpis.length ? { kpis } : {}),
				...(table ? { table } : {}),
				...(chart ? { chart } : {}),
				...(typeof x.imagePath === "string" && x.imagePath.trim() ? { imagePath: x.imagePath.trim() } : {}),
				...(typeof x.caption === "string" && x.caption.trim() ? { caption: x.caption.trim() } : {}),
				...(typeof x.quote === "string" && x.quote.trim() ? { quote: x.quote.trim() } : {}),
				...(typeof x.author === "string" && x.author.trim() ? { author: x.author.trim() } : {}),
				...(typeof x.notes === "string" && x.notes.trim() ? { notes: x.notes.trim() } : {}),
			};
		});

	const safeSlides = slides.length
		? slides
		: [{ id: "s-1", layout: "cover" as DeckLayout, title: title.trim() || "프레젠테이션", ...(subtitle?.trim() ? { subtitle: subtitle.trim() } : {}) }];
	const theme = data?.theme === "paper" || data?.theme === "dark" ? data.theme : "auto";
	return {
		...(data ?? {}),
		...(subtitle?.trim() && !data?.subtitle ? { subtitle: subtitle.trim() } : {}),
		theme,
		...(typeof data?.sourcePptx === "string" && data.sourcePptx.trim() ? { sourcePptx: data.sourcePptx.trim() } : {}),
		slides: safeSlides,
	};
}

const DECK_SCRIPT = `
var stageEl=document.getElementById("dk-stage");
var stripEl=document.getElementById("dk-strip");
var gridEl=document.getElementById("dk-grid");
var notesEl=document.getElementById("dk-notes");
var countEl=document.getElementById("dk-count");
var kindEl=document.getElementById("dk-kind");
var printEl=document.getElementById("dk-print-all");
var themeBtn=document.getElementById("dk-theme");
var themeLbl=document.getElementById("dk-theme-lbl");
var gridBtn=document.getElementById("dk-grid-btn");
var notesBtn=document.getElementById("dk-notes-btn");
var fsBtn=document.getElementById("dk-fs-btn");
var fsLbl=document.getElementById("dk-fs-lbl");
var pptxBtn=document.getElementById("dk-pptx");
var curIdx=0,showGrid=false,showNotes=false,isPresenting=false,deckTheme=null;
var latestData={slides:[]};
var chartCache={};
var THEMES=["auto","paper","dark"];
var THEME_LBL={auto:"자동",paper:"용지",dark:"슬레이트"};
var KIND_LBL={cover:"표지",section:"구분",bullets:"핵심",twoCol:"비교",stats:"지표",table:"표",chart:"차트",image:"이미지",quote:"인용"};
function pad2(n){return (n<10?"0":"")+n;}
function applyDeckTheme(t){
  var norm=t==="paper"||t==="dark"?t:"auto";
  deckTheme=norm;
  if(deckTheme==="auto")delete document.documentElement.dataset.deckTheme;
  else document.documentElement.dataset.deckTheme=deckTheme;
  if(themeLbl)themeLbl.textContent=THEME_LBL[deckTheme];
}
function isDarkDeck(){
  if(deckTheme==="dark")return true;
  if(deckTheme==="paper")return false;
  var t=document.documentElement.dataset.theme;
  if(t==="dark")return true;
  if(t==="light")return false;
  return !!(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);
}
function setPresenting(on){
  isPresenting=!!on;
  if(isPresenting){
    showGrid=false;
    document.documentElement.dataset.deckFs="1";
    if(document.documentElement.requestFullscreen&&!document.fullscreenElement){
      try{document.documentElement.requestFullscreen().catch(function(){});}catch(e){void e;}
    }
  }else{
    delete document.documentElement.dataset.deckFs;
    if(document.fullscreenElement&&document.exitFullscreen){
      try{document.exitFullscreen().catch(function(){});}catch(e){void e;}
    }
  }
  if(fsBtn)fsBtn.setAttribute("aria-pressed",isPresenting?"true":"false");
  if(fsLbl)fsLbl.textContent=isPresenting?"종료":"전체 화면";
  paint();
}
function thumbViz(layout){
  if(layout==="cover")return '<span class="dk-viz-bar" style="width:36%"></span><span class="dk-viz-bar" style="width:14%;opacity:.35"></span>';
  if(layout==="stats")return '<span class="dk-viz-bar" style="flex:1"></span><span class="dk-viz-bar" style="flex:1"></span><span class="dk-viz-bar" style="flex:1"></span>';
  if(layout==="twoCol")return '<span class="dk-viz-bar" style="flex:1"></span><span class="dk-viz-bar" style="flex:1"></span>';
  if(layout==="quote")return '<span class="dk-viz-bar" style="width:46%;margin:0 auto"></span>';
  if(layout==="section")return '<span class="dk-viz-bar" style="width:28%;margin:0 auto"></span>';
  if(layout==="chart")return '<span class="dk-viz-bar" style="width:22%"></span><span class="dk-viz-bar" style="width:42%"></span><span class="dk-viz-bar" style="width:28%"></span>';
  return '<span class="dk-viz-bar" style="width:68%"></span><span class="dk-viz-bar" style="width:20%;opacity:.4"></span>';
}
function colHtml(col){
  if(!col)return "";
  var h=col.heading?'<div class="dk-col-h">'+S.esc(col.heading)+'</div>':"";
  var b=col.body?'<div>'+S.esc(col.body)+'</div>':"";
  var ls=Array.isArray(col.bullets)&&col.bullets.length?'<ul class="dk-bullets">'+col.bullets.map(function(x,idx){return '<li class="dk-bullet-item"><span class="dk-bullet-idx">'+pad2(idx+1)+'</span><span>'+S.esc(x)+'</span></li>';}).join("")+'</ul>':"";
  return '<div class="dk-col">'+h+b+ls+'</div>';
}
function slideBodyHtml(sl,prefix,idx,total){
  var layout=sl.layout||"bullets";
  var head='<h2 class="dk-slide-title">'+S.esc(sl.title||"")+'</h2>'+(sl.subtitle?'<p class="dk-slide-sub">'+S.esc(sl.subtitle)+'</p>':"");
  if(layout==="cover"){
    return '<div class="dk-cover-top"><span class="dk-cover-rule" aria-hidden="true"></span><span class="dk-cover-meta">총 '+total+'장</span></div>'+head;
  }
  if(layout==="section"){
    return '<div class="dk-section-num">'+pad2(idx+1)+'</div><div class="dk-section-rule" aria-hidden="true"></div>'+head;
  }
  if(layout==="quote"){
    return '<div class="dk-quote-wrap">'
      +(sl.title?'<div class="dk-slide-sub">'+S.esc(sl.title)+'</div>':"")
      +'<div class="dk-quote-mark" aria-hidden="true">“</div>'
      +'<blockquote class="dk-quote">'+S.esc(sl.quote||sl.subtitle||"")+'</blockquote>'
      +'<div class="dk-quote-rule" aria-hidden="true"></div>'
      +(sl.author?'<div class="dk-quote-by">'+S.esc(sl.author)+'</div>':"")
      +'</div>';
  }
  if(layout==="twoCol"){
    return head+'<div class="dk-two">'+colHtml(sl.left)+colHtml(sl.right)+'</div>';
  }
  if(layout==="stats"){
    var ks=Array.isArray(sl.kpis)?sl.kpis:[];
    return head+'<div class="dk-stats">'+ks.map(function(k){
      return '<div class="dk-stat"><div class="dk-stat-v">'+S.esc(k.value)+(k.unit?S.esc(k.unit):"")+'</div><div class="dk-stat-l">'+S.esc(k.label)+'</div></div>';
    }).join("")+'</div>';
  }
  if(layout==="table"&&sl.table){
    var hs=Array.isArray(sl.table.headers)?sl.table.headers:[];
    var rs=Array.isArray(sl.table.rows)?sl.table.rows:[];
    return head+'<div class="dk-table-wrap"><table class="dz-table">'
      +(hs.length?'<thead><tr>'+hs.map(function(h){return '<th>'+S.esc(h)+'</th>';}).join("")+'</tr></thead>':"")
      +'<tbody>'+rs.map(function(r){return '<tr>'+(Array.isArray(r)?r:[]).map(function(c){return '<td>'+S.esc(c)+'</td>';}).join("")+'</tr>';}).join("")+'</tbody>'
      +'</table></div>';
  }
  if(layout==="chart"){
    return head+'<div class="dk-media" id="'+prefix+'-chart-'+S.esc(sl.id)+'"><div class="dz-empty">차트를 불러오는 중이에요</div></div>';
  }
  if(layout==="image"){
    return head+'<div class="dk-media"><img id="'+prefix+'-img-'+S.esc(sl.id)+'" alt="'+S.esc(sl.caption||sl.title)+'" hidden>'+(sl.caption?'<div class="dk-slide-sub">'+S.esc(sl.caption)+'</div>':"")+'</div>';
  }
  var bs=Array.isArray(sl.bullets)?sl.bullets:[];
  return head+(bs.length?'<ul class="dk-bullets">'+bs.map(function(b,i){return '<li class="dk-bullet-item"><span class="dk-bullet-idx">'+pad2(i+1)+'</span><span>'+S.esc(b)+'</span></li>';}).join("")+'</ul>':"");
}
function hydrateSlideMedia(sl,prefix){
  if(sl.chart&&typeof S.renderChart==="function"){
    var key=JSON.stringify(sl.chart);
    var box=document.getElementById(prefix+"-chart-"+sl.id);
    if(box){
      var useDark=prefix!=="pr"&&isDarkDeck();
      if(chartCache[key]){
        box.innerHTML=(useDark?chartCache[key].dark:chartCache[key].light)||chartCache[key].light||chartCache[key].dark||"";
      }else{
        S.renderChart(sl.chart,{width:680}).then(function(res){
          var svg=res&&res.ok!==false&&(((prefix!=="pr"&&isDarkDeck())?res.dark:res.light)||res.light||res.dark);
          if(svg){
            chartCache[key]=res;
            var t=document.getElementById(prefix+"-chart-"+sl.id);
            if(t)t.innerHTML=svg;
          }
        },function(err){void err;});
      }
    }
  }
  if(sl.imagePath&&typeof S.loadImage==="function"){
    var img=document.getElementById(prefix+"-img-"+sl.id);
    if(img){
      S.loadImage(sl.imagePath,{fit:1280}).then(function(src){
        var t=document.getElementById(prefix+"-img-"+sl.id);
        if(t&&src){t.src=src;t.hidden=false;}
      },function(err){void err;});
    }
  }
}
function paint(){
  var data=latestData||{};
  if(deckTheme===null)applyDeckTheme(data.theme||"auto");
  var slides=Array.isArray(data.slides)&&data.slides.length?data.slides:[{id:"s-1",layout:"cover",title:"프레젠테이션"}];
  if(curIdx<0)curIdx=0;
  if(curIdx>=slides.length)curIdx=slides.length-1;
  var cur=slides[curIdx];
  var ratio=slides.length?(curIdx+1)/slides.length:1;
  countEl.textContent=pad2(curIdx+1)+" / "+pad2(slides.length);
  if(kindEl)kindEl.textContent=KIND_LBL[cur.layout||"bullets"]||"슬라이드";
  pptxBtn.hidden=!data.sourcePptx||!!(S.isReadOnly&&S.isReadOnly());
  gridBtn.setAttribute("aria-pressed",showGrid?"true":"false");
  notesBtn.setAttribute("aria-pressed",showNotes?"true":"false");
  stageEl.className="dk-stage"+(cur.layout==="cover"?" dk-cover":cur.layout==="section"?" dk-section":"");
  var foot='<div class="dk-stage-foot" data-no-print><div class="dk-stage-prog" role="progressbar" aria-valuenow="'+(curIdx+1)+'" aria-valuemin="1" aria-valuemax="'+slides.length+'"><div class="dk-stage-prog-bar" style="transform:scaleX('+ratio+')"></div></div><span class="dk-stage-num">'+pad2(curIdx+1)+' / '+pad2(slides.length)+'</span></div>';
  stageEl.innerHTML=slideBodyHtml(cur,"st",curIdx,slides.length)+foot;
  hydrateSlideMedia(cur,"st");
  if(typeof S.setContext==="function")S.setContext("슬라이드 "+(curIdx+1)+"/"+slides.length+": "+cur.title);
  var thumbs=slides.map(function(sl,i){
    var ly=sl.layout||"bullets";
    var kind=KIND_LBL[ly]||"슬라이드";
    var label=String(sl.title||("슬라이드 "+(i+1))).trim();
    return '<button type="button" class="dk-thumb" data-go="'+i+'" aria-current="'+(i===curIdx?"true":"false")+'">'
      +'<span class="dk-thumb-hd"><span class="dk-thumb-n">'+pad2(i+1)+'</span><span class="dk-thumb-kind">'+S.esc(kind)+'</span></span>'
      +'<span class="dk-thumb-t">'+S.esc(label)+'</span>'
      +'<span class="dk-thumb-viz" aria-hidden="true">'+thumbViz(ly)+'</span></button>';
  }).join("");
  stripEl.hidden=showGrid||isPresenting;
  stripEl.innerHTML=thumbs;
  gridEl.hidden=!showGrid||isPresenting;
  gridEl.innerHTML=thumbs;
  notesEl.hidden=!showNotes;
  notesEl.textContent=cur.notes?cur.notes:"이 슬라이드에는 발표자 노트가 없어요.";
  printEl.innerHTML=slides.map(function(sl,i){
    return '<section class="dk-print-slide'+(sl.layout==="cover"?" dk-cover":sl.layout==="section"?" dk-section":"")+'">'+slideBodyHtml(sl,"pr",i,slides.length)+'</section>';
  }).join("");
  for(var i=0;i<slides.length;i++)hydrateSlideMedia(slides[i],"pr");
}
function step(delta){
  var slides=Array.isArray(latestData.slides)?latestData.slides:[];
  if(!slides.length)return;
  var next=Math.max(0,Math.min(slides.length-1,curIdx+delta));
  if(next!==curIdx){curIdx=next;paint();}
}
var store=S.bind(function(data){latestData=data||{slides:[]};paint();});
document.getElementById("dk-prev").addEventListener("click",function(){step(-1);});
document.getElementById("dk-next").addEventListener("click",function(){step(1);});
themeBtn.addEventListener("click",function(){
  var next=THEMES[(THEMES.indexOf(deckTheme)+1)%THEMES.length];
  applyDeckTheme(next);
  paint();
});
window.addEventListener("dotz-space:theme",function(){
  var slides=Array.isArray(latestData.slides)?latestData.slides:[];
  var cur=slides[curIdx];
  if(cur)hydrateSlideMedia(cur,"st");
});
gridBtn.addEventListener("click",function(){if(isPresenting)setPresenting(false);showGrid=!showGrid;paint();});
notesBtn.addEventListener("click",function(){showNotes=!showNotes;paint();});
fsBtn.addEventListener("click",function(){setPresenting(!isPresenting);});
document.addEventListener("fullscreenchange",function(){
  if(!document.fullscreenElement&&isPresenting){
    isPresenting=false;
    delete document.documentElement.dataset.deckFs;
    if(fsBtn)fsBtn.setAttribute("aria-pressed","false");
    if(fsLbl)fsLbl.textContent="전체 화면";
    paint();
  }
});
document.getElementById("dk-print").addEventListener("click",function(){
  if(typeof S.print==="function")S.print().catch(function(){S.toast("인쇄 화면을 열지 못했어요");});
});
pptxBtn.addEventListener("click",function(){
  if(!latestData.sourcePptx||(S.isReadOnly&&S.isReadOnly()))return;
  if(typeof S.downloadFile==="function"){
    S.downloadFile(latestData.sourcePptx).then(
      function(){S.toast("원본 PPTX 다운로드를 요청했어요");},
      function(){S.toast("원본 PPTX를 다운로드하지 못했어요");}
    );
  }
});
function onThumbClick(e){
  var btn=e.target.closest("[data-go]");
  if(!btn)return;
  curIdx=Number(btn.getAttribute("data-go"))||0;
  showGrid=false;
  paint();
}
stripEl.addEventListener("click",onThumbClick);
gridEl.addEventListener("click",onThumbClick);
var touchX=null;
stageEl.addEventListener("touchstart",function(e){if(e.touches.length===1)touchX=e.touches[0].clientX;},{passive:true});
stageEl.addEventListener("touchend",function(e){
  if(touchX===null||!e.changedTouches.length)return;
  var dx=e.changedTouches[0].clientX-touchX;
  touchX=null;
  if(Math.abs(dx)>=40)step(dx<0?1:-1);
},{passive:true});
document.addEventListener("keydown",function(e){
  var tag=(e.target&&e.target.tagName||"").toLowerCase();
  if(tag==="input"||tag==="textarea"||tag==="select")return;
  if(e.key==="ArrowRight"||e.key===" "){e.preventDefault();step(1);}
  else if(e.key==="ArrowLeft"){e.preventDefault();step(-1);}
  else if(e.key==="Home"){e.preventDefault();curIdx=0;paint();}
  else if(e.key==="End"){e.preventDefault();curIdx=Math.max(0,(latestData.slides||[]).length-1);paint();}
  else if(e.key==="f"||e.key==="F"){e.preventDefault();setPresenting(!isPresenting);}
  else if(e.key==="Escape"){if(isPresenting)setPresenting(false);else if(showGrid){showGrid=false;paint();}}
  else if(e.key==="g"||e.key==="G"){if(isPresenting)setPresenting(false);showGrid=!showGrid;paint();}
  else if(e.key==="n"||e.key==="N"){showNotes=!showNotes;paint();}
});
document.getElementById("dz-ask").addEventListener("click",function(){
  var slides=Array.isArray(latestData.slides)?latestData.slides:[];
  var cur=slides[curIdx];
  if(!cur)return;
  S.askAgent("슬라이드 "+(curIdx+1)+' ("'+cur.title+'")의 구성과 문구를 다듬어 주세요.',{slideIndex:curIdx,slide:cur}).then(
    function(){S.toast("슬라이드 수정을 요청했어요");},
    function(){S.toast("요청을 보내지 못했어요");}
  );
});
`.trim();

export function renderDeckSpace(
	title: string,
	subtitle?: string,
	data?: Record<string, unknown>,
): { html: string; state: Record<string, unknown> } {
	const state = normalizeDeckState(title, subtitle, data);
	const html = buildShell({
		title,
		subtitle: typeof state.subtitle === "string" ? state.subtitle : subtitle,
		kit: "deck",
		wrapClass: "dk-wrap",
		headerActionsHtml: "",
		bodyHtml: `
  <div class="dk-bar" data-no-print>
    <div class="dk-nav">
      <button type="button" class="dz-icon-btn" id="dk-prev" aria-label="이전 슬라이드" title="이전 슬라이드">${svgIcon("chevL")}</button>
      <span class="dk-count" id="dk-count">01 / 01</span>
      <button type="button" class="dz-icon-btn" id="dk-next" aria-label="다음 슬라이드" title="다음 슬라이드">${svgIcon("chevR")}</button>
      <span class="dk-kind-pill" id="dk-kind">표지</span>
    </div>
    <div class="dk-tools">
      <button type="button" class="dz-btn dz-btn-ghost" id="dk-theme">${svgIcon("sun")}<span id="dk-theme-lbl">자동</span></button>
      <button type="button" class="dz-btn dz-btn-ghost" id="dk-grid-btn" aria-pressed="false">${svgIcon("grid")}<span>전체</span></button>
      <button type="button" class="dz-btn dz-btn-ghost" id="dk-notes-btn" aria-pressed="false">${svgIcon("note")}<span>노트</span></button>
      <button type="button" class="dz-btn dz-btn-ghost" id="dk-fs-btn" aria-pressed="false">${FS_ICON}<span id="dk-fs-lbl">전체 화면</span></button>
      <button type="button" class="dz-btn dz-btn-ghost" id="dk-pptx" data-edit-only hidden>PPTX</button>
      <button type="button" class="dz-icon-btn" id="dk-print" aria-label="인쇄 및 PDF 저장" title="인쇄 및 PDF">${svgIcon("print")}</button>
      <button type="button" class="dz-btn dz-btn-primary" id="dz-ask" data-edit-only>${svgIcon("spark")}<span>수정</span></button>
    </div>
  </div>
  <section class="dk-stage" id="dk-stage" tabindex="0" aria-live="polite"></section>
  <div class="dk-strip" id="dk-strip" data-no-print></div>
  <div class="dk-grid" id="dk-grid" hidden data-no-print></div>
  <aside class="dk-notes" id="dk-notes" hidden data-no-print></aside>
  <div class="dk-print-all" id="dk-print-all"></div>`,
		scriptBody: DECK_SCRIPT,
	});
	return { html, state };
}
