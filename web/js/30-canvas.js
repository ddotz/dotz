/* ---------- 캔버스: an HTML page the bot made, opened from its file chip in the chat ---------- */
// The page is read from GET /api/canvas?path=... (hub/files.ts canvasRoute, the sandboxed page 새 탭 opens) and shown as the frame's srcdoc:
// same origin, so Cmd+click picks its elements like an app's (15-picker.js, iframe.apps-frame). A sandbox without scripts would also stop
// the picker's own listeners, so the page's script is taken out instead (canvasDoc) and a script-src 'none' policy blocks what is left.
// A page with its own <script> (its body may be built by it) is loaded from /api/canvas in an opaque-origin frame instead (sandbox
// allow-scripts, never allow-same-origin, plus the route's CSP): its script runs, it cannot reach the hub, and the picker is the
// route's bridge script (?pick=1): it sends a pick over postMessage and draws the badges, since this side cannot read the page.
// It uses the 앱 screen's header and frame (30-apps.js, 20-apps.css):
// file mark, name, path, the pick hint, 새 탭, close. From 1100px it sits beside the conversation, so a pick's chip shows in the composer
// next to it; below that it is a full-screen sheet with a back button. Picks stay with the conversation when the canvas closes.
const CVS = { path: "", name: "", narrow: null, scripted: false, isDeck: false, html: "", bk: null };
const VIS = { kind: "", path: "", title: "", slide: 0, totalSlides: 0, section: "" };
function visualSideSet(meta) {
  Object.assign(VIS, { kind: "", path: "", title: "", slide: 0, totalSlides: 0, section: "" }, meta || {});
  if (typeof syncCtxPill === "function") syncCtxPill();
}
function visualSideClear() {
  Object.assign(VIS, { kind: "", path: "", title: "", slide: 0, totalSlides: 0, section: "" });
  if (typeof syncCtxPill === "function") syncCtxPill();
}
function visualSideMeta() { return VIS.path ? { ...VIS } : null; }
const canvasPane = el("section", { id: "canvas", class: "cvs-pane apps-pane", "aria-label": TX("apps.canvas"), hidden: true });
$("#v-chat").append(canvasPane);
const canvasUrl = p => `/api/canvas?path=${enc(p)}`;
const canvasIsHtml = name => /\.html?$/i.test(String(name || ""));
function isHtmlSlideDeck(html) {
  const s = String(html || "");
  if (/(?:class\s*=\s*["'][^"']*\b(?:slides|reveal|bespoke-parent|marpit)\b|data-slide\b|reveal\.js)/i.test(s)) return true;
  const secs = s.match(/<section\b[^>]*>/gi) || [];
  if (secs.length >= 3 && secs.some(t => /class\s*=\s*["'][^"']*\bslide\b/i.test(t))) return true;
  return secs.length >= 4 && /100vh|aspect-ratio\s*:\s*16\s*\/\s*9|scroll-snap-type/i.test(s);
}
function canvasBkSync() {
  if (typeof bkStep === "function") bkStep(CVS, !canvasPane.hidden, () => canvasClose());
}
const CANVAS_CSP = "default-src 'none'; script-src 'none'; img-src 'self' data: https:; media-src 'self' https:; style-src 'self' 'unsafe-inline' https:; font-src 'self' data: https:";
const CANVAS_URL_ATTR = /^(href|src|action|formaction|xlink:href|poster|background)$/;
// The page without anything that runs: script and plugin elements, on* handlers, javascript: / vbscript: / data:text/html links, a
// refresh. Links open a new tab, so the frame never leaves the page (and the picker never loses it).
function canvasDoc(html) {
  const doc = new DOMParser().parseFromString(String(html), "text/html");
  for (const n of doc.querySelectorAll("script, iframe, frame, frameset, object, embed, applet, base, meta[http-equiv], link[rel~='import' i], portal")) n.remove();
  for (const n of doc.querySelectorAll("*")) for (const a of [...n.attributes]) {
    const k = a.name.toLowerCase(), v = a.value.replace(/[\u0000-\u0020]/g, "").toLowerCase();
    if (k.startsWith("on") || k === "srcdoc" || (CANVAS_URL_ATTR.test(k) && /^(javascript|vbscript|data:text\/html)/.test(v))) n.removeAttribute(a.name);
  }
  const hasViewport = [...doc.querySelectorAll("meta[name]")].some(m => /^viewport$/i.test(m.getAttribute("name") || ""));
  const headNodes = [
    Object.assign(doc.createElement("meta"), { httpEquiv: "Content-Security-Policy", content: CANVAS_CSP }),
    Object.assign(doc.createElement("base"), { target: "_blank" }),
  ];
  if (!hasViewport) headNodes.push(Object.assign(doc.createElement("meta"), { name: "viewport", content: "width=device-width, initial-scale=1" }));
  doc.head.prepend(...headNodes);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

function canvasSaveSpace(btn) {
  if (!CVS.path) return;
  return busy(btn, async () => {
    const r = await api("/api/spaces/from-canvas", "POST", { path: CVS.path });
    toast(TX("apps.canvas.saved_space", { title: r.meta.title }));
    if (typeof spOpenBeside === "function") spOpenBeside(r.meta.id);
    else { canvasClose(); go("space", r.meta.id); }
  });
}

function canvasOpenDeckMode() {
  if (!CVS.path) return;
  const p = CVS.path, n = CVS.name, html = CVS.html;
  loadChunk("visual").then(() => {
    if (typeof deckViewerOpen === "function") deckViewerOpen(p, n, "", { kind: "html", html });
  }, e => toast((e && e.message) || TX("apps.canvas.cant_open"), true));
}

function canvasHeader() {
  const narrow = narrowChat();
  return el("header", { class: "apps-hd" },
    narrow ? el("button", { class: "ib", type: "button", "aria-label": TX("apps.canvas.close"), title: TX("common.close"), onclick: canvasClose }, icon("back")) : null,
    el("span", { class: "cv-av app-av", "aria-hidden": "true" }, icon(CVS.isDeck ? "slides" : "file")),
    el("div", { class: "apps-hb" }, el("h2", { class: "apps-n", text: CVS.name }), el("p", { class: "apps-p", title: CVS.path, text: TX("apps.canvas.file") }), pkHint()),
    CVS.isDeck ? el("button", { class: "btn tonal sm", type: "button", text: TX("apps.canvas.deck_mode"), onclick: canvasOpenDeckMode }) : null,
    el("button", { class: "ib", type: "button", "aria-label": TX("apps.canvas.save_space"), title: TX("apps.canvas.save_space"), onclick: ev => canvasSaveSpace(ev.currentTarget) }, icon("spaces")),
    el("a", { class: "ib", href: canvasUrl(CVS.path), target: "_blank", rel: "noopener", "aria-label": TX("apps.open_tab"), title: TX("apps.open_tab") }, icon("open")),
    narrow ? null : el("button", { class: "ib", type: "button", "aria-label": TX("apps.canvas.close"), title: TX("common.close"), onclick: canvasClose }, icon("close")));
}
// The header follows the width (back on a phone, close on a wide screen); the frame is kept, so the page and its markers stay.
function canvasHead() {
  if (!CVS.path) return;
  CVS.narrow = narrowChat();
  const old = $(".apps-hd", canvasPane), head = canvasHeader();
  if (old) old.replaceWith(head); else canvasPane.prepend(head);
}
function canvasMount(owner = "") {
  if (owner && typeof flowDirectorReset === "function") flowDirectorReset();
  if (typeof reportViewerReset === "function") reportViewerReset();
  if (typeof deckViewerReset === "function") deckViewerReset();
  if (owner !== "space") {
    if (typeof spSideSet === "function") spSideSet("", "", "");
    if (typeof spSideReset === "function") spSideReset();
  }
  visualSideClear();
  CVS.path = ""; CVS.name = ""; CVS.scripted = false; CVS.isDeck = false; CVS.html = "";
  canvasPane.classList.remove("dk-full");
  canvasPane.hidden = false;
  $("#v-chat").classList.add("canvas-open");
  canvasBkSync();
  convSchedule();
  clear(canvasPane);
  if (typeof syncCtxPill === "function") syncCtxPill();
  return canvasPane;
}
function canvasOpen(path, name) {
  if (typeof current === "string" && current !== "chat") go("chat");
  const same = CVS.path === path && !canvasPane.hidden;
  CVS.path = path; CVS.name = name || path.split("/").pop() || path; CVS.scripted = false; CVS.isDeck = false; CVS.html = "";
  canvasPane.classList.remove("dk-full");
  canvasPane.hidden = false;
  $("#v-chat").classList.add("canvas-open");
  canvasBkSync();
  convSchedule();
  if (same) return;
  if (typeof flowDirectorReset === "function") flowDirectorReset();
  if (typeof reportViewerReset === "function") reportViewerReset();
  if (typeof deckViewerReset === "function") deckViewerReset();
  if (typeof spSideSet === "function") spSideSet("", "");
  if (typeof spSideReset === "function") spSideReset();
  visualSideClear();
  clear(canvasPane);
  canvasHead();
  const frame = el("iframe", { class: "apps-frame cvs-frame", title: CVS.name, referrerpolicy: "same-origin" });
  canvasPane.append(frame);
  fetch(canvasUrl(path)).then(async r => {
    if (!r.ok) throw new Error(fileNote(r, TX("apps.canvas.cant_open")));
    const html = await r.text();
    if (CVS.path !== path || !frame.isConnected) return;
    CVS.html = html;
    CVS.isDeck = isHtmlSlideDeck(html);
    if (/<script\b/i.test(html)) {
      CVS.scripted = true;
      canvasHead();
      frame.setAttribute("sandbox", "allow-scripts");
      frame.src = canvasUrl(path) + "&pick=1";
    } else {
      if (CVS.isDeck) canvasHead();
      frame.srcdoc = canvasDoc(html);
    }
  }).catch(e => { if (CVS.path === path && frame.isConnected) frame.replaceWith(el("div", { class: "apps-card" }, el("p", { class: "apps-note", text: e instanceof TypeError ? TX("apps.canvas.offline") : e.message }))); });
}
function canvasClose() {
  if (typeof flowDirectorReset === "function") flowDirectorReset();
  if (typeof reportViewerReset === "function") reportViewerReset();
  if (typeof deckViewerReset === "function") deckViewerReset();
  if (typeof spSideSet === "function") spSideSet("", "");
  if (typeof spSideReset === "function") spSideReset();
  visualSideClear();
  CVS.path = ""; CVS.name = ""; CVS.isDeck = false; CVS.html = "";
  canvasPane.classList.remove("dk-full");
  canvasPane.hidden = true;
  $("#v-chat").classList.remove("canvas-open");
  canvasBkSync();
  convSchedule();
  clear(canvasPane);
}
// A scripted page's bridge (hub/files.ts PICK_BRIDGE) sends its picks here; the page stays opaque, so only a pick's fields arrive.
// node/doc/frame are null and remote marks it: 15-picker.js leaves the overlay to the page's own badges.
function canvasPick(d) {
  if (!d || typeof d.id !== "string" || !d.id) return;
  if (PICK.length >= 10) { toast(TX("apps.canvas.pick_max"), true); return; }
  if (PICK.some(p => p.remote && p.id === d.id)) return;
  const frame = $(".cvs-frame", canvasPane);
  pkAdd({ id: d.id, n: PICK.length + 1, tag: String(d.tag || "div").toLowerCase(), sel: String(d.sel || ""), text: String(d.text || "").slice(0, 200), html: String(d.html || "").slice(0, 600),
    view: `canvas:${(frame && frame.title) || "html"}`, title: String(d.title || ""), node: null, doc: null, frame: null, remote: true });
}
// The page draws the numbered badges, so every change sends it the remote ids in order (15-picker.js renderPicks calls this).
function pkRemoteSync() {
  if (typeof flowDirectorSyncPicks === "function") flowDirectorSyncPicks();
  if (typeof spSyncPicks === "function") spSyncPicks();
  if (typeof spSideSyncPicks === "function") spSideSyncPicks();
  const f = $(".cvs-frame", canvasPane);
  if (!CVS.scripted || !f || !f.contentWindow) return;
  f.contentWindow.postMessage({ source: "dotz-pick", kind: "sync", ids: PICK.filter(p => p.remote).map(p => p.id) }, "*");
}
function canvasDecodeDataUrl(dataUrl) {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error(TX("apps.canvas.cant_open"));
  const head = dataUrl.slice(0, comma);
  const mimeMatch = /^data:([^;,]+)/i.exec(head);
  const mime = mimeMatch ? mimeMatch[1] : "application/octet-stream";
  const bin = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { buf: bytes.buffer, mime };
}
function canvasResolveImageUrl(d) {
  const opts = d && d.opts && typeof d.opts === "object" ? d.opts : null;
  const fitRaw = Number(opts && opts.fit !== undefined ? opts.fit : d && d.fit);
  const fit = Number.isFinite(fitRaw) && fitRaw > 0 ? Math.min(2048, Math.max(64, Math.round(fitRaw))) : 1280;
  const raw = typeof d.ref === "string" && d.ref.trim()
    ? d.ref.trim()
    : typeof d.path === "string" && d.path.trim()
      ? d.path.trim()
      : typeof d.url === "string" && d.url.trim()
        ? d.url.trim()
        : typeof d.src === "string" && d.src.trim()
          ? d.src.trim()
          : "";
  if (!raw) return "";
  if (raw.startsWith("/api/file?")) return /([?&])fit=/.test(raw) ? raw : `${raw}&fit=${fit}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return "";
  return `/api/file?path=${enc(raw)}&fit=${fit}`;
}
async function canvasHandlePickLoadImage(frame, d, resolveUrl) {
  const reqId = d && typeof d.reqId === "string" ? d.reqId : "";
  if (!reqId || !frame || !frame.isConnected || !frame.contentWindow) return;
  const url = resolveUrl(d || {});
  if (!url || typeof mbDataUrl !== "function") {
    frame.contentWindow.postMessage({ source: "dotz-pick", kind: "load-image-res", reqId, ok: false, error: TX("apps.canvas.cant_open") }, "*");
    return;
  }
  try {
    const dataUrl = await mbDataUrl(url);
    const { buf, mime } = canvasDecodeDataUrl(dataUrl);
    if (frame.isConnected && frame.contentWindow) {
      frame.contentWindow.postMessage({ source: "dotz-pick", kind: "load-image-res", reqId, ok: true, data: buf, mime }, "*", [buf]);
    }
  } catch (e) {
    if (frame.isConnected && frame.contentWindow) {
      frame.contentWindow.postMessage({ source: "dotz-pick", kind: "load-image-res", reqId, ok: false, error: (e && e.message) || TX("apps.canvas.cant_open") }, "*");
    }
  }
}
addEventListener("message", ev => {
  const f = $(".cvs-frame", canvasPane);
  if (!f || ev.source !== f.contentWindow) return;
  const d = ev.data || {};
  if (d.source === "dotz-pick" && d.kind === "pick") canvasPick(d.pick);
  else if (d.source === "dotz-pick" && d.kind === "load-image") canvasHandlePickLoadImage(f, d, canvasResolveImageUrl);
});
canvasPane.addEventListener("load", () => { if (typeof syncCtxPill === "function") syncCtxPill(); }, true);
addEventListener("resize", () => { if (CVS.path && CVS.narrow !== narrowChat()) canvasHead(); });
addEventListener("keydown", ev => {
  if (ev.key !== "Escape" || canvasPane.hidden) return;
  if (document.querySelector("dialog[open]:not([data-leaving])") || openMenu) return;
  if (typingIn()) return;
  ev.preventDefault();
  canvasClose();
});
