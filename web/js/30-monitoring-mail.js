// The mail side of 모니터링 (30-monitoring.js): a mail's row, its summary lines, files, reply state, the list filters, the 초안 작성 box and the ⋯ actions.
// Everything here is a declaration (functions and constants read later by the screen), so loading before 30-monitoring.js is fine; nothing runs at load.
// A mail's short text for its row: the poster's summary, else the first lines of its body (hub/mail.ts keeps both), else the same taken from
// the conversation's first message the web already holds (a plugin that posts only sender and subject: the 요약 section the lane wrote, else
// the original's first lines; hub/mail.ts mailBriefOf does the same for the list), else nothing.
// It never repeats the sender or the subject: with nothing to summarize the row shows no third line.
const mailSkip = m => new Set([rcPlain(m.subject), rcPlain(`${m.from} · ${m.subject}`), rcPlain(m.from), rcPlain(mailSender(m.from))].filter(Boolean));
const mailLines = (s, skip) => String(s ?? "").split("\n").map(l => rcPlain(l).replace(/^(?:[-*•]|\d+[.)])\s+/, "").trim()).filter(l => l && !rcLabel(l) && !skip.has(l));
function mailFromMsg(text, skip) {
  const sp = rcSplit(text), sec = rcSections(sp.text).find(s => s.h === "요약"), own = sec ? mailLines(sec.body, skip).slice(0, 3) : [];
  return own.length ? own : mailLines(sp.raw, skip).slice(0, 3);
}
// The row's summary as parts: up to two points of 요약 when the summary is a bulleted list (else the first lines as one text), and the
// first thing to do from 할 일 unless it says 없음. 첨부 is the paperclip count, never repeated here.
const MAIL_BULLET = /^\s*(?:[-*•·]|\d+[.)])\s+/;
function mailParts(text, skip) {
  const secs = rcSections(String(text ?? "")), sum = secs.find(s => s.h === "요약") || secs.find(s => !s.h), todo = secs.find(s => s.h === "할 일" || s.h === "할일" || s.h === "다음 할 일");
  const bullets = sum ? sum.body.split("\n").filter(l => MAIL_BULLET.test(l)) : [];
  const points = bullets.length ? mailLines(bullets.join("\n"), skip).slice(0, 2) : [];
  const first = todo ? mailLines(todo.body, skip)[0] || "" : "";
  return { points, todo: /^없음/.test(first) ? "" : first, more: todo ? Math.max(0, mailLines(todo.body, skip).length - 1) : 0 };
}
const mailBrief = (m, t) => {
  const skip = mailSkip(m), own = mailLines(m.summary || m.preview, skip);
  if (own.length || !t) return own.join(" ");
  for (const e of ts(t).msgs) {
    if (!convIncoming(e)) continue;
    const lines = mailFromMsg(e.text, skip);
    if (lines.length) return lines.join(" ");
  }
  return "";
};
const mailSize = b => b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : b >= 1024 ? `${Math.round(b / 1024)}KB` : b > 0 ? `${b}B` : "";
// The authenticated hub route of one attached file (hub/mail.ts mailFileRoute); dl=1 answers with Content-Disposition: attachment.
const mailFileUrl = (key, i, dl) => pqLink(`/api/mail/${enc(key)}/files/${i}${dl ? "?dl=1" : ""}`);
// The attachments of a mail in its original view: one row per file (name, size); the row itself is the download link, so it also saves
// in an installed app / on a phone, where a new tab would not.
// A mail's files without the pictures its body shows (hub/mail.ts inline: drawn in the original, not files); each keeps its own index.
const mailRealFiles = files => (files || []).map((f, i) => ({ f, i })).filter(x => !x.f.inline);
function mailFilesNode(key, files) {
  const real = mailRealFiles(files);
  if (!real.length) return null;
  return el("div", { class: "mr-files" }, el("div", { class: "mr-fh", text: TX("mon.mail.files", { n: real.length }) }), ...real.map(({ f, i }) =>
    el("a", { class: "mr-file", href: mailFileUrl(key, i, true), download: f.name, title: TX("mon.mail.download", { name: f.name }), "aria-label": `${TX("mon.mail.download", { name: f.name })}${f.size ? ` (${mailSize(f.size)})` : ""}` },
      icon("file"), el("span", { class: "mr-fname", text: f.name }), f.size ? el("span", { class: "mr-fsize", text: mailSize(f.size) }) : null, icon("download"))));
}
// The reply state of a mail's row. `m.suggest` is written by the reply-draft lane (hub/mail.ts setMailSuggest; stays absent while the install's
// reply-draft option is off or nothing was offered): { kind: "reply-draft", label, ref, state? }, `ref` = the draft id and `state` =
// "draft" (default: a draft waits for approval) | "sent" (the reply went out by itself) | "waiting" (a reply is expected, no draft yet).
// Without suggest nothing is drawn.
const MAIL_REPLY = { draft: [TX("mon.mail.reply.draft"), "warn"], sent: [TX("mon.mail.reply.sent"), "ok"], waiting: [TX("mon.mail.reply.waiting"), ""] };
const mailReplyChip = sg => {
  if (!sg || typeof sg !== "object" || (sg.kind && sg.kind !== "reply-draft")) return null;
  const [text, tone] = MAIL_REPLY[sg.state || "draft"] || [];
  return text ? el("span", { class: `tag mr-reply${tone ? ` ${tone}` : ""}`, "data-slot": "suggest", text }) : null;
};
// The reply-state tag of a mail (hub/mail-state.ts mailLabel): an incoming mail's reply state (m.reply: needs | draft | replied | skipped | fyi),
// else none. Read / unread is never a state (a row has its own 안 읽음 N pill), and skipped / fyi are the same mark to the owner: 답장 안 함.
// An outgoing mail is 내가 보냄 in the thread list of a mail (30-mail-thread.js), where both directions sit together; a list row has no tag for it.
const MAIL_STATE = { needs: [TX("mail.needs_reply"), "warn"], draft: [TX("mon.mail.state.draft"), "warn"], replied: [TX("mon.mail.state.replied"), "ok"], skipped: [TX("mail.fyi.title"), ""], fyi: [TX("mail.fyi.title"), ""] };
const mailStateOf = m => {
  if (!m) return ["", ""];
  if (m.dir === "out") return [TX("mon.mail.state.out"), ""];
  if (m.reply === "replied" && (m.reply_external || (m.reply_by && m.reply_by !== "dotz"))) return [TX("mail.replied_external"), "ok"];
  return MAIL_STATE[m.reply] || ["", ""];
};
// A sent mail that went out with an approval card's 보내기 (hub/mail.ts cardSendOf): 카드로 보냄, with the send time in its title (the row and the
// open mail already show the time); an outgoing mail sent outside dotz (!m.card) carries the subtle 외부에서 보냄 tag.
const mailCardTag = m => {
  if (!m || m.dir !== "out") return null;
  const c = m.card;
  if (c) {
    const when = rcWhen(c.at);
    return el("span", { class: "tag ok mr-card", "data-k": "card-sent", title: TX("mail.card_sent.title", { when }), text: TX("mail.card_sent") });
  }
  return el("span", { class: "tag mr-card mr-ext", "data-k": "external-sent", text: TX("mail.sent_external") });
};
// An app whose conversation is a list of mails (메일 and its instances): newest on top, opened at the top.
const monMailList = it => !!(it && it.app && !it.mon && (it.listed || it.mails.some(t => MAILS.has(t))));
// The filter of the mail list: 전체 / 안 읽음 / 답장 필요 / 확인 대기 / 답장함 / 보낸 메일. A filter gets the mail and its conversation target.
// 확인 대기 holds no mail rows: it is the reply drafts waiting on the owner (owner 2026-10-27), and those approval cards show only there.
// 전체 is the received mail; what was sent is only under 보낸 메일 (owner 2026-10-28).
const MAIL_FILTERS = [["all", TX("mail.all"), m => m.dir !== "out" && !m.archived], ["unread", TX("common.unread"), (m, t) => !m.archived && mailUnread(t, m)], ["owed", TX("mail.needs_reply"), m => m.dir !== "out" && !m.archived && (m.reply === "needs" || m.reply === "draft")], ["pending", TX("mon.mail.pending"), () => false], ["replied", TX("mon.mail.state.replied"), m => m.dir !== "out" && !m.archived && m.reply === "replied"], ["archived", TX("mon.mail.archive"), m => m.dir !== "out" && !!m.archived], ["sent", TX("mon.mail.sent"), m => m.dir === "out"]];
// While the hub still holds older mails the loaded rows undercount; the whole mail app (all accounts) then shows the hub's count over every mail
// (GET /api/conversations counts.mail.filters). One account's list counts what is loaded until its pages are in.
const mailChipCount = (k, loaded) => {
  if (k === "unread" && typeof hideUnreadOn === "function" && hideUnreadOn()) return 0;
  const all = CVP.more && CVP.counts && (typeof MX === "undefined" || MX.acct === "all") ? CVP.counts.mail.filters[k] : undefined;
  return typeof all === "number" ? Math.max(all, loaded) : loaded;
};
function mailMatchQ(m, rawQ) {
  const q = String(rawQ || "").trim().toLowerCase();
  if (!q) return true;
  if (!m) return false;
  const hay = [m.to, m.from, m.subject, ...(Array.isArray(m.cc) ? m.cc : []), m.summary, m.preview].filter(Boolean).join(" ").toLowerCase();
  return hay.includes(q);
}
// What an empty list of the mail app says, in the words of the tab it is under.
const MAIL_EMPTY = { pending: TX("mon.mail.empty.pending"), unread: TX("mon.mail.empty.unread"), owed: TX("mon.mail.empty.owed"), replied: TX("mon.mail.empty.replied"), archived: TX("mon.mail.empty.archived"), sent: TX("mon.mail.empty.sent") };
const mailEmptyText = () => MAIL_EMPTY[mailFilterOf()[0]] || TX("mon.mail.empty.all");
const mailFilterOf = () => MAIL_FILTERS.find(f => f[0] === MON.mailFilter) || MAIL_FILTERS[0];
// A reply draft still in the owner's hands: waiting for 보내기 / 고치기 / 보내지 않기, or being rewritten after 고치기 (a peer's too, as its plain report).
const mailDraftOpen = n => !!(n.decision && n.decision.draft) && drState(n.decision) === "open";
const mailDraftHeld = n => !!(n.decision && n.decision.draft) && ["open", "revising"].includes(drState(n.decision));
// The newest reply draft of each mail (and of each computer): a draft a newer one replaced for the same mail is stale and asks nothing.
// A draft of anything that is not a mail (an id-keyed decision) is its own.
const mailDraftKey = n => `${n.pc ? n.pc.url : ""}|${String(n.decision.to || "").startsWith("mail:") ? n.decision.to : `#${n.id}`}`;
function mailDraftLive(notices) {
  const newest = new Map();
  for (const n of notices) {
    if (!n.decision || !n.decision.draft) continue;
    const k = mailDraftKey(n), cur = newest.get(k);
    if (!cur || ntAt(n) > ntAt(cur) || (ntAt(n) === ntAt(cur) && String(n.ts) > String(cur.ts))) newest.set(k, n);
  }
  return newest;
}
// 보내지 않기 was answered: the card leaves every view, like a stale one. A sent or otherwise handled mail draft leaves the list too and is
// folded inside its mail's conversation (30-mail-sent.js).
const mailDraftDone = n => !!(n.decision && n.decision.draft) && String(n.decision.to || "").startsWith("mail:") && !mailDraftHeld(n);
const mailDraftGone = (n, newest) => !!(n.decision && n.decision.draft) && String(n.decision.to || "").startsWith("mail:") && (drState(n.decision) === "drop" || newest.get(mailDraftKey(n)) !== n);
function mailLand(sel) {
  if (!monMailList(sel)) { monMailLand(""); return; }
  if (MON.land === sel.key || !NT.loaded) return;
  monMailLand(sel.key);
  const waiting = [...mailDraftLive(sel.notices).values()].some(mailDraftOpen);
  if (!waiting && MON.mailFilter === "pending") monMailFilter("all");
}
// The head of the mail list is two rows (owner 2026-11-11): where the mail sits (받은 메일 / 보낸 메일 / 보관함, screen tabs) and, only in 받은 메일,
// the five ways to sift it. MON.mailFilter keeps its seven values; the place is read from it, and MON.mailIn is the sift 받은 메일 comes back to.
const MAIL_PLACES = [["in", TX("mon.mail.inbox")], ["sent", TX("mon.mail.sent")], ["archived", TX("mon.mail.archive")]];
function mailFilterBar(mails, notices) {
  const hu = typeof hideUnreadOn === "function" && hideUnreadOn();
  if (hu && MON.mailFilter === "unread") monMailFilter("all");
  const cur = mailFilterOf()[0], place = cur === "sent" || cur === "archived" ? cur : "in";
  if (place === "in") monMailIn(cur);
  const count = (k, ok) => k === "all" ? 0 : k === "pending" ? [...mailDraftLive(notices).values()].filter(mailDraftOpen).length : mailChipCount(k, mails.filter(t => MAILS.has(t) && ok(MAILS.get(t), t)).length);
  const pick = k => () => { monMailFilter(k); monDirty(); };
  const tabs = segKeep(el("div", { class: "mx-tabs mr-place", role: "tablist", "aria-label": TX("mon.mail.place_aria") }, ...MAIL_PLACES.map(([k, label]) =>
    el("button", { class: `mx-tab${k === place ? " on" : ""}`, type: "button", role: "tab", "aria-selected": String(k === place), "data-filter": k, onclick: pick(k === "in" ? MON.mailIn || "all" : k) },
      label, k === "in" ? null : cntSpan(`mail-filter:${k}`, "mr-fn", count(k, MAIL_FILTERS.find(f => f[0] === k)[2]))))));
  const q = String(MON.mailQ || "");
  const searchBar = place === "sent" || q ? (() => {
    const inp = el("input", { class: "fi mr-search-in", type: "search", "data-k": "mail-search", placeholder: TX("mail.search_ph"), "aria-label": TX("mail.search_ph"),
      oninput: ev => { monMailQ(ev.currentTarget.value); monDirty(); } });
    inp.value = q;
    return el("div", { class: "mr-search" }, icon("search"), inp,
      q ? el("button", { class: "ib mr-search-x", type: "button", "data-k": "mail-search-clear", "aria-label": TX("mail.search_clear"), onclick: () => { monMailQ(""); monDirty(); } }, icon("close")) : null);
  })() : null;
  if (place !== "in") return [tabs, ...(searchBar ? [searchBar] : [])];
  const chips = segKeep(el("div", { class: "mr-filter mr-mail", role: "tablist", "aria-label": TX("mon.mail.view_aria") }, ...MAIL_FILTERS.filter(f => f[0] !== "archived" && f[0] !== "sent" && !(hu && f[0] === "unread")).map(([k, label, ok]) =>
    el("button", { class: `cchip mr-f${k === cur ? " on" : ""}`, type: "button", role: "tab", "aria-selected": String(k === cur), "data-filter": k, onclick: pick(k) }, label, cntSpan(`mail-filter:${k}`, "mr-fn", count(k, ok))))));
  const waiting = count("pending");
  return [tabs, chips, ...(searchBar ? [searchBar] : []), ...(waiting && cur !== "pending" ? [el("button", { class: "mx-note", type: "button", "data-k": "mail-pending", onclick: pick("pending"), text: TX("mon.mail.pending_banner", { n: waiting }) })] : [])];
}
// A mail or chat of an integration is its own conversation in 채팅. A mail is a Gmail-like flat row: sender and time on one line (with
// a paperclip and the file count when it has files), the subject with the reply-draft state beside it, and a one-line summary. The
// whole card is the way in: it opens the mail's conversation, where the original and its files are (11-todo-strip.js "mail").
// Every mail row has one layout: sender · reply-state tag (only when there is a reply state; the orange 미답장 pill while one is owed) · 안 읽음 N ·
// paperclip · time · ⋯. A mail conversation whose mail is gone (deleted) is no row at all.
// A mail row's time: today's clock, else the day alone ("1월 15일"); the open mail keeps the full date and time.
const mailRowWhen = t => !t || !Number.isFinite(Date.parse(t)) ? "" : kstDay(t) === kstDay(Date.now()) ? kstHM(t) : new Date(t).toLocaleDateString(TX_LOCALE, { ...KST, month: "long", day: "numeric" });
function monConvNode(t, label) {
  const hu = typeof hideUnreadOn === "function" && hideUnreadOn();
  const m = MAILS.get(t), last = CONV.get(t), n = hu ? 0 : (m ? mailUnread(t, m) : ts(t).unread), open = () => go("monitoring", `c:${t}`);
  if (!m && isMailT(t)) return null;
  const [stateText, stateTone] = m && m.dir !== "out" ? mailStateOf(m) : ["", ""];
  // A mail is one item: unread is one mark, however many messages (the mail, the bot's note on it) its conversation holds unread.
  const tag = m ? (n ? el("span", { class: "tag warn mr-unread", text: TX("common.unread") }) : null) : n ? el("span", { class: "tag warn", text: TX("mail.unread_n", { n }) }) : ntHasDecision(t) ? el("span", { class: "tag warn", text: TX("common.needs_reply") }) : null;
  const stateTag = stateText ? (m.unreplied ? unrepPill(stateText) : el("span", { class: `tag mr-state${stateTone ? ` ${stateTone}` : ""}`, "data-state": stateText, text: stateText })) : null;
  // The 자동 초안 규칙 that drafted this mail (hub/mail.ts MailRecord.rule): its name, as a plain tag beside the reply state.
  const ruleTag = m && m.rule && m.dir !== "out" ? draftRuleTag(m.rule, "mr-rule") : null;
  // Why a mail is not 답장 필요: he is not its main recipient (hub/mail-state.ts replyExclusion: 참조로 받음, 단체 메일, 자동 발송, 다른 사람 앞).
  const whyTag = m && m.why && m.dir !== "out" && m.reply !== "replied" ? el("span", { class: "tag mr-why", "data-why": m.why, text: m.why }) : null;
  const cmtTag = m && m.commentReplyAt && m.dir !== "out" ? el("span", { class: "tag mr-cmt", "data-k": "answered-elsewhere", text: TX("reply.answered.comment") }) : null;
  const files = m ? mailRealFiles(m.attachments).map(x => x.f) : [], brief = m ? mailBrief(m, t) : "", when = (m ? mailRowWhen : rcWhen)(last ? last.ts : m && m.at), chip = m && (m.dir === "out" || !m.reply || (m.suggest && m.suggest.state === "sent")) ? mailReplyChip(m.suggest) : null;
  const title = m ? m.subject || TX("mail.no_subject") : rcPlain(String(last ? last.text : "").split("\n").find(l => l.trim() && !/^\s*>/.test(l)) || "") || label;
  const clip = files.length ? el("span", { class: "mr-clip", title: TX("mon.mail.clip", { n: files.length }), "aria-label": TX("mon.mail.clip", { n: files.length }) }, icon("clip"), String(files.length)) : null;
  return el("div", { class: `bm alert rc mr${m && n ? " mr-new" : ""}${m && MBOX.sel.has(t) ? " mr-sel" : ""}`, role: "button", tabindex: "0", "data-t": m ? t : null, "aria-label": `${m && n ? `${TX("common.unread")}, ` : ""}${title} ${m ? TX("mon.mail.open_orig") : TX("project.open_chat")}`, onclick: m ? ev => mbRowOpen(t, ev, open) : open,
    onkeydown: e => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); if (m) mbRowOpen(t, e, open); else open(); } } },
    el("div", { class: "rc-hd" }, m ? mbLead(t, title) : null, el("span", { class: "rc-src" }, m && n ? el("span", { class: "dot pri mr-dot", "aria-hidden": "true" }) : null, m ? m.dir === "out" ? TX("mon.mail.me_to", { to: mailSender(m.to) || TX("mon.mail.someone") }) : mailSender(m.from) || label : label), ...mxSender(t), stateTag, mailCardTag(m), cmtTag, whyTag, ruleTag, tag, clip, when ? el("span", { class: "rc-time", text: when }) : null, m && m.dir !== "out" ? mailDraftButton(t, "ib mr-draft") : null, mxMoveBtn(t), m ? mailMenuBtn(t, () => orgMailItem(t)) : null),
    el("div", { class: "rc-title", text: title }), chip,
    m && m.to ? el("div", { class: "mr-to", text: mailToText(m) }) : null,
    ...mailSumNodes(m, t, brief), ...(m ? orgMailRow(t) : []));
}
// The summary lines of a mail row: a bulleted 요약 as a two-point list, else the brief as one clamped text; then the first 할 일.
function mailSumNodes(m, t, brief) {
  if (!m) return brief ? [el("div", { class: "mr-sum", text: brief })] : [];
  const p = mailParts(m.summary || "", mailSkip(m));
  const sum = p.points.length ? el("ul", { class: "mr-sum mr-pts" }, ...p.points.map(x => el("li", { text: x }))) : brief ? el("div", { class: "mr-sum", text: brief }) : null;
  const todo = p.todo ? el("div", { class: "mr-todo" }, el("b", { text: TX("home.mailtext.todo") }), el("span", { text: p.more ? TX("mon.mail.todo_more", { todo: p.todo, n: p.more }) : p.todo })) : null;
  return [sum, todo].filter(Boolean);
}
// 초안 작성: the owner asks for a reply draft of this mail (POST /api/mail/<key>/draft, made behind the request); the draft arrives as the send-approval
// card in the mail's conversation. In a row and in the open mail's head.
const mailDraftAsk = async (t, btn, instruction = "") => {
  await api(`/api/mail/${t.slice(5)}/draft`, "POST", instruction ? { instruction } : {});
  toast(TX("mon.mail.drafting"));
  if (btn) { btn.disabled = true; if (!btn.classList.contains("ib")) btn.textContent = TX("mon.mail.making"); }
};
// The sample in the 초안 작성 box, made from the summary the mail already has (hub/mail.ts MailRecord.summary: 요약, 할 일), no model call:
// the first 할 일, else the first point of 요약, decides which short example fits - one line of the box, with no clipped quote of the mail. "" without a summary (the fixed hint then).
function mailDraftSample(m) {
  if (!m || !m.summary) return "";
  const skip = mailSkip(m), p = mailParts(m.summary, skip), lead = p.todo || p.points[0] || mailLines(m.summary, skip)[0] || "";
  if (!lead) return "";
  if (p.todo) return TX("mon.mail.ex.todo");
  if (/일정|회의|미팅|약속|방문|참석/.test(lead)) return TX("mon.mail.ex.time");
  if (/요청|문의|부탁|검토|확인|회신|답변|제안/.test(lead)) return TX("mon.mail.ex.ask");
  return TX("mon.mail.ex.thanks");
}
// 초안 작성 asks first what the reply should say (owner 2026-10-28); an empty box makes the draft on its own, as before. Above the box: the mail
// it answers (sender, subject, the row's summary lines), so the owner writes the instruction without going back to the mail.
function mailDraftDialog(t, btn) {
  const m = MAILS.get(t), sample = mailDraftSample(m);
  const ta = el("textarea", { class: "fi", rows: "3", maxlength: "500", "data-k": "draft-instruction", "aria-label": TX("mon.mail.instr_aria"),
    placeholder: sample || TX("mon.mail.ex.default") });
  const ctx = m ? el("div", { class: "md-ctx", "data-k": "draft-mail" },
    el("div", { class: "md-from" }, icon("mail"), el("span", { text: mailSender(m.from) || m.from || TX("mon.mail.no_sender") })),
    el("div", { class: "md-subj", text: m.subject || TX("mail.no_subject") }),
    ...mailSumNodes(m, t, mailBrief(m, t))) : null;
  const err = usErr();   // a failure keeps the window and the typed instruction, and says so right above the button (20-models.js usRun)
  const go = (close, b) => usRun(b, err, async () => { await mailDraftAsk(t, btn, ta.value.trim()); close(); });
  const d = dialog({ title: TX("mon.mail.dlg_title"), body: el("div", { class: "col md-dlg" }, ctx,
      el("div", { class: "md-ask" }, el("div", { class: "md-lbl", text: TX("mon.mail.ask") }), ta, el("div", { class: "sup", text: TX("mon.mail.ask_hint") }), err)),
    actions: [{ label: TX("mail.draft_create"), kind: "pri", onclick: (close, b) => go(close, b) }] });
  d.node.classList.add("md-d");
  ta.addEventListener("keydown", ev => { if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey) && !ev.isComposing) { ev.preventDefault(); d.node.querySelector(".dact .btn:last-child").click(); } });
  ta.focus();
}
const mailDraftRun = (t, b) => mailDraftDialog(t, b);
// A row has the icon alone (cls "ib mr-draft", its name in aria-label and title); the open mail's head keeps the word.
const mailDraftButton = (t, cls = "cchip mr-act mr-draft") => { const bare = /\bib\b/.test(cls); return el("button", { class: cls, type: "button", "data-k": "mail-draft", "aria-label": TX("mon.mail.act.draft"), title: TX("mon.mail.act.draft"), onclick: ev => { ev.stopPropagation(); mailDraftDialog(t, ev.currentTarget); }, onkeydown: ev => ev.stopPropagation() }, icon("pencil"), bare ? null : TX("mon.mail.act.draft")); };
// 답장 안 함 / 답장 필요로 표시: the owner's own mark (POST / DELETE /api/mail/<key>/fyi, recorded as his with the time; a peer's mail on the computer
// that holds it: 34-peer-monitoring.js pqRoute). The row, its tag, the filter counts and the app badges change at once; 답장 안 함 drops the mail's
// waiting reply draft (확인 대기). 답장 필요로 표시 works from no state, from 답장 안 함 and from 답장함 (it needs another answer).
async function mailSetFyi(t, on, btn = null) {
  const pc = pqPc(t), unwait = mbWait(btn);
  try { await api(`/api/mail/${t.slice(5)}/fyi`, on ? "POST" : "DELETE", on ? {} : undefined); } finally { unwait(); }
  const m = MAILS.get(t);
  if (m) {
    const wasOwed = mailOwed(m);
    m.reply = on ? "fyi" : m.reply === "draft" ? "draft" : "needs";
    m.unreplied = !on;
    const nowOwed = mailOwed(m);
    if (!pc && wasOwed !== nowOwed && typeof cvpAdjustMailFilter === "function") cvpAdjustMailFilter("owed", nowOwed ? 1 : -1);
  }
  document.querySelectorAll(".mtop-fyi").forEach(mailFyiPaint);
  monDirty(true);
  toast(on ? TX("mail.fyi.done") : TX("mail.fyi.undone"), false, on ? { label: TX("common.undo"), onclick: () => busy(null, () => mailSetFyi(t, false)) } : undefined);
  await Promise.allSettled([pc ? pqLoad() : convLoad(), loadIntegrations(), pc ? null : loadNotices()]);
}
// The actions of a mail, one list for the ⋯ of every mail card and for the buttons of every row. Incoming: 초안 작성, then 답장 안 함 while a reply
// is owed (답장 필요 / 초안 있음) or 답장 필요로 표시 in any other state, then 삭제. Outgoing: 삭제. The one rule for a row's buttons: every incoming row
// has the 초안 작성 pencil beside its ⋯, without a tap on the ⋯ (owner 2026-10-29); the row stays one Gmail-like row (owner 2026-11-03), so the rest is in the ⋯.
const MAIL_ACT = { draft: TX("mon.mail.act.draft"), no: TX("mail.fyi.title"), need: TX("mon.mail.act.need"), delete: TX("common.delete") };
const mailOwed = m => m.dir !== "out" && (m.reply === "needs" || m.reply === "draft");
const mailActs = m => m.dir === "out" ? ["delete"] : ["draft", mailOwed(m) ? "no" : "need", "delete"];
const mailActRun = (t, a, b) => a === "draft" ? mailDraftRun(t, b) : a === "delete" ? mailDelete(t, b) : mailSetFyi(t, a === "no", b);
// 삭제: the mail leaves dotz on the computer that holds it (DELETE /api/mail/<key>); the real mailbox keeps it, unless the app's 삭제하면 원본도 삭제 is on (mbTrash). A newer message of the thread brings it back.
async function mailDelete(t, btn = null) {
  if (mailOriginal(t)) return mbTrash([t], btn);
  if (!await ask(TX("mail.trash.title"), TX("mail.trash.list_one"), TX("common.delete"), true)) return;
  mbDeleting();
  const pc = pqPc(t), row = [...document.querySelectorAll("#mon-tl > .mr[data-t]")].find(r => r.dataset.t === t);
  // the row and its ⋯ stay busy until the hub has deleted the mail, then the row folds away; a repaint in between draws them busy again (mbHeld)
  const unrow = row ? mbHold(`${t}|row`, row, mbRowPress) : () => {}, unwait = mbWait(btn);
  try { await api(`/api/mail/${t.slice(5)}`, "DELETE"); }
  catch (e) { unrow(); unwait(); throw e; }
  unrow(true); unwait(true);
  mailDrop(t); convDrop(t);
  const p = pc && PQ.list.find(x => x && x.url === pc.url);
  if (p && p.items) p.items.conversations = (p.items.conversations || []).filter(c => String(c.target) !== t);
  if (monCtx === t && current === "chat") go("monitoring", MON.sel);   // deleted from its open conversation: back to the list
  const leaving = mbRowsOut([t]);
  pqUnbind(t); monSigReset(true);
  if (leaving) leaving.then(monSchedule); else monSchedule();
  toast(TX("mon.mail.deleted"));
  await Promise.allSettled([pc ? pqLoad() : convLoad(), loadIntegrations(), pc ? null : loadNotices()]);
}
// The ⋯ at the top right of a mail row: mailActs, built from the mail's state at the tap. `extra()`: more items ({ value, label, run }) after them,
// as the row's 원문 보기.
function mailMenuBtn(t, extra = () => []) {
  return el("button", { class: "ib mr-more", type: "button", "aria-label": TX("mon.mail.menu"), title: TX("mon.mail.menu"), "aria-haspopup": "listbox", "aria-expanded": "false", "data-k": "mail-menu", onclick: ev => {
    ev.stopPropagation();
    const b = ev.currentTarget, m = MAILS.get(t) || {};
    const more = extra();
    showMenu(b, [...mailActs(m).map(a => ({ value: a, label: MAIL_ACT[a], danger: a === "delete" })), ...more.map(x => ({ value: x.value, label: x.label }))], { onPick: v => { const x = more.find(i => i.value === v); if (x) x.run(); else busy(null, () => mailActRun(t, v, v === "draft" ? null : b)); } });
  }, onkeydown: ev => ev.stopPropagation() }, icon("more"));
}
