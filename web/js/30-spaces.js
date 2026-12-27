const SP = {
  items: [],
  errors: [],
  loaded: false,
  fail: false,
  filter: "all",
  view: "grid",
  cur: "",
  detail: null,
  detailFail: false,
  loading: false,
  frame: null,
  frameId: "",
  frameRev: 0,
  nonce: 0,
  pickNonce: "",
};

const spIcon = s => icon(typeof spArchIcon === "function" ? spArchIcon(s) : typeof s === "string" && ICONS[s] ? s : "spaces");

function spListRoot() {
  return $("#v-spaces");
}

function spDetailRoot() {
  return $("#v-space");
}

function spSyncPicks() {
  if (SP.frame && !spSpaceAccess(SP.detail).untrusted) spSyncFramePicks(SP.frame);
}

function spPick(d, spaceId, spaceTitle) {
  if (!d || typeof d.id !== "string" || !d.id) return;
  if (PICK.length >= 10) {
    toast(TX("apps.canvas.pick_max"), true);
    return;
  }
  if (PICK.some(p => p.remote && p.id === d.id)) return;
  const curId = spaceId || SP.cur || "unknown";
  const curTitle = spaceTitle || (SP.detail && SP.detail.meta && SP.detail.meta.title) || "";
  pkAdd({
    id: d.id,
    n: PICK.length + 1,
    tag: String(d.tag || "div").toLowerCase(),
    sel: String(d.sel || ""),
    text: String(d.text || "").slice(0, 200),
    html: String(d.html || "").slice(0, 600),
    view: `space:${curId}`,
    title: String(d.title || curTitle),
    node: null,
    doc: null,
    frame: null,
    remote: true,
  });
}

function spApplyDetailState(id, st, nextUndo) {
  if (SP.detail && SP.detail.meta && SP.detail.meta.id === id) {
    SP.detail.state = st;
    if (typeof nextUndo === "boolean") SP.detail.canUndo = nextUndo;
    spUpdateHeader();
  }
}

function spHandleMessage(ev) {
  spBridgeMessage(ev, {
    frame: SP.frame,
    id: SP.cur,
    detail: SP.detail,
    pickNonce: SP.pickNonce,
    side: false,
    onState: (st, canUndo) => spApplyDetailState(SP.cur, st, canUndo),
  });
}

addEventListener("message", spHandleMessage);
addEventListener("dotz-theme", () => {
  if (SP.frame && SP.cur) spPushTheme(SP.frame, SP.cur);
});

async function spFollowupsLoad() {
  try {
    const r = await api("/api/spaces/proactive?all=1");
    if (typeof spFollowupsSet === "function") spFollowupsSet(Array.isArray(r.followups) ? r.followups : []);
    if (current === "spaces") spRenderList();
  } catch (err) {
    void err;
  }
}

async function spListLoad() {
  SP.fail = false;
  spFollowupsLoad();
  try {
    const r = await api("/api/spaces");
    SP.items = Array.isArray(r.items) ? r.items : [];
    SP.errors = Array.isArray(r.errors) ? r.errors : [];
    SP.loaded = true;
    if (typeof spChatSeed === "function") spChatSeed(SP.items);
  } catch (err) {
    void err;
    SP.fail = true;
  }
  if (current === "spaces") spRenderList();
}

function spPaintToggles(rootEl) {
  const root = rootEl || spListRoot();
  if (!root) return;
  for (const btn of root.querySelectorAll(".sp-filters .chip[data-sp-filter]")) {
    const on = btn.dataset.spFilter === SP.filter;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-selected", String(on));
  }
  for (const btn of root.querySelectorAll(".sp-view-tog [data-sp-view]")) {
    const on = btn.dataset.spView === SP.view;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
  }
}

async function spCreateSubmit(ev) {
  ev.preventDefault();
  const form = ev.currentTarget;
  const inp = $(".sp-create-in", form);
  const btn = $(".sp-create-btn", form);
  const req = inp ? inp.value.trim() : "";
  if (!req) {
    if (inp) inp.focus();
    return;
  }
  const reqTarget = typeof target === "string" && target ? target : MAIN;
  await busy(btn, async () => {
    const r = await api("/api/spaces/smart-create", "POST", {
      prompt: req,
      target: reqTarget,
      gatherContext: true,
    });
    if (inp) inp.value = "";
    const meta = (r && r.space && r.space.meta) || (r && r.meta);
    if (meta && meta.id) {
      SP.items = [meta, ...SP.items.filter(item => item.id !== meta.id)];
      if (typeof spChatSeed === "function") spChatSeed(SP.items);
      spListLoad();
      if (!narrowChat() && typeof spaceSideOpen === "function") spaceSideOpen(meta.id);
      else go("space", meta.id);
      const arch = meta.archetype || (r && r.inferred && r.inferred.archetype) || "tracker";
      const archLabel = typeof spArchLabel === "function" ? spArchLabel(arch) : arch;
      if (r && r.needsEnrichment === true) {
        const fillPrompt = TX("spaces.create.fill_prompt", { title: meta.title, id: meta.id, arch: archLabel, req });
        api("/api/message", "POST", spMessageBody(fillPrompt, reqTarget)).catch(e => {
          toast((e && e.message) || TX("spaces.sync_failed"), true);
        });
        toast(TX("spaces.create.shell_ready"));
      } else if (r && r.seededCount > 0) {
        toast(TX("spaces.create.smart_ready", { title: meta.title, n: r.seededCount }));
      } else {
        toast(TX("spaces.create.arch_ready", { title: meta.title }));
      }
    }
  });
}

function spShareTag(s) {
  if (!s.shared) return null;
  const text = s.shared.revoked
    ? TX("spaces.shared_revoked_tag")
    : s.shared.role === "owner"
      ? TX("spaces.shared_count_tag", { n: s.shared.memberCount || 1 })
      : TX("spaces.shared_received_tag");
  return el("span", { class: s.shared.revoked ? "tag err" : "tag", text });
}

function spCardMetaNode(s) {
  const sum = String(s.summaryLine || "").trim();
  if (!sum) return null;
  const parts = sum.split(/\s*[\u00B7|]\s*/).filter(Boolean);
  const progIdx = parts.findIndex(p => /(\d+)\s*\/\s*(\d+)\s*\uC644\uB8CC/.test(p));
  if (progIdx >= 0) {
    const m = /(\d+)\s*\/\s*(\d+)\s*\uC644\uB8CC/.exec(parts[progIdx]);
    const done = Number(m[1]), total = Number(m[2]);
    if (total > 0) {
      const pct = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
      const rest = parts.filter((_, i) => i !== progIdx).map(p => el("span", { class: "sp-card-stat", text: p }));
      const prog = el(
        "span",
        { class: "sp-card-prog", role: "progressbar", "aria-valuenow": String(done), "aria-valuemax": String(total), "aria-label": m[0] },
        el("span", { class: "sp-prog-track", "aria-hidden": "true" }, el("span", { class: "sp-prog-fill", style: `width:${pct}%` })),
        el("span", { class: "sp-prog-lbl", text: `${done}/${total}` }),
      );
      return el("div", { class: "sp-card-meta" }, prog, ...rest);
    }
  }
  return el("div", { class: "sp-card-meta" }, ...parts.map(p => el("span", { class: "sp-card-stat", text: p })));
}

function spListRow(s) {
  const stamp = s.stateUpdatedAt || s.updatedAt || s.createdAt;
  const when = spRelTime(stamp);
  const shTag = spShareTag(s);
  const pendTag = s.pendingConvergeCount > 0 ? el("span", { class: "tag pri", text: TX("spaces.converge.card_pending", { count: s.pendingConvergeCount }) }) : null;
  const archAttr = s.archetype ? { "data-arch": s.archetype } : {};
  const pinTag = s.pinned ? el("span", { class: "tag pri", text: TX("spaces.pinned_tag") }) : null;
  const whenEl = when ? el("span", { class: "sup sp-when", title: kstStamp(stamp), text: when }) : null;
  const open = () => go("space", s.id);
  if (SP.view !== "list") {
    const sub = s.description && s.description !== s.title && s.description !== s.summaryLine ? s.description : "";
    return el(
      "button",
      { class: "sp-card", type: "button", "data-space-id": s.id, onclick: open },
      el("div", { class: "sp-card-top" }, el("div", { class: "sp-card-lead" }, el("span", { class: "sp-card-ic", "aria-hidden": "true", ...archAttr }, spIcon(s)), pinTag, shTag, pendTag), whenEl),
      el("div", { class: "sp-card-body" }, el("div", { class: "sp-card-title", text: s.title }), sub ? el("div", { class: "sp-card-sub", text: sub }) : null),
      spCardMetaNode(s),
    );
  }
  const metaText = s.summaryLine || s.description || spFreshnessText(s);
  return el(
    "button",
    { class: "li tap sp-row", type: "button", "data-space-id": s.id, onclick: open },
    el("span", { class: "lead sp-av", "aria-hidden": "true", ...archAttr }, spIcon(s)),
    el("span", { class: "tx" }, el("div", { class: "heads" }, el("span", { class: "hd sp-row-title", text: s.title }), pinTag, shTag, pendTag), metaText ? el("div", { class: "sup sp-row-desc", text: metaText }) : null),
    el("span", { class: "li-end sp-row-end" }, whenEl, icon("chev", "sp-chev")),
  );
}

function spErrorRow(err) {
  return el("div", { class: "li sp-err" }, el("span", { class: "lead", "aria-hidden": "true" }, icon("file")), el("span", { class: "tx" }, el("div", { class: "hd", text: err.id || "" }), el("div", { class: "sup sp-err-msg", text: err.reason || "" })));
}

function spEnsureListShell(root) {
  const existing = $(".sp-shell", root);
  if (existing) return existing;
  const fuWrap = el("div", { class: "sp-fu-wrap" });
  const form = el(
    "form",
    { class: "sp-create", onsubmit: spCreateSubmit },
    el(
      "div",
      { class: "sp-create-box" },
      el("input", { class: "sp-create-in", type: "text", placeholder: TX("spaces.create.placeholder"), "aria-label": TX("spaces.create.label"), autocomplete: "off" }),
    ),
    el("button", { class: "btn fill sp-create-btn", type: "submit", text: TX("spaces.create.submit") }),
  );
  const chips = el(
    "div",
    { class: "chips sp-filters", role: "tablist" },
    ...[
      ["all", TX("spaces.filter.all")],
      ["pinned", TX("spaces.filter.pinned")],
      ["shared", TX("spaces.filter.shared")],
    ].map(([k, label]) => el("button", { type: "button", role: "tab", class: "chip", "aria-selected": "false", "data-sp-filter": k, text: label, onclick: () => { SP.filter = k; spRenderList(); } })),
  );
  const viewTog = el(
    "div",
    { class: "sp-view-tog", role: "group", "aria-label": TX("spaces.view.label") },
    ...[
      ["grid", "grid", TX("spaces.view.grid")],
      ["list", "list", TX("spaces.view.list")],
    ].map(([mode, ic, label]) => el("button", { type: "button", class: "sp-view-btn", "data-sp-view": mode, "aria-label": label, title: label, "aria-pressed": "false", onclick: () => { if (SP.view === mode) return; SP.view = mode; spRenderList(); } }, icon(ic))),
  );
  const bar = el(
    "div",
    { class: "sp-bar" },
    chips,
    el(
      "div",
      { class: "sp-bar-end" },
      viewTog,
      el("button", { type: "button", class: "btn tonal sm sp-net-btn", onclick: () => go("network") }, icon("network"), el("span", { text: TX("spaces.network_btn") })),
    ),
  );
  const shell = el("div", { class: "sp-shell" }, fuWrap, form, bar, el("div", { class: "sp-list-body" }));
  clear(root).append(shell);
  return shell;
}

function spRenderList() {
  const root = spListRoot();
  if (!root) return;
  const shell = spEnsureListShell(root);
  spPaintToggles(root);

  const fuWrap = $(".sp-fu-wrap", shell);
  const followups = typeof spFollowupsGet === "function" ? spFollowupsGet() : [];
  clear(fuWrap);
  if (followups.length) {
    fuWrap.append(
      el("div", { class: "sec sp-fu-sec", text: TX("spaces.followups.title") }),
      el("div", { class: "list sp-fu-list" }, ...followups.map(spFollowupRow)),
    );
  }

  const body = $(".sp-list-body", shell);
  const nodes = [];
  if (!SP.loaded && !SP.fail) {
    nodes.push(emptyNode(TX("common.loading")));
  } else if (SP.fail && !SP.items.length) {
    nodes.push(emptyNode(TX("spaces.load_failed"), () => spListLoad()));
  } else {
    const filtered =
      SP.filter === "pinned"
        ? SP.items.filter(s => s.pinned)
        : SP.filter === "shared"
          ? SP.items.filter(s => !!s.shared)
          : SP.items;
    if (!filtered.length) {
      nodes.push(
        SP.filter === "pinned"
          ? emptyNode(TX("spaces.empty_pinned"))
          : SP.filter === "shared"
            ? emptyNode(TX("spaces.empty_shared"))
            : emptyNode(TX("spaces.empty"), null, { more: [el("div", { class: "sup", text: TX("spaces.empty_hint") })] }),
      );
    } else {
      nodes.push(el("div", { class: SP.view === "list" ? "list sp-list" : "sp-list sp-grid" }, ...filtered.map(spListRow)));
    }
  }
  if (SP.errors.length) {
    nodes.push(
      el("div", { class: "sec", text: TX("spaces.err_title") }),
      el("div", { class: "list sp-errors" }, ...SP.errors.map(spErrorRow)),
    );
  }
  clear(body).append(...nodes);
}

function spEditWithAgent(meta) {
  cuAsk(TX("spaces.edit_prompt", { title: meta.title, id: meta.id }), MAIN);
}

async function spTogglePin(meta) {
  try {
    const r = await api(`/api/spaces/${enc(meta.id)}`, "PATCH", { pinned: !meta.pinned });
    if (SP.detail && SP.detail.meta && SP.detail.meta.id === meta.id) {
      SP.detail.meta = r.meta;
      spUpdateHeader();
    }
    toast(r.meta.pinned ? TX("spaces.pinned_toast") : TX("spaces.unpinned_toast"));
    spListLoad();
  } catch (e) {
    toast(e.message, true);
  }
}

function spReloadFrame() {
  if (!SP.detail || !SP.detail.meta) return;
  SP.nonce++;
  SP.frameId = "";
  spRenderDetail();
}

async function spRestoreSpace(id, title, trashId) {
  try {
    await api("/api/spaces/restore", "POST", { id, removedName: trashId });
    toast(TX("spaces.restored_toast", { title }));
    await spListLoad();
    go("space", id);
  } catch (e) {
    toast((e && e.message) || TX("spaces.restore_failed"), true);
  }
}

async function spDelete(meta) {
  const sure = await ask(
    TX("spaces.delete_title", { title: meta.title }),
    TX("spaces.delete_body"),
    TX("common.delete"),
    true,
  );
  if (!sure) return;
  try {
    const r = await api(`/api/spaces/${enc(meta.id)}`, "DELETE");
    const delId = meta.id;
    const delTitle = meta.title;
    const trashId = r && (r.removedName || r.trashId || r.backupId || "");
    toast(
      TX("spaces.deleted_toast", { title: delTitle }),
      false,
      { label: TX("common.undo"), onclick: () => spRestoreSpace(delId, delTitle, trashId) },
      8000,
    );
    SP.cur = "";
    SP.detail = null;
    SP.frame = null;
    SP.frameId = "";
    go("spaces");
    spListLoad();
  } catch (e) {
    toast(e.message, true);
  }
}

function spAfterRollback(r) {
  if (!r || !r.meta) return;
  SP.detail = { ...(SP.detail || {}), meta: r.meta, state: r.state, href: r.href };
  SP.frameId = "";
  spRenderDetail();
  spListLoad();
}

function spBuildHeader(meta, state) {
  const narrow = narrowChat();
  const access = spSpaceAccess(SP.detail);
  const canUndo = !!(SP.detail && SP.detail.canUndo);
  const sub = spFreshnessText(meta, state);
  const roTag = access.readonly
    ? el("span", {
        class: access.revoked ? "tag err sp-ro-tag" : "tag off sp-ro-tag",
        text: access.revoked ? TX("spaces.share.revoked_tag") : TX("spaces.share.readonly_tag"),
      })
    : null;
  const ib = (label, ic, onclick, extra) =>
    el("button", { class: "ib", type: "button", "aria-label": label, title: label, onclick, ...(extra || {}) }, icon(ic));
  return el(
    "header",
    { class: "sp-hd" },
    el(
      "div",
      { class: "sp-hd-meta" },
      roTag,
      sub ? el("span", { class: "sp-hd-sub", text: sub }) : null,
      narrow || access.untrusted ? null : pkHint(),
    ),
    el(
      "div",
      { class: "sp-hd-acts" },
      spUndoButton(meta, {
        readonly: access.readonly,
        canUndo,
        frame: () => SP.frame,
        onState: (st, nextUndo) => spApplyDetailState(meta.id, st, nextUndo),
      }),
      ib(TX("spaces.share.btn"), "network", () => { if (typeof spShareDialog === "function") spShareDialog(meta); }, { "data-sp-act": "share" }),
      narrow
        ? null
        : el(
            "button",
            {
              class: "btn tonal sm sp-hd-chat",
              type: "button",
              title: access.readonly ? TX("spaces.side.open") : TX("spaces.side.chat_edit_title"),
              onclick: () => { if (typeof spaceSideOpen === "function") spaceSideOpen(meta.id); },
            },
            icon("chat"),
            el("span", { text: access.readonly ? TX("spaces.side.open_short") : TX("spaces.side.chat_edit") }),
          ),
      narrow ? null : ib(TX("spaces.print_pdf"), "download", () => spOpenPrint(meta.id), { "data-sp-act": "print" }),
      narrow || access.readonly ? null : ib(TX("spaces.history"), "list", () => spHistoryOpen(meta, { readonly: access.readonly })),
      ib(TX("spaces.menu"), "more", ev => spMenu(ev.currentTarget, meta, { readonly: access.readonly, viewer: access.viewer, narrow }), { "aria-haspopup": "listbox", "aria-expanded": "false" }),
    ),
  );
}

function spUpdateHeader() {
  const root = spDetailRoot();
  if (!root || !SP.detail || !SP.detail.meta) return;
  const old = $(".sp-hd", root);
  const nextHd = spBuildHeader(SP.detail.meta, SP.detail.state);
  if (old) old.replaceWith(nextHd);
  const prevConv = $(".sp-conv-bar", root);
  const access = spSpaceAccess(SP.detail);
  const nextConv = spConvergeBar(SP.detail.meta, SP.detail.state, {
    readonly: access.readonly,
    canUndo: !!(SP.detail && SP.detail.canUndo),
    frame: SP.frame,
    open: spConvShouldOpen(prevConv, SP.detail.state, access.readonly),
    onState: (st, nextUndo) => spApplyDetailState(SP.detail.meta.id, st, nextUndo),
  });
  if (prevConv) {
    if (nextConv) prevConv.replaceWith(nextConv);
    else prevConv.remove();
  } else if (nextConv && nextHd.isConnected) {
    nextHd.after(nextConv);
  }
  if (current === "space") $("#title").textContent = SP.detail.meta.title || titles.space;
}

function spRenderDetail() {
  const root = spDetailRoot();
  if (!root) return;
  if (!SP.cur) {
    SP.frame = null;
    SP.frameId = "";
    SP.pickNonce = "";
    clear(root).append(emptyNode(TX("spaces.not_found")));
    return;
  }
  if (SP.loading && !SP.detail) {
    SP.frame = null;
    SP.frameId = "";
    SP.pickNonce = "";
    clear(root).append(emptyNode(TX("common.loading")));
    return;
  }
  if (SP.detailFail && !SP.detail) {
    SP.frame = null;
    SP.frameId = "";
    SP.pickNonce = "";
    clear(root).append(emptyNode(TX("spaces.detail_failed"), () => spDetailLoad(SP.cur, true)));
    return;
  }
  if (!SP.detail || !SP.detail.meta) {
    SP.frame = null;
    SP.frameId = "";
    SP.pickNonce = "";
    clear(root).append(emptyNode(TX("spaces.not_found")));
    return;
  }

  const { meta, state } = SP.detail;
  if (current === "space") $("#title").textContent = meta.title || titles.space;
  const needFrame =
    !SP.frame || !SP.frame.isConnected || SP.frameId !== meta.id || SP.frameRev !== (meta.uiRev || 1);

  if (!needFrame) {
    if (state) spPushState(state, SP.frame, meta.id);
    spUpdateHeader();
    return;
  }

  const access = spSpaceAccess(SP.detail);
  const pickNonce = access.untrusted ? "" : spMakeNonce();
  const src = spFrameSrc(meta, SP.nonce, { pick: !access.untrusted, pickNonce, embed: true });
  const frame = el("iframe", {
    class: "apps-frame sp-frame",
    sandbox: "allow-scripts allow-forms",
    referrerpolicy: "no-referrer",
    src,
    title: meta.title,
  });
  SP.frame = frame;
  SP.frameId = meta.id;
  SP.frameRev = meta.uiRev || 1;
  SP.pickNonce = pickNonce;
  const head = spBuildHeader(meta, state);
  const conv = spConvergeBar(meta, state, {
    readonly: access.readonly,
    canUndo: !!(SP.detail && SP.detail.canUndo),
    frame,
    onState: (st, nextUndo) => spApplyDetailState(meta.id, st, nextUndo),
  });
  clear(root).append(el("div", { class: "sp-detail" }, head, conv, frame));
}

async function spDetailLoad(id, forceFrame = false) {
  if (!id) {
    SP.detail = null;
    SP.loading = false;
    SP.detailFail = false;
    if (current === "space") spRenderDetail();
    return;
  }
  const hadDetail = !!(SP.detail && SP.detail.meta && SP.detail.meta.id === id);
  SP.loading = true;
  SP.detailFail = false;
  if (current === "space" && !hadDetail) {
    SP.detail = null;
    spRenderDetail();
  }
  try {
    const r = await api(`/api/spaces/${enc(id)}`);
    if (SP.cur !== id) return;
    SP.detail = r;
    SP.loading = false;
    SP.detailFail = false;
    if (forceFrame) {
      SP.nonce++;
      SP.frameId = "";
    }
    if (current === "space") spRenderDetail();
  } catch (e) {
    if (SP.cur !== id) return;
    SP.loading = false;
    SP.detailFail = e.status !== 404;
    if (e.status === 404) SP.detail = null;
    else if (hadDetail && current === "space") toast((e && e.message) || TX("spaces.sync_failed"), true);
    if (current === "space") spRenderDetail();
  }
}

function spLive(e) {
  if (!e || typeof e !== "object") return;
  if (e.kind === "space_changed") {
    if (current === "spaces" || SP.loaded) spListLoad();
    if (e.id && e.id === SP.cur) {
      if (e.op === "deleted") {
        const title = (SP.detail && SP.detail.meta && SP.detail.meta.title) || SP.cur;
        SP.cur = "";
        SP.detail = null;
        SP.frame = null;
        SP.frameId = "";
        SP.pickNonce = "";
        if (current === "space") {
          toast(TX("spaces.remote_deleted", { title }), true);
          go("spaces");
        }
      } else if (e.op === "updated" || e.op === "rollback" || e.op === "refreshed") {
        if (current === "space") spDetailLoad(SP.cur, e.op === "rollback");
      }
    }
    return;
  }
  if (e.kind === "space_state") {
    if (e.id && e.id === SP.cur && e.state) {
      if (SP.detail) {
        const prevRev = (SP.detail.state && SP.detail.state.rev) || 0;
        SP.detail.state = e.state;
        if (e.state.rev > prevRev) SP.detail.canUndo = true;
      }
      spPushState(e.state, SP.frame, SP.cur);
      spUpdateHeader();
    }
    return;
  }
  if (e.kind === "space_state_rev") {
    if (current === "spaces") spListLoad();
    if (e.id && e.id === SP.cur) {
      const id = SP.cur;
      api(`/api/spaces/${enc(id)}/state`)
        .then(r => {
          if (SP.cur !== id || !r || !r.state) return;
          if (SP.detail) SP.detail.state = r.state;
          spPushState(r.state, SP.frame, id);
          spUpdateHeader();
        })
        .catch(err => {
          void err;
          if (SP.cur === id && current === "space") toast(TX("spaces.sync_failed"), true);
        });
    }
    return;
  }
  if (e.kind === "space_converged") {
    const cid = e.id || e.spaceId || "";
    if (current === "spaces" || SP.loaded) spListLoad();
    if (cid && cid === SP.cur) {
      if (e.state) {
        if (SP.detail) {
          SP.detail.state = e.state;
          if (!e.pending) SP.detail.canUndo = true;
        }
        spPushState(e.state, SP.frame, cid);
        spUpdateHeader();
      } else if (current === "space") {
        spDetailLoad(SP.cur);
      }
    }
    if (e.pending) toast(TX("spaces.converge.pending_toast", { title: e.title || cid, count: e.pendingCount || 1 }));
    else if (e.alert) toast(e.alert, true);
    else if (e.summary) toast(e.summary);
  }
}

function spListEnter() {
  spRenderList();
  spListLoad();
}

function spListAway() {}

function spDetailRoute(tgt) {
  SP.cur = typeof tgt === "string" ? tgt.trim() : "";
}

function spDetailHash(tgt) {
  const id = (typeof tgt === "string" && tgt.trim()) || SP.cur;
  return id ? `space/${enc(id)}` : "space";
}

function spDetailTitle() {
  return (SP.detail && SP.detail.meta && SP.detail.meta.title) || titles.space;
}

function spDetailEnter(tgt) {
  const id = (typeof tgt === "string" && tgt.trim()) || SP.cur;
  SP.cur = id;
  spRenderDetail();
  spDetailLoad(id);
}

function spDetailBack() {
  go("spaces");
  return true;
}

function spDetailAway() {
  SP.frame = null;
  SP.frameId = "";
  SP.pickNonce = "";
  const root = spDetailRoot();
  if (root) clear(root);
}

function spPromoMount(bar, p, onClear) {
  clear(bar).append(
    el("div", { class: "sp-promo-main" }, icon("spaces", "sp-promo-ic"), el("span", { class: "sp-promo-tx", text: TX("spaces.promo.ask", { title: p.title }) })),
    el(
      "div",
      { class: "sp-promo-acts" },
      p.archetype ? el("span", { class: "tag sp-promo-tag", text: spArchLabel(p.archetype) }) : null,
      el("button", { class: "btn tonal sm sp-promo-go", type: "button", text: TX("spaces.promo.create"), onclick: ev => spPromoCreate(p, ev.currentTarget, onClear) }),
      el("button", { class: "ib sp-promo-x", type: "button", "aria-label": TX("spaces.promo.dismiss"), title: TX("spaces.promo.dismiss"), onclick: () => spPromoDismiss(p, onClear) }, icon("close")),
    ),
  );
  bar.hidden = false;
}

async function spPromoCreate(p, btn, onClear) {
  const body = spMessageBody(p.prompt, target);
  await busy(btn, async () => {
    await api("/api/message", "POST", body);
    if (onClear) onClear();
    api("/api/spaces/proactive/dismiss", "POST", { key: p.key, snoozeHours: 24 }).catch(err => { void err; });
    toast(TX("spaces.promo.sent"));
  });
}

function spPromoDismiss(p, onClear) {
  if (onClear) onClear();
  api("/api/spaces/proactive/dismiss", "POST", { key: p.key }).catch(err => { void err; });
}

screenHooks("spaces", { enter: spListEnter, away: spListAway });
screenHooks("space", {
  route: spDetailRoute,
  hash: spDetailHash,
  title: spDetailTitle,
  enter: spDetailEnter,
  back: spDetailBack,
  away: spDetailAway,
});
