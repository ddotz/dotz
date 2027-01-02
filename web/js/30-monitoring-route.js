/* ---------- monitoring: how the screen is left ---------- */
// 모니터링's 뒤로 closes what is open on the screen before it leaves it, in this order: the app settings pane (32-app-settings.js),
// the reply sheet in its pane (30-replies.js), an open KakaoTalk room (30-kakao.js), an open comment or DM thread
// (30-monitoring-comments.js), then a mailbox settings page (30-mailboxes-set.js). Each closer checks it is on 모니터링 itself.
function monBack() { return (typeof cnBack === "function" && cnBack()) || asBack() || rqBack() || (typeof kkBack === "function" && kkBack()) || cmBack() || mxsBack(); }
// 모니터링 opening, or a conversation opening inside it (13-data.js chatEnter): the list is drawn and its reads refreshed when stale.
// A conversation reads the app list kept fresh already; the read it sends asks again, so it asks only before the first one.
function monChunkReady() {
  if (globalThis.__mxPend && APP_CHUNKS_READY.has("mail-views")) {
    const pend = globalThis.__mxPend; delete globalThis.__mxPend;
    mxRouteSet(pend);
  }
  if (MON.sel && typeof monNavSync === "function") monNavSync(MON.sel);
  monDirty(true);
  if (current === "monitoring") renderMonitoring();
  else if (current === "chat" && typeof monCtx !== "undefined" && monCtx) {
    if (typeof convChrome === "function") convChrome();
    asSync(); asBarSync();
    if (typeof tlResetState === "function") tlResetState();
    renderAll(true);
  }
}
function monEnsureChunks() {
  if (typeof APP_CHUNKS_READY === "undefined" || typeof loadChunk !== "function") return;
  if (!APP_CHUNKS_READY.has("monitoring")) loadChunk("monitoring").then(monChunkReady, e => console.warn(e));
  else if (globalThis.__mxPend && APP_CHUNKS_READY.has("mail-views")) { const pend = globalThis.__mxPend; delete globalThis.__mxPend; mxRouteSet(pend); }
}
function monEnter() {
  monEnsureChunks();
  renderMonitoring(); if (NM.other && typeof rvmAsk === "function") rvmAsk(relayCur(), true); if (!monitorsFresh()) loadMonitors(); if (!noticesFresh()) loadNotices(); if (current === "monitoring" || !INTG.loaded) loadIntegrations();
}
// The routes behind 모니터링 (32-history-nav.js routeChain): an open item sits on the list, a mailbox settings screen on its box (30-mailboxes-set.js mxChain).
function monChain(hash) { return !MON.list ? ["home", "monitoring", ...mxChain(hash)] : ["home", hash]; }
screenHooks("monitoring", { back: monBack, enter: monEnter, chain: monChain, conv: monConvOf, aim: monRoute, hash: monHash });

/* ---------- monitoring: the address ---------- */
// A route: { list, sel, mx?, c? }. list: the list is on screen; sel: the open item's key; mx: what a mail item's address names, its account, box and
// screen ({ scr } alone when it names none: the item opens as it was); c: the conversation a `c:<target>` address opens inside 모니터링 (go() in 05-command-palette.js).
// The address: `monitoring`, `monitoring/<item>`, and after a mail item `/<account>/<box>` and `/set` or `/new` (30-mailboxes-set.js); the box is encoded twice
// so a name with a slash stays one part.
const MON_MAIL = /^((?:p:[^|]+\|)?i:[^/]+)(?:\/([^/]*)\/([^/]*)(?:\/([^/]*))?)?$/;
// Reads an address target and changes nothing. Any mail instance opens the one mail item (30-mailboxes.js mxKeyOf); an instance that is not that item's key
// opens it on its own account.
function monParse(tgt) {
  const t = tgt || "", m = MON_MAIL.exec(t);
  if (!m) return !t || t === "list" ? { list: true, sel: "" } : t.startsWith("c:") ? { list: false, sel: t, c: t.slice(2) } : { list: false, sel: t };
  const isPeer = m[1].startsWith("p:");
  const sel = isPeer ? (typeof mxPeerKeyOf === "function" ? mxPeerKeyOf(m[1]) : m[1]) : mxKeyOf(m[1].slice(2)), scr = m[4] === "set" || m[4] === "new" ? m[4] : "";
  const peerAcct = () => { const sep = m[1].indexOf("|i:"), url = m[1].slice(2, sep), inst = m[1].slice(sep + 3), p = PQ.list.find(x => x && x.url === url); return p ? pqApp(inst, pqPcOf(p)) : inst; };
  return { list: false, sel, mx: m[2] !== undefined ? { acct: mxDec(m[2]), box: mxDec(m[3]), scr } : sel !== m[1] ? { acct: isPeer ? peerAcct() : m[1].slice(2), box: "all", scr } : { scr } };
}
// The conversation a `monitoring/c:<target>` address opens inside 모니터링 (go()'s conv hook).
function monConvOf(tgt) { return monParse(tgt).c; }
// Opens what a route says; MX's part goes through its own setter (30-mailboxes.js mxRouteSet).
function monApply(r) {
  MON.miss = false;
  if (r.mx) mxRouteSet(r.mx);
  if (r.list) { MON.list = true; return; }
  if (r.sel !== MON.sel) { MON.filter = "all"; MON.mailQ = ""; MON.open.clear(); MON.more.clear(); }   // another item: its list starts whole and folded
  MON.autoArmed = false; MON.olderBusy = false;
  MON.sel = r.sel; MON.list = false;
  if (typeof monNavSync === "function") monNavSync(r.sel);
}
function monHashOf(r) {
  if (r.list || !r.sel) return "monitoring";
  const x = r.mx;
  return `monitoring/${enc(r.sel)}${x && (x.acct !== "all" || x.box !== "all" || x.scr) ? `/${enc(x.acct)}/${enc(enc(x.box))}${x.scr ? `/${x.scr}` : ""}` : ""}`;
}
// go("monitoring", key) opens that item; without one the list shows (the aim hook: read before current changes).
function monRoute(tgt) { if (typeof monEnsureChunks === "function") monEnsureChunks(); pqOpen(); monApply(monParse(tgt)); }
function monHash() { return monHashOf({ list: MON.list, sel: MON.sel, mx: MON.sel === MX.key || (MX.it && MX.it.key === MON.sel) ? MX : null }); }

/* ---------- monitoring: what other files change on the screen ---------- */
// Every file outside 모니터링 that changes what the screen shows asks for its redraw here: the next paint is not skipped as unchanged (side: the list beside the item is drawn again too).
function monDirty(side) { MON.sig = ""; if (side) MON.side = ""; monSchedule(); }
// The same for a caller that draws or schedules the paint itself.
function monSigReset(side) { MON.sig = ""; if (side) MON.side = ""; }
// Drawn now, not on the next frame: a sheet that takes the focus (30-triage.js), a tab whose rows swap in a motion (30-replies.js).
function monRenderNow() { MON.sig = ""; renderMonitoring(); }
// 답장 대기 draws its own screen (30-replies.js rqScreen) and records what it drew, so the next paint is skipped while nothing changed.
function monDrawn(sig, key) { MON.sig = sig; MON.shown = key; }
// A box picked beside an open mail (30-mailboxes.js mxBox): its list is drawn again from the top.
function monFromTop() { MON.sig = ""; MON.tlTop = 0; }
// A conversation opened inside 모니터링 (go() in 05-command-palette.js) sits on its item, which is open behind it.
function monConvIn(t) { const k = monItemOf(t); if (k) { MON.sel = k; if (typeof monNavSync === "function") monNavSync(k); } MON.list = false; }
// The open item follows its conversation (31-conversations.js) or a schedule renamed in its pane (32-app-settings.js asPaneFollow).
function monSelSet(k) { MON.sel = k; }
// The mail list's landing and its filters (30-monitoring-mail.js mailLand, mailFilterBar).
function monMailLand(key) { MON.land = key; }
function monMailFilter(k) { MON.mailFilter = k; }
function monMailIn(k) { MON.mailIn = k; }
function monMailQ(q) { MON.mailQ = String(q || ""); }
// A jump to a notice (30-notices.js monOpen): the notice it is reaching (fresh: the item's list whole and drawn again), then the row it lit for ms.
function monWant(id, fresh) { MON.want = id; if (fresh) { MON.filter = "all"; MON.sig = ""; } }
function monLit(id, ms) { MON.hl = id; MON.hlUntil = Date.now() + ms; }
