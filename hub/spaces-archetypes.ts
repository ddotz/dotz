import { renderDeckSpace } from "./spaces-arch-deck.ts";
import { renderReportSpace } from "./spaces-arch-report.ts";
import { buildShell } from "./spaces-shell.ts";

export const SPACE_ARCHETYPES = ["tracker", "planner", "compare", "research", "dashboard", "report", "deck"] as const;
export type SpaceArchetype = (typeof SPACE_ARCHETYPES)[number];

export type ArchetypeMeta = {
	id: SpaceArchetype;
	label: string;
	description: string;
	sampleKeys: string[];
};

export const ARCHETYPE_CATALOG: readonly ArchetypeMeta[] = [
	{ id: "tracker", label: "체크리스트 · 트래커", description: "할 일, 준비물, 진행률을 체크하고 필터링해요", sampleKeys: ["items[{id,text,done,tag,due,note}]"] },
	{ id: "planner", label: "일정 · 플래너", description: "일자별 타임라인과 예산을 한눈에 관리해요", sampleKeys: ["days[{id,label,items[{id,time,title,place,cost,done}]}]", "budget"] },
	{ id: "compare", label: "후보 비교표", description: "가격, 점수, 장단점을 비교하고 최종 후보를 선택해요", sampleKeys: ["options[{id,name,price,score,pros,cons,note,picked}]", "criteria"] },
	{ id: "research", label: "리서치 · 노트", description: "조사 내용과 참고 링크를 태그와 고정 기능으로 정리해요", sampleKeys: ["notes[{id,title,summary,url,tags,pinned}]"] },
	{ id: "dashboard", label: "현황 · 대시보드", description: "핵심 지표 변화와 상태 항목을 실시간으로 확인해요", sampleKeys: ["metrics[{id,label,value,prev,unit,tone}]", "items[{id,title,detail,status,updatedAt}]"] },
	{ id: "report", label: "리포트 · 문서", description: "목차, 지표, 표, 차트를 갖춘 인쇄용 보고서를 정리해요", sampleKeys: ["summary", "metrics", "sections[{id,heading,body,callout,table,chart}]", "sources"] },
	{ id: "deck", label: "발표 · 슬라이드", description: "16:9 장표, 필름스트립, 발표자 노트로 프레젠테이션을 구성해요", sampleKeys: ["slides[{id,layout,title,subtitle,bullets,kpis,chart,notes}]", "theme"] },
];

const ARCHETYPE_SET = new Set<string>(SPACE_ARCHETYPES);

export function isSpaceArchetype(v: unknown): v is SpaceArchetype {
	return typeof v === "string" && ARCHETYPE_SET.has(v);
}

function normalizeTrackerState(data?: Record<string, unknown>): Record<string, unknown> {
	const rawItems = Array.isArray(data?.items) ? data.items : [];
	const items = rawItems
		.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object")
		.map((x, idx) => ({
			id: typeof x.id === "string" && x.id.trim() ? x.id.trim() : `t-${idx + 1}`,
			text: typeof x.text === "string" ? x.text : String(x.title ?? ""),
			done: Boolean(x.done),
			...(typeof x.tag === "string" && x.tag.trim() ? { tag: x.tag.trim() } : {}),
			...(typeof x.due === "string" && x.due.trim() ? { due: x.due.trim() } : {}),
			...(typeof x.note === "string" && x.note.trim() ? { note: x.note.trim() } : {}),
		}))
		.filter(x => x.text.trim().length > 0);
	return { ...(data ?? {}), items };
}

function renderTracker(title: string, subtitle?: string, data?: Record<string, unknown>): { html: string; state: Record<string, unknown> } {
	const state = normalizeTrackerState(data);
	const html = buildShell({
		title,
		subtitle,
		actionLabel: "에이전트에게 정리 부탁",
		extraCss: `.tr-form{display:grid;grid-template-columns:1fr 110px 120px auto;gap:8px}.tr-main{flex:1;min-width:0;overflow-wrap:anywhere}.tr-done{text-decoration:line-through;color:var(--dz-sub)}.tr-meta{display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;font-size:12px;color:var(--dz-sub);overflow-wrap:anywhere}@media(max-width:560px){.tr-form{grid-template-columns:1fr 1fr}.tr-form input:first-child,.tr-form button{grid-column:1/-1}}`,
		bodyHtml: `
  <section class="dz-card"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><strong id="tr-stat">0/0 완료</strong><span id="tr-pct" class="dz-pill">0%</span></div><div class="dz-progress"><div class="dz-bar" id="tr-bar" style="transform:scaleX(0)"></div></div></section>
  <div class="dz-tabs" id="tr-tabs" role="tablist"><button type="button" class="dz-tab" data-filter="all" aria-selected="true">전체</button><button type="button" class="dz-tab" data-filter="open" aria-selected="false">남음</button><button type="button" class="dz-tab" data-filter="done" aria-selected="false">완료</button></div>
  <section class="dz-card"><div class="dz-list" id="tr-list"></div></section>
  <form class="dz-card tr-form" id="tr-form" data-edit-only><input class="dz-input" id="tr-text" placeholder="새 항목을 입력해 주세요" required><input class="dz-input" id="tr-tag" placeholder="분류 태그"><input class="dz-input" id="tr-due" type="date"><button type="submit" class="dz-btn dz-btn-primary">추가</button></form>`,
		scriptBody: `
var filter="all",editingId="",latestData={items:[]};
var listEl=document.getElementById("tr-list"),statEl=document.getElementById("tr-stat"),pctEl=document.getElementById("tr-pct"),barEl=document.getElementById("tr-bar"),tabsEl=document.getElementById("tr-tabs");
function paint(){
  var ro=!!(S.isReadOnly&&S.isReadOnly());
  var items=Array.isArray(latestData.items)?latestData.items:[];
  var doneCount=items.filter(function(x){return !!x.done;}).length,total=items.length,pct=total?Math.round(doneCount*100/total):0;
  statEl.textContent=doneCount+"/"+total+" 완료";
  pctEl.textContent=pct+"%";
  pctEl.className="dz-pill"+(total&&doneCount===total?" dz-pill-ok":"");
  barEl.style.transform="scaleX("+(total?doneCount/total:0)+")";
  var shown=items.filter(function(x){return filter==="open"?!x.done:filter==="done"?!!x.done:true;});
  if(!shown.length){listEl.innerHTML='<div class="dz-empty">표시할 항목이 없어요. 아래에서 바로 추가해 보세요.</div>';return;}
  listEl.innerHTML=shown.map(function(item){
    var pills=(item.tag?'<span class="dz-pill">'+S.esc(item.tag)+'</span>':"")+(item.due?'<span class="dz-pill dz-pill-warn">'+S.esc(item.due)+'</span>':"");
    var note=item.note?'<div class="tr-meta">'+S.esc(item.note)+'</div>':"";
    var body=editingId===item.id&&!ro?'<input class="dz-inline-input" data-edit-input="'+S.esc(item.id)+'" value="'+S.esc(item.text)+'">':'<div class="'+(item.done?"tr-done ":"")+(ro?"":"dz-inline-edit")+'" data-edit="'+S.esc(item.id)+'">'+S.esc(item.text)+'</div>';
    return '<div class="dz-row"><button type="button" class="dz-check" data-toggle="'+S.esc(item.id)+'" aria-checked="'+(item.done?"true":"false")+'"'+(ro?" disabled":"")+'><span class="dz-check-glyph">'+(item.done?"✓":"")+'</span></button><div class="tr-main">'+body+(pills?'<div class="tr-meta">'+pills+'</div>':"")+note+'</div><button type="button" class="dz-btn dz-btn-ghost" data-del="'+S.esc(item.id)+'" data-edit-only>삭제</button></div>';
  }).join("");
  if(editingId)focusEdit(listEl);
}
var store=S.bind(function(data){latestData=data||{items:[]};paint();});
tabsEl.addEventListener("click",function(e){
  var btn=e.target.closest("[data-filter]");if(!btn)return;
  filter=btn.getAttribute("data-filter")||"all";
  var all=tabsEl.querySelectorAll(".dz-tab");
  for(var i=0;i<all.length;i++)all[i].setAttribute("aria-selected",all[i]===btn?"true":"false");
  paint();
});
wireEdit(listEl,function(id,val){
  if(!editingId)return;editingId="";var next=String(val||"").trim();if(!next){paint();return;}
  store.update(function(d){var items=Array.isArray(d.items)?d.items:[];for(var i=0;i<items.length;i++)if(items[i].id===id)items[i].text=next;d.items=items;return d;}).catch(function(){S.toast("수정에 실패했어요");});
},function(){editingId="";paint();});
listEl.addEventListener("click",function(e){
  var ro=!!(S.isReadOnly&&S.isReadOnly());if(ro)return;
  var ed=e.target.closest("[data-edit]");if(ed){editingId=ed.getAttribute("data-edit")||"";paint();return;}
  var tog=e.target.closest("[data-toggle]");
  if(tog){var id=tog.getAttribute("data-toggle");store.update(function(d){var items=Array.isArray(d.items)?d.items:[];for(var i=0;i<items.length;i++)if(items[i].id===id)items[i].done=!items[i].done;d.items=items;return d;}).catch(function(){S.toast("저장에 실패했어요");});return;}
  var del=e.target.closest("[data-del]");
  if(del){var did=del.getAttribute("data-del");store.update(function(d){d.items=(Array.isArray(d.items)?d.items:[]).filter(function(x){return x.id!==did;});return d;}).then(function(){S.toast("항목을 삭제했어요",{undo:function(){store.undo();}});},function(){S.toast("삭제에 실패했어요");});}
});
document.getElementById("tr-form").addEventListener("submit",function(e){
  e.preventDefault();
  var textEl=document.getElementById("tr-text"),tagEl=document.getElementById("tr-tag"),dueEl=document.getElementById("tr-due"),text=textEl.value.trim();
  if(!text)return;
  var next={id:uid("t"),text:text,done:false};
  if(tagEl.value.trim())next.tag=tagEl.value.trim();
  if(dueEl.value.trim())next.due=dueEl.value.trim();
  store.update(function(d){if(!Array.isArray(d.items))d.items=[];d.items.push(next);return d;}).then(function(){textEl.value="";tagEl.value="";dueEl.value="";S.toast("항목을 추가했어요");},function(){S.toast("추가에 실패했어요");});
});
document.getElementById("dz-ask").addEventListener("click",function(){S.askAgent("현재 체크리스트의 남은 항목을 우선순위와 기한 기준으로 정리해 주세요.",store.get().data).then(function(){S.toast("에이전트에게 정리를 요청했어요");},function(){S.toast("요청을 보내지 못했어요");});});`,
	});
	return { html, state };
}

function normalizePlannerState(data?: Record<string, unknown>): Record<string, unknown> {
	const rawDays = Array.isArray(data?.days) ? data.days : [];
	const days = rawDays
		.filter((d): d is Record<string, unknown> => d !== null && typeof d === "object")
		.map((d, dIdx) => {
			const rawItems = Array.isArray(d.items) ? d.items : [];
			const items = rawItems
				.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object")
				.map((x, idx) => ({
					id: typeof x.id === "string" && x.id.trim() ? x.id.trim() : `p-${dIdx + 1}-${idx + 1}`,
					time: typeof x.time === "string" ? x.time : "",
					title: typeof x.title === "string" ? x.title : String(x.text ?? ""),
					...(typeof x.place === "string" && x.place.trim() ? { place: x.place.trim() } : {}),
					...(typeof x.cost === "number" && Number.isFinite(x.cost) ? { cost: x.cost } : {}),
					done: Boolean(x.done),
				}))
				.filter(x => x.title.trim().length > 0);
			return {
				id: typeof d.id === "string" && d.id.trim() ? d.id.trim() : `day-${dIdx + 1}`,
				label: typeof d.label === "string" && d.label.trim() ? d.label.trim() : `${dIdx + 1}일차`,
				items,
			};
		});
	const safeDays = days.length ? days : [{ id: "day-1", label: "1일차", items: [] }];
	const budget = typeof data?.budget === "number" && Number.isFinite(data.budget) ? data.budget : undefined;
	return { ...(data ?? {}), days: safeDays, ...(budget !== undefined ? { budget } : {}) };
}

function renderPlanner(title: string, subtitle?: string, data?: Record<string, unknown>): { html: string; state: Record<string, unknown> } {
	const state = normalizePlannerState(data);
	const html = buildShell({
		title,
		subtitle,
		actionLabel: "일정 보완 부탁",
		extraCss: `.pl-time{min-width:54px;font-weight:700;color:var(--dz-accent);font-size:13px}.pl-main{flex:1;min-width:0;overflow-wrap:anywhere}.pl-done{text-decoration:line-through;color:var(--dz-sub)}.pl-sub{font-size:12px;color:var(--dz-sub);margin-top:2px;overflow-wrap:anywhere}.pl-form{display:grid;grid-template-columns:86px 1fr 120px 100px auto;gap:8px}@media(max-width:620px){.pl-form{grid-template-columns:1fr 1fr}.pl-form button{grid-column:1/-1}}`,
		bodyHtml: `
  <section class="dz-kpi-grid" id="pl-kpi"></section>
  <div class="dz-tabs" id="pl-tabs" role="tablist"></div>
  <section class="dz-card"><div class="dz-list" id="pl-list"></div></section>
  <form class="dz-card pl-form" id="pl-form" data-edit-only><input class="dz-input" id="pl-time" placeholder="10:00"><input class="dz-input" id="pl-title" placeholder="활동 내용을 입력해 주세요" required><input class="dz-input" id="pl-place" placeholder="장소"><input class="dz-input" id="pl-cost" type="number" min="0" placeholder="비용"><button type="submit" class="dz-btn dz-btn-primary">추가</button></form>`,
		scriptBody: `
var activeDay="",editingId="",latestData={days:[]};
var kpiEl=document.getElementById("pl-kpi"),tabsEl=document.getElementById("pl-tabs"),listEl=document.getElementById("pl-list");
function fmtWon(n){return Number(n||0).toLocaleString("ko-KR")+"원";}
function paint(){
  var ro=!!(S.isReadOnly&&S.isReadOnly()),data=latestData||{};
  var days=Array.isArray(data.days)&&data.days.length?data.days:[{id:"day-1",label:"1일차",items:[]}];
  if(!activeDay||!days.some(function(d){return d.id===activeDay;}))activeDay=days[0].id;
  var totalItems=0,doneItems=0,totalCost=0;
  for(var i=0;i<days.length;i++){var arr=Array.isArray(days[i].items)?days[i].items:[];for(var j=0;j<arr.length;j++){totalItems++;if(arr[j].done)doneItems++;if(typeof arr[j].cost==="number"&&isFinite(arr[j].cost))totalCost+=arr[j].cost;}}
  var budget=typeof data.budget==="number"&&isFinite(data.budget)?data.budget:null;
  var budgetCard=budget!==null?'<div class="dz-kpi"><div class="dz-kpi-val">'+S.esc(fmtWon(totalCost))+'</div><div class="dz-kpi-lbl">예산 '+S.esc(fmtWon(budget))+(totalCost>budget?" (초과)":"")+'</div></div>':'<div class="dz-kpi"><div class="dz-kpi-val">'+S.esc(fmtWon(totalCost))+'</div><div class="dz-kpi-lbl">누적 비용</div></div>';
  kpiEl.innerHTML='<div class="dz-kpi"><div class="dz-kpi-val">'+days.length+'일</div><div class="dz-kpi-lbl">전체 일수</div></div><div class="dz-kpi"><div class="dz-kpi-val">'+doneItems+'/'+totalItems+'</div><div class="dz-kpi-lbl">완료한 일정</div></div>'+budgetCard;
  tabsEl.innerHTML=days.map(function(d){return '<button type="button" class="dz-tab" data-day="'+S.esc(d.id)+'" aria-selected="'+(d.id===activeDay?"true":"false")+'">'+S.esc(d.label)+'</button>';}).join("")+'<button type="button" class="dz-tab" data-add-day="1" data-edit-only>+ 일차 추가</button>';
  var cur=days.find(function(d){return d.id===activeDay;})||days[0],items=Array.isArray(cur.items)?cur.items:[];
  if(!items.length){listEl.innerHTML='<div class="dz-empty">등록된 일정이 없어요. 아래에서 활동을 추가해 보세요.</div>';return;}
  listEl.innerHTML=items.map(function(it){
    var meta=[];if(it.place)meta.push(S.esc(it.place));if(typeof it.cost==="number"&&isFinite(it.cost))meta.push(S.esc(fmtWon(it.cost)));
    var titleHtml=editingId===it.id&&!ro?'<input class="dz-inline-input" data-edit-input="'+S.esc(it.id)+'" value="'+S.esc(it.title)+'">':'<div class="'+(it.done?"pl-done ":"")+(ro?"":"dz-inline-edit")+'" data-edit="'+S.esc(it.id)+'">'+S.esc(it.title)+'</div>';
    return '<div class="dz-row"><button type="button" class="dz-check" data-toggle="'+S.esc(it.id)+'" aria-checked="'+(it.done?"true":"false")+'"'+(ro?" disabled":"")+'><span class="dz-check-glyph">'+(it.done?"✓":"")+'</span></button><span class="pl-time">'+S.esc(it.time||"--:--")+'</span><div class="pl-main">'+titleHtml+(meta.length?'<div class="pl-sub">'+meta.join(" · ")+'</div>':"")+'</div><button type="button" class="dz-btn dz-btn-ghost" data-del="'+S.esc(it.id)+'" data-edit-only>삭제</button></div>';
  }).join("");
  if(editingId)focusEdit(listEl);
}
var store=S.bind(function(data){latestData=data||{days:[]};paint();});
tabsEl.addEventListener("click",function(e){
  var addBtn=e.target.closest("[data-add-day]");
  if(addBtn){store.update(function(d){if(!Array.isArray(d.days))d.days=[];var n=d.days.length+1,id="day-"+n+"-"+Math.random().toString(36).slice(2,5);d.days.push({id:id,label:n+"일차",items:[]});activeDay=id;return d;}).then(function(){S.toast("새 일차를 추가했어요");},function(){S.toast("추가에 실패했어요");});return;}
  var tab=e.target.closest("[data-day]");if(!tab)return;
  activeDay=tab.getAttribute("data-day")||"";paint();
});
wireEdit(listEl,function(id,val){
  if(!editingId)return;editingId="";var next=String(val||"").trim();if(!next){paint();return;}
  store.update(function(d){var days=Array.isArray(d.days)?d.days:[];for(var i=0;i<days.length;i++){if(days[i].id!==activeDay)continue;var items=Array.isArray(days[i].items)?days[i].items:[];for(var j=0;j<items.length;j++)if(items[j].id===id)items[j].title=next;}return d;}).catch(function(){S.toast("수정에 실패했어요");});
},function(){editingId="";paint();});
listEl.addEventListener("click",function(e){
  var ro=!!(S.isReadOnly&&S.isReadOnly());if(ro)return;
  var ed=e.target.closest("[data-edit]");if(ed){editingId=ed.getAttribute("data-edit")||"";paint();return;}
  var tog=e.target.closest("[data-toggle]");
  if(tog){var id=tog.getAttribute("data-toggle");store.update(function(d){var days=Array.isArray(d.days)?d.days:[];for(var i=0;i<days.length;i++){if(days[i].id!==activeDay)continue;var items=Array.isArray(days[i].items)?days[i].items:[];for(var j=0;j<items.length;j++)if(items[j].id===id)items[j].done=!items[j].done;}return d;}).catch(function(){S.toast("저장에 실패했어요");});return;}
  var del=e.target.closest("[data-del]");
  if(del){var did=del.getAttribute("data-del");store.update(function(d){var days=Array.isArray(d.days)?d.days:[];for(var i=0;i<days.length;i++)if(days[i].id===activeDay)days[i].items=(Array.isArray(days[i].items)?days[i].items:[]).filter(function(x){return x.id!==did;});return d;}).then(function(){S.toast("일정을 삭제했어요",{undo:function(){store.undo();}});},function(){S.toast("삭제에 실패했어요");});}
});
document.getElementById("pl-form").addEventListener("submit",function(e){
  e.preventDefault();
  var timeEl=document.getElementById("pl-time"),titleEl=document.getElementById("pl-title"),placeEl=document.getElementById("pl-place"),costEl=document.getElementById("pl-cost"),t=titleEl.value.trim();
  if(!t)return;
  var item={id:uid("p"),time:timeEl.value.trim(),title:t,done:false};
  if(placeEl.value.trim())item.place=placeEl.value.trim();
  var c=Number(costEl.value);if(costEl.value.trim()&&isFinite(c)&&c>=0)item.cost=c;
  store.update(function(d){if(!Array.isArray(d.days)||!d.days.length)d.days=[{id:"day-1",label:"1일차",items:[]}];var cur=d.days.find(function(x){return x.id===activeDay;})||d.days[0];if(!Array.isArray(cur.items))cur.items=[];cur.items.push(item);return d;}).then(function(){timeEl.value="";titleEl.value="";placeEl.value="";costEl.value="";S.toast("일정을 추가했어요");},function(){S.toast("추가에 실패했어요");});
});
document.getElementById("dz-ask").addEventListener("click",function(){S.askAgent("현재 일정을 검토해서 동선이나 빠진 시간대, 예산 균형을 보완해 주세요.",store.get().data).then(function(){S.toast("에이전트에게 일정 보완을 요청했어요");},function(){S.toast("요청을 보내지 못했어요");});});`,
	});
	return { html, state };
}

function normalizeCompareState(data?: Record<string, unknown>): Record<string, unknown> {
	const rawOptions = Array.isArray(data?.options) ? data.options : [];
	const options = rawOptions
		.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object")
		.map((x, idx) => ({
			id: typeof x.id === "string" && x.id.trim() ? x.id.trim() : `opt-${idx + 1}`,
			name: typeof x.name === "string" ? x.name : String(x.title ?? ""),
			...(typeof x.price === "string" || typeof x.price === "number" ? { price: String(x.price) } : {}),
			...(typeof x.score === "number" && Number.isFinite(x.score) ? { score: x.score } : {}),
			...(Array.isArray(x.pros) ? { pros: x.pros.map(String).filter(Boolean) } : {}),
			...(Array.isArray(x.cons) ? { cons: x.cons.map(String).filter(Boolean) } : {}),
			...(typeof x.note === "string" && x.note.trim() ? { note: x.note.trim() } : {}),
			picked: Boolean(x.picked),
		}))
		.filter(x => x.name.trim().length > 0);
	const criteria = Array.isArray(data?.criteria) ? data.criteria.map(String).filter(Boolean) : undefined;
	return { ...(data ?? {}), options, ...(criteria ? { criteria } : {}) };
}

function renderCompare(title: string, subtitle?: string, data?: Record<string, unknown>): { html: string; state: Record<string, unknown> } {
	const state = normalizeCompareState(data);
	const html = buildShell({
		title,
		subtitle,
		actionLabel: "비교 요약 부탁",
		extraCss: `.cp-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px;margin-bottom:12px}.cp-card{background:var(--dz-surface);border-radius:var(--dz-radius);padding:14px 16px;border:1.5px solid var(--dz-line);display:flex;flex-direction:column;gap:8px;min-width:0;overflow-wrap:anywhere}.cp-card.is-picked{border-color:var(--dz-accent)}.cp-top{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;min-width:0}.cp-name{font-weight:700;font-size:15px;min-width:0;overflow-wrap:anywhere}.cp-list{margin:0;padding-left:16px;font-size:13px;overflow-wrap:anywhere}.cp-form{display:grid;grid-template-columns:1fr 110px 80px 1fr;gap:8px}.cp-form .cp-span2{grid-column:span 2}.cp-form button{grid-column:1/-1;justify-self:end}@media(max-width:620px){.cp-form{grid-template-columns:1fr}.cp-form .cp-span2,.cp-form button{grid-column:1/-1;justify-self:stretch}}`,
		bodyHtml: `
  <div class="dz-tabs" id="cp-criteria"></div>
  <section class="cp-grid" id="cp-grid"></section>
  <form class="dz-card cp-form" id="cp-form" data-edit-only><input class="dz-input" id="cp-name" placeholder="후보 이름" required><input class="dz-input" id="cp-price" placeholder="가격"><input class="dz-input" id="cp-score" type="number" step="0.1" placeholder="점수"><input class="dz-input" id="cp-note" placeholder="메모"><input class="dz-input cp-span2" id="cp-pros" placeholder="장점 (쉼표로 구분)"><input class="dz-input cp-span2" id="cp-cons" placeholder="단점 (쉼표로 구분)"><button type="submit" class="dz-btn dz-btn-primary">후보 추가</button></form>`,
		scriptBody: `
var critEl=document.getElementById("cp-criteria"),gridEl=document.getElementById("cp-grid"),editingId="",latestData={options:[]};
function paint(){
  var ro=!!(S.isReadOnly&&S.isReadOnly()),data=latestData||{};
  critEl.innerHTML=(Array.isArray(data.criteria)?data.criteria:[]).map(function(c){return '<span class="dz-pill">'+S.esc(c)+'</span>';}).join("");
  var opts=Array.isArray(data.options)?data.options:[];
  if(!opts.length){gridEl.innerHTML='<div class="dz-card dz-empty" style="grid-column:1/-1">비교할 후보가 없어요. 아래에서 후보를 추가해 보세요.</div>';return;}
  gridEl.innerHTML=opts.map(function(o){
    var badges=(o.picked?'<span class="dz-pill dz-pill-ok">선택됨</span> ':"")+(o.price?'<span class="dz-pill">'+S.esc(o.price)+'</span> ':"")+(typeof o.score==="number"?'<span class="dz-pill dz-pill-warn">'+S.esc(o.score)+'점</span>':"");
    var pros=Array.isArray(o.pros)&&o.pros.length?'<div><strong style="font-size:12px;color:var(--dz-ok)">장점</strong><ul class="cp-list">'+o.pros.map(function(x){return '<li>'+S.esc(x)+'</li>';}).join("")+'</ul></div>':"";
    var cons=Array.isArray(o.cons)&&o.cons.length?'<div><strong style="font-size:12px;color:var(--dz-err)">단점</strong><ul class="cp-list">'+o.cons.map(function(x){return '<li>'+S.esc(x)+'</li>';}).join("")+'</ul></div>':"";
    var note=o.note?'<div class="dz-sub" style="margin:0">'+S.esc(o.note)+'</div>':"";
    var nameHtml=editingId===o.id&&!ro?'<input class="dz-inline-input" data-edit-input="'+S.esc(o.id)+'" value="'+S.esc(o.name)+'">':'<div class="cp-name'+(ro?"":" dz-inline-edit")+'" data-edit="'+S.esc(o.id)+'">'+S.esc(o.name)+'</div>';
    return '<article class="cp-card'+(o.picked?" is-picked":"")+'"><div class="cp-top">'+nameHtml+'<div>'+badges+'</div></div>'+pros+cons+note+'<div style="display:flex;gap:8px;margin-top:auto;padding-top:6px" data-edit-only><button type="button" class="dz-btn '+(o.picked?"dz-btn-primary":"")+'" data-pick="'+S.esc(o.id)+'" style="flex:1">'+(o.picked?"선택 해제":"선택")+'</button><button type="button" class="dz-btn dz-btn-ghost" data-del="'+S.esc(o.id)+'">삭제</button></div></article>';
  }).join("");
  if(editingId)focusEdit(gridEl);
}
var store=S.bind(function(data){latestData=data||{options:[]};paint();});
wireEdit(gridEl,function(id,val){
  if(!editingId)return;editingId="";var next=String(val||"").trim();if(!next){paint();return;}
  store.update(function(d){var opts=Array.isArray(d.options)?d.options:[];for(var i=0;i<opts.length;i++)if(opts[i].id===id)opts[i].name=next;d.options=opts;return d;}).catch(function(){S.toast("수정에 실패했어요");});
},function(){editingId="";paint();});
gridEl.addEventListener("click",function(e){
  var ro=!!(S.isReadOnly&&S.isReadOnly());if(ro)return;
  var ed=e.target.closest("[data-edit]");if(ed){editingId=ed.getAttribute("data-edit")||"";paint();return;}
  var pick=e.target.closest("[data-pick]");
  if(pick){var id=pick.getAttribute("data-pick");store.update(function(d){var opts=Array.isArray(d.options)?d.options:[];for(var i=0;i<opts.length;i++)if(opts[i].id===id)opts[i].picked=!opts[i].picked;d.options=opts;return d;}).then(function(){S.toast("선택 상태를 저장했어요");},function(){S.toast("저장에 실패했어요");});return;}
  var del=e.target.closest("[data-del]");
  if(del){var did=del.getAttribute("data-del");store.update(function(d){d.options=(Array.isArray(d.options)?d.options:[]).filter(function(x){return x.id!==did;});return d;}).then(function(){S.toast("후보를 삭제했어요",{undo:function(){store.undo();}});},function(){S.toast("삭제에 실패했어요");});}
});
document.getElementById("cp-form").addEventListener("submit",function(e){
  e.preventDefault();
  var nameEl=document.getElementById("cp-name"),priceEl=document.getElementById("cp-price"),scoreEl=document.getElementById("cp-score"),noteEl=document.getElementById("cp-note"),prosEl=document.getElementById("cp-pros"),consEl=document.getElementById("cp-cons");
  var name=nameEl.value.trim();if(!name)return;
  var next={id:uid("opt"),name:name,picked:false};
  if(priceEl.value.trim())next.price=priceEl.value.trim();
  var sc=Number(scoreEl.value);if(scoreEl.value.trim()&&isFinite(sc))next.score=sc;
  if(noteEl.value.trim())next.note=noteEl.value.trim();
  var pros=prosEl.value.split(",").map(function(x){return x.trim();}).filter(Boolean),cons=consEl.value.split(",").map(function(x){return x.trim();}).filter(Boolean);
  if(pros.length)next.pros=pros;if(cons.length)next.cons=cons;
  store.update(function(d){if(!Array.isArray(d.options))d.options=[];d.options.push(next);return d;}).then(function(){nameEl.value="";priceEl.value="";scoreEl.value="";noteEl.value="";prosEl.value="";consEl.value="";S.toast("후보를 추가했어요");},function(){S.toast("추가에 실패했어요");});
});
document.getElementById("dz-ask").addEventListener("click",function(){S.askAgent("현재 후보들의 장단점과 가격을 비교해 최종 추천 의견을 요약해 주세요.",store.get().data).then(function(){S.toast("에이전트에게 비교 요약을 요청했어요");},function(){S.toast("요청을 보내지 못했어요");});});`,
	});
	return { html, state };
}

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

function renderResearch(title: string, subtitle?: string, data?: Record<string, unknown>): { html: string; state: Record<string, unknown> } {
	const state = normalizeResearchState(data);
	const html = buildShell({
		title,
		subtitle,
		actionLabel: "핵심 정리 부탁",
		extraCss: `.rs-note{padding:12px 2px;border-bottom:1px solid var(--dz-line);min-width:0;overflow-wrap:anywhere}.rs-note:last-child{border-bottom:0}.rs-top{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}.rs-url{font-size:12px;color:var(--dz-accent);overflow-wrap:anywhere;margin-top:4px}.rs-form{display:grid;grid-template-columns:1fr 1fr;gap:8px}.rs-form textarea{grid-column:1/-1;min-height:68px;resize:vertical}.rs-form button{justify-self:end;grid-column:2}@media(max-width:560px){.rs-form{grid-template-columns:1fr}.rs-form textarea,.rs-form button{grid-column:1/-1;justify-self:stretch}}`,
		bodyHtml: `
  <div class="dz-card" style="display:flex;flex-direction:column;gap:10px"><input class="dz-input" id="rs-q" placeholder="키워드로 노트를 검색해 주세요"><div class="dz-tabs" id="rs-tags" style="margin-bottom:0"></div></div>
  <section class="dz-card"><div class="dz-list" id="rs-list"></div></section>
  <form class="dz-card rs-form" id="rs-form" data-edit-only><input class="dz-input" id="rs-title" placeholder="노트 제목" required><input class="dz-input" id="rs-tag-in" placeholder="태그 (쉼표로 구분)"><textarea class="dz-input" id="rs-sum" placeholder="핵심 내용을 적어 주세요"></textarea><input class="dz-input" id="rs-url" placeholder="참고 출처 주소 (선택)"><button type="submit" class="dz-btn dz-btn-primary">노트 추가</button></form>`,
		scriptBody: `
var query="",activeTag="",editingId="",qEl=document.getElementById("rs-q"),tagsEl=document.getElementById("rs-tags"),listEl=document.getElementById("rs-list"),latestData={notes:[]};
function paint(){
  var ro=!!(S.isReadOnly&&S.isReadOnly()),notes=Array.isArray(latestData.notes)?latestData.notes.slice():[],tagMap={};
  for(var i=0;i<notes.length;i++){var ts=Array.isArray(notes[i].tags)?notes[i].tags:[];for(var j=0;j<ts.length;j++)tagMap[ts[j]]=true;}
  tagsEl.innerHTML='<button type="button" class="dz-tab" data-tag="" aria-selected="'+(activeTag===""?"true":"false")+'">전체</button><button type="button" class="dz-tab" data-tag="__pinned__" aria-selected="'+(activeTag==="__pinned__"?"true":"false")+'">고정됨</button>'+Object.keys(tagMap).sort().map(function(t){return '<button type="button" class="dz-tab" data-tag="'+S.esc(t)+'" aria-selected="'+(activeTag===t?"true":"false")+'">#'+S.esc(t)+'</button>';}).join("");
  var q=query.trim().toLowerCase();
  notes.sort(function(a,b){return (b.pinned?1:0)-(a.pinned?1:0);});
  var shown=notes.filter(function(n){
    if(activeTag==="__pinned__"&&!n.pinned)return false;
    if(activeTag&&activeTag!=="__pinned__"&&!(Array.isArray(n.tags)&&n.tags.indexOf(activeTag)>=0))return false;
    if(!q)return true;
    return ((n.title||"")+" "+(n.summary||"")+" "+(Array.isArray(n.tags)?n.tags.join(" "):"")).toLowerCase().indexOf(q)>=0;
  });
  if(!shown.length){listEl.innerHTML='<div class="dz-empty">조건에 맞는 리서치 노트가 없어요.</div>';return;}
  listEl.innerHTML=shown.map(function(n){
    var pills=Array.isArray(n.tags)?n.tags.map(function(t){return '<span class="dz-pill">#'+S.esc(t)+'</span>';}).join(" "):"";
    var titleHtml=editingId===n.id&&!ro?'<input class="dz-inline-input" data-edit-input="'+S.esc(n.id)+'" value="'+S.esc(n.title||"")+'">':'<strong class="'+(ro?"":"dz-inline-edit")+'" data-edit="'+S.esc(n.id)+'">'+S.esc(n.title||"제목 없음")+'</strong>';
    return '<article class="rs-note"><div class="rs-top">'+titleHtml+'<div style="display:flex;gap:4px" data-edit-only><button type="button" class="dz-btn dz-btn-ghost" data-pin="'+S.esc(n.id)+'">'+(n.pinned?"고정됨":"고정")+'</button><button type="button" class="dz-btn dz-btn-ghost" data-del="'+S.esc(n.id)+'">삭제</button></div></div>'+(n.summary?'<p style="margin:6px 0 0;color:var(--dz-text);overflow-wrap:anywhere">'+S.esc(n.summary)+'</p>':"")+(n.url?'<div class="rs-url">'+S.esc(n.url)+'</div>':"")+(pills?'<div style="margin-top:6px;display:flex;gap:5px;flex-wrap:wrap">'+pills+'</div>':"")+'</article>';
  }).join("");
  if(editingId)focusEdit(listEl);
}
var store=S.bind(function(data){latestData=data||{notes:[]};paint();});
qEl.addEventListener("input",function(){query=qEl.value;paint();});
tagsEl.addEventListener("click",function(e){var b=e.target.closest("[data-tag]");if(!b)return;activeTag=b.getAttribute("data-tag")||"";paint();});
wireEdit(listEl,function(id,val){
  if(!editingId)return;editingId="";var next=String(val||"").trim();if(!next){paint();return;}
  store.update(function(d){var notes=Array.isArray(d.notes)?d.notes:[];for(var i=0;i<notes.length;i++)if(notes[i].id===id)notes[i].title=next;d.notes=notes;return d;}).catch(function(){S.toast("수정에 실패했어요");});
},function(){editingId="";paint();});
listEl.addEventListener("click",function(e){
  var ro=!!(S.isReadOnly&&S.isReadOnly());if(ro)return;
  var ed=e.target.closest("[data-edit]");if(ed){editingId=ed.getAttribute("data-edit")||"";paint();return;}
  var pin=e.target.closest("[data-pin]");
  if(pin){var id=pin.getAttribute("data-pin");store.update(function(d){var notes=Array.isArray(d.notes)?d.notes:[];for(var i=0;i<notes.length;i++)if(notes[i].id===id)notes[i].pinned=!notes[i].pinned;d.notes=notes;return d;}).catch(function(){S.toast("고정 변경에 실패했어요");});return;}
  var del=e.target.closest("[data-del]");
  if(del){var did=del.getAttribute("data-del");store.update(function(d){d.notes=(Array.isArray(d.notes)?d.notes:[]).filter(function(x){return x.id!==did;});return d;}).then(function(){S.toast("노트를 삭제했어요",{undo:function(){store.undo();}});},function(){S.toast("삭제에 실패했어요");});}
});
document.getElementById("rs-form").addEventListener("submit",function(e){
  e.preventDefault();
  var titleEl=document.getElementById("rs-title"),tagEl=document.getElementById("rs-tag-in"),sumEl=document.getElementById("rs-sum"),urlEl=document.getElementById("rs-url"),t=titleEl.value.trim();
  if(!t)return;
  var tags=tagEl.value.split(",").map(function(x){return x.trim();}).filter(Boolean),next={id:uid("n"),title:t,summary:sumEl.value.trim(),pinned:false};
  if(tags.length)next.tags=tags;if(urlEl.value.trim())next.url=urlEl.value.trim();
  store.update(function(d){if(!Array.isArray(d.notes))d.notes=[];d.notes.unshift(next);return d;}).then(function(){titleEl.value="";tagEl.value="";sumEl.value="";urlEl.value="";S.toast("노트를 저장했어요");},function(){S.toast("저장에 실패했어요");});
});
document.getElementById("dz-ask").addEventListener("click",function(){S.askAgent("모아둔 리서치 노트를 바탕으로 핵심 인사이트와 다음 액션을 요약해 주세요.",store.get().data).then(function(){S.toast("에이전트에게 핵심 정리를 요청했어요");},function(){S.toast("요청을 보내지 못했어요");});});`,
	});
	return { html, state };
}

function normalizeDashboardState(data?: Record<string, unknown>): Record<string, unknown> {
	const rawMetrics = Array.isArray(data?.metrics) ? data.metrics : [];
	const metrics = rawMetrics
		.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object")
		.map((x, idx) => {
			const tone = x.tone === "ok" || x.tone === "warn" || x.tone === "err" ? x.tone : "";
			return {
				id: typeof x.id === "string" && x.id.trim() ? x.id.trim() : `m-${idx + 1}`,
				label: typeof x.label === "string" ? x.label : "",
				value: x.value !== undefined && x.value !== null ? String(x.value) : "",
				...(x.prev !== undefined && x.prev !== null && String(x.prev) !== "" ? { prev: String(x.prev) } : {}),
				...(typeof x.unit === "string" && x.unit.trim() ? { unit: x.unit.trim() } : {}),
				...(tone ? { tone } : {}),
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

function renderDashboard(title: string, subtitle?: string, data?: Record<string, unknown>): { html: string; state: Record<string, unknown> } {
	const state = normalizeDashboardState(data);
	const html = buildShell({
		title,
		subtitle,
		actionLabel: "최신화 요청",
		extraCss: `.db-item-main{flex:1;min-width:0;overflow-wrap:anywhere}.db-detail{font-size:13px;color:var(--dz-sub);margin-top:2px;overflow-wrap:anywhere}.db-time{font-size:12px;color:var(--dz-sub);white-space:nowrap}`,
		bodyHtml: `
  <section class="dz-kpi-grid" id="db-metrics"></section>
  <section class="dz-card"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px"><strong>상태 항목</strong><span id="db-count" class="dz-pill">0건</span></div><div class="dz-list" id="db-items"></div></section>`,
		scriptBody: `
var metricsEl=document.getElementById("db-metrics"),itemsEl=document.getElementById("db-items"),countEl=document.getElementById("db-count");
function toneClass(t){return t==="ok"?"dz-pill-ok":t==="warn"?"dz-pill-warn":t==="err"?"dz-pill-err":"";}
function statusLabel(t){return t==="ok"?"정상":t==="warn"?"주의":t==="err"?"경고":String(t||"");}
var store=S.bind(function(data){
  var metrics=Array.isArray(data.metrics)?data.metrics:[];
  metricsEl.innerHTML=!metrics.length?'<div class="dz-kpi" style="grid-column:1/-1"><div class="dz-empty" style="padding:12px">아직 등록된 지표가 없어요.</div></div>':metrics.map(function(m){
    var unit=m.unit?S.esc(m.unit):"",hasDiff=m.prev!==undefined&&m.prev!==null&&String(m.prev)!==""&&String(m.prev)!==String(m.value);
    var valHtml=hasDiff?'<span class="dz-diff"><span class="dz-old">'+S.esc(m.prev)+unit+'</span><span>→</span><span class="dz-new">'+S.esc(m.value)+unit+'</span></span>':'<span>'+S.esc(m.value)+unit+'</span>';
    var badge=m.tone?' <span class="dz-pill '+toneClass(m.tone)+'">'+S.esc(statusLabel(m.tone))+'</span>':"";
    return '<div class="dz-kpi"><div class="dz-kpi-val">'+valHtml+'</div><div class="dz-kpi-lbl">'+S.esc(m.label)+badge+'</div></div>';
  }).join("");
  var items=Array.isArray(data.items)?data.items:[];
  countEl.textContent=items.length+"건";
  itemsEl.innerHTML=!items.length?'<div class="dz-empty">표시할 상태 항목이 없어요.</div>':items.map(function(it){
    var st=it.status?'<span class="dz-pill '+toneClass(it.status)+'">'+S.esc(statusLabel(it.status))+'</span>':"";
    return '<div class="dz-row"><div class="db-item-main"><div style="font-weight:600">'+S.esc(it.title)+'</div>'+(it.detail?'<div class="db-detail">'+S.esc(it.detail)+'</div>':"")+'</div>'+st+(it.updatedAt?'<span class="db-time">'+S.esc(it.updatedAt)+'</span>':"")+'</div>';
  }).join("");
});
document.getElementById("dz-ask").addEventListener("click",function(){S.askAgent("이 대시보드의 지표와 상태 항목을 최신 정보로 업데이트해 주세요.",store.get().data).then(function(){S.toast("에이전트에게 최신화를 요청했어요");},function(){S.toast("요청을 보내지 못했어요");});});`,
	});
	return { html, state };
}

export function renderArchetypeSpace(
	archetype: SpaceArchetype,
	opts: { title: string; subtitle?: string; data?: Record<string, unknown> },
): { html: string; state: Record<string, unknown> } {
	if (archetype === "tracker") return renderTracker(opts.title, opts.subtitle, opts.data);
	if (archetype === "planner") return renderPlanner(opts.title, opts.subtitle, opts.data);
	if (archetype === "compare") return renderCompare(opts.title, opts.subtitle, opts.data);
	if (archetype === "research") return renderResearch(opts.title, opts.subtitle, opts.data);
	if (archetype === "report") return renderReportSpace(opts.title, opts.subtitle, opts.data);
	if (archetype === "deck") return renderDeckSpace(opts.title, opts.subtitle, opts.data);
	return renderDashboard(opts.title, opts.subtitle, opts.data);
}

export const buildArchetypeSpace = renderArchetypeSpace;
