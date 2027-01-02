const SPS = {
  id: "",
  detail: null,
  frame: null,
  frameRev: 0,
  nonce: 0,
  subContext: "",
  narrow: null,
  askAt: 0,
};

function spSpaceAccess(detail) {
  const sh = detail && detail.sharing ? detail.sharing : null;
  const revoked = !!(sh && sh.revoked);
  const viewer = !!(sh && sh.role === "viewer");
  const readonly = revoked || viewer;
  const remoteAuthored = !!(sh && ((sh.role && sh.role !== "owner") || (sh.uiAuthorId && sh.ownerId && sh.uiAuthorId !== sh.ownerId)));
  const untrusted = readonly || remoteAuthored;
  return { revoked, viewer, readonly, remoteAuthored, untrusted };
}

function spPrintHref(id) {
  return `/spaces/${enc(id)}/?theme=light&print=1`;
}

let spPrintCleanup = null;

function spOpenPrint(id) {
  if (!id) return;
  if (spPrintCleanup) { spPrintCleanup(); spPrintCleanup = null; }
  const detailPromise = api(`/api/spaces/${enc(id)}`).then(
    detail => ({ detail, error: null }),
    err => ({ detail: null, error: err }),
  );
  const frame = el("iframe", {
    class: "sp-print-frame",
    sandbox: "allow-scripts allow-forms allow-modals",
    referrerpolicy: "no-referrer",
    src: spPrintHref(id),
    title: id,
    "aria-hidden": "true",
    style: "position:fixed;left:-9999px;top:0;width:1024px;height:768px;border:0;pointer-events:none",
  });
  let closed = false;
  let timer = 0;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    removeEventListener("message", onMsg);
    frame.remove();
    if (spPrintCleanup === cleanup) spPrintCleanup = null;
  };
  const onMsg = ev => {
    if (closed || !frame.isConnected || ev.source !== frame.contentWindow) return;
    const d = ev.data;
    if (!d || typeof d !== "object" || d.source !== "dotz-space" || d.id !== id) return;
    if (d.kind === "ready") {
      spPostFrame(frame, { source: "dotz-space", id, kind: "theme", theme: "light" });
      detailPromise.then(({ detail }) => {
        if (closed) return;
        if (detail && detail.state) spPushState(detail.state, frame, id);
      });
      return;
    }
    if (d.kind === "get-state") {
      detailPromise.then(({ detail }) => {
        if (closed) return;
        if (detail && detail.state) {
          spReplyFrame(id, d.reqId, { ok: true, state: detail.state }, frame);
          return;
        }
        api(`/api/spaces/${enc(id)}/state`)
          .then(r => { if (!closed) spReplyFrame(id, d.reqId, { ok: true, state: r.state }, frame); })
          .catch(e => { if (!closed) spReplyFrame(id, d.reqId, { ok: false, error: (e && e.message) || "" }, frame); });
      });
      return;
    }
    if (d.kind === "render-chart") {
      spHandleRenderChart(id, d.reqId, d, frame);
      return;
    }
    if (d.kind === "load-image") {
      detailPromise.then(({ detail }) => {
        if (closed) return;
        const access = spSpaceAccess(detail);
        if (access.remoteAuthored) {
          const url = spResolveImageUrl(id, d || {});
          const assetPrefix = `/api/spaces/${enc(id)}/assets/`;
          if (!url || !url.startsWith(assetPrefix)) {
            spReplyFrame(id, d.reqId, { ok: false, error: TX("spaces.readonly_error") }, frame);
            return;
          }
        }
        spHandleLoadImage(id, d.reqId, d, frame);
      });
      return;
    }
    if (d.kind === "print-done") {
      setTimeout(cleanup, 300);
      return;
    }
    if (d.reqId) {
      spReplyFrame(id, d.reqId, { ok: false, error: TX("spaces.readonly_error") }, frame);
    }
  };
  addEventListener("message", onMsg);
  timer = setTimeout(cleanup, 60000);
  spPrintCleanup = cleanup;
  document.body.append(frame);
}

function spFrameSrc(meta, nonce, opts) {
  const theme = typeof dotzTheme !== "undefined" ? dotzTheme.get() : "light";
  const pick = Boolean(opts && opts.pick === true);
  const embed = !(opts && opts.embed === false);
  const pickNonce = opts && opts.pickNonce ? String(opts.pickNonce) : "";
  const pickPart = pick ? "pick=1&" : "";
  const embedPart = embed ? "&embed=1" : "";
  const noncePart = pick && pickNonce ? `&pickNonce=${enc(pickNonce)}` : "";
  return `/spaces/${enc(meta.id)}/?${pickPart}theme=${enc(theme)}&v=${enc(String(meta.uiRev || 1))}&r=${nonce}${embedPart}${noncePart}`;
}

function spPostFrame(frame, msg, transfer) {
  if (!frame || !frame.isConnected || !frame.contentWindow) return;
  if (Array.isArray(transfer) && transfer.length) {
    frame.contentWindow.postMessage(msg, "*", transfer);
    return;
  }
  frame.contentWindow.postMessage(msg, "*");
}

function spPushTheme(frame, id) { if (id && typeof dotzTheme !== "undefined") spPostFrame(frame, { source: "dotz-space", id, kind: "theme", theme: dotzTheme.get() }); }
function spPushState(state, frame, id) { if (id && state) spPostFrame(frame, { source: "dotz-space", id, kind: "state", state }); }
function spReplyFrame(id, reqId, payload, frame, transfer) { if (reqId) spPostFrame(frame, { source: "dotz-space", id, reqId, ...payload }, transfer); }

function spResolveImageUrl(id, d) {
  const opts = d && d.opts && typeof d.opts === "object" ? d.opts : null;
  const fitRaw = Number(opts && opts.fit !== undefined ? opts.fit : d && d.fit);
  const fit = Number.isFinite(fitRaw) && fitRaw > 0 ? Math.min(2048, Math.max(64, Math.round(fitRaw))) : 1280;
  const safeAssetPath = raw => {
    if (!id) return "";
    const segs = String(raw || "").replace(/^\/+/, "").split("/").filter(Boolean);
    if (!segs.length || segs.some(s => s === "." || s === ".." || s.includes("\\"))) return "";
    return `/api/spaces/${enc(id)}/assets/${segs.map(enc).join("/")}`;
  };
  if (typeof d.asset === "string" && d.asset.trim()) {
    return safeAssetPath(d.asset.trim());
  }
  const rawRef =
    typeof d.ref === "string" && d.ref.trim()
      ? d.ref.trim()
      : typeof d.path === "string" && d.path.trim()
        ? d.path.trim()
        : typeof d.url === "string" && d.url.trim()
          ? d.url.trim()
          : typeof d.src === "string" && d.src.trim()
            ? d.src.trim()
            : "";
  if (!rawRef) return "";
  if (rawRef.startsWith("asset:")) return safeAssetPath(rawRef.slice(6));
  if (rawRef.startsWith("assets/")) return safeAssetPath(rawRef.slice(7));
  const assetPrefix = id ? `/api/spaces/${enc(id)}/assets/` : "";
  if (assetPrefix && rawRef.startsWith(assetPrefix)) return rawRef;
  if (rawRef.startsWith("/api/file?")) return /([?&])fit=/.test(rawRef) ? rawRef : `${rawRef}&fit=${fit}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawRef)) return "";
  return `/api/file?path=${enc(rawRef)}&fit=${fit}`;
}

async function spHandleLoadImage(id, reqId, d, frame) {
  const url = spResolveImageUrl(id, d || {});
  if (!url || typeof mbDataUrl !== "function") {
    spReplyFrame(id, reqId, { ok: false, error: TX("spaces.image_failed") }, frame);
    return;
  }
  try {
    const dataUrl = await mbDataUrl(url);
    const { buf, mime } = canvasDecodeDataUrl(dataUrl);
    spReplyFrame(id, reqId, { ok: true, result: { data: buf, buffer: buf, mime }, data: buf, buffer: buf, mime }, frame, [buf]);
  } catch (e) {
    spReplyFrame(id, reqId, { ok: false, error: (e && e.message) || TX("spaces.image_failed") }, frame);
  }
}

async function spHandleRenderChart(id, reqId, d, frame) {
  const spec = typeof d.spec === "string" ? d.spec : d.spec && typeof d.spec === "object" ? JSON.stringify(d.spec) : "";
  if (!spec) {
    spReplyFrame(id, reqId, { ok: false, error: TX("spaces.chart_failed") }, frame);
    return;
  }
  const width = typeof d.width === "number" && Number.isFinite(d.width) ? d.width : undefined;
  try {
    const r = await api("/api/chart", "POST", { spec, ...(width !== undefined ? { width } : {}) });
    if (r && r.ok) {
      spReplyFrame(id, reqId, { ok: true, result: { ok: true, light: r.light, dark: r.dark }, light: r.light, dark: r.dark }, frame);
    } else {
      spReplyFrame(id, reqId, { ok: false, error: (r && (r.note || r.error)) || TX("spaces.chart_failed") }, frame);
    }
  } catch (e) {
    spReplyFrame(id, reqId, { ok: false, error: (e && e.message) || TX("spaces.chart_failed") }, frame);
  }
}

function spTriggerDownload(rawPath) {
  const p = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!p || /[\r\n\0]/.test(p) || /^[a-z][a-z0-9+.-]*:/i.test(p) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p)) return false;
  const a = document.createElement("a");
  a.href = `/api/file?path=${enc(p)}&download=1`;
  a.download = p.split("/").pop() || "";
  a.rel = "noopener";
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  return true;
}

async function spHandlePatchState(id, reqId, ops, ctx) {
  const frame = ctx && ctx.frame;
  const onState = ctx && ctx.onState;
  const access = spSpaceAccess(ctx && ctx.detail);
  if (access.readonly) {
    toast(TX("spaces.readonly_error"), true);
    spReplyFrame(id, reqId, { ok: false, error: TX("spaces.readonly_error") }, frame);
    return;
  }
  try {
    const r = await api(`/api/spaces/${enc(id)}/state`, "PATCH", ops && typeof ops === "object" ? ops : {});
    if (onState) onState(r.state);
    if (r && r.sync && r.sync.error) toast(TX("spaces.sync_failed"), true);
    spReplyFrame(id, reqId, { ok: true, state: r.state }, frame);
  } catch (e) {
    const conflict = e.status === 409 || !!(e.data && e.data.conflict);
    const currentState = e.data && e.data.current;
    if (conflict && currentState) {
      if (onState) onState(currentState);
      spPushState(currentState, frame, id);
      toast(TX("spaces.conflict_toast"), true);
    } else {
      toast((e && e.message) || TX("spaces.sync_failed"), true);
    }
    spReplyFrame(
      id,
      reqId,
      {
        ok: false,
        error: e.message,
        ...(conflict ? { conflict: true } : {}),
        ...(currentState !== undefined ? { current: currentState } : {}),
      },
      frame,
    );
  }
}

function spFormatContext(raw) {
  if (raw == null || raw === "") return "";
  if (typeof raw === "string") return raw.trim().slice(0, 1200);
  try {
    return JSON.stringify(raw, null, 2).slice(0, 1200);
  } catch (err) {
    void err;
    return String(raw).slice(0, 1200);
  }
}

function spAskConfirm(prompt, contextText) {
  return new Promise(res => {
    let ok = false;
    const body = el(
      "div",
      { class: "col sp-ask-body" },
      el("pre", { class: "sp-ask-preview", text: prompt }),
      contextText
        ? el(
            "div",
            { class: "tf" },
            el("span", { class: "lb", text: TX("spaces.ask_agent.context_label") }),
            el("pre", { class: "sp-ask-preview sp-ask-ctx", text: contextText }),
          )
        : null,
    );
    dialog({
      classic: true,
      title: TX("spaces.ask_agent.title"),
      body,
      onclose: () => res(ok),
      actions: [
        { label: TX("common.cancel"), onclick: c => c() },
        { label: TX("spaces.ask_agent.send"), kind: "pri", onclick: c => { ok = true; c(); } },
      ],
    });
  });
}

async function spHandleAskAgent(id, reqId, d, ctx) {
  const frame = (ctx && ctx.frame) || null;
  const detail = (ctx && ctx.detail) || null;
  if (spSpaceAccess(detail).untrusted) {
    spReplyFrame(id, reqId, { ok: false, error: TX("spaces.ask_agent.readonly") }, frame);
    return;
  }
  const prompt = String(d.prompt || "").trim().slice(0, 4000);
  if (!prompt) {
    spReplyFrame(id, reqId, { ok: false, error: TX("spaces.ask_agent.empty") }, frame);
    return;
  }
  const now = Date.now();
  if (now - SPS.askAt < 2000) {
    spReplyFrame(id, reqId, { ok: false, error: TX("spaces.ask_agent.rate_limit") }, frame);
    return;
  }
  SPS.askAt = now;
  const contextText = spFormatContext(d.context);
  const ok = await spAskConfirm(prompt, contextText);
  if (!ok) {
    spReplyFrame(id, reqId, { ok: false, error: TX("spaces.ask_agent.denied") }, frame);
    return;
  }
  const title = (ctx && ctx.title) || (detail && detail.meta && detail.meta.title) || id;
  const prefix = TX("spaces.edit_prompt", { title });
  const fullText = contextText ? `${prefix}${prompt}\n\n${contextText}` : `${prefix}${prompt}`;
  const sendTarget = ctx && ctx.side && current === "chat" ? target : MAIN;
  try {
    await api("/api/message", "POST", { ...spMessageBody(fullText, sendTarget), refs: [{ kind: "space", id, label: title }], activeSpace: { id, title, ...(ctx && ctx.side && SPS.subContext ? { subContext: SPS.subContext } : {}) } });
    toast(TX("spaces.ask_agent.sent"));
    spReplyFrame(id, reqId, { ok: true, result: { ok: true } }, frame);
  } catch (e) {
    toast(e.message, true);
    spReplyFrame(id, reqId, { ok: false, error: e.message }, frame);
  }
}

function spReplyAction(id, reqId, payload, frame) {
  if (!reqId) return;
  spPostFrame(frame, { type: "dotz-space:action-result", id, reqId, ...payload });
}

function spActionKindLabel(kind) {
  if (kind === "create_ledger") return TX("spaces.action.kind.create_ledger");
  if (kind === "draft_mail") return TX("spaces.action.kind.draft_mail");
  if (kind === "schedule_reminder") return TX("spaces.action.kind.schedule_reminder");
  if (kind === "share_to_peer") return TX("spaces.action.kind.share_to_peer");
  return String(kind || "");
}

function spActionConfirm(action) {
  return new Promise(res => {
    let ok = false;
    const kindLabel = spActionKindLabel(action.kind);
    const meta = [action.due, action.to || action.contactId].filter(Boolean).join(" \u00B7 ");
    const body = el(
      "div",
      { class: "col sp-ask-body" },
      el("div", { class: "heads" }, el("span", { class: "tag", text: kindLabel })),
      el("pre", { class: "sp-ask-preview", text: action.title }),
      meta ? el("div", { class: "muted", text: meta }) : null,
      action.detail ? el("pre", { class: "sp-ask-preview sp-ask-ctx", text: action.detail }) : null,
    );
    dialog({
      classic: true,
      title: TX("spaces.action.title"),
      body,
      onclose: () => res(ok),
      actions: [
        { label: TX("common.cancel"), onclick: c => c() },
        { label: TX("spaces.action.confirm"), kind: "pri", onclick: c => { ok = true; c(); } },
      ],
    });
  });
}

async function spHandleSpaceAction(id, reqId, rawAction, ctx) {
  const frame = (ctx && ctx.frame) || null;
  const detail = (ctx && ctx.detail) || null;
  const access = spSpaceAccess(detail);
  if (access.readonly || access.untrusted) {
    spReplyAction(id, reqId, { ok: false, error: "read-only" }, frame);
    return;
  }
  const allowed = new Set(["create_ledger", "draft_mail", "schedule_reminder", "share_to_peer"]);
  const raw = rawAction && typeof rawAction === "object" ? rawAction : null;
  const kind = raw && typeof raw.kind === "string" && allowed.has(raw.kind) ? raw.kind : "";
  const title = raw && typeof raw.title === "string" ? raw.title.trim().slice(0, 200) : "";
  if (!kind || !title) {
    spReplyAction(id, reqId, { ok: false, error: TX("spaces.action.failed") }, frame);
    return;
  }
  const action = { kind, title };
  if (typeof raw.detail === "string" && raw.detail.trim()) action.detail = raw.detail.trim().slice(0, 1000);
  if (typeof raw.due === "string" && raw.due.trim()) action.due = raw.due.trim().slice(0, 32);
  if (typeof raw.to === "string" && raw.to.trim()) action.to = raw.to.trim().slice(0, 200);
  if (typeof raw.contactId === "string" && raw.contactId.trim()) action.contactId = raw.contactId.trim().slice(0, 120);
  if (typeof raw.itemId === "string" && raw.itemId.trim()) action.itemId = raw.itemId.trim().slice(0, 120);
  const ok = await spActionConfirm(action);
  if (!ok) {
    spReplyAction(id, reqId, { ok: false, error: TX("spaces.ask_agent.denied") }, frame);
    return;
  }
  try {
    const r = await api(`/api/spaces/${enc(id)}/action`, "POST", { action });
    const result = r && typeof r === "object" ? (r.result && typeof r.result === "object" ? r.result : r) : { ok: true, kind, summary: "" };
    const summary = (result && result.summary) || title;
    toast(TX("spaces.action.done", { summary }));
    spReplyAction(id, reqId, { ok: true, result }, frame);
  } catch (e) {
    const errMsg = (e && e.message) || TX("spaces.action.failed");
    toast(errMsg, true);
    spReplyAction(id, reqId, { ok: false, error: errMsg }, frame);
  }
}

function spBridgeMessage(ev, ctx) {
  const frame = ctx && ctx.frame;
  if (!frame || !frame.isConnected || ev.source !== frame.contentWindow) return;
  const d = ev.data;
  if (!d || typeof d !== "object") return;
  const id = ctx.id;
  const detail = ctx.detail;
  const title = (detail && detail.meta && detail.meta.title) || id;
  const access = spSpaceAccess(detail);
  if (d.type === "dotz-space:action") {
    if (!id || typeof d.id !== "string" || d.id !== id) return;
    spHandleSpaceAction(id, d.reqId, d.action, { frame, detail });
    return;
  }
  if (d.source !== "dotz-space") return;
  if (!id || typeof d.id !== "string" || d.id !== id) return;
  if (d.kind === "ready") {
    if (detail && detail.state) spPushState(detail.state, frame, id);
    spPushTheme(frame, id);
    return;
  }
  if (d.kind === "get-state") {
    if (detail && detail.state) {
      spReplyFrame(id, d.reqId, { ok: true, state: detail.state }, frame);
    } else {
      api(`/api/spaces/${enc(id)}/state`)
        .then(r => spReplyFrame(id, d.reqId, { ok: true, state: r.state }, frame))
        .catch(e => spReplyFrame(id, d.reqId, { ok: false, error: e.message }, frame));
    }
    return;
  }
  if (d.kind === "patch-state") {
    spHandlePatchState(id, d.reqId, d.ops, { frame, detail, onState: ctx.onState });
    return;
  }
  if (d.kind === "ask-agent") {
    spHandleAskAgent(id, d.reqId, d, { frame, title, detail, side: !!ctx.side });
    return;
  }
  if (d.kind === "context" || d.kind === "set-context") {
    if (access.untrusted) return;
    const label = String(d.label ?? d.context ?? "").trim().slice(0, 120);
    if (ctx.onContext) ctx.onContext(label);
    if (d.reqId) spReplyFrame(id, d.reqId, { ok: true, result: { ok: true } }, frame);
    return;
  }
  if (d.kind === "print") {
    spOpenPrint(id);
    if (d.reqId) spReplyFrame(id, d.reqId, { ok: true, result: { ok: true } }, frame);
    return;
  }
  if (d.kind === "copy-text") {
    const text = String(d.text || "").slice(0, 8192);
    if (!text) {
      if (d.reqId) spReplyFrame(id, d.reqId, { ok: false, error: TX("chat.att.copy_failed") }, frame);
      return;
    }
    Promise.resolve(typeof copyText === "function" ? copyText(text) : false).then(
      ok => {
        if (d.reqId) spReplyFrame(id, d.reqId, ok ? { ok: true, result: { ok: true } } : { ok: false, error: TX("chat.att.copy_failed") }, frame);
      },
      err => {
        if (d.reqId) spReplyFrame(id, d.reqId, { ok: false, error: (err && err.message) || TX("chat.att.copy_failed") }, frame);
      },
    );
    return;
  }
  if (d.kind === "load-image" || d.kind === "fetch-data" || d.kind === "open-url" || d.kind === "render-chart" || d.kind === "download-file") {
    if (access.untrusted) { if (d.reqId) spReplyFrame(id, d.reqId, { ok: false, error: TX("spaces.readonly_error") }, frame); return; }
    if (d.kind === "load-image") return spHandleLoadImage(id, d.reqId, d, frame);
    if (d.kind === "fetch-data") return void api(`/api/spaces/${enc(id)}/fetch`, "POST", { url: String(d.url || ""), accept: d.accept, timeoutMs: d.timeoutMs }).then(r => spReplyFrame(id, d.reqId, { ok: true, result: r }, frame), e => spReplyFrame(id, d.reqId, { ok: false, error: (e && e.message) || TX("spaces.sync_failed") }, frame));
    if (d.kind === "open-url") { const u = String(d.url || "").trim(); if (/^https?:\/\//i.test(u)) window.open(u, "_blank", "noopener,noreferrer"); return spReplyFrame(id, d.reqId, { ok: /^https?:\/\//i.test(u) }, frame); }
    if (d.kind === "render-chart") return spHandleRenderChart(id, d.reqId, d, frame);
    const ok = spTriggerDownload(d.path);
    if (d.reqId) spReplyFrame(id, d.reqId, ok ? { ok: true, result: { ok: true } } : { ok: false, error: TX("chat.att.cant_open") }, frame);
  }
}

function spSideReset() {
  if (SPS.frame) {
    try { SPS.frame.src = "about:blank"; } catch (err) { void err; }
  }
  SPS.id = "";
  SPS.detail = null;
  SPS.frame = null;
  SPS.frameRev = 0;
  SPS.subContext = "";
}

function spSideApplyMeta(meta) {
  if (!meta || !meta.id || SPS.id !== meta.id || !SPS.detail || !SPS.detail.meta) return;
  SPS.detail.meta = meta;
  if (typeof spSideSet === "function") spSideSet(meta.id, meta.title, SPS.subContext);
  spSideUpdateHeader();
}

function spSideOnDelete(id) {
  if (id && SPS.id === id) spaceSideClose();
}

function spSideApplyStoredWidth() {
  try {
    const w = Number(localStorage.getItem("dotz.spSideW")), chatEl = $("#v-chat");
    if (chatEl && Number.isFinite(w) && w >= 360 && w <= 1200) chatEl.style.setProperty("--sp-side-w", `${Math.round(w)}px`);
  } catch (err) { void err; }
}

function spSideSplitterNode() {
  const handle = el("div", { class: "sp-splitter", role: "separator", "aria-orientation": "vertical", "aria-label": TX("spaces.side.open") });
  handle.addEventListener("pointerdown", ev => {
    if (narrowChat()) return;
    ev.preventDefault();
    const chatEl = $("#v-chat");
    if (!chatEl || !canvasPane) return;
    const startX = ev.clientX, startW = canvasPane.getBoundingClientRect().width, maxW = Math.max(420, Math.floor(window.innerWidth * 0.72));
    handle.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    if (SPS.frame) SPS.frame.style.pointerEvents = "none";
    const onMove = mv => chatEl.style.setProperty("--sp-side-w", `${Math.max(360, Math.min(maxW, Math.round(startW + (startX - mv.clientX))))}px`);
    const onUp = () => {
      handle.classList.remove("dragging");
      document.body.style.cursor = "";
      if (SPS.frame) SPS.frame.style.pointerEvents = "";
      removeEventListener("pointermove", onMove);
      removeEventListener("pointerup", onUp);
      removeEventListener("pointercancel", onUp);
      try { const curW = Math.round(canvasPane.getBoundingClientRect().width); if (curW >= 360) localStorage.setItem("dotz.spSideW", String(curW)); } catch (err) { void err; }
    };
    addEventListener("pointermove", onMove);
    addEventListener("pointerup", onUp);
    addEventListener("pointercancel", onUp);
  });
  return handle;
}

function spSideHeader(meta, state, detail) {
  const narrow = narrowChat(), access = spSpaceAccess(detail), sub = spFreshnessText(meta, state);
  const roTag = access.readonly ? el("span", { class: access.revoked ? "tag err sp-ro-tag" : "tag off sp-ro-tag", text: access.revoked ? TX("spaces.share.revoked_tag") : TX("spaces.share.readonly_tag") }) : null;
  const ib = (label, ic, onclick, extra) => el("button", { class: "ib", type: "button", "aria-label": label, title: label, onclick, ...(extra || {}) }, icon(ic));
  return el(
    "header",
    { class: "apps-hd sp-side-hd" },
    narrow ? ib(TX("spaces.side.close"), "back", spaceSideClose, { title: TX("common.close") }) : null,
    el("span", { class: "cv-av app-av", "aria-hidden": "true" }, spIcon(meta)),
    el("div", { class: "apps-hb" }, el("div", { class: "heads sp-hd-title" }, el("h2", { class: "apps-n", text: meta.title }), roTag), sub ? el("div", { class: "sp-side-meta" }, el("span", { class: "apps-p", text: sub })) : null),
    el(
      "div",
      { class: "sp-side-acts" },
      ib(TX("spaces.share.btn"), "network", () => { if (typeof spShareDialog === "function") spShareDialog(meta); }, { "data-sp-act": "share" }),
      access.readonly ? null : ib(TX("spaces.history"), "list", () => { if (typeof spHistoryOpen === "function") spHistoryOpen(meta, { readonly: access.readonly }); }, { "data-sp-act": "history" }),
      ib(TX("spaces.print_pdf"), "print", () => spOpenPrint(meta.id), { "data-sp-act": "print" }),
      ib(TX("spaces.menu"), "more", ev => { if (typeof spMenu === "function") spMenu(ev.currentTarget, meta, { readonly: access.readonly, viewer: access.viewer, narrow, side: true, onReload: () => spSideSyncChanged(meta.id, true) }); }, { "data-sp-act": "more", "aria-haspopup": "listbox", "aria-expanded": "false" }),
      ib(TX("spaces.side.fullscreen"), "open", () => { const curId = meta.id; spaceSideClose(); go("space", curId); }),
      narrow ? null : ib(TX("spaces.side.close"), "close", spaceSideClose, { title: TX("common.close") }),
    ),
  );
}

function spSideConverge(detail, frame, prevConv) {
  if (!detail || !detail.meta || typeof spConvergeBar !== "function") return null;
  const access = spSpaceAccess(detail);
  return spConvergeBar(detail.meta, detail.state, {
    readonly: access.readonly,
    frame,
    side: true,
    open: spConvShouldOpen(prevConv, detail.state, access.readonly),
    onState: st => {
      if (SPS.detail && SPS.detail.meta && SPS.detail.meta.id === detail.meta.id) {
        SPS.detail.state = st;
        spSideUpdateHeader();
      }
    },
  });
}

function spSideUpdateHeader() {
  if (!SPS.id || !SPS.detail || !SPS.detail.meta || canvasPane.hidden) return;
  const old = $(".sp-side-hd", canvasPane);
  const nextHd = spSideHeader(SPS.detail.meta, SPS.detail.state, SPS.detail);
  if (old) old.replaceWith(nextHd);
  const prevConv = $(".sp-conv-bar", canvasPane);
  const nextConv = spSideConverge(SPS.detail, SPS.frame, prevConv);
  if (prevConv) nextConv ? prevConv.replaceWith(nextConv) : prevConv.remove();
  else if (nextConv && nextHd.isConnected) nextHd.after(nextConv);
}

function spSideRenderError(id, status) {
  const head = el(
    "header",
    { class: "apps-hd sp-side-hd" },
    el("span", { class: "cv-av app-av", "aria-hidden": "true" }, icon("spaces")),
    el("div", { class: "apps-hb" }, el("h2", { class: "apps-n", text: id })),
    el(
      "button",
      {
        class: "ib",
        type: "button",
        "aria-label": TX("spaces.side.close"),
        title: TX("common.close"),
        onclick: spaceSideClose,
      },
      icon("close"),
    ),
  );
  const body = el(
    "div",
    { class: "sp-side-empty" },
    emptyNode(status === 404 ? TX("spaces.not_found") : TX("spaces.detail_failed"), status === 404 ? null : () => spaceSideOpen(id)),
  );
  clear(canvasPane).append(head, body);
}

function spaceSideClose() {
  spSideReset();
  if (typeof spSideSet === "function") spSideSet("", "", "");
  canvasClose();
}

function spSideMountFrame(pane, r, preserveSubContext = false) {
  const prevSub = preserveSubContext ? SPS.subContext : "";
  if (SPS.frame) {
    try { spPostFrame(SPS.frame, { source: "dotz-space", id: r.meta.id, kind: "save-view" }); } catch (err) { void err; }
    try { SPS.frame.src = "about:blank"; } catch (err) { void err; }
  }
  SPS.detail = r;
  SPS.frameRev = (r.meta && r.meta.uiRev) || 1;
  SPS.subContext = prevSub;
  if (typeof spSideSet === "function") spSideSet(r.meta.id, r.meta.title, prevSub);
  spSideApplyStoredWidth();
  const frame = el("iframe", {
    class: "apps-frame sp-frame sp-side-frame",
    sandbox: "allow-scripts allow-forms",
    referrerpolicy: "no-referrer",
    src: spFrameSrc(r.meta, SPS.nonce, { embed: true }),
    title: r.meta.title,
  });
  SPS.frame = frame;
  const conv = spSideConverge(r, frame, null);
  clear(pane).append(...[spSideSplitterNode(), spSideHeader(r.meta, r.state, r), conv, frame].filter(Boolean));
}

async function spaceSideOpen(id, reload = false) {
  if (!id) return;
  if (typeof current === "string" && current !== "chat") go("chat");
  const same = SPS.id === id && !canvasPane.hidden && SPS.frame && SPS.frame.isConnected && !reload;
  if (same) return;
  const pane = canvasMount("space");
  SPS.id = id;
  SPS.detail = null;
  SPS.frame = null;
  SPS.frameRev = 0;
  SPS.subContext = "";
  SPS.narrow = narrowChat();
  if (reload) SPS.nonce++;
  pane.append(el("div", { class: "sp-side-empty" }, emptyNode(TX("common.loading"))));
  try {
    const r = await api(`/api/spaces/${enc(id)}`);
    if (SPS.id !== id || canvasPane.hidden) return;
    spSideMountFrame(pane, r, false);
  } catch (e) {
    if (SPS.id !== id || canvasPane.hidden) return;
    if (typeof spSideSet === "function") spSideSet("", "", "");
    spSideRenderError(id, e.status);
  }
}

async function spSideSyncChanged(id, forceFrame) {
  try {
    const r = await api(`/api/spaces/${enc(id)}`);
    if (SPS.id !== id || current !== "chat" || canvasPane.hidden) return;
    const nextRev = (r.meta && r.meta.uiRev) || 1;
    const needReload = forceFrame || !SPS.frame || !SPS.frame.isConnected || nextRev !== SPS.frameRev;
    if (needReload) {
      SPS.nonce++;
      spSideMountFrame(canvasPane, r, true);
    } else {
      SPS.detail = r;
      if (typeof spSideSet === "function") spSideSet(r.meta.id, r.meta.title, SPS.subContext);
      if (r.state) spPushState(r.state, SPS.frame, id);
      spSideUpdateHeader();
    }
  } catch (err) {
    void err;
    if (SPS.id === id && current === "chat" && !canvasPane.hidden) {
      toast(TX("spaces.sync_failed"), true);
    }
  }
}

function spSideLive(e) {
  const cid = e && typeof e === "object" ? e.id || e.spaceId || "" : "";
  if (!SPS.id || cid !== SPS.id) return;
  if (current !== "chat" || canvasPane.hidden) {
    if (e.kind === "space_changed" && e.op === "deleted") {
      spSideReset();
      if (typeof spSideSet === "function") spSideSet("", "", "");
    }
    return;
  }
  if (e.kind === "space_converged") {
    if (e.state) {
      if (SPS.detail) SPS.detail.state = e.state;
      spPushState(e.state, SPS.frame, SPS.id);
      spSideUpdateHeader();
    } else {
      spSideSyncChanged(SPS.id, false);
    }
    return;
  }
  if (e.kind === "space_state" && e.state) {
    if (SPS.detail) SPS.detail.state = e.state;
    spPushState(e.state, SPS.frame, SPS.id);
    spSideUpdateHeader();
    return;
  }
  if (e.kind === "space_state_rev") {
    const id = SPS.id;
    api(`/api/spaces/${enc(id)}/state`)
      .then(r => {
        if (SPS.id !== id || current !== "chat" || canvasPane.hidden || !r || !r.state) return;
        if (SPS.detail) SPS.detail.state = r.state;
        spPushState(r.state, SPS.frame, id);
        spSideUpdateHeader();
      })
      .catch(err => {
        void err;
        if (SPS.id === id && current === "chat" && !canvasPane.hidden) {
          toast(TX("spaces.sync_failed"), true);
        }
      });
    return;
  }
  if (e.kind === "space_changed") {
    if (e.op === "deleted") {
      const title = (SPS.detail && SPS.detail.meta && SPS.detail.meta.title) || SPS.id;
      toast(TX("spaces.remote_deleted", { title }), true);
      spaceSideClose();
    } else if (e.op === "updated" || e.op === "rollback" || e.op === "refreshed") {
      spSideSyncChanged(SPS.id, e.op === "rollback");
    }
  }
}

addEventListener("message", ev => {
  if (!SPS.frame || !SPS.id) return;
  spBridgeMessage(ev, {
    frame: SPS.frame,
    id: SPS.id,
    detail: SPS.detail,
    side: true,
    onState: st => {
      if (SPS.detail && SPS.detail.meta && SPS.detail.meta.id === SPS.id) {
        SPS.detail.state = st;
        spSideUpdateHeader();
      }
    },
    onContext: label => {
      SPS.subContext = label;
      if (typeof spSideSubContextSet === "function") spSideSubContextSet(label);
    },
  });
});

addEventListener("dotz-theme", () => {
  if (SPS.frame && SPS.id) spPushTheme(SPS.frame, SPS.id);
});

addEventListener("resize", () => {
  if (SPS.id && SPS.detail && SPS.narrow !== narrowChat()) {
    SPS.narrow = narrowChat();
    spSideUpdateHeader();
  }
});
