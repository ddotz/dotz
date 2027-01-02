// Boot runs after every module file (files join in name order): go() on the first frame already reaches the chat list
// (31-conversations.js) and the notices (30-notices.js), whose top-level state must exist by then.
/* ---------- boot ---------- */
(async () => {
  // The owner's custom layer (web/custom.js) comes in after the page has loaded and never holds it: a <script> tag for it kept the document
  // loading while the gateway did not answer, and the load event (the service worker's registration waits on it) never came. It catches up on the open view.
  // #cardform is drawn only by that layer: without it (a failed load, the demo's empty file) the address goes home instead of staying empty.
  const noCustom = () => { if (!window.dotzCustom && current === "cardform") go("home"); };
  const custom = () => document.body.append(Object.assign(document.createElement("script"), { src: "/custom.js", onload: noCustom, onerror: noCustom }));
  if (document.readyState === "complete") custom(); else addEventListener("load", custom, { once: true });
  await pushTapCheck(true);
  pushOpenTs = PUSH_ADDR.dec || PUSH_FOLLOW ? "" : PUSH_ADDR.at;
  await snapHomeSeed();
  let h = PUSH_FOLLOW ? { view: "home", t: "" } : parseHash();
  if (!PUSH_FOLLOW && h.view !== "network") {
    try {
      const pend = sessionStorage.getItem(PENDING_INVITE_KEY);
      if (pend) h = { view: "network", t: `connect/${pend}` };
    } catch (err) { void err; }
  }
  if (pushOpenTs && h.view === "chat" && h.t === "alert") h = { view: "notices", t: "" };
  if ((pushOpenTs || PUSH_ADDR.dec) && h.view === "chat" && isLaneT(h.t)) ntKeepSet(h.t);
  const bootJump = pushOpenTs || (PUSH_ADDR.dec && PUSH_ADDR.at) || "";
  if (bootJump && h.view === "chat") cvReserveJump(h.t || target, bootJump);
  relayRestore();
  go(h.view || "home", h.t);
  if (PUSH_FOLLOW) pushLand(PUSH_ADDR, { cold: true });
  if (bootJump && current === "chat") cvJump(bootJump);
  const state = refreshState();
  const loadOpen = () => { snapSeed(target).then(seeded => loadTarget(target, seeded)); loadTodo(target); };
  if (h.view !== "notices" && h.view !== "space") {
    if ((!h.view || h.view === "home") && !pushOpenTs) state.then(loadOpen);
    else loadOpen();
  }
  prjLoad().then(() => renderBars(), () => {});
  // 알림 and 작업내역 sit one tap away and their answers are small: read ahead once the page has settled, so their first opening has something to show.
  if (h.view !== "notices") setTimeout(() => { for (const t of ["worklog"]) if (t !== target && !ts(t).hLoaded) loadTarget(t, true).catch(() => {}); }, 1500);
  let opened = false, es, lastId = "", fast = true, retryT = 0, tries = 0, parkedAt = 0;
  // The stream is a function so a page that comes back from the back/forward cache (the browser closes the stream when it freezes the page) can open a new one.
  // `live` names the stream to the gateway (it closes a stream nobody vouches for, hub/events.ts); `last` replays what a new stream missed, as the browser does on its own reconnect.
  const openStream = () => {
  if (es) es.close();
  clearTimeout(retryT); retryT = 0;
  es = new EventSource(`/api/events?live=${LIVE_TOK}${lastId ? `&last=${lastId}` : ""}`);
  // The browser resends the last frame id on reconnect and the gateway replays only what was missed. "reset" comes on
  // the first connect and when the gap cannot be replayed (gateway restarted, or too long away): only then refetch.
  es.onopen = () => { fast = true; tries = 0; reachNote("stream", false); setConn(true); outboxGo(); };
  es.addEventListener("reset", m => {
    lastId = m.lastEventId;
    raLoad();   // the one reply queue (10-reply-actions.js): what waits may have changed while the stream was away
    // The drawn conversation stays as it is: loadTarget redraws it only when the read brought something new.
    const reread = opened || ts(target).hLoaded;
    const recent = opened && typeof resyncRecent === "function" && resyncRecent(400);
    if (opened) {
      stateResetVer();
      loadNotices(); loadUpdate(); laneTailsStale();
      if (typeof kkResync === "function") kkResync();
      if (RT && RT.restart_needed) loadRuntimes();
      if (!recent) {
        refreshState(); tsStale(); loadSubs(); loadQueue();
        if (typeof spListLoad === "function" && current === "spaces") spListLoad();
        if (typeof netLoadAll === "function" && current === "network") netLoadAll(true);
      }
    }
    if (reread && !recent) { loadTarget(target, hasCached(ts(target)), true); convLoad(); }
    opened = true;
  });
  // A stream the gateway closed (a cleanup, a slow reader) is attached again at once, not after the browser's wait, so the 2 s of setConn pass unseen. Behind a proxy that
  // answers 502/503 while the gateway is down the browser gives up (CLOSED) and never retries: one timer opens it again, after 0.25 s, 0.5 s, 1 s ... up to 5 s (a hidden page: 15 s).
  es.onerror = () => {
    if (fast) { fast = false; openStream(); }
    else if (es.readyState === 2 && !retryT) retryT = setTimeout(openStream, Math.max(Math.min(250 * 2 ** tries++, 5000), document.hidden ? 15000 : 0));
    reachNote("stream", es.readyState === 0);   // CONNECTING: no answer at all, the browser retries; CLOSED: an answer with an error status (17-state-refresh.js)
    setConn(false);
  };
  es.onmessage = m => {
    lastId = m.lastEventId;
    let e;
    try { e = JSON.parse(m.data); } catch { return; }
    if (e.kind === "state_delta") { applyStateDelta(e); }
    else if (e.kind === "text_delta" || e.kind === "text_delta_end") { onStreamEvent(e); }
    else if (e.kind === "activity") {
      const quiet = hasStateVer() && e.type !== "turn_start" && e.type !== "turn_end" && e.type !== "status" && e.type !== "error";
      if (quiet) stateSuppressSchedule(true);
      try { onActivity(e); laneActivity(e); } finally { if (quiet) stateSuppressSchedule(false); }
    }
    else if (e.kind === "subagents") setSubs(e.source, e.items);
    else if (e.kind === "queue") { putQueue(e.items || []); renderQueue(); }
    else if (e.kind === "waitlist") { stateMerge({ waitlist: e.items || [] }); if (!hasStateVer()) scheduleState(); }
    else if (e.kind === "work") { workRowsLive(e); if (!hasStateVer()) scheduleState(); }
    else if (e.kind === "notice" || e.kind === "notice_read" || e.kind === "notice_dismiss") noticeLive(e);
    else if (e.kind === "reply") raLive(e);   // the one reply flow: a draft or its send changed (10-reply-actions.js)
    else if (e.kind === "approvals") raSoon();
    else if (e.kind === "quota") quotaLive(e.quota);   // the gateway's background usage read changed (09-needs-you.js)
    else if (e.kind === "peer_notice" || e.kind === "peer_counts" || e.kind === "peer_notice_done") prLive(e);
    else if (e.kind === "read") convOnRead(e);
    else if (e.kind === "comment" || e.kind === "comment_draft" || e.kind === "comment_sources") cmLive(e);
    else if (e.kind === "kakao" || e.kind === "kakao_draft" || e.kind === "kakao_rooms" || e.kind === "kakao_read" || e.kind === "kakao_unreplied") { if (typeof kkLive === "function") kkLive(e); }
    else if (e.kind === "mail_unreplied") mailLive();
    else if (e.kind === "project_info") pmLive(e);
    else if (e.kind === "space_changed" || e.kind === "space_state" || e.kind === "space_state_rev" || e.kind === "space_converged" || e.kind === "space_action") {
      if (typeof spChatLive === "function") spChatLive(e);
      else {
        if (typeof spLive === "function") spLive(e);
        if (typeof spSideLive === "function") spSideLive(e);
      }
      if (e.kind === "space_changed" && current === "network" && typeof netLoadAll === "function") netLoadAll(true);
    }
    else if (e.kind === "net_event") { if (typeof netLive === "function") netLive(e); }
    else if (e.kind === "order_updated") { if (typeof orderLive === "function") orderLive(e); }
    else if (e.kind === "runtime_check") { if (rtLive) rtLive(); }
    else if (e.kind === "update_available") loadUpdate();   // the top update bar (24-settings-update.js) offers it
    // 구성 (lanes node, 프로젝트) is drawn from /api/harness, not the state: reload it too when a lane starts or ends.
    else if (e.kind === "lanes") { if (!hasStateVer()) { if (e.was_live && !e.live) refreshState(); else scheduleState(); } if (e.was_live !== e.live && current === "harness" && typeof loadHarness === "function") loadHarness(true); if (e.was_live !== e.live) convLoad(); }
    else {
      ingestMsg(e); if (!hasStateVer()) scheduleState(e.kind === "delivery" || e.kind === "message" || e.kind === "lane_message" ? 150 : 800);
      if (e.kind === "out" && !e.update_key && current === "chat" && eventTarget(e) === target && typeof spProactiveSoon === "function") spProactiveSoon(target);
      // Live notices only (not the replay after a reconnect): alert / worklog posts, the gateway's own notes (sent to the web
      // when Discord is off) and lane reports float in the corner.
      const fresh = !e.ts || Date.now() - Date.parse(e.ts) < 60_000 || (parkedAt && Date.parse(e.ts) > parkedAt);   // parkedAt: what came while the page was hidden is new to its owner, also when a frozen page gets it as a replay
      const notice = e.kind === "out" && (e.target === "alert" || e.target === "worklog" || (e.target === "web" && e.source === "gateway"));
      if (fresh && (notice || e.kind === "lane_report")) notify(e);
    }
    paneEvent(e);
  };
  };
  openStream();
  await state;
  paneRestore();
  if (pushOpenTs || (PUSH_ADDR.dec && !PUSH_FOLLOW)) {
    if (PUSH_ADDR.dec) {
      const u = new URL(location.href);
      if (u.searchParams.has("n")) { u.searchParams.delete("n"); history.replaceState(history.state, "", u.pathname + u.search + u.hash); }
    }
    pushOpenTs = "";
    pushLand(PUSH_ADDR, { cold: true });
  }
  else if (!PUSH_FOLLOW) pushTapCold();
  introStart();
  loadModels(true);
  loadProviderData().then(() => { if (current === "home") renderHome(); }, () => {});
  loadSubs(); loadQueue(); loadContext(true).then(renderCtxRing);
  // Leaving for the other computer (33-peers.js) and coming back with the back button restores this page frozen from the bfcache: its stream is
  // dead and nothing booted again. pagehide closes the stream on purpose; pageshow(persisted) opens a new one (its first frame is a "reset", which refetches everything).
  addEventListener("pagehide", () => { if (es) es.close(); });
  addEventListener("pageshow", ev => { if (ev.persisted) { pushTapCheck(); homeTop(); openStream(); resync(); prLoad(); loadStrip(); loadUpdate(); } });
  // A hidden page (a background tab, a phone in a pocket) skips the state and model polls; wake() catches up on return. Each /api/models
  // poll could start a model-list process on the gateway, so a forgotten tab cost the computer one every minute for nothing.
  const missed = { state: false, models: false };
  const unlessHidden = (key, fn) => () => { if (document.hidden) missed[key] = true; else fn(); };
  // The page's one 15 s state read (refreshState then reads /api/context): it also takes finished background work off the status line and refreshes the context ring.
  setInterval(unlessHidden("state", () => refreshState(true)), 15000);
  // The 새 버전 badge comes from /api/update: read it on open and again every few minutes.
  loadUpdate(); setInterval(() => { if (!document.hidden) loadUpdate(); }, 5 * 60000);
  // The plan normally refetches when a todo tool call ends; this is the fallback while the open target works.
  setInterval(() => { if (current === "chat" && !document.hidden && isWorking(target)) loadTodo(target); }, 20000);
  $("#ustrip").onclick = () => go("usage");
  loadStrip(); setInterval(() => { if (!document.hidden) loadStrip(); }, 60000);
  let hiddenAt = 0, lastWakeAt = 0;
  const wake = () => {
    if (document.hidden) return;
    const now = Date.now();
    if (now - lastWakeAt < 400) return;
    lastWakeAt = now;
    pushTapCheck();
    const away = hiddenAt ? now - hiddenAt : 0; hiddenAt = 0; if (es.readyState === 2) openStream(); setTimeout(() => { parkedAt = 0; }, 10_000);
    if (away > 5000) { resync(); loadUpdate(); } else if (missed.state) refreshState();
    if (missed.models) loadModels(true);
    missed.state = missed.models = false;
  };
  setInterval(() => { if (document.hidden) api("/api/health").catch(() => { /* a down gateway is the stream's retry to handle */ }); }, 60000);
  document.addEventListener("visibilitychange", () => {
    markSeen(); attnChanged();
    if (document.hidden) { hiddenAt = parkedAt = Date.now(); } else { loadStrip(); wake(); }
  });
  addEventListener("focus", wake);
  setInterval(unlessHidden("models", () => loadModels(true)), 60000);
})();
// The keys come from the code that handles them: the palette button, MOD_KEYS and the tab numbers (04-state.js), the pane keys (43-panes-keys.js).
const introKeys = () => {
  const mod = isMac ? "⌘" : "Ctrl+", tabs = NAV;
  return [[$("#cmdk kbd").textContent, TX("misc.intro.key_cmdk")], ...MOD_KEYS.filter(modKeyWide).map(k => [mod + k.key, k.label]), [`${navKeyHint(tabs[0][0])} ~ ${navKeyHint(tabs.at(-1)[0])}`, TX("misc.intro.key_tabs")], ...paneTourKeys()];
};
function introOpen() {
  if (typeof introShow === "function") { introShow(); return Promise.resolve(); }
  return loadChunk("intro").then(() => { if (typeof introShow === "function") introShow(); }, e => console.warn(e));
}
function introStart() {
  try { if (sessionStorage.getItem("dotz-intro-seen")) return; } catch { /* storage blocked */ }
  setTimeout(() => api("/api/intro").then(r => {
    if (r.intro === "pending") { if (!document.querySelector("dialog[open]")) introOpen(); return; }
    try { sessionStorage.setItem("dotz-intro-seen", "1"); } catch { /* ask again */ }
  }, () => {}), 1500);
}
