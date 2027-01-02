/* ---------- a relayed computer's chat: the normal chat view over a messenger (hub/messenger.ts relay, docs/messengers/jandi.ko.md) ---------- */
// Picking a relay row of the computer list (33-peers.js prPick) makes the target relay:<adapter>:<key>. The conversation is drawn by the same code as any other
// (renderAll, chatPush, msgNode): its lines are read from GET /api/relay/<adapter>/<key>/messages (hub/relay-route.ts) -> [{id, at, me, text}] and kept in
// ts(target).msgs as ordinary events (the owner's lines as "message", the computer's replies as "out" with relay: true, which msgNode draws as plain text),
// polled while the page is visible; the composer sends through POST .../send, its files uploaded to this gateway first (POST /api/upload) and sent with the
// text, which the messenger carries as files of their own. Nothing of it goes to this gateway's own chat API.
// Its decision card, run line, stop and plan come from what that computer says of itself (44-relay-live.js). What a messenger cannot carry (tool cards, the model
// chips, the context ring) is hidden by body.rl (css/11-peers.css).
// Function declarations, not arrows: prPaint (33-peers.js) and setBrand (04-state.js) call these while the bundle is still running, before a const of this file exists.
const RELAY_POLL_MS = 4000, RELAY_PEND_MS = 90_000;
function relayTargetOf(p) { return `relay:${p.via}:${p.key}`; }
function isRelayRow(p) { return !p.self && !!p.via && typeof p.key === "string"; }
function relayPc(t) { return t.replace(/@[0-9a-f]{8}$/, ""); }
function relayProjT(t, p, tag = p.chat) {
  const pt = `${t}@${tag}`;
  RELAY.name[pt] = p.name; RELAY.note[pt] = [targetName(t), RELAY.note[t]].filter(Boolean).join(" · ");
  return pt;
}
const relayApi = t => { const [, adapter, ...key] = t.split(":"); return `/api/relay/${enc(adapter)}/${enc(key.join(":"))}`; };
// The run of a relayed conversation as the status every list and the composer read, and its plan; nothing before that computer's chunk is in.
function relayRun(t) { return typeof rvlRun === "function" ? rvlRun(t) : null; }
function relayUnread() { return typeof rvlUnread === "function" ? rvlUnread(relayCur()) : 0; }
function relayStatus(t) { const r = relayRun(t); return !r ? "" : r.kind === "working" ? "working" : r.kind === "limited" ? "rate-limited" : "idle"; }
function relayPlan(t) { return typeof rvlPlan === "function" ? rvlPlan(t) : []; }
const relayNorm = x => String(x).replace(/\s+/g, " ").trim();
function relayOn() { return isRelayT(target) && current === "chat" && !chatList; }
function relayCur() { return relayOn() ? relayPc(target) : RELAY.cur; }
const rvDraw = () => ({ home: renderHome, notices: nscSchedule, projects: renderProjects, monitoring: renderMonitoring, settings: renderSettings, notifications: renderSettings, display: renderSettings, update: renderSettings, chat: () => { convRepaint(); } });
function rvEnsure(cb) {
  if (typeof rvPaint === "function") return cb ? cb() : Promise.resolve();
  return loadChunk("relay").then(() => (cb ? cb() : undefined)).catch(e => { toast(e.message, true); });
}
// 설정 and its pages while that computer is chosen are that computer's (44-relay-settings.js): a page it has no data for opens 설정, never this computer's page.
function relayRoute(name, tgt) { return relayCur() && SUB.has(name) && !SCREENS[name].relay ? ["settings", undefined] : [name, tgt]; }
function relaySettingsOpen() {
  const t = relayCur();
  if (!t) return false;
  renderSettings();
  rvEnsure(() => { renderSettings(); rvsOpen(t); });
  return true;
}
// The chosen computer outlives a reload of this tab, like the screen in the address does: without it a reloaded 설정 was this computer's.
const RELAY_KEEP = "dotz-relay";
function relayKeep() { try { RELAY.cur ? sessionStorage.setItem(RELAY_KEEP, JSON.stringify([RELAY.cur, targetName(RELAY.cur)])) : sessionStorage.removeItem(RELAY_KEEP); } catch { /* no storage here: a reload starts on this computer */ } }
function relayRestore() {
  let kept = null;
  try { kept = JSON.parse(sessionStorage.getItem(RELAY_KEEP)); } catch { /* nothing kept that can be read */ }
  if (!Array.isArray(kept) || !isRelayT(String(kept[0]))) return;
  relayPick(kept[0], String(kept[1]));
  setTarget(kept[0], true);
}
async function relayShow(t, name, view, project) {
  relayPick(t, name);
  if (!project) {
    if (target !== t) setTarget(t, true);
    go(view);
    return;
  }
  await rvEnsure();
  if (!(RV.by[t] && RV.by[t].loaded)) await rvLoad(t, true);
  const s = RV.by[t].snap;
  relayProjectScreen(t, (s && s.projects.find(p => (project.tag ? p.tag === project.tag : p.key === project.key))) || project);
}
function rvDrawView(name) {
  if (!relayCur()) {
    if (typeof rvPaint === "function") return rvPaint(name);
    const sec = $(`#v-${name}`);
    if (sec && sec.classList.contains("rv-on")) { sec.classList.remove("rv-on"); const old = sec.querySelector(":scope > .rv"); if (old) old.remove(); }
    return false;
  }
  if (typeof rvPaint === "function") return rvPaint(name);
  rvEnsure(() => { if (typeof rvRefresh === "function") rvRefresh(); });
  return true;
}
const relayOwned = (list, text) => list.filter(e => e.kind === "message" && relayNorm(e.text) === relayNorm(text)).length;
function relayBrand() { return relayCur() ? targetName(relayCur()) : botName; }

// The rows' names and notes (the title and the header line name the computer before the list is drawn again), and this view's state on the screen.
function relayNames() { for (const p of PR.list) if (isRelayRow(p)) { RELAY.name[relayTargetOf(p)] = p.name; RELAY.note[relayTargetOf(p)] = p.note || ""; } }
function relayPick(t, name) { RELAY.name[t] = name; if (!isRelayT(target)) RELAY.back = target; RELAY.cur = t; rvEnsure(); }   // chosen from outside its chat (44-relay-views.js relayShow)
function relayPaint() {
  const on = relayOn();
  if (on) { RELAY.cur = relayPc(target); rvEnsure(); } else if (RELAY.cur && relayPc(target) !== RELAY.cur) RELAY.cur = "";   // another conversation took the target: the computer is no longer the chosen one
  document.body.classList.toggle("rl", on);
  const name = relayBrand();
  if ($("#brand-name").textContent !== name) $("#brand-name").textContent = name;
  if (on) { ta.placeholder = DC.cur ? TX("chat.ph.pick_number") : TX("misc.rl.ph", { name: targetName(target) }); ta.disabled = false; $("#send-btn").disabled = false; }
  if (on !== RELAY.on || RELAY.cur !== RELAY.drawn) { if (RELAY.cur !== RELAY.drawn) relayNotices(); RELAY.on = on; RELAY.drawn = RELAY.cur; relayKeep(); prPaint(); }
}
// The bell, 알림, 홈 and 모니터링 list what the chosen computer has (44-relay-notices.js, 44-relay-monitors.js), or this computer's again.
function relayNotices() {
  const pc = RELAY.cur;
  if (!pc) { monUse(null); return ntUse(null); }
  ntUse([], 0, false); monUse([], false);
  rvEnsure(() => { if (relayCur() === pc) { rvmStart(pc); rvnStart(pc); } });
}
function relayEnter(p) {
  const t = relayTargetOf(p);
  RELAY.name[t] = p.name; RELAY.note[t] = p.note || "";
  if (!isRelayT(target)) RELAY.back = target;
  go("chat", t);
  relayLoad(t, true);
}
// Picking this computer again: back to the conversation the owner came from (the main chat when that is not known).
function relayLeave() {
  const back = validTarget(RELAY.back) && !isRelayT(RELAY.back) ? RELAY.back : MAIN;
  RELAY.cur = "";
  if (current === "chat") go("chat", back); else { setTarget(back); go(current); }   // 홈 / 프로젝트 / 모니터링 / 설정 draw this computer's own data again
}

// The lines as events. A line with no known time follows the one before it.
function relayEvents(t, lines) {
  let last = Date.now();
  return lines.map(l => {
    last = l.at > 0 ? l.at : last;
    const ts = new Date(last).toISOString();
    return l.me ? { ts, kind: "message", source: "web", text: l.text, ...(l.pick ? { picks: [l.pick] } : {}) } : { ts, kind: "out", source: "relay", target: t, relay: true, text: l.text };
  });
}
const relaySig = s => JSON.stringify([s.rids, s.rerr, s.serr, (s.rpend || []).length]);
async function relayLoad(t, quiet) {
  const s = ts(t), before = relaySig(s);
  if (t !== relayPc(t) && !RELAY.name[t]) rvEnsure(() => rvLoad(relayPc(t), true));   // a project's chat opened by address: its name comes with the computer's snapshot
  await latest(targetKey(t), async () => {   // one read of the room at a time, like loadTarget (13-data.js)
    try {
      const lines = await api(`${relayApi(t)}/messages`);
      const list = Array.isArray(lines) ? lines : [];
      s.msgs = relayEvents(t, list); s.mk = new Set(s.msgs.map(msgKey)); s.rids = list.map(l => l.id).join(",");
      const now = Date.now();
      s.rpend = (s.rpend || []).filter(p => now - p.at < RELAY_PEND_MS && relayOwned(s.msgs, p.text) <= p.n);
      s.rerr = "";
    } catch (e) { s.rerr = e.message; }
    s.hLoaded = s.aLoaded = true;
  });
  if (t === target && (!quiet || relaySig(s) !== before)) renderAll();
  if (t === target) rvEnsure(() => { rvlHistory(t); rvlRead(t); });
}
// After the lines (renderAll0): what was sent and is not in the room yet, and the last error of a read or a send.
function relayTail(s) {
  for (const p of s.rpend || []) tl.append(el("div", { class: "um rl-pend" }, el("div", { class: "ub", text: p.text }), el("div", { class: "mt", text: TX("misc.rl.sending") })));
  for (const m of [s.rerr, s.serr]) if (m) tl.append(el("div", { class: "a-error", role: "alert", text: m }));
}
// att: the composer's uploaded files; each comes back from the room as its own line, `<label> <name>` (hub/jandi-peers.ts linesOf), and waits as one until then.
async function relaySend(text, att = []) {
  const t = target, s = ts(t), files = att.map(a => ({ ...a.file, label: a.no }));
  ta.value = ""; s.draft = ""; clearDraftPending(t); try { localStorage.removeItem(DRAFT_KEY(t)); } catch { /* no storage here: there is no stored draft to clear */ }
  putAtt([]); atkForget(); renderAtt(); atkStore(t, []); autosize(); updateHints();
  const mine = [text, ...files.map(f => `${f.label} ${f.name}`)].filter(Boolean).map(x => ({ text: x, at: Date.now(), n: relayOwned(s.msgs, x) + (s.rpend || []).filter(p => relayNorm(p.text) === relayNorm(x)).length }));
  s.rpend = (s.rpend || []).concat(mine); s.serr = "";
  putChatStick(true); renderAll(); scrollChat(true);
  try { await api(`${relayApi(t)}/send`, "POST", { text, ...(files.length ? { files } : {}) }); }
  catch (e) {
    s.rpend = s.rpend.filter(p => !mine.includes(p)); s.serr = TX("misc.rl.failed", { why: e.message });
    if (t === target) {
      const merged = ta.value ? (text ? `${text}\n${ta.value}` : ta.value) : text;
      if (merged !== ta.value) { ta.value = merged; s.draft = merged; if (merged) lsSet(DRAFT_KEY(t), merged); autosize(); }
      if (att.length) { const nextAtt = att.concat(ATT); putAtt(nextAtt); renderAtt(); atkStore(t, nextAtt); }
      renderAll();
    } else {
      if (text) { const merged = s.draft ? `${text}\n${s.draft}` : text; s.draft = merged; lsSet(DRAFT_KEY(t), merged); }
      if (att.length) { s.att = att.concat(s.att || []); atkStore(t, s.att); }
    }
    return;
  }
  await relayLoad(t, true);
}
// A poll while the room's read is still out skips: that read is fresh enough, and asking again would queue polls back to back on a slow gateway.
const relayTick = () => {
  if (!relayOn() || document.hidden) return;
  if (typeof rvSoon === "function") rvSoon(relayPc(target));
  if (!latestOut(targetKey(target))) relayLoad(target, true);
};
setInterval(relayTick, RELAY_POLL_MS);
document.addEventListener("visibilitychange", relayTick);

// 설정 > JANDI: which computers this messenger reaches (settings().relays, hub/messenger-jandi.ts). A change is saved at once, like the 알림 switches on that
// screen, and the computer list is read again, so a new computer shows without a restart.
function msRelaySave(p, items, btn) {
  return busy(btn, async () => {
    p.s = await api(`/api/messengers/${enc(p.id)}`, "PUT", { relays: items });
    p.relAdd = {};
    prLoad();
    if (current === p.id) renderMessenger(p.id);
  });
}
// This computer's own switch in the same screen: whether it posts its status into the room (settings().relays.share, PUT { share_status }).
function msShareSave(p, on, btn) {
  return busy(btn, async () => {
    p.s = await api(`/api/messengers/${enc(p.id)}`, "PUT", { share_status: on });
    prLoad();
    if (current === p.id) renderMessenger(p.id);
  });
}
function msRelaySection(p, s) {
  const r = s.relays;
  if (!r) return [];
  const add = p.relAdd = p.relAdd || {}, label = key => r.fields.find(f => f.key === key).label;
  const rows = r.items.map((c, i) => el("div", { class: "li", "data-relay": c.keyword },
    el("span", { class: "tx" }, el("div", { class: "hd", text: c.name }), el("div", { class: "sup", text: `${label("keyword")} ${c.keyword} · ${label("reply_prefix")} ${c.reply_prefix}` })),
    liEnd(el("button", { type: "button", class: "hs-sw", role: "switch", "aria-checked": String(c.notify), "aria-label": `${c.name} ${r.notify}`, title: r.notify,
      onclick: ev => msRelaySave(p, r.items.map((x, j) => (j === i ? { ...x, notify: !x.notify } : x)), ev.currentTarget) }),
    el("button", { type: "button", class: "ib", "aria-label": TX("misc.rl.drop", { name: c.name }), onclick: ev => msRelaySave(p, r.items.filter((_, j) => j !== i), ev.currentTarget) }, icon("close")))));
  const form = el("div", { class: "li dcs-form", "data-relay-add": "1" },
    ...r.fields.map(f => el("div", {}, textField(f.label, input({ value: add[f.key] || "", name: `ms-relay-${f.key}`, oninput: ev => { add[f.key] = ev.target.value; } })), el("div", { class: "sup", text: f.hint }))),
    el("div", { class: "dcs-acts" }, el("button", { type: "button", class: "btn tonal", onclick: ev => msRelaySave(p, [...r.items, { ...add }], ev.currentTarget), text: r.add })));
  const share = r.share && el("div", { class: "li", "data-relay-share": "1" },
    el("span", { class: "tx" }, el("div", { class: "hd", text: r.share.label }), el("div", { class: "sup", text: r.share.hint })),
    liEnd(el("button", { type: "button", class: "hs-sw", role: "switch", "aria-checked": String(r.share.on), "aria-label": r.share.label, title: r.share.label,
      onclick: ev => msShareSave(p, !r.share.on, ev.currentTarget) })));
  return [el("div", { class: "sec", text: r.label }), el("div", { class: "list" }, ...rows, form, el("div", { class: "li" }, el("span", { class: "tx" }, el("div", { class: "sup", text: r.hint }))), ...(share ? [share] : []))];
}
