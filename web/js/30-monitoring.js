/* ---------- 모니터링: a tab built like 채팅 - a list of what is watched, and a conversation per item ---------- */
// The list is the chat list's panel and row (31-conversations.js convRow); an item opens as a conversation: its notices and results as messages,
// an open decision answered in place with the same choice rows a chat message has (10-decision-card.js answerInline). Items: 알림, every
// integration enabled on this install (30-integrations.js: 메일, 카카오톡 ...) and every dotz_watch monitor or schedule.
// Only what a watch, a schedule or an integration produced is shown here (monMine). The 알림 channel's posts and the decisions asked there
// stay in 채팅's 알림 conversation and never show here; watch reports are not in that conversation (hub/events.ts eventTarget).
// Data: GET /api/monitors (hub/monitors.ts) -> {items: [{name, watch?, kind, channel?, last_run?, last_result?, next_run?, every?, connection?, since?, conn_reason?, paused?, last_summary?}]}, the notices (30-notices.js NT)
// and the integrations. It repaints when a notice arrives and once a minute while it is open.
const NM = { items: [], loaded: false, failed: false, at: 0 };
// Opening the monitoring screen reads the list again only when the last read is older than the 60 s refresh below (watch notices refresh it sooner).
const NM_FRESH_MS = 60000;
const monitorsFresh = () => NM.loaded && Date.now() - NM.at < NM_FRESH_MS;
const MON_GROUP = { app: TX("common.apps"), plain: TX("mon.group.plain") };
// sel: the open item's key ("notice", "i:<integration>", "m:<monitor name>"); list: the list is on screen instead of the item, on every width. An app's item has the whole column; a monitor opens beside the list of monitors (monListRows).
// filter: 전체 / 답 필요 / 실패 of the open item; open: the rows unfolded ("g:<source>", "n:<notice id>"); more: pages shown per list; grew: older reports were just added above.
const MON = { sel: "", list: true, shown: "", sig: "", side: "", seenT: 0, mailFilter: "all", mailIn: "all", mailQ: "", filter: "all", open: new Set(), more: new Map(), grew: false, running: new Set(), autoArmed: false, olderBusy: false, want: "", hl: "", hlUntil: 0, ovOpen: undefined, miss: false, top: 0, tlTop: 0, tlFor: "", land: "" };   // want: the notice a jump is reaching (monOpen in 30-notices.js); hl: the row it lit, lit again if a redraw replaces it
const monConv = () => current === "monitoring" && !MON.list;
// A mail is a conversation of 모니터링 (go() in 05-command-palette.js draws it with the chat view while the tab stays 모니터링); monItemOf: the list item it sits under.
const monOwned = t => isMailT(String(t || "")) || isSettingsT(String(t || ""));
const monItemOf = t => {
  if (!monOwned(t)) return "";
  if (isSettingsT(t)) {
    if (PQ.of.has(t)) return PQ.of.get(t).key;   // a peer monitor's conversation sits under its row
    const a = settingsApp(t), m = a.startsWith("w:") ? NM.items.find(x => x.watch === a.slice(2)) : null;
    return m ? `m:${m.name}` : `i:${a}`;
  }
  if (PQ.of.has(t)) return PQ.of.get(t).key;   // a peer's mail sits under that computer's item
  const it = INTG.items.find(x => intgHas(x, t));
  return it ? mxKeyOf(it.key) : "i:mail";
};
// Callers that ask while a read is out share it (the page's first read and the home's ask for it at the same time).
let monFlight = null;
async function loadMonitors() { if (NM.other) return typeof rvmShow === "function" ? rvmShow(relayCur()) : undefined; return monFlight || (monFlight = monFetch().finally(() => { monFlight = null; })); }
async function monFetch() {
  try {
    const r = await api("/api/monitors");
    if (NM.other) return;
    NM.items = Array.isArray(r.items) ? r.items : [];
    NM.loaded = true; NM.failed = false; NM.at = Date.now();
  } catch { NM.failed = !NM.loaded; }
  monSchedule();
  if (current === "schedules") schedLoad();
  homeSoon();
}
// The chosen relayed computer's monitors in the place of this computer's (44-relay-monitors.js rvmShow), without this computer's apps, peers and drafts; null: this computer's, read again.
function monUse(items, loaded = true) {
  const was = NM.other, before = NM.pc || "";
  NM.other = !!items; NM.pc = items ? relayCur() : "";
  const moved = before !== NM.pc;   // a monitor of the same name on another computer has settings and a run of its own
  if (moved) for (const by of [AS.by, AS.none, AS.load, AS.busy, AS.turn, AS.rm]) for (const app of Object.keys(by)) if (asOwn(app)) delete by[app];
  if (items) { NM.items = items; NM.loaded = loaded; NM.failed = false; NM.at = Date.now(); if (!was) intgUse(false); }
  else if (was) { NM.items = []; NM.loaded = false; loadMonitors(); intgUse(true); }
  if (moved) MON.running.clear();
  monDirty(true); homeSoon();
}
// A request about one monitor, to the computer that has it: `at`, the one chosen when the owner asked for it ("": this computer), whichever is on screen when it leaves.
const monAt = () => NM.pc || "";
const monApi = (path, method, body, at = monAt()) => (at ? rvmCall(at, path, method, body) : api(path, method, body));
// Failed ones first, then the soonest next run.
const ntMons = () => NM.items.slice().sort((a, b) => (b.last_result === "fail") - (a.last_result === "fail") || (Date.parse(a.next_run) || Infinity) - (Date.parse(b.next_run) || Infinity));
const monTime = t => kstDay(t) === kstDay(Date.now()) ? kstHM(t) : `${dayLabel(t)} ${kstHM(t)}`;
const ntMonRun = m => m.last_run ? TX("mon.last_at", { t: monTime(m.last_run) }) : TX("mon.not_run");
const ntMonNext = m => m.next_run ? TX("mon.next_at", { t: monTime(m.next_run) }) : "";

/* ---- a monitor's own timeline: how far the wait between two runs has come ---- */
// '방금 전' / '3분 전' / '2시간 전' and '곧' / '12분 후'. The bar's two ends are the last run and the next one; the fill is the share of that
// wait already gone. One ticker (monTickStart at the bottom) moves every bar of the page, so a row never owns a timer of its own.
const monRel = (ms, past) => {
  const a = Math.max(0, ms), min = Math.floor(a / 60000);
  if (min < 1) return past ? TX("mon.rel.now_past") : TX("mon.rel.now_future");
  if (min < 60) return past ? TX("mon.rel.min_past", { n: min }) : TX("mon.rel.min_future", { n: min });
  if (min < 1440) { const n = Math.floor(min / 60); return past ? TX("mon.rel.hour_past", { n }) : TX("mon.rel.hour_future", { n }); }
  const n = Math.floor(min / 1440);
  return past ? TX("mon.rel.day_past", { n }) : TX("mon.rel.day_future", { n });
};
const MON_PTAG = { ok: [TX("mon.tag.ok"), "ok"], changed: [TX("mon.tag.changed"), "warn"], fail: [TX("mon.tag.fail"), "err"], disconnected: [TX("mon.tag.disconnected"), "err"], need: [TX("mon.tag.need"), "warn"], off: [TX("mon.tag.off"), "off"], late: [TX("mon.tag.late"), "warn"], run: [TX("mon.tag.run"), "pri"], wait: [TX("mon.tag.wait"), "off"] };
// A monitor's one status, read the same on every screen (the list row's badge, the detail's state line and tag, the home card, the app settings):
// connection > paused > fail > late > changed > ok > not run yet. key is a MON_PTAG key; text and tone are its words and colour.
function monStatus(m, now = Date.now()) {
  const key = m.connection === "disconnected" ? "disconnected" : m.paused ? "off" : m.last_result === "fail" ? "fail" : m.run_state === "held" || (Date.parse(m.next_run) || Infinity) <= now ? "late" : m.last_result === "changed" ? "changed" : m.last_run ? "ok" : m.kind === "schedule" && m.next_run ? "wait" : "need";
  const [text, tone] = MON_PTAG[key];
  return { key, text, tone };
}
// Wording (one pair): a row, a tag or a badge says "연결 끊김"; the banner at the top of the conversation says "연결이 끊겼어요" plus why.
const monConnWhy = m => [m.since ? TX("mon.conn.since", { t: monTime(m.since) }) : "", m.conn_reason === "login" ? TX("mon.conn.login") : m.conn_reason ? TX("mon.conn.failing") : ""].filter(Boolean).join(" · ");
const monConnLine = m => [TX("mon.tag.disconnected"), monConnWhy(m)].filter(Boolean).join(" · ");
// The list row's status line has room for the start of the outage only; the banner and the overview add why.
const monConnShort = m => [TX("mon.tag.disconnected"), m.since ? TX("mon.conn.since", { t: kstHM(m.since).replace(/^오[전후]\s*/, "") }) : ""].filter(Boolean).join(" · ");
// Empty for a paused or disconnected monitor: its one tag (꺼짐 / 연결 끊김) and, when down, the banner's single line already say it.
const monProgLine = (from, to, now, m, short) => {
  if (m && (m.paused || m.connection === "disconnected")) return "";
  if (m && monStatus(m, now).key === "wait") return schedStarts(m);
  if (m && m.watch && MON.running.has(m.watch)) return short ? TX("mon.tag.run") : TX("mon.checking_now");
  if (short) return [from > 0 ? monRel(now - from, true) : TX("mon.prog.before"), to > 0 ? now >= to ? TX("mon.tag.late") : monRel(to - now, false) : TX("mon.prog.none")].join(" · ");
  return [from > 0 ? TX("mon.prog.last", { t: monRel(now - from, true) }) : TX("mon.prog.not_yet"), to > 0 ? now >= to ? TX("mon.prog.next_late") : TX("mon.next_at", { t: monRel(to - now, false) }) : TX("mon.prog.none")].join(" · ");
};
// kind drives the fill: "" (accent, moving), warn (overdue, full), err (disconnected), off (paused, grey), run (indeterminate shimmer).
function monProgState(m, now) {
  if (m.watch && MON.running.has(m.watch)) return { kind: "run", pct: 0, tag: "run" };
  const tag = monStatus(m, now).key;
  if (tag === "disconnected") return { kind: "err", pct: 100, tag };
  if (tag === "off" || tag === "wait") return { kind: "off", pct: tag === "off" ? 100 : 0, tag };
  const from = Date.parse(m.last_run), to = Date.parse(m.next_run);
  if (!(to > 0)) return { kind: "none", pct: 0, tag };
  if (now >= to) return { kind: "warn", pct: 100, tag };
  const pct = from > 0 ? Math.max(0, Math.min(100, ((now - from) / (to - from)) * 100)) : 0;
  return { kind: "", pct, tag };
}
const monPTagOf = k => MON_PTAG[k] || ["", ""];
// The bar's colour is the result (owner 2026-10-27): green normal, yellow needs a look (changed, late, not run yet), red error or disconnected.
const MON_BAR_TONE = { ok: "ok", changed: "warn", late: "warn", need: "warn", fail: "err", disconnected: "err" };
// One progress block: a thin bar with its result tag on the same line and the two times in words under it. The bar carries data-from/data-to
// so the ticker can move it, and the tag is re-read on the way past next_run (늦어짐) without a repaint.
function monProgNode(m, opts = {}) {
  const now = Date.now(), st = monProgState(m, now), from = Date.parse(m.last_run), to = Date.parse(m.next_run), live = st.kind === "" || st.kind === "warn", line = monProgLine(from, to, now, m, opts.short);
  const [text, tone] = monPTagOf(st.tag);
  const width = st.kind === "run" ? 35 : st.pct;
  const barTone = st.kind === "" || st.kind === "none" ? MON_BAR_TONE[st.tag] || "" : st.kind === "warn" && st.tag === "fail" ? "err" : "";
  const bar = el("span", { class: `mon-prog${st.kind ? ` ${st.kind}` : ""}${barTone ? ` ${barTone}` : ""}`, "data-tone": barTone || null, role: "progressbar", "aria-label": TX("mon.prog.aria", { name: monTitle(m) }), "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(st.pct)), "aria-valuetext": line }, el("i", { style: `width:${width}%` }));
  if (live && from > 0 && to > 0) { bar.dataset.from = String(from); bar.dataset.to = String(to); bar.dataset.short = opts.short ? "1" : ""; }
  // data-tag keeps the result the node was built with: the ticker only flips a live tag between it and 늦어짐, never to another result.
  const tag = text && opts.tag !== false ? el("span", { class: `mon-ptag${tone ? ` ${tone}` : ""}`, "data-tag": st.tag, "data-fixed": st.tag === "fail" || st.tag === "disconnected" || st.tag === "off" || st.tag === "run" ? "1" : null, text }) : null;
  const tx = line ? el("span", { class: "mon-prog-tx", text: line }) : null;
  return el("div", { class: `mon-prog-wrap${opts.compact ? " compact" : ""}` }, el("div", { class: "mon-prog-top" }, bar, tag), tx);
}

// A monitor's readable title: its label, else the [a-z0-9-] name in words ("node-security-updates" -> "node security updates"); the raw name
// is only the small text in the header. A watch's notices carry the label (hub notice) or the raw name (a gateway "[name] ..." post).
const monWords = s => /^[A-Za-z0-9][\w.-]*$/.test(s) && /[-_]/.test(s) ? s.replace(/[-_]+/g, " ") : s;
const monRaw = m => String(m.watch || m.name || "");
// A raw command never reaches the screen (owner 2026-11-04): a schedule's text is what it runs ("피드백 데일리 보고: ssh -o BatchMode=yes ... python3 - 24 < ~/.dotz/...").
// monHuman keeps the plain sentences before the first one that holds a command or a file path (a schedule's text can be the whole prompt it runs), stops at the
// colon before a command, and drops a bracket that holds one; a text that is only a command gives "" and the caller names the kind in words.
const MON_CMD = /\b[\w.-]+\.(?:md|jsonl?|ya?ml|toml|log|py|sh)\b|\b(?:ssh|scp|rsync|curl|wget|python3?|node|bun|npm|npx|bash|zsh|git|sudo|docker|osascript)\s+(?:-|[\w.-]*@|~|\.{0,2}\/|[\w.-]+\.(?:py|sh|js|ts|mjs)\b)|(?:^|\s)-{1,2}[A-Za-z][\w-]*(?:=|\s|$)|\s[<>|]{1,2}\s|\$\(|~\/|(?:^|\s)\.{0,2}\/[\w.-]+\/|@\d{1,3}(?:\.\d{1,3}){3}/;
const monSentences = s => s.split(/(?<=[.!?。])\s+/);
function monHuman(raw) {
  const s = String(raw ?? "").replace(/\s+/g, " ").replace(/\s*[(（][^()（）]*(?:[)）]|$)/g, m => MON_CMD.test(m) || /^\s*[(（]state\s/.test(m) ? "" : m).trim();
  if (!MON_CMD.test(s)) return s;
  const i = s.search(/[:：]\s/), keep = [];
  for (const t of monSentences(i > 0 ? s.slice(0, i) : s)) { if (MON_CMD.test(t)) break; keep.push(t); }
  return keep.join(" ").replace(/[.。]$/, "").trim();
}
const monClean = (s, fb = "") => monHuman(ntPlain(s)) || fb;
const MON_GENTLE = { watch: TX("mon.kind.watch"), schedule: TX("mon.kind.schedule") };
// A title stays one short phrase: a long prompt in plain words gives its first sentence.
const MON_TITLE_MAX = 40;
const monTitle = m => { const t = monWords(monHuman(ntPlain(m.name))); return (t.length > MON_TITLE_MAX ? monSentences(t)[0] : t) || MON_GENTLE[m.kind] || TX("common.monitoring"); };
// One or two plain sentences under the name, from what the monitor really is (its cadence), never from the command it runs.
const monDesc = m => m.kind === "schedule" ? (m.every ? TX("mon.desc.sched_every", { every: m.every }) : TX("mon.desc.sched_once")) : m.every ? TX("mon.desc.watch_every", { every: m.every }) : TX("mon.desc.watch_auto");
const monNames = m => [...new Set([monTitle(m), String(m.name || ""), monRaw(m), monWords(monRaw(m))].filter(Boolean))];
const monHas = (m, n) => n.kind === "watch" && monNames(m).includes(String(n.title || ""));
// 모니터링's own notices: a watch's or a schedule's report (kind "watch"), or a notice living in an integration's own conversation (a mail).
const monMine = (n, it) => n.kind === "watch" || (!!it && intgHas(it, n.src || n.open || ""));
// Where a notice tap lands in 모니터링 (30-notices.js monOpen): the item that lists it, else its monitor, else 감시 소식.
function monKeyOf(n) {
  const it = monItems().find(i => i.notices.some(x => x.id === n.id));
  if (it) return it.key;
  const m = NM.items.find(x => monHas(x, n));
  return m ? `m:${m.name}` : "notice";
}
// The drawn row of a notice: its own, or the folded run or group that stands for it.
const monRowOf = id => [...$("#mon-tl").querySelectorAll("[data-nid], [data-nids]")].find(r => r.dataset.nid === id || String(r.dataset.nids || "").split(",").includes(id)) || null;
// The words of a report without the monitor's name in front ("node security updates: 결과가 바뀌었어요" -> "결과가 바뀌었어요").
function monStrip(s, names) {
  for (const x of names) if (s.startsWith(x)) { const r = s.slice(x.length).replace(/^\s*[:：]\s*/, ""); if (r !== s.slice(x.length)) return r; }
  // A first line that is only the title (bold or not) says it a second time under the title: the row's line and the opened card start after it.
  const nl = s.indexOf("\n"), first = nl < 0 ? "" : s.slice(0, nl).replace(/^[\s#*_]+|[\s*_]+$/g, "");
  return first && names.includes(first) ? s.slice(nl + 1).replace(/^\s*\n/, "") : s;
}
// 마지막 정상 only says something after a failure, when it is not the last run: a monitor that is fine already reads 정상 with its last run's time.
const monLastOk = m => (m.fails || m.last_result === "fail") && m.last_ok && m.last_ok !== m.last_run ? TX("mon.last_ok", { t: monTime(m.last_ok) }) : "";
const MON_RUN = { ok: TX("mon.run.ok"), changed: TX("mon.run.changed"), fail: TX("mon.run.fail") };
const monRunLine = m => m.kind === "schedule" ? schedRunLine(m) : !m.last_run ? TX("mon.run.unchecked") : MON_RUN[m.last_result] || TX("mon.run.checked");
const monNewest = list => list.slice().sort((a, b) => ntAt(b) - ntAt(a))[0] || null;
const monNoticeAt = n => new Date(ntAt(n)).toISOString();
const monLine = n => convPreview(n.text) || ntPlain(n.title);
const monIcon = ic => el("span", { class: "cv-av nt", "aria-hidden": "true" }, icon(ic));
const monUnread = list => list.reduce((c, n) => c + (n.read ? 0 : 1), 0);

const MON_FEED = TX("mon.feed");
// An app's row says what waits on the owner, never the latest item's title. `needs` = {drafts, unread, sentToday, unreplied} from GET /api/integrations (hub/integrations.ts):
// the line says what was sent today; the counts that wait on him (drafts, 미답장, 안 읽음) are the row's own, at its right (31-conversations.js), so the line never says them again (owner 2026-11-10).
// The badge is the count that waits on him (drafts first, else unread). A row with such a count says when the last item came (`when`, ntTime of the newest), else nothing.
// An idle connected app shows no subtitle; `down` (the app is disconnected) says 연결 끊김 instead.
function monNeedLine(n, down, when) {
  const parts = [], hu = typeof hideUnreadOn === "function" && hideUnreadOn();
  if (n.sentToday) parts.push(TX("mon.need.sent_today", { n: n.sentToday }));
  return parts.join(" · ") || (n.drafts || n.unreplied || (!hu && n.unread) ? (when ? TX("mon.last_news", { t: when }) : "") : down ? TX("mon.tag.disconnected") : "");
}
// A watch an app owns (it.watches / it.watchesNot of GET /api/integrations, hub/integrations.ts) belongs to that app: no row of its own in 일반 모니터링,
// its status is in the app's panel and a failing one marks the app's row.
const monNamed = (list, w) => (list || []).some(x => x.endsWith("-") ? w.startsWith(x) : w === x);
// `own` = the watch names the hub resolved for the app (names, instance filters and the site a login keeper keeps, hub/app-features.ts); the name rules answer for an older hub.
const monOwner = (apps, m) => m.kind === "watch" && m.watch ? apps.find(a => Array.isArray(a.own) ? a.own.includes(m.watch) : monNamed(a.watches, m.watch) && !monNamed(a.watchesNot, m.watch)) || (m.scope === "app" ? apps.find(a => a.key === m.app) : undefined) : undefined;
const monProject = m => m.scope === "project" && m.project;
const monGroupOf = m => (monProject(m) ? TX("mon.group.project", { name: m.project_title || TX("common.project") }) : MON_GROUP.plain);
const monHidden = m => m.scope === "internal" && m.last_result !== "fail" && m.connection !== "disconnected";
// Project items first (grouped by project, first seen first), then the plain ones.
const monGrouped = (proj, plain) => { const order = [...new Set(proj.map(i => i.group))]; return [...order.flatMap(g => proj.filter(i => i.group === g)), ...plain]; };
const monOwnedBy = (apps, mons) => { const by = new Map(); for (const m of mons) { const o = monOwner(apps, m); if (o) by.set(o.key, [...(by.get(o.key) || []), m]); } return by; };
const monFail = owned => owned.some(m => m.last_result === "fail") ? [TX("mon.tag.fail"), "err"] : null;
function monItems() {
  intgWatch();
  const mons = ntMons(), shown = new Set(), items = [], proj = [], plain = [], owned = monOwnedBy(INTG.items, mons);
  for (const it of INTG.items) {
    const notices = (it.notices || []).map(ntById).filter(n => n && monMine(n, it)), mails = [...CONV.keys()].filter(t => !PQ.of.has(t) && intgHas(it, t) && (!isMailT(t) || MAILS.has(t)));   // a mail conversation without its mail (deleted) is no mail row
    for (const n of notices) shown.add(n.id);
    const cands = [...notices.map(n => ({ at: monNoticeAt(n), text: monLine(n) })), ...mails.filter(t => CONV.get(t)).map(t => ({ at: CONV.get(t).ts, text: (MAILS.get(t) || {}).subject || CONV.get(t).text }))].sort((a, b) => b.at.localeCompare(a.at));
    const needs = it.needs || { drafts: 0, unread: monUnread(notices.filter(n => !mails.includes(n.open) && !mails.includes(n.src))) + mails.filter(t => (ts(t).unread | 0) > 0).length, sentToday: 0 }, conn = it.state === "disconnected", own = owned.get(it.key) || [], bad = own.some(m => m.last_result === "fail");
    const hu = typeof hideUnreadOn === "function" && hideUnreadOn();
    items.push({ key: `i:${it.key}`, group: MON_GROUP[it.kind || "app"] || MON_GROUP.app, name: it.label, ic: it.icon, notices, mails, app: true, conn, inst: it.key, drafts: needs.drafts | 0, draftBadge: (needs.drafts | 0) > 0, unread: needs.drafts || (hu ? 0 : needs.unread), unreplied: needs.unreplied | 0, hint: conn && it.hint ? it.hint : bad ? TX("mon.check_failed") : monNeedLine(needs, conn, cands[0] ? ntTime(cands[0].at) : ""), at: cands[0] ? cands[0].at : "", owned: own, msig: conn ? "conn" : bad ? "fail" : "",
      badge: conn ? [TX("mon.tag.disconnected"), "err"] : monFail(owned.get(it.key) || []) });
  }
  const ownedNames = new Set([...owned.values()].flat());
  for (const m of mons) {
    if (monHidden(m)) continue;
    const notices = ntWithRepeats(NT.items).filter(n => monHas(m, n)), last = monNewest(notices), names = monNames(m);
    for (const n of notices) shown.add(n.id);
    if (ownedNames.has(m)) continue;
    // The row says the newest result in words: the newest report, unless a later run said nothing (an "ok" run posts no report).
    const fresh = last && (!m.last_run || ntAt(last) >= Date.parse(m.last_run) - 60_000);
    const need = notices.filter(monNeed).length, conn = m.connection === "disconnected", running = !!m.watch && MON.running.has(m.watch);
    const hu = typeof hideUnreadOn === "function" && hideUnreadOn();
    (monProject(m) ? proj : plain).push({ key: `m:${m.name}`, group: monGroupOf(m), ...(monProject(m) ? { proj: true } : {}), name: monTitle(m), raw: monRaw(m), ic: "activity", notices, mails: [], mon: m, unread: hu ? 0 : monUnread(notices), need, chips: monNeedChips(need),
      hint: conn ? monConnShort(m) : running ? TX("mon.checking_now") : m.kind === "schedule" ? monRunLine(m) : m.last_result === "fail" && m.last_summary ? monClean(m.last_summary, monRunLine(m)) : fresh ? monClean(monStrip(monLine(last), names), monRunLine(m)) : monRunLine(m), at: m.last_run || (last ? monNoticeAt(last) : ""),
      msig: [m.last_run, m.next_run, m.last_result, m.paused, m.connection, running].join("|"),
      badge: (st => [st.text, st.tone])(monStatus(m)) });
  }
  mxMerge(items); items.splice(0, items.length, ...appsOrder([...items, ...(NM.other ? [] : appsMonItems())]), ...monGrouped(proj, plain));
  // A report the hub marked as an app's (n.app, hub/notices.ts) is never here, even before the app list below has loaded.
  const feed = ntWithRepeats(NT.items).filter(n => n.kind === "watch" && !n.app && !shown.has(n.id)), need = feed.filter(monNeed).length;
  // The feed's row: what waits on the owner as its chip (counted apart from the plain reports, like an app row), the head line under the name (monFeedHead).
  const hu = typeof hideUnreadOn === "function" && hideUnreadOn();
  items.unshift({ key: "notice", group: "", name: MON_FEED, ic: "list", notices: feed, mails: [], unread: hu ? 0 : monUnread(feed), need, chips: monNeedChips(need), ...monFeedHead(feed) });
  if (NM.other) return items;
  items.splice(1, 0, rqMonItem());
  return pqMerge(items);
}
// The 감시 소식 row's line never passes an old report off as the current state: the newest UNREAD report (another computer's with its name),
// else only when the last one came ("마지막 소식 10월 26일"). A report of a watch that no longer exists (on the computer that wrote it) is skipped.
const monGone = n => {
  if (!n.watch) return false;
  const mons = n.pc ? ((((PQ.list.find(p => p && p.url === n.pc.url) || {}).items) || {}).monitors || null) : NM.loaded ? NM.items : null;
  return !!mons && !mons.some(m => m.watch === n.watch);
};
const monFeedDay = t => kstDay(t) === kstDay(Date.now()) ? TX("mon.today_at", { t: kstHM(t) }) : new Date(t).toLocaleDateString(TX_LOCALE, { ...KST, month: "long", day: "numeric" });
function monFeedHead(list) {
  const live = list.filter(n => !monGone(n)), fresh = monNewest(live.filter(n => !n.read)), last = monNewest(live);
  if (fresh) return { hint: `${fresh.pc ? `${fresh.pc.name} · ` : ""}${monLine(fresh)}`, at: monNoticeAt(fresh) };
  return last ? { hint: TX("mon.last_news", { t: monFeedDay(ntAt(last)) }), at: monNoticeAt(last) } : { hint: NM.loaded && NT.loaded ? TX("mon.feed.none") : "", at: "" };   // not loaded, or failed: no "none" claim (the state card under the list says which)
}
// 답 필요: waits on the owner and is answered from here (an open decision, an [ask] report), never read by looking; 실패: a report that could not check.
// A peer's open decision is answered here too (ntPost through the peer); a peer's loose [ask] waits in that computer's conversation.
const monNeed = n => ntNeeds(n) && (!n.pc || ntIsDec(n));
const monFailed = n => n.tone === "fail";
const monNeedChips = need => (need ? [[TX("mon.need_chip", { n: need }), "warn"]] : undefined);
// The open item: the one picked, else on a wide screen the first (a phone shows its list until one is picked).
const monSel = items => items.find(i => i.key === MON.sel) || null;
const monName = () => { const it = monItems().find(i => i.key === MON.sel); return kkItem(it) && typeof KK !== "undefined" && KK.open && KK.room ? KK.room.name : typeof CM !== "undefined" && CM.vis && CM.tab === "dm" && typeof DM !== "undefined" && DM.open ? DM.open.peer : it ? mxsName() || it.name : titles.monitoring; };
function monState(it) {
  const hu = typeof hideUnreadOn === "function" && hideUnreadOn();
  if (it.off) return TX("mon.state.off");
  // The progress block under the name already carries the two runs in words, so the state line says only where it stands.
  if (it.mon) { const st = monStatus(it.mon); return st.key === "disconnected" ? "" : st.text; }
  if (it.rq) return it.unread ? TX("mon.state.rq", { n: it.unread }) : it.hint;
  if (it.key === "notice") return [it.need ? TX("mon.state.need", { n: it.need }) : "", !hu && it.unread ? TX("mon.state.unread", { n: it.unread }) : ""].filter(Boolean).join(" · ") || TX("mon.state.results");
  return it.app ? it.mxLine || it.hint : !hu && it.unread ? TX("mon.state.unread", { n: it.unread }) : TX("mon.state.connected");
}

/* ---- the conversation ---- */
const MON_TONE = { fail: [TX("mon.tag.fail"), "err"], warn: [TX("mon.tag.warn"), "warn"], ask: [TX("common.needs_reply"), "warn"], ok: [TX("mon.tag.ok"), "ok"], changed: [TX("mon.tag.changed"), "warn"] };
const monWhen = n => ntTime(n.updated || n.ts);
const monTag = tone => { const t = MON_TONE[tone]; return t ? el("span", { class: `tag ${t[1]}`, text: t[0] }) : null; };
// A send approval (hub/draft-approval.ts): drawn as the mail it would send - the one question, the mail being answered when known, the recipient chip,
// the subject in bold, the body in paragraphs - with its state as a badge with the time. A draft the one reply queue holds is the queue's own card
// (10-reply-actions.js rqItemCard); any other is answered through its notice (answerInline / ntPost), so the chat card and this one stay in step.
// What each option of a send approval asks of the reply queue, by its label (hub/draft-approval.ts draftActionOf, hub/approval-wire.ts replyInputOf): [action, its arguments].
// 직접 입력 is not here: its words go to the bot. The numbers move with the card (이대로 보내기 and 답글만 보내기 share the fourth place), so nothing reads them.
const DRAFT_ACTS = { 보내기: ["send"], [DRAFT_EDIT]: ["revise"], "보내지 않기": ["drop"], "답글만 보내기": ["send", { part: "reply" }], "메일만 보내기": ["send", { part: "mail" }], "이대로 보내기": ["send", { asIs: true }], "답장 안 함": ["skip"] };
const draftAct = label => (DRAFT_ACTS[label] || [])[0];
const DR_STATE = { open: [TX("mon.dr.st.open"), "warn"], send: [TX("mon.dr.st.send"), "ok"], external: [TX("mon.dr.st.external"), "ok"], revise: [TX("mon.dr.st.revise"), "pri"], revising: [TX("mon.dr.st.revising"), "pri"], drop: [TX("mon.dr.st.drop"), ""], skip: [TX("mon.dr.st.skip"), ""], own: [TX("mon.dr.st.own"), "pri"], expired: [TX("mon.dr.st.expired"), ""], ignored: [TX("mon.dr.st.ignored"), ""] };
function drState(d) {
  if (d.state === "open" || d.state === "ignored") return d.state;
  if (d.closed_how === "external") return "external";
  if (d.draft && ntRevising({ kind: "decision", decision: d })) return "revising";   // 고치기 answered, the new draft has not landed
  const m = /^\s*(\d+)\)/.exec(String(d.answer || "")), o = m && d.options.find(x => x.n === Number(m[1]));
  return d.resolved || !o ? "expired" : (DRAFT_ACTS[o.label] || [o.label === DRAFT_OWN ? "own" : "expired"])[0];
}
function drOriginal(t) {
  const m = MAILS.get(t);
  if (!m) return null;
  const brief = mailBrief(m, t);
  return el("div", { class: "dr-orig" }, el("div", { class: "dr-ok", text: TX("mon.dr.reply_to") }), el("div", { class: "dr-os" }, el("b", { text: mailSender(m.from) }), m.subject ? ` · ${m.subject}` : ""), brief ? el("div", { class: "dr-ob", text: brief }) : null);
}
// The app instance that holds a conversation target, for the card's head (a peer's row first: PQ.of).
const monInstLabel = t => { const pe = PQ.of.get(t); if (pe) return pe.label || ""; const it = INTG.items.find(x => intgHas(x, t)); return it ? it.label : ""; };
// The send approval as the one reply card (web/js/10-reply-card.js): same head (앱 · 계정 · 컴퓨터 · 모델), same 첨부 줄, clamped body, and the same
// actions as the 답장 확인 queue, the KakaoTalk room and a comment thread. A draft the queue does not hold is answered through its notice (answerInline / ntPost),
// so this card and the chat card stay in step.
// o.bare: only the mail it sends (a handled draft unfolded inside its mail's conversation, 30-mail-sent.js).
function draftCardNode(n, o = {}) {
  const d = n.decision, dr = d.draft, st = drState(d), open = st === "open", [stText, stTone] = DR_STATE[st], busy = dcSending.has(n.id);
  const opt = k => d.options.find(o => o.label === k) || null, oSend = d.options.find(o => draftAct(o.label) === "send" && DRAFT_ACTS[o.label].length === 1) || null, oDrop = d.options.find(o => draftAct(o.label) === "drop") || null;
  const when = ntTime(d.answered_at || n.updated || n.ts), mail = d.to.startsWith("mail:"), seen = mailLinesOpen(d.to);
  const q = ntPlain(n.title).replace(/\s*\([^()]*\)\s*$/, "");
  const gone = open && dcGone(d.to);
  // The one reply queue holds this draft (never another computer's: that one is answered through its notice).
  const qi = dr.ref && !n.pc ? RA.items.get(dr.ref) : null;
  // The 받는이·참조 rows of a mail draft are its own (10-decision-card.js draftToNode): 답장 | 전체 답장 and the chips, only read on this card.
  const recv = () => dr.toLabel === "받는이" || !dr.toLabel ? draftToNode(dr, { t: d.to, edit: false }) : el("div", { class: "dr-to" }, el("span", { class: "dr-k", text: dr.toLabel || TX("mon.dr.to") }), el("span", { class: "dr-chip", title: dr.to || "", text: dr.to || "-" }));
  if (o.bare) return el("div", { class: "dr-mail" }, draftBriefNode(dr.brief, seen), recv(),
    dr.subject ? el("div", { class: "dr-sub", text: dr.subject }) : null,
    draftOriginNode(dr),
    draftBodyNode(dr.body, "dr-body"),
    draftFilesNode(dr, { t: d.to, edit: false }), draftMailNode(dr.mail));
  // A mail answered by this draft reads like the landing page's comment card: who wrote, where it came from, what they wrote, then the draft in a grey box.
  const om = mail ? MAILS.get(d.to) || {} : {}, who = mail ? mailSender(om.from) : "", sent = st === "send", b = dr.brief || {}, orig = b.summary || String(om.summary || om.preview || "").split("\n")[0];
  const head = { app: mail ? "mail" : d.to, label: mail ? monInstLabel(d.to) : pcTargetName(d.to, n.pc), pc: mail && pqPc(d.to) ? pqPc(d.to).name : pqSelf(), model: dr.model || "", at: null,   // the state tag carries the time
    ...(who ? { who, src: monInstLabel(d.to) || TX("common.mail") } : {}),
    tail: [dr.rule ? draftRuleTag(dr.rule, "dr-rule") : null, sent ? null : el("span", { class: `tag dr-st${stTone ? ` ${stTone}` : ""}`, "data-state": st, text: `${stText} · ${when}` }),
      // x in the head is 보내지 않기 only for a card whose button row has none (its conversation is gone): otherwise it is a second way to the same thing and reads as close
      open && oDrop && gone && !qi ? el("button", { class: "ib dr-rm", type: "button", title: TX("mon.dr.rm_title"), "aria-label": TX("mon.dr.rm_aria"), disabled: busy, onclick: () => monDraftRun(n, oDrop) }, icon("close")) : null] };
  // A mail draft reads as the 답장 확인 sheet does (10-reply-card.js rqMailParts): the same head line, quote, subject, folded 받는이 and 첨부 줄, here in place and only read.
  // The rows change in the 고치기 panel of the queue's card, whose own rows stand in their places then; a draft the queue does not hold changes them in its notice's sheet.
  const mp = mail && dr.toLabel === "받는이" ? rqMailParts(dr, { t: d.to, pc: head.pc, edit: false, tail: head.tail, seen, src: "" }) : null;
  if (qi) {
    // Its card is the queue's (10-reply-actions.js rqItemCard): the same actions and 고치기 panel, the marked words of a rewrite and the send's own state as on every other surface. A mail
    // keeps the parts this screen has from its notice (the brief, the folded 받는이, the 첨부 줄, 원문 보기); the state tag stays at the head's end.
    const sp = o.split ? { split: true, full: true } : o.full ? { full: true } : {};
    const card = rqItemCard(qi, { lead: true, open: !!o.split, cls: `bm alert rc dr ${st}`, attrs: { "data-nid": n.id }, sure: dr.warning || (dr.attachments || []).length ? () => drfSure(dr, d.to) : null,
      ...(mp ? { parts: { ...mp, ...sp, extra: [draftOriginNode(dr)] } } : { tail: head.tail, ...(o.split || o.full ? { parts: sp } : {}) }) });
    raReg(qi.ref, { node: card, make: () => draftCardNode(ntById(n.id) || n, o) });   // a change of the queue item draws this same card again in place (raPaint)
    return card;
  }
  // Answered through its notice (another computer's draft, or one the queue does not hold); 고치기 opens that notice's card.
  const acts = gone || !open ? null : { send: oSend ? () => { if (!busy) monDraftRun(n, oSend); } : null, fix: () => ntDraftSheet(n), drop: oDrop ? () => { if (!busy) monDraftRun(n, oDrop); } : null, busy, press: rqPress.get(rqNtKey(n)) };
  return rqCard({ key: `dr:${n.id}`, attrs: { "data-nid": n.id }, fail: rqFail.get(rqNtKey(n)),
    ...(o.split ? { split: true, open: true, full: true } : o.full ? { full: true } : {}),
    ...(mp ? { ...mp, cls: `bm alert rc dr ${st} ${mp.cls}` } : { cls: `bm alert rc dr ${st}`, head, label: open ? null : q || null, labelCls: "rc-title dr-q",   // a waiting draft's title asks to confirm it: the state tag says so already
      recv: recv(), subject: dr.subject, ...(who && orig ? { original: { text: orig, ...(dr.ref ? { ref: dr.ref, t: d.to } : {}) } } : {}), brief: who ? (seen ? null : mailLinesNode(b.todo, b.questions)) : draftBriefNode(dr.brief, seen),
      // A draft always shows its 첨부 줄 right before 보내기, only read like the 받는이 rows.
      attach: draftFilesNode(dr, { t: d.to, edit: false }) }),
    sent, sentAt: when,
    body: { text: dr.body, node: draftBodyNode(dr.body, "dr-body"), cls: "dr-body" },
    extra: [mail && !who ? drOriginal(d.to) : null,   // the head already says who wrote and what
      gone ? el("div", { class: "dc-gone", role: "status", text: DC_GONE }) : null, draftOriginNode(dr), draftMailNode(dr.mail)],
    ...(acts ? { acts } : {}) });
}
// A decision: the question and the same choice rows a chat message has; an open one is answered here, an answered one shows what was chosen.
function monDecisionNode(n) {
  const d = n.decision, open = d.state === "open", said = d.state === "answered" ? String(d.answer || "") : "";
  if (d.draft) return ntRevising(n) && ntSuccessor(n) ? null : draftCardNode(n, { split: true });   // the rewritten draft replaces the one that was sent back
  // The buttons show the options and the card's head the question (10-decision-card.js choiceBody).
  const fl0 = fileLines(n.text);
  const fl = { text: d.options.length ? choiceBody(fl0.text, ntPlain(n.title)) : fl0.text, files: n.pc ? fl0.files.map(f => ({ ...f, pc: n.pc })) : fl0.files, spaces: fl0.spaces };
  const rows = d.options.map(o => el("button", { class: `dcm-row${said.startsWith(`${o.n})`) ? " on" : ""}`, type: "button", disabled: !open || dcSending.has(n.id), "data-n": o.n,
    onclick: () => (d.draft || o.action === "form" ? noticeSheetOpen(n.pc ? n : n.id) : answerInline(n, o)) },
    el("span", { class: "dc-key", text: String(o.n) }),
    el("span", { class: "dc-tx" }, el("span", { class: "dc-lb", safeHtml: choiceInline(o.label) }), o.desc ? el("span", { class: "dc-ds", safeHtml: choiceDescHtml(o.desc) }) : null)));
  const end = open ? null : el("div", { class: "mt", text: d.state === "ignored" ? TX("mon.dec.ignored") : askClosedLine(d) || (d.expired ? TX("mon.dec.expired") : d.resolved ? TX("mon.dec.closed") : `${TX("mon.dec.answered")}${said ? ` · ${ntPlain(said)}` : ""}`) });
  return el("div", { class: "bm alert", "data-nid": n.id }, el("div", { class: "mt" }, el("span", { class: "mn", text: ntPlain(n.title) || TX("mon.dec.needs") }), ` · ${monWhen(n)}`, open ? " " : null, open ? monTag("ask") : null),
    answerParts(fl, { lead: false }), el("div", { class: "dcm fx mon-dc" }, ...rows), end);
}
// Any other notice is a result card (11-resultcard.js): the monitor's name, the time, the result in words, the original folded.
// A monitor's own report drops the monitor's name in front of its first line (the card already says whose it is).
const monCard = (name, at, text, tone, title) => resultCard({ src: name, at, text, title, tag: monTag(tone) });
function monNoticeNode(n, names = []) {
// A report that points at an app item (n.item, hub/watchitem.ts) shows the item as the app draws it, the check's own output folded under it. This is the one
// place that resolves the reference: a mail this page holds, else the card the hub kept with the report; an item that is not found here (another gateway's)
// shows the subject and sender the check printed, and a report with nothing to show is a plain report.
function monItemNode(n) {
  const it = n.item, t = it && it.app === "mail" && it.key ? `mail:${it.key}` : "", c = it && it.card;
  if (t && !MAILS.has(t) && c && c.source && !mbGone(t)) mailPut(t, c);
  const node = t && MAILS.has(t) ? monConvNode(t, TX("common.mail")) : c && (c.subject || c.from) ? resultCard({ src: mailSender(c.from), at: n.updated || n.ts, title: c.subject }) : null;
  const raw = node ? rcSplit(n.text).raw : "";
  if (raw) { const d = rcRawFold(raw); d.addEventListener("click", e => e.stopPropagation()); node.append(d); }
  return node;
}
  if (ntIsDec(n)) return monDecisionNode(n);   // a peer's question too: the same card, its answer sent to that computer (ntPost)
  const node = monCard(monClean(names[0] || n.title) || TX("common.alerts"), n.updated || n.ts, monStrip(String(n.text || ""), [...names, ntPlain(n.title)]), n.tone);
  const card = n.item ? monItemNode(n) : null;
  if (card) { card.dataset.nid = n.id; return card; }
  if (!node) return null;
  for (const li of node.querySelectorAll(".rc-sec li")) { const c = nwChangeNode(li.textContent); if (c) li.replaceChildren(c); }   // 89,000원 → 72,000원: the old value struck, the new one bold
  node.dataset.nid = n.id;
  if (monNeed(n)) node.append(el("div", { class: "btns cc-act" }, el("button", { class: "btn tonal", type: "button", onclick: () => noticeOpen(n), text: TX("mon.reply_go") })));
  return node;
}
const monStillDown = (item, reason) => {
  const raw = String(reason || (item && (item.last_summary || item.last_output)) || "").replace(/\s+/g, " ").trim();
  const why = raw && !MON_CMD.test(raw) ? (raw.length > 90 ? `${raw.slice(0, 89)}…` : raw) : "";
  return why ? `${TX("mon.run.still_down")} · ${why}` : TX("mon.run.still_down");
};
// Runs the monitor once now, on the computer that owns it (a peer's through /api/peer/act). The route answers after the check with the new
// row, so the bar's right edge moves at once; a peer has no row to read here, so its list is re-read through pqSoon.
const monRunNow = (btn, m) => {
  if (!m || !m.watch || MON.running.has(m.watch)) return Promise.resolve();
  return busy(btn, async () => {
    MON.running.add(m.watch); monDirty(true);
    const at = monAt(), was = btn && btn.textContent;
    if (btn) btn.textContent = TX("mon.running");
    try {
      const r = await monApi(`/api/watches/${enc(m.watch)}/run`, "POST", {});
      if (r && r.item && r.item.watch && at === monAt()) {
        const i = NM.items.findIndex(x => x.watch === r.item.watch);
        if (i >= 0) NM.items[i] = r.item; else NM.items.push(r.item);
      }
      await loadMonitors();
      if (m.pc) pqSoon();
      const still = !!(r && !r.approved && r.item && r.item.connection === "disconnected");
      toast(r && r.approved ? MON_RECONNECT : still ? monStillDown(r.item) : TX("mon.run.checked"), still);
    } finally {
      if (at === monAt()) MON.running.delete(m.watch);
      monDirty(true);
      if (btn) btn.textContent = was;
    }
  });
};
// A down watch behind an approval gate is approved by the tap (hub/routes-lanes.ts run): its login may now ask the owner on his phone.
const MON_RECONNECT = TX("mon.reconnect_asked");
// 다시 연결 on a disconnected app: every watch the app owns runs on this computer, then the app and the list are read again.
const monRecheckApp = (btn, it, names) => {
  if (!Array.isArray(names) || !names.length || names.some(n => MON.running.has(n))) return Promise.resolve();
  return busy(btn, async () => {
    for (const n of names) MON.running.add(n);
    monDirty(true);
    const was = btn && btn.textContent;
    if (btn) btn.textContent = TX("mon.running");
    try {
      const runOne = n => it.pc ? api(pqProxy(it.pc, "/api/peer/act"), "POST", { action: "watch", args: { op: "run", name: n } }) : api(`/api/watches/${enc(n)}/run`, "POST", {});
      const res = await Promise.allSettled(names.map(runOne));
      for (const n of names) MON.running.delete(n);
      await Promise.allSettled([loadMonitors(), it.pc ? pqLoad() : loadIntegrations()]);
      monDirty(true);
      const bad = res.filter(r => r.status === "rejected").length, asked = res.some(r => r.status === "fulfilled" && r.value && r.value.approved);
      const returned = res.map(r => (r.status === "fulfilled" && r.value && r.value.item) || null).filter(Boolean);
      const still = returned.find(x => x.connection === "disconnected") || (!it.pc && NM.items.find(x => x.kind === "watch" && names.includes(x.watch) && x.connection === "disconnected")) || null;
      toast(bad ? TX("mon.recheck.partial", { total: names.length, n: bad }) : asked ? MON_RECONNECT : still ? monStillDown(still) : TX("mon.recheck.done"), !!(bad || (!asked && still)));
    } finally {
      for (const n of names) MON.running.delete(n);
      if (btn) btn.textContent = was;
      monDirty(true);
    }
  });
};
// An item reads like a chat: its reports and mails oldest to newest, a monitor's latest run last. The 감시 소식 feed is a list, not a chat: newest on top.
const monFeed = it => it.key === "notice";

/* ---- a lot piled up: what waits first, one row per source, filters, 읽음 처리, pages ---- */
const MON_FILTERS = [["all", TX("mon.filter.all"), () => true], ["need", TX("mon.filter.need"), monNeed], ["fail", TX("mon.tag.fail"), monFailed]];
const monFilterOf = () => MON_FILTERS.find(f => f[0] === MON.filter) || MON_FILTERS[0];
const MON_PAGE = 30;       // rows per page (더 보기 / 이전 소식 보기 bring the next)
// Enough pages of list `key` to show its entry number `i` (-1: nothing to reach).
const monPageTo = (key, i) => { if (i >= 0) MON.more.set(key, Math.max(MON.more.get(key) || MON_PAGE, (Math.floor(i / MON_PAGE) + 1) * MON_PAGE)); };
const MON_FOLD_MIN = 3;    // a run of this many same results in a row folds into its last one
// A row's summary: the report's first two lines (the monitor's name and the original dropped), 140 characters at most.
const MON_RAW = /\n(?:```원문|원문[ \t]*\n)/;   // where a report's folded original starts
const monLines = (n, names) => monStrip(choiceFree(String(n.text || "").split(MON_RAW)[0]), [...names, ntPlain(n.title)]).split("\n").map(l => monClean(l)).filter(Boolean);
function monSummary(n, names) {
  const lines = monLines(n, names).filter(l => l !== TX("home.watch.fresh") && l !== TX("home.watch.gone"));   // a section heading of the card, not news
  const s = lines.slice(0, 2).join(" · ");
  return (s.length > 140 ? `${s.slice(0, 139)}…` : s) || ntPlain(n.title) || TX("common.alerts");
}
// The row's second line, only when it says something its first line (the source) does not: a report that is one sentence is said once.
const monSumNode = (n, names, src) => { const s = monSummary(n, names); return s === src ? null : el("div", { class: "fr-sum", text: s }); };
// A row unfolds only when the whole card says more than the row does: more lines than the two it shows, a summary cut short, or the folded original.
// A report said whole on its row is not a button and shows every word (owner 2026-11-11: a card that grew on a tap and showed nothing new).
const monHasMore = (n, names) => { const l = monLines(n, names); return l.length > 2 || l.slice(0, 2).join(" · ").length > 140 || MON_RAW.test(String(n.text || "")); };
const monFoldKey = (n, names) => `${n.tone}|${monSummary(n, names)}`;
// One source of the feed: the watch's name on one computer (a peer's report of the same name is its own row).
const monSrcKey = n => `${n.pc ? n.pc.name : ""}|${ntPlain(n.title)}`;
function monToggle(key) { if (MON.open.has(key)) MON.open.delete(key); else MON.open.add(key); MON.sig = ""; monSchedule(); }
const monOpenKey = key => { MON.open.add(key); };
const monRedraw = () => { MON.sig = ""; renderMonitoring(); };
const monToggleOv = open => { MON.ovOpen = !open; MON.sig = ""; monSchedule(); };
const monMoreBtn = (key, left, text) => el("button", { class: "btn text mon-more", type: "button", "data-more": key, onclick: () => { MON.more.set(key, (MON.more.get(key) || MON_PAGE) + MON_PAGE); MON.grew = key !== "feed" && !key.startsWith("g:"); MON.sig = ""; monSchedule(); }, text: text || TX("mon.more_n", { n: left }) });
// The top of an older page watches for the owner reaching it (monObserveOlder at the bottom): the reports above load themselves, and the button stays
// for a keyboard or a browser without the observer.
const monOlderSentinel = (key, left, end) => el("div", { class: "mon-sentinel", "data-older": key, "data-left": String(left), "data-end": end || null, "aria-hidden": "true" });
const monKey = (ev, fn) => { if (ev.target === ev.currentTarget && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); fn(); } };
// The bar above a long list: the three views with their counts, and 읽음 처리 for the plain reports in the view (what waits on the owner stays unread).
// It is drawn once the item holds more than a handful of reports, or any that waits or failed unread; a mail list has its own bar instead.
const monBarWanted = it => !it.mails.some(t => MAILS.has(t)) && (it.notices.length > 6 || it.notices.some(n => monNeed(n) || (monFailed(n) && !n.read)));
function monBar(it) {
  const cur = monFilterOf(), fyi = it.notices.filter(n => cur[2](n) && !n.read && !monNeed(n) && n.id);
  return segKeep(el("div", { class: "mr-filter mon-bar" },
    el("div", { class: "mon-tabs", role: "tablist", "aria-label": TX("mon.bar.aria") }, ...MON_FILTERS.map(([k, label, ok]) => {
      const n = k === "all" ? it.notices.length : it.notices.filter(ok).length;
      return el("button", { class: `cchip mr-f${k === cur[0] ? " on" : ""}`, type: "button", role: "tab", "aria-selected": String(k === cur[0]), "data-filter": k, onclick: () => { MON.filter = k; MON.more.clear(); MON.sig = ""; monSchedule(); } }, label, n ? el("span", { class: "mr-fn", text: String(n) }) : null);
    })),
    el("button", { class: "btn text mon-read", type: "button", "data-k": "read", disabled: !fyi.length, title: TX("mon.bar.read_title"), onclick: ev => monReadAll(ev.currentTarget, fyi), text: fyi.length ? TX("mon.bar.read_n", { n: fyi.length }) : TX("mon.bar.read") })));
}
// 읽음 처리: the listed plain reports are read here at once and on the hub; a failure puts them back and says why (busy toasts it).
// A peer's reports are read on the computer that holds them (pqNoticesRead).
const monReadAll = (btn, list) => busy(btn, async () => {
  const mine = list.filter(n => !n.pc), ids = mine.map(n => String(n.id));
  try { await pqNoticesRead(list); } catch (err) { for (const n of list) if (n.pc) n.read = false; pqSoon(); throw err; }
  if (ids.length) {
    for (const n of mine) n.read = true;
    ntReadDown(ids.length); ntPaint(); homeSoon();
    let r;
    try { r = await ntCall("read", { ids }); }
    catch (err) { for (const n of mine) n.read = false; ntReadUndo(ids.length); ntPaint(); homeSoon(); loadNotices(); throw err; }
    if (r && r.unread !== undefined) ntUnreadSet(r.unread);
    ntPaint();
  }
  toast(TX("mon.read_done", { n: list.length }));
});
// The settings an item has: a local app's, a watch's (local or a peer's, forwarded by pqAct), a local schedule's (s:<id>, the screen only, no
// conversation: 32-app-settings.js asEntry); none for a peer's app or schedule or an unreachable computer.
// The title of a settings conversation: the monitor's or the app's own name (a peer's monitor too), not "설정".
function monSettingsName(t) {
  const a = settingsApp(t);
  if (a.startsWith("s:")) { const m = NM.items.find(x => x.schedule === a.slice(2)); return m ? monTitle(m) : TX("common.schedule"); }
  if (!a.startsWith("w:")) { const pe = PQ.of.get(t), it = pe && pe.app ? { label: pe.label } : INTG.items.find(x => x.key === a) || INTG.available.find(x => x.key === a); return it ? it.label : TX("common.settings"); }
  const pe = PQ.of.get(t), m = pe ? pe.mon : NM.items.find(x => x.watch === a.slice(2));
  return m ? monTitle(m) : TX("common.settings");
}
// The status block of a settings panel: the monitor itself, or each watch the app owns. Same facts as the latest-run row of the monitor's detail (monRunRow).
const monStatMons = app => (asOwn(app) ? [asMon(app)] : (monItems().find(i => i.app && monSettingsApp(i) === app) || {}).owned || []).filter(Boolean);
function monStatNode(m) {
  const st = monStatus(m);
  const facts = [m.fails ? TX("mon.fails", { n: m.fails }) : "", monLastOk(m), monLastOut(m)].filter(Boolean);
  return el("div", { class: "as-row as-stat", "data-watch": m.watch || m.name },
    el("span", { class: "as-b" }, el("span", { class: "as-n", text: monTitle(m) }), el("span", { class: "as-h", text: [st.text, ntMonRun(m), ntMonNext(m)].filter(Boolean).join(" · ") }), ...facts.map(t => el("span", { class: "as-h", text: t }))),
    st.tone === "err" ? el("span", { class: "tag err", text: st.text }) : null);
}
// A peer's app is `<its key>~<computer hash>`: the same key may exist on this computer too (34-peer-monitoring.js pqApp).
const monSettingsApp = it => !it || it.off || (it.mon && it.mon.here) ? "" : it.app && !it.pc ? (it.accounts && MX.acct !== "all" ? MX.acct : it.key.slice(2)) : it.app && it.pc ? pqApp(it.inst, it.pc) : it.mon && it.mon.kind === "watch" && it.mon.watch ? `w:${it.mon.watch}` : it.mon && it.mon.kind === "schedule" && it.mon.schedule && !it.pc ? `s:${it.mon.schedule}` : "";
// A connection that is down says so at the top of the conversation, whether or not an alert went out, with the way to check again.
// Two states, two banners: kind "down" (the connection is gone: err tone, 연결이 끊겼어요) and "fail" (connected, the last check failed: err tone too,
// 확인 실패). The head is passed in, never guessed from the detail text.
function monBannerNode(kind, detail, btn, head = kind === "down" ? TX("mon.banner.down") : TX("mon.banner.fail")) {
  const t = String(detail || "").trim();
  return el("div", { class: `mon-banner ${kind}`, role: kind === "down" ? "alert" : "status", "data-kind": kind }, icon("refresh"), el("span", { class: "mon-banner-tx" }, el("b", { text: head }), t ? ` · ${t}` : ""), btn);
}
// The app hint the hub writes for a down app starts with the row word ("연결 끊김 · ..."); the banner has its own head, so only the why is kept.
const monHintWhy = h => String(h || "").replace(/^\s*연결\s*(끊김|이 끊겼어요)\s*(·\s*)?/, "");
const monRunnable = it => !!it.mon && !it.mon.here && (!!it.mon.watch || (!!it.mon.schedule && !it.pc));
const monRunBtn = (m, text) => el("button", { class: "btn tonal sm mon-run", type: "button", "data-run": m.watch || m.schedule, disabled: !!(m.watch && MON.running.has(m.watch)), text: text || (m.watch ? TX("mon.run_btn") : TX("sched.run_btn")), onclick: ev => (m.watch ? monRunNow : schedRunNow)(ev.currentTarget, m) });
const monRecheckBtn = (watch, onclick, text = TX("mon.recheck_btn"), disabled = false) => el("button", { class: "btn tonal sm mon-recheck", type: "button", "data-watch": watch, disabled: !!disabled, text, onclick });
// One re-check control per conversation: a down or failing monitor, and a down app, get the banner and its button; a healthy one gets 지금 확인
// in the head (a phone at the top of the timeline). The latest-run card never repeats it.
// Which banner a monitor gets: "down" (다시 연결) only for a lost login, or a hub that gives no reason; a plain check that keeps failing is a
// failure (지금 다시 확인), never a lost connection. "" when there is nothing to say.
const monBannerKind = m => m.connection === "disconnected" ? (m.conn_reason === "check" ? "fail" : "down") : m.last_result === "fail" ? "fail" : "";
function monBannerOf(it) {
  if (it.mon) {
    const m = it.mon, kind = monBannerKind(m), down = kind === "down", streak = kind === "fail" && m.connection === "disconnected";
    if (!kind) return null;
    const detail = down ? monConnWhy(m) : streak ? [m.since ? TX("mon.conn.since", { t: monTime(m.since) }) : "", monClean(m.last_summary || "")].filter(Boolean).join(" · ")
      : m.kind === "schedule" ? monRunLine(m) : [m.fails > 1 ? TX("mon.fail_streak", { n: m.fails }) : TX("mon.run.fail"), monClean(m.last_summary || "")].filter(Boolean).join(" · ");
    return monBannerNode(kind, detail, m.here ? null : m.watch ? monRecheckBtn(m.watch, ev => monRunNow(ev.currentTarget, m), down ? TX("mon.reconnect") : undefined, MON.running.has(m.watch)) : monRunnable(it) ? monRunBtn(m, TX("sched.rerun_btn")) : null, streak ? TX("mon.conn.failing") : undefined);
  }
  if (!it.conn) return null;
  const names = (it.owned || []).map(m => m.watch).filter(Boolean);
  return monBannerNode("down", monHintWhy(it.hint), names.length ? monRecheckBtn(it.key, ev => monRecheckApp(ev.currentTarget, it, names), TX("mon.reconnect"), names.some(n => MON.running.has(n))) : null);
}
// The title bar of an open item; the kakao pane puts the gear in its room head once a room is open.
// A monitor adds its own progress block and 지금 확인 under the name, so the conversation always says how far the wait has come.
// When the item last said anything, for the header's quiet right end (the prototype's .ch .ac): the monitor's last run, else its newest
// report or mail. "" when nothing has happened yet.
function monHeadTime(it) {
  const stamps = [it.mon && it.mon.last_run, ...it.notices.map(n => n.updated || n.ts), ...(it.mails || []).map(t => (CONV.get(t) || {}).ts || (MAILS.get(t) || {}).at)].filter(Boolean)
    .map(t => Date.parse(t)).filter(Number.isFinite);
  return stamps.length ? ntTime(new Date(Math.max(...stamps)).toISOString()) : "";
}
// The open item's header: the prototype's detail card composition - icon, name (and its machine), state, the moment at the right end,
// the actions at the end of that row and the state / wait / banner under it. A phone has no .cv-head, so monTopNodes draws the same card there.
const monHead = it => {
  const banner = monBannerOf(it), st = monState(it);
  // An app with reply drafts waiting opens the one 답장 대기 screen on its own drafts (30-replies.js).
  const rqBtn = it.app && it.drafts ? el("button", { class: "btn tonal sm rq-go", type: "button", "data-k": "replies", text: TX("mon.rq_btn", { n: it.drafts }), onclick: () => rqOpen(it.inst, it.pc) }) : null;
  // 대화로 이어가기 (owner 2026-11-03): every item continues in its own chat - the conversation its settings talk in (asOpen's own go()).
  // A mail or KakaoTalk item is already a conversation, so the way in is its row and this button stays out of the way there.
  const convBtn = monConvBtn(it);
  const acts = [convBtn, rqBtn, monRunnable(it) && !banner ? monRunBtn(it.mon) : null, it.unreplied ? unrepCount(it.unreplied) : null, ...(kkItem(it) && typeof KK !== "undefined" && KK.open ? [] : asEntry(monSettingsApp(it), !convBtn))].filter(Boolean);   // the labeled button is the one control for 대화 on the wide head
  const extra = [];
  if (it.mon) extra.push(monProgNode(it.mon, { compact: true, tag: !banner }));
  if (banner) extra.push(banner);
  // Compact (owner 2026-11-04): one row of icon, name, place, time and the actions; the state / progress line right under it, same for mail and watch.
  return [el("div", { class: "mon-hdwrap" },
    el("div", { class: "mon-hdrow" }, monIcon(it.ic), el("span", { class: "cv-b" }, el("span", { class: "cv-n" }, it.name, pqLabel(it))), el("span", { class: "mon-hd-time", text: monHeadTime(it) }),
      acts.length ? el("div", { class: "mon-hdacts" }, ...acts) : null),
    st && !it.mon ? el("div", { class: "cv-p", text: st }) : null,
    it.mon ? el("div", { class: "cv-p mon-desc", text: monDesc(it.mon) }) : null,
    ...extra)];
};
// The settings app of the detail open now (an item, or a conversation sitting under one), for the phone's app bar.
function monDetailApp() {
  if (current === "monitoring") return monConv() ? monSettingsApp(monSel(monItems())) : "";
  if (!(current === "chat" && monCtx && convOnPhone()) || isSettingsT(target)) return "";
  const k = monItemOf(target);
  return k ? monSettingsApp(monItems().find(i => i.key === k)) : "";
}

// The owner is looking at an open item: the plain reports on screen (a row, a card, a folded run) count as read after a moment; one folded away or
// below the fold is read when it comes into view, or by 읽음 처리. What waits on the owner keeps its unread (ntNeeds), like everywhere.
function monSeen() {
  clearTimeout(MON.seenT);
  MON.seenT = setTimeout(() => {
    if (current !== "monitoring" || MON.list || document.visibilityState !== "visible") return;
    const it = monSel(monItems()), box = $("#mon-timeline");
    if (!it || !box.clientHeight) return;
    const a = box.getBoundingClientRect(), seen = new Set();
    for (const m of box.querySelectorAll("[data-nid], [data-nids]")) {
      const r = m.getBoundingClientRect();
      if (r.bottom > a.top && r.top < a.bottom) for (const id of String(m.dataset.nids || m.dataset.nid || "").split(",")) if (id) seen.add(id);
    }
    // a peer's report is read on its computer (a failed read is re-read from the next snapshot)
    const fresh = it.notices.filter(n => n.id && !n.read && !ntNeeds(n) && seen.has(String(n.id)) && (n.pc ? pqNoticeOf(n) : ntById(n.id)));
    if (!fresh.length) return;
    const mine = fresh.filter(n => !n.pc);
    pqNoticesRead(fresh).catch(() => pqSoon());
    if (!mine.length) return;
    for (const n of mine) n.read = true;
    ntReadDown(mine.length);
    ntPaint(); homeSoon();
    ntMarkRead({ ids: mine.map(n => n.id) });
  }, 700);
}
// The list's place, kept while it is off screen (a hidden box forgets its scroll).
$("#mon-side").addEventListener("scroll", ev => { MON.top = ev.currentTarget.scrollTop; }, { passive: true });
// The open item's list place (a hidden box forgets its scroll): a mail opened over the list and closed again finds the list where it was left.
$("#mon-timeline").addEventListener("scroll", ev => { if (current === "monitoring") { MON.tlTop = ev.currentTarget.scrollTop; MON.tlFor = MON.sel; } }, { passive: true });
let monRaf = 0;
const monSchedule = () => { monAttnSoon(); if (!monRaf) monRaf = requestAnimationFrame(renderMonitoring); };   // the nav badge reads the same data (09-needs-you.js)
function renderMonitoring() {
  monRaf = 0;
  if (current !== "monitoring") { mbSeenReset(); if (monCtx && current === "chat") { convSchedule(); monTickStart(); } return; }
  if (rvDrawView("monitoring")) return;   // a messenger-only computer is chosen: its monitors, read-only (44-relay-views.js)
  const items = monItems();
  asPaneFollow(items);
  const sel = mxScope(monSel(items)), side = $("#mon-side"), box = $("#mon-timeline"), tl = $("#mon-tl");
  // An address whose item is not here (gone, or not loaded yet) shows the list, never an empty pane; an item that arrives later still opens.
  if (!sel && !MON.list) { MON.miss = true; MON.list = true; convChrome(); }
  else if (sel && MON.miss) { MON.miss = false; MON.list = false; convChrome(); }
  $("#v-monitoring").classList.toggle("mon-two", !!sel && !!sel.mon && !MON.list);
  const hu = typeof hideUnreadOn === "function" && hideUnreadOn();
  const rows = monListRows(items, sel), sideSig = monSideSig(rows, hu, items);
  if (sideSig !== MON.side) {
    MON.side = sideSig;
    const top = side.scrollTop;
    const at = document.activeElement;
    const accQ = at && side.contains(at) && at.matches && at.matches("input[data-acc-q]")
      ? { k: at.dataset.accQ, s: at.selectionStart, e: at.selectionEnd, d: at.selectionDirection } : null;
    clear(side).append(...monSideNodes(rows));
    if (typeof cnPaint === "function") cnPaint(items);
    side.scrollTop = top;
    if (accQ) {
      const inp = [...side.querySelectorAll("input[data-acc-q]")].find(x => x.dataset.accQ === accQ.k);
      if (inp) {
        inp.focus({ preventScroll: true });
        if (accQ.s != null && inp.setSelectionRange) inp.setSelectionRange(accQ.s, accQ.e, accQ.d || "none");
      }
    }
  }
  monTickStart();
  const kakao = kkItem(sel);
  const cm = !kakao && sel && typeof cmAppOf === "function" ? cmAppOf(sel.key) : "";
  if (typeof kkMode === "function") kkMode(kakao, kakao && !MON.list, kakao ? sel.pc : null);
  else {
    $("#v-monitoring").classList.remove("kk-on");
    if (kakao) loadChunk("kakao").then(() => { MON.kkHead = ""; renderMonitoring(); }, e => toast(e.message, true));
  }
  if (typeof cmMode === "function") cmMode(cm, !!cm && !MON.list, cm ? sel.pc : null);
  const web = appsMonPaint(sel);
  mailLand(sel); mxPaint(sel);
  asPaneSync();
  // The wide home (the list, nothing opened): the item list at the left and the 답장 대기 queue at the right (10-conversations.css, the frame); the address stays 모니터링.
  const homeQ = MON.list && !narrowChat() && !NM.other, qSel = sel && sel.rq ? sel : homeQ ? rqMonItem() : null;
  $("#v-monitoring").classList.toggle("mon-home", homeQ);
  $("#v-monitoring").classList.toggle("rq-on", !!qSel);   // the screen's own head is its tabs: no item head above them (the prototype's #queue)
  if (qSel) { rqScreen(qSel, box, tl); return; }   // 답장 대기: the queue, or the open row's card (30-replies.js)
  rqMarkClear();
  if (RQ.sheet && RQ.sheet.pane) RQ.sheet.close();   // the card of a queue row stays with the queue
  if (!sel || web) { MON.sig = ""; MON.shown = ""; convTitle(); return; }
  if (kakao || cm) {   // 30-kakao.js / 30-monitoring-comments.js draw this item's pane (rooms and chat); only the head is the usual one
    $("#v-monitoring").classList.toggle("app-two", !MON.list && !narrowChat());   // wide: the app frame (20-monitoring.css), the rooms or posts are its panel; after mxPaint, which clears it for any item but a mailbox
    const head = JSON.stringify([sel.name, monState(sel), sel.unreplied | 0, sel.drafts | 0, !!AS.by[monSettingsApp(sel)], typeof KK !== "undefined" && !!KK.open, pqSig(sel)]);
    if (head !== MON.kkHead) { MON.kkHead = head; clear($("#mon-head")).append(...monHead(sel)); }
    MON.sig = ""; MON.shown = sel.key;
    convTitle();
    return;
  }
  MON.kkHead = "";
  const sig = JSON.stringify([hu, MON.mailQ || "", sel.key, sel.name, monState(sel), sel.unreplied | 0, sel.conn | 0, sel.mon && !!sel.mon.watch && MON.running.has(sel.mon.watch), (sel.owned || []).some(m => m.watch && MON.running.has(m.watch)), sel.notices.map(n => [n.id, n.updated, n.read, n.text, n.decision, n.tone, n.item, n.item && n.item.key ? MAILS.get(`mail:${n.item.key}`) : null]), sel.mails.map(t => [t, (CONV.get(t) || {}).ts, ts(t).unread, MAILS.get(t), MAILS.has(t) ? mailBrief(MAILS.get(t), t) : ""]), sel.mon, NM.loaded, NT.loaded, MON.mailFilter || "all", pqSig(sel), sel.mxk]);
  if (sig !== MON.sig) {
    MON.sig = sig;
    const again = MON.shown === sel.key, keep = box.scrollTop, was = box.scrollHeight, stick = !again || box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
    // The same mail list repainting keeps its row nodes in place and the first row in view where it was; anything else is drawn afresh.
    const same = again && monMailList(sel), anchor = same && keep > 0 && !MON.grew ? rowAnchor(tl, ":scope > .mr", "t") : null;
    MON.shown = sel.key;
    clear($("#mon-head")).append(...monHead(sel));
    if (same) listPlace(tl, monTimeline(sel)); else clear(tl).append(...monTimeline(sel));
    if (monMailList(sel)) mbFresh(`${sel.key}${sel.mxk || ""}|${MON.mailFilter || "all"}`, tl);
    // Older reports added above (이전 소식 보기) keep what was on screen where it is.
    if (MON.grew) { MON.grew = false; box.scrollTop = keep + (box.scrollHeight - was); }
    else box.scrollTop = monFeed(sel) || monMailList(sel) || sel.mon ? (again ? keep : 0) : stick ? box.scrollHeight : keep;
    rowHold(anchor);
    edgeFade(box);
    if (MON.hl && Date.now() < MON.hlUntil) { const r = monRowOf(MON.hl); if (r) ntFlash(r); }
  }
  if (monMailList(sel) && MON.tlFor === sel.key && MON.tlTop > 0 && !box.scrollTop) box.scrollTop = MON.tlTop;
  MON.olderBusy = false;
  monObserveOlder();
  mbObserve();
  convTitle();
  monSeen();
}
// monSideNodes lives in 30-monitoring-list.js.
// A monitor row is the shared convRow: a title and ONE sub line (monItems' hint: the last result, or what failed). Its bar and wait times stay in the item's own
// screen (monHead, monTopNodes). The chat's list (31-conversations.js) still calls this after drawing its rows: a row left over from an older draw loses its bar.
function monDecorateRows(side) {
  for (const row of side.querySelectorAll(".cv-row.has-mon-prog")) { row.classList.remove("has-mon-prog"); const bar = row.querySelector(".mon-prog-wrap"); if (bar) bar.remove(); }
}
function monTick() {
  const now = Date.now();
  for (const bar of document.querySelectorAll(".mon-prog[data-from]")) {
    const from = Number(bar.dataset.from), to = Number(bar.dataset.to), fill = bar.firstElementChild;
    if (!(to > 0) || !fill) continue;
    const late = now >= to, pct = late ? 100 : Math.max(0, Math.min(100, ((now - from) / (to - from)) * 100));
    fill.style.width = `${pct}%`;
    bar.setAttribute("aria-valuenow", String(Math.round(pct)));
    bar.setAttribute("aria-valuetext", monProgLine(from, to, now));
    bar.classList.toggle("warn", late || bar.dataset.tone === "warn");
    const wrap = bar.parentElement && bar.parentElement.parentElement;
    if (!wrap) continue;
    const tx = wrap.querySelector(".mon-prog-tx");
    if (tx) tx.textContent = monProgLine(from, to, now, null, bar.dataset.short === "1");
    const tag = wrap.querySelector(".mon-ptag");
    if (tag && !tag.dataset.fixed) {
      const [text, tone] = monPTagOf(late ? "late" : tag.dataset.tag || "ok");
      if (tag.textContent !== text) tag.textContent = text;
      tag.className = `mon-ptag${tone ? ` ${tone}` : ""}`;
    }
  }
}
// Once a second is plenty: the words change once a minute and a bar moves under a pixel per frame. The timer stops itself when the tab or the
// page is not shown and the next paint of 모니터링 (or the page coming back) starts it again.
let monTickT = 0;
function monTickStop() { if (monTickT) clearInterval(monTickT); monTickT = 0; }
function monTickStart() {
  if (monTickT || !monTicks() || document.hidden) return;
  monTick();
  monTickT = setInterval(() => { if (document.hidden || !monTicks()) monTickStop(); else monTick(); }, 1000);
}
document.addEventListener("visibilitychange", () => { if (document.hidden) monTickStop(); else monTickStart(); });
let monOlderObs = null;
// The owner reached the top of an older page: the previous reports load themselves, one page per paint, and the anchored scroll keeps the reader
// where they were (the same keep + growth rule the button uses).
function monOlderLoad(sentinel) {
  if (!MON.autoArmed || MON.olderBusy) return;
  const key = sentinel && sentinel.dataset ? sentinel.dataset.older : "", left = Number(sentinel && sentinel.dataset ? sentinel.dataset.left : 0);
  if (!key || !(left > 0)) return;
  MON.olderBusy = true;
  MON.more.set(key, (MON.more.get(key) || MON_PAGE) + MON_PAGE);
  MON.grew = !(sentinel && sentinel.dataset && sentinel.dataset.end);   // older reports below (a monitor lists newest first) grow downward: nothing to anchor
  MON.sig = "";
  monSchedule();
}
function monObserveOlder() {
  const box = $("#mon-timeline");
  if (!box) return;
  if (!monOlderObs && typeof IntersectionObserver === "function") monOlderObs = new IntersectionObserver(es => { for (const e of es) if (e.isIntersecting) monOlderLoad(e.target); }, { root: box, rootMargin: "48px 0px 48px 0px" });
  if (!monOlderObs) return;
  monOlderObs.disconnect();
  for (const s of box.querySelectorAll(".mon-sentinel[data-older]")) monOlderObs.observe(s);
}
$("#mon-timeline").addEventListener("scroll", () => {
  const box = $("#mon-timeline");
  MON.autoArmed = true;
  edgeFade(box);
  monSeen();
  if (box.scrollTop <= 0) monOlderLoad(box.querySelector(".mon-sentinel[data-older]:not([data-end])"));
}, { passive: true });
loadMonitors();
