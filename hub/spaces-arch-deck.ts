import { buildShell } from "./spaces-shell.ts";

export const DECK_LAYOUTS = ["cover", "section", "bullets", "twoCol", "stats", "table", "chart", "image", "quote"] as const;
export type DeckLayout = (typeof DECK_LAYOUTS)[number];

const DECK_LAYOUT_SET = new Set<string>(DECK_LAYOUTS);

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
	const theme = data?.theme === "paper" || data?.theme === "dark" ? data.theme : "clean";
	return {
		...(data ?? {}),
		...(subtitle?.trim() && !data?.subtitle ? { subtitle: subtitle.trim() } : {}),
		theme,
		...(typeof data?.sourcePptx === "string" && data.sourcePptx.trim() ? { sourcePptx: data.sourcePptx.trim() } : {}),
		slides: safeSlides,
	};
}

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
		headerActionsHtml: [
			`<button type="button" class="dz-btn" id="dk-theme">테마</button>`,
			`<button type="button" class="dz-btn" id="dk-grid-btn">전체 보기</button>`,
			`<button type="button" class="dz-btn" id="dk-notes-btn">노트</button>`,
			`<button type="button" class="dz-btn" id="dk-pptx" hidden>PPTX</button>`,
			`<button type="button" class="dz-btn" id="dk-print">인쇄 · PDF</button>`,
			`<button type="button" class="dz-btn dz-btn-primary" id="dz-ask">이 슬라이드 수정</button>`,
		].join(""),
		bodyHtml: `
  <div class="dk-bar" data-no-print>
    <div class="dk-nav">
      <button type="button" class="dz-btn" id="dk-prev" aria-label="이전 슬라이드">이전</button>
      <span class="dk-count" id="dk-count">1 / 1</span>
      <button type="button" class="dz-btn" id="dk-next" aria-label="다음 슬라이드">다음</button>
    </div>
    <span class="dz-sub" style="margin:0">방향키 · G 전체보기 · N 노트</span>
  </div>
  <section class="dk-stage" id="dk-stage" tabindex="0" aria-live="polite"></section>
  <div class="dk-strip" id="dk-strip" data-no-print></div>
  <div class="dk-grid" id="dk-grid" hidden data-no-print></div>
  <aside class="dk-notes" id="dk-notes" hidden data-no-print></aside>
  <div class="dk-print-all" id="dk-print-all"></div>`,
		scriptBody: `
var stageEl=document.getElementById("dk-stage");
var stripEl=document.getElementById("dk-strip");
var gridEl=document.getElementById("dk-grid");
var notesEl=document.getElementById("dk-notes");
var countEl=document.getElementById("dk-count");
var printEl=document.getElementById("dk-print-all");
var themeBtn=document.getElementById("dk-theme");
var pptxBtn=document.getElementById("dk-pptx");
var curIdx=0,showGrid=false,showNotes=false,deckTheme=null;
var latestData={slides:[]};
var chartCache={};
var THEMES=["clean","paper","dark"];
var THEME_LBL={clean:"기본",paper:"용지",dark:"다크"};
function applyDeckTheme(t){
  deckTheme=THEMES.indexOf(t)>=0?t:"clean";
  if(deckTheme==="clean")delete document.documentElement.dataset.deckTheme;
  else document.documentElement.dataset.deckTheme=deckTheme;
  themeBtn.textContent="테마: "+THEME_LBL[deckTheme];
}
function isDarkDeck(){
  if(deckTheme==="dark")return true;
  if(deckTheme==="paper")return false;
  var t=document.documentElement.dataset.theme;
  if(t==="dark")return true;
  if(t==="light")return false;
  return !!(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);
}
function colHtml(col){
  if(!col)return "";
  var h=col.heading?'<div class="dk-col-h">'+S.esc(col.heading)+'</div>':"";
  var b=col.body?'<div>'+S.esc(col.body)+'</div>':"";
  var ls=Array.isArray(col.bullets)&&col.bullets.length?'<ul class="dk-bullets">'+col.bullets.map(function(x){return '<li>'+S.esc(x)+'</li>';}).join("")+'</ul>':"";
  return '<div class="dk-col">'+h+b+ls+'</div>';
}
function slideBodyHtml(sl,prefix){
  var layout=sl.layout||"bullets";
  var head='<h2 class="dk-slide-title">'+S.esc(sl.title||"")+'</h2>'+(sl.subtitle?'<p class="dk-slide-sub">'+S.esc(sl.subtitle)+'</p>':"");
  if(layout==="cover"||layout==="section")return head;
  if(layout==="quote"){
    return (sl.title?'<div class="dk-slide-sub">'+S.esc(sl.title)+'</div>':"")
      +'<blockquote class="dk-quote">“'+S.esc(sl.quote||sl.subtitle||"")+'”</blockquote>'
      +(sl.author?'<div class="dk-quote-by">— '+S.esc(sl.author)+'</div>':"");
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
  return head+(bs.length?'<ul class="dk-bullets">'+bs.map(function(b){return '<li>'+S.esc(b)+'</li>';}).join("")+'</ul>':"");
}
function hydrateSlideMedia(sl,prefix){
  if(sl.chart&&typeof S.renderChart==="function"){
    var key=JSON.stringify(sl.chart);
    var box=document.getElementById(prefix+"-chart-"+sl.id);
    if(box){
      if(chartCache[key]){
        box.innerHTML=(isDarkDeck()?chartCache[key].dark:chartCache[key].light)||chartCache[key].light||chartCache[key].dark||"";
      }else{
        S.renderChart(sl.chart,{width:680}).then(function(res){
          var svg=res&&res.ok!==false&&((isDarkDeck()?res.dark:res.light)||res.light||res.dark);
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
  if(deckTheme===null)applyDeckTheme(data.theme||"clean");
  var slides=Array.isArray(data.slides)&&data.slides.length?data.slides:[{id:"s-1",layout:"cover",title:"프레젠테이션"}];
  if(curIdx<0)curIdx=0;
  if(curIdx>=slides.length)curIdx=slides.length-1;
  var cur=slides[curIdx];
  countEl.textContent=(curIdx+1)+" / "+slides.length;
  pptxBtn.hidden=!data.sourcePptx;
  stageEl.className="dk-stage"+(cur.layout==="cover"?" dk-cover":cur.layout==="section"?" dk-section":"");
  stageEl.innerHTML=slideBodyHtml(cur,"st");
  hydrateSlideMedia(cur,"st");
  if(typeof S.setContext==="function")S.setContext("슬라이드 "+(curIdx+1)+"/"+slides.length+": "+cur.title);
  var thumbs=slides.map(function(sl,i){
    return '<button type="button" class="dk-thumb" data-go="'+i+'" aria-current="'+(i===curIdx?"true":"false")+'">'
      +'<span class="dk-thumb-n">'+(i+1)+'</span>'
      +'<span class="dk-thumb-t">'+S.esc(sl.title)+'</span></button>';
  }).join("");
  stripEl.hidden=showGrid;
  stripEl.innerHTML=thumbs;
  gridEl.hidden=!showGrid;
  gridEl.innerHTML=thumbs;
  notesEl.hidden=!showNotes;
  notesEl.textContent=cur.notes?cur.notes:"이 슬라이드에는 발표자 노트가 없어요.";
  printEl.innerHTML=slides.map(function(sl){
    return '<section class="dk-print-slide'+(sl.layout==="cover"?" dk-cover":sl.layout==="section"?" dk-section":"")+'">'+slideBodyHtml(sl,"pr")+'</section>';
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
document.getElementById("dk-grid-btn").addEventListener("click",function(){showGrid=!showGrid;paint();});
document.getElementById("dk-notes-btn").addEventListener("click",function(){showNotes=!showNotes;paint();});
document.getElementById("dk-print").addEventListener("click",function(){
  if(typeof S.print==="function")S.print().catch(function(){S.toast("인쇄 화면을 열지 못했어요");});
});
pptxBtn.addEventListener("click",function(){
  if(!latestData.sourcePptx)return;
  try{parent.postMessage({source:"dotz-space",id:S.id,kind:"download-file",path:latestData.sourcePptx},"*");}catch(err){void err;}
  S.toast("원본 PPTX 다운로드를 요청했어요");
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
  else if(e.key==="g"||e.key==="G"){showGrid=!showGrid;paint();}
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
});`,
	});
	return { html, state };
}
