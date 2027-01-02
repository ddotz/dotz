/* ---------- decision card: a question that waits on the owner, docked above the composer ---------- */
// Choice block (MODE.md "Message layout"): `**1) name**`, then one description line; a `결정:` line titles a block.
// Several blocks = several decisions: the card walks them one at a time and sends the numbers as "1-2".
const CH_OPT = /^\s*(?:\*\*)?\s*(\d+)\)\s*(.+?)\s*(?:\*\*)?\s*$/;
// Older messages, and gateways on an older version, still mark one option as recommended. Mirrors stripRecommendMark in hub/choices.ts.
function stripRecMark(text) { return text.replace(/^([ \t]*>?[ \t]*(?:\*\*)?[ \t]*\d{1,2}(?:\)|\.[ \t]).*?)[ \t]*(?:(?:←|<-)[ \t]*(?:추천|recommended)|\([ \t]*(?:추천|권장|recommended)[ \t]*\))/gim, "$1"); }
const CH_HEAD = /^\s*(?:\*\*)?\s*(?:결정|decision(?: needed)?)(?:\s*#?\d{1,2})?\s*[:：]\s*(.*?)\s*(?:\*\*)?\s*$/i;
// A head written twice ("결정: [ask] 결정: <question>") is one head. Mirrors oneHead in hub/choices.ts.
const CH_DOUBLED = /^(\s*(?:\*\*)?\s*(?:결정|decision(?: needed)?)(?:\s*#?\d{1,2})?\s*[:：]\s*)(?:\[[^\[\]`\n]{1,10}\](?!\()[ \t]*|(?:결정|decision(?: needed)?)\s*[:：][ \t]*)+/i, chHead = l => CH_HEAD.exec(l.replace(CH_DOUBLED, "$1"));
const CH_CLOSE = /번호(?:로|를).*(?:답|알려)/;
// An option that needs detail (tap opens a text field; the answer goes out as `n) label - <text>`): the bot marks it with a trailing ` …` on the name
// (stripped from the label), or it is guessed from a negative / edit label or a description that asks for text. Mirrors hub/choices.ts detailOf.
const DETAIL_MARK = /\s*…\s*$/, DETAIL_LABEL = /^(?:안\s*됨|안\s*돼|고치기|수정)/, DETAIL_DESC = /(?:적어|알려|써|말해)\s*(?:주|줘|달라|세요)|내용.*(?:적|알려|써)/;
const detailOf = o => !!o.detail || DETAIL_LABEL.test(o.label) || DETAIL_DESC.test(o.desc || "");
const unnumbered = l => l.replace(/^(?:\d{1,2}[).]\s+)+/, "").trim() || l;
const CH_FENCE = /^\s*```/, CH_SPACE = /^\s*\[space:[a-z0-9][a-z0-9-]{0,39}\]\s*$/;
const isDescLine = nx => nx !== undefined && !!nx.trim() && !/^\s*\[file\]\s+\S/.test(nx) && !CH_SPACE.test(nx) && !CH_OPT.test(nx) && !CH_HEAD.test(nx) && !CH_CLOSE.test(nx) && !CH_FENCE.test(nx);
// A list item or an indented line right under an option's description is part of it (what to answer when it is picked): the card shows it on its face.
// Mirrors isSubLine / descEnd in hub/choices.ts.
const chSubLine = l => isDescLine(l) && /^(?:\s*[-*•]\s+\S|[ \t]{2,}\S)/.test(l);
const chDescEnd = (lines, at) => { let i = at; while (chSubLine(lines[i + 1])) i++; return i; };
// The message text without its option lines (and their description lines): the buttons show them, so the body must not repeat them.
function stripChoices(text) {
  const lines = stripRecMark(String(text ?? "")).split("\n"), out = [];
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    if (CH_FENCE.test(lines[i])) fence = !fence;
    if (fence || CH_FENCE.test(lines[i]) || !CH_OPT.test(lines[i])) { out.push(lines[i]); continue; }
    if (isDescLine(lines[i + 1])) i = chDescEnd(lines, i + 1);
  }
  return out.filter(l => !CH_CLOSE.test(l)).join("\n").replace(/\n{3,}/g, "\n\n");
}
// A body whose card shows the options: the question line loses its "결정:" label, and goes when `title` (the card's head) already says it. Text without an inline card reads as a sentence.
const choiceBody = (text, title) => stripChoices(text).split("\n").flatMap(l => { const q = (chHead(l) || [])[1]; return q === undefined ? [l] : q && q !== title ? [q] : []; }).join("\n").trim();
// Text on a surface that holds no options (a notice that is no decision, a report card): a choice block goes whether or not its question is still open; any other numbered list stays.
function choiceFree(text) {
  const t = String(text ?? "").replace(/^[ \t]*\d{1,2}\.[ \t]+(?=(?:\*\*)?[ \t]*결정[ \t]*[:：])/gm, "");   // text that never passed the hub (a peer's message) can number its heads
  return parseChoices(t).blocks.length ? choiceBody(t) : text;
}
function parseChoices(text) {
  const OPT = CH_OPT, HEAD = CH_HEAD;
  const lines = stripRecMark(String(text ?? "")).replace(/^\s*\[[^\]\n]+\][ \t]*/, "").split("\n");
  let i = 0, question = "", cur = null;
  while (i < lines.length && !lines[i].trim()) i++;
  if (i < lines.length && !OPT.test(lines[i]) && !HEAD.test(lines[i]) && !CH_FENCE.test(lines[i])) question = lines[i++].trim();
  const blocks = [];
  let fence = false;
  for (; i < lines.length; i++) {
    if (CH_FENCE.test(lines[i])) { fence = !fence; continue; }
    if (fence) continue;
    const h = chHead(lines[i]);
    if (h) { cur = { title: h[1].trim(), options: [], headed: true }; blocks.push(cur); continue; }
    const m = OPT.exec(lines[i]);
    if (!m) { if (cur && cur.headed && !cur.options.length && chEvidence(lines[i])) (cur.evidence = cur.evidence || []).push(lines[i].trim()); continue; }
    const n = Number(m[1]);
    if (!cur || (cur.options.length && n <= cur.options[cur.options.length - 1].n)) { cur = { title: "", options: [] }; blocks.push(cur); }
    let desc = "";
    const nx = lines[i + 1];
    if (isDescLine(nx)) { const end = chDescEnd(lines, i + 1); desc = lines.slice(i + 1, end + 1).map(l => l.trim()).join("\n"); i = end; }
    const raw = m[2].replace(/^\*+|\*+$/g, "").trim();
    cur.options.push({ n, label: unnumbered(raw.replace(DETAIL_MARK, "").trim()), desc, ...(DETAIL_MARK.test(raw) ? { detail: true } : {}) });
  }
  // Only a block a "결정:" line opened holds options (mirrors hub/choices.ts parseDecisions): a numbered or bold list in the body is text.
  return { question, blocks: blocks.filter(b => b.headed && b.options.length > 1) };
}
// Buttons for a message with the [ask] marker, or with any other marker (or none) when it holds a "결정:" choice block of 2+ options
// (same rule as hub/notices.ts decisionsOf): a plain reply with a bare "1)" list stays text. The gateway's own alert keeps its looser rule.
const isChoiceMsg = pc => pc.blocks.some(b => b.options.length > 1);
const isHeadedChoice = pc => pc.blocks.some(b => b.headed && b.options.length > 1);
const choiceAsks = (e, tone, pc) => tone === "ask" || isHeadedChoice(pc) || (e.kind === "out" && e.source === "gateway" && e.target === "alert" && isChoiceMsg(pc));
const DC = { cur: null, picks: {}, step: {}, fold: {}, st: {}, edit: {}, fresh: "", note: {}, fv: {} };
const dcUnfold = t => { DC.fold[t] = false; };
const dcMarkSent = (key, pick) => { DC.picks[key] = [pick]; DC.st[key] = "sent"; delete DC.edit[key]; };
const dcForget = (t, id) => { for (const k of new Set([...Object.keys(DC.st), ...Object.keys(DC.picks), ...(id != null ? [`dk:${id}`] : [])])) if (k.startsWith(`${t}|`) || (id != null && k === `dk:${id}`)) { delete DC.st[k]; delete DC.picks[k]; delete DC.step[k]; delete DC.fv[k]; } };
function parseFieldsNote(opt, note) {
  const fields = opt && typeof optFields === "function" ? optFields(opt) : [];
  if (fields.length <= 1) return null;
  const names = fields.map(fieldName), map = new Map();
  let cur = "";
  for (const part of String(note || "").split(/;\s*/)) { const m = /^([^:：]+)[:：]\s*(.*)$/.exec(part.trim()); if (m && names.includes(m[1].trim())) { cur = m[1].trim(); map.set(cur, m[2].trim()); } else if (cur) map.set(cur, `${map.get(cur)}; ${part.trim()}`); }
  return names.map(k => map.get(k) || "");
}
const dcGiveBack = (n, opt, note) => { const dc = decisionOf(n.decision.to), bi = !dc ? -1 : dc.each ? dc.blocks.findIndex(b => b.nd && String(b.nd.id) === String(n.id)) : dc.at === n.decision.reply_to ? 0 : -1; if (bi >= 0) { DC.edit[dc.key] = { bi, opt }; DC.note[dc.key] = note; const fv = parseFieldsNote(opt, note); if (fv) DC.fv[dc.key] = fv; dcUnfold(dc.t); } };
{ const k = kept("dc", () => ({ edit: DC.edit, note: DC.note })) || {}; Object.assign(DC.edit, k.edit); Object.assign(DC.note, k.note); }   // the open field and its text outlive a reload (01-core.js kept)
// A draft waiting for send approval (hub/draft-approval.ts): the notice carries it, the sheet shows it above 보내기 / 고치기 / 보내지 않기.
const DRAFT_EDIT = "고치기", DRAFT_OWN = "어떻게 보낼지 직접 입력";
// The draft options that carry the owner's text: 고치기 (what to change) and the send mode 직접 입력 (how to send). Mirrors hub draftNeedsText.
const draftAsksText = o => o.label === DRAFT_EDIT || o.label === DRAFT_OWN;
const hashOf = s => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return h.toString(36); };
// Several open decisions are navigable as a deck; each notice answers individually while the rest wait.
const dcGone = t => isLaneT(t) && (i => i.known && !i.alive && !i.resumable)(targetInfo(t));
const DC_GONE = TX("decision.gone");
function decisionGroup(t) {
  if (dcGone(t)) return null;
  const open = NT.items.filter(n => ntOpenDec(n) && !n.pc && !n.decision.draft && !n.decision.assumed && n.decision.options.length && n.decision.to === t && n.decision.reply_to);
  if (!open.length) return null;
  const at = typeof cdkDockActiveAt === "function" ? cdkDockActiveAt(t) : open.map(n => n.decision.reply_to).sort().pop();
  const mine = open.filter(n => n.decision.reply_to === at), lone = mine.every(n => n.decision.group === 1);
  const m = lone && ts(t).msgs.find(e => e.ts === at && !e.update_key);
  return { key: m ? `${t}|${hashOf(parseTone(noHandoff(String(m.text ?? ""))).text.trim())}` : `${t}|g:${at}`, t, sig: `g:${at}`, at, each: true, lone, question: mine.length === 1 ? ntPlain(mine[0].title) : "", blocks: mine.map(n => ({ title: ntPlain(n.title), ...(n.decision.evidence ? { evidence: n.decision.evidence } : {}), options: n.decision.options, nd: n })) };
}
function decisionOf(t) {
  if (isRelayT(t)) return typeof rvlDecision === "function" ? rvlDecision(t) : null;
  const one = decisionOne(t), grp = decisionGroup(t);
  if (!grp || !one) return grp || one;
  if (typeof cdkDockGroups === "function" && cdkDockGroups(t).length > 1 && grp.at !== one.at) return grp;
  return grp.lone || msOf(one.at) > msOf(grp.at) ? one : grp;
}
// A peer gateway's line (dotz_peer send, a handoff) sits in the conversation as a message, but the owner did not say it. Mirrors hub ownerReplied.
const ownerSaid = e => OWNER.has(e.kind) && !peerMsgOf(e);
function decisionOne(t) {
  if (!S) return null;
  const info = targetInfo(t), s = ts(t);
  if (dcGone(t)) return null;
  let raw = "", at = "";
  if (info.ask) { if (ntLaterAt(t, info.ask.at)) return null; raw = String(info.ask.text); at = info.ask.at || ""; }
  else {
    for (let k = s.msgs.length - 1; k >= 0; k--) {
      const e = s.msgs[k];
      if (ownerSaid(e)) return null;
      // An alert or worklog post is not part of the conversation: it never cancels a question that still waits (the real case: a token-audit
      // alert and the night worklog landed after a decision, the card went away and the buttons greyed while the notice still held it open).
      if ((e.kind !== "out" && e.kind !== "lane_report") || e.update_key) continue;
      const p = parseTone(noHandoff(String(e.text ?? ""))), choice = choiceAsks(e, p.tone, parseChoices(p.text));
      // In 알림 / 작업 기록 an ordinary post is not a reply: it never cancels a question that still waits above it.
      if (isFixedT(t) && p.tone !== "ask" && !choice) continue;
      // A session's own message in its chat counts only as a choice block; its [ask] is the session's pendingAsk (above).
      if (typeof e.source === "string" && e.source.startsWith("lane:") && !(isLaneT(t) && p.tone !== "ask" && choice)) continue;
      if (p.tone !== "ask" && !choice) return null;
      raw = String(e.text ?? ""); at = e.ts; break;
    }
    if (!raw) return null;
  }
  const pt = parseTone(noHandoff(raw)), body = pt.text, pc = parseChoices(body);
  if (!info.ask && !pc.blocks.length) return null;
  if (at && s.msgs.some(e => ownerSaid(e) && msOf(e.ts) > msOf(at))) return null;
  // Its notices settle wherever it is answered (here, the 모니터링 queue, a draft sent or dropped there: hub/notices.ts settleHandledDrafts),
  // with no owner message in this conversation: once none of them is open the message no longer waits.
  if (at && dcSettledAt(t, at)) return null;
  const sig = hashOf(body.trim());
  // A status message ([done] ...) that ends in a choice block: its first line is the status, so the block's own title is the question.
  const question = !info.ask && pc.blocks.length === 1 && pc.blocks[0].title ? pc.blocks[0].title : pc.question;
  return { key: `${t}|${sig}`, t, sig, at, question, blocks: pc.blocks };
}
const dcSettledAt = (t, at) => { const ns = NT.items.filter(n => ntIsDec(n) && !n.pc && n.decision.to === t && n.decision.reply_to === at); return ns.length > 0 && !ns.some(ntOpenDec); };
async function answerDecision(dc, text, opt, note) {
  const t = dc.t, lane = isLaneT(t) ? laneOf(t) : "";   // the card's own conversation: the notice sheet may answer for one that is not on screen
  DC.st[dc.key] = "sending"; paintDecision();
  const nd = opt && dc.blocks.length === 1 ? ntFor(t, dc.at, opt) : null;
  try {
    // A card with one block whose question is a decision notice answers through the notice path (30-notices.js), so both stay in step.
    const held = nd ? await ntPost(nd, opt.n, note, undefined, opt.label) : null;
    // The agent gets the question with each chosen option and the asking message (hub/intake.ts decisionLines); the bubble stays short.
    const pk = DC.picks[dc.key] || [], picks = dc.blocks.flatMap((b, i) => (pk[i] ? [{ q: b.title || dc.question || "", n: pk[i].n, label: pk[i].label, ...(pk[i].note && !dc.draft ? { note: pk[i].note } : {}) }] : []));
    const p = nd ? null : sendMsgOut(t, text, { text, ...(picks.length ? { picks } : {}), ...(dc.at ? { reply_to: dc.at } : {}), ...(lane ? { lane } : {}), ...(isProjT(t) ? { project: projOf(t) } : {}), ...(isMailT(t) ? { mail: mailOf(t) } : {}), ...(isRowT(t) ? { conv: t } : {}), ...(isWorking(t) ? { mode: "steer" } : {}) });
    if (!nd && typeof optRunStart === "function") optRunStart(t); const r = p ? await p : null;
    if (!nd && (r === null || (r && r.queued)) && typeof optRunClear === "function") optRunClear(t); else if (!nd && r && !r.queued) scheduleState(150);
    if (r && r.queued) { putQueue(QUEUE.filter(i => i.id !== r.queued.id).concat(r.queued)); renderQueue(); }
    DC.st[dc.key] = "sent"; delete DC.edit[dc.key]; delete DC.note[dc.key]; delete DC.fv[dc.key]; dcHeldToast(nd, held, false); if (t === target) { putChatStick(true); scrollChat(true); }
  } catch (e) { if (!nd && typeof optRunClear === "function") optRunClear(t); delete DC.st[dc.key]; if (dc.blocks.length === 1) delete DC.picks[dc.key]; if (note) DC.edit[dc.key] = { bi: 0, opt }; if (!dcGoneFail(nd, e, opt, note)) toast(e.message, true); }
  paintDecision();
}
const needsNote = (dc, opt) => (dc.draft ? draftAsksText(opt) : detailOf(opt));
const pickSay = o => `${o.n}) ${o.label}${o.note ? ` - ${o.note}` : ""}`;
function pickOption(dc, bi, opt, note, typed) {
  if (DC.st[dc.key]) return;
  if (dc.draft && (DRAFT_ACTS[opt.label] || [])[0] === "send" && drfUploading(dc.draft)) { toast(TX("chat.send.uploading")); return; }
  // A mail whose files disagree with its words is not sent by 보내기: the owner is shown what is off and 이대로 보내기 is the pick that sends it (cancel keeps the card).
  const iss = dc.draft ? rqIssuesDraft(dc.draft) : null, asIs = iss && dc.blocks[bi] && dc.blocks[bi].options.find(o => o.label === "이대로 보내기");
  if (asIs && opt.label === "보내기" && !opt.sure) { rqAsIsAsk(iss).then(ok => ok && drfSure(dc.draft, dc.t).then(s => s && pickOption(dc, bi, { ...asIs, sure: true }, note))); return; }
  if (opt.label === "보내기" && !opt.sure && dc.draft) {
    const hasSt = dc.draft.ref && typeof DRF !== "undefined" ? DRF.st[dc.draft.ref] : null, m = dc.draft.mail;
    if (iss || dc.draft.warning || dc.draft.recipientWarning || (dc.draft.attachments || []).length || (hasSt && !hasSt.canAttach) || (dc.draft.ref && typeof DRF !== "undefined" && DRF.wait && DRF.wait[dc.draft.ref]) || (m && (m.warning || m.recipientWarning || (m.attachments || []).length))) {
      (iss ? rqAsIsAsk(iss) : Promise.resolve(true)).then(ok => ok && drfSure(dc.draft, dc.t).then(s => s && pickOption(dc, bi, { ...opt, sure: true }, note))); return;
    }
  }
  // fresh: the paint that draws the field this tap opened gives it the focus, once; a later live repaint never takes the focus
  if (!note && !typed && needsNote(dc, opt)) { DC.edit[dc.key] = { bi, opt }; DC.fresh = dc.key; dcUnfold(dc.t); paintDecision(); return; }
  const p = DC.picks[dc.key] || [];
  DC.picks[dc.key] = p;
  p[bi] = note ? { ...opt, note } : opt;
  // The typed reason stays until the answer went through (answerDecision, answerEach); a mark among several decisions holds it in its pick.
  delete DC.edit[dc.key]; if (!dc.each && dc.blocks.length > 1) delete DC.note[dc.key];
  if (dc.each) { answerEach(dc, bi, opt, note); return; }
  // Several decisions (owner 2026-11-01): a pick only marks that decision (and can be changed); nothing goes out until 보내기 (dcSendAll).
  if (dc.blocks.length > 1) { paintDecision(); return; }
  answerDecision(dc, pickSay(p[0]), p[0], note);
}
async function answerEach(dc, bi, opt, note) {
  DC.st[dc.key] = "sending"; paintDecision();
  try { dcHeldToast(dc.blocks[bi].nd, await ntPost(dc.blocks[bi].nd, opt.n, note, undefined, opt.label), false); delete DC.note[dc.key]; delete DC.fv[dc.key]; } catch (e) { if (note) DC.edit[dc.key] = { bi, opt }; if (!dcGoneFail(dc.blocks[bi].nd, e, opt, note)) toast(e.message, true); }
  delete DC.picks[dc.key]; delete DC.step[dc.key];
  // The last question of the card answered: it leaves through dcLeave (fades, then goes) like any answered card; the others still wait on the card.
  if (decisionOf(dc.t)) delete DC.st[dc.key]; else DC.st[dc.key] = "sent";
  paintDecision();
}
function dcSendAll(dc) {
  const p = DC.picks[dc.key] || [];
  if (DC.st[dc.key] || dc.blocks.some((_, i) => !p[i])) return;
  answerDecision(dc, `결정 답: ${dc.blocks.map((_, i) => pickSay(p[i])).join(" · ")}`);
}
function multiNodes(dc, picks, st) {
  const got = dc.blocks.filter((_, i) => picks[i]).length, all = got === dc.blocks.length;
  const blks = dc.blocks.map((b, i) => el("div", { class: "dc-blk" }, el("div", { class: "dc-sub", text: `${picks[i] ? "✓ " : ""}${b.title || TX("decision.n", { n: i + 1 })}` }), dcEvNode(b), ...b.options.map(o => choiceRow(dc, i, o, picks, st))));
  const deck = dc.blocks.length > 1 ? el("div", { class: "dc-multi-deck" }, ...blks) : blks[0];
  return [deck, dc.each ? null : el("button", { class: "btn dc-send", type: "button", disabled: !!st || !all, onclick: () => dcSendAll(dc) }, all ? TX("common.send") : TX("decision.send_progress", { got, total: dc.blocks.length }))].filter(Boolean);
}
// The files a draft sends along (hub/draft-approval.ts `> 첨부:` lines): one row per file, the row opens the file that will go out
// (GET /api/drafts/<ref>/files/<n>, hub/draft-files.ts; through the peer proxy for a peer's draft). `첨부 없음` = the draft carries no file, said on
// every draft (owner 2026-11-16); `warning` = the text says it sends a file but none is set (it goes away once a file is added).
// A mail reply draft of reply-drafts can change its files here (hub/draft-attach.ts): 파일 추가 = a file of this device or of the mail
// app's 첨부 파일 폴더, x = take one off. The live list (DRF.st) replaces the one written in the message. o.t = the draft's conversation
// (a peer's draft is changed on its own computer), o.edit false = read only, o.warn = a box the warning is drawn into instead of under the files.
const DR_IMG = /\.(png|jpe?g|gif|webp|avif|heic)$/i;
const drMap = (max = 500) => { const m = new Map(); return new Proxy(Object.create(null), { get: (_, k) => (typeof k === "string" ? m.get(k) : undefined), set: (_, k, v) => { if (typeof k === "string") { if (m.has(k)) m.delete(k); m.set(k, v); while (m.size > max) m.delete(m.keys().next().value); } return true; }, deleteProperty: (_, k) => { if (typeof k === "string") m.delete(k); return true; }, has: (_, k) => typeof k === "string" && m.has(k), ownKeys: () => [...m.keys()], getOwnPropertyDescriptor: (_, k) => (typeof k === "string" && m.has(k) ? { enumerable: true, configurable: true, value: m.get(k) } : undefined) }); };
const DRF = { st: drMap(), pc: drMap(), menu: drMap(), lib: drMap(), busy: drMap(), wait: drMap(), again: drMap(), hash: drMap(), gen: drMap() };
const drfUploading = d => [d.ref, d.mail && d.mail.ref].some(r => r && DRF.busy[r]);
function drForget(ref) { drfStale(ref); delete DRF.lib[ref]; delete DRR.st[ref]; }
function drPurge(d) { for (const r of [typeof d === "string" ? d : d && d.ref, d && d.mail && (d.mail.ref || d.mail.id)]) if (r) { for (const k of ["st", "pc", "menu", "lib", "busy", "wait", "again", "hash", "gen"]) delete DRF[k][r]; for (const k of ["st", "pc", "busy", "add", "edit"]) delete DRR[k][r]; } }
function drSeen(ref, hash) { if (!ref || !hash || DRF.hash[ref] === hash) return; drForget(ref); DRF.hash[ref] = hash; }
function drfFrom(ref, t) { DRF.pc[ref] = t ? pqPc(t) : null; }
const DRF_WIRE_MAX = 10 * 1024 * 1024, drfPath = (ref, tail) => `/api/drafts/${enc(ref)}/${tail}`, drfNone = { files: [], canAttach: false, library: false, editable: false, failed: true };
function drfStale(ref) { DRF.gen[ref] = (DRF.gen[ref] || 0) + 1; delete DRF.st[ref]; delete DRF.wait[ref]; }
function drfLoad(ref) {
  if (DRF.wait[ref]) return DRF.wait[ref];
  const gen = DRF.gen[ref] || 0, keep = v => { if ((DRF.gen[ref] || 0) === gen) DRF.st[ref] = v; };
  const p = api(drfPath(ref, "files")).then(r => keep(r && Array.isArray(r.files) ? r : drfNone), () => keep(drfNone)).finally(() => { if (DRF.wait[ref] === p) delete DRF.wait[ref]; });
  return (DRF.wait[ref] = p);
}
async function drfWrite(ref, body) {
  const r = await api(drfPath(ref, "files"), "POST", body, body.data ? 0 : CARD_WAIT_MS).catch(async e => { if (e && e.status === 409) { drfStale(ref); await drfLoad(ref); } throw e; });
  drfStale(ref);
  DRF.st[ref] = { files: r.files, canAttach: r.canAttach, library: r.library, editable: r.editable, attachIssues: r.attachIssues, tracked: r.tracked, original: r.original };
}
async function drfHold(ref, job) { DRF.busy[ref] = true; try { return await job(); } finally { DRF.busy[ref] = false; } }
// 보내기 on a draft whose mail account cannot send files: the owner is asked once more (resolves true to go on).
async function drfSure(d, t, o = {}) {
  if (!d) return true;
  const rw = (o.part !== "mail" && d.recipientWarning) || (o.part !== "reply" && d.mail && d.mail.recipientWarning) || "";
  if (rw && !(await ask(TX("reply.rcpt.check_title"), TX("reply.rcpt.check_body", { warning: rw }), TX("decision.send_anyway")))) return false;
  const st0 = d.ref ? DRF.st[d.ref] : null;
  const parts = [
    o.part !== "mail" && d.ref && (o.mail || d.toLabel === "받는이" || !d.toLabel || (st0 && !st0.canAttach) || (d.attachments || []).length || (d.attachIssues || []).length || d.warning) ? d : null,
    o.part !== "reply" && d.mail && d.mail.ref ? d.mail : null,
  ].filter(Boolean);
  for (const p of parts) {
    if (!DRF.st[p.ref]) { DRF.pc[p.ref] = t ? pqPc(t) : null; await drfLoad(p.ref); }
    const st = DRF.st[p.ref], hasIssues = !!((st.attachIssues && st.attachIssues.length) || (p.attachIssues && p.attachIssues.length));
    if (st.tracked === false && (p.attachments || []).length && !(await ask(TX("decision.attach.unknown_title"), TX("decision.attach.unknown_body"), TX("decision.send_anyway")))) return false;
    if (st.editable && !st.canAttach && (st.files.length || (p.attachments || []).length || p.warning || hasIssues) && !(await ask(TX("decision.attach.without_title"), TX("decision.attach.without_body"), TX("decision.send_anyway")))) return false;
  }
  return true;
}
function draftFilesNode(d, o = {}) {
  const ref = d.ref, sg = o.stage, box = el("div", { class: "dr-files" });
  if (ref) { DRF.pc[ref] = o.t ? pqPc(o.t) : null; drSeen(ref, d.hash); }
  const pickers = el("input", { type: "file", multiple: true, hidden: true, "aria-label": TX("decision.file.pick") });
  const photos = el("input", { type: "file", accept: "image/*", multiple: true, hidden: true, "data-k": "photo-pick", "aria-label": TX("decision.file.photo") });
  const run = async (job, again) => {
    DRF.busy[ref] = true; delete DRF.again[ref]; paint();
    try { await job(); } catch (e) { if (again) DRF.again[ref] = again; toast(e instanceof TypeError ? TX("decision.err.offline_act") : e.message, true); }
    DRF.busy[ref] = false; paint();
  };
  const put = (mark, job, again) => { if (!sg) return run(job, again); mark(); DRF.menu[ref] = ""; paint(); o.onstage(); };   // one change: marked on the stage, or written at once
  const addAll = list => put(() => sg.add.push(...list.map(f => ({ name: f.name, size: mailSize(f.size), file: f }))), async () => { for (; list.length; list.shift()) await drfUpload(ref, list[0]); DRF.menu[ref] = ""; }, () => addAll(list));
  for (const input of [pickers, photos]) input.onchange = async () => { const list = [...input.files]; input.value = ""; try { addAll(await Promise.all(list.map(upNamed))); } catch (e) { toast(e.message, true); } };
  const openLib = async () => {
    DRF.menu[ref] = DRF.menu[ref] === "lib" ? "" : "lib"; paint();
    if (DRF.menu[ref] !== "lib" || DRF.lib[ref]) return;
    try { DRF.lib[ref] = (await api(drfPath(ref, "library"))).items; } catch (e) { DRF.lib[ref] = []; toast(e.message, true); }
    paint();
  };
  function paint() {
    const st = ref ? DRF.st[ref] : null, live = !!st && !st.failed && st.tracked !== false;
    // Files named in the message that dotz did not stage itself: the names stand, with a plain line saying the session attaches them.
    const named = !!st && st.tracked === false && Array.isArray(d.attachments) && d.attachments.length > 0;
    // at: a file's place on the draft. A file the panel only marked (sg.add) has none yet, and the ones it marked as taken off are left out.
    const fl = (live ? st.files : Array.isArray(d.attachments) ? d.attachments : []).map((f, at) => ({ ...f, at })).filter(f => !sg || !sg.remove.some(r => r.name === f.name)).concat(sg ? sg.add : []);
    const can = live && st.editable && o.edit !== false, busy = !!DRF.busy[ref] || !!o.hold;   // o.hold: the sheet is sending; the rows stay, off
    const warn = d.warning && !fl.length;
    const noSend = live && st.editable && !st.canAttach && (fl.length || d.warning);
    const issues = live && Array.isArray(st.attachIssues) ? st.attachIssues : d.attachIssues || [];
    const warns = [
      issues.length ? rqAttachWarnNode(issues) : null,
      warn && !issues.length ? el("div", { class: "dr-warn", role: "alert" }, icon("clip"), el("span", { class: "dr-wt" }, el("span", { text: d.warning }), d.note ? el("span", { class: "dr-wn", text: d.note }) : null)) : null,
      noSend ? el("div", { class: "dr-none" }, icon("clip"), el("span", { text: TX("decision.attach.no_send") })) : null];
    const rows = fl.map(f => {
      const ext = (String(f.name).match(/\.([A-Za-z0-9]{1,5})$/) || [0, ""])[1].toUpperCase(), meta = [ext, f.size].filter(Boolean).join(" · ");
      const kids = [el("span", { class: "dr-fi" }, icon(DR_IMG.test(f.name) ? "image" : "file")), el("span", { class: "dr-fn", text: f.name }), meta ? el("span", { class: "dr-fm", text: meta }) : null];
      const link = ref && !named && f.at !== undefined ? el("a", { class: "dr-att", href: pqLink(drfPath(ref, `files/${f.at}`)), target: "_blank", rel: "noopener", title: TX("decision.file.open", { name: f.name }), "aria-label": f.size ? TX("decision.file.open_size", { name: f.name, size: f.size }) : TX("decision.file.open", { name: f.name }) }, ...kids, icon("open")) : el("div", { class: "dr-att" }, ...kids);
      return can ? el("div", { class: "dr-ar" }, link, el("button", { class: "dr-x", type: "button", disabled: busy, title: TX("decision.file.detach"), "aria-label": TX("decision.remove_named", { name: f.name }), onclick: () => put(() => (f.at === undefined ? sg.add.splice(sg.add.indexOf(f), 1) : sg.remove.push({ at: f.at, name: f.name, size: f.bytes })), () => drfWrite(ref, { remove: f.at, name: f.name, size: f.bytes })) }, icon("close"))) : link;
    });
    const items = DRF.lib[ref] || [];
    const lib = can && DRF.menu[ref] === "lib" ? el("div", { class: "dr-lib", role: "list" }, ...(items.length ? items.map(it => el("button", { class: "dr-li", type: "button", role: "listitem", disabled: busy, title: it.rel, onclick: () => put(() => sg.add.push({ name: it.name || it.rel, size: it.size, library: it.rel }), async () => { await drfWrite(ref, { library: it.rel }); DRF.menu[ref] = ""; }) },
      el("span", { class: "dr-fn", text: it.name || it.rel }), it.match ? el("span", { class: "dr-hit", text: TX("decision.file.match") }) : null, el("span", { class: "dr-fm", text: it.size }))) : [el("div", { class: "dr-none", text: DRF.lib[ref] ? TX("decision.file.folder_empty") : TX("common.loading") })])) : null;
    const menu = can && DRF.menu[ref] === "menu" ? el("div", { class: "dr-menu" },
      el("button", { class: "btn tonal", type: "button", onclick: () => pickers.click() }, TX("decision.file.from_device")),
      st.library ? el("button", { class: "btn tonal", type: "button", onclick: openLib }, TX("decision.file.from_folder")) : null) : null;
    const add = can && st.canAttach ? el("button", { class: "dr-add", type: "button", disabled: busy, "aria-expanded": String(!!DRF.menu[ref]), onclick: () => { if (!st.library) pickers.click(); else { DRF.menu[ref] = DRF.menu[ref] ? "" : "menu"; paint(); } } }, icon("clip"), el("span", { text: busy ? TX("decision.file.attaching") : TX("decision.file.add") })) : null;
    const photo = add ? el("button", { class: "btn tonal sm dr-photo", type: "button", "data-k": "photo-add", disabled: busy, text: TX("decision.file.photo"), onclick: () => photos.click() }) : null;
    const again = DRF.again[ref] && !busy ? el("button", { class: "btn tonal sm dr-again", type: "button", "data-k": "upload-again", text: TX("chat.upload.retry"), onclick: DRF.again[ref] }) : null;
    if (o.warn) { clear(o.warn).append(...warns.filter(Boolean)); o.warn.hidden = !warns.some(Boolean); }
    // The line is always there: the files, or 첨부 없음 (a mail draft too, owner 2026-11-16). o.live (the mail of a combined card, read only): the list is read from
    // the staged files, so a ✓ says they are on the mail.
    const on = o.live && live && !sg;
    clear(box).append(...[fl.length ? el("div", { class: on ? "dr-fh ok" : "dr-fh", text: on ? TX("decision.attach.attached", { n: fl.length }) : TX("decision.attach.count", { n: fl.length }) }) : el("div", { class: "dr-none", "data-k": "none" }, icon("clip"), el("span", { text: TX("decision.attach.none") })), ...rows,
      named ? el("div", { class: "dr-note", text: TX("decision.file.locked") }) : null,
      add, photo, again, menu, lib, ...(o.warn ? [] : warns), pickers, photos].filter(Boolean));
  }
  paint();
  if (ref && (o.edit !== false || o.live || (d.attachments || []).length) && (d.toLabel === "받는이" || !!sg) && !DRF.st[ref]) drfLoad(ref).then(paint);
  return box;
}
/* ---------- 받는 사람·참조 of a mail reply draft (hub/draft-recipients.ts) ---------- */
// The rows above a mail draft's body: 답장 | 전체 답장, the 받는이 chips and the 참조 chips, a tap to edit one, its x to take it off, one add field
// per row. Only a pending draft is editable (o.edit false = read only, a sent draft keeps the lines it went with). The live list is
// GET /api/drafts/<ref>/recipients and each change is one POST to the same path - through the peer proxy for a draft of the other computer -
// and the hub rewrites the approval notice, so the card in every view shows the same list. o.t = the draft's conversation.
// o.stage (the 고치기 panel, 10-reply-actions.js rqFixNodes) = { to, cc, mode }, only what he changed: a change marks it (o.onstage is told) and 반영 writes it in one
// request (raRowsApply). A new choice of 답장 | 전체 답장 drops the lists he typed, for the hub fills them again from the original mail, and the rows say so until then.
const DRR = { st: drMap(), pc: drMap(), busy: drMap(), add: drMap(), edit: drMap() };
function drRowIdle(ref) { DRR.add[ref] = ""; DRR.edit[ref] = ""; DRF.menu[ref] = ""; }
const DRR_NONE = { to: [], cc: [], mode: "reply", editable: false, reply: false, failed: true };
const drrPath = ref => `/api/drafts/${enc(ref)}/recipients`;
const drrSplit = s => String(s || "").split(/\s*,\s*/).map(a => a.trim()).filter(Boolean);
async function drrLoad(ref) { try { const r = await api(drrPath(ref)); DRR.st[ref] = r && Array.isArray(r.to) ? r : DRR_NONE; } catch { DRR.st[ref] = DRR_NONE; } }
async function drrWrite(ref, body) {
  const r = await api(drrPath(ref), "POST", body, CARD_WAIT_MS).catch(async e => { if (e && e.status === 409) await drrLoad(ref); throw e; });
  DRR.st[ref] = { to: r.to || [], cc: r.cc || [], mode: r.mode || "reply", editable: !!r.editable, reply: !!r.reply, ...(r.account !== undefined ? { account: r.account } : body.account !== undefined ? { account: body.account } : {}), ...(r.accountHeld ? { accountHeld: true } : {}), ...(Array.isArray(r.accounts) ? { accounts: r.accounts } : {}) };
  DRR.add[ref] = ""; DRR.edit[ref] = "";
  return DRR.st[ref];
}
function draftToNode(d, o = {}) {
  const ref = d.ref, sg = o.stage;
  drSeen(ref, d.hash);
  let base = null;   // the lists as the hub holds them (paint)
  // Which computer holds the draft: a peer's rows change there (the same map the 첨부 줄 uses for its own requests).
  if (ref && o.t !== undefined) DRF.pc[ref] = DRR.pc[ref] = o.t ? pqPc(o.t) : null;
  const box = el("div", { class: "dr-recv" });
  const busy = () => !!DRR.busy[ref] || !!o.hold;
  const run = async job => {
    if (!ref || DRR.busy[ref]) return;
    DRR.busy[ref] = true; paint();
    try { const st = await job(); Object.assign(d, { to: st.to.join(", ") }); if (st.cc.length) d.cc = st.cc; else delete d.cc; d.mode = st.mode; if (st.account) { d.account = st.account; delete d.accountHeld; } else if (st.account === "" && !st.accountHeld) delete d.account; }
    catch (e) { toast(e instanceof TypeError ? TX("decision.err.offline_change") : e.message, true); }
    DRR.busy[ref] = false; paint();
  };
  const put = body => {
    if (!sg) return run(() => drrWrite(ref, body));
    if (body.account !== undefined) { if (body.account === (base.account || "")) delete sg.account; else sg.account = body.account; paint(); o.onstage(); return; }
    if (body.mode) for (const k of ["to", "cc", "mode"]) delete sg[k];
    if (body.mode !== base.mode) Object.assign(sg, body);   // choosing the one the draft already has marks nothing
    DRR.add[ref] = ""; DRR.edit[ref] = ""; paint(); o.onstage();
  };
  const change = (row, list) => put({ [row]: list });
  const field = (label, value, done) => {
    const i = el("input", { class: "dr-rc-in", type: "email", inputmode: "email", autocomplete: "off", placeholder: label, "aria-label": label, disabled: busy() });
    i.value = value || "";
    const go = () => { const v = i.value.trim(); if (v) done(v); };
    i.onkeydown = ev => { if (plainEnter(ev)) { ev.preventDefault(); go(); } };
    return { i, go };
  };
  const editor = (label, value, done) => {
    const f = field(label, value, done);
    return el("span", { class: "dr-rc-edit" }, f.i, el("button", { class: "btn text dr-rc-go", type: "button", disabled: busy(), text: TX("common.ok"), onclick: f.go }),
      el("button", { class: "btn text", type: "button", disabled: busy(), text: TX("common.cancel"), onclick: () => { DRR.add[ref] = ""; DRR.edit[ref] = ""; paint(); } }));
  };
  const row = (name, label, list, editable) => {
    const editing = String(DRR.edit[ref] || "");
    const chips = list.map((a, i) => (editing === `${name}:${i}`
      ? editor(name === "to" ? TX("decision.rc.to_addr") : TX("decision.rc.cc_addr"), a, v => change(name, list.map((x, n) => (n === i ? v : x))))
      : el("span", { class: "dr-chip dr-rc" },
        editable ? el("button", { class: "dr-rc-t", type: "button", title: TX("decision.rc.edit"), "aria-label": TX("decision.edit_named", { name: rqClean(a) }), disabled: busy(), text: rqClean(a), onclick: () => { DRR.add[ref] = ""; DRR.edit[ref] = `${name}:${i}`; paint(); } }) : el("span", { class: "dr-rc-t", text: rqClean(a) }),
        editable ? el("button", { class: "dr-rc-x", type: "button", title: TX("decision.remove"), "aria-label": TX("decision.remove_named", { name: rqClean(a) }), disabled: busy(), onclick: () => change(name, list.filter((_, n) => n !== i)) }, icon("close")) : null)));
    if (editable && DRR.add[ref] === name) chips.push(editor(name === "to" ? TX("decision.rc.add_to") : TX("decision.rc.add_cc"), "", v => change(name, [...list, v])));
    else if (editable) chips.push(el("button", { class: "dr-rc-add", type: "button", "aria-label": TX("decision.add_named", { name: label }), disabled: busy(), onclick: () => { DRR.edit[ref] = ""; DRR.add[ref] = name; paint(); } }, icon("add"), el("span", { text: TX("decision.add") })));
    return el("div", { class: "dr-to dr-rcrow", "data-row": name }, el("span", { class: "dr-k", text: label }), chips.length ? el("div", { class: "dr-rc-list" }, ...chips) : el("span", { class: "dr-k", text: "-" }));
  };
  function paint() {
    const st = ref ? DRR.st[ref] : null;
    // No record of this draft (a block a session wrote): the hub has no list, the card's own 받는이 stands and nothing here can change it.
    base = st && !st.failed && (st.to.length || st.editable)
      ? { ...st, account: st.account !== undefined ? st.account : d.account || "", accountHeld: typeof st.accountHeld === "boolean" ? st.accountHeld : !!d.accountHeld, accounts: drrAccounts(d, st) }
      : { to: drrSplit(d.to), cc: Array.isArray(d.cc) ? d.cc : drrSplit(d.cc), mode: d.mode || "reply", account: d.account || "", accountHeld: !!d.accountHeld, accounts: drrAccounts(d, st), editable: ((!st && !!sg) || !!(st && st.failed)) && !!ref && o.edit !== false, reply: !!d.mode };
    const live = sg ? { ...base, ...sg } : base, refill = !!sg && !!sg.mode, editable = live.editable && o.edit !== false, off = busy();
    const seg = live.reply ? el("div", { class: "seg dr-seg", role: "group", "aria-label": TX("decision.reply_scope") },
      ...[["reply", TX("decision.reply")], ["all", TX("decision.reply_all")]].map(([k, text]) => el("button", { class: live.mode === k ? "on" : "", type: "button", "data-k": `mode-${k}`, "aria-pressed": String(live.mode === k), disabled: off || !editable, text, onclick: () => { if (editable && !off && live.mode !== k) put({ mode: k }); } }))) : null;
    const ccRow = live.cc.length || editable ? row("cc", TX("decision.cc"), live.cc, editable) : null;
    const accs = live.accounts || [], held = !!(sg && sg.account ? false : live.accountHeld) && !live.account;
    const showAcc = editable ? (accs.length > 1 || (accs.length && (held || o.pickAccount || live.account || (st && Array.isArray(st.accounts) && st.accounts.length) || (d && Array.isArray(d.accounts) && d.accounts.length))) || o.pickAccount) : (!!live.account || held) && !o.hideAccount;
    let accEl = null;
    if (showAcc) {
      if (!editable) accEl = el("span", { class: "dr-chip", text: held ? TX("reply.rcpt.account_held") : live.account });
      else if (accs.length && typeof selectButton === "function") {
        accEl = selectButton({ label: TX("reply.rcpt.account"), items: accs.map(a => ({ value: a, label: a })), value: live.account || "", text: v => v || (held ? TX("reply.rcpt.account_held") : TX("reply.rcpt.account_pick")), onPick: v => put({ account: v }) });
        accEl.dataset.k = "pick-account"; accEl.classList.add("dr-acct"); if (off) accEl.disabled = true;
      } else accEl = editor(TX("reply.rcpt.account_pick"), live.account || "", v => put({ account: v }));
    }
    const accRow = accEl ? el("div", { class: "dr-to dr-rcrow", "data-row": "account" }, el("span", { class: "dr-k", text: TX("reply.rcpt.account") }), el("div", { class: "dr-rc-list" }, accEl)) : null;
    clear(box).append(...(refill ? [seg, el("div", { class: "dr-to dr-rcrow", "data-row": "refill" }, el("span", { class: "dr-k", text: TX("decision.rc.refill") })), accRow] : [seg, live.reply || live.to.length || o.always ? row("to", TX("decision.to"), live.to, editable) : null, ccRow, accRow]).filter(Boolean));
    box.hidden = !box.querySelector(".dr-rcrow");
    if (o.onpaint) o.onpaint(live);
  }
  paint();
  if (ref && o.edit !== false && !DRR.st[ref]) drrLoad(ref).then(paint);
  return box;
}
// The 자동 초안 규칙 that drafted a draft or a mail (hub/draft-approval.ts "> 규칙:", hub/mail.ts rule): its name as a plain tag, the same on the mail row,
// the reply card and the chat card.
const draftRuleTag = (name, cls) => el("span", { class: `tag ${cls}`, "data-rule": name, title: TX("decision.rule.title", { name }), text: name }), draftRuleNode = d => d.rule ? el("div", { class: "dr-rulebar" }, draftRuleTag(d.rule, "dr-rule")) : null;
// "댓글 답글에 이어서" (+ the comment's link): a draft made as the follow-up of an approved action says where it came from (hub/draft-approval.ts 이어서).
const draftOriginNode = d => (d.origin && d.origin.text ? el("div", { class: "dr-origin" }, icon("open"), d.origin.link ? el("a", { href: d.origin.link, target: "_blank", rel: "noopener", text: d.origin.text }) : el("span", { text: d.origin.text })) : null);
// The mail that goes out right after a comment reply, in the same card (hub/draft-approval.ts "함께 보낼 메일"): recipient, subject, files, body.
// m.ref / m.id = the mail draft its files are staged under (GET /api/drafts/<id>/files/<n>), so each file row opens the file.
// o.fix (the 고치기 panel of the queue's card, 10-reply-actions.js rqFixNodes) = { subject (its 제목 field), recv, files (the stages of that mail draft's 받는이 and 첨부
// rows, when they can change), onstage }: the rows open in place, and the mail's text stands in the card's own field instead.
function draftMailNode(m, o = {}) {
  if (!m) return null;
  const ref = m.ref || m.id, fx = o.fix, part = ref ? { ...m, ref, toLabel: "받는이" } : m, row = (k, v, cls = "") => el("div", { class: "dc-dr-h" }, el("span", { class: "dc-dr-k", text: k }), el("span", { class: `dc-dr-v${cls}`, text: v }));
  const ccList = Array.isArray(m.cc) ? m.cc : drrSplit(m.cc), recvEl = fx && fx.recv ? draftToNode(part, { t: o.t, edit: true, always: true, stage: fx.recv, onstage: fx.onstage, pickAccount: !!fx.pickAccount }) : null;
  return el("div", { class: "dr-mailpart" },
    el("div", { class: "dr-mh" }, icon("mail"), el("span", { text: TX("decision.mail.along") })),
    recvEl || row(m.toLabel || TX("decision.to"), m.to || "-"),
    !recvEl && ccList.length ? row(TX("decision.cc"), ccList.map(rqClean).join(", ")) : null,
    !recvEl || !recvEl.querySelector('[data-row="account"]') ? (m.accountHeld ? row(TX("reply.rcpt.account"), TX("reply.rcpt.account_held")) : m.account ? row(TX("reply.rcpt.account"), m.account) : null) : null,
    m.recipientWarning ? el("div", { class: "dr-warn dc-rw", role: "alert" }, el("span", { text: TX("decision.rcpt.check", { warning: m.recipientWarning }) })) : null,
    fx ? fx.subject : m.subject ? row(TX("decision.subject"), m.subject, " sub") : null,
    fx ? null : draftBodyNode(m.body, "dc-dr-b", { tabindex: "0", role: "region", "aria-label": TX("decision.mail.along_body") }),
    draftFilesNode(part, { edit: !!(fx && fx.files), live: !!ref, t: o.t, stage: fx && fx.files, onstage: fx && fx.onstage }));
}
// A combined card (comment reply + mail): the comment it answers on top, then 내 답글, then the mail (draftMailNode).
const replyHead = () => el("div", { class: "dr-mh" }, icon("chat"), el("span", { text: TX("decision.my_reply") }));
// The body of a draft, line for line as it goes out: only inline marks (`code`, **bold**, links) are drawn, never blocks, so "1." items, " - " and
// "  · " lines stay as written (as markdown, separate numbered items all read 1. and the dashes turned into bullets). The classes keep pre-wrap.
const draftBodyNode = (text, cls, attrs = {}) => el("div", { ...attrs, class: cls, safeHtml: String(text ?? "").split("\n").map(inline).join("\n") });
// The mail a draft answers, above the draft (hub/draft-approval.ts DraftBrief): the draft is added to the card and never stands in for it.
function draftBriefNode(b, seen) {
  if (!b) return null;
  const row = (k, v) => (v ? el("div", { class: "dc-dr-h" }, el("span", { class: "dc-dr-k", text: k }), el("span", { class: "dc-dr-v" }, mailInlineFrag(v))) : null);
  const rows = [row(TX("decision.from"), b.from), row(TX("decision.summary"), b.summary), seen ? null : mailLinesNode(b.todo, b.questions)].filter(Boolean);
  return rows.length ? el("div", { class: "dc-brief", "data-k": "draft-brief" }, ...rows) : null;
}
function draftNode(d, o) {
  const both = !!d.mail && d.toLabel === "대상";
  return el("div", { class: "dc-draft" },
    draftBriefNode(d.brief),
    both ? orgInline(d, o.t) : null, both ? replyHead() : null,
    !d.toLabel || d.toLabel === "받는이" ? draftToNode(d, o) : el("div", { class: "dc-dr-h" }, el("span", { class: "dc-dr-k", text: d.toLabel }), el("span", { class: "dc-dr-v", text: d.to || "-" })),
    d.subject ? el("div", { class: "dc-dr-h" }, el("span", { class: "dc-dr-k", text: TX("decision.subject") }), el("span", { class: "dc-dr-v", text: d.subject })) : null,
    draftRuleNode(d), draftOriginNode(d),
    draftBodyNode(d.body, "dc-dr-b", { tabindex: "0", role: "region", "aria-label": TX("decision.body_label") }), draftFilesNode(d, o), draftMailNode(d.mail, o));
}
// What the status line says after an answer: a 고치기 on a draft is the bot rewriting it.
const dcStText = (dc, st) => (dc.draft && ((DC.picks[dc.key] || [])[0] || {}).label === DRAFT_EDIT ? TX("decision.pending.revise") : st === "sending" ? (["drop", "skip"].includes(draftAct(((DC.picks[dc.key] || [])[0] || {}).label)) ? TX("decision.pending.drop") : TX("decision.pending.send")) : TX("decision.st.sent_processing"));
const DRAFT_HINT = TX("decision.hint.revise");
// The button under the typed text names what it does with the choice made, never a bare "보내기": after 고치기 on a draft a 내용 보내기 read as if
// the mail would go out (owner 2026-10-28). One rule for the chat card and the notice sheet.
const noteGoLabel = (opt, drf) => (drf && opt.label === DRAFT_OWN ? TX("decision.note.go_own") : drf ? TX("decision.revise.go") : TX("decision.note.go_answer", { label: opt.label }));
// What the text box of a draft option asks: 고치기 = the change, 직접 입력 = how to send it.
const OWN_HINT = TX("decision.hint.own");
// A draft card's question without its "(<id>)", and what only the owner can decide (hub/draft-approval.ts decide) as a list of its own.
// A card made before the list kept the points in the question ("... 정할 것: a., b."); that tail is left out here, the list shows them.
const draftQ = t => String(t || "").replace(/\s*\([^()]*\)\s*$/, "").replace(/\s*정할 것\s*[:：][\s\S]*$/, "");
const decideNode = d => (d && d.decide && d.decide.length ? el("div", { class: "dc-decide" }, el("div", { class: "dc-decide-k", text: TX("decision.decide") }), el("ul", {}, ...d.decide.map(q => el("li", { text: q })))) : null);
// A note field's keys: Cmd/Ctrl+Enter is its button, Esc closes the field only (the field carries data-esc, so the sheet around the card stays open: 38-overlay.js).
const noteKeys = (go, back) => ev => { if (imeKey(ev)) return; if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); go(); } else if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); back(); } };
const draftNoteText = opt => (opt.label === DRAFT_OWN ? { hint: OWN_HINT, aria: TX("decision.own.aria"), ask: TX("decision.own.ask") } : { hint: DRAFT_HINT, aria: TX("decision.revise.what"), ask: TX("decision.revise.ask") });
function editNode(dc, ed, st) {
  const opt = ed.opt, drf = !!dc.draft, fields = drf ? [] : optFields(opt);
  if (drf && opt.label === DRAFT_EDIT && raDraftEditable(dc.draft)) return raInlineEditNode(dc.draft, { conv: dc.t, hash: dc.draft.hash, origKey: dc.key, onClose: () => { delete DC.edit[dc.key]; paintDecision(); } });
  if (fields.length > 1) return fieldsEditNode(opt, fields, DC.fv[dc.key] || (DC.fv[dc.key] = []), !!st, note => pickOption(dc, ed.bi, opt, note, true), () => { delete DC.edit[dc.key]; paintDecision(); });
  const dt = draftNoteText(opt);
  const ta = el("textarea", { class: "dc-note", rows: "2", maxlength: "500", placeholder: drf ? dt.hint : TX("decision.note.reason_ph"), "aria-label": drf ? dt.aria : TX("decision.note.details"), disabled: !!st, oninput: () => { DC.note[dc.key] = ta.value; go.disabled = drf && !ta.value.trim(); }, "data-esc": "field", onkeydown: noteKeys(() => go.click(), () => back.click()) });
  ta.value = DC.note[dc.key] ?? "";
  const go = el("button", { class: "dc-go", type: "button", disabled: !!st || (drf && !ta.value.trim()), onclick: () => { const note = ta.value.trim(); if (note || !drf) pickOption(dc, ed.bi, opt, note, true); } }, noteGoLabel(opt, drf));
  const back = el("button", { class: "dc-back", type: "button", disabled: !!st, onclick: () => { delete DC.edit[dc.key]; paintDecision(); } }, TX("decision.back"));
  return el("div", { class: "dc-edit" }, el("div", { class: "dc-ctx" }, el("span", { class: "dc-key", text: String(opt.n) }), el("span", { class: "dc-lb", safeHtml: choiceInline(drf ? dt.ask : opt.label) })), ta, el("div", { class: "dc-eb" }, back, go));
}
// A decision in the full-screen overlay (30-notices.js dkOpen, 38-overlay.js): header = what it is, body = the draft or the question, sticky footer = the choices.
// A draft waiting for send approval shows who and what in the header and 보내기 / 고치기 / 보내지 않기 in the footer. Only the body scrolls.
// Where this send-approval card stands in its conversation: the progress line the hub keeps on the open card (hub/approval-queue.ts withLeft),
// "남은 N건 (k/T)" or "마지막 카드예요 (T/T)"; "" for a lone card.
const DRAFT_PROGRESS = /^-# ((?:남은 \d+건|마지막 카드예요)(?: \(\d+\/\d+\))?)$/m;
const draftProgress = text => (DRAFT_PROGRESS.exec(text || "") || [])[1] || "";
const draftIsLast = text => draftProgress(text).startsWith("마지막");
function renderSheet(box, dc, picks, step) {
  const st = DC.st[dc.key] || "", d = dc.draft, edit = DC.edit[dc.key] && !st.startsWith("sent") ? DC.edit[dc.key] : null, mail = !!d && d.toLabel === "받는이";
  const old = $(".fs-body", box), top = old && box.dataset.key === dc.key ? old.scrollTop : 0;
  const oldNote = $(".dc-note", box), refocus = !!oldNote && document.activeElement === oldNote, caret = refocus ? oldNote.selectionStart : 0;
  const qText = d ? draftQ(dc.blocks[0] && dc.blocks[0].title) : dc.question;
  // A mail draft's 받는이·참조 live in its own rows at the top of the body and change in place, so the head does not repeat them.
  const head = mail ? fsHead([el("div", { class: "fs-t" }, TX("decision.check_reply"), dc.left ? el("span", { class: "fs-left", text: ` · ${dc.left}` }) : null)], { close: dc.close }) : fsHead(d ? [
    el("span", { class: "fs-ey" }, qText || TX("decision.check_before"), dc.left ? el("span", { class: "fs-left", text: ` · ${dc.left}` }) : null),
    !d.toLabel || d.toLabel !== "받는이" ? el("div", { class: "dc-dh" }, el("span", { class: "dc-dr-k", text: d.toLabel }), el("span", { class: "dc-dr-v", text: d.to || "-" })) : null,
    d.subject ? el("div", { class: "dc-dh" }, el("span", { class: "dc-dr-k", text: TX("decision.subject") }), el("span", { class: "dc-dr-v sub", text: d.subject })) : null,
    // hub/draft-approval.ts recipientCheck: a likely typo or an address the source does not have; the address itself is never changed.
    d.recipientWarning ? el("div", { class: "dr-warn dc-rw", role: "alert" }, el("span", { text: TX("decision.rcpt.check", { warning: d.recipientWarning }) })) : null]
    : [el("span", { class: "fs-ey", text: dc.blocks.length ? TX("decision.needs_decision") : TX("decision.needs_reply") })], { ignore: dc.ignore, close: dc.close });
  const warnBox = el("div", { class: "dr-warnbox", hidden: true });
  const orgDrawn = () => { delete box.dataset.sig; paintDecision(); };   // the sig does not hold the hub's answer, so the repaint is asked for
  const both = !!d && !!d.mail && d.toLabel === "대상" && orgHas(d.ref, dc.t, orgDrawn);   // a comment reply + mail: the original sits inline at the top (no room for the side panel beside the mail part)
  const inlineFix = !!(edit && d && edit.opt.label === DRAFT_EDIT && raDraftEditable(d));
  const body = inlineFix ? el("div", { class: "fs-body panel" }, editNode(dc, edit, st)) : mail ? mailSheetBody(dc, d, st, warnBox) : d ? el("div", { class: "fs-body panel", tabindex: "0", role: "region", "aria-label": TX("decision.body_label") }, draftBriefNode(d.brief), decideNode(d), (!d.toLabel || d.toLabel === "받는이" ? draftToNode(d, { t: dc.t, edit: !st }) : null), both ? orgInline(d, dc.t) : null, both ? replyHead() : null, draftRuleNode(d), draftOriginNode(d), draftBodyNode(d.body, "dc-dr-b"), draftFilesNode(d, { t: dc.t, edit: !st, warn: warnBox }), draftMailNode(d.mail, { t: dc.t }))
    : qText ? el("div", { class: "fs-body panel fit" }, mdNode(qText, "md dc-q")) : null;
  // 원문 보기 (10-draft-original.js): the original is its own panel beside the draft (a toggle on a phone); the draft side (body + footer) is the one that slides.
  box.classList.remove("od-host", "od-on");
  const col = !inlineFix && d && d.ref && body && !d.mail && d.toLabel === "대상" && orgHas(d.ref, dc.t, orgDrawn) ? el("div", { class: "od-draftcol" }) : null;
  const org = col ? orgNodes(d, dc.t, box, col) : null;
  const foot = el("div", { class: "fs-ft" });
  foot.append(warnBox);
  if (inlineFix) void 0;
  else if (edit) foot.append(editNode(dc, edit, st));
  else if (d && dcGone(dc.t)) foot.append(el("div", { class: "dc-gone", role: "status", text: DC_GONE }));
  else if (d) {
    // One compact row under the names every surface uses: the first choice (보내기) filled, 고치기 tonal, the rest as text. This card is not the queue's, so its 고치기 is an
    // instruction to the bot only; the queue's card (30-notices.js ntDraftSheet opens it when the queue holds the draft) also takes the owner's own text.
    const opts = dc.blocks[0].options;
    if (mail) foot.append(el("div", { class: "dr-act dr-row rq-acts" }, ...opts.map((o, i) => el("button", { class: i === 0 ? "btn sm dr-send" : o.label === DRAFT_EDIT ? "btn tonal sm" : `btn text sm${o.label === "보내지 않기" ? " dr-drop" : ""}`, type: "button", "data-n": String(o.n), disabled: !!st, onclick: () => pickOption(dc, 0, o) }, st && picks[0] && picks[0].n === o.n ? dcStText(dc, st) : o.label))));
    else foot.append(el("div", { class: "dc-acts" }, ...opts.map((o, i) => el("button", { class: `btn ${i === 0 ? "sm dc-act main" : o.label === DRAFT_EDIT ? "tonal sm dc-act alt" : "text sm dc-act"}${picks[0] && picks[0].n === o.n ? " on" : ""}`, type: "button", "data-n": String(o.n), disabled: !!st, onclick: () => pickOption(dc, 0, o) }, o.label))));
  } else if (dc.blocks.length > 1) foot.append(...multiNodes(dc, picks, st));
  else {
    const blk = dc.blocks[step]; if (blk) { if (blk.title && dc.blocks.length > 1) foot.append(el("div", { class: "dc-sub", text: blk.title })); const ev = dcEvNode(blk); if (ev) foot.append(ev); for (const o of blk.options) foot.append(choiceRow(dc, step, o, picks, st)); }
  }
  const sn = mail && st ? null : dcStNode(dc, st); if (sn) foot.append(sn);
  if (org) col.append(body);   // the button row stays outside the sliding column: it is the same under 초안 and 원문
  if (!paintKeep(box, org ? [head, org.bar, el("div", { class: "od-stage" }, org.orig, col), foot] : [head, ...(body ? [body] : []), foot], dcAgain(box))) return;
  if (body) body.scrollTop = top;
  const nn = $(".dc-note", box);
  if (nn && (refocus || (edit && !oldNote))) { nn.focus({ preventScroll: true }); nn.setSelectionRange(caret || nn.value.length, caret || nn.value.length); }
}
function choiceRow(dc, step, o, picks, st) {
  return el("button", { class: `dc-row${picks[step] && picks[step].n === o.n ? " on" : ""}`, type: "button", disabled: !!st, onclick: () => pickOption(dc, step, o) },
    el("span", { class: "dc-key", text: String(o.n) }),
    el("span", { class: "dc-tx" }, el("span", { class: "dc-lb", safeHtml: choiceInline(o.label) }), o.desc ? el("span", { class: "dc-ds", safeHtml: choiceDescHtml(o.desc) }) : null));
}
const dcAgain = box => () => (box === DK.box ? dkPaint() : paintDecision());   // the paint that owns a decision box, for a held repaint (paintKeep)
function dcHold(box, on) {
  const prev = box._dcHoldRo;
  if (!on) { if (prev) { prev.disconnect(); box._dcHoldRo = null; } delete box.dataset.hold; box.style.height = ""; box.style.marginBottom = ""; return; }
  if (box.dataset.hold || !box.offsetHeight) return;
  box.dataset.hold = "1"; box.style.height = `${box.offsetHeight}px`; if (typeof ResizeObserver !== "function") return;
  let mb = parseFloat(getComputedStyle(box).marginBottom) || 0; const top0 = box.getBoundingClientRect().top;
  const ro = new ResizeObserver(() => { if (!box.dataset.hold || !box.isConnected) { ro.disconnect(); box._dcHoldRo = null; return; } const d = box.getBoundingClientRect().top - top0; if (Math.abs(d) > 0.5) { mb += d; box.style.marginBottom = `${mb}px`; } });
  box._dcHoldRo = ro; ro.observe(box); if (box.parentElement) ro.observe(box.parentElement); for (let s = box.nextElementSibling; s; s = s.nextElementSibling) ro.observe(s);
}
function renderDecision(box, dc, picks, step) {
  if (dc.close) { renderSheet(box, dc, picks, step); return; }
  // Folded per conversation, not per question (owner 2026-11-04: the arrow did not lower it): the bot re-asks what is left as a new
  // message, and a fold kept on the old question let the next one cover the conversation again.
  const st = DC.st[dc.key] || "", fold = DC.fold[dc.t] === true || (dcFolded(dc.t) && !DC.edit[dc.key]), old = $(".dc-body", box), top = old && box.dataset.key === dc.key ? old.scrollTop : 0;
  dcHold(box, !!st);
  // A draft message starts with its quoted draft, so the question is the block's own title without the draft's id.
  const qText = dc.draft ? draftQ(dc.blocks[0] && dc.blocks[0].title) : dc.question;
  // ONE tight header (owner 2026-11-03): the status 답 기다림 on one line, then the short question as the card's one lead (a 확인 필요 label said it twice); the card asks only what it must.
  const head = el("div", { class: "dc-hd" }, el("div", { class: "dc-tt", onclick: fold ? () => { DC.fold[dc.t] = false; paintDecision(); } : null },
    el("div", { class: "dc-meta" }, el("span", { class: "tag warn dc-wt", text: TX("decision.waiting_tag") })),
    qText ? mdNode(qText, "md dc-q") : null, fold ? el("span", { class: "dc-sum", text: dcFoldSum(dc) }) : null, decideNode(dc.draft)),
    el("div", { class: "dc-hb" },
      el("button", { class: "dc-fold", type: "button", "aria-expanded": String(!fold), "aria-label": fold ? TX("decision.more") : TX("decision.less"), onclick: () => { DC.fold[dc.t] = !fold; paintDecision(); } }, icon("drop"))));
  const dkBar = !st && typeof cdkDockBarNode === "function" ? cdkDockBarNode(dc.t) : null;
  const kids = [dkBar, head].filter(Boolean);
  if (!fold) {
    const body = el("div", { class: "dc-body" }), ed = DC.edit[dc.key] && !st.startsWith("sent") ? DC.edit[dc.key] : null;
    if (dc.draft && !(ed && ed.opt.label === DRAFT_EDIT && raDraftEditable(dc.draft))) body.append(draftNode(dc.draft, { t: dc.t, edit: !st }));
    if (ed) { body.append(editNode(dc, ed, st)); kids.push(body); }
    else if (dc.blocks.length > 1) { body.append(...multiNodes(dc, picks, st)); kids.push(body); }
    else {
      const blk = dc.blocks[step];
      if (blk) { if (blk.title && dc.blocks.length > 1) body.append(el("div", { class: "dc-sub", text: blk.title })); const ev = dcEvNode(blk); if (ev) body.append(ev); for (const o of st && !dc.draft && picks[step] ? blk.options.filter(x => x.n === picks[step].n) : blk.options) body.append(choiceRow(dc, step, o, picks, st)); }
      kids.push(body);
    }
  }
  const goneN = dcGoneNotice(dc), sn = dcStNode(dc, st), ax = fold || st ? null : askCardNode(dc); if (ax) kids.push(ax); if (goneN) kids.push(el("div", { class: "dc-gonebox" }, ...dcGoneNodes(goneN, true))); if (sn) kids.push(sn);
  if (!paintKeep(box, kids, dcAgain(box))) return;
  if (typeof cdkWireDock === "function") cdkWireDock(box, dc.t);
  box.classList.toggle("fold", fold);
  const nb = $(".dc-body", box); if (nb) nb.scrollTop = top;
  const nn = $(".dc-note", box); if (nn && DC.fresh === dc.key) { DC.fresh = ""; nn.focus({ preventScroll: true }); }   // the field a tap just opened takes the focus
}
// In-message rows follow the same state: tappable only while their question is the pending one.
// Otherwise they follow the message's own decision notice (hub/notices.ts keeps it open until answered, however much was posted
// after the message): open = tappable, answered = greyed with the chosen row marked.
const dcNoticeAt = at => (at ? NT.items.find(n => ntIsDec(n) && n.decision.to === target && n.decision.group === 1 && n.decision.reply_to === at) || null : null);
const dcSending = new Set();
function syncInlineChoices() {
  const dc = DC.cur;
  for (const n of document.querySelectorAll(".dcm:not(.mon-dc)")) {
    const mine = !!dc && dc.sig === n.dataset.sig, nt = mine ? null : dcNoticeAt(n.dataset.at);
    const live = mine ? !DC.st[dc.key] : !!nt && nt.decision.state === "open" && !dcSending.has(nt.id), p = mine ? DC.picks[dc.key] || [] : [];
    const said = nt && nt.decision.state === "answered" ? String(nt.decision.answer || "") : "";
    for (const b of n.querySelectorAll(".dcm-row")) {
      b.disabled = !live;
      b.classList.toggle("on", mine ? !!p[b.dataset.b] && p[b.dataset.b].n === Number(b.dataset.n) : !!said && said.startsWith(`${b.dataset.n})`));
    }
  }
}
// A decision card's options in place inside the timeline; a send block becomes its queue card (10-reply-actions.js raInline).
function answerInline(nd, opt) {
  if (dcSending.has(nd.id)) return Promise.resolve(false);
  const qa = raAnswer(nd, opt); if (qa) return qa;
  if (ntNeedsNote(nd, opt)) {
    if (nd.decision.draft && !nd.pc) { DC.edit[`dk:${nd.id}`] = { bi: 0, opt }; ntDraftSheet(nd); return Promise.resolve(); }
    return noticeSheetOpen(nd.pc ? nd : nd.id).then(() => ntAnswer(nd, opt));
  }
  const fk = rqNtKey(nd), act = opt.label === "보내기" ? "send" : opt.label === DRAFT_EDIT ? "fix" : draftAct(opt.label) === "skip" ? "skip" : "drop";
  dcSending.add(nd.id); rqFail.delete(fk); rqPress.set(fk, act); syncInlineChoices();
  return ntPost(nd, opt.n, undefined, undefined, opt.label).then(held => { dcAnswerToast(nd, opt, held); return true; }, e => { dcGoneFail(nd, e, opt); if (nd.decision.draft) rqFail.set(fk, rqFailOf(e, act)); else toast(e.message, true); return false; }).finally(() => { dcSending.delete(nd.id); rqPress.delete(fk); syncInlineChoices(); });
}
// What a draft answered in place did, with the next step: 보냈어요 · 메일 열기 (the mail it answered), 보내지 않았어요 · 되돌리기 (the draft waits again).
function dcAnswerToast(nd, opt, held) {
  const to = String(nd.decision.to || "");
  if (!nd.decision.draft) return dcHeldToast(nd, held, false);
  if (opt.label === "보내기" && held && held.state === "undo") toast(TX("decision.toast.sending_soon"), false, null, held.left);
  else if (opt.label === "보내기") toast(TX("decision.sent"), false, to.startsWith("mail:") ? { label: TX("decision.mail.open"), onclick: () => go("monitoring", `c:${to}`) } : null);
  else if (draftAct(opt.label) === "drop") toast(TX("decision.not_sent"), false, { label: TX("common.undo"), onclick: () => dcReopen(nd) });
  else if (draftAct(opt.label) === "skip") toast(TX("decision.skipped"), false, { label: TX("common.undo"), onclick: () => dcReopen(nd) });
}
// Decision cards already docked: only one that really arrives rises in (not on the first paint, nor when another conversation opens).
const DC_SEEN = new Set(); let dcShownT = "", dcLast = null;
// An answered card folds away at once: its record is already in the conversation (dcRecordNode), so nothing has to wait for the card to
// say 보냈어요 (owner 2026-11-03: no fixed 1.2s beat). It goes only once the hub took the answer (DC.st "sent"): motionGone folds it while the
// conversation above glides down into the room it leaves, and a question that arrives meanwhile stops the leave (motionStay in paintDecision).
function dcLeave(box, dc) {
  const picks = DC.picks[dc.key] || [], st = DC.st[dc.key];
  if (box.dataset.st !== st) { motionSwap(box, () => renderDecision(box, dc, picks, DC.step[dc.key] ?? Math.max(0, dc.blocks.findIndex((_, i) => !picks[i])))); box.dataset.st = st; }
  if (st !== "sent" || box.dataset.out) return;
  box.dataset.out = "1";
  void (async () => {
    if (DC.cur) { delete box.dataset.out; return; }
    delete box.dataset.hold;   // the hold stops following the dock; motionGone keeps the same box from here, with the messages shown above it
    const tr = $("#timeline").getBoundingClientRect(), shown = [...$("#tl").children].filter(n => { const r = n.getBoundingClientRect(); return r.height && r.bottom > tr.top && r.top < tr.bottom; }).slice(-12);
    if (!(await motionGone(box, { keep: true, with: shown }))) { delete box.dataset.out; return; }
    dcLast = null; dcHold(box, false); if (dc.draft) drPurge(dc.draft); delete DC.st[dc.key]; delete DC.picks[dc.key]; delete box.dataset.sig; delete box.dataset.key; delete box.dataset.st; delete box.dataset.out; clear(box);
    paintDecision();
  })();
}
// The decision as a card in the message itself. It never fires on its own: open, it is the question that waits (the docked card's own, same key, so one answer closes
// both); closed, an old message's answered or passed question, its rows are disabled and the chosen one marked. The hub normalizes stored messages on the way here
// (hub/owner-text.ts shownEvent), so a message from before the rule gets this card without ever being able to answer twice.
const DCI = new WeakMap();
// A send approval is its draft's card (10-reply-actions.js raInline), one per block, the other blocks one card of rows under them.
function dcInline(e, body, pc) {
  const draw = blocks => { const box = el("div", { class: "dc-inl" }); DCI.set(box, { e, t: target, body: body.trim(), question: pc.question, blocks: blocks.filter(b => b.options.length > 1) }); paintInline(box, isFixedT(target) ? null : decisionOf(target)); return box; };
  const ra = raInline(pc.blocks, draw), rest = pc.blocks.filter(b => !ra.some(x => x[0] === b));
  if (!ra.length) return draw(pc.blocks);
  return ra.length === 1 && !rest.length ? ra[0][1] : el("div", { class: "ra-msg" }, ...ra.map(x => x[1]), rest.length ? draw(rest) : null);
}
const SEND_LABELS = /^보내기\|고치기\|보내지 않기/;
// The draft a send approval block asks about (its question's trailing "(<ref>)"), or "" for any other block.
const dcSendRef = b => ((SEND_LABELS.test(b.options.map(o => o.label).join("|")) && /\(([A-Za-z0-9][A-Za-z0-9_.:-]{1,63})\)\s*$/.exec(b.title || "")) || [])[1] || "";
const dcRelayed = (i, live) => isRelayT(i.t) && live.blocks.some(b => i.blocks.some(x => x.title === b.title));   // the room gives its message another time than that computer did
function inlineDc(i, live) {
  const sig = hashOf(i.body), at = i.e.ts, s = ts(i.t);
  if (live && live.t === i.t && (live.sig === sig || live.at === at || dcRelayed(i, live))) return live;
  if (dcGone(i.t) || isRelayT(i.t)) return null;
  if (s.msgs.some(e => ownerSaid(e) && msOf(e.ts) > msOf(at)) || dcSettledAt(i.t, at)) return null;
  // Only the newest question waits, and a send approval outside a session goes by its draft (the docked card or the notice), never by a bare answer.
  if (s.msgs.some(e => msOf(e.ts) > msOf(at) && (e.kind === "out" || e.kind === "lane_report") && !e.update_key && parseChoices(parseTone(noHandoff(String(e.text ?? ""))).text).blocks.some(b => b.options.length > 1))) return null;
  if (!isLaneT(i.t) && i.blocks.some(b => SEND_LABELS.test(b.options.map(o => o.label).join("|")))) return null;
  return { key: `${i.t}|${sig}`, t: i.t, sig, at, question: i.blocks.length === 1 ? i.blocks[0].title : i.question, blocks: i.blocks };
}
// What was answered, from the answer's own picks (hub/intake.ts keeps them on the owner's message).
function closedPicks(i) {
  const a = ts(i.t).msgs.find(e => ownerSaid(e) && Array.isArray(e.picks) && msOf(e.ts) > msOf(i.e.ts) && e.picks.some(p => i.blocks.some(b => b.title === p.q)));
  return i.blocks.map(b => a && a.picks.find(p => p.q === b.title));
}
function paintInline(box, live) {
  const i = DCI.get(box), dc = inlineDc(i, live), picks = dc ? DC.picks[dc.key] || [] : closedPicks(i), st = dc ? DC.st[dc.key] || "" : "closed";
  const docked = !!dc && dc === live && (dc.at === i.e.ts || isRelayT(dc.t)) && (!dcFolded(dc.t) || !!DC.edit[dc.key]), edit = dc && !docked ? DC.edit[dc.key] : null, sig = [dc ? dc.key : "", st, picks.map(p => (p ? p.n : 0)).join(), edit ? edit.opt.n : "", docked].join("|");
  if (box.dataset.sig === sig) return;
  // Answered: the owner's message is drawn as the record of it (dc-rec), options live only in the card.
  const hide = !dc && picks.some(Boolean), kids = [];
  let note = null;
  if (!hide) {
    // While the card is docked its rows are there: the message keeps the question, one set of buttons on screen.
    if (docked) kids.push(...i.blocks.flatMap(b => [mdNode(draftQ(b.title), "md dc-q"), dcEvNode(b)].filter(Boolean)));
    else if (dc && i.blocks.length > 1) kids.push(...multiNodes(dc, picks, st));
    else for (const [bi, b] of i.blocks.entries()) kids.push(...[b.title ? mdNode(draftQ(b.title), "md dc-q") : null, dcEvNode(b), ...b.options.map(o => choiceRow(dc || { key: "" }, bi, o, picks, st))].filter(Boolean));
    if (!dc && !picks.some(Boolean) && !(isRelayT(i.t) && !relayRun(i.t))) kids.push(el("div", { class: "dc-ds", text: TX("decision.past") }));
    // No docked card to type in (a session's mid-turn question): what to change is asked here. Its text outlives a repaint (DC.note).
    if (edit) {
      const go = () => (note.value.trim() || !dc.draft) && pickOption(dc, edit.bi, edit.opt, note.value.trim(), true);
      note = el("textarea", { class: "dc-note", rows: 2, placeholder: TX("decision.note.detail_ph"), oninput: () => { DC.note[dc.key] = note.value; }, "data-esc": "field", onkeydown: noteKeys(go, () => { delete DC.edit[dc.key]; paintDecision(); }) });
      note.value = DC.note[dc.key] || "";
      kids.push(note, el("button", { class: "btn dc-send", type: "button", onclick: go }, TX("common.send")));
    }
  }
  if (!paintKeep(box, kids, paintDecision)) return;
  box.dataset.sig = sig;
  box.hidden = hide;
  // The field a tap just opened takes the focus; a repaint for a new message never takes it from the field the owner types in.
  if (note && DC.fresh === dc.key) { DC.fresh = ""; note.focus({ preventScroll: true }); }
}
function paintDecision() {
  const box = $("#dcard");
  if (!box) return;
  const inlines = document.querySelectorAll("#timeline .dc-inl");
  if (inlines.length) { const live = isFixedT(target) ? null : decisionOf(target); for (const b of inlines) paintInline(b, live); }
  // 알림 / 작업내역 never dock the question: a decision there opens as the sheet (30-notices.js), whichever way the conversation was entered.
  // 2 or more send-approval cards waiting in this conversation: one line above the composer (dcLine) instead of the dock card or its pointer; a question that is not a draft keeps its card.
  const dc0 = isFixedT(target) ? null : decisionOf(target), askN = !isFixedT(target) && dcDraftRefs(target) >= 2 ? rqAskCount() : 0, line = askN > 0, dc = dc0 && (dcDraftAsk(dc0, !line) || dcQueued(dc0)) ? null : dc0, had = !!DC.cur;   // with the one queue a draft is its card in the message, never docked
  dcLine(askN);
  // A message that carries several of those drafts folds to its first paragraph while they wait: the drafts live in 답장 대기, not in the conversation.
  for (const m of document.querySelectorAll("#timeline .bm[data-dat]")) m.classList.toggle("q-fold", line && ntDecisions().filter(n => n.decision.draft && n.decision.to === target && n.decision.reply_to === m.dataset.dat).length > 1);
  DC.cur = dc;
  if (dc) { dcLast = dc; delete box.dataset.out; motionStay(box); }
  const arrived = S && freshKeys(DC_SEEN, dc ? [...DC_SEEN, dc.key] : [...DC_SEEN]).has(dc && dc.key) && dcShownT === target;
  if (S) dcShownT = target;
  // A waiting draft already shown as its card in a message needs no pointer row in the dock as well.
  const waiting = dc || line || isFixedT(target) ? null : (w => (w && !document.querySelector(`#timeline .ra-inl [data-ref="${w.decision.draft.ref}"]`) ? w : null))(dcWaitingCard(target));
  // The card whose answer is going out leaves first (the echo of the answer can arrive before it), then the pointer to the next waiting one takes its place.
  if (!dc && dcLast && !box.hidden && box.dataset.key === dcLast.key && DC.st[dcLast.key]) dcLeave(box, dcLast);
  else if (waiting) dcPointer(box, waiting);
  else if (!dc) { box.hidden = true; dcHold(box, false); delete box.dataset.sig; delete box.dataset.key; delete box.dataset.st; clear(box); }
  else {
    const picks = DC.picks[dc.key] || [], step = DC.step[dc.key] ?? Math.max(0, dc.blocks.findIndex((_, i) => !picks[i])), sig = dcSig(dc, picks, step);
    box.hidden = false;
    if (box.dataset.sig !== sig) {
      const st = DC.st[dc.key] || "", fresh = box.dataset.key !== dc.key, draw = () => renderDecision(box, dc, picks, step);
      if (box.dataset.key === dc.key && (box.dataset.st || "") !== st) motionSwap(box, draw); else draw();
      box.dataset.sig = sig; box.dataset.key = dc.key; box.dataset.st = st;
      if (arrived) motionIn(box); if (fresh && dc.draft) dcShowDraft(dc);
    }
  }
  syncInlineChoices();
  dkPaint();
  if (had !== !!dc) updateComposerMeta();
}
// "이대로 보낼까요?" sits in the dock, so the draft it asks about must be on the screen with it: when a draft card docks and the end of the draft's message is out of
// the timeline's view (the dock took the room, or the owner was reading higher), the view moves just far enough to put that end right above the card.
function dcShowDraft(dc) {
  requestAnimationFrame(() => {
    const m = dc.at && [...document.querySelectorAll("#timeline .bm[data-ts]")].find(x => x.dataset.ts === dc.at);
    if (!m || target !== dc.t) return;
    if ((CV.pin === "at" && CV.pinTs !== dc.at) || (CV.jump && CV.jump !== dc.at)) return;
    const tb = timeline.getBoundingClientRect(), mb = m.getBoundingClientRect();
    if (mb.bottom <= tb.bottom && mb.bottom > tb.top) return;
    chatUnpin();
    timeline.scrollTop += mb.bottom - tb.bottom + 12;
    putChatStick(timeline.scrollTop + timeline.clientHeight >= timeline.scrollHeight - 40);
    $("#chat-jump").hidden = chatStick;
  });
}
// A send approval whose draft the one queue holds is that draft's card in the message (10-reply-actions.js raInline: the three buttons, the panel, a 보내기
// carrying the hash of the version it shows), never docked as the old question, notice or not (qa-clean-3 M4).
const dcQueued = dc => typeof RA !== "undefined" && !!RA.items && dc.blocks.some(b => RA.items.has(dcSendRef(b)));
// A docked question that is a send approval: a draft notice was made from its message.
// queued: only a draft the one queue holds counts (its card stands in the message); a session's own draft with no reply-draft record still docks.
const dcDraftAsk = (dc, queued) => !dc.each && typeof ntDecisions === "function" && ntDecisions().some(n => n.decision.draft && n.decision.to === dc.t && n.decision.reply_to === dc.at && (!queued || (typeof RA !== "undefined" && !!RA.items && RA.items.has(n.decision.draft.ref))));
// The send-approval cards waiting in conversation t, open ones and held ones, one per draft.
function dcDraftRefs(t) {
  const refs = new Set();
  for (const n of typeof ntDecisions === "function" ? ntDecisions() : []) if (n.decision.draft && n.decision.to === t) refs.add(n.decision.draft.ref || n.id);
  for (const i of typeof raItems === "function" ? raItems("waiting") : []) if (i.conv === t) refs.add(i.ref);
  return refs.size;
}
// 답장 초안 N건 기다려요 · 확인하기 (the prototype's .qline): N is the 답 필요 count of the 답장 대기 screen, a tap opens it.
function dcLine(n) {
  const q = $("#qline");
  if (!q) return;
  if (!n) { q.hidden = true; return; }
  const shown = !q.hidden;
  q.hidden = false;
  const [qHead, qTail] = TX("decision.qline", { n: "\u0001" }).split("\u0001"); if (!q.firstChild) clear(q).append(el("span", { class: "dot warn" }), el("span", { class: "tx" }, qHead, el("b", { "data-qn": "" }), qTail), el("span", { class: "sep", text: "·" }), el("span", { class: "go", text: TX("decision.review") }));
  rollCount(q.querySelector("b"), String(n));
  q.onclick = () => rqOpen();
  if (!shown) motionIn(q);
}
// A send-approval card still open in this conversation although later posts pushed it up (decisionOf only docks the newest message's
// question): the dock keeps one row naming it, and a tap opens it as the sheet (2026-10-31: "19번 카드는 위에 있어" -> "어디에있음?").
const dcWaitingCard = t => (typeof ntDecisions === "function" ? ntDecisions().filter(n => n.decision.draft && n.decision.to === t).sort((a, b) => ntAt(a) - ntAt(b))[0] : null) || null;
function dcPointer(box, n) {
  const sig = `wait:${n.id}:${draftProgress(n.text)}`;
  box.hidden = false;
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig; box.dataset.key = sig;
  const title = draftQ(n.title), left = draftProgress(n.text);
  clear(box).append(el("button", { class: "dc-wait", type: "button", onclick: () => noticeSheetOpen(n.id) }, el("span", { class: "dc-wait-k", text: TX("decision.wait.tag") }), el("span", { class: "dc-wait-t", text: title || TX("decision.wait.confirm") }), left ? el("span", { class: "dc-wait-n", text: left }) : null, el("span", { class: "dc-wait-go", text: TX("decision.open") })));
}
// What a decision card shows; the card (docked or in the sheet) is redrawn only when this changes. A redraw replaces the reason field, and on
// a phone the keyboard closes and reopens while the owner types (owner 2026-10-22), so a live update that changes none of it leaves the card alone.
function dcSig(dc, picks, step) {
  const dr = dc.draft ? hashOf(JSON.stringify(dc.draft)) : 0, dq = typeof cdkDockGroups === "function" ? [cdkDockGroups(dc.t).length, CDK.openAll.has(`dock:${dc.t}`)] : 0;
  return JSON.stringify([dc.key, dc.at || "", dc.question, dc.blocks.map(b => [b.title || "", b.evidence || 0, b.options.map(o => [o.n, o.label, o.desc || ""])]), dc.each ? dc.blocks.map(b => b.nd.id) : 0, picks.map(o => o && o.n), step, DC.fold[dc.t] === true || (dcFolded(dc.t) && !DC.edit[dc.key]), DC.st[dc.key] || "", DC.edit[dc.key] ? DC.edit[dc.key].opt.n : 0, dr, dq, dcGoneKey(), askSig(dc)]);
}
// What was decided stays in the conversation once the card is gone (owner 2026-11-03): the owner's answer message already carries the
// question and the chosen option (hub/intake.ts decisionLines, `picks`), so the record is drawn from it here and from history after a
// reload — the agent's message itself is unchanged. One row per block: 질문 <title> · 답: <n) label>. `files` = what the answer
// attached, `mt` = the message's own meta line (the delivery state paints into it).
function dcRecordNode(e, files, mt) {
  const picks = (Array.isArray(e.picks) ? e.picks : []).filter(p => p && Number.isFinite(Number(p.n)));
  if (!picks.length) return null;
  const q = p => String(p.q ?? "").trim();
  return el("div", { class: "dc-rec", role: "note", "aria-label": TX("decision.record.aria") },
    picks.map(p => el("div", { class: "dc-rec-r" },
      q(p) ? el("span", { class: "dc-rec-k", text: TX("decision.record.q") }) : null, q(p) ? el("span", { class: "dc-rec-q", text: q(p) }) : null,
      el("span", { class: "dc-rec-k", text: TX("decision.record.a") }), el("span", { class: "dc-rec-a", safeHtml: choiceInline(`${p.n}) ${p.label}${p.note ? ` - ${p.note}` : ""}`) }))),
    files || null, mt || null);
}
