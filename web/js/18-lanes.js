/* ---------- 세션: a session's last report and chat link, and the 프로젝트 list below (sessions live in their project's 세션 section; 진행 중 on 홈 and 채팅 is a shortcut to what runs now) ---------- */
const LP = {};                  // lane name -> { acts: oldest-first {ts, text} lines in Korean, rev, loaded, loading, failedAt }
const LANE_ACTS = 12;           // lines kept per session
const laneKey = a => `${a.ts}|${a.type}|${a.call_id ?? ""}|${(a.text ?? "").length}|${(a.text ?? "").slice(0, 40)}`;
function laneToolLabel(a) {
  const pre = `${a.tool}: `;
  const fromText = a.tool && typeof a.text === "string" && a.text.startsWith(pre) ? a.text.slice(pre.length) : "";
  const s = a.intent || fromText;
  if (s) return oneLine(s);
  try {
    const o = JSON.parse(a.args);
    if (o && typeof o === "object") for (const k of ["i", "intent", "command", "cmd", "path", "pattern", "query", "url"]) if (typeof o[k] === "string" && o[k]) return oneLine(o[k]);
  } catch { /* args may be cut off */ }
  return "";
}
// A session's last report or answer (not a progress note), from the conversation events this page has seen.
const isLaneReport = e => e.kind === "lane_report" || (e.kind === "out" && !e.update_key && typeof e.source === "string" && e.source.startsWith("lane:"));
// A finished session's result: its report nearest to `at` (a report row's time is the lane's, a moment before the event), else its last one; with none, the end of its conversation and the jump's toast.
async function laneResultGo(name, at) {
  pmSheetsClose();
  const t = `lane:${name}`, want = Date.parse(at || "");
  if (!(ts(t).hLoaded && ts(t).aLoaded)) await loadTarget(t).catch(() => {});
  if (want) await ntReach(t, at);
  const gap = e => Math.abs(Date.parse(e.ts) - want), reps = ts(t).msgs.filter(isLaneReport);
  const rep = want ? reps.reduce((best, e) => (!best || gap(e) < gap(best) ? e : best), null) : reps.at(-1);
  ntJump({ src: t, at: rep ? rep.ts : at || new Date().toISOString() });
}
// The main assistant's background work (S.work): running first, then what ended in the last hour.
// Tap on finished work: the message holding its result (hub/bgwork.ts result_at), flashed; with none, the conversation at the time it ended and the jump's short toast.
// Tap on work still going: the conversation that asked for it (its waiting message, flashed). Message unknown or not drawn: the work's own detail, never another message.
async function workGo(row) {
  pmSheetsClose();
  const w = ((S && S.work) || []).find(x => x.id === row.id) || row, t = w.target && validTarget(w.target) ? w.target : MAIN;   // the row may be older than the answer
  if (w.result_at) return ntJump({ src: w.result_conv || t, at: w.result_at });
  if ((w.status === "done" || w.status === "failed") && !workRecovering(w) && w.ended_at) return ntJump({ src: t, at: new Date(w.ended_at).toISOString() });
  // Work for a monitor's / app's settings chat or a project is that conversation's: with the message unknown the row still opens it, never the worker sheet.
  const fallback = () => t === MAIN ? openSub("orchestrator", w.id, null, w.description) : ntGo(t);
  if (!w.reply_to) return fallback();
  if (!(ts(t).hLoaded && ts(t).aLoaded)) await loadTarget(t).catch(() => {});
  const asked = ts(t).msgs.find(e => e.mid === w.reply_to);
  if (!asked) return fallback();
  ntJump({ src: t, at: asked.ts });
}
// One short Korean sentence out of a free-form message: code, links, hashes and markup dropped; English-only lines are not shown.
function plainKo(text) {
  const s = String(text ?? "").replace(/```[\s\S]*?```/g, " ").replace(/!?\[([^\]]*)\]\((?:[^\r\n()<>]|\([^\r\n()<>]*\))*\)/g, "$1").replace(/`[^`]*`/g, " ").replace(/(?:https?|file):\/\/\S+/gi, " ").replace(/\b[0-9a-f]{7,40}\b/gi, " ").replace(/[*_#>\[\]|]/g, " ");
  const line = s.split("\n").map(oneLine).find(x => txInLang(x));
  if (!line) return "";
  const cut = line.match(/^.*?(?:[요다죠음함]\.|[.!?])(?=\s|$)/);
  const t = (cut ? cut[0] : line).replace(/[.!]$/, "");
  return t.length > 50 ? `${t.slice(0, 48)}…` : t;
}
const LANE_TOOL_KO = { [TX("chat.kind.command")]: TX("project.act.ran"), [TX("chat.kind.edit")]: TX("project.act.edited"), [TX("chat.kind.read")]: TX("project.act.read"), [TX("chat.kind.search")]: TX("project.act.searched") };
function laneActKo(a) {
  switch (a.type) {
    case "tool_call": return LANE_TOOL_KO[kindOf(a.tool)] || "";
    case "text": return plainKo(parseTone(String(a.text ?? "")).text);
    case "status": return plainKo(statusLineKo(a.text));
    case "error": return TX("project.act.error");
    case "turn_end": return TX("project.act.done");
    default: return "";
  }
}
function laneRefresh(p) { p.rev++; }
function laneIngest(p, a) {
  const k = laneKey(a);
  if (p.seen.has(k)) return;
  p.seen.add(k);
  if (p.seen.size > 200) p.seen = new Set([...p.seen].slice(-100));
  const text = laneActKo(a);
  if (text) { p.acts.push({ ts: Date.parse(a.ts) || Date.now(), text }); if (p.acts.length > LANE_ACTS) p.acts.shift(); }
  laneRefresh(p);
}
// SSE "activity": keep every loaded session live, even while another view is open.
function laneActivity(a) {
  const name = typeof a.source === "string" && a.source.startsWith("lane:") ? a.source.slice(5) : null;
  if (name) { const s = actLine(a); if (s && LAST[name] !== s) { laneLastPut(name, s); homeSoon(); } }
  const p = name && LP[name];
  if (!p) return;
  if (p.loading) p.queue.push(a);
  else if (p.loaded) laneIngest(p, a);
}
function laneTailsStale() {
  for (const p of Object.values(LP)) p.loaded = false;
}
/* ---------- 프로젝트 (docs/layers.md §5): the list (GET /api/custom) and the main view (GET /api/custom/project?key=) ---------- */
let PRJ = null, PRJ_FAIL = false, prjRev = 0, PRJ_AT = 0;
const prjTitle = p => (p.record && p.record.title) || p.title || p.name;
const prjPurpose = p => (p.record && p.record.purpose) || p.purpose || p.note || "";
// A purpose as the owner reads it: its first one or two plain sentences. A sentence that names a path, link, port, file or repo stays in the raw
// text, which the editor still shows.
const PRJ_TECH = /https?:\/\/|(?:^|[\s(])~?\/[\w.-]+|\b[a-z][\w.-]*\/[a-z][\w.-]*|\b[\w-]+\.(?:md|ts|js|json|toml|ya?ml|sh|py|html|css)\b|\b\d{4,5}\b|\b(?:github|gitlab|tailnet|localhost)\b|`/i;
function prjBlurb(text) {
  const out = [];
  for (const s of String(text || "").replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/)) {
    if (!txInLang(s) || PRJ_TECH.test(s)) continue;
    out.push(s.replace(/[.]$/, ""));
    if (out.length === 2) break;
  }
  const t = out.join(". ");
  return t.length > 90 ? `${out[0].length <= 90 ? out[0] : out[0].slice(0, 88)}…` : t;
}
const prjChat = p => p.key.startsWith("ch:") ? p.key : p.channel ? `ch:${p.channel.id}` : "";
const prjPaused = p => !!(p.paused || (p.record && p.record.paused));
// A screen that opens joins a read already out; again (asked after a write) reads after it, since that read may predate the write.
function prjLoad(again) {
  return (!again && latestOut("prj")) || latest("prj", () => api("/api/custom").then(d => { PRJ = d; PRJ_FAIL = false; PRJ_AT = Date.now(); }, () => { if (!PRJ) PRJ_FAIL = true; }).then(() => {
    prjRev++;
    prjPcLoad();
    if (pmShown()) { if (current === "project" && ppWide()) renderProjects(); pmPaint(); }
    else if (current === "projects") renderProjects();
    else if (current === "home") homeSoon();   // a 진행 중 row names the session's project
  }));
}
// The computer groups (GET /api/custom/computers, hub/custom.ts computerGroups): this computer first, then the others, each with its own
// projects. Read behind the project list, at most once a minute (another computer's answer can take seconds). One group: no headers.
let PRJ_PC = null, prjPcAt = 0, prjPcFlight = null;
function prjPcLoad() {
  if (prjPcFlight || Date.now() - prjPcAt < 55000) return;
  prjPcFlight = api("/api/custom/computers").then(d => { PRJ_PC = Array.isArray(d) ? d : null; prjPcAt = Date.now(); }, () => {}).then(() => {
    prjPcFlight = null;
    if (current === "projects" || (current === "project" && ppWide())) renderProjects();
  });
}
// The work channel a session was started in (ch:<id>): the hub's lane list carries it as `home` (hub/laneviews.ts withHomes); the gateway's channel map is the fallback.
const laneHome = l => l.home || (S && S.channels && S.channels.homes && S.channels.homes[l.name] ? `ch:${S.channels.homes[l.name]}` : "");
// The project row holding a session. The hub decides (hub/custom.ts projectsView, docs/layers.md §1: the home channel, the folder only without one); every surface reads it here.
const laneProjectRow = l => ((PRJ && PRJ.projects) || []).find(p => (p.lanes || []).some(x => x.name === l.name));
// The chat of a session's project, "" when it has none.
const laneChat = l => { const p = laneProjectRow(l); return (p && prjChat(p)) || laneHome(l); };
// The project a session belongs to, by name. A session the list does not hold yet (just started, or the list is still loading) goes by its home.
function laneProject(l) {
  const row = laneProjectRow(l);
  if (row) return prjTitle(row);
  const home = laneHome(l);
  if (!home) return "";
  const p = ((PRJ && PRJ.projects) || []).find(x => x.key === home || x.recordKey === home || (x.channel && `ch:${x.channel.id}` === home));
  if (p) return prjTitle(p);
  const work = (S && S.channels && S.channels.work) || {};
  return l.project || work[home.slice(3)] || "";
}
// The one session row (home, project screen): title, parent project, mode (코딩/비서), status word; one tap opens the session's chat.
function sessionStatus(l) {
  if (!laneAlive(l)) return [TX("project.word.ended"), ""];
  return runStatus(`lane:${l.name}`, l.status, l.pendingAsk);
}
// The owner's words for a session, on every list of sessions: sessionStatus still decides, this only says it. What stopped short of finishing keeps its own word.
const SESSION_WORD = { run: [TX("home.sys.running"), "pri"], wait: [TX("project.word.wait"), "warn"], done: [TX("home.sys.done"), ""] };
const SESSION_MODE = { coding: TX("project.mode.coding"), assistant: TX("project.mode.assistant") };
function sessionState(l) {
  const st = sessionStatus(l), t = `lane:${l.name}`;
  if (st[1] === "pri") return SESSION_WORD.run;
  if (st[0] === RUN_LABEL.waiting) return SESSION_WORD.wait;
  return laneAlive(l) && (laneQueued(t) || homeHeld(t)) ? st : SESSION_WORD.done;
}
// 진행 중, the one list 홈 and 채팅 read: S.lanes as this one status says, so a session leaves both by itself when it finishes. Oldest first: a new session
// joins at the end and no row jumps when a message lands. A stored state (13-snapshot.js) says nothing about now, so it lists nothing until the real one lands.
function sessionsNow() {
  const of = word => ((S && !S.seeded && S.lanes) || []).filter(l => sessionState(l) === word).sort((a, b) => String(a.startedAt || "").localeCompare(String(b.startedAt || "")));
  return { wait: of(SESSION_WORD.wait), run: of(SESSION_WORD.run) };
}
// A 진행 중 row's name: `기획팀 · 분기 안건 검토`, the title alone for a session with no project.
const sessionHead = l => { const p = laneProject(l), n = l.title || l.name; return p && p !== n ? `${p} · ${n}` : n; };
// o.project: the project name when the caller knows it better than the lane's own home; o.line: a short activity line after it;
// o.word / o.tone: a status the caller knows better ("답변 필요"); o.head: the project stands in the name (sessionHead), not under it.
function sessionRow(l, o = {}) {
  const proj = o.project !== undefined ? o.project : laneProject(l), [word, tone] = o.word ? [o.word, o.tone || ""] : sessionState(l), name = l.title || l.name, t = `lane:${l.name}`, mode = SESSION_MODE[l.mode];
  const subs = SUBS[t] || [], done = subs.filter(s => s.status !== "running").length;
  return el("button", { class: "hr srow", type: "button", "data-t": t, onclick: o.open || (() => openTarget(t, lastChatView())), "aria-label": [name, proj ? TX("project.row.in_project", { name: proj }) : TX("chat.tsw.no_project"), word, ...(mode ? [mode] : []), TX("project.open_chat")].join(" · ") },
    el("span", { class: `dot ${tone}` }),
    el("span", { class: "hb" }, el("span", { class: "hn1" }, el("span", { class: "nm", text: o.head ? sessionHead(l) : name })),
      el("span", { class: "ha" }, o.head ? null : el("span", { class: `sproj${proj ? "" : " none"}`, text: proj || TX("chat.tsw.no_project") }), o.line ? el("span", { class: "sline", text: o.line }) : null, o.extra || null)),
    subs.length > done ? el("span", { class: "hp", title: TX("home.subs.title"), text: TX("project.subs_count", { done, total: subs.length }) }) : null,
    mode ? el("span", { class: "hp", text: mode }) : null,
    el("span", { class: `hs ${tone}`, text: word }));
}

// The project a wide screen opens first: the first pinned one (the list shows 고정 on top), else the top of the list.
const prjFirst = () => { const r = projRows((PRJ && PRJ.projects) || []); return ((r.find(x => x.p.pinned) || r[0] || {}).p || {}).key || ""; };
/* ---------- 프로젝트 level 1: a compact list (name, one status line, last activity), filtered and paged ----------
   Rows sort by what needs the owner, then what runs, then the most recent. A row opens the project's overview (level 2); the overview's
   sections open one drill-in page each (level 3). */
const PJ_PAGE = 12, PJ_VIEWS = [["all", TX("project.view.all")], ["run", TX("home.sys.running")], ["need", TX("home.attn.check")]];
const PJ = { view: "all", q: "", more: PJ_PAGE };
// What the owner should do with a project now: a waiting session first, then work running, then a resting one.
function prjState(p) {
  const ls = p.lanes || [];
  if (prjPaused(p)) return { k: "paused", tone: "", word: TX("project.paused") };
  // The same verdict as the session's own row, so a session on handed-off work runs here too.
  const open = ls.filter(l => l.live).map(l => ({ l, st: sessionStatus({ ...l, pendingAsk: l.waiting }) })), at = t => open.find(x => x.st[1] === t), work = at("pri");
  const ask = ls.find(l => l.waiting);
  if (ask) return { k: "need", tone: "att", word: TX("project.word.asks"), lane: ask, run: !!work };   // run: it also counts under the 진행 중 filter
  if (work) return { k: "run", tone: "pri", word: SESSION_WORD.run[0], lane: work.l };
  const stuck = at("err") || at("warn");
  if (stuck) return { k: "need", tone: stuck.st[1], word: stuck.st[0], lane: stuck.l };
  const queued = open.find(x => x.st[0] === TX("home.todo.queued"));
  if (queued) return { k: "run", tone: "", word: queued.st[0], lane: queued.l };
  return { k: "idle", tone: "", word: ls.length ? TX("home.word.resting") : TX("project.word.no_sessions") };
}
// The newest thing that happened in the project: a session's report or start, or the record's last save.
function prjLastAt(p) {
  const at = x => Date.parse(x || "") || 0;
  return Math.max(0, ...(p.lanes || []).map(l => at(l.lastReportAt) || at(l.startedAt)), at(p.record && p.record.updated));
}
// A short, calm time: 방금 · 12분 전 · 3시간 전 · 어제 · 4일 전 · 9/30.
function prjAgo(at) {
  if (!at) return TX("project.ago.none");
  const m = Math.max(0, Math.floor((Date.now() - at) / 60000));
  if (m < 1) return TX("home.ago.now");
  if (m < 60) return TX("home.ago.m", { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return TX("home.ago.h", { n: h });
  const d = Math.floor(h / 24);
  return d === 1 ? TX("project.yesterday") : d < 7 ? TX("project.ago.d", { n: d }) : kstDay(at);
}
const prjRank = s => (s.k === "need" ? 0 : s.k === "run" ? 1 : 2);
// The projects as data rows, in reading order: need -> running -> recent.
function projRows(list) {
  return list.filter(p => !p.builtin).map(p => ({ p, st: prjState(p) }))
    .sort((a, b) => prjRank(a.st) - prjRank(b.st) || prjLastAt(b.p) - prjLastAt(a.p) || String(prjTitle(a.p)).localeCompare(String(prjTitle(b.p)), "ko", { numeric: true }));
}
const pjRuns = r => r.st.k === "run" || !!r.st.run;
function pjChipCounts(rows) {
  return { all: rows.length, need: rows.filter(r => r.st.k === "need").length, run: rows.filter(pjRuns).length };
}
// Pinned rows lead before the page is cut (PJ.more), so a pinned project with no recent activity never falls behind 더 보기.
// The rows of the chosen computer: this one's projects, or a relayed one's as it sent them (44-relay-views.js rvProjRows).
const pjAll = () => { const t = relayCur(); return t ? rvProjRows(t) : projRows((PRJ && PRJ.projects) || []); };
function pjFiltered() {
  const q = PJ.q.trim().toLowerCase(), all = pjAll(), rows = [...all.filter(r => r.p.pinned), ...all.filter(r => !r.p.pinned)];
  return rows.filter(r => (PJ.view === "all" || (PJ.view === "run" ? pjRuns(r) : r.st.k === PJ.view)) && (!q || `${prjTitle(r.p)} ${prjPurpose(r.p)}`.toLowerCase().includes(q)));
}
// Why a project is in the list (hub/custom.ts projectFrom), then its line: the quiet second line of every project row. An older computer sends no reason.
const PRJ_FROM = { pin: TX("project.from.pin"), ch: TX("project.from.ch"), dir: TX("project.from.dir"), unpin: TX("project.from.unpin") };
const prjSub = (from, line) => [PRJ_FROM[from], line].filter(Boolean).join(" · ");
// One row, the prototype's list row (s-work.js 프로젝트): a folder tile, the name with one quiet line under it, then the state tag at the right.
function prjRow(r) {
  const { p, st } = r;
  const chat = prjChat(p), unread = chat ? ts(chat).unread : 0, at = prjLastAt(p), sel = current === "project" && ppCur === p.key;
  const line = prjSub(p.from, prjBlurb(prjPurpose(p)) || (st.lane ? (st.lane.title || st.lane.name) : "")), full = [line, p.relay ? "" : prjAgo(at)].filter(Boolean).join(" · ");
  const tone = st.tone === "att" ? "warn" : st.tone;
  return el("button", { class: `pl-row${sel ? " on" : ""}${unread ? " unread" : ""}`, type: "button", "data-key": p.key, "aria-label": [prjTitle(p), full, TX("project.open")].join(" · "), onclick: p.open || (() => go("project", p.key)) },
    el("span", { class: "ico" }, icon("projects")),
    el("span", { class: "pl-b" },
      el("span", { class: "pl-1" }, el("span", { class: "pl-n", text: prjTitle(p) })),
      el("span", { class: "pl-s" }, el("span", { class: "pl-sw", text: line }))),
    el("span", { class: "li-end" }, unread ? el("span", { class: "pl-nb", "aria-label": TX("project.unread_n", { n: unread }), text: unread > 99 ? "99+" : String(unread) }) : null,
      st.word ? el("span", { class: `tag ${tone}`, text: st.word }) : icon("chev", "chev")));
}
// The prototype's section headers: 고정 first, then 프로젝트 (not 전체: that is the filter chip's word), the same rows sorted by what needs the owner (projRows).
const prjGroups = rows => [[TX("project.group.pinned"), rows.filter(r => r.p.pinned)], [TX("common.projects"), rows.filter(r => !r.p.pinned)]].filter(g => g[1].length);
// With two or more computers: one folding header per computer (이 컴퓨터 first), its rows pinned first. Another computer's project opens
// that computer's own web app at the project page; an offline computer keeps its header, marked 연결 안 됨, like the computer switcher.
const PJ_FOLD = new Set((() => { const l = lsJson("dotz-pj-fold", []); return Array.isArray(l) ? l : []; })());
function pjFoldFlip(name) {
  if (PJ_FOLD.has(name)) PJ_FOLD.delete(name); else PJ_FOLD.add(name);
  try { localStorage.setItem("dotz-pj-fold", JSON.stringify([...PJ_FOLD])); } catch { /* private mode: the fold lasts until reload */ }
}
function pcFold(name) {
  pjFoldFlip(name);
  pjPaintRows();
}
function pcHead(g, n) {
  const open = !PJ_FOLD.has(g.name), mark = g.self ? TX("project.pc.this") : g.online === false ? TX("project.pc.offline") : "";
  return el("button", { class: `sec pl-sec pl-pc${g.online === false ? " off" : ""}`, type: "button", "aria-expanded": String(open), "aria-label": [`${g.name}${mark ? ` · ${mark}` : ""}`, TX("project.count_n", { n }), open ? TX("project.fold") : TX("project.unfold")].join(" · "), onclick: () => pcFold(g.name) },
    el("span", { class: "pl-pcn", text: g.name }), mark ? el("span", { class: "tag", text: mark }) : null, n ? el("span", { class: "pl-pcc", text: String(n) }) : null, icon("chev", "chev"));
}
function pcOpen(g, x) {
  if (g.relay) { rvEnsure(() => relayShow(g.relay, g.name, "projects", x)); return; }   // reached only through a messenger: no address of its own, the tapped project's chat opens here (44-relay-views.js)
  if (!g.online || !g.url) { toast(TX("project.pc.cant", { name: g.name }), true); return; }
  toast(TX("project.pc.switch", { name: g.name }));
  prGo(`${g.url}/?did=${enc(DEVICE_ID)}#project/${enc(x.key)}`);
}
// The state word another computer sent for its project (hub/custom.ts projectState), as prjRow's tag; null for an older computer that sends none.
function prjStateTag(k) {
  const w = { ask: [TX("project.word.asks"), "warn"], run: SESSION_WORD.run, idle: [TX("home.word.resting"), ""], none: [TX("project.word.no_sessions"), ""], paused: [TX("project.paused"), ""] }[k];
  return w ? el("span", { class: `tag ${w[1]}`.trim(), text: w[0] }) : null;
}
function pcRow(g, x) {
  const line = prjSub(x.from, prjBlurb(x.note || "")), tag = prjStateTag(x.state), sel = current === "project" && !!g.relay && !!x.tag && ppCur === `${g.relay}@${x.tag}`;
  return el("button", { class: `pl-row${sel ? " on" : ""}`, type: "button", "data-key": x.key, "aria-label": [g.name, x.name, tag ? tag.textContent : "", TX("project.open")].filter(Boolean).join(" · "), onclick: () => pcOpen(g, x) },
    el("span", { class: "ico" }, icon("projects")),
    el("span", { class: "pl-b" }, el("span", { class: "pl-1" }, el("span", { class: "pl-n", text: x.name })), el("span", { class: "pl-s" }, el("span", { class: "pl-sw", text: line }))),
    el("span", { class: "li-end" }, tag || icon("chev", "chev")));
}
// How many of a messenger-only computer's projects did not fit in its last status (hub/relay-snapshot.ts more).
const prjMore = n => el("div", { class: "li" }, el("span", { class: "tx" }, el("div", { class: "sup", text: TX("relay.more_projects", { n }) })));
// The rows of one page split by computer: [group, its local rows, its other-computer rows]. A filtered view hides groups with nothing in them.
function pcSplit(pcs, page) {
  const q = PJ.q.trim().toLowerCase(), owner = {};
  for (const g of pcs) for (const k of g.keys || []) owner[k] = g.name;
  const me = pcs.find(g => g.self) || pcs[0], filtered = !!q || PJ.view !== "all";
  return pcs.map(g => {
    // A pin kept here for a project that computer lists itself is that project's own row: this one would open an empty screen of this computer.
    const twin = r => !g.self && !(r.p.lanes || []).length && (g.remote || []).some(x => x.key === r.p.key || x.name === prjTitle(r.p));
    const mine = page.filter(r => (owner[r.p.key] || me.name) === g.name && !twin(r));
    const remote = PJ.view === "all" ? (g.remote || []).filter(x => !q || `${x.name} ${x.note || ""}`.toLowerCase().includes(q)) : [];
    return [g, [...mine.filter(r => r.p.pinned), ...mine.filter(r => !r.p.pinned)], remote];
  }).filter(([, mine, remote]) => !filtered || mine.length || remote.length);
}
function pjSearch() {
  return el("label", { class: "pl-search" }, icon("search"),
    el("input", { id: "pl-q", type: "search", placeholder: TX("project.search"), "aria-label": TX("project.search"), autocomplete: "off", value: PJ.q, oninput: ev => { PJ.q = ev.target.value; pjPaintRows(); } }));
}
function pjChips(counts) {
  return segKeep(el("div", { class: "pl-chips", role: "tablist", "aria-label": TX("project.view.aria") }, ...PJ_VIEWS.map(([k, label]) =>
    el("button", { class: `cchip mr-f${PJ.view === k ? " on" : ""}`, type: "button", role: "tab", "aria-selected": String(PJ.view === k), "data-view": k, onclick: () => { PJ.view = k; PJ.more = PJ_PAGE; pjPaintChips(); pjPaintRows(); } },
      label, counts[k] ? el("span", { class: "mr-fn", text: String(counts[k]) }) : el("span", { class: "mr-fn", hidden: true })))));
}
function pjShell() {
  return el("div", { class: "pl", id: "pl-shell" }, el("div", { class: "pl-top" }, pjSearch(), el("div", { id: "pl-chips" })), el("div", { class: "pl-groups", id: "pl-list" }));
}
function pjPaintChips() {
  const box = $("#pl-chips");
  if (!box) return;
  const counts = pjChipCounts(pjAll()), had = $(".mr-f", box);
  if (!had) { clear(box).append(pjChips(counts)); return; }
  // The chips stay put (a refresh never steals focus); only their state and counts follow the data.
  for (const b of box.querySelectorAll(".mr-f")) {
    const k = b.dataset.view, n = $(".mr-fn", b), c = counts[k] || 0;
    b.classList.toggle("on", PJ.view === k); b.setAttribute("aria-selected", String(PJ.view === k));
    n.textContent = c ? String(c) : ""; n.hidden = !c;
  }
}
function pjPaintRows() {
  const box = $("#pl-list");
  if (!box) return;
  const rows = pjFiltered(), page = rows.slice(0, PJ.more), rest = rows.length - page.length;
  const searching = !!PJ.q.trim();
  const t = relayCur(), pcs = !t && PRJ_PC && PRJ_PC.length > 1 ? PRJ_PC : null, left = t && PJ.view === "all" && !searching ? rvLeftOut(t) : 0;
  const sig = JSON.stringify([t, left, rows.map(r => [r.p.key, r.st.k, r.st.word, r.st.lane && r.st.lane.name, prjLastAt(r.p), prjChat(r.p) ? ts(prjChat(r.p)).unread : 0, r.p.relay ? [r.p.name, r.p.note, r.p.from] : 0]), PJ.more, PJ.view, PJ.q, current === "project" ? ppCur : "", pcs, pcs ? [...PJ_FOLD] : 0]);
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  // Section headers and one card per group, as the prototype's 프로젝트 list; a group with no row after the filter is left out.
  const nodes = [];
  let card = null;
  if (pcs) {
    for (const [g, mine, remote] of pcSplit(pcs, page)) {
      nodes.push(pcHead(g, mine.length + remote.length));
      if (PJ_FOLD.has(g.name) || !(mine.length + remote.length)) continue;
      const box = el("div", { class: "pl-list" }, ...mine.map(prjRow), ...remote.map(x => pcRow(g, x)), ...(g.more ? [prjMore(g.more)] : []));
      nodes.push(box);
      if (mine.length) card = box;
    }
  } else {
    for (const [label, group] of prjGroups(page)) {
      nodes.push(el("div", { class: "sec pl-sec", text: label }));
      nodes.push(card = el("div", { class: "pl-list" }, ...group.map(prjRow)));
    }
  }
  if (left && card) card.append(prjMore(left));
  if (rest > 0 && card) card.append(moreRow(TX("project.more_n", { n: rest }), () => { PJ.more += PJ_PAGE; pjPaintRows(); }));
  if (!rows.length && !(pcs && nodes.length)) nodes.push(emptyNode(searching ? TX("project.empty.search") : PJ.view === "need" ? TX("project.empty.need") : PJ.view === "run" ? TX("project.empty.run") : PJ.view === "done" ? TX("project.empty.done") : TX("project.empty.none")));
  clear(box).append(...nodes);
}
function projectsEnter() { renderProjects(); prjLoad(); }
function projectsAim() {
  if (!ppWide() || relayCur()) return;
  const key = ppCur && (!PRJ || PRJ.projects.some(p => p.key === ppCur)) ? ppCur : prjFirst();
  if (!key) {
    if (!PRJ) prjLoad().then(() => { if (current === "projects" && ppWide() && prjFirst() && !pvChatOf(prjFirst())) { histAuto(); go("project", prjFirst()); } });
    return;
  }
  if (pvChatOf(key)) return;
  histAuto();
  projectAim(key);
  return ["project", key];
}
screenHooks("projects", { enter: projectsEnter, aim: projectsAim });
function renderProjects() {
  const box = $("#v-projects"), t = relayCur();
  if (t) {   // a messenger-only computer is chosen: this same screen from what it sent (44-relay-views.js)
    if (typeof rvProjRows !== "function") { rvEnsure(renderProjects); return; }
    const why = rvNothing(t);
    if (why) { delete box.dataset.sig; clear(box).append(why); return; }
  } else if (!PRJ) { delete box.dataset.sig; clear(box).append(emptyNode(PRJ_FAIL ? TX("project.load_failed") : TX("common.loading"), PRJ_FAIL ? () => prjLoad() : null)); return; }
  if (!pjAll().length && !(!t && PRJ_PC && PRJ_PC.length > 1)) {
    delete box.dataset.sig;
    const none = emptyNode(TX("project.empty.first"));
    none.append(el("div", { class: "pl-empty-a" }, el("button", { class: "btn tonal sm", type: "button", "data-k": "chat", onclick: () => (t ? relayOpenChat(t) : openTarget(MAIN, lastChatView())) }, TX("project.chat_open"))));
    clear(box).append(none);
    return;
  }
  // The shell (search box, chip and list slots) is built once: rebuilding it on a data refresh would drop the search box's focus and caret.
  // The chips and rows below follow the data on their own.
  if (!box.querySelector("#pl-shell")) clear(box).append(pjShell());
  pjPaintChips();
  pjPaintRows();
}
