import { buildShell, svgIcon } from "./spaces-shell.ts";

function normalizeResearchState(data?: Record<string, unknown>): Record<string, unknown> {
	const rawNotes = Array.isArray(data?.notes) ? data.notes : [];
	const notes = rawNotes
		.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object")
		.map((x, idx) => ({
			id: typeof x.id === "string" && x.id.trim() ? x.id.trim() : `n-${idx + 1}`,
			title: typeof x.title === "string" ? x.title : "",
			summary: typeof x.summary === "string" ? x.summary : "",
			...(typeof x.url === "string" && x.url.trim() ? { url: x.url.trim() } : {}),
			...(Array.isArray(x.tags) ? { tags: x.tags.map(String).filter(Boolean) } : {}),
			pinned: Boolean(x.pinned),
		}))
		.filter(x => x.title.trim().length > 0 || x.summary.trim().length > 0);
	return { ...(data ?? {}), notes };
}

function normalizeDashboardState(data?: Record<string, unknown>): Record<string, unknown> {
	const rawMetrics = Array.isArray(data?.metrics) ? data.metrics : [];
	const metrics = rawMetrics
		.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object")
		.map((x, idx) => {
			const tone = x.tone === "ok" || x.tone === "warn" || x.tone === "err" ? x.tone : "";
			const series = Array.isArray(x.series)
				? x.series.map(Number).filter(n => Number.isFinite(n))
				: undefined;
			return {
				id: typeof x.id === "string" && x.id.trim() ? x.id.trim() : `m-${idx + 1}`,
				label: typeof x.label === "string" ? x.label : "",
				value: x.value !== undefined && x.value !== null ? String(x.value) : "",
				...(x.prev !== undefined && x.prev !== null && String(x.prev) !== "" ? { prev: String(x.prev) } : {}),
				...(typeof x.unit === "string" && x.unit.trim() ? { unit: x.unit.trim() } : {}),
				...(tone ? { tone } : {}),
				...(series && series.length >= 2 ? { series } : {}),
			};
		})
		.filter(x => x.label.trim().length > 0);
	const rawItems = Array.isArray(data?.items) ? data.items : [];
	const items = rawItems
		.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object")
		.map((x, idx) => ({
			id: typeof x.id === "string" && x.id.trim() ? x.id.trim() : `d-${idx + 1}`,
			title: typeof x.title === "string" ? x.title : "",
			detail: typeof x.detail === "string" ? x.detail : "",
			...(typeof x.status === "string" && x.status.trim() ? { status: x.status.trim() } : {}),
			...(typeof x.updatedAt === "string" && x.updatedAt.trim() ? { updatedAt: x.updatedAt.trim() } : {}),
		}))
		.filter(x => x.title.trim().length > 0);
	return { ...(data ?? {}), metrics, items };
}

const RESEARCH_CSS = `
.rs-wrap{max-width:1120px}
.rs-shell{display:grid;grid-template-columns:230px minmax(0,1fr);gap:20px;align-items:start}
.rs-side{position:sticky;top:16px;display:flex;flex-direction:column;gap:14px;min-width:0}
.rs-search-box{display:flex;align-items:center;gap:8px;height:36px;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius-ctl);padding:0 10px}
.rs-search-box:focus-within{border-color:var(--dz-accent)}
.rs-search-box .dz-svg{color:var(--dz-sub);flex-shrink:0}
.rs-search-in{border:0;background:transparent;color:var(--dz-text);font:inherit;font-size:13px;line-height:1.45;flex:1;min-width:0;outline:none;padding:0;height:100%}
.rs-nav-group{display:flex;flex-direction:column;gap:2px}
.rs-nav-sec{font-size:12px;font-weight:700;color:var(--dz-sub);padding:4px 10px 4px;letter-spacing:.01em}
.rs-nav-btn{width:100%;border:0;background:transparent;color:var(--dz-text-2);border-radius:var(--dz-radius-ctl);padding:8px 10px;font:inherit;font-size:13px;line-height:1.45;font-weight:600;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;touch-action:manipulation;user-select:none;min-height:36px}
.rs-nav-btn[aria-selected="true"]{background:var(--dz-accent-soft);color:var(--dz-accent)}
.rs-nav-lbl{display:inline-flex;align-items:center;gap:7px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rs-nav-cnt{font-family:var(--dz-mono);font-size:12px;color:var(--dz-sub);flex-shrink:0}
.rs-nav-btn[aria-selected="true"] .rs-nav-cnt{color:var(--dz-accent)}
.rs-main{min-width:0;display:flex;flex-direction:column;gap:14px}
.rs-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid var(--dz-line)}
.rs-bar-l{display:flex;align-items:center;gap:8px;min-width:0}
.rs-bar-title{margin:0;font-size:15px;font-weight:700;color:var(--dz-text);line-height:1.4}
.rs-reader{background:var(--dz-surface);border:1px solid var(--dz-line-2);border-radius:var(--dz-radius);padding:20px 22px;display:flex;flex-direction:column;gap:14px}
.rs-reader-hd{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.rs-reader-title{margin:0;font-size:19px;font-weight:700;line-height:1.35;letter-spacing:-.02em;color:var(--dz-text);text-wrap:balance;overflow-wrap:anywhere}
.rs-reader-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.rs-reader-body{margin:0;font-size:15px;line-height:1.78;color:var(--dz-text);max-width:30em;white-space:pre-wrap;word-break:keep-all;overflow-wrap:break-word;text-wrap:pretty}
.rs-reader-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-top:12px;border-top:1px solid var(--dz-line)}
.rs-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;align-items:stretch}
.rs-card{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:16px 18px;display:flex;flex-direction:column;gap:10px;min-width:0}
.rs-card.is-pinned{border-color:var(--dz-line-2)}
.rs-card.is-reading{border-color:var(--dz-accent)}
.rs-hd{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.rs-hd-main{display:flex;align-items:flex-start;gap:6px;min-width:0;flex:1}
.rs-pin-mark{color:var(--dz-sub);margin-top:3px;flex-shrink:0}
.rs-title{font-size:16px;font-weight:700;line-height:1.4;letter-spacing:-.015em;color:var(--dz-text);text-wrap:balance;overflow-wrap:anywhere;flex:1;min-width:0}
.rs-acts{display:flex;align-items:center;gap:2px;flex-shrink:0}
.rs-sum{margin:0;font-size:14px;line-height:1.65;color:var(--dz-text-2);max-width:30em;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;word-break:keep-all;overflow-wrap:break-word;text-wrap:pretty}
.rs-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:auto;padding-top:8px;border-top:1px solid var(--dz-line)}
.rs-foot-l{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;flex:1}
.rs-tags-row{display:flex;gap:5px;flex-wrap:wrap}
.rs-tag-chip{border:0;background:var(--dz-surface-2);color:var(--dz-text-2);border-radius:999px;padding:3px 9px;font:inherit;font-size:12px;line-height:1.45;font-weight:600;cursor:pointer;touch-action:manipulation;user-select:none}
.rs-read-btn{border:0;background:transparent;color:var(--dz-accent);font:inherit;font-size:13px;line-height:1.4;font-weight:600;cursor:pointer;padding:4px 6px;border-radius:6px;white-space:nowrap;touch-action:manipulation;user-select:none}
.rs-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.rs-form-grid textarea{grid-column:1/-1;min-height:80px;resize:vertical}
@media (hover:hover) and (pointer:fine){
  .rs-nav-btn:hover:not([aria-selected="true"]){background:var(--dz-surface-2);color:var(--dz-text)}
  .rs-tag-chip:hover{background:var(--dz-line);color:var(--dz-text)}
  .rs-read-btn:hover{background:var(--dz-accent-soft)}
}
@media (max-width:860px){
  .rs-shell{grid-template-columns:1fr;gap:14px}
  .rs-side{position:static;gap:10px}
  .rs-nav-group{flex-direction:row;flex-wrap:wrap;gap:6px}
  .rs-nav-sec{width:100%;padding:2px 2px 0}
  .rs-nav-btn{width:auto;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:999px;padding:6px 12px}
  .rs-nav-btn[aria-selected="true"]{border-color:var(--dz-accent)}
}
@media (max-width:680px){.rs-grid{grid-template-columns:1fr}}
@media(max-width:560px){.rs-grid{grid-template-columns:1fr}.rs-form-grid{grid-template-columns:1fr}}
@media (pointer:coarse),(max-width:640px){
  .rs-nav-btn,.rs-tag-chip,.rs-read-btn{min-height:44px;min-width:44px;padding:10px 14px;display:inline-flex;align-items:center}
  .rs-search-in{font-size:16px;min-height:44px}
}
`.trim();

const RESEARCH_SCRIPT = `
var query="",activeTag="",editingId="",readingId="",latestData={notes:[]};
var qEl=document.getElementById("rs-q"),navEl=document.getElementById("rs-nav"),tagsEl=document.getElementById("rs-tags"),listEl=document.getElementById("rs-list"),countEl=document.getElementById("rs-count"),barTitle=document.getElementById("rs-bar-title"),clearBtn=document.getElementById("rs-clear"),readerEl=document.getElementById("rs-reader");
var drawer=wireDrawer("rs-add-btn","rs-form","rs-title");
function hostOf(u){
  var raw=String(u||"").trim();
  if(!raw)return "";
  try{var p=new URL(raw);return (p.hostname||"").replace(/^www\\./i,"")||raw;}
  catch(err){var m=/^https?:\\/\\/(?:www\\.)?([^\\/?#]+)/i.exec(raw);return m?m[1]:raw;}
}
function paintReader(notes,ro){
  if(!readingId){readerEl.hidden=true;readerEl.innerHTML="";return;}
  var note=notes.find(function(x){return x.id===readingId;});
  if(!note){readingId="";readerEl.hidden=true;readerEl.innerHTML="";return;}
  var host=note.url?'<button type="button" class="dz-host-pill" data-copy-url="'+S.esc(note.url)+'" title="'+S.esc(note.url)+'">'+ic("link")+'<span>'+S.esc(hostOf(note.url))+' ↗</span></button>':"";
  var pills=Array.isArray(note.tags)?note.tags.map(function(t){return '<button type="button" class="rs-tag-chip" data-tag="'+S.esc(t)+'">#'+S.esc(t)+'</button>';}).join(""):"";
  var pinPill=note.pinned?'<span class="dz-pill">'+ic("pin")+'고정됨</span>':"";
  readerEl.hidden=false;
  readerEl.innerHTML='<div class="rs-reader-hd"><h2 class="rs-reader-title">'+S.esc(note.title||"제목 없음")+'</h2><button type="button" class="dz-icon-btn" data-reader-close="1" aria-label="닫기" title="닫기">'+ic("x")+'</button></div>'
    +(pinPill||host||pills?'<div class="rs-reader-meta">'+pinPill+host+pills+'</div>':"")
    +(note.summary?'<p class="rs-reader-body">'+S.esc(note.summary)+'</p>':'<p class="dz-sub" style="margin:0">등록된 요약 내용이 없어요.</p>')
    +'<div class="rs-reader-foot">'
    +'<button type="button" class="dz-btn" data-ask-note="'+S.esc(note.id)+'" data-edit-only>'+ic("spark")+'<span>이 노트로 질문하기</span></button>'
    +(ro?"":'<div class="rs-acts"><button type="button" class="dz-btn dz-btn-ghost" data-pin="'+S.esc(note.id)+'">'+ic("pin")+'<span>'+(note.pinned?"고정 해제":"상단 고정")+'</span></button><button type="button" class="dz-btn dz-btn-ghost" data-del="'+S.esc(note.id)+'">'+ic("trash")+'<span>삭제</span></button></div>')
    +'</div>';
}
function paint(){
  var ro=!!(S.isReadOnly&&S.isReadOnly()),notes=Array.isArray(latestData.notes)?latestData.notes.slice():[];
  var pinnedCount=0,tagCounts={};
  for(var i=0;i<notes.length;i++){
    if(notes[i].pinned)pinnedCount++;
    var ts=Array.isArray(notes[i].tags)?notes[i].tags:[];
    for(var j=0;j<ts.length;j++)tagCounts[ts[j]]=(tagCounts[ts[j]]||0)+1;
  }
  navEl.innerHTML='<button type="button" class="rs-nav-btn" data-tag="" aria-selected="'+(activeTag===""?"true":"false")+'"><span class="rs-nav-lbl">'+ic("list")+'<span>전체</span></span><span class="rs-nav-cnt">'+notes.length+'</span></button>'
    +'<button type="button" class="rs-nav-btn" data-tag="__pinned__" aria-selected="'+(activeTag==="__pinned__"?"true":"false")+'"><span class="rs-nav-lbl">'+ic("pin")+'<span>고정됨</span></span><span class="rs-nav-cnt">'+pinnedCount+'</span></button>';
  var tagKeys=Object.keys(tagCounts).sort();
  tagsEl.hidden=!tagKeys.length;
  tagsEl.innerHTML=(tagKeys.length?'<div class="rs-nav-sec">태그</div>':"")+tagKeys.map(function(t){
    return '<button type="button" class="rs-nav-btn" data-tag="'+S.esc(t)+'" aria-selected="'+(activeTag===t?"true":"false")+'"><span class="rs-nav-lbl"><span>#'+S.esc(t)+'</span></span><span class="rs-nav-cnt">'+tagCounts[t]+'</span></button>';
  }).join("");
  var q=query.trim().toLowerCase();
  notes.sort(function(a,b){return (b.pinned?1:0)-(a.pinned?1:0);});
  var shown=notes.filter(function(n){
    if(activeTag==="__pinned__"&&!n.pinned)return false;
    if(activeTag&&activeTag!=="__pinned__"&&!(Array.isArray(n.tags)&&n.tags.indexOf(activeTag)>=0))return false;
    if(!q)return true;
    return ((n.title||"")+" "+(n.summary||"")+" "+(n.url||"")+" "+(Array.isArray(n.tags)?n.tags.join(" "):"")).toLowerCase().indexOf(q)>=0;
  });
  barTitle.textContent=activeTag==="__pinned__"?"고정된 노트":activeTag?"#"+activeTag:"전체 라이브러리";
  countEl.textContent=shown.length===notes.length?notes.length+"개":shown.length+" / "+notes.length;
  clearBtn.hidden=!(activeTag||q);
  paintReader(notes,ro);
  if(!shown.length){listEl.innerHTML='<div class="dz-card dz-empty" style="grid-column:1/-1">조건에 맞는 리서치 노트가 없어요.</div>';return;}
  listEl.innerHTML=shown.map(function(n){
    var pills=Array.isArray(n.tags)?n.tags.map(function(t){return '<button type="button" class="rs-tag-chip" data-tag="'+S.esc(t)+'">#'+S.esc(t)+'</button>';}).join(""):"";
    var titleHtml=editingId===n.id&&!ro?'<input class="dz-inline-input" data-edit-input="'+S.esc(n.id)+'" value="'+S.esc(n.title||"")+'">':'<div class="rs-title'+(ro?"":" dz-inline-edit")+'" data-edit="'+S.esc(n.id)+'">'+S.esc(n.title||"제목 없음")+'</div>';
    var pinMark=n.pinned?'<span class="rs-pin-mark" aria-label="고정됨" title="고정됨">'+ic("pin")+'</span>':"";
    var host=n.url?'<button type="button" class="dz-host-pill" data-copy-url="'+S.esc(n.url)+'" title="'+S.esc(n.url)+'">'+ic("link")+'<span>'+S.esc(hostOf(n.url))+' ↗</span></button>':"";
    return '<article class="rs-card'+(n.pinned?" is-pinned":"")+(readingId===n.id?" is-reading":"")+'">'
      +'<div class="rs-hd"><div class="rs-hd-main">'+pinMark+titleHtml+'</div><div class="rs-acts" data-edit-only><button type="button" class="dz-icon-btn" data-pin="'+S.esc(n.id)+'" aria-pressed="'+(n.pinned?"true":"false")+'" aria-label="'+(n.pinned?"고정 해제":"상단 고정")+'" title="'+(n.pinned?"고정 해제":"상단 고정")+'">'+ic("pin")+'</button><button type="button" class="dz-icon-btn" data-del="'+S.esc(n.id)+'" aria-label="삭제" title="삭제">'+ic("trash")+'</button></div></div>'
      +(n.summary?'<p class="rs-sum">'+S.esc(n.summary)+'</p>':"")
      +'<div class="rs-foot"><div class="rs-foot-l">'+host+(pills?'<div class="rs-tags-row">'+pills+'</div>':"")+'</div><button type="button" class="rs-read-btn" data-read="'+S.esc(n.id)+'">'+(readingId===n.id?"닫기":"자세히 보기")+'</button></div>'
      +'</article>';
  }).join("");
  if(editingId)focusEdit(listEl);
}
var store=S.bind(function(data){latestData=data||{notes:[]};paint();});
qEl.addEventListener("input",function(){query=qEl.value;paint();});
clearBtn.addEventListener("click",function(){query="";activeTag="";qEl.value="";paint();});
function onTagSelect(e){var b=e.target.closest("[data-tag]");if(!b)return;activeTag=b.getAttribute("data-tag")||"";paint();}
navEl.addEventListener("click",onTagSelect);
tagsEl.addEventListener("click",onTagSelect);
wireEdit(listEl,function(id,val){
  if(!editingId)return;editingId="";var next=String(val||"").trim();if(!next){paint();return;}
  store.update(function(d){var notes=Array.isArray(d.notes)?d.notes:[];for(var i=0;i<notes.length;i++)if(notes[i].id===id)notes[i].title=next;d.notes=notes;return d;}).catch(function(){S.toast("수정에 실패했어요");});
},function(){editingId="";paint();});
function handleNoteClick(e){
  var closeR=e.target.closest("[data-reader-close]");if(closeR){readingId="";paint();return;}
  var tagBtn=e.target.closest("[data-tag]");if(tagBtn){activeTag=tagBtn.getAttribute("data-tag")||"";paint();return;}
  var cp=e.target.closest("[data-copy-url]");
  if(cp){var u=cp.getAttribute("data-copy-url")||"";if(typeof S.copyText==="function")S.copyText(u).then(function(){S.toast("출처 주소를 복사했어요");},function(){S.toast(u);});else if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(u).then(function(){S.toast("출처 주소를 복사했어요");},function(){S.toast(u);});else S.toast(u);return;}
  var rd=e.target.closest("[data-read]");
  if(rd){var rid=rd.getAttribute("data-read")||"";readingId=readingId===rid?"":rid;paint();if(readingId&&readerEl.scrollIntoView)readerEl.scrollIntoView({behavior:"smooth",block:"nearest"});return;}
  var askN=e.target.closest("[data-ask-note]");
  if(askN){
    var aid=askN.getAttribute("data-ask-note");
    var found=(Array.isArray(latestData.notes)?latestData.notes:[]).find(function(x){return x.id===aid;});
    if(found){S.askAgent('"'+found.title+'" 리서치 노트를 더 깊게 분석하고 후속 조사 포인트를 제안해 주세요.',{note:found}).then(function(){S.toast("노트 분석을 요청했어요");},function(){S.toast("요청을 보내지 못했어요");});}
    return;
  }
  var ro=!!(S.isReadOnly&&S.isReadOnly());if(ro)return;
  var ed=e.target.closest("[data-edit]");if(ed){editingId=ed.getAttribute("data-edit")||"";paint();return;}
  var pin=e.target.closest("[data-pin]");
  if(pin){var id=pin.getAttribute("data-pin");store.update(function(d){var notes=Array.isArray(d.notes)?d.notes:[];for(var i=0;i<notes.length;i++)if(notes[i].id===id)notes[i].pinned=!notes[i].pinned;d.notes=notes;return d;}).catch(function(){S.toast("고정 변경에 실패했어요");});return;}
  var del=e.target.closest("[data-del]");
  if(del){var did=del.getAttribute("data-del");if(readingId===did)readingId="";store.update(function(d){d.notes=(Array.isArray(d.notes)?d.notes:[]).filter(function(x){return x.id!==did;});return d;}).then(function(){S.toast("노트를 삭제했어요",{undo:function(){store.undo();}});},function(){S.toast("삭제에 실패했어요");});}
}
listEl.addEventListener("click",handleNoteClick);
readerEl.addEventListener("click",handleNoteClick);
document.addEventListener("keydown",function(e){if(e.key==="Escape"&&readingId){readingId="";paint();}});
document.getElementById("rs-form").addEventListener("submit",function(e){
  e.preventDefault();
  var titleEl=document.getElementById("rs-title"),tagEl=document.getElementById("rs-tag-in"),sumEl=document.getElementById("rs-sum"),urlEl=document.getElementById("rs-url"),t=titleEl.value.trim();
  if(!t)return;
  var tags=tagEl.value.split(",").map(function(x){return x.trim();}).filter(Boolean),next={id:uid("n"),title:t,summary:sumEl.value.trim(),pinned:false};
  if(tags.length)next.tags=tags;if(urlEl.value.trim())next.url=urlEl.value.trim();
  store.update(function(d){if(!Array.isArray(d.notes))d.notes=[];d.notes.unshift(next);return d;}).then(function(){titleEl.value="";tagEl.value="";sumEl.value="";urlEl.value="";drawer.close();S.toast("노트를 저장했어요");},function(){S.toast("저장에 실패했어요");});
});
document.getElementById("dz-ask").addEventListener("click",function(){S.askAgent("모아둔 리서치 노트를 바탕으로 핵심 인사이트와 다음 액션을 요약해 주세요.",store.get().data).then(function(){S.toast("에이전트에게 핵심 정리를 요청했어요");},function(){S.toast("요청을 보내지 못했어요");});});
`.trim();

export function renderResearchSpace(
	title: string,
	subtitle?: string,
	data?: Record<string, unknown>,
): { html: string; state: Record<string, unknown> } {
	const state = normalizeResearchState(data);
	const html = buildShell({
		title,
		subtitle,
		wrapClass: "rs-wrap",
		extraCss: RESEARCH_CSS,
		headerActionsHtml: [
			`<button type="button" class="dz-btn dz-btn-primary" id="rs-add-btn" aria-expanded="false" aria-controls="rs-form" data-edit-only>${svgIcon("plus")}<span>노트 추가</span></button>`,
			`<button type="button" class="dz-btn" id="dz-ask" data-edit-only>${svgIcon("spark")}<span>핵심 정리</span></button>`,
		].join(""),
		bodyHtml: `
  <form class="dz-drawer" id="rs-form" hidden data-edit-only>
    <div class="dz-drawer-hd"><span class="dz-drawer-title">새 리서치 노트</span><button type="button" class="dz-icon-btn" data-drawer-close="1" aria-label="닫기">${svgIcon("x")}</button></div>
    <div class="rs-form-grid"><input class="dz-input" id="rs-title" placeholder="노트 제목" required><input class="dz-input" id="rs-tag-in" placeholder="태그 (쉼표로 구분)"><textarea class="dz-input" id="rs-sum" placeholder="핵심 내용을 적어 주세요"></textarea><input class="dz-input" id="rs-url" placeholder="참고 출처 URL (선택)" style="grid-column:1/-1"></div>
    <div class="dz-drawer-acts"><button type="button" class="dz-btn dz-btn-ghost" data-drawer-close="1">취소</button><button type="submit" class="dz-btn dz-btn-primary">노트 저장</button></div>
  </form>
  <div class="rs-shell">
    <aside class="rs-side" aria-label="라이브러리 필터">
      <div class="rs-search-box">${svgIcon("search")}<input class="rs-search-in" id="rs-q" placeholder="제목·내용·태그 검색" aria-label="노트 검색"></div>
      <nav class="rs-nav-group" id="rs-nav" role="tablist" aria-label="보기 선택"></nav>
      <div class="rs-nav-group" id="rs-tags" role="tablist" aria-label="태그 목록" hidden></div>
    </aside>
    <div class="rs-main">
      <div class="rs-bar">
        <div class="rs-bar-l"><h2 class="rs-bar-title" id="rs-bar-title">전체 라이브러리</h2><span class="dz-pill" id="rs-count">0개</span></div>
        <button type="button" class="dz-btn dz-btn-ghost" id="rs-clear" hidden>필터 초기화</button>
      </div>
      <section class="rs-reader" id="rs-reader" aria-live="polite" hidden></section>
      <section class="rs-grid" id="rs-list"></section>
    </div>
  </div>`,
		scriptBody: RESEARCH_SCRIPT,
	});
	return { html, state };
}

const DASHBOARD_CSS = `
.db-wrap{max-width:1120px}
.db-kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;margin-bottom:14px}
.db-kpi{background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius);padding:16px 18px;min-width:0;display:flex;flex-direction:column;gap:8px}
.db-kpi-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.db-kpi-lbl{font-size:12px;font-weight:600;color:var(--dz-sub);line-height:1.4;overflow-wrap:anywhere}
.db-kpi-mid{display:flex;align-items:flex-end;justify-content:space-between;gap:10px;min-width:0}
.db-kpi-val{font-size:26px;font-weight:700;letter-spacing:-.03em;line-height:1.2;color:var(--dz-text);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.db-spark{width:64px;height:24px;flex-shrink:0;display:block}
.db-kpi-sub{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;line-height:1.45;color:var(--dz-sub)}
.db-viz-grid{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:14px;margin-bottom:14px;align-items:stretch}
.db-viz-grid .dz-card{margin-bottom:0;display:flex;flex-direction:column;min-width:0}
.db-viz-grid.is-single{grid-template-columns:1fr}
.db-legend-inline{display:inline-flex;align-items:center;gap:12px;font-size:12px;color:var(--dz-sub);flex-wrap:wrap}
.db-swatch-wrap{display:inline-flex;align-items:center;gap:5px}
.db-swatch{width:10px;height:10px;border-radius:3px;display:inline-block;flex-shrink:0}
.db-swatch-prev{background:var(--dz-line-2)}
.db-swatch-cur{background:var(--dz-text-2)}
.db-chart-svg{display:block;width:100%;height:auto}
.db-donut-box{display:flex;align-items:center;justify-content:center;gap:22px;flex:1;padding:6px 0;flex-wrap:wrap}
.db-donut-svg{width:136px;height:136px;flex-shrink:0;display:block}
.db-donut-list{display:flex;flex-direction:column;gap:9px;min-width:140px;flex:1}
.db-donut-row{display:flex;align-items:center;gap:8px;font-size:13px;line-height:1.45;color:var(--dz-text-2);font-weight:600}
.db-donut-val{font-family:var(--dz-mono);font-size:12px;color:var(--dz-sub);margin-left:auto;white-space:nowrap}
.db-feed-ctl{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.db-feed-ctl .dz-tabs{margin-bottom:0}
.db-search-box{display:flex;align-items:center;gap:7px;height:32px;background:var(--dz-surface);border:1px solid var(--dz-line);border-radius:var(--dz-radius-ctl);padding:0 10px;min-width:200px;flex:0 1 260px}
.db-search-box:focus-within{border-color:var(--dz-accent)}
.db-search-box .dz-svg{color:var(--dz-sub);flex-shrink:0}
.db-search-in{border:0;background:transparent;color:var(--dz-text);font:inherit;font-size:13px;line-height:1.45;flex:1;min-width:0;outline:none;padding:0;height:100%}
.db-item-row{display:flex;align-items:center;gap:12px;min-height:44px;padding:10px 2px;border-bottom:1px solid var(--dz-line);min-width:0}
.db-item-row:last-child{border-bottom:0}
.db-item-main{flex:1;min-width:0}
.db-item-title{font-size:14px;font-weight:600;color:var(--dz-text);line-height:1.45;overflow-wrap:anywhere}
.db-detail{font-size:13px;color:var(--dz-sub);margin-top:2px;line-height:1.5;max-width:34em;overflow-wrap:anywhere}
.db-item-right{display:flex;align-items:center;gap:8px;flex-shrink:0}
.db-time{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--dz-sub);white-space:nowrap}
.db-time .dz-svg{width:13px;height:13px}
@media (max-width:780px){
  .db-viz-grid{grid-template-columns:1fr}
  .db-search-box{flex:1 1 100%;min-width:0}
}
@media (pointer:coarse),(max-width:640px){
  #db-filters .dz-tab{min-height:46px;min-width:48px;padding:10px 14px}
  .db-search-in{font-size:16px;min-height:44px}
  .db-item-row{align-items:flex-start}
}
`.trim();

const DASHBOARD_SCRIPT = `
var metricsEl=document.getElementById("db-metrics"),vizGrid=document.getElementById("db-viz-grid"),chartWrap=document.getElementById("db-chart-wrap"),chartEl=document.getElementById("db-chart"),chartNote=document.getElementById("db-chart-note"),donutWrap=document.getElementById("db-donut-wrap"),donutEl=document.getElementById("db-donut"),donutTot=document.getElementById("db-donut-tot"),itemsEl=document.getElementById("db-items"),countEl=document.getElementById("db-count"),filtersEl=document.getElementById("db-filters"),qEl=document.getElementById("db-q");
var statusFilter="all",searchQ="",latestData={metrics:[],items:[]};
function toneClass(t){return t==="ok"?"dz-pill-ok":t==="warn"?"dz-pill-warn":t==="err"?"dz-pill-err":"";}
function toneColor(t){return t==="ok"?"var(--dz-ok)":t==="warn"?"var(--dz-warn)":t==="err"?"var(--dz-err)":"var(--dz-accent)";}
function statusLabel(t){return t==="ok"?"정상":t==="warn"?"주의":t==="err"?"경고":String(t||"");}
function parseNum(v){
  var s=String(v==null?"":v).replace(/,/g,"").trim();
  var m=/-?\\d+(?:\\.\\d+)?/.exec(s);
  if(!m)return null;
  var n=Number(m[0]);
  return isFinite(n)?n:null;
}
function buildSparkline(m){
  var stroke=toneColor(m.tone);
  var pts=[];
  if(Array.isArray(m.series)&&m.series.length>=2){
    pts=m.series.map(Number).filter(function(n){return isFinite(n);});
  }else{
    var cn=parseNum(m.value),pn=parseNum(m.prev);
    if(cn!==null&&pn!==null){
      var d=cn-pn;
      pts=[pn,pn+d*0.25,pn+d*0.55,pn+d*0.8,cn];
    }else if(cn!==null){
      return '<svg class="db-spark" viewBox="0 0 64 24" aria-hidden="true"><rect x="2" y="14" width="60" height="4" rx="2" fill="var(--dz-surface-2)"/><rect x="2" y="14" width="42" height="4" rx="2" fill="'+stroke+'"/></svg>';
    }else{
      return "";
    }
  }
  if(pts.length<2)return "";
  var mn=Math.min.apply(null,pts),mx=Math.max.apply(null,pts),span=mx-mn;
  var coords=pts.map(function(v,idx){
    var x=4+(idx/(pts.length-1))*56;
    var y=span===0?12:20-((v-mn)/span)*16;
    return x.toFixed(1)+","+y.toFixed(1);
  });
  var last=coords[coords.length-1].split(",");
  return '<svg class="db-spark" viewBox="0 0 64 24" aria-hidden="true"><polyline fill="none" stroke="'+stroke+'" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="'+coords.join(" ")+'"/><circle cx="'+last[0]+'" cy="'+last[1]+'" r="2.8" fill="'+stroke+'"/></svg>';
}
function buildBarChart(metrics){
  var rows=[];
  for(var i=0;i<metrics.length;i++){
    var cur=parseNum(metrics[i].value);
    if(cur===null)continue;
    rows.push({label:metrics[i].label,cur:cur,prev:parseNum(metrics[i].prev),valStr:String(metrics[i].value)+(metrics[i].unit||""),prevStr:metrics[i].prev!==undefined&&metrics[i].prev!==null&&String(metrics[i].prev)!==""?String(metrics[i].prev)+(metrics[i].unit||""):"",unit:metrics[i].unit||"",tone:metrics[i].tone||""});
  }
  if(!rows.length)return "";
  var units={};for(var u=0;u<rows.length;u++)units[rows[u].unit]=true;
  var sameUnit=Object.keys(units).length===1&&rows.length>1;
  var maxAll=0;
  for(var k=0;k<rows.length;k++){maxAll=Math.max(maxAll,Math.abs(rows[k].cur),rows[k].prev!==null?Math.abs(rows[k].prev):0);}
  if(maxAll<=0)maxAll=1;
  var rowH=44,padY=8,w=620,lblW=144,valW=108,barX=lblW+10,barW=w-barX-valW-10,h=rows.length*rowH+padY*2;
  var parts=['<svg class="db-chart-svg" viewBox="0 0 '+w+' '+h+'" role="img" aria-label="이전 대비 현재 지표 비교 막대 차트">'];
  for(var g=1;g<=3;g++){
    var gx=barX+Math.round((barW*g)/4);
    parts.push('<line x1="'+gx+'" y1="'+padY+'" x2="'+gx+'" y2="'+(h-padY)+'" stroke="var(--dz-line)" stroke-width="1" stroke-dasharray="2 3"/>');
  }
  for(var j=0;j<rows.length;j++){
    var r=rows[j],y=padY+j*rowH,denom=sameUnit?maxAll:Math.max(Math.abs(r.cur),r.prev!==null?Math.abs(r.prev):0,1);
    var cw=Math.max(4,Math.round((Math.abs(r.cur)/denom)*barW));
    var lbl=r.label.length>11?r.label.slice(0,10)+"…":r.label;
    var fill=r.tone==="ok"?"var(--dz-ok)":r.tone==="warn"?"var(--dz-warn)":r.tone==="err"?"var(--dz-err)":"var(--dz-text-2)";
    parts.push('<text x="0" y="'+(y+24)+'" font-size="13" font-weight="600" fill="var(--dz-text-2)">'+S.esc(lbl)+'</text>');
    if(r.prev!==null){
      var pw=Math.max(4,Math.round((Math.abs(r.prev)/denom)*barW));
      parts.push('<rect x="'+barX+'" y="'+(y+8)+'" width="'+barW+'" height="10" rx="3" fill="var(--dz-surface-2)"/>');
      parts.push('<rect x="'+barX+'" y="'+(y+8)+'" width="'+pw+'" height="10" rx="3" fill="var(--dz-line-2)"/>');
      parts.push('<rect x="'+barX+'" y="'+(y+22)+'" width="'+barW+'" height="12" rx="3" fill="var(--dz-surface-2)"/>');
      parts.push('<rect x="'+barX+'" y="'+(y+22)+'" width="'+cw+'" height="12" rx="3" fill="'+fill+'"/>');
    }else{
      parts.push('<rect x="'+barX+'" y="'+(y+14)+'" width="'+barW+'" height="14" rx="4" fill="var(--dz-surface-2)"/>');
      parts.push('<rect x="'+barX+'" y="'+(y+14)+'" width="'+cw+'" height="14" rx="4" fill="'+fill+'"/>');
    }
    parts.push('<text x="'+(w-2)+'" y="'+(y+21)+'" text-anchor="end" font-size="13" font-weight="700" fill="var(--dz-text)">'+S.esc(r.valStr)+'</text>');
    if(r.prevStr)parts.push('<text x="'+(w-2)+'" y="'+(y+36)+'" text-anchor="end" font-size="11" fill="var(--dz-sub)">이전 '+S.esc(r.prevStr)+'</text>');
  }
  parts.push("</svg>");
  chartNote.textContent=sameUnit?"동일 단위":"상대 비율";
  return parts.join("");
}
function buildDonutChart(items){
  var cOk=0,cWarn=0,cErr=0,cOther=0;
  for(var i=0;i<items.length;i++){
    var st=items[i].status;
    if(st==="ok")cOk++;
    else if(st==="warn")cWarn++;
    else if(st==="err")cErr++;
    else cOther++;
  }
  var total=items.length;
  var r=48,circ=2*Math.PI*r,offset=0;
  var segs=[
    {key:"ok",label:"정상",count:cOk,color:"var(--dz-ok)",dot:"dz-dot-ok"},
    {key:"warn",label:"주의",count:cWarn,color:"var(--dz-warn)",dot:"dz-dot-warn"},
    {key:"err",label:"경고",count:cErr,color:"var(--dz-err)",dot:"dz-dot-err"}
  ];
  if(cOther>0)segs.push({key:"other",label:"기타",count:cOther,color:"var(--dz-sub)",dot:""});
  var arcs=['<circle cx="70" cy="70" r="'+r+'" fill="none" stroke="var(--dz-surface-2)" stroke-width="14"/>'];
  if(total>0){
    for(var j=0;j<segs.length;j++){
      if(!segs[j].count)continue;
      var len=(segs[j].count/total)*circ;
      var draw=Math.max(2,len-(segs.filter(function(s){return s.count>0;}).length>1?2.5:0));
      arcs.push('<circle cx="70" cy="70" r="'+r+'" fill="none" stroke="'+segs[j].color+'" stroke-width="14" stroke-dasharray="'+draw.toFixed(2)+' '+(circ-draw).toFixed(2)+'" stroke-dashoffset="'+(-offset).toFixed(2)+'" transform="rotate(-90 70 70)"/>');
      offset+=len;
    }
  }
  var svg='<svg class="db-donut-svg" viewBox="0 0 140 140" role="img" aria-label="상태 분포 도넛 차트: 전체 '+total+'건">'+arcs.join("")
    +'<text x="70" y="67" text-anchor="middle" font-size="24" font-weight="700" fill="var(--dz-text)">'+total+'</text>'
    +'<text x="70" y="85" text-anchor="middle" font-size="12" font-weight="600" fill="var(--dz-sub)">전체 항목</text></svg>';
  var legend='<div class="db-donut-list">'+segs.map(function(s){
    var pct=total?Math.round((s.count/total)*100):0;
    return '<div class="db-donut-row"><span class="dz-dot '+s.dot+'"></span><span>'+s.label+' '+s.count+'건</span><span class="db-donut-val">'+pct+'%</span></div>';
  }).join("")+'</div>';
  return '<div class="db-donut-box">'+svg+legend+'</div>';
}
function paint(){
  var data=latestData||{};
  var metrics=Array.isArray(data.metrics)?data.metrics:[];
  metricsEl.innerHTML=!metrics.length?'<div class="db-kpi" style="grid-column:1/-1"><div class="dz-empty" style="padding:12px">아직 등록된 지표가 없어요.</div></div>':metrics.map(function(m){
    var unit=m.unit?S.esc(m.unit):"";
    var hasPrev=m.prev!==undefined&&m.prev!==null&&String(m.prev)!==""&&String(m.prev)!==String(m.value);
    var deltaHtml="";
    if(hasPrev){
      var cn=parseNum(m.value),pn=parseNum(m.prev);
      if(cn!==null&&pn!==null&&pn!==0){
        var pct=((cn-pn)/Math.abs(pn))*100,up=pct>0,sign=up?"+":"";
        var arrow=up?"▲ ":"▼ ";
        var pillCls=m.tone?toneClass(m.tone):(up?"dz-pill-ok":"");
        deltaHtml='<span class="dz-pill '+pillCls+'">'+arrow+sign+pct.toFixed(1)+'%</span><span>이전 '+S.esc(m.prev)+unit+'</span>';
      }else{
        deltaHtml='<span>이전 '+S.esc(m.prev)+unit+'</span>';
      }
    }
    var dot=m.tone?'<span class="dz-dot dz-dot-'+S.esc(m.tone)+'" aria-label="'+S.esc(statusLabel(m.tone))+'" title="'+S.esc(statusLabel(m.tone))+'"></span>':"";
    var spark=buildSparkline(m);
    return '<div class="db-kpi"><div class="db-kpi-top"><span class="db-kpi-lbl">'+S.esc(m.label)+'</span>'+dot+'</div><div class="db-kpi-mid"><div class="db-kpi-val">'+S.esc(m.value)+unit+'</div>'+spark+'</div>'+(deltaHtml?'<div class="db-kpi-sub">'+deltaHtml+'</div>':"")+'</div>';
  }).join("");
  var svg=buildBarChart(metrics);
  var allItems=Array.isArray(data.items)?data.items:[];
  chartWrap.hidden=!svg;
  chartEl.innerHTML=svg;
  donutWrap.hidden=!allItems.length;
  donutTot.textContent=allItems.length+"건";
  donutEl.innerHTML=allItems.length?buildDonutChart(allItems):"";
  vizGrid.hidden=!svg&&!allItems.length;
  vizGrid.className="db-viz-grid"+((!svg||!allItems.length)?" is-single":"");
  var cnt={all:allItems.length,ok:0,warn:0,err:0};
  for(var i=0;i<allItems.length;i++){var st=allItems[i].status;if(st==="ok"||st==="warn"||st==="err")cnt[st]++;}
  var tabs=filtersEl.querySelectorAll("[data-st]");
  for(var t=0;t<tabs.length;t++){
    var k=tabs[t].getAttribute("data-st")||"all";
    var base=k==="all"?"전체":statusLabel(k);
    tabs[t].textContent=base+(cnt[k]?" "+cnt[k]:"");
    tabs[t].setAttribute("aria-selected",statusFilter===k?"true":"false");
  }
  var q=searchQ.trim().toLowerCase();
  var shown=allItems.filter(function(it){
    if(statusFilter!=="all"&&it.status!==statusFilter)return false;
    if(!q)return true;
    return ((it.title||"")+" "+(it.detail||"")+" "+(it.updatedAt||"")).toLowerCase().indexOf(q)>=0;
  });
  countEl.textContent=shown.length+"건";
  itemsEl.innerHTML=!shown.length?'<div class="dz-empty">표시할 상태 항목이 없어요.</div>':shown.map(function(it){
    var stTone=it.status==="ok"||it.status==="warn"||it.status==="err"?it.status:"";
    var dot='<span class="dz-dot '+(stTone?"dz-dot-"+stTone:"")+'" aria-label="'+S.esc(statusLabel(it.status||"상태"))+'" title="'+S.esc(statusLabel(it.status||"상태"))+'"></span>';
    var badge=it.status==="warn"?'<span class="dz-pill dz-pill-warn">주의</span>':it.status==="err"?'<span class="dz-pill dz-pill-err">경고</span>':"";
    var tm=it.updatedAt?'<span class="db-time">'+ic("clock")+S.esc(it.updatedAt)+'</span>':"";
    return '<div class="db-item-row" role="listitem">'+dot+'<div class="db-item-main"><div class="db-item-title">'+S.esc(it.title)+'</div>'+(it.detail?'<div class="db-detail">'+S.esc(it.detail)+'</div>':"")+'</div><div class="db-item-right">'+badge+tm+'</div></div>';
  }).join("");
}
var store=S.bind(function(data){latestData=data||{metrics:[],items:[]};paint();});
filtersEl.addEventListener("click",function(e){
  var btn=e.target.closest("[data-st]");if(!btn)return;
  statusFilter=btn.getAttribute("data-st")||"all";
  paint();
});
qEl.addEventListener("input",function(){searchQ=qEl.value;paint();});
document.getElementById("dz-ask").addEventListener("click",function(){S.askAgent("이 대시보드의 지표와 상태 항목을 최신 정보로 업데이트해 주세요.",store.get().data).then(function(){S.toast("에이전트에게 최신화를 요청했어요");},function(){S.toast("요청을 보내지 못했어요");});});
`.trim();

export function renderDashboardSpace(
	title: string,
	subtitle?: string,
	data?: Record<string, unknown>,
): { html: string; state: Record<string, unknown> } {
	const state = normalizeDashboardState(data);
	const html = buildShell({
		title,
		subtitle,
		wrapClass: "db-wrap",
		extraCss: DASHBOARD_CSS,
		actionLabel: "최신화 요청",
		bodyHtml: `
  <section class="db-kpi-grid" id="db-metrics"></section>
  <div class="db-viz-grid" id="db-viz-grid" hidden>
    <section class="dz-card" id="db-chart-wrap" hidden>
      <div class="dz-panel-hd">
        <h2 class="dz-panel-title">지표 비교</h2>
        <div class="db-legend-inline"><span class="db-swatch-wrap"><span class="db-swatch db-swatch-prev"></span><span>이전</span></span><span class="db-swatch-wrap"><span class="db-swatch db-swatch-cur"></span><span>현재</span></span><span id="db-chart-note"></span></div>
      </div>
      <div id="db-chart"></div>
    </section>
    <section class="dz-card" id="db-donut-wrap" hidden>
      <div class="dz-panel-hd"><h2 class="dz-panel-title">상태 분포</h2><span class="dz-pill" id="db-donut-tot">0건</span></div>
      <div id="db-donut"></div>
    </section>
  </div>
  <div class="db-feed-ctl">
    <div class="dz-tabs" id="db-filters" role="tablist" aria-label="상태 필터"><button type="button" class="dz-tab" data-st="all" aria-selected="true">전체</button><button type="button" class="dz-tab" data-st="ok" aria-selected="false">정상</button><button type="button" class="dz-tab" data-st="warn" aria-selected="false">주의</button><button type="button" class="dz-tab" data-st="err" aria-selected="false">경고</button></div>
    <div class="db-search-box">${svgIcon("search")}<input class="db-search-in" id="db-q" placeholder="항목 또는 상세 내용 검색" aria-label="상태 항목 검색"></div>
  </div>
  <section class="dz-card">
    <div class="dz-panel-hd"><h2 class="dz-panel-title">상태 피드</h2><span id="db-count" class="dz-pill">0건</span></div>
    <div class="dz-list" id="db-items" role="list"></div>
  </section>`,
		scriptBody: DASHBOARD_SCRIPT,
	});
	return { html, state };
}
