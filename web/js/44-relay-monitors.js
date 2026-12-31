/* ---------- a relayed computer's monitors: 모니터링 while it is the chosen one (hub/relay-reply.ts) ---------- */
// They are put in the place of this computer's own (30-monitoring.js monUse) in the shape GET /api/monitors gives, so the list, an item's screen and its
// settings are drawn by the code they always are. The whole list is asked for when 모니터링 opens and when it is old; what changes in between comes with that
// computer's live line. Running, changing or deleting one goes there as a request (monApi -> rvmCall).
const RVM_OLD_MS = 10 * 60_000, RVM_AGAIN_MS = 60_000, RVM_ENTER_MS = 10_000;
const RVM = { asked: {}, sig: "" };
const rvmSame = (a, b) => a.name === b.name && a.kind === b.kind;
function rvmRow(m, at) {
  const due = Date.parse(m.next || ""), stale = due < Date.now() && at < due;   // it ran since, and how that went is not known yet
  return { name: m.name, kind: m.kind, scope: m.group ? "project" : "plain", ...(m.id ? { [m.kind === "schedule" ? "schedule" : "watch"]: m.id } : {}), ...(m.group ? { project: m.group, project_title: m.group } : {}), ...(m.here ? { here: true } : {}),
    last_run: m.last, last_result: m.result, next_run: stale ? undefined : m.next, every: m.every, connection: m.conn, since: m.since, conn_reason: m.why, paused: !!m.paused, last_summary: m.summary, last_output: m.summary, run_state: m.run, fails: m.fails || 0, last_ok: m.ok };
}
// Its last list with what the status line says since; before there is a list, the ones the status line has room for (without their buttons).
function rvmItems(pc) {
  const c = RV.by[pc], s = c && c.snap, list = c && c.monitors;
  if (!s) return null;
  if (!list) return s.monitors.map(m => rvmRow(m, s.at));
  return list.items.map(m => {
    const now = s.at > list.at && s.monitors.find(x => rvmSame(x, m));
    return now ? rvmRow({ ...m, ...now, paused: now.paused, conn: now.conn }, s.at) : rvmRow(m, list.at);
  });
}
// `enter`: the owner just opened the screen, so what was added there meanwhile is wanted too.
function rvmAsk(pc, enter) {
  const c = RV.by[pc], list = c && c.monitors, since = Date.now() - (RVM.asked[pc] || 0);
  if (!c || !c.snap || !c.snap.live || since < (enter ? RVM_ENTER_MS : RVM_AGAIN_MS)) return;
  const missing = !list || c.snap.monitors.some(m => !list.items.some(x => rvmSame(x, m)));
  if (!enter && !missing && Date.now() - Math.max(list.at, RVM.asked[pc] || 0) < RVM_OLD_MS) return;
  RVM.asked[pc] = Date.now();
  rvlTap(pc, { action: "monitor", c: "main", op: "list" }).catch(() => { /* the rows of the status line stay; it is asked again a minute later */ });
}
function rvmShow(pc) {
  if (relayCur() !== pc) return;
  const items = rvmItems(pc), sig = JSON.stringify([pc, items]);
  if (sig !== RVM.sig) { RVM.sig = sig; monUse(items || [], !!items); }
  if (items && current === "monitoring") rvmAsk(pc);
}
function rvmStart(pc) { RVM.sig = ""; rvmShow(pc); }
const RVM_PATH = /^\/api\/(watches|schedules)\/([^/]+)(?:\/(run|settings))?$/;
// One request of 모니터링 about a monitor of that computer, with the answer this computer's route would give.
async function rvmCall(pc, path, method = "GET", body = {}) {
  const [, kinds, id, what] = RVM_PATH.exec(path), op = method === "DELETE" ? "remove" : what === "run" ? "run" : method === "PATCH" ? "set" : "get";
  const r = await rvlTap(pc, { action: "monitor", c: "main", op, kind: kinds === "watches" ? "watch" : "schedule", mon: decodeURIComponent(id), ...(op === "set" ? { values: body.values } : {}) });
  return { ok: true, ...(r.fields ? { fields: r.fields } : {}), ...(r.one ? { item: rvmRow(r.one, r.at) } : {}) };
}
// 대화로 이어가기 and a quick instruction (`text`, sent as it is): that computer's chat, with the monitor named.
function rvmTalk(app, text) {
  const m = asMon(app), about = m ? TX("relay.mon_talk", { name: monTitle(m) }) : "";
  relayOpenChat(relayCur());
  if (text) return asSend(about + text);
  if (!about || ta.value.trim()) return;
  ta.value = about;
  saveDraft(); autosize(); ta.focus();
}
