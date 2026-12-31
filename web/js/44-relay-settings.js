/* ---------- a relayed computer's settings, drawn by this app's own 설정 screens (hub/relay-settings.ts) ---------- */
// GET /api/relay/<adapter>/<key>/settings -> { settings, asked_at?, waiting?, supported, known }; POST asks that computer for them or for one change -> { id }.
// While that computer is chosen, renderSettings (24-settings-update.js) hands its builders rvSettings(t): that computer's values and the one way to change
// them. Nothing there reads or writes this computer's settings. A change shows only once the answer to that very request is in (`settings.re`); a refusal or
// no answer within RVS_SILENT_MS is an error on the screen, with the value that computer last answered.
const RVS_ASK_MS = 60_000, RVS_WAIT_MS = 3000, RVS_SILENT_MS = 2 * 60_000;
// Per computer: r the last GET, err why it failed, asked when a fresh copy was asked for, out the change on its way { at, id, done }, fail what became of the last one, late the id of one given up on (its answer may still come).
const RVS = {};
const rvsOf = t => (RVS[t] ||= { r: null, err: "", asked: 0, out: null, fail: "", late: "", timer: 0, sig: "" });
const rvsSilent = r => !!(r && r.waiting) && Date.now() - r.asked_at >= RVS_SILENT_MS;

function rvsPaint(t) {
  const s = rvsOf(t), sig = JSON.stringify([s.r, s.err, s.fail, !!s.out, rvsSilent(s.r)]);
  if (sig === s.sig) return;
  s.sig = sig;
  if (relayCur() === t && inSettings()) renderSettings();
}
function rvsEnd(t, res) {
  const s = rvsOf(t), out = s.out;
  s.out = null;
  s.fail = res.error && !res.force ? res.error : "";
  rvsPaint(t);
  out.done(res);
}
async function rvsRead(t) {
  const s = rvsOf(t);
  clearTimeout(s.timer); s.timer = 0;
  try { s.r = await api(`${relayApi(t)}/settings`); s.err = ""; } catch (e) { s.err = e.message; }
  const v = s.r && s.r.settings, out = s.out, pc = targetName(t);
  const said = () => (v.error ? { error: TX("relay.set_refused", { pc, error: v.error }), force: v.force } : {});
  if (out && out.id && v && v.re === out.id) rvsEnd(t, said());
  else if (out && Date.now() - out.at >= RVS_SILENT_MS) { s.late = out.id; rvsEnd(t, { error: TX("relay.write_silent", { pc }) }); }
  else if (s.late && v && v.re === s.late) { s.late = ""; s.fail = said().error || ""; }
  rvsPaint(t);
  if ((s.out || (s.r && s.r.waiting && !rvsSilent(s.r) && relayCur() === t && inSettings() && !document.hidden)) && !s.timer) s.timer = setTimeout(() => rvsRead(t), RVS_WAIT_MS);
}
async function rvsAsk(t) {
  rvsOf(t).asked = Date.now();
  try { await api(`${relayApi(t)}/settings`, "POST", { op: "get" }); } catch (e) { rvsOf(t).err = e.message; rvsPaint(t); return; }
  await rvsRead(t);
}
// A settings screen opens: what is known at once, then a fresh copy from that computer, at most once a minute.
async function rvsOpen(t) {
  await rvsRead(t);
  const s = rvsOf(t);
  if (s.r && s.r.supported && !s.out && Date.now() - s.asked > RVS_ASK_MS) await rvsAsk(t);
}
// One change, one at a time: resolves to {} once that computer says it is made, else { error } (`force`: only the owner's yes to that many tokens is missing).
async function rvsPut(t, key, value) {
  const s = rvsOf(t);
  if (s.out) { toast(TX("relay.set_busy"), true); return { error: TX("relay.set_busy") }; }
  const out = s.out = { at: Date.now(), id: "" }, done = new Promise(resolve => { out.done = resolve; });
  s.fail = "";
  rvsPaint(t);
  try { out.id = (await api(`${relayApi(t)}/settings`, "POST", { op: "set", key, value })).id; rvsRead(t); } catch (e) { rvsEnd(t, { error: e.message }); }
  const res = await done;
  if (!res.error) toast(TX("relay.set_done", { pc: targetName(t) }));
  return res;
}

function rvsModelItems(v, val) {
  const list = v.choices.map(([selector, name, family, , older]) => ({ selector, name, family, provider: selector.split("/")[0], older: !!older }));
  return [...(val && !list.some(a => a.selector === val) ? [{ header: TX("settings.model.current") }, { value: val, label: modelShort(val) }] : []), ...modelPickItems(list, val, p => p)];
}
// What 24-settings-update.js, 22-settings-v2.js and 23-installable-app-web.js draw that computer's settings from: head (whose settings these are, and what is
// on its way), v its values (null: head says why), put(key, value) -> true once that computer confirmed it.
function rvSettings(t) {
  const s = rvsOf(t), r = s.r, pc = targetName(t), v = (r && r.supported && r.settings) || null;
  const acts = () => el("div", { class: "rv-acts" },
    el("button", { class: "btn tonal sm", type: "button", "data-k": "relay-chat", onclick: () => relayOpenChat(t), text: TX("relay.open_chat") }));
  const why = () => !r ? (s.err ? emptyNode(s.err, () => rvsOpen(t)) : emptyNode(TX("relay.loading")))
    : !r.known ? emptyNode(TX("relay.none_title", { name: pc }), null, { more: [el("div", { class: "sup", text: TX("relay.none_hint") }), acts()] })
    : !r.supported ? emptyNode(TX("relay.settings_old", { pc }), null, { more: [acts()] })
    : s.err || rvsSilent(r) ? emptyNode(s.err || TX("relay.project_silent", { pc }), () => rvsAsk(t))
    : emptyNode(TX("relay.settings_asking", { pc }));
  const bad = s.fail || (v && (s.err || (rvsSilent(r) && !s.out ? TX("relay.project_silent", { pc }) : "")));
  const head = [
    el("div", { class: "rv-head rvs-head" }, el("span", { class: "rv-n", text: TX("relay.settings_of", { pc }) }), v ? el("span", { class: "sup", text: TX("relay.updated", { when: prjAgo(v.at) }) }) : null,
      el("button", { class: "btn text sm", type: "button", "data-k": "relay-leave", onclick: () => relayLeave(), text: TX("relay.back_here") })),
    s.out ? el("div", { class: "note", role: "status", text: TX("relay.write_sent", { pc }) }) : null,
    bad ? el("div", { class: "note err", role: "alert", text: bad }) : null,
    v ? null : why()];
  return {
    pc, v, head: head.filter(Boolean),
    put: async (key, value) => !(await rvsPut(t, key, value)).error,
    // The sender of putModel (20-models.js): a refusal is thrown the way api() throws one, so the confirm for a costly switch is the same.
    putModel: async body => {
      const res = await rvsPut(t, "model", body);
      if (res.error) throw Object.assign(new Error(res.error), { data: res.force ? { requires_force: true, context_tokens: res.force } : {} });
      return {};
    },
    modelItems: val => rvsModelItems(v, val),
    modelName: sel => (v.choices.find(c => c[0] === sel) || [])[1] || modelShort(sel),
    levels: sel => { const c = v.choices.find(x => x[0] === sel); return c ? v.levels[c[3]] || [] : []; },
  };
}
