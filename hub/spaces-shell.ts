export type SpaceMood = "commerce" | "travel" | "focus" | "library" | "analytics";

export type SpaceShellOpts = {
	title: string;
	subtitle?: string;
	actionLabel?: string;
	headerActionsHtml?: string;
	kit?: "editorial" | "deck";
	mood?: SpaceMood;
	wrapClass?: string;
	extraCss?: string;
	bodyHtml: string;
	scriptBody: string;
};

export const SPACE_ICON_PATHS: Record<string, string> = {
	plus: '<path d="M12 5v14M5 12h14"/>',
	x: '<path d="M18 6L6 18M6 6l12 12"/>',
	check: '<path d="M5 13l4 4L19 7"/>',
	minus: '<path d="M5 12h14"/>',
	trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
	pin: '<path d="M12 17v5M9 4h6l-1 6 3 3v1H7v-1l3-3-1-6z"/>',
	link: '<path d="M14 4h6v6M10 14L20 4M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6"/>',
	mapPin: '<path d="M12 21s-6-5.2-6-10a6 6 0 1 1 12 0c0 4.8-6 10-6 10z"/><circle cx="12" cy="11" r="2.2"/>',
	search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
	grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
	list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
	table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/>',
	spark: '<path d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4L12 3z"/>',
	chevL: '<path d="M15 18l-6-6 6-6"/>',
	chevR: '<path d="M9 18l6-6-6-6"/>',
	chevU: '<path d="M18 15l-6-6-6 6"/>',
	chevD: '<path d="M6 9l6 6 6-6"/>',
	arrowL: '<path d="M19 12H5M11 18l-6-6 6-6"/>',
	arrowR: '<path d="M5 12h14M13 6l6 6-6 6"/>',
	columns: '<rect x="3" y="4" width="5" height="16" rx="1"/><rect x="10" y="4" width="5" height="16" rx="1"/><rect x="17" y="4" width="4" height="16" rx="1"/>',
	filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
	note: '<path d="M5 4h14v12l-4 4H5V4z"/><path d="M9 9h6M9 13h4"/>',
	print: '<path d="M6 9V4h12v5M6 18H4a1 1 0 0 1-1-1v-6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6a1 1 0 0 1-1 1h-2"/><rect x="6" y="14" width="12" height="6" rx="1"/>',
	sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
	clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
	calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>',
	award: '<circle cx="12" cy="9" r="5"/><path d="M8.5 13.5L7 21l5-2.5L17 21l-1.5-7.5"/>',
};

export function svgIcon(name: keyof typeof SPACE_ICON_PATHS, cls = "dz-svg"): string {
	const d = SPACE_ICON_PATHS[name] ?? "";
	return `<svg class="${cls}" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
}

export function escapeHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

const CLIENT_ICONS_JSON = JSON.stringify(SPACE_ICON_PATHS);

export function buildShell(opts: SpaceShellOpts): string {
	const titleEsc = escapeHtml(opts.title.trim() || "스페이스");
	const subEsc = opts.subtitle?.trim() ? `<p class="dz-sub">${escapeHtml(opts.subtitle.trim())}</p>` : "";
	const extraStyle = opts.extraCss ? `<style>${opts.extraCss}</style>` : "";
	const kitAttr = opts.kit ? ` data-dotz-kit="${opts.kit}"` : "";
	const moodAttr = opts.mood ? ` data-mood="${opts.mood}"` : "";
	const wrapClass = opts.wrapClass ? `dz-wrap ${opts.wrapClass}` : "dz-wrap";
	const actions = opts.headerActionsHtml ?? (opts.actionLabel
		? `<button type="button" class="dz-btn" id="dz-ask" data-no-print data-edit-only>${svgIcon("spark")}<span>${escapeHtml(opts.actionLabel)}</span></button>`
		: "");
	return `<!doctype html>
<html lang="ko"${kitAttr}${moodAttr}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${titleEsc}</title>
<script>if(location.search.indexOf("embed=1")>=0)document.documentElement.dataset.embed="1";</script>
${extraStyle}
</head>
<body>
<main class="${wrapClass}">
  <header class="dz-head">
    <div class="dz-head-main">
      <h1 class="dz-title">${titleEsc}</h1>
      ${subEsc}
    </div>
    ${actions ? `<div class="dz-head-acts" data-no-print>${actions}</div>` : ""}
  </header>
  ${opts.bodyHtml}
</main>
<script>
(function(){
var S=window.dotzSpace;
if(!S)return;
var _IC=${CLIENT_ICONS_JSON};
function ic(n,cls){return '<svg class="'+(cls||"dz-svg")+'" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+(_IC[n]||"")+'</svg>';}
function uid(p){return p+"-"+Math.random().toString(36).slice(2,8);}
function wireEdit(root,onCommit,onCancel){
  root.addEventListener("keydown",function(e){
    var inp=e.target.closest("[data-edit-input]");
    if(!inp)return;
    if(e.key==="Enter"){e.preventDefault();onCommit(inp.getAttribute("data-edit-input"),inp.value);}
    else if(e.key==="Escape"){onCancel();}
  });
  root.addEventListener("focusout",function(e){
    var inp=e.target.closest("[data-edit-input]");
    if(inp)onCommit(inp.getAttribute("data-edit-input"),inp.value);
  });
}
function focusEdit(root){
  var inp=root.querySelector("[data-edit-input]");
  if(inp){inp.focus();inp.setSelectionRange(inp.value.length,inp.value.length);}
}
function wireDrawer(btnId,formId,focusId){
  var btn=document.getElementById(btnId),form=document.getElementById(formId);
  if(!btn||!form)return {close:function(){}};
  function setOpen(open){
    form.hidden=!open;
    btn.setAttribute("aria-expanded",open?"true":"false");
    if(open){var f=document.getElementById(focusId);if(f)f.focus();}
  }
  btn.addEventListener("click",function(){setOpen(form.hidden);});
  form.addEventListener("click",function(e){if(e.target.closest("[data-drawer-close]"))setOpen(false);});
  form.addEventListener("keydown",function(e){if(e.key==="Escape"){setOpen(false);btn.focus();}});
  return {open:function(){setOpen(true);},close:function(){setOpen(false);}};
}
${opts.scriptBody}
})();
</script>
</body>
</html>`;
}
