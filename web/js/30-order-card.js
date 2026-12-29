const ORD_UI = new WeakMap();

function ordToastOk(msg) { toast(msg); }
function ordToastErr(msg) { toast(msg, true); }

function ordSafeHttp(url) {
  if (typeof url !== "string") return "";
  const u = url.trim();
  return /^https?:\/\/[^\s]+$/i.test(u) ? u : "";
}

function ordSafeFile(url) {
  if (typeof url !== "string") return "";
  const u = url.trim();
  return u.startsWith("/api/file") ? u : "";
}

function ordKindText(kind) {
  if (kind === "booking") return TX("order.kind.booking");
  if (kind === "order") return TX("order.kind.order");
  return TX("order.kind.inquiry");
}

function ordStatusInfo(status) {
  if (status === "preparing") return { label: TX("order.status.preparing"), tone: "run" };
  if (status === "awaiting_approval") return { label: TX("order.status.awaiting_approval"), tone: "warn" };
  if (status === "approved") return { label: TX("order.status.approved"), tone: "ok" };
  if (status === "blocked") return { label: TX("order.status.blocked"), tone: "warn" };
  if (status === "handoff") return { label: TX("order.status.handoff"), tone: "warn" };
  if (status === "completed") return { label: TX("order.status.completed"), tone: "ok" };
  if (status === "rejected") return { label: TX("order.status.rejected"), tone: "muted" };
  if (status === "failed") return { label: TX("order.status.failed"), tone: "err" };
  if (status === "expired") return { label: TX("order.status.expired"), tone: "muted" };
  return { label: TX("order.status.preparing"), tone: "run" };
}

function ordBlockKindLabel(kind) {
  if (kind === "captcha") return TX("order.block.kind_captcha");
  if (kind === "login") return TX("order.block.kind_login");
  if (kind === "2fa") return TX("order.block.kind_2fa");
  if (kind === "waf") return TX("order.block.kind_waf");
  if (kind === "app_only") return TX("order.block.kind_app_only");
  if (kind === "dom_changed") return TX("order.block.kind_dom_changed");
  if (kind === "sold_out") return TX("order.block.kind_sold_out");
  if (kind === "timeout") return TX("order.block.kind_timeout");
  return TX("order.block.kind_generic");
}

function ordMoney(amount, currency) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "";
  const cur = (currency || "KRW").toUpperCase();
  const loc = typeof TX_LOCALE === "string" ? TX_LOCALE : "ko-KR";
  try {
    const frac = cur === "KRW" || cur === "JPY" ? 0 : 2;
    return new Intl.NumberFormat(loc, { style: "currency", currency: cur, maximumFractionDigits: frac }).format(amount);
  } catch {
    return `${amount.toLocaleString(loc)} ${cur}`;
  }
}

function ordOpenShot(url, label) {
  if (!url) return;
  if (typeof openLightbox === "function") {
    openLightbox(url, label || "");
    return;
  }
  if (typeof lightbox === "function") {
    try {
      const p = new URL(url, location.origin).searchParams.get("path");
      if (p) { lightbox(p, label || ""); return; }
    } catch (e) { console.warn(e); }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function ordHostState(host, opts) {
  let st = ORD_UI.get(host);
  if (!st) {
    st = { opts: opts || {}, revising: false, noteDraft: "", refDraft: "", busy: false };
    ORD_UI.set(host, st);
  } else if (opts) {
    st.opts = opts;
  }
  return st;
}

function ordHeaderNode(order) {
  const m = order.merchant || {};
  const mUrl = ordSafeHttp(m.url);
  const mName = m.name || m.domain || "";
  const merchantEl = mUrl
    ? el("a", { class: "ord-merch ord-link", href: mUrl, target: "_blank", rel: "noopener noreferrer" },
        el("span", { class: "ord-merch-n", text: mName || mUrl }),
        icon("open", "ord-ext-ic"))
    : el("span", { class: "ord-merch" }, el("span", { class: "ord-merch-n", text: mName }));
  const subParts = [m.category, m.domain].filter(Boolean);
  const st = ordStatusInfo(order.status);
  return el("div", { class: "ord-hd" },
    el("div", { class: "ord-hd-l" },
      el("span", { class: `ord-kind ord-kind-${order.kind || "inquiry"}`, text: ordKindText(order.kind) }),
      merchantEl,
      subParts.length ? el("span", { class: "ord-meta", text: subParts.join(" · ") }) : null,
      order.revision > 1 ? el("span", { class: "ord-rev", text: TX("order.rev", { n: order.revision }) }) : null),
    el("span", { class: `ord-st ord-st-${st.tone}`, role: "status" },
      el("span", { class: "ord-st-dot" }),
      st.label));
}

function ordDateText(ymd) {
  const s = String(ymd || "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return s;
  const d = new Date(`${s}T00:00:00+09:00`);
  if (isNaN(d)) return s;
  const loc = typeof TX_LOCALE === "string" ? TX_LOCALE : "ko-KR";
  const nowY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric" }).format(Date.now());
  const opts = nowY === m[1]
    ? { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short" }
    : { timeZone: "Asia/Seoul", year: "numeric", month: "long", day: "numeric", weekday: "short" };
  return new Intl.DateTimeFormat(loc, opts).format(d);
}

function ordScheduleNode(schedule) {
  if (!schedule || typeof schedule !== "object") return null;
  const pills = [];
  if (schedule.date) {
    const start = ordDateText(schedule.date);
    const dText = schedule.endDate ? `${start} ~ ${ordDateText(schedule.endDate)}` : start;
    pills.push(el("span", { class: "ord-pill", text: dText }));
  }
  if (schedule.time) pills.push(el("span", { class: "ord-pill", text: schedule.time }));
  if (typeof schedule.partySize === "number" && schedule.partySize > 0) {
    pills.push(el("span", { class: "ord-pill", text: TX("order.sched.party", { n: schedule.partySize }) }));
  }
  if (schedule.location) pills.push(el("span", { class: "ord-pill", text: schedule.location }));
  return pills.length ? el("div", { class: "ord-sched" }, ...pills) : null;
}

function ordItemsNode(order) {
  const items = Array.isArray(order.items) ? order.items : [];
  const hasTotal = typeof order.totalAmount === "number" && Number.isFinite(order.totalAmount);
  if (!items.length && !hasTotal && !order.paymentRequired && !order.paymentMethodHint) return null;
  const rows = items.map(it => {
    const sub = [it.option, it.note].filter(Boolean).join(" · ");
    const qty = typeof it.qty === "number" && it.qty > 0 ? TX("order.item.qty", { n: it.qty }) : "";
    const price = typeof it.price === "number" ? ordMoney(it.price, order.currency) : "";
    return el("div", { class: "ord-item" },
      el("div", { class: "ord-item-l" },
        el("div", { class: "ord-item-n", text: it.name || "" }),
        sub ? el("div", { class: "ord-item-s", text: sub }) : null),
      (qty || price) ? el("div", { class: "ord-item-r" },
        qty ? el("span", { class: "ord-item-q", text: qty }) : null,
        price ? el("span", { class: "ord-item-p", text: price }) : null) : null);
  });
  const payText = order.paymentRequired
    ? (order.paymentMethodHint || TX("order.pay.required"))
    : (order.paymentMethodHint || TX("order.pay.none"));
  const totalRow = (hasTotal || order.paymentRequired || order.paymentMethodHint)
    ? el("div", { class: "ord-total" },
        el("div", { class: "ord-total-l" },
          el("span", { class: "ord-total-k", text: TX("order.total") }),
          el("span", { class: `ord-pay${order.paymentRequired ? " is-req" : ""}`, text: payText })),
        hasTotal ? el("strong", { class: "ord-total-v", text: ordMoney(order.totalAmount, order.currency) }) : null)
    : null;
  return el("div", { class: "ord-bill" },
    rows.length ? el("div", { class: "ord-items" }, ...rows) : null,
    totalRow);
}

function ordPolicyNode(order) {
  const warn = order.status === "awaiting_approval";
  const text = (order.cancelPolicy || "").trim() || TX("order.policy.none");
  return el("div", { class: `ord-policy${warn ? " is-warn" : ""}` },
    el("div", { class: "ord-policy-hd" },
      icon("info", "ord-policy-ic"),
      el("span", { text: TX("order.policy.label") })),
    el("div", { class: "ord-policy-tx", text }));
}

function ordExtraNode(order) {
  const assumptions = Array.isArray(order.assumptions) ? order.assumptions.filter(Boolean) : [];
  const notes = (order.notes || "").trim();
  const ownerNote = (order.ownerNote || "").trim();
  if (!assumptions.length && !notes && !ownerNote) return null;
  return el("div", { class: "ord-extra" },
    assumptions.length ? el("div", { class: "ord-sec" },
      el("div", { class: "ord-sec-k", text: TX("order.assumptions") }),
      el("ul", { class: "ord-ul" }, ...assumptions.map(a => el("li", { text: a })))) : null,
    notes ? el("div", { class: "ord-sec" },
      el("div", { class: "ord-sec-k", text: TX("order.notes") }),
      el("div", { class: "ord-sec-v", text: notes })) : null,
    ownerNote ? el("div", { class: "ord-sec ord-owner-note" },
      el("div", { class: "ord-sec-k", text: TX("order.owner_note") }),
      el("div", { class: "ord-sec-v", text: ownerNote })) : null);
}

function ordStepsNode(order) {
  const steps = Array.isArray(order.steps) ? order.steps : [];
  if (!steps.length) return null;
  const items = steps.map(s => {
    const tone = s.status === "done" || s.status === "run" || s.status === "warn" || s.status === "fail" ? s.status : "done";
    const shot = ordSafeFile(s.screenshotUrl);
    const when = s.at ? (typeof rcWhen === "function" ? rcWhen(s.at) : typeof kstHM === "function" ? kstHM(s.at) : "") : "";
    return el("div", { class: `ord-step ord-step-${tone}` },
      el("span", { class: "ord-step-dot" }),
      el("div", { class: "ord-step-body" },
        el("div", { class: "ord-step-top" },
          el("span", { class: "ord-step-lbl", text: s.label || "" }),
          when ? el("span", { class: "ord-step-at", text: when }) : null),
        s.detail ? el("div", { class: "ord-step-det", text: s.detail }) : null,
        shot ? el("button", { class: "ord-shot", type: "button", "aria-label": TX("order.steps.shot"), onclick: () => ordOpenShot(shot, s.label || "") },
          el("img", { class: "ord-shot-img", src: shot, alt: s.label || TX("order.steps.shot"), loading: "lazy", decoding: "async" }),
          el("span", { class: "ord-shot-cap", text: TX("order.steps.shot") })) : null));
  });
  return el("div", { class: "ord-steps" },
    el("div", { class: "ord-sec-k", text: TX("order.steps.title") }),
    el("div", { class: "ord-tl" }, ...items));
}

function ordCompletedNode(order) {
  if (order.status !== "completed") return null;
  return el("div", { class: "ord-done", role: "status" },
    icon("checkCircle", "ord-done-ic"),
    el("div", { class: "ord-done-tx" },
      el("strong", { text: TX("order.done.title") }),
      order.confirmationRef ? el("span", { class: "ord-ref", text: TX("order.done.ref", { ref: order.confirmationRef }) }) : null));
}

function ordBlockedNode(host, order, st) {
  if (order.status !== "blocked") return null;
  const openUrl = ordSafeHttp(order.asideTabUrl) || ordSafeHttp(order.merchant && order.merchant.url);
  const reason = (order.blockReason || "").trim() || TX("order.block.default");
  const canResume = order.blockKind !== "app_only" && order.blockKind !== "sold_out";
  const runResume = async () => {
    if (st.busy) return;
    st.busy = true;
    orderRenderCard(host, order, st.opts);
    try {
      const res = await api(`/api/orders/${enc(order.id)}/resume`, "POST", {});
      st.busy = false;
      if (res && orderHasCard(res.order)) orderLiveUpdate(res.order);
      else orderRenderCard(host, ordStubGet(order.id) || order, st.opts);
      ordToastOk(TX("order.toast.resumed"));
    } catch (err) {
      st.busy = false;
      orderRenderCard(host, ordStubGet(order.id) || order, st.opts);
      ordToastErr((err && err.message) || TX("order.err.request"));
    }
  };
  const runDecide = async (action, toastMsg) => {
    if (st.busy) return;
    st.busy = true;
    orderRenderCard(host, order, st.opts);
    try {
      const res = await api(`/api/orders/${enc(order.id)}/decide`, "POST", { action });
      st.busy = false;
      const next = res && orderHasCard(res.order) ? { ...res.order } : null;
      const handoffUrl = ordSafeHttp(res && res.handoffUrl);
      if (next && handoffUrl && !next.asideTabUrl) next.asideTabUrl = handoffUrl;
      if (next) orderLiveUpdate(next);
      else orderRenderCard(host, ordStubGet(order.id) || order, st.opts);
      ordToastOk(toastMsg);
    } catch (err) {
      st.busy = false;
      orderRenderCard(host, ordStubGet(order.id) || order, st.opts);
      ordToastErr((err && err.message) || TX("order.err.request"));
    }
  };
  return el("div", { class: "ord-blocked is-warn", role: "status" },
    el("div", { class: "ord-blocked-hd" },
      icon("info", "ord-policy-ic"),
      el("span", { class: "ord-block-kind", text: ordBlockKindLabel(order.blockKind) })),
    el("div", { class: "ord-blocked-tx", text: reason }),
    el("div", { class: "ord-block-acts" },
      openUrl ? el("a", { class: "btn tonal sm ord-block-open", href: openUrl, target: "_blank", rel: "noopener noreferrer" },
        icon("open", "ord-btn-ic"),
        TX("order.block.open")) : null,
      canResume ? el("button", { class: "btn sm ord-act-resume", type: "button", disabled: st.busy, text: TX("order.block.resume"), onclick: runResume }) : null,
      el("button", { class: "btn tonal sm ord-act-manual", type: "button", disabled: st.busy, text: TX("order.block.manual"), onclick: () => runDecide("handoff", TX("order.toast.handoff")) }),
      el("button", { class: "btn danger sm", type: "button", disabled: st.busy, text: TX("order.act.reject"), onclick: () => runDecide("reject", TX("order.toast.rejected")) })));
}

function ordHandoffNode(host, order, st) {
  if (order.status !== "handoff") return null;
  const openUrl = ordSafeHttp(order.asideTabUrl) || ordSafeHttp(order.merchant && order.merchant.url);
  const reason = (order.handoffReason || "").trim() || TX("order.handoff.default");
  const refInput = el("input", {
    class: "fi ord-in",
    type: "text",
    value: st.refDraft,
    placeholder: TX("order.handoff.ref_ph"),
    disabled: st.busy,
    oninput: ev => { st.refDraft = ev.target.value; },
  });
  const submitComplete = async () => {
    if (st.busy) return;
    st.busy = true;
    orderRenderCard(host, order, st.opts);
    try {
      const ref = st.refDraft.trim();
      const body = ref ? { confirmationRef: ref } : {};
      const res = await api(`/api/orders/${enc(order.id)}/complete`, "POST", body);
      st.refDraft = "";
      st.busy = false;
      if (res && orderHasCard(res.order)) orderLiveUpdate(res.order);
      ordToastOk(TX("order.toast.completed"));
    } catch (err) {
      st.busy = false;
      orderRenderCard(host, ordStubGet(order.id) || order, st.opts);
      ordToastErr((err && err.message) || TX("order.err.request"));
    }
  };
  return el("div", { class: "ord-handoff" },
    el("div", { class: "ord-handoff-tx", text: reason }),
    openUrl ? el("a", { class: "btn sm ord-handoff-open", href: openUrl, target: "_blank", rel: "noopener noreferrer" },
      icon("open", "ord-btn-ic"),
      TX("order.handoff.open")) : null,
    el("div", { class: "ord-handoff-form" },
      refInput,
      el("button", { class: "btn tonal sm", type: "button", disabled: st.busy, text: TX("order.handoff.complete"), onclick: submitComplete })));
}

function ordActionsNode(host, order, st) {
  if (order.status !== "awaiting_approval") return null;
  const sendDecision = async (action, note) => {
    if (st.busy) return;
    st.busy = true;
    orderRenderCard(host, order, st.opts);
    try {
      const body = { action, expectedHash: order.approvalHash };
      if (note) body.note = note;
      const res = await api(`/api/orders/${enc(order.id)}/decide`, "POST", body);
      st.busy = false;
      st.revising = false;
      st.noteDraft = "";
      const next = res && orderHasCard(res.order) ? { ...res.order } : null;
      const handoffUrl = ordSafeHttp(res && res.handoffUrl);
      if (next && handoffUrl && !next.asideTabUrl) next.asideTabUrl = handoffUrl;
      if (next) orderLiveUpdate(next);
      if (action === "approve") {
        if (handoffUrl && (order.paymentRequired || (next && next.paymentRequired))) {
          window.open(handoffUrl, "_blank", "noopener,noreferrer");
        }
        ordToastOk(next && next.status === "handoff" ? TX("order.toast.handoff") : TX("order.toast.approved"));
      } else if (action === "revise") {
        ordToastOk(TX("order.toast.revised"));
      } else {
        ordToastOk(TX("order.toast.rejected"));
      }
    } catch (err) {
      st.busy = false;
      if (err && err.status === 409) {
        try {
          const fresh = await api(`/api/orders/${enc(order.id)}`, "GET");
          if (fresh && orderHasCard(fresh.order)) orderLiveUpdate(fresh.order);
        } catch (refreshErr) { console.warn(refreshErr); }
        ordToastErr(TX("order.err.changed"));
        return;
      }
      orderRenderCard(host, ordStubGet(order.id) || order, st.opts);
      ordToastErr((err && err.message) || TX("order.err.request"));
    }
  };

  const approveLabel = order.paymentRequired ? TX("order.act.approve_pay") : TX("order.act.approve_book");
  const reviseRow = st.revising
    ? (() => {
        const input = el("input", {
          class: "fi ord-in",
          type: "text",
          value: st.noteDraft,
          placeholder: TX("order.revise.ph"),
          disabled: st.busy,
          oninput: ev => { st.noteDraft = ev.target.value; },
          onkeydown: ev => {
            if (ev.key === "Enter") {
              ev.preventDefault();
              const val = st.noteDraft.trim();
              if (!val) { ordToastErr(TX("order.err.note_empty")); return; }
              sendDecision("revise", val);
            }
          },
        });
        return el("div", { class: "ord-revise" },
          input,
          el("div", { class: "ord-revise-acts" },
            el("button", { class: "btn sm", type: "button", disabled: st.busy, text: TX("order.revise.send"), onclick: () => {
              const val = st.noteDraft.trim();
              if (!val) { input.focus(); ordToastErr(TX("order.err.note_empty")); return; }
              sendDecision("revise", val);
            } }),
            el("button", { class: "btn text sm", type: "button", disabled: st.busy, text: TX("order.revise.cancel"), onclick: () => {
              st.revising = false;
              orderRenderCard(host, order, st.opts);
            } })));
      })()
    : null;

  return el("div", { class: "ord-act-wrap" },
    el("div", { class: "ord-acts" },
      el("button", { class: st.revising ? "btn tonal sm ord-act-pri" : "btn sm ord-act-pri", type: "button", disabled: st.busy, text: approveLabel, onclick: () => sendDecision("approve") }),
      el("button", { class: "btn tonal sm", type: "button", disabled: st.busy, text: TX("order.act.revise"), onclick: () => {
        st.revising = !st.revising;
        orderRenderCard(host, order, st.opts);
      } }),
      el("button", { class: "btn danger sm", type: "button", disabled: st.busy, text: TX("order.act.reject"), onclick: () => sendDecision("reject") })),
    reviseRow);
}

function orderRenderCard(host, initialOrder, opts) {
  if (!host || !orderHasCard(initialOrder)) return;
  const st = ordHostState(host, opts);
  ordStubSet(initialOrder);
  host.dataset.ordId = initialOrder.id;
  if (initialOrder.status !== "awaiting_approval") st.revising = false;
  const flat = !!(st.opts && (st.opts.inHub || st.opts.inSheet));
  host.classList.toggle("ord-flat", flat);
  const card = el("div", { class: `ord-card ord-state-${initialOrder.status || "preparing"}`, "data-ord-status": initialOrder.status || "" },
    ordHeaderNode(initialOrder),
    el("div", { class: "ord-body" },
      initialOrder.title ? el("div", { class: "ord-title", text: initialOrder.title }) : null,
      ordScheduleNode(initialOrder.schedule),
      ordItemsNode(initialOrder),
      ordPolicyNode(initialOrder),
      ordExtraNode(initialOrder),
      ordStepsNode(initialOrder),
      ordCompletedNode(initialOrder),
      ordBlockedNode(host, initialOrder, st),
      ordHandoffNode(host, initialOrder, st),
      ordActionsNode(host, initialOrder, st)));
  clear(host).append(card);
}

function orderLiveUpdate(order) {
  if (!orderHasCard(order)) return;
  ordStubSet(order);
  const hosts = document.querySelectorAll(".ord-host[data-ord-id]");
  for (const host of hosts) {
    if (host.dataset.ordId !== order.id) continue;
    const st = ORD_UI.get(host);
    orderRenderCard(host, order, st ? st.opts : {});
  }
}
