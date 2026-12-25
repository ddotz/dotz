const SPS = {
  id: "",
  detail: null,
  frame: null,
  frameRev: 0,
  nonce: 0,
  pickNonce: "",
  subContext: "",
  narrow: null,
  askAt: 0,
};

function spMakeNonce() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, "0")).join("");
}

function spSpaceAccess(detail) {
  const sh = detail && detail.sharing ? detail.sharing : null;
  const revoked = !!(sh && sh.revoked);
  const viewer = !!(sh && sh.role === "viewer");
  const readonly = revoked || viewer;
  const remoteAuthored = !!(sh && sh.role && sh.role !== "owner");
  const untrusted = readonly || remoteAuthored;
  return { revoked, viewer, readonly, remoteAuthored, untrusted };
}

function spPrintHref(id) {
  return `/spaces/${enc(id)}/?theme=light&print=1`;
}

function spOpenPrint(id) {
  if (!id) return;
  window.open(spPrintHref(id), "_blank", "noopener");
}

function spFrameSrc(meta, nonce, opts) {
  const theme = typeof dotzTheme !== "undefined" ? dotzTheme.get() : "light";
  const pick = !(opts && opts.pick === false);
  const pickNonce = opts && opts.pickNonce ? String(opts.pickNonce) : "";
  const pickPart = pick ? "pick=1&" : "";
  const noncePart = pick && pickNonce ? `&pickNonce=${enc(pickNonce)}` : "";
  return `/spaces/${enc(meta.id)}/?${pickPart}theme=${enc(theme)}&v=${enc(String(meta.uiRev || 1))}&r=${nonce}${noncePart}`;
}

function spPostFrame(frame, msg, transfer) {
  if (!frame || !frame.isConnected || !frame.contentWindow) return;
  if (Array.isArray(transfer) && transfer.length) {
    frame.contentWindow.postMessage(msg, "*", transfer);
    return;
  }
  frame.contentWindow.postMessage(msg, "*");
}

function spPushTheme(frame, id) {
  if (!id || typeof dotzTheme === "undefined") return;
  spPostFrame(frame, { source: "dotz-space", id, kind: "theme", theme: dotzTheme.get() });
}

function spSyncFramePicks(frame) {
  spPostFrame(frame, { source: "dotz-pick", kind: "sync", ids: PICK.filter(p => p.remote).map(p => p.id) });
}

function spPushState(state, frame, id) {
  if (!id || !state) return;
  spPostFrame(frame, { source: "dotz-space", id, kind: "state", state });
}

function spReplyFrame(id, reqId, payload, frame, transfer) {
  if (!reqId) return;
  spPostFrame(frame, { source: "dotz-space", id, reqId, ...payload }, transfer);
}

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
    if (onState) onState(r.state, r.canUndo !== false);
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
  const prefix = TX("spaces.edit_prompt", { title, id });
  const fullText = contextText ? `${prefix}${prompt}\n\n${contextText}` : `${prefix}${prompt}`;
  const sendTarget = ctx && ctx.side && current === "chat" ? target : MAIN;
  try {
    await api("/api/message", "POST", spMessageBody(fullText, sendTarget));
    toast(TX("spaces.ask_agent.sent"));
    spReplyFrame(id, reqId, { ok: true, result: { ok: true } }, frame);
  } catch (e) {
    toast(e.message, true);
    spReplyFrame(id, reqId, { ok: false, error: e.message }, frame);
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
  if (d.source === "dotz-pick") {
    const msgNonce =
      typeof d.nonce === "string"
        ? d.nonce
        : typeof d.pickNonce === "string"
          ? d.pickNonce
          : d.pick && typeof d.pick.nonce === "string"
            ? d.pick.nonce
            : "";
    if (d.kind === "pick") {
      if (access.untrusted) return;
      if (!ctx.pickNonce || msgNonce !== ctx.pickNonce) return;
      spPick(d.pick, id, title);
      return;
    }
    if (d.kind === "load-image") {
      if (access.untrusted || !ctx.pickNonce || msgNonce !== ctx.pickNonce) return;
      canvasHandlePickLoadImage(frame, d, raw => spResolveImageUrl(id, raw));
      return;
    }
    return;
  }
  if (d.source !== "dotz-space") return;
  if (!id || typeof d.id !== "string" || d.id !== id) return;
  if (d.kind === "ready") {
    if (detail && detail.state) spPushState(detail.state, frame, id);
    spPushTheme(frame, id);
    if (!access.untrusted) spSyncFramePicks(frame);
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
  if (d.kind === "load-image") {
    spHandleLoadImage(id, d.reqId, d, frame);
    return;
  }
  if (d.kind === "render-chart") {
    spHandleRenderChart(id, d.reqId, d, frame);
    return;
  }
  if (d.kind === "print") {
    spOpenPrint(id);
    spReplyFrame(id, d.reqId, { ok: true, result: { ok: true } }, frame);
    return;
  }
  if (d.kind === "download-file") {
    const ok = spTriggerDownload(d.path);
    if (d.reqId) spReplyFrame(id, d.reqId, ok ? { ok: true, result: { ok: true } } : { ok: false, error: TX("chat.att.cant_open") }, frame);
    return;
  }
  if (d.kind === "context" || d.kind === "set-context") {
    const label = String(d.label ?? d.context ?? "").trim().slice(0, 120);
    if (ctx.onContext) ctx.onContext(label);
    if (d.reqId) spReplyFrame(id, d.reqId, { ok: true, result: { ok: true } }, frame);
  }
}

function spSideReset() {
  SPS.id = "";
  SPS.detail = null;
  SPS.frame = null;
  SPS.frameRev = 0;
  SPS.pickNonce = "";
  SPS.subContext = "";
}

function spSideSyncPicks() {
  if (SPS.frame && !spSpaceAccess(SPS.detail).untrusted) spSyncFramePicks(SPS.frame);
}

async function spUndoState(id, ctx) {
  if (!id) return;
  const btn = ctx && ctx.btn;
  const run = async () => {
    try {
      const r = await api(`/api/spaces/${enc(id)}/undo`, "POST", {});
      if (r && r.state) {
        if (ctx && ctx.onState) ctx.onState(r.state, !!r.canUndo);
        if (ctx && ctx.frame) spPushState(r.state, ctx.frame, id);
      }
      toast(TX("spaces.undo.done"));
    } catch (e) {
      toast(e && e.status === 409 ? TX("spaces.undo.empty") : (e && e.message) || TX("spaces.undo.failed"), true);
    }
  };
  if (btn) await busy(btn, run);
  else await run();
}

function spUndoButton(meta, opts) {
  if (!opts || opts.readonly) return null;
  return el("button", {
    class: "btn text sm sp-undo-btn",
    type: "button",
    "data-sp-act": "undo",
    disabled: !opts.canUndo,
    "aria-label": TX("spaces.undo.btn"),
    title: TX("spaces.undo.btn"),
    text: TX("spaces.undo.btn"),
    onclick: ev => spUndoState(meta.id, { btn: ev.currentTarget, frame: opts.frame, onState: opts.onState }),
  });
}

function spSideHeader(meta, state, detail) {
  const narrow = narrowChat();
  const access = spSpaceAccess(detail);
  const canUndo = !!(detail && detail.canUndo);
  const sub = spFreshnessText(meta, state);
  const roTag = access.readonly
    ? el("span", {
        class: access.revoked ? "tag err sp-ro-tag" : "tag off sp-ro-tag",
        text: access.revoked ? TX("spaces.share.revoked_tag") : TX("spaces.share.readonly_tag"),
      })
    : null;
  return el(
    "header",
    { class: "apps-hd sp-side-hd" },
    narrow
      ? el(
          "button",
          {
            class: "ib",
            type: "button",
            "aria-label": TX("spaces.side.close"),
            title: TX("common.close"),
            onclick: spaceSideClose,
          },
          icon("back"),
        )
      : null,
    el("span", { class: "cv-av app-av", "aria-hidden": "true" }, spIcon(meta.icon)),
    el(
      "div",
      { class: "apps-hb" },
      el("div", { class: "heads sp-hd-title" }, el("h2", { class: "apps-n", text: meta.title }), roTag),
      sub ? el("p", { class: "apps-p", text: sub }) : null,
      access.untrusted ? null : pkHint(),
    ),
    spUndoButton(meta, {
      readonly: access.readonly,
      canUndo,
      frame: SPS.frame,
      onState: (st, nextUndo) => {
        if (SPS.detail && SPS.detail.meta && SPS.detail.meta.id === meta.id) {
          SPS.detail.state = st;
          SPS.detail.canUndo = nextUndo;
          spSideUpdateHeader();
        }
      },
    }),
    el(
      "button",
      {
        class: "ib",
        type: "button",
        "data-sp-act": "print",
        "aria-label": TX("spaces.print_pdf"),
        title: TX("spaces.print_pdf"),
        onclick: () => spOpenPrint(meta.id),
      },
      icon("download"),
    ),
    el(
      "button",
      {
        class: "ib",
        type: "button",
        "aria-label": TX("spaces.side.fullscreen"),
        title: TX("spaces.side.fullscreen"),
        onclick: () => {
          const curId = meta.id;
          spaceSideClose();
          go("space", curId);
        },
      },
      icon("open"),
    ),
    narrow
      ? null
      : el(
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
}

function spSideUpdateHeader() {
  if (!SPS.id || !SPS.detail || !SPS.detail.meta || canvasPane.hidden) return;
  const old = $(".sp-side-hd", canvasPane);
  if (old) old.replaceWith(spSideHeader(SPS.detail.meta, SPS.detail.state, SPS.detail));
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

function spSideMountFrame(pane, r) {
  const access = spSpaceAccess(r);
  const pickNonce = access.untrusted ? "" : spMakeNonce();
  SPS.detail = r;
  SPS.frameRev = (r.meta && r.meta.uiRev) || 1;
  SPS.pickNonce = pickNonce;
  SPS.subContext = "";
  if (typeof spSideSet === "function") spSideSet(r.meta.id, r.meta.title, "");
  const frame = el("iframe", {
    class: "apps-frame sp-frame sp-side-frame",
    sandbox: "allow-scripts allow-forms",
    referrerpolicy: "no-referrer",
    src: spFrameSrc(r.meta, SPS.nonce, { pick: !access.untrusted, pickNonce }),
    title: r.meta.title,
  });
  SPS.frame = frame;
  clear(pane).append(spSideHeader(r.meta, r.state, r), frame);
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
  SPS.pickNonce = "";
  SPS.subContext = "";
  SPS.narrow = narrowChat();
  if (reload) SPS.nonce++;
  pane.append(el("div", { class: "sp-side-empty" }, emptyNode(TX("common.loading"))));
  try {
    const r = await api(`/api/spaces/${enc(id)}`);
    if (SPS.id !== id || canvasPane.hidden) return;
    spSideMountFrame(pane, r);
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
    const needReload = forceFrame || !SPS.frame || !SPS.frame.isConnected || nextRev > SPS.frameRev;
    if (needReload) {
      SPS.nonce++;
      spSideMountFrame(canvasPane, r);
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
  if (!SPS.id || !e || typeof e !== "object" || e.id !== SPS.id) return;
  if (current !== "chat" || canvasPane.hidden) {
    if (e.kind === "space_changed" && e.op === "deleted") {
      spSideReset();
      if (typeof spSideSet === "function") spSideSet("", "", "");
    }
    return;
  }
  if (e.kind === "space_state" && e.state) {
    if (SPS.detail) {
      const prevRev = (SPS.detail.state && SPS.detail.state.rev) || 0;
      SPS.detail.state = e.state;
      if (e.state.rev > prevRev) SPS.detail.canUndo = true;
    }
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
    pickNonce: SPS.pickNonce,
    side: true,
    onState: (st, canUndo) => {
      if (SPS.detail && SPS.detail.meta && SPS.detail.meta.id === SPS.id) {
        SPS.detail.state = st;
        if (typeof canUndo === "boolean") SPS.detail.canUndo = canUndo;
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
