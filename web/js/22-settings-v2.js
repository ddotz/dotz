/* ---------- Settings v2 (Stitch v2 #settings: desktop 2-col category nav + detail card, mobile 3 stacked cards) ---------- */
// Every builder takes R: the chosen relayed computer's settings (44-relay-settings.js rvSettings), or null for this computer's own.
const ST2 = { tab: "model" };
const MM = { data: null, loading: false, saving: false, provKey: "" };

const st2IsMobile = () => matchMedia("(max-width: 1023px)").matches;

function st2ProvKey() {
  if (typeof P === "undefined" || !P || !Array.isArray(P.providers)) return "";
  return P.providers.map(p => `${p.id}:${p.auth}`).join(",");
}

async function st2LoadMedia(force) {
  const pk = st2ProvKey();
  if (MM.loading) return;
  if (!force && MM.data && MM.provKey === pk) return;
  MM.loading = true;
  MM.provKey = pk;
  try {
    const r = await api("/api/media-models");
    if (r && r.ok) MM.data = r;
  } catch { /* keep previous or default fallback */ }
  finally { MM.loading = false; }
  if (typeof current === "string" && current === "settings" && typeof renderSettings === "function") renderSettings();
}

async function st2SaveMedia(patch) {
  if (MM.saving) return false;
  MM.saving = true;
  try {
    const r = await api("/api/media-models", "PUT", patch);
    if (r && r.ok) {
      MM.data = r;
      if (typeof toast === "function") toast(TX("settings.saved"));
      if (typeof current === "string" && current === "settings" && typeof renderSettings === "function") renderSettings();
      return true;
    }
    if (typeof toast === "function") toast((r && r.error) || TX("settings.save_failed"));
    return false;
  } catch (err) {
    if (typeof toast === "function") toast((err && err.message) || TX("settings.save_failed"));
    return false;
  } finally {
    MM.saving = false;
  }
}

function st2MediaView() {
  if (MM.data) return MM.data;
  return {
    config: { provider: "google-flow", flowImageModel: "nano-banana-3", flowVideoModel: "veo-3.1-fast", gptImageModel: "gpt-image-1" },
    providers: [{ id: "google-flow", name: TX("settings.v2.flow_studio"), available: true }],
    flowImageModels: [
      { id: "nano-banana-3", name: "Nano Banana 3" },
      { id: "nano-banana-2", name: "Nano Banana 2" },
      { id: "imagen-4", name: "Imagen 4" },
    ],
    flowVideoModels: [
      { id: "veo-3.1-fast", name: "Veo 3.1 Fast" },
      { id: "veo-3.1-quality", name: "Veo 3.1 Quality" },
      { id: "omni-1.2-flash", name: "Omni 1.2 Flash" },
    ],
    gptImageModels: [
      { id: "gpt-image-1", name: "GPT Image 1" },
      { id: "gpt-image-1-mini", name: "GPT Image 1 Mini" },
    ],
    gptConnected: false,
  };
}

function st2MediaBlock(cls, R) {
  if (!R) void st2LoadMedia(false);
  const mv = R ? R.v.media : st2MediaView(), save = R ? patch => R.put("media", patch) : st2SaveMedia;
  const cfg = mv.config;
  const provOpts = mv.providers.filter(p => R || p.available || p.id === cfg.provider).map(p => ({ value: p.id, label: p.name }));
  const curProv = mv.providers.find(p => p.id === cfg.provider);

  const provPicker = selectButton({
    label: TX("settings.v2.media_model"),
    text: curProv ? curProv.name : cfg.provider,
    items: () => provOpts,
    value: cfg.provider,
    onPick: v => (v && v !== cfg.provider ? save({ provider: v }) : undefined),
  });
  provPicker.setAttribute("data-media-picker", "provider");

  let subBlk = null;
  if (cfg.provider === "google-flow") {
    const imgOpts = (mv.flowImageModels || []).map(m => ({ value: m.id, label: m.name }));
    const vidOpts = (mv.flowVideoModels || []).map(m => ({ value: m.id, label: m.name }));
    const curImg = imgOpts.find(m => m.value === cfg.flowImageModel);
    const curVid = vidOpts.find(m => m.value === cfg.flowVideoModel);
    const imgPicker = selectButton({
      label: TX("settings.v2.flow_image_model"),
      text: curImg ? curImg.label : cfg.flowImageModel,
      items: () => imgOpts,
      value: cfg.flowImageModel,
      onPick: v => (v && v !== cfg.flowImageModel ? save({ flowImageModel: v }) : undefined),
    });
    imgPicker.setAttribute("data-media-picker", "flow-image");
    const vidPicker = selectButton({
      label: TX("settings.v2.flow_video_model"),
      text: curVid ? curVid.label : cfg.flowVideoModel,
      items: () => vidOpts,
      value: cfg.flowVideoModel,
      onPick: v => (v && v !== cfg.flowVideoModel ? save({ flowVideoModel: v }) : undefined),
    });
    vidPicker.setAttribute("data-media-picker", "flow-video");
    subBlk = el("div", { class: "st2-sub-blk", "data-media-sub": "google-flow" },
      el("div", { class: "st2-ctl-row" },
        el("div", { class: "st2-ctl-tx" }, el("div", { class: "st2-sub-t", text: TX("settings.v2.flow_image_model") })),
        el("div", { class: "st2-ctl-end" }, imgPicker)),
      el("div", { class: "st2-ctl-row" },
        el("div", { class: "st2-ctl-tx" }, el("div", { class: "st2-sub-t", text: TX("settings.v2.flow_video_model") })),
        el("div", { class: "st2-ctl-end" }, vidPicker)));
  } else if (cfg.provider === "gpt-image") {
    const gptOpts = (mv.gptImageModels || []).map(m => ({ value: m.id, label: m.name }));
    const curGpt = gptOpts.find(m => m.value === cfg.gptImageModel);
    const gptPicker = selectButton({
      label: TX("settings.v2.gpt_image_model"),
      text: curGpt ? curGpt.label : cfg.gptImageModel,
      items: () => gptOpts,
      value: cfg.gptImageModel,
      onPick: v => (v && v !== cfg.gptImageModel ? save({ gptImageModel: v }) : undefined),
    });
    gptPicker.setAttribute("data-media-picker", "gpt-image");
    subBlk = el("div", { class: "st2-sub-blk", "data-media-sub": "gpt-image" },
      el("div", { class: "st2-ctl-row" },
        el("div", { class: "st2-ctl-tx" }, el("div", { class: "st2-sub-t", text: TX("settings.v2.gpt_image_model") })),
        el("div", { class: "st2-ctl-end" }, gptPicker)));
  }

  return el("div", { class: cls || "st2-blk", "data-media-blk": "1" },
    el("div", { class: "st2-ctl-row" },
      el("div", { class: "st2-ctl-tx" },
        el("div", { class: "st2-ctl-t", text: TX("settings.v2.media_model") }),
        el("div", { class: "sup", text: TX("settings.v2.media_model_sub") })),
      el("div", { class: "st2-ctl-end" }, provPicker)),
    subBlk);
}

function st2ModelCur() {
  const om = typeof M !== "undefined" && M && M.orchestrator;
  if (!om) return { model: "", thinking: "" };
  const lv = typeof liveModel === "function" ? liveModel(MAIN) : null;
  if (lv && lv.sel && typeof splitModelSel === "function") return splitModelSel(lv.sel);
  return typeof targetCurModel === "function" ? targetCurModel(om) : { model: om.model || "", thinking: om.thinking || "" };
}

function st2QuotaData() {
  const q = (typeof SQ !== "undefined" && SQ) || (typeof HQ !== "undefined" && HQ) || null;
  const low = q && typeof tightLimit === "function" ? tightLimit(q) : null;
  if (!low || !low.l) return null;
  const l = low.l;
  const name = typeof limitName === "function" ? limitName(l) : TX("settings.v2.quota_week");
  const pct = typeof pctText === "function" ? pctText(l) : "–";
  const reset = l.resets_at && typeof rel === "function" ? rel(l.resets_at) : "";
  return { l, name, pct, reset };
}

function st2SwitchRow(ic, title, sub, checked, onToggle) {
  return el("div", { class: "li" },
    el("span", { class: "lead" }, icon(ic)),
    el("span", { class: "tx" },
      el("div", { class: "hd", text: title }),
      sub ? el("div", { class: "sup", text: sub }) : null),
    liEnd(el("button", {
      type: "button",
      class: "hs-sw",
      role: "switch",
      "aria-checked": String(!!checked),
      "aria-label": title,
      onclick: () => onToggle(!checked),
    })));
}

function st2QuotaBlock(goFn) {
  const q = st2QuotaData();
  const bud = typeof budgetSub === "function" ? budgetSub() : "";
  const headRight = q ? [q.pct, q.reset].filter(Boolean).join(" · ") : TX("settings.v2.quota_none");
  const track = q && typeof bar === "function" ? bar(q.l) : el("div", { class: "bar" }, el("i"));
  return el("div", { class: "st2-quota" },
    el("div", { class: "st2-qhd" },
      el("span", { class: "st2-qlab", text: q ? q.name : TX("settings.v2.quota_week") }),
      el("span", { class: `st2-qval${q && typeof limitTone === "function" && limitTone(q.l) === "warn" ? " warn" : ""}`, text: headRight })),
    track,
    el("div", { class: "st2-qft" },
      el("span", { class: "sup", text: bud || (q ? q.reset : "") }),
      el("button", { type: "button", class: "btn text sm st2-qgo", text: TX("settings.v2.quota_detail"), onclick: () => goFn("usage") })));
}

// A role's model and level, a row each. `fixed`: the model takes no other level.
function st2ModelRows({ title, sub, tag, cur, name = modelName, models, levels, fixed, setModel, setLevel }) {
  const modelPicker = selectButton({ label: title, text: cur.model ? name(cur.model) : "–", items: models, value: cur.model, onPick: v => (v && v !== cur.model ? setModel(v) : undefined) });
  const effPicker = selectButton({ label: TX("settings.v2.reasoning"), text: v => (v ? thinkKo(v) : "–"), items: levels, value: cur.thinking, onPick: v => (v && v !== cur.thinking ? setLevel(v) : undefined) });
  effPicker.disabled = !cur.model || fixed;
  return [
    el("div", { class: "st2-ctl-row" },
      el("div", { class: "st2-ctl-tx" },
        el("div", { class: "st2-ctl-t" }, el("span", { text: title }), tag),
        el("div", { class: "sup", text: sub })),
      el("div", { class: "st2-ctl-end" }, modelPicker)),
    el("div", { class: "st2-ctl-row" },
      el("div", { class: "st2-ctl-tx" },
        el("div", { class: "st2-ctl-t", text: TX("settings.v2.reasoning") })),
      el("div", { class: "st2-ctl-end" }, effPicker))];
}
const ST2_ROLES = [["orchestrator", "settings.v2.default_model", "settings.v2.default_model_sub"], ["lanes", "settings.fb.lanes_title", "settings.fb.lanes_sub"], ["workers", "settings.mr.rt_use_workers", "settings.fb.workers_sub"]];
// A relayed computer's three roles in place: its 전체 모델 page (fallbacks, bindings, providers) does not cross the room.
function st2RelayModels(R, cls) {
  return ST2_ROLES.map(([key, title, sub]) => {
    const cur = R.v.models[key], levels = () => effortItems(cur.model, cur.thinking, R.levels(cur.model)), name = R.modelName;
    const put = (change, label) => putModel(key, change, key === "orchestrator" ? TX("settings.fb.confirm_restart") : "", label, R.putModel);
    return el("div", { class: cls, "data-role": key }, ...st2ModelRows({ title: TX(title), sub: TX(sub), cur, name, models: () => R.modelItems(cur.model), levels, fixed: levels().length <= 1,
      setModel: v => put({ model: v }, name(v)), setLevel: v => put({ thinking: v }, `${name(cur.model)} · ${thinkKo(v)}`) }));
  });
}

function st2ModelPane(goFn, R) {
  if (R) {
    const there = stThere(R);
    return el("section", { class: "st2-pane card card-swap", "data-st2-pane": "model", hidden: ST2.tab !== "model" },
      el("div", { class: "st2-hd" }, el("h2", { class: "st2-title", text: TX("settings.v2.cat_model") }), R.v.version ? el("span", { class: "st2-ver", text: TX("settings.v2.ver_label", { version: R.v.version }) }) : null),
      ...st2RelayModels(R, "st2-blk"), st2MediaBlock("st2-blk", R),
      stList(there("key", TX("common.accounts")), there("model", TX("settings.v2.all_models")), there("usage", TX("settings.row.usage")), there("context", TX("common.context"))));
  }
  const cur = st2ModelCur();
  const multi = typeof hasMultiRuntime === "function" && hasMultiRuntime();
  const curRt = multi && typeof M !== "undefined" && M && M.orchestrator && M.orchestrator.runtime ? M.orchestrator.runtime : "";
  const curRtLabel = curRt && typeof mrRuntimeLabel === "function" ? mrRuntimeLabel(curRt) : "";
  const curRtObj = curRt && typeof mrRuntimeById === "function" ? mrRuntimeById(curRt) : null;
  const curRtSt = curRtObj && typeof mrRtStatus === "function" ? mrRtStatus(curRtObj) : null;
  const curRtTone = curRtSt && typeof mrTagTone === "function" ? mrTagTone(curRtSt.tone) : "";
  const omSummary = cur.model ? [modelName(cur.model), cur.thinking ? thinkKo(cur.thinking) : "", curRtLabel].filter(Boolean).join(" · ") : "";
  const ver = typeof UPD !== "undefined" && UPD.info && UPD.info.running ? stUpdShort(UPD.info.running) : "";
  const connected = typeof P !== "undefined" && P ? provConnected() : null;
  const hasM = typeof M !== "undefined" && !!M;
  const effItems = hasM && cur.model ? effortItems(cur.model, cur.thinking) : [];

  // The pickers' lists need the model list; an opening before it is in asks for it.
  const listed = f => () => { if (typeof M !== "undefined" && M) return f(); if (typeof loadModels === "function") loadModels(true); return []; };
  return el("section", { class: "st2-pane card card-swap", "data-st2-pane": "model", hidden: ST2.tab !== "model" },
    el("div", { class: "st2-hd" },
      el("h2", { class: "st2-title", text: TX("settings.v2.cat_model") }),
      ver ? el("span", { class: "st2-ver", text: TX("settings.v2.ver_label", { version: ver }) }) : null),
    el("div", { class: "st2-blk" }, ...st2ModelRows({
      title: TX("settings.v2.default_model"), sub: TX("settings.v2.default_model_sub"), cur, fixed: hasM && effItems.length <= 1,
      tag: curRtLabel ? el("span", { class: `tag st2-rt-tag${curRtTone ? ` ${curRtTone}` : ""}`, "data-st2-rt": curRt, title: curRtSt ? `${curRtLabel} · ${curRtSt.label}` : curRtLabel, text: curRtLabel }) : null,
      models: listed(() => modelItems("orchestrator", cur.model, "", curRt)), levels: listed(() => effortItems(cur.model, cur.thinking)),
      setModel: v => putModel("orchestrator", { model: v }, TX("settings.fb.confirm_restart"), modelName(v)),
      setLevel: v => putModel("orchestrator", { thinking: v }, TX("settings.fb.confirm_restart"), `${modelName(cur.model)} · ${thinkKo(v)}`) })),
    st2MediaBlock("st2-blk"),
    st2QuotaBlock(goFn),
    stList(
      stRow("key", TX("common.accounts"), [stAccountSub(), connected != null ? TX("settings.prov.connected_n", { n: connected }) : ""].filter(Boolean).join(" · "), () => goFn("accounts")),
      stRow("model", TX("settings.v2.all_models"), omSummary, () => openModels("orchestrator")),
      stRow("usage", TX("settings.row.usage"), stUsageSub(), () => goFn("usage")),
      stRow("context", TX("common.context"), stContextSub(), () => goFn("context"))));
}

function st2ApprovalPane(goFn, R) {
  const row = R ? stThere(R) : stRow;
  return el("section", { class: "st2-pane card card-swap", "data-st2-pane": "approval", hidden: ST2.tab !== "approval" },
    el("div", { class: "st2-hd" }, el("h2", { class: "st2-title", text: TX("settings.v2.cat_approval") })),
    stList(
      R ? row("chat", TX("connect.ms.title")) : msHubRow(),
      row("pencil", TX("settings.page.custom"), TX("project.custom_sub"), () => goFn("custom")),
      stToggle(themeIc(), TX("settings.display.mode"), TX("settings.v2.theme_sub"), TX("settings.display.mode"), [["light", TX("settings.theme.light")], ["dark", TX("settings.theme.dark")]], themeIs(), v => { if (v !== themeIs()) toggleTheme(); renderSettings(); }),
      st2SwitchRow("bell", TX("settings.display.hide_unread"), TX("settings.display.hide_unread_sub"), typeof hideUnreadOn === "function" && hideUnreadOn(), on => { if (typeof setHideUnread === "function") setHideUnread(on); renderSettings(); }),
      stToggle("chat", TX("settings.display.chat_tab"), chatTabMode() === "main" ? TX("settings.display.chat_main") : TX("settings.display.chat_last"), TX("settings.display.chat_tab"), [["main", TX("settings.display.opt_main")], ["last", TX("settings.display.opt_last")]], chatTabMode(), v => { chatTabModeSet(v); renderSettings(); })));
}

function st2AlertsPane(goFn, R) {
  const row = R ? stThere(R) : stRow;
  return el("section", { class: "st2-pane card card-swap", "data-st2-pane": "alerts", hidden: ST2.tab !== "alerts" },
    el("div", { class: "st2-hd" }, el("h2", { class: "st2-title", text: TX("settings.v2.cat_alerts") })),
    stList(
      stRow("bell", TX("settings.page.notifications"), R ? "" : stPushSub(), () => goFn("notifications")),
      row("list", TX("settings.page.schedules"), TX("settings.row.schedules"), () => goFn("schedules")),
      R ? null : stRow("spark", TX("settings.row.intro"), "", () => introOpen())));
}

// This computer's name, reach and screen: on another one these stay where they are, each saying so.
const st2ReachRows = R => { const there = stThere(R); return [there("term", TX("relay.pc_name")), there("open", TX("connect.wa.title")), there("desktop", TX("connect.dev.title")), there("open", TX("misc.dsk.share"))]; };
function st2SecurityPane(R) {
  return el("section", { class: "st2-pane card card-swap", "data-st2-pane": "security", hidden: ST2.tab !== "security" },
    el("div", { class: "st2-hd" }, el("h2", { class: "st2-title", text: TX("settings.v2.cat_security") })),
    stList(...(R ? st2ReachRows(R) : [mnRow(), webAccessRow(stRow), devicesRow(stRow)])),
    ...(R ? [] : dskSettings()));
}

function st2SystemPane(goFn, R) {
  const row = R ? stThere(R) : stRow;
  const updTag = updRestartPending() ? stTag(TX("settings.tag.restart_needed")) : updAvailable() ? stTag(TX("settings.tag.new_version")) : undefined;
  const rtTag = hvNew() ? stTag(TX("settings.tag.new_version")) : undefined;
  return el("section", { class: "st2-pane card card-swap", "data-st2-pane": "system", hidden: ST2.tab !== "system" },
    el("div", { class: "st2-hd" }, el("h2", { class: "st2-title", text: TX("settings.v2.cat_system") })),
    stList(
      stRow("download", TX("settings.page.update"), R ? R.v.version || "" : stUpdateSub(), () => goFn("update"), R ? undefined : updTag),
      row("term", TX("settings.page.runtime"), stRuntimeSub(), () => goFn("runtime"), rtTag),
      row("spark", TX("settings.page.skills"), TX("settings.row.skills"), () => goFn("skills")),
      row("apps", TX("settings.page.plugins"), TX("settings.row.plugins"), () => goFn("plugins")),
      row("harness", TX("common.system"), "", () => goFn("harness"))));
}

function st2PickTab(k) {
  if (ST2.tab === k) return;
  ST2.tab = k;
  const main = $("#settings .st2-main");
  if (main && typeof motionSwap === "function") motionSwap(main, () => renderSettings());
  else renderSettings();
}

function st2Desktop(goFn, R) {
  const sysBadge = R ? null : updRestartPending()
    ? stTag(TX("settings.tag.restart_needed"))
    : (updAvailable() || hvNew())
      ? stTag(TX("settings.tag.new_version"))
      : null;
  const cats = [
    ["model", TX("settings.v2.cat_model")],
    ["approval", TX("settings.v2.cat_approval")],
    ["alerts", TX("settings.v2.cat_alerts")],
    ["security", TX("settings.v2.cat_security")],
    ["system", TX("settings.v2.cat_system"), sysBadge],
  ];
  const nav = el("aside", { class: "st2-nav list", role: "tablist", "aria-label": TX("settings.v2.nav_aria") },
    ...cats.map(([k, label, badge]) => {
      const on = ST2.tab === k;
      return el("button", {
        type: "button",
        role: "tab",
        class: `li tap st2-nav-item${on ? " on" : ""}`,
        "aria-selected": String(on),
        "data-st2-tab": k,
        onclick: () => st2PickTab(k),
      }, el("span", { class: "tx" }, el("div", { class: "hd", text: label })), badge ? el("span", { class: "li-end" }, badge) : null);
    }));
  const main = el("div", { class: "st2-main" },
    st2ModelPane(goFn, R),
    st2ApprovalPane(goFn, R),
    st2AlertsPane(goFn, R),
    st2SecurityPane(R),
    st2SystemPane(goFn, R));
  return [el("div", { class: "st2-desk" }, nav, main)];
}

function st2Mobile(goFn, R) {
  const row = R ? stThere(R) : stRow;
  const cur = st2ModelCur();
  const multi = typeof hasMultiRuntime === "function" && hasMultiRuntime();
  const curRt = multi && typeof M !== "undefined" && M && M.orchestrator && M.orchestrator.runtime ? M.orchestrator.runtime : "";
  const curRtLabel = curRt && typeof mrRuntimeLabel === "function" ? mrRuntimeLabel(curRt) : "";
  const omSummary = cur.model ? [modelName(cur.model), cur.thinking ? thinkKo(cur.thinking) : "", curRtLabel].filter(Boolean).join(" · ") : "";
  const connected = typeof P !== "undefined" && P ? provConnected() : null;
  const q = st2QuotaData();
  const updTag = updRestartPending() ? stTag(TX("settings.tag.restart_needed")) : updAvailable() ? stTag(TX("settings.tag.new_version")) : undefined;
  const rtTag = hvNew() ? stTag(TX("settings.tag.new_version")) : undefined;

  const qRow = el("button", { type: "button", class: "li tap st2-qrow", onclick: () => goFn("usage") },
    el("span", { class: "tx" },
      el("div", { class: "st2-qhd" },
        el("span", { class: "hd", text: q ? q.name : TX("settings.v2.quota_week") }),
        el("span", { class: `st2-qval${q && typeof limitTone === "function" && limitTone(q.l) === "warn" ? " warn" : ""}`, text: q ? q.pct : TX("settings.v2.quota_none") })),
      q && typeof bar === "function" ? bar(q.l) : el("div", { class: "bar" }, el("i")),
      q && q.reset ? el("div", { class: "sup", text: q.reset }) : null));

  const cardModel = R ? stList(row("key", TX("common.accounts")), row("model", TX("settings.v2.all_models")), row("usage", TX("settings.row.usage")), row("context", TX("common.context"))) : stList(
    stRow("model", TX("settings.v2.default_model"), omSummary, () => openModels("orchestrator")),
    qRow,
    stRow("key", TX("common.accounts"), [stAccountSub(), connected != null ? TX("settings.prov.connected_n", { n: connected }) : ""].filter(Boolean).join(" · "), () => goFn("accounts")),
    stRow("context", TX("common.context"), stContextSub(), () => goFn("context")));

  const cardRules = stList(
    stToggle(themeIc(), TX("settings.display.mode"), TX("settings.v2.theme_sub"), TX("settings.display.mode"), [["light", TX("settings.theme.light")], ["dark", TX("settings.theme.dark")]], themeIs(), v => { if (v !== themeIs()) toggleTheme(); renderSettings(); }),
    st2SwitchRow("bell", TX("settings.display.hide_unread"), TX("settings.display.hide_unread_sub"), typeof hideUnreadOn === "function" && hideUnreadOn(), on => { if (typeof setHideUnread === "function") setHideUnread(on); renderSettings(); }),
    stToggle("chat", TX("settings.display.chat_tab"), chatTabMode() === "main" ? TX("settings.display.chat_main") : TX("settings.display.chat_last"), TX("settings.display.chat_tab"), [["main", TX("settings.display.opt_main")], ["last", TX("settings.display.opt_last")]], chatTabMode(), v => { chatTabModeSet(v); renderSettings(); }),
    stRow("bell", TX("settings.page.notifications"), R ? "" : stPushSub(), () => goFn("notifications")),
    ...(R ? [row("chat", TX("connect.ms.title")), ...st2ReachRows(R)] : [msHubRow(), webAccessRow(stRow), devicesRow(stRow), mnRow()]),
    row("list", TX("settings.page.schedules"), TX("settings.row.schedules"), () => goFn("schedules")),
    row("pencil", TX("settings.page.custom"), TX("project.custom_sub"), () => goFn("custom")));

  const cardSys = stList(
    stRow("download", TX("settings.v2.version"), R ? R.v.version || "" : stUpdateSub(), () => goFn("update"), R ? undefined : updTag),
    row("term", TX("settings.page.runtime"), stRuntimeSub(), () => goFn("runtime"), rtTag),
    row("spark", TX("settings.page.skills"), TX("settings.row.skills"), () => goFn("skills")),
    row("apps", TX("settings.page.plugins"), TX("settings.row.plugins"), () => goFn("plugins")),
    R ? null : stRow("spark", TX("settings.row.intro"), "", () => introOpen()),
    row("harness", TX("common.system"), "", () => goFn("harness")));

  const cardMedia = el("div", { class: "card st2-mob-blk" }, st2MediaBlock("st2-blk st2-blk-plain", R));
  const cardRoles = R ? st2RelayModels(R, "st2-blk st2-blk-plain").map(b => el("div", { class: "card st2-mob-blk" }, b)) : [];

  return [el("div", { class: "st2-mob" }, ...cardRoles, cardModel, cardMedia, cardRules, ...(R ? [] : dskSettings()), cardSys)];
}

function st2OpenTab(k) {
  ST2.tab = k;
}

function st2Build(goFn, R = null) {
  return st2IsMobile() ? st2Mobile(goFn, R) : st2Desktop(goFn, R);
}

matchMedia("(max-width: 1023px)").addEventListener("change", () => {
  if (typeof current === "string" && current === "settings" && typeof renderSettings === "function") renderSettings();
});
