const SPC = {
  cache: new Map(),
  fetching: new Set(),
  fail: false,
  sideId: "",
  sideTitle: "",
  sideSubContext: "",
  promo: null,
  promoTarget: "",
  followups: [],
  timer: 0,
};

const SP_LINE_RE = /^\s*\[space:([a-z0-9][a-z0-9-]{0,39})\]\s*$/;
const SP_ARCH_KEYS = {
  tracker: "spaces.arch.tracker",
  planner: "spaces.arch.planner",
  compare: "spaces.arch.compare",
  research: "spaces.arch.research",
  dashboard: "spaces.arch.dashboard",
  report: "spaces.arch.report",
  deck: "spaces.arch.deck",
};

function spArchLabel(arch) {
  return SP_ARCH_KEYS[arch] ? TX(SP_ARCH_KEYS[arch]) : String(arch || "");
}

function spRelTime(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 60_000) return TX("spaces.time.just_now");
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return TX("spaces.time.min_ago", { n: mins });
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return TX("spaces.time.hour_ago", { n: hrs });
  const days = Math.floor(hrs / 24);
  if (days < 7) return TX("spaces.time.day_ago", { n: days });
  return kstShort(iso);
}

function spFreshnessText(meta, state) {
  const updatedAt = (state && state.updatedAt) || (meta && (meta.stateUpdatedAt || meta.updatedAt || meta.createdAt)) || "";
  if (!updatedAt) return "";
  const ms = Date.parse(updatedAt);
  const actor = String((state && state.updatedBy) || (meta && meta.updatedBy) || "").toLowerCase();
  const isAgent = !!actor && actor !== "human" && actor !== "owner" && actor !== "web";
  if (isAgent && Number.isFinite(ms) && Date.now() - ms < 120_000) {
    return TX("spaces.fresh.agent_just_now");
  }
  const when = spRelTime(updatedAt);
  return when ? TX("spaces.fresh.updated", { when }) : "";
}

function spMessageBody(text, tgt) {
  const t = tgt || MAIN;
  if (t === MAIN || !validTarget(t) || isRelayT(t) || t === "alert" || t === "worklog") {
    return { text };
  }
  return {
    text,
    ...(isLaneT(t) ? { lane: laneOf(t) } : {}),
    ...(isProjT(t) ? { project: projOf(t) } : {}),
    ...(isMailT(t) ? { mail: mailOf(t) } : {}),
    ...(isSettingsT(t) ? { settings: settingsApp(t) } : {}),
    ...(isRowT(t) ? { conv: t } : {}),
  };
}

function spaceLines(text) {
  const spaces = [];
  const seen = new Set();
  const kept = [];
  let fence = false;
  for (const line of String(text ?? "").split("\n")) {
    if (/^\s*```/.test(line)) fence = !fence;
    const m = fence ? null : SP_LINE_RE.exec(line);
    if (m) {
      if (!seen.has(m[1]) && spaces.length < 6) {
        seen.add(m[1]);
        spaces.push(m[1]);
      }
    } else {
      kept.push(line);
    }
  }
  return { text: kept.join("\n"), spaces };
}

function spChatSeed(items) {
  if (!Array.isArray(items)) return;
  SPC.cache.clear();
  for (const item of items) {
    if (item && item.id) SPC.cache.set(item.id, item);
  }
  SPC.fail = false;
  SPC.fetching.add("loaded");
  spChatPaintCards();
}

function spChatCardMeta(meta) {
  if (!meta) {
    if (SPC.fail) return TX("spaces.card.load_failed");
    return SPC.fetching.has("loaded") ? TX("spaces.not_found") : TX("spaces.card.loading");
  }
  return meta.summaryLine || meta.description || spRelTime(meta.stateUpdatedAt || meta.updatedAt || meta.createdAt) || "";
}

function spChatCardFill(btn, id) {
  const meta = SPC.cache.get(id) || null;
  const title = (meta && meta.title) || id;
  const icName = meta && ICONS[meta.icon] ? meta.icon : "spaces";
  const failed = !meta && SPC.fail;
  btn.dataset.retry = failed ? "1" : "";
  btn.setAttribute("aria-label", failed ? TX("spaces.card.retry") : TX("spaces.card.open_aria", { title }));
  const updatedAt = meta && (meta.stateUpdatedAt || meta.updatedAt || meta.createdAt);
  const when = meta && (meta.summaryLine || meta.description) && updatedAt ? spRelTime(updatedAt) : "";
  clear(btn).append(
    el("span", { class: "sp-cc-ic", "aria-hidden": "true" }, icon(icName)),
    el(
      "span",
      { class: "sp-cc-tx" },
      el(
        "span",
        { class: "sp-cc-head" },
        el("span", { class: "sp-cc-t", text: title }),
        meta && meta.archetype ? el("span", { class: "tag sp-cc-arch", text: spArchLabel(meta.archetype) }) : null,
      ),
      el(
        "span",
        { class: "sp-cc-sub" },
        el("span", { class: "sp-cc-m", text: spChatCardMeta(meta) }),
        when ? el("span", { class: "sp-cc-when", title: kstStamp(updatedAt), text: when }) : null,
      ),
    ),
    el("span", { class: `sp-cc-go${failed ? " retry" : ""}`, text: failed ? TX("spaces.card.retry") : TX("spaces.card.open") }),
  );
}

function spChatPaintCards() {
  for (const node of document.querySelectorAll(".sp-chat-card[data-space-id]")) {
    const id = node.dataset.spaceId;
    if (id) spChatCardFill(node, id);
  }
}

function spChatFetch() {
  if (SPC.fetching.has("list")) return;
  SPC.fetching.add("list");
  SPC.fail = false;
  api("/api/spaces")
    .then(r => {
      spChatSeed(Array.isArray(r.items) ? r.items : []);
    })
    .catch(err => {
      void err;
      SPC.fail = true;
      spChatPaintCards();
    })
    .finally(() => {
      SPC.fetching.delete("list");
    });
}

function spOpenBeside(id) {
  if (!id) return;
  loadChunk("spaces").then(
    () => {
      if (typeof spaceSideOpen === "function") spaceSideOpen(id);
    },
    e => toast((e && e.message) || TX("spaces.detail_failed"), true),
  );
}

function spaceCardsNode(ids) {
  if (!Array.isArray(ids) || !ids.length) return null;
  let missing = false;
  const cards = ids.map(id => {
    if (!SPC.cache.has(id)) missing = true;
    const btn = el("button", {
      class: "sp-chat-card",
      type: "button",
      "data-space-id": id,
      onclick: ev => {
        if (ev.currentTarget.dataset.retry === "1") {
          SPC.fail = false;
          spChatPaintCards();
          spChatFetch();
          return;
        }
        spOpenBeside(id);
      },
    });
    spChatCardFill(btn, id);
    return btn;
  });
  if (missing) spChatFetch();
  return el("div", { class: "sp-chat-cards" }, ...cards);
}

function spSideSet(id, title, subContext) {
  SPC.sideId = String(id || "");
  SPC.sideTitle = String(title || "");
  SPC.sideSubContext = String(subContext || "");
  if (typeof syncCtxPill === "function") syncCtxPill();
}

function spSideSubContextSet(subContext) {
  SPC.sideSubContext = String(subContext || "");
  if (typeof syncCtxPill === "function") syncCtxPill();
}

function spSideMeta() {
  return { id: SPC.sideId, title: SPC.sideTitle, subContext: SPC.sideSubContext };
}

function spFollowupsGet() {
  return SPC.followups;
}

function spFollowupsSet(items) {
  SPC.followups = Array.isArray(items) ? items : [];
}

function spPromoRender() {
  const bar = $("#sp-promo");
  if (!bar) return;
  const p = SPC.promo;
  if (!p || current !== "chat" || SPC.promoTarget !== target || isMailT(target)) {
    bar.hidden = true;
    clear(bar);
    return;
  }
  clear(bar).append(
    el(
      "div",
      { class: "sp-promo-main" },
      icon("spaces", "sp-promo-ic"),
      el("span", { class: "sp-promo-tx", text: TX("spaces.promo.ask", { title: p.title }) }),
    ),
    el(
      "div",
      { class: "sp-promo-acts" },
      p.archetype ? el("span", { class: "tag sp-promo-tag", text: spArchLabel(p.archetype) }) : null,
      el("button", {
        class: "btn tonal sm sp-promo-go",
        type: "button",
        text: TX("spaces.promo.create"),
        onclick: ev => spPromoCreate(p, ev.currentTarget),
      }),
      el(
        "button",
        {
          class: "ib sp-promo-x",
          type: "button",
          "aria-label": TX("spaces.promo.dismiss"),
          title: TX("spaces.promo.dismiss"),
          onclick: () => spPromoDismiss(p),
        },
        icon("close"),
      ),
    ),
  );
  bar.hidden = false;
}

async function spPromoCreate(p, btn) {
  const body = spMessageBody(p.prompt, target);
  await busy(btn, async () => {
    await api("/api/message", "POST", body);
    SPC.promo = null;
    SPC.promoTarget = "";
    spPromoRender();
    api("/api/spaces/proactive/dismiss", "POST", { key: p.key, snoozeHours: 24 }).catch(err => {
      void err;
    });
    toast(TX("spaces.promo.sent"));
  });
}

function spPromoDismiss(p) {
  SPC.promo = null;
  SPC.promoTarget = "";
  spPromoRender();
  api("/api/spaces/proactive/dismiss", "POST", { key: p.key }).catch(err => {
    void err;
  });
}

function spProactiveLoad(conv) {
  SPC.timer = 0;
  if (document.hidden || current !== "chat" || conv !== target || isMailT(conv)) return;
  api(`/api/spaces/proactive?target=${enc(conv)}`)
    .then(r => {
      SPC.followups = Array.isArray(r.followups) ? r.followups : [];
      if (conv === target && current === "chat" && !isMailT(conv)) {
        SPC.promo = r.promotion && r.promotion.key ? r.promotion : null;
        SPC.promoTarget = SPC.promo ? conv : "";
        spPromoRender();
      }
    })
    .catch(err => {
      void err;
    });
}

function spProactiveSoon(conv) {
  if (SPC.timer) {
    clearTimeout(SPC.timer);
    SPC.timer = 0;
  }
  if (!conv || document.hidden || conv === "alert" || conv === "worklog" || isRelayT(conv) || isMailT(conv)) {
    SPC.promo = null;
    SPC.promoTarget = "";
    spPromoRender();
    return;
  }
  if (SPC.promoTarget && SPC.promoTarget !== conv) {
    SPC.promo = null;
    SPC.promoTarget = "";
    spPromoRender();
  }
  SPC.timer = setTimeout(() => spProactiveLoad(conv), 900);
}

function spChatLive(e) {
  if (!e || typeof e !== "object") return;
  if (e.kind === "space_changed") {
    if (e.op === "deleted" && e.id) {
      SPC.cache.delete(e.id);
      spChatPaintCards();
    } else {
      spChatFetch();
    }
  } else if (e.kind === "space_state" && e.id && e.state) {
    const cur = SPC.cache.get(e.id);
    if (cur) {
      SPC.cache.set(e.id, {
        ...cur,
        stateRev: e.state.rev,
        stateUpdatedAt: e.state.updatedAt,
        ...(e.summaryLine ? { summaryLine: e.summaryLine } : {}),
      });
      spChatPaintCards();
    }
  } else if (e.kind === "space_state_rev" && e.id) {
    const cur = SPC.cache.get(e.id);
    if (cur) {
      SPC.cache.set(e.id, {
        ...cur,
        ...(e.rev !== undefined ? { stateRev: e.rev } : {}),
        ...(e.updatedAt ? { stateUpdatedAt: e.updatedAt } : {}),
      });
      spChatPaintCards();
      spChatFetch();
    }
  }
  if (typeof spLive === "function") spLive(e);
  if (typeof spSideLive === "function") spSideLive(e);
}
