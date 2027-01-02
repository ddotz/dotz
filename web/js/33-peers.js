/* ---------- computers: switch between this owner's gateways (맥북, 맥미니) ---------- */
// Data: GET /api/peers (hub/peers.ts) -> [{name, url, self, online, unread?, need?, via?}]. A row with key and via (hub/messenger.ts relay, today "jandi") is a computer reached only through that messenger: picking it keeps this app's chat view and only changes the transport (42-relay-chat.js); its url is only a unique string. `public: true`: the computer has a public address and opens as its own web app.
// With 2 or more the bot name opens the switch sheet (owner 2026-11-04: one row, no separate computer row): the logo + name + one chevron at the top left on a wide screen, the page title on the
// phone (there the brand is hidden; on 홈 the title is the bot name). A small dot says another computer has something unread (warn: a question waits): at the chevron's bottom right on a wide
// screen, at the name's bottom right on the phone. The computer in use is named in the sheet, with its check.
// The sheet is one row per computer: name, its own dot, and ✓ / 연결됨 / 연결 안 됨. An offline computer stays listed, greyed; choosing it says it cannot connect. Choosing one opens that computer's own address (its own PWA, login and push).
// The last list that arrived is kept in localStorage and drawn at once: coming back from the other computer the page starts from the service worker's
// cached shell before the phone's network is up, and a first /api/peers that failed left the switcher off until the next minute. A failed fetch is retried within seconds.
// One order on every computer: each gateway lists itself first, so "the one after me" from its own list sent A to B and B back to A
// with three or more (owner 2026-10-31). The list is ordered by address (unique and the same everywhere), for the sheet and Ctrl+` alike.
function prOrder(list) { return [...list].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0)); }
const prCached = () => { const l = lsJson("dotz-peers", []); return Array.isArray(l) ? prOrder(l.filter(p => p && typeof p.name === "string" && typeof p.url === "string")) : []; };
const PR = { list: prCached(), fleet: null, node: null, ov: null, opener: null, tries: 0, timer: 0, fresh: false };
const PR_RETRY_MS = [2000, 5000, 15000];
const prSelf = () => PR.list.find(p => p.self);
const prOthers = () => PR.list.filter(p => !p.self);
/** The computer to switch to when this one is down: a relay row needs this gateway and a public row opens its own app, so only a direct one counts. */
const prFailover = () => prOthers().find(p => !p.via && !p.public);
const prText = p => [p.need > 0 ? TX("misc.pr.need", { n: p.need }) : "", p.unread > 0 ? TX("misc.pr.unread", { n: p.unread }) : ""].filter(Boolean).join(" · ");

async function prLoad() {
  try {
    const r = await api("/api/peers"); PR.list = Array.isArray(r) ? prOrder(r) : []; PR.tries = 0; PR.fresh = true;
    for (const wake of PR_WAIT.splice(0)) wake();
    try { localStorage.setItem("dotz-peers", JSON.stringify(PR.list.map(({ name, url, self, online, via, key, note, public: open }) => ({ name, url, self, online, via, key, note, public: open })))); } catch {}
  } catch {
    clearTimeout(PR.timer);
    if (PR.tries < PR_RETRY_MS.length) PR.timer = setTimeout(prLoad, PR_RETRY_MS[PR.tries++]);
    return;
  }
  prPaint();
  if (typeof paintPause === "function") paintPause();   // the pause line names this computer, which the list gives
}

const PR_FRESH_MS = 8000;
const PR_WAIT = [];
const prFresh = () => (PR.fresh ? Promise.resolve() : new Promise(res => { PR_WAIT.push(res); setTimeout(res, PR_FRESH_MS); }));
const prSameOrigin = (a, b) => { try { return new URL(a).origin === new URL(b).origin; } catch { return a === b; } };
async function prHandOver(addr, pressed = false) {
  await prFresh();
  history.replaceState(history.state, "", location.pathname + location.hash);
  const p = prOthers().find(x => prSameOrigin(x.url, addr.pc));
  if (!p) { toast(TX("misc.pr.not_found"), true); return { reason: "unknown-computer" }; }
  if (!p.online && !selfDown) { toast(TX("misc.pr.cant_reach", { name: p.name }), true); return { reason: "refused" }; }
  const q = new URLSearchParams(p.public ? {} : { did: DEVICE_ID });
  for (const [k, v] of [["m", addr.at], ["i", addr.nid], ["n", addr.dec]]) if (v) q.set(k, v);
  if (!pressed) q.set("hop", "1");
  return { reason: "handed-over", href: `${p.url}/?${q}${addr.hash}` };
}

// Frames this gateway forwards from the other computers' event streams (hub/peer-stream.ts), so the page hears them without leaving its own origin:
// peer_counts updates that computer's numbers (and the bot name's dot) at once; peer_notice is a new notice there. It toasts (tap = that computer, at the item, like a
// push tap) only in 모니터링 and while this page is visible: a hidden page gets the push instead, and the hub quiets the push while the page is open (hub/push.ts presence).
const prSeen = new Set();
// A conversation of the other computer this page just acted in (a draft sent, fixed or dropped through it): what that computer says about it next is
// already in front of the owner, so it does not toast here (owner 2026-10-28: a mail sent from 맥북 still raised 맥미니 toasts).
const PR_ACTED = new Map(), PR_ACTED_MS = 5 * 60_000;
const prActed = t => { if (t) PR_ACTED.set(t, Date.now()); };
// The open conversation counts only when it is the other computer's one open in 모니터링 (names repeat across computers: "main" is on both).
const prQuiet = t => !!t && (Date.now() - (PR_ACTED.get(t) || 0) < PR_ACTED_MS || (t === monCtx && typeof pqPc === "function" && !!pqPc(t)));
function prLive(e) {
  if (e.kind === "peer_notice_done") {   // answered or read over there: its toast here goes away
    for (const s of document.querySelectorAll(".snack[data-peer-nid]")) if ((e.ids || []).includes(s.dataset.peerNid)) s.remove();
    return;
  }
  if (current === "monitoring" || current === "home" || monCtx) pqSoon();   // the snapshot is read by 모니터링 and 홈
  else if (typeof pqDirty === "function") pqDirty();   // mark stale so opening 모니터링/홈 reads fresh peer state immediately
  const p = PR.list.find(x => !x.self && x.url === (e.kind === "peer_counts" ? e.url : e.peer && e.peer.url));
  if (e.kind === "peer_counts") {
    if (!p) return;
    p.online = e.online !== false; p.unread = e.unread; p.need = e.need;
    prPaint();
    return;
  }
  // Outside 모니터링 each tab is this computer's alone (owner 2026-10-31): there the bot name's dot (peer_counts above) is the only sign.
  if (!p || document.hidden || prQuiet(e.to) || (current !== "monitoring" && !monCtx)) return;
  const key = `${p.url}|${e.key || e.id}`;
  if (prSeen.has(key)) return;
  prSeen.add(key);
  p.online = true;
  const ask = e.notice === "decision" || e.tone === "ask";
  const text = e.title ? (ask ? TX("misc.pr.ask_title", { title: e.title }) : e.title) : ask ? TX("misc.pr.ask") : TX("misc.pr.new_alert");
  toast(`${p.name} · ${text}`, false, { label: TX("misc.open"), onclick: () => prOpenItem(p, e.id) }, 8000);
  const s = document.querySelector(".snack:last-of-type");
  if (s) s.dataset.peerNid = String(e.id);
}
function prOpenItem(p, id) { pushLand({ pc: p.url, hash: "", at: "", nid: "", dec: String(id) }, { pressed: true }); }

const prTrig = () => !!prSelf() && PR.list.length >= 2;
const prBrandTrig = () => !!prSelf() && PR.list.length >= 1;
// The phone's bottom tab bar carries the same dot on its Home icon, from the same "more" / "need" as the bot name's (the page title's dot is gone on a conversation and on
// every other tab it is only at the top); a wide screen hides it (the brand row has the dot there).
function prHomeDot(more, need) {
  const d = $("#nav-pc");
  if (!d) return;
  d.hidden = !more; d.classList.toggle("p-need", need);
  d.parentElement.setAttribute("aria-label", more ? TX("misc.pr.home_more") : TX("common.home"));
}
function prPaint() {
  relayNames();
  relayPaint();   // a chat opened by address before the list came: the note line and the title wait for its names
  const me = prSelf(), on = prTrig(), brandOn = prBrandTrig(), chev = $("#brand-c"), names = [chev, $("#title")], brand = $("#brand"), title = $("#title");
  $("#appbar").classList.toggle("hasp", on);
  chev.hidden = !brandOn;
  if (!brandOn) {
    for (const n of names) n.classList.remove("pdot", "p-need");
    prHomeDot(false, false);
    brand.setAttribute("aria-label", TX("shell.aria.home")); brand.title = TX("shell.aria.home"); brand.removeAttribute("aria-haspopup"); brand.removeAttribute("aria-expanded");
    title.removeAttribute("tabindex"); title.removeAttribute("aria-haspopup");
    prClose(false); cpcPaint(); return;
  }
  // The TLS handshake to the other computer is paid now, not when the owner taps it.
  for (const p of prOthers()) if (p.online && !p.via && !document.head.querySelector(`link[rel=preconnect][href="${p.url}"]`)) document.head.append(el("link", { rel: "preconnect", href: p.url }));
  const others = prOthers(), more = on && others.some(p => p.unread > 0 || p.need > 0), need = on && others.some(p => p.need > 0);
  if (typeof APP_CHUNKS_READY !== "undefined" && !APP_CHUNKS_READY.has("shell-remote") && others.some(p => p.online && !p.via && !p.public)) loadChunk("shell-remote").catch(() => { /* optional prewarm */ });
  for (const n of names) { n.classList.toggle("pdot", more); n.classList.toggle("p-need", need); }
  prHomeDot(more, need);
  const label = TX(more ? "misc.pr.switch_more" : "misc.pr.switch", { name: relayCur() ? targetName(relayCur()) : me.name });
  brand.setAttribute("aria-label", label); brand.setAttribute("aria-haspopup", "menu"); brand.setAttribute("aria-expanded", String(!!PR.node));
  brand.title = on ? TX("misc.pr.switch_tip", { key: prKeyHint }) : label;
  if (on) { title.tabIndex = 0; title.setAttribute("aria-haspopup", "dialog"); }
  else { title.removeAttribute("tabindex"); title.removeAttribute("aria-haspopup"); }
  cpcPaint();
  if (PR.node) prSheet();
}

// The same screen on the other computer where it makes sense: the page (home, sessions, settings...) but not a conversation, whose name exists only here.
function prUrl(p, extra = "") {
  const v = parseHash().view;
  return `${p.url}/${extra}${v && v !== "chat" && views.includes(v) ? `#${v}` : ""}`;
}
// The installed app (iPhone / Android home-screen app) cannot leave its own address: the phone opens any other origin in a browser view
// with its own bar, outside the app, and the layout breaks. So there the other computer opens inside this app, in a full-screen frame
// (same tailnet login, no cookies involved); the back gesture or picking this computer again closes it. A browser tab keeps going to
// the other address as before (its own tab, login and push).
const PR_EMBED = () => typeof isStandalone === "function" && isStandalone() && window.top === window.self;
const prEmbedded = window.top !== window.self;
const PRF = { node: null, ov: null };
function prGo(href, auto = false) {
  if (!PR_EMBED()) { if (auto) location.replace(href); else location.href = href; return; }
  const fresh = !PRF.node;
  if (fresh) {
    const shut = el("button", { class: "ib pr-frame-x", type: "button", "aria-label": TX("common.close"), onclick: () => prFrameClose() }, icon("close"));
    PRF.node = el("div", { class: "pr-frame" }, el("iframe", { title: TX("misc.pr.other"), allow: "clipboard-write; fullscreen" }), auto ? shut : null);
  }
  PRF.node.firstElementChild.src = href;
  if (!fresh) return;
  document.body.append(PRF.node);
  if (!auto) PRF.ov = ovOpen(() => prFrameClose(false));
}
function prFrameClose(viaHistory = true) {
  if (!PRF.node) return;
  PRF.node.remove(); PRF.node = null;
  if (viaHistory && PRF.ov) ovDone(PRF.ov);
  PRF.ov = null;
  prLoad();
}
// From the computer opened in the frame: its own switcher asks this app to change the frame or close it. Only computers in this
// gateway's own list are followed (never a free URL).
window.addEventListener("message", ev => {
  const d = ev.data || {};
  if (!PRF.node || d.dotz !== "peer-pick" || typeof d.url !== "string") return;
  if (!PR.list.some(p => p.url === ev.origin)) return;
  const p = PR.list.find(x => x.url === d.url);
  if (!p) return;
  if (p.self) prFrameClose(); else prGo(prUrl(p, `?did=${enc(DEVICE_ID)}`));
});

function prPick(p, o = {}) {
  // a computer reached only through a messenger has no gateway of its own: this app's chat view stays and talks to it (42-relay-chat.js)
  if (isRelayRow(p)) { prClose(false); relayEnter(p); return; }
  // inside another computer's app frame: the app around it does the switch (back to itself, or to a third computer)
  if (prEmbedded && !p.self && !p.public) { prClose(false); window.parent.postMessage({ dotz: "peer-pick", url: p.url }, "*"); return; }
  if (p.self) { prClose(); if (isRelayT(target)) relayLeave(); return; }
  // the online flags come from this computer's gateway: while it is unreachable they are stale, so the switch is tried anyway
  if (!p.online && !selfDown) { toast(TX("misc.pr.cant_reach", { name: p.name }), true); return; }
  if (!o.quiet) toast(TX("misc.pr.going", { name: p.name }));
  prClose(false);
  // a public address is the real web app there (its own login, no device id to hand over): the installed app opens it in the browser, never in the frame
  if (p.public) { const href = prUrl(p); if (PR_EMBED() || prEmbedded) window.open(href, "_blank", "noopener"); else prGo(href); return; }
  prGo(prUrl(p, `?did=${enc(DEVICE_ID)}${o.auto ? "&auto=1" : ""}`));   // the device id goes along: the push subscriptions on both computers become one device
}

// 지우기: an offline computer that paired with this one can be forgotten (DELETE /api/peers); an online, relay or public row never gets the button.
function prForgetBtn(p, off) {
  if (!off || p.via || p.public) return null;
  return el("button", { type: "button", class: "btn tonal inrow pr-forget", text: TX("misc.pr.remove"), "aria-label": TX("misc.pr.remove_title", { name: p.name }), onclick: async () => {
    if (!await ask(TX("misc.pr.remove_title", { name: p.name }), TX("misc.pr.remove_body"), TX("misc.pr.remove"), true)) return;
    try { await api(`/api/peers?url=${enc(p.url)}`, "DELETE"); toast(TX("misc.pr.removed", { name: p.name })); } catch (e) { toast(TX("misc.pr.remove_failed", { name: p.name }), true); }
    prLoad();
  } });
}

// Fleet (hub/fleet.ts): what each computer is doing, read only while the sheet opens. A row the list has no state for (an older gateway, a relay row) keeps the plain pill.
const PR_FLEET_TONE = { idle: "ok", busy: "pri", full: "warn", offline: "off" };
const prFleetWord = state => ({ idle: TX("misc.pr.fleet.idle"), busy: TX("misc.pr.fleet.busy"), full: TX("misc.pr.fleet.full"), offline: TX("misc.pr.fleet.offline") })[state] || TX("misc.pr.fleet.offline");
const prFleetNow = p => (Array.isArray(PR.fleet) && !selfDown && !isRelayRow(p) ? PR.fleet.find(f => (p.self ? f.self : f.url === p.url) && !f.legacy) : undefined);
// The quiet line: what runs there, then what this computer sent there (hub/fleet.ts `sent`), each title once.
function prFleetLine(f) {
  const l = f.load;
  const titles = [...new Set([...(l ? l.running : []), ...(f.sent || [])].map(r => r.title).filter(Boolean))];
  return [l && f.state === "full" && l.paused ? TX("misc.pr.fleet.limit") : "", titles.join(", ")].filter(Boolean).join(" · ");
}
async function prFleetLoad() {
  try { const r = await api("/api/fleet"); PR.fleet = Array.isArray(r) ? r : null; } catch { return; /* the sheet keeps the plain connected / not connected pills */ }
  if (PR.node) prSheet();
}

// The computer chip of the main chat's composer: which computer the next new work starts on. It shows this computer until the owner picks another
// from the menu (state words from /api/fleet, read when the menu opens); the pick goes out with the next main-chat message only (14-slash-commands.js sendChat).
const CPC = { name: "" };
const cpcShown = () => target === MAIN && PR.list.length >= 2;
function cpcPaint() {
  const b = $("#c-pc");
  b.hidden = !cpcShown();
  if (b.hidden) return;
  if (CPC.name && !prOthers().some(p => p.name === CPC.name)) CPC.name = "";
  b.textContent = CPC.name || TX("chat.chip.pc_here");
  b.title = TX("chat.chip.pc_title", { name: b.textContent });
}
function cpcPick(name) { CPC.name = name; cpcPaint(); }
const cpcTake = () => { const name = target === MAIN ? CPC.name : ""; return name ? { computer: name } : {}; };

function prSheet() {
  const anch = PR.node.classList.contains("anch");
  const rows = PR.list.map(p => {
    // while this computer's gateway is unreachable the other rows' flags are stale: "확인 못 함", still selectable (prPick tries anyway)
    const here = relayCur() ? isRelayRow(p) && relayCur() === relayTargetOf(p) : p.self;
    const off = !p.self && !p.online && !selfDown, alert = !p.self && (p.unread > 0 || p.need > 0);
    const fl = prFleetNow(p), up = p.self ? !selfDown : p.online && !selfDown;
    const st = fl ? prFleetWord(fl.state) : p.self ? (selfDown ? TX("settings.prov.not_connected") : "") : selfDown ? TX("misc.pr.unchecked") : p.online ? TX("connect.state.on") : TX("settings.prov.not_connected");
    const bad = !fl && !alert && !isRelayRow(p) && (st === TX("settings.prov.not_connected") || st === TX("misc.pr.unchecked"));
    const sub = fl ? [alert ? prText(p) : "", prFleetLine(fl) || (p.self ? TX("misc.pr.current") : "")].filter(Boolean).join(" · ") : p.self ? (bad ? TX("misc.pr.current") : st || TX("misc.pr.current")) : isRelayRow(p) ? [p.note, p.online ? "" : st].filter(Boolean).join(" · ") : alert ? prText(p) : bad ? "" : st;
    const relayEnd = !anch && isRelayRow(p) && !here && p.online ? el("span", { class: "pr-relay ok" }, el("span", { class: "pr-dot ok", "aria-hidden": "true" }), el("span", { text: TX("misc.pr.relay") })) : null;
    const end = anch
      ? [fl ? el("span", { class: `tag ${PR_FLEET_TONE[fl.state] || "off"}`, text: st }) : null,
          bad ? el("span", { class: "tag off", text: st }) : alert ? el("span", { class: `pr-n${p.need > 0 ? " need" : ""}`, text: String((p.need || 0) + (p.unread || 0)) }) : null,
          !fl && !bad ? el("span", { class: `pr-dot${up ? " ok" : ""}`, "aria-hidden": "true" }) : null]
      : [fl ? el("span", { class: `tag ${PR_FLEET_TONE[fl.state] || "off"}`, text: st }) : null,
          bad ? el("span", { class: "tag off", text: st }) : alert ? el("span", { class: `pr-n${p.need > 0 ? " need" : ""}`, text: String((p.need || 0) + (p.unread || 0)) }) : here ? icon("check", "pr-ck") : relayEnd];
    const row = el("button", { type: "button", class: `pr-row tap-btn${here ? " on" : ""}${off ? " off" : ""}`, role: anch ? "menuitemradio" : null, "aria-checked": anch ? String(here) : null, "aria-current": here ? "true" : null, "aria-disabled": off ? "true" : null,
      "aria-label": [p.name, here ? TX("misc.pr.here") : "", st, alert ? prText(p) : ""].filter(Boolean).join(", "), onclick: () => prPick(p) },
      el("span", { class: "pr-tx" }, el("span", { class: "pr-t", text: p.name }), sub ? el("span", { class: "pr-sub", text: sub }) : null),
      ...end);
    const screen = dskRowBtn(p) || prForgetBtn(p, off);
    return screen ? el("div", { class: "pr-line" }, row, screen) : row;
  });
  const goManage = () => { prClose(false); go("monitoring"); };
  if (anch) {
    const manage = el("button", { type: "button", class: "pr-row pr-manage tap-btn", role: "menuitem", onclick: goManage }, el("span", { class: "pr-t", text: TX("misc.pr.manage") }), icon("chev", "pr-mchev"));
    clear(PR.node.firstElementChild).append(el("div", { class: "pr-list" }, rows), el("div", { class: "pr-sep", role: "separator" }), manage);
    return;
  }
  const head = el("div", { class: "pr-hd" },
    el("h2", { class: "pr-title", id: "pr-t", text: TX("misc.pr.mine") }),
    el("button", { type: "button", class: "ib tap-btn pr-x", "aria-label": TX("common.close"), onclick: () => prClose() }, icon("close")));
  const manage = el("button", { type: "button", class: "pr-row pr-manage pr-manage-btn tap-btn", onclick: goManage }, el("span", { text: TX("misc.pr.manage") }), icon("chev", "pr-mchev"));
  clear(PR.node.firstElementChild).append(el("div", { class: "pr-grab", "aria-hidden": "true" }), head, el("div", { class: "pr-list" }, rows), manage);
}

function prKey(ev) {
  if (!PR.node) return;
  if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); prClose(); return; }
  if (ev.key !== "Tab") return;
  const f = [...PR.node.querySelectorAll("button:not([disabled])")];
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1], at = document.activeElement;
  if (!PR.node.contains(at)) { ev.preventDefault(); first.focus(); }
  else if (ev.shiftKey && at === first) { ev.preventDefault(); last.focus(); }
  else if (!ev.shiftKey && at === last) { ev.preventDefault(); first.focus(); }
}

function prOpen() {
  if (PR.node) return;
  PR.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  PR.node = el("div", { class: "ds-bd pr-bd", onpointerdown: ev => { if (ev.target === PR.node) prClose(); } }, el("div", { class: "ds-sheet pr-sheet", role: "dialog", "aria-modal": "true", "aria-labelledby": "pr-t" }));
  document.body.append(PR.node);
  // On the phone the tab bar stays free below the sheet, so tapping 홈 again (homeTabTap) can close it, as the 채팅 tab does with its list.
  const nr = $("#nav").getBoundingClientRect();
  if (nr.top > innerHeight / 2 && nr.height < innerHeight / 4) PR.node.style.bottom = `${Math.max(0, innerHeight - nr.top)}px`;
  // With the top bar's brand trigger on screen the switcher opens under it as a popover (no scrim); the phone keeps its bottom sheet.
  const brand = $("#brand");
  if (brand.offsetParent) {
    const r = brand.getBoundingClientRect(), sh = PR.node.firstElementChild;
    PR.node.classList.add("anch");
    sh.setAttribute("role", "menu"); sh.removeAttribute("aria-modal"); sh.removeAttribute("aria-labelledby");
    sh.style.left = `${Math.max(12, Math.round(r.left))}px`; sh.style.top = `${Math.round(r.bottom + 4)}px`;
  }
  brand.setAttribute("aria-expanded", "true");
  $("#appbar").classList.add("pr-open");
  PR.ov = ovOpen(() => prClose(false));
  document.addEventListener("keydown", prKey, true);
  prSheet();
  // the desktop popover fades in under its trigger (150ms); the phone sheet uses the sheet motion
  if (PR.node.classList.contains("anch")) motionIn(PR.node.firstElementChild, "top", M_MS.fast); else motionSheet(PR.node.firstElementChild, PR.node);
  const cur = PR.node.querySelector(".pr-row.on") || PR.node.querySelector(".pr-row");
  if (cur) cur.focus({ preventScroll: true });
  prLoad();
  prFleetLoad();
}

function prClose(restore = true) {
  if (!PR.node) return;
  const gone = PR.node; PR.node = null;
  $("#brand").setAttribute("aria-expanded", "false");
  $("#appbar").classList.remove("pr-open");
  gone.style.pointerEvents = "none"; motionSheetOut(gone).then(() => gone.remove());
  ovDone(PR.ov); PR.ov = null;
  document.removeEventListener("keydown", prKey, true);
  if (restore && PR.opener && PR.opener.isConnected) PR.opener.focus({ preventScroll: true });
  PR.opener = null;
}

// This computer's own name (settings -> 이 컴퓨터 이름): GET/PUT /api/machine -> {name, custom, default}; empty = the hostname-derived default.
// The other computers read it from this gateway's public /api/peer-info, so a rename shows up on their switcher within a minute.
const MN = { info: null };
let mnFlight = null;
function mnLoad() { return mnFlight || (mnFlight = mnFetch().finally(() => { mnFlight = null; })); }
async function mnFetch() {
  try { MN.info = await api("/api/machine"); } catch { return; }
  if (current === "settings") renderSettings();
}
function mnDialog() {
  const i = MN.info;
  const inp = el("input", { class: "fi", type: "text", value: i.custom || "", maxlength: "24", autocomplete: "off", placeholder: i.default, "aria-label": TX("misc.pr.name_aria") });
  const save = (v, msg) => (btn, close) => busy(btn, async () => { MN.info = await api("/api/machine", "PUT", { name: v }); close(); toast(msg); prLoad(); renderSettings(); });
  const d = dialog({ title: TX("misc.pr.this_name"), mid: true, body: el("div", { class: "col" }, inp), actions: [
    i.custom ? { label: TX("misc.pr.name_default"), kind: "text", onclick: (c, b) => save("", TX("misc.pr.name_reset"))(b, c) } : null,
    { label: TX("common.save"), kind: "pri", onclick: (c, b) => save(inp.value.trim(), TX("misc.pr.name_saved"))(b, c) }].filter(Boolean) });
  inp.addEventListener("keydown", ev => { if (plainEnter(ev)) { ev.preventDefault(); d.node.querySelector(".dact .btn:last-child").click(); } });
  inp.focus();
}
const mnRow = () => MN.info && el("button", { class: "li tap", type: "button", onclick: mnDialog },
  el("span", { class: "lead" }, icon("term")),
  el("span", { class: "tx" }, el("div", { class: "hd", text: TX("misc.pr.this_name") }), MN.info.name ? el("div", { class: "sup", text: MN.info.name }) : null),
  el("span", { class: "li-end" }, icon("chev", "chev")));
mnLoad();

$("#brand").append(el("span", { class: "brand-c", id: "brand-c", hidden: true }, icon("drop")));
$("#brand").onclick = () => (prBrandTrig() ? (PR.node ? prClose() : prOpen()) : (histTab(), go("home")));
function cpcMenuItems() {
  const rows = Array.isArray(PR.fleet) && !selfDown ? PR.fleet : PR.list.map(p => ({ name: p.name, self: p.self, online: p.online }));
  return [{ header: TX("chat.chip.pc_head") }, ...rows.map(f => ({ value: f.self ? "" : f.name, label: f.self ? TX("chat.chip.pc_here") : f.name, sub: f.state ? prFleetWord(f.state) : "", off: !f.self && !f.online }))];
}
function cpcMenu(ev) {
  const anchor = ev.currentTarget;
  if (openMenu && openMenu.anchor === anchor) { closeMenu(); return; }
  const cached = Array.isArray(PR.fleet) && PR.fleet.length;
  if (cached) {
    const first = cpcMenuItems(), sig = JSON.stringify(first);
    showMenu(anchor, first, { value: CPC.name, onPick: cpcPick });
    prFleetLoad().then(() => {
      if (!(openMenu && openMenu.anchor === anchor)) return;
      const fresh = cpcMenuItems();
      if (JSON.stringify(fresh) !== sig) { closeMenu(false, true); showMenu(anchor, fresh, { value: CPC.name, onPick: cpcPick }); }
    });
    return;
  }
  const g = menuGuard(anchor);
  return busy(null, async () => {
    try {
      await prFleetLoad();
      if (!g.ok()) return;
      showMenu(anchor, cpcMenuItems(), { value: CPC.name, onPick: cpcPick });
    } finally { g.done(); }
  });
}
$("#c-pc").onclick = cpcMenu;
// The phone's page title, on a page without a back arrow (there the title names the conversation or sub-page and the arrow leads back).
const prTitleTap = () => { if (prTrig() && !$("#appbar").classList.contains("back")) prOpen(); };
$("#title").addEventListener("click", prTitleTap);
$("#title").addEventListener("keydown", ev => { if ((ev.key === "Enter" || ev.key === " ") && !imeKey(ev)) { ev.preventDefault(); prTitleTap(); } });
// ⌘` (Ctrl+` elsewhere) goes straight to the next computer in the sheet's order, wrapping round, skipping ones that are offline, with no sheet;
// with Shift it goes the other way. macOS keeps ⌘` for cycling an app's windows, so Ctrl+` also works on a Mac.
const prKeyHint = isMac ? "⌘` · Ctrl+`" : "Ctrl+`";
function prNext(step = 1) {
  const l = prOrder(PR.list), n = l.length, at = l.findIndex(p => p.self);
  if (n < 2 || at < 0) return false;
  const next = Array.from({ length: n - 1 }, (_, i) => l[(((at + step * (1 + i)) % n) + n) % n]).find(p => p.online || selfDown);
  if (next) prPick(next); else toast(TX("misc.pr.none_reachable"), true);
  return true;
}
document.addEventListener("keydown", ev => {
  if (ev.isComposing || ev.altKey || !(ev.ctrlKey || (isMac && ev.metaKey)) || (ev.code !== "Backquote" && ev.key !== "`" && ev.key !== "~")) return;
  if (document.querySelector("dialog[open]:not([data-leaving])")) return;
  if (prNext(ev.shiftKey ? -1 : 1)) ev.preventDefault();
});
// Tapping 홈 again while on 홈 opens the computer sheet (like the 채팅 tab's re-tap, 04-state.js chatTabTap) and the next tap closes it; with one gateway the tab behaves as before.
const homeTabTap = () => { if (PR.node) prClose(); else if (current === "home" && PR.list.length >= 2) prOpen(); else { histTab(); go("home"); } };
if (PR.list.length) prPaint();
prLoad();
setInterval(() => { if (!document.hidden) prLoad(); }, 60_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) prLoad(); });
