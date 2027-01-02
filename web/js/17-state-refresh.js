/* ---------- state refresh ---------- */
// A short drop (the stream reconnects and replays what it missed) shows nothing; past 2s the header says it is reconnecting.
// A gateway that is off (the computer asleep, the process down) often does not refuse: the request just hangs. So a state that has not come
// within STATE_WAIT_MS counts as a drop too. When that happens before this page ever reached its gateway, the page goes to the other computer
// by itself, with no notice (owner 2026-10-28: "안오면 그냥
// 자동 전환 ... 굳이 알리지 말고"); a page that arrived by such a switch (?auto=1) does not switch again, so two computers that are both off
// do not hand the page back and forth, and its header line stays a button to try the other one. A drop later on (a gateway restart) only shows that line.
const STATE_WAIT_MS = 4000;
let connTimer = 0, selfDown = false, everConnected = false;
function setConn(ok) {
  clearTimeout(connTimer);
  if (ok) { selfDown = false; everConnected = true; $("#conn").hidden = true; return; }
  connTimer = setTimeout(() => { selfDown = true; paintConn(); autoSwitch(); }, 2000);
}
matchMedia("(max-width: 639px)").addEventListener("change", () => { if (!$("#conn").hidden) paintConn(); });
const cameByAuto = new URLSearchParams(location.search).has("auto");
if (cameByAuto) { const u = new URL(location.href); u.searchParams.delete("auto"); history.replaceState(history.state, "", u.pathname + u.search + u.hash); }
// A lane that exits disappears at once: the view falls back to the main assistant (it stays reachable from ⌘K), unless a tapped notice opened that session's report (ntKeep).
// A project's work channel that was deleted falls back the same way. While the owner has text in the composer or the focus there, the move waits (endedHold)
// until the box is blurred and empty; a session that cannot be written to (gone from the list, ended for good, a deleted project) carries the text into main instead.
let endedHold = "";
function endedNow(t) {
  if (isLaneT(t)) return !S.lanes.some(l => `lane:${l.name}` === t) || (t !== ntKeep && targetInfo(t).status === "exited" && (endedHold === t || (!!PREV[t] && PREV[t] !== "exited")));
  return isProjT(t) && !projTargets().includes(t);
}
function endedLeave() {
  const t = target, held = document.activeElement === ta, text = ta.value;
  if (!text.trim() && !held) { endedHold = ""; setTarget(MAIN); return; }
  const i = targetInfo(t);
  if (isLaneT(t) && i.known && (i.alive || i.resumable)) { endedHold = t; return; }   // it can still be written to: stay while there is text or focus
  endedHold = "";
  setTarget(MAIN);
  try { localStorage.removeItem(DRAFT_KEY(t)); } catch (e) { console.warn("draft", e); }
  ts(t).draft = "";
  ta.value = [ta.value, text].filter(x => x.trim()).join("\n");
  saveDraft(); autosize(); updateHints();
  if (held) { ta.focus({ preventScroll: true }); ta.setSelectionRange(ta.value.length, ta.value.length); }
}
function endedSettle() {
  if (!endedHold) return;
  if (endedHold !== target || !S || !endedNow(target)) { endedHold = ""; return; }
  if (!ta.value.trim() && document.activeElement !== ta) endedLeave();
}
ta.addEventListener("blur", endedSettle);
ta.addEventListener("input", endedSettle);
let autoTried = false;
function autoSwitch() {
  const other = typeof prFailover === "function" ? prFailover() : null;
  if (!other || cameByAuto || autoTried || everConnected) return;
  autoTried = true;
  prPick(other, { quiet: true, auto: true });
}
// A device that cannot reach this computer at all (its network is gone, or it fell off the tailnet: the owner's phone, 2026-11-14) looked like a gateway restart,
// the one word 끊김. The page cannot tell a computer that is down from a device that is off the tailnet, but it can tell "no answer of any kind" from an answer:
// the state request rejects with a TypeError (no status) and the stream's error leaves it CONNECTING (the browser retries on its own; an HTTP error status
// closes it, 99-boot.js). When both hold for UNREACH_MS the line says this device cannot reach the computer and points at its network and Tailscale.
// 30 s: a gateway restart is back well within it (the stream retries every 0.25 s up to 5 s, the gateway's ping comes every 25 s, hub/events.ts).
// The stretch is timed from the stream's first such error; at its end one state request checks again when the last one was answered.
const UNREACH_MS = 30000;
let streamNet = false, stateNet = false, netLong = false, netTimer = 0;
const unreachable = () => netLong && streamNet && stateNet;
function reachNote(kind, net) {
  const was = unreachable();
  if (kind === "stream") streamNet = net; else stateNet = net;
  if (!streamNet) { clearTimeout(netTimer); netTimer = 0; netLong = false; }
  else if (!netTimer && !netLong) netTimer = setTimeout(() => { netTimer = 0; netLong = true; if (stateNet) { if (selfDown) paintConn(); } else refreshState(); }, UNREACH_MS);
  if (was !== unreachable() && selfDown) paintConn();
}
function paintConn() {
  const c = $("#conn"), other = typeof prFailover === "function" ? prFailover() : null, far = unreachable();
  const full = far ? TX("shell.conn.unreachable") : other ? koPick(TX("chat.conn.switching", { name: other.name })) : TX("shell.conn.lost");
  c.hidden = !selfDown;
  // A phone's bar has no room for the sentence: the dot and one short word stay, the sentence is the label.
  c.textContent = matchMedia("(max-width: 639px)").matches ? TX(far ? "shell.conn.unreachable_short" : "chat.conn.short") : full;
  c.title = full; c.setAttribute("aria-label", full);
  c.disabled = !other;
  c.onclick = other ? () => prPick(other) : null;
}
// Only the state request decides the connection: an error while drawing a state that did arrive is a page bug, not a drop. It used to share the catch, so
// a render error on one device showed the lost-connection line on every refresh while the stream and the requests were fine. Such an error goes to the
// console and, once per message, to the gateway's diagnostic file (hub/input-diag.ts, kind "state-err").
const stateErrSent = new Set();
function stateRenderErr(e) {
  console.error("state render", e);
  const msg = String((e && e.message) || e).slice(0, 200);
  if (stateErrSent.has(msg)) return;
  stateErrSent.add(msg);
  const stack = String((e && e.stack) || "").split("\n").slice(0, 8);
  const entry = { at: new Date().toISOString(), kind: "state-err", vis: document.visibilityState, active: msg, field: { tag: "state", sel: current || "" }, stack };
  fetch("/api/input-diag", { method: "POST", headers: { "Content-Type": "application/json" }, keepalive: true, body: JSON.stringify({ app: typeof WEB_BUILD === "string" ? WEB_BUILD : "", entries: [entry] }) })
    .catch(err => console.warn("state-err report", err));
}
let stateEtag = "", stateVer = 0, stateSchedSuppress = 0, stateInflight = null, stateAgain = false, ctxLastAt = 0, ctxModelSig = "", ctxRunSig = "", ctxDue = false;
const parseStateVer = etag => { const m = /^W\/"v(\d+)(?:[-."]|")/.exec(String(etag || "")); return m ? Number(m[1]) : 0; };
const hasStateVer = () => stateVer > 0;
function stateResetVer() { stateVer = 0; stateEtag = ""; }
function stateSuppressSchedule(on) { stateSchedSuppress = Math.max(0, stateSchedSuppress + (on ? 1 : -1)); }
const noteContextDue = () => { ctxDue = true; };
function stateSet(next) { S = next; stateEtag = ""; stateVer = 0; }
function stateMerge(part) { if (S) Object.assign(S, part); }
function applyStateDelta(e) {
  if (!e || typeof e.ver !== "number" || e.ver <= 0) return false;
  if (!S || !stateVer) { refreshState(); return false; }
  if (e.ver <= stateVer) return true;
  if (e.prev !== stateVer) { stateVer = 0; stateEtag = ""; refreshState(); return false; }
  if (stateTimer) { clearTimeout(stateTimer); stateTimer = 0; stateDue = 0; }
  const p = e.patch && typeof e.patch === "object" ? e.patch : null;
  if (!p) { stateVer = e.ver; stateEtag = `W/"v${e.ver}"`; return true; }
  const prevWorking = !!(S.orchestrator && S.orchestrator.status === "working");
  const prevOrchModel = S.orchestrator && S.orchestrator.model, prevOrchRuntime = S.orchestrator && S.orchestrator.runtime, prevOrchCompact = S.orchestrator && S.orchestrator.compact;
  const has = k => Object.prototype.hasOwnProperty.call(p, k);
  if (has("orchestrator") && p.orchestrator && typeof p.orchestrator === "object") {
    S.orchestrator = Object.assign({}, S.orchestrator || {}, p.orchestrator);
    for (const k of Object.keys(p.orchestrator)) if (p.orchestrator[k] === null) delete S.orchestrator[k];
  }
  if (has("runs") && p.runs && typeof p.runs === "object") {
    S.runs = Object.assign({}, S.runs || {});
    for (const [k, v] of Object.entries(p.runs)) if (v === null) delete S.runs[k]; else S.runs[k] = v;
  }
  if (has("lanes_patch") && p.lanes_patch && typeof p.lanes_patch === "object" && Array.isArray(S.lanes)) {
    for (const [name, fields] of Object.entries(p.lanes_patch)) {
      const row = S.lanes.find(l => l.name === name);
      if (row && fields && typeof fields === "object") {
        Object.assign(row, fields);
        for (const k of Object.keys(fields)) if (fields[k] === null) delete row[k];
      }
    }
  }
  for (const k of ["lanes", "capacity", "schedules", "auth", "notices_unread", "networkPending", "work", "convs", "waitlist", "desk", "terminals", "discord", "channels"]) {
    if (has(k)) S[k] = p[k];
  }
  if (typeof e.work_now === "number") { S.work_now = e.work_now; S.work_skew = e.work_now - Date.now(); }
  stateVer = e.ver;
  stateEtag = `W/"v${e.ver}"`;
  setConn(true);
  try {
    const runsChanged = has("runs"), orchChanged = has("orchestrator"), lanesChanged = has("lanes") || has("lanes_patch"), workChanged = has("work") || has("convs") || has("waitlist");
    if (runsChanged && typeof runDeltaReconcile === "function") runDeltaReconcile(p.runs);
    if (has("notices_unread")) ntSync(S);
    if (lanesChanged && endedNow(target)) endedLeave();
    if (orchChanged || lanesChanged) noteStatus();
    if (has("auth")) paintAuth();
    if (runsChanged || orchChanged || lanesChanged || has("notices_unread")) paintDecision();
    if (orchChanged) { paintOrchError(); paintPause(); }
    if (runsChanged || orchChanged || lanesChanged || workChanged) { paintRunState(); renderWorking(); }
    if (lanesChanged || workChanged || has("capacity") || has("networkPending")) renderBars();
    if (orchChanged || lanesChanged || workChanged) paintSysLines();
    if (orchChanged || lanesChanged) updateComposerMeta();
    if (has("desk")) dskPaint();
    if ((lanesChanged || runsChanged || workChanged) && pmShown()) pmPaint();
    if (current === "home" && (orchChanged || lanesChanged || runsChanged || workChanged || has("notices_unread") || has("networkPending") || has("auth") || has("desk"))) renderHome();
    if (current === "settings" && (orchChanged || has("auth") || has("desk") || has("schedules"))) renderSettings();
    const turnEnded = prevWorking && S.orchestrator?.status !== "working";
    const modelChanged = orchChanged && (S.orchestrator?.model !== prevOrchModel || S.orchestrator?.runtime !== prevOrchRuntime || S.orchestrator?.compact !== prevOrchCompact);
    if (turnEnded || modelChanged) { ctxDue = false; ctxLastAt = Date.now(); loadContext(true); }
    if (current === "home" || lanesChanged || workChanged || orchChanged) snapHomeSoon();
  } catch (err) { stateRenderErr(err); }
  return true;
}
function refreshState(fromPoll = false, keepLater = false) {
  if (stateInflight) { stateAgain = true; return stateInflight; }
  if (stateTimer && !keepLater) { clearTimeout(stateTimer); stateTimer = 0; stateDue = 0; }
  const fetchAt = Date.now(); let netFailed = false;
  const run = (async () => {
    let meta;
    try {
      const slow = setTimeout(() => setConn(false), STATE_WAIT_MS - 2000);
      try { meta = await api("/api/state?limit=0", "GET", undefined, 0, false, { etag: stateEtag, withMeta: true }); } finally { clearTimeout(slow); }
    } catch (e) { netFailed = true; reachNote("state", e instanceof TypeError); setConn(false); return; }
    reachNote("state", false);
    const v = parseStateVer(meta && meta.etag);
    if (meta && meta.notModified) {
      if (meta.etag && (!v || !stateVer || v >= stateVer)) { stateEtag = meta.etag; if (v) stateVer = v; }
      if (typeof liveHintReconcile === "function") liveHintReconcile(fetchAt);
      setConn(true);
      return;
    }
    if (v && stateVer && v < stateVer) {
      if (typeof liveHintReconcile === "function") liveHintReconcile(fetchAt);
      setConn(true);
      return;
    }
    const next = meta && "data" in meta ? meta.data : meta;
    if (meta && meta.etag) { stateEtag = meta.etag; stateVer = v; } else stateVer = 0;
    const prevWorking = !!(S && S.orchestrator && S.orchestrator.status === "working");
    S = next;
    if (typeof liveHintReconcile === "function") liveHintReconcile(fetchAt);
    try {
      S.work_skew = (S.work_now || Date.now()) - Date.now();
      setConn(true);
      webBuildCheck(S.web_build);
      ntSync(S);
      if (S.name && S.name !== botName) { botName = S.name; setBrand(); if (current === "home") $("#title").textContent = botName; if (ts(target).hLoaded) renderAll(); }
      if (endedNow(target)) endedLeave();
      noteStatus(); paintAuth(); paintDecision(); paintOrchError(); paintPause(); paintRunState();
      renderBars(); renderWorking(); paintSysLines(); updateComposerMeta(); dskPaint();
      if (pmShown()) pmPaint();
      if (current === "home") renderHome();
      if (current === "settings") renderSettings();
      const modelSig = JSON.stringify([S.orchestrator?.model, S.orchestrator?.runtime, S.orchestrator?.compact, (S.lanes || []).map(l => [l.name, l.model, l.status === "exited"])]);
      const runSig = JSON.stringify([S.orchestrator?.status, (S.lanes || []).map(l => [l.name, l.status]), Object.entries(S.runs || {}).map(([k, r]) => [k, r && r.kind])]);
      const now = Date.now(), turnEnded = ctxDue || (prevWorking && S.orchestrator?.status !== "working");
      const modelChanged = !!ctxModelSig && modelSig !== ctxModelSig, statusChanged = !!ctxRunSig && runSig !== ctxRunSig;
      ctxModelSig = modelSig; ctxRunSig = runSig;
      if (!C || current === "context" || fromPoll || turnEnded || modelChanged || (statusChanged && now - ctxLastAt >= 15000)) { ctxDue = false; ctxLastAt = now; loadContext(true); }
      snapHomeSoon();
    } catch (e) { stateRenderErr(e); }
  })().finally(() => { if (stateInflight === run) stateInflight = null; if (stateAgain) { stateAgain = false; if (!netFailed) refreshState(false, true); } });
  stateInflight = run;
  return run;
}
let stateTimer, stateDue = 0;
const scheduleState = (ms = 800) => {
  if (stateSchedSuppress > 0) return;
  const due = Date.now() + ms;
  if (stateTimer && stateDue <= due) return;
  clearTimeout(stateTimer);
  stateDue = due;
  stateTimer = setTimeout(() => { stateTimer = 0; stateDue = 0; refreshState(); }, ms);
};
// Collapsed tool row label: the intent the model gave (`i`), else the first line of the command/path. Code stays in the body.
function toolLabel(a) {
  if (a.intent) return firstLine(a.intent);
  // The server's text is "<tool>: <label>", built from the full (untruncated) args, so it still has the intent when args were cut.
  const pre = `${a.tool}: `;
  if (a.tool && typeof a.text === "string" && a.text.startsWith(pre)) return firstLine(a.text.slice(pre.length));
  const args = a.args;
  if (!args) return "";
  const keys = ["i", "intent", "command", "cmd", "path", "file_path", "pattern", "query", "url"];
  let o;
  try { o = JSON.parse(args); } catch {
    for (const k of keys) {
      const m = String(args).match(new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`));
      if (m) return firstLine(m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"'));
    }
    return "";
  }
  if (o && typeof o === "object") for (const k of keys) if (typeof o[k] === "string" && o[k]) return firstLine(o[k]);
  return "";
}
const firstLine = s => { const l = String(s).trim().split("\n")[0].trim(); return l.length > 90 ? `${l.slice(0, 89)}…` : l; };
function actNode(a, ctx) {
  const time = kstTime(a.ts);
  switch (a.type) {
    case "turn_start": case "turn_end": return null;
    case "status": return el("div", { class: "a-div", text: `${oneLine(a.text ?? "")} · ${time}` });
    case "text": return el("div", { class: "a-text" }, el("span", { class: "a-time", text: time }), ...mdFiles(a.text));
    case "thinking": return el("details", { class: "box think" }, el("summary", {}, el("span", { class: "tname", text: TX("chat.kind.thinking") }), el("span", { class: "tsum", text: `· ${thinkLine(a.text)}` }), el("span", { class: "sp" }), el("span", { class: "ttime", text: time })), mdNode(a.text));
    case "error": { const raw = String(a.text ?? ""), line = humanAlert(raw); return el("div", { class: "lg-e" }, line, line.trim() === raw.trim() ? null : el("details", {}, el("summary", { text: TX("chat.log.details") }), el("pre", { text: raw }))); }
    case "tool_call": {
      const rec = logRow(a, kindOf(a.tool), toolLabel(a) || capName(a.tool));
      if (a.call_id) ctx.calls.set(a.call_id, rec);
      return rec.node;
    }
    case "tool_result": {
      const rec = a.call_id && ctx.calls.get(a.call_id);
      if (rec) { fillLogRow(rec, a); return null; }
      const alone = logRow(a, kindOf(a.tool), capName(a.tool || "result"));
      fillLogRow(alone, a);
      return alone.node;
    }
    default: return a.text ? el("div", { class: "a-div", text: oneLine(a.text) }) : null;
  }
}

