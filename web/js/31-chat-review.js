/* ---------- chat review (Stitch v2): desktop inline approval card + mobile collapsible review sheet ---------- */
// Mounted inside #v-chat (aside#chat-review-pane on desktop >= 1100px) and inside #composer right above #send
// (div#chat-review-sheet on mobile < 1100px). Driven by raItems("waiting") and wired to raAct / orgLoad / rqMailOriginal.
const CRV = {
  pane: null,
  sheet: null,
  ref: "",
  tab: "draft",
  collapsed: false,
  held: new Set(),
  toast: "",
  toastT: 0,
  swapT: 0,
  raf: 0,
  sig: "",
  hashes: new Map(),
};

function crvItems() {
  const vc = $("#v-chat");
  if (!vc || vc.hidden || current !== "chat" || convListing() || monCtx || isRelayT(target) || target === "alert" || vc.classList.contains("mail-open") || vc.classList.contains("canvas-open") || vc.classList.contains("in-pane") || vc.classList.contains("pv-on")) return [];
  const raw = typeof raItems === "function" ? [
    ...raItems("attention"),
    ...raItems("waiting"),
    ...raItems().filter(i => Array.isArray(i.can && i.can.sends) && i.can.sends.includes("send-mail") && !(i.send && i.send.state === "sent")),
  ] : [];
  const seen = new Set(), all = [];
  for (const it of raw) {
    if (!it || seen.has(it.ref)) continue;
    seen.add(it.ref);
    all.push(it);
  }
  const matched = target === MAIN ? all : all.filter(it => it.conv === target);
  const bad = it => !!(it.send && (it.send.state === "failed" || it.send.state === "unsure"));
  return [...matched].sort((a, b) => {
    const ba = bad(a) ? 0 : 1, bb = bad(b) ? 0 : 1;
    const ha = CRV.held.has(a.ref) ? 1 : 0, hb = CRV.held.has(b.ref) ? 1 : 0;
    return ba - bb || ha - hb || (b.at || 0) - (a.at || 0);
  });
}

function crvUndoItems() {
  const vc = $("#v-chat");
  if (!vc || vc.hidden || current !== "chat" || convListing() || monCtx || isRelayT(target) || target === "alert" || vc.classList.contains("mail-open") || vc.classList.contains("canvas-open") || vc.classList.contains("in-pane") || vc.classList.contains("pv-on")) return [];
  const raw = typeof raItems === "function" ? raItems().filter(i => i && i.send && i.send.state === "undo") : [];
  return target === MAIN ? raw : raw.filter(it => it.conv === target);
}

function crvUndoNode(undos) {
  return typeof raUndoBarNode === "function" ? raUndoBarNode(undos, "crv-undo") : null;
}

function crvOpenFix(item, opts = {}) {
  if (typeof raFixOpen === "function") raFixOpen(item, opts);
  if (!(typeof raHasVisibleNode === "function" && raHasVisibleNode(item.ref)) && typeof rqSheetOpen === "function" && typeof rqItemRow === "function") rqSheetOpen(rqItemRow(item));
}

function crvAppLabel(item) {
  return item.label || rqAppName(item.app) || TX("common.mail");
}

function crvChannel(item) {
  return rqClean(item.draft.to) || crvAppLabel(item);
}

function crvTitle(item) {
  const who = (item.original && (rqWho(item.original.who) || item.original.who)) || rqRcptName(item.draft.to);
  if (who) return TX("decision.rq.reply_to", { who });
  if (item.draft.subject) return item.draft.subject;
  return TX("chat.crv.kind_reply", { app: crvAppLabel(item) });
}

function crvBodyText(item) {
  const d = item.draft;
  return Array.isArray(d.parts) && d.parts.length > 1 ? d.parts.join("\n\n") : String(d.text || "");
}

function crvEnsureFiles(item, d, refOverride) {
  const ref = refOverride || (d && d.ref);
  if (!ref || item.pc || typeof DRF === "undefined" || typeof drfLoad !== "function") return null;
  const hash = (item.draft && item.draft.hash) || "1", prev = CRV.hashes.get(ref);
  if (prev !== hash) {
    CRV.hashes.set(ref, hash);
    if (prev && typeof drfStale === "function") drfStale(ref);
  }
  const st = DRF.st[ref];
  const should = !refOverride || item.kind === "mail" || item.kind === "webmail" || (Array.isArray(d.attachments) && d.attachments.length > 0);
  if (!st && should) drfLoad(ref).then(() => { CRV.sig = ""; crvSchedule(); }, () => {});
  return DRF.st[ref] || null;
}

function crvAttachList(item) {
  const d = item.draft, st = crvEnsureFiles(item, d, item.ref);
  const live = st && !st.failed && st.tracked !== false && Array.isArray(st.files);
  const list = live ? st.files : Array.isArray(d.attachments) ? d.attachments : [];
  return list.map((f, at) => ({
    at,
    name: String(f.name || ""),
    size: typeof f.size === "number" ? (typeof mailSize === "function" ? mailSize(f.size) : "") : String(f.size || ""),
    ...(typeof f.bytes === "number" ? { bytes: f.bytes } : typeof f.size === "number" ? { bytes: f.size } : {}),
  })).filter(f => f.name);
}

function crvCanEditFiles(item) {
  if (!item || item.pc || !(item.kind === "mail" || item.kind === "webmail") || !(item.can && item.can.edit)) return false;
  if (item.send && item.send.state !== "failed" && !item.send.slow) return false;
  const st = typeof DRF !== "undefined" ? DRF.st[item.ref] : null;
  return !!st && !st.failed && st.tracked !== false && !!st.editable;
}

async function crvRemoveAtt(item, f) {
  if (!item || RA.busy.has(item.ref)) return;
  const rem = { at: f.at, name: f.name, ...(typeof f.bytes === "number" ? { size: f.bytes } : {}) };
  const args = { files: { remove: [rem] }, ...(item.draft && item.draft.hash ? { hash: item.draft.hash } : {}) };
  const ok = await raAct(item, "edit", args);
  if (ok) {
    if (typeof drForget === "function") drForget(item.ref);
    CRV.hashes.delete(item.ref);
    CRV.sig = "";
    crvSync();
  } else {
    const fail = RA.fail.get(item.ref);
    if (fail && fail.text) toast(fail.why ? `${fail.text} · ${fail.why}` : fail.text, true);
  }
}

function crvOrigInfo(item) {
  const s = orgSt(item.ref);
  const canLoad = !item.pc && (item.kind === "mail" || item.kind === "webmail" || item.kind === "comment");
  const fbObj = item.original && (item.original.who || item.original.text) ? item.original : rqMailOriginal(item.draft, item.conv);
  const fbText = (fbObj && fbObj.text) || (item.draft && item.draft.origin && item.draft.origin.text) || "";
  const fbWho = (fbObj && fbObj.who) || "";
  if (s.load === "ok" && s.data) {
    const m = s.data;
    if (m.kind === "comment") {
      return {
        sender: [m.author || fbWho, m.date ? kstStamp(m.date) : ""].filter(Boolean).join(" · "),
        subject: (m.post && m.post.title) || "",
        body: String(m.text || "").trim() || fbText,
        loading: false,
        canLoad: false,
      };
    }
    return {
      sender: [rqWho(m.from) || m.from || fbWho, m.date ? kstStamp(m.date) : ""].filter(Boolean).join(" · "),
      subject: String(m.subject || item.draft.subject || ""),
      body: String(m.text || "").trim() || fbText,
      mail: m,
      loading: false,
      canLoad: false,
    };
  }
  if (s.load === "busy") {
    return { sender: fbWho, subject: item.draft.subject || "", body: fbText, loading: !fbText, canLoad: false };
  }
  return {
    sender: fbWho,
    subject: item.draft.subject || "",
    body: fbText,
    loading: false,
    canLoad: canLoad && s.load === "",
  };
}

function crvToast(msg) {
  clearTimeout(CRV.toastT);
  CRV.toast = msg;
  CRV.sig = "";
  crvSync();
  CRV.toastT = setTimeout(() => {
    CRV.toast = "";
    CRV.sig = "";
    crvSync();
  }, 2000);
}

function crvSwap(fn) {
  clearTimeout(CRV.swapT);
  if (CRV.pane && !CRV.pane.hidden) CRV.pane.classList.add("is-swapping");
  CRV.swapT = setTimeout(() => {
    fn();
    CRV.sig = "";
    crvSync();
    if (CRV.pane) CRV.pane.classList.remove("is-swapping");
  }, 90);
}

function crvStep(items, delta) {
  if (items.length < 2) return;
  const idx = Math.max(0, items.findIndex(it => it.ref === CRV.ref));
  const next = items[(idx + delta + items.length) % items.length];
  crvSwap(() => {
    CRV.ref = next.ref;
    CRV.tab = "draft";
  });
}

function crvEdit(item, opts = {}) {
  const can = typeof raCanFix === "function" ? raCanFix(item) : !!(item.can && (item.can.edit || item.can.revise));
  if (!can) return;
  if (typeof raFixOpen === "function") raFixOpen(item, opts);
  if (typeof rqFixNodes === "function") {
    CRV.collapsed = false;
    CRV.tab = "draft";
    CRV.sig = "";
    crvSync(true);
  } else {
    crvOpenFix(item, opts);
  }
}

async function crvRun(item, action, toastKey, items, extraArgs) {
  if (RA.busy.has(item.ref) || (RA.confirming && RA.confirming.has(item.ref))) return;
  const failToast = () => {
    const f = RA.fail.get(item.ref);
    if (f && f.text) toast(f.why ? `${f.text} · ${f.why}` : f.text, true);
  };
  if (action === "hold") {
    if (item.can && item.can.skip) {
      const ok = await raAct(item, "skip");
      if (ok) crvToast(TX(toastKey)); else failToast();
      CRV.sig = "";
      crvSync();
      return;
    }
    CRV.held.add(item.ref);
    if (items.length > 1) crvStep(items, 1);
    crvToast(TX(toastKey));
    return;
  }
  let args = extraArgs ? { ...extraArgs } : {};
  if (action === "send" && typeof raNeedsConfirm === "function" && raNeedsConfirm(item, args)) {
    args = typeof raConfirm === "function" ? await raConfirm(item.ref, () => raSendArgs(item, args)) : await raSendArgs(item, args);
    if (!args) return;
  }
  const ok = await raAct(item, action, args);
  if (ok) {
    CRV.held.delete(item.ref);
    const sends = action === "send" || action === "retry" || (action === "resolve" && args.as === "retry");
    if (sends && typeof raUndoToast === "function") raUndoToast(item, TX(toastKey || "chat.crv.toast_sent"));
    if (toastKey) crvToast(TX(toastKey));
  } else {
    failToast();
  }
  CRV.sig = "";
  crvSync();
}

function crvActionsNode(item, items) {
  const busy = RA.busy.has(item.ref) || RA.linking.has(item.ref) || RA.checking.has(item.ref);
  const s = item.send;
  if (s && (s.state === "failed" || s.state === "unsure")) {
    const has = k => (s.actions || []).includes(k);
    const btn = (k, text, fn, cls = "btn tonal tap-btn crv-btn") => el("button", { class: cls, type: "button", "data-k": k, disabled: busy, text, onclick: fn });
    const acts = [];
    if (s.state === "failed" && s.auto && s.safeToAuto) {
      acts.push(btn("close", TX("common.close"), () => crvRun(item, "forget", "", items), "btn outlined tap-btn crv-btn"));
    } else if (s.state === "failed") {
      const mailClaim = !!(s.reason && s.reason.code === "mail_claim_unsent");
      const sendLbl = mailClaim && item.draft && item.draft.mail ? TX("reply.send_both") : TX("common.send");
      if (has("retry")) acts.push(btn("retry", TX("reply.retry"), () => crvRun(item, "retry", "chat.crv.toast_sent", items), "btn tap-btn crv-btn"));
      else if (has("send")) acts.push(btn("send", sendLbl, () => crvRun(item, "send", "chat.crv.toast_sent", items), "btn tap-btn crv-btn"));
      else if (has("send-mail")) acts.push(btn("send-mail", TX("reply.only_mail"), () => crvRun(item, "send", "chat.crv.toast_sent", items, { part: "mail" }), "btn tap-btn crv-btn"));
      if (has("send_as_is")) acts.push(btn("send-as-is", mailClaim ? TX("reply.send_reply_only") : TX("decision.send_anyway"), () => crvRun(item, "send", "chat.crv.toast_sent", items, mailClaim ? { part: "reply", asIs: true } : { asIs: true })));
      if (has("relogin")) acts.push(btn("relogin", TX("home.ny.relogin"), () => raRelogin(item), acts.length ? "btn tonal tap-btn crv-btn" : "btn tap-btn crv-btn"));
      if (has("open_channel")) acts.push(btn("open", TX("reply.check"), () => raOpenChannel(item)));
      if (has("pick_account")) acts.push(btn("pick-account", TX("reply.rcpt.account"), () => (typeof rqFixNodes === "function" && (typeof raCanFix !== "function" || raCanFix(item)) ? crvEdit(item, { pickAccount: true }) : crvOpenFix(item, { pickAccount: true }))));
      if (typeof raCanFix === "function" ? raCanFix(item) : !!(item.can && (item.can.edit || item.can.revise))) acts.push(btn("fix", TX("chat.crv.edit"), () => crvEdit(item)));
      if (item.can && item.can.drop) acts.push(btn("drop", TX("chat.crv.discard"), () => crvRun(item, "drop", "chat.crv.toast_discarded", items), "btn danger outlined tap-btn crv-btn"));
      if (has("dismiss")) acts.push(btn("dismiss", TX("mail.remove"), () => crvRun(item, "forget", "", items), "btn outlined tap-btn crv-btn"));
      if (!acts.length || (has("send-mail") && !has("dismiss"))) acts.push(btn("close", TX("mail.remove"), () => crvRun(item, "forget", "", items), "btn outlined tap-btn crv-btn"));
    } else {
      if (has("resolve_sent")) acts.push(btn("resolve-sent", TX("reply.went_out"), () => crvRun(item, "resolve", "chat.crv.toast_sent", items, { as: "sent" }), "btn tap-btn crv-btn"));
      if (has("open_channel")) acts.push(btn("open", TX("reply.check"), () => raOpenChannel(item)));
      if (has("resolve_retry")) acts.push(btn("resolve-retry", TX("reply.retry"), () => crvRun(item, "resolve", "chat.crv.toast_sent", items, { as: "retry" })));
      if (has("send-mail")) acts.push(btn("send-mail", TX("reply.only_mail"), () => crvRun(item, "send", "chat.crv.toast_sent", items, { part: "mail" })));
      if (has("dismiss")) acts.push(btn("dismiss", TX("mail.remove"), () => crvRun(item, "forget", "", items), "btn outlined tap-btn crv-btn"));
    }
    const rows = [];
    for (let i = 0; i < acts.length; i += 2) rows.push(el("div", { class: "crv-act-row" }, ...acts.slice(i, i + 2)));
    return el("div", { class: "crv-acts" }, ...rows);
  }
  const mailLeft = !(item.can && item.can.send) && Array.isArray(item.can && item.can.sends) && item.can.sends.includes("send-mail");
  const canFix = typeof raCanFix === "function" ? raCanFix(item) : !!(item.can && (item.can.edit || item.can.revise));
  return el("div", { class: "crv-acts" },
    el("div", { class: "crv-act-row" },
      el("button", { class: "btn tonal tap-btn crv-btn", type: "button", "data-k": "crv-edit", disabled: busy || !canFix, text: TX("chat.crv.edit"), onclick: () => crvEdit(item) }),
      mailLeft
        ? el("button", { class: "btn tap-btn crv-btn", type: "button", "data-k": "send-mail", disabled: busy, text: TX("reply.only_mail"), onclick: () => crvRun(item, "send", "chat.crv.toast_sent", items, { part: "mail" }) })
        : el("button", { class: "btn tap-btn crv-btn", type: "button", "data-k": "crv-send", disabled: busy || !item.can.send, text: TX("chat.crv.send"), onclick: () => crvRun(item, "send", "chat.crv.toast_sent", items) })),
    el("div", { class: "crv-act-row" },
      el("button", { class: "btn danger outlined tap-btn crv-btn", type: "button", "data-k": "crv-discard", disabled: busy || !item.can.drop, text: TX("chat.crv.discard"), onclick: () => crvRun(item, "drop", "chat.crv.toast_discarded", items) }),
      el("button", { class: "btn outlined tap-btn crv-btn", type: "button", "data-k": "crv-hold", disabled: busy, text: TX("chat.crv.hold"), onclick: () => crvRun(item, "hold", "chat.crv.toast_held", items) })));
}

function crvNavNode(items) {
  if (items.length < 2) return null;
  return el("div", { class: "crv-nav" },
    el("button", { class: "ib tap-btn crv-step", type: "button", "aria-label": TX("chat.crv.prev"), onclick: () => crvStep(items, -1) }, icon("back")),
    el("button", { class: "ib tap-btn crv-step", type: "button", "aria-label": TX("chat.crv.next"), onclick: () => crvStep(items, 1) }, icon("chev")));
}

function crvWarnNode(item) {
  const lines = [];
  const s = item.send;
  if (s && (s.state === "failed" || s.state === "unsure")) {
    const why = s.reason && s.reason.text ? s.reason.text : "";
    lines.push(s.state === "failed"
      ? (s.auto && s.safeToAuto ? `${TX("reply.failed", { why })} · ${TX("reply.auto_retry", { n: s.auto.attempt, max: s.auto.max })}` : TX("reply.failed", { why }))
      : `${TX("reply.unsure")}${why ? ` · ${why}` : ""} · ${TX("reply.no_auto")}`);
  }
  if (item.draft.recipientWarning) lines.push(TX("decision.rcpt.check", { warning: item.draft.recipientWarning }));
  if (Array.isArray(item.draft.attachIssues) && item.draft.attachIssues.length) lines.push(item.draft.attachIssues.join(" · "));
  return lines.length ? el("div", { class: "crv-warn", role: "alert", text: lines.join("\n") }) : null;
}

function crvTabsNode(isDraft, setTab) {
  return el("div", { class: "seg seg-full crv-tabs", role: "tablist" },
    el("button", { class: `tap-btn${isDraft ? " on" : ""}`, type: "button", role: "tab", "aria-selected": String(isDraft), onclick: () => setTab("draft") }, icon("pencil"), el("span", { text: TX("chat.crv.tab_draft") })),
    el("button", { class: `tap-btn${!isDraft ? " on" : ""}`, type: "button", role: "tab", "aria-selected": String(!isDraft), onclick: () => setTab("orig") }, icon("mail"), el("span", { text: TX("chat.crv.tab_orig") })));
}

function crvNotesNodes(item) {
  const out = [];
  if (Array.isArray(item.draft.notes) && item.draft.notes.length) {
    for (const n of item.draft.notes) out.push(el("div", { class: "dr-wn crv-note", text: n }));
  }
  const linkMail = typeof raLinkMailNode === "function" ? raLinkMailNode(item) : null;
  if (linkMail) out.push(linkMail);
  const checkExt = typeof raCheckExternalNode === "function" ? raCheckExternalNode(item, "btn text sm tap-btn") : null;
  if (checkExt) out.push(checkExt);
  return out;
}

function crvDraftMetaRows(item) {
  const d = item.draft, rcpt = rqClean(d.to), subj = String(d.subject || "");
  const cc = (Array.isArray(d.cc) ? d.cc : typeof drrSplit === "function" ? drrSplit(d.cc) : []).map(rqClean).filter(Boolean).join(", ");
  const acc = d.accountHeld ? TX("reply.rcpt.account_held") : String(d.account || "");
  return [
    crvMetaRow(d.toLabel || TX("decision.to"), rcpt),
    cc ? crvMetaRow(TX("decision.cc"), cc) : null,
    acc ? crvMetaRow(TX("reply.rcpt.account"), acc) : null,
    crvMetaRow(TX("decision.subject"), subj),
  ].filter(Boolean);
}

function crvMailNode(item, fx) {
  const m = item && item.draft && item.draft.mail;
  if (!m) return null;
  const local = !item.pc && !!m.ref;
  if (local) crvEnsureFiles(item, m);
  if (typeof draftMailNode === "function") {
    return draftMailNode({ ...(local ? { ref: m.ref } : {}), to: m.to, cc: m.cc, account: m.account, accountHeld: m.accountHeld, accounts: m.accounts, subject: m.subject, body: m.text, attachments: m.attachments, attachIssues: m.attachIssues, recipientWarning: m.recipientWarning }, { t: item.conv, fix: fx && fx.mail });
  }
  return null;
}

function crvOrigBodyNode(orig) {
  if (orig && orig.mail && orig.mail.key && typeof mailBodyNode === "function") {
    const m = orig.mail;
    const hasInline = !!(m.hasInlineImages || (Array.isArray(m.attachments) && m.attachments.some(a => a && a.inline)));
    return el("div", { class: "crv-orig-box crv-orig-mail" }, mailBodyNode(m.key, m.html, m.text, m.subject, false, { hydratable: !!m.hydratable, hasInlineImages: hasInline }));
  }
  const text = orig && orig.loading ? TX("decision.org.loading") : (orig && orig.body) || TX("chat.crv.orig_empty");
  return el("p", { class: "crv-orig-box", text });
}

function crvDesktopPaint(item, idx, items, undos) {
  const atts = crvAttachList(item);
  const chan = crvChannel(item);
  const orig = crvOrigInfo(item);
  if (orig && orig.canLoad) orgLoad(item.ref, item.conv, () => { CRV.sig = ""; crvSchedule(); });
  const origMeta = orig ? [crvMetaRow(TX("decision.from"), orig.sender), crvMetaRow(TX("decision.subject"), orig.subject)].filter(Boolean) : [];
  const fx = typeof rqFixNodes === "function" && typeof RA !== "undefined" && RA.fix.has(item.ref) ? rqFixNodes(item, true) : null;
  const draftMeta = fx ? [] : crvDraftMetaRows(item);
  const canRem = crvCanEditFiles(item), busy = RA.busy.has(item.ref);
  const bodyNodes = fx
    ? [fx.card && fx.card.recv, fx.card && fx.card.subject, fx.body, fx.card && fx.card.attach, crvWarnNode(item), ...crvNotesNodes(item), crvMailNode(item, fx)].filter(Boolean)
    : [
      draftMeta.length ? el("div", { class: "crv-meta" }, ...draftMeta) : null,
      el("p", { class: "crv-body", text: crvBodyText(item) }),
      atts.length ? el("div", { class: "crv-atts" }, ...atts.map(f =>
        el("div", { class: "crv-att" },
          el("span", { class: "crv-att-ic ok", "aria-hidden": "true" }, icon("clip")),
          el("span", { class: "crv-att-name", text: f.name }),
          f.size ? el("span", { class: "crv-att-size", text: f.size }) : null,
          canRem ? el("button", { class: "hub-att-x", type: "button", "data-k": "crv-att-remove", disabled: busy, "aria-label": TX("decision.remove_named", { name: f.name }), onclick: () => crvRemoveAtt(item, f) }, icon("close")) : null))) : null,
      crvWarnNode(item),
      ...crvNotesNodes(item),
      crvMailNode(item, null),
    ].filter(Boolean);
  clear(CRV.pane).append(
    el("div", { class: "crv-top" },
      crvUndoNode(undos),
      el("div", { class: "crv-hd" },
        el("span", { class: "crv-badge warn" },
          el("span", { class: "crv-dot warn", "aria-hidden": "true" }),
          el("span", { text: TX("chat.crv.badge", { i: idx + 1, n: items.length }) })),
        el("div", { class: "crv-hd-end" },
          chan ? el("span", { class: "crv-chan", title: chan, text: chan }) : null,
          crvNavNode(items))),
      el("h2", { class: "crv-title", text: crvTitle(item) }),
      items.length >= 2 && typeof cdkDotsNode === "function" ? cdkDotsNode(items.map(it => ({ title: crvTitle(it), tone: it.send && (it.send.state === "failed" || it.send.state === "unsure") ? "err" : "warn" })), idx, (i, dir) => { if (items[i]) { CRV.ref = items[i].ref; CRV.tab = "draft"; CRV.sig = ""; crvSync(true); cdkSlideIn(CRV.pane, dir); } }) : null,
      el("div", { class: "crv-both" },
        el("div", { class: "crv-sec crv-sec-orig" },
          el("span", { class: "crv-sec-lbl", text: TX("chat.crv.orig_label") }),
          origMeta.length ? el("div", { class: "crv-meta" }, ...origMeta) : null,
          crvOrigBodyNode(orig)),
        el("div", { class: "crv-sec crv-sec-draft" },
          el("span", { class: "crv-sec-lbl", text: TX("chat.crv.draft_label") }),
          el("div", { class: "crv-body-wrap" }, ...bodyNodes))),
      CRV.toast ? el("div", { class: "crv-toast", role: "status", "aria-live": "polite", text: CRV.toast }) : null),
    fx ? fx.foot : crvActionsNode(item, items));
  if (items.length >= 2 && typeof cdkAttachSwipe === "function") cdkAttachSwipe(CRV.pane, {
    canPrev: () => crvItems().length > 1,
    canNext: () => crvItems().length > 1,
    onPrev: dir => { const cur = crvItems(); if (cur.length > 1) { crvStep(cur, -1); cdkSlideIn(CRV.pane, dir); } },
    onNext: dir => { const cur = crvItems(); if (cur.length > 1) { crvStep(cur, 1); cdkSlideIn(CRV.pane, dir); } },
  });
}

function crvMetaRow(label, value) {
  if (!value) return null;
  return el("div", { class: "crv-mrow" },
    el("span", { class: "crv-mk", text: label }),
    el("span", { class: "crv-mv", text: value }));
}

function crvMobilePaint(item, idx, items, undos) {
  const app = crvAppLabel(item);
  const kind = TX("chat.crv.kind_reply", { app });
  const title = crvTitle(item);
  const atts = crvAttachList(item);
  const isDraft = CRV.tab === "draft";
  const orig = isDraft ? null : crvOrigInfo(item);
  if (orig && orig.canLoad) orgLoad(item.ref, item.conv, () => { CRV.sig = ""; crvSchedule(); });

  const setTab = next => {
    if (CRV.tab === next) return;
    CRV.tab = next;
    CRV.sig = "";
    crvSync();
  };
  const setCollapsed = next => {
    if (CRV.collapsed === next) return;
    CRV.collapsed = next;
    CRV.sig = "";
    crvSync();
  };

  const fx = typeof rqFixNodes === "function" && typeof RA !== "undefined" && RA.fix.has(item.ref) ? rqFixNodes(item, true) : null;
  const draftMeta = fx ? [] : crvDraftMetaRows(item);
  const origMeta = orig ? [crvMetaRow(TX("decision.from"), orig.sender), crvMetaRow(TX("decision.subject"), orig.subject)].filter(Boolean) : [];
  const canRem = crvCanEditFiles(item), busy = RA.busy.has(item.ref);
  const draftPanelKids = fx
    ? [fx.card && fx.card.recv, fx.card && fx.card.subject, fx.body, fx.card && fx.card.attach, crvWarnNode(item), ...crvNotesNodes(item), crvMailNode(item, fx)].filter(Boolean)
    : [
      draftMeta.length ? el("div", { class: "crv-meta" }, ...draftMeta) : null,
      el("p", { class: "crv-m-body", text: crvBodyText(item) }),
      atts.length ? el("div", { class: "crv-m-atts" }, ...atts.map(f =>
        el("div", { class: "crv-m-att" },
          el("span", { class: "crv-m-att-l" },
            el("span", { class: "crv-att-ic ok", "aria-hidden": "true" }, icon("clip")),
            el("span", { class: "crv-att-name", text: f.name })),
          f.size ? el("span", { class: "crv-att-size", text: f.size }) : null,
          canRem ? el("button", { class: "hub-att-x", type: "button", "data-k": "crv-att-remove", disabled: busy, "aria-label": TX("decision.remove_named", { name: f.name }), onclick: () => crvRemoveAtt(item, f) }, icon("close")) : null))) : null,
      crvWarnNode(item),
      ...crvNotesNodes(item),
      crvMailNode(item, null),
    ].filter(Boolean);

  const expanded = el("section", { class: "crv-sheet", "aria-label": TX("chat.crv.sheet_aria"), hidden: CRV.collapsed },
    el("div", { class: "crv-grab", "aria-hidden": "true" }),
    el("div", { class: "crv-sh-hd" },
      el("div", { class: "crv-sh-tt" },
        el("span", { class: "crv-badge warn" },
          el("span", { class: "crv-dot warn", "aria-hidden": "true" }),
          el("span", { text: TX("chat.crv.sheet_badge", { kind, i: idx + 1, n: items.length }) })),
        el("h2", { class: "crv-title", text: title })),
      el("div", { class: "crv-hd-end" },
        crvNavNode(items),
        el("button", { class: "ib tap-btn crv-tog", type: "button", "aria-label": TX("chat.crv.collapse"), "aria-expanded": "true", onclick: () => setCollapsed(true) }, icon("drop")))),
    items.length >= 2 && typeof cdkDotsNode === "function" ? cdkDotsNode(items.map(it => ({ title: crvTitle(it), tone: it.send && (it.send.state === "failed" || it.send.state === "unsure") ? "err" : "warn" })), idx, (i, dir) => { if (items[i]) { CRV.ref = items[i].ref; CRV.tab = "draft"; CRV.sig = ""; crvSync(true); cdkSlideIn(expanded, dir); } }) : null,
    crvTabsNode(isDraft, setTab),
    el("div", { class: "crv-panel", hidden: !isDraft }, ...draftPanelKids),
    el("div", { class: "crv-panel", hidden: isDraft },
      origMeta.length ? el("div", { class: "crv-meta" }, ...origMeta) : null,
      crvOrigBodyNode(orig)),
    fx ? fx.foot : crvActionsNode(item, items));

  const collapsed = el("section", { class: "crv-bar", "aria-label": TX("chat.crv.bar_aria"), hidden: !CRV.collapsed },
    el("div", { class: "crv-bar-tt" },
      el("span", { class: "crv-badge warn" },
        el("span", { class: "crv-dot warn", "aria-hidden": "true" }),
        el("span", { text: TX("chat.crv.collapsed_badge", { i: idx + 1, n: items.length }) })),
      el("span", { class: "crv-bar-title", text: title })),
    el("button", { class: "btn tonal sm tap-btn crv-expand", type: "button", "aria-expanded": "false", onclick: () => setCollapsed(false) },
      el("span", { text: TX("chat.crv.expand") }),
      icon("up")));

  if (items.length >= 2 && typeof cdkAttachSwipe === "function") cdkAttachSwipe(expanded, {
    canPrev: () => crvItems().length > 1,
    canNext: () => crvItems().length > 1,
    onPrev: dir => { const cur = crvItems(); if (cur.length > 1) { crvStep(cur, -1); cdkSlideIn($(".crv-sheet", CRV.sheet), dir); } },
    onNext: dir => { const cur = crvItems(); if (cur.length > 1) { crvStep(cur, 1); cdkSlideIn($(".crv-sheet", CRV.sheet), dir); } },
  });
  clear(CRV.sheet).append(...[
    crvUndoNode(undos),
    CRV.toast ? el("div", { class: "crv-m-toast", role: "status", "aria-live": "polite" },
      el("span", { class: "crv-dot ok", "aria-hidden": "true" }),
      el("span", { text: CRV.toast })) : null,
    expanded,
    collapsed,
  ].filter(Boolean));
}

function crvMount() {
  if (!CRV.pane) {
    CRV.pane = el("aside", { id: "chat-review-pane", class: "crv-pane card-swap", "aria-label": TX("chat.crv.pane_aria"), hidden: true });
    $("#v-chat").append(CRV.pane);
  }
  if (!CRV.sheet) {
    CRV.sheet = el("div", { id: "chat-review-sheet", class: "crv-sheet-wrap", hidden: true });
    $("#send").before(CRV.sheet);
  }
}

function crvSync(force) {
  crvMount();
  const vc = $("#v-chat");
  if (!vc || vc.hidden) return;
  const items = crvItems();
  const undos = crvUndoItems();
  const has = items.length > 0 || undos.length > 0;
  vc.classList.toggle("crv-has", has);
  if (!has) {
    CRV.pane.hidden = true;
    CRV.sheet.hidden = true;
    CRV.ref = "";
    CRV.sig = "";
    return;
  }
  const mobile = narrowChat();
  CRV.pane.hidden = mobile;
  CRV.sheet.hidden = !mobile;
  const active = typingIn();
  if (!force && active && (CRV.pane.contains(active) || CRV.sheet.contains(active))) {
    active.addEventListener("focusout", () => afterTap(() => crvSync(false)), { once: true });
    return;
  }
  const undoSig = undos.map(u => [u.ref, u.send.until, RA.busy.get(u.ref) || "", (RA.fail.get(u.ref) || {}).text || ""]);
  if (!items.length) {
    CRV.ref = "";
    const sig = JSON.stringify(["undo-only", mobile, undoSig, CRV.toast]);
    if (!force && sig === CRV.sig) return;
    CRV.sig = sig;
    if (mobile) clear(CRV.sheet).append(...[crvUndoNode(undos)].filter(Boolean));
    else clear(CRV.pane).append(el("div", { class: "crv-top" }, crvUndoNode(undos)));
    return;
  }
  let idx = items.findIndex(it => it.ref === CRV.ref);
  if (idx < 0) {
    idx = 0;
    CRV.ref = items[0].ref;
    CRV.tab = "draft";
  }
  const item = items[idx];
  const os = orgSt(item.ref);
  const drfSig = typeof DRF !== "undefined" ? [DRF.st[item.ref]?.files || null, !!DRF.st[item.ref]?.editable, item.draft.mail?.ref ? DRF.st[item.draft.mail.ref]?.files || null : null] : null;
  const fixSt = RA.fix.get(item.ref);
  const sig = JSON.stringify([mobile, idx, items.length, item.ref, item.draft.hash, item.draft.to, item.draft.cc || null, item.draft.account || "", !!item.draft.accountHeld, item.draft.subject || "", item.draft.text, item.draft.recipientWarning || "", item.draft.attachIssues || null, item.draft.notes || null, item.draft.mail || null, item.send ? [item.send.state, item.send.reason && item.send.reason.text, item.send.actions] : null, CRV.tab, CRV.collapsed, CRV.toast, RA.busy.has(item.ref), RA.linking.has(item.ref), RA.checking.has(item.ref), !!fixSt, fixSt ? [fixSt.part, !!fixSt.busy] : null, (RA.fail.get(item.ref) || {}).text || "", drfSig, os.load, undoSig]);
  if (!force && sig === CRV.sig) return;
  CRV.sig = sig;
  if (mobile) crvMobilePaint(item, idx, items, undos);
  else crvDesktopPaint(item, idx, items, undos);
}

function crvSchedule() {
  if (!CRV.raf) CRV.raf = requestAnimationFrame(() => { CRV.raf = 0; crvSync(); });
}

if (typeof MutationObserver !== "undefined") {
  const crvObs = new MutationObserver(() => crvSchedule());
  const ql = $("#qline"), vc = $("#v-chat");
  if (ql) crvObs.observe(ql, { attributes: true, childList: true, subtree: true, characterData: true });
  if (vc) crvObs.observe(vc, { attributes: true, attributeFilter: ["hidden", "class"] });
}
crvMount();
