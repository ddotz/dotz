import { buildShell, svgIcon } from "./spaces-shell.ts";

type TrackerStatus = "todo" | "doing" | "done";

function resolveTrackerStatus(raw: Record<string, unknown>): TrackerStatus {
	if (raw.status === "todo" || raw.status === "doing" || raw.status === "done") return raw.status;
	return raw.done ? "done" : "todo";
}

function normalizeTrackerState(data?: Record<string, unknown>): Record<string, unknown> {
	const rawItems = Array.isArray(data?.items) ? data.items : [];
	const items = rawItems
		.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object")
		.map((x, idx) => {
			const status = resolveTrackerStatus(x);
			return {
				id: typeof x.id === "string" && x.id.trim() ? x.id.trim() : `t-${idx + 1}`,
				text: typeof x.text === "string" ? x.text : String(x.title ?? ""),
				status,
				done: status === "done",
				...(typeof x.tag === "string" && x.tag.trim() ? { tag: x.tag.trim() } : {}),
				...(typeof x.due === "string" && x.due.trim() ? { due: x.due.trim() } : {}),
				...(typeof x.note === "string" && x.note.trim() ? { note: x.note.trim() } : {}),
			};
		})
		.filter(x => x.text.trim().length > 0);
	return { ...(data ?? {}), items };
}

export function renderTrackerSpace(
	title: string,
	subtitle?: string,
	data?: Record<string, unknown>,
): { html: string; state: Record<string, unknown> } {
	const state = normalizeTrackerState(data);
	const html = buildShell({
		title,
		subtitle,
		mood: "focus",
		headerActionsHtml: [
			`<div class="dz-seg" id="tr-view" role="tablist" aria-label="보기 전환"><button type="button" class="dz-seg-btn" data-view="list" aria-selected="true">${svgIcon("list")}<span>목록</span></button><button type="button" class="dz-seg-btn" data-view="board" aria-selected="false">${svgIcon("columns")}<span>보드</span></button></div>`,
			`<button type="button" class="dz-btn" id="dz-ask" data-edit-only>${svgIcon("spark")}<span>AI 정리</span></button>`,
		].join(""),
		bodyHtml: `
  <section class="dz-card tr-hero">
    <div class="tr-ring-wrap">
      <div class="tr-ring" role="progressbar" aria-valuenow="0" aria-valuemin="0" aria-valuemax="100" id="tr-ring">
        <svg viewBox="0 0 56 56" aria-hidden="true"><circle class="tr-ring-bg" cx="28" cy="28" r="23"/><circle class="tr-ring-fg" id="tr-arc" cx="28" cy="28" r="23" stroke-dasharray="144.51" stroke-dashoffset="144.51"/></svg>
        <span class="tr-ring-pct" id="tr-pct">0%</span>
      </div>
      <div><div class="tr-stat-main" id="tr-stat">0 / 0 달성</div><div class="tr-stat-sub" id="tr-rem">작업을 추가해 보세요</div></div>
    </div>
    <div class="dz-seg" id="tr-tabs" role="tablist" aria-label="상태 필터"><button type="button" class="dz-seg-btn" data-filter="all" aria-selected="true">전체 0</button><button type="button" class="dz-seg-btn" data-filter="todo" aria-selected="false">할 일 0</button><button type="button" class="dz-seg-btn" data-filter="doing" aria-selected="false">진행 중 0</button><button type="button" class="dz-seg-btn" data-filter="done" aria-selected="false">완료 0</button></div>
  </section>
  <form class="dz-card tr-quick" id="tr-form" data-edit-only><input class="dz-input" id="tr-text" placeholder="할 일을 바로 입력해 주세요" required><input class="dz-input" id="tr-tag" placeholder="태그"><input class="dz-input" id="tr-due" type="date" aria-label="마감일"><button type="submit" class="dz-btn dz-btn-primary">${svgIcon("plus")}<span>추가</span></button></form>
  <section class="dz-card" id="tr-list-wrap"><div class="dz-panel-hd"><h2 class="dz-panel-title" id="tr-list-hd">작업 목록</h2><span class="dz-pill" id="tr-shown-cnt">0건</span></div><div class="dz-list" id="tr-list" role="list"></div></section>
  <section class="tr-board" id="tr-board" hidden></section>`,
		scriptBody: `
var filter="all",viewMode="list",viewPicked=false,editingId="",latestData={items:[]};
var listWrap=document.getElementById("tr-list-wrap"),listEl=document.getElementById("tr-list"),boardEl=document.getElementById("tr-board"),statEl=document.getElementById("tr-stat"),remEl=document.getElementById("tr-rem"),pctEl=document.getElementById("tr-pct"),arcEl=document.getElementById("tr-arc"),ringEl=document.getElementById("tr-ring"),shownCnt=document.getElementById("tr-shown-cnt"),tabsEl=document.getElementById("tr-tabs"),viewEl=document.getElementById("tr-view");
var CIRC=144.51;
function statusOf(it){return it&&(it.status==="todo"||it.status==="doing"||it.status==="done")?it.status:(it&&it.done?"done":"todo");}
function setViewButtons(){
  var all=viewEl.querySelectorAll("[data-view]");
  for(var i=0;i<all.length;i++)all[i].setAttribute("aria-selected",all[i].getAttribute("data-view")===viewMode?"true":"false");
}
function dueTone(due,isDone){
  if(!due||isDone)return "";
  var today=new Date();today.setHours(0,0,0,0);
  var dt=new Date(due+"T00:00:00");
  if(isNaN(dt.getTime()))return "";
  var diff=Math.round((dt.getTime()-today.getTime())/86400000);
  if(diff<0)return "dz-pill-err";
  if(diff<=3)return "dz-pill-warn";
  return "";
}
function metaHtml(item,isDone){
  var pills=(item.tag?'<span class="dz-pill">#'+S.esc(item.tag)+'</span>':"")+(item.due?'<span class="dz-pill '+dueTone(item.due,isDone)+'">'+ic("calendar")+S.esc(item.due)+'</span>':"");
  return pills?'<div class="tr-meta">'+pills+'</div>':"";
}
function rowHtml(item,ro){
  var st=statusOf(item),isDone=st==="done";
  var body=editingId===item.id&&!ro?'<input class="dz-inline-input" data-edit-input="'+S.esc(item.id)+'" value="'+S.esc(item.text)+'">':'<div class="tr-text '+(isDone?"tr-done ":"")+(ro?"":"dz-inline-edit")+'" data-edit="'+S.esc(item.id)+'">'+S.esc(item.text)+'</div>';
  var note=item.note?'<div class="tr-note">'+S.esc(item.note)+'</div>':"";
  var dotCls=st==="doing"?"dz-dot dot dz-dot-accent":st==="done"?"dz-dot dot dz-dot-ok":"dz-dot dot";
  var dotLbl=st==="doing"?"진행 중인 작업":st==="done"?"완료한 작업":"예정 작업";
  var stageBtn=st==="todo"?'<button type="button" class="tr-stage-btn" data-stage="'+S.esc(item.id)+'" data-to="doing" data-edit-only>'+ic("arrowR")+'<span>진행</span></button>':st==="doing"?'<button type="button" class="tr-stage-btn" data-stage="'+S.esc(item.id)+'" data-to="done" data-edit-only>'+ic("check")+'<span>완료</span></button>':'';
  var ledgerBtn=!isDone?'<button type="button" class="dz-icon-btn" data-ledger="'+S.esc(item.id)+'" aria-label="원장에 등록" title="원장에 등록">'+ic("calendar")+'</button>':"";
  return '<div class="dz-row" role="listitem"><button type="button" class="dz-check" data-toggle="'+S.esc(item.id)+'" aria-checked="'+(isDone?"true":"false")+'" aria-label="'+(isDone?"완료 해제":"완료 표시")+'"'+(ro?" disabled":"")+'>'+(isDone?ic("check"):"")+'</button><span class="'+dotCls+'" aria-label="'+dotLbl+'" title="'+dotLbl+'"></span><div class="tr-main">'+body+metaHtml(item,isDone)+note+'</div><div class="tr-row-acts" data-edit-only>'+stageBtn+ledgerBtn+'<button type="button" class="dz-icon-btn" data-del="'+S.esc(item.id)+'" aria-label="삭제" title="삭제">'+ic("trash")+'</button></div></div>';
}
function cardHtml(item,ro){
  var st=statusOf(item),isDone=st==="done";
  var body=editingId===item.id&&!ro?'<input class="dz-inline-input" data-edit-input="'+S.esc(item.id)+'" value="'+S.esc(item.text)+'">':'<div class="tr-text '+(isDone?"tr-done ":"")+(ro?"":"dz-inline-edit")+'" data-edit="'+S.esc(item.id)+'">'+S.esc(item.text)+'</div>';
  var note=item.note?'<div class="tr-note">'+S.esc(item.note)+'</div>':"";
  var moves="";
  if(st==="todo")moves='<button type="button" class="tr-stage-btn" data-stage="'+S.esc(item.id)+'" data-to="doing" aria-label="진행 중으로 이동">'+ic("arrowR")+'<span>진행</span></button><button type="button" class="tr-stage-btn" data-stage="'+S.esc(item.id)+'" data-to="done" aria-label="완료로 이동">'+ic("check")+'<span>완료</span></button>';
  else if(st==="doing")moves='<button type="button" class="tr-stage-btn" data-stage="'+S.esc(item.id)+'" data-to="todo" aria-label="할 일로 되돌리기">'+ic("arrowL")+'</button><button type="button" class="tr-stage-btn" data-stage="'+S.esc(item.id)+'" data-to="done" aria-label="완료로 이동">'+ic("check")+'<span>완료</span></button>';
  else moves='<button type="button" class="tr-stage-btn" data-stage="'+S.esc(item.id)+'" data-to="doing" aria-label="진행 중으로 되돌리기">'+ic("arrowL")+'<span>재개</span></button>';
  var ledgerBtn=!isDone?'<button type="button" class="dz-icon-btn" data-ledger="'+S.esc(item.id)+'" aria-label="원장에 등록" title="원장에 등록">'+ic("calendar")+'</button>':"";
  return '<article class="tr-card">'+body+metaHtml(item,isDone)+note+'<div class="tr-card-acts" data-edit-only><div class="tr-stage-grp">'+moves+'</div><div class="tr-row-acts">'+ledgerBtn+'<button type="button" class="dz-icon-btn" data-del="'+S.esc(item.id)+'" aria-label="삭제" title="삭제">'+ic("trash")+'</button></div></div></article>';
}
function paint(){
  var ro=!!(S.isReadOnly&&S.isReadOnly());
  var items=Array.isArray(latestData.items)?latestData.items:[];
  var todoCnt=0,doingCnt=0,doneCnt=0;
  for(var i=0;i<items.length;i++){var s=statusOf(items[i]);if(s==="done")doneCnt++;else if(s==="doing")doingCnt++;else todoCnt++;}
  if(!viewPicked&&items.length>0){viewMode=(items.length>3||doingCnt>0)?"board":"list";setViewButtons();}
  var total=items.length,rem=total-doneCnt,pct=total?Math.round(doneCnt*100/total):0;
  statEl.textContent=doneCnt+" / "+total+" 달성";
  remEl.textContent=!total?"아래 입력창에서 첫 작업을 추가해 보세요":rem===0?"모든 항목을 마쳤어요":"남은 작업 "+rem+"개";
  var tabLabels={all:"전체 "+total,todo:"할 일 "+todoCnt,doing:"진행 중 "+doingCnt,done:"완료 "+doneCnt};
  var tabBtns=tabsEl.querySelectorAll("[data-filter]");
  for(var ti=0;ti<tabBtns.length;ti++){var fk=tabBtns[ti].getAttribute("data-filter")||"all";if(tabLabels[fk])tabBtns[ti].textContent=tabLabels[fk];}
  pctEl.textContent=pct+"%";
  ringEl.setAttribute("aria-valuenow",String(pct));
  arcEl.setAttribute("stroke-dashoffset",String((CIRC*(1-pct/100)).toFixed(2)));
  var shown=items.filter(function(x){return filter==="all"?true:statusOf(x)===filter;});
  shownCnt.textContent=shown.length+"건";
  if(viewMode==="board"){
    listWrap.hidden=true;boardEl.hidden=false;
    var cols=[
      {id:"todo",title:"할 일",dot:"dz-dot dot",empty:"대기 중인 작업이 없어요"},
      {id:"doing",title:"진행 중",dot:"dz-dot dot dz-dot-accent",empty:"진행 중인 작업이 없어요"},
      {id:"done",title:"완료됨",dot:"dz-dot dot dz-dot-ok",empty:"마친 작업이 아직 없어요"}
    ];
    boardEl.innerHTML=cols.map(function(col){
      var list=shown.filter(function(it){return statusOf(it)===col.id;});
      var body=list.length?'<div class="tr-col-stack">'+list.map(function(it){return cardHtml(it,ro);}).join("")+'</div>':'<div class="tr-col-empty">'+col.empty+'</div>';
      return '<section class="tr-col"><div class="tr-col-hd"><h2 class="tr-col-t"><span class="'+col.dot+'" aria-hidden="true"></span><span>'+col.title+' · '+list.length+'</span></h2></div>'+body+'</section>';
    }).join("");
    if(editingId)focusEdit(boardEl);
  }else{
    listWrap.hidden=false;boardEl.hidden=true;
    if(!shown.length){listEl.innerHTML='<div class="dz-empty">표시할 작업이 없어요. 위에서 바로 추가해 보세요.</div>';return;}
    listEl.innerHTML=shown.map(function(it){return rowHtml(it,ro);}).join("");
    if(editingId)focusEdit(listEl);
  }
}
var store=S.bind(function(data){latestData=data||{items:[]};paint();});
tabsEl.addEventListener("click",function(e){
  var btn=e.target.closest("[data-filter]");if(!btn)return;
  filter=btn.getAttribute("data-filter")||"all";
  var all=tabsEl.querySelectorAll("[data-filter]");
  for(var i=0;i<all.length;i++)all[i].setAttribute("aria-selected",all[i]===btn?"true":"false");
  paint();
});
viewEl.addEventListener("click",function(e){
  var btn=e.target.closest("[data-view]");if(!btn)return;
  viewMode=btn.getAttribute("data-view")||"list";
  viewPicked=true;
  setViewButtons();
  paint();
});
function bindContainer(el){
  wireEdit(el,function(id,val){
    if(!editingId)return;editingId="";var next=String(val||"").trim();if(!next){paint();return;}
    store.update(function(d){var items=Array.isArray(d.items)?d.items:[];for(var i=0;i<items.length;i++)if(items[i].id===id)items[i].text=next;d.items=items;return d;}).catch(function(){S.toast("수정에 실패했어요");});
  },function(){editingId="";paint();});
  el.addEventListener("click",function(e){
    var ro=!!(S.isReadOnly&&S.isReadOnly());if(ro)return;
    var ed=e.target.closest("[data-edit]");if(ed){editingId=ed.getAttribute("data-edit")||"";paint();return;}
    var stg=e.target.closest("[data-stage]");
    if(stg){var sid=stg.getAttribute("data-stage"),to=stg.getAttribute("data-to")||"todo";store.update(function(d){var items=Array.isArray(d.items)?d.items:[];for(var i=0;i<items.length;i++)if(items[i].id===sid){items[i].status=to;items[i].done=(to==="done");}d.items=items;return d;}).catch(function(){S.toast("상태 변경에 실패했어요");});return;}
    var tog=e.target.closest("[data-toggle]");
    if(tog){var id=tog.getAttribute("data-toggle");store.update(function(d){var items=Array.isArray(d.items)?d.items:[];for(var i=0;i<items.length;i++)if(items[i].id===id){var nxt=statusOf(items[i])==="done"?"todo":"done";items[i].status=nxt;items[i].done=(nxt==="done");}d.items=items;return d;}).catch(function(){S.toast("저장에 실패했어요");});return;}
    var led=e.target.closest("[data-ledger]");
    if(led&&S.runAction){
      var lid=led.getAttribute("data-ledger"),items=Array.isArray(latestData.items)?latestData.items:[];
      var targetItem=items.find(function(x){return x.id===lid;});
      if(targetItem){
        var payload={kind:"create_ledger",title:String(targetItem.text||"").slice(0,200),itemId:targetItem.id};
        if(targetItem.due&&/^\\d{4}-\\d{2}-\\d{2}$/.test(targetItem.due))payload.due=targetItem.due;
        if(targetItem.note)payload.detail=String(targetItem.note).slice(0,1000);
        S.runAction(payload).then(function(){S.toast("원장에 항목을 등록했어요");},function(err){void err;});
      }
      return;
    }
    var del=e.target.closest("[data-del]");
    if(del){var did=del.getAttribute("data-del");store.update(function(d){d.items=(Array.isArray(d.items)?d.items:[]).filter(function(x){return x.id!==did;});return d;}).then(function(){S.toast("항목을 삭제했어요",{undo:function(){store.undo();}});},function(){S.toast("삭제에 실패했어요");});}
  });
}
bindContainer(listEl);bindContainer(boardEl);
document.getElementById("tr-form").addEventListener("submit",function(e){
  e.preventDefault();
  var textEl=document.getElementById("tr-text"),tagEl=document.getElementById("tr-tag"),dueEl=document.getElementById("tr-due"),text=textEl.value.trim();
  if(!text)return;
  var next={id:uid("t"),text:text,status:"todo",done:false};
  if(tagEl.value.trim())next.tag=tagEl.value.trim();
  if(dueEl.value.trim())next.due=dueEl.value.trim();
  store.update(function(d){if(!Array.isArray(d.items))d.items=[];d.items.push(next);return d;}).then(function(){textEl.value="";tagEl.value="";dueEl.value="";S.toast("작업을 추가했어요");},function(){S.toast("추가에 실패했어요");});
});
document.getElementById("dz-ask").addEventListener("click",function(){S.askAgent("현재 트래커의 남은 작업을 우선순위와 기한 기준으로 정리해 주세요.",store.get().data).then(function(){S.toast("에이전트에게 정리를 요청했어요");},function(){S.toast("요청을 보내지 못했어요");});});`,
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
					...(x.cancelled === true ? { cancelled: true } : {}),
					...(typeof x.status === "string" && x.status.trim() ? { status: x.status.trim() } : {}),
					...(typeof x.note === "string" && x.note.trim() ? { note: x.note.trim() } : {}),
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

export function renderPlannerSpace(
	title: string,
	subtitle?: string,
	data?: Record<string, unknown>,
): { html: string; state: Record<string, unknown> } {
	const state = normalizePlannerState(data);
	const html = buildShell({
		title,
		subtitle,
		mood: "travel",
		headerActionsHtml: [
			`<button type="button" class="dz-btn dz-btn-primary" id="pl-add-btn" aria-expanded="false" aria-controls="pl-form" data-edit-only>${svgIcon("plus")}<span>일정 추가</span></button>`,
			`<button type="button" class="dz-btn" id="pl-remind-btn" data-edit-only>${svgIcon("calendar")}<span>리마인더 등록</span></button>`,
			`<button type="button" class="dz-btn" id="dz-ask" data-edit-only>${svgIcon("spark")}<span>일정 보완</span></button>`,
		].join(""),
		bodyHtml: `
  <section class="pl-cover" id="pl-kpi"></section>
  <form class="dz-drawer" id="pl-form" hidden data-edit-only>
    <div class="dz-drawer-hd"><span class="dz-drawer-title">새 일정 추가</span><button type="button" class="dz-icon-btn" data-drawer-close="1" aria-label="닫기">${svgIcon("x")}</button></div>
    <div class="pl-form-grid"><input class="dz-input" id="pl-time" placeholder="10:00"><input class="dz-input" id="pl-title" placeholder="활동 내용을 입력해 주세요" required><input class="dz-input" id="pl-place" placeholder="장소"><input class="dz-input" id="pl-cost" type="number" min="0" placeholder="비용 (원)"></div>
    <div class="dz-drawer-acts"><button type="button" class="dz-btn dz-btn-ghost" data-drawer-close="1">취소</button><button type="submit" class="dz-btn dz-btn-primary">일정 저장</button></div>
  </form>
  <div class="pl-layout">
    <nav class="pl-rail-nav" id="pl-tabs" role="tablist" aria-label="일차 목록"></nav>
    <section class="dz-card pl-main"><div class="dz-panel-hd"><h2 class="dz-panel-title" id="pl-day-hd">1일차 타임라인</h2><span class="dz-pill" id="pl-day-cost">0원</span></div><div class="pl-timeline" id="pl-list" role="list"></div></section>
  </div>`,
		scriptBody: `
var activeDay="",editingId="",latestData={days:[]};
var kpiEl=document.getElementById("pl-kpi"),tabsEl=document.getElementById("pl-tabs"),listEl=document.getElementById("pl-list"),dayHd=document.getElementById("pl-day-hd"),dayCostEl=document.getElementById("pl-day-cost");
var drawer=wireDrawer("pl-add-btn","pl-form","pl-title");
function fmtWon(n){return Number(n||0).toLocaleString("ko-KR")+"원";}
function paint(){
  var ro=!!(S.isReadOnly&&S.isReadOnly()),data=latestData||{};
  var days=Array.isArray(data.days)&&data.days.length?data.days:[{id:"day-1",label:"1일차",items:[]}];
  if(!activeDay||!days.some(function(d){return d.id===activeDay;}))activeDay=days[0].id;
  var totalItems=0,doneItems=0,totalCost=0,dayCosts=[];
  for(var i=0;i<days.length;i++){
    var arr=Array.isArray(days[i].items)?days[i].items:[],dc=0,dd=0,da=0;
    for(var j=0;j<arr.length;j++){if(arr[j].cancelled===true)continue;totalItems++;da++;if(arr[j].done){doneItems++;dd++;}if(typeof arr[j].cost==="number"&&isFinite(arr[j].cost)){totalCost+=arr[j].cost;dc+=arr[j].cost;}}
    dayCosts.push({id:days[i].id,label:days[i].label,cost:dc,count:da,done:dd});
  }
  var pct=totalItems?Math.round(doneItems*100/totalItems):0;
  var budget=typeof data.budget==="number"&&isFinite(data.budget)&&data.budget>0?data.budget:null;
  var shareBar="",legend="";
  if(totalCost>0){
    var denom=budget!==null?Math.max(budget,totalCost):totalCost;
    var slices=dayCosts.filter(function(x){return x.cost>0;}).map(function(x){
      var w=Math.max(4,Math.round(x.cost*100/denom));
      return '<span class="pl-seg-slice" style="width:'+w+'%" title="'+S.esc(x.label+' '+fmtWon(x.cost))+'"></span>';
    }).join("");
    shareBar='<div class="pl-seg-bar pl-progress" role="progressbar" aria-label="일차별 예산 비중" aria-valuenow="'+Math.min(100,Math.round(totalCost*100/denom))+'" aria-valuemin="0" aria-valuemax="100">'+slices+'</div>';
    legend='<div class="pl-seg-legend">'+dayCosts.filter(function(x){return x.cost>0;}).map(function(x){return '<span>'+S.esc(x.label)+' '+S.esc(fmtWon(x.cost))+'</span>';}).join("")+'</div>';
  }else{
    shareBar='<div class="dz-meter" role="progressbar" aria-valuenow="0" aria-valuemin="0" aria-valuemax="100"><div class="dz-meter-fill" style="transform:scaleX(0)"></div></div>';
  }
  var budHtml="";
  if(budget!==null){
    var over=totalCost>budget,diff=Math.abs(budget-totalCost);
    var statusPill=over?'<span class="dz-pill dz-pill-err">'+S.esc(fmtWon(diff))+' 초과</span>':'<span class="dz-pill dz-pill-ok">'+S.esc(fmtWon(diff))+' 남음</span>';
    budHtml='<div class="pl-cov-blk pl-cov-bud"><div class="pl-cov-eyebrow"><span>예산 현황 · 총 '+S.esc(fmtWon(budget))+'</span>'+statusPill+'</div><div class="pl-cov-val"><span>'+S.esc(fmtWon(totalCost))+'</span><span class="pl-cov-sub">'+Math.round(totalCost*100/budget)+'% 집행</span></div>'+shareBar+legend+'</div>';
  }else{
    budHtml='<div class="pl-cov-blk pl-cov-bud"><div class="pl-cov-eyebrow"><span>누적 예상 비용</span></div><div class="pl-cov-val"><span>'+S.esc(fmtWon(totalCost))+'</span><span class="pl-cov-sub">일차별 합계</span></div>'+shareBar+legend+'</div>';
  }
  kpiEl.innerHTML='<div class="pl-cov-blk"><div class="pl-cov-eyebrow"><span>여정 개요</span><span>'+doneItems+' / '+totalItems+' ('+pct+'%)</span></div><div class="pl-cov-lead">'+days.length+'일 · '+totalItems+'개 활동</div><div class="dz-meter" role="progressbar" aria-valuenow="'+pct+'" aria-valuemin="0" aria-valuemax="100"><div class="dz-meter-fill" style="transform:scaleX('+(totalItems?doneItems/totalItems:0)+')"></div></div></div>'+budHtml;
  tabsEl.innerHTML=dayCosts.map(function(d){
    var allDone=d.count>0&&d.done===d.count;
    var badge=allDone?ic("check"):(d.done+"/"+d.count);
    return '<button type="button" class="pl-day-btn" data-day="'+S.esc(d.id)+'" aria-selected="'+(d.id===activeDay?"true":"false")+'"><span class="pl-day-top"><span>'+S.esc(d.label)+'</span><span>'+badge+'</span></span><span class="pl-day-meta"><span>'+d.count+'곳</span><span>'+(d.cost>0?S.esc(fmtWon(d.cost)):"비용 미정")+'</span></span></button>';
  }).join("")+'<button type="button" class="pl-day-btn pl-add-day" data-add-day="1" data-edit-only>'+ic("plus")+'<span>일차 추가</span></button>';
  var cur=days.find(function(d){return d.id===activeDay;})||days[0],items=Array.isArray(cur.items)?cur.items:[];
  var curCost=0,curActive=0;for(var c=0;c<items.length;c++){if(items[c].cancelled===true)continue;curActive++;if(typeof items[c].cost==="number"&&isFinite(items[c].cost))curCost+=items[c].cost;}
  dayHd.textContent=cur.label+" 일정표";
  dayCostEl.textContent=curCost>0?fmtWon(curCost):curActive+"개 스톱";
  if(!items.length){listEl.innerHTML='<div class="dz-empty">등록된 일정이 없어요. 상단의 일정 추가 버튼으로 채워 보세요.</div>';return;}
  listEl.innerHTML=items.map(function(it,idx){
    var isCan=it.cancelled===true;
    var titleHtml=editingId===it.id&&!ro?'<input class="dz-inline-input" data-edit-input="'+S.esc(it.id)+'" value="'+S.esc(it.title)+'">':'<div class="pl-title '+(it.done||isCan?"pl-done ":"")+(ro?"":"dz-inline-edit")+'"'+(isCan?' style="text-decoration:line-through;opacity:.6"':'')+' data-edit="'+S.esc(it.id)+'">'+S.esc(it.title)+'</div>';
    var canBadge=isCan?'<span class="dz-pill dz-pill-err">취소됨</span>':"";
    var place=it.place?'<span class="pl-loc">'+ic("mapPin")+S.esc(it.place)+'</span>':"";
    var cost=typeof it.cost==="number"&&isFinite(it.cost)&&it.cost>0?'<span class="dz-pill">'+S.esc(fmtWon(it.cost))+'</span>':"";
    var note=it.note?'<div class="pl-note" style="font-size:12px;opacity:.75;margin-top:4px">'+S.esc(it.note)+'</div>':"";
    var acts='<div class="pl-stop-acts" data-edit-only><button type="button" class="dz-icon-btn" data-move="up" data-id="'+S.esc(it.id)+'" aria-label="위로 이동" title="위로 이동"'+(idx===0?" disabled":"")+'>'+ic("chevU")+'</button><button type="button" class="dz-icon-btn" data-move="down" data-id="'+S.esc(it.id)+'" aria-label="아래로 이동" title="아래로 이동"'+(idx===items.length-1?" disabled":"")+'>'+ic("chevD")+'</button><button type="button" class="dz-icon-btn" data-del="'+S.esc(it.id)+'" aria-label="삭제" title="삭제">'+ic("trash")+'</button></div>';
    return '<div class="pl-stop'+(isCan?" is-cancelled":"")+'" role="listitem"><span class="pl-time">'+S.esc(it.time||"--:--")+'</span><div class="pl-rail"><button type="button" class="dz-check pl-node" data-toggle="'+S.esc(it.id)+'" aria-checked="'+(it.done?"true":"false")+'" aria-label="'+(it.done?"완료 해제":"완료 표시")+'"'+(ro?" disabled":"")+'>'+(it.done?ic("check"):"")+'</button></div><div class="pl-body">'+titleHtml+(canBadge||place||cost?'<div class="pl-meta">'+canBadge+place+cost+'</div>':"")+note+'</div>'+acts+'</div>';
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
  var mv=e.target.closest("[data-move]");
  if(mv){
    var dir=mv.getAttribute("data-move"),mid=mv.getAttribute("data-id");
    store.update(function(d){
      var days=Array.isArray(d.days)?d.days:[];
      for(var i=0;i<days.length;i++){
        if(days[i].id!==activeDay)continue;
        var items=Array.isArray(days[i].items)?days[i].items:[];
        var idx=items.findIndex(function(x){return x.id===mid;});
        var swap=dir==="up"?idx-1:idx+1;
        if(idx>=0&&swap>=0&&swap<items.length){var tmp=items[idx];items[idx]=items[swap];items[swap]=tmp;}
      }
      return d;
    }).catch(function(){S.toast("순서 변경에 실패했어요");});
    return;
  }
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
  store.update(function(d){if(!Array.isArray(d.days)||!d.days.length)d.days=[{id:"day-1",label:"1일차",items:[]}];var cur=d.days.find(function(x){return x.id===activeDay;})||d.days[0];if(!Array.isArray(cur.items))cur.items=[];cur.items.push(item);return d;}).then(function(){timeEl.value="";titleEl.value="";placeEl.value="";costEl.value="";drawer.close();S.toast("일정을 추가했어요");},function(){S.toast("추가에 실패했어요");});
});
var remindBtn=document.getElementById("pl-remind-btn");
if(remindBtn)remindBtn.addEventListener("click",function(){
  if(!S.runAction)return;
  var days=Array.isArray(latestData.days)?latestData.days:[];
  var cur=days.find(function(d){return d.id===activeDay;})||days[0];
  var curItems=cur&&Array.isArray(cur.items)?cur.items:[];
  var preview=curItems.slice(0,3).map(function(x){return (x.time?x.time+" ":"")+x.title;}).join(", ");
  var detail=(cur?cur.label+" ("+curItems.length+"개 활동)":"일정 확인")+(preview?" · "+preview:"");
  S.runAction({kind:"schedule_reminder",title:String(document.title||"일정").slice(0,200),detail:detail.slice(0,1000)}).then(function(){S.toast("리마인더를 등록했어요");},function(err){void err;});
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
			...(Array.isArray(x.tags)
				? { tags: x.tags.map(String).filter(Boolean) }
				: Array.isArray(x.paretoTags)
					? { tags: x.paretoTags.map(String).filter(Boolean) }
					: {}),
			...(typeof x.source === "string" && x.source.trim() ? { source: x.source.trim() } : {}),
			...(typeof x.verified === "boolean" ? { verified: x.verified } : {}),
			...(typeof x.evidence === "string" && x.evidence.trim()
				? { evidence: x.evidence.trim() }
				: x.evidence && typeof x.evidence === "object" && !Array.isArray(x.evidence)
					? { evidence: x.evidence }
					: {}),
			picked: Boolean(x.picked),
		}))
		.filter(x => x.name.trim().length > 0);
	const criteria = Array.isArray(data?.criteria) ? data.criteria.map(String).filter(Boolean) : undefined;
	return { ...(data ?? {}), options, ...(criteria ? { criteria } : {}) };
}

export function renderCompareSpace(
	title: string,
	subtitle?: string,
	data?: Record<string, unknown>,
): { html: string; state: Record<string, unknown> } {
	const state = normalizeCompareState(data);
	const html = buildShell({
		title,
		subtitle,
		mood: "commerce",
		headerActionsHtml: [
			`<div class="dz-seg" id="cp-view" role="tablist" aria-label="보기 전환"><button type="button" class="dz-seg-btn" data-view="cards" aria-selected="true">${svgIcon("grid")}<span>스튜디오 카드</span></button><button type="button" class="dz-seg-btn" data-view="table" aria-selected="false">${svgIcon("table")}<span>비교 매트릭스</span></button></div>`,
			`<button type="button" class="dz-btn dz-btn-primary" id="cp-add-btn" aria-expanded="false" aria-controls="cp-form" data-edit-only>${svgIcon("plus")}<span>후보 추가</span></button>`,
			`<button type="button" class="dz-btn" id="dz-ask" data-edit-only>${svgIcon("spark")}<span>AI 추천</span></button>`,
		].join(""),
		bodyHtml: `
  <section class="dz-card cp-audit" id="cp-audit" hidden></section>
  <section class="cp-verdict" id="cp-verdict" hidden></section>
  <div class="cp-toolbar" id="cp-toolbar">
    <div class="cp-chips" id="cp-criteria" hidden></div>
    <div class="cp-sort-wrap"><select class="dz-select" id="cp-sort" aria-label="정렬 기준"><option value="default">기본순</option><option value="score">점수순</option><option value="price">가격순</option></select></div>
  </div>
  <form class="dz-drawer" id="cp-form" hidden data-edit-only>
    <div class="dz-drawer-hd"><span class="dz-drawer-title">새 후보 추가</span><button type="button" class="dz-icon-btn" data-drawer-close="1" aria-label="닫기">${svgIcon("x")}</button></div>
    <div class="cp-form-grid"><input class="dz-input" id="cp-name" placeholder="후보 이름" required><input class="dz-input" id="cp-price" placeholder="가격"><input class="dz-input" id="cp-score" type="number" step="0.1" placeholder="점수 (10점 만점)"><input class="dz-input" id="cp-note" placeholder="한 줄 메모"><input class="dz-input cp-span2" id="cp-pros" placeholder="장점 (쉼표로 구분)"><input class="dz-input cp-span2" id="cp-cons" placeholder="단점 (쉼표로 구분)"></div>
    <div class="dz-drawer-acts"><button type="button" class="dz-btn dz-btn-ghost" data-drawer-close="1">취소</button><button type="submit" class="dz-btn dz-btn-primary">후보 저장</button></div>
  </form>
  <section class="cp-grid" id="cp-grid"></section>
  <section class="dz-card" id="cp-table-wrap" hidden></section>`,
		scriptBody: `
var auditEl=document.getElementById("cp-audit"),verdictEl=document.getElementById("cp-verdict"),critEl=document.getElementById("cp-criteria"),sortEl=document.getElementById("cp-sort"),gridEl=document.getElementById("cp-grid"),tableWrap=document.getElementById("cp-table-wrap"),viewEl=document.getElementById("cp-view");
var viewMode="cards",sortBy="default",activeCrit="",editingId="",latestData={options:[]},curWinner=null;
var drawer=wireDrawer("cp-add-btn","cp-form","cp-name");
function scoreMax(opts){var m=10;for(var i=0;i<opts.length;i++)if(typeof opts[i].score==="number"&&opts[i].score>m)m=100;return m;}
function parsePrice(raw){
  if(raw==null)return null;
  if(typeof raw==="number")return isFinite(raw)?raw:null;
  var s=String(raw).replace(/,/g,"").trim();
  if(!s)return null;
  var cur=/(?:[$€£¥]|USD|EUR|GBP|JPY)\\s*(\\d+(?:\\.\\d+)?)|(\\d+(?:\\.\\d+)?)\\s*(?:USD|EUR|GBP|JPY|달러|유로|파운드|엔)(?![가-힣A-Za-z])/i.exec(s);
  if(cur){var cn=Number(cur[1]||cur[2]);return isFinite(cn)?cn:null;}
  var tot=0,hit=false;
  var eok=/(\\d+(?:\\.\\d+)?)\\s*(?:억\\s*원|억(?![가-힣]))/.exec(s);
  if(eok){tot+=Number(eok[1])*100000000;hit=true;s=s.slice(eok.index+eok[0].length);}
  var cm=/(\\d+(?:\\.\\d+)?)\\s*(?:천\\s*만\\s*원|천\\s*만(?![가-힣]))/.exec(s);
  if(cm){tot+=Number(cm[1])*10000000;hit=true;s=s.slice(cm.index+cm[0].length);}
  else if(eok){var ce=/(\\d+(?:\\.\\d+)?)\\s*천(?![가-힣])/.exec(s);if(ce){tot+=Number(ce[1])*10000000;hit=true;s=s.slice(ce.index+ce[0].length);}}
  var man=/(\\d+(?:\\.\\d+)?)\\s*(?:만\\s*원|만(?![가-힣]))/.exec(s);
  if(man){tot+=Number(man[1])*10000;hit=true;s=s.slice(man.index+man[0].length);}
  var ch=/(\\d+(?:\\.\\d+)?)\\s*(?:천\\s*원|천(?![가-힣]))/.exec(s);
  if(ch){tot+=Number(ch[1])*1000;hit=true;s=s.slice(ch.index+ch[0].length);}
  var won=/(\\d+(?:\\.\\d+)?)\\s*원/.exec(s);
  if(won){tot+=Number(won[1]);hit=true;}
  if(hit)return isFinite(tot)?tot:null;
  var m=/\\d+(?:\\.\\d+)?/.exec(s);
  if(!m)return null;
  var n=Number(m[0]);
  return isFinite(n)?n:null;
}
function matchCrit(text,crit){
  if(!crit)return false;
  var t=String(text||"").toLowerCase(),c=String(crit).trim().toLowerCase();
  if(!c)return false;
  if(t.indexOf(c)>=0)return true;
  var parts=c.split(/[\\s/·,]+/).filter(function(w){return w.length>=2;});
  for(var i=0;i<parts.length;i++)if(t.indexOf(parts[i])>=0)return true;
  return false;
}
function scoreRing(sc,mx,large){
  if(typeof sc!=="number"||!isFinite(sc))return "";
  var r=Math.max(0,Math.min(1,sc/mx));
  var sz=large?62:46,rad=large?25:18,sw=large?5:4,circ=2*Math.PI*rad,off=(circ*(1-r)).toFixed(2);
  return '<div class="cp-ring '+(large?"cp-ring-lg":"cp-ring-sm")+'" role="progressbar" aria-label="점수 '+S.esc(sc)+' / '+mx+'" aria-valuenow="'+Math.round(r*100)+'" aria-valuemin="0" aria-valuemax="100"><svg viewBox="0 0 '+sz+' '+sz+'" aria-hidden="true"><circle class="cp-ring-bg" cx="'+(sz/2)+'" cy="'+(sz/2)+'" r="'+rad+'" stroke-width="'+sw+'"/><circle class="cp-ring-fg" cx="'+(sz/2)+'" cy="'+(sz/2)+'" r="'+rad+'" stroke-width="'+sw+'" stroke-dasharray="'+circ.toFixed(2)+'" stroke-dashoffset="'+off+'"/></svg><span class="cp-ring-val">'+S.esc(sc)+'</span></div>';
}
function pointListHtml(list,isPro){
  if(!Array.isArray(list)||!list.length)return "";
  return '<ul class="cp-pts">'+list.map(function(x){
    var hit=matchCrit(x,activeCrit);
    var cls="cp-pt "+(isPro?"cp-pt-pro":"cp-pt-con")+(activeCrit?(hit?" is-hit":" is-dim"):"");
    return '<li class="'+cls+'">'+ic(isPro?"check":"minus")+'<span>'+S.esc(x)+'</span></li>';
  }).join("")+'</ul>';
}
function paint(){
  var ro=!!(S.isReadOnly&&S.isReadOnly()),data=latestData||{};
  var audit=data.evidenceAudit&&typeof data.evidenceAudit==="object"?data.evidenceAudit:null;
  var uncol=Array.isArray(data.uncollectedSources)?data.uncollectedSources:[];
  var rawAssump=Array.isArray(data.assumptions)?data.assumptions:(data.rubric&&Array.isArray(data.rubric.assumptions)?data.rubric.assumptions:[]);
  var isProv=Boolean(data.provisional||uncol.length||(audit&&audit.verdictLevel&&audit.verdictLevel!=="verified"));
  var hasMeta=Boolean(audit||uncol.length||rawAssump.length||data.provisional===true||data.verified===true||data.verdictNote);
  if(hasMeta){
    var lvl=audit&&audit.verdictLevel?audit.verdictLevel:(isProv?"provisional":(data.verified===true?"verified":"provisional"));
    var lvlCls=lvl==="verified"?"dz-pill-ok":lvl==="unverified"?"dz-pill-err":"dz-pill-warn";
    var lvlTxt=lvl==="verified"?"1차 근거 확인 완료":lvl==="unverified"?"미검증 추정 · 확정 불가":"잠정 결론 · 추가 확인 필요";
    var aLines=[];
    if(typeof data.verdictNote==="string"&&data.verdictNote.trim()){aLines.push('<div class="tr-note">'+S.esc(data.verdictNote.trim())+'</div>');}
    if(uncol.length){aLines.push('<div class="tr-note"><strong>미수집 출처 ('+uncol.length+'곳):</strong> '+uncol.map(function(u){if(typeof u==="string")return S.esc(u);var nm=u&&u.name?String(u.name):"출처";var st=u&&u.reason?String(u.reason):(u&&u.status?String(u.status):"");return S.esc(nm+(st?" ("+st+")":""));}).join(", ")+'</div>');}
    if(audit&&Array.isArray(audit.blockers)&&audit.blockers.length){aLines.push('<div class="tr-note"><strong>확인 필요:</strong> '+S.esc(audit.blockers.slice(0,2).join(" · "))+'</div>');}
    if(rawAssump.length){aLines.push('<div class="tr-note"><strong>적용 가정:</strong> '+S.esc(rawAssump.slice(0,3).join(" · "))+'</div>');}
    auditEl.hidden=false;
    auditEl.innerHTML='<div class="cp-badges"><span class="dz-pill '+lvlCls+'">'+lvlTxt+'</span></div>'+aLines.join("");
  }else{
    auditEl.hidden=true;auditEl.innerHTML="";
  }
  var crits=Array.isArray(data.criteria)?data.criteria:[];
  if(activeCrit&&crits.indexOf(activeCrit)<0)activeCrit="";
  critEl.hidden=!crits.length;
  critEl.innerHTML=crits.map(function(c){return '<button type="button" class="cp-chip" data-crit="'+S.esc(c)+'" aria-pressed="'+(activeCrit===c?"true":"false")+'">'+S.esc(c)+'</button>';}).join("");
  var rawOpts=Array.isArray(data.options)?data.options:[];
  var mx=scoreMax(rawOpts);
  var topScore=-Infinity,minPrice=Infinity,scoredCnt=0,pricedCnt=0;
  for(var i=0;i<rawOpts.length;i++){
    if(typeof rawOpts[i].score==="number"&&isFinite(rawOpts[i].score)){scoredCnt++;if(rawOpts[i].score>topScore)topScore=rawOpts[i].score;}
    var p=parsePrice(rawOpts[i].price);
    if(p!==null){pricedCnt++;if(p<minPrice)minPrice=p;}
  }
  var winner=rawOpts.find(function(o){return o.picked;})||null,isPicked=!!winner;
  if(!winner&&scoredCnt>0){winner=rawOpts.slice().sort(function(a,b){return (b.score||-Infinity)-(a.score||-Infinity);})[0];}
  curWinner=winner;
  if(winner){
    verdictEl.hidden=false;
    var badge='<span class="dz-pill '+(isPicked?"dz-pill-ok":"")+'">'+ic("award")+(isPicked?"최종 선택":"최고 평점")+'</span>';
    var noteHtml=winner.note?'<p class="cp-verdict-note">'+S.esc(winner.note)+'</p>':"";
    var actBtn='<button type="button" class="dz-btn dz-btn-sm" data-act-ledger="1" data-edit-only>'+ic("calendar")+'<span>원장에 결정 등록</span></button>';
    verdictEl.innerHTML='<div class="cp-verdict-left"><div class="cp-verdict-top">'+badge+'</div><div class="cp-verdict-name">'+S.esc(winner.name)+'</div>'+noteHtml+'</div>'
      +'<div class="cp-verdict-right">'+(winner.price?'<span class="cp-verdict-price">'+S.esc(winner.price)+'</span>':"")+scoreRing(winner.score,mx,true)+actBtn+'</div>';
  }else{
    verdictEl.hidden=true;verdictEl.innerHTML="";
  }
  if(!rawOpts.length){
    gridEl.hidden=false;tableWrap.hidden=true;
    gridEl.innerHTML='<div class="dz-card dz-empty" style="grid-column:1/-1">비교할 후보가 없어요. 상단의 후보 추가 버튼으로 등록해 보세요.</div>';
    return;
  }
  var opts=rawOpts.slice();
  if(sortBy==="score")opts.sort(function(a,b){return (typeof b.score==="number"?b.score:-Infinity)-(typeof a.score==="number"?a.score:-Infinity);});
  else if(sortBy==="price")opts.sort(function(a,b){var pa=parsePrice(a.price),pb=parsePrice(b.price);return (pa===null?Infinity:pa)-(pb===null?Infinity:pb);});
  if(activeCrit){
    opts.sort(function(a,b){
      var ma=(Array.isArray(a.pros)?a.pros.filter(function(x){return matchCrit(x,activeCrit);}).length:0)+(Array.isArray(a.cons)?a.cons.filter(function(x){return matchCrit(x,activeCrit);}).length:0);
      var mb=(Array.isArray(b.pros)?b.pros.filter(function(x){return matchCrit(x,activeCrit);}).length:0)+(Array.isArray(b.cons)?b.cons.filter(function(x){return matchCrit(x,activeCrit);}).length:0);
      return mb-ma;
    });
  }
  if(viewMode==="table"){
    gridEl.hidden=true;tableWrap.hidden=false;
    var head='<thead><tr><th>항목</th>'+opts.map(function(o){return '<th>'+S.esc(o.name)+(o.picked?' <span class="dz-pill dz-pill-ok">선택됨</span>':"")+'</th>';}).join("")+'</tr></thead>';
    var rPrice='<tr><th>가격</th>'+opts.map(function(o){return '<td><strong>'+S.esc(o.price||"-")+'</strong></td>';}).join("")+'</tr>';
    var rScore='<tr><th>점수</th>'+opts.map(function(o){return '<td>'+(typeof o.score==="number"?'<strong>'+S.esc(o.score)+'</strong> / '+mx:"-")+'</td>';}).join("")+'</tr>';
    var rPros='<tr><th>장점</th>'+opts.map(function(o){return '<td>'+(pointListHtml(o.pros,true)||"-")+'</td>';}).join("")+'</tr>';
    var rCons='<tr><th>단점</th>'+opts.map(function(o){return '<td>'+(pointListHtml(o.cons,false)||"-")+'</td>';}).join("")+'</tr>';
    var rNote='<tr><th>메모</th>'+opts.map(function(o){return '<td>'+S.esc(o.note||"-")+'</td>';}).join("")+'</tr>';
    var rAct=ro?"":'<tr><th>결정</th>'+opts.map(function(o){return '<td><button type="button" class="dz-btn '+(o.picked?"dz-btn-primary":"")+'" data-pick="'+S.esc(o.id)+'">'+(o.picked?ic("check")+"<span>선택 해제</span>":"<span>이 후보 선택</span>")+'</button></td>';}).join("")+'</tr>';
    tableWrap.innerHTML='<div class="cp-matrix-wrap"><table class="cp-matrix">'+head+'<tbody>'+rPrice+rScore+rPros+rCons+rNote+rAct+'</tbody></table></div>';
    return;
  }
  gridEl.hidden=false;tableWrap.hidden=true;
  gridEl.innerHTML=opts.map(function(o){
    var nameHtml=editingId===o.id&&!ro?'<input class="dz-inline-input" data-edit-input="'+S.esc(o.id)+'" value="'+S.esc(o.name)+'">':'<div class="cp-name'+(ro?"":" dz-inline-edit")+'" data-edit="'+S.esc(o.id)+'">'+S.esc(o.name)+'</div>';
    var badges=[];
    if(o.picked)badges.push('<span class="dz-pill dz-pill-ok">'+ic("check")+'선택됨</span>');
    if(scoredCnt>=2&&typeof o.score==="number"&&o.score===topScore)badges.push('<span class="dz-pill dz-pill-warn">'+ic("award")+'최고 점수</span>');
    var op=parsePrice(o.price);
    if(pricedCnt>=2&&op!==null&&op===minPrice)badges.push('<span class="dz-pill">'+(isProv?"잠정 최저가":"최저가")+'</span>');
    var cTags=Array.isArray(o.tags)?o.tags:(Array.isArray(o.paretoTags)?o.paretoTags:[]);
    for(var pt=0;pt<cTags.length;pt++)badges.push('<span class="dz-pill">'+S.esc(cTags[pt])+'</span>');
    if(typeof o.verified==="boolean"){
      badges.push('<span class="dz-pill '+(o.verified?"dz-pill-ok":"dz-pill-warn")+'">'+(o.verified?"1차 확인":"추정/미확인")+'</span>');
    }else if(o.evidence&&typeof o.evidence==="object"&&o.evidence.stage){
      var st=o.evidence.stage;
      var stLbl=st==="primary_verified"?"1차 확인":st==="secondary_checked"?"2차/검색가":"추정";
      var stCls=st==="primary_verified"?"dz-pill-ok":st==="secondary_checked"?"dz-pill-warn":"dz-pill-err";
      badges.push('<span class="dz-pill '+stCls+'">'+stLbl+'</span>');
    }
    if(typeof o.source==="string"&&o.source.trim()){
      badges.push('<span class="dz-pill">'+S.esc(o.source.trim().slice(0,32))+'</span>');
    }
    var badgeRow=badges.length?'<div class="cp-badges">'+badges.join("")+'</div>':"";
    var priceBlock=o.price?'<div class="cp-price-row"><span class="cp-price">'+S.esc(o.price)+'</span></div>':"";
    var r=typeof o.score==="number"&&isFinite(o.score)?Math.max(0,Math.min(1,o.score/mx)):null;
    var barBlock=r!==null?'<div class="cp-score-row"><div class="cp-score-hd"><span>종합 점수</span><span>'+S.esc(o.score)+' / '+mx+'</span></div><div class="dz-meter" role="progressbar" aria-valuenow="'+Math.round(r*100)+'" aria-valuemin="0" aria-valuemax="100"><div class="dz-meter-fill dz-meter-ok" style="transform:scaleX('+r+')"></div></div></div>':"";
    var prosHtml=Array.isArray(o.pros)&&o.pros.length?'<div class="cp-sec"><div class="cp-sec-lbl">장점</div>'+pointListHtml(o.pros,true)+'</div>':"";
    var consHtml=Array.isArray(o.cons)&&o.cons.length?'<div class="cp-sec"><div class="cp-sec-lbl">단점</div>'+pointListHtml(o.cons,false)+'</div>':"";
    var note=o.note?'<p class="cp-note">'+S.esc(o.note)+'</p>':"";
    return '<article class="cp-card'+(o.picked?" is-picked selected":"")+'"'+(o.picked?' aria-current="true"':"")+'><div class="cp-top"><div class="cp-top-info">'+nameHtml+badgeRow+'</div>'+scoreRing(o.score,mx,false)+'</div>'+priceBlock+barBlock+prosHtml+consHtml+note+'<div class="cp-foot" data-edit-only><button type="button" class="dz-btn '+(o.picked?"dz-btn-primary":"")+'" data-pick="'+S.esc(o.id)+'" style="flex:1">'+(o.picked?ic("check")+"<span>선택 해제</span>":"<span>이 후보 선택</span>")+'</button><button type="button" class="dz-icon-btn" data-del="'+S.esc(o.id)+'" aria-label="삭제" title="삭제">'+ic("trash")+'</button></div></article>';
  }).join("");
  if(editingId)focusEdit(gridEl);
}
var store=S.bind(function(data){latestData=data||{options:[]};paint();});
critEl.addEventListener("click",function(e){
  var btn=e.target.closest("[data-crit]");if(!btn)return;
  var c=btn.getAttribute("data-crit")||"";
  activeCrit=(activeCrit===c)?"":c;
  paint();
});
sortEl.addEventListener("change",function(){sortBy=sortEl.value||"default";paint();});
viewEl.addEventListener("click",function(e){
  var btn=e.target.closest("[data-view]");if(!btn)return;
  viewMode=btn.getAttribute("data-view")||"cards";
  var all=viewEl.querySelectorAll("[data-view]");
  for(var i=0;i<all.length;i++)all[i].setAttribute("aria-selected",all[i]===btn?"true":"false");
  paint();
});
wireEdit(gridEl,function(id,val){
  if(!editingId)return;editingId="";var next=String(val||"").trim();if(!next){paint();return;}
  store.update(function(d){var opts=Array.isArray(d.options)?d.options:[];for(var i=0;i<opts.length;i++)if(opts[i].id===id)opts[i].name=next;d.options=opts;return d;}).catch(function(){S.toast("수정에 실패했어요");});
},function(){editingId="";paint();});
function onCompareClick(e){
  var ro=!!(S.isReadOnly&&S.isReadOnly());if(ro)return;
  var ed=e.target.closest("[data-edit]");if(ed){editingId=ed.getAttribute("data-edit")||"";paint();return;}
  var pick=e.target.closest("[data-pick]");
  if(pick){var id=pick.getAttribute("data-pick");store.update(function(d){var opts=Array.isArray(d.options)?d.options:[];for(var i=0;i<opts.length;i++)if(opts[i].id===id)opts[i].picked=!opts[i].picked;d.options=opts;return d;}).then(function(){S.toast("선택 상태를 저장했어요");},function(){S.toast("저장에 실패했어요");});return;}
  var del=e.target.closest("[data-del]");
  if(del){var did=del.getAttribute("data-del");store.update(function(d){d.options=(Array.isArray(d.options)?d.options:[]).filter(function(x){return x.id!==did;});return d;}).then(function(){S.toast("후보를 삭제했어요",{undo:function(){store.undo();}});},function(){S.toast("삭제에 실패했어요");});}
}
gridEl.addEventListener("click",onCompareClick);tableWrap.addEventListener("click",onCompareClick);
verdictEl.addEventListener("click",function(e){
  var btn=e.target.closest("[data-act-ledger]");if(!btn||!curWinner||!S.runAction)return;
  var parts=[];
  if(curWinner.price)parts.push("가격: "+curWinner.price);
  if(typeof curWinner.score==="number"&&isFinite(curWinner.score))parts.push("점수: "+curWinner.score);
  if(curWinner.note)parts.push(curWinner.note);
  S.runAction({kind:"create_ledger",title:String(curWinner.name+" 최종 선택").slice(0,200),detail:(parts.join(" · ")||"비교 스페이스에서 결정한 후보예요").slice(0,1000),itemId:curWinner.id}).then(function(){S.toast("원장에 결정을 등록했어요");},function(err){void err;});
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
  store.update(function(d){if(!Array.isArray(d.options))d.options=[];d.options.push(next);return d;}).then(function(){nameEl.value="";priceEl.value="";scoreEl.value="";noteEl.value="";prosEl.value="";consEl.value="";drawer.close();S.toast("후보를 추가했어요");},function(){S.toast("추가에 실패했어요");});
});
document.getElementById("dz-ask").addEventListener("click",function(){S.askAgent("현재 후보들의 장단점과 가격을 비교해 최종 추천 의견을 요약해 주세요.",store.get().data).then(function(){S.toast("에이전트에게 비교 요약을 요청했어요");},function(){S.toast("요청을 보내지 못했어요");});});`,
	});
	return { html, state };
}
