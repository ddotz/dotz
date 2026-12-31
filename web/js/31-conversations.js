/* ---------- 채팅: the chat list (KakaoTalk-style) and the read position (Discord-style) ---------- */
// Data: GET /api/conversations (hub/conversations.ts) gives every conversation's newest real message, the owner's read position
// and the unread count; POST /api/read moves the position forward and every device hears {kind:"read"} on the event stream.
// ts(t).unread (the counter the switcher and the nav already use) is that server count, kept current by convNote.
// CONV: target -> { ts, text, from } | null, READ: target -> ISO read position | null (state is declared in 09-needs-you.js).
const CONV_KINDS = new Set(["message", "lane_message", "out", "lane_report", "result", "mail", "schedule", "watch"]);

// A message the conversation shows (same rule as hub/conversations.ts isRealMessage), and one that can be unread: not the owner's own, no restart note.
// A post edited in place (update_key) is a message only in 알림 / 작업 기록; elsewhere it is a progress note.
const convKeyedOk = e => e.update_key !== "progress" && isFixedT(eventTarget(e) || "");
const convReal = e => CONV_KINDS.has(e.kind) && !gatewayWake(e) && !(e.kind === "out" && e.update_key && !convKeyedOk(e));
// A gateway system line (`system`, 11-todo-strip.js sysLine) is a status, never unread (hub/conversations.ts countIncoming).
const convIncoming = e => convReal(e) && !OWNER.has(e.kind) && !cleanRestart(e) && !e.system;

// Same rule as hub/conversations.ts previewOf: the first meaningful lines, plain text. convPreview: the first, 120 chars.
function previewLines(raw, max) {
  const text = plainTable(noticeKo(parseTone(previewSrc(raw)).text, NK)), out = [];
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const plain = line.replace(/^\s*-#\s+/, "").replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_~`]+/g, "").replace(/\s+/g, " ").trim();
    if (plain && out.push(plain) >= max) break;
  }
  return out;
}
function convPreview(raw) {
  const [plain = ""] = previewLines(raw, 1);
  return plain.length > 120 ? `${plain.slice(0, 119)}…` : plain;
}
function convLastOf(e) {
  if (!convReal(e) || typeof e.ts !== "string") return null;
  const title = e.card && typeof e.card.title === "string" ? e.card.title : "";
  const text = convPreview(e.text) || convPreview(title) || (Array.isArray(e.files) && e.files.length ? TX("chat.att.file") : "");
  if (!text) return null;
  const from = e.kind === "message" || e.kind === "lane_message" ? "owner" : e.kind === "lane_report" || (typeof e.source === "string" && e.source.startsWith("lane:")) ? "session" : "bot";
  return { ts: e.ts, text, from };
}

// An ended session never counts unread (server rule: hub/conversations.ts unreadOf); a lane the state does not list yet is live.
const convEnded = t => { const l = isLaneT(t) && ((S && S.lanes) || []).find(x => `lane:${x.name}` === t); return !!l && !laneAlive(l); };
// A live message (called by ingestMsg once per new event): moves the row's preview and, unless the owner is looking at that
// conversation's bottom right now, adds to its unread count (server rule: hub/conversations.ts).
function convNote(e, t, was) {
  if (mbGone(t)) return;
  if (isMailT(t) && e.kind === "mail" && !MAILS.has(t)) mailPut(t, { subject: e.subject || "", from: e.from || "", source: e.source || "", at: e.ts, summary: e.summary || "", ...(e.todo ? { todo: e.todo } : {}), ...(e.questions ? { questions: e.questions } : {}), preview: e.preview || "", attachments: e.attachments || [], html: !!e.html, ...(e.inst ? { inst: e.inst } : {}) });
  const last = convLastOf(e);
  if (!last) return;
  convNewer(t, last);
  // `was`: the older version of an edited post, still unread = this one is the same unread message (counted once, like the hub does)
  const again = !!was && !(READ[t] && READ[t] >= was.ts);
  if (convIncoming(e) && !again && !convEnded(t) && !(READ[t] && READ[t] >= e.ts) && !(CV.key === t && chatStick && document.visibilityState === "visible")) { ts(t).unread++; renderBars(); }
  convSchedule();
}
// A mail the hub listed before and no longer does was deleted (on another device, or by the mailbox's own sync): it leaves this page too, and a view
// of it goes back to the list instead of answering "이 메일을 찾지 못했어요" on the next tap. A mail that only arrived live, or another computer's, is not touched.
// The list comes a page of mails at a time (hub/conversations-page.ts): CVP.next is the cursor of the older ones (empty = all loaded), CVP.counts the hub's
// counts over every mail, from the first page. A refresh of the first page only judges the mails inside its range; the older ones stay as loaded.
const CVP = { next: "", more: false, counts: null, busy: null };
function cvpAdjustMailFilter(k, delta) {
  const f = CVP.counts && CVP.counts.mail && CVP.counts.mail.filters;
  if (!f || typeof f[k] !== "number" || !delta) return;
  f[k] = Math.max(0, f[k] + delta);
}
let convHadMail = new Set();
const convInRange = (t, cursor) => {
  if (!cursor) return true;
  const at = cursor.indexOf("|"), ts0 = cursor.slice(0, at), last = CONV.get(t), ts1 = last ? last.ts : "";
  return ts1 > ts0 || (ts1 === ts0 && t <= cursor.slice(at + 1));
};
function convDropGone(items, cursor, whole) {
  const now = new Set(items.filter(it => it.mail).map(it => it.target)), gone = [...convHadMail].filter(t => !now.has(t) && !PQ.of.has(t) && (whole ? true : convInRange(t, cursor)));
  convHadMail = whole ? now : new Set([...convHadMail].filter(t => !gone.includes(t)).concat([...now]));
  if (!gone.length) return;
  for (const t of gone) { mailDrop(t); convDrop(t); mbUnselect(t); ts(t).unread = 0; }
  if (current === "chat" && gone.includes(target)) go("monitoring", MON.sel || "i:mail");
  mbRefresh();
}
// One load at a time: a call that comes while one runs makes it read again once it ends, and both callers get the same promise (02-basic-markdown.js latest).
function convLoad() { return latest("conv", convLoadNow); }
// A live event (one per mail) refreshes through this: the first runs at once; events during the load or the next LIVE_GAP ms collapse into one trailing run.
let LIVE_GAP = 2000;
function coalesced(fn) {
  let busy = false, queued = false;
  const run = async () => {
    busy = true; queued = false;
    try { await fn(); } finally { setTimeout(() => { busy = false; if (queued) run(); }, LIVE_GAP); }
  };
  const live = () => { if (busy) queued = true; else run(); };
  live.busy = () => busy;
  return live;
}
const mailLive = coalesced(() => { if (typeof rqSoon === "function") rqSoon(); return Promise.allSettled([convLoad(), loadIntegrations()]); });
const monitorsLive = coalesced(() => loadMonitors());
// The rows of one answer into the stores.
function convApply(items) {
  for (const it of items) {
    const t = it.target;
    if (mbGone(t, it.mail)) continue;
    if (it.mail) mailPut(t, it.mail);
    convNewer(t, it.last);
    let unread = it.unread | 0;
    const local = READ[t], last = CONV.get(t);
    // Our own read post may be ahead of what the server has answered with.
    if (local && (!it.read || local > it.read)) {
      if (last && last.ts <= local) unread = 0;
      else if (ts(t).hLoaded && (!last || ts(t).msgs.some(e => e.ts >= last.ts))) unread = Math.min(unread, ts(t).msgs.filter(e => e.ts > local && convIncoming(e)).length);
    }
    else READ[t] = it.read || null;
    ts(t).unread = unread;
  }
  mailCmtSync();
}
async function convLoadNow() {
  clearTimeout(convRetry);
  try {
    const r = await api("/api/conversations"), items = r.items || [], pg = r.page;
    convApply(items);
    if (r.counts) CVP.counts = r.counts;
    // Keep the cursor of the furthest page loaded; a refresh of the first page must not walk it back.
    if (!pg || !pg.more) { CVP.more = false; CVP.next = ""; }
    else if (!CVP.next || !CVP.more) { CVP.more = true; CVP.next = pg.next; }
    convDropGone(items, pg && pg.more ? pg.next : "", !pg || !pg.more);
    await convPin(CV.key || (typeof monCtx === "string" ? monCtx : ""));
    CV.loaded = true; CV.failed = false;
    renderBars();
    if (convCapture() || (CV.key && !CV.placed)) renderAll();   // the first paint of an opening waits for this (chatReady)
    convMaybeRead();
  } catch {
    convRetry = setTimeout(convLoad, 5000);
    CV.failed = true;
    if (CV.key && !CV.placed) renderAll();
  }
  convSchedule();
}
// A mail that is open but older than the pages loaded: asked for by its key, so its header and thread draw (hub: GET /api/conversations?target=).
async function convPin(t) {
  if (!CVP.more || !t || !isMailT(t) || MAILS.has(t)) return;
  try {
    const r = await api(`/api/conversations?target=${encodeURIComponent(t)}`);
    convApply(r.items || []);
    for (const it of r.items || []) if (it.mail) convHadMail.add(it.target);
  } catch { /* the mail just draws without its header */ }
}
// The next page of mails (older ones), when the hub says there are more. The mail list asks for it as the owner scrolls to its end; one at a time.
function convMore() {
  if (!CVP.more || !CVP.next) return Promise.resolve();
  if (CVP.busy) return CVP.busy;
  const from = CVP.next;
  CVP.busy = (async () => {
    try {
      const r = await api(`/api/conversations?before=${encodeURIComponent(from)}`), items = r.items || [];
      convApply(items);
      for (const it of items) if (it.mail) convHadMail.add(it.target);
      const pg = r.page || {};
      CVP.more = !!pg.more; CVP.next = pg.more ? pg.next : "";
      renderBars();
    } catch { /* the sentinel asks again at the next scroll */ }
  })().finally(() => { CVP.busy = null; });
  return CVP.busy;
}
const readMark = (t, at) => { READ[t] = at; }, convRepaint = () => { convSig = ""; convSchedule(); };
// Another device (or this one) moved a read position.
function convOnRead(e) {
  const t = e.target, at = e.ts;
  if (typeof t !== "string" || typeof at !== "string" || (READ[t] && READ[t] >= at)) return;
  READ[t] = at;
  const last = CONV.get(t);
  if (last && last.ts <= at) { ts(t).unread = 0; renderBars(); }
  else { clearTimeout(convReadT); convReadT = setTimeout(convLoad, 300); }
}

/* ---- read position of the open conversation ---- */
// Which conversation is on screen right now, and what was already read when it was opened: the "새 메시지" divider goes before the
// first unread message of that moment and stays until the owner leaves. A mail without a divider opens at its top, not at the bottom. Opening again after reading shows no divider.
let cvNextJump = null;
function cvReserveJump(t, ts) { cvNextJump = t && ts ? { t, ts } : null; }
function convSync() {
  const key = current === "chat" && !convListing() ? target : "";
  if (key === CV.key) {
    if (key && cvNextJump && cvNextJump.t === key) {
      CV.jump = cvNextJump.ts;
      cvNextJump = null;
    }
    crvSync();
    return false;
  }
  chatUnpin(); clearTimeout(CV.gateT);
  const jump = key && cvNextJump && cvNextJump.t === key ? cvNextJump.ts : "";
  if (jump) cvNextJump = null;
  Object.assign(CV, { key, div: "", divNode: null, jump, seeded: false, captured: false, failed: false, placed: false, full: false, snap: null, openAt: performance.now() });
  convCapture();
  crvSync();
  return !!key;
}
function convCapture() {
  if (!CV.key || CV.captured || !CV.loaded) return false;
  CV.captured = true;
  const at = READ[CV.key];
  if (!at || !(ts(CV.key).unread > 0)) return false;   // never opened before: nothing to compare with
  CV.div = at;
  if (CV.seeded) CV.placed = false;
  return true;
}
const convDivider = () => el("div", { class: "cv-new", role: "separator", "aria-label": TX("conv.unread_from") }, el("span", { text: TX("conv.read_to") }));
/* ---- where the timeline sits while an opening settles ---- */
// The first paint of an opening needs three answers: the history, the read position (/api/conversations, which decides the divider)
// and the todo plan (its strip pushes the timeline down). Until then "불러오는 중…" stays, so nothing is drawn at the wrong place
// first. A slow answer cannot hold it forever: the plan gives up after 0.7 s, the read position after 3 s (no divider then).
function chatReady() {
  if (!CV.key || CV.jump || CV.seeded) return true;   // a jump lands on its message and a stored copy (13-snapshot.js) shows at once: the plan's strip re-places them (chatPlace), a divider re-opens it (convCapture)
  const age = performance.now() - CV.openAt, convOk = CV.loaded || CV.failed || age > 3000, todoOk = TD.by[target] !== undefined || age > 700;
  if (convOk && todoOk) return true;
  clearTimeout(CV.gateT);
  CV.gateT = setTimeout(() => { if (CV.key && !CV.placed) renderAll(); }, Math.max(30, (todoOk ? 3000 : 700) - age));
  return false;
}
// After the timeline is drawn (renderAll0): the first drawing of an opening anchors the view to the divider (or the bottom when nothing is
// unread) in the same task, before any paint; later drawings keep the owner's place.
function chatOpen() {
  const snap = CV.snap; CV.snap = null;
  CV.full = true;
  if (!CV.key) { scrollChat(true); return; }
  if (!CV.placed) {
    if (CV.jump) {
      const m = ntFind(CV.jump), s = ts(CV.key);
      if (m && (m.dataset.ts === CV.jump || s.hLoaded)) {
        CV.placed = true;
        chatJump(m);
        if (m.dataset.ts === CV.jump) ntFlash(m);
        return;
      }
      if (!s.hLoaded) return;
      CV.placed = true;
      chatUnpin(); scrollChat(true); return;
    }
    CV.placed = true;
    // reloaded onto a new shell (23-installable-app-web.js): the place the owner was at, unless they were at the bottom
    const r = SHELL_RESTORE;
    if (r && r.key === CV.key && !r.stick && r.anchor) { shellRestoreDone(); CV.pinTs = r.anchor.ts; CV.pinOff = r.anchor.off; chatPin("at"); return; }
    chatPin(CV.divNode ? "div" : isMailT(CV.key) ? "top" : "bottom");   // a mail reads top-down: the first unread, else the start of the mail
    return;
  }
  if (CV.pin) chatPlace();
  else if (snap && !snap.stick) { timeline.scrollTop = snap.top; putChatStick(timeline.scrollTop + timeline.clientHeight >= timeline.scrollHeight - 40); $("#chat-jump").hidden = chatStick; }
  else scrollChat(true);
}
// A jump target (notice, toast, push, 답변 필요, ?m=) sits with its top just under the app bar, wherever the divider is, and stays there while
// images and code blocks settle (the pin re-places it before paint) until the owner touches the timeline.
function chatJump(node) {
  CV.pinTs = node.dataset.ts; CV.pinOff = null;
  chatPin("at");
}
// Every write to CV from another screen file goes through these (hub/web-structure-owners.json: CV is this file's).
function cvPinAt(ts, off) { CV.pinTs = ts; CV.pinOff = off; }
function cvJump(ts) { CV.jump = ts; }
function cvSeeded() { CV.seeded = true; }
function cvForget() { CV.drawn = ""; CV.divNode = null; }
function cvDivNode(node) { CV.divNode = node; }
function cvDrawn(sig) { CV.drawn = CV.divNode ? "" : sig; }
function cvFrom(ts) { CV.from = ts; }
function cvRange(from, low) { CV.from = from; CV.low = low; }
function cvStash(snap) { CV.snap = snap; CV.full = false; }
function cvKeep() { CV.snap = null; CV.full = true; }
function chatPin(kind) { CV.pin = kind; chatPlace(); }
function chatUnpin() { CV.pin = ""; }
// Put the view where the pin says. Runs right after the draw and again whenever the timeline or its content changes size (images,
// code blocks, the todo strip, the composer growing) - a ResizeObserver runs after layout and before paint, so no shift is ever shown.
function chatPlace() {
  if (!CV.pin || !timeline.clientHeight) return;   // the view is hidden: the observer places it once it shows
  let want = timeline.scrollHeight;
  if (CV.pin === "top") want = 0;
  else if (CV.pin === "div") {
    if (!CV.divNode || !CV.divNode.isConnected) return;
    want = timeline.scrollTop + CV.divNode.getBoundingClientRect().top - timeline.getBoundingClientRect().top - 12;
  } else if (CV.pin === "at") {   // a message found again by its ts (the timeline is redrawn, so no node is held), at its old distance from the top
    const n = [...tl.querySelectorAll("[data-ts]")].find(m => m.dataset.ts === CV.pinTs);
    if (n) {
      const a = timeline.getBoundingClientRect();
      const off = CV.pinOff == null ? Math.max(0, $("#appbar").getBoundingClientRect().bottom - a.top) + 20 : CV.pinOff;
      want = timeline.scrollTop + n.getBoundingClientRect().top - a.top - off;   // gone from the history: the bottom
    }
  }
  if (Math.abs(timeline.scrollTop - want) > 1) timeline.scrollTop = want;
  putChatStick(timeline.scrollTop + timeline.clientHeight >= timeline.scrollHeight - 40);
  $("#chat-jump").hidden = chatStick;
  convMaybeRead();   // what this placement put on screen is read now
}
let followH = 0;
new ResizeObserver(() => {
  chatPlace();
  const h = timeline.clientHeight, grew = followH && h !== followH;
  followH = h;
  if (grew && !CV.pin && chatStick && timeline.scrollHeight - timeline.scrollTop - h > 1) timeline.scrollTop = timeline.scrollHeight;
  convReadSoon();
}).observe(timeline);
new ResizeObserver(() => {
  chatPlace();
  convReadSoon();
}).observe(tl);
// The owner takes over by touching the timeline: the anchor lets go, the normal stick-to-bottom rules apply from there.
for (const ev of ["wheel", "touchstart", "pointerdown", "keydown"]) timeline.addEventListener(ev, chatUnpin, { passive: true });

// The open conversation counts as read (page visible): a chat up to the last message whose bottom edge is on screen (owner 2026-10-31: "들어가서
// 해당 메시지 하단까지 내 화면에 보이면 숫자 사라지게"), a mail as soon as it is on screen. It runs whenever what is on screen can change - the opening's
// placement, a scroll, the timeline or its content changing size (a new message, an image or card loading, a resize), the page showing again -
// so no scroll is ever needed, and nothing waits for the view to hold still. A mail opens at its top and reads top-down (chatOpen), so waiting
// for the bottom left a long mail unread however it was read (owner 2026-10-27); its unread is dotz's own read position (hub/reads.ts), never
// the real mailbox's flag, so a newer message of that mail still makes it unread again.
function convMaybeRead() {
  const t = CV.key;
  if (!t || t !== target || isRelayT(t) || !CV.placed || document.visibilityState !== "visible") return;
  convSeenResults(t);
  const mail = isMailT(t);
  if (!mail && !CV.captured) return;
  const s = ts(t), last = s.hLoaded && s.msgs.findLast(convReal);
  if (!last) return;
  if (READ[t] && READ[t] >= last.ts) { if (s.unread) { s.unread = 0; renderBars(); if (mail) mailReadPainted(); } return; }
  const at = mail ? last.ts : convSeenTs(last.ts);
  if (!at || (READ[t] && READ[t] >= at)) return;
  READ[t] = at;
  s.unread = at >= last.ts ? 0 : Math.min(s.unread, s.msgs.filter(e => e.ts > at && convIncoming(e)).length);   // the hub recounts it on the next load
  convPend.set(t, at);
  if (!convPendT) convPendT = setTimeout(convFlush, 150);
  renderBars();
  if (mail) mailReadPainted();
}
function convSeenResults(t) {
  const list = ntSeenUnread(t);
  if (!list.length || !timeline.clientHeight) return;
  const box = timeline.getBoundingClientRect(), top = Math.max(box.top, $("#appbar").getBoundingClientRect().bottom), room = box.bottom - top;
  const nodes = [...tl.querySelectorAll("[data-ts]")];
  for (const n of list) {
    const m = nodes.find(x => x.dataset.ts === n.at);
    if (!m) continue;
    const r = m.getBoundingClientRect(), shown = Math.min(r.bottom, box.bottom) - Math.max(r.top, top);
    if (r.height && shown >= Math.min(r.height, room / 2)) ntSeen(n, t);
  }
}
// A mail read on the page moves its row, the app's badge and the 안 읽음 filter now; once the hub holds the position its app counts raise
// (needs.unread, GET /api/integrations), and a peer's mail has its snapshot read again (34-peer-monitoring.js).
function mailReadPainted() { const m = MAILS.get(CV.key); if (m && m.read === false) m.read = true; monDirty(); }
function mailReadSynced(t) { if (typeof pqPc === "function" && pqPc(t)) pqSoon(); else loadIntegrations(); }
function convFlush() {
  convPendT = 0;
  for (const [t, at] of convPend) api("/api/read", "POST", { target: t, ts: at }).then(() => { if (isMailT(t)) mailReadSynced(t); }, () => { if (READ[t] === at) READ[t] = null; convLoad(); });
  convPend.clear();
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { convMaybeRead(); convLoad(); } });
// The newest drawn message whose bottom edge is inside the timeline's visible box (never past `newest`), "" when none is. Walks from the end, so
// it measures only the few messages at the bottom of the view.
function convSeenTs(newest) {
  if (!timeline.clientHeight) return "";
  const bottom = timeline.getBoundingClientRect().bottom + 1, nodes = tl.querySelectorAll("[data-ts]");
  for (let i = nodes.length - 1; i >= 0; i--) {
    const r = nodes[i].getBoundingClientRect();
    if (r.height && r.bottom <= bottom) return nodes[i].dataset.ts > newest ? newest : nodes[i].dataset.ts;
  }
  return "";
}
// A layout change can bring a message's bottom on screen without a scroll (content settling after the pin let go, the window growing):
// immediate on the first event, throttled to ~8Hz during continuous scroll, with a trailing check once scroll settles.
let convReadAt = -120;
function convReadSoon() {
  if (convReadF) return;
  const wait = 120 - (performance.now() - convReadAt);
  if (wait > 0) {
    if (!convReadT) convReadT = setTimeout(() => { convReadT = 0; convReadSoon(); }, wait);
    return;
  }
  convReadF = requestAnimationFrame(() => { convReadF = 0; convReadAt = performance.now(); convMaybeRead(); });
}

// Which conversation this page shows ("" = hidden or not a chat), so the hub keeps that conversation's answers out of the notices (POST /api/viewing).
// Sent when it changes and every 20 s while it stays (the hub counts a report older than 60 s as gone). A report that failed is tried again after 10 s, then 20, 40, 60 (a changed view goes at once).
const VIEW = { id: Math.random().toString(36).slice(2) + Date.now().toString(36), sent: "", at: 0, tried: "", fails: 0, retryAt: 0 };
function viewReport(unload) {
  const spId = current === "space" ? ((typeof SP !== "undefined" && SP && SP.cur) || parseHash().t || "") : "";
  const conv = !unload && document.visibilityState === "visible" ? (current === "chat" ? target : spId ? `space:${spId}` : "") : "";
  if (!unload && conv === VIEW.tried && Date.now() < VIEW.retryAt) return;
  if (conv === VIEW.sent && (!conv || Date.now() - VIEW.at < 20000)) return;
  VIEW.sent = VIEW.tried = conv; VIEW.at = Date.now();
  if (unload) fetch("/api/viewing", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: VIEW.id, conv }), keepalive: true }).catch(() => {});
  else api("/api/viewing", "POST", { id: VIEW.id, conv }).then(() => { VIEW.fails = 0; VIEW.retryAt = 0; }, () => { VIEW.sent = "?"; VIEW.retryAt = Date.now() + Math.min(60000, 10000 * 2 ** VIEW.fails++); });
}
document.addEventListener("visibilitychange", () => viewReport());
addEventListener("pagehide", () => viewReport(true));
setInterval(() => { if (!document.hidden) viewReport(); }, 2000);

/* ---- the list ---- */
function convRows() {
  if (relayCur()) return typeof rvConvRows === "function" ? rvConvRows(relayCur()) : (rvEnsure(() => convRepaint()), [{ t: relayCur(), name: targetName(relayCur()), hint: RELAY.note[relayCur()] || "", open: () => rvEnsure(() => relayOpenChat(relayCur())) }]);   // another computer is the chosen one: its list, from what it sent (44-relay-views.js)
  const at = t => (CONV.get(t) || {}).ts || "";
  const prow = t => ((PRJ && PRJ.projects) || []).find(p => !p.builtin && prjChat(p) === t) || null, pinned = t => (prow(t) || {}).pinned ? 0 : 1;
  const projects = projTargets().map((t, i) => ({ t, i })).sort((a, b) => pinned(a.t) - pinned(b.t) || at(b.t).localeCompare(at(a.t)) || a.i - b.i).map(x => x.t);
  const mk = t => { const last = CONV.get(t) || null; return { t, last, name: targetName(t), hint: last ? convPreview(last.text) : "", unread: ts(t).unread, need: convNeeds(t) }; };
  const all = (S && S.lanes) || [], own = new Set(projects), laneT = l => `lane:${l.name}`;
  const sess = l => { const t = laneT(l); const m = mk(t); const badge = sessionState(l); return { ...m, badge: badge === SESSION_WORD.run ? null : badge, hint: convPreview(l.lastText) || m.hint || homeRunLine(t) }; };
  const rank = l => { const s = sessionState(l); return s === SESSION_WORD.wait || convNeeds(laneT(l)) ? 0 : s === SESSION_WORD.run ? 1 : s === SESSION_WORD.done ? 3 : 2; };
  const byStart = (a, b) => String(a.startedAt || "").localeCompare(String(b.startedAt || ""));
  const live = all.filter(laneAlive).sort(byStart), home = new Map(live.map(l => [l, laneChat(l)]));
  const kids = t => live.filter(l => home.get(l) === t).sort((a, b) => rank(a) - rank(b));
  const project = t => {
    const ls = kids(t), st = prjState({ ...(prow(t) || {}), key: t, lanes: ls.map(l => ({ ...l, live: true, waiting: rank(l) === 0 })) });
    return { ...mk(t), kids: ls, pj: { tone: st.tone === "att" ? "warn" : st.tone, word: st.k === "idle" && ls.length ? SESSION_WORD.done[0] : st.word, folded: PJ_FOLD.has(t) } };
  };
  const projs = projects.map(project), opened = r => r.t === target || r.kids.some(l => laneT(l) === target), busy = r => r.kids.some(l => rank(l) < 2);
  const page = projs.filter((r, i) => i < CVF.more || opened(r) || busy(r));
  const nest = r => {
    if (!r.kids.length) return [];
    const shown = r.pj.folded ? r.kids.filter(l => rank(l) === 0 || laneT(l) === target) : r.kids, hid = r.kids.filter(l => !shown.includes(l));
    const words = r.kids.map(l => sessionState(l)[0]), parts = [...new Set(words)].map(w => `${w} ${words.filter(x => x === w).length}`);
    const fold = { k: `fold:${r.t}`, of: r.t, fold: true, expanded: !r.pj.folded, sub: true, name: TX("conv.pj.sessions", { n: r.kids.length }), hint: parts.join(" · "), av: el("span", { class: "cv-av", "aria-hidden": "true" }, icon("lanes")), unread: hid.reduce((n, l) => n + ts(laneT(l)).unread, 0), sel: false, open: () => cvFold(r.t) };
    return [fold, ...shown.map(l => ({ ...sess(l), name: l.title || l.name, sub: true, of: r.t }))];
  };
  // The fixed rows, then the sessions of no project that run or wait (기타 진행 중), then the projects (owner 2026-11-29: what runs now sits above the project list, as on another computer's list, 44-relay-views.js).
  const out = [MAIN, ...(quickOn() ? ["quick"] : []), "worklog"].map(mk);
  const { wait, run } = sessionsNow(), free = l => !own.has(home.get(l)), now = [...wait, ...run].filter(free);
  const rest = all.filter(l => { const t = laneT(l); return free(l) && !now.includes(l) && (t === target || (laneAlive(l) && (ts(t).unread || convNeeds(t)))); });
  if (now.length) out.push({ header: TX("conv.sec.other"), sec: true }, ...now.map(l => ({ ...sess(l), name: sessionHead(l) })));
  if (rest.length) out.push({ split: true }, ...rest.map(sess));
  out.push({ header: TX("common.projects"), sec: true, add: true });
  if (!projs.length && CV.loaded) out.push({ empty: TX("conv.pj.none") });
  for (const r of page) out.push(r, ...nest(r));
  if (projs.length > page.length) out.push({ more: projs.length - page.length });
  const ended = endedLanes();
  if (ended.length) out.push({ split: true }, { ended: true, key: `${ended.map(l => { const m = endedMark(l); return `${l.name}:${m.unread}:${m.need ? 1 : 0}`; }).join("|")}|${endedOpen}` });
  out.push({ read: true });
  return out;
}
function cvFold(t) {
  pjFoldFlip(t); convSig = ""; convPaint();
  const row = convSide.querySelector(`.cv-row.cv-fold[data-k="${CSS.escape(`fold:${t}`)}"]`);
  if (row) row.focus();
}
// Rows in their cards: a section label stands on the page, every run of rows between them is one card.
function convCards(rows) {
  const nodes = [];
  let box = null;
  for (const r of rows) {
    if (r.read) { const b = convReadBtn(); if (b) nodes.push(b); continue; }
    if (r.split) { box = null; continue; }
    if (r.header) { nodes.push(r.add ? el("div", { class: "cv-sec sec sec-act" }, el("span", { text: r.header }), el("button", { class: "btn text sm", type: "button", "data-k": "new-project", onclick: () => loadChunk("new-project").then(() => npOpen(isRelayT(String(r.add)) ? r.add : undefined)) }, icon("add"), TX("conv.pj.new"))) : el("div", { class: "cv-sec", role: "presentation", text: r.header })); box = null; continue; }
    if (!box) nodes.push(box = el("div", { class: "cv-card" }));
    box.append(convRow(r));
    if (r.more) box = null; // 더 보기 is its card's last line: rows after it start their own card
  }
  return nodes;
}
// The two fixed rows alone cannot tell a list still loading, or one that failed, from a settled one: the line under them says which (never both, never before the first load).
const cvState = () => CV.loaded ? null : CV.failed ? emptyNode(TX("conv.load_failed"), () => convLoad()) : emptyNode(TX("common.loading"));
const FIXED_DESC = { alert: TX("conv.fixed.alert"), worklog: TX("conv.fixed.worklog"), quick: TX("conv.fixed.quick") };

/* ---- a long list: a page of projects, 읽음 처리 ---- */
// more: projects drawn (CVF_PAGE more per 더 보기). What waits on an answer is on the 알림 screen's 처리할 것.
const CVF_PAGE = 40;
const CVF = { more: CVF_PAGE };
// A conversation waits on the owner: an open decision asked there, a loose [ask] notice of it, or a session's question (same rules as 30-notices.js ntNeeds).
// the same rule as the home 답변 필요 list: a gateway question it handles itself (nyHandled) is news there, not a need here
const convNeeds = t => ntHasDecision(t) || NT.items.some(n => ntNeeds(n) && !nyHandled(n) && (n.src || n.open) === t) || !!(isLaneT(t) && targetInfo(t).ask);
const convListed = () => [MAIN, ...(quickOn() ? ["quick"] : []), "worklog", ...((S && S.lanes) || []).filter(laneAlive).map(l => `lane:${l.name}`), ...projTargets()];
// 읽음 처리, under the list: it takes only what needs no answer, so a conversation waiting on the owner keeps its unread.
function convReadBtn() {
  const fyi = convListed().filter(t => ts(t).unread > 0 && !convNeeds(t) && CONV.get(t));
  return fyi.length ? el("div", { class: "cv-foot" }, el("button", { class: "btn text cv-read", type: "button", "data-k": "read", title: TX("conv.read_title"), onclick: ev => convReadAll(ev.currentTarget, fyi), text: TX("conv.read_n", { n: fyi.length }) })) : null;
}
// The listed conversations are read up to their newest message here at once and on the hub (POST /api/read, one per conversation); a failure
// re-reads the counts from the hub and says why (busy toasts it).
const convReadAll = (btn, list) => busy(btn, async () => {
  const was = list.map(t => [t, READ[t], ts(t).unread]);
  for (const t of list) { READ[t] = CONV.get(t).ts; ts(t).unread = 0; }
  renderBars(); convSig = ""; convSchedule();
  const res = await Promise.allSettled(list.map(t => api("/api/read", "POST", { target: t, ts: READ[t] })));
  const bad = res.filter(r => r.status === "rejected");
  if (bad.length) {
    for (const [t, r, u] of was) if (res[list.indexOf(t)].status === "rejected") { READ[t] = r; ts(t).unread = u; }
    renderBars(); convSig = ""; convSchedule(); convLoad();
    throw new Error(TX("conv.read_failed", { n: bad.length, why: bad[0].reason.message }));
  }
  toast(TX("conv.read_done", { n: list.length }));
});
// Every row has an icon, never a letter (so any name reads the same): the app's own mark for the main assistant, a bell / list for the fixed
// feeds, the folder the 프로젝트 tab uses for a project, the session icon for a session.
function convAvatar(t) {
  if (isRowT(t)) return el("span", { class: "cv-av nt", "aria-hidden": "true" }, icon(t === "alert" ? "bell" : t === "quick" ? "chat" : "list"));
  return el("span", { class: "cv-av", "aria-hidden": "true" }, t === MAIN ? el("span", { class: "logo" }) : icon(isLaneT(t) ? "lanes" : isProjT(t) ? "projects" : "chat"));
}
// The one list row of 채팅, 프로젝트 and 모니터링. A chat target (r.t) opens its conversation; r.open / r.sel / r.av let another list say what a tap opens,
// which row is open and which icon it wears. A row is { header } for a group label, { ended } for the folded ended sessions, or
// { name, badge: [word, tone], unread }, with an optional one-line preview (hint) under the name. A row never shows a time: the name and the content tell what it is.
function convRow(r) {
  if (r.header) return el("div", { class: "cv-gh", role: "presentation", text: r.header });
  if (r.empty) return emptyNode(r.empty);
  if (r.more) return moreRow(TX("conv.more_projects", { n: r.more }), () => { CVF.more += CVF_PAGE; convSig = ""; convSchedule(); });
  if (r.ended) return endedGroup() || "";
  const sel = r.sel !== undefined ? r.sel : r.t === target && current === "chat";
  // 채팅 목록은 시제품의 채팅 행 (proto .li): 아이콘, 제목·미리보기, 오른쪽에 시각과 대기 표시. 모니터링 목록은 시각 없이 그대로예요.
  const when = !monCtx && r.last && r.last.ts ? prjAgo(Date.parse(r.last.ts)) : "";
  const badge = r.badge || (r.t && isRelayT(r.t) ? [TX("misc.pr.relay"), "ok"] : null);
  const needPill = !monCtx && r.need && r.unread > 0 && !r.draftBadge && !r.chips && !r.k && !badge;
  const pjTone = r.pj ? (r.need ? "warn" : r.pj.tone) : "";
  const dot = needPill ? null
    : pjTone ? el("span", { class: `dot ${pjTone}`, role: "img", "aria-label": r.need ? TX("common.needs_reply") : r.pj.word })
    : r.need && !r.chips && !r.k && !badge ? el("span", { class: "dot warn", role: "img", "aria-label": TX("common.needs_reply") })
    : null;
  const nbCls = r.draftBadge ? "nb drafted" : needPill ? "nb warn" : "nb";
  const nbAria = needPill ? `${TX("common.needs_reply")} · ${TX("conv.unread_n", { n: r.unread })}` : TX("conv.unread_n", { n: r.unread });
  return el("button", { class: `cv-row tap-btn${r.sub ? " sub" : ""}${r.hint ? " pv" : ""}${r.unread || r.bold ? " unread" : ""}${sel ? " on" : ""}${r.last || r.hint ? "" : " none"}${r.fold ? " cv-fold" : ""}`, type: "button", "data-t": r.t || null, "data-k": r.k || null, "data-of": r.of || null, "aria-current": sel ? "true" : null, "aria-expanded": r.fold ? String(!!r.expanded) : null, onclick: r.open || (() => go("chat", r.t)) },
    r.av || convAvatar(r.t),
    el("span", { class: "cv-b" }, el("span", { class: "cv-n", title: r.name, text: r.name }), r.hint ? el("span", { class: "cv-p", text: r.hint }) : null),
    el("span", { class: "cv-m" }, when ? el("span", { class: "cv-t", text: when }) : null, el("span", { class: "cv-m2" }, dot, ...(r.chips || []).map(c => el("span", { class: `tag ${c[1]}`, text: c[0] })), cntSpan(`cv-row:${r.t || r.k || r.name}`, nbCls, r.unread, { "aria-label": nbAria }), r.unreplied ? unrepCount(r.unreplied) : null, badge ? el("span", { class: `tag ${badge[1]}`, text: badge[0] }) : null)));
}
const convSide = el("aside", { id: "chat-convo", class: "cv-side", "aria-label": TX("conv.list_aria") });
// Wide screens: the name and state of the open conversation above its timeline (phones put the name in the app bar).
const convHead = el("div", { id: "cv-head", class: "cv-head" });
$("#v-chat").prepend(convSide, convHead);
// Over a monitor's conversation (monChatTopNodes in 30-monitoring.js).
const monChatTop = el("div", { id: "mon-chat-top", class: "mon-chat-top", hidden: true });
convHead.after(monChatTop);

function convPaintHead() {
  asSync();
  if (isProjT(target) && !PRJ && !PRJ_FAIL) prjLoad().then(convSchedule);
  const i = targetInfo(target), state = isRelayT(target) ? RELAY.note[target] || "" : isRowT(target) ? FIXED_DESC[target] : isMailT(target) ? mailSender((MAILS.get(target) || {}).from) || TX("common.mail") : isSettingsT(target) ? TX("conv.settings_hint") : targetState(target)[0], k = monCtx && !isSettingsT(target) ? monItemOf(target) : "", app = k ? monSettingsApp(monItems().find(x => x.key === k)) : "", pv = pvTogBtn(), sig = `${target}|${targetName(target)}|${state}|${monCtx ? pqSelf() : ""}|${!!pjMenuOn()}|${app}|${!!AS.by[app]}|${monCtx ? MON.sel : ""}|${!!pv}`;
  if (sig === convHeadSig) return;
  convHeadSig = sig;
  // 시제품의 대화 머리 (proto .cv-hd): 제목 16/22 600 한 줄, 그 아래 상태 한 줄, 오른쪽에 그 대화의 동작.
  const acts = [pv, isLaneT(target) ? cvMenuBtn() : null, pjMenuOn() ? pmMenuButton(() => pmOfTarget(target), "cvmenu") : null, isSettingsT(target) ? asMoreBtn(settingsApp(target)) : null, ...asEntry(app)].filter(Boolean);
  // 모니터링에서 연 대화(메일·설정)는 그 목록의 머리 그대로 아바타와 이름·상태 줄을 둬요.
  if (monCtx) clear(convHead).append(...[convAvatar(target), el("span", { class: "cv-b" }, el("span", { class: "cv-n" }, targetName(target), pqLabel({ pc: pqPc(target) })), el("span", { class: "cv-p", text: state })), ...acts].filter(Boolean));
  else clear(convHead).append(...[el("span", { class: "cv-hd-b" }, el("span", { class: "cv-hd-t", title: targetName(target) }, targetName(target)), el("span", { class: "cv-hd-s", text: state })),
    acts.length ? el("span", { class: "cv-hd-a" }, ...acts) : null].filter(Boolean));
}
// A project's conversation gets the project page's ⋯ menu (수정 / 삭제, built by pmMenuButton in 19-project-main.js) once the project is known.
const pjMenuOn = () => isProjT(target) && !!pmOfTarget(target);
// A session's actions (stop, restart, model) are the home card's ⋯ menu (08-home.js homeMenu), here in the conversation's header: in the head on wide screens, in the app bar on a phone.
const cvMenuBtn = () => el("button", { class: "ib cvmenu", type: "button", "aria-label": TX("misc.pane.menu"), title: TX("misc.pane.menu"), "aria-haspopup": "listbox", "aria-expanded": "false", onclick: ev => homeMenu(ev.currentTarget, target, true) }, icon("more"));
const cvAppMenu = cvMenuBtn();
cvAppMenu.id = "cvmenu"; cvAppMenu.hidden = true;
$("#vtog").before(cvAppMenu);
const pjAppMenu = pmMenuButton(() => pmOfTarget(target), "cvmenu");
pjAppMenu.id = "pjmenu"; pjAppMenu.hidden = true;
cvAppMenu.before(pjAppMenu);
// The rows of 진행 중 and the card they stand in; a group that is gone with its last session leaves whole (header and card), so the rows below do not jump.
const cvRunHead = () => [...convSide.querySelectorAll(".cv-sec")].find(s => s.textContent === TX("conv.sec.other"));
const cvRunRows = () => [...((cvRunHead() || {}).nextElementSibling || document.createElement("i")).querySelectorAll(":scope > .cv-row")];
function cvRunSlot() {
  const head = cvRunHead();
  if (head) return head.nextElementSibling;
  const pj = convSide.querySelector(".cv-sec.sec-act"), n = pj && pj.nextElementSibling, last = n && n.matches(".cv-card") ? n : pj;
  if (!last) return null;
  const unit = el("div", { class: "cv-grp" }, el("div", { class: "cv-sec", role: "presentation", text: TX("conv.sec.other") }), el("div", { class: "cv-card" }));
  last.after(unit);
  return { parent: unit.lastElementChild, unit };
}
const cvKeyed = () => [...convSide.querySelectorAll(".cv-row[data-t], .cv-row[data-k]")];
const cvRowKey = n => n.dataset.t || n.dataset.k;
function cvAnchor() {
  const top = convSide.getBoundingClientRect().top, n = cvKeyed().find(r => r.getBoundingClientRect().bottom > top);
  return n ? { k: cvRowKey(n), y: n.getBoundingClientRect().top } : null;
}
function cvAnchorBack(pin, top) {
  const n = pin && cvKeyed().find(r => cvRowKey(r) === pin.k);
  convSide.scrollTop = top && (n ? Math.round(top + n.getBoundingClientRect().top - pin.y) : top);
}
const cvNestSlot = of => (PJ_FOLD.has(of) ? null : (cvKeyed().find(r => r.dataset.t === of) || {}).parentElement || null);
function cvLeaveKeep() {
  const nest = new Map(cvKeyed().filter(r => r.dataset.of).map(r => [cvRowKey(r), r.dataset.of])), run = new Set(cvRunRows().map(cvRowKey));
  return motionKeep(cvKeyed, cvRowKey, k => (nest.has(k) ? cvNestSlot(nest.get(k)) : run.has(k) ? cvRunSlot() : null));
}
function convPaint() {
  convRaf = 0;
  if (current !== "chat") return;
  convTitle();
  mailSentDraw();
  mbReplyPaint();
  if (monCtx && isSettingsT(target)) monSelSet(monItemOf(target) || MON.sel);   // the monitor list may have loaded after this conversation opened
  const two = mxTwo(), items = monCtx ? monItems() : null, rows = items ? monListRows(items, items.find(i => i.key === MON.sel) || null) : convRows();
  const monExtra = monCtx && !two ? [typeof monTab === "function" ? monTab() : "", typeof hideUnreadOn === "function" && hideUnreadOn(), typeof cnSideSig === "function" ? cnSideSig(items) : 0] : 0;
  const sig = JSON.stringify([rows.map(r => [r.t, r.k, r.key, r.name, r.last, r.unread, !!r.draftBadge, r.badge, r.dotOnly, r.header, r.hint, r.sel, r.need, r.more, r.empty, r.pj, r.sub, r.expanded, r.acc ? [r.acc.expanded, typeof monAccSig === "function" ? monAccSig(r.acc) : 0] : 0]), target, current, !!monCtx, monExtra, CV.loaded, CV.failed, two ? [two.esig, MX.box] : 0]);
  if (sig !== convSig && motionAfter(convSide, convPaint)) return;   // a session leaves 진행 중 right now: the list is drawn once it is gone
  if (sig !== convSig) {
    convSig = sig;
    const keep = !monCtx && !two && CV.loaded && convSide.offsetParent ? cvLeaveKeep() : () => {};
    convSide.setAttribute("aria-label", two ? TX("common.mailbox") : monCtx ? TX("shell.aria.monitoring_list") : TX("conv.list_aria"));
    const top = convSide.scrollTop, pin = top ? cvAnchor() : null;
    // A conversation opened from 모니터링 keeps 모니터링's own panel (sections, cards, bars, tabs, channels: 30-monitoring.js + 30-connections-v2.js).
    clear(convSide).append(...(two ? mxPaneNodes(two) : monCtx ? monSideNodes(rows) : [...convCards(rows), cvState()].filter(Boolean)));
    if (monCtx) {
      monDecorateRows(convSide, items);
      if (!two && typeof cnPaint === "function") cnPaint(items, convSide);
    }
    cvAnchorBack(pin, top);
    keep();
  }
  convSide.classList.toggle("mon-side", !!monCtx && !two);
  convSide.classList.toggle("app-side", !!two);   // the mail app's panel stands beside the open mail (the app frame, 20-monitoring.css)
  $("#v-chat").classList.toggle("app-two", !!two);
  $("#v-chat").classList.toggle("mon-ctx", !!monCtx);
  const mit = items ? monChatIt(items) : null, topSig = mit ? JSON.stringify([mit.key, mit.msig, mit.unread]) : "";
  $("#v-chat").classList.toggle("mon-two", !!mit);
  monChatTop.hidden = !mit;
  if (topSig !== monChatTop.dataset.sig) { monChatTop.dataset.sig = topSig; clear(monChatTop); if (mit) monChatTop.append(...monChatTopNodes(mit).filter(Boolean)); }
  $("#v-chat").classList.toggle("no-composer", !convTakesText(target));
  $("#al-bar").hidden = convTakesText(target);
  convPaintHead();
  pvSync(); pvAddr();
  paneHeads();
  crvSync();
}
// Whether the owner can type into conversation t. The 알림 record is read-only (no composer): a question asked there is answered in its sheet (30-notices.js ntDirect).
const convTakesText = t => t !== "alert";
function convAlertAsk() {
  const edge = $("#timeline").getBoundingClientRect().bottom, rows = [...$("#tl").querySelectorAll("[data-ts]")].filter(r => r.getBoundingClientRect().top < edge), row = rows[rows.length - 1];
  const e = row && ts("alert").msgs.find(m => m.ts === row.dataset.ts);
  if (e) rpStart(row, "", MAIN, e);
  go("chat", MAIN);
  rpPaint();
  $("#text").focus({ preventScroll: true });
}
function convSchedule() { if (!convRaf) convRaf = requestAnimationFrame(convPaint); }

/* ---- app bar ---- */
// Phone, inside a conversation: back arrow to the list and the conversation's name as the title.
function convOnPhone() { return current === "chat" && narrowChat() && !chatList; }
function convTitle() {
  if (current === "chat") $("#title").textContent = convOnPhone() ? targetName(target) : monCtx ? titles.monitoring : titles.chat;
  else if (current === "monitoring") $("#title").textContent = monConv() && narrowChat() ? monName() : titles.monitoring;
  // Inside any item the bar's back names that item (‹ 메일, ‹ 카카오톡, ‹ 답장 대기); a mail screen names itself (monName); the list and the home say 모니터링.
  if (current === "monitoring") { const at = monConv() ? monItems().find(i => i.key === MON.sel) : null; $("#back .bk-l").textContent = at ? (MX.it ? monName() : at.name) : titles.monitoring; }
  const tag = (current === "chat" && monCtx && convOnPhone()) || (monConv() && narrowChat()) ? pqLabel(monItems().find(i => i.key === MON.sel)) : null;
  if (tag) $("#title").replaceChildren(el("span", { class: "ttx", text: $("#title").textContent }), tag);
  cvAppMenu.hidden = !(convOnPhone() && isLaneT(target));
  pjAppMenu.hidden = !(convOnPhone() && pjMenuOn());
  if (asBar) asBarSync(narrowChat() ? monDetailApp() : "");
  if (asMoreBar) asMoreSync(convOnPhone() && isSettingsT(target) ? settingsApp(target) : narrowChat() ? monDetailApp() : "");
}
function convChrome() {
  const conv = convOnPhone() || (monConv() && narrowChat()), back = !!backTarget() || conv, bar = $("#appbar"), up = !narrowChat() && (monConv() || (!!monCtx && current === "chat"));
  $("#back").hidden = !back;
  // Inside an app on a wide screen the bar's back button reads ‹ 모니터링 in the title's place; the app's own name stands in its head.
  $("#back").classList.toggle("mon-up", up);
  $("#back").setAttribute("aria-label", up ? (MX.it && MX.scr ? TX("conv.back_mail") : TX("conv.back_mon")) : TX("common.back"));
  bar.classList.toggle("back", back);
  bar.classList.toggle("cvconv", conv);
  bar.classList.toggle("mon-in", narrowChat() && (monConv() || (!!monCtx && current === "chat")));   // an app, a mail or a room of 모니터링 on a phone: no usage ring, the title gets the room (20-monitoring.css)
  $("#v-chat").classList.toggle("cv-listing", convListing());
  const listing = current === "monitoring" && MON.list, was = $("#v-monitoring").classList.contains("cv-listing");
  $("#v-monitoring").classList.toggle("cv-listing", listing);
  if (listing && !was) $("#mon-side").scrollTop = MON.top | 0;
  asPaneSync();
  if (current === "monitoring") monSchedule();
  if (convListing()) $("#vtog").hidden = true;
  convTitle();
  convSig = ""; convHeadSig = "";
  convSchedule();
  crvSync();
}
matchMedia("(max-width: 1099px)").addEventListener("change", () => {
  if (current === "projects" || current === "project") go(current, current === "project" ? ppCur : undefined);
  convChrome();
  if (convSync()) renderAll();
  document.querySelectorAll(".thead").forEach(b => { b.dataset.sig = ""; });
  renderBars();
  crvSync(true);
});
convLoad();

/* ---- shell: the notice bell and the sidebar's computer row (22-shell.css) ---- */
// The bell opens the 알림 screen (31-notices-screen.js); its count comes from paintBell (09-needs-you.js), fed by every notice change.
$("#bell").prepend(icon("bell"));
$("#bell").title = TX("conv.bell_title", { key: isMac ? "⌘/" : "Ctrl+/" });
$("#bell").onclick = nscGo;
$("#al-ask").onclick = convAlertAsk;
