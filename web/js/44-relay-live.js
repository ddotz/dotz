/* ---------- what runs and what waits on a relayed computer, for the app's own chat parts (hub/relay-live.ts) ---------- */
// The decision card, the run line, the stop button, the plan and the list's counts are this computer's own code; they ask here for the data when the
// conversation is a relayed computer's. Its live line comes with its snapshot (44-relay-views.js rvLoad: RV.by[t].live, .convs). A tap goes to that computer
// as a request and counts as done only when its live line says so; until then the card says it is being sent.
const RVL_TRUST_MS = 25 * 60_000, RVL_POLL_MS = 1500, RVL_SILENT_MS = 2 * 60_000;
// gone: cards answered from here that its last live line still lists; asked: when a conversation's history was last asked for.
const RVL = { gone: new Set(), asked: {} };
const rvlRef = t => (t === relayPc(t) ? "main" : t.slice(relayPc(t).length + 1));
// A computer that said nothing for longer than it would while watched is not shown as working.
function rvlNow(t) { const c = RV.by[relayPc(t)]; return c && c.live && Date.now() - c.liveAt < RVL_TRUST_MS ? c.live : null; }
function rvlRun(t) { const l = rvlNow(t); return (l && l.runs.find(r => r.c === rvlRef(t))) || null; }
function rvlPlan(t) { const l = rvlNow(t), p = l && l.plans.find(x => x.c === rvlRef(t)); return p ? p.phases : []; }
const rvlOpen = t => { const l = rvlNow(t); return l ? l.cards.filter(c => c.c === rvlRef(t) && !RVL.gone.has(c.id)) : []; };
// A card of that computer as the notice the card code answers (30-notices.js ntPost sends it there by `relay`).
const rvlNotice = (t, c, group) => ({ id: c.id, kind: "decision", title: c.title, text: c.title, relay: relayPc(t), decision: { to: t, options: c.options, state: "open", group, reply_to: c.at, ref: c.c } });
// The question that waits in conversation t, in decisionGroup's shape (10-decision-card.js): one that only that computer may answer says so and has no options.
function rvlDecision(t) {
  const open = rvlOpen(t);
  if (!open.length) return null;
  const at = open.map(c => c.at).sort().pop(), mine = open.filter(c => c.at === at), there = TX("relay.answer_there", { pc: targetName(relayPc(t)) });
  return { key: `${t}|g:${at}`, t, sig: `g:${at}`, at, each: true, lone: mine.length === 1, question: mine.length === 1 ? mine[0].title : "",
    blocks: mine.map(c => ({ title: c.title, evidence: [...(c.evidence || []), ...(c.here ? [there] : [])], options: c.here ? [] : c.options, nd: rvlNotice(t, c, mine.length) })) };
}
// One request and its end: resolves with that computer's answer (hub/relay-reply.ts) or, without one of its own, its time when it did it; throws its reason when
// it did not, or that no answer came.
async function rvlTap(pc, act) {
  const { id } = await api(`${relayApi(pc)}/act`, "POST", act), from = Date.now();
  for (;;) {
    await new Promise(r => setTimeout(r, RVL_POLL_MS));
    await rvLoad(pc, true);
    const l = RV.by[pc].live, r = RV.by[pc].replies.find(x => x.re === id), d = r || (l && l.done.find(x => x.re === id));
    if (d && d.error) throw new Error(d.error);
    if (d) return r || l.at;
    if (Date.now() - from > RVL_SILENT_MS) throw new Error(TX("relay.tap_silent", { pc: targetName(pc) }));
  }
}
async function rvlAnswer(n, num, label, note) {
  await rvlTap(n.relay, { action: "answer", card: String(n.id), c: n.decision.ref, q: n.title, ...(num === undefined ? {} : { n: num, label }), ...(note ? { note } : {}) });
  RVL.gone.add(n.id);
  rvnShow(n.relay);
  relayLoad(n.decision.to, true);
}
async function rvlStop(t) {
  const r = rvlRun(t);
  if (!r || r.kind !== "working") return toast(TX("chat.send.nothing_to_stop"));
  toast(TX("chat.send.stopping"));
  try { await rvlTap(relayPc(t), { action: "stop", c: rvlRef(t), since: r.since }); toast(TX("chat.send.stopped")); } catch (e) { toast(e.message, true); }
}

const rvlConv = t => ((RV.by[relayPc(t)] || {}).convs || []).find(x => x.c === rvlRef(t));
// A row of the chat list with what this computer knows of the conversation: its last line, how many are unread (none while it is on screen), a question that waits.
function rvlRow(t, row) {
  const c = rvlConv(t), l = c && c.last, run = rvlRun(t), seen = relayOn() && target === t;
  return { ...row, t, hint: (l && convPreview(statedTone(l.text, true).text)) || (run && run.kind === "working" ? runText(run) : row.hint) || "", last: l && l.at ? { ts: new Date(l.at).toISOString() } : row.last || null, unread: seen || !c ? 0 : c.unread, need: rvlOpen(t).length > 0 };
}
// How many of its conversations the 채팅 tab counts: its own chat and its projects, as this computer's tab does.
function rvlUnread(pc) {
  const c = RV.by[pc], tags = new Set(c && c.snap ? c.snap.projects.map(p => p.chat) : []);
  return c ? c.convs.filter(x => x.unread > 0 && (x.c === "main" ? !(relayOn() && target === pc) : tags.has(x.c) && !(relayOn() && rvlRef(target) === x.c))).length : 0;
}
// Conversations that moved last come first, as in this computer's own list.
const rvlLast = t => { const c = rvlConv(t); return (c && c.last && c.last.at) || 0; };
// The open conversation is read up to its last line here; only this computer keeps that (hub/relay-reads.ts).
function rvlRead(t) {
  const c = rvlConv(t), last = Math.max(0, ...String(ts(t).rids || "").split(",").map(Number).filter(Number.isFinite));
  if (!c || !c.unread || !last || t !== target || !relayOn() || !chatStick || document.visibilityState !== "visible") return;
  c.unread = 0;
  api(`${relayApi(t)}/read`, "POST", { id: last }).catch(() => { /* the count comes back with the next read of that computer and is cleared then */ });
}
// A session's chat holds more than the room does: what was said in it is asked for as it opens.
function rvlHistory(t) {
  if (t === relayPc(t) || Date.now() - (RVL.asked[t] || 0) < 60_000) return;
  RVL.asked[t] = Date.now();
  api(`${relayApi(t)}/history`, "POST", {}).then(r => { if (r.sent) for (const ms of RV_SOON_MS) setTimeout(() => { if (target === t) relayLoad(t, true); }, ms); }, () => { delete RVL.asked[t]; });
}
// The parts of the open chat that follow the live line.
function rvlPaint() {
  if (!relayOn()) return;
  const l = rvlNow(target), ids = new Set(l ? l.cards.map(c => c.id) : []);
  for (const id of RVL.gone) if (!ids.has(id)) RVL.gone.delete(id);
  convRepaint(); loadTodo(target); renderWorking(); paintRunState(); paintDecision(); rvlRead(target);
}
