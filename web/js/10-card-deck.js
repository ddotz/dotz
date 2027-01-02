/* ---------- card deck & swipe slide engine: unified multi-card exposure, diegetic counters, dots, progressive overview, touch swipe ---------- */
// Shared across Home Hub (.hub-detail), Chat Dock (#dcard), Decision Sheet (.fs-card), Notices Screen (.nsc-deck),
// Chat Review (.crv-sheet/.crv-pane), Reply Queue (.rq-deck), Fast Triage (.tq-body), and Floating Notices (.ntf).
const CDK = { openAll: new Set(), nscFold: false, ntfOverflow: 0, dcAt: {} };
const CDK_EDGE_PX = 20;
const CDK_LOCK_PX = 14;
const CDK_TRIGGER_PX = 48;
const CDK_FLICK_V = 0.45;
const CDK_FLICK_PX = 24;
const CDK_SKIP_SEL = "input, textarea, select, [contenteditable='true'], [data-no-swipe]";

function cdkScrollableX(node, stopAt) {
  for (let n = node; n && n !== stopAt && n instanceof Element; n = n.parentElement) {
    if (n.matches("pre, table, .nsc-f, .hub-tabs, .cdk-strip, .cdk-dots-wrap")) return true;
    const cs = getComputedStyle(n);
    if ((cs.overflowX === "auto" || cs.overflowX === "scroll") && n.scrollWidth > n.clientWidth + 2) return true;
  }
  return false;
}

// Subtle directional enter glide on compositor-only transform/opacity (--m-fast, --m-ease); instant under prefers-reduced-motion.
function cdkSlideIn(node, dir) {
  if (!node || !node.animate || reducedMotion() || !dir) return;
  const dx = dir > 0 ? 18 : -18;
  node.animate([{ opacity: 0.55, transform: `translate3d(${dx}px,0,0)` }, { opacity: 1, transform: "none" }], { duration: M_MS.fast, easing: M_EASE });
}

// Horizontal swipe recognizer with vertical-scroll protection, iOS edge-gesture guard, live rubber-band feedback, and snap.
function cdkAttachSwipe(host, o) {
  if (!host || host.dataset.cdkSwipe) return;
  host.dataset.cdkSwipe = "1";
  let x0 = 0, y0 = 0, t0 = 0, dx = 0, locked = false, ignored = false, active = false;
  const reset = snap => {
    if (snap && host.style.transform && host.animate && !reducedMotion()) {
      const cur = host.style.transform;
      host.style.transform = "";
      host.animate([{ transform: cur }, { transform: "none" }], { duration: M_MS.fast, easing: M_EASE });
    } else host.style.transform = "";
    delete host.dataset.swiping;
    active = false; locked = false; ignored = false; dx = 0;
  };
  host.addEventListener("touchstart", ev => {
    if (ev.touches.length !== 1) { ignored = true; return; }
    const t = ev.touches[0], tgt = ev.target;
    if (t.clientX < CDK_EDGE_PX || t.clientX > innerWidth - CDK_EDGE_PX) { ignored = true; return; }
    if (tgt instanceof Element && (tgt.closest(CDK_SKIP_SEL) || cdkScrollableX(tgt, host))) { ignored = true; return; }
    x0 = t.clientX; y0 = t.clientY; t0 = performance.now(); dx = 0; locked = false; ignored = false; active = true;
  }, { passive: true });
  host.addEventListener("touchmove", ev => {
    if (!active || ignored || ev.touches.length !== 1) return;
    const t = ev.touches[0], curDx = t.clientX - x0, curDy = t.clientY - y0;
    if (!locked) {
      if (Math.abs(curDy) > CDK_LOCK_PX && Math.abs(curDy) >= Math.abs(curDx)) { ignored = true; return; }
      if (Math.abs(curDx) < CDK_LOCK_PX || Math.abs(curDx) <= Math.abs(curDy) * 1.45) return;
      locked = true;
      host.dataset.swiping = "1";
    }
    if (ev.cancelable) ev.preventDefault();
    dx = curDx;
    if (!reducedMotion()) {
      const can = dx < 0 ? (o.canNext ? o.canNext() : true) : (o.canPrev ? o.canPrev() : true);
      const damp = can ? 0.42 : 0.16;
      const clamped = Math.max(-72, Math.min(72, dx * damp));
      host.style.transform = `translate3d(${clamped.toFixed(1)}px,0,0)`;
    }
  }, { passive: false });
  host.addEventListener("touchend", () => {
    if (!active || ignored || !locked) { reset(false); return; }
    const dt = Math.max(16, performance.now() - t0), vx = Math.abs(dx) / dt;
    const pass = Math.abs(dx) >= CDK_TRIGGER_PX || (vx >= CDK_FLICK_V && Math.abs(dx) >= CDK_FLICK_PX);
    const dir = dx < 0 ? 1 : -1;
    const can = dir > 0 ? (o.canNext ? o.canNext() : true) : (o.canPrev ? o.canPrev() : true);
    reset(!pass || !can);
    if (!pass || !can) return;
    if (dir > 0 && o.onNext) o.onNext(dir);
    else if (dir < 0 && o.onPrev) o.onPrev(dir);
  }, { passive: true });
  host.addEventListener("touchcancel", () => reset(true), { passive: true });
}

// Swipe-right-to-dismiss on floating notification cards (.ntf).
function cdkAttachDismiss(card, onDismiss) {
  if (!card || card.dataset.cdkDismiss) return;
  card.dataset.cdkDismiss = "1";
  let x0 = 0, y0 = 0, dx = 0, locked = false, active = false;
  card.addEventListener("touchstart", ev => {
    if (ev.touches.length !== 1) return;
    x0 = ev.touches[0].clientX; y0 = ev.touches[0].clientY; dx = 0; locked = false; active = true;
  }, { passive: true });
  card.addEventListener("touchmove", ev => {
    if (!active || ev.touches.length !== 1) return;
    const curDx = ev.touches[0].clientX - x0, curDy = ev.touches[0].clientY - y0;
    if (!locked) {
      if (Math.abs(curDy) > CDK_LOCK_PX && Math.abs(curDy) >= Math.abs(curDx)) { active = false; return; }
      if (curDx < CDK_LOCK_PX || curDx <= Math.abs(curDy) * 1.3) return;
      locked = true;
    }
    if (ev.cancelable) ev.preventDefault();
    dx = Math.max(0, curDx);
    if (!reducedMotion()) {
      card.style.transform = `translate3d(${dx.toFixed(1)}px,0,0)`;
      card.style.opacity = String(Math.max(0.25, 1 - dx / 180));
    }
  }, { passive: false });
  const end = cancel => {
    if (!active) return;
    active = false;
    if (!cancel && locked && dx >= 64) { onDismiss(); return; }
    card.style.transform = ""; card.style.opacity = "";
    locked = false; dx = 0;
  };
  card.addEventListener("touchend", () => end(false), { passive: true });
  card.addEventListener("touchcancel", () => end(true), { passive: true });
}

// Sliding window of up to 7 clickable dot indicators for N cards.
function cdkDotsNode(items, idx, onJump) {
  const n = items.length;
  if (n < 2) return null;
  const max = 7;
  let start = 0;
  if (n > max) start = Math.max(0, Math.min(n - max, idx - Math.floor(max / 2)));
  const slice = items.slice(start, start + Math.min(n, max));
  return el("div", { class: "cdk-dots", role: "tablist", "aria-label": TX("decision.deck.aria") },
    ...slice.map((it, offset) => {
      const i = start + offset, on = i === idx, tone = it && it.tone ? ` ${it.tone}` : "";
      return el("button", {
        type: "button",
        role: "tab",
        class: `cdk-dot-btn${on ? " on" : ""}${tone}`,
        "aria-selected": String(on),
        "aria-label": `${TX("decision.deck.pos", { i: i + 1, n })}${it && it.title ? ` · ${it.title}` : ""}`,
        "data-idx": String(i),
        onclick: ev => { ev.stopPropagation(); if (i !== idx && onJump) onJump(i, i > idx ? 1 : -1); },
      }, el("span", { class: `cdk-dot-pip${on ? " on" : ""}${tone}`, "aria-hidden": "true" }));
    }));
}

// Compact diegetic deck bar: < 1 / N > + dot indicators + progressive-disclosure overview drawer listing every stacked card.
function cdkBarNode(o) {
  const items = o.items || [], n = items.length;
  if (n < 2) return null;
  const idx = Math.max(0, Math.min(n - 1, o.index || 0));
  const key = o.key || "default", allOpen = CDK.openAll.has(key);
  const loop = o.loop !== false;
  const prevOff = !loop && idx <= 0, nextOff = !loop && idx >= n - 1;
  const dots = cdkDotsNode(items, idx, o.onJump);
  const toggleAll = () => {
    if (CDK.openAll.has(key)) CDK.openAll.delete(key); else CDK.openAll.add(key);
    if (o.onToggleAll) o.onToggleAll(CDK.openAll.has(key));
  };
  const bar = el("div", { class: `cdk-bar${o.compact ? " compact" : ""}`, "data-cdk-key": key },
    el("div", { class: "cdk-nav" },
      el("button", { type: "button", class: "cdk-btn", "data-k": "cdk-prev", disabled: prevOff, "aria-label": TX("decision.deck.prev"), onclick: ev => { ev.stopPropagation(); if (o.onStep) o.onStep(-1); } }, icon("back")),
      el("span", { class: "cdk-pos", "data-k": "cdk-pos", text: TX("decision.deck.pos", { i: idx + 1, n }) }),
      el("button", { type: "button", class: "cdk-btn", "data-k": "cdk-next", disabled: nextOff, "aria-label": TX("decision.deck.next"), onclick: ev => { ev.stopPropagation(); if (o.onStep) o.onStep(1); } }, icon("chev"))),
    dots,
    o.noOverview ? null : el("button", { type: "button", class: `cdk-all${allOpen ? " on" : ""}`, "data-k": "cdk-all", "aria-expanded": String(allOpen), onclick: ev => { ev.stopPropagation(); toggleAll(); }, text: allOpen ? TX("decision.deck.all_close") : TX("decision.deck.all", { n }) }));
  if (!allOpen || o.noOverview) return bar;
  const overview = el("div", { class: "cdk-ov", role: "listbox", "aria-label": TX("decision.deck.all", { n }) },
    ...items.map((it, i) => el("button", {
      type: "button",
      role: "option",
      class: `cdk-ov-row${i === idx ? " on" : ""}`,
      "aria-selected": String(i === idx),
      "data-idx": String(i),
      onclick: ev => {
        ev.stopPropagation();
        CDK.openAll.delete(key);
        if (o.onJump) o.onJump(i, i > idx ? 1 : -1);
      },
    },
      el("span", { class: `cdk-ov-dot${it.tone ? ` ${it.tone}` : ""}`, "aria-hidden": "true" }),
      el("span", { class: "cdk-ov-tx" },
        el("span", { class: "cdk-ov-t", text: it.title || TX("decision.n", { n: i + 1 }) }),
        it.meta ? el("span", { class: "cdk-ov-m", text: it.meta }) : null),
      it.badge ? el("span", { class: "cdk-ov-b", text: it.badge }) : null,
      el("span", { class: "cdk-ov-n", text: `${i + 1}/${n}` }))));
  return el("div", { class: "cdk-wrap", "data-cdk-key": key }, bar, overview);
}

// Chat Dock (#dcard) multi-decision helpers: collect every open non-draft decision group in conversation `t` so older open cards are never hidden.
function cdkDockGroups(t) {
  if (typeof NT === "undefined" || !Array.isArray(NT.items)) return [];
  const open = NT.items.filter(n => ntOpenDec(n) && !n.pc && !n.decision.draft && !n.decision.assumed && n.decision.options.length && n.decision.to === t && n.decision.reply_to);
  if (!open.length) return [];
  const byAt = new Map();
  for (const n of open) {
    const at = String(n.decision.reply_to);
    if (!byAt.has(at)) byAt.set(at, []);
    byAt.get(at).push(n);
  }
  return [...byAt.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([at, list]) => ({
    at,
    list,
    title: list.length === 1 ? ntPlain(list[0].title) : `${ntPlain(list[0].title)} (+${list.length - 1})`,
    meta: list.length === 1 ? TX("decision.deck.opts_n", { n: list[0].decision.options.length }) : TX("decision.q_left", { n: list.length }),
    tone: "warn",
  }));
}
function cdkDockActiveAt(t) {
  const groups = cdkDockGroups(t);
  if (!groups.length) { delete CDK.dcAt[t]; return ""; }
  const cur = CDK.dcAt[t];
  if (cur && groups.some(g => g.at === cur)) return cur;
  CDK.dcAt[t] = groups[0].at;
  return groups[0].at;
}
function cdkDockSelectAt(t, at, dir) {
  if (!at) return;
  CDK.dcAt[t] = at;
  if (typeof paintDecision === "function") paintDecision();
  const box = $("#dcard");
  if (box && !box.hidden && dir) cdkSlideIn(box, dir);
}
function cdkDockBarNode(t) {
  const groups = cdkDockGroups(t);
  if (groups.length < 2) return null;
  const curAt = cdkDockActiveAt(t), idx = Math.max(0, groups.findIndex(g => g.at === curAt));
  return cdkBarNode({
    key: `dock:${t}`,
    items: groups,
    index: idx,
    compact: true,
    onStep: d => cdkDockSelectAt(t, groups[(idx + d + groups.length) % groups.length].at, d),
    onJump: (i, dir) => cdkDockSelectAt(t, groups[i].at, dir),
    onToggleAll: () => { if (typeof paintDecision === "function") paintDecision(); },
  });
}
function cdkWireDock(box, t) {
  cdkAttachSwipe(box, {
    canPrev: () => cdkDockGroups(t).length > 1,
    canNext: () => cdkDockGroups(t).length > 1,
    onPrev: dir => { const gs = cdkDockGroups(t); if (gs.length > 1) { const i = Math.max(0, gs.findIndex(g => g.at === cdkDockActiveAt(t))); cdkDockSelectAt(t, gs[(i - 1 + gs.length) % gs.length].at, dir); } },
    onNext: dir => { const gs = cdkDockGroups(t); if (gs.length > 1) { const i = Math.max(0, gs.findIndex(g => g.at === cdkDockActiveAt(t))); cdkDockSelectAt(t, gs[(i + 1) % gs.length].at, dir); } },
  });
}
function cdkWireHub(detail, list, posIdx, onStep, onJump, onToggle) {
  if (!detail || !list || list.length < 2) return;
  const dkItems = list.map(e => ({ id: e.id, title: e.rowTitle || e.title, meta: e.rowSub || e.meta, badge: hubTimeText(e.at), tone: e.sendSt === "failed" || e.tone === "fail" ? "err" : e.kind === "approval" || e.tone === "warn" ? "warn" : e.kind === "question" ? "pri" : "" }));
  const bar = cdkBarNode({ key: "hub", items: dkItems, index: posIdx, onStep: d => { onStep(d); cdkSlideIn($("#home-hub .hub-detail"), d); }, onJump: (i, d) => { if (list[i]) { onJump(list[i].id); cdkSlideIn($("#home-hub .hub-detail"), d); } }, onToggleAll: onToggle });
  const hd = detail.querySelector(".hub-head");
  if (bar && hd) hd.after(bar);
  cdkAttachSwipe(detail, { canPrev: () => list.length > 1, canNext: () => list.length > 1, onPrev: d => { onStep(-1); cdkSlideIn($("#home-hub .hub-detail"), d); }, onNext: d => { onStep(1); cdkSlideIn($("#home-hub .hub-detail"), d); } });
}
function cdkWireSheet(bodyEl, list, curId, onJumpId) {
  if (!bodyEl || !list || list.length < 2) return;
  const idx = Math.max(0, list.findIndex(x => String(x.id) === String(curId)));
  const goDir = dir => { const nx = list[(idx + dir + list.length) % list.length]; if (nx) onJumpId(nx.id, dir); };
  cdkAttachSwipe(bodyEl, { canPrev: () => list.length > 1, canNext: () => list.length > 1, onPrev: goDir, onNext: goDir });
}

// Decision Sheet multi-card queue: siblings in the same message first, else all open non-draft local decisions.
function cdkSheetQueue(n) {
  if (!n || !ntIsDec(n) || n.pc || n.decision.draft) return [];
  const sibs = ntSibs(n);
  if (sibs.length > 1) return sibs;
  const all = ntDecisions().filter(x => !x.pc && !x.decision.draft);
  return all.length > 1 && all.some(x => String(x.id) === String(n.id)) ? all : [];
}
function cdkSheetBarNode(n, onJumpId, onToggleAll) {
  const list = cdkSheetQueue(n);
  if (list.length < 2) return null;
  const idx = Math.max(0, list.findIndex(x => String(x.id) === String(n.id)));
  const items = list.map(x => ({
    id: String(x.id),
    title: ntPlain(x.title) || TX("decision.needs_reply"),
    meta: [ntDecCtx(x), x.decision && x.decision.options ? TX("decision.deck.opts_n", { n: x.decision.options.length }) : ""].filter(Boolean).join(" · "),
    tone: ntOpenDec(x) ? "warn" : "ok",
  }));
  return cdkBarNode({
    key: "sheet",
    items,
    index: idx,
    onStep: d => { const nx = list[(idx + d + list.length) % list.length]; if (nx) onJumpId(nx.id, d); },
    onJump: (i, dir) => { const nx = list[i]; if (nx) onJumpId(nx.id, dir); },
    onToggleAll,
  });
}

// Notices Screen (#v-notices) horizontal snap card deck for >=2 "처리할 것" items: maximizes information exposure without hiding rows.
function cdkNeedDeckNode(items, onTap, onQuickAnswer, onDismiss) {
  if (!items || items.length < 2) return null;
  const n = items.length;
  const toggleBtn = el("button", {
    type: "button",
    class: "btn text sm cdk-deck-tog",
    "data-k": "nsc-deck-tog",
    "aria-expanded": String(!CDK.nscFold),
    text: CDK.nscFold ? TX("decision.deck.show_cards") : TX("decision.deck.hide_cards"),
    onclick: () => { CDK.nscFold = !CDK.nscFold; if (typeof nscPaint === "function") nscPaint(true); },
  });
  const head = el("div", { class: "nsc-deck-hd" },
    el("span", { class: "nsc-deck-meta" },
      el("span", { class: "cdk-ov-dot warn", "aria-hidden": "true" }),
      el("span", { class: "nsc-deck-cnt", "data-k": "nsc-deck-pos", text: TX("decision.deck.pos", { i: 1, n }) }),
      el("span", { class: "nsc-deck-hint", text: TX("decision.deck.swipe_hint") })),
    el("div", { class: "nsc-deck-ctl" },
      CDK.nscFold ? null : el("button", { type: "button", class: "cdk-btn", "data-k": "nsc-prev", "aria-label": TX("decision.deck.prev"), onclick: () => step(-1) }, icon("back")),
      CDK.nscFold ? null : el("button", { type: "button", class: "cdk-btn", "data-k": "nsc-next", "aria-label": TX("decision.deck.next"), onclick: () => step(1) }, icon("chev")),
      toggleBtn));
  if (CDK.nscFold) return el("div", { class: "nsc-deck folded", "data-k": "nsc-deck" }, head);
  const track = el("div", { class: "nsc-deck-track", role: "region", "aria-label": TX("decision.deck.aria"), tabindex: "0" });
  const cards = items.map((it, i) => {
    const tone = nscTone(it) || "warn";
    const title = ntPlain(hcLine(it)) || TX("misc.nsc.one");
    const d = ntOpenDec(it) && !it.decision.draft && !it.decision.assumed ? it.decision : null;
    const evLine = d && Array.isArray(d.evidence) && d.evidence.length ? ntPlain(String(d.evidence[0])) : "";
    const bodyLine = d ? String(it.text || "").split("\n").map(ntPlain).find(l => l && l !== title && !/^\d+\)/.test(l)) || "" : "";
    const sum = evLine || bodyLine || nscSummary(it);
    const quickOpts = d && Array.isArray(d.options) ? d.options.filter(o => o.action !== "form" && !(typeof detailOf === "function" && detailOf(o))).slice(0, 2) : [];
    const actions = [];
    for (const o of quickOpts) {
      actions.push(el("button", {
        type: "button",
        class: "btn tonal sm nsc-dc-act",
        "data-k": `quick-${o.n}`,
        text: unnumbered(o.label),
        onclick: ev => { ev.stopPropagation(); onQuickAnswer(it, o, ev.currentTarget); },
      }));
    }
    actions.push(el("button", {
      type: "button",
      class: `btn ${actions.length === 0 ? "tonal sm" : "text sm"} nsc-dc-open`,
      "data-k": "open",
      text: TX("decision.deck.quick_open"),
      onclick: ev => { ev.stopPropagation(); onTap(it); },
    }));
    if (it.waits === "fail" && onDismiss) {
      actions.push(el("button", {
        type: "button",
        class: "btn text sm",
        "data-k": "done",
        text: TX("misc.nsc.x_done"),
        onclick: ev => { ev.stopPropagation(); onDismiss(it, ev.currentTarget); },
      }));
    }
    const card = el("article", { class: "nsc-dcard", "data-nid": String(it.id), "data-idx": String(i), onclick: () => onTap(it) },
      el("div", { class: "nsc-dc-top" },
        el("span", { class: `cdk-ov-dot ${tone}`, "aria-hidden": "true" }),
        el("span", { class: "tag", text: nscTag(it) }),
        el("span", { class: "nsc-dc-tm", text: nscWhen(it.updated || it.ts) }),
        el("span", { class: "nsc-dc-idx", text: `${i + 1}/${n}` })),
      el("h3", { class: "nsc-dc-t", text: title }),
      el("div", { class: "nsc-dc-s" }, sum),
      el("div", { class: "nsc-dc-ft" }, ...actions));
    return card;
  });
  track.append(...cards);
  let cur = 0;
  const dots = el("div", { class: "cdk-dots nsc-deck-dots", role: "tablist", "aria-label": TX("decision.deck.aria") },
    ...items.slice(0, 7).map((it, i) => el("button", {
      type: "button",
      role: "tab",
      class: `cdk-dot-btn${i === 0 ? " on" : ""}`,
      "aria-selected": String(i === 0),
      "aria-label": TX("decision.deck.pos", { i: i + 1, n }),
      onclick: () => scrollToIdx(i),
    }, el("span", { class: `cdk-dot-pip${i === 0 ? " on" : ""} ${nscTone(it) || "warn"}`, "aria-hidden": "true" }))));
  const posEl = head.querySelector("[data-k='nsc-deck-pos']");
  const syncIdx = next => {
    cur = Math.max(0, Math.min(n - 1, next));
    if (posEl) posEl.textContent = TX("decision.deck.pos", { i: cur + 1, n });
    const btns = dots.children;
    for (let i = 0; i < btns.length; i++) {
      const on = i === Math.min(cur, btns.length - 1);
      btns[i].classList.toggle("on", on);
      btns[i].setAttribute("aria-selected", String(on));
      if (btns[i].firstChild) btns[i].firstChild.classList.toggle("on", on);
    }
  };
  const scrollToIdx = idx => {
    const c = cards[Math.max(0, Math.min(n - 1, idx))];
    if (!c) return;
    track.scrollTo({ left: c.offsetLeft - track.offsetLeft, behavior: reducedMotion() ? "auto" : "smooth" });
    syncIdx(idx);
  };
  const step = d => scrollToIdx((cur + d + n) % n);
  let scrollRaf = 0;
  track.addEventListener("scroll", () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      const w = cards[0] ? cards[0].offsetWidth + 12 : 1;
      syncIdx(Math.round(track.scrollLeft / Math.max(1, w)));
    });
  }, { passive: true });
  track.addEventListener("keydown", ev => {
    if (ev.key === "ArrowRight") { ev.preventDefault(); step(1); }
    else if (ev.key === "ArrowLeft") { ev.preventDefault(); step(-1); }
  });
  return el("div", { class: "nsc-deck", "data-k": "nsc-deck" }, head, track, dots);
}

// Floating notification overflow pill: when >NTF_MAX notices burst, keep visibility instead of silently dropping older notices.
function cdkNtfOverflow(box, delta) {
  if (!box) return;
  CDK.ntfOverflow = Math.max(0, CDK.ntfOverflow + delta);
  let pill = box.querySelector(".ntf-more");
  if (!CDK.ntfOverflow) { if (pill) pill.remove(); return; }
  if (!pill) {
    pill = el("button", {
      type: "button",
      class: "ntf-more",
      onclick: () => {
        CDK.ntfOverflow = 0;
        pill.remove();
        if (typeof nscGo === "function") nscGo();
      },
    });
    box.append(pill);
  }
  pill.textContent = TX("decision.deck.need_more", { n: CDK.ntfOverflow });
}
function cdkNtfSyncOverflow(box) {
  if (!box) return;
  if (!box.querySelector(".ntf:not(.out)")) {
    CDK.ntfOverflow = 0;
    const pill = box.querySelector(".ntf-more");
    if (pill) pill.remove();
  }
}

// Global keyboard slide (← / →) for Home Hub and open Decision Sheet when not typing in an input/textarea.
document.addEventListener("keydown", ev => {
  if (ev.isComposing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
  if (typeof typingIn === "function" && typingIn()) return;
  if (document.querySelector("dialog[open]:not([data-leaving])")) return;
  const dir = ev.key === "ArrowRight" ? 1 : -1;
  if (typeof NS !== "undefined" && NS && NS.node && NS.h && !NS.det && typeof FS !== "undefined" && FS[FS.length - 1] === NS.h) {
    const n = NS.pn ? pqNoticeNow(NS.pn) : ntById(NS.id);
    const list = cdkSheetQueue(n);
    if (list.length >= 2) {
      ev.preventDefault();
      const idx = Math.max(0, list.findIndex(x => String(x.id) === String(n.id)));
      const nx = list[(idx + dir + list.length) % list.length];
      if (nx) { ntSheetGo(nx.id); cdkSlideIn($(".fs-body", NS.h.box), dir); }
    }
    return;
  }
  if (typeof current !== "undefined" && current === "home" && !(typeof FS !== "undefined" && FS.length)) {
    const host = $("#home-hub");
    if (host && typeof hubStep === "function" && host.querySelector(".cdk-bar")) {
      ev.preventDefault();
      hubStep(dir);
      cdkSlideIn($("#home-hub .hub-detail"), dir);
    }
  }
});
