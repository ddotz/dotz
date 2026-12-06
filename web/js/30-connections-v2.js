/* ---------- Connections v2 (Stitch v2 #monitoring: gateways, channels, attention & relay detail) ---------- */
// Hooks into #v-monitoring after renderMonitoring() via cnSchedule() called from 30-monitoring-list.js.
// Reads PR, MSS, NM, INTG, PQ, P, MN, NT, RQ/RA without writing foreign state or modifying 30-monitoring.js.
const CN = { filter: "all", gw: "", items: [], scheduled: false, fetchedMs: false, fetchedFleet: false, fetchedPeers: false };

const cnIsMobile = () => matchMedia("(max-width: 1099px)").matches;
const cnSelfName = () => {
  const s = typeof prSelf === "function" ? prSelf() : null;
  if (s && s.name) return s.name;
  if (typeof MN !== "undefined" && MN.info && MN.info.name) return MN.info.name;
  return (typeof botName === "string" && botName) || "dotz";
};

function cnGateways() {
  const list = typeof PR !== "undefined" && Array.isArray(PR.list) ? PR.list : [];
  if (list.length) return list;
  return [{
    name: cnSelfName(),
    url: location.origin,
    self: true,
    online: typeof selfDown !== "undefined" ? !selfDown : true,
    localOnly: true,
  }];
}

function cnMessengers() {
  if (typeof MSS === "undefined" || !Array.isArray(MSS.items)) return [];
  return MSS.items.filter(m => m && (m.configured || m.state === "error"));
}

function cnPendingCount(p) {
  let n = 0;
  if (p.self) {
    if (typeof rqRows === "function") n += rqRows().filter(r => !r.pc && rqOwed(r)).length;
    if (typeof NT !== "undefined" && Array.isArray(NT.items) && typeof ntNeeds === "function") {
      n += NT.items.filter(x => !x.read && ntNeeds(x)).length;
    }
    return n;
  }
  n += Number(p.need || 0);
  if (typeof rqRows === "function") n += rqRows().filter(r => r.pc && r.pc.url === p.url && rqOwed(r)).length;
  return n;
}

function cnGwStatus(p) {
  const down = typeof selfDown !== "undefined" && selfDown;
  const on = p.self ? !down : !!p.online && !down;
  const relay = typeof isRelayRow === "function" && isRelayRow(p);
  if (!on) return { on: false, relay, tag: TX("settings.prov.not_connected"), tone: "off" };
  if (relay) return { on: true, relay: true, tag: TX("mon.cn.st_relay"), detailTag: TX("mon.cn.st_relay_on"), tone: "ok" };
  return { on: true, relay: false, tag: TX("connect.state.on"), detailTag: TX("connect.state.on"), tone: "ok" };
}

function cnGwSub(p) {
  const st = cnGwStatus(p);
  if (p.self) return TX("mon.cn.gw_default");
  const pend = cnPendingCount(p);
  const pendTx = pend > 0 ? TX("mon.cn.pending_n", { n: pend }) : "";
  if (st.relay) return [TX("mon.cn.gw_relay"), p.note || "", pendTx].filter(Boolean).join(" · ");
  const fl = typeof prFleetNow === "function" ? prFleetNow(p) : null;
  const flLine = fl && typeof prFleetLine === "function" ? prFleetLine(fl) : "";
  return [TX("mon.cn.gw_peer"), flLine || (typeof prText === "function" ? prText(p) : ""), pendTx].filter(Boolean).join(" · ");
}

function cnItemHasAttn(it) {
  if (!it) return false;
  if (it.conn) return true;
  if (it.mon && (it.mon.connection === "disconnected" || it.mon.last_result === "fail")) return true;
  return false;
}

function cnAttentionItems(gws, ms, items) {
  const out = [];
  const host = cnSelfName();
  for (const m of ms) {
    if (m.state !== "error") continue;
    const title = m.label || (typeof MS_LABELS !== "undefined" && MS_LABELS[m.id]) || m.id;
    out.push({
      id: `ms:${m.id}`,
      title,
      host,
      sub: m.error || TX("mon.cn.ms_err"),
      tag: TX("mon.cn.attn_reauth"),
      detail: () => go(m.id),
      fix: () => go(m.id),
    });
  }
  for (const it of items) {
    if (!cnItemHasAttn(it)) continue;
    out.push({
      id: `mon:${it.key}`,
      title: it.name,
      host: it.pc ? it.pc.name : host,
      sub: it.hint || TX("mon.banner.down"),
      tag: it.conn ? TX("mon.cn.attn_reauth") : TX("mon.tag.warn"),
      detail: () => go("monitoring", typeof monRowGo === "function" ? monRowGo(it) : it.key),
      fix: () => go("monitoring", it.key),
    });
  }
  if (typeof P !== "undefined" && P && Array.isArray(P.providers) && typeof needsAttention === "function") {
    for (const pr of P.providers) {
      if (!needsAttention(pr)) continue;
      out.push({
        id: `prov:${pr.id}`,
        title: pr.name || pr.id,
        host,
        sub: TX("settings.prov.not_connected"),
        tag: TX("mon.cn.attn_reauth"),
        detail: () => go("accounts", pr.id),
        fix: () => go("accounts", pr.id),
      });
    }
  }
  for (const p of gws) {
    if (p.self || cnGwStatus(p).on) continue;
    out.push({
      id: `gw:${p.url}`,
      title: p.name,
      host: p.via || "",
      sub: TX("settings.prov.not_connected"),
      tag: TX("mon.tag.warn"),
      detail: () => cnOpenGw(p),
      fix: ev => cnTestGw(p, ev && ev.currentTarget),
    });
  }
  return out;
}

function cnOpenGw(p) {
  if (!p) return;
  CN.gw = p.url;
  if (typeof MON !== "undefined" && !MON.list) {
    go("monitoring");
    return;
  }
  const pane = $("#cn-gw-pane");
  if (pane && typeof motionSwap === "function") motionSwap(pane, cnPaint);
  else cnPaint();
}

async function cnTestGw(p, btn) {
  const run = async () => {
    if (typeof prLoad === "function") await prLoad();
    if (typeof prFleetLoad === "function") await prFleetLoad();
    const fresh = cnGateways().find(x => x.url === p.url) || p;
    const ok = cnGwStatus(fresh).on;
    toast(TX(ok ? "mon.cn.test_ok" : "mon.cn.test_fail", { name: fresh.name }), !ok);
    cnPaint();
  };
  return btn && typeof busy === "function" ? busy(btn, run) : run();
}

async function cnDisconnectGw(p, btn) {
  if (!await ask(TX("misc.pr.remove_title", { name: p.name }), TX("misc.pr.remove_body"), TX("mon.cn.disconnect"), true)) return;
  const run = async () => {
    try {
      await api(`/api/peers?url=${enc(p.url)}`, "DELETE");
      toast(TX("misc.pr.removed", { name: p.name }));
      if (CN.gw === p.url) CN.gw = "";
      if (typeof prLoad === "function") await prLoad();
      cnPaint();
    } catch {
      toast(TX("misc.pr.remove_failed", { name: p.name }), true);
    }
  };
  return btn && typeof busy === "function" ? busy(btn, run) : run();
}

function cnSetFilter(k) {
  if (CN.filter === k) return;
  CN.filter = k;
  if (k === "gw" && !cnIsMobile() && !CN.gw) {
    const gws = cnGateways();
    const pick = gws.find(p => !p.self) || gws[0];
    if (pick && typeof MON !== "undefined" && MON.list) CN.gw = pick.url;
  } else if (k !== "gw" && CN.gw) {
    CN.gw = "";
  }
  const side = $("#mon-side");
  if (side && typeof motionSwap === "function") motionSwap(side, cnPaint);
  else cnPaint();
}

function cnBack() {
  if (current !== "monitoring" || !CN.gw) return false;
  CN.gw = "";
  cnPaint();
  return true;
}

function cnFilterBar(mob, gwN, chN, attnN) {
  const tabs = mob
    ? [
        ["all", TX("mon.filter.all"), false],
        ["gw", TX("mon.cn.tab_dev", { n: gwN }), false],
        ["ch", TX("mon.cn.tab_ch", { n: chN }), false],
        ["attn", TX("mon.cn.tab_attn", { n: attnN }), attnN > 0],
      ]
    : [
        ["all", TX("mon.filter.all"), false],
        ["gw", TX("mon.cn.tab_gw", { n: gwN }), false],
        ["ch", TX("mon.cn.tab_ch", { n: chN }), false],
      ];
  return el("div", { class: "cn-tabs seg seg-full", role: "tablist", "aria-label": TX("mon.cn.filter_aria") },
    ...tabs.map(([k, label, warn]) => {
      const on = CN.filter === k;
      return el("button", {
        type: "button",
        role: "tab",
        class: `${on ? "on" : ""}${warn ? " cn-tab-warn" : ""}`.trim() || null,
        "aria-selected": String(on),
        "data-cn-tab": k,
        onclick: () => cnSetFilter(k),
        text: label,
      });
    }));
}

function cnAttentionCard(item) {
  const tagText = [item.tag, item.host].filter(Boolean).join(" · ");
  return el("section", { class: "cn-attn card", "data-cn-attn": item.id },
    el("div", { class: "cn-attn-hd" },
      el("span", { class: "cn-tag warn" }, el("span", { class: "cn-dot warn", "aria-hidden": "true" }), tagText)),
    el("div", { class: "cn-attn-bd" },
      el("h2", { class: "cn-attn-t", text: item.title }),
      el("p", { class: "cn-attn-sub", text: item.sub })),
    el("div", { class: "cn-attn-ft" },
      el("button", { type: "button", class: "btn tonal", text: TX("mon.cn.attn_detail"), onclick: item.detail }),
      el("button", { type: "button", class: "btn", text: TX("mon.reconnect"), onclick: item.fix })));
}

function cnGwRow(p, mob) {
  const st = cnGwStatus(p);
  const sel = !!CN.gw && CN.gw === p.url && (typeof MON === "undefined" || MON.list);
  return el("button", {
    type: "button",
    class: `cn-row tap-btn${sel ? " on" : ""}`,
    "data-cn-gw": p.url,
    "aria-current": sel ? "true" : null,
    onclick: () => cnOpenGw(p),
  },
    el("span", { class: "cn-row-tx" },
      el("span", { class: "cn-row-t", text: p.name }),
      el("span", { class: `cn-row-sub${p.self && st.on && mob ? " cn-ok" : ""}`, text: cnGwSub(p) })),
    el("span", { class: "cn-row-end" },
      mob ? null : el("span", { class: `cn-tag ${st.tone}` }, el("span", { class: `cn-dot ${st.tone}`, "aria-hidden": "true" }), st.tag),
      mob ? icon("chev", "cn-chev") : null));
}

function cnMsRow(m, mob) {
  const title = m.label || (typeof MS_LABELS !== "undefined" && MS_LABELS[m.id]) || m.id;
  const err = m.state === "error";
  const sub = m.error || TX("mon.cn.ms_sub");
  return el("button", {
    type: "button",
    class: "cn-row tap-btn",
    "data-cn-ms": m.id,
    onclick: () => go(m.id),
  },
    el("span", { class: "cn-row-tx" },
      el("span", { class: "cn-row-t", text: title }),
      el("span", { class: "cn-row-sub", text: sub })),
    el("span", { class: "cn-row-end" },
      el("span", { class: `cn-tag ${err ? "warn" : "muted"}`, text: err ? TX("mon.cn.st_reauth") : TX("connect.state.on") }),
      mob ? icon("chev", "cn-chev") : null));
}

function cnGwChannels(p) {
  const out = [];
  if (p.self) {
    for (const m of cnMessengers()) {
      const title = m.label || (typeof MS_LABELS !== "undefined" && MS_LABELS[m.id]) || m.id;
      const err = m.state === "error";
      out.push({ title, sub: m.error || TX("mon.cn.ms_sub"), err, action: () => go(m.id) });
    }
    if (typeof INTG !== "undefined" && Array.isArray(INTG.items)) {
      for (const it of INTG.items) {
        const err = it.state === "disconnected";
        out.push({ title: it.label || it.key, sub: it.hint || TX("connect.state.on"), err, action: () => go("monitoring", `i:${it.key}`) });
      }
    }
    return out;
  }
  if (typeof isRelayRow === "function" && isRelayRow(p) && p.via) {
    const label = (typeof MS_LABELS !== "undefined" && MS_LABELS[p.via]) || p.via;
    const ms = typeof msItem === "function" ? msItem(p.via) : null;
    const err = !!(ms && ms.state === "error");
    out.push({ title: label, sub: (ms && ms.error) || p.note || TX("mon.cn.gw_relay"), err, action: () => go(p.via) });
  }
  const snap = typeof PQ !== "undefined" && Array.isArray(PQ.list) ? PQ.list.find(x => x && x.url === p.url) : null;
  if (snap && snap.items) {
    const openPeer = k => { CN.gw = ""; go("monitoring", `p:${p.url}|${k}`); };
    for (const it of snap.items.integrations || []) {
      const err = it.state === "disconnected";
      out.push({ title: it.label || it.key, sub: it.hint || TX("connect.state.on"), err, action: () => openPeer(`i:${it.key}`) });
    }
    for (const m of snap.items.monitors || []) {
      const err = m.connection === "disconnected" || m.last_result === "fail";
      out.push({ title: typeof monTitle === "function" ? monTitle(m) : m.name, sub: m.last_summary || (err ? TX("mon.banner.fail") : TX("mon.tag.ok")), err, action: () => openPeer(`m:${m.name}`) });
    }
  }
  return out;
}

function cnDetailCard(p, mob) {
  const st = cnGwStatus(p);
  const addr = st.relay ? `relay://${p.key || p.name}${p.note ? ` · ${p.note}` : ""}` : [p.url, p.note || ""].filter(Boolean).join(" · ");
  const via = p.self ? TX("mon.cn.local_run") : p.via ? ((typeof MS_LABELS !== "undefined" && MS_LABELS[p.via]) || p.via) : (cnSelfName() || TX("mon.cn.direct"));
  const pend = cnPendingCount(p);
  const fl = typeof prFleetNow === "function" ? prFleetNow(p) : null;
  const stateWord = fl && typeof prFleetWord === "function" ? prFleetWord(fl.state) : (st.on ? TX("connect.state.on") : TX("settings.prov.not_connected"));
  const channels = cnGwChannels(p);
  const canRemove = !p.self && !st.on && !st.relay && !p.public && !p.localOnly;

  // Allow at most ONE accent-filled button in the detail card (the first channel needing re-auth) to respect the one-accent rule.
  let usedAccent = false;
  const chanNodes = channels.length
    ? el("div", { class: "cn-ch-list" }, ...channels.map(ch => {
        let trail;
        if (ch.err) {
          const pri = !usedAccent;
          usedAccent = true;
          trail = el("button", { type: "button", class: pri ? "btn sm" : "btn tonal sm", text: TX("mon.cn.st_reauth"), onclick: ch.action });
        } else {
          trail = el("div", { class: "cn-ch-end" },
            el("span", { class: "cn-tag ok", text: TX("mon.cn.st_active") }),
            el("button", { type: "button", class: "btn tonal sm", text: TX("mon.cn.open_set"), onclick: ch.action }));
        }
        return el("div", { class: "cn-ch-row" },
          el("div", { class: "cn-ch-tx" },
            el("div", { class: "cn-ch-t", text: ch.title }),
            el("div", { class: `cn-ch-sub${ch.err ? " warn" : ""}`, text: ch.sub })),
          trail);
      }))
    : emptyNode(TX("mon.cn.no_channels"), null, { compact: true });

  const footer = el("div", { class: "cn-det-ft" },
    canRemove ? el("button", { type: "button", class: "btn danger sm", text: TX("mon.cn.disconnect"), onclick: ev => cnDisconnectGw(p, ev.currentTarget) }) : el("span", { class: "cn-det-note", text: p.self ? TX("mon.cn.current_gw") : "" }),
    !p.self
      ? el("button", { type: "button", class: "btn tonal sm", text: TX("mon.cn.switch_gw"), onclick: () => prPick(p) })
      : el("button", { type: "button", class: "btn tonal sm", text: TX("connect.dev.title"), onclick: () => go("devices") }));

  return [
    mob ? el("button", { type: "button", class: "btn text sm cn-back", onclick: () => { CN.gw = ""; cnPaint(); } }, icon("back"), TX("mon.cn.back_list")) : null,
    el("section", { class: "cn-detail card card-swap", "data-cn-detail": p.url },
      el("div", { class: "cn-det-hd" },
        el("div", { class: "cn-det-id" },
          el("span", { class: `cn-tag ${st.tone}` }, el("span", { class: `cn-dot ${st.tone}`, "aria-hidden": "true" }), st.detailTag || st.tag),
          el("h2", { class: "cn-gw-name", text: p.name }),
          el("span", { class: "cn-gw-addr", text: addr })),
        el("button", { type: "button", class: "btn tonal sm", text: TX("mon.cn.test_btn"), onclick: ev => cnTestGw(p, ev.currentTarget) })),
      el("div", { class: "cn-det-blk" },
        el("span", { class: "cn-det-sec", text: TX("mon.cn.sync_sec") }),
        el("div", { class: "cn-stats" },
          el("div", { class: "cn-stat" }, el("span", { class: "cn-stat-k", text: TX("mon.cn.via_gw") }), el("span", { class: "cn-stat-v", text: via })),
          el("div", { class: "cn-stat" }, el("span", { class: "cn-stat-k", text: TX("mon.cn.pending_ap") }), el("span", { class: "cn-stat-v", text: pend > 0 ? TX("mon.cn.pending_n", { n: pend }) : TX("mon.cn.pending_none") })),
          el("div", { class: "cn-stat" }, el("span", { class: "cn-stat-k", text: TX("mon.cn.status") }), el("span", { class: "cn-stat-v", text: stateWord })))),
      el("div", { class: "cn-det-blk" },
        el("span", { class: "cn-det-sec", text: TX("mon.cn.channels_sec") }),
        chanNodes),
      footer),
  ].filter(Boolean);
}

function cnPaint() {
  CN.scheduled = false;
  if (typeof current !== "string" || current !== "monitoring") return;
  const view = $("#v-monitoring"), side = $("#mon-side");
  if (!view || !side || view.hidden) return;
  if (typeof PR !== "undefined" && !PR.fresh && !CN.fetchedPeers && typeof prLoad === "function") {
    CN.fetchedPeers = true;
    prLoad().then(() => { if (current === "monitoring") cnSchedule(CN.items); }, () => { /* prLoad retries internally */ });
  }
  if (typeof MSS !== "undefined" && !MSS.asked && !CN.fetchedMs && typeof loadMessengerIndex === "function") {
    CN.fetchedMs = true;
    loadMessengerIndex().then(() => { if (current === "monitoring") cnSchedule(CN.items); }, () => { /* loadMessengerIndex records MSS.fail */ });
  }
  if (typeof PR !== "undefined" && !PR.fleet && !CN.fetchedFleet && typeof prFleetLoad === "function") {
    CN.fetchedFleet = true;
    prFleetLoad().then(() => { if (current === "monitoring") cnSchedule(CN.items); }, () => { /* optional fleet status */ });
  }
  if (typeof MON !== "undefined" && !MON.list && CN.gw) CN.gw = "";

  const mob = cnIsMobile();
  const narrow = typeof narrowChat === "function" ? narrowChat() : mob;
  if (!mob && CN.filter === "attn") CN.filter = "all";

  const gws = cnGateways();
  const ms = cnMessengers();
  const items = CN.items.length ? CN.items : (typeof monItems === "function" ? monItems() : []);
  const chCount = ms.length + items.filter(i => i && (i.app || i.mon || i.off)).length;
  const attn = cnAttentionItems(gws, ms, items);

  // Build top Connections v2 region inside #mon-side without touching existing .mon-grp / .mon-sec rows.
  const top = el("div", { class: "cn-top", id: "cn-top" }, cnFilterBar(mob, gws.length, chCount, attn.length));
  if (mob && attn.length && (CN.filter === "all" || CN.filter === "attn")) top.append(cnAttentionCard(attn[0]));

  const listRows = [];
  if (CN.filter === "all" || CN.filter === "gw") {
    for (const p of gws) listRows.push(cnGwRow(p, mob));
  }
  if (CN.filter === "all" || CN.filter === "ch") {
    for (const m of ms) listRows.push(cnMsRow(m, mob));
  }
  if (CN.filter === "attn") {
    for (const p of gws) if (!p.self && !cnGwStatus(p).on) listRows.push(cnGwRow(p, mob));
    for (const m of ms) if (m.state === "error") listRows.push(cnMsRow(m, mob));
  }
  if (listRows.length) {
    top.append(el("div", { class: "cn-card list", "data-cn-list": CN.filter }, ...listRows));
  } else if (CN.filter === "gw") {
    top.append(emptyNode(TX("mon.cn.gw_empty"), null, { compact: true }));
  } else if (CN.filter === "attn" && !attn.length) {
    top.append(emptyNode(TX("mon.cn.attn_empty"), null, { compact: true }));
  }

  const prev = side.querySelector("#cn-top");
  if (prev) prev.replaceWith(top);
  else side.prepend(top);

  side.classList.toggle("cn-only-gw", CN.filter === "gw");
  side.classList.toggle("cn-only-attn", CN.filter === "attn");
  const attnKeys = new Set(items.filter(cnItemHasAttn).map(i => i.key));
  for (const r of side.querySelectorAll(".mon-grp > .cv-row")) {
    r.classList.toggle("cn-is-attn", attnKeys.has(r.dataset.k || ""));
  }
  for (const grp of side.querySelectorAll(".mon-grp")) {
    grp.classList.toggle("cn-has-attn", !!grp.querySelector(".cv-row.cn-is-attn"));
  }

  // Gateway detail pane (desktop column 2 / mobile drill-in)
  const gw = CN.gw && (typeof MON === "undefined" || MON.list) ? gws.find(p => p.url === CN.gw) : null;
  if (!gw && CN.gw) CN.gw = "";
  const gwOn = !!gw;
  view.classList.toggle("cn-gw-on", gwOn);
  let pane = view.querySelector("#cn-gw-pane");
  if (gwOn) {
    if (!pane) {
      pane = el("div", { class: "cn-gw-pane", id: "cn-gw-pane" });
      view.append(pane);
    }
    clear(pane).append(...cnDetailCard(gw, narrow));
  } else if (pane) {
    clear(pane);
  }
}

function cnSchedule(items) {
  if (Array.isArray(items)) CN.items = items;
  if (CN.scheduled) return;
  CN.scheduled = true;
  Promise.resolve().then(cnPaint);
}

matchMedia("(max-width: 1099px)").addEventListener("change", () => {
  if (typeof current === "string" && current === "monitoring") cnSchedule(CN.items);
});
