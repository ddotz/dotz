/* ---------- run state: one line above the composer saying what this conversation's agent is doing ---------- */
// /api/state `runs` (hub/runstate.ts, derived from real hub state) carries {kind, reason, since, detail, todos} for the main
// conversation and every lane. The line always says one of 작업 중 / 답을 기다려요 / 쉬는 중 / 한도에 걸렸어요 / 오류로 멈췄어요 /
// 멈춤 / 끝났어요. An idle conversation with plan tasks left names the reason (no button): the owner's complaint was
// "todo는 남아있는데 아무것도 안하고 있을때 왜 안하는지 모르는 경우가 많음", so "쉬는 중" alone is never the answer.
const RUN_LABEL = { working: TX("common.status.working"), waiting: TX("misc.run.waiting"), idle: TX("home.word.resting"), limited: TX("misc.run.limited"), error: TX("misc.run.error_stop"), stopped: TX("common.status.stopped"), done: TX("misc.run.done") };
// When a pause ends, in KST, 24-hour, no seconds: "12:39까지" today, "11.13 12:39까지" on another day (kstShort: mm.dd, yy.mm.dd for another year).
const pauseUntilText = t => { const ms = Date.parse(t); return isNaN(ms) ? "" : TX("misc.run.until", { at: `${kstDay(ms) === kstDay(Date.now()) ? "" : `${kstShort(ms)} `}${REL_HM.format(ms)}` }); };
const RUN_DOT = { working: "pri", waiting: "warn", idle: "", limited: "warn", error: "err", stopped: "", done: "ok" };
// "답을 기다려요" only when the owner's answer is awaited (a question); work the agent handed off reads as its own progress and is not
// colored as needing him (owner 2026-10-28: "답을 기다려요" read as waiting on him; he picked "맡긴 작업 진행 중").
// recover: a background worker failed and the agent takes it up itself (hub/runstate.ts failedRun) - its progress, not a request to the owner.
const waitLabel = r => waitsOnOwner(r) ? RUN_LABEL.waiting : runQueued(r) ? TX("misc.run.queued") : r.reason === "recover" || r.reason === "resume" ? TX("misc.run.resuming") : TX("misc.run.work");
// standby: no question, but nothing moves until the owner writes (a [wait] report, hub/runstate.ts waitsForOwner).
const waitsOnOwner = r => r.kind === "waiting" && (r.reason === "ask" || r.reason === "standby");
// A conversation waiting on work it handed off is progressing: blue on every row that shows it, like this line. One whose turn or whose
// only worker is still queued has not started, so it is gray and counts as running nowhere; a session held by the limits is the same (S.lanes waiting).
// A session is keyed by its primary target in /api/state runs (hub/convsessions.ts primaryTarget): the quick chat's is web:quick.
const OPT_RUN = new Map(), LIVE_HINT = new Map(), optRunKey = t => (t === MAIN ? "main" : isQuickT(t) ? "web:quick" : t);
const optRunActive = t => { const k = optRunKey(t), e = OPT_RUN.get(k); if (!e) return null; if (Date.now() - e.at >= 8000) { clearTimeout(e.timer); OPT_RUN.delete(k); return null; } return e; };
function optRunStart(t) {
  if (!t || isFixedT(t) || isRelayT(t)) return;
  const k = optRunKey(t), prev = OPT_RUN.get(k); if (prev) clearTimeout(prev.timer);
  OPT_RUN.set(k, { at: Date.now(), timer: setTimeout(() => optRunClear(t), 8000) });
  if (typeof renderWorking === "function") renderWorking(); paintRunState();
}
function optRunClear(t, quiet = false) {
  if (!t) return;
  const k = optRunKey(t), prev = OPT_RUN.get(k); if (!prev) return;
  clearTimeout(prev.timer); OPT_RUN.delete(k);
  if (!quiet) { if (typeof renderWorking === "function") renderWorking(); paintRunState(); }
}
const liveHintOf = t => { const k = optRunKey(t), e = LIVE_HINT.get(k); if (!e) return ""; if (Date.now() - e.at >= 10000) { clearTimeout(e.timer); LIVE_HINT.delete(k); return ""; } return e.kind; };
function liveHintSet(t, kind) {
  if (!t || isFixedT(t) || isRelayT(t)) return;
  const k = optRunKey(t), prev = LIVE_HINT.get(k); if (prev) clearTimeout(prev.timer);
  LIVE_HINT.set(k, { kind, at: Date.now(), timer: setTimeout(() => { LIVE_HINT.delete(k); if (typeof renderWorking === "function") renderWorking(); paintRunState(); }, 10000) });
}
const liveHintReconcile = fetchAt => {
  for (const [k, e] of LIVE_HINT) if (e.at <= fetchAt) { clearTimeout(e.timer); LIVE_HINT.delete(k); }
  for (const [k, o] of OPT_RUN) {
    const r = S && S.runs && S.runs[k];
    if (o.at <= fetchAt && r && (r.kind === "working" || r.kind === "waiting" || r.kind === "limited" || r.kind === "error" || r.kind === "done")) {
      clearTimeout(o.timer); OPT_RUN.delete(k);
    }
  }
};
function runDeltaReconcile(runsPatch) {
  if (!runsPatch || typeof runsPatch !== "object") return;
  for (const [k, r] of Object.entries(runsPatch)) {
    const h = LIVE_HINT.get(k);
    if (h) { clearTimeout(h.timer); LIVE_HINT.delete(k); }
    const o = OPT_RUN.get(k);
    if (o && (!r || r.kind === "working" || r.kind === "waiting" || r.kind === "limited" || r.kind === "error" || r.kind === "done")) {
      clearTimeout(o.timer); OPT_RUN.delete(k);
    }
  }
}
function applyLiveRun(k, base) {
  const h = LIVE_HINT.get(k);
  if (h && Date.now() - h.at < 10000) {
    if (h.kind === "working" && (!base || base.kind !== "working")) return { ...(base || {}), kind: "working", detail: "", since: new Date(h.at).toISOString(), _opt: "live" };
    if (h.kind === "idle" && base && base.kind === "working") return { ...base, kind: "idle", reason: "", detail: "", _opt: "live" };
  }
  const o = OPT_RUN.get(k);
  return o && Date.now() - o.at < 8000 && (!base || (base.kind !== "working" && base.kind !== "limited")) ? { ...(base || {}), kind: "working", detail: TX("decision.pending.send"), since: "", _opt: "send" } : base;
}
const runOf = t => (isRelayT(t) ? relayRun(t) : applyLiveRun(optRunKey(t), (S && S.runs && S.runs[optRunKey(t)]) || null));
const runQueued = r => !!r && r.kind === "waiting" && (!!r.queued || r.reason === "capacity");
const laneQueued = t => ((S && S.lanes) || []).some(l => l.waiting && `lane:${l.name}` === t);
const runBusy = t => { const r = runOf(t); return !!r && r.kind === "waiting" && !waitsOnOwner(r) && !runQueued(r); };
// Anything still moving, seen or not: 06-subagents.js keeps the state fresh while one is, so no row or word is left behind when no event comes.
const runMoving = r => r.kind === "working" || (r.kind === "waiting" && !waitsOnOwner(r));
// The word and the tone of one conversation or session, the only place a row turns state into colour (the table in docs/ui-spec.md):
// blue runs or progresses, orange needs the owner or sits at a limit, red failed, gray rests or ended. The word differs for every tone, so colour never speaks alone.
function runStatus(t, status, ask) {
  const r = runOf(t);
  if (laneQueued(t)) return [TX("home.todo.queued"), ""];
  if (status === "working" || status === "starting") return [statusKo(status), "pri"];
  if (ask || (r && waitsOnOwner(r))) return [RUN_LABEL.waiting, "warn"];
  if (r && r.kind === "working") return [RUN_LABEL.working, "pri"];
  if (runQueued(r)) return [TX("home.todo.queued"), ""];
  if (runBusy(t)) return [TX("home.sys.running"), "pri"];
  if (status === "rate-limited" || (r && r.kind === "limited")) return [r && r.kind === "limited" && r.reason === "owner" ? (r.pauseCause === "billing" ? TX("misc.oe.why_billing") : TX("misc.oe.why_login")) : statusKo("rate-limited"), "warn"];
  if (r && r.kind === "error" && !r.cancelled) return [TX("misc.run.error"), "err"];
  if (r && r.kind === "done") return [TX("home.sys.done"), "ok"];
  return [statusKo(status), statusTone(status)];
}
const targetState = t => { const i = targetInfo(t); return i.alive ? runStatus(t, i.status, i.ask) : [TX("common.status.ended"), ""]; };
const RUN_MEMO = { sig: "" };
const runStateOf = () => {
  if (isRelayT(target)) return runOf(target);
  if (isFixedT(target) || isSettingsT(target)) return null;
  const runs = (S && S.runs) || {};
  if (isQuickT(target)) return runOf(target);
  if (isMailT(target)) return applyLiveRun(target, (typeof pqRuns === "function" && pqRuns(target)) || runs[target] || null);
  const useMain = !isLaneT(target) && (!isProjT(target) || projOnMain(target));
  const key = useMain && !runs[target] ? "main" : target;
  const base = runs[target] || (useMain ? runs.main : null) || null;
  return applyLiveRun(key, base);
};
// The only project that runs on main: one whose kind has no sessions of its own, known once GET /api/context is in.
const projOnMain = t => isProjT(t) && !!C && !(C.conversation_kinds || []).includes("ch");
// The gateway's clock, not this device's, so the elapsed time ticks every second between state refreshes (workNow, 06-subagents.js).
const runClock = () => (typeof workNow === "function" ? workNow() : Date.now());
function runSince(iso) {
  const d = runClock() - (Date.parse(iso) || 0);
  return !(d >= 0) ? "" : d < 60000 ? TX("home.ago.now") : d < 3600000 ? TX("home.dur.m", { n: Math.floor(d / 60000) }) : TX("home.dur.hm", { h: Math.floor(d / 3600000), m: Math.floor((d % 3600000) / 60000) });
}
function runText(r) {
  if (r._opt === "send") return TX("decision.pending.send");
  const label = RUN_LABEL[r.kind] || TX("settings.unknown"), left = r.todos ? TX("misc.run.todos_left", { n: r.todos }) : "";
  switch (r.kind) {
    case "working": return [label, r.detail, r.since ? runSince(r.since) : ""].filter(Boolean).join(" · ");
    case "waiting": return [waitLabel(r), r.reason === "later" ? "" : r.reason === "recover" && r.detail ? TX("misc.run.what_failed", { what: r.detail.split(" · ")[0] }) : r.detail, r.reason === "work" && r.since ? runSince(r.since) : "", left].filter(Boolean).join(" · ");
    case "idle": {
      const why = r.reason === "unfinished" ? TX("misc.run.unfinished") : r.reason === "interrupted" || r.reason === "unknown" ? TX("misc.run.interrupted") : "";
      return [label, left, why].filter(Boolean).join(" · ");
    }
    case "limited":
      if (r.reason === "owner" && r.pauseCause === "auth") return [TX("misc.oe.why_login"), TX("misc.run.login_needed")].join(" · ");
      if (r.reason === "owner") return [r.pauseCause === "billing" ? TX("misc.oe.why_billing") : TX("misc.oe.why_login"), pauseUntilText(r.detail) || TX("misc.run.resting")].join(" · ");
      return [label, pauseUntilText(r.detail) || TX("misc.run.resting")].join(" · ");
    case "error": return [r.reason === "work" ? (r.cancelled ? TX("home.sys.stopped") : TX("home.sys.failed")) : label, r.detail].filter(Boolean).join(" · ");
    case "stopped": return [label, r.reason === "owner" ? TX("misc.run.by_owner") : "", left].filter(Boolean).join(" · ");
    case "done": return [label, r.detail, r.since ? kstHM(r.since) : ""].filter(Boolean).join(" · ");
    default: return label;
  }
}
// The one thing the owner can do about that state, when there is one, for the conversation it is shown in: a background worker is
// stopped (중단) or handed over again (다시 맡기기) on its own; a session restarts itself, never the assistant; a mail conversation has no
// session to resume or restart; a feed (알림, 작업내역) gets nothing that stops or restarts anything. The other computer's worker is
// that computer's to act on, so its line offers no button here.
function runAction(r, t = target) {
  if (r.kind === "waiting" && r.reason === "ask") return { label: TX("misc.run.go_ask"), run: () => runAskGo() };
  if (isFixedT(t) || isRelayT(t)) return null;
  const peer = isMailT(t) && typeof pqPc === "function" && !!pqPc(t);
  if (r.work && !peer) {
    // 중단 is the send button itself while work runs (14-slash-commands.js renderWorking: send turns into stop), not a second button here.
    if (r.kind === "working" || (r.kind === "waiting" && (r.reason === "work" || r.reason === "recover"))) return null;
    if (r.kind === "error" && r.reason === "work") return { label: TX("home.wk.retry"), run: ev => workRetry(r.work, ev.currentTarget) };
  }
  // idle with tasks left only says why; no 계속하기 button (owner 2026-10-28: "계속하기 버튼 너무 거슬린다") - a message continues it.
  if (isLaneT(t)) return r.kind === "error" || r.kind === "stopped" ? { label: TX("misc.run.restart"), run: ev => runLaneRestart(laneOf(t), ev.currentTarget) } : null;
  if ((isMailT(t) || isQuickT(t)) && r.kind !== "limited" && !(S && Array.isArray(S.convs) && S.convs.some(c => c.target === t))) return null;
  if (r.kind === "limited" && r.reason === "owner" && r.pauseCause === "auth") return peer ? null : { label: TX("conv.nt.login_open"), run: ev => busy(ev.currentTarget, () => orchAuthOpen(r.pauseProvider || "")) };
  if (r.kind === "limited" || r.kind === "error") return { label: r.kind === "limited" ? TX("misc.retry_now") : TX("misc.retry"), run: ev => orchResume(ev.currentTarget, t) };
  if (isMailT(t) || isQuickT(t)) return null;
  if (r.kind === "stopped") return { label: TX("misc.run.restart"), run: ev => runRestart(ev.currentTarget, t) };
  return null;
}
// The live tag of a report: the conversation's state now. `of` is the session the report came from, else the open conversation.
const liveTone = of => {
  const r = of ? runOf(of) : runStateOf();
  return !r || runQueued(r) ? "" : runMoving(r) ? "run" : waitsOnOwner(r) ? "wait" : "";
};
// Only the newest message may carry one, so an older [run] and a finished, stopped or exited session show none. Called on every
// state paint and new message; nothing polls for it.
function syncLiveTags() {
  const all = tl.querySelectorAll(".bm"), last = all[all.length - 1];
  for (const n of tl.querySelectorAll(".bm[data-live-tone]")) {
    const tone = n === last ? liveTone(n.dataset.liveOf) : "";
    if ((n.dataset.liveShown || "") === tone) continue;
    n.dataset.liveShown = tone;
    const root = n.querySelector(":scope > .md"), old = root.querySelector(".st-tag:not(.claim-tag)"), p = old && old.parentNode;
    if (old) old.remove();
    if (p && p !== root && !p.textContent.trim()) p.remove();
    toneLead(root, tone);
  }
  // The gateway's live status of a turn that has ended, and a session's last progress note, also of a session that is gone.
  if ((runStateOf() || (S && isLaneT(target))) && liveTone() !== "run") for (const t of tl.querySelectorAll(".lv .st-tag")) t.remove();
}
function paintRunState(fromTick = false) {
  if (!fromTick) syncLiveTags();
  const box = $("#runstate");
  if (!box) return;
  const r = runStateOf();
  box.hidden = !r;
  $("#composer").classList.toggle("rs-on", !!r);
  if (!r) { RUN_MEMO.sig = ""; RUN_MEMO.tx = ""; return; }
  const sig = JSON.stringify([target, r]), act = runAction(r);
  const nextText = runText(r);
  if (RUN_MEMO.sig !== sig) {
    RUN_MEMO.sig = sig;
    RUN_MEMO.tx = nextText;
    const state = `${r.kind}|${r.reason || ""}`, swap = RUN_MEMO.t === target && !!RUN_MEMO.state && RUN_MEMO.state !== state;
    RUN_MEMO.t = target; RUN_MEMO.state = state;
    const paint = () => {
    const mine = r.kind === "error" && r.cancelled;
    $("#runstate-dot").className = `dot ${r.kind === "waiting" && !waitsOnOwner(r) ? "pri" : mine ? "" : RUN_DOT[r.kind] || ""}`.trim();
    box.classList.toggle("warn", waitsOnOwner(r) || r.kind === "limited");
    box.classList.toggle("err", r.kind === "error" && !mine);
    const b = $("#runstate-act");
    b.hidden = !act;
    b.dataset.kind = r.kind;
    if (act) { b.textContent = act.label; b.onclick = act.run; }
    $("#runstate-tx").textContent = nextText;
    };
    if (swap) motionSwap(box, paint); else paint();
  } else if (RUN_MEMO.tx !== nextText) {
    RUN_MEMO.tx = nextText;
    $("#runstate-tx").textContent = nextText;
  }
  if (r.kind === "limited" && Date.parse(r.detail) <= runClock() && Date.now() - (RUN_MEMO.asked || 0) >= 4500) { RUN_MEMO.asked = Date.now(); scheduleState(); }
}
setInterval(() => { if (!document.hidden) paintRunState(true); }, 5000);

// 질문으로 가기: the open question for this conversation. The card docked above the composer first: a session's own [ask] is docked
// there and has no notice (hub/notices.ts laneTone), so a notice-only lookup said 질문을 찾지 못했어요 under a visible question.
// Then the decision sheet of its notice.
async function runAskGo() {
  const box = $("#dcard");
  if (DC.cur && DC.cur.t === target && box && !box.hidden) {
    if (dcFolded(DC.cur.t)) { dcUnfold(DC.cur.t); paintDecision(); }
    box.scrollIntoView({ block: "nearest" });
    const row = $(".dc-row:not(:disabled), .dc-note, .dc-act:not(:disabled)", box);
    (row || box).focus({ preventScroll: true });
    return;
  }
  if (!NT.loaded) await loadNotices();
  const d = ntDecisions().find(n => {
    const to = n.decision && n.decision.to;
    return to === target || (target === MAIN && (to === "main" || String(to).startsWith("auth:")));
  });
  if (d) return noticeOpenId(d.id);
  toast(TX("misc.run.ask_missing"));
}
const runRestart = (btn, t = "") => busy(btn, async () => {
  await api("/api/orchestrator/restart", "POST", t ? { target: t } : {});
  toast(TX("misc.run.restarting"));
  scheduleState();
});
// 다시 시작 (a session that stopped or failed): that session's own restart, the same as its ⋯ menu on 홈 (08-home.js).
const runLaneRestart = (name, btn) => busy(btn, async () => {
  await api(`/api/lanes/${enc(name)}/restart`, "POST", {});
  toast(TX("misc.run.restarting"));
  scheduleState();
});
