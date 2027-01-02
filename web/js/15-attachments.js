/* ---------- attachments: + button, drag-drop, paste -> POST /api/upload; sent as `files` with the message ---------- */
// The composer's files of the conversation open now; another conversation's wait in its ts(t).att (13-data.js setTarget swaps them).
let ATT = [];   // [{id, name, type, size, url (local preview), file (server record once uploaded)}]
const putAtt = v => { ATT = v; };
const IMG_RE = /\.(png|jpe?g|gif|webp|avif|heic|svg)$/i;
const VID_RE = /\.(mp4|webm|mov|m4v)$/i;
const PPTX_RE = /\.pptx$/i;
const PDF_RE = /\.pdf$/i;
const MD_RE = /\.(md|markdown)$/i;
// pc: the file is an upload of that other computer (a file sent to its conversation), read there through the peer proxy (hub/routes.ts /api/peer/file).
const fileUrl = (p, dl, pc) => pc ? pqProxy(pc, `/api/peer/file?path=${enc(p)}${dl ? "&download=1" : ""}`) : `/api/file?path=${enc(p)}${dl ? "&download=1" : ""}`;
// The small picture of a file in the timeline; the lightbox alone loads the original. A peer's file comes through the proxy as it is.
const thumbUrl = (p, pc) => pc ? fileUrl(p, false, pc) : `${fileUrl(p)}&thumb=1`;
const fsize = n => n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : n >= 1024 ? `${Math.round(n / 1024)}KB` : `${n}B`;
const extOf = n => (String(n).match(/\.([A-Za-z0-9]{1,6})$/) || [0, ""])[1].toUpperCase();
$("#c-attach").append(icon("add"));
// A touch device first asks 사진 (the photo library / gallery) or 파일; desktop opens the file picker directly.
// A tap on 첨부 while its menu is open closes it (showMenu toggles on the same anchor).
$("#c-attach").onclick = () => {
  if (!matchMedia("(pointer: coarse)").matches) { $("#c-file").click(); return; }
  showMenu($("#c-attach"), [{ value: "photo", label: TX("chat.att.photo") }, { value: "file", label: TX("chat.att.file") }], { sheet: matchMedia("(max-width: 639px)").matches, onPick: v => $(v === "photo" ? "#c-photo" : "#c-file").click() });
};
for (const id of ["#c-file", "#c-photo"]) $(id).onchange = ev => { addFiles([...ev.target.files]); ev.target.value = ""; };
async function addFiles(list) {
  if (!list.length) return;
  for (const f of list) {
    if (!f.size) toast(`${f.name || TX("chat.att.file")}: ${TX("custom.empty")}`, true);
    else if (upTooBig(f.size)) toast(`${f.name}: ${upTooBig(f.size)}`, true);
  }
  list = list.filter(f => f.size > 0 && !upTooBig(f.size));
  if (!list.length) return;
  const needsName = list.some(f => !/\.[A-Za-z0-9]{1,6}$/.test(f.name || ""));
  const named = needsName && typeof upNamed === "function" ? await Promise.all(list.map(upNamed)) : list;
  const room = Math.max(0, 10 - ATT.length);
  const picked = named.length > room ? (toast(TX("chat.att.max"), true), named.slice(0, room)) : named;
  if (!picked.length) return;
  const items = picked.map(f => ({ id: Math.random().toString(36).slice(2), name: f.name || TX("chat.att.pasted"), type: f.type, size: f.size, url: /^image\//.test(f.type) ? URL.createObjectURL(f) : "", raw: f }));
  for (const a of items) { a.no = atkLabel(a, items); if (a.url) atkThumb(a); }
  ATT = ATT.concat(items); renderAtt(); ta.focus();
  atkInsert(items.map(a => `[${a.no}]`).join(" "));
  for (const a of items) upStart(target, a);
}
// Taken off the tray: the token leaves the text too, as an edit the browser can undo, so the file waits among the gone ones (atkSync); one
// not on the hub yet is really over, its upload stopped.
function dropAtt(id) {
  const a = ATT.find(x => x.id === id) || atkGone().find(x => x.id === id);
  if (!a) return;
  const forever = !a.file;
  upCancel(target, id);
  ATT = ATT.filter(x => x !== a);
  if (forever) { ts(target).gone = atkGone().filter(x => x !== a); atkRevoke(a); } else if (!atkGone().includes(a)) atkGone().push(a);
  const tok = `[${a.no}]`;
  for (let at = ta.value.indexOf(tok); at >= 0; at = ta.value.indexOf(tok)) atkEdit(at, at + tok.length, "");
  renderAtt();
}
/* ---------- inline tokens: the composer text holds `[이미지1]` (or `[파일1]`) where the file was put ----------
   A real textarea keeps the text (Korean IME, phone keyboards, undo, autocorrect stay the browser's); an overlay above it paints an opaque chip
   exactly over each token's raw text, the same width because it repeats that text. OmO's editor keeps `[Image #1]` in its text the same way. */
const ATK_RE = /\[((?:이미지|파일)\d{1,3})\]/g;
const ATK = { v: "", at: 0, comp: false, busy: false };   // v: the text at the last sync; at: the last caret; comp: an IME composition is open; busy: atkSync's own edit
const atkLay = el("div", { class: "ta-tok", "aria-hidden": "true", hidden: true });
ta.after(atkLay);
const atkGone = () => ts(target).gone || (ts(target).gone = []);   // files whose token left the text: undo or a paste brings them back
const atkRevoke = a => { if (/^blob:/.test(a.url)) URL.revokeObjectURL(a.url); };
function atkForget() { for (const a of atkGone()) { upCancel(target, a.id); atkRevoke(a); } ts(target).gone = []; }
// The next free number of the kind. A number never moves while its file waits, so the words already written about 이미지2 stay true.
function atkLabel(a, fresh) {
  const kind = a.url ? "이미지" : "파일", used = [...ATT, ...atkGone(), ...fresh].filter(x => x.no && x.no.startsWith(kind)).map(x => Number(x.no.slice(kind.length)));
  return `${kind}${Math.max(0, ...used) + 1}`;
}
// A small decoded copy for the tray and the chip, so ten phone photos do not stay decoded at full size; the original stays as a File for the lightbox.
async function atkThumb(a) {
  try {
    const bmp = await createImageBitmap(a.raw, { resizeWidth: 112, resizeQuality: "medium" }), c = el("canvas", { width: bmp.width, height: bmp.height });
    c.getContext("2d").drawImage(bmp, 0, 0); bmp.close();
    const b = await new Promise(ok => c.toBlob(ok, "image/webp", .8));
    if (!b || !ATT.concat(atkGone()).includes(a)) return;
    atkRevoke(a); a.url = URL.createObjectURL(b); renderAtt();
  } catch {}   // a type this browser cannot decode here (HEIC on desktop) keeps its full preview
}
// One edit the browser's undo can take back; without focus (a tap on × with the keyboard down) it is a plain text change.
function atkEdit(a, b, txt) {
  if (document.activeElement === ta) {
    ta.setSelectionRange(a, b);
    if (document.execCommand(txt ? "insertText" : "delete", false, txt)) return;
  }
  ta.setRangeText(txt, a, b, "end");
  ta.dispatchEvent(new Event("input"));
}
function atkInsert(s) {
  const a = ta.selectionStart, b = ta.selectionEnd, v = ta.value;
  atkEdit(a, b, `${a && !/\s/.test(v[a - 1]) ? " " : ""}${s}${/\s/.test(v[b] ?? "") ? "" : " "}`);
}
// The live tokens of a text, as [start, end, label].
const atkSpans = v => { const live = new Set(ATT.map(a => a.no)); return [...v.matchAll(ATK_RE)].filter(m => live.has(m[1])).map(m => [m.index, m.index + m[0].length, m[1]]); };
// A keyboard that deleted past the guard below (Android during composition) leaves half a token: the half goes too.
function atkRepair() {
  const prev = ATK.v, v = ta.value;
  if (prev === v) return;
  let p = 0, s = 0;
  while (p < prev.length && p < v.length && prev[p] === v[p]) p++;
  while (s < prev.length - p && s < v.length - p && prev[prev.length - 1 - s] === v[v.length - 1 - s]) s++;
  const end = prev.length - s, cut = [];
  for (const [a, b] of atkSpans(prev)) {
    if (end <= a || p >= b || (a >= p && b <= end)) continue;
    if (b > end) cut.push([v.length - s, v.length - s + b - end]);
    if (a < p) cut.push([a, p]);
  }
  ATK.busy = true;
  for (const [a, b] of cut.sort((x, y) => y[0] - x[0])) atkEdit(a, b, "");
  ATK.busy = false;
}
// After each change of the text: a token gone means its file is gone, a token back (undo, a paste of a cut token) brings the file back.
function atkSync(ev) {
  if (ATK.busy || ATK.comp || (ev && ev.isComposing)) return;
  const gone = atkGone();
  if (!ATT.length && !gone.length) return;
  if (!/^history/.test((ev && ev.inputType) || "")) atkRepair();
  const has = new Set([...ta.value.matchAll(ATK_RE)].map(m => m[1])), back = gone.filter(a => has.has(a.no)), out = ATT.filter(a => !has.has(a.no));
  if (!back.length && !out.length) return;
  ts(target).gone = gone.filter(a => !back.includes(a)).concat(out);
  ATT = ATT.filter(a => has.has(a.no)).concat(back);
  renderAtt();
}
// Backspace or Delete next to a token takes the whole token, as one undo step. beforeinput, not keydown: a phone keyboard names no key.
ta.addEventListener("beforeinput", ev => {
  if (ev.isComposing || !ATT.length || !/^delete.*(Backward|Forward)$/.test(ev.inputType) || ta.selectionStart !== ta.selectionEnd) return;
  const i = ta.selectionStart - (ev.inputType.endsWith("Backward") ? 1 : 0), tok = atkSpans(ta.value).find(([a, b]) => i >= a && i < b);
  if (!tok) return;
  ev.preventDefault();
  atkEdit(tok[0], tok[1], "");
});
ta.addEventListener("compositionstart", () => { ATK.comp = true; });
ta.addEventListener("compositionend", () => { ATK.comp = false; atkSync(); atkPaint(); });
// The caret never rests inside a token: it steps over it, the way it came.
document.addEventListener("selectionchange", () => {
  if (!ATT.length || ATK.comp || document.activeElement !== ta) return;
  const p = ta.selectionStart;
  if (p === ta.selectionEnd) {
    const tok = atkSpans(ta.value).find(([a, b]) => p > a && p < b);
    if (tok) { const to = ATK.at <= tok[0] ? tok[1] : tok[0]; ta.setSelectionRange(to, to); ATK.at = to; return; }
  }
  ATK.at = p;
});
function atkInner(no, url, attrs = {}, tag = "span") {
  return el(tag, { class: "atk-in", ...attrs }, url ? el("img", { src: url, alt: "", loading: "lazy" }) : icon("file"), el("span", { text: no }));
}
// Runs on every keystroke through autosize: nothing at all without a waiting file, and the chips are kept nodes so their pictures do not reload.
function atkPaint() {
  const v = ta.value;
  if (!ATK.comp) ATK.v = v;
  const tok = ATT.length && v.includes("[") ? atkSpans(v) : [];
  if (!tok.length) { if (!atkLay.hidden) { atkLay.hidden = true; clear(atkLay); } return; }
  const cs = typeof taMetrics === "function" ? taMetrics() : getComputedStyle(ta), parts = [];
  for (const k of ["fontFamily", "fontSize", "fontWeight", "letterSpacing", "lineHeight", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "textIndent", "wordBreak"]) atkLay.style[k] = cs[k];
  atkLay.style.width = `${ta.clientWidth}px`; atkLay.style.height = ta.style.height || `${typeof taFloor === "function" ? taFloor() : ta.clientHeight}px`;
  const seen = new Set();
  let at = 0;
  for (const [a, b, no] of tok) {
    const f = ATT.find(x => x.no === no);
    let chip = !seen.has(no) && f.chip;
    if (!chip || chip.dataset.url !== f.url) {
      chip = el("span", { class: "atk", "data-url": f.url }, `[${no}]`, atkInner(no, f.url, { title: f.name, onclick: () => atkOpen(f) }));
      if (!seen.has(no)) f.chip = chip;
    }
    seen.add(no);
    parts.push(v.slice(at, a), chip);
    at = b;
  }
  parts.push(v.slice(at), "\n");
  atkLay.hidden = false;
  clear(atkLay).append(...parts);
  atkLay.scrollTop = ta.scrollTop;
}
// A waiting file opens in the lightbox: once uploaded by its path, before that from the File itself, which the viewer maps only while it shows it.
function atkOpen(a) {
  const imgs = ATT.filter(x => x.url);
  if (imgs.includes(a)) lightboxAt(imgs.map(x => x.file ? { path: x.file.path, name: x.name } : { raw: x.raw, name: x.name }), imgs.indexOf(a));
  else if (a.file) openPath(a.file.path);
}
// Files stay in a draft across a reload: the uploads are on the hub, so their records are enough.
const ATT_KEY = t => `dotz-draft-att:${t}`;
function atkStore(t, list) {
  try {
    const keep = list.filter(a => a.file).map(({ id, name, type, size, no, file }) => ({ id, name, type, size, no, file }));
    if (keep.length) localStorage.setItem(ATT_KEY(t), JSON.stringify(keep)); else localStorage.removeItem(ATT_KEY(t));
  } catch {}
}
function atkLoad(t) {
  try { return (JSON.parse(localStorage.getItem(ATT_KEY(t)) || "[]")).map(a => ({ ...a, url: a.no.startsWith("이미지") ? thumbUrl(a.file.path) : "" })); } catch { return []; }
}
// The text of a sent bubble with its tokens as the same chips. Only tokens of this message's own files: `[이미지3]` typed by hand stays text.
function atkParts(text, files, e) {
  const labelled = (Array.isArray(files) ? files : []).filter(f => f.label);
  if (!labelled.length) return [text];
  const pc = pqPc(eventTarget(e) || ""), imgs = labelled.filter(f => IMG_RE.test(f.name || f.path)).map(f => ({ ...f, pc })), parts = [];
  let at = 0;
  for (const m of text.matchAll(ATK_RE)) {
    const f = labelled.find(x => x.label === m[1]);
    if (!f) continue;
    const img = IMG_RE.test(f.name || f.path);
    parts.push(text.slice(at, m.index), atkInner(m[1], img ? thumbUrl(f.path, pc) : "", { type: "button", title: f.name, "aria-label": TX("chat.att.enlarge_named", { no: m[1], name: f.name }), onclick: () => (img ? lightbox(f.path, f.name, pc, imgs) : openPath(f.path, pc)) }, "button"));
    at = m.index + m[0].length;
  }
  parts.push(text.slice(at));
  return parts;
}
// A message of files alone has nothing to say in a bubble: the thumbnails above it already show them.
const atkOnly = (text, files) => Array.isArray(files) && files.some(f => f.label) && !text.replace(ATK_RE, "").trim();
// extra.row: an answer's file row. A link or a button cannot start a text selection, so the row is a plain element that opens the file itself,
// unless the click ends a selection inside it.
function fileChipRow(name, meta, extra) {
  const open = extra.onclick || (() => window.open(extra.href, "_blank", "noopener"));
  const row = el("div", { class: "fatt", role: extra.href ? "link" : "button", tabindex: "0", title: TX("chat.att.open", { name }),
    onclick: () => { const sel = getSelection(); if (sel.isCollapsed || !sel.containsNode(row, true)) open(); },
    onkeydown: ev => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); open(); } } }, ...fileChipKids(name, meta));
  return row;
}
const fileChipKids = (name, meta, ic = "file") => [el("span", { class: "fi-ic" }, icon(ic)), el("span", { class: "fi-t" }, el("span", { class: "fi-n", text: name }), el("span", { class: "fi-m", text: meta }))];
function fileChip(name, meta, extra = {}) {
  if (extra.row) return fileChipRow(name, meta, extra);
  return el(extra.href ? "a" : extra.onclick ? "button" : "div", { class: `fatt${extra.cls ? ` ${extra.cls}` : ""}`, ...(extra.href ? { href: extra.href, target: "_blank", rel: "noopener", title: TX("chat.att.open", { name }) } : extra.onclick ? { type: "button", onclick: extra.onclick, title: TX("chat.att.open", { name }) } : { title: name }) },
    ...fileChipKids(name, meta, extra.icon), extra.x || null);
}
function renderAtt() {
  const box = $("#atray");
  $("#send").classList.toggle("has-att", ATT.length > 0);
  box.hidden = !ATT.length;
  // Each file carries the name its token has in the text, so the tray and the words read the same.
  clear(box).append(...ATT.map(a => {
    const job = upJob(target, a.id);
    const x = el("button", { class: "ax", type: "button", "aria-label": TX(job ? "chat.att.cancel_upload" : "chat.att.remove", { name: a.name }), onpointerdown: ev => ev.preventDefault(), onclick: () => dropAtt(a.id) }, icon("close"));
    const th = job && job.ring ? upChip(a, job, x) : a.url
      ? el("div", { class: "fatt img", title: a.name }, el("button", { class: "fatt-v", type: "button", "aria-label": TX("chat.att.enlarge_no", { no: a.no }), onclick: () => atkOpen(a) }, el("img", { src: a.url, alt: a.name })), x)
      : fileChip(a.name, [extOf(a.name), fsize(a.size)].filter(Boolean).join(" · "), { x });
    return el("div", { class: "fatt-n" }, th, imgNo(a.no));
  }));
  atkStore(target, ATT);
  atkPaint();
  if (typeof renderPicks === "function") renderPicks();   // the tray holds the picked elements next to the files (15-picker.js)
}
ta.addEventListener("paste", ev => {
  const files = [...(ev.clipboardData && ev.clipboardData.files || [])];
  if (!files.length) return;
  ev.preventDefault();
  addFiles(files);
});
{
  const zone = $("#v-chat"), comp = $("#composer");
  let depth = 0;
  const hasFiles = ev => [...(ev.dataTransfer && ev.dataTransfer.types || [])].includes("Files");
  zone.addEventListener("dragenter", ev => { if (!hasFiles(ev)) return; ev.preventDefault(); depth++; comp.classList.add("dropping"); });
  zone.addEventListener("dragover", ev => { if (hasFiles(ev)) { ev.preventDefault(); ev.dataTransfer.dropEffect = "copy"; } });
  zone.addEventListener("dragleave", ev => { if (hasFiles(ev) && --depth <= 0) { depth = 0; comp.classList.remove("dropping"); } });
  zone.addEventListener("drop", ev => { if (!hasFiles(ev)) return; ev.preventDefault(); depth = 0; comp.classList.remove("dropping"); if (!ta.disabled) addFiles([...ev.dataTransfer.files]); });
}
// Files in a message: image thumbnails open the lightbox, an HTML file of this computer opens in the 캔버스 (30-canvas.js), other files open the read-only preview in a new tab; each has a
// one-click download (Content-Disposition: attachment, so iOS Safari saves it too). `check` files (an agent's [file] line)
// are asked with HEAD first: the size fills in, and one /api/file refuses (outside the roots, secret, missing) turns into a
// disabled chip.
const fileNote = (r, fallback) => { try { return decodeURIComponent(r.headers.get("x-file-note") || "") || fallback; } catch { return fallback; } };
const refusedNote = r => fileNote(r, r.status === 404 ? TX("chat.att.deleted") : TX("chat.att.cant_open"));
const fileMeta = (name, size) => [extOf(name), size ? fsize(size) : ""].filter(Boolean).join(" · ");
const VIEW_RE = /\.(md|markdown|txt|log|json|ya?ml|csv|tsv)$/i;   // opens in the reader below, the rest in a tab (pdf) or as a download
const offChip = (f, why) => fileChip(f.name, why, { cls: "off" });
const imgNo = n => el("span", { class: "tag img-no", text: typeof n === "number" ? TX("chat.att.image_n", { n }) : n });
// sibs: the images of the same message, the lightbox pages through them.
// What a press on a file's chip opens, one rule for every chip of a made or attached file: the reader for a text file, the canvas for this computer's HTML page, else the file in a tab.
function openFlowDirector(path, name, pc) {
  const run = () => {
    if (typeof flowEditOpen === "function") flowEditOpen(path, name, pc);
    else if (typeof flowDirectorOpen === "function") flowDirectorOpen(path, name, pc);
  };
  if (typeof flowEditOpen === "function" || typeof flowDirectorOpen === "function") { run(); return; }
  loadChunk("flow-director").then(run, e => toast((e && e.message) || TX("chat.att.cant_open_short"), true));
}
function openReportViewer(path, name, pc, opts = {}) {
  const fallback = () => {
    if (opts && opts.kind === "md" && typeof opts.text === "string") viewerShow(path, name, pc, opts.text);
    else window.open(fileUrl(path, false, pc), "_blank", "noopener");
  };
  if (typeof reportViewerOpen === "function") { reportViewerOpen(path, name, pc, opts); return; }
  loadChunk("visual").then(() => (typeof reportViewerOpen === "function" ? reportViewerOpen(path, name, pc, opts) : fallback()), fallback);
}
function openDeckViewer(path, name, pc, opts = {}) {
  const fallback = () => window.open(fileUrl(path, false, pc), "_blank", "noopener");
  if (typeof deckViewerOpen === "function") { deckViewerOpen(path, name, pc, opts); return; }
  loadChunk("visual").then(() => (typeof deckViewerOpen === "function" ? deckViewerOpen(path, name, pc, opts) : fallback()), fallback);
}
function fileSaveSpace(f, btn) {
  return busy(btn, async () => {
    const r = await api("/api/spaces/from-canvas", "POST", { path: f.path });
    toast(TX("apps.canvas.saved_space", { title: r.meta.title }));
    if (typeof spOpenBeside === "function") spOpenBeside(r.meta.id);
    else go("space", r.meta.id);
  });
}
function deckCardNode(f, name, dlLink) {
  const badge = el("span", { class: "fdeck-badge", text: "PPTX" });
  const cover = el("div", { class: "fdeck-cover" }, icon("slides", "fdeck-ph"));
  cover.append(badge);
  if (!f.pc) {
    const fallbackThumb = `/api/deck/thumb?path=${enc(f.path)}&slide=1`;
    const attachThumb = src => {
      if (!src) return;
      const img = el("img", { src, alt: name, loading: "lazy", decoding: "async" });
      img.addEventListener("load", () => cover.classList.add("has-img"), { once: true });
      img.addEventListener("error", () => img.remove(), { once: true });
      cover.insertBefore(img, badge);
    };
    api(`/api/deck/preview?path=${enc(f.path)}&outline=1`).then(r => {
      const n = r && (Number(r.slideCount) || (Array.isArray(r.slides) ? r.slides.length : 0));
      if (n > 0) badge.textContent = TX("visual.dk.slides_n", { n });
      const thumb = r && Array.isArray(r.slides) && r.slides[0] && r.slides[0].thumbUrl;
      attachThumb(thumb || fallbackThumb);
    }, () => {
      attachThumb(fallbackThumb);
    });
  }
  const openBtn = el("button", { class: "fdeck", type: "button", title: TX("chat.att.open", { name }), onclick: () => openDeckViewer(f.path, name, f.pc) },
    cover,
    el("div", { class: "fdeck-ft" },
      el("span", { class: "fi-n", text: name }),
      el("span", { class: "fi-m", text: fileMeta(name, f.size) })));
  return el("div", { class: "fbox has-deck" }, openBtn, dlLink);
}
const fileOpen = (f, name = f.name, inChat = true) => VID_RE.test(name) ? { onclick: () => lightbox(f.path, name, f.pc) }
  : PPTX_RE.test(name) ? { onclick: () => openDeckViewer(f.path, name, f.pc) }
  : inChat && !f.pc && PDF_RE.test(name) ? { onclick: () => openReportViewer(f.path, name, f.pc, { kind: "pdf" }) }
  : VIEW_RE.test(name) ? { onclick: () => viewer(f.path, name, f.pc) }
  : !f.pc && canvasIsHtml(name) ? { onclick: () => canvasOpen(f.path, name) }
  : { href: fileUrl(f.path, false, f.pc) };
const FILE_HEAD_MAX = 200, FILE_HEAD_FAIL_MS = 15000;
const FILE_HEAD_CACHE = new Map(), FILE_HEAD_INFLIGHT = new Map();
function fileHeadGet(url) {
  const hit = FILE_HEAD_CACHE.get(url);
  if (!hit) return null;
  if (!hit.ok && Date.now() - hit.at > FILE_HEAD_FAIL_MS) {
    FILE_HEAD_CACHE.delete(url);
    return null;
  }
  FILE_HEAD_CACHE.delete(url);
  FILE_HEAD_CACHE.set(url, hit);
  return hit;
}
function fileHeadPut(url, r) {
  const info = {
    ok: r.ok,
    len: r.ok ? Number(r.headers.get("content-length") || 0) : 0,
    note: r.ok ? "" : refusedNote(r),
    at: Date.now(),
  };
  FILE_HEAD_CACHE.delete(url);
  FILE_HEAD_CACHE.set(url, info);
  if (FILE_HEAD_CACHE.size > FILE_HEAD_MAX) FILE_HEAD_CACHE.delete(FILE_HEAD_CACHE.keys().next().value);
  return info;
}
function fileHead(url) {
  const hit = fileHeadGet(url);
  if (hit) return Promise.resolve(hit);
  const inflight = FILE_HEAD_INFLIGHT.get(url);
  if (inflight) return inflight;
  const p = fetch(url, { method: "HEAD" }).then(r => fileHeadPut(url, r)).finally(() => {
    if (FILE_HEAD_INFLIGHT.get(url) === p) FILE_HEAD_INFLIGHT.delete(url);
  });
  FILE_HEAD_INFLIGHT.set(url, p);
  return p;
}
let vThumbObs = null;
function vThumbWatch(vEl) {
  if (typeof IntersectionObserver !== "function") return;
  if (!vThumbObs) {
    vThumbObs = new IntersectionObserver(entries => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        const v = en.target;
        vThumbObs.unobserve(v);
        if (v.preload === "none") {
          v.preload = "metadata";
          if (v.readyState === 0 && v.paused && typeof v.load === "function") v.load();
        }
      }
    }, { rootMargin: "120px 0px" });
  }
  vThumbObs.observe(vEl);
}
function fileItem(f, n = 0, sibs = null, opts = null) {
  const name = f.name || f.path;
  const img = IMG_RE.test(name), vid = !img && VID_RE.test(name), deck = !img && !vid && PPTX_RE.test(name);
  const resolveSibs = () => (typeof sibs === "function" ? sibs() : sibs);
  const editBtn = (img || vid)
    ? el("button", { class: "fedit", type: "button", "aria-label": TX("chat.att.edit_media"), title: TX("chat.att.edit_media"), text: TX("chat.att.edit"), onclick: ev => { ev.stopPropagation(); openFlowDirector(f.path, f.name, f.pc); } })
    : null;
  const dlLink = el("a", { class: "fdl", href: fileUrl(f.path, true, f.pc), download: f.name, title: TX("chat.att.download_name", { name: f.name }), "aria-label": TX("chat.att.download_name", { name: f.name }) }, icon("download"));
  let fbox;
  let main;
  if (img) {
    main = el("button", { class: "thumb", type: "button", "aria-label": TX("chat.att.enlarge", { name: f.name }), onclick: () => lightbox(f.path, f.name, f.pc, resolveSibs()) }, el("img", { src: thumbUrl(f.path, f.pc), alt: f.name, loading: "lazy", decoding: "async" }));
    fbox = el("div", { class: "fbox" }, main, dlLink, editBtn);
  } else if (vid) {
    const vEl = el("video", { class: "vthumb", controls: true, playsinline: true, "webkit-playsinline": "", preload: "none", muted: true, src: fileUrl(f.path, false, f.pc) });
    vThumbWatch(vEl);
    main = el("div", { class: "vwrap" }, vEl);
    const expBtn = el("button", { class: "vexp", type: "button", "aria-label": TX("chat.att.expand_video"), title: TX("chat.att.expand_video"), onclick: ev => { ev.stopPropagation(); lightbox(f.path, f.name, f.pc, resolveSibs()); } }, icon("open"));
    fbox = el("div", { class: "fbox has-vid" }, main, el("div", { class: "vacts" }, editBtn, expBtn, dlLink));
  } else if (deck) {
    fbox = deckCardNode(f, name, dlLink);
    main = fbox.firstElementChild;
  } else {
    main = fileChip(f.name, fileMeta(f.name, f.size), { row: f.row, ...fileOpen(f) });
    const spBtn = !f.pc && canvasIsHtml(name)
      ? el("button", { class: "fspace", type: "button", title: TX("apps.canvas.save_space"), "aria-label": TX("apps.canvas.save_space"), onclick: ev => { ev.stopPropagation(); fileSaveSpace(f, ev.currentTarget); } }, icon("spaces"))
      : null;
    fbox = el("div", { class: `fbox${spBtn ? " has-sp" : ""}` }, main, spBtn, dlLink);
  }
  const item = el("div", { class: "fitem" }, fbox, n ? imgNo(n) : null, img && f.label ? null : pathCopy(f.path));
  let dropped = false;
  const notifyDrop = () => {
    if (dropped) return;
    dropped = true;
    if (opts && opts.onDrop) opts.onDrop(f);
  };
  if (!f.check) {
    if (img && opts && opts.dropOnError) {
      main.querySelector("img").onerror = () => {
        if (item.parentNode) item.remove();
        notifyDrop();
      };
    }
    return item;
  }
  const off = why => {
    if (dropped) return;
    if (item.isConnected || item.parentNode) item.replaceWith(offChip(f, why));
    notifyDrop();
  };
  const head = fileHead(fileUrl(f.path, false, f.pc));
  if (img) main.querySelector("img").onerror = () => head.then(r => off(r.ok ? TX("chat.att.cant_open") : r.note), () => off(TX("chat.att.cant_check")));
  if (vid) main.querySelector("video").onerror = () => head.then(r => { if (!r.ok) off(r.note); }, () => off(TX("chat.att.cant_check")));
  head.then(r => {
    if (!r.ok) return off(r.note);
    const m = !img && !vid && main.querySelector(".fi-m");
    if (m && r.len) m.textContent = fileMeta(f.name, r.len);
  }, () => off(TX("chat.att.cant_check")));
  return item;
}
// A path as one readable line (owner 2026-10-26: the full absolute path under a file wrapped over three lines): the home folder as ~,
// the last folder and the file name (`~/…/2026-10-26/<id>…신청.xlsx`), and a long name cut in the middle so the extension stays.
// The full path stays in the element's title and in the copy.
const SHORT_PATH_NAME = 18, SHORT_PATH_MAX = 34;
function shortPath(p) {
  const s = String(p ?? "").trim();
  if (!s) return "";
  const home = /^(?:\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/.exec(s), tilde = !home && /^~(?=\/|$)/.test(s);
  const parts = (home ? s.slice(home[0].length) : tilde ? s.slice(1) : s).split("/").filter(Boolean);
  if (!parts.length) return home || tilde ? "~" : s;
  let name = parts.pop();
  if (name.length > SHORT_PATH_NAME) {
    const dot = name.lastIndexOf("."), ext = dot > 0 && name.length - dot <= 6 ? name.slice(dot) : "";
    const stem = ext ? name.slice(0, dot) : name, keep = Math.max(6, SHORT_PATH_NAME - ext.length - 1), head = Math.ceil(keep / 2), tail = keep - head;
    name = `${stem.slice(0, head)}…${tail ? stem.slice(-tail) : ""}${ext}`;
  }
  const dir = parts.length ? parts[parts.length - 1] : "", pre = `${home || tilde ? "~/" : "/"}${parts.length > 1 ? "…/" : ""}`;
  const withDir = `${pre}${dir ? `${dir}/` : ""}${name}`;
  if (withDir.length <= SHORT_PATH_MAX) return withDir;
  return `${pre}${name}`.length <= SHORT_PATH_MAX ? `${pre}${name}` : `…/${name}`;
}
// The short path under a file, as written by the agent: the title holds the full path and a tap copies it (Finder, terminal, another app).
function pathCopy(p, cls = "fpath") {
  return el("button", { class: cls, type: "button", title: p, "aria-label": TX("chat.att.copy_path", { path: p }), text: shortPath(p),
    onclick: async ev => { ev.stopPropagation(); const ok = await copyText(p); toast(ok ? TX("chat.att.path_copied") : TX("chat.att.copy_failed"), !ok); } });
}
function filesNode(files, numbered = false, opts = null) {
  if (!files || !files.length) return null;
  const isImg = f => IMG_RE.test(f.name || f.path), isMedia = f => isImg(f) || VID_RE.test(f.name || f.path);
  const liveImgs = files.filter(isImg), liveMedia = files.filter(isMedia), multiImg = liveImgs.length >= 2;
  const getSibs = () => (liveMedia.length > 1 ? liveMedia.slice() : null);
  const dropOnError = Boolean(opts && opts.dropOnError);
  const autoBadges = new Map();
  let wrap = null, hd = null, cntEl = null, gridIn = null;
  const countKey = n => (n === 2 ? "2" : n === 3 ? "3" : n === 4 ? "4" : "many");
  const sync = () => {
    if (!wrap) return;
    const body = gridIn && gridIn.parentNode === wrap ? gridIn : wrap;
    if (!body.children.length) {
      wrap.remove();
      return;
    }
    if (!multiImg) return;
    if (liveImgs.length >= 2) {
      cntEl.textContent = TX("visual.lb.images_n", { n: liveImgs.length });
      wrap.dataset.count = countKey(liveImgs.length);
      liveImgs.forEach((f, idx) => {
        const badge = autoBadges.get(f);
        if (badge) badge.textContent = TX("chat.att.image_n", { n: idx + 1 });
      });
      return;
    }
    if (hd && hd.parentNode) hd.remove();
    wrap.classList.remove("mfiles-grid");
    delete wrap.dataset.count;
    for (const badge of autoBadges.values()) if (badge.parentNode) badge.remove();
    autoBadges.clear();
    if (gridIn && gridIn.parentNode === wrap) {
      wrap.append(...gridIn.childNodes);
      gridIn.remove();
    }
  };
  const onDrop = f => {
    const ii = liveImgs.indexOf(f);
    if (ii >= 0) liveImgs.splice(ii, 1);
    const mi = liveMedia.indexOf(f);
    if (mi >= 0) liveMedia.splice(mi, 1);
    autoBadges.delete(f);
    sync();
  };
  let n = 0;
  const nodes = files.map(f => {
    const autoNo = !f.label && multiImg && isImg(f) ? ++n : 0;
    const node = fileItem(f, f.label || autoNo, getSibs, { dropOnError, onDrop });
    if (autoNo) {
      const badge = node.querySelector(".img-no");
      if (badge) autoBadges.set(f, badge);
    }
    return node;
  });
  if (!multiImg) {
    wrap = el("div", { class: "mfiles" }, ...nodes);
    return wrap;
  }
  cntEl = el("span", { class: "mfiles-cnt", text: TX("visual.lb.images_n", { n: liveImgs.length }) });
  const cmpBtn = el("button", {
    class: "btn tonal sm mfiles-cmp",
    type: "button",
    onclick: () => {
      if (liveImgs.length >= 2) lightbox(liveImgs[0].path, liveImgs[0].name, liveImgs[0].pc, liveImgs.slice(), { compare: "split" });
    },
  }, icon("compare"), el("span", { text: TX("visual.lb.compare") }));
  hd = el("div", { class: "mfiles-grid-hd" }, cntEl, cmpBtn);
  gridIn = el("div", { class: "mfiles-grid-in" }, ...nodes);
  wrap = el("div", { class: "mfiles mfiles-grid", "data-count": countKey(liveImgs.length) }, hd, gridIn);
  return wrap;
}
// `[file] /abs/path` lines (outside a ``` block) leave the text and show as file chips, as they become attachments on
// Discord (hub/discord.ts fileLines).
function fileLines(text) {
  const files = [], kept = [];
  let fence = false;
  for (const line of String(text ?? "").split("\n")) {
    const isFence = !fence ? /^\s*```[^`]*$/.test(line) : /^\s*```\s*$/.test(line);
    if (isFence) { fence = !fence; kept.push(line); continue; }
    const m = fence ? null : /^\s*\[file\]\s+`?(.+?)`?\s*$/.exec(line);
    if (m) files.push(m[1]); else kept.push(line);
  }
  const sp = typeof spaceLines === "function" ? spaceLines(kept.join("\n")) : { text: kept.join("\n"), spaces: [] };
  return { text: sp.text, files: files.slice(0, 10).map(p => ({ path: p, name: p.split("/").pop() || p, check: true })), spaces: sp.spaces };
}
// Markdown plus the file chips of its [file] lines (log rows).
function mdFiles(src) {
  const { text, files, spaces } = fileLines(src);
  return [text.trim() ? mdNode(text) : null, filesNode(files), typeof spaceCardsNode === "function" ? spaceCardsNode(spaces) : null].filter(Boolean);
}
function viewerShow(path, name, pc, text, cut) {
  if (document.querySelector("dialog.tbox:not([data-leaving])")) return;
  const body = el("div", { class: "tv-body md", tabindex: "-1" },
    MD_RE.test(name) ? mdNode(text, "md") : el("pre", { text }),
    cut ? el("p", { class: "tv-st", text: TX("chat.att.cut") }) : null);
  const d = dialog({ title: name, body }).node;
  d.classList.add("tbox", "tall"); d.setAttribute("aria-label", name);
  d.querySelector(".dtitle").classList.add("tv-n");
  d.querySelector(".fs-hb").prepend(el("a", { class: "btn text sm", href: fileUrl(path, true, pc), download: name }, TX("chat.att.download")));
  body.focus({ preventScroll: true });
}
const mdIsReport = (name, text) => MD_RE.test(name) && (text.split("\n").length > 15 || (text.match(/^#{1,6}\s+/gm) || []).length >= 2);
async function viewer(path, name, pc) {
  try {
    const r = await fetch(fileUrl(path, false, pc));
    if (!r.ok) throw refusedNote(r);
    let t = await r.text();
    const cut = t.length > 200000;
    if (cut) t = t.slice(0, 200000);
    if (mdIsReport(name, t)) { openReportViewer(path, name, pc, { kind: "md", text: t, cut }); return; }
    viewerShow(path, name, pc, t, cut);
  } catch (e) {
    toast(typeof e === "string" ? e : TX("chat.att.cant_open_short"), true);
  }
}
function lightbox(path, name, pc, list, opts) {
  const items = list || [{ path, name, pc }];
  const start = Math.max(0, items.findIndex(f => f.path === path));
  const hasVisual = typeof lightboxProOpen === "function" || (typeof APP_CHUNK_META !== "undefined" && !!APP_CHUNK_META.visual);
  if (hasVisual) {
    loadChunk("visual").then(() => {
      if (typeof lightboxProOpen === "function") lightboxProOpen(items, start, opts);
      else lightboxAt(items, start);
    }, () => lightboxAt(items, start));
    return;
  }
  lightboxAt(items, start);
}
// items: {path, name, pc} or, for a file not uploaded yet, {raw, name}. Only the image on screen is loaded; the original of a raw File is mapped
// only while it shows. Esc is the dialog's own, the back gesture is dialogHist's.
function lightboxAt(items, start) {
  const many = items.length > 1, title = el("span", { class: "lb-n" }), tab = el("a", { target: "_blank", rel: "noopener" }, TX("chat.att.new_tab")), dl = el("a", {}, TX("chat.att.download")), where = el("div");
  const img = el("img", { draggable: "false" }), vid = el("video", { class: "lb-vid", controls: true, playsinline: true, "webkit-playsinline": "", preload: "metadata", hidden: true }), pts = new Map(), navs = [];
  let i = 0, blob = "", z = 1, x = 0, y = 0, pinch = null, drag = null, tapAt = 0;
  const box = el("div", { class: "lb-img", tabindex: "-1", autofocus: true, onclick: ev => { if (ev.target === ev.currentTarget) d.close(); } }, img, vid);
  const stopVid = () => { vid.pause(); vid.removeAttribute("src"); vid.load(); };
  const editBtn = el("button", { class: "lb-edit", type: "button", text: TX("chat.att.edit"), onclick: () => { const cur = items[i]; d.close(); if (cur && cur.path) openFlowDirector(cur.path, cur.name, cur.pc); } });
  const zoom = (nz, nx = 0, ny = 0) => { z = nz; x = z > 1 ? nx : 0; y = z > 1 ? ny : 0; img.style.transform = z > 1 ? `translate(${x}px, ${y}px) scale(${z})` : ""; box.classList.toggle("zoomed", z > 1); };
  const show = n => {
    i = (n + items.length) % items.length;
    const f = items[i], isVid = VID_RE.test(f.name || f.path || "");
    stopVid();
    if (blob) URL.revokeObjectURL(blob);
    blob = f.raw ? URL.createObjectURL(f.raw) : "";
    const src = blob || fileUrl(f.path, false, f.pc);
    if (isVid) {
      img.hidden = true; img.removeAttribute("src");
      vid.hidden = false; vid.src = src;
      const ignoreAutoplayBlock = e => { if (e && e.name !== "NotAllowedError" && e.name !== "AbortError") throw e; };
      try { const p = vid.play(); if (p && typeof p.catch === "function") p.catch(ignoreAutoplayBlock); } catch (e) { ignoreAutoplayBlock(e); }
    } else {
      vid.hidden = true;
      img.hidden = false; img.src = src; img.alt = f.name;
    }
    editBtn.hidden = !f.path;
    title.textContent = many ? `${f.name} · ${i + 1}/${items.length}` : f.name;
    tab.href = src; dl.href = blob || fileUrl(f.path, true, f.pc); dl.download = f.name;
    where.replaceChildren(...(f.path ? [pathCopy(f.path, "lb-p")] : []));
    zoom(1);
  };
  if (many) for (const [k, label, ic, step] of [["prev", TX("chat.att.prev"), "back", -1], ["next", TX("chat.att.next"), "chev", 1]]) navs.push(el("button", { class: `lb-nav ${k}`, type: "button", "data-k": k, "aria-label": label, onclick: () => show(i + step) }, icon(ic)));
  box.append(...navs);
  const gap = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  img.addEventListener("pointerdown", ev => {
    img.setPointerCapture(ev.pointerId);
    pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pts.size === 2) { pinch = { d: gap(), z }; drag = null; } else drag = { x: ev.clientX, y: ev.clientY, ox: x, oy: y };
  });
  img.addEventListener("pointermove", ev => {
    if (!pts.has(ev.pointerId)) return;
    pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pinch && pts.size === 2) zoom(Math.min(5, Math.max(1, pinch.z * gap() / pinch.d)), x, y);
    else if (drag && z > 1) zoom(z, drag.ox + ev.clientX - drag.x, drag.oy + ev.clientY - drag.y);
  });
  const lift = ev => {
    if (!pts.delete(ev.pointerId)) return;
    pinch = null;
    if (!drag) return;
    const dx = ev.clientX - drag.x, still = Math.abs(dx) < 8 && Math.abs(ev.clientY - drag.y) < 8;
    drag = null;
    if (z === 1 && many && Math.abs(dx) > 48) return show(i + (dx < 0 ? 1 : -1));
    if (!still || ev.pointerType === "mouse") return;
    if (ev.timeStamp - tapAt < 300) { zoom(z > 1 ? 1 : 2.5); tapAt = 0; } else tapAt = ev.timeStamp;
  };
  img.addEventListener("pointerup", lift);
  img.addEventListener("pointercancel", lift);
  img.addEventListener("dblclick", () => zoom(z > 1 ? 1 : 2.5));
  const d = el("dialog", { class: "lbox", "aria-label": items[start].name },
    el("div", { class: "lb-in" },
      el("div", { class: "lb-bar" }, title, editBtn, tab, dl, el("button", { class: "x", type: "button", "aria-label": TX("common.close"), onclick: () => d.close() }, icon("close"))),
      where, box));
  d.addEventListener("keydown", ev => { if (many && (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) { ev.preventDefault(); show(i + (ev.key === "ArrowLeft" ? -1 : 1)); } });
  d.addEventListener("close", () => { stopVid(); if (blob) URL.revokeObjectURL(blob); img.removeAttribute("src"); d.remove(); });
  show(start);
  document.body.append(d); d.showModal(); dialogHist(d);
}
async function openPath(p, pc) {
  const url = fileUrl(p, false, pc);
  const r = fileHeadGet(url) || await fetch(url, { method: "HEAD" }).then(res => fileHeadPut(url, res)).catch(() => null);
  if (!r || !r.ok) { toast(r ? r.note : TX("chat.att.cant_check"), true); return; }
  const name = p.split("/").pop();
  if (IMG_RE.test(p) || VID_RE.test(p)) lightbox(p, name, pc);
  else if (PPTX_RE.test(name)) openDeckViewer(p, name, pc);
  else if (!pc && PDF_RE.test(name)) openReportViewer(p, name, pc, { kind: "pdf" });
  else if (VIEW_RE.test(name)) viewer(p, name, pc);
  else if (!pc && canvasIsHtml(name)) canvasOpen(p, name);
  else window.open(fileUrl(p, false, pc), "_blank", "noopener");
}
function pathFiles(md, pc) {
  const media = [];
  for (const c of md.querySelectorAll("code.path")) {
    const fromLink = Boolean(c.dataset.path), p = (c.dataset.path || c.textContent).replace(/:\d+(-\d+)?$/, "");
    if (!/^(~\/|\/)[^\r\n]+\.[A-Za-z0-9]{1,6}$/.test(p) || (!fromLink && /\s/.test(p))) continue;
    c.classList.add("fp"); c.title = fromLink ? `${c.title || p} · ${TX("chat.att.preview")}` : TX("chat.att.preview"); c.onclick = () => openPath(p, pc);
    if ((IMG_RE.test(p) || VID_RE.test(p)) && media.length < 4 && !media.some(f => f.path === p)) media.push({ path: p, name: p.split("/").pop(), pc });
  }
  return media.length ? filesNode(media, false, { dropOnError: true }) : null;
}
// A reload lands on the conversation it left: its draft and waiting files come back (a microtask: the later modules of this one script must exist first).
queueMicrotask(() => {
  try { if (!ta.value) ta.value = ts(target).draft = localStorage.getItem(DRAFT_KEY(target)) || ""; } catch {}
  if (!ATT.length) ATT = atkLoad(target);
  renderAtt(); autosize();
});
