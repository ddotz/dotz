/* ---------- 답장 하나의 흐름: the one client of GET /api/reply/queue and POST /api/reply/act (hub/reply-actions.ts) ---------- */
// Every surface that shows a reply draws it with rqItemCard(item, opts) from the server's ReplyItem and acts on it with raAct: the card has no
// per-channel code, and the server says which buttons a failed or unsure send gets. The `reply` event updates one item and swaps a replaced
// card in place (99-boot.js). opts: { bare (no head or original), lead (this card's 보내기 is the filled one), after (called once a send or a drop went through),
// parts (a mail draft's own parts from its notice, 10-reply-card.js rqMailParts, in place of the item's), cls, attrs, tail (nodes at the head's end), sure (asked before 보내기),
// send (the surface sends the item itself: 빠른 처리 moves on before the answer), open (the card first shows whole: the original open with a mail's remote pictures on, the
// body unfolded; 빠른 처리) }. A comment reply with its mail also offers each part alone (답글만·메일만 보내기).
// The card's buttons are 보내기 · 고치기 · 보내지 않기. 고치기 (`fix` here) opens one panel that posts the server's two changing actions (hub/reply-actions.ts ActInput): `edit`
// saves the owner's own text as written, `revise` has the model rewrite from an instruction. A changing action never sends: only `send`, `retry` and `resolve` do, and each
// of those carries the hash of the version its card showed. RA.fix holds what is being changed in an open panel (raFixOpen); `edit` carries the hash the panel opened on.
// RA.asked: the line to the AI of a revise the panel posted, kept until the revise ends: its `next` forgets it, its `why` opens the panel again with it.
// RA.nodes: every card of a ref on screen, a set of registrations per ref (raReg).
// loaded: the first read came back; min: how many waiting items make the 답장 대기 head offer 빠른 처리 and the app filter (the queue's triageMin);
// err: the last failed read, kept for 답장 대기's 다시 시도.
const RA = { items: new Map(), fallback: new Map(), loaded: false, min: 1, err: null, busy: new Map(), linking: new Set(), confirming: new Set(), checking: new Set(), fail: new Map(), fix: new Map(), asked: new Map(), answered: new Map(), nodes: new Map(), t: 0, ticking: false };
const raChecking = ref => RA.checking.has(ref);
const raPendingAction = ref => RA.busy.get(ref) || "";
const raHasVisibleNode = ref => [...(RA.nodes.get(ref) || [])].some(r => r.node && r.node.isConnected && r.node.offsetParent !== null);
const raLiveItem = item => (!item ? null : !item.pc ? RA.items.get(item.ref) || item : raPeerItems().find(i => i.ref === item.ref && i.pc && i.pc.url === item.pc.url) || item);
function raUndoToast(item, msg) {
  const latest = raLiveItem(item);
  if (latest && latest.send && latest.send.state === "undo" && typeof toast === "function") {
    toast(msg, false, { label: TX("common.undo"), onclick: () => raAct(latest, "undo") }, 10000);
  }
}
const raErrKo = s => {
  const t = String(s || "").trim();
  if (!t) return "";
  return typeof noticeKo === "function" ? noticeKo(t, { ...(typeof NK !== "undefined" ? NK : {}), error: true }) : t;
};
function raUndoBarNode(undos, cls = "") {
  if (!undos || !undos.length) return null;
  return el("div", { class: `rq-undo-bar${cls ? ` ${cls}` : ""}` }, ...undos.map(it => {
    const who = (it.original && (rqWho(it.original.who) || it.original.who)) || rqRcptName(it.draft && it.draft.to) || it.label || "";
    const app = it.label || (typeof rqAppName === "function" ? rqAppName(it.app) : "");
    const f = RA.fail.get(it.ref);
    return el("div", { class: "rq-undo-item", "data-ref": it.ref },
      el("span", { class: "rq-undo-who", text: [who || app, app && who && app !== who ? app : ""].filter(Boolean).join(" · ") }),
      rqSendNode(it),
      f && f.text ? el("div", { class: "ra-lint err", role: "alert", text: raErrKo(f.why ? `${f.text} · ${f.why}` : f.text) }) : null);
  }));
}
async function raConfirm(ref, fn) {
  if (!ref || RA.confirming.has(ref) || RA.busy.has(ref)) return null;
  RA.confirming.add(ref);
  try { return await fn(); }
  finally { RA.confirming.delete(ref); }
}
function raNeedsConfirm(item, extra = {}) {
  const d = item && item.draft;
  if (!d) return false;
  const part = extra.part || "", st = item.ref && typeof DRF !== "undefined" ? DRF.st[item.ref] : null;
  const mst = d.mail && d.mail.ref && typeof DRF !== "undefined" ? DRF.st[d.mail.ref] : null;
  if (!extra.asIs && (rqIssuesDraft(d, part) || (part !== "mail" && st && Array.isArray(st.attachIssues) && st.attachIssues.length) || (part !== "reply" && mst && Array.isArray(mst.attachIssues) && mst.attachIssues.length))) return true;
  const needMain = part !== "mail" && (!!d.recipientWarning || !!d.warning || !!(d.attachments && d.attachments.length) || item.kind === "webmail" || (!!st && (st.tracked === false || (st.editable && !st.canAttach))));
  const needMail = part !== "reply" && !!d.mail && (!!d.mail.recipientWarning || !!d.mail.warning || !!(d.mail.attachments && d.mail.attachments.length) || (!!mst && (mst.tracked === false || (mst.editable && !mst.canAttach))));
  return needMain || needMail;
}
async function raSendArgs(item, extra = {}) {
  const d = item && item.draft;
  if (!d) return extra;
  const part = extra.part || "", st = item.ref && typeof DRF !== "undefined" ? DRF.st[item.ref] : null;
  const mst = d.mail && d.mail.ref && typeof DRF !== "undefined" ? DRF.st[d.mail.ref] : null;
  const dFull = { ...d, ref: item.ref, ...(part !== "mail" && st && Array.isArray(st.attachIssues) && st.attachIssues.length ? { attachIssues: st.attachIssues } : {}), ...(d.mail ? { mail: { ...d.mail, ...(part !== "reply" && mst && Array.isArray(mst.attachIssues) && mst.attachIssues.length ? { attachIssues: mst.attachIssues } : {}) } } : {}) };
  const iss = !extra.asIs ? rqIssuesDraft(dFull, part) : null;
  let asIs = !!extra.asIs;
  if (iss) {
    if (!(await rqAsIsAsk(iss))) return null;
    asIs = true;
  }
  if (typeof drfSure === "function") {
    const ok = await drfSure(dFull, item.conv, { part, mail: item.kind === "mail" || item.kind === "webmail" });
    if (!ok) return null;
  }
  return { ...extra, ...(asIs ? { asIs: true } : {}) };
}
function raSyncUi() {
  if (typeof monDirty === "function") monDirty(true);
  if (typeof monAttnSoon === "function") monAttnSoon();
  if (typeof homeSoon === "function") homeSoon();
  if (typeof hubRepaint === "function") hubRepaint(false);
  if (typeof rqSheetPaint === "function") rqSheetPaint();
  if (typeof rqSyncCountsNow === "function") rqSyncCountsNow();
}
function raKeep(it) { if (!RA.items.has(it.ref) && !it.pc) RA.items.set(it.ref, it); }   // a queue item this computer's list has not read yet (30-replies.js)
const raRowsKeep = rows => Object.fromEntries(Object.entries(rows || {}).map(([r, x]) => [r, { recv: x.recv, remove: x.files.remove, library: x.files.add.filter(a => a.library) }]));
const raRowsBack = kept => Object.fromEntries(Object.entries(kept && typeof kept === "object" ? kept : {}).map(([r, x]) => [r, { recv: x && typeof x.recv === "object" && x.recv ? x.recv : {}, files: { remove: Array.isArray(x && x.remove) ? x.remove : [], add: Array.isArray(x && x.library) ? x.library : [] } }]));
const raPicked = f => [...new Set([...Object.values(f.rows || {}).flatMap(x => x.files.add.filter(a => a.file).map(a => a.name)), ...(f.repick || [])])];
for (const [ref, s] of Object.entries(keptMap("ra-fix", () => Object.fromEntries([...RA.fix].map(([r, f]) => [r, { part: f.part, text: f.text, subject: f.subject, note: f.note, hash: f.hash, rows: raRowsKeep(f.rows), repick: raPicked(f) }]))))) RA.fix.set(ref, { ...s, rows: raRowsBack(s.rows), repick: Array.isArray(s.repick) ? s.repick : [] });

// The read is api()'s (02-basic-markdown.js latest): every caller gets a queue read that started after its call, and reads never land out of order.
async function raLoad() {
  try {
    const r = await api("/api/reply/queue", "GET", undefined, CARD_WAIT_MS);
    RA.items = new Map((r.items || []).map(i => [i.ref, i]));
    for (const ref of RA.fallback.keys()) if (RA.items.has(ref)) RA.fallback.delete(ref);
    for (const [ref, hash] of RA.answered) { const it = RA.items.get(ref); if (!it || it.draft.hash !== hash || it.draft.state !== "pending") RA.answered.delete(ref); }
    if (Number(r.triageMin) > 0) RA.min = Number(r.triageMin);
    if (!RA.loaded) for (const ref of RA.fix.keys()) if ((RA.items.get(ref) || { draft: {} }).draft.state !== "pending") RA.fix.delete(ref);   // a panel kept over a reload whose draft no longer waits
    RA.err = null;
    RA.loaded = true;
  } catch (e) { RA.err = e; }   // the next event or open reads it again; what was shown stays
  for (const ref of [...RA.nodes.keys()]) raPaint(ref, undefined, true);
  paintDecision();   // a send approval the queue now holds leaves the dock for its card (10-decision-card.js dcQueued)
  if (typeof crvSchedule === "function") crvSchedule();
  raSyncUi();
}
const raSoon = () => { clearTimeout(RA.t); RA.t = setTimeout(raLoad, 300); };
function raCardNotice(n) {
  const d = n.decision && n.decision.draft;
  if ([...RA.items.values()].some(i => i.kind === "card" && i.notice === n.id) || (ntOpenDec(n) && d && d.ref && !RA.items.has(d.ref))) rqSoon();
}

const raFixNew = () => ({ part: "reply", text: {}, subject: {}, note: "", rows: {}, repick: [] });
const raWriting = () => [...RA.fix].some(([ref, st]) => !RA.loaded || RA.items.has(ref) || !!st.note.trim() || ["text", "subject"].some(k => Object.entries(st[k]).some(([p, v]) => v != null && v.trim() !== String(st.was?.[k]?.[p] ?? "").trim())));
// A revise made elsewhere replaced the draft a panel is open on: what the owner typed goes on to the new draft (the parts he changed, his line to the AI) with a line
// saying so, on the new draft's hash; the parts he left alone open on the new text. Nothing typed: the panel closes with the draft it was open on.
function raFixMove(ref, next) {
  const st = RA.fix.get(ref), old = RA.items.get(ref);
  RA.fix.delete(ref);
  if (!st || !old) return;
  const d = old.draft, was = { text: { reply: d.text, mail: d.mail ? d.mail.text : "" }, subject: { reply: d.subject || "", mail: d.mail ? d.mail.subject || "" : "" } };
  const typed = k => Object.fromEntries(Object.entries(st[k]).filter(([p, v]) => v != null && v.trim() !== String(was[k][p] ?? "").trim()));
  const text = typed("text"), subject = typed("subject");
  if (!Object.keys(text).length && !Object.keys(subject).length && !st.note.trim()) return;
  RA.fix.set(next, { ...raFixNew(), part: st.part, text, subject, note: st.note });
  RA.fail.set(next, { text: TX("reply.fix.moved") });
}

// The reply event: one item changed (its draft, its send) or was replaced by a revise (`next`); a card shown anywhere follows at once.
function raLive(e) {
  if (!e || !e.ref) return;
  if (e.item || e.next || e.send) RA.answered.delete(e.ref);
  const fresh = !!e.item && !RA.items.has(e.item.ref);
  if (e.item) RA.items.set(e.item.ref, e.item);
  const it = RA.items.get(e.ref);
  if (e.send && it) it.send = e.send;
  if (e.why) RA.fail.set(e.ref, { text: raErrKo(e.why) });
  if (e.why && RA.asked.has(e.ref)) { RA.fix.set(e.ref, { ...(RA.fix.get(e.ref) || raFixNew()), ...RA.asked.get(e.ref) }); RA.asked.delete(e.ref); }   // the revise failed: its line is back in the panel
  if (e.next) { RA.asked.delete(e.ref); raFixMove(e.ref, e.next); }
  if (e.next && RA.nodes.has(e.ref)) {
    const regs = RA.nodes.get(e.ref);
    RA.nodes.delete(e.ref);
    RA.nodes.set(e.next, new Set([...(RA.nodes.get(e.next) || []), ...regs]));
    if (typeof tqLive === "function") tqLive(e);
    if (RA.items.has(e.next)) raPaint(e.next, e.ref); else raSoon();
    raSyncUi();
    return;
  }
  if (!it && !e.item) raSoon();
  raPaint(e.ref, undefined, true);
  if (fresh) paintDecision();   // a draft the queue did not hold yet: its question leaves the dock (10-decision-card.js dcQueued)
  if (typeof tqLive === "function") tqLive(e);
  if (typeof crvSchedule === "function") crvSchedule();
  raSyncUi();
}
const raOther = d => ({ reply: d.text, mail: d.mail ? d.mail.text : "" });
async function raSeen(item) {
  if (!item.pc) { await raLoad(); return { now: RA.items.get(item.ref) }; }
  await pqLoad();
  const p = PQ.list.find(x => x && x.url === item.pc.url), q = p && p.online && !p.stale && p.items && p.items.reply;
  return q ? { now: (q.items || []).find(i => i.ref === item.ref) } : null;
}
const raOtherNode = (f, st) => {
  const t = f && f.other && f.other[st.part];
  return t != null && t.trim() !== st.text[st.part].trim() ? el("div", { class: "ra-other", "data-k": "fix-other" }, el("div", { class: "kk-rq", text: TX("reply.fix.other") }), el("div", { class: "ra-other-tx", text: t })) : null;
};

// One action on one item, posted once: a second press while it waits does nothing. A refusal stays on the card (422 keeps the typed text).
// An act that sends carries the hash of the version its card showed (item.draft.hash, the hub's approvalHash): the hub sends that version only. When the draft moved on
// meanwhile it answers 409 `changed` with the item as it is now: nothing went out, and the card is drawn again from that item with a line saying so.
async function raAct(item, action, args = {}) {
  const ref = item.ref, sends = action === "send" || action === "retry" || (action === "resolve" && args.as === "retry");
  const shiftsCount = sends || action === "drop" || action === "skip" || action === "forget" || action === "resolve" || action === "undo" || action === "restore";
  if (RA.busy.has(ref) || RA.linking.has(ref)) return false;
  if (sends && drfUploading({ ref, mail: item.draft.mail })) { RA.fail.set(ref, { text: TX("chat.send.uploading") }); raPaint(ref); return false; }
  RA.busy.set(ref, action);
  RA.fail.delete(ref);
  raPaint(ref);
  if (shiftsCount) raSyncUi();
  try {
    // Another computer's item runs there, through its own queue (hub/peer-monitor.ts "reply").
    const body = { ref, action, ...args, ...(sends && item.draft.hash ? { hash: item.draft.hash } : {}) };
    const r = item.pc ? await api(pqProxy(item.pc, "/api/peer/act"), "POST", { action: "reply", args: body }, CARD_WAIT_MS) : await api("/api/reply/act", "POST", body, CARD_WAIT_MS);
    if (item.pc) {
      if (typeof pqReplyPatch === "function") pqReplyPatch(item.pc, ref, r && r.item, action === "forget");
      if (typeof pqSoon === "function") pqSoon();
    } else if (r && r.item) {
      const prev = RA.items.get(ref);
      RA.items.set(ref, prev && prev.notice !== undefined && r.item.notice === undefined ? { ...r.item, notice: prev.notice } : r.item);
    } else if (action === "forget") {
      const prev = RA.items.get(ref);
      if (prev && prev.send) { const { send: _, ...rest } = prev; RA.items.set(ref, rest); }
    } else if (item.kind === "card" && (sends || action === "drop")) RA.answered.set(ref, item.draft.hash);
    if (action === "skip") toast(TX("decision.skipped"), false, { label: TX("common.undo"), onclick: () => raAct(item, "restore", { reopen: true }) });
    if (shiftsCount) raSyncUi();
    return true;
  } catch (e) {
    const d = (e && e.data) || {};
    if (d.code === "changed") {
      drForget(ref); if (item.draft.mail) drForget(item.draft.mail.ref);
      if (d.item) {
        if (item.pc && typeof pqReplyPatch === "function") pqReplyPatch(item.pc, ref, d.item, false);
        else if (!item.pc) RA.items.set(ref, { ...RA.items.get(ref), ...d.item });
      }
      RA.fail.set(ref, { text: TX(action === "edit" ? "reply.fix.changed" : "reply.changed"), code: "changed", ...(action === "edit" && d.item ? { other: raOther(d.item.draft) } : {}) });
      return false;
    }
    // No status: the answer never came back (Safari "Load failed", a phone switching networks), yet the hub may have taken the action.
    // The queue read again says which: an item that left the waiting state was handled, so the card follows it and is not a failure. 되돌리기 is the exception: it went
    // through only when the send is gone (none, or failed); a window that closed meanwhile means the mail went, and that is said, never taken for success.
    if (e && !e.status) {
      const seen = await raSeen(item), now = seen && seen.now, st = i => (i.send ? i.send.state : "");
      const oldHash = (item.draft && item.draft.hash) || item.hash || "", nowHash = now ? ((now.draft && now.draft.hash) || now.hash || "") : "";
      if (seen) {
        if (action === "undo") {
          if (now && (!now.send || now.send.state === "failed")) return true;
        } else if (!sends) {
          if (!now || now.draft.state !== item.draft.state || st(now) !== st(item) || now.draft.text !== item.draft.text || nowHash !== oldHash || (action === "revise" && !!now.draft.revising && !item.draft.revising)) return true;
        } else {
          const cur = now ? st(now) : "", prev = st(item), sendOk = cur === "undo" || cur === "queued" || cur === "sending" || cur === "sent";
          if (now && nowHash !== oldHash && !sendOk) {
            drForget(ref); if (item.draft.mail) drForget(item.draft.mail.ref);
            RA.fail.set(ref, { text: TX("reply.changed"), code: "changed" });
            return false;
          }
          const curTry = (now && now.send && (now.send.attempts || now.send.attempt)) || 0, prevTry = (item.send && (item.send.attempts || item.send.attempt)) || 0;
          const newTry = !!(now && now.send && (curTry > prevTry || now.send.at !== (item.send && item.send.at)));
          if (!now || (sendOk && (cur !== prev || newTry))) return true;
          if ((cur === "failed" || cur === "unsure") && (cur !== prev || newTry || (now.send.reason && now.send.reason.code) !== (item.send && item.send.reason && item.send.reason.code))) {
            const why = (now.send.reason && now.send.reason.text) || "";
            RA.fail.set(ref, { text: cur === "unsure" ? TX("reply.unsure") : TX("reply.failed", { why }) });
            return false;
          }
        }
      }
      RA.fail.set(ref, { text: TX(action === "undo" ? "reply.undo_net" : sends ? "reply.act_net" : "reply.act_net_change") });
      return false;
    }
    RA.fail.set(ref, { text: raErrKo(d.error) || TX("reply.act_fail"), why: Array.isArray(d.lint) ? d.lint.map(raErrKo).filter(Boolean).join(" · ") : "" });
    return false;
  } finally {
    RA.busy.delete(ref);
    raPaint(ref);
    if (typeof crvSchedule === "function") crvSchedule();
    if (shiftsCount) raSyncUi();
  }
}

/** The items a surface lists: "waiting" (a pending draft with no send), "attention" (a failed or unsure send), or every one. */
const raItems = filter => [...RA.items.values(), ...raPeerItems()].filter(i => (filter === "waiting" ? i.draft.state === "pending" && !i.send : filter === "attention" ? i.send && (i.send.state === "failed" || i.send.state === "unsure") : true));
// The other computers' queues (their snapshot's `reply` part), each item carrying its computer.
const raPeerItems = () => PQ.list.filter(p => p && p.items && p.items.reply).flatMap(p => (p.items.reply.items || []).map(i => ({ ...i, pc: pqPcOf(p) })));
const raCounts = () => {
  const all = [...RA.items.values(), ...raPeerItems()], st = s => all.filter(i => i.send && i.send.state === s).length;
  return { waiting: raItems("waiting").length, failed: st("failed"), unsure: st("unsure"), sending: st("undo") + st("queued") + st("sending") };
};

// Every card of a ref drawn again in its own place; the field that had the focus keeps it, caret included. A card that left the page is forgotten, the others all follow
// (the node drawn in a card's place registered itself). live: the repaint comes from an event or a reload, not from the owner's own press: a card he is typing in then
// waits until he leaves the field, so the field under his keyboard is never replaced (01-core.js paintKeep says why).
function raPaint(ref, was, live) {
  const regs = RA.nodes.get(ref), it = RA.items.get(ref) || RA.fallback.get(ref) || raPeerItems().find(i => i.ref === ref);
  if (was) RA.nodes.delete(was);
  if (!regs || !it) return;
  for (const reg of [...regs]) {
    if (!reg.node.isConnected) { regs.delete(reg); continue; }
    if ([...regs].some(r => r.node !== reg.node && r.node.contains(reg.node))) continue;   // a card inside another registration (a 30-triage.js row) is drawn with it
    const at = document.activeElement, mine = reg.node.contains(at);
    if (live && mine && at === typingIn()) { if (!reg.held) { reg.held = true; at.addEventListener("focusout", () => afterTap(() => raPaint(ref)), { once: true }); } continue; }
    const k = mine ? at.getAttribute("data-k") : null, caret = k && at.selectionStart != null ? [at.selectionStart, at.selectionEnd] : null;
    const next = reg.make ? reg.make(it) : rqItemCard(it, reg.opts);
    reg.node.replaceWith(next);
    regs.delete(reg);
    const f = k ? next.querySelector(`[data-k="${k}"]`) : null;
    if (f) { f.focus(); if (caret && f.setSelectionRange) f.setSelectionRange(...caret); }
  }
  if (!regs.size && RA.nodes.get(ref) === regs) RA.nodes.delete(ref);
}

// One node has one registration, the last one made for it: rqItemCard registers its card with its opts, and a surface that draws the card through its own maker
// (30-monitoring.js, 30-triage.js) or a block waiting for the queue to know its ref (raInline) registers the same node again with `make`.
function raReg(ref, reg) {
  const s = RA.nodes.get(ref) || new Set();
  for (const r of s) if (r.node === reg.node) s.delete(r);
  RA.nodes.set(ref, s.add(reg));
}

// The undo window counts down in place: one timer for every card that shows one, stopped when none does.
function raTick() {
  const left = [...document.querySelectorAll(".rq-send.undo [data-until]")];
  if (!left.length) { RA.ticking = false; return; }
  RA.ticking = true;
  for (const n of left) n.textContent = TX("reply.undo_in", { n: Math.max(0, Math.ceil((Number(n.dataset.until) - Date.now()) / 1000)) });
  setTimeout(raTick, 1000);
}

function raCloseOverlays() {
  while (typeof FS !== "undefined" && FS.length) {
    const prev = FS.length;
    FS[FS.length - 1].close(false);
    if (FS.length >= prev) break;
  }
  if (typeof RQ !== "undefined" && RQ.sheet) RQ.sheet.close(false);
}

function raRelogin(item) {
  raCloseOverlays();
  const n = item && item.notice && typeof ntById === "function" ? ntById(item.notice) : null;
  const loginId = n && typeof ntLoginOf === "function" ? ntLoginOf(n) : "";
  if (loginId && typeof ntLoginOpen === "function") { ntLoginOpen(loginId); return; }
  const app = (item && item.app) || "mail";
  go("monitoring", item && item.pc ? `p:${item.pc.url}|i:${app}` : `i:${app}`);
}

function raOpenChannel(item) {
  raCloseOverlays();
  if (!item) { go("monitoring"); return; }
  const conv = String(item.conv || ""), pc = item.pc;
  if (item.kind === "kakao") {
    const m = /^kakao:(.+)$/.exec(conv), chatId = m ? m[1] : "";
    if (chatId && typeof kkWantOpen === "function") kkWantOpen(chatId);
    go("monitoring", pc ? `p:${pc.url}|${KK_KEY}` : KK_KEY);
    if (chatId) {
      if (typeof loadChunk === "function") loadChunk("kakao").then(() => { if (typeof kkWantOpen === "function") kkWantOpen(chatId); if (typeof kkOpen === "function") kkOpen(chatId); });
      else if (typeof kkOpen === "function") kkOpen(chatId);
    }
    return;
  }
  if (item.kind === "comment") {
    go("monitoring", pc ? `p:${pc.url}|i:${item.app}` : `i:${item.app}`);
    if (typeof cmOpenMatch === "function") cmOpenMatch(item);
    return;
  }
  if (item.kind === "mail" || item.kind === "webmail") {
    const hasMail = typeof MAILS !== "undefined" && MAILS.has(conv);
    const orphan = /^mail:(?:indi(?:-dm)?:|compose-)/.test(conv);
    const unsure = !!(item.send && item.send.state === "unsure");
    if (!unsure && !orphan && hasMail && typeof validTarget === "function" && validTarget(conv)) {
      if (pc && typeof pqBind === "function") pqBind(conv, pc, `p:${pc.url}|i:${item.app || "mail"}`);
      go("monitoring", `c:${conv}`);
    } else {
      const app = item.app || "mail";
      const dest = pc ? `p:${pc.url}|i:${app}` : (typeof mxKeyOf === "function" ? mxKeyOf(app) : `i:${app}`);
      const acct = item.app && item.app !== "mail" ? item.app : "all";
      const rawTo = String((item.draft && item.draft.to) || "").trim();
      const addrMatch = /([^\s<>@,]+@[^\s<>@,]+\.[^\s<>@,]+)/.exec(rawTo);
      const addr = addrMatch ? addrMatch[1] : rawTo.split(/\s*,\s*/)[0].trim();
      if (unsure && !pc && item.ref) api(`/api/reply/check-sent?ref=${enc(item.ref)}`).catch(() => { /* optional server check: sent mailbox opens either way */ });
      go("monitoring", pc ? dest : `${dest}/${enc(acct)}/all`);
      if (typeof monMailFilter === "function") monMailFilter("sent");
      if (typeof monMailQ === "function") monMailQ(addr);
      if (typeof monDirty === "function") monDirty();
      if (addrMatch && item.kind !== "webmail") {
        const gmailUrl = `https://mail.google.com/mail/u/0/#search/${enc(`in:sent to:${addrMatch[1]}`)}`;
        toast(TX("reply.mail_sent_search", { to: addrMatch[1] }), false, { label: TX("reply.open_gmail_sent"), onclick: () => window.open(gmailUrl, "_blank", "noopener,noreferrer") });
      } else if (addrMatch) {
        toast(TX("reply.mail_sent_search", { to: addrMatch[1] }));
      } else {
        toast(TX("reply.mail_sent_open"));
      }
    }
    return;
  }
  if (typeof validTarget === "function" && validTarget(conv)) {
    if (typeof monOwned === "function" && monOwned(conv)) go("monitoring", `c:${conv}`);
    else go("chat", conv);
    return;
  }
  go("monitoring");
}

/** The foot of a card whose send the queue holds: the countdown with 되돌리기, sending, sent, or the cause with the server's buttons. A failed send offers 다시 보내기
 *  (그래도 보내기 where the server lists `send_as_is`, the attachment or recipient check having refused it: that one sends it as it is, despite the finding) · 고치기 · 보내지 않기. */
function rqSendNode(item) {
  const s = item.send, busy = RA.busy.has(item.ref), btn = (k, text, fn, cls = "btn text sm") => el("button", { class: cls, type: "button", "data-k": k, disabled: busy, text, onclick: fn });
  if (s.state === "undo") {
    const left = el("span", { "data-until": String(s.until), text: TX("reply.undo_in", { n: Math.max(0, Math.ceil((s.until - Date.now()) / 1000)) }) });
    if (!RA.ticking) { RA.ticking = true; setTimeout(raTick, 1000); }
    return el("div", { class: "rq-send undo", role: "status" }, left, btn("undo", TX("common.undo"), () => raAct(item, "undo")));
  }
  if (s.state === "queued" && s.slow) {
    const acts = [raCanFix(item) ? btn("fix", TX("decision.fix"), () => raFixOpen(item)) : null, item.can.drop ? btn("drop", TX("decision.drop"), () => raAct(item, "drop")) : null].filter(Boolean);
    return el("div", { class: "rq-send sending slow", role: "status" }, el("span", { text: TX("reply.slow") }), ...(acts.length ? [el("div", { class: "dr-act dr-row rq-acts" }, ...acts)] : []));
  }
  if (s.state === "queued" || s.state === "sending") return el("div", { class: "rq-send sending", role: "status", text: TX("reply.sending") });
  if (s.state === "sent") return s.how === "external" ? el("div", { class: "rq-sent", role: "status", "data-state": "external" }, icon("check"), el("span", { text: TX("triage.sent.external") }), s.at ? el("span", { class: "rq-sent-at", text: `· ${typeof rqWhen === "function" ? rqWhen(s.at) : TX("decision.just_now")}` }) : null) : rqSentNode();
  const why = raErrKo(s.reason ? s.reason.text : ""), has = k => (s.actions || []).includes(k);
  const forget = () => {
    raAct(item, "forget").then(ok => {
      if (!ok || RA.items.get(item.ref)?.send) return;
      const regs = RA.nodes.get(item.ref);
      if (!regs) return;
      for (const reg of [...regs]) { if (reg.node.isConnected) reg.node.remove(); regs.delete(reg); }
      if (!regs.size) RA.nodes.delete(item.ref);
    });
  };
  const close = () => btn("close", TX("common.close"), forget);
  if (s.state === "failed" && s.auto && s.safeToAuto) return el("div", { class: "rq-send failed auto", role: "status" }, el("span", { text: `${why} · ${TX("reply.auto_retry", { n: s.auto.attempt, max: s.auto.max })}` }), el("div", { class: "dr-act dr-row rq-acts" }, close()));
  if (s.state === "failed") {
    const mailClaim = !!(s.reason && s.reason.code === "mail_claim_unsent");
    const sendLbl = mailClaim && item.draft && item.draft.mail ? TX("reply.send_both") : TX("common.send");
    const goSend = extra => (raNeedsConfirm(item, extra) ? raConfirm(item.ref, () => raSendArgs(item, extra)).then(a => a && raAct(item, "send", a)) : raAct(item, "send", extra));
    const acts = has("retry") ? [btn("retry", TX("reply.retry"), () => raAct(item, "retry"), "btn tonal sm")] : has("send") ? [btn("send", sendLbl, () => goSend({}), "btn tonal sm")] : has("send-mail") ? [btn("send-mail", TX("reply.only_mail"), () => goSend({ part: "mail" }), "btn tonal sm")] : [];
    if (has("send_as_is")) acts.push(btn("send-as-is", mailClaim ? TX("reply.send_reply_only") : TX("decision.send_anyway"), () => raAct(item, "send", mailClaim ? { part: "reply", asIs: true } : { asIs: true }), acts.length ? "btn text sm" : "btn tonal sm"));
    if (has("relogin")) acts.push(btn("relogin", TX("home.ny.relogin"), () => raRelogin(item), acts.length ? "btn text sm" : "btn tonal sm"));
    if (has("open_channel")) acts.push(btn("open", TX("reply.check"), () => raOpenChannel(item)));
    if (has("pick_account")) acts.push(btn("pick-account", TX("reply.rcpt.account"), () => raFixOpen(item, { pickAccount: true })));
    if (raCanFix(item)) acts.push(btn("fix", TX("decision.fix"), () => raFixOpen(item)));
    if (item.can.drop) acts.push(btn("drop", TX("decision.drop"), () => raAct(item, "drop")));
    if (has("dismiss")) acts.push(btn("dismiss", TX("mail.remove"), forget));
    if (!acts.length || has("send-mail")) acts.push(close());
    return el("div", { class: "rq-send failed" }, el("div", { class: "rq-why", role: "alert", text: TX("reply.failed", { why }) }), el("div", { class: "dr-act dr-row rq-acts" }, ...acts));
  }
  const acts = [
    has("resolve_sent") ? btn("resolve-sent", TX("reply.went_out"), () => raAct(item, "resolve", { as: "sent" }), "btn tonal sm") : null,
    has("open_channel") ? btn("open", TX("reply.check"), () => raOpenChannel(item)) : null,
    has("resolve_retry") ? btn("resolve-retry", TX("reply.retry"), () => raAct(item, "resolve", { as: "retry" })) : null,
    has("send-mail") ? btn("send-mail", TX("reply.only_mail"), () => raAct(item, "send", { part: "mail" }), "btn tonal sm") : null,
    has("dismiss") ? btn("dismiss", TX("mail.remove"), forget) : null,
  ].filter(Boolean);
  return el("div", { class: "rq-send unsure" },
    el("div", { class: "rq-why warn", role: "alert", text: TX("reply.unsure") }), el("div", { class: "rq-sub2", text: `${why} · ${TX("reply.no_auto")}` }),
    ...(acts.length ? [el("div", { class: "dr-act dr-row rq-acts" }, ...acts)] : []));
}

// 고치기 opens the card's panel (once: a second call keeps what is being changed). What he changes is kept until 반영 or 닫기: the text and the subject per part (a comment
// reply that carries a mail has two), the line to the AI, and what he marks on the 받는이 and 첨부 rows of a mail draft (rows[its draft ref] = { recv, files }, the `stage`
// of 10-decision-card.js draftToNode and draftFilesNode).
const raCanFix = item => item.can.edit || item.can.revise;
function raFixOpen(item, opts = {}) {
  if (!RA.fix.has(item.ref)) RA.fix.set(item.ref, raFixNew());
  if (opts && opts.pickAccount) RA.fix.get(item.ref).pickAccount = true;
  raPaint(item.ref);
  if (typeof crvSchedule === "function") crvSchedule();
}
async function raPrepareFiles(ref, files) {
  const uploads = [];
  if (files.add.some(a => a.file)) {
    await drfHold(ref, async () => {
      for (const a of files.add) if (a.file && !a.uploaded) a.uploaded = await uploadFile(a.file);
    });
  }
  for (const a of files.add) if (a.uploaded) uploads.push(a.uploaded);
  const library = files.add.filter(a => a.library).map(a => a.library);
  const remove = files.remove.map(r => ({ at: r.at, name: r.name, ...(typeof r.size === "number" ? { size: r.size } : {}) }));
  return { ...(remove.length ? { remove } : {}), ...(library.length ? { library } : {}), ...(uploads.length ? { uploads } : {}) };
}
const RA_REPLY_REF = /^(?:R[A-Z2-7]{6}|D[a-z2-9]{6}|K[A-Z2-7]{4})$/;
const raDraftEditable = d => {
  if (!d || !d.ref) return false;
  const have = RA.items.get(d.ref);
  return have ? !!have.can.edit : RA_REPLY_REF.test(d.ref);
};
function raFallbackItem(d, o = {}) {
  const have = RA.items.get(d.ref);
  if (have) return have;
  const kind = d.toLabel === TX("chat.arg.target") || /^D/.test(d.ref) ? "comment" : /^K/.test(d.ref) ? "kakao" : "mail";
  const m = d.mail ? { ref: d.mail.ref || d.mail.id || "", to: d.mail.to || "", ...(Array.isArray(d.mail.cc) && d.mail.cc.length ? { cc: d.mail.cc } : {}), ...(d.mail.account ? { account: d.mail.account } : {}), ...(d.mail.accountHeld ? { accountHeld: true } : {}), ...(Array.isArray(d.mail.accounts) && d.mail.accounts.length ? { accounts: d.mail.accounts } : {}), ...(d.mail.subject ? { subject: d.mail.subject } : {}), text: d.mail.body || "", ...(Array.isArray(d.mail.attachments) ? { attachments: d.mail.attachments } : {}), ...(Array.isArray(d.mail.attachIssues) ? { attachIssues: d.mail.attachIssues } : {}), ...(d.mail.recipientWarning ? { recipientWarning: d.mail.recipientWarning } : {}) } : undefined;
  return { item: `${kind}:${d.ref}`, ref: d.ref, kind, app: kind, label: kind === "comment" ? TX("mon.cm.reply") : TX("common.mail"), conv: o.conv || "", ...(o.notice ? { notice: o.notice } : {}), ...(o.pc ? { pc: o.pc } : {}), at: Date.now(), can: { send: true, revise: true, edit: true, drop: true, restore: false }, draft: { state: "pending", toLabel: d.toLabel || TX("decision.to"), to: d.to || "", ...(Array.isArray(d.cc) && d.cc.length ? { cc: d.cc } : {}), ...(d.account ? { account: d.account } : {}), ...(d.accountHeld ? { accountHeld: true } : {}), ...(Array.isArray(d.accounts) && d.accounts.length ? { accounts: d.accounts } : {}), ...(d.recipientWarning ? { recipientWarning: d.recipientWarning } : {}), ...(d.subject ? { subject: d.subject } : {}), text: d.body || "", ...(Array.isArray(d.attachments) ? { attachments: d.attachments } : {}), ...(Array.isArray(d.attachIssues) ? { attachIssues: d.attachIssues } : {}), ...(m ? { mail: m } : {}), ...(o.hash || d.hash ? { hash: o.hash || d.hash } : {}) } };
}
function raInlineEditNode(d, o = {}) {
  const it = raFallbackItem(d, o);
  if (!RA.items.has(it.ref)) RA.fallback.set(it.ref, it);
  const st = RA.fix.get(it.ref) || raFixNew();
  if (o.onClose) st.onClose = o.onClose;
  RA.fix.set(it.ref, st);
  return rqItemCard(it, { bare: true, lead: true, ...(o.origKey ? { origKey: o.origKey } : {}) });
}
/** 고치기 (the panel): the draft's text as a field in the body's own place (답글 / 메일 choosing which part it shows), a mail's 제목 as a field and its 받는이 and 첨부 rows
 *  open in their own places, then one optional line to the AI, and 반영 · 닫기. 반영 checks the version first: it posts `edit` (with the hash the panel opened on) for
 *  each part whose text or subject changed, or, with only rows marked, reads the queue again and compares the hash; a draft that moved meanwhile is refused
 *  `changed` before any row is written (qa-clean-3 M3). Then the marked rows, then `revise` when the line is filled, so the AI works from the saved text; with nothing changed it is off. Nothing here can send, and 닫기 forgets every
 *  change, the rows' too. Cmd/Ctrl+Enter (Enter in the AI line) is 반영, Esc is 닫기; a refusal keeps what was typed, with its cause above the buttons.
 *  lead: 반영 is the filled control (this card's 보내기 is away while the panel is open); elsewhere another card holds it, so 반영 is tonal.
 *  Returns { body, foot, card (the card's own parts as fields and open rows), mail (draftMailNode's `fix`) }. */
function rqFixNodes(item, lead) {
  const ref = item.ref, d = item.draft, st = RA.fix.get(ref), f = RA.fail.get(ref), off = () => RA.busy.has(ref) || !!st.busy;
  st.hash ??= d.hash;   // the version the panel opened on: an `edit` over a draft that moved meanwhile is refused (409 changed)
  const parts = d.mail ? ["reply", "mail"] : ["reply"], mailKind = item.kind === "mail" || item.kind === "webmail", hand = item.can.edit;
  // The rows open only on a draft of this computer, and never while the queue holds a send of it (the server refuses a change then).
  const rowRef = !item.pc && hand && (!item.send || item.send.state === "failed" || item.send.slow) ? (mailKind ? ref : item.kind === "comment" && d.mail ? d.mail.ref : "") : "";
  const rows = rowRef ? (st.rows[rowRef] ||= { recv: {}, files: { remove: [], add: [] } }) : null;
  const again = (st.repick || []).filter(n => !(rows && rows.files.add.some(a => a.name === n)));
  const was = { text: { reply: d.text, mail: d.mail ? d.mail.text : "" }, subject: { reply: mailKind ? d.subject || "" : null, mail: d.mail ? d.mail.subject || "" : null } };
  for (const p of parts) {
    if (st.was && st.text[p] === st.was.text[p]) st.text[p] = was.text[p];
    if (st.was && st.subject[p] === st.was.subject[p]) st.subject[p] = was.subject[p];
    st.text[p] ??= was.text[p];
    st.subject[p] ??= was.subject[p];
  }
  st.was = was;
  const moved = (k, p) => was[k][p] !== null && st[k][p].trim() !== was[k][p].trim();
  const edits = () => (hand ? parts.filter(p => moved("text", p) || moved("subject", p)) : []);
  const marked = () => !!rows && Object.keys(rows.recv).length + rows.files.remove.length + rows.files.add.length > 0;
  // A card with no text of its own to edit (a hand-written card, hub/reply-actions.ts cardItem) has only the line to the AI: its empty text never holds 반영 back.
  const ready = () => {
    if (off()) return false;
    const todo = edits();
    if (hand && todo.some(p => !st.text[p].trim() || (was.subject[p] && !st.subject[p].trim()))) return false;
    return todo.length > 0 || !!st.note.trim() || marked();
  };
  const syncFixUi = () => { raPaint(ref); if (typeof crvSchedule === "function") crvSchedule(); };
  const close = () => { const onClose = st.onClose; RA.fix.delete(ref); RA.fallback.delete(ref); RA.fail.delete(ref); if (rowRef) drRowIdle(rowRef); syncFixUi(); if (onClose) onClose(); };
  const save = async () => {
    if (!ready()) return;
    const todo = edits(), change = st.note.trim(), hasRows = marked();
    if (todo.length || hasRows) {
      let filesPayload;
      if (hasRows && (rows.files.remove.length || rows.files.add.length)) {
        st.busy = true; RA.fail.delete(ref); syncFixUi();
        try { filesPayload = await raPrepareFiles(rowRef, rows.files); }
        catch (e) { st.busy = false; RA.fail.set(ref, { text: e instanceof TypeError ? TX("decision.err.offline_change") : raErrKo(e.message) }); syncFixUi(); return; }
        st.busy = false;
      }
      const editPart = p => ({ text: st.text[p].trim(), ...(moved("subject", p) ? { subject: st.subject[p].trim() } : {}), ...(d.mail ? { part: p } : {}) });
      const args = {
        ...(todo.length === 1 ? editPart(todo[0]) : todo.length > 1 ? { edits: todo.map(p => ({ part: p, text: st.text[p].trim(), ...(moved("subject", p) ? { subject: st.subject[p].trim() } : {}) })) } : {}),
        ...(hasRows && Object.keys(rows.recv).length ? { recipients: { ...rows.recv } } : {}),
        ...(filesPayload && Object.keys(filesPayload).length ? { files: filesPayload } : {}),
        ...(st.hash ? { hash: st.hash } : {}),
      };
      const ok = await raAct(item, "edit", args);
      st.hash = (RA.items.get(ref) || item).draft.hash;
      if (!ok) return;
      if (hasRows) {
        for (const k of Object.keys(rows.recv)) delete rows.recv[k];
        rows.files.remove.length = 0; rows.files.add.length = 0;
        drForget(rowRef);
      }
    }
    if (change) {
      RA.asked.set(ref, { note: change, part: st.part });
      if (!(await raAct(item, "revise", { change, ...(d.mail ? { part: st.part } : {}) }))) { RA.asked.delete(ref); return; }
    }
    close();
  };
  const go = el("button", { class: `btn${lead ? "" : " tonal"} sm`, type: "button", "data-k": "fix-apply", disabled: !ready(), text: TX("reply.fix.apply"), onclick: save });
  const sync = () => { go.disabled = !ready(); };
  // One field of the panel: `box[key]` is what it shows and writes.
  const field = (tag, k, box, key, attrs) => {
    const n = el(tag, { ...attrs, "data-k": k, "data-esc": "field", disabled: off(), oninput: () => { box[key] = n.value; sync(); }, onkeydown: ev => {
      if (imeKey(ev)) return;
      if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey || k === "fix-note")) { ev.preventDefault(); save(); }
      else if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); close(); }   // the sheet or pane around the card stays open
    } });
    n.value = box[key];
    return n;
  };
  const subject = p => (hand && was.subject[p] !== null ? field("input", "fix-subject", st.subject, p, { class: "ra-sub", type: "text", maxlength: "300", autocomplete: "off", placeholder: TX("decision.subject"), "aria-label": TX("decision.subject") }) : null);
  const note = item.can.revise ? field("input", "fix-note", st, "note", { class: "kk-rv", type: "text", maxlength: "500", autocomplete: "off", placeholder: TX("reply.fix.note_ph"), "aria-label": TX("reply.fix.note") }) : null;
  const seg = d.mail ? el("div", { class: "seg dr-seg", role: "group", "aria-label": TX("mon.cm.part") }, ...[["reply", TX("mon.cm.reply")], ["mail", TX("common.mail")]].map(([k, text]) =>
    el("button", { class: st.part === k ? "on" : "", type: "button", "data-k": `part-${k}`, "aria-pressed": String(st.part === k), disabled: off(), text, onclick: () => { st.part = k; syncFixUi(); } }))) : null;
  return { body: hand ? el("div", { class: "ra-editbox" }, seg, field("textarea", "fix-text", st.text, st.part, { class: "ra-edit", rows: "6", "aria-label": TX("reply.edit_label") })) : null,
    // The AI changes one part: with a mail riding along, the line names the part the switch shows.
    foot: el("div", { class: "rq-edit" }, hand ? null : seg,
      note ? el("div", { class: "kk-rq", text: d.mail ? TX("reply.fix.note_part", { part: st.part === "mail" ? TX("common.mail") : TX("mon.cm.reply") }) : TX("reply.fix.note") }) : null, note,
      raOtherNode(f, st),
      f ? el("div", { class: "ra-lint err", role: "alert", text: raErrKo(f.why || f.text) }) : null,
      again.length ? el("div", { class: "ra-lint", role: "status", "data-k": "fix-repick", text: TX("reply.fix.repick", { n: again.length, names: again.join(", ") }) }) : null,
      el("div", { class: "btns" }, go, el("button", { class: "btn text sm", type: "button", "data-k": "fix-close", disabled: off(), text: TX("common.close"), onclick: close }))),
    card: { ...(mailKind && hand ? { subject: subject("reply") } : {}),
      ...(rows && mailKind ? { recv: draftToNode({ ref, toLabel: d.toLabel, to: d.to, cc: d.cc, account: d.account, accountHeld: d.accountHeld, accounts: d.accounts, hash: d.hash }, { t: item.conv, edit: true, always: true, stage: rows.recv, onstage: sync, pickAccount: !!st.pickAccount }),
        attach: draftFilesNode({ ref, toLabel: d.toLabel, attachments: d.attachments }, { t: item.conv, stage: rows.files, onstage: sync }) } : {}) },
    mail: d.mail && hand ? { subject: subject("mail"), ...(rows && !mailKind ? { recv: rows.recv, files: rows.files, onstage: sync, pickAccount: !!st.pickAccount } : {}) } : null };
}

const raStateText = s => s === "dropped" ? TX("reply.state.dropped") : s === "stale" ? TX("reply.state.stale") : s === "sent" ? TX("reply.state.sent") : TX("reply.state.closed");
const rqAnsweredNode = a => a ? el("div", { class: "note rq-also", role: "note", "data-k": "answered-elsewhere", "data-via": a.via, text: TX(a.via === "mail" ? "reply.answered.mail" : "reply.answered.comment") }) : null;
/** What the last lesson on the card did, as one quiet line under the notes: 범위 바꾸기 moves it to the next scope the draft can hold it for, 이번만 takes it back to this message
 *  and 앞으로도 puts it back. One press is one act; the card repaints from the item the hub returns. */
function rqLearnedNode(item) {
  const l = item.draft.learned, scopes = l ? l.scopes || [] : [];
  if (!l) return null;
  const once = l.state === "once", busy = RA.busy.has(item.ref), btn = (k, act, args, text) => el("button", { class: "btn text inrow", type: "button", "data-k": `learn-${k}`, disabled: busy, text, onclick: () => raAct(item, act, args) });
  return el("div", { class: "rq-learn", role: "note", "data-k": "learned", "data-state": l.state }, el("span", { class: "rq-learn-tx", text: l.text }),
    el("span", { class: "rq-learn-bt" },
      scopes.length > 1 ? btn("scope", "learn-scope", { scope: scopes[(scopes.indexOf(l.scope) + 1) % scopes.length] }, TX("reply.learn.scope")) : null,
      once ? btn("keep", "learn-keep", {}, TX("reply.learn.keep")) : btn("once", "learn-once", {}, TX("reply.learn.once"))));
}
async function raLinkMail(item) {
  if (!item || !item.ref || RA.linking.has(item.ref)) return;
  RA.linking.add(item.ref);
  raPaint(item.ref);
  if (typeof hubRepaint === "function") hubRepaint(false);
  if (typeof crvSchedule === "function") crvSchedule();
  try {
    const r = await api("/api/comments/link-mail", "POST", { code: item.ref }, CARD_WAIT_MS);
    if (r && r.ok) {
      toast(TX("reply.link_mail_done"));
      await raLoad();
      if (typeof cmReload === "function") cmReload();
    } else {
      toast((r && (r.error || r.skipped)) || TX("reply.link_mail_none"), true);
    }
  } catch (e) {
    toast((e && e.data && e.data.error) || (e && e.message) || TX("reply.act_fail"), true);
  } finally {
    RA.linking.delete(item.ref);
    raPaint(item.ref);
    if (typeof hubRepaint === "function") hubRepaint(false);
    if (typeof crvSchedule === "function") crvSchedule();
  }
}
function raLinkMailNode(item) {
  const d = item && item.draft;
  if (!item || item.pc || item.kind !== "comment" || !d || d.state !== "pending" || d.mail) return null;
  if (!Array.isArray(d.notes) || !d.notes.some(n => /\uba54\uc77c\s*\ucd08\uc548\uc774\s*\uc5c6\uc5b4\uc694|no\s+mail\s+draft/i.test(String(n)))) return null;
  const busy = RA.linking.has(item.ref) || RA.busy.has(item.ref);
  return el("div", { class: "rq-linkmail" },
    el("button", { class: "btn tonal sm", type: "button", "data-k": "link-mail", disabled: busy, text: RA.linking.has(item.ref) ? TX("reply.link_mail_busy") : TX("reply.link_mail"), onclick: () => raLinkMail(item) }));
}
const raCanCheckExternal = item => !!(item && !item.pc && item.ref && item.draft && item.draft.state === "pending" && (!item.send || (item.send.state === "queued" && item.send.slow) || item.send.state === "unsure"));
async function raCheckExternal(item, btn) {
  if (!item || !item.ref || RA.checking.has(item.ref) || RA.busy.has(item.ref)) return null;
  RA.checking.add(item.ref);
  if (btn) btn.disabled = true;
  raPaint(item.ref);
  if (typeof hubRepaint === "function") hubRepaint(false);
  if (typeof crvSchedule === "function") crvSchedule();
  try {
    const r = await api(`/api/reply/check-sent?ref=${encodeURIComponent(item.ref)}`, "GET", undefined, CARD_WAIT_MS);
    if (r && r.state === "sent") {
      if (typeof rqSoon === "function") rqSoon();
      await raLoad();
      toast(TX("reply.ext_check_found"));
    } else {
      toast(TX("reply.ext_check_none"));
    }
    return r || null;
  } catch (e) {
    toast((e && e.data && e.data.error) || (e && e.message) || TX("reply.act_fail"), true);
    return null;
  } finally {
    RA.checking.delete(item.ref);
    if (btn && btn.isConnected) btn.disabled = false;
    raPaint(item.ref);
    if (typeof hubRepaint === "function") hubRepaint(false);
    if (typeof crvSchedule === "function") crvSchedule();
  }
}
function raCheckExternalNode(item, cls = "btn text sm") {
  if (!raCanCheckExternal(item)) return null;
  const checking = RA.checking.has(item.ref), busy = checking || RA.busy.has(item.ref);
  return el("div", { class: "rq-linkmail rq-extcheck" },
    el("button", { class: cls, type: "button", "data-k": "check-external", disabled: busy, text: checking ? TX("reply.ext_check_busy") : TX("reply.ext_check"), onclick: ev => raCheckExternal(item, ev.currentTarget) }));
}
/** The one card of a reply, on every surface. */
function rqItemCard(item, opts = {}) {
  drSeen(item.ref, item.draft.hash); if (item.draft.mail) drSeen(item.draft.mail.ref, item.draft.hash);
  const ref = item.ref, d = item.draft, busy = RA.busy.has(ref), fail = RA.fail.get(ref) || (item.back && !item.send ? { text: TX("reply.back.restart"), code: "back" } : undefined), fx = RA.fix.has(ref) ? rqFixNodes(item, !!opts.lead) : null, p = opts.parts;
  const mailOnly = d.state !== "pending" && (item.can.sends || []).includes("send-mail");
  const foot = fx ? fx.foot : d.revising ? el("div", { class: "kk-st", role: "status", text: TX("reply.revising") }) : item.send ? rqSendNode(item) : d.state !== "pending" && !mailOnly ? el("div", { class: "rq-send state", role: "status", "data-state": d.state, text: raStateText(d.state) }) : null;
  // A draft of this hub that the server can open (a mail, a comment): 원문 보기 loads the whole original (10-draft-original.js), also when the item came with no quote,
  // and a mail's 첨부 줄 reads the files staged on it (10-decision-card.js draftFilesNode); the queue item carries neither. Another computer's item keeps the quote it came with.
  const local = !item.pc && (item.kind === "mail" || item.kind === "webmail" || item.kind === "comment"), mail = local && item.kind !== "comment", src = local ? { ref, t: item.conv } : {};
  if (mail && !DRF.st[ref]) { drfFrom(ref, null); drfLoad(ref).then(() => raPaint(ref)); }
  const node = rqCard({
    key: `ra:${item.item}`, bare: !!opts.bare, ...(opts.origKey ? { origKey: opts.origKey } : {}),
    head: { app: item.app, label: item.label, who: item.original && (rqWho(item.original.who) || item.original.who), at: item.at, tail: opts.tail },
    open: !!opts.open, split: !!opts.split, full: !!opts.full,
    original: item.original ? { who: item.original.who, text: item.original.text, pics: !!opts.open, ...src } : local ? { who: "", text: "", pics: !!opts.open, ...src } : null,
    subject: d.subject,
    // Outside the 고치기 panel every row is only read: a mail's files as the hub holds them, any other draft's as the item lists them. The panel's own fields and open rows
    // (fx.card) then stand in the same places.
    attach: mail ? draftFilesNode({ ref, toLabel: d.toLabel, attachments: d.attachments, attachIssues: d.attachIssues, hash: d.hash }, { t: item.conv, edit: false }) : d.attachments,
    rcpt: { label: d.toLabel || TX("decision.to"), to: d.to, cc: d.cc, account: d.account, accountHeld: d.accountHeld, mail: item.kind === "mail" || item.kind === "webmail" },
    ...(p || {}), ...(fx ? fx.card : {}),
    cls: `ra-card${opts.lead ? " lead" : ""}${opts.inline ? " inline" : ""}${opts.cls ? ` ${opts.cls}` : ""}${p && p.cls ? ` ${p.cls}` : ""}`, attrs: { "data-ref": ref, "data-item": item.item, ...opts.attrs },
    // Which version this is, said above the body: the owner's own text, or the model's rewrite with what it changed marked against the draft it replaced (rqDiffBody).
    label: d.edited ? TX("reply.edited") : d.replaces ? TX("reply.revised") : "",
    body: fx && fx.body ? { node: fx.body, full: true } : (d.replaces && !d.edited && rqDiffBody(d)) || { text: d.text, parts: d.parts, sentParts: d.sentParts, ...(opts.full ? { full: true } : {}) },
    extra: [rqAnsweredNode(item.answeredElsewhere), d.recipientWarning ? el("div", { class: "dr-warn dc-rw", role: "alert" }, el("span", { text: TX("decision.rcpt.check", { warning: d.recipientWarning }) })) : null, ...(d.notes || []).map(n => el("div", { class: "dr-wn", text: n })), raLinkMailNode(item), raCheckExternalNode(item), rqLearnedNode(item),
      // The mail a comment reply carries goes out with it, so it stands in the card: who gets it, its subject, its text and its files.
      d.mail ? draftMailNode({ ...(local ? { ref: d.mail.ref } : {}), to: d.mail.to, cc: d.mail.cc, account: d.mail.account, accountHeld: d.mail.accountHeld, accounts: d.mail.accounts, subject: d.mail.subject, body: d.mail.text, attachments: d.mail.attachments, attachIssues: d.mail.attachIssues, recipientWarning: d.mail.recipientWarning }, { t: item.conv, fix: fx && fx.mail }) : null, ...((p && p.extra) || [])],
    fail: fail && !fx ? fail : null,
    foot,
    // A draft that no longer waits (dropped, sent, replaced) offers nothing to press.
    acts: d.state !== "pending" && !mailOnly ? null : (() => {
      const sendAct = extra => (raNeedsConfirm(item, extra) ? raConfirm(ref, () => raSendArgs(item, extra)).then(a => (a ? raAct(item, "send", a) : false)) : raAct(item, "send", extra)).then(ok => ok && opts.after && opts.after("send"));
      return { quiet: !opts.lead, busy: busy || RA.linking.has(ref) || RA.checking.has(ref) || RA.answered.has(ref), press: RA.busy.get(ref),
        send: !item.can.send ? null : opts.send ? () => opts.send(item) : opts.sure ? () => raConfirm(ref, async () => { const iss = rqIssuesDraft(d); if (iss && !(await rqAsIsAsk(iss))) return false; if (!(await opts.sure())) return false; return iss ? { asIs: true } : {}; }).then(a => a && raAct(item, "send", a)).then(ok => ok && opts.after && opts.after("send")) : () => sendAct({}),
        // A reply with its mail: 보내기 sends both, and the card also offers each part alone (hub/reply-actions.ts sendAction).
        only: (item.can.sends || []).filter(s => s !== "send").map(s => { const part = s === "send-main" ? "reply" : "mail"; return { k: s, text: part === "reply" ? TX("reply.only_reply") : TX("reply.only_mail"), fn: () => sendAct({ part }) }; }),
        fix: raCanFix(item) ? () => raFixOpen(item) : null,
        drop: item.can.drop ? () => raAct(item, "drop").then(ok => ok && opts.after && opts.after("drop")) : null,
        skip: item.can.skip ? () => raAct(item, "skip").then(ok => ok && opts.after && opts.after("drop")) : null };
    })(),
  });
  raReg(ref, { node, opts });
  return node;
}

// The original of a mail an open card will show, fetched ahead with its pictures (빠른 처리's next card), so stepping to it draws it at once.
function rqWarm(item) {
  if (!item || item.pc || (item.kind !== "mail" && item.kind !== "webmail")) return;
  const s = orgSt(item.ref), warm = () => { if (s.load === "ok" && s.data && s.data.html) mbWarm(s.data.key); };
  if (s.load === "ok") { warm(); return; }
  (s.subs ||= new Set()).add(warm);
  orgLoad(item.ref, item.conv, () => {});
}

// The send approvals of a message are their drafts' cards in the message (10-decision-card.js dcInline), one per block, never a docked question. A block whose ref the
// queue does not know yet (the message came before the queue read it) stands as `draw([block])` draws it, registered under its ref: raLoad or the reply event then draws
// the card in its place. Returns [block, node] for every send block that names a ref.
function raInline(blocks, draw) {
  return blocks.flatMap(b => {
    const ref = dcSendRef(b);
    if (!ref) return [];
    const make = it => el("div", { class: "ra-inl" }, rqItemCard(it, isMailT(it.conv) ? { inline: true, full: true } : {}));
    if (RA.items.has(ref)) return [[b, make(RA.items.get(ref))]];
    const node = draw([b]);
    raReg(ref, { node, make });
    return [[b, node]];
  });
}
// A draft notice's row answered in place (10-decision-card.js answerInline): through the queue when it holds the draft, by what the option's label asks of it
// (30-monitoring.js DRAFT_ACTS: 이대로 보내기 is `send` with asIs, never a plain send; the numbers move with the card). 고치기 opens its card with the panel open, and an
// option that is the bot's to read (직접 입력) stays with the notice.
function raAnswer(nd, opt) {
  const it = nd.decision.draft && !nd.pc ? RA.items.get(nd.decision.draft.ref) : null, a = it && DRAFT_ACTS[opt.label];
  if (!a) return null;
  if (a[0] === "revise") { raFixOpen(it); ntDraftSheet(nd); return Promise.resolve(true); }
  return raAct(it, a[0], a[1]);
}

raLoad();
