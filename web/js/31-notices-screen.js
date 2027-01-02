/* ---------- 알림 화면 (#notices): the bell opens it, it is its own screen (prototype site/prototype/s-notices.js) ---------- */
// Three groups of one row shape: 처리할 것 (an answer, a failure or a lost login that still waits), 새 소식 (unread) and 지난 알림. The filter only hides
// rows. Unread changes by a tap on a row, the x and 모두 읽음, never by looking (the old ntSeen is gone). Data: NT.items (30-notices.js); API:
// POST /api/notices/read {ids}, /:id/handled, /:id/dismiss, /:id/undismiss. State NSC lives in 04-state.js (go() needs it before this file runs).
const NSC_FILTERS = [["all", TX("misc.nsc.all")], ["ask", TX("common.needs_reply")], ["result", TX("settings.notify.result_label")], ["news", TX("settings.notify.news_label")], ["alert", TX("settings.notify.alert_label")]];
const NSC_GROUPS = [["need", TX("misc.nsc.g_need")], ["news", TX("settings.notify.news_label")], ["past", TX("misc.nsc.g_past")]];
const NSC_PAGE = 50;   // 새 소식 / 지난 알림 rows drawn at a time (NSC.lim starts at the same 50, 04-state.js)
const NSC_X = { need: TX("misc.nsc.x_done"), news: TX("misc.nsc.x_read"), past: TX("misc.clear") };
// 처리할 것 lists every open question, so a busy day is hundreds of rows. A list opened from the top builds the first NSC_FIRST rows (a screenful and more) and the
// rest follow NSC_STEP per frame (nscFill), so the screen shows at once and no single task runs long. A paint that must find a row at once (the way back to a place, a live update
// that holds the reader's place) builds them all.
const NSC_FIRST = 24, NSC_STEP = 48;
let nscTodo = [], nscFillRaf = 0;   // lists whose last rows are still to come: { list, tail, g, more }

// The list: a notice with an id that is not a quiet watch check (log). A conversation's unread answer (conv) is listed too, under 새 소식. Every count is this list's unread.
const nscListed = n => !!n.id && n.cls !== "log" && !n.dismissed;
const nscFits = (n, k) => k === "all" || n.cls === k || (k === "news" && n.cls === "conv");
const nscIn = k => NT.items.filter(n => nscListed(n) && nscFits(n, k));
const nscUnreadIn = k => {
  const now = Date.now();
  return NT.items.reduce((c, n) => {
    if (!nscListed(n) || n.read || !nscFits(n, k)) return c;
    const d = n.decision;
    if (d && d.state === "open" && ((d.hold && d.hold.state === "held") || d.expired || (d.expires_at && Date.parse(d.expires_at) <= now))) return c;
    return c + 1;
  }, 0);
};
const nscOrderNeeds = n => !!n && (n.nk === "order" || (typeof orderHasCard === "function" && orderHasCard(n.order)))
  && !n.dismissed && !n.ignored && !n.handled
  && (n.order ? (n.order.status === "awaiting_approval" || n.order.status === "handoff" || n.order.status === "blocked") : (!n.read && n.tone === "wait"));
const nscGroup = n => (ntLaterTwin(n) ? "past" : ntNeeds(n) || n.waits || nscOrderNeeds(n) ? "need" : n.read ? "past" : "news");
const nscOpenDec = n => ntIsDec(n) && ((n.decision.state === "open" && !n.decision.expired && !(n.decision.expires_at && Date.parse(n.decision.expires_at) <= Date.now())) || (!!n.decision.hold && n.decision.hold.state === "held"));
const nscReadable = () => nscIn(NSC.f).filter(n => !n.read && !ntNeeds(n) && !ntLaterTwin(n));
const nscLoginCard = n => !!n.decision && (String(n.decision.to || "").startsWith("auth:") || (n.decision.options || []).some(o => o.action === "watch-reconnect"));
const nscTone = n => ntNeeds(n) || n.waits === "login" || nscLoginCard(n) || nscOrderNeeds(n) || n.tone === "warn" || n.tone === "wait" ? "warn" : n.tone === "fail" ? "err" : n.tone === "done" || n.cls === "result" ? "ok" : "";
// The tag word of the prototype's D.notices, from the notice's own kind, tone and app: the app is the integration key (mail, kakao, instagram/youtube/site = 댓글)
// or the prefix of the conversation it lives in. A word the data does not give is not made up: the rest is 감시 / 경고 / the app's name / 새 소식.
const NSC_APP_TAG = { mail: TX("common.mail"), kakao: TX("decision.app.kakao"), instagram: TX("misc.nsc.comments"), youtube: TX("misc.nsc.comments"), site: TX("misc.nsc.comments"), space: TX("common.space") };
const nscApp = n => String(n.app || (n.item && n.item.app) || n.src || n.open || "").split(/[-:]/)[0];
const ntIsSched = n => n.nk === "schedule" || String(n.key || "").startsWith("schedule:") || (n.kind === "watch" && n.title === "예약");
const ntIsRemind = n => !n.decision && !n.nk && String(n.key || "").startsWith("schedule:");
function nscTag(n) {
  const app = nscApp(n);
  if (n.waits === "login" || nscLoginCard(n)) return TX("misc.nsc.tag_login");
  if (ntIsDec(n)) return n.decision.draft ? (app === "kakao" ? TX("decision.app.kakao") : TX("misc.nsc.tag_reply")) : TX("common.decision");
  if (n.waits === "fail" || n.tone === "fail") return TX("home.sys.failed");
  if (n.tone === "ask") return TX("misc.nsc.tag_ask");
  if (n.nk === "order" || (typeof orderHasCard === "function" && orderHasCard(n.order))) {
    const k = n.order && n.order.kind;
    return k === "booking" ? TX("order.kind.booking") : k === "inquiry" ? TX("order.kind.inquiry") : TX("order.kind.order");
  }
  if (n.nk === "ledger") return TX("notice.ledger.title");
  if (ntIsSched(n)) return TX("misc.nsc.tag_sched");
  if (n.cls === "result") return n.tone === "done" ? TX("misc.nsc.tag_done") : TX("settings.notify.result_label");
  if (n.kind === "watch" && nwChangeLine(n.text)) return TX("misc.nsc.tag_price");
  if (NSC_APP_TAG[app]) return NSC_APP_TAG[app];
  if (/아침/.test(n.title || "")) return TX("misc.nsc.tag_morning");
  if (n.kind === "watch") return TX("misc.nsc.tag_watch");
  if (n.cls === "alert" && /^[^\n]*: 다시 정상이에요/.test(n.text || "")) return TX("misc.nsc.tag_back");
  if (n.cls === "alert") return n.tone === "warn" ? TX("mon.tag.warn") : TX("notice.row.plain");
  if (n.cls === "conv") return TX("common.conversation");
  return ntPlain(n.app || "") || TX("settings.notify.news_label");
}
// A decision's second line follows its state: waiting says so, an answer says what was chosen, the rest say how it ended (the words of monDecisionNode).
function nscDecLine(n) {
  const d = n.decision, ctx = ntDecCtx(n);
  if (ntLater(n)) return `${ctx} · ${TX("decision.ask.later_at", { t: kstHM(d.later_until) })}`;
  if (d.state === "open") return `${ctx} · ${TX("misc.nsc.d_open")}`;
  if (d.state === "ignored") return `${ctx} · ${TX("misc.nsc.d_ignored")}`;
  if (askClosed(d)) return `${ctx} · ${askClosedLine(d)}`;
  if (d.expired) return `${ctx} · ${TX("misc.nsc.d_expired")}`;
  if (d.resolved) return `${ctx} · ${TX("misc.nsc.d_closed")}`;
  const m = /^\s*(\d+)\)/.exec(String(d.answer || "")), o = m && (d.options || []).find(x => x.n === Number(m[1]));
  return `${ctx} · ${TX("misc.nsc.d_answered")}${o ? ` · ${o.label}` : ""}`;
}
const nscOwnsTitle = (s, title) => s.startsWith(title) && /^[\s\p{P}]/u.test(s.slice(title.length));
// The second line: a price change as the old value struck and the new one bold, else the first line of the text that is not the title, else the place.
function nscSummary(n, text = n.text) {
  const chg = NW_CHANGE.exec(nwChangeLine(text));
  if (chg) return el("span", {}, el("s", { text: chg[2] }), " → ", chg[3]);
  if (n.decision) return n.decision.draft ? ntPlain(n.decision.draft.body.split("\n").find(l => l.trim()) || "") : nscDecLine(n);
  if (n.nk === "ledger" && typeof ledgerHasItems === "function" && ledgerHasItems(n.ledger)) {
    const left = ledgerOpenCount(n.ledger);
    const first = n.ledger.items.find(it => !it.state);
    if (left === 0 && ledgerActionable(n.ledger.items).length > 0) return TX("notice.ledger.all_done");
    if (first) return first.title || first.project || first.line || TX("notice.ledger.left", { n: left });
  }
  if (ntIsRemind(n)) return ntShort(String(text || "").split("\n").map(ntPlain).find(l => l && l !== ntPlain(hcLine(n))) || "") || TX("misc.nsc.sched_remind");
  if (n.kind === "watch" && n.item) return (n.item.card && n.item.card.subject) || ntPlain(hcLine(n));   // a mail report says the mail
  const title = ntPlain(hcLine(n)), src = n.src || n.open;
  // the feed's own summary: the name is not said twice, nor the title when the summary opens with it
  if (n.kind === "watch" && nscApp(n) !== "space") { const s = monSummary({ ...n, text }, []); return typeof s === "string" && title && nscOwnsTitle(s, title) ? s.slice(title.length).replace(/^[.\s·]+/, "") || s : s; }
  return String(text || "").split("\n").map(ntPlain).find(l => l && l !== title) || ntLaneNote(n) || (src ? pcTargetName(src, n.pc) : TX("misc.nsc.one"));
}
// The time at the row's end stays short: 방금, the hour today, 어제, then the date.
const NSC_MD = new Intl.DateTimeFormat(TX_LOCALE, { ...KST, month: "long", day: "numeric" });
function nscWhen(t) {
  if (Date.now() - Date.parse(t) < 60000) return TX("home.ago.now");
  if (kstDay(t) === kstDay(Date.now())) return kstHM(t);
  if (kstDay(t) === kstDay(Date.now() - 86400000)) return TX("project.yesterday");
  const d = new Date(t);
  return isNaN(d) ? "" : NSC_MD.format(d);
}
const NSC_ASK_TAIL = / · ([^·]+\?)$/u;
function nscHead(title) {
  const m = NSC_ASK_TAIL.exec(title);
  if (!m) return el("span", { class: "hd", title, text: title });
  return el("span", { class: "hd hd-q", title }, el("span", { class: "w", text: title.slice(0, m.index) }), el("span", { class: "q", text: ` · ${m[1]}` }));
}
function nscLines(n, group, summary, when, tag, prefix = "") {
  return [el("span", { class: "ln" }, nscHead(ntPlain(hcLine(n))), el("span", { class: "t", text: when })),
    el("span", { class: "ln" }, el("span", { class: "nsc-s" }, prefix, summary), el("span", { class: "tag", text: tag }))];
}
function nscRow(n, group) {
  const tone = group === "past" ? "" : nscTone(n), rep = n.repeats && n.repeats.length ? n.repeats : null, open = rep && NSC.open.has(n.id);
  // One cell at the end; a repeated failure or past notice keeps its ✕ beside the fold, or it could not be handled or cleared.
  const fold = rep ? el("button", { class: "ib nsc-fold", type: "button", "aria-expanded": String(!!open), "aria-label": TX("misc.nsc.unfold"), onclick: ev => { ev.stopPropagation(); nscFold(n); } }, icon("chev")) : null;
  const end = (group === "need" && n.waits !== "fail") || nscOpenDec(n) ? (fold || el("span", { class: "nsc-tr", "aria-hidden": "true" }, icon("chev")))
    : fold && group === "news" ? fold
    : el("button", { class: "ib nsc-x", type: "button", "aria-label": NSC_X[group], title: NSC_X[group], onclick: ev => { ev.stopPropagation(); nscX(n, group, ev.currentTarget); } }, icon("close"));
  return el("div", { class: `li nsc-r${n.read ? "" : " unread"}`, "data-nid": n.id },
    el("span", { class: "lead" }, el("span", { class: `dot ${tone}` })),
    el("button", { class: "tx nsc-tx", type: "button", onclick: () => nscTap(n) }, ...nscLines(n, group, nscSummary(n), nscWhen(n.updated || n.ts), nscTag(n), rep ? `${TX("misc.nsc.times", { n: rep.length + 1 })} · ` : "")),
    end === fold ? null : fold, end);
}
// An older occurrence folded into the head row: the same title, its own time and text; a tap opens the head's notice.
const nscChild = (n, r) => el("div", { class: "li nsc-r", "data-nid": n.id, "data-child": "1" },
  el("span", { class: "lead" }, el("span", { class: "dot" })),
  el("button", { class: "tx nsc-tx", type: "button", onclick: () => nscTap(n) }, ...nscLines(n, "past", nscSummary(n, r.text), nscWhen(r.at), nscTag(n))),
  el("span", { class: "nsc-tr", "aria-hidden": "true" }, icon("chev")));
const nscRows = (n, group) => [nscRow(n, group), ...(n.repeats && n.repeats.length && NSC.open.has(n.id) ? n.repeats.map(r => nscChild(n, r)) : [])];

function nscList(rows, defer = false) {
  nscTodo = [];
  if (!NT.loaded) return [emptyNode(NT.failed ? TX("misc.nsc.load_failed") : TX("misc.nsc.loading"))];
  if (!rows.length) return [emptyNode(TX("misc.nsc.empty"))];
  const out = [];
  let room = defer ? NSC_FIRST : Infinity;   // rows to build now, over all groups
  for (const [g, label] of NSC_GROUPS) {
    const all = rows.filter(n => nscGroup(n) === g);
    if (!all.length) continue;
    const shown = g === "need" ? all : all.slice(0, NSC.lim[g]);   // 새 소식 and 지난 알림 draw 50 at a time: 300 rows are never all in the page
    const more = all.length > shown.length ? moreRow(TX("misc.more_n", { n: all.length - shown.length }), () => { NSC.lim[g] += NSC_PAGE; nscPaint(true); }) : null;
    const head = shown.slice(0, room), tail = shown.slice(room);
    room -= head.length;
    const list = el("div", { class: "list", "data-g": g }, ...head.flatMap(n => nscRows(n, g)), tail.length ? null : more);
    if (tail.length) nscTodo.push({ list, tail, g, more });
    const deck = g === "need" && all.length >= 2 && typeof cdkNeedDeckNode === "function" ? cdkNeedDeckNode(all, nscTap, nscQuickAnswer, (it, btn) => nscX(it, "need", btn)) : null;
    out.push(el("div", { class: "sec", text: label }), ...(deck ? [deck] : []), list);
  }
  return out;
}
// The rows a list was left without, NSC_STEP a frame; the 더 보기 row goes last, as it does in a list built whole.
function nscFill() {
  nscFillRaf = 0;
  let room = NSC_STEP;
  while (room > 0 && nscTodo.length) {
    const j = nscTodo[0], part = j.tail.splice(0, room);
    room -= part.length;
    j.list.append(...part.flatMap(n => nscRows(n, j.g)));
    if (!j.tail.length) { if (j.more) j.list.append(j.more); nscTodo.shift(); }
  }
  if (nscTodo.length) nscFillRaf = requestAnimationFrame(nscFill);
}

let nscBox = null;
function nscInit() {
  if (nscBox) return;
  const v = $("#v-notices");
  nscBox = {
    tabs: segKeep(el("div", { class: "nsc-f", role: "tablist", "aria-label": TX("misc.nsc.kinds") }, ...NSC_FILTERS.map(([k, l]) =>
      el("button", { class: "nsc-fb", type: "button", role: "tab", "data-f": k, onclick: () => nscFilter(k) }, l, el("span", { class: "n", "data-n": k }))))),
    all: el("button", { class: "btn text sm", type: "button", "data-k": "read-all", hidden: true, text: TX("misc.nsc.read_all"), onclick: ev => nscReadAll(ev.currentTarget) }),
    list: el("div", { class: "nsc-l" }),
  };
  v.append(el("div", { class: "nsc-bar" }, nscBox.tabs, nscBox.all), nscBox.list);   // 모두 읽음 at the right end of the tabs' row
}
// One paint per frame at most, and only when what it shows changed (ntPaint calls nscSchedule on every notice change).
function nscPaint(force, fresh = false) {
  if (current !== "notices") return;
  nscInit();
  if (motionAfter(nscBox.list, () => nscPaint(force))) return;   // a row is folding away: the redraw waits, so it neither cuts the motion nor draws the row back
  const rows = nscIn(NSC.f).sort((a, b) => ntAt(b) - ntAt(a)), readable = nscReadable().length;
  for (const b of nscBox.tabs.children) {
    const on = b.dataset.f === NSC.f, c = NT.loaded ? nscUnreadIn(b.dataset.f) : 0, el0 = b.lastChild;
    b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on));
    if (el0.dataset.c !== String(c)) { el0.dataset.c = String(c); rollCount(el0, c ? String(c) : ""); }
  }
  nscBox.all.hidden = !(NT.loaded && readable);   // the unread count is the tabs' own
  const sig = JSON.stringify([NSC.f, NT.loaded, NT.failed, NT.lanes || "", NSC.lim, [...NSC.open], typeof CDK !== "undefined" && CDK.nscFold, rows.map(n => [n.id, n.read ? 1 : 0, n.tone, n.updated || n.ts, n.waits || "", n.decision ? [n.decision.state, n.decision.later_until || "", n.decision.expired ? 1 : 0, n.decision.hold ? n.decision.hold.state : ""] : "", n.order ? n.order.status : "", typeof ledgerSig === "function" ? ledgerSig(n.ledger) : "", (n.repeats || []).length])]);
  if (!force && sig === NSC.sig) return;
  NSC.sig = sig;
  const first = !nscBox.list.firstChild, arrived = NT.loaded ? freshKeys(NSC.seen, rows.map(n => n.id)) : new Set();
  const anchor = force || first ? null : rowAnchor(nscBox.list, ".nsc-r:not([data-child])", "nid", $("#views"));   // a live update leaves the reader's place alone
  cancelAnimationFrame(nscFillRaf); nscFillRaf = 0;
  nscBox.list.replaceChildren(...nscList(rows, !anchor && fresh));
  if (nscTodo.length) nscFillRaf = requestAnimationFrame(nscFill);
  rowHold(anchor);
  if (!first) for (const id of arrived) { const r = nscRowOf(id); if (r) motionIn(r, "top"); }   // a notification that arrives slides in at the top of its group
}
const nscRowOf = id => nscBox && nscBox.list.querySelector(`.nsc-r[data-nid="${CSS.escape(String(id))}"]:not([data-child])`);
const nscPass = ms => { NSC.pass = Date.now() + ms; };
// go() landed on a screen: the alert pass and the row arm are spent, and the way back to the list holds only when a row led here.
function nscLanding(name) {
  NSC.pass = 0;
  const viaRow = NSC.arm > Date.now();
  NSC.arm = 0;
  if (name === "notices") NSC.ret = false;
  else { NSC.ret = viaRow; if (!viaRow) NSC.keep = false; }
}
function nscSchedule() { if (!NSC.raf) NSC.raf = requestAnimationFrame(() => { NSC.raf = 0; nscPaint(false); }); }
screenHooks("notices", { enter: nscOpen });
function nscOpen() {
  nscInit();
  const keep = NSC.keep;
  NSC.keep = false;
  if (!keep) {   // opened from the bell, the palette or the address: every filter shows, nothing is unfolded
    NSC.f = "all"; NSC.open.clear(); NSC.lim = { news: NSC_PAGE, past: NSC_PAGE }; NSC.seen.clear(); NSC.seen.seeded = false;
  }
  nscPaint(true, !keep);
  if (keep) $("#views").scrollTop = NSC.scroll;   // back from a row: the filter and the place in the list stay
  if (!noticesFresh()) loadNotices();
}
// The bell and the 홈 card: a fresh opening (전체, top).
function nscGo() { NSC.keep = false; go("notices"); }
function nscBack() {
  if (!NSC.ret || current === "notices" || current === "home") return false;
  NSC.keep = true; go("notices");
  return true;
}

function nscFilter(k) {
  if (k === NSC.f) return;
  motionSwap(nscBox.list, () => { NSC.f = k; NSC.lim = { news: NSC_PAGE, past: NSC_PAGE }; NSC.seen.clear(); NSC.seen.seeded = false; NSC.sig = ""; nscPaint(true, true); });
}
function nscFold(n) {
  const open = NSC.open.has(n.id), row = nscRowOf(n.id);
  if (open) NSC.open.delete(n.id); else NSC.open.add(n.id);
  const btn = row && row.querySelector(".nsc-fold");
  if (btn) btn.setAttribute("aria-expanded", String(!open));
  if (!row) return;
  if (open) {
    const kids = [...nscBox.list.querySelectorAll(`.nsc-r[data-nid="${CSS.escape(String(n.id))}"][data-child]`)];
    Promise.all(kids.map(k => motionOut(k))).then(() => { kids.forEach(k => k.remove()); NSC.sig = ""; nscSchedule(); });
    return;
  }
  const kids = n.repeats.map(r => nscChild(n, r));
  row.after(...kids);
  kids.forEach(k => motionIn(k, "top"));
  NSC.sig = "";
}

// A tap on a row: what waits on an answer opens its sheet over this screen; anything else opens where it leads, and the way back comes here.
// A tap reads a row that needs no answer; a question stays unread until it is answered.
function nscTap(n) {
  const a = noticeKindAction(n);
  if (a === "sheet") { const d = ntTapDec(n) || n; noticeSheetOpen(n.pc ? n : d.id); return; }
  if (a === "ask") { ntAskSheet(n).then(shown => { if (!shown) nscNav(n); }); return; }
  if (a === "detail") { ntRead(n); ntDetailOpen(n); return; }
  ntRead(n);
  nscNav(n);
}
function nscNav(n) {
  NSC.keep = true; NSC.scroll = $("#views").scrollTop; NSC.arm = Date.now() + 5000;
  noticeOpen(n);
}

// Quick 1-tap answer from the "처리할 것" horizontal card deck with optimistic pending state and automatic rollback on failure.
async function nscQuickAnswer(n, opt, btn) {
  if (NSC.busy.has(n.id)) return;
  NSC.busy.add(n.id);
  const undo = pressWait(btn), card = btn && btn.closest ? btn.closest(".nsc-dcard") : null;
  if (card) card.classList.add("nsc-opt");
  try {
    const held = await ntPost(n, opt.n, undefined, undefined, opt.label);
    if (typeof dcHeldToast === "function") dcHeldToast(n, held, false);
    ntPaint(); homeSoon();
  } catch (err) {
    if (card) card.classList.remove("nsc-opt");
    undo();
    if (!(typeof dcGoneFail === "function" && dcGoneFail(n, err, opt))) toast((err && err.message) || TX("decision.fail.act"), true);
  } finally {
    NSC.busy.delete(n.id);
  }
}

// Optimistic perceived-latency feedback on ✕: immediately dims the row so the tap feels instant, rolls back cleanly if the hub rejects.
async function nscLeave(n, btn, post) {
  if (NSC.busy.has(n.id)) return;
  NSC.busy.add(n.id);
  const undo = pressWait(btn), row = nscRowOf(n.id);
  if (row) row.classList.add("nsc-opt");
  const apply = await post();
  if (!apply) { if (row) row.classList.remove("nsc-opt"); undo(); NSC.busy.delete(n.id); return; }
  apply();
  const gone = motionGone(row);   // started before the redraw is asked for, so the redraw waits for it
  ntPaint(); homeSoon();
  await gone;
  NSC.busy.delete(n.id);
  const next = nscRowOf(n.id);
  if (next) motionIn(next, "top");
}
function nscX(n, group, btn) {
  // ✕ on news: read.
  if (group === "news") return nscLeave(n, btn, async () => {
    const r = await ntMarkRead({ ids: [n.id] });   // it shows its own failure
    return r && (() => { n.read = true; ntReadDown(1); ntUnreadSet(r.unread); });
  });
  if (group === "need") return nscLeave(n, btn, () => nscHandled(n));
  return nscLeave(n, btn, () => nscDismiss(n));
}
// ✕ on a failure: "확인했어요". It leaves 처리할 것 and stays as a past notice.
async function nscHandled(n) {
  try {
    const r = await ntCall(`${enc(n.id)}/handled`);
    return () => ntApply(r.item, r.unread);
  } catch (err) { toast(err.message, true); return null; }
}
// ✕ on a past notice: gone from every list and count, and the toast takes it back.
async function nscDismiss(n) {
  try {
    const r = await ntCall(`${enc(n.id)}/dismiss`);
    if (!r || !r.ok) throw new Error(TX("misc.nsc.clear_failed"));
    return () => {
      ntDismissed(n, r.unread);
      toast(TX("misc.nsc.cleared"), false, { label: TX("common.undo"), onclick: () => nscUndo(n) }, 6000);
    };
  } catch (err) { toast(TX("misc.nsc.clear_one_failed"), true); return null; }
}
async function nscUndo(n) {
  try {
    const r = await ntCall(`${enc(n.id)}/undismiss`);
    ntUndismissed(n);
    ntApply(r.item, r.unread);
    if (current === "notices") requestAnimationFrame(() => requestAnimationFrame(() => { const row = nscRowOf(n.id); if (row) motionIn(row, "top"); }));
  } catch (err) { toast(err.message, true); }
}
// 모두 읽음: only what this filter shows, and a question that waits keeps its unread (the toast says so). Only /api/notices/read is called.
async function nscReadAll(btn) {
  const rows = nscReadable(), kept = nscIn(NSC.f).some(ntNeeds), ids = rows.map(n => n.id);
  if (!ids.length) return;
  const undo = pressWait(btn);   // stays off until the hub answered
  const r = await ntMarkRead({ ids });   // it shows its own failure
  if (!r) { undo(); return; }
  for (const n of rows) n.read = true;
  ntReadDown(ids.length); ntUnreadSet(r.unread);
  const gone = new Set(ids);
  // From the last row up: a row lifted out of the flow does not move the ones above it, so each one folds at its own place.
  const leaving = [...nscBox.list.querySelectorAll(".nsc-r[data-nid]")].filter(x => gone.has(Number(x.dataset.nid)) || gone.has(x.dataset.nid)).reverse().map(x => motionGone(x));
  ntPaint(); homeSoon();
  await Promise.all(leaving);
  undo();
  if (kept) toast(TX("misc.nsc.kept"));
}
