/* ---------- subagents: live progress per source ---------- */
let SUBS = {};
const subKo = { running: TX("base.mark.run"), done: TX("base.mark.done"), failed: TX("base.mark.fail"), aborted: TX("base.sub.aborted") };
const subTone = s => ({ running: "pri", done: "ok", failed: "err", aborted: "" })[s] || "";
// Subagents are listed per agent session (hub/convsessions.ts): a conversation of its own has `conv:<its target>`, the main chat `orchestrator`. A conversation never shows another's.
const subsSourceOf = t => (isConvT(t) ? `conv:${t}` : sourceOf(t));
const runningSubs = src => (SUBS[src] || []).filter(s => s.status === "running");

/* ---------- 백그라운드 작업: S.work from /api/state (hub/bgwork.ts). A request answered with [later] keeps working after its turn ended. ---------- */
// A worker still queued (hub/bgwork.ts) has not started: it is a row of 할일, and no list of running work names it.
const workRunning = () => ((S && S.work) || []).filter(w => w.status === "running" && !w.queued);
// What ended within the last hour (the gateway keeps it that long, hub/bgwork.ts FINISHED_KEEP_MS), newest first.
// A failure the agent already took up (hub/bgwork.ts handled) is over for the owner: it leaves the ended list.
const workEnded = () => ((S && S.work) || []).filter(w => w.status !== "running" && !(w.status === "failed" && !w.cancelled && w.handled));
// A failure no turn took up yet is being taken up by the agent itself (owner 2026-10-29), so it reads as progress, never as a retry request.
const workRecovering = w => w.status === "failed" && !w.cancelled && !w.handled;
// One background task's colour on every list; the table is in docs/ui-spec.md. A failure the agent took up, or work the owner stopped, is over: gray.
const workTone = w => w.queued ? "" : w.status === "running" || workRecovering(w) ? "pri" : w.status === "stalled" ? "warn" : w.status === "done" ? "ok" : w.cancelled || w.handled ? "" : "err";
// 실패 · <이유> (중단됨 for one the owner stopped): the reason is the gateway's own Korean line (hub/runstate.ts failureText).
const workFailText = w => (w.cancelled ? TX("base.sub.aborted") : `${TX("base.mark.fail")} · ${w.reason || TX("base.work.no_reason")}`);
// 중단: the worker's process ends (POST /api/workers/:id/cancel); 다시 맡기기: its request goes to the orchestrator again in its own conversation.
const workCancel = (id, btn) => busy(btn, async () => {
  const job = [...((S && S.work) || []), ...((S && S.convs) || []).flatMap(c => c.work || [])].find(w => w.id === id);
  if (!await ask(TX("base.work.stop_title"), job ? TX("base.work.stop_text_job", { description: job.description }) : TX("base.work.stop_text"), TX("common.stop"), true)) return;
  await api(`/api/workers/${enc(id)}/cancel${job && job.source ? `?source=${enc(job.source)}` : ""}`, "POST", {});
  // The work card in the chat shows the stop itself (중단됨, gray dot); a toast is only for a job with no card on screen.
  workRowNote({ id, status: "failed", cancelled: true }, workNow());
  paintSysLines();
  if (![...(SYS_NODES.get(id) || [])].some(r => r.st.isConnected)) toast(TX("base.work.stopped"));
  refreshState();
});
const workRetry = (id, btn) => busy(btn, async () => {
  await api(`/api/workers/${enc(id)}/retry`, "POST", {});
  toast(TX("base.work.retried"));
  refreshState();
});
const workOfTarget = t => {
  const own = ((S && S.convs) || []).find(c => convWebT(c.target) === t || c.target === t);
  if (own) return (own.work || []).filter(w => w.status === "running" && !w.queued);
  return workRunning().filter(w => (t === MAIN ? (!w.target || w.target === "web" || w.target === "terminal" || w.target === "chat" || w.target === MAIN) : w.target === t));
};
// The gateway's clock, not this device's, measures how long work has run (S.work_skew is set on every state refresh).
const workNow = () => Date.now() + ((S && S.work_skew) || 0);
const workMin = ms => Math.max(0, Math.floor(ms / 60000));
const workElapsed = w => (workNow() - w.started_at < 60000 ? TX("base.work.just_started") : TX("base.work.minutes", { n: workMin(workNow() - w.started_at) }));
function workAgo(w) {
  const m = workMin(workNow() - (w.ended_at || w.started_at));
  return m < 1 ? TX("base.just_now") : m < 60 ? TX("base.min_ago", { n: m }) : TX("base.hours_ago", { n: Math.floor(m / 60) });
}
// The left of the status line above the composer: what the background work is and how long it has run. The model is in the chip under the box, so the line does not say it.
const workLine = ws => `${ws[0].description} · ${workElapsed(ws[0])}${ws.length > 1 ? ` · ${TX("base.work.more", { n: ws.length - 1 })}` : ""}`;
function setSubs(source, items) {
  if (!source) return;
  SUBS[source] = Array.isArray(items) ? items : [];
  subsChanged(source);
}
async function loadSubs() {
  try { const r = await api("/api/subagents"); SUBS = (r && r.sources) || {}; } catch { return; }
  subsChanged();
}
function subsChanged(source) {
  if (current === "home") renderHome();
  renderSubs(); renderBars(); renderWorking(); paintWorkers();
  if (SUBD && (!source || (SUBD.id ? SUBD.source === source : SUBD.sources.includes(source)))) renderSubSheet();
}
function subLine(src) {
  const n = runningSubs(src).length;
  if (!n) return null;
  return el("div", { class: "subline", role: "button", tabindex: "0", onclick: ev => { ev.stopPropagation(); openSubs([src]); }, onkeydown: ev => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); ev.stopPropagation(); openSubs([src]); } } }, el("span", { class: "dot pri" }), TX("base.sub.running", { n }));
}
function openTarget(t, view) { setTarget(t, true); go(isLaneT(t) && (view === "chat" || view === "activity") ? viewFor(t) : view); }
// A switcher pick: the chat/log view follows the picked target's own choice.
function pickTarget(t) { setTarget(t); const v = viewFor(t); if ((current === "chat" || current === "activity") && v !== current) go(v); }
// The subagents of the selected target: one summary line; clicking it (or any subagent count) opens the side panel,
// which lists them and shows one subagent's own transcript.
const spawnOrder = list => list.sort((a, b) => (a.started_at || 0) - (b.started_at || 0) || String(a.id).localeCompare(String(b.id)));
// Running ones only, in spawn order (oldest first, the newest added at the bottom); rows never reorder on progress.
function renderSubs() {
  const src = subsSourceOf(target);
  for (const box of document.querySelectorAll(".subs")) if (!box.closest(".pane-chat")) paintSubs(box, src);
  paneStrips();
}
// The line of source src in box: the open conversation's, or the one in an inactive pane (43-panes-mirror.js).
function paintSubs(box, src) {
  const run = spawnOrder(runningSubs(src)).length;
  const sig = JSON.stringify([src, run]);
  box.hidden = !run;
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  clear(box);
  if (!run) return;
  box.append(el("button", { class: "subsum", type: "button", onclick: () => openSubs([src]) },
    el("span", { class: "dot pri" }),
    el("span", { class: "nm", text: TX("base.sub.running", { n: run }) }),
    icon("chev", "chev")));
}
/* ---------- the side drawer (#sheet): the one panel for what is read beside the screen (docs/ui-spec.md 시트·대화창) ---------- */
// SHEET is what the drawer shows now. showSheet opens it, or hands an open drawer to other content, and returns the body to fill: label names
// the drawer for a screen reader, gone() is the content's own cleanup (run when the drawer closes or other content takes it), opener is the
// element that gets the focus back on close. The drawer is one history step (ovOpen) however often its content changes. hideSheet closes it
// whatever it shows (✕, Esc, back); each content has its own close that leaves the other's alone (closeSheet here, closeHSheet in 28-harness-project.js).
let SHEET = null;
const sheet = $("#sheet"), shBody = $("#sh-body");
function showSheet({ label, gone, opener }) {
  const was = SHEET, same = !!was && was.gone === gone;
  if (!same) { if (was) was.gone(); clear(shBody).className = "sh-body"; }
  SHEET = { gone, opener: same ? was.opener : opener, ov: was ? was.ov : ovOpen(hideSheet) };
  sheet.setAttribute("aria-label", label);
  sheet.hidden = false;
  return shBody;
}
// The drawer's head: the title, the line under it, a state tag (none hides it) and whether the way back to a list shows.
function sheetHead({ name, sub, tag = "", tone = "", back = false }) {
  $("#sh-name").textContent = name; $("#sh-sub").textContent = sub;
  const t = $("#sh-tag");
  t.hidden = !tag; t.className = `tag ${tone}`; t.textContent = tag;
  $("#sh-back").hidden = !back;
}
function hideSheet() {
  const s = SHEET;
  if (!s) return;
  SHEET = null; sheet.hidden = true; clear(shBody);
  s.gone();
  ovDone(s.ov);
  if (s.opener && s.opener.isConnected && s.opener.focus) s.opener.focus();
}
let SUBD = null;
// SUBD: {sources} lists the running subagents of those sources; {source, id} shows one (with a way back when it was
// opened from a list).
function subSheet(d) {
  if (SUBD) clearTimeout(SUBD.timer);
  SUBD = { data: null, err: "", timer: 0, ...d };
  showSheet({ label: TX("common.subagent"), gone: subGone, opener: document.activeElement }).dataset.init = "";
  renderSubSheet();
  $("#sh-close").focus();
  if (SUBD.id) loadSub();
}
function subGone() { clearTimeout(SUBD.timer); SUBD = null; }
function closeSheet() { if (SUBD) hideSheet(); }
function openSubs(sources) { subSheet({ sources }); }
function openSub(source, id, from, title) { subSheet({ source, id, from, title }); }
const subNow = d => (SUBS[d.source] || []).find(s => s.id === d.id) || {};
async function loadSub() {
  const d = SUBD;
  if (!d) return;
  try { d.data = await api(`/api/subagents/${enc(d.id)}?source=${enc(d.source)}`); d.err = ""; }
  catch (e) { d.err = e.message || "error"; }
  if (SUBD !== d) return;
  renderSubSheet();
  const st = (d.data && d.data.status) || subNow(d).status;
  clearTimeout(d.timer);
  if (st === "running") d.timer = setTimeout(loadSub, 3000);
}
function renderSubSheet() {
  const d = SUBD;
  if (!d) return;
  if (!d.id) {
    const rows = d.sources.flatMap(s => spawnOrder(runningSubs(s)).map(x => [s, x]));
    sheetHead({ name: TX("base.sub.running", { n: rows.length }), sub: d.sources.map(s => targetName(targetOfSource(s))).join(", "), back: !!d.from });
    shBody.className = "sh-body";
    clear(shBody);
    if (!rows.length) shBody.append(el("div", { class: "a-div", text: TX("base.sub.none") }));
    for (const [s, x] of rows) shBody.append(el("button", { class: "subrow", type: "button", onclick: () => openSub(s, x.id, d.sources) },
      el("span", { class: "dot pri" }),
      el("span", { class: "nm" }, el("b", { text: x.description || x.agent || TX("common.subagent") }), x.intent || x.tool ? el("span", { class: "muted", text: firstLine(x.intent || x.tool) }) : null),
      d.sources.length > 1 ? el("span", { class: "tag", text: targetName(targetOfSource(s)) }) : null,
      x.started_at ? el("span", { class: "cc2-tm", text: workElapsed(x) }) : null));
    return;
  }
  const l = subNow(d), data = d.data || {};
  const st = data.status || l.status || "";
  sheetHead({ name: data.description || l.description || d.title || data.agent || l.agent || TX("common.subagent"), sub: `${targetName(targetOfSource(d.source))} · ${TX("common.subagent")}`, tag: subKo[st] || st, tone: subTone(st), back: !!d.from });
  const m = modeOf(), items = data.items || [];
  const last = items[items.length - 1];
  const sig = `${d.id}|${m}|${st}|${d.err ? 1 : 0}|${d.data ? 1 : 0}|${items.length}|${last ? `${last.ts || ""}:${(last.text || "").length}` : ""}`;
  if (shBody.dataset.subSig === sig) return;
  shBody.dataset.subSig = sig;
  const stick = !shBody.dataset.init || shBody.scrollTop + shBody.clientHeight >= shBody.scrollHeight - 40;
  const top = shBody.scrollTop;
  const opened = new Set();
  [...shBody.children].forEach((c, i) => { if (c.open || c.classList.contains("open")) opened.add(i); });
  shBody.className = `sh-body${m === "term" ? " term" : ""}`;
  clear(shBody);
  if (!d.data && !d.err) shBody.append(el("div", { class: "a-div", text: TX("common.loading") }));
  else if (!items.length) shBody.append(el("div", { class: d.err ? "a-error" : "a-div", text: d.err ? TX("base.sub.log_failed") : TX("base.sub.log_empty") }));
  else {
    const ctx = { calls: new Map() };
    for (const a of items) { const n = m === "term" ? termNode(a, ctx) : actNode(a, ctx); if (n) shBody.append(n); }
    [...shBody.children].forEach((c, i) => { if (!opened.has(i)) return; if (c.tagName === "DETAILS") c.open = true; else { c.classList.add("open"); c.setAttribute("aria-expanded", "true"); } });
  }
  shBody.scrollTop = stick ? shBody.scrollHeight : top;
  shBody.dataset.init = "1";
}
$("#sh-close").append(icon("close"));
$("#sh-close").onclick = hideSheet;
$("#sh-back").append(icon("back"));
$("#sh-back").onclick = () => { if (SUBD && SUBD.from) openSubs(SUBD.from); };
document.addEventListener("keydown", ev => { if (ev.key === "Escape" && SHEET && !openMenu && !document.querySelector("dialog[open]:not([data-leaving])")) hideSheet(); });
