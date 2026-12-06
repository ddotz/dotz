/* ---------- the mailbox of the mail app: read / unread, star, 완료(보관), 삭제 on one mail or a selection, the floating 메일 쓰기 and the inline reply ---------- */
// The page asks the hub, never the mail account: POST /api/mail/<key>/action {action} -> {ok, synced, note?} for one mail and POST /api/mail/actions {keys, action}
// -> {ok, results:[{key, ok, synced, note?}]} for a selection (action = read | unread | archive | unarchive | trash | star | unstar). Every action is optimistic:
// the row changes at once and goes back when the hub says ok:false (or cannot be reached); the hub's note is told once.
// A mail card says what its mailbox can do in `can` (GET /api/conversations items[].mail); an action it does not list still works here. `trashOriginal`: 삭제 takes the
// original too (the app's 삭제하면 원본도 삭제 is on and the source can): POST /api/mail/delete-original, hub/mail-delete.ts.
// A card with no `can` at all (a hub that does not know the field) can only be deleted, through the old DELETE /api/mail/<key>.
// Nothing here sends a mail: 메일 쓰기 and the inline reply save a draft (POST /api/mail/compose) and the owner's 보내기 stays on its approval card.
ICONS.archive = "M4 6.5h16V10H4zM5.5 10v8a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-8M10 13.5h4";
ICONS.minus = "M6 12h12";
ICONS.inbox = "M4 13l2.2-7h11.6L20 13v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM4 13h4.5l1 2h5l1-2H20";
ICONS.forward = "M15 7l5 5-5 5M20 12h-9a7 7 0 0 0-7 7";
ICONS.replyall = "M8 7l-5 5 5 5M13 7l-5 5 5 5M8 12h5a8 8 0 0 1 8 7";
ICONS.mailopen = "M3 10l9-6 9 6v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM3 10l9 6 9-6";
ICONS.replyoff = "M10 7l-5 5 5 5M5 12h9a6 6 0 0 1 6 6M4 4l16 16";
ICONS.flag = "M6 21V4h12l-2.5 4 2.5 4H6";
const MBOX = { sel: new Set(), vis: [], boxes: new Map(), cs: null, drawn: 100, fk: "", rows: new Map(), pass: new Set(), held: new Map(), gone: new Map(), anchor: "", shift: false };
const mbUnselect = t => { MBOX.sel.delete(t); }, mbRowsForget = rows => { for (const r of rows) MBOX.rows.delete(r.dataset.t); };
const mbKey = t => t.slice(5);
const mbGone = (t, m) => MBOX.gone.has(t) && (!m || MBOX.gone.get(t) === m.mark);
const mbMarkOf = (t, held) => { const m = held && held.of.has(t) ? held.of.get(t).m : MAILS.get(t); return m && typeof m.mark === "string" ? m.mark : undefined; };
// Whether the mail's mailbox will follow an action. Every action still works in dotz either way: `can` only says what the hub can repeat in the
// real mailbox (owner 2026-11-02: read/unread must always be there). A card with no `can` at all is an older hub, which knows only the delete route.
const mailCan = (t, a) => { const m = MAILS.get(t); return !!m && Array.isArray(m.can) && m.can.includes(a); };
const mailOldHub = t => { const m = MAILS.get(t); return !!m && !Array.isArray(m.can); };
// Unread: the hub's read flag when the card has one (the real mailbox's, two-way); else dotz's own read position (ts(t).unread). A sent mail is never unread.
const mailUnread = (t, m = MAILS.get(t)) => !!m && m.dir !== "out" && (typeof m.read === "boolean" ? !m.read : (ts(t).unread | 0) > 0);
const mbRefresh = () => { monDirty(true); mbPaintBar(); };
// What waits on the hub is kept here by id (the mail, `|`, the button's data-k), not only on its node: a repaint draws the button again and mbHeld puts it back busy;
// the end clears the node that is on the page then. `keep`: the row is leaving, so the node stays as it is and only the id goes.
const mbWid = b => { const r = b.closest(".mr[data-t]"); return `${r ? r.dataset.t : ""}|${b.dataset.k}`; };
function mbHold(id, node, press = pressWait) {
  MBOX.held.set(id, { press, undo: press(node) });
  return keep => { const h = MBOX.held.get(id); MBOX.held.delete(id); if (h && !keep) h.undo(); };
}
const mbHeld = (id, node) => { const h = MBOX.held.get(id); if (h) h.undo = h.press(node); return node; };
const mbWait = btn => {
  if (!btn || !btn.dataset.k) return pressWait(btn);
  const unwait = mbHold(mbWid(btn), btn), offPage = !btn.isConnected;
  if (offPage) mbPaintBar();
  return unwait;
};
const mbRowPress = r => { r.setAttribute("aria-busy", "true"); return () => r.removeAttribute("aria-busy"); };
const mbHeldRow = (t, row) => { if (MBOX.held.size) { for (const b of row.querySelectorAll("button[data-k]")) mbHeld(`${t}|${b.dataset.k}`, b); mbHeld(`${t}|row`, row); } return row; };
const mbBarHeld = bar => { if (MBOX.held.size) for (const b of bar.querySelectorAll("button[data-k]")) mbHeld(`|${b.dataset.k}`, b); };

/* ---------- what moves, and why (web/DESIGN.md Motion) ---------- */
// A count badge that was drawn again (a list row, a tab) keeps what it last said, so only the digit that changed rolls (rollCount, 01-motion.js).
// A count of 0 draws no badge at all and forgets, so it appears whole the next time. `key` names the one badge; `attrs` go on the span.
const CNT_LAST = new Map();
function cntSpan(key, cls, n, attrs = {}) {
  if (!n) { CNT_LAST.delete(key); return null; }
  const now = n > 99 ? "99+" : String(n), was = CNT_LAST.get(key);
  CNT_LAST.set(key, now);
  const sp = el("span", { class: cls, ...attrs, text: was && was !== now ? was : now });
  rollCount(sp, now);
  return sp;
}
// A mail that arrived since the list was last drawn slides in at the top; the first draw of a list, another folder and a plain redraw move nothing.
const MBOX_SEEN = new Set();
const mbSeenReset = () => { MBOX_SEEN.clear(); MBOX_SEEN.seeded = false; MBOX_SEEN.scope = ""; };
function mbFresh(scope, box) {
  if (scope !== MBOX_SEEN.scope) { mbSeenReset(); MBOX_SEEN.scope = scope; }
  const rows = [...box.querySelectorAll(":scope > .mr[data-t]")];
  if (!NT.loaded || !rows.length) return;
  const fresh = freshKeys(MBOX_SEEN, rows.map(r => r.dataset.t));
  for (const r of rows) if (fresh.has(r.dataset.t)) motionIn(r, "top");
}
// Rows an action takes out of the list (done, deleted, no longer unread in 안 읽음) leave first; the list is drawn again without them after.
function mbRowsOut(keys) {
  const keep = mailFilterOf()[2], gone = keys.filter(t => !MAILS.has(t) || !keep(MAILS.get(t), t));
  const rows = [...document.querySelectorAll("#mon-tl > .mr[data-t]")].filter(r => gone.includes(r.dataset.t));
  mbRowsForget(rows);   // a row that fades out is not kept
  return rows.length ? Promise.all(rows.map(r => motionGone(r))) : null;
}
// Whether an action takes the mail out of the list that is shown: that row stays, and the button says it waits, until the hub has answered.
function mbWillLeave(t, a) {
  if (a === "trash") return true;
  const back = mbApply(t, a), gone = !mailFilterOf()[2](MAILS.get(t), t);
  back();
  return gone;
}

const MB_FIELD = { read: "read", unread: "read", archive: "archived", unarchive: "archived" };
// The change an action makes to the page's copy of the mail; the returned function puts it back.
function mbApply(t, a) {
  const m = MAILS.get(t);
  if (!m) return () => {};
  const unread = ts(t).unread, conv = CONV.get(t), f = MB_FIELD[a];
  const adj = (k, d) => { if (!pqPc(t) && typeof cvpAdjustMailFilter === "function") cvpAdjustMailFilter(k, d); };
  if (a === "trash") {
    const wasUn = !m.archived && mailUnread(t, m), wasOw = !m.archived && mailOwed(m), wasArc = !!m.archived, wasSent = m.dir === "out";
    mailDrop(t); convDrop(t); MBOX.sel.delete(t);
    if (wasUn) adj("unread", -1); if (wasOw) adj("owed", -1); if (wasArc) adj("archived", -1); if (wasSent) adj("sent", -1);
    return () => { ts(t).unread = unread; mailPut(t, m); if (conv) convLastSet(t, conv); if (wasUn) adj("unread", 1); if (wasOw) adj("owed", 1); if (wasArc) adj("archived", 1); if (wasSent) adj("sent", 1); };
  }
  if (!f) return () => {};
  const was = m[f], wasUn = !m.archived && mailUnread(t, m), wasOw = !m.archived && mailOwed(m), wasArc = !!m.archived;
  m[f] = a === "read" || a === "archive";
  if (a === "read") ts(t).unread = 0;
  const nowUn = !m.archived && mailUnread(t, m), nowOw = !m.archived && mailOwed(m), nowArc = !!m.archived;
  if (wasUn !== nowUn) adj("unread", nowUn ? 1 : -1);
  if (wasOw !== nowOw) adj("owed", nowOw ? 1 : -1);
  if (wasArc !== nowArc) adj("archived", nowArc ? 1 : -1);
  return () => {
    m[f] = was; if (f === "read") ts(t).unread = unread;
    if (wasUn !== nowUn) adj("unread", wasUn ? 1 : -1);
    if (wasOw !== nowOw) adj("owed", wasOw ? 1 : -1);
    if (wasArc !== nowArc) adj("archived", wasArc ? 1 : -1);
  };
}
const MB_DONE = { read: n => (n > 1 ? TX("mail.done_n.read", { n }) : TX("mail.done.read")), unread: n => (n > 1 ? TX("mail.done_n.unread", { n }) : TX("mail.done.unread")), archive: n => (n > 1 ? TX("mail.done_n.archive", { n }) : TX("mail.done.archive")), unarchive: n => (n > 1 ? TX("mail.done_n.unarchive", { n }) : TX("mail.done.unarchive")), trash: n => (n > 1 ? TX("mail.done_n.trash", { n }) : TX("mail.done.trash")) };
const MB_BACK = { archive: "unarchive", unarchive: "archive", read: "unread", unread: "read" };
// Runs one action on `keys` (mail targets). Resolves the keys that went through.
async function mbRun(keys, action, quiet = false, btn = null, held = null) {
  keys = keys.filter(t => MAILS.has(t) || (held && held.of.has(t)));
  if (!keys.length) return [];
  // An older hub (no `can` on the card) has no action route: there only 삭제 works, through the old DELETE.
  const legacy = action === "trash" && keys.some(mailOldHub);
  const todo = legacy ? keys : keys.filter(t => !mailOldHub(t));
  if (!todo.length) return [];
  const wait = new Set(todo.filter(t => mbWillLeave(t, action)));   // these rows change only after the hub said yes; the others change at once and go back on a refusal
  const undo = new Map(todo.filter(t => !wait.has(t)).map(t => [t, mbApply(t, action)]));
  if (held) for (const [t, h] of held.of) undo.set(t, h.back);
  const marks = new Map(action === "trash" ? todo.map(t => [t, mbMarkOf(t, held)]).filter(([, k]) => k !== undefined) : []), keep = !!(held && held.keep);
  const unwait = wait.size ? mbWait(btn) : () => {};
  if (!wait.size) mbRefresh();
  let res;
  try {
    if (legacy) { res = []; for (const t of todo) { await api(`/api/mail/${mbKey(t)}`, "DELETE"); res.push({ key: t, ok: true, synced: false }); } }
    else if (todo.length === 1) { const r = await api(`/api/mail/${mbKey(todo[0])}/action`, "POST", { action, ...(marks.has(todo[0]) && { mark: marks.get(todo[0]) }) }, 0, keep); res = [{ ...r, key: todo[0] }]; }
    else {
      const r = await api("/api/mail/actions", "POST", { keys: todo.map(mbKey), action, ...(marks.size && { marks: Object.fromEntries([...marks].map(([t, k]) => [mbKey(t), k])) }) }, 0, keep);
      const by = new Map((r && r.results || []).map(x => [String(x.key).startsWith("mail:") ? x.key : `mail:${x.key}`, x]));
      res = todo.map(t => ({ ok: !!(r && r.ok !== false), ...by.get(t), key: t }));
    }
  } catch (e) { const d = (e && e.data) || {}; res = todo.map(t => ({ key: t, ok: false, ...(d.gone && { gone: true }), ...(d.newer && { newer: true }), note: d.error || (action === "trash" ? TX("mail.trash.unreached") : e && /^HTTP 404/.test(e.message) ? TX("mail.err.unsupported") : (e && e.message) || TX("mail.err.failed")) })); }
  if (action === "trash") res = res.map(x => (x.ok === false && x.gone && !pqPc(x.key) ? { key: x.key, ok: true } : x));
  unwait();
  const done = res.filter(x => x.ok !== false).map(x => x.key);
  for (const x of res) if (x.ok === false && undo.has(x.key)) undo.get(x.key)();
  for (const t of done) if (wait.has(t)) mbApply(t, action);
  const leaving = mbRowsOut(done.filter(t => wait.has(t)));
  if (leaving) leaving.then(mbRefresh); else mbRefresh();
  const refused = res.filter(x => x.ok === false), unsynced = res.filter(x => x.ok !== false && x.note);
  const back = MB_BACK[action] && done.length ? { label: TX("common.undo"), onclick: () => mbRun(done, MB_BACK[action]) } : undefined;
  const failed = [...refused, ...((held && held.failed) || [])];
  if (action === "trash" && failed.length && (!quiet || held)) mbTrashSay(failed, !!held);
  else if (!quiet && refused.length) toast((refused.find(x => x.note) || {}).note || TX("mail.err.failed"), true);
  else if (!quiet && unsynced.length) toast(res.length < 2 ? unsynced[0].note : unsynced.length === res.length ? TX("mail.unsynced_all_n", { n: res.length }) : TX("mail.unsynced_n", { total: res.length, n: unsynced.length }), false, back);
  else if (!quiet && done.length && MB_DONE[action]) toast(MB_DONE[action](done.length), false, back);
  if (legacy) for (const t of done) pqUnbind(t);
  const listed = todo.some(pqPc) ? pqLoad() : convLoad();
  if (held) Promise.allSettled([listed, loadNotices()]).then(() => { for (const t of done) if (held.of.has(t) && MBOX.gone.get(t) === held.of.get(t).m.mark) MBOX.gone.delete(t); });
  Promise.allSettled([listed, loadIntegrations()]);
  return done;
}
function mbTrashSay(refused, held) {
  refused = refused.map(x => (held && pqPc(x.key) ? { ...x, note: TX("mail.err.failed") } : x));
  if (mbPend) { mbPend.failed.push(...refused); return; }
  const own = refused.filter(x => !pqPc(x.key)), bad = own.filter(x => !x.newer);
  if (bad.length) toast(TX("mail.trash.failed", { note: bad[0].note || TX("mail.trash.unreached") }), true, { label: TX("mail.retry"), onclick: () => mbRun(bad.map(x => x.key), "trash") });
  else if (own.length) toast(own[0].note);
  else toast(refused[0].note || TX("mail.err.failed"), true);
}
// 삭제 with the app's 삭제하면 원본도 삭제 on: the confirm is his yes for the original (owner 11-05), and the mail leaves only when its source did it (hub/mail-delete.ts).
// A mail that failed stays in the list and the toast offers it again. A peer's mail is deleted on its own computer and goes on as before, in dotz only.
const mailOriginal = t => { const m = MAILS.get(t); return !!m && m.trashOriginal === true && !pqPc(t); };
async function mbTrashOriginal(keys, orig, btn = null) {
  const n = keys.length, rest = keys.filter(t => !orig.includes(t));
  const what = n > 1 ? (orig.length === n ? TX("mail.trash.ask_n", { n }) : TX("mail.trash.ask_some", { n, m: orig.length })) : TX("mail.trash.ask_one");
  if (!await ask(TX("mail.trash.title"), what, n > 1 ? TX("mail.trash.go_n", { n }) : TX("common.delete"), true)) return [];
  mbDeleting();
  const unwait = mbWait(btn);
  let res;
  try { res = (await api("/api/mail/delete-original", "POST", { keys: orig.map(mbKey) })).results.map(x => ({ ...x, key: `mail:${x.key}` })); }
  catch (e) { const note = (e && e.data && e.data.error) || (e && e.message) || TX("mail.trash.orig_failed"); res = orig.map(key => ({ key, ok: false, note })); }
  unwait();
  const done = res.filter(x => x.ok).map(x => x.key), bad = res.filter(x => !x.ok);
  for (const t of done) mbApply(t, "trash");
  const leaving = mbRowsOut(done);
  if (leaving) leaving.then(mbRefresh); else mbRefresh();
  mbPaintBar();
  mbLeave(done);
  const local = rest.length ? await mbRun(rest, "trash", true) : [];
  const gone = done.length + local.length;
  if (bad.length) toast(orig.length > 1 ? TX("mail.trash.some_failed", { total: orig.length, n: bad.length, note: bad[0].note }) : bad[0].note, true, { label: TX("mail.retry"), onclick: () => mbTrash(bad.map(x => x.key)) });
  else toast(gone > 1 ? TX("mail.done_n.trash", { n: gone }) : TX("mail.done.trash"));
  Promise.allSettled([convLoad(), loadIntegrations(), loadNotices()]);
  return [...done, ...local];
}
// 삭제 into the mailbox's trash can be undone: the mail leaves at once and 되돌리기 brings it back; the trash is sent when the toast's
// time is up or the page goes away (Gmail's way, owner 11-03). A mailbox that will not follow, or an older hub, only drops the row from
// dotz and cannot bring it back, so that asks first in the small confirm box.
const MB_UNDO_MS = 6000;
// The answer to a 삭제 confirm can take a moment (the mailbox is asked): say at once that it is going on; the toast of the result replaces this one.
const MB_HUB_MS = 60000;
const mbDeleting = () => { const n = toast(TX("mail.trash.deleting"), false, undefined, MB_HUB_MS); return () => toastGone(n); };
async function mbTrash(keys, btn = null) {
  keys = keys.filter(t => MAILS.has(t));
  if (!keys.length) return [];
  const orig = keys.filter(mailOriginal);
  if (orig.length) return mbTrashOriginal(keys, orig, btn);
  if (!keys.every(t => mailCan(t, "trash"))) {
    if (!await ask(TX("mail.trash.title"), keys.length > 1 ? TX("mail.trash.list_n", { n: keys.length }) : TX("mail.trash.list_one"), TX("common.delete"), true)) return [];
    const off = mbDeleting(), done = await mbRun(keys, "trash", false, btn);
    off();
    mbLeave(keys);
    return done;
  }
  const done = mbTrashLater(keys);
  const leaving = mbRowsOut(keys);
  if (leaving) leaving.then(mbRefresh); else mbRefresh();
  mbPaintBar();
  mbLeave(keys);
  return done;
}
let mbPend = null;
function mbTrashLater(keys) {
  const p = mbPend || (mbPend = mbPendNew());
  for (const t of keys) {
    const m = MAILS.get(t), put = mbApply(t, "trash");
    MBOX.gone.set(t, m.mark);
    p.held.set(t, { m, back: () => { MBOX.gone.delete(t); if (!MAILS.has(t)) put(); } });
  }
  clearTimeout(p.timer);
  p.timer = setTimeout(p.send, MB_UNDO_MS);
  toast(MB_DONE.trash(p.held.size), false, { label: TX("common.undo"), onclick: () => p.end(true) }, MB_UNDO_MS);
  return p.done;
}
function mbPendNew() {
  const p = { held: new Map(), failed: [], timer: 0 };
  const undone = new Promise(res => { p.end = v => { clearTimeout(p.timer); removeEventListener("pagehide", p.leave); if (mbPend === p) mbPend = null; res(v); }; });
  p.send = () => p.end(false);
  p.leave = () => p.end(mbRun([...p.held.keys()], "trash", true, null, { of: p.held, keep: true }));
  addEventListener("pagehide", p.leave);
  p.done = undone.then(async back => {
    if (back === true) { for (const h of p.held.values()) h.back(); mbRefresh(); mbPaintBar(); if (p.failed.length) mbTrashSay(p.failed, false); return []; }
    if (back) return back;
    const off = mbDeleting(), done = await mbRun([...p.held.keys()], "trash", true, null, { of: p.held, failed: p.failed });
    off();
    return done;
  });
  return p;
}
// 답장 안 함 on a selection or on the whole 답장 필요 list: mailSetFyi for many mails, one POST /api/mail/fyi {keys, on} per computer (a peer's mails go to
// the computer that holds them). It stays in dotz: nothing is sent, the read state and the mailbox do not change. Only mails that owe a reply are marked, so
// 되돌리기 (on = false) brings each back to 답장 필요. More than MB_FYI_ASK mails ask first. The rows change at once and go back when the hub refuses them.
const MB_FYI_ASK = 5;
const mbOwed = keys => keys.filter(t => MAILS.has(t) && mailOwed(MAILS.get(t)));
async function mbFyi(keys, on = true, btn = null) {
  keys = on ? mbOwed(keys) : keys.filter(t => MAILS.has(t));
  if (!keys.length) return [];
  if (on && keys.length > MB_FYI_ASK && !await ask(TX("mail.fyi.title"), TX("mail.fyi.ask_n", { n: keys.length }), TX("mail.fyi.go_n", { n: keys.length }))) return [];
  const was = new Map(keys.map(t => { const m = MAILS.get(t); return [t, { reply: m.reply, unreplied: m.unreplied }]; })), byPc = new Map(), mark = { reply: on ? "fyi" : "needs", unreplied: !on }, keep = mailFilterOf()[2];
  // A row that leaves this list stays until the hub said yes; the others change at once.
  const wait = new Set(keys.filter(t => !keep({ ...MAILS.get(t), ...mark }, t))), put = t => {
    const m = MAILS.get(t), wasOwed = m && !m.archived && mailOwed(m);
    mailMark(t, mark); MBOX.sel.delete(t);
    const nowOwed = m && !m.archived && mailOwed(m);
    if (!pqPc(t) && wasOwed !== nowOwed && typeof cvpAdjustMailFilter === "function") cvpAdjustMailFilter("owed", nowOwed ? 1 : -1);
  };
  for (const t of keys) {
    if (!wait.has(t)) put(t);
    const pc = pqPc(t), k = pc ? pc.url : "";
    if (!byPc.has(k)) byPc.set(k, { pc, keys: [] });
    byPc.get(k).keys.push(t);
  }
  const unwait = wait.size ? mbWait(btn) : () => {};
  if (!wait.size) mbRefresh();
  const bad = new Set(), notes = await Promise.all([...byPc.values()].map(async g => {
    const body = { keys: g.keys.map(mbKey), on };
    try {
      const r = await (g.pc ? api(pqProxy(g.pc, "/api/peer/act"), "POST", { action: "fyi", args: body }) : api("/api/mail/fyi", "POST", body));
      for (const x of r.results) if (!x.ok) bad.add(String(x.key).startsWith("mail:") ? x.key : `mail:${x.key}`);
    } catch (e) { g.keys.forEach(t => bad.add(t)); return e.message; }
  }));
  unwait();
  for (const t of bad) if (!wait.has(t) && MAILS.has(t)) {
    const m = MAILS.get(t), curOwed = m && !m.archived && mailOwed(m);
    mailMark(t, was.get(t));
    const backOwed = m && !m.archived && mailOwed(m);
    if (!pqPc(t) && curOwed !== backOwed && typeof cvpAdjustMailFilter === "function") cvpAdjustMailFilter("owed", backOwed ? 1 : -1);
  }
  const done = keys.filter(t => !bad.has(t));
  for (const t of done) if (wait.has(t) && MAILS.has(t)) put(t);
  const leaving = mbRowsOut(done.filter(t => wait.has(t)));
  if (leaving) leaving.then(mbRefresh); else if (bad.size || wait.size) mbRefresh();
  if (bad.size) toast(done.length ? TX("mail.fyi.some_failed", { total: keys.length, n: bad.size }) : notes.find(Boolean) || TX("mail.fyi.failed"), true);
  else toast(done.length > 1 ? (on ? TX("mail.fyi.done_n", { n: done.length }) : TX("mail.fyi.undone_n", { n: done.length })) : on ? TX("mail.fyi.done") : TX("mail.fyi.undone"), false, on ? { label: TX("common.undo"), onclick: () => mbFyi(done, false) } : undefined);
  await Promise.allSettled([byPc.has("") ? convLoad() : null, byPc.size > (byPc.has("") ? 1 : 0) ? pqLoad() : null, loadIntegrations(), byPc.has("") ? loadNotices() : null]);
  return done;
}
// An action on the open mail takes the owner back to the list (like the mailbox does) when the mail left it.
const mbLeave = keys => { if (monCtx && keys.includes(monCtx) && current === "chat" && !MAILS.has(monCtx)) go("monitoring", MON.sel); };

/* ---------- the row: checkbox, star, the bold of an unread mail ---------- */
// `o.short`: the visible word when the full label (kept as aria-label and title) is longer than the button needs.
const mbBtn = (label, ic, onclick, o = {}) => el("button", { class: `mbox-b${o.cls ? ` ${o.cls}` : ""}${o.why ? " off" : ""}`, type: "button", "data-k": o.k, title: o.why || label, "aria-label": label, "aria-disabled": o.why ? "true" : null, onclick: o.why ? () => toast(o.why) : onclick }, icon(ic), el("span", { class: "mbox-bt", "data-alt": o.alt, text: o.short || label }));
const MB_SLOT = { read: [TX("mail.act.read"), "mailopen", TX("mail.read")], unread: [TX("mail.act.unread"), "mail", TX("common.unread")], archive: [TX("mail.archive"), "archive", TX("mail.archive")], unarchive: [TX("mail.act.unarchive"), "inbox", TX("mail.act.unarchive")],
  fyi: [TX("mail.fyi.title"), "replyoff", TX("mail.fyi.short")], move: [TX("mail.move"), "folder", TX("mail.move.short")], trash: [TX("common.delete"), "trash", TX("common.delete")] };
function mbSetRow(t, on) {
  if (on) MBOX.sel.add(t); else MBOX.sel.delete(t);
  for (const r of document.querySelectorAll("#mon-tl > .mr[data-t]")) {
    if (r.dataset.t !== t) continue;
    r.classList.toggle("mr-sel", on);
    const c = r.querySelector(".mr-chk");
    if (c) c.checked = on;
  }
}
function mbToggle(t, on, shift = false) {
  const order = [...document.querySelectorAll("#mon-tl > .mr[data-t]")].map(r => r.dataset.t);
  if (shift && MBOX.anchor && order.includes(MBOX.anchor) && order.includes(t)) {
    const a = order.indexOf(MBOX.anchor), b = order.indexOf(t);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    for (let i = lo; i <= hi; i++) mbSetRow(order[i], on);
  } else {
    mbSetRow(t, on);
  }
  MBOX.anchor = t;
  mbPaintBar();
}
function mbNearLead(ev, row) {
  if (!ev || typeof ev.clientX !== "number" || (!ev.clientX && !ev.clientY)) return false;
  const lead = row && row.querySelector(".mr-lead");
  if (!lead) return false;
  const rr = row.getBoundingClientRect(), lr = lead.getBoundingClientRect();
  return ev.clientX >= rr.left && ev.clientX <= lr.right + 6 && ev.clientY >= rr.top && ev.clientY <= Math.max(lr.bottom + 8, rr.top + 44);
}
function mbRowOpen(t, ev, open) {
  if (MBOX.sel.size > 0 || mbNearLead(ev, ev && ev.currentTarget)) {
    mbToggle(t, !MBOX.sel.has(t), !!(ev && ev.shiftKey));
    return;
  }
  open();
}
function mbLead(t, title) {
  const chk = el("input", { class: "mr-chk", type: "checkbox", "data-k": "mail-select", "aria-label": TX("mail.select_named", { name: title }), checked: MBOX.sel.has(t),
    onclick: ev => { ev.stopPropagation(); if (ev.shiftKey) MBOX.shift = true; },
    onkeydown: ev => ev.stopPropagation(),
    onchange: ev => { const shift = MBOX.shift; MBOX.shift = false; mbToggle(t, ev.target.checked, shift); } });
  return el("label", { class: "mr-lead", onclick: ev => { ev.stopPropagation(); if (ev.shiftKey) MBOX.shift = true; }, onkeydown: ev => ev.stopPropagation() }, chk);
}

/* ---------- the bar above the list: select all, and the actions of the selection. One line of one height in every state, so ticking a mail moves nothing. ---------- */
const mbBar = () => el("div", { class: "mbox-bar", id: "mbox-bar" });
function mbSelClear() {
  MBOX.sel.clear();
  MBOX.anchor = "";
  MBOX.shift = false;
  document.querySelectorAll("#mon-tl .mr.mr-sel").forEach(r => { r.classList.remove("mr-sel"); const c = r.querySelector(".mr-chk"); if (c) c.checked = false; });
  mbPaintBar();
}
const mbSelDone = p => p.then(done => { if (done && done.length) mbSelClear(); else mbPaintBar(); });
function mbPaintBar() {
  const bar = document.getElementById("mbox-bar");
  if (!bar) return;
  const keys = [...MBOX.sel].filter(t => MAILS.has(t)), all = MBOX.vis.length > 0 && MBOX.vis.every(t => MBOX.sel.has(t));
  const chk = el("input", { class: "mbox-all", type: "checkbox", "aria-label": TX("mail.select_all"), "data-k": "mail-select-all", checked: all, disabled: !MBOX.vis.length, onchange: ev => {
    if (ev.target.checked) MBOX.vis.forEach(t => MBOX.sel.add(t)); else MBOX.sel.clear();
    MBOX.anchor = "";
    document.querySelectorAll("#mon-tl .mr .mr-chk").forEach(c => { c.checked = ev.target.checked; c.closest(".mr").classList.toggle("mr-sel", ev.target.checked); });
    mbPaintBar();
  } });
  chk.indeterminate = !all && keys.length > 0;
  const pick = el("label", { class: "mbox-pick" }, chk);
  if (!keys.length) {
    clear(bar).append(pick, el("span", { class: "mbox-n", text: MBOX.vis.length ? TX("mail.count_n", { n: MBOX.vis.length }) : "" }));
    bar.classList.remove("on");
    if (mailFilterOf()[0] === "owed" && MBOX.vis.length) bar.append(mbBtn(TX("mail.fyi.all"), "replyoff", ev => mbFyi(MBOX.vis, true, ev.currentTarget), { k: "mail-fyi-all" }));
    mbBarHeld(bar);
    return;
  }
  const arch = mailFilterOf()[0] === "archived", sent = keys.every(t => MAILS.get(t).dir === "out"), sentWhy = sent ? TX("mail.why.sent_read") : "", pc = keys.map(t => pqPc(t)).find(Boolean);
  const why = { read: sentWhy || (keys.some(t => mailUnread(t)) ? "" : TX("mail.why.read")), unread: sentWhy, archive: sent ? TX("mail.why.sent_archive") : "", fyi: mbOwed(keys).length ? "" : TX("mail.why.fyi"),
    move: new Set(keys.map(t => MX.of.get(t))).size > 1 ? TX("mail.move.one_account") : !mxCanMove(keys[0]) ? TX("mail.move.one_box") : pc ? mxWhy(pc) : "" };
  const run = a => b => a === "trash" ? mbTrash(keys, b) : a === "fyi" ? mbFyi(keys, true, b) : mbRun(keys, a, false, b);
  const btns = ["read", "unread", arch ? "unarchive" : "archive", "fyi", "move", "trash"].map(a => {
    const [label, ic, short] = MB_SLOT[a];
    return mbBtn(label, ic, a === "move" ? ev => mxMoveOpen(ev.currentTarget, keys) : ev => mbSelDone(run(a)(ev.currentTarget)), { k: `mail-${a}`, short, alt: MB_SLOT[{ archive: "unarchive", unarchive: "archive" }[a]]?.[2], why: why[a], cls: a === "trash" ? "danger" : "" });
  });
  bar.classList.add("on");
  clear(bar).append(pick, el("span", { class: "mbox-n", "aria-live": "polite", text: TX("mail.selected_n", { n: keys.length }) }),
    el("button", { class: "mbox-b mbox-x", type: "button", "aria-label": TX("mail.deselect"), title: TX("mail.deselect"), onclick: mbSelClear }, icon("close")), ...btns);
  mbBarHeld(bar);
}
// The visible mails of the list (select all) and the bar itself, at the head of the rows.
const MB_PAGE = 100;   // mail rows drawn at first and added per step
let mbObs = null;
// How many mail rows the list draws: MB_PAGE, grown by each step, and back to MB_PAGE when the list (app, folder) changes. A live update keeps it.
function mbDrawn(scope) {
  if (MBOX.fk !== scope) { MBOX.fk = scope; MBOX.drawn = MB_PAGE; MBOX.rows.clear(); }
  return MBOX.drawn;
}
// A mail row's node is kept while everything the row shows is the same (its signature): the mail card, its conversation, the unread count, the tick,
// an open decision, the opened original, the summary line and the time text. Only rows drawn by the last repaint are kept (mbRowsPrune).
function mbRow(t, label) {
  const hu = typeof hideUnreadOn === "function" && hideUnreadOn();
  const m = MAILS.get(t), last = CONV.get(t), when = (m ? mailRowWhen : rcWhen)(last ? last.ts : m && m.at);
  const sig = JSON.stringify([hu, label, m, last, ts(t).unread, MBOX.sel.has(t), ntHasDecision(t), MR_OG.has(t), m ? mailBrief(m, t) : "", when, mxSig(t)]), hit = MBOX.rows.get(t);
  MBOX.pass.add(t);
  if (hit && hit.sig === sig) return hit.node;
  const node = monConvNode(t, label);
  if (node) MBOX.rows.set(t, { sig, node: mbHeldRow(t, node) }); else MBOX.rows.delete(t);
  return node;
}
function mbRowsPrune() {
  for (const t of [...MBOX.rows.keys()]) if (!MBOX.pass.has(t)) MBOX.rows.delete(t);
  MBOX.pass.clear();
}
// A step draws MB_PAGE more of the loaded mails; when the hub has older ones, the next page is asked for too, and the list draws again when it lands.
function mbMore() {
  MBOX.drawn += MB_PAGE;
  if (CVP.more) convMore().then(() => { monDirty(); });
  monDirty();
}
// After the drawn rows: a sentinel that adds a page when it reaches the viewport, and the plain button for a browser without IntersectionObserver.
function mbMoreNodes(left) {
  const btn = moreRow(left ? TX("mail.more_left", { n: left }) : TX("mail.more_mail"), mbMore);
  btn.dataset.mbMore = "1";
  return [el("div", { class: "mon-sentinel", "data-mb": "1", "aria-hidden": "true" }), btn];
}
function mbObserve() {
  const box = $("#mon-timeline"), s = box && box.querySelector(".mon-sentinel[data-mb]");
  if (mbObs) mbObs.disconnect();
  if (!s || typeof IntersectionObserver !== "function") return;
  if (!mbObs) mbObs = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) mbMore(); }, { root: box, rootMargin: "240px 0px" });
  mbObs.observe(s);
}
// No bar over a list with no mail rows (확인 대기, an empty folder): there is nothing to select.
function mbList(vis) {
  MBOX.vis = vis;
  for (const t of [...MBOX.sel]) if (!vis.includes(t)) MBOX.sel.delete(t);
  if (!vis.length) return null;
  const bar = mbBar();
  queueMicrotask(mbPaintBar);
  return bar;
}

/* ---------- the open mail: one slim bar of icons at its top, like Gmail ---------- */
// 보관, 삭제, 읽음 / 안 읽음, 답장, 전체답장, 전달, 초안 작성, 답장 안 함 / 답장 필요로 표시, 원문 보기 / 접기: every action of the open mail once, no ⋯ (owner 11-05). The way
// back is the bar's (#back); the row's ⋯ keeps 삭제 from dotz only. Icons only: the name is the aria-label and the title. The bar sticks while
// the mail scrolls. A mailbox that will not follow an action says so in the action's toast, not in a standing line.
const mbIco = (label, ic, onclick, k) => el("button", { class: "ib mtop-b", type: "button", "data-k": k, title: label, "aria-label": label, onclick }, icon(ic));
// The mark a tap sets now names the button, and mailSetFyi turns it to the other one.
function mailFyiPaint(b) {
  const a = mailOwed(MAILS.get(b.dataset.t) || {}) ? "no" : "need";
  b.dataset.a = a; b.dataset.k = `mail-open-${a}`; b.title = MAIL_ACT[a]; b.setAttribute("aria-label", MAIL_ACT[a]);
  clear(b).append(icon(a === "no" ? "replyoff" : "flag"));
  return b;
}
function mailFyiBtn(t) {
  const b = mbIco("", "flag", ev => busy(ev.currentTarget, () => mailActRun(t, b.dataset.a, null)));
  b.classList.add("mtop-fyi"); b.dataset.t = t;
  return mailFyiPaint(b);
}
// 원문 보기 / 접기 of the mail's own .rc-raw: the name follows the fold.
function mailRawBtn(d) {
  const b = mbIco("", "file", () => { d.open = !d.open; }, "mail-open-raw"), paint = () => { const label = d.open ? TX("decision.org.hide") : TX("decision.org.show"); b.title = label; b.setAttribute("aria-label", label); b.setAttribute("aria-expanded", String(d.open)); };
  d.addEventListener("toggle", paint);
  paint();
  return b;
}
function mailOpenBar(t, card) {
  const m = MAILS.get(t) || {}, unread = mailUnread(t, m), arch = !!m.archived, out = m.dir === "out";
  // 삭제 is the last button of the bar, away from the ones used most.
  const acts = [arch ? "unarchive" : "archive", out ? null : unread ? "read" : "unread"].filter(Boolean);
  const act = a => mbIco(MB_SLOT[a][0], MB_SLOT[a][1], ev => busy(ev.currentTarget, async () => {
    const done = a === "trash" ? await mbTrash([t]) : await mbRun([t], a);
    if (done.length && a !== "trash" && a !== "read") { MBOX.sel.delete(t); if (monCtx === t && current === "chat") go("monitoring", MON.sel); }
  }), `mail-open-${a}`);
  const raw = card && card.querySelector(":scope > .rc-raw");
  if (card) mailOpenSummary(t, card);
  return el("div", { class: "mtop", role: "toolbar", "aria-label": TX("mail.open.toolbar") },
    ...acts.map(act),
    ...MB_MODES.map(([k, label, ic]) => el("button", { class: "ib mtop-b mbox-mode", type: "button", "data-mode": k, title: label, "aria-label": label, onclick: () => { mbOpenReply(t, k); const s = tl.querySelector(":scope > .mbox-reply"); if (s) s.scrollIntoView({ block: "nearest" }); } }, icon(ic))),
    out ? null : mailDraftButton(t, "ib mtop-b mr-draft"),
    out ? null : mailFyiBtn(t),
    raw ? mailRawBtn(raw) : null,
    act("trash"));
}

/* ---------- 메일 쓰기: the floating button and its sheet ---------- */
const mbFab = () => el("button", { class: "mbox-fab", type: "button", "data-k": "mail-compose", "aria-label": TX("mail.compose"), title: TX("mail.compose"), onclick: () => mbCompose() }, icon("pencil"), el("span", { class: "mbox-fab-t", text: TX("mail.compose") }));
const mbSize = f => mailSize(f.size) || "";
// The attachments as chips: name and size, a × to take one off. `files` is the draft's own list, so the chips survive a failed save and a reopen.
function mbChips(files, onRemove, busyNames = []) {
  return el("div", { class: "mbox-files", "aria-label": TX("mail.attachments") }, ...files.map((f, i) => el("span", { class: "mbox-chip", "data-name": f.name, title: f.name },
    icon("clip"), el("span", { class: "mbox-cn", text: f.name }), mbSize(f) ? el("span", { class: "mbox-cs", text: mbSize(f) }) : null,
    el("button", { class: "mbox-cx", type: "button", "aria-label": TX("decision.remove_named", { name: f.name }), onclick: () => onRemove(i) }, icon("close")))),
    ...busyNames.map(n => el("span", { class: "mbox-chip wait", title: n }, icon("clip"), el("span", { class: "mbox-cn", text: n }), el("span", { class: "mbox-cs", text: TX("decision.file.uploading") }))));
}
const mbPeerOf = t => (t && pqPc(t)) || (typeof MX !== "undefined" && (MX.pc || (MX.it && MX.it.pc))) || null;
// A form state {to, cc, subject, body, files, up:[names being uploaded]} painted into `host`; the fields write straight into the state, so a repaint keeps them.
function mbForm(st, host, o) {
  const field = (k, label, ph, extra = {}) => el("label", { class: `mbox-f mbox-f-${k}` }, el("span", { class: "mbox-fk", text: label }),
    el("input", { class: "mbox-in", type: "text", value: st[k], placeholder: ph, "data-k": `mail-${k}`, "aria-label": label, autocomplete: "off", spellcheck: "false", oninput: ev => { st[k] = ev.target.value; }, ...extra }));
  const picker = el("input", { type: "file", multiple: true, hidden: true, "aria-label": TX("decision.file.pick") });
  const photos = el("input", { type: "file", accept: "image/*", multiple: true, hidden: true, "data-k": "mail-photo", "aria-label": TX("chat.att.photo") });
  const files = el("div", { class: "mbox-fw" });
  const paintFiles = () => clear(files).append(mbChips(st.files, i => { st.files.splice(i, 1); paintFiles(); }, st.up));
  const add = async list => {
    const pc = st.pc || mbPeerOf(st.target);
    for (const f of list) {
      st.up.push(f.name); paintFiles();
      try {
        const named = await upNamed(f);
        const u = pc && typeof pqUpload === "function" ? (await pqUpload(pc, [{ raw: named, name: named.name, type: named.type }]))[0] : await uploadFile(named);
        st.files.push({ name: u.name, ...(u.original ? { original: u.original } : {}), path: u.path, size: u.size, type: u.type });
      }
      catch (e) { toast(e.message || TX("mail.upload_failed"), true); }
      st.up.splice(st.up.indexOf(f.name), 1); paintFiles();
    }
  };
  for (const input of [picker, photos]) input.onchange = () => { const list = [...input.files]; input.value = ""; add(list); };
  const body = el("textarea", { class: "mbox-ta fi", rows: o.rows || "7", placeholder: o.placeholder || TX("mail.body"), "data-k": "mail-body", "aria-label": TX("mail.body"), oninput: ev => { st.body = ev.target.value; errs.body.hidden = true; } });
  body.value = st.body;
  const ccRow = field("cc", TX("decision.cc"), TX("mail.many_ph"));
  ccRow.hidden = !st.cc && !st.showCc;
  const ccBtn = el("button", { class: "mbox-cc", type: "button", "aria-label": TX("mail.cc_add"), onclick: () => { st.showCc = true; ccRow.hidden = false; ccBtn.hidden = true; ccRow.querySelector("input").focus(); } }, TX("decision.cc"));
  ccBtn.hidden = !ccRow.hidden;
  const to = field("to", TX("mail.to"), TX("mail.many_ph"));
  to.append(ccBtn);
  const note = k => el("div", { class: "mbox-err", role: "alert", "data-k": `mail-err-${k}`, hidden: true });
  const errs = { to: note("to"), cc: note("cc"), body: note("body") };
  const say = (k, text) => { for (const e of Object.values(errs)) e.hidden = true; errs[k].textContent = text; errs[k].hidden = false; };
  const toIn = to.querySelector("input"), ccIn = ccRow.querySelector("input");
  toIn.addEventListener("input", () => { errs.to.hidden = true; });
  ccIn.addEventListener("input", () => { errs.cc.hidden = true; });
  st.needTo = () => { say("to", TX("mail.need_to")); toIn.focus(); };
  st.refuse = (k, key) => { say(k, TX(key)); ({ to: toIn, cc: ccIn, body })[k].focus(); };
  paintFiles();
  // append(null) would print the word "null": the quote block is added only when there is an original
  clear(host).append(to, errs.to, ccRow, errs.cc, field("subject", TX("decision.subject"), TX("decision.subject")), body, errs.body, files, picker, photos);
  if (o.quote) host.insertBefore(o.quote, files);
  return { pick: () => picker.click(), pickPhoto: () => photos.click(), body, files: paintFiles };
}
const mbPickers = form => el("span", { class: "mbox-attach" },
  el("button", { class: "ib", type: "button", "data-k": "mail-attach", "aria-label": TX("mail.attach"), title: TX("mail.attach"), onclick: () => form.pick() }, icon("clip")),
  el("button", { class: "ib", type: "button", "data-k": "mail-attach-photo", "aria-label": TX("chat.att.photo"), title: TX("chat.att.photo"), onclick: () => form.pickPhoto() }, icon("image")));
const MB_BODY_MAX = 20000, MB_RCPT_MAX = 500;
const mbTooLong = st => (st.body.trim().length > MB_BODY_MAX ? ["body", "mail.err.body_long"] : st.to.trim().length > MB_RCPT_MAX ? ["to", "mail.err.to_long"] : st.cc.trim().length > MB_RCPT_MAX ? ["cc", "mail.err.cc_long"] : null);
const mbPayload = (st, extra = {}) => ({ to: st.to.trim(), cc: st.cc.trim(), subject: st.subject.trim(), body: st.body, attachments: st.files.map(f => ({ name: f.name, path: f.path, size: f.size })), ...extra });
const mbEmpty = st => !st.to.trim() && !st.cc.trim() && !st.subject.trim() && !st.body.trim() && !st.files.length;
const mbWriting = () => (!!MBOX.cs && !mbEmpty(MBOX.cs.st)) || [...MBOX.boxes.values()].some(b => b.open && b.st && (b.st.body.trim() || b.st.files.length));
async function mbSave(st, extra, btn) {
  if (!st.to.trim()) { st.needTo(); return null; }
  const over = mbTooLong(st);
  if (over) { st.refuse(...over); return null; }
  if (st.up.length) { toast(TX("mail.uploading_wait"), true); return null; }
  let r = null;
  await busy(btn, async () => {
    try { r = await api("/api/mail/compose", "POST", mbPayload(st, extra)); }
    catch (e) { toast(e && /^HTTP 404/.test(e.message) ? TX("mail.err.compose_unsupported") : (e && e.message) || TX("mail.draft_failed"), true); }
  });
  if (r) { toast(TX("mail.draft_made")); const pc = st.pc || mbPeerOf(extra.reply_to ? `mail:${extra.reply_to}` : st.target); if (pc && typeof pqLoad === "function") pqLoad(); else loadNotices(); }
  return r;
}
// The floating sheet: docked at the bottom right of a wide screen (minimize / close), the whole screen on a phone. Closing a sheet with text asks first.
// Folded or open. A folded bar on a phone sits right above the tab bar (--mbox-lift = the room under it), and its button says which way it goes.
function mbFold(node, min) {
  node.classList.toggle("min", min);
  const b = node.querySelector(".mbox-min"), word = min ? TX("mail.sheet.expand") : TX("mail.sheet.min");
  b.setAttribute("aria-label", word); b.title = word; b.replaceChildren(icon(min ? "drop" : "minus"));
  // folded, the bar names the mail (its subject, else who it goes to) instead of "새 메일"
  const st = MBOX.cs && MBOX.cs.node === node ? MBOX.cs.st : null;
  node.querySelector(".mbox-st").textContent = min && st ? st.subject.trim() || st.to.trim() || TX("mail.new_mail") : TX("mail.new_mail");
  const nr = $("#nav").getBoundingClientRect();
  node.style.setProperty("--mbox-lift", min && nr.height > 0 && nr.top > innerHeight / 2 ? `${Math.ceil(innerHeight - nr.top)}px` : "0px");
}
function mbCompose(init = {}) {
  if (MBOX.cs && MBOX.cs.node.isConnected) { mbFold(MBOX.cs.node, false); MBOX.cs.node.querySelector(".mbox-in").focus(); return; }
  const st = { to: "", cc: "", subject: "", body: "", files: [], up: [], showCc: false, pc: mbPeerOf(), ...init };
  const host = el("div", { class: "mbox-sb" });
  const form = mbForm(st, host, { rows: "10" });
  const node = el("div", { class: "mbox-sheet", role: "dialog", "aria-label": TX("mail.new_mail") });
  // The sheet fades down and away before it is removed; it is no longer the open one from the first moment.
  const leave = async () => { MBOX.cs = null; refit.disconnect(); node.inert = true; await motionOut(node, "rise"); node.remove(); };
  const done = () => { leave(); keptSave(); };
  const close = async () => { if (!mbEmpty(st) && !await ask(TX("mail.discard.title"), TX("mail.discard.body"), TX("mail.discard.go"), true)) return; done(); };
  const save = ev => mbSave(st, {}, ev.currentTarget).then(r => { if (r) done(); });
  node.append(
    el("div", { class: "mbox-sh", onclick: ev => { if (node.classList.contains("min") && !ev.target.closest("button")) mbFold(node, false); } }, el("span", { class: "mbox-st", text: TX("mail.new_mail") }),
      el("button", { class: "ib mbox-min", type: "button", "aria-label": TX("mail.sheet.min"), title: TX("mail.sheet.min"), onclick: () => mbFold(node, !node.classList.contains("min")) }, icon("minus")),
      el("button", { class: "ib mbox-close", type: "button", "aria-label": TX("common.close"), title: TX("common.close"), onclick: close }, icon("close"))),
    host,
    el("div", { class: "mbox-sf" }, el("button", { class: "btn pri mbox-save", type: "button", "data-k": "mail-compose-save", onclick: save }, TX("mail.draft_create")),
      mbPickers(form)));
  document.body.append(node);
  // the tab bar comes and goes with the screen and the window: a folded bar follows it
  const refit = new ResizeObserver(() => { if (node.classList.contains("min")) mbFold(node, true); });
  refit.observe($("#nav")); refit.observe(document.documentElement);
  motionIn(node, "rise", 240);
  MBOX.cs = { node, st };
  node.querySelector(".mbox-in").focus();
}
const mbKeepFields = st => ({ to: st.to, cc: st.cc, subject: st.subject, body: st.body, files: st.files, showCc: !!st.showCc, ...(st.pc ? { pc: st.pc } : {}) });
const mbKeepCs = () => (MBOX.cs && !mbEmpty(MBOX.cs.st) ? { ...mbKeepFields(MBOX.cs.st), min: MBOX.cs.node.classList.contains("min") } : null);
const mbKeepBox = b => (b.open && b.st && (b.st.body.trim() || b.st.files.length) ? { mode: b.mode, ...mbKeepFields(b.st) } : null);
{
  const openCs = v => { mbCompose({ ...mbKeepFields(v) }); if (v.min && MBOX.cs) mbFold(MBOX.cs.node, true); };
  const openBox = (t, v) => MBOX.boxes.set(t, { open: true, mode: v.mode, st: { ...mbKeepFields(v), up: [] } });
  const k = keptMap("mail-write", () => {
    const o = {}, cs = mbKeepCs();
    if (cs) o.cs = cs;
    for (const [t, b] of MBOX.boxes) { const v = mbKeepBox(b); if (v) o[`box:${t}`] = v; }
    return o;
  }, (key, v) => {
    if (!v || typeof v !== "object") return false;
    if (key === "cs") { if (MBOX.cs) return false; openCs(v); return true; }
    const t = key.startsWith("box:") ? key.slice(4) : "";
    if (!t || MBOX.boxes.get(t)?.open) return false;
    openBox(t, v); mbReplyPaint(true);
    return true;
  });
  for (const [key, b] of Object.entries(k)) if (key.startsWith("box:")) openBox(key.slice(4), b);
  if (k.cs) setTimeout(() => { openCs(k.cs); keptMark("mail-write"); }, 0);
}

/* ---------- the inline reply at the bottom of the open mail ---------- */
const MB_MODES = [["reply", TX("decision.reply"), "reply"], ["all", TX("mail.reply_all"), "replyall"], ["forward", TX("mail.forward"), "forward"]];
const mbRe = (p, s) => (new RegExp(`^\\s*${p}\\s*:`, "i").test(s) ? s : `${p}: ${s}`);
const mbAddrs = v => mailAddrList(v).map(a => a.addr || a.name);
// To / Cc / subject of a mode, from the mail's card.
function mbDefaults(t, mode) {
  const m = MAILS.get(t) || {}, subj = m.subject || "";
  if (mode === "forward") return { to: "", cc: "", subject: mbRe("Fwd", subj) };
  const to = m.dir === "out" ? mbAddrs(m.to) : mbAddrs(m.from);
  const cc = mode === "all" ? [...mbAddrs(m.dir === "out" ? "" : m.to), ...mbAddrs(m.cc)].filter(a => !to.includes(a)) : [];
  return { to: to.join(", "), cc: [...new Set(cc)].join(", "), subject: mbRe("Re", subj) };
}
// The original, as the quote under the reply: the 원문 of the mail's first message the page holds.
function mbQuoteText(t) {
  const e = ts(t).msgs.find(x => x.kind === "mail");
  return mailOwnBody(mailOrigOf(e ? e.text : ""), e && e.subject).trim();
}
function mbBox(t) {
  let b = MBOX.boxes.get(t);
  if (!b) { b = { open: false, mode: "reply", st: null }; MBOX.boxes.set(t, b); }
  return b;
}
function mbOpenReply(t, mode) {
  const b = mbBox(t), m = MAILS.get(t) || {};
  const keep = b.st ? { body: b.st.body, files: b.st.files } : { body: "", files: [] }, opening = !b.open;
  b.open = true; b.mode = mode;
  b.st = { ...mbDefaults(t, mode), showCc: mode === "all", up: [], target: t, pc: mbPeerOf(t), ...keep };
  if (mode === "forward" && !b.st.body) b.st.body = `\n\n${TX("mail.fwd.head", { from: m.from || "", subject: m.subject || "" })}\n\n${mbQuoteText(t)}`;
  mbReplyPaint(true);
  if (opening && typeof tl !== "undefined" && tl) motionIn(tl.querySelector(":scope > .mbox-reply"));   // the reply box opens; a change of mode inside it moves nothing
}
function mbReplyPaint(force) {
  if (typeof tl === "undefined" || !tl) return;
  const t = target, ok = current === "chat" && isMailT(t) && MAILS.has(t) && !!tl.querySelector(".mhd-wrap");
  let slot = tl.querySelector(":scope > .mbox-reply");
  if (!ok) { if (slot) slot.remove(); return; }
  const b = mbBox(t), sig = JSON.stringify([t, b.open, b.mode]);
  if (slot && slot.dataset.sig === sig && !force && slot.isConnected && slot === tlTail()) return;
  if (slot) slot.remove();
  slot = el("section", { class: `mbox-reply${b.open ? " open" : ""}`, "aria-label": TX("mail.reply.aria"), "data-sig": sig });
  // closed, the slot stays empty (and hidden): 답장 / 전체답장 / 전달 are icons in the mail's top bar
  if (b.open) {
    const host = el("div", { class: "mbox-rb" }), quote = mbQuoteText(t);
    const q = quote ? el("details", { class: "mbox-quote" }, el("summary", { text: TX("mail.reply.quote") }), el("pre", { class: "mbox-qt", text: quote })) : null;
    const form = mbForm(b.st, host, { rows: "6", placeholder: TX("mail.reply.ph"), quote: q });
    slot.append(
      el("div", { class: "mbox-modes" }, ...MB_MODES.map(([k, label, ic]) => el("button", { class: `cchip mbox-mode${k === b.mode ? " on" : ""}`, type: "button", "data-mode": k, "aria-pressed": String(k === b.mode), onclick: () => mbOpenReply(t, k) }, icon(ic), label))),
      host,
      el("div", { class: "mbox-sf" },
        el("button", { class: "btn pri mbox-save", type: "button", "data-k": "mail-reply-save", onclick: ev => mbSave(b.st, { reply_to: mbKey(t), mode: b.mode }, ev.currentTarget).then(r => { if (r) { MBOX.boxes.delete(t); mbReplyPaint(true); keptSave(); } }) }, TX("mail.draft_create")),
        mbPickers(form),
        el("button", { class: "btn text mbox-cancel", type: "button", onclick: () => { b.open = false; mbReplyPaint(true); keptSave(); } }, TX("mail.reply.fold"))));
  }
  tl.append(slot);
}
