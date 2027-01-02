/* ---------- home review hub (Stitch v2): unified approvals, questions, alerts, inline draft edit & one-tap answers ---------- */
const HUB = {
  filter: "all", selectedId: "", editingId: "", draftText: "", draftHash: "",
  pickedOpt: null, pickedFor: "", customText: "", detailText: "", fieldVals: [],
  busyId: "", toastMsg: "", toastTimer: 0, sig: "",
  origLoaded: new Set(), drfLoaded: new Map(), drfPending: new Map(),
  deferred: new Map(), removedAtts: new Set(), moreOpen: new Set(), stage: null,
};

function hubShowToast(msg) {
  HUB.toastMsg = msg || "";
  clearTimeout(HUB.toastTimer);
  const pill = $("#hub-toast");
  if (pill) { pill.textContent = HUB.toastMsg; pill.hidden = !HUB.toastMsg; }
  if (HUB.toastMsg) HUB.toastTimer = setTimeout(() => { HUB.toastMsg = ""; const cur = $("#hub-toast"); if (cur) cur.hidden = true; }, 2200);
}

const hubTimeText = at => (!at ? "" : typeof rqWhen === "function" ? rqWhen(at) : typeof homeAgo === "function" ? homeAgo(at) : "");

function hubAttsOf(item, mailObj, localForce) {
  const obj = mailObj || (item && item.draft), ref = mailObj ? mailObj.ref : item && item.ref;
  const local = localForce !== undefined ? localForce : item && !item.pc && (item.kind === "mail" || item.kind === "webmail");
  const hash = (item && item.draft && item.draft.hash) || "1", st = ref && typeof DRF !== "undefined" ? DRF.st[ref] : null;
  if (local && ref && (!st || HUB.drfLoaded.get(ref) !== hash) && HUB.drfPending.get(ref) !== hash && typeof drfLoad === "function") {
    if (typeof drSeen === "function" && item && item.draft && item.draft.hash) drSeen(ref, item.draft.hash);
    HUB.drfLoaded.set(ref, hash);
    HUB.drfPending.set(ref, hash);
    drfLoad(ref).finally(() => { if (HUB.drfPending.get(ref) === hash) HUB.drfPending.delete(ref); }).then(() => hubRepaint(false), () => {});
  }
  const st2 = ref && typeof DRF !== "undefined" ? DRF.st[ref] : null;
  const raw = st2 && !st2.failed && st2.tracked !== false && Array.isArray(st2.files)
    ? st2.files : Array.isArray(obj && obj.attachments) ? obj.attachments : [];
  return raw.map((f, at) => ({ ...f, at, key: `${mailObj ? "lm:" : ""}${at}:${f.name || ""}` }));
}

function hubCollectApprovals() {
  const out = [], seen = new Set(); if (relayCur()) return out;   // a relayed computer's drafts stay there; its send approvals come as questions that say so
  const push = it => {
    if (!it || !it.ref || !it.draft) return;
    const st = it.send && it.send.state, slow = !!(it.send && it.send.slow);
    if (st === "undo" || (st === "queued" && !slow) || st === "sending" || st === "sent") return;
    const key = `${it.pc ? it.pc.url : ""}|${it.ref}`;
    if (seen.has(key)) return;
    seen.add(key);
    const channel = it.label || (typeof rqAppName === "function" ? rqAppName(it.app) : "") || TX("common.mail");
    const who = (it.original && (rqWho(it.original.who) || it.original.who)) || rqRcptName(it.draft.to) || channel;
    const subj = String(it.draft.subject || "").replace(/^Re:\s*/i, "").trim(), atts = hubAttsOf(it);
    const sendSt = it.send && (it.send.state === "failed" || it.send.state === "unsure") ? it.send.state : "";
    const sendTag = sendSt === "failed" ? TX("reply.q.st.failed") : sendSt === "unsure" ? TX("reply.q.st.unsure") : slow ? TX("reply.slow") : "";
    out.push({
      id: `ap:${key}`, kind: "approval", item: it, at: it.at || 0, who, channel, atts, sendSt,
      title: TX("decision.rq.reply_to", { who }),
      rowTitle: [who, subj || channel].filter(Boolean).join(" · "),
      rowSub: [sendTag, it.pc ? it.pc.name : "", channel, atts.length ? TX("decision.attach.count", { n: atts.length }) : ""].filter(Boolean).join(" · "),
      meta: [it.pc ? it.pc.name : "", rqClean(it.draft.to), it.draft.subject].filter(Boolean).join(" · "),
    });
  };
  if (typeof raItems === "function") {
    for (const it of raItems("waiting")) push(it);
    for (const it of raItems()) if (Array.isArray(it.can && it.can.sends) && it.can.sends.includes("send-mail") && !(it.send && it.send.state === "sent")) push(it);
  }
  if (typeof rqRows === "function") for (const r of rqRows()) if (r && r.state !== "sent" && r.state !== "sending" && r.state !== "leaving" && r.it && r.it.draft) push(r.it);
  return out.sort((a, b) => (HUB.deferred.get(a.id) || 0) - (HUB.deferred.get(b.id) || 0) || (b.at || 0) - (a.at || 0));
}

function hubQuestionFromNotice(n, subkind = "decision") {
  const parts = ntParts(n), title = parts.title || ntPlain(n.title) || hcLine(n), d = n.decision || null;
  const options = d && Array.isArray(d.options) ? d.options : [];
  const fl = typeof fileLines === "function" ? fileLines(parts.rest || "") : { text: parts.rest || "", files: [], spaces: [] };
  const rawBody = d && options.length ? choiceBody(fl.text, ntPlain(n.title)) : fl.text;
  const extraFiles = Array.isArray(n.files) ? n.files.filter(f => f && f.path) : [];
  const allFiles = [...fl.files, ...extraFiles].map(f => (n.pc && !f.pc ? { ...f, pc: n.pc } : f));
  const ctx = d ? ntDecCtx(n) : (ntLaneNote(n) || (n.src ? pcTargetName(n.src, n.pc) : ""));
  const loginId = ntLoginOf(n) || (d && d.to && d.to.startsWith("auth:") ? d.to.slice(5) : "");
  const isAuth = !!(d && d.to && d.to.startsWith("auth:") && options.length);
  const isLogin = !isAuth && (subkind === "login" || ntLoginCard(n));
  return {
    id: `q:n:${n.id}`, kind: "question", subkind: isLogin ? "login" : subkind, notice: n, isAuth,
    target: (d && d.to) || n.src || n.open || "", at: ntAt(n), title, rowTitle: title,
    rowSub: [isLogin || isAuth ? TX("home.hub.kind_login") : TX("home.hub.kind_question"), ctx, options.length ? TX("decision.deck.opts_n", { n: options.length }) : ""].filter(Boolean).join(" · "),
    meta: [ctx, ntWhen(n)].filter(Boolean).join(" · "), body: rawBody.trim(),
    options, files: allFiles, spaces: Array.isArray(fl.spaces) ? fl.spaces : [], loginId,
  };
}

function hubCollectQuestions() {
  const out = [], seenN = new Set(), seenT = new Set(), seenKey = new Set();
  if (typeof NT !== "undefined" && Array.isArray(NT.items)) {
    for (const n of NT.items.filter(x => ntOpenDec(x) && !x.pc && !x.decision.draft).sort((a, b) => ntAt(b) - ntAt(a))) {
      const nid = String(n.id);
      if (seenN.has(nid)) continue;
      seenN.add(nid);
      if (n.decision && n.decision.to && isLaneT(n.decision.to)) seenT.add(n.decision.to);
      out.push(hubQuestionFromNotice(n, "decision"));
    }
  }
  if (typeof nyList === "function") {
    for (const it of nyList()) {
      if (it.n) {
        const nid = String(it.n.id);
        if (!seenN.has(nid)) { seenN.add(nid); out.push(hubQuestionFromNotice(it.n, it.n.decision ? "decision" : "ask")); }
      } else if (it.t && !seenT.has(it.t)) {
        seenT.add(it.t);
        const ask = (targetInfo(it.t) || {}).ask, name = targetName(it.t), text = ask ? friendlyLine(ask.text) : "";
        out.push({
          id: `q:t:${it.t}`, kind: "question", subkind: "lane", notice: null, target: it.t,
          at: Date.parse((ask && ask.at) || it.at || "") || 0, title: text || name, rowTitle: text || name,
          rowSub: [TX("home.hub.kind_question"), name].filter(Boolean).join(" · "), meta: name,
          body: ask ? String(ask.text || "").trim() : "", options: [], files: [], loginId: "",
        });
      } else if (it.m && !seenKey.has(`m:${it.key}`)) {
        seenKey.add(`m:${it.key}`);
        const title = monTitle(it.m), failTxt = TX("home.watch.fails", { n: Number(it.m.fails || 0) });
        out.push({
          id: `q:m:${it.key}`, kind: "question", subkind: "monitor", notice: null, monKey: it.key, target: "",
          at: Date.parse(it.at || "") || 0, title, rowTitle: title,
          rowSub: [TX("home.hub.kind_question"), failTxt].filter(Boolean).join(" · "), meta: failTxt,
          body: monClean(it.m.last_summary || ""), options: [], files: [], loginId: "",
        });
      }
    }
  }
  if (typeof nyLogins === "function") {
    for (const lg of nyLogins()) {
      const id = String(lg.id || "");
      if (id.startsWith("i:") && !seenKey.has(id)) {
        seenKey.add(id);
        const intg = (typeof INTG !== "undefined" ? INTG.items : []).find(x => x.key === id.slice(2));
        const title = TX("home.ny.login_lost", { app: (intg && intg.label) || TX("home.ny.app") });
        out.push({
          id: `q:l:${id}`, kind: "question", subkind: "login", notice: null, monKey: id, target: "", at: Date.parse((intg && intg.since) || "") || 0,
          title, rowTitle: title, rowSub: TX("home.hub.kind_login"), meta: TX("home.ny.relogin_hint"),
          body: TX("home.ny.relogin_hint"), options: [], files: [], loginId: "",
        });
      } else if (id && !seenN.has(id)) {
        const n = ntById(id);
        if (n) { seenN.add(id); out.push(hubQuestionFromNotice(n, "login")); }
      }
    }
  }
  return { items: out.sort((a, b) => (HUB.deferred.get(a.id) || 0) - (HUB.deferred.get(b.id) || 0) || (b.at || 0) - (a.at || 0)), seenN };
}

function hubCollectAlerts(seenN) {
  if (typeof hcRecent !== "function" || typeof hcFyi !== "function") return [];
  return hcRecent(n => hcFyi(n) || (!n.read && !n.dismissed && n.nk === "ledger")).filter(n => !seenN.has(String(n.id))).map(n => {
    const title = hcLine(n), parts = ntParts(n), src = ntLaneNote(n) || (n.src ? pcTargetName(n.src, n.pc) : TX("common.alerts"));
    const fb = [TX("home.hub.kind_alert"), src].filter(Boolean).join(" · "), rowSub = typeof ledgerNoticeSub === "function" ? ledgerNoticeSub(n, fb) : fb;
    return { id: `al:${n.id}`, kind: "alert", notice: n, at: ntAt(n), tone: n.tone || "", title, rowTitle: title, rowSub, meta: [src, ntWhen(n)].filter(Boolean).join(" · "), body: parts.rest || ntPlain(n.text) || "" };
  });
}

function hubCollect() {
  const approvals = hubCollectApprovals(), { items: questions, seenN } = hubCollectQuestions(), alerts = hubCollectAlerts(seenN), primary = [...approvals, ...questions];
  return { approvals, questions, alerts, primary, all: primary.length ? primary : alerts };
}

const hubListOf = q => (HUB.filter === "approval" ? q.approvals : HUB.filter === "question" ? q.questions : HUB.filter === "alert" ? q.alerts : q.all);
function hubVisible(q) {
  const list = hubListOf(q);
  const active = list.find(e => e.id === HUB.selectedId) || list[0] || null;
  if (active && HUB.selectedId !== active.id) { HUB.selectedId = active.id; if (HUB.editingId && HUB.editingId !== active.id) hubResetEdit(); }
  if (!active) { HUB.selectedId = ""; hubResetEdit(); }
  const pool = active ? (active.kind === "approval" ? q.approvals : active.kind === "question" ? q.questions : q.alerts) : [];
  return { list, active, idx: active ? Math.max(0, pool.findIndex(e => e.id === active.id)) + 1 : 0, total: pool.length };
}

function hubOrigText(item) {
  if (!item) return { text: "", loading: false };
  const local = !item.pc && (item.kind === "mail" || item.kind === "webmail" || item.kind === "comment");
  if (local && item.ref && typeof orgSt === "function") {
    const s = orgSt(item.ref);
    if (s.load === "ok" && s.data) {
      const body = String(s.data.text || "").trim();
      if (body) return { text: body, loading: false };
    } else if (!s.load && !HUB.origLoaded.has(item.ref) && typeof orgLoad === "function") {
      HUB.origLoaded.add(item.ref);
      orgLoad(item.ref, item.conv, () => hubRepaint(false));
    }
  }
  if (item.original && item.original.text) return { text: String(item.original.text).trim(), loading: false };
  const mo = typeof rqMailOriginal === "function" ? rqMailOriginal(item.draft, item.conv) : null;
  if (mo && mo.text) return { text: String(mo.text).trim(), loading: false };
  const s = local && item.ref && typeof orgSt === "function" ? orgSt(item.ref) : null;
  return { text: "", loading: !!(s && s.load === "busy") };
}

function hubSelect(id) {
  if (!id || id === HUB.selectedId) return;
  HUB.selectedId = id; hubResetEdit(); HUB.customText = ""; HUB.detailText = ""; HUB.fieldVals = [];
  hubRepaint(true);
}
function hubStep(delta) {
  const v = hubVisible(hubCollect()), n = v.list.length;
  if (n < 2) return;
  const cur = Math.max(0, v.list.findIndex(e => e.id === (v.active && v.active.id)));
  hubSelect(v.list[(cur + delta + n) % n].id);
}

const hubResetEdit = () => { HUB.editingId = ""; HUB.removedAtts.clear(); HUB.stage = null; };
function hubSetFilter(next) {
  if (HUB.filter === next) return;
  HUB.filter = next; hubResetEdit(); HUB.selectedId = ""; HUB.detailText = ""; HUB.fieldVals = [];
  hubRepaint(true);
}

function hubAdvance(curId, msg) {
  if (msg) hubShowToast(msg);
  const v = hubVisible(hubCollect()), curIdx = v.list.findIndex(e => e.id === curId);
  const next = curIdx >= 0 && v.list.length > 1 ? v.list[(curIdx + 1) % v.list.length] : v.list[0];
  HUB.selectedId = next ? next.id : ""; hubResetEdit(); HUB.customText = ""; HUB.detailText = ""; HUB.fieldVals = [];
  if (typeof renderHomeNow === "function") renderHomeNow(); else hubRepaint(true);
}

const hubDefer = entry => { HUB.deferred.set(entry.id, Date.now()); hubAdvance(entry.id, TX("home.hub.toast_held")); };
async function hubRunBusy(entryId, job) {
  if (HUB.busyId) return;
  HUB.busyId = entryId; hubRepaint(true);
  try { await job(); } finally { HUB.busyId = ""; hubRepaint(true); }
}
function hubToastFail(ref) {
  const f = typeof RA !== "undefined" ? RA.fail.get(ref) : null;
  if (f && f.text) toast(f.why ? `${f.text} · ${f.why}` : f.text, true);
}
function hubAfterSend(entry, item, msg) {
  if (typeof raUndoToast === "function") raUndoToast(item, msg || TX("home.hub.toast_sent"));
  hubAdvance(entry.id, msg);
}
async function hubSendArgs(item, extra = {}) {
  if (typeof raNeedsConfirm === "function" && !raNeedsConfirm(item, extra)) return extra;
  const fn = () => (typeof raSendArgs === "function" ? raSendArgs(item, extra) : Promise.resolve(extra));
  return typeof raConfirm === "function" ? raConfirm(item.ref, fn) : fn();
}
async function hubSendApproval(entry, item) {
  if (HUB.busyId) return;
  const args = await hubSendArgs(item);
  if (!args) return;
  await hubRunBusy(entry.id, async () => {
    if (await raAct(item, "send", args)) hubAfterSend(entry, item, TX("home.hub.toast_sent"));
    else hubToastFail(item.ref);
  });
}
const hubDropApproval = (entry, item) => hubRunBusy(entry.id, async () => {
  if (await raAct(item, "drop")) hubAdvance(entry.id, TX("home.hub.toast_dropped"));
  else hubToastFail(item.ref);
});
async function hubActApproval(entry, item, action, args = {}, toastKey = "") {
  const sends = action === "send" || action === "retry" || (action === "resolve" && args.as === "retry");
  const sendArgs = action === "send" ? await hubSendArgs(item, args) : args;
  if (!sendArgs) return;
  await hubRunBusy(entry.id, async () => {
    if (await raAct(item, action, sendArgs)) {
      const msg = toastKey ? TX(toastKey) : "";
      if (sends) hubAfterSend(entry, item, msg); else hubAdvance(entry.id, msg);
    } else hubToastFail(item.ref);
  });
}
function hubOpenFix(item, opts) {
  if (typeof raFixOpen === "function") raFixOpen(item, opts);
  if (!(typeof raHasVisibleNode === "function" && raHasVisibleNode(item.ref)) && typeof rqSheetOpen === "function" && typeof rqItemRow === "function") rqSheetOpen(rqItemRow(item));
}
function hubStartEdit(entry, item) {
  if (item.can && item.can.edit) {
    const d = item.draft || {}, mk = item.kind === "mail" || item.kind === "webmail";
    const ref = !item.pc ? (mk ? item.ref : item.kind === "comment" && d.mail && d.mail.ref ? d.mail.ref : "") : "";
    HUB.editingId = entry.id; HUB.draftText = d.text || ""; HUB.draftHash = d.hash || ""; HUB.removedAtts.clear();
    HUB.stage = ref ? { ref, recv: {}, files: { remove: [], add: [] } } : null;
    hubRepaint(true);
    const ed = $("#hub-draft-editor");
    if (ed) { ed.focus(); ed.setSelectionRange(ed.value.length, ed.value.length); }
    return;
  }
  if (item.can && item.can.revise) hubOpenFix(item);
}
const hubHoldApproval = entry => hubDefer(entry);
const hubStageHas = s => !!s && (Object.keys(s.recv).length > 0 || s.files.remove.length > 0 || s.files.add.length > 0);
function hubEditArgs(item) {
  const text = HUB.draftText.trim(), textChanged = text !== String(item.draft.text || "").trim(), sg = HUB.stage;
  const remove = sg ? [] : hubAttsOf(item).filter(f => HUB.removedAtts.has(f.key)).map(f => ({ at: f.at, name: f.name, ...(typeof f.bytes === "number" ? { size: f.bytes } : {}) }));
  return { changed: textChanged || remove.length > 0 || hubStageHas(sg), textChanged, text, remove, sg };
}
function hubRefreshStale(item) {
  const fresh = typeof raLiveItem === "function" ? raLiveItem(item) : item;
  HUB.draftText = (fresh && fresh.draft && fresh.draft.text) || "";
  HUB.draftHash = (fresh && fresh.draft && fresh.draft.hash) || "";
  HUB.removedAtts.clear();
  if (HUB.stage) HUB.stage = { ref: HUB.stage.ref, recv: {}, files: { remove: [], add: [] } };
  HUB.drfLoaded.delete(item.ref); HUB.drfPending.delete(item.ref);
}

async function hubSaveDraft(entry, item, andSend) {
  const ed = hubEditArgs(item);
  if ((andSend && !HUB.draftText.trim()) || (ed.textChanged && !ed.text)) return;
  if (!andSend && !ed.changed) { hubResetEdit(); hubRepaint(true); return; }
  await hubRunBusy(entry.id, async () => {
    if (ed.changed) {
      let filesPayload = ed.remove.length ? { remove: ed.remove } : null;
      if (ed.sg && (ed.sg.files.remove.length || ed.sg.files.add.length) && typeof raPrepareFiles === "function") {
        try { filesPayload = await raPrepareFiles(ed.sg.ref, ed.sg.files); }
        catch (e) { toast(e instanceof TypeError ? TX("decision.err.offline_change") : e.message, true); return; }
      }
      const args = { ...(ed.textChanged ? { text: ed.text } : {}), ...(ed.sg && Object.keys(ed.sg.recv).length ? { recipients: { ...ed.sg.recv } } : {}), ...(filesPayload && Object.keys(filesPayload).length ? { files: filesPayload } : {}), ...(HUB.draftHash ? { hash: HUB.draftHash } : {}) };
      if (!(await raAct(item, "edit", args))) {
        if (typeof RA !== "undefined" && RA.fail.get(item.ref)?.code === "changed") hubRefreshStale(item);
        hubToastFail(item.ref);
        return;
      }
      if (args.files) { const fr = ed.sg ? ed.sg.ref : item.ref; if (typeof drForget === "function") drForget(fr); for (const r of [item.ref, fr]) { HUB.drfLoaded.delete(r); HUB.drfPending.delete(r); } }
    }
    let latest = (typeof raLiveItem === "function" && raLiveItem(item)) || item;
    if (item.pc && ed.changed && typeof raSeen === "function") {
      const seen = await raSeen(item);
      if (seen && seen.now) latest = { ...seen.now, pc: item.pc };
    }
    if (!andSend) { hubResetEdit(); hubShowToast(TX("home.hub.toast_saved")); if (typeof renderHomeNow === "function") renderHomeNow(); return; }
    const sendArgs = await hubSendArgs(latest);
    if (!sendArgs) { hubResetEdit(); return; }
    if (await raAct(latest, "send", sendArgs)) hubAfterSend(entry, latest, TX("home.hub.toast_sent"));
    else { if (typeof RA !== "undefined" && RA.fail.get(latest.ref)?.code === "changed") hubRefreshStale(latest); hubToastFail(latest.ref); }
  });
}

function hubOptFields(o) {
  if (!o || o.say || o.action) return [];
  if (Array.isArray(o.fields) && o.fields.length) return o.fields.map(f => (typeof f === "string" ? f : (f && (f.label || f.name)) || "")).filter(Boolean);
  return typeof optFields === "function" ? optFields(o) : [];
}
function hubNeedsDetail(o) {
  if (!o || o.say || o.action) return false;
  return hubOptFields(o).length > 1 || (typeof detailOf === "function" ? detailOf(o) : !!o.detail);
}
function hubFieldsValue(fields, vals) {
  if (typeof fieldsNote === "function") return fieldsNote(fields, vals);
  return fields.map((f, i) => {
    const v = String((vals && vals[i]) || "").trim();
    if (!v) return "";
    const name = (/^([^:：]{1,40})[:：]/.exec(f) || [null, f])[1].trim();
    return `${name}: ${v}`;
  }).filter(Boolean).join("; ");
}

async function hubSubmitQuestion(entry) {
  if (HUB.busyId) return;
  if (entry.subkind === "login") return entry.loginId ? ntLoginOpen(entry.loginId) : entry.notice ? noticeOpen(entry.notice) : entry.monKey ? go("monitoring", entry.monKey) : go("accounts");
  if (entry.subkind === "monitor") return go("monitoring", entry.monKey);
  const custom = HUB.customText.trim(), useCustom = HUB.pickedOpt === "custom" || !entry.options.length;
  const picked = !useCustom ? entry.options.find(o => o.n === HUB.pickedOpt) : null;
  if (useCustom && !custom) return;
  if (picked && picked.action === "form" && entry.notice) { ntDirect(entry.notice); return; }
  if (picked && picked.action === "cancel" && entry.notice && typeof ntCancelAuth === "function") {
    await hubRunBusy(entry.id, async () => {
      try { await ntCancelAuth(entry.notice); hubAdvance(entry.id, TX("home.hub.toast_answered")); }
      catch (e) { toast(e && e.message ? e.message : TX("decision.fail.act"), true); }
    });
    return;
  }
  const fields = picked ? hubOptFields(picked) : [];
  const needDetail = !!(picked && hubNeedsDetail(picked));
  const detailVal = needDetail ? (fields.length > 1 ? hubFieldsValue(fields, HUB.fieldVals) : HUB.detailText.trim()) : "";
  if (needDetail && !detailVal) return;
  const note = useCustom ? custom : detailVal || undefined;
  await hubRunBusy(entry.id, async () => {
    try {
      let held = null;
      if (entry.notice && ntIsDec(entry.notice)) {
        held = await ntPost(entry.notice, picked ? picked.n : undefined, note, undefined, picked ? picked.label : "");
      } else if (entry.target) {
        const t = entry.target, bodyText = picked ? `${picked.n}) ${picked.label}${note ? ` - ${note}` : ""}` : custom;
        await sendMsgOut(t, bodyText, {
          text: bodyText, ...(isLaneT(t) ? { lane: laneOf(t) } : {}), ...(isProjT(t) ? { project: projOf(t) } : {}),
          ...(isMailT(t) ? { mail: mailOf(t) } : {}), ...(isRowT(t) ? { conv: t } : {}),
        });
      } else return;
      HUB.customText = ""; HUB.detailText = ""; HUB.fieldVals = [];
      if (held && typeof dcHeldToast === "function") dcHeldToast(entry.notice, held, false);
      hubAdvance(entry.id, held && held.state === "held" ? "" : TX("home.hub.toast_answered"));
    } catch (e) {
      if (!(entry.notice && ntIsDec(entry.notice) && typeof dcGoneFail === "function" && dcGoneFail(entry.notice, e, picked, note)))
        toast(e && e.message ? e.message : TX("decision.fail.act"), true);
    }
  });
}

async function hubCancelQuestion(entry) {
  if (entry.notice && !ntLoginCard(entry.notice) && (ntNeeds(entry.notice) || ntLater(entry.notice))) {
    await hubRunBusy(entry.id, async () => { if (await ntIgnore(entry.notice)) hubAdvance(entry.id, ""); });
    return;
  }
  hubDefer(entry);
}
async function hubHoldQuestion(entry) {
  if (entry.notice && typeof askFixed === "function" && askFixed(entry.notice) && typeof askSend === "function") {
    await hubRunBusy(entry.id, async () => { await askSend(entry.notice, "later", { for: "hour" }); hubAdvance(entry.id, TX("home.hub.toast_held")); });
    return;
  }
  hubDefer(entry);
}
function hubHeadNode(tone, badgeText, entry, nav) {
  const mobNav = nav && nav.total > 1 ? el("div", { class: "hub-nav-mob" },
    el("button", { class: "hub-nav-btn", type: "button", "aria-label": TX("home.hub.prev"), onclick: () => hubStep(-1) }, icon("back")),
    el("span", { class: "hub-nav-cnt", text: `${nav.pos}/${nav.total}` }),
    el("button", { class: "hub-nav-btn", type: "button", "aria-label": TX("home.hub.next"), onclick: () => hubStep(1) }, icon("chev"))) : null;
  return el("div", { class: "hub-head" },
    el("div", { class: "hub-head-tx" },
      el("div", { class: "hub-head-top" },
        el("span", { class: tone ? `hub-badge ${tone}` : "hub-badge" }, el("span", { class: tone ? `hub-dot ${tone}` : "hub-dot", "aria-hidden": "true" }), badgeText),
        el("span", { class: "hub-head-end" }, mobNav, el("span", { class: "hub-head-time", text: hubTimeText(entry.at) }))),
      el("h2", { class: "hub-title", text: entry.title }),
      entry.meta ? el("div", { class: "hub-meta", text: entry.meta }) : null),
    el("span", { id: "hub-toast", class: "hub-toast", role: "status", "aria-live": "polite", hidden: !HUB.toastMsg, text: HUB.toastMsg }));
}
function hubAttChips(atts, editable) {
  const visible = atts.filter(f => !editable || !HUB.removedAtts.has(f.key));
  if (!visible.length) return null;
  return el("div", { class: "hub-atts" }, ...visible.map(f => el("div", { class: "hub-att hub-att-ok" },
    icon("clip"),
    el("span", { class: "hub-att-tx", text: [f.name, f.size].filter(Boolean).join(" · ") }),
    editable ? el("button", { class: "hub-att-x", type: "button", "aria-label": TX("home.hub.remove_att"), onclick: () => { HUB.removedAtts.add(f.key); hubRepaint(true); } }, icon("close")) : null)));
}
function hubSendBanner(item) {
  const s = item && item.send;
  if (!s || (s.state !== "failed" && s.state !== "unsure")) return null;
  const why = s.reason && s.reason.text ? s.reason.text : "";
  const detail = s.detail && String(s.detail).trim() && String(s.detail).trim() !== why ? String(s.detail).trim() : "";
  if (s.state === "failed") {
    const line = s.auto && s.safeToAuto ? `${TX("reply.failed", { why })} · ${TX("reply.auto_retry", { n: s.auto.attempt, max: s.auto.max })}` : TX("reply.failed", { why });
    return el("div", { class: "hub-send-banner failed", role: "alert" },
      el("div", { class: "hub-send-title", text: line }),
      detail ? el("div", { class: "hub-send-detail", text: detail }) : null);
  }
  return el("div", { class: "hub-send-banner unsure warn", role: "alert" },
    el("div", { class: "hub-send-title", text: TX("reply.unsure") }),
    el("div", { class: "hub-send-sub", text: `${why ? `${why} · ` : ""}${TX("reply.no_auto")}` }),
    detail ? el("div", { class: "hub-send-detail", text: detail }) : null);
}
function hubDecideNode(entry, item) {
  const n = entry.notice || (item && item.notice && typeof ntById === "function" ? ntById(item.notice) : null);
  const decide = (item && item.draft && Array.isArray(item.draft.decide) && item.draft.decide.length ? item.draft.decide : null)
    || (n && n.decision && n.decision.draft && Array.isArray(n.decision.draft.decide) && n.decision.draft.decide.length ? n.decision.draft.decide : null);
  if (!decide) return null;
  return el("div", { class: "hub-decide" },
    el("div", { class: "hub-decide-k", text: TX("decision.decide") }),
    el("ul", {}, ...decide.map(q => el("li", { text: q }))));
}

function hubSendFoot(entry, item, busy) {
  const s = item.send, has = k => (s.actions || []).includes(k);
  const btn = (k, text, fn, cls = "btn tonal tap-btn") => el("button", { class: cls, type: "button", "data-k": k, disabled: busy, text, onclick: fn });
  if (s.state === "failed" && s.auto && s.safeToAuto) {
    return el("div", { class: "hub-foot hub-foot-send" }, btn("close", TX("common.close"), () => hubActApproval(entry, item, "forget", {}, ""), "btn text tap-btn"));
  }
  const main = [], quiet = [];
  if (s.state === "failed") {
    const mailClaim = !!(s.reason && s.reason.code === "mail_claim_unsent");
    const sendLbl = mailClaim && item.draft && item.draft.mail ? TX("reply.send_both") : TX("common.send");
    if (has("retry")) main.push(btn("retry", TX("reply.retry"), () => hubActApproval(entry, item, "retry", {}, "home.hub.toast_sent"), "btn tap-btn"));
    else if (has("send")) main.push(btn("send", sendLbl, () => hubSendApproval(entry, item), "btn tap-btn"));
    else if (has("send-mail")) main.push(btn("send-mail", TX("reply.only_mail"), () => hubActApproval(entry, item, "send", { part: "mail" }, "home.hub.toast_sent"), "btn tap-btn"));
    if (has("send_as_is")) main.push(btn("send-as-is", mailClaim ? TX("reply.send_reply_only") : TX("decision.send_anyway"), () => hubActApproval(entry, item, "send", mailClaim ? { part: "reply", asIs: true } : { asIs: true }, "home.hub.toast_sent")));
    if (has("relogin")) main.push(btn("relogin", TX("home.ny.relogin"), () => raRelogin(item), main.length ? "btn tonal tap-btn" : "btn tap-btn"));
    if (has("open_channel")) main.push(btn("open", TX("reply.check"), () => raOpenChannel(item)));
    if (has("pick_account")) main.push(btn("pick-account", TX("reply.rcpt.account"), () => hubOpenFix(item, { pickAccount: true })));
    if (typeof raCanFix === "function" ? raCanFix(item) : !!(item.can && (item.can.edit || item.can.revise))) {
      quiet.push(btn("fix", TX("decision.fix"), () => hubStartEdit(entry, item), "btn tonal tap-btn"));
    }
    if (item.can && item.can.drop) quiet.push(btn("drop", TX("home.hub.discard"), () => hubDropApproval(entry, item), "btn danger tap-btn"));
    if (has("dismiss")) quiet.push(btn("dismiss", TX("mail.remove"), () => hubActApproval(entry, item, "forget", {}, ""), "btn text tap-btn"));
    if ((!main.length && !quiet.length) || (has("send-mail") && !has("dismiss"))) {
      quiet.push(btn("close", TX("mail.remove"), () => hubActApproval(entry, item, "forget", {}, ""), "btn text tap-btn"));
    }
  } else {
    if (has("resolve_sent")) main.push(btn("resolve-sent", TX("reply.went_out"), () => hubActApproval(entry, item, "resolve", { as: "sent" }, "home.hub.toast_sent"), "btn tap-btn"));
    if (has("open_channel")) main.push(btn("open", TX("reply.check"), () => raOpenChannel(item)));
    if (has("resolve_retry")) main.push(btn("resolve-retry", TX("reply.retry"), () => hubActApproval(entry, item, "resolve", { as: "retry" }, "home.hub.toast_sent")));
    if (has("send-mail")) main.push(btn("send-mail", TX("reply.only_mail"), () => hubActApproval(entry, item, "send", { part: "mail" }, "home.hub.toast_sent")));
    if (has("dismiss")) quiet.push(btn("dismiss", TX("mail.remove"), () => hubActApproval(entry, item, "forget", {}, ""), "btn text tap-btn"));
  }
  return el("div", { class: "hub-foot hub-foot-send" },
    quiet.length ? el("div", { class: "hub-foot-quiet" }, ...quiet) : null,
    main.length ? el("div", { class: "hub-foot-main" }, ...main) : null);
}

function hubDetailApproval(entry, idx, total, nav) {
  const item = entry.item, d = item.draft || {}, editing = HUB.editingId === entry.id;
  const busy = HUB.busyId === entry.id || (typeof RA !== "undefined" && (RA.busy.has(item.ref) || RA.linking.has(item.ref) || RA.checking.has(item.ref)));
  const orig = hubOrigText(item), origBody = orig.text || (orig.loading ? TX("decision.org.loading") : TX("decision.org.none"));
  const mailKind = item.kind === "mail" || item.kind === "webmail", sg = editing ? HUB.stage : null;
  let syncEditBtns = () => {};
  const canRemoveAtt = editing && !item.pc && mailKind && !!(item.can && item.can.edit);
  const attNode = sg && mailKind && typeof draftFilesNode === "function"
    ? draftFilesNode({ ref: item.ref, toLabel: d.toLabel, attachments: entry.atts, attachIssues: d.attachIssues, hash: d.hash }, { t: item.conv, stage: sg.files, onstage: () => syncEditBtns() })
    : hubAttChips(entry.atts, canRemoveAtt);
  const issues = Array.isArray(d.attachIssues) && d.attachIssues.length ? el("div", { class: "hub-warn-line", role: "alert", text: d.attachIssues.join(" · ") }) : null;
  const rcptWarn = d.recipientWarning ? el("div", { class: "hub-warn-line", role: "alert", text: TX("decision.rcpt.check", { warning: d.recipientWarning }) }) : null;
  const ccList = Array.isArray(d.cc) ? d.cc : typeof drrSplit === "function" ? drrSplit(d.cc) : [];
  const rcptNode = sg && mailKind && typeof draftToNode === "function"
    ? draftToNode({ ref: item.ref, toLabel: d.toLabel, to: d.to, cc: d.cc, account: d.account, accountHeld: d.accountHeld, accounts: d.accounts, hash: d.hash }, { t: item.conv, edit: true, always: true, stage: sg.recv, onstage: () => syncEditBtns() })
    : (mailKind || ccList.length || d.account || d.accountHeld) && typeof rqRcptNode === "function"
      ? rqRcptNode({ label: d.toLabel || TX("decision.to"), to: d.to, cc: d.cc, account: d.account, accountHeld: d.accountHeld, mail: mailKind }) : null;
  const noteNodes = Array.isArray(d.notes) ? d.notes.map(n => el("div", { class: "dr-wn", text: n })) : [];
  const linkMailNode = typeof raLinkMailNode === "function" ? raLinkMailNode(item) : null;
  const send = item.send, isBad = !!(send && (send.state === "failed" || send.state === "unsure")), isSlow = !!(send && send.state === "queued" && send.slow);
  const isLive = !!(send && (send.state === "undo" || (send.state === "queued" && !send.slow) || send.state === "sending"));
  const sendBanner = hubSendBanner(item), decideNode = hubDecideNode(entry, item);
  const head = hubHeadNode(editing ? "pri" : send && send.state === "failed" ? "err" : "warn", editing ? TX("home.hub.badge_edit", { app: entry.channel }) : TX("home.hub.badge_reply", { app: entry.channel, i: idx, n: total }), entry, nav);

  const lm = d.mail && (d.mail.to || (Array.isArray(d.mail.cc) ? d.mail.cc.length : d.mail.cc) || d.mail.account || d.mail.accountHeld || d.mail.subject || d.mail.text) ? d.mail : null;
  const lmAtts = lm ? hubAttsOf(item, lm, !item.pc && !!lm.ref) : [];
  const lmCc = lm ? (Array.isArray(lm.cc) ? lm.cc : typeof drrSplit === "function" ? drrSplit(lm.cc) : []).map(rqClean).filter(Boolean).join(", ") : "";
  const lmEdit = !!(sg && !mailKind && lm && lm.ref && sg.ref === lm.ref && typeof draftToNode === "function");
  const linkedMailNode = lm ? el("div", { class: "hub-linked-mail" },
    el("div", { class: "hub-linked-hd" }, icon("mail"), el("span", { text: TX("home.hub.linked_mail") })),
    lmEdit ? draftToNode({ ref: lm.ref, toLabel: TX("decision.to"), to: lm.to, cc: lm.cc, account: lm.account, accountHeld: lm.accountHeld, accounts: lm.accounts, hash: d.hash }, { t: item.conv, edit: true, always: true, stage: sg.recv, onstage: () => syncEditBtns() })
      : el("div", { class: "hub-linked-meta" },
        lm.to ? el("div", { class: "hub-linked-row" }, el("span", { class: "hub-linked-k", text: TX("decision.to") }), el("span", { class: "hub-linked-v", text: rqClean(lm.to) || lm.to })) : null,
        lmCc ? el("div", { class: "hub-linked-row" }, el("span", { class: "hub-linked-k", text: TX("decision.cc") }), el("span", { class: "hub-linked-v", text: lmCc })) : null,
        lm.accountHeld || lm.account ? el("div", { class: "hub-linked-row" }, el("span", { class: "hub-linked-k", text: TX("reply.rcpt.account") }), el("span", { class: "hub-linked-v", text: lm.accountHeld ? TX("reply.rcpt.account_held") : lm.account })) : null,
        lm.subject ? el("div", { class: "hub-linked-row" }, el("span", { class: "hub-linked-k", text: TX("decision.subject") }), el("span", { class: "hub-linked-v", text: lm.subject })) : null),
    lmEdit && lm.subject ? el("div", { class: "hub-linked-meta" }, el("div", { class: "hub-linked-row" }, el("span", { class: "hub-linked-k", text: TX("decision.subject") }), el("span", { class: "hub-linked-v", text: lm.subject }))) : null,
    lm.recipientWarning ? el("div", { class: "hub-warn-line", role: "alert", text: TX("decision.rcpt.check", { warning: lm.recipientWarning }) }) : null,
    lm.text ? el("div", { class: "hub-linked-body", text: lm.text }) : null,
    lmEdit && typeof draftFilesNode === "function" ? draftFilesNode({ ref: lm.ref, toLabel: TX("decision.to"), attachments: lmAtts, attachIssues: lm.attachIssues, hash: d.hash }, { t: item.conv, stage: sg.files, onstage: () => syncEditBtns() })
      : lmAtts.length ? hubAttChips(lmAtts, false) : null,
    Array.isArray(lm.attachIssues) && lm.attachIssues.length && !lmEdit ? el("div", { class: "hub-warn-line", role: "alert", text: lm.attachIssues.join(" · ") }) : null) : null;

  let rightCol, foot;
  if (editing) {
    const canSave = () => { const ed = hubEditArgs(item); return !busy && !(ed.textChanged && !ed.text) && (!!HUB.draftText.trim() || ed.changed); };
    const saveBtn = el("button", { class: "btn tonal tap-btn hub-btn-save", type: "button", disabled: !canSave(), text: TX("home.hub.save_draft"), onclick: () => hubSaveDraft(entry, item, false) });
    const sendEditBtn = el("button", { class: "btn tap-btn hub-btn-send-edit", type: "button", disabled: busy || !HUB.draftText.trim(), text: TX("home.hub.send_edited"), onclick: () => hubSaveDraft(entry, item, true) });
    syncEditBtns = () => { saveBtn.disabled = !canSave(); sendEditBtn.disabled = busy || !HUB.draftText.trim(); };
    const ta = el("textarea", {
      id: "hub-draft-editor", class: "hub-editor", rows: "5", disabled: busy, "data-esc": "field",
      oninput: ev => { HUB.draftText = ev.currentTarget.value; syncEditBtns(); },
      onkeydown: ev => { if (imeKey(ev)) return; if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); hubResetEdit(); hubRepaint(true); } else if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); hubSaveDraft(entry, item, true); } },
    });
    ta.value = HUB.draftText;
    rightCol = el("div", { class: "hub-col-right" }, sendBanner, decideNode, rcptNode, rcptWarn, el("label", { class: "hub-col-lbl", for: "hub-draft-editor", text: TX("home.hub.edit_label") }), ta, attNode, issues, ...noteNodes, linkMailNode, linkedMailNode);
    foot = el("div", { class: "hub-foot hub-foot-edit" },
      el("div", { class: "hub-foot-quiet" },
        el("button", { class: "btn text tap-btn hub-btn-cancel", type: "button", disabled: busy, text: TX("common.cancel"), onclick: () => { hubResetEdit(); hubRepaint(true); } }),
        item.can && item.can.revise ? el("button", { class: "btn text tap-btn hub-btn-revise", type: "button", "data-k": "revise", disabled: busy, text: TX("reply.fix.note"), onclick: () => { hubResetEdit(); hubOpenFix(item); } }) : null),
      el("div", { class: "hub-foot-main" }, saveBtn, sendEditBtn));
  } else {
    rightCol = el("div", { class: "hub-col-right" }, sendBanner, decideNode, rcptNode, rcptWarn, el("span", { class: "hub-col-lbl", text: TX("home.hub.draft_label") }), el("div", { class: "hub-draft-body", text: d.text || "" }), attNode, issues, ...noteNodes, linkMailNode, typeof raCheckExternalNode === "function" ? raCheckExternalNode(item, "btn text tap-btn") : null, typeof rqLearnedNode === "function" ? rqLearnedNode(item) : null, linkedMailNode);
    if (isBad) {
      foot = hubSendFoot(entry, item, busy);
    } else if (isSlow) {
      const canFix = typeof raCanFix === "function" ? raCanFix(item) : !!(item.can && (item.can.edit || item.can.revise));
      foot = el("div", { class: "hub-foot hub-foot-send" },
        el("div", { class: "rq-send sending slow", role: "status" },
          el("span", { text: TX("reply.slow") }),
          el("div", { class: "dr-act dr-row rq-acts" },
            canFix ? el("button", { class: "btn tonal sm", type: "button", "data-k": "fix", disabled: busy, text: TX("decision.fix"), onclick: () => hubStartEdit(entry, item) }) : null,
            item.can && item.can.drop ? el("button", { class: "btn text sm", type: "button", "data-k": "drop", disabled: busy, text: TX("decision.drop"), onclick: () => hubDropApproval(entry, item) }) : null)));
    } else if (isLive && typeof rqSendNode === "function") {
      foot = el("div", { class: "hub-foot hub-foot-send" }, rqSendNode(item));
    } else {
      const canFix = typeof raCanFix === "function" ? raCanFix(item) : !!(item.can && (item.can.edit || item.can.revise));
      const mailLeft = !(item.can && item.can.send) && Array.isArray(item.can && item.can.sends) && item.can.sends.includes("send-mail");
      foot = el("div", { class: "hub-foot hub-foot-approval" },
        el("div", { class: "hub-foot-quiet" },
          el("button", { class: "btn danger tap-btn hub-btn-drop", type: "button", disabled: busy || !(item.can && item.can.drop), text: TX("home.hub.discard"), onclick: () => hubDropApproval(entry, item) }),
          el("button", { class: "btn text tap-btn hub-btn-hold", type: "button", disabled: busy, text: TX("home.hub.hold"), onclick: () => hubHoldApproval(entry, item) })),
        el("div", { class: "hub-foot-main" },
          el("button", { class: "btn tonal tap-btn hub-btn-edit", type: "button", disabled: busy || !canFix, text: TX("decision.fix"), onclick: () => hubStartEdit(entry, item) }),
          mailLeft
            ? el("button", { class: "btn tap-btn hub-btn-send", type: "button", "data-k": "send-mail", disabled: busy, text: TX("reply.only_mail"), onclick: () => hubActApproval(entry, item, "send", { part: "mail" }, "home.hub.toast_sent") })
            : el("button", { class: "btn tap-btn hub-btn-send", type: "button", disabled: busy || !(item.can && item.can.send), text: TX("common.send"), onclick: () => hubSendApproval(entry, item) })));
    }
  }

  const origPost = item.original && item.original.post ? String(item.original.post).trim() : "";
  const leftCol = el("div", { class: "hub-col-left" },
    el("span", { class: "hub-col-lbl hub-orig-lbl", text: TX("home.hub.orig_label") }),
    origPost ? el("div", { class: "hub-orig-post" }, el("span", { class: "hub-orig-post-k", text: TX("home.hub.orig_post") }), el("span", { class: "hub-orig-post-v", text: origPost })) : null,
    el("p", { class: "hub-orig-body" }, el("span", { class: "hub-orig-pref", text: TX("home.hub.orig_prefix") }), origBody));

  return el("section", { class: "hub-detail card card-swap", "data-kind": "approval", "data-id": entry.id },
    head, el("div", { class: "hub-cmp" }, leftCol, rightCol), foot);
}

function hubSyncChoices() {
  const box = $("#home-hub .hub-choices");
  if (!box) return;
  const customOn = HUB.pickedOpt === "custom";
  for (const row of box.children) {
    const isCustom = row.classList.contains("hub-choice-custom"), on = isCustom && customOn;
    row.classList.toggle("on", on);
    if (!isCustom) row.setAttribute("aria-pressed", "false");
    const ic = row.querySelector(".hub-choice-ic");
    if (ic) { ic.classList.toggle("on", on); clear(ic).append(icon(on ? "checkCircle" : "radio")); }
    const d = row.querySelector(".hub-choice-d");
    if (d) d.classList.toggle("on", on);
    const det = row.querySelector(".hub-detail-box");
    if (det && customOn) det.hidden = true;
  }
  const done = $("#home-hub .hub-btn-q-done");
  if (done) done.disabled = !!HUB.busyId || (customOn && !HUB.customText.trim());
}

function hubBodyNodes(body, notice, foldKey = "") {
  const raw = String(body || "").trim();
  if (!raw) return [];
  const quoted = !!(notice && typeof ntQuotes === "function" && ntQuotes(notice));
  const render = text => {
    const cleaned = notice && !quoted && typeof noticeKo === "function" ? noticeKo(text, typeof NK !== "undefined" ? NK : undefined) : text;
    const coded = !quoted && typeof ntCode === "function" ? ntCode(cleaned) : cleaned;
    if (typeof answerNode !== "function") return [el("p", { class: "hub-q-body", text })];
    const md = answerNode(coded, { cls: "md hub-q-body", lead: false }), imgs = typeof pathFiles === "function" ? pathFiles(md, notice && notice.pc) : null;
    return imgs ? [md, imgs] : [md];
  };
  const fold = foldKey && typeof ntFold === "function" ? ntFold(raw) : { head: raw, rest: "" }, out = render(fold.head);
  if (fold.rest) out.push(el("details", { class: "ds-more", open: HUB.moreOpen.has(foldKey), ontoggle: ev => { if (ev.currentTarget.open) HUB.moreOpen.add(foldKey); else HUB.moreOpen.delete(foldKey); } }, el("summary", { text: TX("conv.nt.more") }), ...render(fold.rest)));
  return out;
}

function hubDetailQuestion(entry, idx, total, nav) {
  const busy = HUB.busyId === entry.id;
  if (HUB.pickedFor !== entry.id) {
    HUB.pickedFor = entry.id;
    const rec = entry.options.find(o => o.rec);
    HUB.pickedOpt = rec ? rec.n : entry.options.length ? entry.options[0].n : "custom";
    HUB.detailText = ""; HUB.fieldVals = [];
  }
  const head = hubHeadNode("pri", TX("home.hub.badge_question", { i: idx, n: total }), entry, nav);
  const fileChips = entry.files && entry.files.length ? (typeof filesNode === "function" ? filesNode(entry.files) : el("div", { class: "hub-atts" }, ...entry.files.map(f => el("div", { class: "hub-att hub-att-ok" }, icon("clip"), el("span", { class: "hub-att-tx", text: [f.name || String(f.path || "").split("/").pop(), f.size].filter(Boolean).join(" · ") }))))) : null;
  const spCards = entry.spaces && entry.spaces.length && typeof spaceCardsNode === "function" ? spaceCardsNode(entry.spaces) : null;
  const bodyNodes = hubBodyNodes(entry.body, entry.notice, entry.id);
  const ctxBlock = bodyNodes.length || fileChips || spCards ? el("div", { class: "hub-q-ctx" }, ...bodyNodes, fileChips, spCards) : null;

  if (entry.subkind === "login" || entry.subkind === "monitor") {
    return el("section", { class: "hub-detail card card-swap", "data-kind": "question", "data-id": entry.id },
      head, ctxBlock,
      el("div", { class: "hub-foot hub-foot-alert" },
        el("button", { class: "btn text tap-btn", type: "button", disabled: busy, text: TX("home.hub.hold"), onclick: () => hubHoldQuestion(entry) }),
        el("button", { class: "btn tap-btn", type: "button", disabled: busy, text: entry.subkind === "login" ? TX("home.ny.relogin") : TX("decision.open"), onclick: () => hubSubmitQuestion(entry) })));
  }
  if (entry.notice && entry.notice.decision && entry.notice.decision.here) return el("section", { class: "hub-detail card card-swap", "data-kind": "question", "data-id": entry.id }, head, ctxBlock);
  const pickRow = o => {
    const on = HUB.pickedOpt === o.n, needDetail = hubNeedsDetail(o), fields = needDetail ? hubOptFields(o) : [];
    const descText = o.rec && o.desc && /^\s*[-*•]\s+/.test(o.desc) ? `${TX("home.hub.rec")}\n${o.desc}` : [o.rec ? TX("home.hub.rec") : "", o.desc || ""].filter(Boolean).join(" · ");
    const tx = el("div", { class: "hub-choice-tx" },
      el("div", typeof choiceInline === "function" ? { class: "hub-choice-t", safeHtml: choiceInline(o.label) } : { class: "hub-choice-t", text: o.label }),
      descText ? el("div", typeof choiceDescHtml === "function" ? { class: `hub-choice-d${on ? " on" : ""}`, safeHtml: choiceDescHtml(descText) } : { class: `hub-choice-d${on ? " on" : ""}`, text: descText }) : null);
    const ic = el("span", { class: `hub-choice-ic${on ? " on" : ""}` }, icon(on ? "checkCircle" : "radio"));
    const choose = () => {
      if (HUB.pickedOpt !== o.n) { HUB.pickedOpt = o.n; HUB.detailText = ""; HUB.fieldVals = []; }
      hubRepaint(true);
      if (needDetail) { const inp = $("#home-hub .hub-detail-in, #home-hub .hub-field-in"); if (inp) inp.focus(); }
    };
    let detailBox = null;
    if (on && needDetail) {
      if (fields.length > 1) {
        detailBox = el("div", { class: "hub-detail-box hub-fields", onclick: ev => ev.stopPropagation() }, ...fields.map((f, fi) => {
          const inp = el("input", { class: "hub-custom-in hub-field-in", type: "text", disabled: busy, "aria-label": f, "data-esc": "field",
            oninput: ev => { HUB.fieldVals[fi] = ev.currentTarget.value; const done = $("#home-hub .hub-btn-q-done"); if (done) done.disabled = busy || !hubFieldsValue(fields, HUB.fieldVals); },
            onkeydown: ev => { if (plainEnter(ev)) { ev.preventDefault(); hubSubmitQuestion(entry); } } });
          inp.value = HUB.fieldVals[fi] || "";
          return el("label", { class: "hub-field" }, el("span", { class: "hub-field-k", text: f }), inp);
        }));
      } else {
        const detIn = el("input", { class: "hub-custom-in hub-detail-in", type: "text", disabled: busy, placeholder: TX("decision.note.details"), "aria-label": TX("decision.note.details"), "data-esc": "field",
          onclick: ev => ev.stopPropagation(),
          oninput: ev => { HUB.detailText = ev.currentTarget.value; const done = $("#home-hub .hub-btn-q-done"); if (done) done.disabled = busy || !HUB.detailText.trim(); },
          onkeydown: ev => { if (plainEnter(ev)) { ev.preventDefault(); hubSubmitQuestion(entry); } } });
        detIn.value = HUB.detailText;
        detailBox = el("div", { class: "hub-detail-box", onclick: ev => ev.stopPropagation() }, detIn);
      }
    }
    return el("div", { class: `hub-choice${needDetail ? " hub-choice-detail" : ""}${on ? " on" : ""}`, role: "button", tabindex: "0", "data-n": String(o.n), "aria-pressed": String(on), onclick: choose, onkeydown: ev => { if (ev.target === ev.currentTarget && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); choose(); } } },
      needDetail ? el("div", { class: "hub-choice-top" }, tx, ic) : tx, needDetail ? detailBox : ic);
  };

  const d = entry.notice && entry.notice.decision, noCustom = entry.isAuth || !!(d && d.to && d.to.startsWith("schedule:"));
  const customOn = HUB.pickedOpt === "custom", customIn = noCustom ? null : el("input", {
    class: "hub-custom-in", type: "text", disabled: busy, placeholder: TX("home.hub.custom_ph"), "aria-label": TX("home.hub.custom_aria"), "data-esc": "field",
    onfocus: () => { if (HUB.pickedOpt !== "custom") { HUB.pickedOpt = "custom"; hubSyncChoices(); } },
    oninput: ev => { HUB.customText = ev.currentTarget.value; if (HUB.pickedOpt !== "custom") { HUB.pickedOpt = "custom"; hubSyncChoices(); } const done = $("#home-hub .hub-btn-q-done"); if (done) done.disabled = busy || !HUB.customText.trim(); },
    onkeydown: ev => { if (plainEnter(ev)) { ev.preventDefault(); hubSubmitQuestion(entry); } },
  });
  if (customIn) customIn.value = HUB.customText;
  const customRow = customIn ? el("div", { class: `hub-choice hub-choice-custom${customOn ? " on" : ""}`, onclick: ev => { if (ev.target !== customIn) customIn.focus(); if (HUB.pickedOpt !== "custom") { HUB.pickedOpt = "custom"; hubSyncChoices(); } } },
    el("div", { class: "hub-choice-top" }, el("div", { class: "hub-choice-t", text: TX("home.hub.custom") }), el("span", { class: `hub-choice-ic${customOn ? " on" : ""}` }, icon(customOn ? "checkCircle" : "radio"))), customIn) : null;

  const picked = HUB.pickedOpt !== "custom" ? entry.options.find(o => o.n === HUB.pickedOpt) : null;
  const pickedFields = picked ? hubOptFields(picked) : [];
  const canSubmit = !busy && (HUB.pickedOpt === "custom"
    ? !!HUB.customText.trim()
    : !!picked && (!hubNeedsDetail(picked) || (pickedFields.length > 1 ? !!hubFieldsValue(pickedFields, HUB.fieldVals) : !!HUB.detailText.trim())));
  const choices = el("div", { class: "hub-q-group" },
    el("span", { class: "hub-col-lbl", text: TX("home.hub.ask_how") }),
    el("div", { class: "hub-choices list" }, ...entry.options.map(pickRow), customRow));

  const foot = el("div", { class: "hub-foot hub-foot-q" },
    el("div", { class: "hub-foot-quiet" },
      el("button", { class: "btn danger tap-btn hub-btn-q-cancel", type: "button", disabled: busy, text: TX("common.cancel"), onclick: () => hubCancelQuestion(entry) }),
      el("button", { class: "btn text tap-btn hub-btn-q-hold", type: "button", disabled: busy, text: TX("home.hub.hold"), onclick: () => hubHoldQuestion(entry) })),
    el("button", { class: "btn tap-btn hub-btn-q-done", type: "button", disabled: !canSubmit, text: TX("home.hub.done_pick"), onclick: () => hubSubmitQuestion(entry) }));

  const goneNodes = entry.notice && ntIsDec(entry.notice) && typeof dcGoneNodes === "function" ? dcGoneNodes(entry.notice, true) : [];
  const goneBox = goneNodes.length ? el("div", { class: "dc-gonebox" }, ...goneNodes) : null;
  return el("section", { class: "hub-detail card card-swap", "data-kind": "question", "data-id": entry.id },
    head, ctxBlock, choices, goneBox, foot);
}

function hubDetailAlert(entry, idx, total, nav) {
  const tone = entry.tone === "fail" ? "err" : entry.tone === "warn" ? "warn" : "", busy = HUB.busyId === entry.id;
  const hasLedger = !!(entry.notice && typeof ledgerHasItems === "function" && ledgerHasItems(entry.notice.ledger)), hasOrder = !!(entry.notice && typeof orderHasCard === "function" && orderHasCard(entry.notice.order)), bodyNodes = hasLedger || hasOrder ? [] : hubBodyNodes(entry.body, entry.notice, entry.id);
  const markRead = () => (ntNeeds(entry.notice) ? hubRunBusy(entry.id, async () => { if (await ntIgnore(entry.notice)) hubAdvance(entry.id, TX("home.hub.toast_read")); }) : (ntRead(entry.notice), hubAdvance(entry.id, TX("home.hub.toast_read"))));
  const cardEl = hasLedger ? ledgerCardNode(entry.notice.ledger, { notice: entry.notice, inHub: true, onAllDone: () => { ntRead(entry.notice); hubAdvance(entry.id, TX("notice.ledger.all_done")); } }) : hasOrder ? orderCardNode(entry.notice.order, { notice: entry.notice, inHub: true }) : null;
  return el("section", { class: "hub-detail card card-swap", "data-kind": "alert", "data-id": entry.id },
    hubHeadNode(tone, TX("home.hub.badge_alert", { i: idx, n: total }), entry, nav),
    cardEl || (bodyNodes.length ? el("div", { class: "hub-q-ctx" }, ...bodyNodes) : null),
    el("div", { class: "hub-foot hub-foot-alert" },
      el("button", { class: "btn tonal tap-btn", type: "button", disabled: busy, text: TX("home.hub.mark_read"), onclick: markRead }),
      hasLedger || hasOrder ? null : el("button", { class: "btn tap-btn", type: "button", disabled: busy, text: TX("decision.open"), onclick: () => noticeOpen(entry.notice) })));
}

function hubTabsNode(q) {
  const defs = [
    ["all", TX("home.hub.tab_all")],
    ["approval", q.approvals.length ? TX("home.hub.tab_approval", { n: q.approvals.length }) : TX("home.hub.tab_approval_zero")],
    ["question", q.questions.length ? TX("home.hub.tab_question", { n: q.questions.length }) : TX("home.hub.tab_question_zero")],
    ["alert", q.alerts.length ? TX("home.hub.tab_alert", { n: q.alerts.length }) : TX("home.hub.tab_alert_zero")],
  ];
  return el("div", { class: "hub-tabs seg seg-full", role: "tablist", "aria-label": TX("home.hub.aria") }, ...defs.map(([k, label]) =>
    el("button", { type: "button", role: "tab", class: `tap-btn${HUB.filter === k ? " on" : ""}`, "data-filter": k, "aria-selected": String(HUB.filter === k), text: label, onclick: () => hubSetFilter(k) })));
}

function hubListNode(q, list, active) {
  const showQuiet = HUB.filter === "all" && q.primary.length > 0 && q.alerts.length > 0;
  const rows = list.map(e => {
    const on = !!active && active.id === e.id, isEdit = HUB.editingId === e.id, timeText = hubTimeText(e.at), subPri = isEdit || e.kind === "question", timeWarn = on && e.kind === "approval" && timeText === TX("home.ago.now");
    const subText = isEdit ? [TX("home.hub.editing_sub"), e.atts && e.atts.length ? TX("decision.attach.count", { n: e.atts.length }) : ""].filter(Boolean).join(" · ") : e.rowSub;
    const dotTone = e.sendSt === "failed" || e.tone === "fail" ? "err" : e.kind === "approval" || e.tone === "warn" ? "warn" : e.kind === "question" ? "pri" : "";
    return el("button", { type: "button", class: `hub-row tap-btn${on ? " on" : ""}`, "data-kind": e.kind, "data-id": e.id, "aria-current": on ? "true" : null, onclick: () => hubSelect(e.id) },
      el("span", { class: `hub-row-dot${dotTone ? ` ${dotTone}` : ""}`, "aria-hidden": "true" }), el("span", { class: "hub-row-tx" }, el("span", { class: "hub-row-t", text: e.rowTitle }), subText ? el("span", { class: `hub-row-s${subPri ? " pri" : ""}`, text: subText }) : null),
      el("span", { class: "hub-row-end" }, timeText ? el("span", { class: `hub-time${timeWarn ? " warn" : ""}`, text: timeText }) : null, el("span", { class: "hub-chev", "aria-hidden": "true" }, icon("chev"))));
  });
  if (showQuiet) {
    rows.push(el("button", { type: "button", class: "hub-quiet tap-btn", "data-kind": "alert", onclick: () => hubSetFilter("alert") },
      el("span", { class: "hub-quiet-l" }, icon("bellOff"), el("span", { text: TX("home.hub.quiet_alerts", { n: q.alerts.length }) })),
      el("span", { class: "hub-quiet-c", "aria-hidden": "true" }, icon("chev"))));
  } else if (HUB.filter === "alert") {
    rows.push(el("button", { type: "button", class: "hub-quiet tap-btn", onclick: () => nscGo() },
      el("span", { class: "hub-quiet-l" }, icon("bell"), el("span", { text: TX("home.hub.all_alerts") })),
      el("span", { class: "hub-quiet-c", "aria-hidden": "true" }, icon("chev"))));
  }
  return el("div", { class: "hub-list list" }, ...rows);
}
function hubEmptyDetail() {
  const node = emptyNode(TX("home.hub.empty"), null, { role: "status", more: [el("div", { class: "sup", text: TX("home.hub.empty_hint") }), el("button", { class: "btn tonal tap-btn", type: "button", text: TX("home.hub.empty_chat"), onclick: () => go("chat") })] });
  node.classList.add("hub-detail", "card-swap");
  return node;
}

function hubExtrasNode(netPend, followups) {
  const rows = [];
  if (netPend > 0) rows.push(el("button", { type: "button", class: "hub-extra-row tap-btn", onclick: () => go("network") }, icon("network"), el("span", { class: "hub-extra-tx", text: TX("home.hub.network_pending", { n: netPend }) }), el("span", { class: "nb warn", text: String(netPend) }), el("span", { class: "hub-chev", "aria-hidden": "true" }, icon("chev"))));
  for (const f of followups.slice(0, 3)) {
    const title = f.title || f.spaceTitle || f.spaceId || TX("common.spaces");
    rows.push(el("button", { type: "button", class: "hub-extra-row tap-btn", onclick: () => (f.spaceId ? go("space", f.spaceId) : go("spaces")) }, icon("spaces"), el("span", { class: "hub-extra-tx", text: TX("home.hub.space_followup", { title }) }), el("span", { class: "hub-chev", "aria-hidden": "true" }, icon("chev"))));
  }
  return rows.length ? el("div", { class: "hub-extras list" }, ...rows) : null;
}
function hubComputeSig(q, v, undos, netPend, followups) {
  const rowSig = e => `${e.id}:${e.at}:${e.rowTitle}:${e.rowSub}:${e.sendSt || ""}:${(e.atts || []).length}:${(e.spaces || []).join(",")}:${e.notice && typeof ledgerSig === "function" ? ledgerSig(e.notice.ledger) : ""}:${e.item && e.item.draft ? e.item.draft.hash || (e.item.draft.text || "").length : (e.body || "").length}`;
  return JSON.stringify([HUB.filter, HUB.selectedId, HUB.editingId, HUB.busyId, HUB.toastMsg, HUB.pickedOpt, HUB.removedAtts.size, HUB.moreOpen.size, typeof CDK !== "undefined" && CDK.openAll.has("hub"), typeof dcGoneKey === "function" ? dcGoneKey() : "", netPend, followups.map(f => `${f.key || f.spaceId}:${f.title || ""}`), undos.map(u => `${u.ref}:${u.send && u.send.state}`), q.approvals.length, q.questions.length, q.alerts.length, v.list.map(rowSig)]);
}
function hubBuildChildren() {
  const q = hubCollect(), v = hubVisible(q), tabs = hubTabsNode(q), listNode = hubListNode(q, v.list, v.active);
  const undos = typeof raItems === "function" && !relayCur() ? raItems().filter(i => i && i.send && i.send.state === "undo") : [];
  const netPend = S && !relayCur() && Number(S.networkPending) > 0 ? Number(S.networkPending) : 0;
  const followups = typeof spFollowupsGet === "function" && !relayCur() ? spFollowupsGet() : [];
  const sig = hubComputeSig(q, v, undos, netPend, followups);
  const undoBar = typeof raUndoBarNode === "function" ? raUndoBarNode(undos, "hub-undo") : null;
  const posIdx = v.active ? Math.max(0, v.list.findIndex(e => e.id === v.active.id)) : 0, nav = { pos: v.active ? posIdx + 1 : 0, total: v.list.length };
  const detail = !v.active ? hubEmptyDetail() : v.active.kind === "approval" ? hubDetailApproval(v.active, v.idx, v.total, nav) : v.active.kind === "question" ? hubDetailQuestion(v.active, v.idx, v.total, nav) : hubDetailAlert(v.active, v.idx, v.total, nav);
  if (v.active && v.list.length >= 2 && typeof cdkWireHub === "function") cdkWireHub(detail, v.list, posIdx, hubStep, hubSelect, () => hubRepaint(true));
  const extras = hubExtrasNode(netPend, followups);
  return { kids: [undoBar, tabs, listNode, detail, extras].filter(Boolean), hasRows: listNode.childElementCount > 0, hasUndo: !!undoBar, hasExtras: !!extras, sig };
}
const hubSync = () => hubRepaint(false);
function hubRepaint(force = true) {
  if (typeof current !== "undefined" && current !== "home") return;
  const host = $("#home-hub");
  if (!host) return;
  const active = typingIn();
  if (!force && active && host.contains(active) && HUB.selectedId && hubListOf(hubCollect()).some(e => e.id === HUB.selectedId)) { active.addEventListener("focusout", () => afterTap(() => hubRepaint(false)), { once: true }); return; }
  const { kids, hasRows, hasUndo, hasExtras, sig } = hubBuildChildren();
  if (!force && host.dataset.hubSig === sig) return;
  HUB.sig = sig; host.dataset.hubSig = sig;
  host.classList.toggle("hub-single", !hasRows); host.classList.toggle("has-undo", hasUndo); host.classList.toggle("has-extras", hasExtras); clear(host).append(...kids);
}
function homeHubNode() {
  const { kids, hasRows, hasUndo, hasExtras, sig } = hubBuildChildren();
  HUB.sig = sig;
  return el("section", { id: "home-hub", class: `hub${hasRows ? "" : " hub-single"}${hasUndo ? " has-undo" : ""}${hasExtras ? " has-extras" : ""}`, "data-hub-sig": sig, "aria-label": TX("home.hub.aria") }, ...kids);
}
