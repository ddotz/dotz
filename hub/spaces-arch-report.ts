import { buildShell, svgIcon } from "./spaces-shell.ts";

export type ReportTable = {
	headers: string[];
	rows: string[][];
};

export type ReportSection = {
	id: string;
	heading: string;
	body: string;
	callout?: string;
	table?: ReportTable;
	chart?: Record<string, unknown>;
	imagePath?: string;
	caption?: string;
};

export type ReportMetric = {
	id: string;
	label: string;
	value: string;
	prev?: string;
	unit?: string;
	tone?: "ok" | "warn" | "err";
};

export type ReportSource = {
	title: string;
	url?: string;
	note?: string;
};

function isObj(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function normalizeTable(raw: unknown): ReportTable | undefined {
	if (!isObj(raw)) return undefined;
	const headers = Array.isArray(raw.headers) ? raw.headers.map(x => String(x ?? "").trim()) : [];
	const rows = Array.isArray(raw.rows)
		? raw.rows
			.filter(Array.isArray)
			.map(r => (r as unknown[]).map(c => String(c ?? "").trim()))
		: [];
	if (!headers.length && !rows.length) return undefined;
	return { headers, rows };
}

export function normalizeReportState(data?: Record<string, unknown>): Record<string, unknown> {
	const rawMetrics = Array.isArray(data?.metrics) ? data.metrics : [];
	const metrics: ReportMetric[] = rawMetrics
		.filter(isObj)
		.map((x, idx) => {
			const tone: "ok" | "warn" | "err" | undefined = x.tone === "ok" || x.tone === "warn" || x.tone === "err" ? x.tone : undefined;
			return {
				id: typeof x.id === "string" && x.id.trim() ? x.id.trim() : `rm-${idx + 1}`,
				label: typeof x.label === "string" ? x.label.trim() : "",
				value: x.value !== undefined && x.value !== null ? String(x.value) : "",
				...(x.prev !== undefined && x.prev !== null && String(x.prev) !== "" ? { prev: String(x.prev) } : {}),
				...(typeof x.unit === "string" && x.unit.trim() ? { unit: x.unit.trim() } : {}),
				...(tone ? { tone } : {}),
			};
		})
		.filter(m => m.label.length > 0);

	const rawSections = Array.isArray(data?.sections) ? data.sections : [];
	const sections: ReportSection[] = rawSections
		.filter(isObj)
		.map((x, idx) => {
			const table = normalizeTable(x.table);
			const chart = isObj(x.chart) ? x.chart : undefined;
			const imagePath = typeof x.imagePath === "string" && x.imagePath.trim() ? x.imagePath.trim() : undefined;
			const caption = typeof x.caption === "string" && x.caption.trim() ? x.caption.trim() : undefined;
			const callout = typeof x.callout === "string" && x.callout.trim() ? x.callout.trim() : undefined;
			return {
				id: typeof x.id === "string" && x.id.trim() ? x.id.trim() : `sec-${idx + 1}`,
				heading: typeof x.heading === "string" && x.heading.trim() ? x.heading.trim() : `섹션 ${idx + 1}`,
				body: typeof x.body === "string" ? x.body.trim() : "",
				...(callout ? { callout } : {}),
				...(table ? { table } : {}),
				...(chart ? { chart } : {}),
				...(imagePath ? { imagePath } : {}),
				...(caption ? { caption } : {}),
			};
		});

	const rawSources = Array.isArray(data?.sources) ? data.sources : [];
	const sources: ReportSource[] = rawSources
		.map(x => {
			if (typeof x === "string" && x.trim()) return { title: x.trim() };
			if (!isObj(x)) return null;
			const title = typeof x.title === "string" && x.title.trim() ? x.title.trim() : typeof x.url === "string" ? x.url.trim() : "";
			if (!title) return null;
			return {
				title,
				...(typeof x.url === "string" && x.url.trim() ? { url: x.url.trim() } : {}),
				...(typeof x.note === "string" && x.note.trim() ? { note: x.note.trim() } : {}),
			};
		})
		.filter((x): x is ReportSource => x !== null);

	const theme = data?.theme === "paper" ? "paper" : "clean";
	return {
		...(data ?? {}),
		...(typeof data?.category === "string" && data.category.trim() ? { category: data.category.trim() } : {}),
		...(typeof data?.subtitle === "string" && data.subtitle.trim() ? { subtitle: data.subtitle.trim() } : {}),
		...(typeof data?.author === "string" && data.author.trim() ? { author: data.author.trim() } : {}),
		...(typeof data?.date === "string" && data.date.trim() ? { date: data.date.trim() } : {}),
		theme,
		...(typeof data?.summary === "string" && data.summary.trim() ? { summary: data.summary.trim() } : {}),
		metrics,
		sections,
		sources,
	};
}

const REPORT_SCRIPT = `
var eyebrowEl=document.getElementById("rp-eyebrow");
var metaEl=document.getElementById("rp-meta");
var metricsEl=document.getElementById("rp-metrics");
var tocWrap=document.getElementById("rp-toc-wrap");
var tocEl=document.getElementById("rp-toc");
var tocProg=document.getElementById("rp-toc-prog-bar");
var sumEl=document.getElementById("rp-summary");
var secsEl=document.getElementById("rp-sections");
var srcWrap=document.getElementById("rp-sources-wrap");
var srcEl=document.getElementById("rp-sources");
var themeBtn=document.getElementById("rp-theme");
var themeLbl=document.getElementById("rp-theme-lbl");
var paperMode=null,activeTocId="",tocObs=null;
var chartCache={};
var latestData={sections:[]};
function cleanHeading(h){
  var s=String(h||"").trim();
  var stripped=s.replace(/^\\s*\\d+\\s*[.)]\\s*/,"").trim();
  return stripped||s;
}
function hostOf(u){
  var raw=String(u||"").trim();
  if(!raw)return "";
  try{var p=new URL(raw);return (p.hostname||"").replace(/^www\\./i,"")||raw;}
  catch(err){var m=/^https?:\\/\\/(?:www\\.)?([^\\/?#]+)/i.exec(raw);return m?m[1]:raw;}
}
function calcReadMins(data,sections){
  var totalChars=String(data.summary||"").replace(/\\s+/g,"").length;
  for(var i=0;i<sections.length;i++){
    totalChars+=String(sections[i].heading||"").replace(/\\s+/g,"").length;
    totalChars+=String(sections[i].body||"").replace(/\\s+/g,"").length;
    totalChars+=String(sections[i].callout||"").replace(/\\s+/g,"").length;
  }
  return Math.max(1,Math.ceil(totalChars/420));
}
function isDark(){
  if(paperMode==="paper"){
    var pt=document.documentElement.dataset.theme;
    if(pt==="dark")return true;
    if(pt==="light")return false;
    return !!(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);
  }
  var t=document.documentElement.dataset.theme;
  if(t==="dark")return true;
  if(t==="light")return false;
  return !!(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);
}
function applyPaper(mode){
  paperMode=mode==="paper"?"paper":"clean";
  if(paperMode==="paper")document.documentElement.dataset.paper="paper";
  else delete document.documentElement.dataset.paper;
  if(themeLbl)themeLbl.textContent=paperMode==="paper"?"스튜디오":"용지 모드";
}
function toneLabel(t){return t==="ok"?"정상":t==="warn"?"주의":t==="err"?"경고":"";}
function formatBody(raw){
  var text=String(raw||"").trim();
  if(!text)return "";
  var lines=text.split(/\\r?\\n/);
  var html="",inList=false,para=[];
  function flushPara(){
    if(para.length){html+="<p>"+S.esc(para.join(" "))+"</p>";para=[];}
  }
  function closeList(){
    if(inList){html+="</ul>";inList=false;}
  }
  for(var i=0;i<lines.length;i++){
    var ln=lines[i].trim();
    if(!ln){flushPara();closeList();continue;}
    var bm=/^[-*•]\\s+(.+)$/.exec(ln);
    if(bm){
      flushPara();
      if(!inList){html+="<ul>";inList=true;}
      html+="<li>"+S.esc(bm[1])+"</li>";
    }else{
      closeList();
      para.push(ln);
    }
  }
  flushPara();
  closeList();
  return html;
}
function renderTableHtml(tbl){
  if(!tbl)return "";
  var hs=Array.isArray(tbl.headers)?tbl.headers:[];
  var rs=Array.isArray(tbl.rows)?tbl.rows:[];
  if(!hs.length&&!rs.length)return "";
  var head=hs.length?"<thead><tr>"+hs.map(function(h){return "<th>"+S.esc(h)+"</th>";}).join("")+"</tr></thead>":"";
  var body=rs.length?"<tbody>"+rs.map(function(r){return "<tr>"+(Array.isArray(r)?r:[]).map(function(c){return "<td>"+S.esc(c)+"</td>";}).join("")+"</tr>";}).join("")+"</tbody>":"";
  return '<div class="ed-table-wrap"><table class="ed-table">'+head+body+"</table></div>";
}
function setActiveToc(id){
  if(!id||id===activeTocId)return;
  activeTocId=id;
  var links=tocEl.querySelectorAll(".ed-toc-link");
  for(var i=0;i<links.length;i++){
    var isCur=links[i].getAttribute("data-toc-id")===id;
    if(isCur)links[i].setAttribute("aria-current","true");
    else links[i].removeAttribute("aria-current");
  }
}
function updateReadProgress(){
  if(!tocProg)return;
  var maxScroll=Math.max(1,document.documentElement.scrollHeight-window.innerHeight);
  var r=Math.max(0,Math.min(1,window.scrollY/maxScroll));
  tocProg.style.transform="scaleX("+r.toFixed(3)+")";
}
function watchSections(sections){
  if(tocObs){try{tocObs.disconnect();}catch(e){void e;}tocObs=null;}
  if(sections.length<2||typeof IntersectionObserver!=="function")return;
  tocObs=new IntersectionObserver(function(entries){
    for(var i=0;i<entries.length;i++){
      if(entries[i].isIntersecting){
        var sid=entries[i].target.getAttribute("data-sec-id");
        if(sid)setActiveToc(sid);
        break;
      }
    }
  },{rootMargin:"-10% 0px -70% 0px",threshold:0});
  var nodes=secsEl.querySelectorAll("[data-sec-id]");
  for(var j=0;j<nodes.length;j++)tocObs.observe(nodes[j]);
}
function hydrateChartsAndImages(sections){
  var dark=isDark();
  for(var i=0;i<sections.length;i++){
    (function(sec){
      if(sec.chart&&typeof S.renderChart==="function"){
        var box=document.getElementById("rp-chart-"+sec.id);
        if(box){
          var key=JSON.stringify(sec.chart);
          if(chartCache[key]){
            box.innerHTML=(dark?chartCache[key].dark:chartCache[key].light)||chartCache[key].light||chartCache[key].dark||"";
          }else{
            S.renderChart(sec.chart,{width:640}).then(function(res){
              var svg=res&&res.ok!==false&&((isDark()?res.dark:res.light)||res.light||res.dark);
              if(svg){
                chartCache[key]=res;
                var target=document.getElementById("rp-chart-"+sec.id);
                if(target)target.innerHTML=svg;
              }
            },function(err){void err;});
          }
        }
      }
      if(sec.imagePath&&typeof S.loadImage==="function"){
        var img=document.getElementById("rp-img-"+sec.id);
        if(img){
          S.loadImage(sec.imagePath,{fit:1280}).then(function(src){
            var target=document.getElementById("rp-img-"+sec.id);
            if(target&&src){target.src=src;target.hidden=false;}
          },function(err){void err;});
        }
      }
    })(sections[i]);
  }
}
function paint(){
  var data=latestData||{};
  if(paperMode===null)applyPaper(data.theme==="paper"?"paper":"clean");
  var sections=Array.isArray(data.sections)?data.sections:[];
  var sources=Array.isArray(data.sources)?data.sources:[];
  var headMain=document.querySelector(".dz-head-main");
  if(eyebrowEl&&headMain&&eyebrowEl.parentNode!==headMain)headMain.insertBefore(eyebrowEl,headMain.firstChild);
  if(eyebrowEl){
    var cat=typeof data.category==="string"&&data.category.trim()?data.category.trim():"에디토리얼 리포트";
    eyebrowEl.innerHTML='<span class="ed-eyebrow-rule" aria-hidden="true"></span><span>'+S.esc(cat)+'</span>';
  }
  var mins=calcReadMins(data,sections);
  var metaParts=[];
  if(data.author)metaParts.push('<span class="ed-meta-item">'+S.esc(data.author)+'</span>');
  if(data.date)metaParts.push('<span class="ed-meta-item">'+ic("calendar")+S.esc(data.date)+'</span>');
  metaParts.push('<span class="ed-meta-item">'+ic("clock")+'약 '+mins+'분 읽기</span>');
  if(sections.length)metaParts.push('<span class="ed-meta-item">'+sections.length+'개 섹션</span>');
  if(sources.length)metaParts.push('<span class="ed-meta-item">참고 자료 '+sources.length+'건</span>');
  metaEl.innerHTML=metaParts.join("");
  var metrics=Array.isArray(data.metrics)?data.metrics:[];
  metricsEl.hidden=!metrics.length;
  metricsEl.innerHTML=metrics.map(function(m){
    var unit=m.unit?S.esc(m.unit):"";
    var hasDiff=m.prev!==undefined&&m.prev!==null&&String(m.prev)!==""&&String(m.prev)!==String(m.value);
    var val=hasDiff
      ?'<span class="dz-diff"><span class="dz-old">'+S.esc(m.prev)+unit+'</span><span class="dz-arr">→</span><span class="dz-new">'+S.esc(m.value)+unit+'</span></span>'
      :'<span>'+S.esc(m.value)+unit+'</span>';
    var badge=m.tone?'<span class="dz-dot dz-dot-'+S.esc(m.tone)+'" aria-label="'+S.esc(toneLabel(m.tone))+'" title="'+S.esc(toneLabel(m.tone))+'"></span>':"";
    return '<div class="dz-kpi"><div class="dz-kpi-lbl">'+S.esc(m.label)+badge+'</div><div class="dz-kpi-val">'+val+'</div></div>';
  }).join("");
  if(data.summary){
    sumEl.hidden=false;
    sumEl.innerHTML='<div class="ed-summary-kicker"><span>핵심 요약</span><span>약 '+mins+'분 분량</span></div><div class="ed-summary-body">'+formatBody(data.summary)+'</div>';
  }else{
    sumEl.hidden=true;
    sumEl.innerHTML="";
  }
  tocWrap.hidden=sections.length<2;
  tocEl.innerHTML=sections.map(function(sec,idx){
    var clean=cleanHeading(sec.heading);
    var num=(idx+1<10?"0":"")+(idx+1);
    return '<li><a class="ed-toc-link" href="#sec-'+S.esc(sec.id)+'" data-toc-id="'+S.esc(sec.id)+'" data-toc="'+S.esc(clean)+'"'+(idx===0&&!activeTocId?' aria-current="true"':'')+'><span class="ed-toc-num">'+num+'</span><span>'+S.esc(clean)+'</span></a></li>';
  }).join("");
  if(!sections.length){
    secsEl.innerHTML='<section class="ed-sec"><div class="dz-empty">아직 작성된 리포트 섹션이 없어요.</div></section>';
  }else{
    secsEl.innerHTML=sections.map(function(sec,idx){
      var clean=cleanHeading(sec.heading);
      var num=(idx+1<10?"0":"")+(idx+1);
      var callout=sec.callout?'<blockquote class="ed-callout"><span class="ed-callout-q" aria-hidden="true">“</span><div class="ed-callout-tx">'+S.esc(sec.callout)+'</div></blockquote>':"";
      var table=renderTableHtml(sec.table);
      var chart=sec.chart?'<div class="ed-chart" id="rp-chart-'+S.esc(sec.id)+'"><div class="dz-empty" style="padding:12px">차트를 불러오는 중이에요</div></div>':"";
      var fig=sec.imagePath?'<figure class="ed-fig"><img id="rp-img-'+S.esc(sec.id)+'" alt="'+S.esc(sec.caption||clean)+'" hidden>'+(sec.caption?'<figcaption class="ed-figcap">'+S.esc(sec.caption)+'</figcaption>':"")+'</figure>':"";
      return '<section class="ed-sec" id="sec-'+S.esc(sec.id)+'" data-sec-id="'+S.esc(sec.id)+'">'
        +'<div class="ed-sec-hd"><div class="ed-sec-title"><span class="ed-sec-num">'+num+'</span><h2 class="ed-h2">'+S.esc(clean)+'</h2></div>'
        +'<button type="button" class="dz-btn dz-btn-ghost" data-ask-sec="'+S.esc(sec.id)+'" data-no-print data-edit-only>수정 요청</button></div>'
        +(sec.body?'<div class="ed-prose">'+formatBody(sec.body)+'</div>':"")
        +callout+table+chart+fig
        +'</section>';
    }).join("");
    hydrateChartsAndImages(sections);
    watchSections(sections);
  }
  srcWrap.hidden=!sources.length;
  srcEl.innerHTML=sources.map(function(s,idx){
    var note=s.note?'<span class="dz-sub">'+S.esc(s.note)+'</span>':"";
    var url=s.url?'<button type="button" class="dz-host-pill" data-copy-url="'+S.esc(s.url)+'" title="'+S.esc(s.url)+'">'+ic("link")+'<span>'+S.esc(hostOf(s.url))+' ↗</span></button>':"";
    return '<li class="ed-source-item"><span class="ed-source-idx">['+(idx+1)+']</span><span>'+S.esc(s.title)+'</span>'+note+url+'</li>';
  }).join("");
  updateReadProgress();
}
var store=S.bind(function(data){latestData=data||{sections:[]};paint();});
window.addEventListener("scroll",updateReadProgress,{passive:true});
themeBtn.addEventListener("click",function(){
  applyPaper(paperMode==="paper"?"clean":"paper");
  hydrateChartsAndImages(Array.isArray(latestData.sections)?latestData.sections:[]);
});
window.addEventListener("dotz-space:theme",function(){
  hydrateChartsAndImages(Array.isArray(latestData.sections)?latestData.sections:[]);
});
document.getElementById("rp-print").addEventListener("click",function(){
  if(typeof S.print==="function")S.print().catch(function(){S.toast("인쇄 화면을 열지 못했어요");});
});
tocEl.addEventListener("click",function(e){
  var a=e.target.closest("[data-toc]");
  if(!a)return;
  var sid=a.getAttribute("data-toc-id");
  if(sid){
    e.preventDefault();
    setActiveToc(sid);
    var target=document.getElementById("sec-"+sid);
    if(target)target.scrollIntoView({behavior:"smooth",block:"start"});
  }
  if(typeof S.setContext==="function")S.setContext("섹션: "+a.getAttribute("data-toc"));
});
srcEl.addEventListener("click",function(e){
  var b=e.target.closest("[data-copy-url]");
  if(!b)return;
  var u=b.getAttribute("data-copy-url")||"";
  if(typeof S.copyText==="function")S.copyText(u).then(function(){S.toast("출처 주소를 복사했어요");},function(){S.toast(u);});
  else if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(u).then(function(){S.toast("출처 주소를 복사했어요");},function(){S.toast(u);});
  else S.toast(u);
});
secsEl.addEventListener("click",function(e){
  var btn=e.target.closest("[data-ask-sec]");
  if(!btn)return;
  var sid=btn.getAttribute("data-ask-sec");
  var secs=Array.isArray(latestData.sections)?latestData.sections:[];
  var sec=secs.find(function(x){return x.id===sid;});
  if(!sec)return;
  if(typeof S.setContext==="function")S.setContext("섹션: "+cleanHeading(sec.heading));
  S.askAgent('"'+cleanHeading(sec.heading)+'" 섹션의 내용을 보완하고 다듬어 주세요.',{section:sec}).then(
    function(){S.toast("섹션 수정을 요청했어요");},
    function(){S.toast("요청을 보내지 못했어요");}
  );
});
document.getElementById("dz-ask").addEventListener("click",function(){
  S.askAgent("이 리포트의 요약, 근거 수치, 결론을 검토해서 보완해 주세요.",store.get().data).then(
    function(){S.toast("에이전트에게 보완을 요청했어요");},
    function(){S.toast("요청을 보내지 못했어요");}
  );
});
`.trim();

export function renderReportSpace(
	title: string,
	subtitle?: string,
	data?: Record<string, unknown>,
): { html: string; state: Record<string, unknown> } {
	const state = normalizeReportState({ ...(data ?? {}), ...(subtitle && !data?.subtitle ? { subtitle } : {}) });
	const html = buildShell({
		title,
		subtitle: typeof state.subtitle === "string" ? state.subtitle : subtitle,
		kit: "editorial",
		wrapClass: "ed-wrap",
		headerActionsHtml: [
			`<button type="button" class="dz-btn" id="rp-theme">${svgIcon("sun")}<span id="rp-theme-lbl">용지 모드</span></button>`,
			`<button type="button" class="dz-btn" id="rp-print">${svgIcon("print")}<span>인쇄</span></button>`,
			`<button type="button" class="dz-btn dz-btn-primary" id="dz-ask" data-edit-only>${svgIcon("spark")}<span>보완 요청</span></button>`,
		].join(""),
		bodyHtml: `
  <div class="ed-eyebrow" id="rp-eyebrow"></div>
  <div class="ed-meta" id="rp-meta"></div>
  <section class="dz-kpi-grid ed-kpi-strip" id="rp-metrics"></section>
  <div class="ed-layout">
    <details class="ed-toc-box" id="rp-toc-wrap" open data-no-print>
      <summary class="ed-toc-sum">목차</summary>
      <div class="ed-toc-prog" aria-hidden="true"><div class="ed-toc-prog-bar" id="rp-toc-prog-bar"></div></div>
      <ul class="ed-toc-list" id="rp-toc"></ul>
    </details>
    <div class="ed-doc">
      <div class="ed-summary" id="rp-summary" hidden></div>
      <div id="rp-sections"></div>
      <section class="ed-sec" id="rp-sources-wrap" hidden>
        <div class="ed-sec-hd"><h2 class="ed-h2">참고 자료</h2></div>
        <ul class="ed-sources" id="rp-sources"></ul>
      </section>
    </div>
  </div>`,
		scriptBody: REPORT_SCRIPT,
	});
	return { html, state };
}

function parsePipeCells(line: string): string[] {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map(c => c.trim());
}

function isSeparatorLine(line: string): boolean {
	const trimmed = line.trim();
	return /^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(trimmed);
}

export function parseMarkdownToReport(
	markdown: string,
	opts?: { title?: string; subtitle?: string; author?: string; date?: string; theme?: "clean" | "paper" },
): { title: string; subtitle?: string; state: Record<string, unknown> } {
	const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
	let docTitle = opts?.title?.trim() || "";
	const introLines: string[] = [];
	const sections: ReportSection[] = [];
	const sources: ReportSource[] = [];
	let cur: ReportSection | null = null;
	let curBody: string[] = [];
	let inSources = false;

	const flushSection = () => {
		if (!cur) return;
		cur.body = curBody.join("\n").trim();
		sections.push(cur);
		cur = null;
		curBody = [];
	};

	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!;
		const fence = /^```(\w+)?\s*$/.exec(line.trim());
		if (fence) {
			const lang = (fence[1] ?? "").toLowerCase();
			const buf: string[] = [];
			i++;
			while (i < lines.length && !/^```\s*$/.test(lines[i]!.trim())) {
				buf.push(lines[i]!);
				i++;
			}
			i++;
			if (lang === "chart") {
				try {
					const parsed = JSON.parse(buf.join("\n"));
					if (isObj(parsed)) {
						if (!cur) cur = { id: `sec-${sections.length + 1}`, heading: "차트 분석", body: "" };
						cur.chart = parsed;
					}
				} catch (err) {
					void err;
				}
			} else if (cur) {
				curBody.push(buf.join("\n"));
			}
			continue;
		}

		const h1 = /^#\s+(.+)$/.exec(line.trim());
		if (h1 && !docTitle && !cur) {
			docTitle = h1[1]!.trim().slice(0, 60);
			i++;
			continue;
		}

		const h2 = /^#{2,3}\s+(.+)$/.exec(line.trim());
		if (h2) {
			flushSection();
			const heading = h2[1]!.trim();
			if (/^(?:참고\s*자료|출처|references|sources)$/i.test(heading)) {
				inSources = true;
			} else {
				inSources = false;
				cur = { id: `sec-${sections.length + 1}`, heading, body: "" };
			}
			i++;
			continue;
		}

		if (inSources) {
			const item = /^\s*[-*•\d.)]+\s+(.+)$/.exec(line);
			if (item) {
				const raw = item[1]!.trim();
				const link = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/.exec(raw);
				if (link) sources.push({ title: link[1]!.trim(), url: link[2]!.trim() });
				else sources.push({ title: raw });
			}
			i++;
			continue;
		}

		if (line.includes("|") && i + 1 < lines.length && isSeparatorLine(lines[i + 1]!)) {
			const headers = parsePipeCells(line);
			const rows: string[][] = [];
			i += 2;
			while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim().length > 0) {
				rows.push(parsePipeCells(lines[i]!));
				i++;
			}
			if (!cur) cur = { id: `sec-${sections.length + 1}`, heading: "데이터 표", body: "" };
			cur.table = { headers, rows };
			continue;
		}

		const quote = /^>\s?(.*)$/.exec(line.trim());
		if (quote) {
			const qLines = [quote[1]!.trim()];
			i++;
			while (i < lines.length && /^>\s?/.test(lines[i]!.trim())) {
				qLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
				i++;
			}
			const callout = qLines.filter(Boolean).join(" ");
			if (callout) {
				if (!cur) cur = { id: `sec-${sections.length + 1}`, heading: "핵심 요약", body: "" };
				cur.callout = cur.callout ? `${cur.callout}\n${callout}` : callout;
			}
			continue;
		}

		const img = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(line.trim());
		if (img) {
			const ref = img[2]!.trim();
			if (!/^https?:/i.test(ref)) {
				if (!cur) cur = { id: `sec-${sections.length + 1}`, heading: "시각 자료", body: "" };
				cur.imagePath = ref;
				if (img[1]!.trim()) cur.caption = img[1]!.trim();
			}
			i++;
			continue;
		}

		if (cur) curBody.push(line);
		else if (line.trim()) introLines.push(line.trim());
		i++;
	}
	flushSection();

	const summary = introLines.join("\n").trim();
	if (!sections.length && summary) {
		sections.push({ id: "sec-1", heading: "본문", body: summary });
	}
	const title = (docTitle || "분석 리포트").slice(0, 60);
	const state = normalizeReportState({
		...(opts?.subtitle ? { subtitle: opts.subtitle } : {}),
		...(opts?.author ? { author: opts.author } : {}),
		...(opts?.date ? { date: opts.date } : {}),
		theme: opts?.theme ?? "clean",
		...(summary && sections.length > 0 && sections[0]?.heading !== "본문" ? { summary } : {}),
		sections,
		sources,
	});
	return { title, subtitle: opts?.subtitle, state };
}
