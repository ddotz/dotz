/* ---------- data: load history, take live events ---------- */
// 알림 / 작업 기록: a post edited in place (update_key, e.g. a lane's worklog line) is one message, its newest version.
const keyedOut = e => e.kind === "out" && !!e.update_key;
function dedupKeyed(s) {
  const last = new Map();
  for (const e of s.msgs) if (keyedOut(e)) last.set(e.update_key, e);
  s.msgs = s.msgs.filter(e => !keyedOut(e) || last.get(e.update_key) === e);
}
// The live version of a keyed post replaces the older one; returns the replaced event (so its unread mark is not counted twice).
function keyedReplace(s, e) {
  if (!keyedOut(e)) return null;
  const i = s.msgs.findIndex(o => o !== e && keyedOut(o) && o.update_key === e.update_key);
  return i < 0 ? null : s.msgs.splice(i, 1)[0];
}
function ingestMsg(e) {
  const t = eventTarget(e);
  if (!t) return;
  const s = ts(t), k = msgKey(e);
  if (s.mk.has(k)) return;
  s.mk.add(k); s.msgs.push(e);
  const was = isFixedT(t) ? keyedReplace(s, e) : null;
  const dropped = s.msgs.length > 400 ? s.msgs.shift() : null;
  if (dropped) s.mk.delete(msgKey(dropped));
  if (isRestart(e)) paintRestartBanner();
  convNote(e, t, was);
  if (e.cid && t !== target && typeof optSendDrop === "function") optSendDrop(e.cid);
  if (e.kind === "delivery") {
    if (e.state === "received" || e.state === "steered" || e.state === "resumed") {
      if (typeof optRunClear === "function") optRunClear(t, true);
      if (typeof liveHintSet === "function") liveHintSet(t, "working");
      if (t === target) { if (typeof renderWorking === "function") renderWorking(); if (typeof paintRunState === "function") paintRunState(); }
    } else if (typeof optRunClear === "function") optRunClear(t);
  } else if (e.kind === "out" && !e.update_key && !e.system && typeof optRunClear === "function") optRunClear(t);
  if (t === target && s.hLoaded && CV.full) {
    chatPush({ m: e });
    if (LOG_VIEW && ownerish(e)) termPush(ownerAct(e));
    if (TL_RENDER.ready && TL_RENDER.target === t) {
      if (was || (TL_RENDER.lastTs && e.ts < TL_RENDER.lastTs)) tlResetState();
      else {
        if (dropped && TL_RENDER.msgObjs[0] === dropped) { TL_RENDER.msgObjs.shift(); TL_RENDER.msgSigs.shift(); }
        TL_RENDER.msgObjs.push(e); TL_RENDER.msgSigs.push(tlMsgSig(e));
        if (!TL_RENDER.lastTs || e.ts > TL_RENDER.lastTs) TL_RENDER.lastTs = e.ts;
      }
    }
  }
  if (t === target && e.kind !== "delivery") paintDecision();
  if (isLaneT(t) && isLaneReport(e) && LP[t.slice(5)]) laneRefresh(LP[t.slice(5)]);
  if (chatAnswer(t, e) && !quietReply(s, e)) noteDone(t, e.ts, true);
}
// The main chat's and a project's finished turn is the orchestrator's answer stored in that chat (not a progress note), never the
// turn's end: a turn can end with nothing sent yet (answer deferred to a background worker, keepalive, a worker's wake-up run;
// owner 2026-10-21: the toast came before any message). A lane's finished turn stays its turn_end (its report has its own toast).
const chatAnswer = (t, e) => !isLaneT(t) && !isFixedT(t) && e.kind === "out" && e.source === "orchestrator" && !e.update_key;
// The orchestrator's first answer after a choice-button answer (an owner message with picks / decision, hub/intake.ts) is a quiet reply: no
// "답을 마쳤어요" toast and no unseen mark (hub/notices.ts answerReply keeps push and the notice list quiet the same way). One that asks or fails still counts.
function quietReply(s, e) {
  const tone = parseTone(String(e.text ?? "")).tone;
  if (tone === "ask" || tone === "fail") return false;
  for (let k = s.msgs.lastIndexOf(e) - 1; k >= 0; k--) {
    const p = s.msgs[k];
    if (OWNER.has(p.kind)) return !!((p.picks && p.picks.length) || p.decision);
    if (p.kind === "out" && !p.update_key && p.source === "orchestrator") return false;
  }
  return false;
}
// The orchestrator's activity is also the log of every loaded project target; a project's 대화 shows only its messages,
// since the same process also works for the main chat and other channels.
function ingestAct(a) {
  if (a.type === "text" && isLaterText(a.text)) return;   // the orchestrator's [later] turn end is no chat line
  const own = targetOfSource(a.source);
  for (const t of own === MAIN ? [MAIN, ...Object.keys(TS).filter(isProjT)] : [own]) {
    const s = ts(t), k = actKey(a);
    if (s.ak.has(k)) continue;
    s.ak.add(k); s.acts.push(a);
    const dropped = s.acts.length > s.cap ? s.acts.shift() : null;
    if (dropped) s.ak.delete(actKey(dropped));
    if (t === target && s.aLoaded && CV.full) {
      if (!isProjT(t)) chatPush({ a });
      if (LOG_VIEW) termPush(a);
      if (TL_RENDER.ready && TL_RENDER.target === t) {
        if (TL_RENDER.lastTs && a.ts < TL_RENDER.lastTs) tlResetState();
        else {
          if (dropped && TL_RENDER.actObjs[0] === dropped) {
            TL_RENDER.actObjs.shift();
            TL_RENDER.actSigs.shift();
          }
          TL_RENDER.actObjs.push(a);
          TL_RENDER.actSigs.push(tlActSig(a));
          if (!TL_RENDER.lastTs || a.ts > TL_RENDER.lastTs) TL_RENDER.lastTs = a.ts;
        }
      }
    }
  }
}
// What the store already holds for a conversation: it is drawn at once and refreshed behind it, so coming back to one never blanks it.
const hasCached = s => s.msgs.length > 0 || s.acts.length > 0;
// quiet: a repeated read (a peer's conversation, 34-peer-monitoring.js; a refresh behind a drawn conversation) redraws only when it brought something new.
// What the drawn stretch of a conversation holds: a quiet refresh that leaves it alone needs no redraw.
const chatTail = s => `${s.msgs.filter(e => e.ts >= CV.low).length}|${s.acts.filter(a => a.ts >= CV.low).length}`;
// One read of a conversation at a time (targetKey, 02-basic-markdown.js latest): a call while one is out reads again when it ends, so it sees what came before it.
const targetKey = t => `target:${t}`;
async function loadTarget(t, quiet, incremental = false) {
  if (isRelayT(t)) return relayLoad(t, quiet);
  const s = ts(t), before = chatTail(s), beforeActs = s.acts.filter(a => a.ts >= CV.low).length, settles = s.settles;
  const res = await latest(targetKey(t), () => targetRead(t, s, incremental));
  snapSoon(t);
  if (t !== target) return;
  if (res && res.inc && quiet && CV.placed && CV.full && s.settles === settles && s.acts.filter(a => a.ts >= CV.low).length === beforeActs) {
    for (const e of res.added) {
      chatPush({ m: e }); if (LOG_VIEW && ownerish(e)) termPush(ownerAct(e));
      if (TL_RENDER.ready && TL_RENDER.target === t) { TL_RENDER.msgObjs.push(e); TL_RENDER.msgSigs.push(tlMsgSig(e)); if (!TL_RENDER.lastTs || e.ts > TL_RENDER.lastTs) TL_RENDER.lastTs = e.ts; }
    }
    if (res.added.length) { paintDecision(); paintRunState(); }
    if (s.msgs[0] && s.msgs[0].ts < CV.low) cvFrom(CV.low);
    cvDrawn(chatSig(s));
  } else if (!quiet || !CV.placed || s.settles !== settles || chatTail(s) !== before) renderAll();
  else if (CV.full) { if (s.msgs[0] && s.msgs[0].ts < CV.low) cvFrom(CV.low); cvDrawn(chatSig(s)); }
  if (current === "chat" && typeof spProactiveSoon === "function") spProactiveSoon(t);
}
async function targetRead(t, s, incremental = false) {
  const settle = (kind, got) => { if (snapSettle(s, kind, got)) s.settles = (s.settles || 0) + 1; };
  const canInc = incremental && s.hLoaded && s.msgs.length > 0 && !(s.seed && s.seed.msgs) && !isFixedT(t) && !s.gaps.size;
  const lastTs = canInc ? s.msgs.at(-1).ts : "";
  let inc = false, added = [];
  const pushAll = (got, collect) => {
    const cids = new Set(s.msgs.map(m => m.cid).filter(Boolean));
    let ordered = true;
    for (const e of got) {
      if (e.cid && typeof optSendDrop === "function") optSendDrop(e.cid);
      const k = msgKey(e);
      if (s.mk.has(k) || (e.cid && cids.has(e.cid))) continue;
      s.mk.add(k); if (e.cid) cids.add(e.cid); s.msgs.push(e);
      if (collect) { added.push(e); if (e.ts < lastTs) ordered = false; }
    }
    return ordered;
  };
  const applyFull = r => {
    const got = r.events || [], full = got.length >= 150;
    workRowsOf(got); settle("msgs", got); if (!s.hLoaded || !s.msgs.length || !got.length || s.msgs[0].ts >= got[0].ts) s.hmore = full;
    const top = s.msgs.at(-1)?.ts;
    if (full && top && got[0].ts > top) s.gaps.add(top);
    pushAll(got, false); s.msgs.sort(byTs); if (isFixedT(t)) dedupKeyed(s); s.herr = false;
  };
  const readHist = async () => {
    if (canInc) {
      const r = await api(`/api/history?target=${enc(t)}&limit=150&after=${enc(lastTs)}`), got = r.events || [];
      if (r.next || got.length >= 150) return applyFull(await api(`/api/history?target=${enc(t)}&limit=150`));
      workRowsOf(got);
      if (pushAll(got, true)) inc = true; else { s.msgs.sort(byTs); added = []; }
      s.herr = false; return;
    }
    applyFull(await api(`/api/history?target=${enc(t)}&limit=150`));
  };
  await Promise.all([
    readHist().catch(() => { s.herr = true; }),
    isRowT(t) || isMailT(t) ? null : api(`/api/activity?source=${enc(sourceOf(t))}&limit=300`).then(r => { settle("acts", r.items || []); s.ahist = !!r.history; s.amore = !!r.more; for (const a of r.items || []) { const k = actKey(a); if (!s.ak.has(k) && !(a.type === "text" && isLaterText(a.text))) { s.ak.add(k); s.acts.push(a); } } s.acts.sort(byTs); }, () => {}),
  ]);
  s.hLoaded = s.aLoaded = true;
  if (typeof optSendReconcile === "function") optSendReconcile(t);
  if (t === MAIN) paintRestartBanner();
  { const te = isLaneT(t) ? s.acts.findLast(a => a.type === "turn_end") : s.msgs.findLast(e => chatAnswer(t, e) && !quietReply(s, e)); if (te) noteDone(t, te.ts, false); }
  return { inc, added };
}
async function ensureMsg(t, at) {
  const s = ts(t);
  if (at && !s.msgs.some(e => e.ts === at) && (!s.msgs.length || at >= s.msgs[0].ts)) await loadTarget(t);
}
let resyncAt = 0;
const resyncRecent = (ms = 400) => Date.now() - resyncAt < ms;
function resync() {
  const now = Date.now();
  if (now - resyncAt < 400) return;
  resyncAt = now;
  refreshState();
  tsStale(target);
  loadTarget(target, hasCached(ts(target)), true); loadSubs(); loadQueue(); convLoad();
  if (typeof spListLoad === "function" && current === "spaces") spListLoad();
  if (typeof spDetailLoad === "function" && current === "space" && typeof SP !== "undefined" && SP && SP.cur) spDetailLoad(SP.cur);
  if (typeof spSideSyncChanged === "function" && current === "chat" && typeof SPS !== "undefined" && SPS && SPS.id && typeof canvasPane !== "undefined" && canvasPane && !canvasPane.hidden) spSideSyncChanged(SPS.id, false);
  if (typeof netLoadAll === "function" && current === "network") netLoadAll(true);
}
// Older activity from the saved session transcript, 300 at a time, prepended while the scroll position stays put.
async function loadOlder() {
  const t = target, s = ts(t);
  if (!s.amore || s.older || !s.aLoaded || !s.acts.length) return;
  s.older = true;
  try {
    const r = await api(`/api/activity?source=${enc(sourceOf(t))}&limit=300&before=${enc(s.acts[0].ts)}`);
    const add = (r.items || []).filter(a => !s.ak.has(actKey(a)));
    for (const a of add) s.ak.add(actKey(a));
    s.acts = [...add, ...s.acts]; s.cap += add.length; s.amore = !!r.more && add.length > 0; s.ahist = true;
    if (t === target) {
      const th = term.scrollHeight - term.scrollTop, ch = timeline.scrollHeight - timeline.scrollTop;
      renderAll(true);
      term.scrollTop = term.scrollHeight - th; timeline.scrollTop = timeline.scrollHeight - ch;
    }
  } catch { toast(TX("chat.load.older_failed"), true); }
  finally { s.older = false; }
}
function prependOlderMsgs(add) {
  const frag = document.createDocumentFragment();
  let lastDay = "", prevWho = "", prevAt = 0;
  for (const e of add) {
    if (cleanRestart(e) || e.kind === "delivery" || e.kind === "notice" || e.kind === "notice_read") continue;
    const wake = wakeOf(e);
    const n = wake && wake.lead ? newGroup(wake).node : wake ? null : wlIs(e) ? wlNode(e) : dlMarks(msgNode(e), e);
    if (!n) continue;
    const d = kstDay(e.ts);
    if (d && d !== lastDay) { lastDay = d; frag.append(el("div", { class: "a-div", text: dayLabel(e.ts) })); prevWho = ""; }
    n.dataset.ts = e.ts;
    const who = speakerOf(e), at = Date.parse(e.ts) || 0;
    if (who && who === prevWho && at - prevAt < 600000 && !n.classList.contains("rep") && !n.classList.contains("alert")) n.classList.add("cont");
    prevWho = who; prevAt = at;
    frag.append(n);
  }
  const firstAfterTop = TL_TOP_NODE && TL_TOP_NODE.parentNode === tl ? TL_TOP_NODE.nextElementSibling : tl.firstElementChild;
  if (firstAfterTop && firstAfterTop.classList.contains("a-div") && lastDay && firstAfterTop.textContent === dayLabel(add[add.length - 1].ts)) {
    firstAfterTop.remove();
  }
  if (TL_TOP_NODE && TL_TOP_NODE.parentNode === tl) TL_TOP_NODE.after(frag);
  else tl.prepend(frag);
}
async function loadOlderMsgs(auto = false) {
  const t = target, s = ts(t);
  if (auto && t === target && CV.pin === "at") return;
  if (t === target && CV.from) chatWiden();
  if (!s.hmore || s.olderMsgs || !s.hLoaded || !s.msgs.length) return;
  s.olderMsgs = true;
  try {
    const pinned = t === target && CV.pin === "at" && CV.pinTs;
    if (t === target && !pinned) chatUnpin();
    const at = t === target ? chatAnchor() : null, ch = timeline.scrollHeight - timeline.scrollTop;
    const r = await api(`/api/history?target=${enc(t)}&limit=150&before=${enc(s.msgs[0].ts)}`);
    const add = (r.events || []).filter(e => !s.mk.has(msgKey(e)));
    for (const e of add) s.mk.add(msgKey(e));
    s.msgs = [...add, ...s.msgs]; s.hmore = (r.events || []).length >= 150 && add.length > 0;
    if (t === target && add.length) {
      const canFast = CV.full && !CV.from && tl.children.length > 1 && !LOG_VIEW && !isFixedT(t) && !isRelayT(t);
      if (canFast) {
        const prevH = timeline.scrollHeight, prevTop = timeline.scrollTop;
        prependOlderMsgs(add);
        paintOlderTop();
        if (pinned) chatPlace();
        else timeline.scrollTop = prevTop + (timeline.scrollHeight - prevH);
        cvRange("", s.msgs[0] ? s.msgs[0].ts : "");
        cvDrawn(chatSig(s));
        if (TL_RENDER.ready && TL_RENDER.target === t && !TL_RENDER.from) {
          TL_RENDER.msgObjs = add.concat(TL_RENDER.msgObjs);
          TL_RENDER.msgSigs = add.map(tlMsgSig).concat(TL_RENDER.msgSigs);
        } else tlResetState();
      } else {
        renderAll(true);
        if (pinned) chatPlace();
        else {
          const now = at && [...tl.querySelectorAll("[data-ts]")].find(m => m.dataset.ts === at.ts);
          if (now) timeline.scrollTop += now.getBoundingClientRect().top - timeline.getBoundingClientRect().top - at.off;
          else timeline.scrollTop = timeline.scrollHeight - ch;
        }
      }
      putChatStick(timeline.scrollTop + timeline.clientHeight >= timeline.scrollHeight - 40);
      $("#chat-jump").hidden = chatStick;
    }
  } catch { toast(TX("chat.load.conv_failed"), true); }
  finally { s.olderMsgs = false; if (t === target) paintOlderTop(); }
}
function mailSentDraw() {
  if (typeof mailSentPaint === "function") mailSentPaint();
  else if (current === "chat" && isMailT(target)) loadChunk("mail-sent").then(() => mailSentPaint(), e => console.warn(e));
}
function renderAll(keepScroll) { renderAll0(keepScroll); mailSentDraw(); mbReplyPaint(); paintDecision(); paintTodo(); paintWorkers(); paintRunState(); edgeFade(timeline); edgeFade(term); }
function edgeFade(t, top = t.scrollTop, ch = t.clientHeight, sh = t.scrollHeight) {
  const b = t.parentElement;
  const ft = top > 4, fb = top + ch < sh - 4;
  if (b.classList.contains("fade-t") !== ft) b.classList.toggle("fade-t", ft);
  if (b.classList.contains("fade-b") !== fb) b.classList.toggle("fade-b", fb);
}
// A long conversation draws its newest stretch only: what a row costs is mostly the layout of every row above it, and the owner reads the bottom or one
// message. Older rows of the store join when the view reaches the top (loadOlderMsgs) or a jump asks for one (chatShow). "" draws everything.
const CHAT_WINDOW = 50;
function chatFrom(s) {
  const M = s.msgs;
  if (s.whole || LOG_VIEW || M.length <= CHAT_WINDOW * 1.4) return "";   // the log view draws from the same loop and shows everything
  const edge = M.length - CHAT_WINDOW;
  const need = [CV.jump, CV.div, CV.pin === "at" ? CV.pinTs : "", SHELL_RESTORE && SHELL_RESTORE.key === target && SHELL_RESTORE.anchor ? SHELL_RESTORE.anchor.ts : ""].filter(Boolean).sort()[0];
  const at = need ? M.findIndex(m => m.ts >= need) : -1;
  const i = at >= 0 && at < edge ? at - 12 : edge;   // rows above a jump target keep the top of the view, which would widen (and redraw) it, out of sight
  return i > 0 ? M[i].ts : "";
}
// Every stored row, with the row at the top of the view staying where it is.
function chatWiden() {
  const s = ts(target), pinned = CV.pin === "at" && CV.pinTs, at = chatAnchor(), ch = timeline.scrollHeight - timeline.scrollTop;
  s.whole = true;
  if (!pinned) chatUnpin();
  renderAll(true);
  if (pinned) { chatPlace(); return; }
  const now = at && [...tl.querySelectorAll("[data-ts]")].find(m => m.dataset.ts === at.ts);
  if (now) timeline.scrollTop += now.getBoundingClientRect().top - timeline.getBoundingClientRect().top - at.off;
  else timeline.scrollTop = timeline.scrollHeight - ch;
}
// A page that may not touch what is stored (a quote's original, rpJump; a gap filled, chatFillGap), merged in one step. s.gaps holds the ts each stretch
// of the store ends on, but for the newest: the page joins every stretch it reaches (r.prev and r.next are its neighbours, so a stretch right next to
// it counts) and the rest stay apart. Only the page is held: the messages between are read when the owner asks (chatGapNode).
function chatMerge(s, r, after) {
  const got = r.events || [], from = after || r.prev || "", to = r.next || "\uffff", parts = [];
  if (!got.length && !after) return;
  let lo = "";
  for (const m of s.msgs) { lo ||= m.ts; if (s.gaps.has(m.ts)) { parts.push([lo, m.ts]); lo = ""; } }
  if (lo) parts.push([lo, s.msgs.at(-1).ts]);
  const apart = parts.filter(([a, b]) => a > to || b < from), joined = parts.filter(p => !apart.includes(p)).map(p => p[1]);
  const ends = [...apart.map(p => p[1]), [...joined, got.at(-1)?.ts || ""].sort().at(-1)].sort();
  s.gaps = new Set(ends.slice(0, -1));
  workRowsOf(got);
  const add = got.filter(e => !s.mk.has(msgKey(e)));
  for (const e of add) { s.mk.add(msgKey(e)); s.msgs.push(e); }
  s.msgs.sort(byTs); s.cap += add.length + s.gaps.size;
  if (isFixedT(s.t)) dedupKeyed(s);   // the store's own conversation: the page may have come back after the owner moved on
}
// The messages after a gap, one page at a time, with the top of the view staying where it is.
async function chatFillGap(after) {
  const t = target, s = ts(t);
  if (s.gapBusy) return;
  s.gapBusy = true;
  try {
    const r = await api(`/api/history?target=${enc(t)}&limit=150&after=${enc(after)}`);
    chatMerge(s, r, after);
    if (t === target) chatWiden();
  } catch { toast(TX("chat.load.conv_failed"), true); }
  finally { s.gapBusy = false; }
}
const chatGapNode = after => el("div", { class: "a-div msg-gap", role: "separator", "aria-label": TX("chat.gap.aria") },
  el("button", { class: "btn text", type: "button", text: TX("chat.gap.load"), onclick: () => chatFillGap(after) }));
// A jump to a stored message older than the drawn stretch.
function chatShow(at) {
  if (!CV.from || at >= CV.from) return;
  ts(target).whole = true;
  renderAll(true);
}
const TL_RENDER = {
  target: "",
  from: "",
  div: "",
  botName: "",
  gone: -1,
  gaps: "",
  ahist: false,
  amore: false,
  herr: false,
  logView: false,
  ready: false,
  lastTs: "",
  msgObjs: [],
  msgSigs: [],
  actObjs: [],
  actSigs: [],
};
const tlGapsSig = s => (s.gaps && s.gaps.size ? [...s.gaps].sort().join(",") : "");
const tlMsgSig = m => `${msgKey(m)}|${String(m.text ?? "").length}|${Array.isArray(m.files) ? m.files.length : 0}`;
const tlActSig = a => `${actKey(a)}|${String(a.text ?? "").length}|${a.is_error ? 1 : 0}`;
function tlResetState() {
  TL_RENDER.target = "";
  TL_RENDER.ready = false;
  TL_RENDER.lastTs = "";
  TL_RENDER.msgObjs = [];
  TL_RENDER.msgSigs = [];
  TL_RENDER.actObjs = [];
  TL_RENDER.actSigs = [];
}
function tlRecordState(s, from, curM, curA) {
  TL_RENDER.target = target;
  TL_RENDER.from = from;
  TL_RENDER.div = CV.div || "";
  TL_RENDER.botName = botName;
  TL_RENDER.gone = NT.gone.size;
  TL_RENDER.gaps = tlGapsSig(s);
  TL_RENDER.ahist = !!s.ahist;
  TL_RENDER.amore = !!s.amore;
  TL_RENDER.herr = !!s.herr;
  TL_RENDER.logView = !!LOG_VIEW;
  TL_RENDER.ready = true;
  TL_RENDER.msgObjs = curM.slice();
  TL_RENDER.msgSigs = curM.map(tlMsgSig);
  TL_RENDER.actObjs = curA.slice();
  TL_RENDER.actSigs = curA.map(tlActSig);
  const mLast = curM.length ? curM[curM.length - 1].ts : "";
  const aLast = curA.length ? curA[curA.length - 1].ts : "";
  TL_RENDER.lastTs = mLast >= aLast ? mLast : aLast;
}
function tlPrefixMatch(prevObjs, prevSigs, cur, sigOf) {
  if (cur.length < prevObjs.length) return false;
  for (let k = 0; k < prevObjs.length; k++) {
    if (cur[k] !== prevObjs[k] || sigOf(cur[k]) !== prevSigs[k]) return false;
  }
  return true;
}
function tlCanInc(s, from) {
  if (!TL_RENDER.ready || TL_RENDER.target !== target || isRelayT(target) || isSettingsT(target) || CS.empty) return false;
  const fixed = TL_TOP_NODE && TL_TOP_NODE.parentNode === tl ? 1 : 0;
  const tailOnly = tl.querySelectorAll(":scope > .opt-send, :scope > .qd, :scope > .bm.streaming").length;
  if (tl.children.length - fixed - tailOnly <= 0) return false;
  if (TL_RENDER.div !== (CV.div || "")) return false;
  if (TL_RENDER.botName !== botName || TL_RENDER.gone !== NT.gone.size) return false;
  if (TL_RENDER.gaps !== tlGapsSig(s)) return false;
  if (TL_RENDER.ahist !== !!s.ahist || TL_RENDER.herr !== !!s.herr || TL_RENDER.logView !== !!LOG_VIEW) return false;
  if (LOG_VIEW && TL_RENDER.amore !== !!s.amore) return false;
  if (TL_RENDER.from && (!from || from < TL_RENDER.from)) return false;
  return true;
}
function renderAll0(keepScroll) {
  if (current !== "chat") return;
  const s = ts(target);
  if (!keepScroll && chatReuse(s)) return;
  const ready = ((s.hLoaded && s.aLoaded) || hasCached(s)) && chatReady();
  const A = s.acts, M = s.msgs, first = A.length ? A[0].ts : null, from = ready ? chatFrom(s) : "";
  if (ready && tlCanInc(s, from)) {
    const useFrom = TL_RENDER.from;
    const rawA = useFrom ? A.findIndex(a => a.ts >= useFrom) : 0;
    const rawM = useFrom ? M.findIndex(m => m.ts >= useFrom) : 0;
    const curA = A.slice(rawA < 0 ? A.length : rawA);
    const curM = M.slice(rawM < 0 ? M.length : rawM);
    if (tlPrefixMatch(TL_RENDER.msgObjs, TL_RENDER.msgSigs, curM, tlMsgSig) && tlPrefixMatch(TL_RENDER.actObjs, TL_RENDER.actSigs, curA, tlActSig)) {
      const addM = curM.slice(TL_RENDER.msgObjs.length);
      const addA = curA.slice(TL_RENDER.actObjs.length);
      const tailOrdered = (!addM.length || !TL_RENDER.lastTs || addM[0].ts >= TL_RENDER.lastTs) && (!addA.length || !TL_RENDER.lastTs || addA[0].ts >= TL_RENDER.lastTs);
      if (tailOrdered) {
        const wasStick = chatStick;
        if (addM.length || addA.length) {
          let i = TL_RENDER.actObjs.length, j = TL_RENDER.msgObjs.length;
          while (i < curA.length || j < curM.length) {
            if (j < curM.length && (i >= curA.length || (curM[j].kind === "out" && curM[j].system ? curM[j].ts < curA[i].ts : curM[j].ts <= curA[i].ts))) {
              const m = curM[j++];
              chatPush({ m }, true);
              if (s.gaps.has(m.ts) && curM[j]?.ts !== m.ts) { tl.append(chatGapNode(m.ts)); csGroupDrop(); csBreak(); }
              if (LOG_VIEW && ownerish(m) && first && m.ts >= first) termPush(ownerAct(m), true);
            } else {
              const a = curA[i++];
              if (!isProjT(target) && !isFixedT(target)) chatPush({ a }, true);
              if (LOG_VIEW) termPush(a, true);
            }
          }
          tlRecordState(s, useFrom, curM, curA);
        }
        paintOlderTop();
        cvRange(useFrom, useFrom || (M[0] ? M[0].ts : ""));
        if (!keepScroll) {
          if (!CV.placed) { chatOpen(); if (LOG_VIEW) scrollTerm(true); }
          else if (CV.pin) chatPlace();
          else if ((addM.length || addA.length) && wasStick) { scrollChat(true); if (LOG_VIEW) scrollTerm(true); }
        } else if (!CV.full) cvKeep();
        markLive();
        if (typeof streamSyncTarget === "function") streamSyncTarget(target);
        if (typeof optSendPaint === "function") optSendPaint(tl, target);
        paintQueue(tl, target);
        cvDrawn(chatSig(s));
        return;
      }
    }
  }
  if (CV.full) { cvStash({ top: timeline.scrollTop, stick: chatStick }); }
  const lit = tl.querySelector(".nt-hl")?.closest("[data-ts]")?.dataset.ts;
  tlResetState();
  resetChat(); resetTerm();
  if (!ready) {
    csEmptySet(tl.appendChild(el("div", { class: "a-div", text: TX("common.loading") })));
    termNote(TX("common.loading"));
    return;
  }
  cvRange(from, from || (M[0] ? M[0].ts : ""));
  if (s.amore && A.length) term.append(el("button", { class: "btn text tmore", type: "button", onclick: () => loadOlder() }, TX("chat.older.more")));
  if (s.ahist && A.length && !from) { tl.append(el("div", { class: "a-div", text: TX("chat.history.divider") })); term.append(el("div", { class: "tdv", text: TX("chat.history.divider") })); }
  const rawA = from ? A.findIndex(a => a.ts >= from) : 0;
  const rawM = from ? M.findIndex(m => m.ts >= from) : 0;
  const startA = rawA < 0 ? A.length : rawA;
  const startM = rawM < 0 ? M.length : rawM;
  let i = startA, j = startM;
  while (i < A.length || j < M.length) {
    if (j < M.length && (i >= A.length || (M[j].kind === "out" && M[j].system ? M[j].ts < A[i].ts : M[j].ts <= A[i].ts))) {
      const m = M[j++];
      chatPush({ m }, true);
      if (s.gaps.has(m.ts) && M[j]?.ts !== m.ts) { tl.append(chatGapNode(m.ts)); csGroupDrop(); csBreak(); }
      if (LOG_VIEW && ownerish(m) && first && m.ts >= first) termPush(ownerAct(m), true);
    } else { const a = A[i++]; if (!isProjT(target) && !isFixedT(target)) chatPush({ a }, true); if (LOG_VIEW) termPush(a, true); }
  }
  if (isRelayT(target)) relayTail(s);
  if (tl.children.length <= 1) {
    csEmptySet(tl.appendChild(s.herr ? emptyNode(TX("chat.empty.load_failed"), () => loadTarget(target).catch(() => { /* the card says it failed again */ })) : el("div", {}, emptyNode(TX("chat.empty.none")), acctConnectRow())));
    if (!P && !s.herr) loadProviderData().then(() => current === "chat" && CS.empty && renderAll(true), () => {});
  } else if (!isRelayT(target)) {
    tlRecordState(s, from, M.slice(startM), A.slice(startA));
  }
  if (LOG_VIEW && !term.children.length) termNote(TX("chat.empty.no_activity"));
  if (lit) { const n = [...tl.querySelectorAll("[data-ts]")].find(m => m.dataset.ts === lit); if (n) ntFlash(n); }
  if (!keepScroll) { chatOpen(); if (LOG_VIEW) scrollTerm(true); } else cvKeep();
  markLive();
  if (typeof streamSyncTarget === "function") streamSyncTarget(target);
  if (typeof optSendPaint === "function") optSendPaint(tl, target);
  paintQueue(tl, target);
  cvDrawn(chatSig(s));
}
// Coming back to the conversation still in the timeline, with nothing new while it was away: the drawn rows stay (their images too) and only the place is set.
// Live changes skipped while hidden reach the store first, so its counts and newest times tell. An opening with a read divider or a pending draw redraws.
const chatSig = s => `${target}|${s.msgs.length}|${s.msgs.at(-1)?.ts}|${s.acts.length}|${s.acts.at(-1)?.ts}|${NT.gone.size}`;
function chatReuse(s) {
  if (!CV.key || CV.placed || CV.div || !chatReady() || CV.drawn !== chatSig(s)) return false;
  chatOpen();
  markLive();
  return true;
}
function onStreamEvent(e) {
  if (!e) return;
  if (e.kind === "text_delta" && typeof onStreamDelta === "function") onStreamDelta(e);
  else if (e.kind === "text_delta_end" && typeof onStreamDeltaEnd === "function") onStreamDeltaEnd(e);
}
function onActivity(a) {
  const t = targetOfSource(a.source);
  if (a.type === "turn_start") {
    if (typeof liveHintSet === "function") liveHintSet(t, "working");
    if (typeof optRunClear === "function") optRunClear(t, true);
    if (typeof renderWorking === "function") renderWorking();
    if (typeof paintRunState === "function") paintRunState();
    scheduleState(150);
  } else if (a.type === "turn_end") {
    if (typeof liveHintSet === "function") liveHintSet(t, "idle");
    if (typeof optRunClear === "function") optRunClear(t, true);
    if (typeof noteContextDue === "function") noteContextDue();
    if (typeof renderWorking === "function") renderWorking();
    if (typeof paintRunState === "function") paintRunState();
    scheduleState(150);
  } else if (a.type === "status" || a.type === "error" || (a.source === "orchestrator" && S && S.orchestrator && S.orchestrator.status !== "working")) scheduleState();
  ingestAct(a); todoActivity(a);
  if (a.type === "turn_end" && isLaneT(t)) noteDone(t, a.ts, true);
}

/* ---------- switching the target ---------- */
const DRAFT_KEY = t => `dotz-draft:${t}`;
let draftTimer = 0, draftDirty = null;
function flushDraft() {
  if (draftTimer) { clearTimeout(draftTimer); draftTimer = 0; }
  if (!draftDirty) return;
  const { t, v } = draftDirty;
  draftDirty = null;
  try { if (v) localStorage.setItem(DRAFT_KEY(t), v); else localStorage.removeItem(DRAFT_KEY(t)); } catch {}
}
function clearDraftPending(t) {
  if (draftDirty && draftDirty.t === t) {
    if (draftTimer) { clearTimeout(draftTimer); draftTimer = 0; }
    draftDirty = null;
  }
}
function saveDraft() {
  const t = target, v = ta.value;
  ts(t).draft = v;
  if (draftDirty && draftDirty.t !== t) flushDraft();
  draftDirty = { t, v };
  flushDraft();
}
function saveDraftSoon() {
  const t = target, v = ta.value;
  ts(t).draft = v;
  if (draftDirty && draftDirty.t !== t) flushDraft();
  draftDirty = { t, v };
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(flushDraft, 300);
}
addEventListener("pagehide", flushDraft);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushDraft(); });
function setTarget(t, nav) {   // nav: go() follows and stacks the entry itself (an item pressed); without it the conversation changes in place
  if (!validTarget(t) || t === target) return;
  saveDraft();
  ts(target).att = ATT;   // the files waiting in the composer stay with their conversation, like the typed text
  ts(target).pick = PICK;   // the picked elements stay with it too (15-picker.js)
  closeSheet();
  if (typeof canvasClose === "function" && $("#canvas") && !$("#canvas").hidden) canvasClose();
  if (typeof spSideSet === "function") spSideSet("", "");
  if (typeof visualSideClear === "function") visualSideClear();
  if (typeof syncCtxPill === "function") syncCtxPill();
  putTargetId(t);
  if (!isRelayT(t)) lsSet(TARGET_KEY, t);   // a relayed computer is entered by the address (#chat/relay:<adapter>:<key>), never restored from here
  if (!nav && (current === "chat" || current === "activity")) routeReplace(monCtx && current === "chat" ? `monitoring/c:${enc(t)}` : `${current}/${t}`);
  const s = ts(t);
  s.whole = false;
  convSync();
  markSeen();
  if (!s.draft) { try { s.draft = localStorage.getItem(DRAFT_KEY(target)) || ""; } catch {} }
  ta.value = s.draft; putAtt(s.att || atkLoad(t)); renderAtt(); pkAssign(s.pick || []); autosize(); updateHints();
  updateComposerMeta(); renderBars(); renderSubs(); renderWorking();
  renderAll();
  if (typeof streamSyncTarget === "function") streamSyncTarget(t);
  if (!(s.hLoaded && s.aLoaded)) loadTarget(t, hasCached(s));
  loadTodo(t);
  if (current === "chat" && typeof spProactiveSoon === "function") spProactiveSoon(t);
}
// 채팅 and its 터미널 view opening: the open conversation is placed and read unless it is loaded or loading already; a conversation
// opened inside 모니터링 (monCtx) also draws and refreshes 모니터링's list behind it (30-monitoring-route.js).
function chatEnter() {
  enterTarget(); if (!(ts(target).hLoaded && ts(target).aLoaded) && !latestOut(targetKey(target))) loadTarget(target, hasCached(ts(target)));
  if (monCtx) monEnter();
  if (current === "chat" && typeof spProactiveSoon === "function") spProactiveSoon(target);
}
// The routes behind a conversation (32-history-nav.js routeChain). One opened from 모니터링 (a mail of the 메일 list) returns to that item's list,
// on a wide screen too (owner 2026-10-27); on a phone the conversation list sits between 홈 and the conversation.
function convChain(hash) {
  if (monCtx) return MON.sel && !monChatIt() ? ["home", "monitoring", `monitoring/${enc(MON.sel)}`, hash] : ["home", "monitoring", hash];
  if (narrowChat() && pvShown()) return ["home", "chat/list", `chat/${target}`, hash];
  return narrowChat() ? (chatList ? ["home", hash] : ["home", "chat/list", hash]) : ["home", hash];
}
// go() opening 채팅: "chat/list" is the phone's chat list (the third element, which go() keeps in chatList); any other way in opens a conversation.
function chatAim(tgt) { if (tgt === "list") return ["chat", undefined, narrowChat()]; }
// 알림 / 작업 기록 have no terminal view; LOG_VIEW off: no log view at all. t is the conversation go() is about to open (setTarget).
function activityAim(tgt) { const t = tgt && validTarget(tgt) ? tgt : target; if (!LOG_VIEW || isRowT(t) || isRelayT(t)) return ["chat", tgt]; }
screenHooks("chat", { enter: chatEnter, chain: convChain, aim: chatAim });
screenHooks("activity", { enter: chatEnter, chain: convChain, aim: activityAim });
function enterTarget() {
  // Appending moves the node and a moved focused field loses its focus (and a phone its keyboard): the composer moves only when it is on the other view, and keeps the focus there.
  const view = $(current === "activity" ? "#v-activity" : "#v-chat"), typing = document.activeElement === ta;
  if ($("#composer").parentNode !== view) { view.append($("#composer")); if (typing) ta.focus({ preventScroll: true }); }
  markSeen();
  updateComposerMeta(); renderBars(); renderSubs(); renderWorking(); paintDecision();
  if (current === "chat") { if (!CV.placed) scrollChat(true); } else scrollTerm(true);
  if (SUBD) renderSubSheet();
  autosize();
  if (!matchMedia("(pointer: coarse)").matches && !document.querySelector("dialog[open]:not([data-leaving])")) ta.focus({ preventScroll: true });
}