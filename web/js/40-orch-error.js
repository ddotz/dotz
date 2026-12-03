/* ---------- paused bot: the composer's small status line ---------- */
// The bot that answers this conversation is paused (status "rate-limited"; pauseKind "owner" = the provider wants a login or payment): one line above the
// composer says so, with the computer's name. A conversation of another computer reads that computer's status from the monitoring snapshot (hub/peer-monitor.ts).
function paintPause() {
  const box = $("#pausenote");
  if (!box) return;
  let o = null, name = "";
  if (!isLaneT(target)) {
    const pc = pqPc(target), v = pc && PQ.list.find(x => x.url === pc.url);
    if (pc) { o = v && v.items && v.items.orchestrator; name = pc.name; }
    else { o = S && S.orchestrator; name = pqSelf(); }
  }
  const convLimited = !isLaneT(target) && !pqPc(target) && typeof runOf === "function" && (runOf(target) || {}).kind === "limited";
  const paused = (!!o && o.status === "rate-limited") || convLimited;
  box.hidden = !paused;
  if (!paused) { box.dataset.sig = ""; return; }
  const pk = o && o.status === "rate-limited" ? o.pauseKind : "";
  const sig = `${target}|${name}|${pk}|${!!pqPc(target)}`;
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  // 지금 다시 시도: this computer's bot only (a peer's is resumed on that computer); the pause ends and the held messages go in now.
  clear(box).append(el("span", { text: TX(name ? "misc.oe.paused_named" : "misc.oe.paused", { name, why: TX(pk === "owner" ? "misc.oe.why_login" : "misc.oe.why_limit") }) }),
    pqPc(target) ? null : el("button", { class: "btn text pn-go", type: "button", onclick: ev => orchResume(ev.currentTarget, target) }, TX("misc.retry_now")));
}
// 재개 (POST /api/orchestrator/resume, hub/orchestrator.ts resumeNow): the same for the paused line and the stopped banner.
const orchResume = (btn, t = "") => busy(btn, async () => {
  await api("/api/orchestrator/resume", "POST", t ? { target: t } : {});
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
