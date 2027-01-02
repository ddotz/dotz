/* ---------- slash commands: Discord-style menu above the composer (hub/control.ts COMMANDS) ---------- */
// Each arg: n = placeholder, opts() = [value, label?] choices from live state, opt = may be left out, free = any text.
const SL_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"];
// While a relayed computer is the chosen one the choices are its sessions and models (44-relay-commands.js).
const slThere = () => !!relayCur() && typeof rvcSessions === "function";
const slBot = () => (relayCur() ? targetName(relayCur()) : botName);
const slLanes = () => slThere() ? rvcSessions().map(s => [s.name, s.title || ""]) : ((S && S.lanes) || []).filter(laneAlive).map(l => [l.name, TX("chat.sl.lane_sub", { status: statusKo(l.status) })]);
const slProcs = () => [["orchestrator", slBot()], ...slLanes()];
const slModelTargets = () => [["orchestrator", slBot()], ["lanes", TX("chat.sl.session_default")], ["workers", TX("common.subagent")], ...slLanes()];
// Every connected model except dated snapshots; newest versions first.
const slModels = () => slThere() ? rvcModels() : ((M && M.available) || []).filter(m => !/-\d{8}$/.test(m.selector)).sort((a, b) => b.selector.localeCompare(a.selector, "en", { numeric: true })).map(m => [m.selector, m.name || ""]);
const slProviders = () => ((P && P.providers) || []).map(p => [p.id, p.name || ""]);
const slAccounts = () => [["auto", TX("chat.sl.auto")], ...((ACC && ACC.accounts) || []).map(a => [a.name, a.label || a.alias || ""])];
// dup: a 도구 row of the palette does the same job, so the palette shows this one only after "/" (one row per job); the composer always lists it.
const CMDS = [
  { c: "/status", d: TX("chat.cmd.status") },
  { c: "/context", d: TX("chat.cmd.context"), dup: true },
  { c: "/compact", d: TX("chat.cmd.compact"), args: [{ n: TX("chat.arg.target"), opts: slProcs, get opt() { return isConvT(target); } }] },
  { c: "/lanes", d: TX("chat.cmd.lanes") },
  { c: "/model", d: TX("chat.cmd.model"), args: [{ n: TX("chat.arg.target"), opts: slModelTargets, opt: true }, { n: TX("common.model"), opts: slModels, opt: true }, { n: TX("chat.arg.level"), opts: () => SL_LEVELS.map(v => [v]), opt: true }] },
  { c: "/effort", d: TX("chat.cmd.effort"), args: [{ n: TX("chat.arg.target"), opts: slModelTargets }, { n: TX("chat.arg.level"), opts: () => SL_LEVELS.map(v => [v]) }] },
  { c: "/restart", d: TX("chat.cmd.restart"), args: [{ n: TX("chat.arg.target"), opts: () => [["orchestrator", slBot()], ["gateway", TX("chat.sl.gateway_all")], ...slLanes()] }] },
  { c: "/stop", d: TX("chat.cmd.stop"), args: [{ n: TX("common.session"), opts: slLanes }] },
  { c: "/resume", d: TX("chat.cmd.resume"), args: [{ n: TX("common.session"), opts: slLanes }, { n: TX("chat.arg.text"), free: true, opt: true }] },
  { c: "/abort", d: TX("chat.cmd.abort"), args: [{ n: TX("chat.arg.target"), opts: slProcs, opt: true }] },
  { c: "/providers", d: TX("chat.cmd.providers"), dup: true },
  { c: "/account", d: TX("chat.cmd.account"), args: [{ n: TX("chat.arg.account"), opts: slAccounts, opt: true }] },
  { c: "/login", d: TX("chat.cmd.login"), args: [{ n: TX("chat.arg.provider"), opts: slProviders, opt: true }] },
  { c: "/logout", d: TX("chat.cmd.logout"), args: [{ n: TX("chat.arg.provider"), opts: slProviders }] },
  { c: "/quota", d: TX("chat.cmd.quota"), dup: true },
  // 이 컴퓨터의 셸 (owner 2026-11-03): typed here, run in the terminal sheet - the composer's own way to the shell, not a gateway command.
  { c: "/terminal", d: TX("chat.cmd.terminal"), args: [{ n: TX("chat.kind.command"), free: true }], dup: true, page: true },
  // 화면 공유 (owner 2026-11-04): opens this computer's screen in a tab, not a gateway command; listed only while S.desk exists, and not in the palette (which has its own item).
  { c: "/screen", d: TX("chat.cmd.screen"), desk: true, page: true },
  { c: "/help", d: TX("chat.cmd.help") },
];
// The command palette lists the same commands.
const hintList = CMDS.filter(x => !x.desk);
let SL = { items: [], idx: -1, hide: "" };
// @ in the same menu: what runs now (홈 지금 진행 중, from S: the assistant's background work, a conversation's session and its workers,
// live sessions). A pick writes "@<title> " and is kept in MENTIONS; the message sends {kind, id, label} for every token still in the text
// (hub/mentions.ts turns them into [지칭] lines), so "이거 멈춰" names one id.
let MENTIONS = [];
function addMentionRef(ref) {
  if (!ref || !ref.kind || !ref.id) return;
  const item = { kind: ref.kind, id: ref.id, label: ref.label || ref.id };
  MENTIONS = MENTIONS.filter(r => !(r.kind === item.kind && r.id === item.id)).concat(item);
}
function mnItems() {
  const work = w => ({ kind: "task", id: w.id, label: w.description || w.id, sub: w.model ? TX("chat.sl.bg_task_model", { model: w.model }) : TX("chat.sl.bg_task") });
  const convs = ((S && S.convs) || []).filter(c => convRunning(c));
  const lanes = ((S && S.lanes) || []).filter(laneAlive).sort((a, b) => (b.status === "working") - (a.status === "working"));
  return [
    ...workRunning().map(work),
    ...convs.flatMap(c => [{ kind: "conv", id: c.target, label: c.name || targetName(convWebT(c.target)), sub: TX("chat.sl.conv_running") }, ...(c.work || []).map(work)]),
    ...lanes.map(l => ({ kind: "lane", id: l.name, label: l.title || l.name, sub: TX("chat.sl.lane_sub", { status: statusKo(l.status) }) })),
  ];
}
// The "@query" right before the caret (start of the box or after a space, so an e-mail address opens nothing).
function mnParse() {
  const at = ta.selectionStart ?? ta.value.length, m = ta.value.slice(0, at).match(/(^|\s)@([^\s@]*)$/);
  return m ? { from: at - m[2].length - 1, to: at, q: m[2].toLowerCase() } : null;
}
function spMnParse() {
  const at = ta.selectionStart ?? ta.value.length, m = ta.value.slice(0, at).match(/(^|\s)#([^\s#]*)$/);
  return m ? { from: at - m[2].length - 1, to: at, q: m[2].toLowerCase() } : null;
}
function activeMention(v) {
  const m = v.includes("@") ? mnParse() : null;
  const s = v.includes("#") ? spMnParse() : null;
  if (m && s) return s.from > m.from ? { stage: "sp", ...s } : { stage: "mn", ...m };
  return m ? { stage: "mn", ...m } : s ? { stage: "sp", ...s } : null;
}
const mnRefs = text => MENTIONS.filter(r => text.includes(`${r.kind === "space" ? "#" : "@"}${r.label}`)).map(({ kind, id, label }) => ({ kind, id, label }));
// Where the caret is in "/cmd a b c": which command, which args are done, and the partial token being typed.
function slParse(v) {
  const m = v.match(/^\/(\S*)(\s+([\s\S]*))?$/);
  if (!m) return null;
  if (m[2] === undefined) return { stage: "cmd", q: `/${m[1]}`.toLowerCase() };
  const cmd = CMDS.find(x => x.c === `/${m[1].toLowerCase()}`);
  if (!cmd) return null;
  const rest = m[3], toks = rest.split(/\s+/), done = toks.slice(0, -1).filter(Boolean), q = toks[toks.length - 1] || "";
  return { stage: "arg", cmd, done, q, i: done.length };
}
function updateHints() {
  const box = $("#hints"), v = ta.value, p = slParse(v) || activeMention(v);
  const off = () => { if (box.hidden && !SL.items.length && SL.idx === -1) return; box.hidden = true; clear(box); SL.items = []; SL.idx = -1; };
  if (!p || v === SL.hide || document.activeElement !== ta) return off();
  SL.hide = "";
  let head, items = [], chips = null, idx = 0;
  if (p.stage === "mn") {
    const all = mnItems(), hit = it => it.label.toLowerCase().includes(p.q) || it.id.toLowerCase().includes(p.q);
    items = all.filter(hit).sort((x, y) => (y.label.toLowerCase().startsWith(p.q) ? 1 : 0) - (x.label.toLowerCase().startsWith(p.q) ? 1 : 0)).slice(0, 40)
      .map(it => { const tok = `@${it.label} `; return { kind: "mn", it, fill: `${v.slice(0, p.from)}${tok}${v.slice(p.to)}`, caret: p.from + tok.length }; });
    head = el("div", { class: "sl-hd" }, el("span", { class: "tx", text: TX("chat.sl.now_running") }));
  } else if (p.stage === "sp") {
    const raw = typeof spMentionPool === "function" ? spMentionPool() : [];
    const all = raw.map(sp => {
      const label = sp.title || sp.id;
      const rawKind = sp.archetype || sp.kind || "";
      const kindLabel = rawKind && typeof spArchLabel === "function" ? spArchLabel(rawKind) : rawKind;
      return { kind: "space", id: sp.id, label, sub: kindLabel ? `${kindLabel} · ${sp.id}` : sp.id };
    });
    const hit = it => it.label.toLowerCase().includes(p.q) || it.id.toLowerCase().includes(p.q);
    const pre = it => (it.label.toLowerCase().startsWith(p.q) || it.id.toLowerCase().startsWith(p.q) ? 1 : 0);
    const matched = p.q ? all.filter(hit).sort((x, y) => pre(y) - pre(x)) : all;
    items = matched.slice(0, 40)
      .map(it => { const tok = `#${it.label} `; return { kind: "sp", it, fill: `${v.slice(0, p.from)}${tok}${v.slice(p.to)}`, caret: p.from + tok.length }; });
    head = el("div", { class: "sl-hd" }, el("span", { class: "tx", text: TX("chat.sl.spaces") }));
  } else if (p.stage === "cmd") {
    const pool = CMDS.filter(x => !x.desk || (S && S.desk));
    const pre = pool.filter(x => x.c.startsWith(p.q)), sub = pool.filter(x => !x.c.startsWith(p.q) && x.c.includes(p.q.slice(1)));
    items = [...pre, ...sub].map(x => ({ kind: "cmd", x, fill: `${x.c} ` }));
    head = el("div", { class: "sl-hd" }, el("span", { class: "logo" }), el("span", { class: "nm", text: botName }), el("span", { class: "tx", text: TX("chat.kind.command") }));
  } else {
    const args = p.cmd.args || [], a = args[p.i];
    if (!a || a.free) return off();
    const q = p.q.toLowerCase(), base = `${p.cmd.c} ${p.done.length ? `${p.done.join(" ")} ` : ""}`;
    items = a.opts().filter(([val, lab]) => !q || val.toLowerCase().includes(q) || (lab || "").toLowerCase().includes(q)).sort((x, y) => (y[0].toLowerCase().startsWith(q) ? 1 : 0) - (x[0].toLowerCase().startsWith(q) ? 1 : 0)).slice(0, 40)
      .map(([val, lab]) => ({ kind: "arg", val, lab, fill: `${base}${val} ` }));
    if (!items.length) return off();
    // An optional arg is not preselected, so Enter still sends the command as typed.
    idx = a.opt && !q ? -1 : 0;
    chips = el("div", { class: "sl-args" }, el("span", { class: "sl-c", text: p.cmd.c }),
      ...args.map((x, i) => el("span", { class: `sl-a${i < p.i ? " done" : i === p.i ? " on" : ""}`, text: i < p.i ? p.done[i] : `${x.n}${x.opt ? "?" : ""}` })));
    head = el("div", { class: "sl-hd" }, el("span", { class: "tx", text: a.opt ? TX("chat.sl.optional", { name: a.n }) : a.n }));
  }
  if (!items.length) return off();
  SL.items = items; SL.idx = idx;
  const list = el("div", { class: "sl-list", role: "listbox", id: "sl-list" }, ...items.map((it, i) => {
    const b = el("button", { type: "button", role: "option", class: "sl-i", id: `sl-${i}`, tabindex: "-1" },
      it.kind === "cmd"
        ? [el("span", { class: "c", text: it.x.c }), (it.x.args || []).length ? el("span", { class: "ar" }, ...it.x.args.map(x => el("span", { class: "sl-a", text: `${x.n}${x.opt ? "?" : ""}` }))) : null, el("span", { class: "d", text: it.x.d })]
        : it.kind === "mn" ? [el("span", { class: "c", text: `@${it.it.label}` }), el("span", { class: "d", text: it.it.sub })]
        : it.kind === "sp" ? [el("span", { class: "c", text: `#${it.it.label}` }), el("span", { class: "d", text: it.it.sub })]
        : [el("span", { class: "c", text: it.val }), it.lab ? el("span", { class: "d", text: it.lab }) : null]);
    // Taps and clicks must not take focus from the textarea (the phone keyboard stays up).
    b.addEventListener("pointerdown", ev => ev.preventDefault());
    b.addEventListener("click", () => slPick(i));
    b.addEventListener("mousemove", () => { if (SL.idx !== i) { SL.idx = i; slMark(); } });
    return b;
  }));
  clear(box).append(...[chips, head, list].filter(Boolean));
  box.hidden = false;
  const sr = $("#send");
  box.style.bottom = `${$("#composer").offsetHeight - sr.offsetTop + 8}px`;
  slMark();
}
function slMark() {
  const items = [...$("#hints").querySelectorAll(".sl-i")];
  items.forEach((n, i) => { n.classList.toggle("on", i === SL.idx); n.setAttribute("aria-selected", i === SL.idx ? "true" : "false"); });
  if (items[SL.idx]) items[SL.idx].scrollIntoView({ block: "nearest" });
  ta.setAttribute("aria-activedescendant", SL.idx >= 0 ? `sl-${SL.idx}` : "");
}
function slPick(i) {
  const it = SL.items[i];
  if (!it) return;
  if (it.kind === "mn" || it.kind === "sp") addMentionRef(it.it);
  const at = it.caret ?? it.fill.length;
  ta.value = it.fill; ta.focus(); ta.setSelectionRange(at, at);
  autosize(); saveDraft(); updateHints();
}
// Enter and the send arrow take the highlighted line: a command that runs as it is goes out at once; one that needs a value (or an argument line) is put in the box.
function slAccept(i) {
  const it = SL.items[i];
  if (it && it.kind === "cmd" && !(it.x.args && it.x.args[0] && !it.x.args[0].opt)) { ta.value = it.x.c; sendChat(); return; }
  slPick(i);
}
const slOpen = () => !$("#hints").hidden && SL.idx >= 0 && !!SL.items[SL.idx];
const ta = $("#text");
ta.setAttribute("aria-controls", "sl-list");
// The box itself is measured (the same "auto" then scrollHeight as ever, so the default height and the 140px cap are the original ones), but the
// composer row is pinned to its current height for that instant: collapsing it used to shrink the composer, the timeline grew for a moment,
// the browser clamped its scrollTop and the view slid on every keystroke. Pinned, nothing around the box moves and no frame sees the dip.
const sendRow = $("#send");
// The height never goes below one full line of the box's own computed font plus its vertical padding (CSS min-height says the same; this keeps
// a JS-set px height from ever sitting under it, e.g. after the text scale changed). "normal" line-height resolves from the font size.
let taFloorCache = 0, taMetricsCache = null, taPrevH = 0, taPrevLen = -1;
function invalidateTaFloor() { taFloorCache = 0; taMetricsCache = null; taPrevH = 0; }
addEventListener("resize", invalidateTaFloor);
if (document.fonts && document.fonts.ready) document.fonts.ready.then(invalidateTaFloor);
function taMetrics() {
  if (taMetricsCache) return taMetricsCache;
  const cs = getComputedStyle(ta);
  taMetricsCache = {
    font: cs.font, fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight,
    letterSpacing: cs.letterSpacing, lineHeight: cs.lineHeight, padding: cs.padding,
    paddingTop: cs.paddingTop, paddingRight: cs.paddingRight, paddingBottom: cs.paddingBottom, paddingLeft: cs.paddingLeft,
    textIndent: cs.textIndent, wordBreak: cs.wordBreak,
    boxSizing: cs.boxSizing, borderTopWidth: cs.borderTopWidth, borderBottomWidth: cs.borderBottomWidth, minHeight: cs.minHeight,
  };
  return taMetricsCache;
}
function taFloor() {
  if (taFloorCache) return taFloorCache;
  const cs = taMetrics();
  const fs = parseFloat(cs.fontSize) || 16;
  const lh = parseFloat(cs.lineHeight) || fs * 1.5;
  const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const border = cs.boxSizing === "border-box" ? (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0) : 0;
  const v = Math.ceil(Math.max(lh + pad + border, parseFloat(cs.minHeight) || 0));
  if (v > 0) taFloorCache = v;
  return v;
}
// "ulw" written as a word anywhere in the message: the box takes the ultrawork gradient edge (owner 2026-10-28), with no explanation line.
// autosize runs on every change of the text (typing, a restored draft, a cleared box), so the edge follows it.
const ULW_RE = /(^|[^a-z0-9])ulw(?![a-z0-9])/i;
// The keyword itself is marked too: a backdrop under the (transparent) textarea repeats the text with the keyword wrapped, same box and
// font, scrolled with it; only the mark is visible.
const ULW_ALL = /(^|[^a-z0-9])(ulw)(?![a-z0-9])/gi;
const ulwHl = el("div", { class: "ta-hl", "aria-hidden": "true", hidden: true });
ta.before(ulwHl);
ta.addEventListener("scroll", () => {
  if (!ulwHl.hidden) ulwHl.scrollTop = ta.scrollTop;
  if (!atkLay.hidden) atkLay.scrollTop = ta.scrollTop;
}, { passive: true });
function paintUlw(on) {
  if (!on) { if (!ulwHl.hidden) { ulwHl.hidden = true; clear(ulwHl); } return; }
  ulwHl.hidden = false;
  const cs = taMetrics();
  for (const k of ["font", "letterSpacing", "padding", "lineHeight", "textIndent"]) ulwHl.style[k] = cs[k];
  ulwHl.style.height = ta.style.height || `${taFloor()}px`;
  const parts = [], v = ta.value;
  let at = 0;
  for (const m of v.matchAll(ULW_ALL)) {
    const s = m.index + m[1].length;
    parts.push(v.slice(at, s), el("mark", { class: "ulw-kw", text: m[2] }));
    at = s + m[2].length;
  }
  parts.push(v.slice(at), "\n");
  clear(ulwHl).append(...parts);
  ulwHl.scrollTop = ta.scrollTop;
}
function autosize() {
  const v = ta.value, len = v.length;
  const ulw = len >= 3 && ULW_RE.test(v);
  if (sendRow.classList.contains("ulw") !== ulw) sendRow.classList.toggle("ulw", ulw);
  const floor = taFloor();
  if (!len) {
    if (taPrevH !== floor) { ta.style.height = `${floor}px`; taPrevH = floor; }
  } else if (taPrevH === floor) {
    const sh = ta.scrollHeight;
    if (sh > floor) {
      const next = Math.min(sh, 140);
      ta.style.height = `${next}px`;
      taPrevH = next;
    }
  } else if (taPrevH > floor && len > taPrevLen) {
    if (taPrevH < 140) {
      const sh = ta.scrollHeight;
      if (sh > taPrevH) {
        const next = Math.min(sh, 140);
        ta.style.height = `${next}px`;
        taPrevH = next;
      }
    }
  } else {
    const keep = sendRow.offsetHeight;
    sendRow.style.height = `${keep}px`;
    ta.style.height = "auto";
    const next = Math.max(floor, Math.min(ta.scrollHeight, 140));
    ta.style.height = `${next}px`;
    sendRow.style.height = "";
    taPrevH = next;
  }
  taPrevLen = len;
  paintUlw(ulw);
  atkPaint();
}
let taComposing = false, imeClearAt = 0, imeLastText = "";
ta.addEventListener("compositionstart", () => { taComposing = true; });
ta.addEventListener("compositionend", () => { taComposing = false; if (imeClearAt && Date.now() - imeClearAt < 80 && ta.value && imeLastText.endsWith(ta.value)) { ta.value = ""; imeClearAt = 0; autosize(); } });
ta.addEventListener("input", ev => { atkSync(ev); autosize(); saveDraftSoon(); updateHints(); });
ta.addEventListener("focus", () => updateHints());
ta.addEventListener("blur", () => { const box = $("#hints"); box.hidden = true; flushDraft(); });
// Registered before the send/stop key handler: while the menu is open, arrows move, Tab/Enter pick, Esc closes it.
ta.addEventListener("keydown", ev => {
  if ($("#hints").hidden || !SL.items.length || imeKey(ev)) return;
  const n = SL.items.length, stop = () => { ev.preventDefault(); ev.stopImmediatePropagation(); };
  if (ev.key === "ArrowDown") { stop(); SL.idx = (SL.idx + 1) % n; slMark(); }
  else if (ev.key === "ArrowUp") { stop(); SL.idx = SL.idx <= 0 ? n - 1 : SL.idx - 1; slMark(); }
  else if (ev.key === "Tab" && !ev.shiftKey) { stop(); slPick(Math.max(0, SL.idx)); }
  else if (ev.key === "Enter" && !ev.shiftKey && !ev.metaKey && !ev.ctrlKey && !ev.altKey && SL.idx >= 0) { stop(); slAccept(SL.idx); }
  else if (ev.key === "Escape") { stop(); SL.hide = ta.value; updateHints(); }
});
// While the target works: Enter steers into the running turn, ⌘/Ctrl+Enter queues it for the next turn, ⌥/Alt+Enter stops it and sends, Esc stops it.
ta.addEventListener("keydown", ev => {
  if (ev.key === "Escape" && isWorking(target) && !document.querySelector("dialog[open]:not([data-leaving])") && !openMenu) { ev.preventDefault(); stopTarget(); return; }
  if (ev.key !== "Enter" || ev.shiftKey || imeKey(ev)) return;
  if (!enterSends()) return;
  ev.preventDefault();
  sendChat(ev.altKey ? "interrupt" : ev.metaKey || ev.ctrlKey ? "queue" : undefined);
});
// A tap on send must not take focus from the textarea: otherwise the phone keyboard closes on pointerdown, the composer re-lays out
// and the click never lands (owner 2026-10-21: the first tap only hid the keyboard). The click then submits once; sendChat clears the box,
// so a repeat is a no-op, and the box is refocused so the keyboard stays up like a messenger.
$("#send-btn").addEventListener("pointerdown", ev => ev.preventDefault());
$("#send").onsubmit = ev => { ev.preventDefault(); if ($("#send-btn").classList.contains("stop") && !ta.value.trim() && !ATT.length && !pkCount()) stopTarget(); else if (slOpen()) slAccept(SL.idx); else sendChat(); if (!ta.disabled) ta.focus({ preventScroll: true }); };
// With no turn running, the line is a background worker's (renderWorking): 중단 ends that worker (06-subagents.js workCancel).
$("#working-stop").onclick = ev => (workingBg.length ? workCancel(workingBg[0].id, ev.currentTarget) : stopTarget());
ta.addEventListener("input", () => { if (workingCanStop) syncStopBtn(); });
// What the gateway found (hub/ownerstop.ts): nothing running, a turn that is still ending, or ended. A lane's answer has neither field: stopped.
const stopToast = r => TX(r?.stopped === false ? "chat.send.nothing_to_stop" : r?.ended === false ? "chat.send.stopping" : "chat.send.stopped");
async function stopTarget() {
  if (isRelayT(target)) return rvlStop(target);
  if (workingBg.length && !$("#c-model").classList.contains("run")) return workCancel(workingBg[0].id, $("#send-btn"));
  try {
    toast(stopToast(await api(isLaneT(target) ? `/api/lanes/${enc(laneOf(target))}/abort` : "/api/orchestrator/abort", "POST", isLaneT(target) ? {} : { target })));
    scheduleState();
  } catch (e) { toast(e.message, true); }
}
// 컴포저에서 셸로 (owner 2026-11-03): "/terminal <명령>" is not a gateway command - it opens this computer's terminal sheet with the command in it
// (36-shell.js openShell). Keep a bare "/terminal" in the box and say what is missing instead of sending it anywhere.
const SH_CMD = /^\/(?:terminal|셸|shell)(?:\s+([\s\S]*))?$/;
const SCR_CMD = /^\/(?:screen|화면)\s*$/;
// Is this text a command? The page's own, or a gateway one (hub/control.ts parseCommand, same list by hub/palette-routes-web.test.ts).
// Any other "/" text, a path or a typo, is an ordinary message.
const isSlashCommand = text => SH_CMD.test(text) || SCR_CMD.test(text) || CMDS.some(x => !x.page && x.c === text.split(/\s/, 1)[0].toLowerCase());
// A slash command (typed, or a card button) goes to the gateway for the current target; its answer joins the chat as a card.
async function sendCommand(text) {
  const t = target, lane = isLaneT(t) ? laneOf(t) : "";
  const mk = (kind, extra) => ({ ts: new Date().toISOString(), kind, source: "local", ...(lane ? { lane } : {}), ...extra });
  putChatStick(true); putTermStick(true);
  ingestMsg(mk("_cmd", { text }));
  try {
    const r = await api("/api/command", "POST", { text, ...(isConvT(t) ? { from: t } : {}) });
    ingestMsg(mk("_cmdout", { text: String(r.output ?? "") || "✓", ...(r.card ? { card: r.card } : {}) }));
    if (/^\/(model|effort|compact|restart|resume|stop|abort)\b/i.test(text)) { refreshState(); loadModels(true); loadContext(true); }
  } catch (e) { ingestMsg(mk("_cmdout", { text: e.message, is_error: true, ...(e.data && e.data.card ? { card: e.data.card } : {}) })); }
}
let ctxPillDismissed = "";
function activeCtxInfo() {
  if (current !== "chat") return null;
  const sp = typeof spSideMeta === "function" ? spSideMeta() : null;
  if (sp && sp.id) return { key: `space:${sp.id}`, kind: "space", id: sp.id, title: sp.title || sp.id, subContext: sp.subContext || "" };
  const vis = typeof visualSideMeta === "function" ? visualSideMeta() : null;
  if (vis && vis.path) return { key: `${vis.kind}:${vis.path}`, kind: vis.kind, path: vis.path, title: vis.title || vis.path.split("/").pop(), slide: vis.slide || 0, totalSlides: vis.totalSlides || 0, section: vis.section || "" };
  return null;
}
function syncCtxPill() {
  const pill = $("#sp-ctx-pill");
  if (!pill) return;
  const ctx = activeCtxInfo();
  if (!ctx) { ctxPillDismissed = ""; pill.hidden = true; clear(pill); return; }
  if (ctxPillDismissed === ctx.key) { pill.hidden = true; clear(pill); return; }
  const ic = ctx.kind === "space" ? "spaces" : ctx.kind === "deck" ? "slides" : "file";
  const sub = ctx.kind === "deck" && ctx.slide ? TX("chat.ctx.pill_slide", { n: ctx.slide, total: ctx.totalSlides || ctx.slide }) : ctx.kind === "space" ? ctx.subContext : ctx.section ? ctx.section : "";
  const label = ctx.kind === "space" ? TX("chat.ctx.pill_space", { title: ctx.title }) : TX("chat.ctx.pill_visual", { title: ctx.title });
  clear(pill).append(
    icon(ic, "sp-ctx-ic"),
    el("span", { class: "sp-ctx-tx", text: sub ? `${label} · ${sub}` : label }),
    el("button", { class: "ib sp-ctx-x", type: "button", "aria-label": TX("chat.ctx.pill_dismiss"), title: TX("chat.ctx.pill_dismiss"), onclick: () => { ctxPillDismissed = ctx.key; syncCtxPill(); } }, icon("close")));
  pill.hidden = false;
}
async function sendChat(how) {
  const text = ta.value.trim();
  if (text === "/") return;   // a lone slash is the start of a command, not a message
  if (ATT.some(a => !a.file)) { toast(ATT.some(a => (upJob(target, a.id) || {}).error) ? TX("chat.send.fix_uploads") : TX("chat.send.uploading")); return; }
  if (isRelayT(target)) { if ((text || ATT.length) && !ta.disabled) relaySend(text, ATT); return; }
  const files = ATT.map(a => ({ ...a.file, label: a.no })), picks = pkItems();
  if ((!text && !files.length && !picks.length) || ta.disabled) return;
  const isCommand = isSlashCommand(text);
  if (files.length && isCommand) { toast(TX("chat.send.cmd_no_files"), true); return; }
  if (picks.length && isCommand) { toast(TX("chat.send.cmd_no_picks"), true); return; }
  const wasComposing = taComposing;
  const refs = isCommand ? [] : mnRefs(text), sentMentions = MENTIONS;
  const sentAtt = ATT, sentPicks = PICK; putAtt([]); atkForget(); renderAtt(); pkClear(); MENTIONS = [];
  const t = target, lane = isLaneT(t) ? laneOf(t) : "";
  if (wasComposing) { imeLastText = text; imeClearAt = Date.now(); ta.blur(); taComposing = false; }
  ta.value = ""; ts(t).draft = ""; clearDraftPending(t); try { localStorage.removeItem(DRAFT_KEY(t)); } catch {} autosize(); updateHints(); renderWorking();
  if (typeof asTplEnd === "function") asTplEnd();
  putChatStick(true); putTermStick(true);
  if (isCommand) {
    if (SCR_CMD.test(text)) {
      if (!(S && S.desk)) { toast(TX("chat.send.no_screen"), true); ta.value = text; autosize(); return; }
      openScreen(); return;
    }
    const m = SH_CMD.exec(text);
    if (m) {
      const command = (m[1] || "").trim();
      if (!command) { toast(TX("chat.send.need_cmd"), true); ta.value = text; autosize(); return; }
      openShell({ command }); return;
    }
    sendCommand(text); return;
  }
  const mode = how || (isWorking(t) ? "steer" : undefined), reply = rpTake();
  if (isSettingsT(t) && !TURN.has(t)) turnStart(t, Date.now() - 5000);
  let sentCid = "";
  try {
    const ctx = activeCtxInfo();
    const activeCtx = ctx && ctxPillDismissed !== ctx.key ? ctx : null;
    const sendText = text;
    const ctxFields = !activeCtx ? {}
      : activeCtx.kind === "space" ? { activeSpace: { id: activeCtx.id, title: activeCtx.title, ...(activeCtx.subContext ? { subContext: activeCtx.subContext } : {}) } }
      : { visualContext: { kind: activeCtx.kind, path: activeCtx.path, title: activeCtx.title, ...(activeCtx.slide ? { slide: activeCtx.slide } : {}), ...(activeCtx.section ? { section: activeCtx.section } : {}) } };
    const cid = sentCid = newCid();
    const { decision, ...quote } = reply || {};
    const body = { text: sendText, cid, ...ctxFields, ...(reply ? { reply: quote } : {}), ...(decision ? { decision } : {}), ...(lane ? { lane } : {}), ...(isProjT(t) ? { project: projOf(t) } : {}), ...(isMailT(t) ? { mail: mailOf(t) } : {}), ...(isSettingsT(t) ? { settings: settingsApp(t) } : {}), ...(isRowT(t) ? { conv: t } : {}), ...(mode ? { mode } : {}), ...(files.length ? { files } : {}), ...(picks.length ? { elements: picks } : {}), ...(refs.length ? { refs } : {}), ...cpcTake() };
    const owner = pqAct("/api/message", body);
    if (mode !== "queue" && (sendText || files.length || picks.length)) { optSendShow(t, cid, sendText, { files, reply: reply ? quote : null, picks }); if (typeof optRunStart === "function") optRunStart(t); } else scrollChat(true);
    scrollTerm(true);
    if (owner && owner.pc && files.length) body.files = (await pqUpload(owner.pc, sentAtt)).map((f, i) => ({ ...f, label: sentAtt[i].no }));
    const r = await sendMsgOut(t, sendText, body, owner && owner.pc);
    optSendAck(cid);
    if (body.computer) cpcPick("");
    if (r === null || (r && r.queued)) { optSendDrop(cid); if (typeof optRunClear === "function") optRunClear(t); }
    if (owner && owner.pc) loadTarget(t, true, true).finally(() => optSendDrop(cid));
    else if (r && !r.queued) scheduleState(150);
    if (r && r.queued) { putQueue(QUEUE.filter(i => i.id !== r.queued.id).concat(r.queued)); renderQueue(); toast(TX("chat.send.queued")); }
  else if (mode === "interrupt" && r !== null) toast(TX("chat.send.interrupted"));
  }
  catch (e) {
    if (sentCid) optSendDrop(sentCid);
    if (typeof optRunClear === "function") optRunClear(t);
    const merge = c => (c ? (text ? `${text}\n${c}` : c) : text);
    if (t !== target) { const m = merge(ts(t).draft || ""); ts(t).draft = m; ts(t).att = sentAtt.concat(ts(t).att || []); ts(t).pick = sentPicks.concat(ts(t).pick || []); lsSet(DRAFT_KEY(t), m); atkStore(t, ts(t).att); toast(TX("chat.send.kept", { message: e.message }), true); return; }
    const m = merge(ta.value); toast(e.message, true); ta.value = m; ts(t).draft = m; if (m) lsSet(DRAFT_KEY(t), m); MENTIONS = sentMentions.concat(MENTIONS); autosize(); putAtt(sentAtt.concat(ATT)); renderAtt(); pkRestore(sentPicks); rpRestore(reply);
  }
}
// The hint in the message box of conversation t. Only the open composer (open) has a pending decision card (DC.cur) or the activity view's term mode;
// an inactive pane's mirror asks with open = false and gets its own conversation's hint (43-panes-mirror.js).
function composerHint(t, open) {
  const info = targetInfo(t), gone = isLaneT(t) && info.known && !info.alive, off = gone && !info.resumable;
  return off ? TX("chat.ph.ended") : open && DC.cur ? TX("chat.ph.pick_number") : gone ? TX("chat.ph.resume") : open && modeOf() === "term" ? TX("shell.composer.placeholder") : t === "worklog" ? TX("chat.ph.worklog") : isProjT(t) ? TX("chat.ph.project", { name: targetName(t), bot: botName }) : isMailT(t) ? TX("chat.ph.mail", { bot: botName }) : isSettingsT(t) ? TX("chat.ph.settings", { name: targetName(t), bot: botName }) : TX("chat.ph.target", { name: targetName(t) });
}
// The composer follows the selected target and the view mode.
function updateComposerMeta() {
  const info = targetInfo(target), isTerm = modeOf() === "term";
  const gone = isLaneT(target) && info.known && !info.alive;
  const off = gone && !info.resumable;
  ta.disabled = off; $("#send-btn").disabled = off;
  ta.placeholder = composerHint(target, true);
  $("#composer").classList.toggle("tmode", isTerm);
  paintPause();
  rpPaint();
  syncCtxPill();
  if (typeof asTplSync === "function") asTplSync();
  relayPaint();
}
// The elapsed time ticks every second on its own; events only arrive when a tool runs, so a time drawn only on events
// froze (owner 2026-10-20: stuck at 18s until the answer came).
let workingLabel = "", workingBg = [], workingCanStop = false;
function syncStopBtn() {
  const stopMode = workingCanStop && !ta.value.trim() && !ATT.length && !pkCount();
  const sb = $("#send-btn");
  if (sb.classList.contains("stop") === stopMode) return;
  sb.classList.toggle("stop", stopMode);
  sb.setAttribute("aria-label", stopMode ? TX("common.stop") : TX("common.send"));
  sb.title = stopMode ? TX("chat.run.stop_title") : "";
}
function tickWorking() {
  if ($("#working").hidden) return;
  // The bottom line shows only the state (owner 2026-10-20); elapsed time lives on the work card.
  const g = CS.group;
  $("#working-tx").textContent = $("#runline-tx").textContent = workingBg.length ? workLine(workingBg) : workingLabel;
  if (g && g.live) g.update();
}
setInterval(() => { if (!document.hidden) tickWorking(); }, 1000);
// What the bottom line says about conversation t (the open one's runline, or an inactive pane's): running, its words, background work left.
function runLineOf(t) {
  const info = targetInfo(t);
  let st = info.alive ? info.status : "";
  const hint = typeof liveHintOf === "function" ? liveHintOf(t) : "";
  if (hint === "working" && st !== "rate-limited") st = "working";
  else if (hint === "idle" && (st === "working" || st === "starting")) st = "idle";
  const realOn = st === "working" || st === "starting" || st === "rate-limited";
  const sending = !realOn && typeof optRunActive === "function" && !!optRunActive(t);
  const on = realOn || sending;
  const bg = on ? [] : workOfTarget(t), subs = runningSubs(subsSourceOf(t)).length, has = on || bg.length > 0;
  const text = bg.length ? workLine(bg) : sending ? TX("decision.pending.send") : has ? (st === "rate-limited" ? TX("chat.run.limit") : TX("chat.run.working")) : "";
  return { st, on, realOn, sending, bg, text, subs, has, show: has || subs > 0 };
}
// The right end of the one status line: the subagent count, which opens the sheet. With no status text it is the whole line.
function paintSubsBtn(b, src, n, lead) {
  b.hidden = !n;
  if (!n) return;
  b.textContent = TX(lead ? "chat.sub.count_lead" : "chat.sub.count_running", { n });
  b.onclick = () => openSubs([src]);
}
function renderWorking() {
  const box = $("#working"), { st, on, realOn, sending, bg, has, subs, show } = runLineOf(target);
  workingBg = bg;
  box.hidden = !has;
  workingCanStop = (realOn && st !== "rate-limited") || bg.length > 0;
  const line = $("#runline"), stopMode = workingCanStop && !ta.value.trim() && !ATT.length && !pkCount();
  line.hidden = !show; line.classList.toggle("warn", st === "rate-limited"); line.classList.toggle("only-subs", !has);
  paintSubsBtn($("#runline-subs"), subsSourceOf(target), subs, has); paintSubsBtn($("#runstate-subs"), subsSourceOf(target), subs, true);
  $("#c-model").classList.toggle("run", on && st !== "rate-limited");
  const sb = $("#send-btn"); sb.classList.toggle("stop", stopMode); sb.setAttribute("aria-label", stopMode ? TX("common.stop") : TX("common.send")); sb.title = stopMode ? TX("chat.run.stop_title") : "";
  if (on) {
    $(".dot", box).className = `dot ${st === "rate-limited" ? "warn" : "pri"}`;
    workingLabel = sending ? TX("decision.pending.send") : st === "rate-limited" ? TX("chat.run.limit") : TX("chat.run.working");
    tickWorking();
    $("#working-stop").hidden = true;
  } else if (bg.length) {
    $(".dot", box).className = "dot pri";
    $("#working-stop").hidden = true;
    tickWorking();
  }
  renderQueue(true); renderCtxRing();
  markLive();
}

let QUEUE = [];
const putQueue = v => { QUEUE = v; };
async function loadQueue() {
  try { QUEUE = (await api("/api/queue")).items || []; } catch { return; }
  renderQueue();
}
function renderQueue(skipPanes = false) { if (paintQueue(tl, target)) scrollChat(false); if (!skipPanes) paneStrips(); }
const OPT_SEND = new Map();
function optSendCont(list) {
  let n = list.lastElementChild; while (n && n.classList.contains("qd")) n = n.previousElementSibling;
  if (!n || !n.classList.contains("um")) return false;
  if (n.classList.contains("opt-send")) return true;
  const at = Date.parse(n.dataset.ts || "") || CS.whoT || 0; return !at || Date.now() - at < 600000;
}
function optSendBubble(o, cont = false) {
  const f = Array.isArray(o.files) && o.files.length ? filesNode(o.files, true) : null, q = o.reply ? rpQuote({ kind: "message", reply: o.reply }) : null;
  const ht = !!o.text && !atkOnly(o.text, o.files), pk = !ht && !f && Array.isArray(o.picks) && o.picks.length ? o.picks.map(p => p.label || p.tag || "").filter(Boolean).join(", ") : "";
  const ub = ht ? (f ? el("div", { class: "ub" }, ...atkParts(o.text, o.files, { kind: "message", target: o.t, channel: o.t })) : el("div", { class: "ub", text: o.text })) : pk ? el("div", { class: "ub", text: pk }) : null;
  return el("div", { class: `um opt-send${cont ? " cont" : ""}`, "data-cid": o.cid }, f, q, ub, el("div", { class: "mt", text: [o.hm, TX("decision.pending.send")].filter(Boolean).join(" · ") }));
}
function optSendInsert(list, node) { const firstQd = list.querySelector(":scope > .qd"); if (firstQd) list.insertBefore(node, firstQd); else list.append(node); }
function optSendShow(t, cid, text, extra = {}) {
  const old = OPT_SEND.get(cid); if (old) clearTimeout(old.timer);
  const item = { t, cid, text, files: extra.files || null, reply: extra.reply || null, picks: extra.picks || null, hm: kstHM(new Date().toISOString()), at: Date.now(), acked: false, timer: setTimeout(() => optSendDrop(cid), 20000) };
  if (OPT_SEND.size >= 20) { const fk = OPT_SEND.keys().next().value, fv = OPT_SEND.get(fk); if (fv) clearTimeout(fv.timer); OPT_SEND.delete(fk); }
  OPT_SEND.set(cid, item);
  if (t !== target || current !== "chat" || !ts(t).hLoaded || !CV.full) return;
  csEmptyDrop();
  const prev = [...tl.querySelectorAll(":scope > .opt-send")].find(n => n.dataset.cid === cid); if (prev) prev.remove();
  optSendInsert(tl, optSendBubble(item, optSendCont(tl))); scrollChat(true);
}
function optSendAck(cid) { const it = OPT_SEND.get(cid); if (it) it.acked = true; }
function optSendReconcile(t) { const now = Date.now(); for (const [cid, item] of [...OPT_SEND]) if (item.t === t && (item.acked || now - item.at >= 20000)) optSendDrop(cid); }
function optSendDrop(cid) {
  if (!cid) return false;
  const item = OPT_SEND.get(cid); if (item) clearTimeout(item.timer);
  const had = OPT_SEND.delete(cid); let removed = false;
  for (const n of [...tl.querySelectorAll(":scope > .opt-send")]) if (n.dataset.cid === cid) { n.remove(); removed = true; }
  return had || removed;
}
function optSendPaint(list, t) {
  const mine = [...OPT_SEND.values()].filter(item => item.t === t);
  const found = [...list.querySelectorAll(":scope > .opt-send")];
  const firstQd = list.querySelector(":scope > .qd");
  const expectedTail = firstQd ? firstQd.previousElementSibling : list.lastElementChild;
  if (found.length === mine.length && found.every((n, k) => n.dataset.cid === mine[k].cid) && (!found.length || expectedTail === found[found.length - 1])) return;
  for (const n of found) n.remove();
  for (const item of mine) optSendInsert(list, optSendBubble(item, optSendCont(list)));
}
const QD = new WeakMap();
const tlTail = () => { let n = tl.lastElementChild; while (n && (n.classList.contains("qd") || n.classList.contains("opt-send"))) n = n.previousElementSibling; return n; };
function qdBubble(i) {
  if (i.local) return outboxBubble(i);
  const sep = () => el("span", { class: "qd-sep", "aria-hidden": "true", text: "·" });
  return el("div", { class: "um qd" }, el("div", { class: "ub", text: i.text }),
    el("div", { class: "qd-ln" }, el("span", { text: TX("chat.queue.label") }), sep(),
      el("button", { class: "btn text inrow", type: "button", onclick: ev => { const b = ev.currentTarget; busy(b, async () => { await api(`/api/queue/${enc(i.id)}/send`, "POST", {}); QUEUE = QUEUE.filter(x => x.id !== i.id); await motionGone(b.closest(".qd")); renderQueue(); scheduleState(150); }); } }, TX("chat.queue.now")), sep(),
      el("button", { class: "btn text inrow", type: "button", onclick: ev => { const b = ev.currentTarget; busy(b, () => takeBack(i, b.closest(".qd"))); } }, TX("common.cancel"))));
}
// The queued messages of conversation t at the end of list: the open timeline, or an inactive pane's. A message drawn after them moves them to the end again.
// True when there are more of them than were there.
function paintQueue(list, t) {
  const mine = QUEUE.concat(outboxItems()).filter(i => i.target === t), sig = JSON.stringify(mine.map(i => [i.id, i.text]));
  const rec = QD.get(list) || { sig: "", nodes: [] }, found = [...list.querySelectorAll(":scope > .qd")];
  if (rec.sig === sig && found.length === rec.nodes.length && found.every((n, k) => n === rec.nodes[k]) && (!found.length || list.lastElementChild === found[found.length - 1])) return false;
  for (const n of found) n.remove();
  const nodes = mine.map(qdBubble);
  QD.set(list, { sig, nodes });
  list.append(...nodes);
  return nodes.length > found.length;
}
// Taking a queued message back puts its text into the box; a box with a draft keeps it and the message stays queued.
async function takeBack(i, node) {
  if (ta.value.trim()) { toast(TX("chat.queue.clear_first"), true); return; }
  const r = await api(`/api/queue/${enc(i.id)}`, "DELETE");
  ta.value = r.text; autosize();
  QUEUE = QUEUE.filter(x => x.id !== i.id); await motionGone(node); renderQueue();
  renderWorking(); ta.focus();
}
const kfmt = n => n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n);
// A model id as the composer chip shows it (owner 2026-11-03: a long id was cut in the bar on a phone): the vendor word is dropped
// when the id repeats it, a version pair becomes 5.5, and the remaining words are kept only while the label stays in MODEL_CHIP_MAX
// characters. A catalog name (M.pickable/available) is shown as it is; the full id stays in the chip's title and the picker.
const MODEL_CHIP_MAX = 20;
const chipCut = s => (s.length > MODEL_CHIP_MAX ? `${s.slice(0, MODEL_CHIP_MAX - 1)}…` : s);
function modelShort(sel) {
  const seg = String(sel || "").split("/"), model = seg.pop() || "", prov = (seg.pop() || "").toLowerCase();
  const words = model.replace(/^claude[-_]?/i, "").split(/[-_]/).filter(w => w && w.toLowerCase() !== prov);
  const label = [];
  for (const w of words) {
    const next = [...label, w].join(" ");
    if (label.length && next.length > MODEL_CHIP_MAX) break;
    label.push(w);
  }
  const joined = chipCut((label.length ? label.join(" ") : model).replace(/(\d+) (\d+)$/, "$1.$2"));
  return /^[a-z]/.test(joined) ? joined.replace(/^./, c => c.toUpperCase()) : joined;
}
// The chip's label: the models list's own name when it is a name, and the id-derived short form when that "name" is just the id
// (the deepseek entry in the catalog names itself after its selector) or there is no entry at all.
function modelLabel(base, a) {
  const named = a && a.name ? String(a.name).replace(/^Claude\s+/i, "") : "";
  return named && !named.includes("/") ? chipCut(named) : modelShort(base);
}
// "anthropic/claude-opus-5-5:medium" -> "Opus 5.5 · medium" (the models list name when it is loaded).
function modelChipText(sel) {
  const { model: base, thinking: level } = splitModelSel(sel);
  if (!base) return "";
  const a = [...((M && M.pickable) || []), ...((M && M.available) || [])].find(x => x.selector === base || x.selector === sel);
  const nm = modelLabel(base, a);
  return level ? `${nm} · ${thinkKo(level)}` : nm;
}
// The session whose context the chip shows: the conversation on screen's own (GET /api/context conversations, already loaded: a repaint fetches nothing).
// Never main's for a conversation with its own session; only a project whose kind has none really runs on main.
function ctxSession(t) {
  const procs = (C && C.processes) || [], main = () => procs.find(x => x.name === "orchestrator");
  if (t === MAIN) return main();
  if (isLaneT(t)) return procs.find(x => x.name === laneOf(t));
  if (projOnMain(t)) return main();
  return ((C && C.conversations) || []).find(x => x.key === t);
}
// The model / effort / context chips of conversation t in the chip set k: the open conversation's (renderCtxRing), or the line under an inactive pane's box.
function paintChips(t, k) {
  const mb = k.model, lane = isLaneT(t) && S ? S.lanes.find(x => x.name === laneOf(t)) : null;
  const orchT = t === MAIN || isModelT(t);
  // A conversation with a session of its own but no model choice (작업내역, 알림, a mail thread, app settings) follows main's model: its chip reads that
  // session's model from the context list, main's configured one while the session has no figure yet. The chips only show it; the model is main's to change.
  const convOnly = isConvT(t) && !isModelT(t), cs = convOnly ? ctxSession(t) : null;
  // The model it answers on now, a fallback included (20-models.js liveModel), with 폴백 중 beside it when that is not the configured one.
  const live = orchT ? liveModel(t) : convOnly ? { sel: (cs && cs.model) || liveModel(MAIN).sel, conf: "", fallback: null } : lane ? liveModel(`lane:${lane.name}`) : null, sel = live && live.sel;
  // The chips say whose they are: the orchestrator and a lane often run the same model with a similar context, and
  // unlabeled they read as one (owner 2026-10-20: "오케스트레이터와 레인별로 구분 안되는거 같은데").
  const owner = orchT || convOnly ? botName : lane ? TX("chat.chip.session", { name: lane.title || lane.name }) : "";
  const ob = k.own, wb = k.worker, wsel = lane && lane.worker_model;
  // The row reads as in main; a project's own choice shows in the tooltips and in the menus' first row (inheritRow).
  const chipOwner = isProjT(t) ? TX("chat.chip.this_project") : isQuickT(t) ? TX("chat.chip.this_conv") : isModelT(t) ? TX("chat.chip.this_mail") : convOnly ? TX("chat.chip.this_conv") : owner;
  ob.hidden = !(sel && owner); ob.textContent = owner;
  wb.hidden = !wsel;
  if (wsel) { const { model: wbase, thinking: wlevel } = splitModelSel(wsel); wb.textContent = wlevel ? TX("chat.chip.sub_level", { model: modelChipText(wbase), level: thinkKo(wlevel) }) : TX("chat.chip.sub", { model: modelChipText(wbase) }); wb.title = TX("chat.chip.sub_title"); }
  // model and effort are separate chips, each with its own popover
  const { model: base, thinking: level } = splitModelSel(sel), eb = k.effort;
  mb.hidden = !sel; eb.hidden = !level;
  if (sel) prefetchTV();
  if (sel) { const nm = modelChipText(base); mb.textContent = nm; mb.title = TX("chat.chip.model_title", { owner: chipOwner, name: `${nm}${base && base !== nm ? ` (${base})` : ""}` }); }
  if (level) { eb.textContent = thinkKo(level); eb.title = TX("chat.chip.effort_title", { owner: chipOwner, level: thinkKo(level) }); }
  const keyed = !!(orchT ? S && S.orchestrator && S.orchestrator.key_fallback : lane && lane.key_fallback);
  k.api.hidden = !keyed;
  const fbc = k.fb, fb = live && live.fallback;
  fbc.hidden = !fb;
  if (fb) { fbc.textContent = fbTagText(fb); fbc.title = TX("chat.chip.fallback_title", { owner, model: selText(live.conf) }); }
  k.bar.classList.toggle("api", keyed);
  const b = k.ring, p = ctxSession(t);
  // A parked conversation keeps its last figure; a session with no figure yet has no chip.
  b.hidden = !(p && (p.kind === "conversation" ? p.tokens > 0 : p.running && p.tokens != null));
  if (b.hidden) return;
  const pct = p.percent != null ? Math.min(100, Math.max(0, p.percent)) : 0;
  const who = isModelT(t) ? chipOwner : isConvT(t) ? TX("chat.chip.this_conv") : owner;
  const label = (p.percent != null ? TX("chat.ctx.label_pct", { who, pct: Math.round(p.percent), used: kfmt(p.tokens), win: kfmt(p.window) }) : TX("chat.ctx.label_tok", { who, tokens: kfmt(p.tokens) })) + (p.running ? "" : ` · ${TX("chat.ctx.idle_note")}`);
  b.title = label; b.setAttribute("aria-label", label);
  b.textContent = p.percent != null ? TX("chat.ctx.chip_pct", { pct: Math.round(p.percent) }) : TX("chat.ctx.chip_tok", { tokens: kfmt(p.tokens) });
  b.classList.toggle("warn", pct >= 80);
}
function realChips() { return { own: $("#c-own"), model: $("#c-model"), effort: $("#c-effort"), worker: $("#c-worker"), ring: $("#ctx-ring"), api: $("#c-api"), fb: $("#c-fb"), bar: $("#cbar") }; }
function renderCtxRing() { paintChips(target, realChips()); paneStrips(); if (typeof cpcPaint === "function") cpcPaint(); }
/* ---------- composer chips: model / effort / context of the current target (GET/PUT /api/target) ---------- */
// The chips are quick switches; the last row of each opens the 모델 · 폴백 screen at this target (fallback order lives there).
const MODELS_LINK = { value: "__models", label: TX("chat.models.link"), sub: TX("chat.models.link_sub") };
const targetParam = () => isLaneT(target) || isModelT(target) ? target : "main";
// The context ring and its 압축 stay on the session they read; the hub maps the target to it (hub/control.ts convOf).
const ctxParam = () => target;
// A project or mail conversation's way back: the first row of its menus, checked while it made no choice (T.own is absent elsewhere).
const INHERIT = "__inherit";
const inheritRow = T => T.own === undefined ? [] : [{ value: INHERIT, label: T.inherited_kind ? isQuickT(targetParam()) ? TX("chat.inherit.quick") : TX("chat.inherit.mail") : TX("chat.inherit.main"), sub: selText(T.inherited) }];
const chipValue = (T, v) => T.own === false ? INHERIT : v;
// GET /api/target per target, kept so a chip opens its menu at once; the server builds it from the CLI model list, which is slow while cold.
// The first click used to wait for that response (owner 2026-10-22: first click on the model/effort chip felt slow).
const TV = new Map(), TV_BUSY = new Set();
// A mail with a default model has no entry in the model list until its session exists (20-models.js liveModel reads this view), so its chip is drawn again.
async function fetchTV(k) { const T = await api(`/api/target?target=${enc(k)}`); capSet(TV, k, T); if ((isMailT(k) || isQuickT(k)) && T.inherited_kind) renderCtxRing(); return T; }
// Fills the cache at idle once the chips render, so even the first click finds it.
function prefetchTV() {
  const k = targetParam();
  if (TV.has(k) || TV_BUSY.has(k)) return;
  TV_BUSY.add(k);
  (window.requestIdleCallback || (f => setTimeout(f, 300)))(() => fetchTV(k).catch(() => {}).finally(() => TV_BUSY.delete(k)), { timeout: 3000 });
}
// Opens a chip menu from the cached view without waiting, then refetches; the menu is rebuilt only when the fresh view differs.
async function chipMenu(anchor, build) {
  const k = targetParam(), hit = TV.get(k);
  if (!hit) {
    const g = menuGuard(anchor);
    try {
      const T = await fetchTV(k);
      if (g.ok() && targetParam() === k) build(T);
    } finally { g.done(); }
    return;
  }
  build(hit);
  const sig = T => JSON.stringify([T.model, T.thinking, T.runs_as, T.own, T.inherited, T.models.map(m => m.selector), (T.worker_models || []).map(m => m.selector)]);
  fetchTV(k).then(T => { if (openMenu && openMenu.anchor === anchor && targetParam() === k && sig(T) !== sig(hit)) { closeMenu(false); build(T); } }).catch(() => {});
}
async function targetChange(title, change, label, t = targetParam()) {
  const body = { target: t, ...change };
  let r;
  try {
    try { r = await api("/api/target", "PUT", body); }
    catch (e) {
      const d = e.data || e.body;
      if (d && d.verify_required && d.runtime && typeof mrOpenFlow === "function") {
        if ((!M || !Array.isArray(M.runtimes) || !M.runtimes.some(x => x.id === d.runtime)) && typeof loadModels === "function") await loadModels(true);
        toast(e.message || TX("settings.mr.rt_warn_verify", { rt: typeof mrRuntimeLabel === "function" ? mrRuntimeLabel(d.runtime) : d.runtime }), true);
        mrOpenFlow(d.runtime);
        return;
      }
      if (!(d && d.requires_force)) throw e;
      if (!await ask(title, TX("chat.ctx.recache", { tokens: num(d.context_tokens), label }), TX("chat.ctx.apply"))) return;
      r = await api("/api/target", "PUT", { ...body, force: true });
    }
  } catch (e) {
    toast(e.message || TX("settings.save_failed"), true);
    return;
  }
  toast(change.compact ? (r.compaction === "queued" ? TX("chat.ctx.compact_later") : TX("chat.ctx.compact_started")) : (applyKo[r.applied] || TX("chat.ctx.applied")));
  TV.delete(body.target);
  await Promise.all([loadModels(true), loadContext(true), fetchTV(body.target).catch(() => {})]); refreshState();
}
const followsMain = () => isConvT(target) && !isModelT(target);
$("#c-model").onclick = ev => busy(null, () => {
  if (followsMain()) return;
  const anchor = ev.currentTarget;
  return chipMenu(anchor, T => {
    const cur = targetCurModel(T), name = targetName(target), items = [...inheritRow(T), ...modelPickItems(T.models, cur.model), MODELS_LINK];
    showMenu(anchor, items, { value: chipValue(T, cur.model), onPick: v => v === MODELS_LINK.value ? openModels(T.key) : busy(null, () => targetChange(name, v === INHERIT ? { inherit: true } : { model: v }, `${modelName(cur.model)} → ${v === INHERIT ? selText(T.inherited) : modelName(v)}`)) });
  });
});
// A session's subagent model: the same model list, saved as the lane's worker_model (its effort is kept).
$("#c-worker").onclick = ev => busy(null, () => {
  const anchor = ev.currentTarget, lane = S && S.lanes.find(x => x.name === laneOf(target));
  const [base, level] = String((lane && lane.worker_model) || "").split(":");
  return chipMenu(anchor, T => showMenu(anchor, modelPickItems(T.worker_models || T.models, base), { value: base, onPick: v => busy(null, () => targetChange(targetName(target), { worker_model: level ? `${v}:${level}` : v }, base ? TX("chat.chip.sub_change", { from: modelName(base), to: modelName(v) }) : TX("chat.chip.sub", { model: modelName(v) }))) }));
});
// Effort only: the levels this target's model accepts (04-state.js effortItems), the model is never touched.
$("#c-effort").onclick = ev => busy(null, () => {
  if (followsMain()) return;
  const anchor = ev.currentTarget;
  return chipMenu(anchor, T => {
    const cur = targetCurModel(T), name = targetName(target);
    showMenu(anchor, [...inheritRow(T), { header: TX("common.reasoning") }, ...effortItems(cur.model, cur.thinking), MODELS_LINK], { value: chipValue(T, cur.thinking), onPick: v => v === MODELS_LINK.value ? openModels(T.key) : busy(null, () => targetChange(name, v === INHERIT ? { inherit: true } : cur.model !== T.model ? { model: cur.model, thinking: v } : { thinking: v }, v === INHERIT ? modelName(cur.model) : TX("chat.chip.effort_change", { model: modelName(cur.model), from: thinkKo(cur.thinking), to: thinkKo(v) }))) });
  });
});
$("#ctx-ring").setAttribute("aria-haspopup", "listbox");
$("#ctx-ring").onclick = ev => {
  const anchor = ev.currentTarget, g = menuGuard(anchor);
  return busy(null, async () => {
    try {
      const T = await api(`/api/target?target=${enc(ctxParam())}`), c = T.context || {};
      if (!g.ok()) return;
      const inFlight = c.compaction && (c.compaction.state === "queued" || c.compaction.state === "compacting");
      const items = [{ header: c.percent != null ? TX("chat.ctx.head_pct", { pct: Math.round(c.percent), used: kfmt(c.tokens), win: kfmt(c.window) }) : TX("chat.ctx.head_tok", { tokens: kfmt(c.tokens || 0) }) }];
      if (T.running && !inFlight) items.push({ value: "compact", label: TX("chat.ctx.compact_now"), sub: T.busy ? TX("chat.ctx.compact_later") : TX("chat.ctx.recache_once") });
      else if (inFlight) items.push({ value: "none", label: TX("chat.ctx.compacting") });
      else items.push({ value: "none", label: TX("chat.ctx.resting"), sub: TX("chat.ctx.resting_sub") });
      items.push({ value: "open", label: TX("chat.ctx.open") });
      showMenu(anchor, items, { onPick: v => v === "open" ? go("context") : v === "compact" ? busy(null, () => targetChange(targetName(target), { compact: true }, "", ctxParam())) : null });
    } finally { g.done(); }
  });
};
// 시제품 .cmp의 모양 (proto.css "/* composer *\/"): 첨부(+)는 글 상자의 왼쪽, 모델·컨텍스트 칩은 상자 아래 힌트 줄에 서요.
// 칩을 폼 밖으로 옮겨도 각 칩의 클릭은 그대로예요 (이벤트는 요소에 붙어 있어요).
$("#send").insertBefore($("#c-attach"), $("#text"));
$("#send").after($("#cbar"));
