const FLOW_PLUGINS = {
  open: false,
  loading: false,
  busy: false,
  list: [],
  pane: null,
  onUpdate: null,
};

async function flowDirPluginFileToBase64(file) {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)));
  }
  return btoa(chunks.join(""));
}

function flowDirPluginsNotify() {
  if (typeof FLOW_PLUGINS.onUpdate === "function") FLOW_PLUGINS.onUpdate();
}

function flowDirPluginsRender() {
  const pane = FLOW_PLUGINS.pane;
  if (!pane) return;
  pane.hidden = !FLOW_PLUGINS.open;
  clear(pane);
  const list = FLOW_PLUGINS.list;
  const fileInput = el("input", {
    class: "fd-plug-file",
    type: "file",
    accept: ".zip,.tar.gz,.tgz",
    hidden: true,
    onchange: ev => {
      const f = ev.target && ev.target.files ? ev.target.files[0] : null;
      if (f) flowDirPluginsImport(f, fileInput);
    },
  });
  const importBtn = el("button", {
    class: "fd-btn fd-plug-import",
    type: "button",
    disabled: FLOW_PLUGINS.busy,
    text: TX("chat.fd.plugin_import"),
    onclick: () => fileInput.click(),
  });
  const exportCtrl = list.length === 1
    ? el("a", {
      class: "fd-btn fd-plug-export",
      href: `/api/flow/plugins/${enc(list[0].id)}/export`,
      download: "",
      text: TX("chat.fd.plugin_export"),
    })
    : list.length > 1
      ? el("a", {
        class: "fd-btn fd-plug-export",
        href: "/api/flow/plugins/export",
        download: "",
        text: TX("chat.fd.plugin_export"),
      })
      : el("button", {
        class: "fd-btn fd-plug-export",
        type: "button",
        disabled: true,
        text: TX("chat.fd.plugin_export"),
      });
  const head = el("div", { class: "fd-plug-hd" },
    el("span", { class: "fd-plug-title", text: TX("chat.fd.plugins_title") }),
    el("div", { class: "fd-plug-acts" }, importBtn, exportCtrl, fileInput));
  const listEl = el("div", { class: "fd-plug-list" });
  if (list.length === 0) {
    listEl.append(el("p", { class: "fd-plug-empty", text: TX("chat.fd.plugin_empty") }));
  } else {
    for (const p of list) {
      const kinds = Array.isArray(p.kinds) ? p.kinds : [];
      const kindNodes = kinds.map(k => el("span", {
        class: "fd-plug-kind",
        text: k === "video" ? TX("chat.fd.plugin_kind_video") : TX("chat.fd.plugin_kind_image"),
      }));
      const meta = el("div", { class: "fd-plug-meta" },
        el("span", { class: "fd-plug-name", text: p.name || p.id }),
        el("span", { class: "fd-plug-ver", text: `v${p.version || "0.0.0"}` }),
        ...kindNodes);
      const info = el("div", { class: "fd-plug-info" },
        meta,
        p.description ? el("p", { class: "fd-plug-desc", text: p.description }) : null);
      const sw = el("button", {
        class: `fd-btn fd-plug-sw${p.enabled ? " on" : ""}`,
        type: "button",
        "aria-pressed": p.enabled ? "true" : "false",
        disabled: FLOW_PLUGINS.busy,
        text: p.enabled ? TX("chat.fd.plugin_on") : TX("chat.fd.plugin_off"),
        onclick: () => flowDirPluginsPatch(p.id, !p.enabled),
      });
      const exp = el("a", {
        class: "fd-btn fd-plug-exp",
        href: `/api/flow/plugins/${enc(p.id)}/export`,
        download: "",
        text: TX("chat.fd.plugin_export"),
      });
      const del = el("button", {
        class: "fd-btn danger fd-plug-del",
        type: "button",
        disabled: FLOW_PLUGINS.busy,
        text: TX("chat.fd.plugin_delete"),
        onclick: () => flowDirPluginsDelete(p.id),
      });
      listEl.append(el("div", { class: "fd-plug-row", "data-plugin": p.id },
        info,
        el("div", { class: "fd-plug-row-acts" }, sw, exp, del)));
    }
  }
  pane.append(head, listEl);
}

async function flowDirPluginsLoad() {
  FLOW_PLUGINS.loading = true;
  try {
    const res = await api("/api/flow/plugins", "GET");
    FLOW_PLUGINS.list = res && Array.isArray(res.plugins) ? res.plugins : [];
  } catch (err) {
    toast((err && err.message) || String(err), true);
  } finally {
    FLOW_PLUGINS.loading = false;
    flowDirPluginsRender();
    flowDirPluginsNotify();
  }
}

async function flowDirPluginsImport(file, input) {
  FLOW_PLUGINS.busy = true;
  flowDirPluginsRender();
  try {
    const dataBase64 = await flowDirPluginFileToBase64(file);
    const res = await api("/api/flow/plugins/import", "POST", { name: file.name, dataBase64 });
    if (res && Array.isArray(res.plugins)) FLOW_PLUGINS.list = res.plugins;
    const label = (res && res.plugin && res.plugin.name) || file.name;
    toast(TX("chat.fd.plugin_imported", { name: label }));
  } catch (err) {
    toast((err && err.message) || String(err), true);
  } finally {
    if (input) input.value = "";
    FLOW_PLUGINS.busy = false;
    flowDirPluginsRender();
    flowDirPluginsNotify();
  }
}

async function flowDirPluginsPatch(id, enabled) {
  FLOW_PLUGINS.busy = true;
  flowDirPluginsRender();
  try {
    const res = await api(`/api/flow/plugins/${enc(id)}`, "PATCH", { enabled });
    if (res && Array.isArray(res.plugins)) FLOW_PLUGINS.list = res.plugins;
  } catch (err) {
    toast((err && err.message) || String(err), true);
  } finally {
    FLOW_PLUGINS.busy = false;
    flowDirPluginsRender();
    flowDirPluginsNotify();
  }
}

async function flowDirPluginsDelete(id) {
  FLOW_PLUGINS.busy = true;
  flowDirPluginsRender();
  try {
    const res = await api(`/api/flow/plugins/${enc(id)}`, "DELETE");
    if (res && Array.isArray(res.plugins)) FLOW_PLUGINS.list = res.plugins;
    toast(TX("chat.fd.plugin_removed"));
  } catch (err) {
    toast((err && err.message) || String(err), true);
  } finally {
    FLOW_PLUGINS.busy = false;
    flowDirPluginsRender();
    flowDirPluginsNotify();
  }
}

function flowDirPluginsToggle() {
  FLOW_PLUGINS.open = !FLOW_PLUGINS.open;
  flowDirPluginsRender();
  flowDirPluginsNotify();
  if (FLOW_PLUGINS.open) flowDirPluginsLoad();
}

function flowDirPluginsToggleButton() {
  const count = FLOW_PLUGINS.list.length;
  const label = count > 0 ? `${TX("chat.fd.plugins")} ${count}` : TX("chat.fd.plugins");
  return el("button", {
    class: `fd-btn fd-plug-toggle${FLOW_PLUGINS.open ? " on" : ""}`,
    type: "button",
    "aria-expanded": FLOW_PLUGINS.open ? "true" : "false",
    text: label,
    onclick: flowDirPluginsToggle,
  });
}

function flowDirPluginsMount(onUpdate) {
  const pane = el("section", { class: "fd-plug-pane", hidden: true });
  FLOW_PLUGINS.pane = pane;
  FLOW_PLUGINS.onUpdate = typeof onUpdate === "function" ? onUpdate : null;
  flowDirPluginsRender();
  return pane;
}

function flowDirPluginsReset() {
  FLOW_PLUGINS.open = false;
  FLOW_PLUGINS.loading = false;
  FLOW_PLUGINS.busy = false;
  FLOW_PLUGINS.list = [];
  FLOW_PLUGINS.pane = null;
  FLOW_PLUGINS.onUpdate = null;
}
