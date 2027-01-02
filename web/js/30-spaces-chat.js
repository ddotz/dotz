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
const SP_ARCH_ICONS = {
  tracker: "checkCircle",
  planner: "lanes",
  compare: "compare",
  research: "search",
  dashboard: "usage",
  report: "notes",
  deck: "slides",
};
const SP_CODE_FENCE_RE = /```[\s\S]*?(?:```|$)/g;
const SP_CODE_LOG_RE = /\b(?:git\s+(?:status|diff|commit|push|pull|rebase|merge|checkout|branch|stash|log)|diff\s+--git|stack\s*trace|traceback|typeerror|referenceerror|syntaxerror|exit\s+code\s+\d|segfault)\b|^\s*(?:@@\s*-\d+|\+\+\+\s+[ab]\/|---\s+[ab]\/|at\s+\S+\s*\([^)]+:\d+:\d+\))/im;
const SP_WORK_REPORT_RE = /^\s*(?:(?:-#\s*)?\uADFC\uAC70\s*:|\[(?:done|run|fail|ask)\](?:\s|$))|\bfile:\/\/|(?:^|[\s`'"(\[{*])(?:[~.]?\/)?(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:tsx?|jsx?|[mc]js|py|go|rs|css|html|json|ya?ml|sh|sql)(?![A-Za-z0-9_.-])|\uD14C\uC2A4\uD2B8\s*\d+\s*(?:\uAC1C|\uAC74)\s*\uD1B5\uACFC|\b(?:(?:\d+\s+)?pass\s*\/\s*\d+\s+fail|uiRev|dotz_space\s+verify|(?:bun|npm|pnpm|yarn|cargo|go)\s+test)\b/im;

function spArchLabel(arch) {
  return SP_ARCH_KEYS[arch] ? TX(SP_ARCH_KEYS[arch]) : String(arch || "");
}

function spArchIcon(s) {
  const meta = typeof s === "string" ? { archetype: s } : s || {};
  if (meta.icon && meta.icon !== "spaces" && typeof ICONS === "object" && ICONS[meta.icon]) return meta.icon;
  if (meta.archetype && SP_ARCH_ICONS[meta.archetype]) return SP_ARCH_ICONS[meta.archetype];
  return "spaces";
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

function spMessageBody(text, tgt, extra) {
  const t = tgt || MAIN;
  const base =
    t === MAIN || !validTarget(t) || isRelayT(t) || t === "alert" || t === "worklog"
      ? { text }
      : {
          text,
          ...(isLaneT(t) ? { lane: laneOf(t) } : {}),
          ...(isProjT(t) ? { project: projOf(t) } : {}),
          ...(isMailT(t) ? { mail: mailOf(t) } : {}),
          ...(isSettingsT(t) ? { settings: settingsApp(t) } : {}),
          ...(isRowT(t) ? { conv: t } : {}),
        };
  return extra && typeof extra === "object" ? { ...base, ...extra } : base;
}

function spSafeCreateTarget(explicitTarget) {
  if (explicitTarget && typeof explicitTarget === "string" && validTarget(explicitTarget) && !isMailT(explicitTarget) && !isLaneT(explicitTarget) && !isRelayT(explicitTarget) && explicitTarget !== "alert" && explicitTarget !== "worklog") {
    return explicitTarget;
  }
  if (typeof current === "string" && current === "chat" && typeof target === "string" && target && (target === MAIN || isProjT(target))) {
    return target;
  }
  return MAIN;
}

function spDispatchAgentBuild(meta, req, arch, reqTarget, attachments) {
  if (!meta || !meta.id) return Promise.resolve();
  const safeTarget = spSafeCreateTarget(reqTarget);
  const archLabel = typeof spArchLabel === "function" ? spArchLabel(arch || meta.archetype || "tracker") : (arch || "tracker");
  const attList = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
  const attNote = attList.length ? `\n첨부 파일: ${attList.join(", ")}` : "";
  const fillPrompt = TX("spaces.create.fill_prompt", { title: meta.title, id: meta.id, arch: archLabel, req: `${req}${attNote}` });
  const body = spMessageBody(fillPrompt, safeTarget, {
    activeSpace: meta.id,
    refs: [{ kind: "space", id: meta.id, label: meta.title || meta.id }],
    ...(attList.length ? { files: attList } : {}),
  });
  return api("/api/message", "POST", body);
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
  if (typeof spMentionRefresh === "function") spMentionRefresh();
  if (typeof updateHints === "function" && typeof ta !== "undefined" && document.activeElement === ta && ta.value.includes("#")) updateHints();
}

function spMentionList() {
  const raw = typeof SP !== "undefined" && SP && Array.isArray(SP.items) && SP.loaded ? SP.items : [...SPC.cache.values()];
  const stamp = s => Date.parse(s.stateUpdatedAt || s.updatedAt || s.createdAt || "") || 0;
  return raw.filter(s => s && s.id).slice().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || stamp(b) - stamp(a));
}

function spMentionPool() {
  if (!SPC.fetching.has("loaded") && !(typeof SP !== "undefined" && SP && SP.loaded)) spChatFetch();
  return spMentionList();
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
  const icName = spArchIcon(meta);
  const failed = !meta && SPC.fail;
  btn.dataset.retry = failed ? "1" : "";
  btn.setAttribute("aria-label", failed ? TX("spaces.card.retry") : TX("spaces.card.open_aria", { title }));
  const updatedAt = meta && (meta.stateUpdatedAt || meta.updatedAt || meta.createdAt);
  const when = meta && (meta.summaryLine || meta.description) && updatedAt ? spRelTime(updatedAt) : "";
  clear(btn).append(
    el("span", { class: "sp-cc-ic", "aria-hidden": "true", ...(meta && meta.archetype ? { "data-arch": meta.archetype } : {}) }, icon(icName)),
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

function spConvertNode(text, existingSpaces) {
  if (SPC.sideId && String(SPC.sideId).trim()) return null;
  if (Array.isArray(existingSpaces) && existingSpaces.length) return null;
  const raw = String(text ?? "").trim();
  if (raw.length < 280) return null;
  let codeLen = 0;
  const plain = raw.replace(SP_CODE_FENCE_RE, m => {
    codeLen += m.length;
    return "\n";
  });
  if (codeLen / raw.length > 0.4 || SP_CODE_LOG_RE.test(raw) || SP_WORK_REPORT_RE.test(raw)) return null;
  let tableRows = 0;
  let listItems = 0;
  let headings = 0;
  for (const line of plain.split(/\r?\n/)) {
    if (/^\s*\|.+\|\s*$/.test(line)) tableRows++;
    if (/^\s*(?:[-*\u2022]\s+|\[\s*[xX ]?\s*\]\s+|\d+[.)]\s+)\S/.test(line)) listItems++;
    if (/^\s*#{1,3}\s+\S/.test(line)) headings++;
  }
  if (tableRows < 2 && listItems < 3 && headings < 2) return null;
  return el(
    "div",
    { class: "sp-open-as-row" },
    el(
      "button",
      {
        class: "sp-open-as-btn",
        type: "button",
        onclick: ev => {
          const btn = ev.currentTarget;
          loadChunk("spaces").then(
            () => typeof spConvertOpen === "function" && spConvertOpen(raw, btn),
            e => toast((e && e.message) || TX("spaces.detail_failed"), true),
          );
        },
      },
      icon("spaces"),
      el("span", { text: TX("spaces.chat.open_as_space") }),
    ),
  );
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

function spPromoClear() {
  SPC.promo = null;
  SPC.promoTarget = "";
  const bar = $("#sp-promo");
  if (bar) { bar.hidden = true; clear(bar); }
}

function spPromoRender() {
  const bar = $("#sp-promo");
  if (!bar) return;
  const p = SPC.promo;
  if (!p || p.confidence !== "high" || current !== "chat" || SPC.promoTarget !== target || isMailT(target)) {
    bar.hidden = true;
    clear(bar);
    return;
  }
  loadChunk("spaces").then(
    () => typeof spPromoMount === "function" && SPC.promo === p && spPromoMount(bar, p, spPromoClear),
    err => { void err; },
  );
}

function spProactiveLoad(conv) {
  SPC.timer = 0;
  if (document.hidden || current !== "chat" || conv !== target || isMailT(conv)) return;
  api(`/api/spaces/proactive?target=${enc(conv)}`)
    .then(r => {
      SPC.followups = Array.isArray(r.followups) ? r.followups : [];
      if (conv === target && current === "chat" && !isMailT(conv)) {
        SPC.promo = r.promotion && r.promotion.key && r.promotion.confidence === "high" ? r.promotion : null;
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
      if (typeof updateHints === "function" && typeof ta !== "undefined" && document.activeElement === ta && ta.value.includes("#")) updateHints();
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
    }
  } else if (e.kind === "space_converged") {
    const cid = e.id || e.spaceId || "";
    if (cid) {
      const cur = SPC.cache.get(cid);
      if (cur && typeof e.pendingCount === "number") {
        SPC.cache.set(cid, { ...cur, pendingConvergeCount: e.pendingCount });
        spChatPaintCards();
      }
    }
  } else if (e.kind === "space_action") {
    if (e.summary) toast(TX("spaces.action.done", { summary: e.summary }));
  }
  if (typeof spLive === "function") spLive(e);
  if (typeof spSideLive === "function") spSideLive(e);
}
