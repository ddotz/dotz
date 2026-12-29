/* ---------- decisions and notices: the data behind 홈's 답변 필요 / 알림 / 작업내역 cards and the decision sheet ---------- */
// Data: GET /api/notices, POST /api/notices/read, POST /api/notices/:id/answer; live frames {kind:"notice"} / {kind:"notice_read"} from the event stream
// (routed here by 99-boot.js, never into the chat timeline or the corner toasts). There is no notice list screen: 알림 and 작업내역 are their own
// conversations (chat list), 모니터링 is its own screen (30-monitoring.js); what waits on the owner shows on 홈 and in the decision sheet below.
const ntTabOf = n => n.kind === "worklog" ? "worklog" : n.kind === "watch" ? "watch" : "alert";
const NT = { items: [], unread: 0, loaded: false, failed: false, gone: new Set(), mut: 0, at: 0 };   // gone: event times of 알림 messages whose notice was dismissed (GET /api/notices gone)
// The 홈 알림 card lists alerts only: a reply in a conversation or a session's report (kind message / result) is not a notice there; it is
// unread in its own conversation, which the 채팅 tab and the session list lead to (owner 2026-10-23).
const ntHomeAlert = n => ntTabOf(n) === "alert" && n.kind !== "message" && n.kind !== "result";

const ntAt = n => Date.parse(n.updated || n.ts) || 0;
const ntTime = t => kstDay(t) === kstDay(Date.now()) ? kstHM(t) : `${dayLabel(t)} ${kstHM(t)}`;
const ntWhen = n => ntTime(n.updated || n.ts);
// Row text is plain: markdown marks (links, headings, bullets, emphasis, code) are dropped.
const NT_QUOTED = new Set(), ntPlain = s => plainTable(NT_QUOTED.has(s) ? peerMsgLine(s) : noticeKo(peerMsgLine(s), NK))
  .replace(/!?\[([^\]]*)\]\((?:[^\r\n()<>]|\([^\r\n()<>]*\))*\)/g, "$1")
  .replace(/^\s{0,3}(?:#{1,6}|>|-#|[-*+]|\d+\.)\s+/gm, "")
  .replace(/\*+|~~|`+/g, "")
  .replace(/^\s*결정\s*[:：]\s*/gm, "")
  .replace(/(^|\s)_+([^_\s][^_]*)_+(?=\s|$)/g, "$1$2")
  .replace(/\s+/g, " ").trim();

// Phone: the count is part of the chat tab badge.
function ntPaint() {
  askNotes();
  monAttnSoon();
  convSchedule();
  paintAttn();
  if (current === "monitoring") monSchedule();
  if (current === "notices") nscSchedule();
}

// A watch's report carries its monitor's name as the title; a schedule whose text is a command line never shows it (30-monitoring.js monHuman / monTitle).
function ntClean(n) {
  if (n && n.kind === "watch" && typeof n.title === "string" && MON_CMD.test(n.title)) {
    const m = NM.items.find(x => monNames(x).includes(n.title));
    n.title = m ? monTitle(m) : monClean(n.title) || TX("mon.kind.schedule");
  }
  if (ntQuotes(n)) NT_QUOTED.add(n.title);
  return ntHoldView(n);
}
let ntLoads = 0, ntWant = null;   // reads on their way; the unread count /api/state gave while one was out (ntSync)
async function loadNotices() {
  ntLoads++;
  try {
    // The hub keeps 300 (hub/notices.ts NOTICE_CAP) and lists open decisions, then unread, then newest: reading only 100 left a busy day's
    // reports out of 감시 소식 and the monitors' counts. The lists page what they draw, so the whole set is cheap to hold.
    const m = NT.mut;
    const r = await api("/api/notices?limit=300");
    // A dismiss that landed while this list was on its way makes it stale (it would bring the alert back): read it again.
    if (NT.mut !== m) return loadNotices();
    NT.items = (Array.isArray(r.items) ? r.items : []).map(ntClean);
    NT.unread = r.unread | 0; NT.loaded = true; NT.failed = false; NT.at = Date.now();
    if (Array.isArray(r.gone)) NT.gone = new Set(r.gone);
  } catch { NT.failed = !NT.loaded; } finally { ntLoads--; }
  // A read already out may have left before the count moved: when its answer still disagrees with the state's count, read again.
  if (!ntLoads && ntWant != null) { const want = ntWant; ntWant = null; if (want !== NT.unread) loadNotices(); }
  ntPaint();
  homeSoon();
  syncInlineChoices();
  snapHomeSoon();
  ntAlertMarks();
  convReadSoon();
}

// 모니터링 opened again soon after: the list (300 notices, about 300 KB) stands; the stream keeps it live and ntSync catches a missed frame.
const NOTICES_FRESH_MS = 60000;
const noticesFresh = () => NT.loaded && Date.now() - NT.at < NOTICES_FRESH_MS;
// /api/state carries notices_unread: a count that disagrees with ours means a frame was missed, so refetch.
function ntSync(s) {
  if (!s) return;
  const lanes = (s.lanes || []).map(l => `${l.name}\t${laneProject(l)}`).join("\n");
  if (lanes !== NT.lanes) { NT.lanes = lanes; ntPaint(); ntSheetPaint(); }
  if (typeof s.notices_unread !== "number" || s.notices_unread === NT.unread) return;
  NT.unread = s.notices_unread; ntPaint();
  if (ntLoads) ntWant = s.notices_unread; else loadNotices();
}

// A decision answered or dismissed (here, on another device or by the bot): its "답변이 필요해요" toast and this device's notification go at once
// (owner 2026-10-28: a finished item still saying it needs checking is confusing). The hub also takes the notification back on other devices (hub/push.ts).
function ntHandled(id) {
  for (const s of document.querySelectorAll(".snack[data-nid]")) if (s.dataset.nid === String(id)) s.remove();
  closePushTags([`decision:${id}`]);
}
function closePushTags(tags) {
  if (!("serviceWorker" in navigator) || !tags.length) return;
  navigator.serviceWorker.ready.then(r => r.getNotifications()).then(ns => { for (const n of ns) if (tags.includes(n.tag)) n.close(); }).catch(e => console.warn(`notifications not closed: ${e.message}`));
}
function noticeLive(e) {
  if (e.kind === "notice" && e.item && e.item.id != null) {
    ntClean(e.item);
    raCardNotice(e.item);
    const i = NT.items.findIndex(x => x.id === e.item.id), wasOpen = i >= 0 && ntOpenDec(NT.items[i]);
    if (e.item.dismissed) { if (i >= 0) NT.items.splice(i, 1); }
    else if (i < 0) NT.items.push(e.item); else NT.items[i] = e.item;
    if (ntOpenDec(e.item) && !wasOpen) dcForget(e.item.decision.to, e.item.id);
    if (i < 0 && ntOpenDec(e.item) && NT.loaded && dkFollowOn(e.item)) { /* opened as the next card */ }
    else if (i < 0 && ntOpenDec(e.item) && NT.loaded) {
      toast(TX("decision.needs_reply"), false, { label: TX("decision.open"), onclick: () => noticeOpenId(e.item.id) }, 8000);
      const s = document.querySelector(".snack:last-of-type");
      if (s) s.dataset.nid = String(e.item.id);
    }
    if (!ntOpenDec(e.item) || e.item.dismissed) ntHandled(e.item.id);
    // The dock's row for a card pushed up this conversation (10-decision-card.js dcPointer) follows it; an open sheet is left alone, since a
    // repaint would drop the change it is making (its 받는이 edit) and the sheet's own update path repaints it. Any decision of this conversation:
    // a block of a several-draft card settles without `draft` when its draft is sent from 모니터링, and the docked card drops it here.
    if (ntIsDec(e.item) && e.item.decision.to === target && !DK.h) paintDecision();
    if (e.item.kind === "watch") monitorsLive();
    convReadSoon();
  } else if (e.kind === "notice_dismiss") {
    ntHandled(e.id);
    const g = NT.items.find(x => x.id === e.id);
    if (g && g.at && (g.src || g.open) === "alert") NT.gone.add(g.at);
    ntRemove(e.id);
    NT.mut++;
    ntAlertMarks();
  } else if (e.kind === "notice_read") {
    const ids = new Set(e.ids || []);
    for (const n of NT.items) if (ids.has(n.id)) n.read = true;   // the hub names the ids it read (never "all"): what waits on the owner stays unread
  }
  if (typeof e.unread === "number") NT.unread = e.unread;
  ntPaint();
  ntSheetPaint();
  if (current === "home" && typeof hubSync === "function") hubSync();
  homeSoon();
  syncInlineChoices();
}

// Returns the hub's answer (an object), or null after showing the failure.
async function ntMarkRead(body) {
  try {
    const r = await api("/api/notices/read", "POST", body);
    if (r && typeof r.unread === "number") { NT.unread = r.unread; ntPaint(); }
    return r || {};
  } catch (err) { toast(err.message, true); loadNotices(); return null; }
}

// A tapped push: open its notice, or its conversation at the message it is about (loaded first when the stream missed it).
async function pushOpen(hash, at, nid) {
  const p = parseHash(hash), t = p.t || MAIN;
  if (p.view === "settings" && nid) {
    if (!ntById(nid)) await loadNotices();
    const u = ntById(nid);
    if (u) return noticeOpen(u);
  }
  if (!at || p.view !== "chat") { go(p.view, p.t); return ""; }
  const find = () => (NT.loaded && ntById(nid)) || ntMsgFor(t, at);
  if (!find()) await loadNotices();   // a cold start, or a page that slept through it: the notice decides where this lands (a monitor's row, a failure's sheet)
  const n = find(), nAt = n ? { ...n, at } : null;
  if (!n && t === "alert") { go("notices"); return "no-notice"; }   // no notice behind it: the 알림 screen, not the record conversation
  return noticeOpen(nAt && ["message", "session", "worklog", "schedule", "app"].includes(noticeKindAction(nAt)) ? nAt : n || { kind: "message", tone: "", src: t, open: t, at });
}

/* ---- one handler for every notice entry point ---- */
// The corner toast, a tapped push, a row of 답변 필요, a row of the 홈 notice cards and a message tapped in the 알림 / 작업내역 conversations all end in
// noticeOpen: the item opens by the kind of thing it links to, never by where it was tapped.
//   sheet    a decision notice (hub/notices.ts kind "decision")           -> its conversation at the asking message, the decision sheet over it
//   ask      an [ask] message whose question still waits                    -> the same, with the sheet while the question waits
//   detail   a failure alert                                                -> the 알림 message, a detail sheet over it
//   session  a session's report                                             -> that session, on the report
//   worklog  a 작업내역 post                                                 -> 작업내역, on that item
//   monitor  a 모니터링 notice (a watch or schedule report)              -> 모니터링, on that report's row in its monitor, app or 감시 소식
//   message  anything else (plain message, result, a mail)                 -> the conversation, on that message
// `here`: tapped on the message itself (the 알림 / 작업내역 timeline), so the sheet opens without moving the list under it.
function noticeKindAction(n, mons = NM.items) {
  if (ntIsDec(n) || ntTapDec(n)) return "sheet";
  if (n.tone === "ask") return "ask";
  if (n.nk === "ledger" || (typeof ledgerHasItems === "function" && ledgerHasItems(n.ledger)) || n.nk === "order" || (typeof orderHasCard === "function" && orderHasCard(n.order))) return "detail";
  if (n.kind === "alert" && (n.tone === "fail" || ntLoginOf(n))) return "detail";
  if (ntIsSched(n)) return "schedule";
  if (String(n.src || n.open || "").startsWith("mail:")) return "message";   // a new mail is a watch-kind notice, but it has its own conversation
  if (n.kind === "result" || String(n.src || n.open || "").startsWith("lane:")) return "session";
  if (String(n.src || n.open || "").startsWith("settings:")) return "app";   // a monitor's or app's settings conversation: it lives in 모니터링, not in 채팅
  if ((n.src || n.open) === "settings") return "settings";   // an account / update alert: 설정
  if (n.kind === "worklog") return "worklog";
  if (n.kind === "watch") return "monitor";
  return "message";
}
async function noticeOpen(n, here = false) {
  if (!n) return;
  const a = noticeKindAction(n);
  if (a === "detail" || a === "session" || a === "schedule" || a === "monitor" || a === "settings" || a === "app") ntRead(n);   // no chat view follows these, so nothing else would mark them seen
  switch (a) {
    case "sheet": {
      const d = ntTapDec(n) || n;
      if (!here) ntUnder(d);
      return noticeSheetOpen(n.pc ? n : d.id);   // a peer's question is not in NT: the notice itself
    }
    case "ask":
      if (!here) ntUnder(n);
      if ((await ntAskSheet(n)) || !here) return;
      return ntJump(n);   // answered or gone: the conversation
    case "detail":
      if (!here) ntUnder(n);
      return ntDetailOpen(n);
    case "session": return ntJump(n);
    case "schedule": return ntJump(n);
    case "monitor": return monOpen(n);
    case "app": return ntJump(n);   // a monitor's or app's settings conversation opens inside 모니터링 (go)
    case "settings": return void go("update");
    default: return ntJump(n);
  }
}
// `quiet`: a page load, not a tap, asked (?n=): a stale link just stays on the route it loaded. `hash`, `at`: where its push pointed, the landing when the notice is gone.
async function noticeOpenId(id, quiet, hash, at, nid = "") {
  let n = ntById(id);
  if (!n) { await loadNotices(); n = ntById(id); }
  if (!n && at) return pushOpen(hash, at, nid);
  if (!n) { if (!quiet) toast(TX("conv.nt.handled")); return "notice-gone"; }
  return noticeOpen(n);
}
function ntRead(n) {
  if (!n.id || n.read || ntNeeds(n) || ntLaterTwin(n) || !ntById(n.id)) return;
  n.read = true; ntReadDown(1); ntPaint(); homeSoon();
  ntMarkRead({ ids: [n.id] });
}
const ntSeenUnread = t => NT.items.filter(n => !!n.id && !n.pc && !n.read && !n.dismissed && !!n.at && (n.kind === "result" || n.kind === "worklog") && !ntNeeds(n) && (n.msg === t || n.src === t || n.open === t));
const NT_SEEN_SENT = new Set();
function ntSeen(n, t) {
  const k = `${n.id}|${n.at}`;
  if (NT_SEEN_SENT.has(k)) return;
  NT_SEEN_SENT.add(k);
  n.read = true; ntReadDown(1); ntPaint(); homeSoon();
  api("/api/notices/seen", "POST", { target: t, ts: n.at }).then(r => { ntUnreadSet(r && r.unread); if (!r || !r.read) loadNotices(); }, () => loadNotices());
}
// The unread count: k read here before the hub answers, k put back when that read failed, the hub's own count when its answer carries one.
const ntReadDown = k => { NT.unread = Math.max(0, NT.unread - k); };
const ntReadUndo = k => { NT.unread += k; };
const ntUnreadSet = unread => { if (typeof unread === "number") NT.unread = unread; };
// The home snapshot's notices (13-snapshot.js), until the list itself arrives.
const ntSeed = (items, unread) => { NT.items = items; NT.unread = unread; };
function ntRemove(id, unread) {
  NT.items = NT.items.filter(x => String(x.id) !== String(id));
  ntUnreadSet(unread);
}
// Dismissed here: its alert message stays out (gone) and a list already on its way is read again (mut).
function ntDismissed(n, unread) {
  ntRemove(n.id, unread);
  NT.mut++;
  if (n.at) NT.gone.add(n.at);
}
function ntUndismissed(n) {
  NT.mut++;
  if (n.at) NT.gone.delete(n.at);
}
// The stored notice of a message (its decision first), by conversation and event time; a 작업내역 line of a session is stored under the session, so time alone is the fallback.
const ntMsgFor = (src, at) => NT.items.find(x => ntIsDec(x) && x.decision.to === src && x.decision.reply_to === at)
  || NT.items.find(x => (x.src || x.open) === src && x.at === at) || NT.items.find(x => x.at === at) || null;
// A conversation event (toast, a message of the 알림 / 작업내역 conversations) as a notice: the stored one, else one drawn from the event itself.
function ntOfEvent(e) {
  const own = e.kind === "out" && (e.target === "alert" || e.target === "worklog") ? e.target : "";
  const lane = e.kind === "lane_report" ? String(e.lane || "") : "";
  const src = e.ask && e.target ? e.target : own || (lane ? `lane:${lane}` : e.open || MAIN);
  const real = ntMsgFor(src, e.ts);
  if (real) return real;
  const p = parseTone(noHandoff(peerMsgLine(e.text)), true);
  return { id: "", kind: own === "alert" ? "alert" : own === "worklog" ? "worklog" : lane ? "result" : "message", tone: e.ask ? "ask" : own || lane ? p.tone : "",
    title: e.title || (own === "alert" ? TX("common.alerts") : own === "worklog" ? TX("conv.worklog") : lane ? TX("conv.session_named", { name: lane }) : botName), text: p.text, src, open: src, at: e.ts, ts: e.ts };
}
// A 모니터링 report: its screen, on its own row. MON.want makes the draw reach that row (unfolded, whatever page and group it is in); the draw is synchronous inside
// go(). KakaoTalk and comments draw their own rooms, not report rows, so those land on the app's pane (a report naming a Kakao room opens that room).
async function monOpen(n) {
  const seq = ++ntJumpSeq;
  await Promise.all([NM.loaded || loadMonitors(), INTG.loaded || loadIntegrations()]);
  if (seq !== ntJumpSeq) return;
  const key = monKeyOf(n);
  monWant(String(n.id || ""), true);
  go("monitoring", key);
  monWant("");
  const it = monItems().find(i => i.key === key);
  if (it && kkItem(it)) { if (n.item && n.item.app === "kakao") loadChunk("kakao").then(() => kkOpen(n.item.id)); return; }
  if (it && typeof cmAppOf === "function" && cmAppOf(key)) return;
  const row = n.id ? monRowOf(n.id) : null;
  if (!row) { toast(TX("conv.nt.no_news")); return; }
  row.scrollIntoView({ block: "center" });
  ntFlash(row);
  monLit(String(n.id), 2300);
}
// A message tapped in the 알림 / 작업내역 conversations opens like its notice does (capture phase: the choice rows inside it do not answer in place there).
// A file row (.fatt, a plain element so its name can be selected: 15-attachments.js fileChipRow) keeps its own job: it opens the file.
timeline.addEventListener("click", ev => {
  if (current !== "chat" || !isFixedT(target) || !(ev.target instanceof Element)) return;
  const m = ev.target.closest(".bm[data-ts]");
  if (!m || !tl.contains(m) || m.matches(".wl-row[role=button]") || ev.target.closest("a, summary, details[open] pre, input, textarea, button:not(.dcm-row), .fatt, .dq-p") || getSelection().toString()) return;
  const e = ts(target).msgs.find(x => x.ts === m.dataset.ts);
  if (!e) return;
  ev.stopPropagation(); ev.preventDefault();
  noticeOpen(ntOfEvent(e), true);
}, true);

/* ---- the 알림 conversation is the record behind the 알림 screen (31-notices-screen.js): a message of it is reached from a row and has no reading or deleting of its own ---- */
// A notification that arrives while this conversation is open eases in, and a message whose notice was dismissed stays hidden. The first draw, a redraw and older messages loaded above move nothing:
// only a row that was not there and is newer than the newest one drawn before is new.
const NT_SEEN = new Set();
let ntNewest = "";
function ntAlertMarks() {
  if (current !== "chat" || target !== "alert") { NT_SEEN.clear(); NT_SEEN.seeded = false; ntNewest = ""; return; }
  const rows = [...tl.querySelectorAll(":scope > [data-ts]")], fresh = rows.length ? freshKeys(NT_SEEN, rows.map(r => r.dataset.ts)) : new Set(), was = ntNewest;
  for (const r of rows) if (r.dataset.ts > ntNewest) ntNewest = r.dataset.ts;
  for (const row of rows) {
    if (fresh.has(row.dataset.ts) && row.dataset.ts > was && was) motionIn(row, "rise");
    if (NT.gone.has(row.dataset.ts)) { row.hidden = true; continue; }
  }
}
new MutationObserver(() => { ntAlertMarks(); askNotes(); }).observe(tl, { childList: true });

/* ---- decision sheet: the docked decision card (10-decision-card.js) over the current screen ---- */
// Same card and same answer path as the one above the composer, for the conversation the notice came from; no navigation, no scroll.
const DK = { h: null, node: null, box: null, dc: null, seq: 0, timer: 0, nid: "", ign: "" };   // ign: the notice its x (무시) ignores
function dkClose(restore = true) {
  ++DK.seq; clearTimeout(DK.timer); DK.timer = 0;
  if (DK.h) DK.h.close(restore);
}
function dkPaint() {
  if (!DK.node) return;
  let dc = DK.dc;
  if (DK.nid) {   // a draft sheet follows its own notice, whose draft (받는이·참조) may have changed since it opened
    const n = ntById(DK.nid), rv = n ? ntRevising(n) : null;
    if (n && ntOpenDec(n) && n.decision.draft && RA.items.has(n.decision.draft.ref) && !DC.st[dc.key] && !DC.edit[dc.key]) { dkClose(false); ntDraftSheet(n); return; }   // the queue came to hold this draft after the sheet opened (its first read was on the way): its one card takes the sheet's place, unless he is answering here
    if (n && n.decision?.draft) { DK.dc = { ...DK.dc, draft: { ...n.decision.draft, ...(n.decision.hash ? { hash: n.decision.hash } : {}) } }; dc = DK.dc; }
    if (rv) {   // 고치기 was answered: the sheet keeps the old draft with 고치는 중… until the new one lands, then shows that one
      const nx = ntSuccessor(n);
      if (nx && ntOpenDec(nx)) { ntDraftSheet(nx); return; }
      if (nx) { dkClose(false); return; }
      if (!DC.picks[dc.key]) dcMarkSent(dc.key, rv);
    } else if (DC.st[dc.key] !== "undo" && DC.st[dc.key] !== "sending" && (!n || !ntOpenDec(n))) { const answered = !!n && ntIsDec(n) && !ntIgnoredDec(n); dkClose(false); if (answered) dkNext(n); return; }
  } else {
    dc = decisionOf(DK.dc.t);
    if (!dc || dc.sig !== DK.dc.sig) { dkClose(false); return; }   // answered, here or elsewhere
    DK.dc = { ...dc, close: dkClose, ignore: DK.dc.ignore };
  }
  const picks = DC.picks[dc.key] || [], step = DC.step[dc.key] ?? Math.max(0, dc.blocks.findIndex((_, i) => !picks[i]));
  const sig = dcSig(dc, picks, step);
  if (DK.box.dataset.sig !== sig) { DK.box.dataset.key = dc.key; renderDecision(DK.box, DK.dc, picks, step); DK.box.dataset.sig = sig; }
  if (DC.st[dc.key] === "sent" && !DK.timer && !(dc.draft && dcStText(dc, "sent") === TX("decision.pending.revise"))) DK.timer = setTimeout(() => { dkClose(false); toast(TX("conv.nt.sent")); }, 900);
}
// Several cards in one conversation are answered one after another (2026-10-31: "차례로 보여줘야지", "마지막 카드 어디?"): once a draft card
// is answered, the next open draft card of the same conversation opens in its place, at once when it is already there, else when it
// arrives within DK_FOLLOW_MS (the bot posts it in its answer turn, or the hub's queue posts the next held one).
const DK_FOLLOW_MS = 3 * 60000;
let dkFollow = null;   // { to, until }
function dkNext(n) {
  const nx = ntDecisions().filter(x => x.id !== n.id && x.decision.draft && x.decision.to === n.decision.to).sort((a, b) => ntAt(a) - ntAt(b))[0];
  if (nx) { toast(TX("conv.nt.sent_next_card")); ntDraftSheet(nx); return; }
  dkFollow = { to: n.decision.to, until: Date.now() + DK_FOLLOW_MS };
  toast(draftIsLast(n.text) ? TX("conv.nt.sent_last_card") : TX("conv.nt.sent"));
}
// A new open draft card in the conversation whose card was just answered: it opens unless another sheet is up. True when it opened.
function dkFollowOn(item) {
  const f = dkFollow;
  if (!f || Date.now() > f.until || !item.decision.draft || item.decision.to !== f.to || DK.h || NS.h) return false;
  dkFollow = null;
  ntDraftSheet(item);
  return true;
}
function dkOpen(dc, draft, nid, ign) {
  dkClose(false);
  DK.nid = nid || "";
  const waits = !!ign && !!ign.id && ntNeeds(ign) && !ntLoginCard(ign);
  DK.ign = waits ? String(ign.id) : "";
  DK.dc = { ...dc, close: dkClose, draft: draft || null, ignore: waits ? () => ntIgnore(ign) : null };
  const h = fsOpen({ label: draft ? TX("conv.nt.check_send") : TX("decision.needs_decision"), cls: draft ? (draft.toLabel === "받는이" ? "mid rq-sheet" : "tall") : "", onClose: () => { if (DK.h === h) { DK.h = DK.node = DK.box = DK.dc = null; DK.nid = DK.ign = ""; } } });
  DK.h = h; DK.node = h.node; DK.box = h.box;
  dkPaint();   // the card itself holds the focus, not a row: a focus ring on the first option would read as a pick
}
// Opens the sheet for an [ask] notice whose question still waits in its conversation; false when it does not (answered, gone): the caller jumps.
async function ntAskSheet(n) {
  const t = n.src || n.open || "main", at = n.at || n.updated || n.ts, seq = ++DK.seq;
  if (!validTarget(t)) return false;
  try {
    if (!(ts(t).hLoaded && ts(t).aLoaded)) await loadTarget(t);
    await ensureMsg(t, at);
  } catch { return false; }
  if (seq !== DK.seq) return true;   // another tap or a close came meanwhile
  const dc = decisionOf(t);
  if (!dc || !dc.blocks.length || (n.at && dc.at && dc.at !== n.at)) return false;
  dkOpen(dc, null, "", n);
  return true;
}
// A draft waiting for send approval (hub/draft-approval.ts): the same sheet, built from the notice itself, with the draft above the three choices.
function ntDraftSheet(n) {
  // The one queue holds this draft: its one card opens as the sheet (30-replies.js rqSheetOpen).
  const qi = n.decision.draft && !n.pc ? RA.items.get(n.decision.draft.ref) : null;
  if (qi) { rqSheetOpen(rqItemRow(qi)); return; }
  const d = n.decision;
  dkOpen({ key: `dk:${n.id}`, t: d.to, sig: `dk:${n.id}`, at: d.reply_to || n.at || "", question: "", blocks: [{ title: n.title, options: d.options }], left: draftProgress(n.text) }, { ...d.draft, ...(d.hash ? { hash: d.hash } : {}) }, String(n.id), n);
}
// An entry that comes from a session names its parent project and status, in the words of sessionRow.
function ntLaneNote(n) {
  const name = typeof n.key === "string" && n.key.startsWith("lane:") ? n.key.slice(5) : "", l = name && S && S.lanes.find(x => x.name === name);
  return l ? `${laneProject(l) || TX("chat.tsw.no_project")} · ${sessionStatus(l)[0]}` : "";
}

/* ---------- decisions: a question that waits on the owner ---------- */
// Hub: kind "decision" notices (hub/notices.ts) carry decision = { options, to, reply_to, group, state, answer }. An open one stays unread and
// shown on 홈 and cannot be dismissed; tapping it opens a sheet with the whole text and one button per option. A
// button posts /api/notices/:id/answer: the hub sends the answer to the chat, session or login request the question came from.
const ntIsDec = n => n.kind === "decision" && !!n.decision;
const ntOpenDec = n => ntIsDec(n) && n.decision.state === "open" && !ntLater(n);
const ntLater = n => ntIsDec(n) && n.decision.state === "open" && Date.parse(n.decision.later_until) > Date.now();
const ntLaterTwin = n => ntLater(n) || (n.tone === "ask" && !!n.at && NT.items.some(d => ntLater(d) && d.decision.to === (n.src || n.open) && d.decision.reply_to === n.at));
const ntAnsweredAt = (t, at) => { const ds = NT.items.filter(d => ntIsDec(d) && d.decision.to === t && d.decision.reply_to === at); return ds.length > 0 && ds.every(d => d.decision.state !== "open"); };
const ntLaterAt = (t, at) => !!at && NT.items.some(d => ntLater(d) && d.decision.to === t && d.decision.reply_to === at);
// A draft whose 고치기 was answered: its 고치기 option, until the new draft of the same conversation arrives (the successor).
const ntRevising = n => {
  if (!ntIsDec(n) || !n.decision.draft || n.decision.state !== "answered") return null;
  const m = /^\s*(\d+)\)/.exec(String(n.decision.answer || "")), o = m && n.decision.options.find(x => x.n === Number(m[1]));
  return o && o.label === DRAFT_EDIT ? o : null;
};
const ntSuccessor = n => (n.pc ? (((PQ.list.find(p => p && p.url === n.pc.url) || {}).items || {}).notices || []) : NT.items).find(x => x.id !== n.id && ntIsDec(x) && x.decision.draft && x.decision.to === n.decision.to && String(x.ts) > String(n.ts)) || null;
// Waits on the owner's action: an open decision or an [ask] item (the alert / message twin of one), unread and not ignored. Same rule as
// hub/notices.ts needsAnswer, which keeps these unread however they are viewed: only an answer, a resolving signal or the x (무시) clears them.
const ntNeeds = n => !n.read && !n.ignored && !n.dismissed && !ntLaterTwin(n) && (ntIsDec(n) ? ntOpenDec(n) : n.tone === "ask");
const ntIgnoredDec = n => ntIsDec(n) && n.decision.state === "ignored";
// A login request ends by logging in, never set aside: it offers no ignore (hub/notices-answers.ts ignoreNotice refuses it).
const ntLoginCard = n => !!n && (n.waits === "login" || (ntIsDec(n) && (n.decision.kind ? n.decision.kind === "auth" : n.decision.to.startsWith("auth:"))));
// The open decision a notice carries or is the twin of: itself, or the one asked in the same conversation at the same time (the [ask] alert twin the hub
// stores beside it). Rows and counts use this to show a question once.
const ntLinkedDec = n => {
  if (ntOpenDec(n)) return n;
  const t = n.src || n.open;
  return NT.items.find(d => ntOpenDec(d) && d.decision.to === t && n.at && d.decision.reply_to === n.at) || null;
};
// The decision whose sheet a tap opens: the twin above, or, for the conversation's latest-message item (key msg:<conversation>), its newest open decision,
// unless that item's message is newer than the question: then the tap is about the message (ntJump) and the question stays on the docked card.
const ntTapDec = n => {
  if (ntIsDec(n)) return n;
  const t = n.src || n.open, q = n.kind === "message" && n.key === `msg:${t}` ? ntDecisions().find(x => x.decision.to === t) : null;
  return ntLinkedDec(n) || (q && !(Date.parse(n.at) > Date.parse(q.decision.reply_to)) ? q : null);
};
const ntById = id => NT.items.find(x => String(x.id) === String(id));
// A watch report that folded earlier ones into its repeats (hub/notices.ts) is its own line again for 모니터링's report lists and counts: nothing it recorded is lost.
const ntWithRepeats = list => list.flatMap(n => n.kind === "watch" && n.repeats && n.repeats.length ? [n, ...n.repeats.map((r, i) => ({ ...n, id: `${n.id}~${i}`, text: r.text, ts: r.at, updated: r.at, repeats: undefined, read: true }))] : [n]);
const ntDecisions = () => NT.items.filter(ntOpenDec).sort((a, b) => ntAt(b) - ntAt(a));
// Loose [ask] notices: waiting on the owner, but not carrying (or linked to) an open decision, so ntDecisions() never lists them.
const ntLooseAsks = () => NT.items.filter(n => ntNeeds(n) && !ntOpenDec(n) && !ntLinkedDec(n)).sort((a, b) => ntAt(b) - ntAt(a));
const ntHasDecision = t => NT.items.some(n => ntOpenDec(n) && n.decision.to === t);
// pc: the computer a peer's notice came from (n.pc), so its main chat reads that gateway's bot name (08-home.js pcTargetName).
const ntDecWhere = (d, pc) => d.to.startsWith("auth:") ? TX("conv.nt.login_req") : pcTargetName(d.to, pc);
// What a question is about: the project of the session that asks, then the session (or the place it was asked).
function ntDecCtx(n) {
  const d = n.decision, l = !n.pc && d.to.startsWith("lane:") && S && S.lanes.find(x => `lane:${x.name}` === d.to), proj = l ? laneProject(l) : "";
  return [proj, d.to.startsWith("schedule:") ? pcTargetName(ntWhere(n), n.pc) : ntDecWhere(d, n.pc)].filter(Boolean).join(" · ");
}
function ntApply(item, unread) {
  if (item) { item = ntClean(item); const i = NT.items.findIndex(x => x.id === item.id); if (i >= 0 && !item.cls && NT.items[i].cls) item = { ...item, cls: NT.items[i].cls }; if (i >= 0) NT.items[i] = item; else NT.items.push(item); }
  if (typeof unread === "number") NT.unread = unread;
  ntPaint();
  ntSheetPaint();
  dkPaint();
  if (item && ntIsDec(item) && item.decision.to === target && !DK.h) paintDecision();
  if (current === "home") renderHome(); else homeSoon();
  syncInlineChoices();
}
// Throws with the hub's reason when the answer could not be delivered.
// `files` (uploads, 10-decision-card.js uploadFile) go with a draft's 직접 수정 answer to the bot; a peer's question takes none.
// `label` is the button text the owner saw for `num` (default: the option of that number on the card as shown); the hub refuses it when the card's options changed since,
// and the list is read again so the new options show (the error is thrown to the caller's toast like any other). `hash`: the draft version this card shows; a send of another (or of none) is refused `changed` and the list read again.
const NT_STALE = "카드 선택지가 바뀌었어요. 다시 확인하고 골라 주세요";
async function ntPost(n, num, note, files, label) {
  const o = (n.decision && n.decision.options || []).find(x => x.n === num) || {}, seen = label || o.label, hash = n.decision && n.decision.hash ? { hash: n.decision.hash } : {};
  try {
    if (n.pc) { await pqNotice(n, "answer", { id: String(n.id), n: num, ...(seen ? { label: seen } : {}), ...(note ? { note } : {}), ...hash }); return; }   // a peer's question: answered on that computer (34-peer-monitoring.js)
    const r = await api(`/api/notices/${enc(n.id)}/answer`, "POST", { n: num, ...(seen ? { label: seen } : {}), ...(note ? { note } : {}), ...(files && files.length ? { files } : {}), ...hash, ...(n.decision.draft || o.action || /^(?:auth|schedule):/.test(n.decision.to) ? {} : { hold: true }) });
    ntApply(r.item, r.unread);
    return r.send || r.held;   // set while the gateway holds the send for its cancel window (hub/approval-send.ts)
  } catch (e) {
    if (e && (e.message === NT_STALE || (e.data && e.data.code === "changed"))) await loadNotices();
    if (e && e.data && e.data.code === "held" && e.data.item) ntApply(e.data.item, e.data.unread);
    throw e;
  }
}
// The open decision that is this chat card's question (a card with one block), so the card and the notice answer through the same path.
function ntFor(t, at, opt) {
  return NT.items.find(n => ntOpenDec(n) && n.decision.to === t && n.decision.group === 1 && n.decision.reply_to === at && n.decision.options.some(o => o.n === opt.n && o.label === opt.label)) || null;
}

// The x (무시) on a question that waits: off the badge and 답변 필요, kept in the history as 무시함, nothing is sent to the bot. The toast undoes it.
async function ntIgnore(n, btn) {
  if (!n || !n.id || !(ntNeeds(n) || ntLater(n))) return false;
  const id = String(n.id), undo = pressWait(btn);
  try {
    if (n.pc) await pqNotice(n, "notice", { op: "ignore", id });
    else {
      const r = await api(`/api/notices/${enc(id)}/ignore`, "POST", {});
      await Promise.all([...document.querySelectorAll(`.hr[data-nid="${CSS.escape(id)}"]`)].map(row => motionGone(row)));
      ntApply(r.item, r.unread);
      if (r.ids && r.ids.length > 1) loadNotices();
    }
  } catch (err) { undo(); toast(err.message, true); return false; }
  if (NS.node && NS.id === id) ntSheetClose(false);
  if (DK.node && DK.ign === id) dkClose(false);
  toast(TX("misc.nsc.d_ignored"), false, { label: TX("common.undo"), onclick: () => ntUnignore(id, n) }, 6000);
  return true;
}
async function ntUnignore(id, n) {
  try {
    if (n && n.pc) { await pqNotice(n, "notice", { op: "unignore", id: String(id) }); if (n.decision) dcForget(n.decision.to, id); }
    else { const r = await api(`/api/notices/${enc(id)}/unignore`, "POST", {}), it = r.item || n || ntById(id); if (it && ntIsDec(it)) dcForget(it.decision.to, it.id); ntApply(r.item, r.unread); if (r.ids && r.ids.length > 1) loadNotices(); }
    toast(TX("conv.nt.unignored"));
  } catch (err) { toast(err.message, true); }
}
// The 44px x of a row. It stops the click and key events so the row behind it does not open.
function ntIgnoreBtn(n) {
  return ntLoginCard(n) ? null : el("button", { type: "button", class: "ib nt-x", title: TX("misc.ignore"), "aria-label": TX("conv.nt.ignore_aria", { title: ntPlain(n.title) || TX("misc.nsc.one") }),
    onclick: ev => { ev.stopPropagation(); ntIgnore(n, ev.currentTarget); }, onkeydown: ev => ev.stopPropagation() }, icon("close"));
}

// A watch alert's "<what> 89,000원 → 72,000원" line drawn like the 가격 알림 card of the landing page: the old value grey and struck, the new one bold.
// The characters stay exactly as the watch wrote them (only wrapped in <s> / <em>); a line of another shape is not matched and renders as before.
const NW_CHANGE = /^(.*?)(\d[\d,.]*\s?[^\d\s→>-]{0,3}) → (\d[\d,.]*\s?[^\d\s→>-]{0,3})$/;
const nwChangeLine = text => String(text || "").split("\n").map(l => l.replace(/^\s*[-*•]\s+/, "").trim()).find(l => NW_CHANGE.test(l)) || "";
function nwChangeNode(line) {
  const m = NW_CHANGE.exec(String(line || "").trim());
  return m ? el("span", { class: "nw-chg" }, m[1], el("s", { text: m[2] }), " → ", el("em", { text: m[3] })) : null;
}
// One row of the home card 답변 필요 (same markup as 08-home.js homeNowRow): tap = the detail sheet, x = ignore.
// `label` "" is a row that no longer waits (the 알림 tabs, 31-conversations.js bellPaint): no 답변 필요, no x.
// An 알림 tab row (`label` "") ends with a tag when the notice has a state worth a tag (a failure, a warning) and its time, as the prototype's notice
// row does; the tab already names the kind, so a plain notice shows only the time. Its second line is the place only.
const NT_TONE_TAG = { fail: [TX("home.sys.failed"), "err"], warn: [TX("mon.tag.warn"), "warn"] };
function ntEndNode(n) {
  const k = n.waits === "login" ? [TX("misc.nsc.tag_login"), "warn"] : NT_TONE_TAG[n.tone];
  return el("span", { class: "nt-end" }, k ? el("span", { class: `tag ${k[1]}`, text: k[0] }) : null, el("span", { class: "nt-time", text: ntWhen(n) }));
}
function ntHomeRow(n, label = TX("common.needs_reply")) {
  const title = n.decision ? ntPlain(n.title) : hcLine(n), src = n.src || n.open, chg = n.kind === "watch" ? nwChangeNode(nwChangeLine(n.text)) : null;   // a loose [ask] notice has no decision: its conversation names where it waits
  // A watch change is the landing page's 가격 알림 row: a 32px round icon tile, the title, the change line under it, the time at the right.
  const lead = chg ? el("span", { class: `nt-wi${n.read ? "" : " new"}`, "aria-hidden": "true" }, icon("bell")) : el("span", { class: label ? "dot att" : `dot${n.read ? "" : n.cls !== "alert" ? " un" : nscTone(n) ? ` ${nscTone(n)}` : ""}` });
  return el("div", { class: `hr hrx${chg ? " nt-w" : ""}${n.read ? "" : " un"}`, "data-nid": n.id },
    el("button", { class: "hrx-m", type: "button", onclick: () => noticeOpen(n), "aria-label": label ? `${title} · ${label}` : title },
      lead,
      el("span", { class: "hb" }, el("span", { class: "hn1" }, el("span", { class: "nm", text: title })), el("span", { class: "ha" }, ...(chg ? [chg] : [[n.decision ? ntDecCtx(n) : ntLaneNote(n) || (src ? pcTargetName(src, n.pc) : TX("misc.nsc.one")), label === "" && !chg ? "" : ntWhen(n)].filter(Boolean).join(" · ")]))),
      chg ? el("span", { class: "nt-wt", text: ntWhen(n) }) : null,
      label === "" && !chg ? ntEndNode(n) : null,
      label ? el("span", { class: "hs warn", text: label }) : null),
    label ? ntIgnoreBtn(n) : null);
}

/* ---- detail sheet ---- */
const NS = { id: "", det: null, h: null, node: null, busy: false, edit: null, pn: null, stash: new Map() };
for (const [id, e] of kept("nt-edit", () => [...NS.stash, ...(NS.edit ? [[NS.edit.id, NS.edit]] : [])]) || []) NS.stash.set(id, { ...e, fresh: true });   // a reason being typed outlives a reload: its sheet opens on it (01-core.js kept)   // pn: a peer's notice (it is not in NT; drawn from the snapshot, 34-peer-monitoring.js)   // edit: { id, opt, text, fresh } while the owner writes the detail an option asks for   // det: a notice shown read-only (a failure alert), not looked up by id
function ntSheetClose(restore = true) { if (NS.h) NS.h.close(restore); }
// "직접 답하기": to the asking message in its chat (a login request: its own form), where the composer quotes that message as the answer to this question:
// what the owner writes next carries the question's id and settles it (hub/notices-store.ts ownerReplied). A send approval stays a plain jump.
// A question whose conversation takes no typed text (convTakesText: the 알림 record) is answered in the sheet's own text field instead: nothing to jump to.
async function ntDirect(n) {
  const d = n.decision;
  if (!d.draft && d.state === "open" && !d.to.startsWith("auth:") && !convTakesText(ntWhere(n))) return ntOwnWords(n);   // a peer's question too: it is answered on its computer with the same call
  ntSheetClose(false);
  if (n.pc) { const t = n.decision.to; if (pqPc(t)) go("monitoring", `c:${t}`); else toast(TX("conv.nt.answer_on", { name: n.pc.name })); return; }   // a peer's question: its conversation as this page shows it
  if (n.decision.to.startsWith("auth:")) { authUnhide(); const f = document.querySelector(".au input"); if (f) { f.scrollIntoView({ block: "center" }); f.focus(); } else toast(TX("conv.nt.input_closed")); return; }
  if (await ntJump(n) !== undefined || n.decision.draft || n.decision.state !== "open") return;
  if (!convTakesText(target)) return ntOwnWords(n);   // its message turned out to live in such a conversation
  const m = ntFind(n.at);
  if (m && m.dataset.ts === n.at && RP.src.has(m)) rpStart(m, String(n.id));
}
// An option that needs detail opens the text field first (hub/notices-answers.ts answerDecision); only a draft's 고치기 / 직접 입력 must have text, elsewhere it may stay empty.
const ntNeedsNote = (n, o) => !o.say && !o.action && (n.decision.draft ? draftAsksText(o) : detailOf(o));
// The sheet's text field with no option picked: what is written there is the answer (hub/notices-answers.ts answerInWords).
async function ntOwnWords(n) {
  if (!(NS.node && NS.id === String(n.id))) await noticeSheetOpen(n.pc ? n : String(n.id));
  if (!NS.node || NS.id !== String(n.id)) return;
  NS.edit = { id: String(n.id), opt: null, text: "", fresh: true };
  ntSheetPaint();
}
// `opt` is null for the owner's own words (ntOwnWords): the answer is `note` alone.
async function ntAnswer(n, opt, note, typed) {
  if (opt && opt.action === "form") { ntDirect(n); return; }
  if (opt && !note && !typed && ntNeedsNote(n, opt)) { NS.edit = { id: String(n.id), opt, text: "", fresh: true }; ntSheetPaint(); return; }
  NS.busy = true; ntSheetPaint();
  let sent = false, held = null;
  try { held = await ntPost(n, opt ? opt.n : undefined, note, undefined, opt ? opt.label : ""); NS.edit = null; sent = true; }
  catch (err) { if (!dcGoneFail(n, err, opt, note)) toast(err.message, true); }
  NS.busy = false;
  if (sent && NS.id === String(n.id) && ntAfterAnswer(n, held)) { dcHeldToast(n, held, true); return; }
  ntSheetPaint();
  if (sent) dcHeldToast(n, held, true);
}
// The questions one message asked (same conversation, same asking message), in the order they were made; a lone question has none to move between.
function ntSibs(n) {
  const d = n.decision;
  if (n.pc || d.draft || !(d.group > 1) || !d.reply_to) return [];
  const all = NT.items.filter(x => ntIsDec(x) && !x.decision.draft && x.decision.to === d.to && x.decision.reply_to === d.reply_to && x.decision.group === d.group);
  if (all.every(x => Number.isInteger(x.decision.place))) all.sort((a, b) => a.decision.place - b.decision.place);
  return all.length > 1 ? all : [];
}
// The question that waits next after `n` (then the ones before it), or null.
function ntNextOpen(n) {
  const all = ntSibs(n), at = all.findIndex(x => x.id === n.id);
  return [...all.slice(at + 1), ...all.slice(0, Math.max(at, 0))].find(x => x.id !== n.id && ntOpenDec(x)) || null;
}
// Shows another question of the same message in the open sheet; what was typed or picked in the one left stays for when it is back.
function ntSheetGo(id) {
  if (NS.edit) NS.stash.set(NS.edit.id, NS.edit);
  NS.id = String(id); NS.edit = NS.stash.get(NS.id) || null; NS.stash.delete(NS.id); NS.pn = null;
  NS.h.box.dataset.sig = "";
  ntSheetPaint();
  const b = $(".fs-body", NS.h.box); if (b) b.scrollTop = 0;
  NS.h.box.focus({ preventScroll: true });   // the sheet holds the focus, not an option: a ring on the first one would read as a pick
}
function ntGiveBack(n, back) {
  const id = String(n.id), opt = back.n === undefined ? null : (n.decision.options || []).find(o => o.n === back.n) || null;
  if (!back.note || (back.n !== undefined && !opt)) return;
  const fv = parseFieldsNote(opt, back.note), ed = { id, opt, text: back.note, ...(fv ? { fv } : {}), fresh: true };
  if (NS.node && NS.id === id) { NS.edit = ed; NS.h.box.dataset.sig = ""; } else NS.stash.set(id, ed);
  if (opt) dcGiveBack(n, opt, back.note);
}
// After an answer: a question of a several-question message moves the sheet to the next one that waits, the last one closes it. False for a lone question (its sheet shows the answer).
function ntAfterAnswer(n, held) {
  if (!ntSibs(n).length) return false;
  const nx = ntNextOpen(n), quiet = !!held && held.state === "held";
  if (nx) { if (!quiet) toast(TX("conv.nt.sent_next_q")); ntSheetGo(nx.id); }
  else { ntSheetClose(); if (!quiet) toast(TX("conv.nt.sent")); }
  return true;
}
function ntEditNode(n, ed) {
  const own = !ed.opt, drf = !own && !!n.decision.draft, dt = drf ? draftNoteText(ed.opt) : null, fields = own || drf ? [] : optFields(ed.opt);
  if (drf && ed.opt.label === DRAFT_EDIT && raDraftEditable(n.decision.draft)) return raInlineEditNode(n.decision.draft, { conv: n.decision.to, notice: String(n.id), hash: n.decision.hash, pc: n.pc, onClose: () => { NS.edit = null; ntSheetPaint(); } });
  if (fields.length > 1) {   // one input per value the option asks for (10-decision-card.js optFields)
    const vals = ed.fv || (ed.fv = []);
    const go = el("button", { class: "dc-go", type: "button", "data-k": "send", disabled: NS.busy || !fieldsNote(fields, vals), onclick: () => ntAnswer(n, ed.opt, fieldsNote(fields, vals)) }, noteGoLabel(ed.opt, false));
    const back = el("button", { class: "dc-back", type: "button", "data-k": "back", disabled: NS.busy, onclick: () => { NS.edit = null; ntSheetPaint(); } }, TX("decision.back"));
    return el("div", { class: "dc-edit" }, el("div", { class: "dc-ctx" }, el("span", { class: "dc-key", text: String(ed.opt.n) }), el("span", { class: "dc-lb", safeHtml: choiceInline(ed.opt.label) })), noteFieldsNode(fields, vals, () => { go.disabled = !fieldsNote(fields, vals); }, NS.busy, noteKeys(() => go.click(), () => back.click())), el("div", { class: "dc-eb" }, back, go));
  }
  const ta = el("textarea", { class: "dc-note", rows: "3", maxlength: own ? "1000" : "500", placeholder: own ? TX("conv.nt.own_ph") : drf ? dt.hint : TX("decision.note.reason_ph"), "aria-label": own ? TX("conv.nt.direct") : drf ? dt.aria : TX("decision.note.details"), disabled: NS.busy, oninput: () => { ed.text = ta.value; go.disabled = (own || drf) && !ta.value.trim(); }, "data-esc": "field", onkeydown: noteKeys(() => go.click(), () => back.click()) });
  ta.value = ed.text;
  const go = el("button", { class: "dc-go", type: "button", "data-k": "send", disabled: NS.busy || ((own || drf) && !ta.value.trim()), onclick: () => { const note = ta.value.trim(); if (note || !(own || drf)) ntAnswer(n, ed.opt, note, true); } }, own ? TX("conv.nt.own_go") : noteGoLabel(ed.opt, drf));
  const back = el("button", { class: "dc-back", type: "button", "data-k": "back", disabled: NS.busy, onclick: () => { NS.edit = null; ntSheetPaint(); } }, TX("decision.back"));
  return el("div", { class: "dc-edit" }, own ? null : el("div", { class: "dc-ctx" }, el("span", { class: "dc-key", text: String(ed.opt.n) }), el("span", { class: "dc-lb", safeHtml: choiceInline(drf ? dt.ask : ed.opt.label) })), ta, el("div", { class: "dc-eb" }, back, go));
}
// A notice sheet's body: the text without its `[file]` lines, then those files as the same image / file chips a chat message shows (15-attachments.js).
function ntBody(n, text) {
  const fl = fileLines(text == null ? n.text : text), parts = answerParts({ text: ntQuotes(n) ? fl.text : ntCode(noticeKo(fl.text, NK)), files: n.pc ? fl.files.map(f => ({ ...f, pc: n.pc })) : fl.files, spaces: fl.spaces }, { cls: "md ds-md", lead: false });
  const imgs = parts[0] ? pathFiles(parts[0], n.pc) : null;
  if (imgs) parts.splice(parts.at(-1)?.classList?.contains("ans-ev") ? -1 : parts.length, 0, imgs);
  return parts;
}
// Ids, hashes and paths in the body read as `code` (they wrap anywhere); text already in backticks stays as it is.
function ntCode(text) {
  return String(text).split(/(`[^`]*`|\[[^\]\n]+\]\((?:https?|file):\/\/(?:[^\r\n()<>]|\([^\r\n()<>]*\))+\)|(?:https?|file):\/\/\S+)/i).map((s, i) => i % 2 ? s : s.replace(/(?<![\w:/.@(~-])(?:~\/[\w./-]*\w|\/[\w.-]+\/[\w./-]*\w|[\w.-]+\/[\w./-]*\w)|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g, m => `\`${m}\``)).join("");
}
// The first sentence of a line, 60 characters at most (cut at a word boundary with "…"), without its closing period (hub/notice-title.ts).
function ntShort(line, max = 60) {
  const one = String(line).replace(/\s+/g, " ").trim();
  const base = (/^.*?[.!?。？！](?=\s|$)/.exec(one) || [one])[0].replace(/[.。]+$/, "");
  if (base.length <= max) return base;
  const cut = base.slice(0, max).replace(/[\uD800-\uDBFF]$/, ""), sp = cut.lastIndexOf(" ");
  return `${(sp > max / 2 ? cut.slice(0, sp) : cut).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}
// A notice sheet's title is one short line and its body the rest. A title that is not the text's own first sentence (a question, a block title)
// keeps the whole text as the body; a first sentence that had to be cut stays in the body in full.
function ntParts(n) {
  const text = stripMarkers(noticeKo(peerMsgLine(n.text), { ...NK, keepFiles: true }), true).replace(/^\s*\[[^\]\n]{1,10}\][ \t]*/, "").trim(), title0 = ntPlain(n.title);
  const first = (text.split("\n").find(l => l.trim()) || "").trim();
  const m = /^.*?[.!?。？！](?=\s|$)/.exec(first), sent = m ? m[0] : first;
  const head = ntShort(sent.replace(/!?\[([^\]]*)\]\((?:[^\r\n()<>]|\([^\r\n()<>]*\))*\)/g, "$1").replace(/[*`#>]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, "")), a = head.replace(/…$/, ""), b = title0.replace(/…$/, "");
  if (!title0 || !a || !(a.startsWith(b) || b.startsWith(a))) return { title: ntHeaded(n, text) ? title0 : ntShort(title0), rest: text };
  return { title: head, rest: head.endsWith("…") ? text : text.replace(sent, "").trim() };
}
function ntHeaded(n, text) {
  const d = n.decision;
  return !!d && !!d.options.length && !d.assumed && (d.group > 1 || !!d.evidence || parseChoices(text).blocks.some(b => b.title === n.title));
}
// A failure alert: its whole text in the same sheet over the current screen, with the way into the conversation.
function ntDetailOpen(n) {
  ntSheetClose(false);
  ntSheetShow(String(n.id || ""), n);
}
const ntLoginOf = n => (n && !n.pc && n.kind === "alert" && n.waits === "login" && n.login) || "";
async function ntLoginOpen(id) {
  let data;
  try { data = await loadProviderData(); } catch (e) { toast(e.message, true); return; }
  const p = data.providers.find(x => x.id === id);
  if (p && p.can_login) startLogin(p); else go("accounts", id);
}
function ntDetailPaint(n) {
  clear(NS.h.box).append(
    fsHead([typeof ledgerDetailEyebrow === "function" ? ledgerDetailEyebrow(n) : (n && (n.nk === "order" || (typeof orderHasCard === "function" && orderHasCard(n.order))) && n.tone !== "fail" && (!n.order || n.order.status !== "failed")) ? el("span", { class: "fs-ey warn", text: TX(n.order && n.order.kind === "booking" ? "order.kind.booking" : n.order && n.order.kind === "inquiry" ? "order.kind.inquiry" : "order.kind.order") }) : el("span", { class: "fs-ey err", text: TX("conv.nt.problem") })], { close: () => ntSheetClose() }),
    el("div", { class: "fs-body" },
      el("h2", { class: "ds-t", id: "ds-t", text: ntPlain(n.title) || TX("misc.nsc.one") }),
      el("div", { class: "ds-m", text: ntWhen(n) }),
      ...(typeof orderHasCard === "function" && orderHasCard(n && n.order) ? [orderCardNode(n.order, { notice: n, inSheet: true })] : typeof ledgerDetailNodes === "function" ? ledgerDetailNodes(n, ntBody) : ntBody(n))),
    el("div", { class: "fs-ft" },
      ntLoginOf(n) ? el("button", { type: "button", class: "ds-opt rec", "data-k": "login", onclick: () => { ntSheetClose(false); ntLoginOpen(ntLoginOf(n)); }, text: TX("conv.nt.login_open") }) : null,
      el("button", { type: "button", class: "ds-direct", "data-k": "go", onclick: () => { ntSheetClose(false); ntJump(n); }, text: TX("conv.nt.see_in_chat") }),
      el("button", { type: "button", class: "ds-opt rec c", "data-k": "close", onclick: () => ntSheetClose(), text: TX("common.close") })));
}
const NT_HEAD_SENTENCES = 3, NT_FOLD_REST = 160, ntMoreOpen = new Set();
function ntFold(text) {
  let seen = 0, last = 0, fenced = false;
  for (const m of text.matchAll(/```|[.!?。？！](?=\s|$)|\n[ \t]*\n/g)) {
    const end = m.index + m[0].length, item = m[0].length === 1 && /(?:^|\n)[ \t]*\d{1,2}$/.test(text.slice(0, m.index));
    if (m[0] === "```") { fenced = !fenced; continue; }
    if (fenced || item) continue;
    const empty = !text.slice(last, m.index).trim();
    last = end;
    if (empty || ++seen < NT_HEAD_SENTENCES) continue;
    const cut = m[0].length === 1 ? end : m.index, fl = fileLines(text.slice(cut).trim()), rest = fl.text.trim();
    return rest.length >= NT_FOLD_REST ? { head: [text.slice(0, cut).trim(), ...fl.files.map(f => `[file] ${f.path}`), ...(fl.spaces || []).map(s => `[space:${s}]`)].filter(Boolean).join("\n"), rest } : { head: text, rest: "" };
  }
  return { head: text, rest: "" };
}
function ntOverflow(box) {
  const body = $(".fs-body", box), hint = $(".ds-hint", box);
  if (!body || !hint) return;
  const sync = () => { const below = body.scrollHeight - body.scrollTop - body.clientHeight > 4; body.classList.toggle("ov", below); hint.hidden = !below; };
  const watch = new ResizeObserver(sync);
  hint.onclick = () => body.scrollBy({ top: body.clientHeight * 0.8, behavior: "smooth" });
  body.addEventListener("scroll", sync, { passive: true });
  watch.observe(body);
  for (const c of body.children) watch.observe(c);
  sync();
}
function ntSheetPaint() {
  if (!NS.node) return;
  if (NS.det) { ntDetailPaint(NS.det); return; }
  const n = NS.pn ? pqNoticeNow(NS.pn) : ntById(NS.id);
  if (!n || !ntIsDec(n)) { ntSheetClose(false); return; }
  const d = n.decision, open = d.state === "open", ignd = d.state === "ignored", parts = ntParts(n), sibs = ntSibs(n), left = sibs.filter(ntOpenDec).length, keep = NS.node.contains(document.activeElement) ? document.activeElement.dataset.k : "";
  const fold = d.draft ? { head: parts.rest, rest: "" } : (d.options.length && ntEvFold(n, parts.rest)) || ntFold(d.options.length ? choiceBody(parts.rest, ntPlain(n.title)) : parts.rest);
  const kids = [
    fsHead([el("span", { class: `fs-ey ${open ? "warn" : ignd ? "ign" : "done"}`, text: `${ntDecCtx(n)} · ${open ? TX("common.needs_reply") : ignd ? TX("mon.dr.st.ignored") : d.expired ? TX("misc.nsc.d_expired") : d.resolved ? TX("conv.nt.resolved") : TX("conv.nt.answered")}` }, left ? el("span", { class: "fs-left", "data-k": "count", text: ` · ${TX("decision.q_left", { n: left })}` }) : null)],
      { ignore: open && !ntLoginCard(n) ? () => ntIgnore(n) : null, ignoreOff: NS.busy, close: () => ntSheetClose() }),
    el("div", { class: "fs-body" },
      el("h2", { class: "ds-t", id: "ds-t", text: parts.title || TX("decision.needs_reply") }),
      el("div", { class: "ds-m", text: [ntWhen(n), open ? askLeft(n) : ""].filter(Boolean).join(" · ") }),
      ...ntBody(n, fold.head),
      fold.rest ? el("details", { class: "ds-more", open: ntMoreOpen.has(String(n.id)), ontoggle: ev => { if (ev.currentTarget.open) ntMoreOpen.add(String(n.id)); else ntMoreOpen.delete(String(n.id)); } }, el("summary", { text: TX("conv.nt.more") }), ...ntBody(n, fold.rest)) : null),
    el("button", { type: "button", class: "ds-hint", hidden: true }, TX("conv.nt.more_below"))];
  dlMarks(kids, { ...n, ts: n.at });
  const foot = el("div", { class: "fs-ft" }), ed = open && NS.edit && NS.edit.id === String(n.id) ? NS.edit : null;
  // Every notice event repaints the open sheet; one that changes nothing it shows leaves it alone, so the reason field being typed in is not
  // replaced (a new field takes the focus and a phone closes and reopens its keyboard).
  const sig = JSON.stringify([ntDecCtx(n), n.title, n.text, d, ntWhen(n), NS.busy, ed ? (ed.opt ? ed.opt.n : -1) : 0, sibs.map(x => [x.id, x.decision.state]), DCG.get(String(n.id)) || 0, ASK.later === String(n.id), ASK.busy === String(n.id), askLeft(n)]);
  if (NS.h.box.dataset.sig === sig) return;
  NS.h.box.dataset.sig = sig;
  const hadNote = !!NS.node.querySelector(".dc-note:focus");
  if (open) foot.append(...dcGoneNodes(n));
  if (ed) foot.append(ntEditNode(n, ed));
  else if (open) {
    for (const o of d.options) foot.append(el("button", { type: "button", class: "ds-opt", "data-k": `o${o.n}`, disabled: NS.busy, onclick: () => ntAnswer(n, o) },
      el("span", { class: "ds-lb" }, el("span", { class: "dc-key", text: String(o.n) }), el("span", { class: "ds-lt", safeHtml: choiceInline(o.label) })),
      o.desc ? el("span", { class: "ds-ds", safeHtml: choiceDescHtml(o.desc) }) : null));
    if (askFixed(n)) foot.append(...askLines(n).map(t => el("div", { class: "ds-st", role: "status", text: t })), askBtns(n, "ds"));
    else foot.append(el("button", { type: "button", class: "ds-direct", "data-k": "direct", disabled: NS.busy, onclick: () => ntDirect(n), text: d.to.startsWith("auth:") ? TX("conv.nt.go_input") : TX("conv.nt.direct") }));
    const nx = ntNextOpen(n);
    if (nx) foot.append(el("button", { type: "button", class: "ds-direct", "data-k": "next", disabled: NS.busy, onclick: () => ntSheetGo(nx.id), text: TX("conv.nt.next_q") }));
    if (NS.busy) foot.append(el("div", { class: "ds-st", role: "status", text: TX("decision.pending.send") }));
  } else if (ignd) {
    foot.append(el("div", { class: "ds-res", role: "status" }, el("span", { class: "ds-rl ign", text: TX("misc.nsc.d_ignored") }), el("span", { class: "ds-ra", text: TX("conv.nt.skipped") })));
    foot.append(el("button", { type: "button", class: "ds-direct", "data-k": "undo", onclick: () => ntUnignore(n.id, n), text: TX("common.undo") }));
    if (!d.to.startsWith("auth:")) foot.append(el("button", { type: "button", class: "ds-direct", "data-k": "go", onclick: () => { ntSheetClose(false); ntJump(n); }, text: TX("conv.nt.see_in_chat") }));
    foot.append(el("button", { type: "button", class: "ds-opt rec c", "data-k": "close", onclick: () => ntSheetClose(), text: TX("common.close") }));
  } else {
    const cl = askClosed(d), ra = cl ? cl.ra : d.expired ? TX("conv.nt.closed_late") : d.resolved ? TX("conv.nt.closed_done") : ntPlain(d.answer || "") || TX("misc.nsc.d_answered"), held = !!d.hold && d.hold.state === "held", nx = ntNextOpen(n);
    foot.append(el("div", { class: "ds-res", role: "status" }, el("span", { class: "ds-rl", text: cl ? cl.lb : d.expired ? TX("misc.nsc.d_expired") : d.resolved ? TX("misc.nsc.d_closed") : held ? TX("decision.hold_lb") : TX("conv.nt.you_answered") }), ra ? el("span", { class: "ds-ra", text: ra }) : null));
    if (held) foot.append(el("button", { type: "button", class: "ds-direct", "data-k": "unhold", onclick: () => dcUnhold(n, true), text: TX("common.undo") }));
    if (cl && cl.again) foot.append(el("button", { type: "button", class: "ds-direct", "data-k": "again", onclick: async () => { await dcReopen(n); ntSheetPaint(); }, text: TX("decision.closed.again") }));
    if (nx) foot.append(el("button", { type: "button", class: "ds-direct", "data-k": "next", onclick: () => ntSheetGo(nx.id), text: TX("conv.nt.next_q") }));
    if (!d.to.startsWith("auth:")) foot.append(el("button", { type: "button", class: "ds-direct", "data-k": "go", onclick: () => { ntSheetClose(false); ntJump(n); }, text: TX("conv.nt.see_in_chat") }));
    foot.append(el("button", { type: "button", class: "ds-opt rec c", "data-k": "close", onclick: () => ntSheetClose(), text: TX("common.close") }));
  }
  kids.push(foot);
  const box = NS.h.box, top = $(".fs-body", box) ? $(".fs-body", box).scrollTop : 0;
  if (!paintKeep(box, kids, ntSheetPaint)) return;
  $(".fs-body", box).scrollTop = top;
  ntOverflow(box);
  const again = keep ? box.querySelector(`[data-k="${keep}"]`) : null;
  if (again) again.focus({ preventScroll: true });
  const ta = ed ? box.querySelector(".dc-note") : null;
  if (ta && (ed.fresh || hadNote)) { ta.focus({ preventScroll: true }); ta.setSelectionRange(ta.value.length, ta.value.length); ed.fresh = false; }
}
async function noticeSheetOpen(id) {
  const pn = id && typeof id === "object" && id.pc ? id : null;
  let n = pn ? pqNoticeNow(pn) : ntById(id);
  if (!n && !pn) { await loadNotices(); n = ntById(id); }
  if (!n || !ntIsDec(n)) { toast(TX("conv.nt.handled")); return; }
  if (NS.node && NS.id === String(n.id) && !NS.pn === !pn) return;
  ntSheetClose(false);
  if (!pn && n.decision.draft && n.decision.state === "open") { ntDraftSheet(n); return; }
  ntSheetShow(String(n.id), null, pn);
}
function ntSheetShow(id, det, pn = null) {
  ntMoreOpen.clear();
  NS.id = id; NS.det = det; NS.pn = pn; NS.busy = false; NS.edit = NS.stash.get(id) || null; NS.stash.delete(id);
  const h = fsOpen({ labelledby: "ds-t", onClose: () => { if (NS.h === h) { NS.h = NS.node = null; NS.id = ""; NS.det = null; NS.edit = null; NS.pn = null; NS.stash.clear(); } } });
  NS.h = h; NS.node = h.node;
  ntSheetPaint();   // fsOpen already put the focus on the sheet itself: no option shows a ring until the keyboard moves to it
}

if (PUSH_ADDR.dec && !PUSH_FOLLOW) {
  const u = new URL(location.href);
  u.searchParams.delete("n");
  history.replaceState(history.state, "", u.pathname + u.search + u.hash);
  setTimeout(() => pushLand(PUSH_ADDR, { cold: true }), 500);
}

ntPaint();
loadNotices();
