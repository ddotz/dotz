const SP = {
  items: [], errors: [], loaded: false, fail: false, filter: "all", search: "", sort: "updated", archFilter: "", view: "grid",
  createArch: "", createFiles: [], createStage: null, createSeq: 0, listReq: null, listTimer: 0, narrow: null,
  cur: "", detail: null, detailFail: false, loading: false, loadId: "", detailAt: 0, frame: null, frameId: "", frameRev: 0, nonce: 0,
};

const spIcon = s => icon(typeof spArchIcon === "function" ? spArchIcon(s) : typeof s === "string" && ICONS[s] ? s : "spaces");
const spListRoot = () => $("#v-spaces");
const spDetailRoot = () => $("#v-space");

function spApplyMeta(meta) {
  if (!meta || !meta.id) return;
  if (SP.detail && SP.detail.meta && SP.detail.meta.id === meta.id) { SP.detail.meta = meta; spUpdateHeader(); }
}

function spPrependItem(meta) {
  if (!meta || !meta.id) return;
  SP.items = [meta, ...SP.items.filter(item => item.id !== meta.id)];
  if (typeof spChatSeed === "function") spChatSeed(SP.items);
}

function spApplyDetailState(id, st) {
  if (SP.detail && SP.detail.meta && SP.detail.meta.id === id) { SP.detail.state = st; spUpdateHeader(); }
}

addEventListener("message", ev => spBridgeMessage(ev, { frame: SP.frame, id: SP.cur, detail: SP.detail, side: false, onState: st => spApplyDetailState(SP.cur, st) }));
addEventListener("dotz-theme", () => { if (SP.frame && SP.cur) spPushTheme(SP.frame, SP.cur); });
addEventListener("resize", () => { if (current === "space" && SP.detail && SP.narrow !== narrowChat()) { SP.narrow = narrowChat(); spUpdateHeader(); } });

async function spFollowupsLoad() {
  if (current !== "spaces") return;
  try {
    const r = await api("/api/spaces/proactive?all=1");
    if (typeof spFollowupsSet === "function") spFollowupsSet(Array.isArray(r.followups) ? r.followups : []);
    if (current === "spaces") spRenderList();
  } catch (err) { void err; }
}

async function spListLoad(opts) {
  const forceSync = !!(opts && opts.sync);
  if (!forceSync && SP.listReq) return SP.listReq;
  SP.fail = false;
  if (current === "spaces") spFollowupsLoad();
  const req = (async () => {
    try {
      const r = await api(forceSync ? "/api/spaces?sync=1" : "/api/spaces");
      SP.items = Array.isArray(r.items) ? r.items : [];
      SP.errors = Array.isArray(r.errors) ? r.errors : [];
      SP.loaded = true;
      if (typeof spChatSeed === "function") spChatSeed(SP.items);
      if (forceSync) toast(TX("spaces.sync_done"));
    } catch (err) { void err; SP.fail = true; }
    finally { if (SP.listReq === req) SP.listReq = null; }
    if (current === "spaces") spRenderList();
  })();
  SP.listReq = req;
  return req;
}

function spListLoadSoon() {
  if (SP.listTimer) return;
  SP.listTimer = setTimeout(() => { SP.listTimer = 0; spListLoad(); }, 150);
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

function spRenderCreateExtras(rootEl) {
  const root = rootEl || spListRoot();
  if (!root) return;
  const filesWrap = $(".sp-create-files", root);
  if (filesWrap) {
    clear(filesWrap);
    filesWrap.hidden = !SP.createFiles.length;
    SP.createFiles.forEach((f, i) => filesWrap.append(el("span", { class: "tag sp-create-file" }, el("span", { class: "sp-create-file-name", text: f.name || f.path }), el("button", { type: "button", class: "sp-create-file-x", "aria-label": TX("common.delete"), onclick: () => { SP.createFiles.splice(i, 1); spRenderCreateExtras(root); } }, icon("close")))));
  }
  const stageWrap = $(".sp-create-stage", root);
  if (!stageWrap) return;
  clear(stageWrap);
  const st = SP.createStage;
  stageWrap.hidden = !st;
  if (!st) return;
  stageWrap.classList.toggle("is-err", st.kind === "error");
  const msg = st.kind === "draft" ? TX("spaces.create.stage_draft") : st.kind === "agent" ? TX("spaces.create.stage_agent") : st.message || TX("spaces.create.stage_error");
  const acts = [];
  if (st.kind === "draft") acts.push(el("button", { type: "button", class: "btn text inrow", text: TX("spaces.create.cancel"), onclick: () => { SP.createSeq++; SP.createStage = null; spRenderCreateExtras(root); } }));
  else if (st.kind === "agent") { acts.push(el("button", { type: "button", class: "btn tonal inrow", text: TX("spaces.create.open_chat"), onclick: () => { go("chat"); SP.createStage = null; spRenderCreateExtras(root); } })); acts.push(el("button", { type: "button", class: "ib", "aria-label": TX("common.close"), onclick: () => { SP.createStage = null; spRenderCreateExtras(root); } }, icon("close"))); }
  else if (st.kind === "error") { if (st.req) acts.push(el("button", { type: "button", class: "btn tonal inrow", text: TX("spaces.create.retry"), onclick: () => spRunCreate(st.req, st.arch, st.files || []) })); acts.push(el("button", { type: "button", class: "ib", "aria-label": TX("common.close"), onclick: () => { SP.createStage = null; spRenderCreateExtras(root); } }, icon("close"))); }
  stageWrap.append(el("span", { class: "sp-create-stage-tx", text: msg }), el("span", { class: "sp-create-stage-acts" }, ...acts));
}

async function spHandleAttachFiles(fileList) {
  if (!fileList || !fileList.length || typeof uploadFile !== "function") return;
  for (const file of [...fileList]) {
    if (SP.createFiles.length >= 12) break;
    try { const up = await uploadFile(file); if (up && up.path) SP.createFiles.push({ name: up.name || file.name, path: up.path }); }
    catch (e) { toast((e && e.message) || TX("spaces.sync_failed"), true); }
  }
  spRenderCreateExtras();
}

async function spRunCreate(req, arch, files, inpEl, btnEl) {
  const seq = ++SP.createSeq, reqTarget = typeof spSafeCreateTarget === "function" ? spSafeCreateTarget() : MAIN;
  const attachments = (files || []).map(f => f.path).filter(Boolean);
  SP.createStage = { kind: "draft", req, arch, files: [...(files || [])] };
  spRenderCreateExtras();
  const run = async () => {
    try {
      const payload = { prompt: req, target: reqTarget, gatherContext: true, ...(arch ? { archetype: arch } : {}), ...(attachments.length ? { attachments } : {}) };
      const r = await api("/api/spaces/smart-create", "POST", payload);
      if (SP.createSeq !== seq) return;
      if (inpEl && inpEl.value.trim() === req) inpEl.value = "";
      SP.createFiles = [];
      const meta = (r && r.space && r.space.meta) || (r && r.meta);
      if (!meta || !meta.id) return;
      spPrependItem(meta);
      spListLoadSoon();
      if (!narrowChat() && typeof spaceSideOpen === "function") spaceSideOpen(meta.id);
      else go("space", meta.id);
      const resolvedArch = meta.archetype || (r && r.inferred && r.inferred.archetype) || "tracker";
      if ((r && r.needsEnrichment === true) || attachments.length > 0) {
        SP.createStage = { kind: "agent", id: meta.id };
        spRenderCreateExtras();
        if (typeof spDispatchAgentBuild === "function") spDispatchAgentBuild(meta, req, resolvedArch, reqTarget, attachments).catch(e => toast((e && e.message) || TX("spaces.sync_failed"), true));
        toast(TX("spaces.create.shell_ready"));
      } else {
        SP.createStage = null;
        spRenderCreateExtras();
        toast(r && r.seededCount > 0 ? TX("spaces.create.smart_ready", { title: meta.title, n: r.seededCount }) : TX("spaces.create.arch_ready", { title: meta.title }));
      }
    } catch (e) {
      if (SP.createSeq !== seq) return;
      SP.createStage = { kind: "error", req, arch, files: [...(files || [])], message: (e && e.message) || TX("spaces.create.stage_error") };
      spRenderCreateExtras();
      toast(SP.createStage.message, true);
    }
  };
  if (btnEl) await busy(btnEl, run); else await run();
}

async function spCreateSubmit(ev) {
  ev.preventDefault();
  const form = ev.currentTarget, inp = $(".sp-create-in", form), btn = $(".sp-create-btn", form), req = inp ? inp.value.trim() : "";
  if (!req) { if (inp) inp.focus(); return; }
  await spRunCreate(req, SP.createArch, SP.createFiles, inp, btn);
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
  const stamp = s.stateUpdatedAt || s.updatedAt || s.createdAt, when = spRelTime(stamp);
  const shTag = spShareTag(s), pendTag = s.pendingConvergeCount > 0 ? el("span", { class: "tag pri", text: TX("spaces.converge.card_pending", { count: s.pendingConvergeCount }) }) : null;
  const archAttr = s.archetype ? { "data-arch": s.archetype } : {}, pinTag = s.pinned ? el("span", { class: "tag pri", text: TX("spaces.pinned_tag") }) : null;
  const whenEl = when ? el("span", { class: "sup sp-when", title: kstStamp(stamp), text: when }) : null;
  const open = () => go("space", s.id), onKey = ev => { if ((ev.key === "Enter" || ev.key === " ") && ev.target === ev.currentTarget) { ev.preventDefault(); open(); } };
  const moreBtn = el("button", { type: "button", class: "ib sp-card-more", "aria-label": TX("spaces.card.more"), title: TX("spaces.card.more"), "aria-haspopup": "listbox", onclick: ev => { ev.stopPropagation(); if (typeof spCardQuickMenu === "function") spCardQuickMenu(ev.currentTarget, s); } }, icon("more"));
  if (SP.view !== "list") {
    const sub = s.description && s.description !== s.title && s.description !== s.summaryLine ? s.description : "";
    return el("div", { class: "sp-card", role: "button", tabindex: "0", "data-space-id": s.id, onclick: open, onkeydown: onKey }, el("div", { class: "sp-card-top" }, el("div", { class: "sp-card-lead" }, el("span", { class: "sp-card-ic", "aria-hidden": "true", ...archAttr }, spIcon(s)), pinTag, shTag, pendTag), el("div", { class: "sp-card-top-end" }, whenEl, moreBtn)), el("div", { class: "sp-card-body" }, el("div", { class: "sp-card-title", text: s.title }), sub ? el("div", { class: "sp-card-sub", text: sub }) : null), spCardMetaNode(s));
  }
  const metaText = s.summaryLine || s.description || spFreshnessText(s);
  return el("div", { class: "li tap sp-row", role: "button", tabindex: "0", "data-space-id": s.id, onclick: open, onkeydown: onKey }, el("span", { class: "lead sp-av", "aria-hidden": "true", ...archAttr }, spIcon(s)), el("span", { class: "tx" }, el("div", { class: "heads" }, el("span", { class: "hd sp-row-title", text: s.title }), pinTag, shTag, pendTag), metaText ? el("div", { class: "sup sp-row-desc", text: metaText }) : null), el("span", { class: "li-end sp-row-end" }, whenEl, moreBtn, icon("chev", "sp-chev")));
}

function spErrorRow(err) {
  const meta = { id: err.id || "", title: err.id || "" };
  return el("div", { class: "li sp-err" }, el("span", { class: "lead", "aria-hidden": "true" }, icon("file")), el("span", { class: "tx" }, el("div", { class: "hd", text: meta.id }), el("div", { class: "sup sp-err-msg", text: err.reason || "" })), meta.id ? el("span", { class: "li-end sp-err-acts" }, el("button", { type: "button", class: "btn tonal inrow", text: TX("spaces.err_recover"), onclick: () => { if (typeof spHistoryOpen === "function") spHistoryOpen(meta, { readonly: false }); } }), el("button", { type: "button", class: "btn text inrow err-t", text: TX("spaces.err_delete"), onclick: () => spDelete(meta) })) : null);
}

function spEnsureListShell(root) {
  const existing = $(".sp-shell", root);
  if (existing) return existing;
  const fuWrap = el("div", { class: "sp-fu-wrap" });
  const fileIn = el("input", { type: "file", multiple: true, hidden: true, class: "sp-create-file-in", onchange: ev => { spHandleAttachFiles(ev.target.files); ev.target.value = ""; } });
  const archOpts = [["", TX("spaces.create.arch_auto")], ["tracker", TX("spaces.arch.tracker")], ["planner", TX("spaces.arch.planner")], ["compare", TX("spaces.arch.compare")], ["research", TX("spaces.arch.research")], ["dashboard", TX("spaces.arch.dashboard")], ["report", TX("spaces.arch.report")], ["deck", TX("spaces.arch.deck")]];
  const archItems = archOpts.map(([value, label]) => ({ value, label }));
  const archSel = selectButton({ label: TX("spaces.create.arch_auto"), items: archItems, value: SP.createArch, onPick: v => { SP.createArch = v; } });
  archSel.classList.add("sp-create-arch");
  const form = el("form", { class: "sp-create", onsubmit: spCreateSubmit }, fileIn, el("div", { class: "sp-create-box" }, el("button", { type: "button", class: "ib sp-create-att", "aria-label": TX("spaces.create.attach"), title: TX("spaces.create.attach"), onclick: () => fileIn.click() }, icon("clip")), el("input", { class: "sp-create-in", type: "text", placeholder: TX("spaces.create.placeholder"), "aria-label": TX("spaces.create.label"), autocomplete: "off" }), archSel), el("button", { class: "btn sp-create-btn", type: "submit", text: TX("spaces.create.submit") }));
  const chips = el("div", { class: "chips sp-filters", role: "tablist" }, ...[["all", TX("spaces.filter.all")], ["pinned", TX("spaces.filter.pinned")], ["shared", TX("spaces.filter.shared")]].map(([k, label]) => el("button", { type: "button", role: "tab", class: "chip", "aria-selected": "false", "data-sp-filter": k, text: label, onclick: () => { SP.filter = k; spRenderList(); } })));
  const searchIn = el("input", { type: "search", class: "sp-search-in", placeholder: TX("spaces.search.placeholder"), "aria-label": TX("spaces.search.placeholder"), oninput: ev => { SP.search = ev.target.value; spRenderList(); } });
  const archFilterSel = selectButton({ label: TX("spaces.filter.arch_all"), items: [{ value: "", label: TX("spaces.filter.arch_all") }, ...archItems.slice(1)], value: SP.archFilter, onPick: v => { SP.archFilter = v; spRenderList(); } });
  archFilterSel.classList.add("sp-arch-sel");
  const sortSel = selectButton({ label: TX("spaces.sort.label"), items: [{ value: "updated", label: TX("spaces.sort.updated") }, { value: "name", label: TX("spaces.sort.name") }, { value: "pinned", label: TX("spaces.sort.pinned") }], value: SP.sort, onPick: v => { SP.sort = v; spRenderList(); } });
  sortSel.classList.add("sp-sort-sel");
  const syncBtn = el("button", { type: "button", class: "ib sp-sync-btn", "aria-label": TX("spaces.sync_btn"), title: TX("spaces.sync_btn"), onclick: ev => busy(ev.currentTarget, () => spListLoad({ sync: true })) }, icon("refresh"));
  const viewTog = el("div", { class: "sp-view-tog", role: "group", "aria-label": TX("spaces.view.label") }, ...[["grid", "grid", TX("spaces.view.grid")], ["list", "list", TX("spaces.view.list")]].map(([mode, ic, label]) => el("button", { type: "button", class: "sp-view-btn", "data-sp-view": mode, "aria-label": label, title: label, "aria-pressed": "false", onclick: () => { if (SP.view === mode) return; SP.view = mode; spRenderList(); } }, icon(ic))));
  const bar = el("div", { class: "sp-bar" }, chips, el("div", { class: "sp-bar-end" }, viewTog, el("button", { type: "button", class: "btn tonal sm sp-net-btn", onclick: () => go("network") }, icon("network"), el("span", { text: TX("spaces.network_btn") }))));
  const shell = el("div", { class: "sp-shell" }, fuWrap, form, el("div", { class: "sp-create-files", hidden: true }), el("div", { class: "sp-create-stage", hidden: true, role: "status", "aria-live": "polite" }), bar, el("div", { class: "sp-tools" }, searchIn, archFilterSel, sortSel, syncBtn), el("div", { class: "sp-list-body" }));
  clear(root).append(shell);
  return shell;
}

function spRenderList() {
  const root = spListRoot();
  if (!root) return;
  const shell = spEnsureListShell(root);
  spPaintToggles(root);
  spRenderCreateExtras(root);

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
    const q = SP.search.trim().toLowerCase();
    let filtered =
      SP.filter === "pinned"
        ? SP.items.filter(s => s.pinned)
        : SP.filter === "shared"
          ? SP.items.filter(s => !!s.shared)
          : SP.items.slice();
    if (SP.archFilter) filtered = filtered.filter(s => s.archetype === SP.archFilter);
    if (q) filtered = filtered.filter(s => `${s.title || ""} ${s.description || ""} ${s.id || ""}`.toLowerCase().includes(q));
    const stampOf = s => Date.parse(s.stateUpdatedAt || s.updatedAt || s.createdAt || "") || 0;
    if (SP.sort === "name") filtered.sort((a, b) => String(a.title || "").localeCompare(String(b.title || ""), "ko"));
    else if (SP.sort === "pinned") filtered.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || stampOf(b) - stampOf(a));
    else filtered.sort((a, b) => stampOf(b) - stampOf(a));

    if (!filtered.length) {
      nodes.push(
        q || SP.archFilter
          ? emptyNode(TX("spaces.empty_search"))
          : SP.filter === "pinned"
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
  const title = meta.title || meta.id;
  cuAsk(TX("spaces.edit_prompt", { title }), MAIN, [{ kind: "space", id: meta.id, label: title }]);
}

async function spTogglePin(meta) {
  try {
    const r = await api(`/api/spaces/${enc(meta.id)}`, "PATCH", { pinned: !meta.pinned });
    spApplyMeta(r.meta);
    if (typeof spSideApplyMeta === "function") spSideApplyMeta(r.meta);
    toast(r.meta.pinned ? TX("spaces.pinned_toast") : TX("spaces.unpinned_toast"));
    spListLoadSoon();
  } catch (e) { toast(e.message, true); }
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
    if (SP.cur === delId) { SP.cur = ""; SP.detail = null; SP.frame = null; SP.frameId = ""; if (current === "space") go("spaces"); }
    if (typeof spSideOnDelete === "function") spSideOnDelete(delId);
    spListLoadSoon();
  } catch (e) { toast(e.message, true); }
}

function spAfterRollback(r) {
  if (!r || !r.meta) return;
  if (SP.cur === r.meta.id) {
    SP.detail = { ...(SP.detail || {}), meta: r.meta, state: r.state, href: r.href };
    SP.frameId = "";
    if (current === "space") spRenderDetail();
  }
  if (typeof SPS !== "undefined" && SPS && SPS.id === r.meta.id && typeof spSideSyncChanged === "function") {
    spSideSyncChanged(r.meta.id, true);
  }
  spListLoadSoon();
}

function spBuildHeader(meta, state) {
  const narrow = narrowChat();
  const access = spSpaceAccess(SP.detail);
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
    ),
    el(
      "div",
      { class: "sp-hd-acts" },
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
      narrow ? null : ib(TX("spaces.print_pdf"), "print", () => spOpenPrint(meta.id), { "data-sp-act": "print" }),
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
    frame: SP.frame,
    open: spConvShouldOpen(prevConv, SP.detail.state, access.readonly),
    onState: st => spApplyDetailState(SP.detail.meta.id, st),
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
    clear(root).append(emptyNode(TX("spaces.not_found")));
    return;
  }
  if (SP.loading && !SP.detail) {
    SP.frame = null;
    SP.frameId = "";
    clear(root).append(emptyNode(TX("common.loading")));
    return;
  }
  if (SP.detailFail && !SP.detail) {
    SP.frame = null;
    SP.frameId = "";
    clear(root).append(emptyNode(TX("spaces.detail_failed"), () => spDetailLoad(SP.cur, true)));
    return;
  }
  if (!SP.detail || !SP.detail.meta) {
    SP.frame = null;
    SP.frameId = "";
    clear(root).append(emptyNode(TX("spaces.not_found")));
    return;
  }

  const { meta, state } = SP.detail;
  SP.narrow = narrowChat();
  if (current === "space") $("#title").textContent = meta.title || titles.space;
  const needFrame =
    !SP.frame || !SP.frame.isConnected || SP.frameId !== meta.id || SP.frameRev !== (meta.uiRev || 1);

  if (!needFrame) {
    if (state) spPushState(state, SP.frame, meta.id);
    spUpdateHeader();
    return;
  }

  if (SP.frame) {
    try { spPostFrame(SP.frame, { source: "dotz-space", id: meta.id, kind: "save-view" }); } catch (err) { void err; }
    try { SP.frame.src = "about:blank"; } catch (err) { void err; }
  }
  const access = spSpaceAccess(SP.detail);
  const src = spFrameSrc(meta, SP.nonce, { embed: true });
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
  const head = spBuildHeader(meta, state);
  const conv = spConvergeBar(meta, state, {
    readonly: access.readonly,
    frame,
    onState: st => spApplyDetailState(meta.id, st),
  });
  clear(root).append(el("div", { class: "sp-detail" }, head, conv, frame));
}

async function spDetailLoad(id, forceFrame = false) {
  if (!id) {
    SP.detail = null;
    SP.loading = false;
    SP.loadId = "";
    SP.detailFail = false;
    if (current === "space") spRenderDetail();
    return;
  }
  if (!forceFrame && SP.loading && SP.loadId === id) return;
  const hadDetail = !!(SP.detail && SP.detail.meta && SP.detail.meta.id === id);
  SP.loading = true;
  SP.loadId = id;
  SP.detailFail = false;
  if (current === "space" && !hadDetail) {
    SP.detail = null;
    spRenderDetail();
  }
  try {
    const r = await api(`/api/spaces/${enc(id)}`);
    if (SP.cur !== id) return;
    SP.detail = r;
    SP.detailAt = Date.now();
    SP.loading = false;
    SP.loadId = "";
    SP.detailFail = false;
    if (forceFrame) {
      SP.nonce++;
      SP.frameId = "";
    }
    if (current === "space") spRenderDetail();
  } catch (e) {
    if (SP.cur !== id) return;
    SP.loading = false;
    SP.loadId = "";
    SP.detailFail = e.status !== 404;
    if (e.status === 404) SP.detail = null;
    else if (hadDetail && current === "space") toast((e && e.message) || TX("spaces.sync_failed"), true);
    if (current === "space") spRenderDetail();
  }
}

function spLive(e) {
  if (!e || typeof e !== "object") return;
  if (e.kind === "space_changed") {
    if (current === "spaces") spListLoadSoon();
    if (e.id && e.id === SP.cur) {
      if (e.op === "deleted") {
        const title = (SP.detail && SP.detail.meta && SP.detail.meta.title) || SP.cur;
        SP.cur = "";
        SP.detail = null;
        SP.frame = null;
        SP.frameId = "";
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
      if (SP.detail) SP.detail.state = e.state;
      spPushState(e.state, SP.frame, SP.cur);
      spUpdateHeader();
    }
    return;
  }
  if (e.kind === "space_state_rev") {
    if (current === "spaces") spListLoadSoon();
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
    if (current === "spaces") spListLoadSoon();
    if (cid && cid === SP.cur) {
      if (e.state) {
        if (SP.detail) SP.detail.state = e.state;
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
  const sameLoaded = SP.detail && SP.detail.meta && SP.detail.meta.id === id && SP.frame && SP.frame.isConnected && SP.frameId === id && Date.now() - (SP.detailAt || 0) < 2000;
  const already = id && ((SP.loading && SP.loadId === id) || sameLoaded);
  SP.cur = id;
  if (already) return;
  spRenderDetail();
  spDetailLoad(id);
}

function spDetailBack() {
  go("spaces");
  return true;
}

function spDetailAway() {
  if (SP.frame) {
    try { SP.frame.src = "about:blank"; } catch (err) { void err; }
  }
  SP.frame = null;
  SP.frameId = "";
  SP.detail = null;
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
