/* ---------- models ---------- */
const pending = {};
let providerFilter = "", bindingProviderFilter = "";
const applyKo = { live: TX("settings.apply.done"), restarted: TX("settings.apply.restarted"), "next-start": TX("settings.apply.next_start"), "next-turn": TX("settings.apply.next_turn") };
// A load that failed stays said until one succeeds: a later redraw (the providers arriving) must not turn it back into 불러오는 중.
let modelsFail = false;
const modelsFailNode = () => emptyNode(TX("settings.models.load_failed"), () => loadModels());
async function loadModels(quiet, refresh) {
  try { M = await api(`/api/models${refresh ? "?refresh=1" : ""}`); modelsFail = false; }
  catch (e) { modelsFail = true; if (!quiet && current === "models") clear($("#models")).append(modelsFailNode()); return; }
  if (typeof SQ !== "undefined" && SQ) paintStrip();
  if (current === "models") renderModels();
  if (current === "chat") renderCtxRing();
  if (current === "home") renderHome();
  if (current === "settings") renderSettings();
  if (current === "context") renderContext();
}
// Where a model is reached (owner 2026-10-29: two "Opus 5.5" rows could not be told apart): a subscription login says 구독 and the
// account name it is signed in as, an API key says API and the provider (/api/providers: auth, account, name).
function modelSource(provider) {
  const p = ((P && P.providers) || []).find(x => x.id === provider);
  if (!p) return "";
  if (p.auth === "oauth") return TX("settings.model.source_sub", { account: p.account || TX("settings.model.account") });
  if (p.auth === "api_key") return `API ${p.name || p.id}`;
  return "";
}
// Model picker rows from the server's choices: one "<Family> <version>" per model grouped by family, the latest two per
// family shown and the rest folded under '이전 모델' (the current selection is never folded).
function modelPickItems(avail, val, source = modelSource) {
  const items = [], groups = new Map(), older = [];
  for (const a of avail) { const g = a.family || providerName(a.provider); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(a); }
  // Each row says where the model is reached when its group mixes sources (Opus over a subscription and over an API key); a group from
  // one source says it once, in its header.
  const one = list => new Set(list.map(a => a.provider)).size === 1;
  const row = (a, tag = true) => ({ value: a.selector, label: [a.name || a.selector, tag ? source(a.provider) : ""].filter(Boolean).join(" · ") });
  for (const [g, list] of groups) {
    const now = list.filter(a => !a.older || a.selector === val), src = one(list) ? source(list[0].provider) : "";
    if (now.length) items.push({ header: src ? (g === list[0].provider || g === providerName(list[0].provider) ? src : `${g} · ${src}`) : g }, ...now.map(a => row(a, !src)));
    older.push(...list.filter(a => a.older && a.selector !== val));
  }
  if (older.length) items.push({ fold: [{ header: TX("settings.model.older") }, ...older.map(a => row(a))], label: TX("settings.model.older_n", { n: older.length }) });
  return items;
}
function modelItems(key, curModel, filter = providerFilter, rtScope = "") {
  const val = (pending[key] || {}).model ?? curModel;
  // Pickers list M.pickable (every connected model, one per version); a target on a model outside it still shows it under "현재".
  const avail = M.pickable || M.available || [];
  const fbKey = key.startsWith("lane:") ? "lanes" : key.replace(/^fbe?:/, "");
  const isFb = key.startsWith("fb:") || key.startsWith("fbe:");
  const allowed = (!hasMultiRuntime() || isFb) && !filter && M.fallbacks && M.fallbacks[fbKey] && M.fallbacks[fbKey].providers;
  const scoped = allowed && avail.some(a => allowed.includes(a.provider)) ? avail.filter(a => allowed.includes(a.provider)) : avail;
  const byProv = scoped.filter(a => !filter || a.provider === filter);
  const byRt = rtScope && hasMultiRuntime() ? byProv.filter(a => mrCompatibleRuntimes(a.selector).some(r => r.id === rtScope)) : [];
  const shown = byRt.length ? byRt : byProv;
  const items = [];
  if (val && !shown.some(a => a.selector === val)) items.push({ header: TX("settings.model.current") }, { value: val, label: modelName(val) });
  items.push(...modelPickItems(shown, val));
  return items;
}
// Multi-runtime helpers (gated on M.runtimes so legacy stubs/tests render identically).
const hasMultiRuntime = () => Boolean(M && Array.isArray(M.runtimes) && M.runtimes.length > 0);
const mrRuntimeById = id => ((M && M.runtimes) || []).find(r => r.id === id) || null;
const mrRuntimeLabel = id => { const r = mrRuntimeById(id); return r ? r.label : (id || ""); };
function mrOpenFlow(rtId) {
  const r = mrRuntimeById(rtId) || (typeof RT !== "undefined" && RT && (RT.runtimes || []).find(x => x.id === rtId));
  if (r && typeof rtFlow === "function") rtFlow({ ...r, login: r.login ? { ...r.login } : r.login });
}
const mrRtReady = r => Boolean(r && r.installed && r.hasAdapter && !(r.state && r.state.running) && !(r.login && r.login.broken) && !(r.login && r.login.checked && !r.login.ready) && (typeof r.switchable === "boolean" ? r.switchable : r.usable));
function mrRtStatus(r) {
  if (!r || !r.installed) return { label: TX("settings.mr.rt_not_installed"), tone: "muted", cta: "" };
  if (r.state && r.state.running) return { label: TX("settings.mr.rt_checking"), tone: "pri", cta: TX("settings.mr.rt_manage_cta") };
  if (r.login && r.login.broken) return { label: TX("settings.mr.rt_broken"), tone: "err", cta: TX("settings.mr.rt_setup_cta") };
  if (r.login && r.login.checked && !r.login.ready) return { label: TX("settings.mr.rt_login_needed"), tone: "warn", cta: TX("settings.mr.rt_login_cta") };
  if (mrRtReady(r)) return { label: TX("settings.mr.rt_ready"), tone: "ok", cta: TX("settings.mr.rt_manage_cta") };
  return { label: TX("settings.mr.rt_verify_needed"), tone: "warn", cta: TX("settings.mr.rt_verify_cta") };
}
function mrCompatibleRuntimes(modelSel) {
  if (!hasMultiRuntime()) return [];
  const avail = [...(M.pickable || []), ...(M.available || [])];
  const hit = avail.find(a => a.selector === modelSel);
  let ids;
  if (hit && Array.isArray(hit.runtimes) && hit.runtimes.length) {
    ids = hit.runtimes;
  } else {
    const sel = String(modelSel || "");
    const installed = M.runtimes.filter(r => r.installed && r.hasAdapter).map(r => r.id);
    if (/^agy\//.test(sel)) ids = installed.filter(id => id === "agy");
    else if (/^google\//.test(sel)) ids = installed.filter(id => id === "omo" || id === "omp");
    else if (/^anthropic(?:-(?:apikey|subscription))?\//.test(sel)) ids = installed.filter(id => id === "omo" || id === "omp" || id === "claude");
    else if (/^openai(?:-codex|-apikey|-subscription)?\//.test(sel)) ids = installed.filter(id => id === "omo" || id === "omp");
    else if (/^[^/]+\//.test(sel)) ids = installed.filter(id => id === "omo" || id === "omp");
    else ids = installed;
  }
  return ids.map(id => mrRuntimeById(id)).filter(Boolean);
}
function mrResolveRuntime(modelSel, fallbackRt) {
  const bound = M && M.model_runtimes && M.model_runtimes[modelSel];
  if (bound) return bound;
  const compat = mrCompatibleRuntimes(modelSel);
  if (fallbackRt && compat.some(r => r.id === fallbackRt)) return fallbackRt;
  const ready = compat.find(mrRtReady);
  return (ready && ready.id) || (compat[0] && compat[0].id) || fallbackRt || "";
}
// PUT /api/models for one target (the 모델 view and the 홈 card menus share it); confirms first when `confirmText` is set and again when the cache would be rewritten.
// `send`: what carries it to another computer (44-relay-settings.js); then nothing of this one is read again.
async function putModel(key, change, confirmText, label, send = null) {
  const body = { target: key, ...change }, put = send || (b => api("/api/models", "PUT", b));
  if (confirmText && !await ask(TX("settings.model.apply_ask"), `${confirmText}\n${label}`, TX("settings.apply"))) return false;
  let r;
  try {
    try { r = await put(body); }
    catch (e) {
      if (e.data && e.data.verify_required && e.data.runtime) {
        toast(e.message || TX("settings.mr.rt_warn_verify", { rt: mrRuntimeLabel(e.data.runtime) }), true);
        mrOpenFlow(e.data.runtime);
        return false;
      }
      if (!(e.data && e.data.requires_force)) throw e;
      if (!await ask(TX("settings.model.apply_ask"), TX("settings.model.cache_rewrite", { n: e.data.context_tokens, tokens: num(e.data.context_tokens), label }), TX("settings.apply"))) return false;
      r = await put({ ...body, force: true });
    }
  } catch (e) { toast(TX("settings.model.apply_failed", { error: e.message }), true); return false; }   // the choice stays on the screen, still unapplied
  if (send) return true;
  delete pending[key];
  toast(applyKo[r.applied] || TX("settings.apply.done"));
  await loadModels(true); refreshState();
  return true;
}
async function logoutProvider(p) {
  const name = p.name || p.id, key = p.auth === "api_key";
  // the server signs out every login of the provider, so a provider with several accounts says so
  const text = key ? TX("settings.logout.key_text") : [p.account ? TX("settings.logout.info_acc", { account: accName(p.account) }) : TX("settings.logout.info"), p.accounts > 1 ? TX("settings.logout.all", { name, n: p.accounts }) : ""].filter(Boolean).join(" ");
  if (!await ask(key ? TX("settings.logout.key_title", { name }) : TX("settings.logout.title", { name }), text, key ? TX("common.delete") : TX("settings.logout.btn"), true)) return;
  try { await api(`/api/providers/${enc(p.id)}/logout`, "POST", {}); }
  catch (e) { toast(TX(key ? "settings.logout.key_failed" : "settings.logout.failed", { error: e.message }), true); return; }
  toast(key ? TX("settings.logout.key_done") : TX("settings.logout.done"));
  await loadProviders(); loadModels(true);
  if (current === "home") renderHome();
}
// A dialog's save button (accounts, API 한도, API 키, context model, device): `usDirty` keeps it off until a field differs from what was
// loaded (or `also()` says there is something to do); `usRun` sends once (the button stays off while it waits) and a failure stays in the
// dialog, in the `usErr` note that sits last in the body, right above the buttons.
const usErr = () => el("p", { class: "sup err-t", role: "alert" });
async function usRun(btn, err, fn) {
  btn.disabled = true; btn.dataset.usBusy = "1"; err.textContent = "";
  try { await fn(); }
  catch (e) { err.textContent = noticeKo(String(e.message ?? e), { ...NK, error: true }); btn.disabled = false; delete btn.dataset.usBusy; }
}
function usDirty(d, inputs, also = () => false) {
  const save = d.node.querySelector(".dact .btn.pri"), init = inputs.map(i => i.value.trim());
  const sync = () => { if (!save.dataset.usBusy) save.disabled = !(inputs.some((i, k) => i.value.trim() !== init[k]) || also()); };
  for (const i of inputs) i.addEventListener("input", sync);
  sync();
}
// 모델 · 폴백 (owner 2026-11-11): one list of every place a model runs (hub/models-in-use.ts); pressing a row opens that target's editor right
// under it, one at a time: its model and effort on one row, which is step 1 of the fallback chain that target's harness walks where it has one
// (orchestrator, lane default, workers). The composer chips, the home card menu, 구성 and 설정 all open this screen on a row.
let modelsFocus = "", modelsOpen = "", modelsRefocus = "";
const openModels = key => { modelsFocus = key || ""; if (key) modelsOpen = key; if (current === "models") renderModels(); else go("models"); };
let mrBindOpen = false, mrOtherOpen = false, mrOtherQuery = "";
function mrUsageChips(rtId) {
  const chips = [];
  if (M.orchestrator && M.orchestrator.runtime === rtId) chips.push(TX("settings.mr.rt_use_main"));
  if (M.lanes_default && M.lanes_default.runtime === rtId) chips.push(TX("settings.mr.rt_use_lanes"));
  if (M.workers && M.workers.runtime === rtId) chips.push(TX("settings.mr.rt_use_workers"));
  const laneCount = (M.lanes || []).filter(l => laneAlive(l) && l.runtime === rtId).length;
  if (laneCount > 0) chips.push(TX("settings.mr.rt_use_lane_n", { n: laneCount }));
  return chips;
}
const mrTagTone = tone => tone === "muted" ? "off" : (tone || "");
const mrKeepSearchOnMouseDown = ev => { if (document.activeElement && document.activeElement.classList.contains("mr-search")) ev.preventDefault(); };
function rtStatusStrip() {
  if (!hasMultiRuntime()) return null;
  const avail = M.available || [];
  const order = r => mrRtReady(r) ? 0 : r.installed ? 1 : 2;
  const rts = [...M.runtimes].filter(r => r.hasAdapter || r.installed).sort((a, b) => order(a) - order(b));
  const cards = rts.map(r => {
    const st = mrRtStatus(r);
    const compatCount = new Set(avail.filter(a => Array.isArray(a.runtimes) && a.runtimes.includes(r.id)).map(a => a.selector)).size;
    const accs = (r.login && Array.isArray(r.login.accounts) ? r.login.accounts : []).filter(Boolean);
    const accText = accs.length > 1 ? `${accs[0]} +${accs.length - 1}` : (accs[0] || "");
    const chips = mrUsageChips(r.id);
    const iconName = (typeof RT_ICON !== "undefined" && RT_ICON[r.id]) || "harness";
    return el("div", { class: `mr-rt-card${r.installed ? "" : " is-muted"}`, "data-mr-rt": r.id },
      el("div", { class: "mr-rt-top" },
        el("div", { class: "mr-rt-id" },
          el("span", { class: "mr-rt-ico" }, icon(iconName)),
          el("div", { class: "mr-rt-name-wrap" },
            el("span", { class: "mr-rt-name", text: r.label }),
            r.version ? el("span", { class: "mr-rt-ver", title: `v${r.version}`, text: `v${r.version}` }) : null)),
        el("span", { class: `tag ${mrTagTone(st.tone)}`, text: st.label })),
      el("div", { class: "mr-rt-meta" },
        accText ? el("span", { class: "mr-rt-acc", title: accs.join(", "), text: accText }) : null,
        compatCount > 0 ? el("span", { text: TX("settings.mr.rt_models_n", { n: compatCount }) }) : null),
      el("div", { class: "mr-rt-foot" },
        el("div", { class: "mr-chips" }, ...chips.map(c => el("span", { class: "mr-chip", text: c }))),
        st.cta ? el("button", { class: `btn inrow mr-rt-act${st.tone === "warn" || st.tone === "err" ? " tonal" : " text"}`, type: "button", onclick: () => mrOpenFlow(r.id), text: st.cta }) : null));
  });
  const refreshBtn = el("button", { class: "ib", type: "button", title: TX("settings.mr.rt_refresh"), "aria-label": TX("settings.mr.rt_refresh"), onclick: ev => busy(ev.currentTarget, async () => { await loadModels(true, true); if (typeof loadRuntimes === "function") await loadRuntimes(true); renderModels(); }) }, icon("refresh"));
  return el("section", { class: "mr-sec", "data-mr-tier": "runtimes", "aria-label": TX("settings.mr.rt_title") },
    el("div", { class: "mr-sec-head" }, el("span", { class: "t", text: TX("settings.mr.rt_title") }), refreshBtn),
    el("div", { class: "mr-rt-grid" }, ...cards));
}
async function saveModelBinding(modelSel, body, label, rowEl) {
  const box = $("#models");
  const scroller = box ? box.closest(".views") : null;
  const prevScroll = scroller ? scroller.scrollTop : 0;
  const activeEl = document.activeElement;
  const keepSearch = activeEl && box && box.contains(activeEl) && activeEl.classList.contains("mr-search")
    ? { start: activeEl.selectionStart, end: activeEl.selectionEnd }
    : null;
  try {
    const res = await api("/api/models/binding", "PUT", { model: modelSel, ...body });
    if (res.model_runtimes) M.model_runtimes = res.model_runtimes;
    if (res.pinned_models) M.pinned_models = res.pinned_models;
    if (body.runtime !== undefined) toast(TX("settings.mr.bind_saved", { model: label || modelName(modelSel), rt: mrRuntimeLabel(body.runtime) }));
    else if (body.pinned !== undefined) toast(TX(body.pinned ? "settings.mr.bind_pinned_toast" : "settings.mr.bind_unpinned_toast", { model: label || modelName(modelSel) }));
    if (body.runtime !== undefined && body.pinned === undefined && rowEl && rowEl.isConnected && !modelsOpen) {
      const hit = [...(M.pickable || []), ...(M.available || [])].find(x => x.selector === modelSel);
      if (hit) {
        rowEl.replaceWith(mrBindRow(hit, Boolean(rowEl.closest(".mr-other-list"))));
        return;
      }
    }
    await loadModels(true);
    if (keepSearch && current === "models") {
      const s = box && box.querySelector(".mr-search");
      if (s) {
        s.focus({ preventScroll: true });
        if (typeof keepSearch.start === "number" && typeof keepSearch.end === "number") s.setSelectionRange(keepSearch.start, keepSearch.end);
      }
    }
    if (scroller && current === "models") scroller.scrollTop = prevScroll;
  } catch (e) {
    toast(e.message || TX("settings.save_failed"), true);
  }
}
function mrBindRow(a, showPin) {
  const inUseSet = new Set(M.in_use_models || []);
  const pinnedSet = new Set(M.pinned_models || []);
  const isInUse = inUseSet.has(a.selector);
  const isPinned = pinnedSet.has(a.selector);
  const compat = mrCompatibleRuntimes(a.selector);
  const boundRt = (M.model_runtimes && M.model_runtimes[a.selector]) || (compat.find(mrRtReady) || compat[0] || {}).id || "";
  const boundObj = boundRt ? mrRuntimeById(boundRt) : null;
  const boundSt = boundObj ? mrRtStatus(boundObj) : null;
  const label = a.name || modelName(a.selector);
  const sub = [modelSource(a.provider) || providerName(a.provider), a.family && a.family !== providerName(a.provider) ? a.family : ""].filter(Boolean).join(" · ");
  let rtCtrl = null;
  if (compat.length === 1) {
    const r = compat[0], st = mrRtStatus(r);
    rtCtrl = el("span", { class: `tag mr-rt-static ${mrTagTone(st.tone)}`, title: `${r.label} · ${st.label}`, text: r.label });
  } else if (compat.length > 1) {
    rtCtrl = el("div", { class: "mr-seg", role: "group", "aria-label": TX("settings.mr.runtime_label") },
      ...compat.map(r => {
        const st = mrRtStatus(r), active = r.id === boundRt;
        const dotTone = st.tone === "ok" ? "ok" : st.tone === "err" ? "err" : "warn";
        return el("button", {
          class: `mr-seg-btn${active ? " active" : ""}`, type: "button", "aria-pressed": String(active),
          title: `${r.label} · ${st.label}`,
          onmousedown: mrKeepSearchOnMouseDown,
          onclick: ev => { if (active) return; const rowEl = ev.currentTarget.closest(".mr-m-row"); busy(ev.currentTarget, () => saveModelBinding(a.selector, { runtime: r.id }, label, rowEl)); }
        }, el("span", { class: `mr-seg-dot ${dotTone}` }), r.label);
      }));
  }
  const setupBtn = boundObj && !mrRtReady(boundObj) && boundSt && boundSt.cta ? el("button", {
    class: "tag warn mr-m-warn", type: "button",
    title: `${boundObj.label} · ${boundSt.label}`,
    onclick: () => mrOpenFlow(boundObj.id),
    text: `${boundSt.label} · ${TX("settings.mr.rt_setup_now")}`
  }) : null;
  const pinBtn = (showPin || isPinned || a.promoted) ? el("button", {
    class: `mr-pin${isPinned ? " on" : ""}`, type: "button",
    title: TX(isPinned ? "settings.mr.bind_pin_remove" : "settings.mr.bind_pin_add"),
    "aria-label": TX(isPinned ? "settings.mr.bind_pin_remove" : "settings.mr.bind_pin_add"),
    "aria-pressed": String(isPinned),
    onmousedown: mrKeepSearchOnMouseDown,
    onclick: ev => { const rowEl = ev.currentTarget.closest(".mr-m-row"); busy(ev.currentTarget, () => saveModelBinding(a.selector, { pinned: !isPinned }, label, rowEl)); },
    text: isPinned ? "★" : "☆"
  }) : null;
  return el("div", { class: "mr-m-row", "data-mr-model": a.selector },
    el("div", { class: "mr-m-info" },
      el("div", { class: "mr-m-title" },
        el("span", { class: "mr-m-name", title: label, text: label }),
        isInUse ? el("span", { class: "tag pri mr-use-tag", text: TX("settings.mr.bind_in_use") }) : null,
        isPinned ? el("span", { class: "tag mr-pin-tag", text: TX("settings.mr.bind_pinned") }) : null,
        setupBtn),
      sub ? el("span", { class: "mr-m-sub", text: sub }) : null),
    el("div", { class: "mr-m-ctrl" }, rtCtrl, pinBtn));
}
function modelBindingsCard() {
  if (!hasMultiRuntime()) return null;
  const raw = M.pickable || M.available || [];
  const allSeen = new Set(), allMulti = [];
  for (const a of raw) {
    if (allSeen.has(a.selector)) continue;
    if (mrCompatibleRuntimes(a.selector).length <= 1) continue;
    allSeen.add(a.selector);
    allMulti.push(a);
  }
  if (!allMulti.length) return null;
  const multiProvs = [...new Set(allMulti.map(a => a.provider))].sort((a, b) => providerName(a).localeCompare(providerName(b)));
  if (bindingProviderFilter && !multiProvs.includes(bindingProviderFilter)) bindingProviderFilter = "";
  const toggle = el("button", {
    class: "mr-bind-toggle",
    type: "button",
    "aria-expanded": String(mrBindOpen),
    onclick: () => { mrBindOpen = !mrBindOpen; renderModels(); },
  },
    el("span", { class: "mr-bind-tx" },
      el("span", { class: "mr-bind-hd" },
        el("span", { class: "mr-bind-title", text: TX("settings.mr.bind_title") }),
        el("span", { class: "mr-bind-count", text: String(allMulti.length) })),
      !mrBindOpen ? el("span", { class: "mr-bind-hint", text: TX("settings.mr.bind_collapsed_sub") }) : null),
    icon("drop"));
  if (!mrBindOpen) {
    return el("section", { class: "mr-sec", "data-mr-tier": "bindings", "aria-label": TX("settings.mr.bind_title") }, toggle);
  }
  const models = bindingProviderFilter ? allMulti.filter(a => a.provider === bindingProviderFilter) : allMulti;
  const inUseSet = new Set(M.in_use_models || []), pinnedSet = new Set(M.pinned_models || []);
  const mainList = [], otherList = [];
  for (const a of models) {
    if (!a.older || a.promoted || inUseSet.has(a.selector) || pinnedSet.has(a.selector)) mainList.push(a);
    else otherList.push(a);
  }
  const bindRank = a => (inUseSet.has(a.selector) ? 0 : pinnedSet.has(a.selector) ? 1 : 2);
  mainList.sort((a, b) => bindRank(a) - bindRank(b));
  let otherWrap = null;
  if (otherList.length) {
    const listBox = el("div", { class: "mr-other-list" });
    const paintOther = q => {
      const needle = (q || "").trim().toLowerCase();
      const hits = needle ? otherList.filter(a => `${a.name || ""} ${a.selector} ${a.family || ""} ${a.provider || ""}`.toLowerCase().includes(needle)) : otherList;
      clear(listBox).append(...(hits.length ? hits.map(a => mrBindRow(a, true)) : [el("div", { class: "mr-other-empty", text: TX("settings.mr.bind_empty") })]));
    };
    const search = el("input", { class: "fi mr-search", type: "search", placeholder: TX("settings.mr.bind_search"), value: mrOtherQuery, oninput: ev => { mrOtherQuery = ev.currentTarget.value; paintOther(mrOtherQuery); } });
    if (mrOtherOpen) paintOther(mrOtherQuery);
    otherWrap = el("div", { class: "mr-other-wrap" },
      el("button", { class: "mr-other-toggle", type: "button", "aria-expanded": String(mrOtherOpen), onclick: () => { mrOtherOpen = !mrOtherOpen; renderModels(); } },
        el("span", { text: TX("settings.mr.bind_other_n", { n: otherList.length }) }), icon("drop")),
      mrOtherOpen ? el("div", { class: "mr-other-body" }, el("div", { class: "mr-search-wrap" }, search), listBox) : null);
  }
  const filterNode = multiProvs.length > 1
    ? selectField(TX("settings.provider"), bindingProviderFilter ? providerName(bindingProviderFilter) : TX("settings.provider.all"), [{ value: "", label: TX("settings.all") }, ...multiProvs.map(p => ({ value: p, label: providerName(p) }))], bindingProviderFilter, v => { bindingProviderFilter = v; renderModels(); })
    : null;
  return el("section", { class: "mr-sec", "data-mr-tier": "bindings", "aria-label": TX("settings.mr.bind_title") },
    toggle,
    el("div", { class: "mr-bind-bar" },
      el("p", { class: "mr-sec-sub", text: TX("settings.mr.bind_sub") }),
      filterNode ? el("div", { class: "mt-filter" }, filterNode) : null),
    el("div", { class: "mr-bind-card" }, ...(mainList.length ? mainList.map(a => mrBindRow(a, false)) : [el("div", { class: "mr-other-empty", text: TX("settings.mr.bind_empty") })]), otherWrap));
}
function targetEdit(key, title, cur, confirmText, extra = {}) {
  const avail = [...(M.pickable || []), ...(M.available || [])];
  const baseCur = targetCurModel(cur);
  const baseRt = hasMultiRuntime() ? ((cur && cur.runtime) || "") : "";
  const p = pending[key] || {};
  const model = p.model ?? baseCur.model, thinking = p.thinking ?? baseCur.thinking, rt = hasMultiRuntime() ? (p.runtime ?? baseRt) : "";
  const modelChanged = p.model != null && p.model !== baseCur.model;
  const rtChanged = hasMultiRuntime() && p.runtime != null && p.runtime !== baseRt;
  const dirty = modelChanged || (p.thinking != null && p.thinking !== baseCur.thinking) || rtChanged;
  const prunePending = () => {
    const pe = pending[key];
    if (!pe) return;
    const m = pe.model ?? baseCur.model, th = pe.thinking ?? baseCur.thinking, r = hasMultiRuntime() ? (pe.runtime ?? baseRt) : "";
    if (m === baseCur.model && th === baseCur.thinking && (!hasMultiRuntime() || r === baseRt)) delete pending[key];
  };
  const modelField = selectField(TX("common.model"), modelName(model), () => modelItems(key, baseCur.model, hasMultiRuntime() ? "" : providerFilter), model, v => {
    const pe = pending[key] ||= {}, hit = avail.find(x => x.selector === v);
    pe.model = v;
    // Another model shows (and sends) its own sweet spot, the one the hub applies when no effort is sent; the current model keeps its effort.
    const effort = v === baseCur.model ? baseCur.thinking : hit && hit.effort;
    if (effort) pe.thinking = effort;
    else if (v === baseCur.model) delete pe.thinking;
    if (hasMultiRuntime()) pe.runtime = v === baseCur.model && baseRt ? baseRt : mrResolveRuntime(v, baseRt);
    prunePending();
    renderModels();
  });
  // Effort is a dropdown next to the model, not a row of eight buttons (owner 2026-10-20: "드랍다운으로 모델이랑 추론정도 각각"), and it
  // lists what this model accepts, so picking another model rebuilds it with that model's levels.
  // A model with no level to choose (only 'off') gets no effort cell at all, not an empty "–" one.
  const effItems = effortItems(model, thinking);
  const effField = effItems.length > 1 ? selectField(TX("common.reasoning"), thinking ? thinkKo(thinking) : "–", effItems, thinking, v => { (pending[key] ||= {}).thinking = v; prunePending(); renderModels(); }) : null;
  let rtField = null, rtWarn = null;
  if (hasMultiRuntime()) {
    const compat = mrCompatibleRuntimes(model);
    const boundRt = M.model_runtimes && M.model_runtimes[model];
    const rtItems = compat.map(r => {
      const st = mrRtStatus(r);
      const baseLbl = r.id === boundRt ? TX("settings.mr.runtime_auto", { rt: r.label }) : r.label;
      return { value: r.id, label: st.tone === "ok" ? baseLbl : `${baseLbl} · ${st.label}` };
    });
    if (rt && !rtItems.some(x => x.value === rt)) rtItems.unshift({ value: rt, label: mrRuntimeLabel(rt) });
    if (rtItems.length) {
      rtField = selectField(TX("settings.mr.runtime_label"), rt ? mrRuntimeLabel(rt) : "–", rtItems, rt, v => { (pending[key] ||= {}).runtime = v; prunePending(); renderModels(); });
    }
    const rtObj = rt ? mrRuntimeById(rt) : null;
    if (rtObj && !mrRtReady(rtObj)) {
      const warnKey = rtObj.login && rtObj.login.broken ? "settings.mr.rt_warn_broken" : (rtObj.login && rtObj.login.checked && !rtObj.login.ready) ? "settings.mr.rt_warn_login" : "settings.mr.rt_warn_verify";
      rtWarn = el("div", { class: "mr-rt-warn" },
        el("span", { class: "mr-rt-warn-tx" }, el("span", { class: "dot warn" }), el("span", { text: TX(warnKey, { rt: rtObj.label }) })),
        el("button", { class: "btn inrow tonal", type: "button", onclick: () => mrOpenFlow(rtObj.id), text: TX("settings.mr.rt_setup_now") }));
    }
  }
  const info = (M.available || []).find(a => a.selector === model);
  const proc = (modelChanged || rtChanged) && typeof ctxSession === "function" && (key === "orchestrator" || key.startsWith("lane:")) ? ctxSession(key === "orchestrator" ? MAIN : key) : null;
  const cacheWarn = dirty && proc && proc.running && Number(proc.tokens) >= 30000
    ? el("div", { class: "mt-note mt-cache-warn", role: "status" }, el("span", { class: "dot warn" }), el("span", { text: TX("settings.mr.cache_rewrite_hint", { tokens: num(proc.tokens) }) }))
    : null;
  const apply = el("button", { class: "btn", type: "button", disabled: !dirty, onclick: ev => busy(ev.currentTarget, async () => {
    const change = {};
    if (p.model != null && p.model !== baseCur.model) change.model = p.model;
    if (p.thinking != null && p.thinking !== baseCur.thinking) {
      change.thinking = p.thinking;
      if (change.model == null && cur && baseCur.model !== cur.model) change.model = model;
    }
    if (hasMultiRuntime() && p.runtime != null && p.runtime !== baseRt) change.runtime = p.runtime;
    const lbl = [modelName(model), thinkKo(thinking), hasMultiRuntime() && rt ? mrRuntimeLabel(rt) : ""].filter(Boolean).join(" · ");
    await putModel(key, change, confirmText, lbl);
  }) }, TX("settings.apply"));
  const pick = el("div", { class: `mt-pick${rtField ? " has-rt" : ""}` }, el("div", { class: "mt-model" }, modelField), effField ? el("div", { class: "mt-eff" }, effField) : null, rtField ? el("div", { class: "mt-rt" }, rtField) : null);
  const notes = [
    rtWarn,
    info && !info.reasoning && thinking && thinking !== "off" ? el("div", { class: "sup mt-note", text: TX("settings.models.no_effort") }) : null,
    cacheWarn,
    dirty ? el("div", { class: "btns mt-apply" }, el("button", { class: "btn text", type: "button", onclick: () => { delete pending[key]; renderModels(); } }, TX("common.undo")), apply) : null,
  ].filter(Boolean);
  return el("div", { class: "mt-list mt-edit", role: "group", "data-target": key, "aria-label": title }, ...(extra.chain ? [extra.chain(pick, notes)] : [pick, ...notes]));
}
const FB_WHEN = { quota: TX("settings.fb.when.quota"), error: TX("settings.fb.when.error") };
const fbBase = s => String(s || "").replace(/:(off|minimal|low|medium|high|xhigh|max|auto)$/, "");
const fbMoney = n => `$${I18N_LANG === "ko" ? (Number.isInteger(n) ? n : n.toFixed(2)) : n.toLocaleString(TX_LOCALE, { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
const fbCapText = c => c.usd ? TX(c.period === "day" ? "settings.fb.cap.day_usd" : "settings.fb.cap.month_usd", { amount: fbMoney(c.usd) }) : TX(c.period === "day" ? "settings.fb.cap.day_tokens" : "settings.fb.cap.month_tokens", { n: Number(c.tokens), tokens: num(c.tokens) });
let fbDragging = false, fbOpen = null;
function fbSetDragging(v) { fbDragging = !!v; }
function fbSetOpen(v) { fbOpen = v; }
function fbSetOpenIdx(i) { if (fbOpen) fbOpen.i = i; }
function modelsEnter() { renderModels(); loadModels(); if (typeof fbKeysLoad === "function") fbKeysLoad(); if (typeof C === "undefined" || !C) loadContext(true).then(() => current === "models" && renderModels(), () => {}); loadProviderData().then(() => current === "models" && renderModels(), () => {}); if (!ACC) loadAccounts().then(() => current === "models" && renderModels()); }
screenHooks("models", { enter: modelsEnter });
function renderModels() {
  const box = $("#models");
  if (fbDragging) return;
  closeMenu(false);
  if (typeof fbParts !== "function") {
    clear(box).append(emptyNode(TX("common.loading")));
    if (typeof loadChunk === "function") loadChunk("models").then(() => current === "models" && renderModels(), () => {});
    return;
  }
  if (!M) { clear(box).append(modelsFail ? modelsFailNode() : emptyNode(TX("common.loading"))); return; }
  const scroller = box.closest(".views");
  const prevScroll = scroller ? scroller.scrollTop : 0;
  const activeEl = document.activeElement;
  const keepSearch = activeEl && box.contains(activeEl) && activeEl.classList.contains("mr-search")
    ? { start: activeEl.selectionStart, end: activeEl.selectionEnd }
    : null;
  const provs = [...new Set((M.available || []).map(a => a.provider))].sort((a, b) => providerName(a).localeCompare(providerName(b)));
  const multi = hasMultiRuntime();
  const filter = multi
    ? null
    : selectField(TX("settings.provider"), providerFilter ? providerName(providerFilter) : TX("settings.provider.all"), [{ value: "", label: TX("settings.all") }, ...provs.map(p => ({ value: p, label: providerName(p) }))], providerFilter, v => { providerFilter = v; renderModels(); });
  clear(box).append(
    el("div", { class: "col mt" },
      multi ? null : el("div", { class: "mt-top" }, el("p", { class: "mt-intro", text: TX("settings.models.intro") }), el("div", { class: "mt-filter" }, filter)),
      multi ? rtStatusStrip() : null,
      ...modelGroups(),
      multi ? modelBindingsCard() : null,
      fbKeysCard()));
  if (keepSearch) {
    const s = box.querySelector(".mr-search");
    if (s) {
      s.focus({ preventScroll: true });
      if (typeof keepSearch.start === "number" && typeof keepSearch.end === "number") s.setSelectionRange(keepSearch.start, keepSearch.end);
    }
  }
  if (scroller && !modelsFocus) scroller.scrollTop = prevScroll;
  if (modelsRefocus) {
    const r = box.querySelector(`[data-use="${CSS.escape(modelsRefocus)}"]`);
    modelsRefocus = "";
    if (r) r.focus();
  }
  if (modelsFocus) {
    const n = box.querySelector(`[data-target="${CSS.escape(modelsFocus)}"]`);
    modelsFocus = "";
    if (n) requestAnimationFrame(() => n.previousElementSibling.scrollIntoView({ block: "start" }));
  }
}

// The model a chat target (MAIN or "lane:<name>") answers on now: its running process's own (a fallback it moved to included), else the
// configured one. `fallback` is set when that is not the configured model, with why the configured one is out and until when (hub/control.ts primary_down).
const FB_DOWN_KO = { quota: TX("settings.fb.down.quota"), cap: TX("settings.fb.down.cap"), error: TX("settings.fb.down.error") };
const runBaseOf = s => fbBase(s).replace(/^([^/]+)-apikey\//, "$1/");
const withLevel = (model, thinking) => model ? (thinking ? `${model}:${thinking}` : model) : "";
function fbWhy(layer) {
  const pd = ((M && M.fallbacks && M.fallbacks[layer]) || {}).primary_down;
  return { reason: pd ? FB_DOWN_KO[pd.down] || "" : "", until: pd && pd.until && isFinite(Date.parse(pd.until)) ? pd.until : "" };
}
function liveModel(t) {
  // A project or mail conversation: its own choice, else its kind's default (the mail app's), plus its session's model; main's as it is with neither.
  if (isModelT(t)) {
    const c = M && M.conversations && M.conversations[t], m = liveModel(MAIN), tv = TV.get(t);
    const kind = c ? c.kind : tv && tv.inherited_kind ? tv.inherited : "";
    // The quick chat never runs on main's model: until its default is known (/api/models, /api/target) its chip stays empty.
    if (!c && !kind) { const p = (isMailT(t) || isQuickT(t)) && ctxSession(t); return p && p.model ? { sel: p.model, conf: "", fallback: null } : isQuickT(t) ? { sel: "", conf: "", fallback: null } : m; }
    const conf = (c && c.own) || kind || m.conf, act = c && c.active, run = (c && c.runs_as) || ((c && c.own) || kind ? conf : m.sel);
    return { sel: act || run, conf, fallback: act && conf && runBaseOf(act) !== runBaseOf(run) ? fbWhy("orchestrator") : null };
  }
  const main = t === MAIN, om = M && M.orchestrator;
  const lm = main ? null : ((M && M.lanes) || []).find(x => `lane:${x.name}` === t), sl = main || !S ? null : (S.lanes || []).find(x => `lane:${x.name}` === t);
  const conf = main ? (om ? withLevel(om.model, om.thinking) : "") : lm ? withLevel(lm.model, lm.thinking) : (sl && sl.model) || "";
  const act = main ? (S && S.orchestrator && S.orchestrator.status !== "stopped" && S.orchestrator.activeModel) || "" : (lm && lm.active_model) || "";
  // runs_as: the model the configured one runs on when the runtime picks its own (agy), so that is shown and is no fallback.
  const run = (main ? om && om.runs_as : lm && lm.runs_as) || conf;
  const sel = act || run;
  return { sel, conf, fallback: act && conf && runBaseOf(act) !== runBaseOf(run) ? fbWhy(main ? "orchestrator" : "lanes") : null };
}
const fbTagText = f => [TX("settings.fb.using"), f.reason, f.until ? TX("settings.fb.return_at", { at: kstStamp(Date.parse(f.until)) }) : ""].filter(Boolean).join(" · ");
const selText = sel => { const { model: b, thinking: lv } = splitModelSel(sel); return b ? `${modelChipText(b)}${lv ? ` · ${thinkKo(lv)}` : ""}` : "–"; };
const fbTag = (f, conf) => el("span", { class: "tag warn", title: [fbTagText(f), conf ? TX("settings.fb.instead", { model: selText(conf) }) : ""].filter(Boolean).join(" · "), text: fbTagText(f) });
// 실제로 쓰는 모델 (owner 2026-10-27): every place a model runs and the model it runs on now (hub/models-in-use.ts), in three groups. A row
// that is changed on this screen opens its editor in place, one at a time; one that is changed in an app's settings opens that screen.
const MT_GROUPS = [TX("common.assistant"), TX("common.session"), TX("settings.models.group_replies")];
const mtGroupOf = key => key === "main" || key === "background" || key === "lookups" || key === "image" ? 0 : key === "lanes" || key.startsWith("lane:") || key === "workers" || key.startsWith("workers:") ? 1 : 2;
// A hub that names no place to change a row (an older one, the demo's) still gets every row this screen edits, and a session that is alive
// but has no row from the hub its own.
const MT_OWN = { main: "orchestrator", lanes: "lanes", workers: "workers", replies: "replies" };
function mtRows() {
  const rows = (M.in_use || []).map(r => r.change || !MT_OWN[r.key] ? r : { ...r, change: { models: MT_OWN[r.key] } }), own = new Set(rows.map(r => (r.change || {}).models));
  for (const L of FB_LAYERS) if (!own.has(L.id) && L.cur()) rows.push({ key: L.id === "orchestrator" ? "main" : L.id, label: L.title(), sub: L.sub, model: L.cur().runs_as || withLevel(L.cur().model, L.cur().thinking), change: { models: L.id } });
  if (M.replies && !own.has("replies")) rows.push({ key: "replies", label: TX("settings.models.replies_default"), model: M.replies.value || "", change: { models: "replies" } });
  const have = new Set(rows.map(r => r.key));
  const extra = (M.lanes || []).filter(l => laneAlive(l) && !have.has(`lane:${l.name}`)).map(l => {
    const conf = l.runs_as || withLevel(l.model, l.thinking), act = l.active_model;
    return { key: `lane:${l.name}`, label: TX("settings.models.lane_label", { name: l.title || l.name }), model: act || conf, ...(act && runBaseOf(act) !== runBaseOf(conf) ? { configured: conf, fallback: true } : {}), change: { models: `lane:${l.name}` } };
  });
  rows.splice(rows.findLastIndex(r => r.key === "lanes" || r.key.startsWith("lane:")) + 1, 0, ...extra);
  return rows;
}
function mtEditor(target, title) {
  const L = FB_LAYERS.find(x => x.id === target), lm = (M.lanes || []).find(x => `lane:${x.name}` === target);
  return L ? targetEdit(L.id, title, L.cur(), L.confirm, fbParts(L)) : target === "replies" ? repliesEdit(title) : lm ? targetEdit(target, title, lm, "") : null;
}
// `primary`: the first row that points at a target owns its editor; a later row on the same target (the background work, a session's subagents) only reads.
function mtRow(r, primary) {
  const ch = r.change || {}, target = primary ? ch.models : "", isOpen = Boolean(target) && modelsOpen === target;
  const lm = r.key.startsWith("lane:") ? (M.lanes || []).find(x => `lane:${x.name}` === r.key) : null;
  const run = lm ? runStatus(r.key, lm.status, targetInfo(r.key).ask) : null, sub = [run && run[0], r.sub].filter(Boolean).join(" · ");
  const why = r.fallback ? (r.key === "main" ? fbWhy("orchestrator") : r.key.startsWith("lane:") ? fbWhy("lanes") : { reason: "", until: "" }) : null;
  const chain = FB_LAYERS.some(L => L.id === target) ? ((M.fallbacks || {})[target] || {}).chain || [] : [];
  const model = selText(r.model);
  const act = target ? () => { modelsOpen = isOpen ? "" : target; modelsRefocus = r.key; renderModels(); } : ch.app ? () => asScreen(ch.app) : null;
  const attrs = { class: "mt-use-row", "data-use": r.key };
  if (act) Object.assign(attrs, { role: "button", tabindex: "0", onclick: act, onkeydown: ev => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); act(); } } });
  if (target) attrs["aria-expanded"] = String(isOpen);
  const end = ch.none ? el("span", { class: "mt-use-end sup", title: ch.none, text: TX("settings.models.fixed") }) : el("span", { class: "mt-use-end" }, target ? icon("drop") : ch.app ? icon("chev") : null);
  const rowRtId = hasMultiRuntime() ? (r.runtime || (target === "orchestrator" && M.orchestrator && M.orchestrator.runtime) || (target === "lanes" && M.lanes_default && M.lanes_default.runtime) || (target === "workers" && M.workers && M.workers.runtime) || (lm && lm.runtime) || "") : "";
  const rowRt = rowRtId ? mrRuntimeById(rowRtId) : null;
  const rowRtSt = rowRt ? mrRtStatus(rowRt) : null;
  const rtTag = rowRtId ? el("span", { class: `tag mr-rt-tag${rowRtSt ? ` ${mrTagTone(rowRtSt.tone)}` : ""}`, title: rowRt ? `${rowRt.label} · ${rowRtSt.label}` : rowRtId, text: mrRuntimeLabel(rowRtId) }) : null;
  const row = el("div", attrs,
    el("div", { class: "mt-use-tx" }, el("span", { class: "nm", title: r.label }, run ? el("span", { class: `dot ${run[1]}` }) : null, r.label), sub ? el("span", { class: "sup", text: sub }) : null),
    el("div", { class: "mt-use-rest" }, el("span", { class: "mt-use-m", title: model, text: model }), rtTag, chain.length ? el("span", { class: "sup mt-use-fb", text: TX("settings.models.fallbacks_n", { n: chain.length }) }) : null, why ? fbTag(why, r.configured) : null),
    end);
  const editor = isOpen ? mtEditor(target, r.label) : null;
  return editor ? [row, editor] : [row];
}
function modelGroups() {
  const groups = MT_GROUPS.map(() => []), seen = new Set();
  for (const r of mtRows()) {
    const t = (r.change || {}).models;
    groups[mtGroupOf(r.key)].push(...mtRow(r, Boolean(t) && !seen.has(t)));
    if (t) seen.add(t);
  }
  return groups.map((nodes, i) => nodes.length ? el("section", { class: "mt-card", "aria-label": MT_GROUPS[i] }, el("div", { class: "mt-head" }, el("span", { class: "t", text: MT_GROUPS[i] })), el("div", { class: "list mt-use-list" }, ...nodes)) : null);
}
// 답장 기본값: the reply model of every app that has none of its own (hub/reply-model-choices.ts setReplyDefault).
function repliesEdit(title) {
  const R = M.replies;
  if (!R) return null;
  const items = R.options.map(v => ({ value: v, label: v ? R.labels[v] || v : R.default_label }));
  const pick = selectField(TX("settings.models.reply_model"), R.value ? R.labels[R.value] || R.value : R.default_label, items, R.value, v => busy(null, async () => {
    try { await api("/api/models", "PUT", { target: "replies", model: v }); toast(TX("settings.apply.done")); await loadModels(true); }
    catch (e) { toast(e.message || TX("settings.save_failed"), true); }
  }));
  return el("div", { class: "mt-list mt-edit", role: "group", "data-target": "replies", "aria-label": title },
    el("div", { class: "mt-pick" }, el("div", { class: "mt-model" }, pick)),
    el("div", { class: "sup mt-note", text: TX("settings.models.reply_note") }));
}
