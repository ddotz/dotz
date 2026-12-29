function ledgerHasItems(data) {
  return !!(data && Array.isArray(data.items) && data.items.length > 0);
}

function ledgerNoticeSub(n, fallback) {
  if (!n || n.nk !== "ledger" || !ledgerHasItems(n.ledger)) return fallback;
  const left = ledgerOpenCount(n.ledger);
  return left ? TX("notice.ledger.left", { n: left }) : TX("notice.ledger.all_done");
}

function ledgerDetailEyebrow(n) {
  if (n && (n.nk === "ledger" || ledgerHasItems(n.ledger))) {
    return el("span", { class: "fs-ey", text: TX("notice.ledger.title") });
  }
  if (n && (n.nk === "order" || (typeof orderHasCard === "function" && orderHasCard(n.order)))) {
    const st = n.order && n.order.status;
    if (st === "failed" || n.tone === "fail") return el("span", { class: "fs-ey err", text: TX("conv.nt.problem") });
    const k = n.order && n.order.kind;
    const label = k === "booking" ? TX("order.kind.booking") : k === "inquiry" ? TX("order.kind.inquiry") : TX("order.kind.order");
    const tone = st === "completed" || n.tone === "done" ? " done" : (st === "awaiting_approval" || st === "handoff" || st === "blocked" || n.tone === "wait" ? " warn" : "");
    return el("span", { class: `fs-ey${tone}`, text: label });
  }
  return el("span", { class: "fs-ey err", text: TX("conv.nt.problem") });
}

function ledgerDetailNodes(n, fallback) {
  return ledgerHasItems(n && n.ledger) ? [ledgerCardNode(n.ledger, { notice: n, inSheet: true })] : fallback(n);
}

function ledgerActionable(items) {
  return items.filter(it => it && it.kind !== "waiting");
}

function ledgerOpenCount(data) {
  if (!ledgerHasItems(data)) return 0;
  return ledgerActionable(data.items).filter(it => !it.state).length;
}

function ledgerSig(data) {
  if (!ledgerHasItems(data)) return "";
  return data.items.map(it => `${it.kind}:${it.id || it.key || it.count || ""}:${it.state || ""}`).join("|");
}

function ledgerSyncNoticeItems(match) {
  if (typeof NT === "undefined" || !Array.isArray(NT.items)) return;
  let touched = false;
  for (const n of NT.items) {
    if (!n || !ledgerHasItems(n.ledger)) continue;
    let hit = false;
    for (const it of n.ledger.items) {
      if (match.kind === "ledger" && (it.kind === "due" || it.kind === "overdue" || it.kind === "tomorrow") && it.id === match.id) {
        it.state = match.state;
        hit = true;
      } else if (match.kind === "stalled" && it.kind === "stalled" && it.key === match.key && (match.line === undefined || it.line === match.line)) {
        it.state = match.state;
        hit = true;
      }
    }
    if (!hit) continue;
    touched = true;
    const act = ledgerActionable(n.ledger.items);
    if (act.length > 0 && act.every(it => !!it.state)) n.read = true;
  }
  if (touched) {
    if (typeof ntPaint === "function") ntPaint();
    if (typeof homeSoon === "function") homeSoon();
  }
}

function ledgerOpenApprovals() {
  if (typeof ntSheetClose === "function") ntSheetClose(false);
  if (typeof hubSetFilter === "function") hubSetFilter("approval");
  if (typeof current === "string" && current !== "home") go("home");
  else if (typeof hubRepaint === "function") hubRepaint(true);
}

function ledgerOpenChannel(key) {
  if (!key) return;
  if (typeof ntSheetClose === "function") ntSheetClose(false);
  if (typeof go === "function") go("chat", key);
}

function ledgerKindLabel(kind) {
  if (kind === "overdue") return TX("notice.ledger.overdue");
  if (kind === "due") return TX("notice.ledger.due");
  if (kind === "tomorrow") return TX("notice.ledger.tomorrow");
  if (kind === "stalled") return TX("notice.ledger.stalled");
  return TX("notice.ledger.waiting");
}

function ledgerStateLabel(state) {
  if (state === "done") return TX("notice.ledger.st_done");
  if (state === "cancelled") return TX("notice.ledger.st_cancelled");
  return TX("notice.ledger.st_cleared");
}

function ledgerDueLabel(due) {
  const s = String(due || "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return s;
  const d = new Date(`${s}T00:00:00+09:00`);
  if (isNaN(d)) return s;
  const loc = typeof TX_LOCALE === "string" ? TX_LOCALE : "ko-KR";
  const nowY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric" }).format(Date.now());
  const opts = nowY === m[1]
    ? { timeZone: "Asia/Seoul", month: "long", day: "numeric" }
    : { timeZone: "Asia/Seoul", year: "numeric", month: "long", day: "numeric" };
  return new Intl.DateTimeFormat(loc, opts).format(d);
}

function ledgerDotTone(it) {
  if (it.state) return it.state === "done" ? "ok" : "";
  if (it.kind === "overdue") return "err";
  if (it.kind === "due" || it.kind === "stalled" || it.kind === "waiting") return "warn";
  return "";
}

function ledgerCardNode(data, opts = {}) {
  const flat = !!(opts.inHub || opts.inSheet);
  const host = el("div", { class: flat ? "lg-wrap lg-flat" : "lg-wrap lg-card", "data-lg-date": data.date || "" });
  const busy = new Set();

  async function actLedger(it, action, key, btn) {
    if (busy.has(key)) return;
    busy.add(key);
    const undo = typeof pressWait === "function" ? pressWait(btn) : () => {};
    const nextState = action === "done" ? "done" : "cancelled";
    let settled = false;
    try {
      await api(`/api/ledger/${enc(it.id)}/${action}`, "POST", {});
      settled = true;
    } catch (err) {
      if (err && err.status === 409) {
        settled = true;
      } else {
        undo();
        toast((err && err.message) || TX("notice.err.request"), true);
      }
    } finally {
      busy.delete(key);
    }
    if (!settled) return;
    it.state = nextState;
    ledgerSyncNoticeItems({ kind: "ledger", id: it.id, state: nextState });
    paint();
    toast(action === "done" ? TX("notice.ledger.toast_done") : TX("notice.ledger.toast_cancelled"));
    const act = ledgerActionable(data.items);
    if (act.length > 0 && act.every(x => !!x.state) && typeof opts.onAllDone === "function") opts.onAllDone();
  }

  async function actClearStalled(it, key, btn) {
    if (busy.has(key) || !it.key) return;
    busy.add(key);
    const undo = typeof pressWait === "function" ? pressWait(btn) : () => {};
    let settled = false;
    try {
      await api("/api/ledger/stalled/clear", "POST", { key: it.key, ...(it.line ? { line: it.line } : {}) });
      settled = true;
    } catch (err) {
      undo();
      toast((err && err.message) || TX("notice.err.request"), true);
    } finally {
      busy.delete(key);
    }
    if (!settled) return;
    it.state = "cleared";
    ledgerSyncNoticeItems({ kind: "stalled", key: it.key, line: it.line, state: "cleared" });
    paint();
    toast(TX("notice.ledger.toast_cleared"));
    const act = ledgerActionable(data.items);
    if (act.length > 0 && act.every(x => !!x.state) && typeof opts.onAllDone === "function") opts.onAllDone();
  }

  function rowNode(it, idx) {
    const rk = `${it.kind}:${it.id || it.key || idx}`;
    const isBusy = busy.has(rk);
    const resolved = !!it.state;
    const dotLabel = resolved ? ledgerStateLabel(it.state) : ledgerKindLabel(it.kind);
    let titleText = "";
    let metaParts = [];
    const actions = [];

    if (it.kind === "due" || it.kind === "overdue" || it.kind === "tomorrow") {
      titleText = it.title || "";
      metaParts = [ledgerKindLabel(it.kind), it.due ? ledgerDueLabel(it.due) : "", it.next || ""].filter(Boolean);
      if (!resolved && it.id) {
        actions.push(
          el("button", { class: "btn tonal inrow lg-btn", type: "button", disabled: isBusy, "data-act": "done", text: TX("notice.ledger.done"), onclick: ev => actLedger(it, "done", rk, ev.currentTarget) }),
          el("button", { class: "btn text inrow lg-btn", type: "button", disabled: isBusy, "data-act": "cancel", text: TX("notice.ledger.drop"), onclick: ev => actLedger(it, "cancel", rk, ev.currentTarget) }),
        );
      }
    } else if (it.kind === "stalled") {
      const resolvedKey = it.key && typeof targetName === "function" ? targetName(it.key) : "";
      const safeFallback = resolvedKey && !/^(?:lane|ch|th):/.test(resolvedKey) ? resolvedKey : "";
      titleText = it.project || safeFallback || ledgerKindLabel("stalled");
      metaParts = [it.line || "", it.days > 0 ? TX("notice.ledger.days", { n: it.days }) : ""].filter(Boolean);
      if (!resolved) {
        if (it.key) {
          actions.push(
            el("button", { class: "btn tonal inrow lg-btn", type: "button", disabled: isBusy, "data-act": "open", text: TX("notice.ledger.open_channel"), onclick: () => ledgerOpenChannel(it.key) }),
            el("button", { class: "btn text inrow lg-btn", type: "button", disabled: isBusy, "data-act": "clear", text: TX("notice.ledger.clear"), onclick: ev => actClearStalled(it, rk, ev.currentTarget) }),
          );
        }
      }
    } else if (it.kind === "waiting") {
      titleText = TX("notice.ledger.waiting_title", { n: Number(it.count || 0) });
      actions.push(
        el("button", { class: "btn tonal inrow lg-btn", type: "button", "data-act": "approvals", text: TX("notice.ledger.open_approvals"), onclick: ledgerOpenApprovals }),
      );
    }

    return el("div", { class: `lg-row${resolved ? " is-done" : ""}`, "data-kind": it.kind, "data-state": it.state || "open" },
      el("span", { class: "lg-lead" }, el("span", { class: `dot ${ledgerDotTone(it)}`, role: "img", "aria-label": dotLabel })),
      el("div", { class: "lg-main" },
        el("div", { class: "lg-t", text: titleText }),
        metaParts.length ? el("div", { class: "lg-m", text: metaParts.join(" · ") }) : null),
      resolved
        ? el("span", { class: "lg-st", text: ledgerStateLabel(it.state) })
        : actions.length ? el("div", { class: "lg-acts" }, ...actions) : null);
  }

  function paint() {
    const act = ledgerActionable(data.items);
    const left = act.filter(it => !it.state).length;
    const allDone = act.length > 0 && left === 0;
    const head = flat
      ? null
      : el("div", { class: "lg-hd" },
          el("span", { class: "lg-hd-t", text: TX("notice.ledger.title") }),
          act.length ? el("span", { class: "lg-hd-n", text: allDone ? TX("notice.ledger.st_done") : TX("notice.ledger.left", { n: left }) }) : null);
    const doneBanner = allDone ? el("div", { class: "lg-done-bar", role: "status", text: TX("notice.ledger.all_done") }) : null;
    const list = el("div", { class: "lg-list" }, ...data.items.map(rowNode));
    clear(host).append(...[head, doneBanner, list].filter(Boolean));
  }

  paint();
  return host;
}
