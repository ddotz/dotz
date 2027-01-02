(() => {
  const G = globalThis;
  const REG = new Map();
  const put = (chunk, name, val) => {
    if (name in G) return;
    G[name] = val;
    let list = REG.get(chunk);
    if (!list) REG.set(chunk, (list = []));
    list.push([name, val]);
  };
  const call = (chunk, name, get) => {
    const stub = (...a) => loadChunk(chunk).then(() => {
      if (G[name] === stub) delete G[name];
      const fn = get();
      return typeof fn === "function" && fn !== stub ? fn(...a) : undefined;
    }, e => { console.warn(e); return undefined; });
    put(chunk, name, stub);
  };
  G.__lazyClear = chunk => {
    const list = REG.get(chunk);
    if (!list) return;
    REG.delete(chunk);
    for (const [name, val] of list) if (G[name] === val) delete G[name];
  };
  const noop = () => {};
  const no = () => false;
  const nil = () => null;
  const emp = () => "";
  const arr = () => [];
  const id = x => x;

  put("monitoring", "CM", { apps: new Set(), sources: [], local: { sources: [], apps: new Set() }, pc: null, vis: false, app: "", threads: [], loaded: false, cache: new Map() });
  put("monitoring", "DM", { open: false, sel: "" });
  put("monitoring", "APPS", { items: [], errors: [], loaded: false });
  put("monitoring", "AS", { by: {}, none: {}, load: {}, busy: {}, turn: {}, rm: {}, open: false, key: "", pane: false, dirty: false });
  put("monitoring", "ASC", {});
  put("monitoring", "MONL", {});
  put("monitoring", "asBar", null);
  put("monitoring", "asMoreBar", null);
  for (const k of ["cmRoomsSig", "cmMode", "bkCmSync", "cnPaint", "cnSchedule", "asSync", "asPaneSync", "asPaneFollow", "asBarSync", "asMoreSync", "asTplSync", "asTplEnd", "monNavSync", "monDecorateRows"]) put("monitoring", k, noop);
  for (const k of ["cmBack", "asBack", "cnBack", "asOwn", "monTicks", "appsMonPaint"]) put("monitoring", k, no);
  for (const k of ["cmAppOf", "asMon", "asMoreBtn", "monRunRow", "monConvBtn", "monChatIt", "appsHeader"]) put("monitoring", k, nil);
  for (const k of ["cnSideSig", "asId", "monLastOut", "monAccSig", "monSideSig"]) put("monitoring", k, emp);
  for (const k of ["asEntry", "monSideNodes", "monTopNodes", "monTimeline", "monListRows", "monChatTopNodes", "appsMonItems"]) put("monitoring", k, arr);
  put("monitoring", "cmTab", () => "all");
  put("monitoring", "monTab", () => "all");
  put("monitoring", "appsOrder", id);
  put("monitoring", "monRowNode", () => el("div"));
  const reChat = () => { if (typeof tlResetState === "function") tlResetState(); if (typeof renderAll === "function") renderAll(true); };
  put("monitoring", "asProposalPending", t => {
    if (/```dotz-settings\b/.test(String(t || ""))) loadChunk("monitoring").then(reChat, e => console.warn(e));
    return false;
  });
  put("monitoring", "settingsCardHtml", code => {
    loadChunk("monitoring").then(reChat, e => console.warn(e));
    return `<pre>${esc(code)}</pre>`;
  });
  call("monitoring", "asScreen", () => asScreen);
  call("monitoring", "asOpen", () => asOpen);
  call("monitoring", "asAddSheet", () => asAddSheet);
  call("monitoring", "asPaneOpen", () => asPaneOpen);
  call("monitoring", "cmOpen", () => cmOpen);
  call("monitoring", "cmClose", () => cmClose);
  call("monitoring", "cmOpenMatch", () => cmOpenMatch);
  call("monitoring", "cmReload", () => cmReload);
  call("monitoring", "cmPickOpen", () => cmPickOpen);
  call("monitoring", "cmLive", () => cmLive);
  call("monitoring", "dmOpen", () => dmOpen);
  call("monitoring", "dmClose", () => dmClose);
  call("monitoring", "loadApps", () => loadApps);
  call("monitoring", "monRowGo", () => monRowGo);
  call("monitoring", "monTabSet", () => monTabSet);

  const mailRe = () => loadChunk("mail-views").then(() => { if (typeof current !== "undefined" && current === "chat" && typeof isMailT === "function" && isMailT(target)) reChat(); }, e => console.warn(e));
  put("mail-views", "MT_READY", false);
  put("mail-views", "MBOX", { items: [], loaded: false, sel: new Set(), del: new Set() });
  const mxState = { key: "", acct: "all", box: "all", scr: "", it: null, of: new Map(), nof: new Map(), accts: new Map(), pa: new Map(), _pend: null };
  put("mail-views", "MX", mxState);
  for (const k of ["mbUnselect", "mbRefresh", "mbSeenReset", "mbFresh", "mbObserve", "mxMerge", "mxPeerMerge", "mxPaint", "mailCmtSync", "mailThreadSync", "mailLand"]) put("mail-views", k, noop);
  for (const k of ["mbGone", "mbWriting", "mxsBack", "monMailList"]) put("mail-views", k, no);
  for (const k of ["mxTwo", "mailFilterBar", "monConvNode"]) put("mail-views", k, nil);
  put("mail-views", "mailHeadNode", () => el("div", { class: "mhd", hidden: true }));
  put("mail-views", "mxsName", emp);
  put("mail-views", "mxPaneNodes", arr);
  put("mail-views", "mailPeople", m => ({ to: (m && m.to) || "", cc: (m && m.cc) || "" }));
  put("mail-views", "mxScope", id);
  put("mail-views", "mxPeerKeyOf", id);
  put("mail-views", "mxKeyOf", k => `i:${k}`);
  put("mail-views", "mxChain", h => [h]);
  put("mail-views", "mxDec", s => { try { return decodeURIComponent(s || ""); } catch (e) { void e; return s || ""; } });
  put("mail-views", "mxRouteSet", x => { G.__mxPend = x; mxState.scr = x.scr || ""; if (x.acct !== undefined) { mxState.acct = x.acct; mxState.box = x.box; } });
  put("mail-views", "cntSpan", (c, n) => el("span", { class: c, text: String(n) }));
  put("mail-views", "mbReplyPaint", () => { if (typeof target === "string" && typeof isMailT === "function" && isMailT(target)) loadChunk("mail-views").then(() => { if (typeof mbReplyPaint === "function") mbReplyPaint(); }, e => console.warn(e)); });
  put("mail-views", "mailOpenBar", () => { mailRe(); return el("div", { class: "mb-bar", hidden: true }); });
  put("mail-views", "mailMetaNode", () => { mailRe(); return el("div", { class: "mhd-wrap", hidden: true }); });
  put("mail-views", "mailFilesNode", () => { mailRe(); return null; });
  put("mail-views", "mailSize", b => (b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : b >= 1024 ? `${Math.round(b / 1024)}KB` : b > 0 ? `${b}B` : ""));
  put("mail-views", "mailFileUrl", (k, i, dl) => pqLink(`/api/mail/${enc(k)}/files/${i}${dl ? "?dl=1" : ""}`));
  put("mail-views", "mailRealFiles", files => (files || []).map((f, i) => ({ f, i })).filter(x => !x.f.inline));
  put("mail-views", "mailBrief", (m, t) => {
    const skip = mailSkip(m), own = mailLines(m.summary || m.preview, skip);
    if (own.length || !t) return own.join(" ");
    for (const e of ts(t).msgs) { if (!convIncoming(e)) continue; const lines = mailFromMsg(e.text, skip); if (lines.length) return lines.join(" "); }
    return "";
  });
  call("mail-views", "mbCompose", () => mbCompose);
  call("mail-views", "mbOpenReply", () => mbOpenReply);
  call("mail-views", "mxBox", () => mxBox);
  call("mail-views", "mxSync", () => mxSync);
  call("mail-views", "mxNew", () => mxNew);
  call("mail-views", "mxSet", () => mxSet);
  call("mail-views", "mailDelete", () => mailDelete);
  call("mail-views", "mailDraftDialog", () => mailDraftDialog);
  call("mail-views", "mailMenuBtn", () => mailMenuBtn);
  call("mail-views", "mxTeachShow", () => mxTeachShow);

  call("shell-remote", "openShell", () => openShell);
  call("shell-remote", "openScreen", () => openScreen);
  call("shell-remote", "shLib", () => shLib);
  put("shell-remote", "dskPaint", () => { if (typeof S !== "undefined" && S && S.desk) loadChunk("shell-remote").then(() => { if (typeof dskPaint === "function") dskPaint(); }, e => console.warn(e)); });
  put("shell-remote", "dskRowBtn", p => { if (p && !selfDown && !p.via && !p.public && (p.self ? S && S.desk : p.online)) loadChunk("shell-remote").then(() => { if (typeof PR !== "undefined" && PR.node && typeof prSheet === "function") prSheet(); }, e => console.warn(e)); return null; });
  put("shell-remote", "dskSettings", () => { if (typeof S !== "undefined" && S && S.desk) loadChunk("shell-remote").then(() => { if (typeof renderSettings === "function" && inSettings()) renderSettings(); }, e => console.warn(e)); return []; });

  const paneNarrow0 = () => typeof matchMedia === "function" && matchMedia("(max-width: 1219px)").matches;
  const paneOk0 = (k, t) => k === "chat" && typeof validTarget === "function" && validTarget(t) && !isMailT(t) && current === "chat" && !monCtx;
  put("panes", "PN", { root: null, active: "", seq: 0, going: false });
  put("panes", "paneCount", () => 0);
  for (const k of ["paneList", "paneLeaves", "paneTourKeys"]) put("panes", k, arr);
  put("panes", "paneLayoutItems", v => {
    if (paneNarrow0()) return [];
    const d = lsJson("dotz-pane-layouts", null);
    if (!d || typeof d !== "object" || Array.isArray(d)) return [];
    const has = s => !v || s.toLowerCase().includes(v), row = (label, act) => ({ kind: "act", ic: "lanes", label, act });
    return Object.keys(d).flatMap(n => [
      ...(has(TX("misc.pl.open", { name: n })) ? [row(TX("misc.pl.open", { name: n }), () => loadChunk("panes").then(() => paneLayoutApply(n), e => console.warn(e)))] : []),
      ...(has(TX("misc.pl.drop", { name: n })) ? [row(TX("misc.pl.drop", { name: n }), () => loadChunk("panes").then(() => { paneLayoutDrop(n); toast(TX("misc.pl.dropped", { name: n })); }, e => console.warn(e)))] : []),
    ]);
  });
  put("panes", "paneFind", nil);
  for (const k of ["paneKeeps", "paneReturn"]) put("panes", k, no);
  for (const k of ["paneSync", "paneStash", "paneStrips", "paneTodoTouch", "paneEvent", "paneNotify", "paneHeads"]) put("panes", k, noop);
  put("panes", "paneRestore", () => { if (lsJson("dotz-panes", null)) loadChunk("panes").then(() => { if (typeof paneRestore === "function") paneRestore(); }, e => console.warn(e)); });
  put("panes", "paneSplit", (t, k, side, atId) => {
    if (!paneOk0(k, t)) return "";
    return loadChunk("panes").then(() => paneSplit(t, k, side, atId), e => { console.warn(e); return ""; });
  });
  put("panes", "paneReplace", (pId, t, k) => {
    if (!paneOk0(k, t)) return false;
    return loadChunk("panes").then(() => paneReplace(pId, t, k), e => { console.warn(e); return false; });
  });
  call("panes", "paneFocus", () => paneFocus);
  call("panes", "paneClose", () => paneClose);
  call("panes", "paneLayoutAsk", () => paneLayoutAsk);
  call("panes", "paneLayoutApply", () => paneLayoutApply);
  call("panes", "paneLayoutSave", () => paneLayoutSave);
  call("panes", "paneShare", () => paneShare);
  if (typeof document !== "undefined") {
    let pendDrag = false;
    const armPanes = ev => {
      if (APP_CHUNKS_READY.has("panes") || paneNarrow0()) { document.removeEventListener("pointerdown", armPanes, true); return; }
      if (pendDrag || ev.button !== 0 || !(ev.target instanceof Element)) return;
      const row = ev.target.closest(".pl-row[data-key], .cv-row, .hr[data-t], .mr[data-t]");
      if (!row || row.closest("#tl, .pane-tl")) return;
      pendDrag = true;
      const srcEl = ev.target, x0 = ev.clientX, y0 = ev.clientY, pid = ev.pointerId;
      let mv = null, up = null, esc = false, cancel = false;
      const onMove = e => { if (Math.hypot(e.clientX - x0, e.clientY - y0) >= 6) mv = { x: e.clientX, y: e.clientY }; };
      const onUp = e => { up = { x: e.clientX, y: e.clientY }; };
      const onCancel = () => { cancel = true; };
      const onKey = e => { if (e.key === "Escape") esc = true; };
      document.addEventListener("pointermove", onMove, true);
      document.addEventListener("pointerup", onUp, true);
      document.addEventListener("pointercancel", onCancel, true);
      document.addEventListener("keydown", onKey, true);
      loadChunk("panes").then(() => {
        document.removeEventListener("pointerdown", armPanes, true);
        document.removeEventListener("pointermove", onMove, true);
        document.removeEventListener("pointerup", onUp, true);
        document.removeEventListener("pointercancel", onCancel, true);
        document.removeEventListener("keydown", onKey, true);
        pendDrag = false;
        if (cancel || !mv || !srcEl.isConnected) return;
        const pe = (t, x, y) => new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, pointerId: pid, button: 0 });
        srcEl.dispatchEvent(pe("pointerdown", x0, y0));
        document.dispatchEvent(pe("pointermove", mv.x, mv.y));
        if (esc) document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        if (up) document.dispatchEvent(pe("pointerup", up.x, up.y));
      }, e => {
        document.removeEventListener("pointermove", onMove, true);
        document.removeEventListener("pointerup", onUp, true);
        document.removeEventListener("pointercancel", onCancel, true);
        document.removeEventListener("keydown", onKey, true);
        pendDrag = false; console.warn(e);
      });
    };
    const armPaneKeys = ev => {
      if (APP_CHUNKS_READY.has("panes")) { document.removeEventListener("keydown", armPaneKeys); return; }
      const mod = isMac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
      const shiftSplit = ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey && ev.code === "Backslash";
      if (ev.isComposing || (!shiftSplit && (!ev.altKey || ev.shiftKey || !mod)) || paneNarrow0() || document.querySelector("dialog[open]:not([data-leaving])")) return;
      if (!shiftSplit && ev.code !== "Backslash") return;
      if (current !== "chat" || monCtx) return;
      ev.preventDefault();
      document.removeEventListener("keydown", armPaneKeys);
      loadChunk("panes").then(() => { if (typeof paneKeySplit === "function") paneKeySplit("right"); }, e => console.warn(e));
    };
    document.addEventListener("pointerdown", armPanes, true);
    document.addEventListener("keydown", armPaneKeys);
  }

  put("triage", "TQ", { open: false });
  put("triage", "tqLive", noop);
  call("triage", "tqOpen", () => tqOpen);

  put("canvas", "canvasPane", { hidden: true });
  put("canvas", "canvasIsHtml", (n, m) => /\.html?$/i.test(String(n || "")) || /^text\/html\b/i.test(String(m || "")));
  for (const k of ["canvasClose", "visualSideClear", "canvasPick", "pkRemoteSync"]) put("canvas", k, noop);
  put("canvas", "visualSideMeta", nil);
  call("canvas", "canvasOpen", () => canvasOpen);

  put("chat-review", "crvSync", f => { if (typeof raItems === "function" && raItems("waiting").length) loadChunk("chat-review").then(() => { if (typeof crvSync === "function") crvSync(f); }, e => console.warn(e)); });
  put("chat-review", "crvSchedule", () => { if (typeof raItems === "function" && raItems("waiting").length) loadChunk("chat-review").then(() => { if (typeof crvSchedule === "function") crvSchedule(); }, e => console.warn(e)); });

  const stViews = new Set(["settings", "notifications", "display", "update", "runtime", "schedules", "custom"]);
  const stLoad = () => loadChunk("settings-pages").then(() => { if (typeof renderSettings === "function" && inSettings()) renderSettings(); }, e => console.warn(e));
  put("settings-pages", "SET_PAGE", {});
  put("settings-pages", "DEV", { items: null, fail: "", asked: false });
  put("settings-pages", "WA", { data: null, draft: null, fail: "", asked: false, advOpen: false });
  put("settings-pages", "RT", null);
  put("settings-pages", "rtLive", null);
  put("settings-pages", "AB", { data: null, loaded: false });
  put("settings-pages", "RT_ICON", { omp: "term", claude: "spark", codex: "code", omo: "braces", agy: "spark" });
  put("settings-pages", "RT_ROLE", { orchestrator: TX("common.assistant"), lanes: TX("common.session") });
  put("settings-pages", "inSettings", () => typeof current === "string" && stViews.has(current));
  put("settings-pages", "st2Build", () => { stLoad(); return []; });
  put("settings-pages", "settingsList", arr);
  put("settings-pages", "settingsCols", () => { stLoad(); return []; });
  put("settings-pages", "stSec", t => el("div", { class: "sec", text: t }));
  put("settings-pages", "stList", (...k) => el("div", { class: "list" }, ...k.filter(Boolean)));
  for (const k of ["stRow", "rtModelsLink", "budgetCard", "budgetRow"]) put("settings-pages", k, nil);
  put("settings-pages", "displayPage", arr);
  put("settings-pages", "msAgo", emp);
  put("settings-pages", "renderMessenger", () => { if (typeof current === "string" && ["messengers", "jandi", "slack", "telegram"].includes(current)) loadChunk("settings-pages").then(() => { if (typeof renderMessenger === "function") renderMessenger(); }, e => console.warn(e)); });
  call("settings-pages", "loadRuntimes", () => loadRuntimes);
  call("settings-pages", "rtFlow", () => rtFlow);
  call("settings-pages", "loadDevices", () => loadDevices);
  call("settings-pages", "loadWebAccess", () => loadWebAccess);
  call("settings-pages", "loadMessengerIndex", () => loadMessengerIndex);
  call("settings-pages", "loadMessengerSettings", () => loadMessengerSettings);
  call("settings-pages", "loadOnboarding", () => loadOnboarding);
  call("settings-pages", "budgetDialog", () => budgetDialog);
  call("settings-pages", "st2OpenTab", () => st2OpenTab);
})();
