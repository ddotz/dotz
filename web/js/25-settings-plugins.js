const PLG = { list: null, fail: "", loading: false, busy: false };

function pluginsEnter() {
  stBindDropImport("v-plugins", TX("settings.plugins.drop_hint"), plgImportPayloads);
  renderPlugins();
  loadPlugins();
}
screenHooks("plugins", { enter: pluginsEnter });

async function loadPlugins() {
  PLG.loading = true;
  try {
    const res = await api("/api/flow/plugins");
    PLG.list = res && Array.isArray(res.plugins) ? res.plugins : [];
    PLG.fail = "";
  } catch (e) {
    PLG.fail = (e && e.message) || TX("settings.plugins.load_failed");
  } finally {
    PLG.loading = false;
  }
  if (current === "plugins") renderPlugins();
}

async function plgImportPayloads(payloads) {
  if (!Array.isArray(payloads) || !payloads.length) return;
  PLG.busy = true;
  renderPlugins();
  try {
    for (const payload of payloads) {
      const res = await api("/api/flow/plugins/import", "POST", payload);
      if (res && Array.isArray(res.plugins)) PLG.list = res.plugins;
      PLG.fail = "";
      const label = (res && res.plugin && res.plugin.name) || payload.name || payload.folderName || "";
      toast(TX("settings.plugins.imported", { name: label }));
    }
  } catch (e) {
    toast((e && e.message) || String(e), true);
  } finally {
    PLG.busy = false;
    renderPlugins();
  }
}

async function plgImport(file, input) {
  try {
    const dataBase64 = await stFileToBase64(file);
    await plgImportPayloads([{ name: file.name, dataBase64 }]);
  } catch (e) {
    toast((e && e.message) || String(e), true);
  } finally {
    if (input) input.value = "";
  }
}

async function plgToggle(plugin, btn) {
  if (btn) btn.disabled = true;
  PLG.busy = true;
  try {
    const res = await api(`/api/flow/plugins/${enc(plugin.id)}`, "PATCH", { enabled: !plugin.enabled });
    if (res && Array.isArray(res.plugins)) PLG.list = res.plugins;
  } catch (e) {
    toast((e && e.message) || String(e), true);
  } finally {
    PLG.busy = false;
    renderPlugins();
  }
}

async function plgDelete(plugin, btn) {
  const name = plugin.name || plugin.id;
  if (!(await ask(TX("settings.plugins.del_title", { name }), TX("settings.plugins.del_body", { name }), TX("common.delete"), true))) return;
  if (btn) btn.disabled = true;
  PLG.busy = true;
  try {
    const res = await api(`/api/flow/plugins/${enc(plugin.id)}`, "DELETE");
    const target = $("#plugins").querySelector(`[data-plugin="${CSS.escape(plugin.id)}"]`);
    toast(TX("settings.plugins.deleted", { name }));
    if (target) await motionGone(target);
    PLG.list = res && Array.isArray(res.plugins) ? res.plugins : (PLG.list || []).filter(x => x.id !== plugin.id);
  } catch (e) {
    toast((e && e.message) || String(e), true);
  } finally {
    PLG.busy = false;
    renderPlugins();
  }
}

function plgUsedInText(p) {
  if (Array.isArray(p.usedIn)) {
    const clean = p.usedIn.filter(v => typeof v === "string" && v.trim()).map(v => v.trim());
    if (clean.length) return clean.join(" · ");
  }
  if (typeof p.usedIn === "string" && p.usedIn.trim()) return p.usedIn.trim();
  return TX("settings.plugins.used_flow");
}

function plgSummaryText(p) {
  const summary = typeof p.summary === "string" ? p.summary.trim() : "";
  if (summary) return summary;
  return typeof p.description === "string" ? p.description.trim() : "";
}

function plgVersionText(p) {
  const v = typeof p.version === "string" ? p.version.trim() : "";
  if (!v) return "";
  return /^v/i.test(v) ? v : `v${v}`;
}

function plgCardRow(p) {
  const title = p.name || p.id;
  const ver = plgVersionText(p);
  const where = plgUsedInText(p);
  const summary = plgSummaryText(p);
  const expLabel = TX("settings.plugins.export");
  const delLabel = TX("common.delete");

  const info = el("div", { class: "plg-info" },
    el("div", { class: "plg-head" },
      el("span", { class: "plg-name", text: title }),
      ver ? el("span", { class: "tag plg-ver", text: ver }) : null,
      el("span", { class: "plg-where", text: where })),
    summary ? el("p", { class: "plg-desc", text: summary }) : null);

  const acts = el("div", { class: "plg-acts" },
    el("button", {
      type: "button",
      class: "hs-sw",
      role: "switch",
      "aria-checked": String(!!p.enabled),
      "aria-label": TX(p.enabled ? "settings.plugins.off_aria" : "settings.plugins.on_aria", { name: title }),
      "data-plg-sw": p.id,
      disabled: PLG.busy ? true : null,
      onclick: ev => plgToggle(p, ev.currentTarget),
    }),
    el("a", {
      class: "ib plg-exp",
      href: `/api/flow/plugins/${enc(p.id)}/export`,
      download: "",
      "aria-label": expLabel,
      title: expLabel,
    }, icon("download")),
    el("button", {
      type: "button",
      class: "ib plg-del",
      "data-plg-del": p.id,
      "aria-label": delLabel,
      title: delLabel,
      disabled: PLG.busy ? true : null,
      onclick: ev => plgDelete(p, ev.currentTarget),
    }, icon("trash")));

  return el("div", { class: "li plg-row", "data-plugin": p.id }, info, acts);
}

function renderPlugins() {
  const box = $("#plugins");
  if (!box) return;
  const plugins = Array.isArray(PLG.list) ? PLG.list : [];
  const impLabel = TX("settings.plugins.import");
  const expAllLabel = TX("settings.plugins.export_all");
  const fileInput = el("input", {
    class: "plg-file",
    type: "file",
    accept: ".zip,.tar.gz,.tgz",
    hidden: true,
    onchange: ev => {
      const f = ev.target && ev.target.files ? ev.target.files[0] : null;
      if (f) plgImport(f, fileInput);
    },
  });
  const importBtn = el("button", {
    type: "button",
    class: "ib plg-import",
    "aria-label": impLabel,
    title: impLabel,
    disabled: PLG.busy ? true : null,
    onclick: () => fileInput.click(),
  }, icon("upload"));
  const exportAll = plugins.length > 0
    ? el("a", {
      class: "ib plg-export-all",
      href: "/api/flow/plugins/export",
      download: "",
      "aria-label": expAllLabel,
      title: expAllLabel,
    }, icon("download"))
    : el("button", {
      type: "button",
      class: "ib plg-export-all",
      "aria-label": expAllLabel,
      title: expAllLabel,
      disabled: true,
    }, icon("download"));
  const header = el("div", { class: "sec plg-sec" },
    el("span", { text: TX("settings.plugins.installed") }),
    el("div", { class: "plg-tools" }, importBtn, exportAll, fileInput));

  if (PLG.list === null) {
    clear(box).append(header, PLG.fail ? emptyNode(PLG.fail, loadPlugins) : emptyNode(TX("common.loading")));
    return;
  }
  clear(box).append(
    header,
    plugins.length ? stList(...plugins.map(plgCardRow)) : emptyNode(TX("settings.plugins.empty")));
}
