const RV_POLL_MS = 10_000, RV_FRESH_MS = 8000, RV_SOON_MS = [4000, 9000];
const RV = { by: {}, told: {} };

const rvOf = t => (RV.by[t] ||= { snap: null, live: null, liveAt: 0, convs: [], notices: null, monitors: null, replies: [], rcv: 0, at: 0, loaded: false, err: "", flight: null });
// What is known of that computer now; a copy older than RV_FRESH_MS is read again behind it.
function rvFresh(t) {
  const c = rvOf(t);
  if (!c.flight && Date.now() - c.at > RV_FRESH_MS) rvLoad(t, true);
  return c;
}
async function rvLoad(t, quiet) {
  const c = rvOf(t);
  if (c.flight) return c.flight;
  c.flight = (async () => {
    try {
      const r = await api(`${relayApi(t)}/status`);
      c.snap = r && r.snapshot ? r.snapshot : null; c.rcv = (r && r.received_at) || 0; c.err = "";
      c.live = (r && r.live) || null; c.liveAt = (r && r.live_at) || 0; c.convs = (r && r.convs) || []; c.notices = (r && r.notices) || null; c.monitors = (r && r.monitors) || null; c.replies = (r && r.replies) || [];
      for (const p of c.snap ? [...c.snap.projects, ...c.snap.sessions.map(rvSessChat)] : []) {
        if (p.chat) relayProjT(t, p);
        if (p.tag) relayProjT(t, p, p.tag);
      }
    } catch (e) { c.err = e.message; }
    c.loaded = true; c.at = Date.now();
    if (c.snap && c.snap.list && relayCur() === t && !document.hidden) rvWatch(t);
  })().finally(() => { c.flight = null; });
  await c.flight;
  if (relayCur() === t) { rvnShow(t); rvmShow(t); rvRefresh(); rvlPaint(); paintAttn(); }
}
// The open chat follows that computer as closely as its lines do (relayTick).
function rvSoon(t) { const c = rvOf(t); if (!c.flight && Date.now() - c.at > RELAY_POLL_MS - 500) rvLoad(t, true); }
// Tells that computer a screen of it is open (hub/relay-list.ts; the gateway asks at most every few minutes): what changed, and the projects its last status
// had no room for, come within seconds, so they are read again soon.
function rvWatch(t) {
  if (Date.now() - (RV.told[t] || 0) < RV_POLL_MS) return;
  RV.told[t] = Date.now();
  api(`${relayApi(t)}/status`, "POST", {}).then(r => { if (r.sent) for (const ms of RV_SOON_MS) setTimeout(() => { if (relayCur() === t) rvLoad(t, true); }, ms); }, () => { /* the next read says why the room cannot be reached */ });
}
function rvRefresh() {
  const draw = rvDraw()[current];
  if (draw) draw();
}
const rvTick = () => { const t = relayCur(); if (t && !document.hidden && RELAY_VIEWS.has(current)) inSettings() ? rvsRead(t) : rvLoad(t, true); };
setInterval(rvTick, RV_POLL_MS);
document.addEventListener("visibilitychange", rvTick);

// The screen `name` (when it is the one shown): drawn from the snapshot, true; or this computer's own, false (a leftover drawing is taken away first).
function rvPaint(name) {
  const sec = $(`#v-${name}`);
  if (!sec || current !== name) return false;
  const t = relayCur();
  if (!t || (rvFresh(t).snap || {}).live) {   // that computer says what runs and asks there: 홈 and 모니터링 draw it as their own (08-home.js, 30-monitoring.js)
    if (sec.classList.contains("rv-on")) { sec.classList.remove("rv-on"); const old = sec.querySelector(":scope > .rv"); if (old) old.remove(); }
    return false;
  }
  const c = rvFresh(t);
  sec.classList.add("rv-on");
  let node = sec.querySelector(":scope > .rv");
  if (!node) { node = el("div", { class: "rv" }); sec.append(node); }
  const sig = JSON.stringify([name, t, RELAY.name[t], c.loaded, c.err, c.snap, c.rcv, rvWhen(c)]);
  if (node.dataset.sig !== sig) { node.dataset.sig = sig; clear(node).append(...rvBody(name, t, c)); }
  if (name === "home") $("#title").textContent = targetName(t);
  return true;
}

// The chat list (31-conversations.js convRows: the side list beside a chat, the 채팅 list on a phone) while that computer is chosen: its own chat first, then
// its live sessions (each opening its read-only 홈) and its projects from its snapshot, each opening that project's chat (a conversation row, so it splits
// like any other). Never this computer's conversations, not even before the snapshot is in.
function rvSessChat(x) { return { chat: x.chat, name: x.title || x.name }; }
function rvConvRows(t) {
  const c = rvFresh(t);
  const who = targetName(t), show = view => () => relayShow(t, who, view);
  const rows = [rvlRow(t, { name: who, hint: RELAY.note[t] || "", open: () => relayOpenChat(t) })];
  const s = c.snap;
  if (!s) return [...rows, { split: true }, { empty: !c.loaded ? TX("relay.loading") : c.err ? TX("relay.failed") : TX("relay.conv_none", { name: who }) }];
  const av = ic => el("span", { class: "cv-av", "aria-hidden": "true" }, icon(ic));
  const live = s.sessions.filter(x => x.live), own = new Set(live.map(x => x.chat)), projects = s.projects.filter(p => !p.chat || !own.has(p.chat));   // a folder known only by its session is that session's row
  if (live.length) rows.push({ header: TX("conv.sec.other"), sec: true }, ...live.map(x => {
    const row = { k: `rv:s:${x.name}`, name: x.title || x.name, hint: x.waiting ? "" : statusKo(x.status), last: x.at ? { ts: x.at } : null, av: av("lanes"), chips: x.waiting ? [[x.status, "warn"]] : undefined, open: x.chat ? () => relayOpenProject(t, rvSessChat(x)) : show("home") };
    return x.chat ? rvlRow(relayProjT(t, rvSessChat(x)), row) : row;
  }));
  if (projects.length || s.manage) rows.push({ header: TX("common.projects"), sec: true, add: s.manage && t }, ...projects.map(p => {
    const row = { k: `rv:p:${p.key}`, name: p.name, hint: p.note || "", av: av("projects"), chips: p.live > 0 ? [[TX("relay.live", { n: p.live }), "pri"]] : undefined, open: () => relayOpenProject(t, p) };
    return p.chat ? rvlRow(relayProjT(t, p), row) : row;
  }).map((r, i) => ({ r, i, at: r.t ? rvlLast(r.t) : 0 })).sort((a, b) => b.at - a.at || a.i - b.i).map(x => x.r));
  if (!live.length && !s.projects.length) rows.push({ split: true }, { empty: TX("relay.no_sessions") });
  return rows;
}

function relayOpenChat(t) { go("chat", t); relayLoad(t, true); }
function relayOpenProject(t, p) {
  if (!p.chat) { relayProjectScreen(t, p); return; }
  relayOpenChat(relayProjT(t, p));
}
function relayProjectScreen(t, p) {
  const tag = p.tag || p.chat;
  if (!tag) { toast(TX("relay.project_old"), true); relayOpenChat(t); return; }   // its dotz is too old to be asked about one project
  go("project", relayProjT(t, p, tag));
}

/* ---------- one of its projects on the project screen (hub/relay-project.ts) ---------- */
// GET .../project -> { detail, received_at?, asked_at?, waiting?, supported } is drawn as the detail the screen reads for this computer's projects (rvpView). While the
// screen is shown (pmLoad, every 20 s) that computer is asked again at most every RVP_ASK_MS; after a request the answer is read every 2 s until it is in.
const RVP_ASK_MS = 3 * 60_000, RVP_WAIT_MS = 2000, RVP_SILENT_MS = 2 * 60_000;
// RVP.wrote: a write went out and no newer answer is in yet, so what the screen shows may be the value before it.
const RVP = { asked: {}, fail: {}, out: {}, wait: {}, wrote: {} };
// One pending re-read per project, so repeated reads while waiting do not stack timers.
function rvpLater(t) {
  clearTimeout(RVP.wait[t]);
  RVP.wait[t] = setTimeout(() => { delete RVP.wait[t]; if (PM.key === t && pmShown()) pmLoad(); }, RVP_WAIT_MS);
}
function rvpAsk(t, body) {
  RVP.asked[t] = Date.now(); RVP.out[t] = true;
  return api(`${relayApi(t)}/project`, "POST", body).then(() => { RVP.fail[t] = ""; RVP.out[t] = false; if (body.op === "set") RVP.wrote[t] = true; }, e => { RVP.fail[t] = e.message; RVP.out[t] = false; throw e; });
}
async function rvpDetail(t) {
  const pc = relayPc(t);
  if (!(RV.by[pc] || {}).loaded) await rvLoad(pc, true);
  const r = await api(`${relayApi(t)}/project`);
  if (r.supported && pmShown() && Date.now() - (RVP.asked[t] || 0) > RVP_ASK_MS) rvpAsk(t, { op: "get" }).then(() => rvpLater(t), () => { if (PM.key === t) pmPaint(); });
  const waiting = !!r.waiting || (!r.detail && !!RVP.out[t]);   // nothing to show yet: the first request counts from when it leaves
  if (!waiting) RVP.wrote[t] = false;
  if (r.waiting && Date.now() - r.asked_at < RVP_SILENT_MS) rvpLater(t);
  return rvpView(t, r, waiting);
}
// The project screen's detail (hub/custom.ts projectDetailView's shape) from that computer's answer; nothing of this computer's own goes in.
// Silent matters when no answer ever came or a write is out: with an answer kept, an unanswered read (the sender skips a repeat within a minute) is just older.
// A refused write's reason is shown until a request goes out after it.
function rvpView(t, r, waiting) {
  const d = r.detail, pc = relayPc(t), snap = (RV.by[pc] || {}).snap, tag = t.slice(pc.length + 1);
  const sp = snap && snap.projects.find(p => p.tag === tag || p.chat === tag), chat = !sp ? t : sp.chat ? relayProjT(pc, sp) : pc;
  const relay = { pc, chat, supported: !!r.supported, manage: !!(snap && snap.manage), channel: !!(d && d.channel), at: d ? d.at : 0, waiting, wrote: waiting && !!RVP.wrote[t], silent: !!r.waiting && Date.now() - r.asked_at >= RVP_SILENT_MS, error: (!waiting && d && d.error) || RVP.fail[t] || "" };
  const base = { relay, monitors: [], routines: [], schedules: [], work: [], tasks: [], lanes: [], results: [], linked: { threads: [] } };
  if (!d) return base;
  return { ...base, record: { title: d.name, ...(d.purpose ? { purpose: d.purpose } : {}), ...(d.pinned ? { pinned: true } : {}) }, state: d.state, info: { summary: d.summary, next: d.next, blocked: d.blocked },
    lanes: d.sessions.map(s => ({ name: s.name, ...(s.chat ? { chat: s.chat } : {}), title: s.title || s.name, status: s.status, live: s.live, waiting: !!s.waiting, ask: s.ask || "", line: s.line || "", tone: s.tone, finishedAt: s.at })),
    results: d.reports.map(x => ({ kind: "report", at: x.at, lane: x.lane, tone: x.tone, title: x.title })),
    linked: { threads: d.threads } };
}
// What the screen says under its head for that computer: an older dotz that does not answer, a request still out, a write it refused.
function rvpNotes(D) {
  const r = D.relay, pc = targetName(r.pc), again = () => rvpAsk(PM.key, { op: "get" }).then(pmLoad, pmLoad);
  if (!r.supported) return [emptyNode(TX("relay.project_old"), null, { compact: true })];
  const err = r.error ? el("div", { class: "note err", text: TX("project.save_failed", { error: r.error }) }) : null;
  if (r.silent && (r.wrote || !D.record)) return [err, emptyNode(TX(r.wrote ? "relay.write_silent" : "relay.project_silent", { pc }), again, { compact: true })].filter(Boolean);
  if (r.wrote) return [err, el("div", { class: "note", role: "status", text: TX("relay.write_sent", { pc }) })].filter(Boolean);
  return [err, !D.record && r.waiting ? emptyNode(TX("relay.project_asking"), null, { compact: true }) : null].filter(Boolean);
}
function rvpDeletePlan(p) {
  const D = PM.D || {};
  return { relay: true, pc: targetName(relayPc(p.key)), name: p.name, running: (D.lanes || []).filter(l => l.live).map(l => l.title || l.name) };
}
// Its threads, each opening that project's chat (their answers come back there, hub/relay-snapshot.ts replyTag).
function rvpThreads(D) {
  const list = (D.linked && D.linked.threads) || [];
  return list.map(x => el("button", { class: "li tap", type: "button", onclick: () => relayOpenChat(D.relay.chat) }, el("span", { class: "tx" }, el("div", { class: "hd", text: x.name }))));
}

function rvWhen(c) {
  const at = (c.snap && c.snap.at) || c.rcv;
  return at ? prjAgo(at) : "";
}
// The sender's times are ISO strings: a past one reads as "N분 전", a coming one as its clock time; anything else is shown as sent.
function rvTime(v) {
  const ms = Date.parse(v);
  if (!v || Number.isNaN(ms)) return v || "";
  return ms > Date.now() ? new Date(ms).toLocaleTimeString(document.documentElement.lang || undefined, { hour: "2-digit", minute: "2-digit" }) : prjAgo(ms);
}
const rvDotTone = tone => (/^(ask|warn|need)/.test(tone) ? "warn" : /^(err|fail)/.test(tone) ? "err" : /^(ok|done)/.test(tone) ? "ok" : "");

function rvBody(name, t, c) {
  const who = targetName(t);
  const why = rvNothing(t);
  if (why) return [why, ...(c.loaded && !c.err ? [rvFoot(t, null)] : [])];
  const s = c.snap;
  const head = el("div", { class: "rv-head" }, name === "home" ? null : el("span", { class: "rv-n", text: who }), el("span", { class: "sup", text: TX("relay.updated", { when: rvWhen(c) }) }));
  const body = name === "monitoring" ? rvMonitors(s) : rvHome(s);
  return [head, ...body, rvFoot(t, s)];
}

function rvFoot(t, s) {
  return el("div", { class: "rv-foot" },
    s && s.cut ? el("div", { class: "sup", text: TX("relay.cut") }) : null,
    el("div", { class: "sup", text: TX("relay.readonly") }),
    el("button", { class: "btn tonal sm", type: "button", "data-k": "relay-chat", onclick: () => relayOpenChat(t), text: TX("relay.open_chat") }));
}

function rvSession(x) {
  const tone = x.waiting ? "warn" : x.live ? "pri" : "", sub = [x.title ? x.name : "", rvTime(x.at)].filter(Boolean).join(" · ");
  return el("div", { class: "hr rv-row" },
    el("span", { class: `dot ${tone}` }),
    el("span", { class: "hb" }, el("span", { class: "hn1" }, el("span", { class: "nm", text: x.title || x.name })), sub ? el("span", { class: "ha", text: sub }) : null),
    x.status ? el("span", { class: `hs ${tone}`, text: x.status }) : null);
}
function rvHome(s) {
  const nodes = [el("div", { class: "sec", text: TX("relay.sessions") }), s.sessions.length ? el("div", { class: "list" }, ...s.sessions.map(rvSession)) : emptyNode(TX("relay.no_sessions"), null, { compact: true })];
  const todo = s.todos || { open: 0, items: [] }, more = todo.open - todo.items.length;
  nodes.push(el("div", { class: "sec", text: todo.open ? TX("relay.todos", { n: todo.open }) : TX("relay.todos_title") }));
  nodes.push(todo.items.length || more > 0
    ? el("div", { class: "list" }, ...todo.items.map(x => el("div", { class: "li" }, el("span", { class: "tx" }, el("div", { class: "hd", text: x })))), more > 0 ? el("div", { class: "li" }, el("span", { class: "tx" }, el("div", { class: "sup", text: TX("relay.todo_more", { n: more }) }))) : null)
    : emptyNode(TX("relay.no_todos"), null, { compact: true }));
  if (s.notices.length) {
    nodes.push(el("div", { class: "sec", text: TX("relay.notices") }));
    nodes.push(el("div", { class: "list" }, ...s.notices.map(n => el("div", { class: "li" },
      el("span", { class: `dot ${rvDotTone(n.tone)}` }),
      el("span", { class: "tx" }, el("div", { class: "hd", text: n.title }), n.at ? el("div", { class: "sup", text: rvTime(n.at) }) : null)))));
  }
  return nodes;
}
// Its projects as the rows of 프로젝트 (18-lanes.js pjAll): the state word it sent as this computer's own rows say it, what waits first, then what runs.
const RV_WORD = { ask: ["need", "att", TX("project.word.asks")], run: ["run", ...SESSION_WORD.run.toReversed()], idle: ["idle", "", TX("home.word.resting")], none: ["idle", "", TX("project.word.no_sessions")], paused: ["paused", "", TX("project.paused")] };
function rvProjRows(t) {
  const s = rvFresh(t).snap;
  return (s ? s.projects : []).map(p => {
    const tag = p.tag || p.chat, [k, tone, word] = RV_WORD[p.state] || (p.live > 0 ? RV_WORD.run : ["idle", "", ""]);
    return { p: { key: tag ? `${t}@${tag}` : `${t}#${p.key}`, name: p.name, note: p.note || "", from: p.from, pinned: p.from === "pin", lanes: [], relay: true, open: () => relayProjectScreen(t, p) }, st: { k, tone, word } };
  }).sort((a, b) => prjRank(a.st) - prjRank(b.st));
}
/** How many of its projects it named only by number: more than even the longer list holds, or not in yet. */
const rvLeftOut = t => (rvFresh(t).snap || {}).more || 0;
// Why nothing of that computer can be drawn yet, or null.
function rvNothing(t) {
  const c = rvFresh(t), name = targetName(t);
  return c.snap ? null : !c.loaded ? emptyNode(TX("relay.loading")) : c.err ? emptyNode(TX("relay.failed"), () => rvLoad(t))
    : emptyNode(TX("relay.none_title", { name }), null, { more: [el("div", { class: "sup", text: TX("relay.none_hint") })] });
}
function rvMonitor(m) {
  const key = m.conn === "disconnected" ? "disconnected" : m.paused ? "off" : m.result || "", tag = MON_PTAG[key], times = [m.last ? TX("relay.mon_last", { when: rvTime(m.last) }) : "", m.next ? TX("relay.mon_next", { when: rvTime(m.next) }) : ""].filter(Boolean).join(" · ");
  return el("div", { class: "hr rv-row" },
    el("span", { class: `dot ${tag ? tag[1] : ""}` }),
    el("span", { class: "hb" }, el("span", { class: "hn1" }, el("span", { class: "nm", text: m.name })), m.summary ? el("span", { class: "ha", text: m.summary }) : null, times ? el("span", { class: "ha", text: times }) : null),
    tag ? el("span", { class: `hs ${tag[1]}`, text: tag[0] }) : null);
}
function rvMonitors(s) {
  return s.monitors.length ? [el("div", { class: "list" }, ...s.monitors.map(rvMonitor))] : [emptyNode(TX("relay.no_monitors"))];
}
