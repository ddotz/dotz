export type SpaceShellOpts = {
	title: string;
	subtitle?: string;
	actionLabel?: string;
	headerActionsHtml?: string;
	kit?: "editorial" | "deck";
	wrapClass?: string;
	extraCss?: string;
	bodyHtml: string;
	scriptBody: string;
};

export function escapeHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export function buildShell(opts: SpaceShellOpts): string {
	const titleEsc = escapeHtml(opts.title.trim() || "스페이스");
	const subEsc = opts.subtitle?.trim() ? `<p class="dz-sub">${escapeHtml(opts.subtitle.trim())}</p>` : "";
	const extraStyle = opts.extraCss ? `<style>${opts.extraCss}</style>` : "";
	const kitAttr = opts.kit ? ` data-dotz-kit="${opts.kit}"` : "";
	const wrapClass = opts.wrapClass ? `dz-wrap ${opts.wrapClass}` : "dz-wrap";
	const actions = opts.headerActionsHtml ?? (opts.actionLabel
		? `<button type="button" class="dz-btn" id="dz-ask" data-no-print>${escapeHtml(opts.actionLabel)}</button>`
		: "");
	return `<!doctype html>
<html lang="ko"${kitAttr}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${titleEsc}</title>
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
${opts.scriptBody}
})();
</script>
</body>
</html>`;
}
