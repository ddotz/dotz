import { createHash, randomBytes } from "node:crypto";
import { buildPickBridge } from "./files.ts";
import { peerFrameOrigins } from "./peers.ts";
import { getSpace } from "./spaces.ts";
import { SPACE_DESIGN_CSS, SPACE_KIT_HELPER_JS } from "./spaces-kit.ts";
import { SPACE_DECK_CSS, SPACE_EDITORIAL_CSS } from "./spaces-kit-editorial.ts";
import { SPACE_STUDIO_CSS, SPACE_STUDIO_JS } from "./spaces-gen-kit.ts";

export const SPACE_FONT_CDN = "https://cdn.jsdelivr.net/gh/sun-typeface/SUIT/";
export const SPACE_CSP =
	`sandbox allow-scripts allow-forms; default-src 'none'; base-uri 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: ${SPACE_FONT_CDN}; connect-src 'none'; form-action 'none'; frame-ancestors 'self'`;

export type ServeSpaceOpts = {
	pick?: boolean;
	theme?: string;
	print?: boolean;
	embed?: boolean;
	readOnly?: boolean;
	frameAncestors?: Iterable<string>;
	pickNonce?: string;
	initialState?: unknown;
};

const NOKIT_HTML_RE = /<html\b[^>]*\bdata-dotz-nokit\b/i;
const KIT_MODE_RE = /<html\b[^>]*\bdata-dotz-kit\s*=\s*(?:"(editorial|deck|studio)"|'(editorial|deck|studio)'|(editorial|deck|studio)\b)/i;

function normalizeTheme(raw: string | null | undefined): "dark" | "light" | undefined {
	return raw === "dark" || raw === "light" ? raw : undefined;
}

function normalizeAncestors(origins?: Iterable<string>): string[] {
	const out = new Set<string>();
	for (const raw of origins ?? []) {
		const s = typeof raw === "string" ? raw.trim() : "";
		const u = s && !/[\s;,'"*]/.test(s) ? URL.parse(s) : null;
		if (u && (u.protocol === "https:" || u.protocol === "http:") && u.hostname && !u.username && !u.password && /^https?:\/\/[^\s/;,'"*]+$/.test(u.origin)) {
			out.add(u.origin);
		}
	}
	return [...out].sort();
}

export function buildSpaceCsp(opts?: { frameAncestors?: Iterable<string>; print?: boolean }): string {
	const sandbox = opts?.print ? "sandbox allow-scripts allow-forms allow-modals" : "sandbox allow-scripts allow-forms";
	const extra = normalizeAncestors(opts?.frameAncestors);
	const ancestors = extra.length ? `'self' ${extra.join(" ")}` : "'self'";
	return `${sandbox}; default-src 'none'; base-uri 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: ${SPACE_FONT_CDN}; connect-src 'none'; form-action 'none'; frame-ancestors ${ancestors}`;
}

function safeJsonScript(v: unknown): string {
	return JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function buildSpaceBridge(id: string, opts: { readOnly: boolean; pickNonce?: string; initialState?: unknown; print?: boolean }): string {
	const safeId = safeJsonScript(id);
	const safeNonce = safeJsonScript(opts.pickNonce ?? "");
	const initRo = opts.readOnly ? "true" : "false";
	const initState = opts.initialState !== undefined ? safeJsonScript(opts.initialState) : "null";
	const initPrint = opts.print ? "true" : "false";
	return `<script>(function(){var ID=${safeId},PN=${safeNonce},INIT=${initState},PRINT=${initPrint},seq=0,pending={},listeners=[],imgCache={},readOnly=${initRo},lastState=INIT,mediaPending=0,stateReady=false,loaded=false,printed=false,printTimer=null,maxTimer=null,TIMEOUT=15000,ACTION_TIMEOUT=60000,standalone=window.parent===window,post=parent.postMessage.bind(parent),VIEW_KEY="dz_view_"+ID;if(readOnly)document.documentElement.dataset.readonly="1";function isReadOnly(){return !!readOnly;}function saveView(){try{var act=document.querySelector('[role="tab"][aria-selected="true"],.dz-tab.is-active');var tabKey=act?(act.getAttribute("data-tab")||act.id||act.textContent||"").trim().slice(0,40):"";sessionStorage.setItem(VIEW_KEY,JSON.stringify({y:window.scrollY||0,tab:tabKey,t:Date.now()}));}catch(err){void err;}}function restoreView(){try{var raw=sessionStorage.getItem(VIEW_KEY);if(!raw)return;var v=JSON.parse(raw);if(!v||Date.now()-(v.t||0)>30000)return;sessionStorage.removeItem(VIEW_KEY);if(v.tab){var tabs=document.querySelectorAll('[role="tab"],.dz-tab');for(var i=0;i<tabs.length;i++){var tk=(tabs[i].getAttribute("data-tab")||tabs[i].id||tabs[i].textContent||"").trim().slice(0,40);if(tk===v.tab&&tabs[i].getAttribute("aria-selected")!=="true"){tabs[i].click();break;}}}if(typeof v.y==="number"&&v.y>0)requestAnimationFrame(function(){window.scrollTo(0,v.y);});}catch(err){void err;}}function revokeImgs(){for(var k in imgCache){if(Object.prototype.hasOwnProperty.call(imgCache,k)){var u=imgCache[k];if(typeof u==="string"&&u.indexOf("blob:")===0){try{URL.revokeObjectURL(u);}catch(err){void err;}}}}imgCache={};}addEventListener("pagehide",function(){saveView();revokeImgs();});addEventListener("DOMContentLoaded",function(){setTimeout(restoreView,60);});function imgsReady(){var imgs=document.querySelectorAll("img");for(var i=0;i<imgs.length;i++){var im=imgs[i];if(!im.hidden&&im.getAttribute("src")&&!im.complete)return false;}return true;}function firePrint(){if(printed)return;printed=true;if(printTimer){clearTimeout(printTimer);printTimer=null;}if(maxTimer){clearTimeout(maxTimer);maxTimer=null;}if(!standalone){var sentDone=false;var notifyDone=function(){if(sentDone)return;sentDone=true;try{post({source:"dotz-space",id:ID,kind:"print-done"},"*");}catch(err){void err;}};addEventListener("afterprint",notifyDone,{once:true});try{if(typeof window.print==="function")window.print();}catch(err){void err;}setTimeout(notifyDone,1500);}else{try{if(typeof window.print==="function")window.print();}catch(err){void err;}}}function schedulePrint(){if(!PRINT||printed||!loaded)return;if(printTimer){clearTimeout(printTimer);printTimer=null;}if(standalone){printTimer=setTimeout(firePrint,350);return;}if(mediaPending>0)return;var delay=stateReady?260:800;printTimer=setTimeout(function(){if(mediaPending>0)return;if(!imgsReady()){printTimer=setTimeout(firePrint,400);return;}firePrint();},delay);}function send(kind,extra){if(standalone)return Promise.reject(new Error("standalone mode"));var isMedia=kind==="render-chart"||kind==="load-image";if(isMedia)mediaPending++;return new Promise(function(resolve,reject){var reqId="sp-"+(++seq)+"-"+Math.random().toString(36).slice(2,8);var finish=function(fn,val){if(isMedia){mediaPending=Math.max(0,mediaPending-1);schedulePrint();}fn(val);};var timer=setTimeout(function(){delete pending[reqId];finish(reject,new Error("dotzSpace request timed out"));},TIMEOUT);pending[reqId]={resolve:function(v){finish(resolve,v);},reject:function(e){finish(reject,e);},timer:timer};var msg={source:"dotz-space",id:ID,kind:kind,reqId:reqId};if(extra){for(var k in extra)if(Object.prototype.hasOwnProperty.call(extra,k))msg[k]=extra[k];}try{post(msg,"*");}catch(err){clearTimeout(timer);delete pending[reqId];finish(reject,err);}});}function getState(){if(standalone&&INIT!==null){stateReady=true;return Promise.resolve(INIT);}return send("get-state").then(function(st){if(st!==undefined)lastState=st;stateReady=true;schedulePrint();return st;},function(err){if(INIT!==null){stateReady=true;schedulePrint();return INIT;}throw err;});}function patchState(ops){if(isReadOnly())return Promise.reject(new Error("read-only"));return send("patch-state",{ops:ops||{}}).then(function(st){if(st!==undefined)lastState=st;return st;});}function onState(fn){if(typeof fn!=="function")return function(){return undefined;};listeners.push(fn);return function(){var idx=listeners.indexOf(fn);if(idx>=0)listeners.splice(idx,1);};}function askAgent(prompt,context){if(isReadOnly())return Promise.reject(new Error("read-only"));return send("ask-agent",{prompt:String(prompt||""),context:context});}function runAction(action){if(isReadOnly())return Promise.reject(new Error("read-only"));if(standalone)return Promise.reject(new Error("standalone mode"));return new Promise(function(resolve,reject){var reqId="spa-"+(++seq)+"-"+Math.random().toString(36).slice(2,8);var timer=setTimeout(function(){delete pending[reqId];reject(new Error("dotzSpace action timed out"));},ACTION_TIMEOUT);pending[reqId]={resolve:resolve,reject:reject,timer:timer};try{post({type:"dotz-space:action",id:ID,reqId:reqId,action:action||{}},"*");}catch(err){clearTimeout(timer);delete pending[reqId];reject(err);}});}function loadImage(ref,opts){var r=String(ref||""),o=opts||{},key=r+"|"+JSON.stringify(o);if(imgCache[key])return Promise.resolve(imgCache[key]);return send("load-image",{ref:r,path:r,opts:o,fit:o.fit}).then(function(res){var url="",buf=res&&(res.data||res.buffer);if(typeof res==="string")url=res;else if(res&&typeof res.dataUrl==="string")url=res.dataUrl;else if(buf)url=URL.createObjectURL(new Blob([buf],{type:res.mime||"image/png"}));if(url)imgCache[key]=url;return url;});}function fetchData(url,opts){var o=opts||{};return send("fetch-data",{url:String(url||""),accept:o.accept,timeoutMs:o.timeoutMs});}function openUrl(url){var u=String(url||"").trim();if(!/^https?:\\/\\//i.test(u))return Promise.reject(new Error("invalid url"));if(standalone){window.open(u,"_blank","noopener,noreferrer");return Promise.resolve({ok:true});}return send("open-url",{url:u});}function copyText(text){var t=String(text||"");if(!t)return Promise.resolve({ok:false});if(standalone){if(navigator.clipboard&&navigator.clipboard.writeText)return navigator.clipboard.writeText(t).then(function(){return {ok:true};});return Promise.reject(new Error("standalone mode"));}return send("copy-text",{text:t});}function downloadFile(path){if(isReadOnly())return Promise.reject(new Error("read-only"));var p=String(path||"").trim();if(!p)return Promise.reject(new Error("invalid path"));return send("download-file",{path:p});}function renderChart(spec,opts){var s=typeof spec==="string"?spec:JSON.stringify(spec||{});return send("render-chart",{spec:s,width:opts&&opts.width}).then(function(res){if(res&&(res.light!==undefined||res.dark!==undefined))return {ok:res.ok!==false,light:res.light,dark:res.dark};return res;});}function print(){if(standalone&&typeof window.print==="function"){window.print();return Promise.resolve({ok:true});}return send("print",{});}function setContext(label){if(standalone)return;try{post({source:"dotz-space",id:ID,kind:"context",label:String(label||"").slice(0,120)},"*");}catch(err){void err;}}document.addEventListener("click",function(ev){var a=ev.target&&ev.target.closest?ev.target.closest("a[href]"):null;if(!a)return;var h=a.getAttribute("href")||"";if(/^https?:\\/\\//i.test(h)){ev.preventDefault();openUrl(h).catch(function(err){void err;});}});addEventListener("message",function(e){if(standalone)return;var d=e.data;if(e.source!==parent||!d)return;if(d.type==="dotz-space:action-result"){if(d.id&&d.id!==ID)return;if(d.reqId&&pending[d.reqId]){var ap=pending[d.reqId];delete pending[d.reqId];clearTimeout(ap.timer);if(d.ok===false||d.error)ap.reject(new Error(String(d.error||"action failed")));else ap.resolve(d.result!==undefined?d.result:{ok:true});}return;}if(d.source!=="dotz-space"||d.id!==ID)return;if(d.kind==="save-view"){saveView();return;}if(d.kind==="theme"){if(d.theme==="dark"||d.theme==="light")document.documentElement.dataset.theme=d.theme;else delete document.documentElement.dataset.theme;try{window.dispatchEvent(new CustomEvent("dotz-space:theme",{detail:{theme:d.theme}}));}catch(err){void err;}return;}if(d.kind==="readonly"){var nextRo=!!d.readOnly,roChanged=nextRo!==readOnly;readOnly=nextRo;if(readOnly)document.documentElement.dataset.readonly="1";else delete document.documentElement.dataset.readonly;try{window.dispatchEvent(new CustomEvent("dotz-space:readonly",{detail:{readOnly:readOnly}}));}catch(err){void err;}if(roChanged&&lastState!==null){for(var ri=0;ri<listeners.length;ri++){try{listeners[ri](lastState);}catch(err){void err;}}}return;}if(d.kind==="state"){if(d.state!==undefined)lastState=d.state;stateReady=true;if(typeof d.readOnly==="boolean"){var sRoChanged=d.readOnly!==readOnly;readOnly=d.readOnly;if(readOnly)document.documentElement.dataset.readonly="1";else delete document.documentElement.dataset.readonly;if(sRoChanged){try{window.dispatchEvent(new CustomEvent("dotz-space:readonly",{detail:{readOnly:readOnly}}));}catch(err){void err;}}}for(var i=0;i<listeners.length;i++){try{listeners[i](d.state);}catch(err){void err;}}schedulePrint();return;}if(d.reqId&&pending[d.reqId]){var p=pending[d.reqId];delete pending[d.reqId];clearTimeout(p.timer);if(d.ok===false||d.error){var err=new Error(String(d.error||"request failed"));if(d.current!==undefined)err.current=d.current;if(d.conflict)err.conflict=true;p.reject(err);}else{p.resolve(d.state!==undefined?d.state:d.result!==undefined?d.result:{ok:true});}}});${SPACE_KIT_HELPER_JS}var api={id:ID,getState:getState,patchState:patchState,onState:onState,askAgent:askAgent,runAction:runAction,loadImage:loadImage,fetchData:fetchData,openUrl:openUrl,copyText:copyText,downloadFile:downloadFile,renderChart:renderChart,print:print,setContext:setContext,isReadOnly:isReadOnly,esc:esc,toast:toast,bind:bind};window.dotzSpace=Object.freeze(api);try{Object.defineProperty(window,"dotzSpace",{value:window.dotzSpace,writable:false,configurable:false});}catch(err){void err;}if(PRINT){addEventListener("load",function(){loaded=true;if(!standalone)maxTimer=setTimeout(firePrint,6000);schedulePrint();});}if(!standalone){try{var rdy={source:"dotz-space",id:ID,kind:"ready"};if(PN)rdy.pickNonce=PN;post(rdy,"*");}catch(err){void err;}}})();</script>`;
}

const KIT_BRIDGE_VERSION = createHash("sha1")
	.update(SPACE_DESIGN_CSS)
	.update("\0")
	.update(SPACE_KIT_HELPER_JS)
	.update("\0")
	.update(SPACE_EDITORIAL_CSS)
	.update("\0")
	.update(SPACE_DECK_CSS)
	.update("\0")
	.update(SPACE_STUDIO_CSS)
	.update("\0")
	.update(SPACE_STUDIO_JS)
	.update("\0")
	.update(buildSpaceBridge.toString())
	.digest("hex")
	.slice(0, 12);

export function injectSpaceBridge(html: string, id: string, opts?: ServeSpaceOpts): string {
	const theme = normalizeTheme(opts?.theme);
	const initLines: string[] = [];
	if (theme) initLines.push(`document.documentElement.dataset.theme=${JSON.stringify(theme)};`);
	if (opts?.embed) initLines.push(`document.documentElement.dataset.embed="1";`);
	const themeScript = initLines.length ? `<script>${initLines.join("")}</script>` : "";
	const pickNonce = opts?.pick ? (opts.pickNonce || randomBytes(12).toString("hex")) : undefined;
	const bridge = buildSpaceBridge(id, {
		readOnly: Boolean(opts?.readOnly),
		pickNonce,
		initialState: opts?.initialState,
		print: Boolean(opts?.print),
	});
	const pickScript = opts?.pick ? buildPickBridge({ nonce: pickNonce }) : "";
	const noKit = NOKIT_HTML_RE.test(html);
	const kitMatch = !noKit ? KIT_MODE_RE.exec(html) : null;
	const kitMode = (kitMatch?.[1] ?? kitMatch?.[2] ?? kitMatch?.[3] ?? "").toLowerCase();
	let kitStyle = "";
	if (!noKit) {
		kitStyle = `<style data-dotz-kit>${SPACE_DESIGN_CSS}</style>`;
		if (kitMode === "editorial") kitStyle += `<style data-dotz-kit-editorial>${SPACE_EDITORIAL_CSS}</style>`;
		else if (kitMode === "deck") kitStyle += `<style data-dotz-kit-deck>${SPACE_DECK_CSS}</style>`;
		else kitStyle += `<style data-dotz-kit-studio>${SPACE_STUDIO_CSS}</style><script data-dotz-kit-studio>${SPACE_STUDIO_JS}</script>`;
	}
	const injected = `${themeScript}${bridge}${pickScript}${kitStyle}`;
	const headOrComment = /<!--[\s\S]*?(?:-->|$)|<head\b[^>]*>/gi;
	let m: RegExpExecArray | null;
	while ((m = headOrComment.exec(html)) !== null) {
		if (m[0].startsWith("<!--")) continue;
		const at = m.index + m[0].length;
		return html.slice(0, at) + injected + html.slice(at);
	}
	return injected + html;
}

function safePeerAncestors(): string[] {
	try {
		return peerFrameOrigins();
	} catch (err) {
		void err;
		return [];
	}
}

function notModified(req: Request, etag: string): boolean {
	return (req.headers.get("if-none-match") ?? "")
		.split(",")
		.some(t => t.trim() === etag);
}

export function serveSpace(req: Request, dataDir: string, id: string, opts?: ServeSpaceOpts): Response {
	const space = getSpace(dataDir, id);
	if (!space) {
		if (req.method === "HEAD") {
			return new Response(null, { status: 404, headers: { "Content-Type": "application/json; charset=utf-8" } });
		}
		return Response.json({ error: "스페이스를 찾지 못했어요" }, { status: 404 });
	}
	let queryTheme: string | null = null;
	let queryPrint = false;
	let queryEmbed = false;
	let queryPickNonce: string | null = null;
	try {
		const parsed = new URL(req.url);
		queryTheme = parsed.searchParams.get("theme");
		queryPrint = parsed.searchParams.get("print") === "1";
		queryEmbed = parsed.searchParams.get("embed") === "1";
		queryPickNonce = parsed.searchParams.get("pickNonce");
	} catch (err) {
		void err;
	}
	const theme = normalizeTheme(opts?.theme ?? queryTheme);
	const print = Boolean(opts?.print ?? queryPrint);
	const embed = Boolean(opts?.embed ?? queryEmbed);
	const pick = Boolean(opts?.pick);
	const pickNonce = pick ? ((opts?.pickNonce ?? queryPickNonce ?? "").trim().slice(0, 128) || undefined) : undefined;
	const readOnly = Boolean(opts?.readOnly);
	const ancestors = opts?.frameAncestors !== undefined ? opts.frameAncestors : safePeerAncestors();
	const csp = buildSpaceCsp({ frameAncestors: ancestors, print });
	const stateTag = embed && !print ? "" : `${space.state.rev}#${space.meta.updatedAt}`;
	const etagHash = createHash("sha1")
		.update(`${KIT_BRIDGE_VERSION}#${space.meta.id}#${space.meta.uiRev}#${stateTag}#${space.html.length}#${theme ?? ""}#${pick}#${pickNonce ?? ""}#${print}#${embed}#${readOnly}#${csp}`)
		.digest("hex")
		.slice(0, 16);
	const etag = `W/"${etagHash}"`;
	const baseHeaders: Record<string, string> = {
		"Content-Type": "text/html; charset=utf-8",
		"X-Content-Type-Options": "nosniff",
		"Content-Security-Policy": csp,
		"Cache-Control": "private, no-cache",
		ETag: etag,
	};
	if (notModified(req, etag)) {
		return new Response(null, { status: 304, headers: baseHeaders });
	}
	const page = injectSpaceBridge(space.html, space.meta.id, {
		pick,
		theme,
		print,
		embed,
		readOnly,
		pickNonce,
		initialState: space.state,
	});
	return new Response(req.method === "HEAD" ? null : page, {
		status: 200,
		headers: {
			...baseHeaders,
			"Content-Length": String(Buffer.byteLength(page, "utf8")),
		},
	});
}
