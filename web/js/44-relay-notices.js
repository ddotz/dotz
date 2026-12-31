/* ---------- a relayed computer's notices: its bell, 알림 and 홈 while it is the chosen one (hub/relay-notices.ts) ---------- */
// They are put in the place of this computer's own (30-notices.js ntUse) in the shape GET /api/notices gives, so the bell, the 알림 screen, the question
// sheet and 홈 draw them with the code they always use. What the owner does to one goes to that computer (ntCall -> rvnCall) and shows at once; the list it
// sends next replaces it.
const RVN_READ_MS = 2000;
// patch: id -> { v: what was done here, at: that computer's clock when it said so (0: not yet) }; reads: ids waiting to go out together.
const RVN = { patch: new Map(), gone: new Map(), reads: new Map(), sig: "" };
const rvnTarget = (pc, c) => (c === "main" ? pc : c === "alert" || c === "worklog" ? c : `${pc}@${c}`);
const rvnKey = (pc, id) => `${pc}\0${id}`;
const rvnMerge = (n, v) => {
  const { decision, ...rest } = v;
  return { ...n, ...rest, ...(n.decision && decision ? { decision: { ...n.decision, ...decision } } : {}) };
};
// A question of the live line as a notice: its options are there, and one the list does not name yet shows all the same.
function rvnCard(pc, c, n) {
  const t = rvnTarget(pc, c.c), there = c.here ? TX("relay.answer_there", { pc: targetName(pc) }) : "";
  return { id: c.id, relay: pc, kind: "decision", cls: "ask", tone: "ask", title: c.title, ts: c.at, updated: (n && n.at) || c.at, at: c.at, src: t, open: t, read: !!(n && n.read),
    text: [(n && n.text) || (c.evidence || []).join("\n"), there].filter(Boolean).join("\n\n"),
    decision: { to: t, options: c.here ? [] : c.options, state: "open", group: 1, reply_to: c.at, ref: c.c, ...(c.evidence ? { evidence: c.evidence } : {}), ...(c.here ? { here: true } : {}) } };
}
function rvnItems(pc) {
  const c = RV.by[pc], list = c && c.notices, live = rvlNow(pc);
  if (!list) return null;
  const cards = new Map((live ? live.cards : []).filter(x => !RVL.gone.has(x.id)).map(x => [x.id, x])), named = new Set(list.items.map(n => n.id));
  const items = list.items.map(n => {
    if (n.state === "open" && cards.has(n.id)) return rvnCard(pc, cards.get(n.id), n);
    const t = rvnTarget(pc, n.c), state = n.state === "open" ? "answered" : n.state;   // the live line no longer has it: it was closed since
    return { id: n.id, relay: pc, kind: n.kind, cls: n.cls || "", tone: n.tone || "", title: n.title, text: n.text || "", ts: n.at, updated: n.at, at: n.at, src: t, open: t, read: !!n.read || state === "answered",
      ...(n.waits ? { waits: n.waits } : {}), ...(n.ignored ? { ignored: n.at } : {}), ...(n.wk ? { wk: n.wk } : {}), ...(n.wst ? { wst: n.wst } : {}),
      ...(state ? { decision: { to: t, options: [], state, group: 1, reply_to: n.at, ...(n.answer ? { answer: n.answer } : {}) } } : {}) };
  });
  for (const [id, x] of cards) if (!named.has(id)) items.push(rvnCard(pc, x));
  for (const [k, p] of RVN.patch) if (k.startsWith(`${pc}\0`) && p.at && list.at > p.at) RVN.patch.delete(k);
  return items.map(n => { const p = RVN.patch.get(rvnKey(pc, n.id)); return p ? rvnMerge(n, p.v) : n; });
}
// That computer's list on screen; before it is in, the places say they are loading.
function rvnShow(pc) {
  if (relayCur() !== pc) return;
  const items = rvnItems(pc), more = items ? RV.by[pc].notices.more || 0 : 0, sig = JSON.stringify([pc, items, more]);
  if (sig === RVN.sig) return;
  RVN.sig = sig;
  ntUse(items || [], more, !!items);
}
function rvnStart(pc) { RVN.sig = ""; rvnShow(pc); rvFresh(pc); }
const rvnPatch = (pc, id, v) => { RVN.patch.set(rvnKey(pc, id), { v, at: 0 }); };
async function rvnDo(pc, act, ids) {
  const at = await rvlTap(pc, { action: "notice", c: "main", ...act });
  for (const id of ids) { const p = RVN.patch.get(rvnKey(pc, id)); if (p) p.at = at; }
  return at;
}
function rvnRead(pc, ids) {
  let q = RVN.reads.get(pc);
  if (!q) { q = { ids: new Set(), timer: 0 }; RVN.reads.set(pc, q); }
  for (const id of ids) { q.ids.add(id); rvnPatch(pc, id, { read: true }); }
  clearTimeout(q.timer);
  q.timer = setTimeout(() => {
    const all = [...q.ids];
    RVN.reads.delete(pc);
    for (let i = 0; i < all.length; i += 40) {
      const part = all.slice(i, i + 40);
      rvnDo(pc, { op: "read", ids: part }, part).catch(e => { for (const id of part) RVN.patch.delete(rvnKey(pc, id)); toast(e.message, true); rvnShow(pc); });
    }
  }, RVN_READ_MS);
}
const RVN_DONE = {
  handled: () => ({ read: true, waits: undefined, handled: new Date().toISOString() }), dismiss: () => ({ dismissed: true }), undismiss: () => ({ dismissed: false }),
  ignore: () => ({ read: true, ignored: new Date().toISOString(), decision: { state: "ignored" } }), unignore: () => ({ read: false, ignored: undefined, decision: { state: "open" } }),
  later: body => ({ read: true, decision: { later_until: new Date(Date.now() + (body.for === "hour" ? 3600_000 : 12 * 3600_000)).toISOString() } }), more: () => ({ decision: { more_at: new Date().toISOString() } }),
};
// POST /api/notices/<tail> for a notice of that computer, with the answer this computer's route would give; what may not be done from here says where it is.
async function rvnCall(tail, body) {
  const pc = relayCur(), [id, op] = tail.split("/");
  if (tail === "seen") return { ok: true, read: true };
  if (tail === "read") { rvnRead(pc, (body.ids || []).map(String)); return { ok: true }; }
  if (!RVN_DONE[op]) throw new Error(TX("relay.set_there", { pc: targetName(pc) }));
  const nid = decodeURIComponent(id), key = rvnKey(pc, nid), n = ntById(nid) || RVN.gone.get(key), v = RVN_DONE[op](body);
  const at = await rvnDo(pc, { op, ids: [nid], ...(op === "later" ? { for: body.for } : {}) }, []);
  if (op === "dismiss" && n) {
    if (RVN.gone.size >= 32) RVN.gone.delete(RVN.gone.keys().next().value);
    RVN.gone.set(key, n);
  }
  if (op === "undismiss") RVN.gone.delete(key);
  RVN.patch.set(key, { v, at });
  RVN.sig = "";
  return { ok: true, ...(n ? { item: rvnMerge(n, v) } : {}) };
}
// A tap on one of them that is no question: its conversation there, or the notice itself when it has none.
function rvnOpen(n) {
  ntRead(n);
  return isRelayT(n.src) ? relayOpenChat(n.src) : ntDetailOpen(n);
}

/* ---------- 홈 of a relayed computer: what the home of this computer asks S for ---------- */
// What runs there, in homeRunning's shape (08-home.js): its own chat and its sessions at work; one that waits on the owner stands on top.
function rvhRunning() {
  const pc = relayCur(), s = (RV.by[pc] || {}).snap, all = [pc, ...(s ? s.sessions : []).filter(x => x.live && x.chat).map(x => relayProjT(pc, rvSessChat(x)))];
  const waits = t => rvlOpen(t).length > 0 || (r => !!r && waitsOnOwner(r))(rvlRun(t)), runs = t => { const r = rvlRun(t); return !!r && r.kind === "working"; };
  const waitT = all.filter(t => t !== pc && waits(t)), runT = all.filter(t => !waitT.includes(t) && runs(t));
  return { all, runT, waitT, convWork: [], runW: [], n: runT.length, ask: all.some(waits) };
}
