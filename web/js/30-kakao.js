/* ---------- 모니터링 > 앱 > 카카오톡: choose the rooms to watch, and a KakaoTalk-style chat per chosen room ---------- */
// API: docs/kakao-rooms-api.md. The item (30-monitoring.js, key "i:kakao") shows this pane instead of the notice timeline: renderMonitoring calls
// kkMode(). Wide screens put the room column beside the chat; below 1100px they are two screens (KK.open picks which; the app bar's back
// arrow, kkBack(), leaves the chat). Live updates arrive on the event stream as kakao / kakao_draft / kakao_rooms / kakao_read (99-boot.js -> kkLive).
// Each message carries `unread` (KakaoTalk's yellow number: members who have not read it yet); kakao_read -> /reads refreshes the numbers without bodies.
// Nothing is ever sent without a click: a typed message, a draft's 보내기 or an edited draft's 보내기 is the owner's own action.
// Message text only ever goes through el({text}) / textContent, never innerHTML.
// The kakao item the pane shows: this computer's, or the peer's while KK.pc names it.
const kkItemNow = () => monItems().find(i => kkItem(i) && (KK.pc ? !!i.pc && i.pc.url === KK.pc.url : !i.pc)) || null;
const KK_PAGE = 50;
const KK = {
  vis: false, on: true, error: "", rooms: [], loaded: false, failed: false, dsig: [], droom: "", adding: null,   // adding: the 지켜볼 대화방 dialog while it is open
  open: "", seq: 0, loading: false, roomErr: "", room: null, msgs: [], gaps: new Set(), more: false, read: null, div: "", drafts: [], sends: [], ask: null, hidden: new Set(),
  stick: true, pill: false, pin: "", placed: false, readSent: "", sending: false, drafting: "", draftT: 0, tailing: false, again: false,
  view: "all", typed: new Map(), headSig: "", rseq: 0, timer: 0, intgT: 0, pc: null, reading: false, readAgain: false, q: "",
  peerT: 0, peerBusy: false, peerHead: "", lp: new Map(), olderBusy: false, olderAgain: false,
  wantOpen: "", loadingRooms: false, cache: new Map(),
};
const kkViewSet = k => { KK.view = k; kkPaintRooms(); };   // the room-list pill picked: the only write to KK.view from outside this file
const kkWantOpen = chatId => { KK.wantOpen = chatId || ""; };
const kkCacheKey = pc => (pc ? pc.url : "");
function kkCacheSet(pc, patch) {
  const key = kkCacheKey(pc), prev = KK.cache.get(key) || { rooms: [], loaded: false, failed: false, on: true, error: "", loading: false };
  KK.cache.set(key, { ...prev, ...patch });
}
const kkCacheDel = pc => KK.cache.delete(kkCacheKey(pc));

// One request per address for the whole pane (the hub caches 24 h as well); a failed preview disappears, the plain link stays.
// The map holds the pending request too, so cards of the same address share one answer.
async function kkLpLoad(card) {
  const url = card.dataset.url;
  let p = KK.lp.get(url);
  if (p === undefined) {
    p = api(`/api/link-preview?url=${enc(url)}`).catch(() => ({ ok: false }));
    KK.lp.set(url, p);
  }
  p = await p;
  KK.lp.set(url, p);
  if (!card.isConnected) return;
  if (!p || !p.ok) { card.remove(); return; }
  clear(card);
  if (p.image) card.append(el("img", { src: p.image, alt: "", loading: "lazy", decoding: "async", draggable: "false" }));
  card.append(el("span", { class: "kk-lp-b" },
    p.site ? el("span", { class: "kk-lp-s", text: p.site }) : null,
    p.title ? el("span", { class: "kk-lp-t", text: p.title }) : null,
    p.description ? el("span", { class: "kk-lp-d", text: p.description }) : null));
}
let kkLpIO = null;
let kkTopIO = null;
// The top of the room loads the older page by itself (one at a time), the button stays as the fallback.
function kkTopWatch() {
  kkTopIO?.disconnect();
  const top = $("#kk-top", kkIn);
  if (top && kkTopIO) kkTopIO.observe(top);
}
function kkLpWatch() {
  for (const c of kkIn.querySelectorAll(".kk-lp[data-url]")) if (kkLpIO) kkLpIO.observe(c); else kkLpLoad(c);
}

const kkFlash = (node, label = TX("apps.kk.original")) => {
  node.classList.remove("kk-hl");
  void node.offsetWidth;
  node.classList.add("kk-hl");
  node.dataset.hl = label;
  clearTimeout(node._hlT);
  node._hlT = setTimeout(() => node.classList.remove("kk-hl"), 3200);
};
let kkBackPill = null;
function kkReturnPill(from) {
  if (kkBackPill) kkBackPill.remove();
  const log = from && from.closest("[data-log]") ? from.closest("[data-log]").dataset.log : "";
  if (!log) return;
  const pill = kkBackPill = el("button", { class: "kk-backpill", type: "button", "data-k": "kk-back-reply", onclick: () => {
    pill.remove(); kkBackPill = null;
    const n = [...kkTl.querySelectorAll("[data-log]")].find(x => x.dataset.log === log);
    if (n) { n.scrollIntoView({ block: "center" }); kkFlash(n, TX("apps.kk.reply")); }
  } }, icon("back"), TX("apps.kk.back_to_reply"));
  kkTl.parentElement.append(pill);
  setTimeout(() => { if (kkBackPill === pill) { pill.remove(); kkBackPill = null; } }, 12000);
}
function kkJump(src, from) {
  src = String(src || "").trim();
  if (!src || !KK.open) return;
  const find = () => [...kkTl.querySelectorAll("[data-log]")].find(n => n.dataset.log === src);
  let node = find();
  if (!node) {
    const id = KK.open;
    // The original is on an older page: the quote says it is looking until the page around it arrives.
    if (from) { from.classList.add("busy"); from.dataset.wait = TX("apps.kk.finding"); }
    api(`/api/kakao/chat/${enc(id)}?limit=${KK_PAGE}&around=${enc(src)}`).then(d => {
      if (KK.open !== id) return;
      // The page around the original is merged into what the room already shows (a jump never drops the current view). Messages between
      // that page and the rest are not loaded: the place is marked as a gap (kkGapNode) instead of drawing the two pages as adjacent.
      const got = Array.isArray(d.messages) ? d.messages : [];
      kkMergeGap(got);
      if (d.room) KK.room = d.room;
      if (Array.isArray(d.drafts)) { KK.drafts = d.drafts; KK.ask = kkAskOf(d); }
      if (Array.isArray(d.sends)) KK.sends = d.sends;
      if (d.read !== undefined) KK.read = d.read;
      kkPaintTl(false);
      const hit = find();
      if (from) from.classList.remove("busy");
      if (!hit) { toast(TX("apps.kk.orig_missing"), true); return; }
      hit.scrollIntoView({ block: "center" });
      kkFlash(hit);
      kkReturnPill(from);
      kkSyncStick();
    }, e => { if (from) from.classList.remove("busy"); toast(e.message, true); });
    return;
  }
  node.scrollIntoView({ block: "center" });
  kkFlash(node);
  kkReturnPill(from);
  kkSyncStick();
}
const kkByLog = (a, b) => (kkGt(a.logId, b.logId) ? 1 : kkGt(b.logId, a.logId) ? -1 : 0);
// Merges a page that may not touch what is shown (a quote jump, a gap fill). A page sharing no message with the view leaves a gap on each
// side that has shown messages; a gap the page reaches into is closed. KK.gaps holds the logId each gap follows. `closes`: the gap this
// page fills from below (its lower side is contiguous by construction).
function kkMergeGap(got, closes) {
  if (!got.length) return;
  const have = new Set(KK.msgs.map(x => x.logId)), fresh = got.filter(x => !have.has(x.logId)), page = [...got].sort(kkByLog);
  const lo = page[0].logId, hi = page[page.length - 1].logId, touches = fresh.length < got.length;
  if (closes) KK.gaps.delete(closes);
  if (!touches) {
    const above = KK.msgs.find(x => kkGt(x.logId, hi)), below = KK.msgs.filter(x => kkGt(lo, x.logId)).pop();
    if (above) KK.gaps.add(hi);
    if (below && !closes) KK.gaps.add(below.logId);
  }
  KK.msgs = [...KK.msgs, ...fresh].sort(kkByLog);
}
// The messages after a gap, one page at a time; the gap closes once the page reaches what is shown after it.
async function kkFillGap(after) {
  const id = KK.open;
  if (!id || KK.gapBusy) return;
  KK.gapBusy = true;
  try {
    const d = await api(`/api/kakao/chat/${enc(id)}?limit=${KK_PAGE}&after=${enc(after)}`);
    if (KK.open !== id) return;
    kkMergeGap(Array.isArray(d.messages) ? d.messages : [], after);
    kkPaintTl(false);
  } catch (e) { toast(e.message, true); }
  finally { KK.gapBusy = false; }
}
const KK_CHO = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const kkCho = s => [...s].map(c => { const n = c.codePointAt(0) - 0xac00; return n >= 0 && n < 11172 ? KK_CHO[Math.floor(n / 588)] : c; }).join("");
function kkMatch(name, q) {
  q = q.trim().toLowerCase();
  if (!q) return true;
  const n = String(name ?? "").toLowerCase();
  return n.includes(q) || (/^[ㄱ-ㅎ]+$/.test(q) && kkCho(n).includes(q));
}
const kkSeen = () => document.visibilityState === "visible" && kkTl.offsetParent !== null && kkTl.clientHeight > 0;
const kkWide = () => !narrowChat();

/* ---- the pane ---- */
const kkRooms = el("div", { class: "kk-rooms", id: "kk-rooms", "aria-label": TX("apps.kk.rooms_aria") });
const kkHead = el("div", { class: "kk-head", id: "kk-head" });
const kkIn = el("div", { class: "kk-in", id: "kk-in" });
const kkTl = el("div", { class: "kk-tl", id: "kk-tl" }, kkIn);
const kkPill = el("button", { class: "btn kk-pill", id: "kk-pill", type: "button", hidden: true, onclick: () => kkToBottom() }, icon("down"), el("span", { text: TX("apps.kk.new_msg") }));
const kkDrafts = el("div", { class: "kk-drafts", id: "kk-drafts" });
// The bar under the chat window is a request to the assistant (kkAskBot): it revises the open draft or writes a new one, and the reply card below asks for 보내기.
const KK_ASK = TX("apps.kk.ask_ph"), KK_REVISE = TX("apps.kk.revise_ph");
const kkTa = el("textarea", { id: "kk-text", rows: "1", autocomplete: "off", maxlength: "500", placeholder: KK_ASK, "aria-label": TX("apps.kk.ask_aria") });
const kkSendBtn = el("button", { class: "ib pri", id: "kk-send-btn", type: "submit", "aria-label": TX("apps.kk.send_req"), title: TX("apps.kk.send_req") }, icon("send"));
const kkDraftBtn = el("button", { class: "cchip kk-dbtn", id: "kk-draft-btn", type: "button", onclick: () => kkMakeDraft() }, icon("spark"), el("span", { text: TX("apps.kk.draft_reply") }));
// 직접 보내기 (owner 2026-11-04): what is typed goes to the room as it is, past the assistant. It shows only with text, and never on another computer's room.
const kkDirectBtn = el("button", { class: "cchip kk-dbtn", id: "kk-direct-btn", type: "button", hidden: true, onclick: () => kkSendDirect() }, icon("send"), el("span", { text: TX("apps.kk.send_direct") }));
const kkDirectSync = () => { kkDirectBtn.hidden = !kkTa.value.trim() || !!KK.pc; };
kkTa.addEventListener("input", kkDirectSync);
const kkForm = el("form", { class: "sendrow kk-send", id: "kk-form", onsubmit: ev => { ev.preventDefault(); kkSend(); } }, kkTa, el("div", { class: "cbar" }, kkDraftBtn, kkDirectBtn), kkSendBtn);
// The room's reply card sits right under the chat it answers, above the request bar.
const kkFoot = el("div", { class: "composer kk-composer", id: "kk-foot" }, kkDrafts, kkForm);
// 자동 초안 of the open room: the one two-value switch of this screen (the watch toggles are eyes). Built once; kkPaintAuto only flips it.
const kkAutoSw = el("button", { class: "kk-sw", type: "button", role: "switch", "aria-checked": "false", "aria-label": TX("apps.kk.auto"), "data-k": "auto", onclick: () => { const r = kkRoom(KK.open); if (r) kkSetRoom(r, { autoDraft: !r.autoDraft }); } }, el("span", { class: "kk-knob" }));
const kkAuto = el("span", { class: "kk-auto", id: "kk-auto", hidden: true }, el("span", { class: "cv-b" }, el("span", { class: "cv-n", text: TX("apps.kk.auto") })), kkAutoSw);
// The one line under the room head: 미답장 (with 답장 안 함 while no draft card carries it) on the left, 자동 초안 on the right. Its left part is rebuilt only when what it shows changes.
const kkOwedL = el("span", { class: "kk-owed-l" });
const kkOwed = el("div", { class: "kk-owed", id: "kk-owed", hidden: true }, kkOwedL, kkAuto);
let kkOwedSig = "";
function kkPaintAuto() {
  const r = KK.open ? kkRoom(KK.open) : null, show = !!r && !!r.watched, owed = !!r && kkWatching() && !!r.unreplied, bare = owed && !KK.drafts.length, sig = `${KK.open}|${owed}|${bare}`;
  kkAuto.hidden = !show;
  if (show) { kkAutoSw.classList.toggle("on", !!r.autoDraft); kkAutoSw.setAttribute("aria-checked", r.autoDraft ? "true" : "false"); }
  if (sig !== kkOwedSig) { kkOwedSig = sig; clear(kkOwedL).append(...(owed ? [unrepPill(), ...(bare ? [kkNoReply(r)] : [])] : [])); }
  kkOwed.hidden = !show && !owed;
}
// A room that is not watched opens read-only: this bar (at every width) says so in place of the composer and starts watching it.
const kkRo = el("div", { class: "kk-ro", id: "kk-ro", role: "status", hidden: true });
const kkChat = el("div", { class: "kk-chat", id: "kk-chat" }, kkHead, kkOwed, el("div", { class: "kk-box" }, kkTl, kkPill), kkRo, kkFoot);
const kkPane = el("div", { class: "kk", id: "kk", hidden: true }, kkRooms, kkChat);
{ const v = $("#v-monitoring"), cm = $("#cm"); if (cm && cm.parentNode === v) v.insertBefore(kkPane, cm); else v.append(kkPane); }
// Tapping a sender's avatar or name in a room opens his 사용자별 분석 panel.
kkTl.addEventListener("click", ev => {
  const t = ev.target.closest && ev.target.closest(".kk-name, .kk-av:not(.sp)");
  const m = t && t.closest("[data-log][data-author]");
  if (m && m.dataset.author) kkPerson(m.dataset.author);
});
// Preview cards load when they come near the visible timeline (one request per address, kkLpLoad).
if (typeof IntersectionObserver === "function") {
  kkLpIO = new IntersectionObserver(list => { for (const e of list) if (e.isIntersecting) { kkLpIO.unobserve(e.target); kkLpLoad(e.target); } }, { root: kkTl, rootMargin: "300px 0px" });
  kkTopIO = new IntersectionObserver(list => { if (list.some(e => e.isIntersecting)) kkOlder(); }, { root: kkTl, rootMargin: "200px 0px 0px 0px" });
}

const kkAutosize = () => { kkTa.style.height = "auto"; kkTa.style.height = `${Math.min(kkTa.scrollHeight, 140)}px`; };
kkTa.addEventListener("input", () => { kkAutosize(); if (KK.open) KK.typed.set(KK.open, kkTa.value); });
kkTa.addEventListener("keydown", ev => {
  if (!plainEnter(ev) || ev.shiftKey || !enterSends()) return;
  ev.preventDefault();
  kkSend();
});
// A tap on send must not take focus from the textarea: the phone keyboard would close and the click would not land (same as the chat composer).
kkSendBtn.addEventListener("pointerdown", ev => ev.preventDefault());
kkTl.addEventListener("scroll", () => kkSyncStick(), { passive: true });
for (const ev of ["wheel", "touchstart", "pointerdown", "keydown"]) kkTl.addEventListener(ev, () => { KK.pin = ""; }, { passive: true });
// The pane resizes when the keyboard opens or the composer grows: a view at the bottom stays there.
let kkH = 0;
new ResizeObserver(() => {
  const h = kkTl.clientHeight, grew = kkH && h !== kkH;
  kkH = h;
  if (!h || !KK.open || KK.loading) return;
  if (grew && KK.stick && kkTl.scrollHeight - kkTl.scrollTop - h > 1) kkTl.scrollTop = kkTl.scrollHeight;
  else if (!KK.placed) kkPlace();
}).observe(kkTl);
// The content grows after it is painted (an image box, a font, a bubble that wraps): a view at the bottom keeps the newest message in sight.
new ResizeObserver(() => {
  if (KK.open && !KK.loading && KK.placed && KK.stick && kkTl.scrollHeight - kkTl.scrollTop - kkTl.clientHeight > 1) kkTl.scrollTop = kkTl.scrollHeight;
}).observe(kkIn);

/* ---- rooms: choose which to watch, and the watched ones as conversation rows ---- */
async function kkLoadRooms() {
  const seq = ++KK.rseq, pc = KK.pc;
  kkCacheSet(pc, { loading: true });
  try {
    const r = await api("/api/kakao/rooms");
    if (seq !== KK.rseq) return;
    KK.on = r.on !== false; KK.error = typeof r.error === "string" ? r.error : ""; KK.rooms = Array.isArray(r.rooms) ? r.rooms : [];
    KK.loaded = true; KK.failed = false;
  } catch (e) {
    if (seq !== KK.rseq) return;
    KK.failed = true; KK.loaded = true; KK.rooms = []; KK.error = TX("apps.kk.err_rooms");
  }
  kkCacheSet(pc, { on: KK.on, error: KK.error, rooms: KK.rooms, loaded: true, failed: KK.failed, loading: false });
  // A room that is not watched stays open (read-only); only a room gone from the list closes.
  if (KK.open && !kkRoom(KK.open) && !KK.failed) kkClose();
  if (KK.wantOpen && KK.vis && kkRoom(KK.wantOpen)) {
    const id = KK.wantOpen; KK.wantOpen = "";
    kkOpen(id);
  }
  kkPaintRooms();
  if (KK.open) kkPaintChat();
  convRepaint();   // the 채팅 list's 메일 · 카카오톡 card
}
async function kkEnsureLoaded(pc) {
  const key = kkCacheKey(pc), cur = KK.cache.get(key);
  if (cur && (cur.loaded || cur.loading)) return;
  kkCacheSet(pc, { loading: true });
  try {
    const path = pc ? pqProxy(pc, "/api/kakao/rooms") : "/api/kakao/rooms";
    const r = await api(path);
    const data = { on: r.on !== false, error: typeof r.error === "string" ? r.error : "", rooms: Array.isArray(r.rooms) ? r.rooms : [], loaded: true, failed: false, loading: false };
    kkCacheSet(pc, data);
    if (kkCacheKey(KK.pc) === key && !KK.loaded) {
      Object.assign(KK, { on: data.on, error: data.error, rooms: data.rooms, loaded: true, failed: false });
      if (KK.vis) kkPaintRooms();
    }
  } catch {
    kkCacheSet(pc, { rooms: [], loaded: true, failed: true, error: TX("apps.kk.err_rooms"), loading: false });
  }
  if (typeof monDirty === "function" && current === "monitoring") monDirty(true);
}
function kkAccOpen(it, chatId) {
  if (typeof ASC !== "undefined" && ASC.h) ASC.h.close();
  if (current === "monitoring" && !MON.list && MON.sel === it.key && KK.vis) { kkOpen(chatId); return; }
  KK.wantOpen = chatId;
  go("monitoring", it.key);
}
async function kkSetRoom(r, patch) {
  const was = { watched: r.watched, autoDraft: r.autoDraft };
  Object.assign(r, patch);
  if (patch.watched === false) r.autoDraft = false;
  kkPaintRooms();
  try {
    await api(`/api/kakao/rooms/${enc(r.chatId)}`, "PUT", patch);
    if (patch.watched !== undefined && KK.open === r.chatId) {
      if (KK.room) KK.room.watched = patch.watched;
      if (!patch.watched) r.unreplied = false;
      kkPaintChat();
      kkTail();
    }
    kkIntgSoon();
  } catch (e) {
    Object.assign(r, was);
    kkPaintRooms();
    toast(e.message, true);
  }
}
const kkSearch = el("input", { id: "kk-q", type: "search", placeholder: TX("apps.kk.search"), "aria-label": TX("apps.kk.search"), autocomplete: "off", enterkeyhint: "search" });
// Typing refilters only the list: the input itself stays in place (it keeps focus and the IME composition).
kkSearch.addEventListener("input", () => { KK.q = kkSearch.value; const pl = $("#kk-pl"); if (pl) clear(pl).append(...kkPickRows()); });
function kkAddOpen() {
  if (KK.adding) return;
  KK.q = ""; kkSearch.value = "";
  const d = KK.adding = dialog({ title: TX("apps.kk.add_title"), onclose: () => { KK.adding = null; },
    body: [el("label", { class: "pl-search kk-search" }, icon("search"), kkSearch), el("div", { class: "pl-list kk-pl", id: "kk-pl" }, ...kkPickRows())] }).node;
  d.id = "kk-add"; d.classList.add("kk-pd", "kk-add"); d.setAttribute("aria-label", TX("apps.kk.add_title"));
}
function kkPaintRooms() {
  const top = kkRooms.scrollTop, watched = KK.rooms.filter(r => r.watched).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  const note = !KK.loaded ? TX("common.loading") : !KK.on ? TX("apps.kk.off") : KK.error, ready = KK.loaded && !note;
  const shown = watched.filter(kkViewOf()[2]);
  const head = el("div", { class: "kk-lh" }, ...(ready && watched.length ? [kkViewBar(watched)] : [el("span", { class: "kk-pt", text: TX("apps.kk.watched") }), el("span", { class: "kk-cnt", text: ready ? TX("apps.kk.zero") : "" })]),
    ready && KK.rooms.length ? el("button", { class: "btn tonal sm kk-add-btn", id: "kk-add-btn", type: "button", onclick: () => kkAddOpen() }, icon("add"), el("span", { text: TX("apps.kk.add") })) : null);
  const list = el("section", { class: "pl-list kk-watch", "aria-label": TX("apps.kk.watched") });
  if (note) list.append(el("div", { class: "kk-note", role: "status", text: note }), ...(KK.failed ? [appRetry(() => kkLoadRooms())] : []));
  else if (shown.length) list.append(...shown.map(kkRow));
  else list.append(emptyNode(watched.length ? kkViewOf()[3] : KK.rooms.length ? TX("apps.kk.add_prompt") : TX("apps.kk.no_rooms"), null, { id: "kk-empty" }));
  // The status of the watches the app owns (its new-message check, a login keeper) is at the top of the pane, on this computer and on the other alike.
  const own = (kkItemNow() || {}).owned || [];
  clear(kkRooms).append(...[own.length ? el("section", { class: "kk-own", "aria-label": TX("apps.kk.status_aria") }, ...own.map(monStatNode)) : null, head, list].filter(Boolean));
  kkRooms.scrollTop = top;
  // The choice list repaints in place: a row with the keyboard focus keeps it.
  const pl = KK.adding && $("#kk-pl");
  if (pl) {
    const had = pl.contains(document.activeElement) && document.activeElement.dataset.chat;
    clear(pl).append(...kkPickRows());
    if (had) { const n = [...pl.children].find(x => x.dataset.chat === had); if (n) n.focus({ preventScroll: true }); }
  }
  kkPaintAuto();
  if (typeof monDirty === "function" && current === "monitoring") monDirty(true);
}

/* ---- the chat ---- */
function kkPaintAll() {
  kkPane.classList.toggle("chat-open", !!KK.open);
  kkPaintRooms(); kkPaintChat();
}
function kkPaintChat() {
  const open = !!KK.open, room = kkRoom(KK.open), info = KK.room || room || {};
  kkFoot.hidden = !open || KK.loading || !!KK.roomErr;
  kkPill.hidden = !(open && KK.pill);
  const app = monSettingsApp(kkItemNow()), watching = kkWatching(), owed = watching && !!(room && room.unreplied), sig = `${KK.open}|${info.name}|${info.group}|${app}|${!!AS.by[app]}|${owed}|${watching}`;
  const readOnly = open && !KK.loading && !KK.roomErr && !watching;
  kkFoot.hidden = kkFoot.hidden || !watching;
  kkRo.hidden = !readOnly;
  kkPaintAuto();
  if (readOnly) clear(kkRo).append(el("span", { class: "kk-ro-t", text: TX("apps.kk.readonly") }), room ? el("button", { class: "btn tonal sm", type: "button", "data-k": "watch", text: TX("apps.kk.watch_start"), onclick: () => kkSetRoom(room, { watched: true }) }) : null);
  if (sig !== KK.headSig) {
    KK.headSig = sig;
    clear(kkHead);
    if (open) kkHead.append(kkAvatar(info.name), el("span", { class: "cv-b" }, el("span", { class: "cv-n", text: info.name || "" }), el("span", { class: "cv-p", text: kkKindLine(info) || (info.group ? TX("apps.kk.kind.group") : TX("apps.kk.kind.direct")) })), ...asEntry(app));
    monSchedule();   // the item's head gives the gear to the room head while a room is open
  }
  if (!open) { clear(kkIn).append(el("div", { class: "kk-note", text: TX("apps.kk.pick_room") })); return; }
  if (KK.loading) { clear(kkIn).append(el("div", { class: "kk-note", text: TX("common.loading") })); return; }
  if (KK.roomErr) { clear(kkIn).append(el("div", { class: "kk-note", role: "status", text: KK.roomErr }), appRetry(() => kkOpen(KK.open))); return; }
  kkPaintTl(KK.stick);
  kkPaintFoot();
}
// Whether the open room is watched (drafts, sending, 미답장): the room list's flag, else what the chat answer said.
function kkWatching() {
  const r = kkRoom(KK.open);
  return r ? !!r.watched : !!(KK.room && KK.room.watched !== false);
}
// 답장 안 함 of the open room: the pill leaves the header and the room row at the tap; a failed request puts it back.
function kkNoReply(r) {
  const chatId = r.chatId;
  return el("button", { class: "cchip unrep-no", type: "button", "data-k": "no-reply", text: TX("apps.kk.no_reply"), onclick: ev => {
    ev.stopPropagation();
    const cur = kkRoom(chatId) || r;
    cur.unreplied = false;
    r.unreplied = false;
    kkPaintRooms(); kkPaintChat();
    api(`/api/kakao/chat/${enc(chatId)}/no-reply`, "POST", {}).then(() => { toast(TX("apps.kk.no_reply_done")); loadIntegrations(); }, e => {
      const live = kkRoom(chatId) || cur;
      live.unreplied = true;
      r.unreplied = true;
      kkPaintRooms(); kkPaintChat();
      toast(e.message, true);
    });
  } });
}
function kkPaintTl(stick) {
  const keep = kkTl.scrollTop;
  kkLpIO?.disconnect();
  kkTopIO?.disconnect();
  clear(kkIn).append(...kkTimeline());
  kkTl.scrollTop = stick ? kkTl.scrollHeight : keep;
  kkTopWatch();
  kkLpWatch();
  kkSyncStick();
}
function kkPlace() {
  if (!kkTl.clientHeight) return;
  kkTl.scrollTop = kkTl.scrollHeight;
  KK.placed = true;
  kkSyncStick();
}
function kkSyncStick() {
  KK.stick = kkTl.scrollTop + kkTl.clientHeight >= kkTl.scrollHeight - 40;
  if (KK.stick && KK.pill) { KK.pill = false; kkPill.hidden = true; }
  kkMaybeRead();
}
function kkToBottom() { KK.pill = false; kkPill.hidden = true; kkTl.scrollTop = kkTl.scrollHeight; kkSyncStick(); }

async function kkOpen(id) {
  const r = kkRoom(id);
  if (!r) return;
  if (KK.open) KK.typed.set(KK.open, kkTa.value);
  const seq = ++KK.seq;
  Object.assign(KK, { open: id, room: { chatId: id, name: r.name, kind: r.kind, group: r.kind === "group" || r.kind === "multi" || r.kind === "open", watched: !!r.watched }, msgs: [], gaps: new Set(), more: false, read: null, div: "", drafts: [], sends: [], ask: null, hidden: new Set(),
    loading: true, roomErr: "", pill: false, stick: true, pin: "", placed: false, readSent: "", drafting: "" });
  kkTa.value = KK.typed.get(id) || ""; kkAutosize();
  kkPaintAll(); convTitle(); bkKkSync();
  try {
    const d = await api(`/api/kakao/chat/${enc(id)}?limit=${KK_PAGE}`);
    if (seq !== KK.seq) return;
    KK.room = d.room || KK.room; KK.msgs = Array.isArray(d.messages) ? d.messages : []; KK.read = d.read ?? null;
    KK.ask = kkAskOf(d); KK.drafts = Array.isArray(d.drafts) ? d.drafts : []; KK.sends = Array.isArray(d.sends) ? d.sends : [];
    KK.more = KK.msgs.length >= KK_PAGE; KK.div = kkMarker(KK.msgs, KK.read, d.kakaoUnread | 0);
    KK.loading = false; KK.pin = "bottom";
    kkPaintAll(); convTitle();
    kkPlace();
  } catch (e) {
    if (seq !== KK.seq) return;
    KK.loading = false; KK.roomErr = appFail(e, TX("apps.kk.err_chat"));
    kkPaintAll();
  }
}
function kkClose() {
  if (KK.open) KK.typed.set(KK.open, kkTa.value);
  KK.open = ""; KK.seq++; KK.loading = false; KK.roomErr = "";
  kkPaintAll(); convTitle(); bkKkSync();
}
function bkKkSync() { bkStep(KK, !!(KK.vis && KK.open && narrowChat() && current === "monitoring" && !MON.list), () => kkClose()); }   // a phone's open room is one history step (32-history-nav.js bkStep)
// The app bar's back arrow leaves an open room for the room column first, at every width (04-state.js #back); a wide screen gives the room no history step (histFlat).
function kkBack() {
  if (!(KK.vis && KK.open && current === "monitoring" && !MON.list)) return false;
  kkClose(); return true;
}
// The older page, one load in flight at a time (an auto-load at the top and the fallback button share it). The message that was at the top
// of the view keeps its offset: the content added above it never moves the reader.
async function kkOlder() {
  const id = KK.open, first = KK.msgs[0];
  if (!id || !first) return;
  if (KK.olderBusy) { KK.olderAgain = true; return; }
  KK.olderBusy = true;
  const edge = kkTl.getBoundingClientRect().top;
  const shown = [...kkTl.querySelectorAll("[data-log]")];
  const anchor = shown.find(n => n.getBoundingClientRect().bottom > edge + 1) || shown[0];
  const anchorId = anchor ? anchor.dataset.log : first.logId;
  const before = anchor ? anchor.getBoundingClientRect().top - edge : 0;
  try {
    const d = await api(`/api/kakao/chat/${enc(id)}?limit=${KK_PAGE}&before=${enc(first.logId)}`);
    if (KK.open !== id) return;
    const got = Array.isArray(d.messages) ? d.messages : [], have = new Set(KK.msgs.map(m => m.logId));
    KK.msgs = [...got.filter(m => !have.has(m.logId)), ...KK.msgs]; KK.more = got.length >= KK_PAGE; KK.pin = "";
    const h = kkTl.scrollHeight;
    kkLpIO?.disconnect();
    kkTopIO?.disconnect();
    clear(kkIn).append(...kkTimeline());
    const now = kkTl.querySelector(`[data-log="${anchorId}"]`);
    kkTl.scrollTop += now ? now.getBoundingClientRect().top - edge - before : kkTl.scrollHeight - h;
    kkTopWatch();
    kkLpWatch();
    kkSyncStick();
  } catch (e) { toast(e.message, true); }
  finally {
    KK.olderBusy = false;
    if (KK.olderAgain) {
      KK.olderAgain = false;
      const top = $("#kk-top", kkIn);
      if (top && KK.more && top.getBoundingClientRect().bottom > kkTl.getBoundingClientRect().top) kkOlder();
    }
  }
}
// New messages after the last one we hold; also refreshes the room's drafts and sends (the answer carries both).
async function kkTail() {
  const id = KK.open;
  if (!id || KK.loading || KK.roomErr) return;
  if (KK.tailing) { KK.again = true; return; }
  KK.tailing = true;
  try {
    do {
      KK.again = false;
      // Pages of rows after the newest one we hold: a full page means more wait behind it (a burst of more than KK_PAGE).
      for (let fresh = KK_PAGE; fresh >= KK_PAGE;) {
        const last = KK.msgs.length ? KK.msgs[KK.msgs.length - 1].logId : "";
        const d = await api(`/api/kakao/chat/${enc(id)}?limit=${KK_PAGE}${last ? `&after=${enc(last)}` : ""}`);
        if (KK.open !== id) return;
        fresh = kkApply(d);
      }
      // A row can land below the newest logId we hold (a late sync): the newest page is read again and merged in logId order.
      const d = await api(`/api/kakao/chat/${enc(id)}?limit=${KK_PAGE}`);
      if (KK.open !== id) return;
      kkApply(d);
    } while (KK.again);
  } catch { /* the next event or the minute timer asks again */ } finally { KK.tailing = false; }
}
function kkApply(d) {
  const have = new Set(KK.msgs.map(m => m.logId)), fresh = (Array.isArray(d.messages) ? d.messages : []).filter(m => !have.has(m.logId));
  if (Array.isArray(d.drafts)) {
    KK.drafts = d.drafts; KK.ask = kkAskOf(d);
    // A peer's room gets no draft event: its old draft going away is the new one landing.
  }
  if (Array.isArray(d.sends)) KK.sends = d.sends;
  if (d.room) KK.room = d.room;
  if (fresh.length) {
    // A live delete feed (feedType 14) marks the target message already on screen as deleted while keeping its content visible.
    for (const m of fresh) {
      const v = kkSys(m) ? kkParseRec(m.text) : null;
      if (v && Number(v.feedType) === 14 && v.logId) { const hit = KK.msgs.find(x => x.logId === String(v.logId)); if (hit) hit.deleted = true; }
    }
    KK.msgs = [...KK.msgs, ...fresh].sort((a, b) => (kkGt(a.logId, b.logId) ? 1 : kkGt(b.logId, a.logId) ? -1 : 0));
  }
  const visFresh = fresh.filter(m => !kkHiddenSys(m));
  const stick = KK.stick || visFresh.some(m => m.fromMe);
  if (visFresh.some(m => !m.fromMe) && !stick) { KK.pill = true; kkPill.hidden = false; }
  if (stick) KK.pin = "bottom";
  // The open room's own row follows the same rows just appended (one source of truth per room).
  const row = kkRoom(KK.open), last = [...KK.msgs].reverse().find(m => !kkHiddenSys(m));
  if (visFresh.length && row && last) {
    row.hint = kkHint(last); row.lastAt = last.sentAt;
    row.unread = stick ? 0 : (row.unread | 0) + visFresh.filter(m => !m.fromMe).length;
    kkPaintRooms();
  }
  kkPaintTl(stick);
  kkPaintFoot();
  return fresh.length;
}
function kkMaybeRead() {
  if (!KK.open || !KK.placed || !KK.stick || KK.loading || !kkSeen()) return;
  const last = KK.msgs.length ? KK.msgs[KK.msgs.length - 1].logId : "";
  if (!last || (KK.readSent && !kkGt(last, KK.readSent))) return;
  const id = KK.open, prev = KK.readSent;
  KK.readSent = last;
  api(`/api/kakao/chat/${enc(id)}/read`, "POST", { logId: last }).then(() => {
    const r = kkRoom(id);
    if (r && r.unread) { r.unread = 0; kkPaintRooms(); }
    kkIntgSoon();
  }, () => { if (KK.readSent === last) KK.readSent = prev; });
}
// KakaoTalk's read counters changed: ask for the numbers of the shown messages (no bodies) and repaint when any changed.
async function kkReads() {
  const id = KK.open, first = KK.msgs[0];
  if (!id || !first || KK.loading || KK.roomErr) return;
  if (KK.reading) { KK.readAgain = true; return; }
  KK.reading = true;
  try {
    do {
      KK.readAgain = false;
      const d = await api(`/api/kakao/chat/${enc(id)}/reads?from=${enc(KK.msgs[0].logId)}`);
      if (KK.open !== id) return;
      const counts = d && d.counts || {};
      let changed = false;
      for (const m of KK.msgs) if (m.logId in counts && (m.unread | 0) !== counts[m.logId]) { m.unread = counts[m.logId]; changed = true; }
      if (changed) kkPaintTl(KK.stick);
    } while (KK.readAgain);
  } catch { /* the next event or the minute timer asks again */ } finally { KK.reading = false; }
}
const kkIntgSoon = () => { clearTimeout(KK.intgT); KK.intgT = setTimeout(loadIntegrations, 500); };

/* ---- sending ---- */
function kkAddSend(r, text) {
  if (r && r.id && !KK.sends.some(s => s.id === r.id)) KK.sends.push({ id: r.id, text, state: r.state || "sending", at: Date.now() });
}
// text = what the owner wrote, sent to the room as typed.
async function kkSendText(text) {
  const id = KK.open;
  if (!id || !text || KK.sending) return;
  KK.sending = true;
  try {
    const r = await api(`/api/kakao/chat/${enc(id)}/send`, "POST", { text });
    if (KK.open === id) {
      kkAddSend(r, text);
      KK.stick = true; KK.pin = "bottom";
      kkPaintTl(true); kkPaintFoot();
    }
    return true;
  } catch (e) {
    toast(e.message, true);
    kkTail();
    return false;
  } finally { KK.sending = false; }
}
// The request bar under the chat window: what the owner types goes to the assistant, never straight to the room. With a draft waiting it is the change to make
// (the queue's revise of the newest draft, raAct), else it says what the new message is (POST .../draft { intent }); the reply card then asks for 보내기, and the
// draft is split into the natural messages the existing flow already makes (d.parts).
function kkAskBot(text) {
  const id = KK.open;
  if (KK.drafting === id) { toast(TX("apps.kk.drafting_wait"), true); return; }
  // The other computer's queue takes a revise but its gateway not a new message's intent (34-peer-monitoring.js kakao draft): say so instead of making an unrelated draft there.
  if (KK.pc && !KK.drafts.length) { toast(TX("apps.kk.peer_revise"), true); return; }
  const ts = x => (typeof x === "number" ? x : Date.parse(x) || 0), d = KK.drafts.slice().sort((a, b) => ts(b.created) - ts(a.created))[0];
  kkTa.value = ""; KK.typed.delete(id); kkAutosize(); kkDirectSync();
  const it = d && kkQueueItem(d);
  // A refused change puts its text back in the bar, as kkSendDirect does, unless he typed something new meanwhile.
  if (it) raAct(it, "revise", { change: text.slice(0, 500) }).then(ok => { if (!ok && KK.open === id && !kkTa.value) { kkTa.value = text; kkAutosize(); kkDirectSync(); } });
  else if (d) toast(TX("reply.act_fail"), true); else kkComposeMake(text);
  if (kkWide()) kkTa.focus();
}
async function kkSendDirect() {
  const text = kkTa.value.trim(), id = KK.open;
  if (!id || !text || KK.sending) return;
  kkTa.value = ""; KK.typed.delete(id); kkAutosize(); kkDirectSync();
  const ok = await kkSendText(text);
  if (!ok && KK.open === id && !kkTa.value) { kkTa.value = text; kkAutosize(); kkDirectSync(); }
}
async function kkSend() {
  const text = kkTa.value.trim();
  if (!KK.open || !text || KK.sending) return;
  kkAskBot(text);
}

/* ---- drafts ---- */
const kkAskOf = d => (d && d.ask && typeof d.ask.question === "string" && Array.isArray(d.ask.choices) && (d.ask.choices.length || d.ask.kind === "author" || d.ask.kind === "task") ? d.ask : null);
// The question with one button per choice: a pick makes the draft for it (one model call, then the normal 보내기 / 고치기 / 버리기 card); 직접 쓸게 forgets the question and opens the composer.
function kkAskCard() {
  const a = KK.ask, id = KK.open;
  if (!a || KK.drafting === id) return null;
  const own = async ev => {
    ev.currentTarget.disabled = true;
    try { await api(`/api/kakao/chat/${enc(id)}/ask/drop`, "POST", {}); } catch (e) { toast(e.message, true); }
    if (KK.open !== id) return;
    KK.ask = null; kkPaintFoot(); kkTa.focus();
  };
  if (a.kind) {
    const task = a.kind === "task";
    return el("div", { class: "kk-draft kk-ask", "data-kind": a.kind },
      el("div", { class: "kk-dh", text: TX(task ? "apps.kk.ask_task" : "apps.kk.ask_author") }),
      el("div", { class: "kk-dt", text: a.question }),
      ...(task ? [el("div", { class: "kk-dn", text: TX("apps.kk.ask_task_note") })] : []),
      el("div", { class: "btns kk-choices" },
        ...(task ? [] : [el("button", { class: "btn tonal", type: "button", "data-k": "known", text: TX("apps.kk.ask_known"), onclick: () => kkDraftCall({ known: true }) })]),
        el("button", { class: "btn text", type: "button", "data-k": "stop", text: TX("apps.kk.ask_stop"), onclick: own })));
  }
  return el("div", { class: "kk-draft kk-ask" },
    el("div", { class: "kk-dh", text: TX("apps.kk.choose_first") }),
    el("div", { class: "kk-dt", text: a.question }),
    el("div", { class: "btns kk-choices" },
      ...a.choices.map((c, i) => el("button", { class: "btn tonal", type: "button", "data-k": "pick", "data-i": String(i), text: c, onclick: () => kkMakeDraft(c) })),
      el("button", { class: "btn text", type: "button", "data-k": "own", text: TX("apps.kk.write_own"), onclick: own })));
}
// A draft of several KakaoTalk messages shows one bubble per message in its queue card (rqItemCard); 고치기 and 보내기 are the queue's.
const kkQueueItem = d => raItems().find(i => i.ref === d.code) || null;
function kkPaintFoot() {
  const ask = kkAskCard(), hadRv = document.activeElement && document.activeElement.classList.contains("kk-rv");
  const making = !!KK.open && KK.drafting === KK.open;
  // A new draft on its way (no card to say "고치는 중…" yet): the place where its card will be says so.
  const wait = making ? [el("div", { class: "kk-mk", role: "status", text: TX("apps.kk.making_reply") })] : [];
  const drawn = paintKeep(kkDrafts, [...(ask ? [ask] : []), ...wait, ...KK.drafts.map(kkQueueItem).filter(Boolean).map(it => rqItemCard(it, { bare: true }))], kkPaintFoot);
  // A draft the queue does not list yet (it was just made): the queue is read once more and the foot drawn again.
  const miss = KK.drafts.filter(d => !kkQueueItem(d)).map(d => d.code).join();
  if (miss && miss !== KK.raMiss) raLoad().then(kkPaintFoot);
  KK.raMiss = miss;
  kkDrafts.hidden = !kkDrafts.firstChild;
  // A draft that lands while the room is open (the owner's request came back) is brought into view: the card sits under the request bar, below the chat window.
  const codes = KK.drafts.map(d => d.code);
  if (drawn && KK.droom === KK.open && codes.some(c => !KK.dsig.includes(c))) requestAnimationFrame(() => kkDrafts.scrollIntoView({ block: "nearest" }));
  if (drawn) { KK.dsig = codes; KK.droom = KK.open; }
  if (hadRv) { const i = $(".kk-rv", kkDrafts); if (i) i.focus({ preventScroll: true }); }
  kkDraftBtn.disabled = making;
  kkPaintAuto();
  kkDraftBtn.lastChild.textContent = making ? TX("apps.kk.making") : TX("apps.kk.draft_reply");
  // The bar is the request to the assistant: the change to the waiting draft, or a new message.
  kkTa.placeholder = KK.drafts.length ? KK_REVISE : KK_ASK;
  const label = TX("apps.kk.send_req");
  kkSendBtn.setAttribute("aria-label", label); kkSendBtn.title = label;
}
// A new message the owner asked for in his own words (kkAskBot with no draft waiting); the same draft call (POST .../draft { intent }) writes it in his voice.
function kkComposeMake(intent) {
  const text = String(intent || "").replace(/\s+/g, " ").trim().slice(0, 500);
  return text ? kkDraftCall({ intent: text }) : undefined;
}
// Drafts are made only on demand (or by a room's 자동 초안): the request starts it, and the kakao_draft event for this room says it is done.
function kkMakeDraft(choice) { return kkDraftCall(choice ? { choice } : {}); }
async function kkDraftCall(body) {
  const id = KK.open;
  if (!id || KK.drafting === id) return;
  KK.drafting = id;
  kkPaintFoot();
  clearTimeout(KK.draftT);
  KK.draftT = setTimeout(() => { if (KK.drafting === id) { KK.drafting = ""; kkPaintFoot(); toast(TX("apps.kk.draft_late"), true); } }, 120000);
  try {
    const r = await api(`/api/kakao/chat/${enc(id)}/draft`, "POST", body);
    if (r && typeof r.error === "string" && r.error) throw new Error(r.error);
  } catch (e) {
    clearTimeout(KK.draftT);
    if (KK.drafting === id) KK.drafting = "";
    kkPaintFoot();
    toast(e.message, true);
  }
}

/* ---- live ---- */
// The newest line of one room, from the hub (logId, preview, time, unread): a room row follows the database without re-reading the whole list.
async function kkRoomLatest(chatId) {
  if (!kkRoom(chatId)) { kkLoadRooms(); return; }
  try {
    const d = await api(`/api/kakao/rooms/${enc(chatId)}/latest`);
    if (KK.vis) kkSetRow(chatId, d);
  } catch { kkLoadRooms(); }
}
function kkSetRow(chatId, d) {
  const r = kkRoom(chatId);
  if (!r || !d) return;
  if (typeof d.text === "string" && d.text) r.hint = d.text;
  if (d.at) r.lastAt = d.at;
  if (typeof d.unread === "number") r.unread = d.unread;
  kkPaintRooms();
}
// The event stream (99-boot.js): ids only, so the bodies are fetched here.
function kkLive(e) {
  if (e.kind === "kakao_draft") rqSoon();   // the 답장 대기 screen (30-replies.js) reads this computer's drafts again
  if (KK.pc) return;   // the stream is this computer's; a peer's room is refreshed by the timer
  if (e.kind === "kakao_draft" && KK.drafting === e.chatId) {
    KK.drafting = ""; clearTimeout(KK.draftT);
    if (KK.vis && e.chatId === KK.open) {
      kkPaintFoot();
      if (typeof e.error === "string" && e.error) toast(e.error, true);
    }
  }
  if (e.kind === "kakao_read") { if (KK.vis && e.chatId === KK.open) kkReads(); return; }
  if (e.kind === "kakao_rooms" || e.kind === "kakao_unreplied") { if (KK.vis || current === "chat") kkLoadRooms(); kkIntgSoon(); return; }
  kkIntgSoon();
  if (!KK.vis) return;
  const open = e.chatId === KK.open;
  if (e.kind === "kakao") { if (open) kkTail(); else kkRoomLatest(e.chatId); }
  else if (e.kind === "kakao_draft" && open) kkTail();
}
// A peer's room gets no stream events here (the stream is this computer's): while it is open, ask its owner for the room's newest logId every ~2 s
// (GET .../head: one small read, none while the owner's database files do not change) and fetch rows only when that moved. An owner without /head: tail directly.
const KK_PEER_MS = 2000;
async function kkPeerPoll() {
  const id = KK.open;
  if (!KK.pc || !KK.vis || !id || KK.loading || KK.roomErr || KK.peerBusy || document.visibilityState !== "visible") return;
  KK.peerBusy = true;
  try {
    const d = await api(`/api/kakao/chat/${enc(id)}/head`);
    if (KK.open !== id) return;
    const head = d && d.logId ? String(d.logId) : "", last = KK.msgs.length ? KK.msgs[KK.msgs.length - 1].logId : "";
    if (head && `${id}:${head}` !== KK.peerHead && (!last || kkGt(head, last))) await kkTail();
    if (KK.open === id) KK.peerHead = `${id}:${head}`;
  } catch { await kkTail(); } finally { KK.peerBusy = false; }
}
// After a stream reconnect or coming back to the page: ask again.
function kkResync() { if (!KK.vis) return; kkLoadRooms(); kkTail(); kkReads(); kkMaybeRead(); }
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") kkResync(); });

/* ---- the 모니터링 item ---- */
// renderMonitoring (30-monitoring.js): `item` = the kakao item is the selected one; `shown` = its pane is on screen (not behind the phone's list).
function kkMode(item, shown, pc) {
  if (KK.vis && (KK.pc ? KK.pc.url : "") !== (pc ? pc.url : "")) {   // the other computer's rooms: start from an empty pane
    Object.assign(KK, { vis: false, open: "", rooms: [], loaded: false, failed: false, error: "", roomErr: "", room: null, msgs: [], drafts: [], ask: null, sends: [], rseq: KK.rseq + 1 });
    if (KK.adding) KK.adding.close();
    KK.seq++; clearInterval(KK.timer); clearInterval(KK.peerT);
  }
  KK.pc = item ? pc || null : null;
  $("#v-monitoring").classList.toggle("kk-on", !!shown);
  kkPane.hidden = !shown;
  if (!shown) kkPane.classList.remove("chat-open");
  if (shown && !KK.vis) {
    const cached = KK.cache.get(kkCacheKey(KK.pc));
    if (cached && cached.loaded && !KK.loaded) {
      Object.assign(KK, { on: cached.on, error: cached.error, rooms: cached.rooms, loaded: true, failed: cached.failed });
    }
    KK.vis = true; KK.open = ""; KK.drafting = ""; clearTimeout(KK.draftT); KK.seq++;
    const want = KK.wantOpen;
    if (want && KK.loaded && kkRoom(want)) { KK.wantOpen = ""; kkOpen(want); }
    else { kkPaintAll(); kkLoadRooms(); }
    clearInterval(KK.timer);
    KK.timer = setInterval(() => { if (document.visibilityState === "visible") kkResync(); }, 60000);
    clearInterval(KK.peerT);
    if (KK.pc) KK.peerT = setInterval(kkPeerPoll, KK_PEER_MS);
  } else if (!shown && KK.vis) {
    KK.vis = false; KK.open = ""; KK.seq++; clearInterval(KK.timer); clearInterval(KK.peerT);
  }
  bkKkSync();
}
