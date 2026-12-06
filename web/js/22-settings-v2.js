/* ---------- Settings v2 (Stitch v2 #settings: desktop 2-col category nav + detail card, mobile 3 stacked cards) ---------- */
const ST2 = { tab: "model" };
const ST2_LS_ASK = "dotz-ask-external";
const ST2_LS_SUM = "dotz-auto-summary";
const ST2_LS_QUIET = "dotz-quiet-bundle";

const st2IsMobile = () => matchMedia("(max-width: 1023px)").matches;
const st2Flag = (key, def) => {
  const v = lsJson(key, null);
  return typeof v === "boolean" ? v : v === 1 ? true : v === 0 ? false : def;
};
const st2FlagSet = (key, on) => lsSet(key, on ? "1" : "0");

function st2ModelCur() {
  const om = typeof M !== "undefined" && M && M.orchestrator;
  if (!om) return { model: "", thinking: "" };
  const lv = typeof liveModel === "function" ? liveModel(MAIN) : null;
  if (lv && lv.sel && typeof splitModelSel === "function") return splitModelSel(lv.sel);
  return typeof targetCurModel === "function" ? targetCurModel(om) : { model: om.model || "", thinking: om.thinking || "" };
}

function st2EffortMap(model, cur) {
  const lvls = typeof effortLevels === "function" ? effortLevels(model, cur) : [];
  const pick = (prefs, fb) => prefs.find(x => lvls.includes(x)) || fb || "";
  const fast = pick(["low", "minimal", "off"], lvls[0]);
  const mid = pick(["medium", "auto"], lvls[Math.floor(lvls.length / 2)] || lvls[0]);
  const deep = pick(["high", "xhigh", "max"], lvls[lvls.length - 1]);
  const c = String(cur || "").toLowerCase();
  let active = "mid";
  if (c === "off" || c === "minimal" || c === "low") active = "fast";
  else if (c === "high" || c === "xhigh" || c === "max") active = "deep";
  return {
    supported: lvls.length > 1,
    active,
    levels: { fast, mid, deep },
  };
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

function st2ModelPane(goFn) {
  const cur = st2ModelCur();
  const omSummary = cur.model ? [modelName(cur.model), cur.thinking ? thinkKo(cur.thinking) : ""].filter(Boolean).join(" · ") : "";
  const ver = typeof UPD !== "undefined" && UPD.info && UPD.info.running ? stUpdShort(UPD.info.running) : "";
  const connected = typeof P !== "undefined" && P ? provConnected() : null;
  const eff = st2EffortMap(cur.model, cur.thinking);

  const modelPicker = selectButton({
    label: TX("settings.v2.default_model"),
    text: cur.model ? modelName(cur.model) : "–",
    items: () => {
      if (typeof M === "undefined" || !M) {
        if (typeof loadModels === "function") loadModels(true);
        return [];
      }
      return modelItems("orchestrator", cur.model);
    },
    value: cur.model,
    onPick: v => (v && v !== cur.model ? putModel("orchestrator", { model: v }, TX("settings.fb.confirm_restart"), modelName(v)) : undefined),
  });

  const effSeg = el("div", { class: "seg st2-eff", role: "tablist", "aria-label": TX("settings.v2.reasoning") },
    ...[["fast", TX("settings.v2.eff_fast")], ["mid", TX("settings.v2.eff_mid")], ["deep", TX("settings.v2.eff_deep")]].map(([k, label]) => {
      const on = eff.active === k;
      const lvl = eff.levels[k];
      return el("button", {
        type: "button",
        role: "tab",
        class: on ? "on" : null,
        "aria-selected": String(on),
        disabled: !eff.supported || !cur.model || !lvl,
        onclick: () => {
          if (!lvl || lvl === cur.thinking) return;
          putModel("orchestrator", { thinking: lvl }, TX("settings.fb.confirm_restart"), `${modelName(cur.model)} · ${thinkKo(lvl)}`);
        },
        text: label,
      });
    }));

  const askExt = st2Flag(ST2_LS_ASK, true);
  const autoSum = st2Flag(ST2_LS_SUM, true);
  const onOff = [["on", TX("settings.fb.sw_on")], ["off", TX("settings.fb.sw_off")]];

  return el("section", { class: "st2-pane card card-swap", "data-st2-pane": "model", hidden: ST2.tab !== "model" },
    el("div", { class: "st2-hd" },
      el("h2", { class: "st2-title", text: TX("settings.v2.cat_model") }),
      ver ? el("span", { class: "st2-ver", text: TX("settings.v2.ver_label", { version: ver }) }) : null),
    el("div", { class: "st2-blk" },
      el("div", { class: "st2-ctl-row" },
        el("div", { class: "st2-ctl-tx" },
          el("div", { class: "st2-ctl-t", text: TX("settings.v2.default_model") }),
          el("div", { class: "sup", text: TX("settings.v2.default_model_sub") })),
        el("div", { class: "st2-ctl-end" }, modelPicker)),
      el("div", { class: "st2-ctl-row" },
        el("div", { class: "st2-ctl-tx" },
          el("div", { class: "st2-ctl-t", text: TX("settings.v2.reasoning") }),
          el("div", { class: "sup", text: TX("settings.v2.reasoning_sub") })),
        el("div", { class: "st2-ctl-end" }, effSeg))),
    st2QuotaBlock(goFn),
    stList(
      stToggle("send", TX("settings.v2.ask_ext"), TX("settings.v2.ask_ext_sub"), TX("settings.v2.ask_ext"), onOff, askExt ? "on" : "off", v => { st2FlagSet(ST2_LS_ASK, v === "on"); renderSettings(); }),
      stToggle("context", TX("settings.v2.auto_sum"), stContextSub() || TX("settings.v2.auto_sum_sub"), TX("settings.v2.auto_sum"), onOff, autoSum ? "on" : "off", v => { st2FlagSet(ST2_LS_SUM, v === "on"); renderSettings(); }),
      st2SwitchRow("bell", TX("settings.display.hide_unread"), TX("settings.display.hide_unread_sub"), typeof hideUnreadOn === "function" && hideUnreadOn(), on => { if (typeof setHideUnread === "function") setHideUnread(on); renderSettings(); }),
      stToggle(themeIc(), TX("settings.display.mode"), TX("settings.v2.theme_sub"), TX("settings.display.mode"), [["light", TX("settings.theme.light")], ["dark", TX("settings.theme.dark")]], themeIs(), v => { if (v !== themeIs()) toggleTheme(); renderSettings(); }),
      stRow("key", TX("common.accounts"), [stAccountSub(), connected != null ? TX("settings.prov.connected_n", { n: connected }) : ""].filter(Boolean).join(" · "), () => goFn("accounts")),
      stRow("model", TX("settings.v2.all_models"), omSummary, () => openModels("orchestrator")),
      stRow("usage", TX("settings.row.usage"), stUsageSub(), () => goFn("usage")),
      stRow("context", TX("common.context"), stContextSub(), () => goFn("context"))));
}

function st2ApprovalPane(goFn) {
  const askExt = st2Flag(ST2_LS_ASK, true);
  const onOff = [["on", TX("settings.fb.sw_on")], ["off", TX("settings.fb.sw_off")]];
  return el("section", { class: "st2-pane card card-swap", "data-st2-pane": "approval", hidden: ST2.tab !== "approval" },
    el("div", { class: "st2-hd" }, el("h2", { class: "st2-title", text: TX("settings.v2.cat_approval") })),
    stList(
      stToggle("send", TX("settings.v2.ask_ext"), TX("settings.v2.ask_ext_sub"), TX("settings.v2.ask_ext"), onOff, askExt ? "on" : "off", v => { st2FlagSet(ST2_LS_ASK, v === "on"); renderSettings(); }),
      msHubRow(),
      stRow("list", TX("settings.page.schedules"), TX("settings.row.schedules"), () => goFn("schedules")),
      stRow("pencil", TX("settings.page.custom"), TX("project.custom_sub"), () => goFn("custom")),
      stToggle(themeIc(), TX("settings.display.mode"), TX("settings.v2.theme_sub"), TX("settings.display.mode"), [["light", TX("settings.theme.light")], ["dark", TX("settings.theme.dark")]], themeIs(), v => { if (v !== themeIs()) toggleTheme(); renderSettings(); }),
      st2SwitchRow("bell", TX("settings.display.hide_unread"), TX("settings.display.hide_unread_sub"), typeof hideUnreadOn === "function" && hideUnreadOn(), on => { if (typeof setHideUnread === "function") setHideUnread(on); renderSettings(); }),
      stToggle("chat", TX("settings.display.chat_tab"), chatTabMode() === "main" ? TX("settings.display.chat_main") : TX("settings.display.chat_last"), TX("settings.display.chat_tab"), [["main", TX("settings.display.opt_main")], ["last", TX("settings.display.opt_last")]], chatTabMode(), v => { chatTabModeSet(v); renderSettings(); }),
      stRow(themeIc(), TX("settings.page.display"), [themeIs() === "dark" ? TX("settings.theme.dark") : TX("settings.theme.light"), chatTabMode() === "main" ? TX("settings.row.chat_tab_main") : TX("settings.row.chat_tab_last")].join(" · "), () => goFn("display"))));
}

function st2AlertsPane(goFn) {
  const quiet = st2Flag(ST2_LS_QUIET, false);
  return el("section", { class: "st2-pane card card-swap", "data-st2-pane": "alerts", hidden: ST2.tab !== "alerts" },
    el("div", { class: "st2-hd" }, el("h2", { class: "st2-title", text: TX("settings.v2.cat_alerts") })),
    stList(
      st2SwitchRow("bellOff", TX("settings.v2.quiet_bundle"), TX("settings.v2.quiet_bundle_sub"), quiet, on => { st2FlagSet(ST2_LS_QUIET, on); renderSettings(); }),
      stRow("bell", TX("settings.page.notifications"), stPushSub(), () => goFn("notifications")),
      stRow("list", TX("settings.page.schedules"), TX("settings.row.schedules"), () => goFn("schedules")),
      stRow("spark", TX("settings.row.intro"), "", () => introOpen())));
}

function st2SecurityPane(goFn) {
  const updTag = updRestartPending() ? stTag(TX("settings.tag.restart_needed")) : updAvailable() ? stTag(TX("settings.tag.new_version")) : undefined;
  const rtTag = hvNew() ? stTag(TX("settings.tag.new_version")) : undefined;
  return el("section", { class: "st2-pane card card-swap", "data-st2-pane": "security", hidden: ST2.tab !== "security" },
    el("div", { class: "st2-hd" }, el("h2", { class: "st2-title", text: TX("settings.v2.cat_security") })),
    stList(
      mnRow(),
      webAccessRow(stRow),
      devicesRow(stRow)),
    ...dskSettings(),
    stList(
      stRow("download", TX("settings.page.update"), stUpdateSub(), () => goFn("update"), updTag),
      stRow("term", TX("settings.page.runtime"), stRuntimeSub(), () => goFn("runtime"), rtTag),
      stRow("spark", TX("settings.page.skills"), TX("settings.row.skills"), () => goFn("skills")),
      stRow("harness", TX("common.system"), "", () => goFn("harness"))));
}

function st2PickTab(k) {
  if (ST2.tab === k) return;
  ST2.tab = k;
  const main = $("#settings .st2-main");
  if (main && typeof motionSwap === "function") motionSwap(main, () => renderSettings());
  else renderSettings();
}

function st2Desktop(goFn) {
  const cats = [
    ["model", TX("settings.v2.cat_model")],
    ["approval", TX("settings.v2.cat_approval")],
    ["alerts", TX("settings.v2.cat_alerts")],
    ["security", TX("settings.v2.cat_security")],
  ];
  const nav = el("aside", { class: "st2-nav list", role: "tablist", "aria-label": TX("settings.v2.nav_aria") },
    ...cats.map(([k, label]) => {
      const on = ST2.tab === k;
      return el("button", {
        type: "button",
        role: "tab",
        class: `li tap st2-nav-item${on ? " on" : ""}`,
        "aria-selected": String(on),
        "data-st2-tab": k,
        onclick: () => st2PickTab(k),
      }, el("span", { class: "tx" }, el("div", { class: "hd", text: label })));
    }));
  const main = el("div", { class: "st2-main" },
    st2ModelPane(goFn),
    st2ApprovalPane(goFn),
    st2AlertsPane(goFn),
    st2SecurityPane(goFn));
  return [el("div", { class: "st2-desk" }, nav, main)];
}

function st2Mobile(goFn) {
  const cur = st2ModelCur();
  const omSummary = cur.model ? [modelName(cur.model), cur.thinking ? thinkKo(cur.thinking) : ""].filter(Boolean).join(" · ") : "";
  const connected = typeof P !== "undefined" && P ? provConnected() : null;
  const q = st2QuotaData();
  const quiet = st2Flag(ST2_LS_QUIET, false);
  const updTag = updRestartPending() ? stTag(TX("settings.tag.restart_needed")) : updAvailable() ? stTag(TX("settings.tag.new_version")) : undefined;
  const rtTag = hvNew() ? stTag(TX("settings.tag.new_version")) : undefined;

  const qRow = el("button", { type: "button", class: "li tap st2-qrow", onclick: () => goFn("usage") },
    el("span", { class: "tx" },
      el("div", { class: "st2-qhd" },
        el("span", { class: "hd", text: q ? q.name : TX("settings.v2.quota_week") }),
        el("span", { class: `st2-qval${q && typeof limitTone === "function" && limitTone(q.l) === "warn" ? " warn" : ""}`, text: q ? q.pct : TX("settings.v2.quota_none") })),
      q && typeof bar === "function" ? bar(q.l) : el("div", { class: "bar" }, el("i")),
      q && q.reset ? el("div", { class: "sup", text: q.reset }) : null));

  const cardModel = stList(
    stRow("model", TX("settings.v2.default_model"), omSummary, () => openModels("orchestrator")),
    qRow,
    stRow("key", TX("common.accounts"), [stAccountSub(), connected != null ? TX("settings.prov.connected_n", { n: connected }) : ""].filter(Boolean).join(" · "), () => goFn("accounts")),
    stRow("context", TX("common.context"), stContextSub(), () => goFn("context")));

  const cardRules = stList(
    stToggle(themeIc(), TX("settings.display.mode"), TX("settings.v2.theme_sub"), TX("settings.display.mode"), [["light", TX("settings.theme.light")], ["dark", TX("settings.theme.dark")]], themeIs(), v => { if (v !== themeIs()) toggleTheme(); renderSettings(); }),
    st2SwitchRow("bell", TX("settings.display.hide_unread"), TX("settings.display.hide_unread_sub"), typeof hideUnreadOn === "function" && hideUnreadOn(), on => { if (typeof setHideUnread === "function") setHideUnread(on); renderSettings(); }),
    st2SwitchRow("bellOff", TX("settings.v2.quiet_bundle"), TX("settings.v2.quiet_bundle_sub"), quiet, on => { st2FlagSet(ST2_LS_QUIET, on); renderSettings(); }),
    stRow("bell", TX("settings.page.notifications"), stPushSub(), () => goFn("notifications")),
    msHubRow(),
    webAccessRow(stRow),
    devicesRow(stRow),
    mnRow(),
    stRow("list", TX("settings.page.schedules"), TX("settings.row.schedules"), () => goFn("schedules")),
    stRow("pencil", TX("settings.page.custom"), TX("project.custom_sub"), () => goFn("custom")),
    stRow(themeIc(), TX("settings.page.display"), [themeIs() === "dark" ? TX("settings.theme.dark") : TX("settings.theme.light"), chatTabMode() === "main" ? TX("settings.row.chat_tab_main") : TX("settings.row.chat_tab_last")].join(" · "), () => goFn("display")));

  const cardSys = stList(
    stRow("download", TX("settings.v2.version"), stUpdateSub(), () => goFn("update"), updTag),
    stRow("term", TX("settings.page.runtime"), stRuntimeSub(), () => goFn("runtime"), rtTag),
    stRow("spark", TX("settings.page.skills"), TX("settings.row.skills"), () => goFn("skills")),
    stRow("spark", TX("settings.row.intro"), "", () => introOpen()),
    stRow("harness", TX("common.system"), "", () => goFn("harness")));

  return [el("div", { class: "st2-mob" }, cardModel, cardRules, ...dskSettings(), cardSys)];
}

function st2OpenTab(k) {
  ST2.tab = k;
}

function st2Build(goFn) {
  return st2IsMobile() ? st2Mobile(goFn) : st2Desktop(goFn);
}

matchMedia("(max-width: 1023px)").addEventListener("change", () => {
  if (typeof current === "string" && current === "settings" && typeof renderSettings === "function") renderSettings();
});
