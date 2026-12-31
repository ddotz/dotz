/* ---------- Connections v2 (#monitoring): attention cards, unread toggle & messenger channels ---------- */
// Hooks into #v-monitoring after renderMonitoring() via cnSchedule() called from 30-monitoring-list.js.
// Gateways live in the top-left machine switcher; this screen focuses directly on Attention cards + Channels.
const CN = { items: [], scheduled: false, fetchedMs: false, seq: 0 };

const cnIsMobile = () => matchMedia("(max-width: 1099px)").matches;
const cnSelfName = () => {
  if (NM.other) return pqSelf();
  const s = typeof prSelf === "function" ? prSelf() : null;
  if (s && s.name) return s.name;
  if (typeof MN !== "undefined" && MN.info && MN.info.name) return MN.info.name;
  return (typeof botName === "string" && botName) || "dotz";
};

function cnMessengers() {
  if (typeof MSS === "undefined" || !Array.isArray(MSS.items)) return [];
  return MSS.items.filter(m => m && (m.configured || m.state === "error"));
}

function cnItemHasAttn(it) {
  if (!it) return false;
  if (it.conn) return true;
  if (it.mon && (it.mon.connection === "disconnected" || it.mon.last_result === "fail")) return true;
  return false;
}

function cnAttentionItems(ms, items, tab) {
  const out = [];
  const host = cnSelfName();
  const isChan = tab !== "monitors";
  if (isChan) {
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
  }
  for (const it of items) {
    if (!cnItemHasAttn(it)) continue;
    const isMon = !!(it.mon || it.off);
    if (isChan ? isMon : !isMon) continue;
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
  if (isChan && typeof P !== "undefined" && P && Array.isArray(P.providers) && typeof needsAttention === "function") {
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
  return out;
}

function cnBack() { return false; }

function cnTabSwitcher(items, tab) {
  const iss = typeof monMonitorIssues === "function" ? monMonitorIssues(items) : { err: 0, warn: 0 };
  const alertN = iss.err + iss.warn;
  const tone = iss.err ? "err" : iss.warn ? "warn" : "";
  const pick = t => () => { if (typeof monTabSet === "function") monTabSet(t); };
  return el("div", { class: "seg cn-seg", role: "tablist", "aria-label": TX("mon.tab.aria") },
    el("button", {
      type: "button",
      role: "tab",
      class: tab === "channels" ? "on" : null,
      "data-mon-tab": "channels",
      "aria-selected": String(tab === "channels"),
      onclick: pick("channels"),
    }, el("span", { text: TX("mon.tab.channels") })),
    el("button", {
      type: "button",
      role: "tab",
      class: tab === "monitors" ? "on" : null,
      "data-mon-tab": "monitors",
      "aria-selected": String(tab === "monitors"),
      onclick: pick("monitors"),
    },
    el("span", { text: TX("mon.tab.monitors") }),
    alertN ? el("span", { class: `cn-tab-badge ${tone}`, "aria-label": TX("mon.tab.alert_aria", { n: alertN }), text: String(alertN) }) : null));
}

function cnSideSig(items) {
  const list = Array.isArray(items) && items.length ? items : CN.items;
  const ms = cnMessengers();
  const iss = typeof monMonitorIssues === "function" ? monMonitorIssues(list) : { err: 0, warn: 0 };
  return [iss.err, iss.warn, ms.map(m => [m.id, m.state, m.error]), cnIsMobile()];
}

function cnAttentionCard(item) {
  const tagText = [item.tag, item.host].filter(Boolean).join(" · ");
  return el("section", { class: "cn-attn card", "data-cn-attn": item.id },
    el("div", { class: "cn-attn-hd" },
      el("span", { class: "cn-tag warn", text: tagText })),
    el("div", { class: "cn-attn-bd" },
      el("h2", { class: "cn-attn-t", text: item.title }),
      el("p", { class: "cn-attn-sub", text: item.sub })),
    el("div", { class: "cn-attn-ft" },
      el("button", { type: "button", class: "btn tonal", text: TX("mon.cn.attn_detail"), onclick: item.detail }),
      el("button", { type: "button", class: "btn", text: TX("mon.reconnect"), onclick: item.fix })));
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

function cnUnreadToggle() {
  const hidden = typeof hideUnreadOn === "function" && hideUnreadOn();
  return el("div", { class: "cn-tools" },
    el("button", {
      type: "button",
      class: `chip cn-unread-tog${hidden ? " on" : ""}`,
      "data-k": "toggle-unread",
      "aria-pressed": String(hidden),
      "aria-label": TX("mon.unread_toggle_aria"),
      onclick: () => { if (typeof setHideUnread === "function") setHideUnread(!hidden); cnPaint(); if (typeof monCtx !== "undefined" && monCtx && current === "chat" && typeof convSchedule === "function") convSchedule(); },
    }, icon(hidden ? "bellOff" : "bell"), el("span", { text: hidden ? TX("mon.unread_toggle_hide") : TX("mon.unread_toggle_show") })));
}

function cnPaint(liveItems, targetSide) {
  CN.scheduled = false;
  CN.seq++;
  if (Array.isArray(liveItems)) CN.items = liveItems;
  const inChatMon = !targetSide && typeof current === "string" && current === "chat" && typeof monCtx !== "undefined" && monCtx && $("#chat-convo")?.classList.contains("mon-side");
  const isMon = typeof current === "string" && current === "monitoring";
  const side = targetSide || (inChatMon ? $("#chat-convo") : $("#mon-side"));
  const view = side === $("#mon-side") ? $("#v-monitoring") : $("#v-chat");
  if (!targetSide && !isMon && !inChatMon) return;
  if (!view || !side || view.hidden) return;
  const isChatSide = side !== $("#mon-side");
  const at = document.activeElement;
  const prevTop = side.querySelector(".cn-top");
  const focusK = at && prevTop && prevTop.contains(at)
    ? (at.dataset.monTab ? `[data-mon-tab="${at.dataset.monTab}"]` : at.dataset.k ? `[data-k="${at.dataset.k}"]` : "") : "";
  if (typeof MSS !== "undefined" && !MSS.asked && !CN.fetchedMs && typeof loadMessengerIndex === "function") {
    CN.fetchedMs = true;
    loadMessengerIndex().then(() => { if (current === "monitoring" || (current === "chat" && typeof monCtx !== "undefined" && monCtx)) cnSchedule(CN.items); }, () => { /* loadMessengerIndex records MSS.fail */ });
  }

  const mob = cnIsMobile();
  const tab = typeof monTab === "function" ? monTab() : "channels";
  const ms = NM.other ? [] : cnMessengers();
  const items = CN.items.length ? CN.items : (typeof monItems === "function" ? monItems() : []);
  const attn = cnAttentionItems(ms, items, tab);

  const top = el("div", { class: "cn-top", ...(isChatSide ? {} : { id: "cn-top" }) });
  if (!NM.other) top.append(cnTabSwitcher(items, tab));
  if (attn.length) {
    for (const a of (mob ? attn.slice(0, 1) : attn)) top.append(cnAttentionCard(a));
  }
  if (tab === "channels") top.append(cnUnreadToggle());

  const prev = side.querySelector(".cn-top");
  if (prev) prev.replaceWith(top);
  else side.prepend(top);
  if (focusK) {
    const f = top.querySelector(focusK);
    if (f) f.focus({ preventScroll: true });
  }

  const prevBot = side.querySelector(".cn-bot");
  if (tab === "channels" && ms.length) {
    const bot = el("div", { class: "cn-bot", ...(isChatSide ? {} : { id: "cn-bot" }) },
      el("div", { class: "cn-card list", "data-cn-list": "ch" }, ...ms.map(m => cnMsRow(m, mob))));
    if (prevBot) prevBot.replaceWith(bot);
    else side.append(bot);
  } else if (prevBot) {
    prevBot.remove();
  }

  if (!isChatSide) {
    side.classList.remove("cn-only-gw", "cn-only-attn");
    view.classList.remove("cn-gw-on");
    const pane = view.querySelector("#cn-gw-pane");
    if (pane) pane.remove();
  }

  const attnKeys = new Set(items.filter(cnItemHasAttn).map(i => i.key));
  for (const r of side.querySelectorAll(".mon-grp > .cv-row")) {
    r.classList.toggle("cn-is-attn", attnKeys.has(r.dataset.k || ""));
  }
  for (const grp of side.querySelectorAll(".mon-grp")) {
    grp.classList.toggle("cn-has-attn", !!grp.querySelector(".cv-row.cn-is-attn"));
  }
}

function cnSchedule(items) {
  if (Array.isArray(items)) CN.items = items;
  if (CN.scheduled) return;
  CN.scheduled = true;
  const seq = ++CN.seq;
  Promise.resolve().then(() => { if (CN.seq === seq) cnPaint(); });
}

matchMedia("(max-width: 1099px)").addEventListener("change", () => {
  if (typeof current === "string" && current === "monitoring") cnSchedule(CN.items);
});
