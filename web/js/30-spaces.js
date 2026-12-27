const SP = {
  items: [],
  errors: [],
  loaded: false,
  fail: false,
  filter: "all",
  view: "grid",
  arch: "",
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

const SP_ARCH_ORDER = ["tracker", "planner", "compare", "research", "dashboard", "report", "deck"];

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

const SP_GUESS_RULES = [
  ["compare", /\b(?:vs\.?|versus|compare|comparison|pros\s*(?:and|&|\/)\s*cons)\b|\uBE44\uAD50|\uB300\uBE44|\uC7A5\uB2E8\uC810|\uD6C4\uBCF4|\uC635\uC158|\uACAC\uC801/i],
  ["deck", /\b(?:pptx?|deck|slides?|pitch\s*deck|presentation|keynote)\b|\uD53C\uCE58\uB371|\uD53C\uCE58\s*\uB371|\uC2AC\uB77C\uC774\uB4DC|\uBC1C\uD45C|\uD504\uB808\uC820\uD14C\uC774\uC158|\uC7A5\uD45C|\uD0A4\uB178\uD2B8/i],
  ["report", /\b(?:report|whitepaper|postmortem|brief|memo)\b|\uBCF4\uACE0\uC11C|\uB9AC\uD3EC\uD2B8|\uAE30\uD68D\uC11C|\uC81C\uC548\uC11C|\uBC31\uC11C|\uBD84\uC11D\s*\uBCF4\uACE0|\uC131\uACFC\s*\uBCF4\uACE0/i],
  ["planner", /\b(?:day\s*\d+|itinerary|planner|schedule|timetable|trip\s+plan)\b|\d+\s*\uBC15\s*\d+\s*\uC77C|\d+\s*\uC77C\uCC28|\uC5EC\uD589|\uC77C\uC815\uD45C|\uACC4\uD68D\uD45C|\uD50C\uB798\uB108|\uD0C0\uC784\uD14C\uC774\uBE14|\uC2DC\uAC04\uD45C|\uC2A4\uCF00\uC904|\uB3D9\uC120/i],
  ["dashboard", /\b(?:kpi|dashboard|metrics?|status\s*board)\b|(?:->|\u2192)\s*[+-]?\d|\uB300\uC2DC\uBCF4\uB4DC|\uD604\uD669\uD310|\uBAA8\uB2C8\uD130\uB9C1|\uD604\uD669|\uC9C0\uD45C|\uAC00\uB3D9\uB960|\uC5D0\uB7EC\uC728/i],
  ["research", /https?:\/\/|\b(?:research|bookmarks?|references?|reading\s*list|papers?)\b|\uB9AC\uC11C\uCE58|\uB17C\uBB38|\uB9C1\uD06C\s*\uBAA8\uC74C|\uC790\uB8CC\s*\uBAA8\uC74C|\uCC38\uACE0\s*\uC790\uB8CC|\uBD81\uB9C8\uD06C|\uB808\uD37C\uB7F0\uC2A4|\uC544\uCE74\uC774\uBE0C|\uC790\uB8CC\s*\uC870\uC0AC/i],
  ["tracker", /\b(?:checklist|todo|to-do|tracker|packing\s*list|habit)\b|\uCCB4\uD06C\uB9AC\uC2A4\uD2B8|\uC900\uBE44\uBB3C|\uD560\s*\uC77C|\uD560\uC77C|\uD22C\uB450|\uD2B8\uB798\uCEE4|\uBC84\uD0B7\uB9AC\uC2A4\uD2B8|\uC2B5\uAD00/i],
];

function spGuessArchetype(text) {
  const s = String(text || "").trim();
  if (s.length < 2) return "";
  for (const [arch, re] of SP_GUESS_RULES) {
    if (re.test(s)) return arch;
  }
  return "";
}

function spPaintAutoPill(rootEl) {
  const root = rootEl || spListRoot();
  if (!root) return;
  const inp = $(".sp-create-in", root);
  const pill = $(".sp-auto-pill", root);
  if (!pill) return;
  const guessed = SP.arch ? "" : spGuessArchetype(inp ? inp.value : "");
  if (!guessed) {
    pill.hidden = true;
    delete pill.dataset.spAuto;
    return;
  }
  pill.textContent = TX("spaces.create.auto_pill", { arch: spArchLabel(guessed) });
  pill.dataset.spAuto = guessed;
  pill.hidden = false;
}

function spPaintToggles(rootEl) {
  const root = rootEl || spListRoot();
  if (!root) return;
  for (const btn of root.querySelectorAll(".sp-archs .chip[data-sp-arch]")) {
    const on = btn.dataset.spArch === SP.arch;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
  }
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
  const chosenArch = SP.arch;
  if (!req && !chosenArch) {
    if (inp) inp.focus();
    return;
  }
  const reqTarget = typeof target === "string" && target ? target : MAIN;
  const promptText = req || (typeof spArchLabel === "function" ? spArchLabel(chosenArch) : chosenArch);
  await busy(btn, async () => {
    const r = await api("/api/spaces/smart-create", "POST", {
      prompt: promptText,
      ...(chosenArch ? { archetype: chosenArch } : {}),
      target: reqTarget,
      gatherContext: true,
    });
    if (inp) inp.value = "";
    SP.arch = "";
    spPaintToggles();
    spPaintAutoPill();
    const meta = (r && r.space && r.space.meta) || (r && r.meta);
    if (meta && meta.id) {
      SP.items = [meta, ...SP.items.filter(item => item.id !== meta.id)];
      if (typeof spChatSeed === "function") spChatSeed(SP.items);
      spListLoad();
      if (!narrowChat() && typeof spaceSideOpen === "function") spaceSideOpen(meta.id);
      else go("space", meta.id);
      const arch = meta.archetype || (r && r.inferred && r.inferred.archetype) || chosenArch || "tracker";
      const archLabel = typeof spArchLabel === "function" ? spArchLabel(arch) : arch;
      if (req && r && r.needsEnrichment === true) {
        const fillPrompt = TX("spaces.create.fill_prompt", { title: meta.title, id: meta.id, arch: archLabel, req });
        api("/api/message", "POST", spMessageBody(fillPrompt, reqTarget)).catch(e => {
          toast((e && e.message) || TX("spaces.sync_failed"), true);
        });
        toast(TX("spaces.create.shell_ready"));
      } else if (req && r && r.seededCount > 0) {
        toast(TX("spaces.create.smart_ready", { title: meta.title, n: r.seededCount }));
      } else {
        toast(TX("spaces.create.arch_ready", { title: meta.title }));
      }
    }
  });
}

function spArchCreate(arch) {
  SP.arch = SP.arch === arch ? "" : arch;
  spPaintToggles();
  spPaintAutoPill();
  const root = spListRoot();
  const inp = root ? $(".sp-create-in", root) : null;
  if (inp) inp.focus({ preventScroll: true });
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
  const archTag = s.archetype ? el("span", { class: "tag", text: spArchLabel(s.archetype) }) : null;
  const pinTag = s.pinned ? el("span", { class: "tag pri", text: TX("spaces.pinned_tag") }) : null;
  const whenEl = when ? el("span", { class: "sup sp-when", title: kstStamp(stamp), text: when }) : null;
  const open = () => go("space", s.id);
  if (SP.view !== "list") {
    const sub = s.description && s.description !== s.title && s.description !== s.summaryLine ? s.description : "";
    return el(
      "button",
      { class: "sp-card", type: "button", "data-space-id": s.id, onclick: open },
      el("div", { class: "sp-card-top" }, el("div", { class: "sp-card-lead" }, el("span", { class: "sp-card-ic", "aria-hidden": "true", ...archAttr }, spIcon(s)), archTag, pinTag, shTag, pendTag), whenEl),
      el("div", { class: "sp-card-body" }, el("div", { class: "sp-card-title", text: s.title }), sub ? el("div", { class: "sp-card-sub", text: sub }) : null),
      spCardMetaNode(s),
    );
  }
  const metaText = s.summaryLine || s.description || spFreshnessText(s);
  return el(
    "button",
    { class: "li tap sp-row", type: "button", "data-space-id": s.id, onclick: open },
    el("span", { class: "lead sp-av", "aria-hidden": "true", ...archAttr }, spIcon(s)),
    el("span", { class: "tx" }, el("div", { class: "heads" }, el("span", { class: "hd sp-row-title", text: s.title }), archTag, pinTag, shTag, pendTag), metaText ? el("div", { class: "sup sp-row-desc", text: metaText }) : null),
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
      el("input", { class: "sp-create-in", type: "text", placeholder: TX("spaces.create.placeholder"), "aria-label": TX("spaces.create.label"), autocomplete: "off", oninput: () => spPaintAutoPill(root) }),
      el("span", { class: "tag sp-auto-pill", hidden: true }),
    ),
    el("button", { class: "btn fill sp-create-btn", type: "submit", text: TX("spaces.create.submit") }),
  );
  const archs = el(
    "div",
    { class: "chips sp-archs", role: "group", "aria-label": TX("spaces.arch.label") },
    ...SP_ARCH_ORDER.map(k => el("button", { type: "button", class: "chip", "data-sp-arch": k, "aria-pressed": "false", onclick: () => spArchCreate(k) }, spIcon(k), el("span", { text: typeof spArchLabel === "function" ? spArchLabel(k) : k }))),
  );
  const chips = el(
    "div",
    { class: "chips sp-filters", role: "tablist" },
    ...[
      ["all", TX("spaces.filter.all")],
      ["mine", TX("spaces.filter.mine")],
      ["shared", TX("spaces.filter.shared")],
      ["pinned", TX("spaces.filter.pinned")],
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
      el("button", { type: "button", class: "btn tonal sm sp-prefs-btn", "data-sp-prefs": "1", onclick: () => { if (typeof spPrefsDialog === "function") spPrefsDialog(); } }, icon("settings"), el("span", { text: TX("spaces.prefs.btn") })),
      el("button", { type: "button", class: "btn tonal sm sp-net-btn", onclick: () => go("network") }, icon("network"), el("span", { text: TX("spaces.network_btn") })),
    ),
  );
  const shell = el("div", { class: "sp-shell" }, fuWrap, form, archs, bar, el("div", { class: "sp-list-body" }));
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
        : SP.filter === "mine"
          ? SP.items.filter(s => !s.shared || s.shared.role === "owner")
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
      narrow ? null : ib(TX("spaces.side.open"), "chat", () => { if (typeof spaceSideOpen === "function") spaceSideOpen(meta.id); }),
      narrow || access.readonly ? null : ib(TX("spaces.edit_agent"), "pencil", () => spEditWithAgent(meta)),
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
