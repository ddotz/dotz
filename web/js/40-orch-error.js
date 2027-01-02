/* ---------- paused bot: the composer's small status line ---------- */
// The bot that answers this conversation is paused (status "rate-limited"; pauseKind "owner" = the provider wants a login or payment): one line above the
// composer says so, with the computer's name. A conversation of another computer reads that computer's status from the monitoring snapshot (hub/peer-monitor.ts).
function paintPause() {
  const box = $("#pausenote");
  if (!box) return;
  let o = null, name = "";
  const pc = isLaneT(target) ? null : pqPc(target);
  if (!isLaneT(target)) {
    const v = pc && PQ.list.find(x => x.url === pc.url);
    if (pc) { o = v && v.items && v.items.orchestrator; name = pc.name; }
    else { o = S && S.orchestrator; name = pqSelf(); }
  }
  const cr = !isLaneT(target) && !pc && typeof runOf === "function" ? runOf(target) : null;
  const convLimited = !!cr && cr.kind === "limited";
  const paused = (!!o && o.status === "rate-limited") || convLimited;
  box.hidden = !paused;
  if (!paused) { box.dataset.sig = ""; return; }
  const pk = !pc && convLimited ? (cr.reason === "owner" ? "owner" : "rate") : (o && o.status === "rate-limited" ? o.pauseKind : "");
  const cause = !pc && convLimited ? (cr.pauseCause || "") : (o && o.status === "rate-limited" ? o.pauseCause || "" : "");
  const prov = !pc && convLimited ? (cr.pauseProvider || "") : (o && o.status === "rate-limited" ? o.pauseProvider || "" : "");
  const sig = `${target}|${name}|${pk}|${cause}|${prov}|${!!pc}`;
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  const isAuth = pk === "owner" && cause === "auth";
  const why = pk === "owner" && cause === "billing" ? TX("misc.oe.why_billing") : pk === "owner" ? TX("misc.oe.why_login") : TX("misc.oe.why_limit");
  const btn = pc ? null : isAuth
    ? el("button", { class: "btn text pn-go", type: "button", onclick: ev => busy(ev.currentTarget, () => orchAuthOpen(prov)) }, TX("conv.nt.login_open"))
    : el("button", { class: "btn text pn-go", type: "button", onclick: ev => orchResume(ev.currentTarget, target) }, TX("misc.retry_now"));
  clear(box).append(el("span", { text: TX(name ? "misc.oe.paused_named" : "misc.oe.paused", { name, why }) }), btn);
}
async function orchAuthOpen(prov) {
  if (prov && typeof ntLoginOpen === "function") await ntLoginOpen(prov);
  else go("accounts", prov || "");
  toast(TX("misc.oe.login_required"));
}
const orchResume = (btn, t = "") => busy(btn, async () => {
  const r = await api("/api/orchestrator/resume", "POST", t ? { target: t } : {});
  if (r && r.needs_login) return orchAuthOpen(r.provider || "");
  toast(TX("misc.oe.resuming"));
  refreshState();
});

/* ---------- orchestrator error banner ---------- */
// The automatic retries gave up (hub/orch-error.ts): one banner above every view (chat and home) with the plain reason, since when,
// and the same restart as `/restart orchestrator`. It clears when the next state shows the error gone.
function paintOrchError() {
  const e = S && S.orchestrator && S.orchestrator.error, box = $("#oerr");
  box.hidden = !e;
  if (!e) return;
  clear($("#oerr-tx")).append(el("b", { text: TX("misc.oe.stopped", { bot: botName }) }), ` · ${noticeKo(String(e.text ?? ""), NK)} · ${TX("misc.oe.since", { at: kstHM(e.since) })}`);
  box.title = e.raw || "";
  $("#oerr-btn").onclick = ev => orchResume(ev.currentTarget);
}
