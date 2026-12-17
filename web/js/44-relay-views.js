/* ---------- a relayed computer's other screens: its last snapshot, read-only (hub/relay-snapshot.ts, docs/messengers/jandi.ko.md 8) ---------- */
// A computer reached only through a messenger has no gateway to ask, so while it is the chosen one (RELAY.cur, 42-relay-chat.js relayPaint) 홈, 프로젝트 and
// 모니터링 draw what it last posted about itself instead of this computer's data: GET /api/relay/<adapter>/<key>/status -> {snapshot, received_at?}, kept per
// target in RV.by and read again every 30s while one of those screens is visible. 설정 (and its pages) give way to one note. 프로젝트 makes a project there
// (새 프로젝트, 31-new-project.js) and its project screen edits, hides and deletes it (19-project-main.js), each asked over the room (hub/relay-project.ts) when
// that computer's snapshot says it takes them (`manage`); the rest is read-only: its buttons open that computer's chat, or one of its projects' chats (relayOpenProject). Each render function of those screens asks rvPaint(name) first and stops when it returns true.
// The drawing goes into a `.rv` child of the screen's section and `.rv-on` hides the section's own children (css/11-relay-views.css), so leaving the
// mode is removing the child: the screen's own markup was never touched.
// Function declarations, not arrows: 33-peers.js, 42-relay-chat.js and the render functions call these before a const of this file exists.
const RV_POLL_MS = 30_000, RV_FRESH_MS = 10_000;
const RV = { by: {} };

async function rvLoad(t, quiet) {
  const c = RV.by[t] || (RV.by[t] = { snap: null, rcv: 0, at: 0, loaded: false, err: "", flight: null });
  if (c.flight) return c.flight;
  c.flight = (async () => {
    try {
      const r = await api(`${relayApi(t)}/status`);
      c.snap = r && r.snapshot ? r.snapshot : null; c.rcv = (r && r.received_at) || 0; c.err = "";
      for (const p of c.snap ? [...c.snap.projects, ...c.snap.sessions.map(rvSessChat)] : []) if (p.chat) relayProjT(t, p);   // its projects' and sessions' chats are named before one of them is drawn
    } catch (e) { c.err = e.message; }
    c.loaded = true; c.at = Date.now();
  })().finally(() => { c.flight = null; });
  await c.flight;
  if (relayCur() === t) rvRefresh();
}
function rvRefresh() {
  const draw = rvDraw()[current];
  if (draw) draw();
}
const rvTick = () => { const t = relayCur(); if (t && !document.hidden && RELAY_VIEWS.has(current)) rvLoad(t, true); };
setInterval(rvTick, RV_POLL_MS);
document.addEventListener("visibilitychange", rvTick);

// The screen `name` (when it is the one shown): drawn from the snapshot, true; or this computer's own, false (a leftover drawing is taken away first).
function rvPaint(name) {
  const sec = $(`#v-${name}`);
  if (!sec || current !== name) return false;
  const t = relayCur();
  if (!t) {
    if (sec.classList.contains("rv-on")) { sec.classList.remove("rv-on"); const old = sec.querySelector(":scope > .rv"); if (old) old.remove(); }
    return false;
  }
  const c = RV.by[t] || (RV.by[t] = { snap: null, rcv: 0, at: 0, loaded: false, err: "", flight: null });
  if (name !== "settings" && !c.flight && Date.now() - c.at > RV_FRESH_MS) rvLoad(t, true);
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
  const c = RV.by[t] || (RV.by[t] = { snap: null, rcv: 0, at: 0, loaded: false, err: "", flight: null });
  if (!c.flight && Date.now() - c.at > RV_FRESH_MS) rvLoad(t, true);
  const who = targetName(t), show = view => () => relayShow(t, who, view);
  const rows = [{ t, name: who, hint: RELAY.note[t] || "", open: () => relayOpenChat(t) }];
  const s = c.snap;
  if (!s) return [...rows, { split: true }, { empty: !c.loaded ? TX("relay.loading") : c.err ? TX("relay.failed") : TX("relay.conv_none", { name: who }) }];
  const av = ic => el("span", { class: "cv-av", "aria-hidden": "true" }, icon(ic));
  const live = s.sessions.filter(x => x.live);
  if (live.length) rows.push({ header: TX("home.sys.running"), sec: true }, ...live.map(x => ({ k: `rv:s:${x.name}`, ...(x.chat ? { t: relayProjT(t, rvSessChat(x)) } : {}), name: x.title || x.name, hint: x.waiting ? "" : x.status, last: x.at ? { ts: x.at } : null, av: av("lanes"), chips: x.waiting ? [[x.status, "warn"]] : undefined, open: x.chat ? () => relayOpenProject(t, rvSessChat(x)) : show("home") })));
  if (s.projects.length) rows.push({ header: TX("common.projects"), sec: true }, ...s.projects.map(p => ({ k: `rv:p:${p.key}`, ...(p.chat ? { t: relayProjT(t, p) } : {}), name: p.name, hint: p.note || "", av: av("projects"), chips: p.live > 0 ? [[TX("relay.live", { n: p.live }), "pri"]] : undefined, open: () => relayOpenProject(t, p) })));
  if (!live.length && !s.projects.length) rows.push({ split: true }, { empty: TX("relay.no_sessions") });
  return rows;
}

function relayOpenChat(t) { go("chat", t); relayLoad(t, true); }
// A project of a computer whose dotz does not read a line addressed to it yet (no chat tag in its snapshot) is asked about in that computer's chat.
function relayOpenProject(t, p) {
  if (!p.chat) { relayOpenChat(t); return; }
  relayOpenChat(relayProjT(t, p));
}
// A tap on one of its projects in a list opens the same project screen as this computer's (19-project-main.js, PM.key = that project's chat target).
function relayProjectScreen(t, p) {
  if (!p.chat) { relayOpenChat(t); return; }
  go("project", relayProjT(t, p));
}

/* ---------- one of its projects on the project screen (hub/relay-project.ts) ---------- */
// GET .../project -> { detail, received_at?, asked_at?, supported } is drawn as the detail the screen reads for this computer's projects (rvpView). While the
// screen is shown (pmLoad, every 20 s) that computer is asked again at most every RVP_ASK_MS; after a request the answer is read every 5 s until it is in.
const RVP_ASK_MS = 3 * 60_000, RVP_WAIT_MS = 5000, RVP_SILENT_MS = 2 * 60_000;
const RVP = { asked: {}, fail: {}, out: {}, wait: {} };
// One pending re-read per project, so repeated reads while waiting do not stack timers.
function rvpLater(t) {
  clearTimeout(RVP.wait[t]);
  RVP.wait[t] = setTimeout(() => { delete RVP.wait[t]; if (PM.key === t && pmShown()) pmLoad(); }, RVP_WAIT_MS);
}
function rvpAsk(t, body) {
  RVP.asked[t] = Date.now(); RVP.out[t] = true;
  return api(`${relayApi(t)}/project`, "POST", body).then(() => { RVP.fail[t] = ""; RVP.out[t] = false; }, e => { RVP.fail[t] = e.message; RVP.out[t] = false; throw e; });
}
async function rvpDetail(t) {
  const pc = relayPc(t);
  if (!(RV.by[pc] || {}).loaded) await rvLoad(pc, true);   // its snapshot says whether it takes a new, hidden or deleted project (rvpView)
  const r = await api(`${relayApi(t)}/project`);
  if (r.supported && pmShown() && Date.now() - (RVP.asked[t] || 0) > RVP_ASK_MS) rvpAsk(t, { op: "get" }).then(() => rvpLater(t), () => { if (PM.key === t) pmPaint(); });
  const waiting = !!r.asked_at && !(r.received_at >= r.asked_at - 2000);
  if (waiting && Date.now() - r.asked_at < RVP_SILENT_MS) rvpLater(t);
  return rvpView(t, r, waiting);
}
// The project screen's detail (hub/custom.ts projectDetailView's shape) from that computer's answer; nothing of this computer's own goes in.
// Silent only when no answer ever came: with one kept, an unanswered request (the sender skips a repeat within a minute, or the clocks differ) is just older.
// A refused write's reason is shown until a request goes out after it.
function rvpView(t, r, waiting) {
  const d = r.detail, snap = (RV.by[relayPc(t)] || {}).snap;
  const relay = { pc: relayPc(t), supported: !!r.supported, manage: !!(snap && snap.manage), channel: !!(d && d.channel), at: d ? d.at : 0, waiting, silent: !d && waiting && Date.now() - r.asked_at >= RVP_SILENT_MS, error: (!waiting && d && d.error) || RVP.fail[t] || "" };
  const base = { relay, monitors: [], routines: [], schedules: [], work: [], tasks: [], lanes: [], results: [], linked: { threads: [] } };
  if (!d) return base;
  return { ...base, record: { title: d.name, ...(d.purpose ? { purpose: d.purpose } : {}), ...(d.pinned ? { pinned: true } : {}) }, state: d.state, info: { summary: d.summary, next: d.next, blocked: d.blocked },
    lanes: d.sessions.map(s => ({ name: s.name, title: s.title || s.name, status: s.status, live: s.live, waiting: !!s.waiting, ask: s.ask || "", line: s.line || "", tone: s.tone, finishedAt: s.at })),
    results: d.reports.map(x => ({ kind: "report", at: x.at, lane: x.lane, tone: x.tone, title: x.title })),
    linked: { threads: d.threads } };
}
// What the screen says under its head for that computer: an older dotz that does not answer, a request still out, a write it refused.
function rvpNotes(D) {
  const r = D.relay;
  if (!r.supported || r.silent) return [emptyNode(TX("relay.project_old"), null, { compact: true })];
  return [r.error ? el("div", { class: "note err", text: TX("project.save_failed", { error: r.error }) }) : null, !D.record && r.waiting ? emptyNode(TX("relay.project_asking"), null, { compact: true }) : null].filter(Boolean);
}
// 프로젝트 삭제 of one of its projects (19-project-main.js pmDeleteAsk): what this screen knows of it, its live sessions blocking as on this computer;
// that computer checks again when it deletes (hub/projectdelete.ts).
function rvpDeletePlan(p) {
  const D = PM.D || {};
  return { relay: true, pc: targetName(relayPc(p.key)), name: p.name, running: (D.lanes || []).filter(l => l.live).map(l => l.title || l.name) };
}
// Its threads, each opening that project's chat (their answers come back there, hub/relay-snapshot.ts replyTag).
function rvpThreads(D) {
  const list = (D.linked && D.linked.threads) || [];
  return list.map(x => el("button", { class: "li tap", type: "button", onclick: () => relayOpenChat(PM.key) }, el("span", { class: "tx" }, el("div", { class: "hd", text: x.name }))));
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
  if (name === "settings") return [emptyNode(TX("relay.settings_off"), null, { more: [el("div", { class: "rv-acts" },
    el("button", { class: "btn tonal sm", type: "button", "data-k": "relay-chat", onclick: () => relayOpenChat(t), text: TX("relay.open_chat") }),
    el("button", { class: "btn text sm", type: "button", "data-k": "relay-leave", onclick: () => relayLeave(), text: TX("relay.back_here") }))] })];
  if (!c.loaded) return [emptyNode(TX("relay.loading"))];
  if (c.err && !c.snap) return [emptyNode(TX("relay.failed"), () => rvLoad(t))];
  if (!c.snap) return [emptyNode(TX("relay.none_title", { name: who }), null, { more: [el("div", { class: "sup", text: TX("relay.none_hint") })] }), rvFoot(t, null)];
  const s = c.snap;
  const head = el("div", { class: "rv-head" }, name === "home" ? null : el("span", { class: "rv-n", text: who }), el("span", { class: "sup", text: TX("relay.updated", { when: rvWhen(c) }) }));
  const body = name === "projects" ? rvProjects(t, s) : name === "monitoring" ? rvMonitors(s) : rvHome(s);
  return [head, ...body, rvFoot(t, s, name === "projects" && !!s.manage)];
}

function rvFoot(t, s, editable) {
  return el("div", { class: "rv-foot" },
    s && s.cut ? el("div", { class: "sup", text: TX("relay.cut") }) : null,
    editable ? null : el("div", { class: "sup", text: TX("relay.readonly") }),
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
function rvProjects(t, s) {
  const add = s.manage ? el("div", { class: "sec sec-act" }, el("span", { text: TX("common.projects") }), el("button", { class: "btn text sm", type: "button", "data-k": "new-project", onclick: () => loadChunk("new-project").then(() => npOpen(t)) }, icon("add"), TX("conv.pj.new"))) : null;
  if (!s.projects.length) return [add, emptyNode(TX("relay.no_projects"))].filter(Boolean);
  return [add, el("div", { class: "pl-list" }, ...s.projects.map(p => el("button", { class: "pl-row", type: "button", "data-key": p.key, "aria-label": [p.name, TX("project.open")].join(" · "), onclick: () => relayProjectScreen(t, p) },
    el("span", { class: "ico" }, icon("projects")),
    el("span", { class: "pl-b" }, el("span", { class: "pl-1" }, el("span", { class: "pl-n", text: p.name })), p.note ? el("span", { class: "pl-s" }, el("span", { class: "pl-sw", text: p.note })) : null),
    el("span", { class: "li-end" }, prjStateTag(p.state) || (p.live > 0 ? el("span", { class: "tag pri", text: TX("relay.live", { n: p.live }) }) : null), icon("chev", "chev")))))].filter(Boolean);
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
