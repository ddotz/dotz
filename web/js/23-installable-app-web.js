/* ---------- installable app + web push (web/sw.js, /api/push in hub/push.ts) ---------- */
const PWA = { reg: null, sub: null, info: null, gw: null, claimed: false };
// Set when the owner turns notifications on here, cleared when he turns them off: a subscription the push service dropped (404/410) is then made again quietly.
const PUSH_ON = "dotz-push-on";
// Set only when the owner turns notifications off here: the installed app otherwise keeps itself subscribed while permission is granted (owner 2026-11-02:
// no manual step), also when it was subscribed before PUSH_ON existed or the platform dropped the subscription (getSubscription() null, 2026-11-03).
const PUSH_OFF = "dotz-push-off";
const pushWanted = () => Boolean(PWA.sub) || localStorage.getItem(PUSH_ON) === "1" || (isStandalone() && localStorage.getItem(PUSH_OFF) !== "1");
const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const pushCapable = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const b64uBytes = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
// Photos shared from the phone's gallery arrive through the service worker (sw.js stashShare) and a redirect to /?shared=1#chat:
// they join the composer like picked files, and any shared text goes into the input box. Nothing is sent.
async function sharedIntake() {
  if (!new URLSearchParams(location.search).has("shared")) return;
  history.replaceState(history.state, "", location.pathname + location.hash);
  if (!("caches" in window)) return;
  try {
    const c = await caches.open("dotz-share");
    const mr = await c.match("/share/meta");
    if (!mr) return;
    const meta = await mr.json(), files = [];
    for (let i = 0; i < meta.n; i++) {
      const r = await c.match(`/share/file/${i}`);
      if (r) files.push(new File([await r.blob()], decodeURIComponent(r.headers.get("X-Name") || ""), { type: r.headers.get("Content-Type") || "" }));
    }
    await caches.delete("dotz-share");
    go("chat");
    if (meta.text) { ta.value = ta.value.trim() ? `${ta.value.replace(/\s+$/, "")}\n${meta.text}` : meta.text; ta.dispatchEvent(new Event("input")); ta.focus(); }
    if (!files.length) return;
    const n = Math.min(files.length, Math.max(0, 10 - ATT.length));
    toast(files.every(f => /^image\//.test(f.type)) ? TX("settings.app.shared_photos", { n }) : TX("settings.app.shared_files", { n }));
    addFiles(files);
  } catch (e) { console.warn("shared files", e); }
}
window.addEventListener("load", sharedIntake);
// a tapped notification asks an open window to show its conversation; listened for as the script runs (not after the page's load
// event) so a tap that lands while the page is still starting is not dropped
// A tap the worker hands an open window says how it got here ({tap}: path, tag) and brings a port: the page answers on it that it got the tap (else sw.js opens the
// address instead), and reports where it landed (POST /api/push/tap, one line in the gateway log).
const pushTapGot = ev => { try { ev.ports[0].postMessage(1); } catch (err) { void err; } };
function pushScreenId() {
  if (current === "chat") return `chat:${target}`;
  if (current === "space") {
    const id = (typeof SP !== "undefined" && SP && SP.cur) || parseHash().t || "";
    return id ? `space:${id}` : "space";
  }
  return current;
}
function pushTapReport(tap, reason) {
  if (!tap || !tap.path) return;
  const screen = pushScreenId();
  fetch("/api/push/tap", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tag: tap.tag || "", path: tap.path, why: tap.why || "", screen, reason: typeof reason === "string" ? reason : "" }), keepalive: true }).catch(e => console.warn("push tap report", e));
}
function pushAddr(href, m = {}) {
  const u = new URL(href, location.href), q = u.searchParams, sp = m.sp || q.get("sp") || "";
  return { pc: q.get("pc") || "", hash: u.hash, at: m.ts || q.get("m") || "", nid: m.nid || q.get("i") || "", dec: m.notice || q.get("n") || "", ...(sp ? { sp } : {}) };
}
async function pushLand(addr, via = {}) {
  const cur = (addr && (addr.at || addr.dec || addr.pc || addr.sp)) ? { ...addr } : null;
  if (cur) pushPendingAddr = cur;
  const done = () => { if (!cur || pushPendingAddr === cur) pushPendingAddr = null; };
  const report = landing => (via.tap ? Promise.resolve(landing).then(r => pushTapReport(via.tap, r), () => pushTapReport(via.tap, "error")) : via.cold ? pushTapCold(landing) : undefined);
  if (addr.pc && addr.pc !== location.origin) {
    const hop = await prHandOver(addr, !!via.pressed);
    done();
    await report(hop.reason);
    if (hop.href) prGo(hop.href, !via.pressed);
    return hop.reason;
  }
  const landing = pushHere(addr, !!via.cold);
  Promise.resolve(landing).finally(done);
  report(landing);
  return landing;
}
async function pushHere(addr, quiet) {
  if (!addr.hash && !addr.dec) return "no-address";
  if (!quiet) { ovCloseAll(); prFrameClose(false); }
  if (addr.dec) return noticeOpenId(addr.dec, quiet, addr.hash, addr.at, addr.nid, addr.sp);
  if (addr.at) return pushOpen(addr.hash, addr.at, addr.nid, addr.sp);
  const p = parseHash(addr.hash);
  if (location.hash !== addr.hash || convListing() || (p.view && current !== p.view)) go(p.view, p.t);
  if (addr.sp && p.view === "chat" && typeof spOpenBeside === "function") spOpenBeside(addr.sp);
  return "";
}
const PUSH_TAP_SEEN = new Set(), PUSH_TAP_SEEN_MAX = 64;
function pushTapRemember(tapId) {
  if (!tapId || typeof tapId !== "string") return false;
  if (PUSH_TAP_SEEN.has(tapId)) return false;
  PUSH_TAP_SEEN.add(tapId);
  if (PUSH_TAP_SEEN.size > PUSH_TAP_SEEN_MAX) PUSH_TAP_SEEN.delete(PUSH_TAP_SEEN.values().next().value);
  return true;
}
function pushTapClaim(tapId) {
  if (tapId && !pushTapRemember(tapId)) return false;
  if (!("caches" in window)) return true;
  caches.open("dotz-share").then(async c => {
    const hit = await c.match("/push/tap"), tap = hit && await hit.json();
    if (tap && !tap.used && (!tapId || !tap.tapId || tap.tapId === tapId)) {
      await c.put("/push/tap", new Response(JSON.stringify({ ...tap, used: true })));
    }
  }).catch(e => console.warn("push tap claim", e));
  return true;
}
if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", ev => {
  const d = ev.data || {}, href = typeof d.follow === "string" ? d.follow : d.open;
  if (d.probe === "display-mode" && ev.ports[0]) { ev.ports[0].postMessage({ standalone: isStandalone() }); return; }
  if (d.type === "push-tap-pending") { if (!d.tapId || !PUSH_TAP_SEEN.has(d.tapId)) pushTapCheck(); return; }
  if (typeof href !== "string") return;
  pushTapGot(ev);
  if (!pushTapClaim(d.tapId)) return;
  pushLand(pushAddr(href, d), { tap: d.tap });
});
// A new shell version: sw.js refreshShell posts {type:"shell-updated"} when its background fetch brought a changed page, script or styles.
// The page reloads onto it only while it is hidden and nothing would be lost (empty composer, no attachment, sheet, dialog, or viewer open): a reload
// under a visible page closes the phone keyboard, even with an empty box. Otherwise a chip offers it, and the reload comes when the page is next hidden. The route is the hash and survives the reload; the scroll place is kept in sessionStorage and put back (chatOpen, shellRestoreViews).
// One automatic reload per minute at most, so a shell that keeps changing cannot loop.
const SHELL_KEY = "dotz-shell-reload", SHELL_LOOP_MS = 60000, SHELL_AWAY_MS = 3 * 60000, SHELL_UPD_FRESH_MS = 120000;
const shellMem = () => { try { return JSON.parse(sessionStorage.getItem(SHELL_KEY) || "null") || {}; } catch { return {}; } };
let SHELL_RESTORE = (() => { const m = shellMem(); if (!m.at || m.used || Date.now() - m.at > 30000) return null; try { sessionStorage.setItem(SHELL_KEY, JSON.stringify({ ...m, used: true })); } catch {} return m; })();
const shellRestoreDone = () => { SHELL_RESTORE = null; };
if (SHELL_RESTORE) setTimeout(shellRestoreDone, 15000);
const shellSafe = () => !ta.value.trim() && !ATT.length && !OV.length && !SUBD && !raWriting() && !mbWriting() && !document.querySelector("dialog[open]:not([data-leaving])");
function shellApply() {
  shellPending = false;
  const s = { at: Date.now(), hash: location.hash, views: $("#views").scrollTop };
  if (current === "chat" && !convListing()) Object.assign(s, { key: target, stick: chatStick, anchor: chatAnchor() });
  if (typeof pushPendingAddr !== "undefined" && pushPendingAddr) s.push = pushPendingAddr;
  if (typeof pushColdTap !== "undefined" && pushColdTap && !PUSH_REPORTED) s.pushTap = pushColdTap;
  try { sessionStorage.setItem(SHELL_KEY, JSON.stringify(s)); } catch (err) { void err; }
  reloadPage();
}
function reloadPage() { location.reload(); }
const shellIdle = () => document.visibilityState === "hidden" && shellSafe() && Date.now() - (shellMem().at || 0) > SHELL_LOOP_MS;
let shellPending = false;
function shellUpdated() {
  if (shellIdle()) return shellApply();
  shellPending = true;
  const updFlow = typeof UPD !== "undefined" && UPD && UPD.info && UPD.info.flow;
  const updRawTs = updFlow ? (updFlow.finishedAt ?? updFlow.updatedAt ?? updFlow.at) : null;
  const updTs = typeof updRawTs === "number" ? updRawTs : typeof updRawTs === "string" && updRawTs ? Date.parse(updRawTs) : NaN;
  const updDoneFresh = Boolean(updFlow && updFlow.phase === "done" && Number.isFinite(updTs) && Date.now() - updTs < SHELL_UPD_FRESH_MS);
  const updActive = Boolean(updFlow && typeof UB_ACTIVE !== "undefined" && UB_ACTIVE.includes(updFlow.phase));
  const updJustRan = (typeof UB !== "undefined" && (UB.tapped || UB.doneTimer)) || updDoneFresh || updActive;
  if (updJustRan && shellSafe()) {
    const chip = document.querySelector(".shell-chip");
    if (chip) chip.remove();
    if (!updFlow || updFlow.phase === "done") {
      if (typeof UB === "undefined" || !UB.doneTimer) shellApply();
    }
    return;
  }
  if (!document.querySelector(".shell-chip")) document.body.append(el("button", { class: "shell-chip", type: "button", text: TX("settings.app.shell_chip"), onclick: shellApply }));
}
if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", ev => { if (ev.data && ev.data.type === "shell-updated") shellUpdated(); });
// Back after a while away: ask the worker to look for a new shell now (a notification tap or a long sleep leaves the open page behind).
let shellHiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") { shellHiddenAt = Date.now(); if (shellPending && shellIdle()) shellApply(); return; }
  const away = shellHiddenAt ? Date.now() - shellHiddenAt : 0;
  shellHiddenAt = 0;
  homeTop();
  const sw = away > SHELL_AWAY_MS && "serviceWorker" in navigator && (navigator.serviceWorker.controller || (PWA.reg && PWA.reg.active));
  if (sw) sw.postMessage({ type: "refresh-shell" });
});
// The hub reports the build id of the shell it serves (/api/state web_build). A page that runs another one, however long it stayed open,
// has the worker store the new shell, then reloads onto it (or shows the chip). One try per build and page life.
let webBuildAsked = "";
async function webBuildCheck(b) {
  if (!b || b === WEB_BUILD || webBuildAsked === b) return;
  webBuildAsked = b;
  const sw = "serviceWorker" in navigator && (navigator.serviceWorker.controller || (PWA.reg && PWA.reg.active));
  if (sw) await new Promise(res => { const ch = new MessageChannel(); ch.port1.onmessage = res; setTimeout(res, 8000); sw.postMessage({ type: "refresh-shell" }, [ch.port2]); });
  shellUpdated();
}
// Views other than a conversation have no anchor: put their scroll back once they are drawn.
if (SHELL_RESTORE && !SHELL_RESTORE.key && SHELL_RESTORE.views) for (const ms of [300, 1200]) setTimeout(() => { const v = $("#views"); if (SHELL_RESTORE && current !== "home" && !v.scrollTop) v.scrollTop = SHELL_RESTORE.views; }, ms);
// A tap that had to start the app carries the message as ?m=<ts>: 99-boot.js opens it once the state is in. A decision carries ?n=<id> (its sheet,
// 30-notices.js), with ?m= only as the place to land when that decision is no longer listed.
// A tap that had to start the app carries the message as ?m=<ts>: 99-boot.js opens it once the state is in. A decision carries ?n=<id> (its sheet,
// 30-notices.js), with ?m= only as the place to land when that decision is no longer listed.
const pushQ = new URLSearchParams(location.search);
let PUSH_HREF = location.href;
let DEVICE_ID = "";
try {
  const incoming = pushQ.get("did") || "";
  if (/^[\w-]{8,64}$/.test(incoming)) localStorage.setItem("dotz-did", incoming);
  DEVICE_ID = localStorage.getItem("dotz-did") || "";
  if (!DEVICE_ID) localStorage.setItem("dotz-did", DEVICE_ID = crypto.randomUUID());
} catch (err) { void err; }
const PUSH_HOP = pushQ.has("hop");
if (pushQ.has("did") || PUSH_HOP) { pushQ.delete("did"); pushQ.delete("hop"); const rest = pushQ.toString(); history.replaceState(history.state, "", location.pathname + (rest ? `?${rest}` : "") + location.hash); }
const PUSH_SPENT = "dotz-push-spent", PUSH_SPENT_MAX = 30;
const pushSpent = () => { try { return JSON.parse(localStorage.getItem(PUSH_SPENT) || "[]"); } catch { return []; } };
let PUSH_REPLAY = pushSpent().includes(PUSH_HREF);
if (PUSH_REPLAY) { for (const k of ["m", "i", "n", "pc", "sp"]) pushQ.delete(k); const rest = pushQ.toString(); history.replaceState(history.state, "", location.pathname + (rest ? `?${rest}` : "") + location.hash); }
let PUSH_FOLLOW = pushQ.has("pc") ? location.href : "";
let pushOpenTs = pushQ.has("n") || PUSH_FOLLOW ? "" : pushQ.get("m") || "";
const PUSH_ADDR = { pc: pushQ.get("pc") || "", hash: location.hash, at: pushQ.get("m") || "", nid: pushQ.get("i") || "", dec: pushQ.get("n") || "", sp: pushQ.get("sp") || "" };
if ((pushQ.has("m") || pushQ.has("sp")) && !PUSH_FOLLOW) { pushQ.delete("m"); pushQ.delete("i"); pushQ.delete("sp"); const rest = pushQ.toString(); history.replaceState(history.state, "", location.pathname + (rest ? `?${rest}` : "") + location.hash); }
let pushPendingAddr = (PUSH_ADDR.at || PUSH_ADDR.dec || PUSH_ADDR.pc || PUSH_ADDR.sp) ? { ...PUSH_ADDR } : null;
let pushColdTap = null;
if (!pushPendingAddr && typeof SHELL_RESTORE !== "undefined" && SHELL_RESTORE && SHELL_RESTORE.push) {
  Object.assign(PUSH_ADDR, SHELL_RESTORE.push);
  pushPendingAddr = { ...PUSH_ADDR };
  if (PUSH_ADDR.pc) PUSH_FOLLOW = PUSH_HREF;
  if (PUSH_ADDR.hash && location.hash !== PUSH_ADDR.hash) history.replaceState(history.state, "", location.pathname + location.search + PUSH_ADDR.hash);
  if (SHELL_RESTORE.pushTap) pushColdTap = SHELL_RESTORE.pushTap;
  PUSH_REPLAY = false;
}
function pushAddrSet(href) {
  const a = pushAddr(href);
  Object.assign(PUSH_ADDR, { sp: "" }, a);
  PUSH_HREF = href;
  PUSH_FOLLOW = a.pc ? href : "";
  PUSH_REPLAY = false;
  pushPendingAddr = (a.at || a.dec || a.pc || a.sp) ? { ...a } : null;
  const u = new URL(href, location.href);
  if (!a.pc) {
    u.searchParams.delete("m");
    u.searchParams.delete("i");
    u.searchParams.delete("n");
    u.searchParams.delete("sp");
  }
  const rest = u.searchParams.toString();
  history.replaceState(history.state, "", u.pathname + (rest ? `?${rest}` : "") + u.hash);
}
const PUSH_TAP_MS = 60000;
let pushBootChecked = false, pushTapBusy = null, pushTapAgain = false;
function pushTapCheck(isBoot = false) {
  if (pushTapBusy) { pushTapAgain = true; return pushTapBusy; }
  const run = async () => {
    try { await pushTapCheckOnce(isBoot); }
    finally {
      pushTapBusy = null;
      if (pushTapAgain) { pushTapAgain = false; pushTapCheck(false); }
    }
  };
  return (pushTapBusy = run());
}
async function pushTapCheckOnce(isBoot) {
  const first = isBoot || !pushBootChecked;
  pushBootChecked = true;
  if (!("caches" in window)) return;
  try {
    const c = await caches.open("dotz-share"), hit = await c.match("/push/tap"), tap = hit && await hit.json();
    if (!tap || tap.used || Date.now() - tap.at > PUSH_TAP_MS) return;
    if (tap.tapId && !pushTapRemember(tap.tapId)) return;
    await c.put("/push/tap", new Response(JSON.stringify({ ...tap, used: true })));
    const spent = pushSpent().filter(h => h !== tap.href);
    localStorage.setItem(PUSH_SPENT, JSON.stringify([...spent, tap.href].slice(-PUSH_SPENT_MAX)));
    if (first) {
      pushColdTap = tap;
      if (tap.href !== PUSH_HREF || PUSH_REPLAY) pushAddrSet(tap.href);
      return;
    }
    await pushLand(pushAddr(tap.href), { tap });
  } catch (e) { console.warn("push tap", e); }
}
let PUSH_REPORTED = false;
async function pushTapCold(landing) {
  if (PUSH_REPORTED || PUSH_REPLAY) return;
  PUSH_REPORTED = true;
  try {
    let tap = pushColdTap;
    pushColdTap = null;
    if (!tap && "caches" in window) {
      const hit = await (await caches.open("dotz-share")).match("/push/tap"), kept = hit && await hit.json();
      if (kept && kept.href === PUSH_HREF && Date.now() - kept.at <= 5 * PUSH_TAP_MS) tap = kept;
    }
    if (!tap && PUSH_HOP) tap = { path: "open-window", tag: "", why: "follow" };
    const reason = await landing;
    pushPendingAddr = null;
    if (!tap) return;
    pushTapReport(tap, reason);
  } catch (e) { console.warn("push tap", e); }
}
async function pwaInit() {
  if (!("serviceWorker" in navigator)) return;
  try { PWA.reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" }); } catch (e) { console.warn("service worker", e); return; }
  pushStale();
  if (navigator.permissions && pushCapable()) navigator.permissions.query({ name: "notifications" }).then(st => { st.onchange = () => pwaRecheck(); }, e => console.warn("permission watch", e));
  if (pushCapable()) PWA.sub = await PWA.reg.pushManager.getSubscription().catch(() => null);
  await pushLoad();
  presence();
}
async function pushLoad() {
  PWA.checked = Date.now();
  try { PWA.info = await api(`/api/push${PWA.sub ? `?endpoint=${enc(PWA.sub.endpoint)}` : ""}`); } catch {}
  // This computer learns which device the subscription is (the id) and whether it is the installed app's (hub/push.ts): once per change.
  if (PWA.sub && PWA.info && PWA.info.subscribed && (PWA.info.did !== DEVICE_ID || (!PWA.info.app && isStandalone()))) {
    try { await api("/api/push/subscribe", "POST", { subscription: PWA.sub.toJSON(), did: DEVICE_ID, ...(isStandalone() ? { app: true } : {}) }); PWA.info.did = DEVICE_ID; if (isStandalone()) PWA.info.app = true; } catch {}
  }
  // The gateway dropped this device's subscription (the push service answered 404/410, hub/push.ts deliver) while permission is still granted: subscribe
  // again (at most every 10 minutes), with a fresh subscription, so the phone does not go silent until someone opens the settings (2026-10-30).
  if (Date.now() - (PWA.resubAt || 0) > 600000 && pushCapable() && Notification.permission === "granted" && PWA.info && PWA.info.publicKey && !PWA.info.subscribed && pushWanted()) {
    PWA.resubAt = Date.now();
    try {
      if (PWA.sub) await PWA.sub.unsubscribe().catch(() => {});
      PWA.sub = await PWA.reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uBytes(PWA.info.publicKey) });
      await api("/api/push/subscribe", "POST", { subscription: PWA.sub.toJSON(), app: isStandalone(), did: DEVICE_ID });
      localStorage.setItem(PUSH_ON, "1");
      PWA.info = await api(`/api/push?endpoint=${enc(PWA.sub.endpoint)}`);
    } catch (e) { console.warn("push resubscribe", e); }
  }
  await pushGateways();
  if (inSettings()) renderSettings();
  if (current === "home") renderHome();
}
// One delivery channel per device: the installed app. GET /api/push/gateways (hub/push.ts) answers with every gateway and whether its notices reach this device;
// the page on any gateway's origin shows and edits the same list. A browser subscription of THIS origin for a device that has the app is a second channel: it goes.
async function pushGateways() {
  if (!DEVICE_ID) return;
  if (isStandalone() && PWA.sub && PWA.info && PWA.info.app && !PWA.claimed) { PWA.claimed = true; api("/api/push/claim", "POST", { did: DEVICE_ID }).catch(() => {}); }
  try { PWA.gw = await api(`/api/push/gateways?did=${enc(DEVICE_ID)}`); } catch { PWA.gw = null; }
  if (PWA.gw && PWA.gw.app && PWA.sub && PWA.info && !PWA.info.app) {
    const sub = PWA.sub;
    PWA.sub = null; PWA.info.subscribed = false;
    try { await api("/api/push/unsubscribe", "POST", { endpoint: sub.endpoint }); } catch {}
    await sub.unsubscribe().catch(() => {});
  }
}
async function pushGw(g, on) {
  const was = g.on;
  g.on = on; renderSettings();
  try { await api("/api/push/gateways", "PUT", { did: DEVICE_ID, url: g.url, on }); } catch (e) { g.on = was; toast(e.message, true); }
  await pushGateways();
  renderSettings();
}
async function pushEnable(btn) {
  await busy(btn, async () => {
    localStorage.removeItem(PUSH_OFF);
    if ((await Notification.requestPermission()) !== "granted") throw new Error(TX("settings.app.perm_off", { bot: botName }));
    const reg = PWA.reg || await navigator.serviceWorker.ready;
    const info = PWA.info || await api("/api/push");
    PWA.sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uBytes(info.publicKey) });
    await api("/api/push/subscribe", "POST", { subscription: PWA.sub.toJSON(), app: isStandalone(), did: DEVICE_ID });
    localStorage.setItem(PUSH_ON, "1");
    toast(TX("settings.app.alerts_on"));
  });
  await pushLoad();
  presence();
}
async function pushDisable(btn) {
  await busy(btn, async () => {
    const sub = PWA.sub;
    if (sub) await api("/api/push/unsubscribe", "POST", { endpoint: sub.endpoint });
    PWA.sub = null;
    localStorage.removeItem(PUSH_ON);
    localStorage.setItem(PUSH_OFF, "1");
    if (sub) await sub.unsubscribe().catch(() => {});
    toast(TX("settings.app.alerts_off"));
  });
  await pushLoad();
}
// Inside another computer's app frame (33-peers.js prGo) the browser reports a cross-origin frame's permission as "denied"; the app around it
// holds the device's one push channel, so this page has nothing to warn about.
function pushOffKind() {
  if (!isStandalone() || !pushCapable() || window.top !== window.self || localStorage.getItem(PUSH_OFF) === "1") return "";
  if (PWA.gw && PWA.gw.gateways.some(g => g.self && !g.on)) return "";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "ask";
  return PWA.info && !(PWA.sub && PWA.info.subscribed) ? "resub" : "";
}
function pushOffRow() {
  const kind = pushOffKind();
  if (!kind) return null;
  const blocked = kind === "blocked";
  return el("div", { class: "li hstrip", "data-push-off": kind },
    el("span", { class: "tx" }, el("span", { class: "hd", text: TX(blocked ? "home.push_off.blocked" : "home.push_off.hint") })),
    liEnd(el("button", { class: "btn tonal inrow", type: "button", onclick: ev => blocked ? go("notifications") : pushEnable(ev.currentTarget) }, TX(blocked ? "home.push_off.open" : "home.push_off.btn"))));
}
const pushTest = btn => busy(btn, async () => { await api("/api/push/test", "POST", { endpoint: PWA.sub.endpoint }); toast(TX("settings.app.test_sent")); });
// The gateway skips a push to this device while its page is visible and focused on the same conversation (heartbeat every 25s, stale after 60s);
// a push about another conversation still shows.
let presTimer = 0;
function presence() {
  clearTimeout(presTimer);
  if (!PWA.sub) return;
  const active = document.visibilityState === "visible" && document.hasFocus();
  const spId = current === "space" ? ((typeof SP !== "undefined" && SP && SP.cur) || parseHash().t || "") : "";
  const conv = current === "chat" ? target : spId ? `space:${spId}` : "";
  fetch("/api/push/presence", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: PWA.sub.endpoint, active, conv }), keepalive: true }).catch(err => { void err; });
  if (active) presTimer = setTimeout(presence, 25000);
}
document.addEventListener("visibilitychange", presence);
// An installed app is resumed far more often than it is reloaded (iOS keeps it suspended): its subscription is checked again on return, at most every 10 minutes.
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && PWA.reg && pushCapable() && Date.now() - (PWA.checked || 0) > 600000) pwaRecheck(); });
async function pushStale() {
  if (document.visibilityState !== "visible" || !PWA.reg || !/iPhone|iPad|iPod/.test(navigator.userAgent)) return;
  try { for (const n of await PWA.reg.getNotifications()) n.close(); } catch (e) { console.warn("stale notifications", e); }
}
document.addEventListener("visibilitychange", pushStale);
async function pwaRecheck() {
  PWA.sub = await PWA.reg.pushManager.getSubscription().catch(() => PWA.sub);
  await pushLoad();
  presence();
}
["focus", "blur", "pagehide", "hashchange"].forEach(t => window.addEventListener(t, presence));
window.addEventListener("load", pwaInit);
// Install: Chrome/Edge/Samsung hand over beforeinstallprompt (a real app install, never the menu's shortcut);
// iOS has no prompt, so the button opens the Share -> 홈 화면에 추가 steps.
let installEvt = null;
window.addEventListener("beforeinstallprompt", ev => { ev.preventDefault(); installEvt = ev; if (inSettings()) renderSettings(); });
window.addEventListener("appinstalled", () => { installEvt = null; toast(TX("settings.app.installed", { bot: botName })); if (inSettings()) renderSettings(); });
async function installApp() {
  if (installEvt) {
    const e = installEvt;
    installEvt = null;
    await e.prompt();
    await e.userChoice.catch(() => null);
    if (inSettings()) renderSettings();
    return;
  }
  const ua = navigator.userAgent;
  const steps = isIOS()
    ? [/CriOS|FxiOS|EdgiOS/.test(ua) ? TX("settings.app.ios_share_bar") : TX("settings.app.ios_share_safari"), TX("settings.app.ios_add"), TX("settings.app.ios_web_app")]
    : /Android/.test(ua)
      ? [TX("settings.app.and_menu"), TX("settings.app.and_install"), TX("settings.app.and_shortcut")]
      : [TX("settings.app.desk_icon"), TX("settings.app.desk_menu")];
  dialog({ classic: true, title: TX("settings.app.install"), body: el("div", {}, el("ol", { class: "steps" }, ...steps.map(s => el("li", { text: s }))), el("p", { class: "note", text: TX("settings.app.reinstall_note", { bot: botName }) })), actions: [{ label: TX("common.ok"), kind: "pri", onclick: c => c() }] });
}
function pushSection(R) {
  if (R) return [el("div", { class: "sec", text: TX("settings.app.kinds") }), el("div", { class: "list" }, ...appNotifyRows(R))];
  const li = (ic, title, ...trail) => el("div", { class: "li" }, el("span", { class: "lead" }, icon(ic)), el("span", { class: "tx" }, el("div", { class: "hd", text: title })), trail.length ? liEnd(...trail) : null);
  const ios = isIOS(), standalone = isStandalone();
  const rows = [];
  if (!standalone) rows.push(li("home", TX("settings.app.add_home"), el("button", { class: "btn tonal inrow", type: "button", onclick: () => installApp() }, TX("settings.app.install"))));
  const subscribed = PWA.sub && PWA.info && PWA.info.subscribed;
  if (PWA.gw && PWA.gw.app) {
    // The device has the app: one row per gateway, whichever gateway's page this is. A gateway that does not answer cannot be switched.
    for (const g of PWA.gw.gateways) {
      const label = TX("settings.app.gw_alerts", { name: g.name || TX("settings.app.this_computer") });
      rows.push(li("bell", label, g.online ? el("button", { type: "button", class: "hs-sw", role: "switch", "aria-checked": String(g.on), "aria-label": label, onclick: () => pushGw(g, !g.on) }) : el("span", { class: "sup", text: TX("settings.prov.not_connected") })));
    }
  } else if (!pushCapable()) rows.push(li("bell", ios && !standalone ? TX("settings.app.iphone_note") : TX("settings.app.no_support")));
  else if (Notification.permission === "denied") rows.push(li("bell", TX("settings.app.perm_blocked")));
  else if (!subscribed) rows.push(li("bell", TX("common.alerts"), el("button", { class: "btn inrow", type: "button", onclick: ev => pushEnable(ev.currentTarget) }, TX("settings.app.turn_on"))));
  const kinds = appNotifyRows();
  if (subscribed) {
    rows.push(li("bell", TX("settings.app.check"), el("button", { class: "btn tonal inrow", type: "button", onclick: ev => pushTest(ev.currentTarget) }, TX("settings.app.test")), el("button", { class: "btn text inrow", type: "button", onclick: ev => pushDisable(ev.currentTarget) }, TX("settings.app.turn_off"))));
  }
  return [...(rows.length ? [el("div", { class: "sec", text: TX("settings.app.this_device") }), el("div", { class: "list" }, ...rows)] : []), ...(kinds.length ? [el("div", { class: "sec", text: TX("settings.app.kinds") }), el("div", { class: "list" }, ...kinds)] : [])];
}
