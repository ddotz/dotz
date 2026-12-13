// 설정 → 스킬 팩: manages installed skill packs and per-skill activation (hub/skill-packs-api.ts: GET/PUT /api/skill-packs,
// DELETE /api/skill-packs/:name). Lazy-loaded via APP_CHUNKS.skills; supports deep-link #skills/<packName>.
const SKP = { data: null, fail: "", loading: false, busy: false, open: "" };

function skpRoute(tgt) { SKP.open = tgt ? String(tgt) : ""; }
function skpHash() { return SKP.open ? `skills/${enc(SKP.open)}` : ""; }
function skpBack() {
  if (!SKP.open) return false;
  SKP.open = "";
  routeReplace("skills");
  renderSkills();
  return true;
}
function skillsEnter(tgt) {
  SKP.open = tgt ? String(tgt) : "";
  stBindDropImport("v-skills", TX("settings.skills.drop_hint"), skpImportPayloads);
  renderSkills();
  loadSkills();
}
screenHooks("skills", { route: skpRoute, hash: skpHash, enter: skillsEnter, back: skpBack });

const skpSpecName = spec => (typeof spec === "string" ? spec.trim() : String((spec && spec.pack) || "").trim());

// Compact PUT /api/skill-packs spec for one pack:
// all on -> "<name>", none on -> null (removed), <= half on -> { pack, only }, > half on -> { pack, disabled }.
function skpBuildSpec(pack, onNames) {
  const total = pack.skills.length;
  if (!total) return onNames === true ? pack.name : null;
  const set = new Set(onNames);
  const on = pack.skills.map(s => s.name).filter(n => set.has(n));
  if (!on.length) return null;
  if (on.length === total) return pack.name;
  if (on.length <= total / 2) return { pack: pack.name, only: on };
  return { pack: pack.name, disabled: pack.skills.map(s => s.name).filter(n => !set.has(n)) };
}

function skpNextActive(packName, nextSpec) {
  const cur = (SKP.data && Array.isArray(SKP.data.active)) ? SKP.data.active : [];
  const out = [];
  let placed = false;
  for (const item of cur) {
    if (skpSpecName(item) === packName) {
      if (nextSpec && !placed) { out.push(nextSpec); placed = true; }
    } else {
      out.push(item);
    }
  }
  if (nextSpec && !placed) out.push(nextSpec);
  return out;
}

function skpPackSub(p) {
  if (!p.enabled) return TX("settings.skills.off");
  if (!p.skills.length) return TX("settings.skills.on");
  if (p.activeSkills.length === p.skills.length) return TX("settings.skills.all_on", { n: p.skills.length });
  return TX("settings.skills.part_on", { total: p.skills.length, on: p.activeSkills.length });
}

function skpSourceLine(src) {
  if (!src || typeof src !== "object") return "";
  return [src.repo || src.url || src.from, src.version || src.ref, src.license]
    .filter(v => typeof v === "string" && v.trim())
    .map(v => v.trim())
    .join(" · ");
}

async function loadSkills() {
  SKP.loading = true;
  try {
    SKP.data = await api("/api/skill-packs");
    SKP.fail = "";
  } catch (e) {
    SKP.fail = (e && e.message) || TX("settings.skills.load_failed");
  } finally {
    SKP.loading = false;
  }
  if (current === "skills") renderSkills();
}

async function skpImportPayloads(payloads) {
  if (!Array.isArray(payloads) || !payloads.length) return;
  SKP.busy = true;
  renderSkills();
  try {
    for (const payload of payloads) {
      const res = await api("/api/skill-packs/import", "POST", payload);
      if (res && Array.isArray(res.packs)) SKP.data = res;
      SKP.fail = "";
      const label = (res && res.pack) || payload.folderName || payload.name || "";
      toast(TX("settings.skills.imported", { name: label }));
    }
    if (SKP.open) {
      SKP.open = "";
      routeReplace("skills");
    }
  } catch (e) {
    toast((e && e.message) || String(e), true);
  } finally {
    SKP.busy = false;
    renderSkills();
  }
}

async function skpImportFile(file, input) {
  try {
    const dataBase64 = await stFileToBase64(file);
    await skpImportPayloads([{ name: file.name, dataBase64 }]);
  } catch (e) {
    toast((e && e.message) || String(e), true);
  } finally {
    if (input) input.value = "";
  }
}

async function skpSave(nextActive, btn) {
  if (btn) btn.disabled = true;
  try {
    SKP.data = await api("/api/skill-packs", "PUT", { active: nextActive });
    SKP.fail = "";
    renderSkills();
  } catch (e) {
    toast((e && e.message) || TX("settings.skills.save_failed"), true);
  } finally {
    if (btn && btn.isConnected) btn.disabled = false;
  }
}

function skpTogglePack(pack, btn) {
  const spec = pack.enabled ? null : (pack.skills.length ? skpBuildSpec(pack, pack.skills.map(s => s.name)) : pack.name);
  return skpSave(skpNextActive(pack.name, spec), btn);
}

function skpToggleSkill(pack, skill, btn) {
  const cur = new Set(pack.skills.filter(s => s.enabled).map(s => s.name));
  if (skill.enabled) cur.delete(skill.name);
  else cur.add(skill.name);
  const spec = skpBuildSpec(pack, [...cur]);
  return skpSave(skpNextActive(pack.name, spec), btn);
}

function skpSetAll(pack, on, btn) {
  const spec = on ? (pack.skills.length ? skpBuildSpec(pack, pack.skills.map(s => s.name)) : pack.name) : null;
  return skpSave(skpNextActive(pack.name, spec), btn);
}

function skpOpen(name) {
  SKP.open = name;
  routeReplace(skpHash());
  renderSkills();
  const views = $("#views");
  if (views) views.scrollTop = 0;
}

function skpNotesOpen(pack) {
  const title = TX("settings.skills.notes_title", { name: pack.name });
  const h = fsOpen({ label: title, cls: "mid" });
  h.box.append(
    fsHead([el("div", { class: "fs-t", text: title })], { close: () => h.close() }),
    el("div", { class: "fs-body" }, el("pre", { class: "skp-pre", text: pack.adaptNotes || "" })),
  );
}

async function skpDelete(pack, btn) {
  if (!(await ask(TX("settings.skills.del_title", { name: pack.name }), TX("settings.skills.del_body", { name: pack.name }), TX("common.delete"), true))) return;
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/skill-packs/${enc(pack.name)}`, "DELETE");
    SKP.data = res;
    const target = $("#skills").querySelector("[data-skp-detail]") || $("#skills").querySelector(`[data-pack="${CSS.escape(pack.name)}"]`);
    toast(TX("settings.skills.deleted", { name: pack.name }));
    if (target) await motionGone(target);
    SKP.open = "";
    routeReplace("skills");
    renderSkills();
  } catch (e) {
    toast((e && e.message) || TX("settings.skills.save_failed"), true);
    if (btn && btn.isConnected) btn.disabled = false;
  }
}

function skpCoreRow(core) {
  const on = !!(core && core.installed);
  const tip = core && core.commit ? `dotz-core · ${core.commit}` : "dotz-core";
  return stList(el("div", { class: "li", "data-skp-core": "1", title: tip },
    el("span", { class: "lead" }, icon("check")),
    el("span", { class: "tx" },
      el("div", { class: "hd", text: TX("settings.skills.core_title") }),
      el("div", { class: "sup", text: TX(on ? "settings.skills.core_on" : "settings.skills.core_off") })),
    liEnd(el("span", { class: `tag ${on ? "ok" : "off"}`, text: TX(on ? "system.fmt.on" : "system.fmt.off") }))));
}

function skpSummary(src) {
  return src && typeof src.summary === "string" ? src.summary.trim() : "";
}

function skpPackRow(pack) {
  const sum = skpSummary(pack.source);
  const row = el("div", { class: "li tap", role: "button", tabindex: "0", "data-pack": pack.name, onclick: () => skpOpen(pack.name), onkeydown: ev => { if ((ev.key === "Enter" || ev.key === " ") && ev.target === row) { ev.preventDefault(); skpOpen(pack.name); } } },
    el("span", { class: "lead" }, icon("spark")),
    el("span", { class: "tx" },
      el("div", { class: "hd", text: pack.name }),
      el("div", { class: "sup", text: sum ? `${sum} · ${skpPackSub(pack)}` : skpPackSub(pack) })),
    liEnd(
      el("button", { type: "button", class: "hs-sw", role: "switch", "aria-checked": String(pack.enabled), "aria-label": TX(pack.enabled ? "settings.skills.pack_off_aria" : "settings.skills.pack_on_aria", { name: pack.name }), "data-pack-sw": pack.name, onclick: ev => { ev.stopPropagation(); skpTogglePack(pack, ev.currentTarget); } }),
      icon("chev", "chev")));
  return row;
}

function skpDetailNodes(pack) {
  const srcLine = skpSourceLine(pack.source);
  const sum = skpSummary(pack.source);
  const allOn = pack.enabled && (!pack.skills.length || pack.activeSkills.length === pack.skills.length);
  const allOff = !pack.enabled;
  const bar = el("div", { class: "skp-bar" },
    el("button", { type: "button", class: "btn tonal sm", "data-skp-back": "1", onclick: () => skpBack() }, icon("back"), TX("settings.skills.back")));
  const head = el("div", { class: "card skp-head", "data-skp-detail": pack.name },
    el("div", { class: "skp-title" },
      el("span", { class: "skp-name", text: pack.name }),
      el("span", { class: `tag ${pack.enabled ? "ok" : "off"}`, text: skpPackSub(pack) })),
    sum ? el("div", { class: "sup", text: sum }) : null,
    srcLine ? el("div", { class: "sup", text: srcLine }) : null,
    el("div", { class: "dcs-acts" },
      el("button", { type: "button", class: "btn tonal sm", "data-skp-all": "on", disabled: allOn ? true : null, onclick: ev => skpSetAll(pack, true, ev.currentTarget), text: TX("settings.skills.all_enable") }),
      el("button", { type: "button", class: "btn tonal sm", "data-skp-all": "off", disabled: allOff ? true : null, onclick: ev => skpSetAll(pack, false, ev.currentTarget), text: TX("settings.skills.all_disable") }),
      pack.adaptNotes ? el("button", { type: "button", class: "btn tonal sm", "data-skp-notes": "1", onclick: () => skpNotesOpen(pack), text: TX("settings.skills.view_notes") }) : null,
      el("button", { type: "button", class: "btn danger sm", "data-skp-del": "1", onclick: ev => skpDelete(pack, ev.currentTarget), text: TX("settings.skills.delete") })));
  const skillsSec = stSec(TX("settings.skills.list_sec", { n: pack.skills.length }));
  const skillsList = pack.skills.length
    ? stList(...pack.skills.map(s => el("div", { class: "li", "data-skill": s.name },
      el("span", { class: "tx" },
        el("div", { class: "hd", text: s.name }),
        s.description ? el("div", { class: "sup", text: s.description }) : null),
      liEnd(el("button", { type: "button", class: "hs-sw", role: "switch", "aria-checked": String(s.enabled), "aria-label": TX(s.enabled ? "settings.skills.skill_off_aria" : "settings.skills.skill_on_aria", { name: s.name }), "data-skill-sw": s.name, onclick: ev => skpToggleSkill(pack, s, ev.currentTarget) })))))
    : emptyNode(TX("settings.skills.no_skills"));
  return [bar, head, skillsSec, skillsList];
}

function renderSkills() {
  const box = $("#skills");
  if (!box) return;
  if (!SKP.data) {
    clear(box).append(SKP.fail ? emptyNode(SKP.fail, loadSkills) : emptyNode(TX("common.loading")));
    return;
  }
  const packs = SKP.data.packs || [];
  if (SKP.open) {
    const found = packs.find(p => p.name === SKP.open);
    if (found) {
      clear(box).append(...skpDetailNodes(found));
      return;
    }
    SKP.open = "";
    routeReplace("skills");
  }
  const impLabel = TX("settings.skills.import");
  const fileInput = el("input", {
    class: "skp-file",
    type: "file",
    accept: ".zip,.tar.gz,.tgz",
    hidden: true,
    onchange: ev => {
      const f = ev.target && ev.target.files ? ev.target.files[0] : null;
      if (f) skpImportFile(f, fileInput);
    },
  });
  const importBtn = el("button", {
    type: "button",
    class: "ib skp-import",
    "aria-label": impLabel,
    title: impLabel,
    disabled: SKP.busy ? true : null,
    onclick: () => fileInput.click(),
  }, icon("upload"));
  const installedSec = el("div", { class: "sec skp-sec" },
    el("span", { text: TX("settings.skills.installed") }),
    el("div", { class: "skp-tools" }, importBtn, fileInput));
  clear(box).append(
    skpCoreRow(SKP.data.dotzCore),
    installedSec,
    packs.length ? stList(...packs.map(skpPackRow)) : emptyNode(TX("settings.skills.empty")));
}
