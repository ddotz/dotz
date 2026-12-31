const MONL = { fold: new Set(), tab: "channels", expanded: new Set(), showAll: new Set() };
const MON_ACC_LIMIT = 8;
const APP_PINS = "dotz-app-pins";
const appPins = () => { const l = lsJson(APP_PINS, []); return Array.isArray(l) ? l.filter(k => typeof k === "string") : []; };
const appPinned = k => appPins().includes(k);
function appPinSet(k, on) {
  const rest = appPins().filter(x => x !== k);
  lsSet(APP_PINS, JSON.stringify(on ? [...rest, k] : rest));
  monDirty(true);
}
const appBusy = it => (it.drafts | 0) + (it.unreplied | 0) + (typeof hideUnreadOn === "function" && hideUnreadOn() ? 0 : (it.unread | 0)) > 0;
function appsOrder(apps) {
  const pins = appPins(), at = k => { const i = pins.indexOf(k); return i < 0 ? pins.length : i; };
  return apps.slice().sort((a, b) => at(a.key) - at(b.key) || appBusy(b) - appBusy(a) || String(a.name).localeCompare(String(b.name), TX_LOCALE));
}

const monFine = (m, now) => { const k = monStatus(m, now).key; return k === "ok" || k === "off" || k === "wait"; };
const monCalm = (i, now) => !!i.mon && !i.hostOff && monFine(i.mon, now);
function monFineSum(calm, now) {
  const off = calm.filter(i => i.mon.paused).length, latest = Math.max(0, ...calm.map(i => Date.parse(i.mon.last_run) || 0));
  return [off ? TX("mon.ov.sum_off", { n: calm.length - off, off }) : TX("mon.ov.all_ok"), latest ? TX("mon.ov.last", { t: monRel(now - latest, true) }) : ""].filter(Boolean).join(" · ");
}
function monFoldSet(g, on) { if (on) MONL.fold.add(g); else MONL.fold.delete(g); monDirty(true); }

const monTab = () => NM.other ? "monitors" : MONL.tab;   // a relayed computer's apps and messengers stay on it: it has the monitors only
function monTabSet(tab) {
  const next = tab === "monitors" ? "monitors" : "channels";
  if (MONL.tab === next) return;
  MONL.tab = next;
  monDirty(true);
}
const monIsMonitorKey = k => k === "notice" || k.startsWith("m:") || /^p:[^|]+\|(?:m|off):/.test(k);
const monIsChannelKey = k => k === "replies" || k.startsWith("i:") || k.startsWith("x:") || /^p:[^|]+\|i:/.test(k);
function monNavSync(key) {
  const k = String(key || "");
  if (!k) return;
  if (monIsMonitorKey(k)) { MONL.tab = "monitors"; return; }
  if (monIsChannelKey(k)) {
    MONL.tab = "channels";
    if (k.startsWith("i:") || /^p:[^|]+\|i:/.test(k)) MONL.expanded.add(k);
  }
}
const monWideAcc = () => typeof narrowChat === "function" && !narrowChat() && typeof current === "string" && current === "monitoring";
const monAccShownAll = key => MONL.showAll.has(key);
function monAccShowAll(key) { MONL.showAll.add(key); monDirty(true); }
function monAppAccKind(it) {
  if (!it || !it.app) return "";
  if (it.accounts) return "mail";
  if (typeof kkItem === "function" && kkItem(it)) return "kakao";
  if (typeof cmAppOf === "function" && cmAppOf(it.key)) return "comments";
  return "";
}
function monAccEnsure(it) {
  const kind = monAppAccKind(it);
  if (kind === "kakao") {
    if (typeof kkEnsureLoaded === "function") kkEnsureLoaded(it.pc);
    else if (typeof loadChunk === "function") loadChunk("kakao").then(() => { if (typeof kkEnsureLoaded === "function") kkEnsureLoaded(it.pc); monDirty(true); }, () => {});
  } else if (kind === "comments" && typeof cmEnsureApp === "function") {
    cmEnsureApp(cmAppOf(it.key), it.pc);
  }
}
function monAccToggle(key, it) {
  if (MONL.expanded.has(key)) MONL.expanded.delete(key);
  else { MONL.expanded.add(key); monAccEnsure(it); }
  monDirty(true);
}
function monMonitorIssues(items) {
  let err = 0, warn = 0;
  const now = Date.now();
  for (const i of items || []) {
    if (i.off) { err++; continue; }
    if (!i.mon) continue;
    if (i.mon.connection === "disconnected" || i.mon.last_result === "fail") err++;
    else if (monStatus(i.mon, now).tone === "warn") warn++;
  }
  return { err, warn };
}

function monRows(items, sel) {
  if (typeof cnSchedule === "function" && typeof current === "string" && current === "monitoring") cnSchedule(items);
  const now = Date.now(), on = it => !!sel && it.key === sel.key && !MON.list, wide = monWideAcc();
  const row = it => {
    const selected = on(it), accKind = wide ? monAppAccKind(it) : "";
    const base = { k: it.key, name: it.name, av: monIcon(it.ic), hint: it.hint, unread: it.unread, draftBadge: !!it.draftBadge, unreplied: it.unreplied | 0, badge: it.badge || null, chips: it.chips, sel: selected, msig: it.msig, open: () => go("monitoring", monRowGo(it)) };
    if (!accKind) return base;
    const expanded = MONL.expanded.has(it.key);
    base.acc = { it, kind: accKind, expanded, onChev: () => monAccToggle(it.key, it) };
    base.open = () => {
      if (selected) { monAccToggle(it.key, it); return; }
      MONL.expanded.add(it.key);
      monAccEnsure(it);
      go("monitoring", monRowGo(it));
    };
    return base;
  };
  if (monTab() === "monitors") {
    const feed = items.find(i => i.key === "notice"), mons = items.filter(i => i.mon || i.off);
    const pcOf = i => (i.pc ? i.pc.url : "");
    const group = g => {
      const list = mons.filter(i => i.group === g), picked = i => !!sel && i.key === sel.key, calm = list.filter(i => monCalm(i, now) && !picked(i));
      return [...list.filter(i => !calm.includes(i)).map(row), ...[...new Set(calm.map(pcOf))].flatMap(pc => {
        const mine = calm.filter(i => pcOf(i) === pc), k = pc ? `fold:${g}|${pc}` : `fold:${g}`, open = MONL.fold.has(k);
        const where = pc ? mine[0].pc.name : "";
        return [{ k, fold: true, expanded: open, name: monFineSum(mine, now), hint: [where, TX("mon.ov.count", { n: mine.length })].filter(Boolean).join(" · "), av: monIcon("check"), sel: false, open: () => monFoldSet(k, !open) }, ...(open ? mine.map(row) : [])];
      })];
    };
    const projects = [...new Set(mons.map(i => i.group))].filter(g => g !== MON_GROUP.plain);
    return [
      { header: TX("common.monitoring"), k: "notice", sel: !!feed && on(feed), open: () => go("monitoring", "notice") },
      ...group(MON_GROUP.plain),
      ...(feed && feed.notices.length ? [{ ...row(feed), name: TX("mon.other_log") }] : []),
      ...(NM.loaded ? [] : [{ k: "state", state: NM.failed ? "failed" : "loading", hint: NM.failed ? TX("mon.load_failed") : TX("common.loading") }]),
      ...projects.flatMap(g => [{ header: g }, ...group(g)]),
    ];
  }
  const rq = items.find(i => i.rq);
  const apps = [...items.filter(i => i.group === MON_GROUP.app).map(row), { k: "add-app", name: TX("mon.manage_apps"), av: monIcon("add"), hint: asAddHint(), sel: false, open: () => asAddSheet() }];
  apps[0].split = true;
  return [...(rq ? [row(rq)] : []), ...apps];
}

function monAccSig(acc) {
  if (!acc || !acc.expanded) return 0;
  if (acc.kind === "mail" && typeof mxAccSig === "function") return mxAccSig(acc.it);
  if (acc.kind === "kakao") return typeof kkAccSig === "function" ? kkAccSig(acc.it) : "loading";
  if (acc.kind === "comments" && typeof cmAccSig === "function") return cmAccSig(acc.it);
  return acc.kind;
}
function monSideSig(rows, hu, items) {
  const cnSig = typeof cnSideSig === "function" ? cnSideSig(items) : 0;
  return JSON.stringify([hu, monTab(), monWideAcc(), cnSig, rows.map(r => [r.k, r.name, r.hint, r.state, r.unread, !!r.draftBadge, r.unreplied, r.badge, r.header, r.sel, r.chips, r.msig, r.fold ? !!r.expanded : 0, r.acc ? [r.acc.expanded, MONL.showAll.has(r.k), monAccSig(r.acc)] : 0])]);
}
function monAccBodyNode(acc) {
  if (!acc || !acc.expanded) return null;
  let kids = [];
  if (acc.kind === "mail" && typeof mxAccNodes === "function") kids = mxAccNodes(acc.it);
  else if (acc.kind === "kakao") {
    if (typeof kkAccNodes === "function") kids = kkAccNodes(acc.it);
    else {
      if (typeof loadChunk === "function") loadChunk("kakao").then(() => { if (typeof kkEnsureLoaded === "function") kkEnsureLoaded(acc.it.pc); monDirty(true); }, () => {});
      kids = [el("div", { class: "mon-acc-note", role: "status", text: TX("common.loading") })];
    }
  } else if (acc.kind === "comments" && typeof cmAccNodes === "function") kids = cmAccNodes(acc.it);
  if (!kids || !kids.length) return null;
  return el("div", { class: "mon-acc-body", "data-acc": acc.it.key, "data-acc-kind": acc.kind }, ...kids);
}
function monSideNodes(rows) {
  const out = [];
  let list = null;
  for (const r of rows) {
    if (r.header) { out.push(r.open ? monSecBtn(r) : el("div", { class: "mon-sec", role: "presentation", text: r.header })); list = null; continue; }
    if (r.state) { out.push(emptyNode(r.hint, r.state === "failed" ? () => loadMonitors() : null)); list = null; continue; }
    if (!list || r.split) { list = el("div", { class: monTab() === "monitors" ? "mon-grp mon-monitors" : "mon-grp" }); out.push(list); }
    const rowNode = convRow(r);
    if (r.acc) {
      rowNode.classList.add("mon-acc-hd");
      rowNode.setAttribute("aria-expanded", String(!!r.acc.expanded));
      rowNode.append(el("span", {
        class: "mon-acc-tog",
        role: "button",
        tabindex: "-1",
        "data-acc-tog": r.k,
        "aria-label": TX(r.acc.expanded ? "mon.acc.collapse" : "mon.acc.expand", { name: r.name }),
        onclick: ev => { ev.stopPropagation(); r.acc.onChev(); },
      }, icon("chev", "chev")));
    } else if (!r.fold && monTab() === "channels") {
      rowNode.classList.add("mon-row-go");
      rowNode.append(el("span", { class: "mon-row-chev", "aria-hidden": "true" }, icon("chev", "chev")));
    }
    list.append(rowNode);
    if (r.acc && r.acc.expanded) {
      const body = monAccBodyNode(r.acc);
      if (body) list.append(body);
    }
  }
  return out;
}
const monSecBtn = r => el("button", { class: `mon-sec mon-sec-go${r.sel ? " on" : ""}`, type: "button", "data-k": r.k, "aria-current": r.sel ? "true" : null, onclick: r.open }, el("span", { class: "mon-sec-t", text: r.header }));
if (typeof matchMedia === "function") {
  matchMedia("(max-width: 1099px)").addEventListener("change", () => {
    if (typeof current === "string" && current === "monitoring") monDirty(true);
  });
}
