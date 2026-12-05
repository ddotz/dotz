/* ---------- 프로젝트 구성 · 스킬 (level 3 drill-in sheet for per-project setup, skills override, instructions & automation) ---------- */
const PMS_RT_NAME = { omo: "OmO", claude: "Claude Code", omp: "omp" };
const PMS_FILE_NAMED = {
  "CLAUDE.md": "Claude",
  "GEMINI.md": "Gemini",
  ".cursorrules": "Cursor",
  ".github/copilot-instructions.md": "Copilot",
};

const pmsSpecName = s => (typeof s === "string" ? s.trim() : String((s && s.pack) || "").trim());
const pmsRtLabel = id => PMS_RT_NAME[String(id || "").toLowerCase()] || String(id || "");
const pmsBytes = n => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
function pmsInstTitle(it) {
  if (it.file === "AGENTS.md") return TX("project.structure.file_agents");
  if (it.file === "CONVENTIONS.md") return TX("project.structure.file_conv");
  if (PMS_FILE_NAMED[it.file]) return TX("project.structure.file_named", { name: PMS_FILE_NAMED[it.file] });
  return it.label || it.file;
}

function pmsCompactSpec(pack, onSet) {
  const all = (pack.skills || []).map(s => s.name);
  if (!all.length) return onSet === true ? pack.name : null;
  const on = all.filter(n => onSet.has(n));
  if (!on.length) return null;
  if (on.length === all.length) return pack.name;
  return on.length <= all.length / 2
    ? { pack: pack.name, only: on }
    : { pack: pack.name, disabled: all.filter(n => !onSet.has(n)) };
}

function pmsReplaceSpec(specs, packName, nextSpec) {
  const out = [];
  let put = false;
  for (const s of specs) {
    if (pmsSpecName(s) !== packName) out.push(s);
    else if (nextSpec && !put) { out.push(nextSpec); put = true; }
  }
  if (nextSpec && !put) out.push(nextSpec);
  return out;
}

function pmsPackState(pack, specs) {
  const found = specs.find(s => pmsSpecName(s) === pack.name);
  const enabled = Boolean(found);
  const obj = typeof found === "object" && found ? found : null;
  const only = obj && Array.isArray(obj.only) ? new Set(obj.only) : null;
  const disabled = obj && Array.isArray(obj.disabled) ? new Set(obj.disabled) : null;
  const skills = (pack.skills || []).map(s => ({
    ...s,
    enabled: enabled && (!only || only.has(s.name)) && (!disabled || !disabled.has(s.name)),
  }));
  return { enabled, skills, activeCount: skills.filter(s => s.enabled).length };
}

function pmsPackSub(enabled, total, active) {
  if (!enabled) return TX("settings.skills.off");
  if (!total) return TX("settings.skills.on");
  if (active === total) return TX("settings.skills.all_on", { n: total });
  return TX("settings.skills.part_on", { total, on: active });
}

function pmsInitialOverride(data, packsData) {
  if (packsData && Array.isArray(packsData.active)) return packsData.active.map(s => (typeof s === "string" ? s : { ...s }));
  return ((data.skills && data.skills.effectivePacks) || []).map(ep => {
    if (ep.only) return { pack: ep.name, only: [...ep.only] };
    if (ep.disabled) return { pack: ep.name, disabled: [...ep.disabled] };
    return ep.name;
  });
}

function pmsExecBlock(data) {
  const coreOn = Boolean(data.dotzCore && data.dotzCore.installed);
  const rt = data.runtime || {}, md = data.model || {}, ef = data.effort || {};
  const rtVal = pmsRtLabel(rt.effective), mdVal = modelName(md.effective), efVal = ef.effective ? thinkKo(ef.effective) : "";
  const summary = [rtVal, mdVal, efVal].filter(Boolean).join(" · ");
  const diffs = [];
  if (rt.overridden) diffs.push(TX("project.structure.diff_item", { label: TX("system.pj.runtime"), val: rtVal, global: pmsRtLabel(rt.global) }));
  if (md.overridden) diffs.push(TX("project.structure.diff_item", { label: TX("common.model"), val: mdVal, global: modelName(md.global) }));
  if (ef.overridden) diffs.push(TX("project.structure.diff_item", { label: TX("common.reasoning"), val: efVal || TX("system.fmt.off"), global: ef.global ? thinkKo(ef.global) : TX("system.fmt.off") }));
  const anyOver = diffs.length > 0;
  return el("section", { class: "pms-block", "data-pms-block": "exec" },
    el("div", { class: "sec", text: TX("project.structure.exec_sec") }),
    el("div", { class: "list pms-list" },
      el("div", { class: "li", "data-pms-core": "1" },
        el("span", { class: "lead" }, icon("check")),
        el("span", { class: "tx" },
          el("div", { class: "hd", text: TX("settings.skills.core_title") }),
          el("div", { class: "sup", text: TX(coreOn ? "settings.skills.core_on" : "settings.skills.core_off") })),
        liEnd(el("span", { class: `tag ${coreOn ? "ok" : "off"}`, text: TX(coreOn ? "system.fmt.on" : "system.fmt.off") }))),
      el("div", { class: "li", "data-pms-exec": "1" },
        el("span", { class: "lead" }, icon("model")),
        el("span", { class: "tx" },
          el("div", { class: "hd", text: summary }),
          el("div", { class: "sup", text: anyOver ? diffs.join(" · ") : TX("system.pj.using_global") })),
        anyOver ? liEnd(el("span", { class: "tag pri", text: TX("system.pj.only_here") })) : null)));
}

async function pmsSaveSkills(st, nextSpecs, btn) {
  if (st.busy) return;
  st.busy = true;
  if (btn) btn.disabled = true;
  try {
    await api("/api/projects", "PUT", { key: st.data.recordKey || st.key, skill_packs: nextSpecs });
    st.data = await api(`/api/project-structure?key=${enc(st.key)}`);
    pmLoad();
  } catch (e) {
    toast(TX("project.save_failed", { error: (e && e.message) || "" }), true);
  } finally {
    st.busy = false;
    if (btn && btn.isConnected) btn.disabled = false;
    st.paint();
  }
}

function pmsSkillsBlock(st, h) {
  const data = st.data, sk = data.skills || {}, inherited = sk.inherited !== false;
  const effPacks = sk.effectivePacks || [], repoSkills = sk.repoSkills || [];
  const installed = (st.packs && st.packs.packs) || [];
  const curSpecs = Array.isArray(sk.override) ? sk.override : [];
  const globalBtn = el("button", {
    class: "btn text sm", type: "button", "data-pms-global-skills": "1",
    onclick: () => { h.close(false); go("skills"); },
    text: TX("project.structure.global_skills_btn"),
  });
  const toggle = el("div", { class: "pms-seg", role: "group", "aria-label": TX("project.structure.skills_sec") },
    el("button", {
      class: `mr-f${inherited ? " on" : ""}`, type: "button", "data-pms-mode": "global", "aria-pressed": String(inherited), disabled: st.busy || null,
      onclick: ev => { if (!inherited) pmsSaveSkills(st, null, ev.currentTarget); },
      text: TX("project.structure.skills_global"),
    }),
    el("button", {
      class: `mr-f${!inherited ? " on" : ""}`, type: "button", "data-pms-mode": "custom", "aria-pressed": String(!inherited), disabled: st.busy || null,
      onclick: ev => { if (inherited) pmsSaveSkills(st, pmsInitialOverride(data, st.packs), ev.currentTarget); },
      text: TX("project.structure.skills_custom"),
    }));

  const body = [];
  if (inherited) {
    if (effPacks.length) {
      body.push(el("div", { class: "list pms-list" }, ...effPacks.map(ep => {
        const sub = ep.missing
          ? TX("settings.skills.core_off")
          : [pmsPackSub(true, ep.totalSkills, (ep.activeSkills || []).length), (ep.activeSkills || []).length ? ep.activeSkills.join(", ") : ""].filter(Boolean).join(" · ");
        return el("div", { class: "li", "data-pms-eff-pack": ep.name },
          el("span", { class: "lead" }, icon("spark")),
          el("span", { class: "tx" },
            el("div", { class: "hd", text: ep.name }),
            el("div", { class: "sup", text: sub })));
      })));
    } else {
      body.push(emptyNode(TX("project.structure.skills_none"), null, { compact: true }));
    }
  } else if (installed.length) {
    for (const pack of installed) {
      const ps = pmsPackState(pack, curSpecs);
      const packSw = el("button", {
        type: "button", class: "hs-sw", role: "switch", "aria-checked": String(ps.enabled), disabled: st.busy || null,
        "aria-label": TX(ps.enabled ? "settings.skills.pack_off_aria" : "settings.skills.pack_on_aria", { name: pack.name }),
        "data-pms-pack-sw": pack.name,
        onclick: ev => {
          const nextSpec = ps.enabled ? null : pmsCompactSpec(pack, pack.skills.length ? new Set(pack.skills.map(s => s.name)) : true);
          pmsSaveSkills(st, pmsReplaceSpec(curSpecs, pack.name, nextSpec), ev.currentTarget);
        },
      });
      const rows = [
        el("div", { class: "li" },
          el("span", { class: "lead" }, icon("spark")),
          el("span", { class: "tx" },
            el("div", { class: "hd", text: pack.name }),
            el("div", { class: "sup", text: pmsPackSub(ps.enabled, ps.skills.length, ps.activeCount) })),
          liEnd(packSw)),
        ...ps.skills.map(s => el("div", { class: "li pms-skill", "data-pms-skill": s.name },
          el("span", { class: "tx" },
            el("div", { class: "hd", text: s.name }),
            s.description ? el("div", { class: "sup", text: s.description }) : null),
          liEnd(el("button", {
            type: "button", class: "hs-sw", role: "switch", "aria-checked": String(s.enabled), disabled: st.busy || null,
            "aria-label": TX(s.enabled ? "settings.skills.skill_off_aria" : "settings.skills.skill_on_aria", { name: s.name }),
            "data-pms-skill-sw": s.name,
            onclick: ev => {
              const onSet = new Set(ps.skills.filter(x => x.enabled).map(x => x.name));
              if (s.enabled) onSet.delete(s.name);
              else onSet.add(s.name);
              pmsSaveSkills(st, pmsReplaceSpec(curSpecs, pack.name, pmsCompactSpec(pack, onSet)), ev.currentTarget);
            },
          })))),
      ];
      body.push(el("div", { class: "list pms-list pms-pack", "data-pms-pack": pack.name }, ...rows));
    }
  } else {
    body.push(emptyNode(TX("settings.skills.empty"), null, { compact: true }));
  }

  if (repoSkills.length) {
    body.push(
      el("div", { class: "pmv-day", text: TX("project.structure.repo_skills") }),
      el("div", { class: "list pms-list", "data-pms-repo-skills": "1" }, ...repoSkills.map(rs => el("div", { class: "li" },
        el("span", { class: "lead" }, icon("file")),
        el("span", { class: "tx" },
          el("div", { class: "hd", text: rs.name }),
          el("div", { class: "sup", text: rs.description || rs.source }))))));
  }

  return el("section", { class: "pms-block", "data-pms-block": "skills" },
    el("div", { class: "sec sec-act" }, el("span", { text: TX("project.structure.skills_sec") }), inherited ? globalBtn : null),
    toggle,
    ...body);
}

function pmsPreviewOpen(key, item, chatTarget) {
  const title = pmsInstTitle(item);
  const ph = fsOpen({ label: title, cls: "mid" });
  const body = el("div", { class: "fs-body" }, emptyNode(TX("common.loading")));
  const refine = el("button", {
    class: "btn tonal sm", type: "button", "data-pms-refine": item.file,
    onclick: () => { ph.close(false); pmSheetsClose(); cuAsk(TX("project.structure.refine_draft", { file: item.file }), chatTarget); },
    text: TX("project.structure.refine_btn"),
  });
  ph.box.append(
    fsHead([el("div", { class: "fs-ey", text: item.file }), el("h2", { class: "fs-t", text: title })], { close: () => ph.close() }),
    body,
    el("div", { class: "fs-ft row pms-prev-ft" }, refine),
  );
  api(`/api/project-structure/file?key=${enc(key)}&file=${enc(item.file)}`).then(res => {
    if (!ph.box.isConnected) return;
    clear(body).append(
      res.truncated ? el("div", { class: "note", text: TX("project.structure.truncated") }) : null,
      el("pre", { class: "pms-pre", text: res.content || "" }),
    );
  }, () => {
    if (ph.box.isConnected) clear(body).append(emptyNode(TX("system.fe.load_failed")));
  });
}

function pmsInstBlock(st) {
  const data = st.data, insts = data.instructions || [], denies = data.denyRules || [];
  const parts = [];
  if (!insts.length && !denies.length) {
    parts.push(emptyNode(TX("project.structure.inst_empty"), null, {
      compact: true,
      more: [el("button", {
        class: "btn tonal sm", type: "button", "data-pms-create-inst": "1",
        onclick: () => { pmSheetsClose(); cuAsk(TX("project.structure.create_draft"), data.chatTarget); },
        text: TX("project.structure.create_inst_btn"),
      })],
    }));
  } else {
    if (insts.length) {
      parts.push(el("div", { class: "list pms-list" }, ...insts.map(it => el("button", {
        class: "li tap", type: "button", "data-pms-inst": it.file,
        onclick: () => pmsPreviewOpen(st.key, it, data.chatTarget),
      },
      el("span", { class: "lead" }, icon("file")),
      el("span", { class: "tx" },
        el("div", { class: "hd", text: pmsInstTitle(it) }),
        el("div", { class: "sup", text: [it.file, it.heading, pmsBytes(it.bytes)].filter(Boolean).join(" · ") })),
      liEnd(icon("chev", "chev"))))));
    }
    if (denies.length) {
      parts.push(
        el("div", { class: "pmv-day", text: TX("project.structure.deny_sec", { n: denies.length }) }),
        el("div", { class: "list pms-list", "data-pms-deny": "1" }, ...denies.map(d => el("div", { class: "li" },
          el("span", { class: "tx" },
            el("div", { class: "hd", text: d.reason || d.pattern }),
            el("div", { class: "sup", text: [d.pattern, d.file].filter(Boolean).join(" · ") }))))));
    }
  }
  return el("section", { class: "pms-block", "data-pms-block": "instructions" },
    el("div", { class: "sec", text: TX("project.structure.inst_sec") }),
    ...parts);
}

function pmsAutoBlock(data) {
  const auto = data.automation || {}, rows = [];
  if (auto.purpose) {
    rows.push(el("div", { class: "li", "data-pms-purpose": "1" },
      el("span", { class: "tx" },
        el("div", { class: "hd", text: TX("project.desc") }),
        el("div", { class: "sup pmv-wrap", text: auto.purpose }))));
  }
  for (const w of auto.watches || []) {
    const sub = [w.every_minutes ? pmEvery(w.every_minutes) : "", w.paused ? TX("project.paused") : ""].filter(Boolean).join(" · ");
    rows.push(el("div", { class: "li", "data-pms-watch": w.id },
      el("span", { class: "tx" },
        el("div", { class: "hd", text: w.name || w.id }),
        sub ? el("div", { class: "sup", text: sub }) : null),
      liEnd(el("span", { class: "tag", text: TX("project.sec.watch") }))));
  }
  for (const s of auto.schedules || []) {
    const sub = [s.every_minutes ? pmEvery(s.every_minutes) : (s.at ? kstStamp(s.at) : ""), s.paused ? TX("project.paused") : ""].filter(Boolean).join(" · ");
    rows.push(el("div", { class: "li", "data-pms-sched": s.id },
      el("span", { class: "tx" },
        el("div", { class: "hd", text: pmRoutineName(s) }),
        sub ? el("div", { class: "sup", text: sub }) : null),
      liEnd(el("span", { class: "tag", text: TX("common.schedule") }))));
  }
  return el("section", { class: "pms-block", "data-pms-block": "automation" },
    el("div", { class: "sec", text: TX("project.structure.auto_sec") }),
    rows.length ? el("div", { class: "list pms-list" }, ...rows) : emptyNode(TX("project.structure.auto_empty"), null, { compact: true }));
}

function pmStructOpen() {
  const key = pmKey();
  const p = pmProject();
  if (!key) return;
  const st = { key, data: null, packs: null, fail: false, busy: false, paint: () => {} };
  let untrack = () => {};
  const h = fsOpen({ cls: "pdv", labelledby: "pdv-t", onClose: () => untrack() });
  const load = async () => {
    st.fail = false;
    st.paint();
    const [sr, pr] = await Promise.allSettled([
      api(`/api/project-structure?key=${enc(key)}`),
      api("/api/skill-packs"),
    ]);
    if (!h.box.isConnected) return;
    if (sr.status === "fulfilled") {
      st.data = sr.value;
      st.packs = pr.status === "fulfilled" ? pr.value : null;
      st.fail = false;
    } else {
      st.fail = true;
    }
    st.paint();
  };
  st.paint = () => {
    if (!h.box.isConnected) return;
    const sub = (st.data && st.data.title) || (p ? prjTitle(p) : "");
    const content = st.data
      ? el("div", { class: "pdv-stack pms-stack", "data-pms-root": "1" },
        pmsExecBlock(st.data),
        pmsSkillsBlock(st, h),
        pmsInstBlock(st),
        pmsAutoBlock(st.data))
      : st.fail
        ? emptyNode(TX("system.load_failed"), load)
        : emptyNode(TX("common.loading"));
    clear(h.box).append(
      el("div", { class: "pdv-hd" },
        el("button", { class: "ib pdv-back", type: "button", "data-k": "back", "aria-label": TX("common.back"), title: TX("project.back_to"), onclick: () => h.close() }, icon("back")),
        el("div", { class: "pdv-tt" }, el("h2", { class: "pdv-t", id: "pdv-t", text: TX("project.structure.btn") }), el("div", { class: "pdv-ey", text: sub }))),
      el("div", { class: "fs-body pdv-body" }, content));
  };
  untrack = pmTrackSheet({ h, paint: () => st.paint() });
  load();
}
