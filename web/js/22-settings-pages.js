/* ---------- settings: the short list and its sub-pages (prototype #settings and #settings/<page>) ---------- */
// 설정 is a short list of links in four groups; 앱과 알림, 표시, 업데이트 and 실행 하네스 are pages of their own. Their rows (title, icon,
// the sub-screen flag that keeps the 설정 tab lit and sends 뒤로 to 설정) are in 03-screens.js; here is what each page draws and loads on entry.
// build(R): R is the chosen relayed computer's settings (44-relay-settings.js), null for this computer's.
const SET_PAGE = {
  notifications: { build: R => pushSection(R) },
  display: { build: () => displayPage() },
  update: { build: R => updateSection(R) },
  runtime: { build: () => { const s = hvSection(); return s.length ? s : [emptyNode(UPD.info && UPD.info.error ? TX("settings.runtime.check_failed") : TX("settings.runtime.checking"))]; } },
  schedules: { build: () => schedPage() },
  custom: { build: () => cuPage() },
};
// A screen without a section in web/index.html gets its empty one here, since go() needs one for every view: a settings page holds its
// box, and 카드 추가·수정 (web/custom.js cardForm) is filled by the custom layer (the demo's own index.html has no custom layer).
for (const [id, s] of Object.entries(SCREENS)) if (!s.html && !$(`#v-${id}`))
  $("#views").append(Object.hasOwn(SET_PAGE, id) ? el("section", { class: "view", id: `v-${id}`, hidden: "" }, el("div", { id, class: "st-page" })) : el("section", { class: "view cu-page", id: `v-${id}`, hidden: true }));
const inSettings = () => current === "settings" || Object.hasOwn(SET_PAGE, current);
// Opening 설정 draws the list and refreshes what its rows summarise; each page draws its box, 업데이트 and 실행 하네스 asking again first.
function settingsEnter() {
  if (relaySettingsOpen()) return;
  if (!updFresh()) loadUpdate(); renderSettings(); loadMessengerIndex(); if (!provFresh()) loadProviderData().then(() => current === "settings" && renderSettings(), () => {}); loadRuntimes();
  loadDevices(); loadWebAccess();
  if (!ACC) loadAccounts();
}
function setPageEnter() { relaySettingsOpen() || renderSettings(); }
function updateEnter() { if (relaySettingsOpen()) return; loadUpdate(); renderSettings(); }
function runtimeEnter() { loadUpdate(); loadRuntimes(); renderSettings(); }
function customEnter() { renderSettings(); cuLoad(); }
screenHooks("settings", { enter: settingsEnter });
screenHooks("notifications", { enter: setPageEnter });
screenHooks("display", { enter: setPageEnter });
screenHooks("update", { enter: updateEnter });
screenHooks("runtime", { enter: runtimeEnter });
screenHooks("custom", { enter: customEnter });

const DEV = { items: null, fail: "", asked: false };
async function loadDevices() {
  DEV.asked = true;
  try { const v = await api("/api/devices"); DEV.items = Array.isArray(v) ? v : null; DEV.fail = ""; } catch (e) { DEV.items = null; DEV.fail = e.message; }
  if (current === "devices" && typeof renderDevices === "function") renderDevices();
  if (inSettings()) renderSettings();
}
function devicesRow(row) {
  if (!DEV.items) return null;
  return row("desktop", TX("connect.dev.title"), TX("connect.dev.count", { n: DEV.items.length }), () => go("devices"));
}

const WA_MODES = [["tailscale", "Tailscale"], ["cloudflare", "Cloudflare"], ["local", TX("connect.wa.local")]];
const WA = { data: null, draft: null, fail: "", asked: false, advOpen: false };
const waLabel = m => (WA_MODES.find(x => x[0] === m) || [m, m])[1];
async function loadWebAccess() {
  WA.asked = true;
  try { WA.data = await api("/api/web-access"); WA.fail = ""; } catch (e) { WA.data = null; WA.fail = e.message; }
  if (WA.data && !WA.draft && typeof waReset === "function") waReset();
  if (current === "webaccess" && typeof renderWebAccess === "function") renderWebAccess();
  if (inSettings()) renderSettings();
}
function waReload() { WA.draft = null; loadWebAccess(); }
function webAccessRow(row) {
  return row("open", TX("connect.wa.title"), WA.data ? waLabel(WA.data.mode) : "", () => go("webaccess"));
}

/* ---------- the rows these pages share ---------- */
const stSec = title => el("div", { class: "sec", text: title });
const stList = (...rows) => el("div", { class: "list" }, ...rows.filter(Boolean));
// One link row: lead icon, a title with its one-line description, then the right slot (a status tag) and the chevron.
const stRow = (ic, title, sub, onclick, trail) => el("button", { class: "li tap", type: "button", onclick: ev => onclick(ev.currentTarget) },
  el("span", { class: "lead" }, icon(ic)),
  el("span", { class: "tx" }, el("div", { class: "hd", text: title }), sub ? el("div", { class: "sup", text: sub }) : null),
  trail === null ? null : el("span", { class: "li-end" }, trail === undefined ? null : trail, icon("chev", "chev")));
// A setting with exactly two values keeps its one right-hand control: the two-value pill (docs/ui-spec.md 두 값 설정), not a tag beside a chevron.
const stToggle = (ic, title, sub, label, opts, value, onPick) => el("div", { class: "li" },
  el("span", { class: "lead" }, icon(ic)),
  el("span", { class: "tx" }, el("div", { class: "hd", text: title }), sub ? el("div", { class: "sup", text: sub }) : null),
  liEnd(rowToggle({ label, opts, value, onPick: (v, btn) => onPick(v, btn) })));
// A row of another computer's setting that never crosses the room (hub/relay-settings.ts): its place stays, with where to change it.
const stThere = R => (ic, title) => el("div", { class: "li", "data-there": "" }, el("span", { class: "lead" }, icon(ic)), el("span", { class: "tx" }, el("div", { class: "hd", text: title }), el("div", { class: "sup", text: TX("relay.set_there", { pc: R.pc }) })));
const stTag = (text, tone = "warn") => el("span", { class: `tag ${tone}${tone === "warn" ? " upd-new" : ""}`, text });

/* ---------- one-line summaries under the link rows ---------- */
function stUsageSub() {
  const q = typeof SQ !== "undefined" && SQ ? SQ : null;
  const low = q ? tightLimit(q) : null;
  return [low ? `${limitName(low.l)} ${pctText(low.l)}` : "", budgetSub()].filter(Boolean).join(" · ");
}
function stAccountSub() {
  const own = ((P && P.harnesses) || []).find(h => h.kind === "own" && (h.roles || []).includes("orchestrator"));
  if (own) return own.login && own.login.checked ? `${own.name} · ${TX(own.login.ready ? "settings.prov.signed_in" : "home.prov.login_needed")}` : own.name;
  const lv = typeof liveModel === "function" && ((typeof M !== "undefined" && M) || (typeof S !== "undefined" && S)) ? liveModel(MAIN) : null;
  const prov = lv && lv.sel ? String(lv.sel).split(":")[0].split("/")[0].toLowerCase() : "";
  const grp = prov && ACC && ACC.providers ? ACC.providers.find(g => g.id === prov || (prov === "openai-codex" && g.id === "codex")) : null;
  const ga = grp && (grp.accounts || []).find(x => x.current);
  if (ga) return TX("settings.row.account_in_use", { name: ga.label || ga.name });
  const a = ACC && ACC.accounts ? ACC.accounts.find(x => x.current) : null;
  return a ? TX("settings.row.account_in_use", { name: a.label || a.alias || a.name }) : "";
}
const stUpdShort = v => (v && v.commit ? (v.release ? `v${v.release}` : v.commit.short) : "");
function stUpdateSub() {
  const i = UPD.info;
  if (!i) return "";
  if (i.error) return i.error;
  if (updRestartPending()) return TX("settings.row.update_restart", { version: stUpdShort(i.disk) });
  const c = updState(i).c;
  return TX(c && c.ok && !updAvailable() ? "settings.row.update_latest" : "settings.row.update_now", { version: stUpdShort(i.running) || TX("settings.unknown") });
}
// The main conversation's context share, from the figure the page already holds (no request); empty until it is loaded.
function stContextSub() {
  const p = typeof C !== "undefined" && C ? ctxSession(MAIN) : null;
  return p && p.running && p.percent != null ? TX("settings.row.context_used", { pct: Math.round(p.percent) }) : "";
}
function stRuntimeSub() {
  const names = [...new Set(hvRt().filter(r => (r.roles || []).length).map(r => r.label))];
  return names.join(" · ");
}
function stPushSub() {
  if (PWA.gw && PWA.gw.app) { const on = PWA.gw.gateways.filter(g => g.on).length; return on ? TX("settings.row.push_on") : TX("settings.row.push_off"); }
  if (PWA.sub && PWA.info && PWA.info.subscribed) return TX("settings.row.push_on");
  return pushCapable() ? TX("settings.row.push_off") : TX("settings.row.push_unsupported");
}

/* ---------- 설정 (the list) ---------- */
// The first screen's groups (a .sec title + its .list) go into two .set-col boxes: 앱 and 시스템 on the right, every other group on the left. One column on a narrow window (18-app-settings.css).
function settingsCols(nodes) {
  if (typeof st2Build === "function") return st2Build(go);
  const left = el("div", { class: "set-col" }), right = el("div", { class: "set-col" });
  let col = left;
  for (const n of nodes) {
    if (n.classList.contains("sec")) col = n.textContent === TX("common.apps") || n.textContent === TX("settings.sec.system") ? right : left;
    col.append(n);
  }
  return [left, right];
}
function settingsList(go) {
  const om = M && M.orchestrator, omCur = om ? splitModelSel(liveModel(MAIN).sel) : null;
  const connected = P ? provConnected() : null;
  const nodes = [
    stSec(TX("settings.sec.accounts_models")), stList(
      stRow("key", TX("common.accounts"), [stAccountSub(), connected != null ? TX("settings.prov.connected_n", { n: connected }) : ""].filter(Boolean).join(" · "), () => go("accounts")),
      stRow("model", TX("common.model"), omCur && omCur.model ? [modelName(omCur.model), thinkKo(omCur.thinking)].filter(Boolean).join(" · ") : "", () => openModels("orchestrator")),
      stRow("usage", TX("settings.row.usage"), stUsageSub(), () => go("usage")),
      stRow("context", TX("common.context"), stContextSub(), () => go("context"))),
    stSec(TX("settings.sec.connect")), stList(
      msHubRow(),
      webAccessRow(stRow),
      devicesRow(stRow),
      mnRow()),
    ...dskSettings(),
    stSec(TX("common.apps")), stList(
      stRow("bell", TX("settings.page.notifications"), stPushSub(), () => go("notifications")),
      stRow("list", TX("settings.page.schedules"), TX("settings.row.schedules"), () => go("schedules")),
      stRow("pencil", TX("settings.page.custom"), TX("project.custom_sub"), () => go("custom")),
      stRow("spark", TX("settings.row.intro"), "", () => introOpen()),
      stRow(themeIc(), TX("settings.page.display"), [themeIs() === "dark" ? TX("settings.theme.dark") : TX("settings.theme.light"), chatTabMode() === "main" ? TX("settings.row.chat_tab_main") : TX("settings.row.chat_tab_last")].join(" · "), () => go("display"))),
    stSec(TX("settings.sec.system")), stList(
      stRow("download", TX("settings.page.update"), stUpdateSub(), () => go("update"), updRestartPending() ? stTag(TX("settings.tag.restart_needed")) : updAvailable() ? stTag(TX("settings.tag.new_version")) : undefined),
      stRow("term", TX("settings.page.runtime"), stRuntimeSub(), () => go("runtime"), hvNew() ? stTag(TX("settings.tag.new_version")) : undefined),
      stRow("spark", TX("settings.page.skills"), TX("settings.row.skills"), () => go("skills")),
      stRow("apps", TX("settings.page.plugins"), TX("settings.row.plugins"), () => go("plugins")),
      stRow("harness", TX("common.system"), "", () => go("harness"))),
  ];
  return nodes;
}

/* ---------- 표시 ---------- */
function displayPage() {
  const hideUnread = typeof hideUnreadOn === "function" && hideUnreadOn();
  return [stList(
    stToggle(themeIc(), TX("settings.display.mode"), "", TX("settings.display.mode"), [["light", TX("settings.theme.light")], ["dark", TX("settings.theme.dark")]], themeIs(), v => { if (v !== themeIs()) toggleTheme(); renderSettings(); }),
    stToggle("bell", TX("settings.display.hide_unread"), TX("settings.display.hide_unread_sub"), TX("settings.display.hide_unread"), [["on", TX("settings.fb.sw_on")], ["off", TX("settings.fb.sw_off")]], hideUnread ? "on" : "off", v => { if (typeof setHideUnread === "function") setHideUnread(v === "on"); renderSettings(); }),
    stToggle("chat", TX("settings.display.chat_tab"), chatTabMode() === "main" ? TX("settings.display.chat_main") : TX("settings.display.chat_last"), TX("settings.display.chat_tab"), [["main", TX("settings.display.opt_main")], ["last", TX("settings.display.opt_last")]], chatTabMode(), v => { chatTabModeSet(v); renderSettings(); })),
    stSec(TX("settings.sec.diagnostics")), stList(...kbdRows())];
}

async function stFileToBase64(file) {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)));
  }
  return btoa(chunks.join(""));
}

function stIsArchiveName(name) {
  return /\.(zip|tar\.gz|tgz)$/i.test(String(name || "").trim());
}

function stSkipDropPath(path) {
  const parts = String(path || "").split("/").filter(Boolean);
  return !parts.length || parts.includes("__MACOSX") || parts[parts.length - 1] === ".DS_Store";
}

function stEntryFile(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

function stReadAllEntries(dirEntry) {
  const reader = dirEntry.createReader();
  const all = [];
  return new Promise((resolve, reject) => {
    const step = () => {
      reader.readEntries(batch => {
        if (!batch || !batch.length) { resolve(all); return; }
        for (const item of batch) all.push(item);
        step();
      }, reject);
    };
    step();
  });
}

async function stWalkEntry(entry, prefix, out) {
  if (!entry) return;
  const name = entry.name || "";
  if (name === ".DS_Store" || name === "__MACOSX") return;
  const rel = prefix ? `${prefix}/${name}` : name;
  if (entry.isFile) {
    const file = await stEntryFile(entry);
    out.push({ path: rel, dataBase64: await stFileToBase64(file) });
    return;
  }
  if (entry.isDirectory) {
    const children = await stReadAllEntries(entry);
    for (const child of children) await stWalkEntry(child, rel, out);
  }
}

async function stReadDropItems(dt) {
  if (!dt) return [];
  const items = [];
  if (dt.items && dt.items.length) {
    for (const item of [...dt.items]) {
      if (item.kind !== "file") continue;
      const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
      const file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
      if (entry || file) items.push({ entry, file });
    }
  }
  const rawFiles = dt.files ? [...dt.files] : [];
  const payloads = [];
  const looseFiles = [];

  const hasDirEntry = items.some(it => it.entry && it.entry.isDirectory);
  const hasRel = !hasDirEntry && rawFiles.some(f => typeof f.webkitRelativePath === "string" && f.webkitRelativePath.includes("/"));
  if (items.length && !hasRel) {
    for (const { entry, file } of items) {
      if (entry && entry.isDirectory) {
        const dirFiles = [];
        const children = await stReadAllEntries(entry);
        for (const child of children) await stWalkEntry(child, "", dirFiles);
        if (dirFiles.length) payloads.push({ folderName: entry.name || "imported", files: dirFiles });
      } else {
        const resolved = file || (entry && entry.isFile ? await stEntryFile(entry) : null);
        if (!resolved) continue;
        if (stIsArchiveName(resolved.name)) {
          payloads.push({ name: resolved.name, dataBase64: await stFileToBase64(resolved) });
        } else if (!stSkipDropPath(resolved.name)) {
          looseFiles.push({ path: resolved.name, dataBase64: await stFileToBase64(resolved) });
        }
      }
    }
    if (looseFiles.length) payloads.push({ folderName: "imported", files: looseFiles });
    return payloads;
  }

  if (hasRel) {
    const reserved = new Set(["skills", "rules", "agents"]);
    const relPaths = rawFiles
      .map(f => String(f.webkitRelativePath || f.name || "").replace(/^\/+/, ""))
      .filter(p => !stSkipDropPath(p));
    const tops = new Set(relPaths.map(p => p.split("/")[0]));
    const firstTop = tops.size === 1 ? [...tops][0] : "";
    const unwrap = Boolean(firstTop && !reserved.has(firstTop) && relPaths.every(p => p.includes("/")));
    const folderFiles = [];
    for (const file of rawFiles) {
      const rawRel = String(file.webkitRelativePath || file.name || "").replace(/^\/+/, "");
      if (stSkipDropPath(rawRel)) continue;
      const path = unwrap ? rawRel.slice(firstTop.length + 1) : rawRel;
      if (stSkipDropPath(path)) continue;
      folderFiles.push({ path, dataBase64: await stFileToBase64(file) });
    }
    if (folderFiles.length) payloads.push({ folderName: unwrap ? firstTop : "imported", files: folderFiles });
    return payloads;
  }

  for (const file of rawFiles) {
    if (stIsArchiveName(file.name)) {
      payloads.push({ name: file.name, dataBase64: await stFileToBase64(file) });
    } else if (!stSkipDropPath(file.name)) {
      looseFiles.push({ path: file.name, dataBase64: await stFileToBase64(file) });
    }
  }
  if (looseFiles.length) payloads.push({ folderName: "imported", files: looseFiles });
  return payloads;
}

function stBindDropImport(viewId, labelText, onPayloads) {
  const sec = document.getElementById(viewId);
  if (!sec || sec.dataset.dropBound === "1") return;
  sec.dataset.dropBound = "1";
  sec.append(el("div", { class: "st-drop-veil", "aria-hidden": "true" },
    el("div", { class: "st-drop-card" },
      icon("upload"),
      el("span", { class: "st-drop-label", text: labelText }))));
  let depth = 0;
  const hasFiles = ev => {
    const dt = ev && ev.dataTransfer;
    if (!dt) return false;
    const types = dt.types ? [...dt.types] : [];
    return types.includes("Files") || (dt.files && dt.files.length > 0);
  };
  const setOver = on => {
    if (on) sec.dataset.dropOver = "1";
    else delete sec.dataset.dropOver;
  };
  sec.addEventListener("dragenter", ev => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth += 1;
    setOver(true);
  });
  sec.addEventListener("dragover", ev => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
    setOver(true);
  });
  sec.addEventListener("dragleave", () => {
    if (!depth) return;
    depth = Math.max(0, depth - 1);
    if (!depth) setOver(false);
  });
  sec.addEventListener("drop", async ev => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth = 0;
    setOver(false);
    try {
      const payloads = await stReadDropItems(ev.dataTransfer);
      if (!payloads.length) {
        toast(TX("settings.drop.unsupported"), true);
        return;
      }
      await onPayloads(payloads);
    } catch (e) {
      toast((e && e.message) || String(e), true);
    }
  });
}
