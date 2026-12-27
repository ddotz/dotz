function netConnSummaryLabel(eff) {
  if (!eff || !eff.ready) return TX("network.conn.not_ready");
  if (eff.effectiveDirectUrl && eff.effectiveRelayUrl) return TX("network.conn.ready_both");
  if (eff.effectiveDirectUrl) {
    return eff.directSource === "auto" ? TX("network.conn.ready_auto_direct") : TX("network.conn.ready_manual");
  }
  return eff.relaySource === "auto" ? TX("network.conn.ready_auto_relay") : TX("network.conn.ready_manual");
}

function netConnEndpointLine(label, url, source) {
  if (!url) return null;
  const srcLabel = source === "auto" ? TX("network.conn.source_auto") : TX("network.conn.source_manual");
  return el(
    "div",
    { class: "row net-id-row" },
    el("span", { class: `tag${source === "auto" ? " ok" : ""}`, text: `${label} · ${srcLabel}` }),
    el("code", { class: "net-code-sm", text: url }),
  );
}

function netParseQrSvg(svgText) {
  if (typeof svgText !== "string" || !svgText.trim().startsWith("<svg")) return null;
  const doc = new DOMParser().parseFromString(svgText, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== "svg" || root.querySelector("parsererror")) return null;
  const allowedAttrs = new Set(["viewBox", "width", "height", "fill", "d", "x", "y", "role", "aria-label", "xmlns", "shape-rendering"]);
  const ns = "http://www.w3.org/2000/svg";
  const copyAttrs = (src, dst) => {
    for (const attr of src.attributes) {
      if (!allowedAttrs.has(attr.name)) continue;
      if (attr.name === "fill" && /url\s*\(/i.test(attr.value)) continue;
      dst.setAttribute(attr.name, attr.value);
    }
  };
  const out = document.createElementNS(ns, "svg");
  copyAttrs(root, out);
  for (const child of root.children) {
    const tag = child.localName ? child.localName.toLowerCase() : "";
    if (tag !== "rect" && tag !== "path") continue;
    const node = document.createElementNS(ns, tag);
    copyAttrs(child, node);
    out.appendChild(node);
  }
  out.setAttribute("class", "net-qr-img");
  return out;
}

function netAuthHintNode(authHint, onLogin) {
  if (!authHint) return null;
  return el(
    "div",
    { class: "col" },
    el("div", { class: "sup", text: TX("network.relay.login_hint", { cmd: authHint }) }),
    el("div", { class: "row" }, el("button", { type: "button", class: "btn tonal sm", "data-net-act": "relay-login", text: TX("network.relay.login_btn"), onclick: ev => onLogin(ev.currentTarget) })),
  );
}

function netRelayAdvNode(opts) {
  const { hasOwnRelay, authHint, onProvision, onLogin } = opts;
  if (hasOwnRelay && !authHint) return null;
  return el(
    "div",
    { class: "col" },
    !hasOwnRelay ? el("div", { class: "row" }, el("button", { type: "button", class: "btn tonal sm", "data-net-act": "provision-relay", text: TX("network.relay.provision_btn"), onclick: ev => onProvision(ev.currentTarget) })) : null,
    netAuthHintNode(authHint, onLogin),
  );
}

function netInviteStatusNode(opts) {
  const { eff, authHint, installHint, onAutoConnect, onProvision, onLogin, onManual } = opts;
  if (eff && eff.ready) {
    return el("div", { class: "net-safety-box", "data-net-conn-ready": "1" }, el("div", { class: "heads" }, el("span", { class: "tag ok", text: netConnSummaryLabel(eff) })));
  }
  const more = el(
    "details",
    { class: "net-adv", ...(authHint ? { open: true } : {}) },
    el("summary", { class: "sup", text: TX("network.auto.more_options") }),
    el(
      "div",
      { class: "col" },
      el(
        "div",
        { class: "row" },
        el("button", { type: "button", class: "btn tonal sm", "data-net-act": "provision-relay", text: TX("network.relay.provision_btn"), onclick: ev => onProvision(ev.currentTarget) }),
        el("button", { type: "button", class: "btn text sm", "data-net-act": "setup-endpoint", text: TX("network.invite.setup_endpoint"), onclick: () => onManual() }),
      ),
      netAuthHintNode(authHint, onLogin),
    ),
  );
  return el(
    "div",
    { class: "card att net-warn-box", "data-net-conn-ready": "0" },
    el("div", { class: "sup", text: TX("network.invite.no_endpoint_warn") }),
    el("div", { class: "row" }, el("button", { type: "button", class: "btn pri sm", "data-net-act": "auto-connect", text: TX("network.auto.connect_btn"), onclick: ev => onAutoConnect(ev.currentTarget) })),
    installHint ? el("div", { class: "sup", text: TX("network.auto.install_hint", { cmd: installHint }) }) : null,
    more,
  );
}

function netInviteResultNode(r) {
  const name = (NET.me && NET.me.displayName) || "dotz";
  const shareText = I18N_LANG === "ko" && r.shareText ? r.shareText : TX("network.invite.share_msg", { name, code: r.code });
  const qrEl = netParseQrSvg(r.qrSvg);
  const rawDetails = el(
    "details",
    { class: "net-inv-raw" },
    el("summary", { class: "sup", text: TX("network.invite.raw_code") }),
    el(
      "div",
      { class: "col" },
      el("code", { class: "net-code", text: r.code }),
      el("div", { class: "row" }, el("button", { type: "button", class: "btn tonal sm", "data-net-act": "copy-invite-code", text: TX("network.invite.copy_code"), onclick: () => netCopy(r.code) })),
    ),
  );
  return el(
    "div",
    { class: "col net-inv-card" },
    el(
      "div",
      { class: "heads" },
      el("span", { class: "hd", text: TX("network.invite.card_summary", { name }) }),
      el("span", { class: "sup", text: TX("network.invite.expires", { at: kstStamp(r.invite.expiresAt) }) }),
    ),
    qrEl ? el("div", { class: "net-qr-wrap" }, qrEl, el("span", { class: "sup", text: TX("network.invite.qr_hint") })) : null,
    el("div", { class: "row net-inv-meta" }, el("button", { type: "button", class: "btn pri sm", "data-net-act": "copy-invite-msg", text: TX("network.invite.copy_msg"), onclick: () => netCopy(shareText) })),
    rawDetails,
  );
}

function netProfileConnCard(opts) {
  const { eff, installHint, onAutoConnect, onPull } = opts;
  const acts = [];
  if (!eff.ready) {
    acts.push(el("button", { type: "button", class: "btn pri sm", "data-net-act": "auto-connect", text: TX("network.auto.connect_btn"), onclick: ev => onAutoConnect(ev.currentTarget) }));
  }
  if (eff.effectiveRelayUrl) {
    acts.push(el("button", { type: "button", class: "btn tonal sm", "data-net-act": "relay-pull", text: TX("network.action.relay_pull"), onclick: ev => onPull(ev.currentTarget) }));
  }
  return el(
    "div",
    { class: "net-safety-box", "data-net-conn-card": "1" },
    el("div", { class: "heads" }, el("span", { class: "sup", text: TX("network.conn.status_label") }), el("span", { class: `tag ${eff.ready ? "ok" : "warn"}`, text: netConnSummaryLabel(eff) })),
    netConnEndpointLine(TX("network.profile.direct_short"), eff.effectiveDirectUrl, eff.directSource),
    netConnEndpointLine(TX("network.profile.relay_short"), eff.effectiveRelayUrl, eff.relaySource),
    acts.length ? el("div", { class: "row" }, ...acts) : null,
    installHint ? el("div", { class: "sup", text: TX("network.auto.install_hint", { cmd: installHint }) }) : null,
  );
}

function netPresetLabel(preset) {
  if (preset === "family") return TX("network.preset.family");
  if (preset === "friend") return TX("network.preset.friend");
  if (preset === "colleague") return TX("network.preset.colleague");
  return TX("network.preset.custom");
}

function netContactStatusMeta(status) {
  if (status === "pending_in") return { dot: "warn", tag: "warn", label: TX("network.contact.status.pending_in") };
  if (status === "active") return { dot: "pri", tag: "pri", label: TX("network.contact.status.active") };
  if (status === "blocked") return { dot: "err", tag: "err", label: TX("network.contact.status.blocked") };
  return { dot: "", tag: "off", label: TX("network.contact.status.pending_out") };
}

function netThreadStatusMeta(status) {
  if (status === "active") return { dot: "pri", tag: "pri", label: TX("network.thread.status.active") };
  if (status === "waiting_approval") return { dot: "warn", tag: "warn", label: TX("network.thread.status.waiting_approval") };
  if (status === "paused") return { dot: "", tag: "off", label: TX("network.thread.status.paused") };
  return { dot: "", tag: "off", label: TX("network.thread.status.done") };
}

function netEntryRoleLabel(from) {
  if (from === "me") return TX("network.role.me");
  if (from === "peer") return TX("network.role.peer");
  if (from === "owner") return TX("network.role.owner");
  return TX("network.role.system");
}

function netReadinessLabel(rd) {
  const m = rd && rd.method;
  if (m === "quick_tunnel") return TX("network.transport.quick_tunnel");
  if (m === "tailscale_funnel") return TX("network.transport.tailscale_funnel");
  if (m === "direct") return TX("network.transport.direct");
  if (m === "relay") return TX("network.transport.relay");
  if (m === "mesh") return TX("network.transport.mesh");
  return TX("network.transport.none");
}

function netScopeLabels(policy) {
  if (!policy) return [];
  const out = [];
  if (policy.availability) out.push(TX("network.scope.availability"));
  if (policy.preferences) out.push(TX("network.scope.preferences"));
  if (policy.sharedSpaces) out.push(TX("network.scope.shared_spaces"));
  if (policy.autoReply) out.push(TX("network.scope.auto_reply"));
  if (policy.askBeforeCommit) out.push(TX("network.scope.ask_before_commit"));
  if (policy.meshRelay) out.push(TX("network.scope.mesh_relay"));
  return out;
}

function netSafetyLine(c) {
  if (!c || !c.safetyNumber) return null;
  return el(
    "div",
    { class: "net-safety-line" },
    el("span", { class: "sup", text: TX("network.safety_number") }),
    el("code", { class: "net-safety-code", text: c.safetyNumber }),
    el("button", {
      type: "button",
      class: "btn text sm net-safety-copy",
      "data-net-act": "copy-safety",
      text: TX("network.action.copy"),
      onclick: () => netCopy(c.safetyNumber),
    }),
  );
}

function netTransportPill() {
  const rd = netReadiness();
  const label = netReadinessLabel(rd);
  return el(
    "button",
    {
      type: "button",
      class: "net-conn-pill",
      "data-net-act": "transport-pill",
      "data-net-method": rd.method,
      "data-net-ready": rd.ready ? "1" : "0",
      "aria-label": TX("network.transport.aria", { state: label }),
      onclick: ev => (rd.ready ? netProfileDialog() : netAutoConnect(ev.currentTarget)),
    },
    el("span", { class: `dot ${rd.ready ? "pri" : "warn"}`, "aria-hidden": "true" }),
    el("span", { text: label }),
  );
}

function netTopBar() {
  const readiness = netReadiness();
  const waitCount = NET.threads.filter(t => t.status === "waiting_approval" || (t.pending && t.pending.status === "open")).length;
  const reqCount = NET.contacts.filter(c => c.status === "pending_in").length;
  const tabs = segKeep(
    el(
      "div",
      { class: "net-tabs", role: "tablist" },
      el("button", { type: "button", role: "tab", class: `net-tab${NET.tab === "threads" ? " on" : ""}`, "aria-selected": String(NET.tab === "threads"), "data-net-tab": "threads", onclick: () => netSetTab("threads") }, el("span", { text: TX("network.tab.threads") }), waitCount ? el("span", { class: "nb unreplied", text: String(waitCount) }) : null),
      el("button", { type: "button", role: "tab", class: `net-tab${NET.tab === "contacts" ? " on" : ""}`, "aria-selected": String(NET.tab === "contacts"), "data-net-tab": "contacts", onclick: () => netSetTab("contacts") }, el("span", { text: TX("network.tab.contacts") }), reqCount ? el("span", { class: "nb unreplied", text: String(reqCount) }) : null),
    ),
  );
  const actions = el(
    "div",
    { class: "net-top-acts" },
    readiness && readiness.hasMeshHelper
      ? el(
          "button",
          {
            type: "button",
            class: "btn tonal sm net-mesh-btn",
            "data-net-mesh-pull": "1",
            onclick: ev => netPullMesh(ev.currentTarget),
          },
          icon("refresh"),
          el("span", { text: TX("network.mesh.pull_btn") }),
        )
      : null,
    el("button", { type: "button", class: `btn ${NET.contacts.length ? "pri" : "tonal"} sm`, "data-net-act": "invite-create", onclick: () => netInviteCreateDialog() }, icon("add"), el("span", { text: TX("network.action.invite_create") })),
    el("button", { type: "button", class: "btn tonal sm", "data-net-act": "invite-accept", text: TX("network.action.invite_accept"), onclick: () => netInviteAcceptDialog() }),
    el("button", { type: "button", class: "btn text sm", "data-net-act": "profile", text: TX("network.action.profile"), onclick: () => netProfileDialog() }),
  );
  return el("div", { class: "net-top" }, el("div", { class: "net-top-head" }, tabs, netTransportPill()), actions);
}

function netOnboardingCard() {
  const rd = netReadiness();
  const s1Lead = rd.ready ? icon("checkCircle", "net-ob-done-ic") : el("span", { class: "net-ob-num", "aria-hidden": "true", text: "1" });
  const s1Body = rd.ready
    ? [el("div", { class: "sup", text: TX("network.onboard.s1_ready_desc") })]
    : [
        el("div", { class: "sup", text: TX("network.onboard.s1_desc") }),
        el("div", { class: "row net-ob-acts" }, el("button", { type: "button", class: "btn pri sm", "data-net-act": "onboard-auto-connect", text: TX("network.onboard.auto_btn"), onclick: ev => netAutoConnect(ev.currentTarget) })),
        rd.installHint ? el("div", { class: "sup net-ob-hint", text: TX("network.auto.install_hint", { cmd: rd.installHint }) }) : null,
      ];
  return el(
    "section",
    { class: "card net-onboard", "data-net-onboard": "1" },
    el("div", { class: "net-ob-head" }, el("h2", { class: "net-ob-title", text: TX("network.onboard.title") }), el("div", { class: "sup", text: TX("network.onboard.subtitle") })),
    el(
      "ol",
      { class: "net-ob-steps" },
      el("li", { class: `net-ob-step${rd.ready ? " done" : ""}`, "data-net-step": "1" }, s1Lead, el("div", { class: "net-ob-body" }, el("div", { class: "heads" }, el("span", { class: "hd", text: TX("network.onboard.s1_title") }), rd.ready ? el("span", { class: "tag ok", text: netReadinessLabel(rd) }) : null), ...s1Body)),
      el(
        "li",
        { class: "net-ob-step", "data-net-step": "2" },
        el("span", { class: "net-ob-num", "aria-hidden": "true", text: "2" }),
        el(
          "div",
          { class: "net-ob-body" },
          el("div", { class: "hd", text: TX("network.onboard.s2_title") }),
          el("div", { class: "sup", text: TX("network.onboard.s2_desc") }),
          el(
            "div",
            { class: "row net-ob-acts" },
            el("button", { type: "button", class: `btn ${rd.ready ? "pri" : "tonal"} sm`, "data-net-act": "onboard-invite-create", onclick: () => netInviteCreateDialog() }, icon("add"), el("span", { text: TX("network.onboard.invite_qr_btn") })),
            el("button", { type: "button", class: "btn tonal sm", "data-net-act": "onboard-invite-accept", text: TX("network.onboard.invite_paste_btn"), onclick: () => netInviteAcceptDialog() }),
          ),
        ),
      ),
      el("li", { class: "net-ob-step", "data-net-step": "3" }, el("span", { class: "net-ob-num", "aria-hidden": "true", text: "3" }), el("div", { class: "net-ob-body" }, el("div", { class: "hd", text: TX("network.onboard.s3_title") }), el("div", { class: "sup", text: TX("network.onboard.s3_desc") }))),
    ),
  );
}

function netPendingInRow(c) {
  const st = netContactStatusMeta(c.status);
  return el(
    "div",
    { class: "li net-crow net-pending-row", "data-contact-id": c.userId },
    kkAvatar(c.displayName, "net-av"),
    el(
      "div",
      { class: "tx" },
      el(
        "div",
        { class: "heads" },
        el("span", { class: "hd", text: c.displayName }),
        el("span", { class: `tag ${st.tag}`, text: st.label }),
      ),
      netSafetyLine(c),
    ),
    liEnd(
      el("button", {
        type: "button",
        class: "btn pri inrow",
        "data-net-act": "approve-contact",
        text: TX("network.action.approve"),
        onclick: ev => netApproveContact(c, ev.currentTarget),
      }),
      el("button", {
        type: "button",
        class: "btn text inrow",
        "data-net-act": "block-contact",
        text: TX("network.action.block"),
        onclick: ev => netToggleBlock(c, true, ev.currentTarget),
      }),
    ),
  );
}

function netActiveContactRow(c) {
  const st = netContactStatusMeta(c.status);
  const scopes = netScopeLabels(c.policy);
  return el(
    "div",
    { class: "li net-crow", "data-contact-id": c.userId },
    kkAvatar(c.displayName, "net-av"),
    el(
      "div",
      { class: "tx" },
      el(
        "div",
        { class: "heads" },
        el("span", { class: `dot ${st.dot}`, "aria-hidden": "true" }),
        el("span", { class: "hd", text: c.displayName }),
        el("span", { class: "tag", text: netPresetLabel(c.policy && c.policy.preset) }),
        c.verified ? el("span", { class: "tag ok", text: TX("network.safety.verified_badge") }) : null,
      ),
      netSafetyLine(c),
      el(
        "div",
        { class: "net-scopes" },
        ...(scopes.length
          ? scopes.map(s => el("span", { class: "net-scope-pill", text: s }))
          : [el("span", { class: "sup", text: TX("network.scope.none") })]),
      ),
    ),
    liEnd(
      el("button", {
        type: "button",
        class: "btn tonal inrow",
        "data-net-act": "start-chat",
        text: TX("network.action.start_chat"),
        onclick: () => netStartThreadDialog(c),
      }),
      el("button", {
        type: "button",
        class: "btn text inrow",
        "data-net-act": "open-policy",
        text: TX("network.action.policy"),
        onclick: () => netPolicyDialog(c),
      }),
    ),
  );
}

function netOtherContactRow(c) {
  const st = netContactStatusMeta(c.status);
  const isBlocked = c.status === "blocked";
  return el(
    "div",
    { class: "li net-crow", "data-contact-id": c.userId },
    kkAvatar(c.displayName, "net-av"),
    el(
      "div",
      { class: "tx" },
      el(
        "div",
        { class: "heads" },
        el("span", { class: `dot ${st.dot}`, "aria-hidden": "true" }),
        el("span", { class: "hd", text: c.displayName }),
        el("span", { class: `tag ${st.tag}`, text: st.label }),
      ),
      netSafetyLine(c),
    ),
    liEnd(
      isBlocked
        ? el("button", {
            type: "button",
            class: "btn tonal inrow",
            text: TX("network.action.unblock"),
            onclick: ev => netToggleBlock(c, false, ev.currentTarget),
          })
        : null,
      el("button", {
        type: "button",
        class: "btn text inrow",
        text: isBlocked ? TX("network.action.policy") : TX("network.action.remove"),
        onclick: () => (isBlocked ? netPolicyDialog(c) : netRemoveContact(c)),
      }),
    ),
  );
}

function netContactsView() {
  const pendingIn = NET.contacts.filter(c => c.status === "pending_in");
  const active = NET.contacts.filter(c => c.status === "active");
  const others = NET.contacts.filter(c => c.status === "pending_out" || c.status === "blocked");
  if (!NET.contacts.length) return netOnboardingCard();

  const out = el("div", { class: "net-contacts" });
  if (pendingIn.length) {
    out.append(
      el("div", { class: "sec", text: TX("network.contacts.pending_in_title") }),
      el("div", { class: "list net-list-pending" }, ...pendingIn.map(netPendingInRow)),
    );
  }
  if (active.length) {
    out.append(
      el("div", { class: "sec", text: TX("network.contacts.active_title") }),
      el("div", { class: "list net-list-active" }, ...active.map(netActiveContactRow)),
    );
  }
  if (others.length) {
    out.append(
      el("div", { class: "sec", text: TX("network.contacts.other_title") }),
      el("div", { class: "list net-list-other" }, ...others.map(netOtherContactRow)),
    );
  }
  return out;
}

function netThreadRow(t) {
  const st = netThreadStatusMeta(t.status);
  const selected = NET.selThread === t.id;
  const when = kkListTime(t.updatedAt || t.createdAt);
  return el(
    "button",
    {
      type: "button",
      class: `li tap net-trow${selected ? " on" : ""}`,
      "data-thread-id": t.id,
      onclick: () => netSelectThread(t.id),
    },
    el("span", { class: `dot ${st.dot}`, "aria-hidden": "true" }),
    el(
      "span",
      { class: "tx" },
      el(
        "div",
        { class: "heads" },
        el("span", { class: "hd net-trow-name", text: t.contactName || t.contactId }),
        el("span", { class: "sup net-trow-turns", text: TX("network.thread.turns", { n: Number(t.autoTurns || 0) }) }),
      ),
      el("div", { class: "sup net-trow-topic", text: t.topic }),
    ),
    el(
      "span",
      { class: "li-end net-trow-end" },
      when ? el("span", { class: "sup", text: when }) : null,
    ),
  );
}

function netEntryNode(entry) {
  const role = entry.from || "system";
  const who = entry.authorName || netEntryRoleLabel(role);
  const tm = entry.at ? kkTime(entry.at) : "";
  if (role === "system") {
    return el("div", { class: "net-msg net-msg-system" }, el("span", { class: "sup", text: entry.text }));
  }
  return el(
    "div",
    { class: `net-msg net-msg-${role}`, "data-entry-id": entry.id },
    el(
      "div",
      { class: "net-msg-meta" },
      el("span", { class: "net-msg-who", text: `${who} · ${netEntryRoleLabel(role)}` }),
      tm ? el("span", { class: "sup", text: tm }) : null,
    ),
    el("div", { class: "net-msg-body", text: entry.text }),
  );
}

function netApprovalCard(thread) {
  const p = thread.pending;
  if (!p || p.status !== "open") return null;
  const origDraft = String(p.draftReply || "").trim();
  const draftKey = `apr:${p.id}`;
  const draftVal = draftKey in NET.drafts ? NET.drafts[draftKey] : p.draftReply || "";
  const ta = el("textarea", {
    class: "fi net-ta net-apr-ta",
    rows: "3",
    "data-net-draft": draftKey,
    "aria-label": TX("network.approval.draft_label"),
    oninput: ev => netSetDraft(draftKey, ev.currentTarget.value),
  });
  ta.value = draftVal;

  return el(
    "div",
    { class: "card net-approval att", "data-approval-id": p.id },
    el(
      "div",
      { class: "heads" },
      el("span", { class: "tag warn", text: TX("network.approval.title") }),
    ),
    el("div", { class: "net-apr-sum", text: p.summary || "" }),
    p.reason ? el("div", { class: "sup", text: p.reason }) : null,
    el(
      "div",
      { class: "tf net-apr-field" },
      el("label", { text: TX("network.approval.draft_label") }),
      ta,
    ),
    el(
      "div",
      { class: "row net-apr-acts" },
      el("button", {
        type: "button",
        class: "btn pri sm",
        "data-net-act": "approve-send",
        text: TX("network.approval.approve"),
        onclick: ev => {
          const cur = ta.value.trim();
          const dirty = cur !== origDraft;
          if (dirty && !cur) {
            toast(TX("network.approval.empty_draft"), true);
            return;
          }
          netResolveApproval(thread.id, p.id, dirty ? "edit" : "approve", dirty ? cur : undefined, ev.currentTarget);
        },
      }),
      el("button", {
        type: "button",
        class: "btn text sm",
        "data-net-act": "approve-reject",
        text: TX("network.approval.reject"),
        onclick: ev => netResolveApproval(thread.id, p.id, "reject", undefined, ev.currentTarget),
      }),
    ),
  );
}

function netThreadDetail() {
  const thread = NET.detail || NET.threads.find(t => t.id === NET.selThread) || null;
  if (!thread) {
    if (NET.loading) return emptyNode(TX("common.loading"), null, { compact: true });
    return emptyNode(TX("network.threads.pick"), null, { compact: true });
  }

  const st = netThreadStatusMeta(thread.status);
  const contact = NET.contacts.find(c => c.userId === thread.contactId) || null;
  const isBlocked = !!(contact && contact.status === "blocked");
  const hasOpenApproval = !!(thread.pending && thread.pending.status === "open");
  const isPaused = thread.status === "paused";
  const isDone = thread.status === "done";
  const composeLocked = isDone || isBlocked;
  const replying = netIsReplying(thread, isBlocked);

  const head = el(
    "div",
    { class: "net-dhead" },
    el(
      "button",
      {
        type: "button",
        class: "ib net-back-btn",
        "aria-label": TX("network.threads.back"),
        onclick: () => netBack(),
      },
      icon("back"),
    ),
    el(
      "div",
      { class: "net-dtitle" },
      el(
        "div",
        { class: "heads" },
        el("span", { class: "hd net-dtopic", text: thread.topic }),
        el("span", { class: `tag ${st.tag}`, text: st.label }),
      ),
      el(
        "div",
        { class: "sup", text: `${thread.contactName || thread.contactId} · ${TX("network.thread.turns", { n: Number(thread.autoTurns || 0) })}` },
      ),
    ),
    el(
      "div",
      { class: "net-dacts" },
      !isDone
        ? el("button", {
            type: "button",
            class: "btn tonal sm",
            "data-net-act": isPaused ? "thread-resume" : "thread-pause",
            text: isPaused ? TX("network.action.resume") : TX("network.action.pause"),
            onclick: ev => netThreadStatus(thread.id, isPaused ? "active" : "paused", ev.currentTarget),
          })
        : null,
      !isDone
        ? el("button", {
            type: "button",
            class: "btn text sm",
            "data-net-act": "thread-done",
            text: TX("network.action.done"),
            onclick: ev => netThreadStatus(thread.id, "done", ev.currentTarget),
          })
        : null,
    ),
  );

  const entries = Array.isArray(thread.entries) ? thread.entries : [];
  const typingNode = replying
    ? el(
        "div",
        { class: "net-typing", role: "status" },
        el("span", { class: "dot pri", "aria-hidden": "true" }),
        el("span", { class: "sup", text: TX("network.thread.waiting_reply") }),
      )
    : null;
  const timeline = el("div", { class: "net-tl" }, ...entries.map(netEntryNode), typingNode);
  const approval = netApprovalCard(thread);

  const msgKey = `msg:${thread.id}`;
  const msgIn = el("input", {
    class: "fi net-compose-in",
    type: "text",
    value: NET.drafts[msgKey] || "",
    disabled: composeLocked,
    placeholder: isBlocked
      ? TX("network.compose.disabled_blocked")
      : isDone
        ? TX("network.compose.disabled_done")
        : TX("network.compose.placeholder"),
    "aria-label": TX("network.compose.label"),
    "data-net-draft": msgKey,
    autocomplete: "off",
    oninput: ev => netSetDraft(msgKey, ev.currentTarget.value),
  });
  const sendBtn = el(
    "button",
    {
      type: "submit",
      disabled: composeLocked,
      class: `btn ${hasOpenApproval ? "tonal" : "pri"} sm net-compose-btn`,
      "data-net-act": "send-intervention",
    },
    el("span", { class: "net-send-full", text: TX("network.compose.send") }),
    el("span", { class: "net-send-short", text: TX("common.send") }),
  );
  const composer = el(
    "form",
    {
      class: "net-compose",
      onsubmit: ev => {
        ev.preventDefault();
        if (composeLocked) return;
        netSendIntervention(thread.id, msgIn.value, sendBtn);
      },
    },
    msgIn,
    sendBtn,
  );

  return el("div", { class: "card net-detail-card", "data-thread-detail": thread.id }, head, timeline, approval, composer);
}

function netThreadsView() {
  const hasActiveContact = NET.contacts.some(c => c.status === "active");
  if (!NET.threads.length) {
    if (!NET.contacts.length) return netOnboardingCard();
    return emptyNode(TX("network.threads.empty"), null, {
      more: [
        el("div", { class: "sup", text: TX("network.threads.empty_hint") }),
        hasActiveContact ? el("button", { type: "button", class: "btn tonal sm", "data-net-act": "new-thread", text: TX("network.action.new_thread"), onclick: () => netStartThreadDialog() }) : null,
      ],
    });
  }

  const listPane = el(
    "div",
    { class: "net-tlist-pane" },
    hasActiveContact
      ? el(
          "div",
          { class: "net-tlist-head" },
          el("span", { class: "sec", text: TX("network.tab.threads") }),
          el("button", {
            type: "button",
            class: "btn tonal sm",
            "data-net-act": "new-thread",
            text: TX("network.action.new_thread"),
            onclick: () => netStartThreadDialog(),
          }),
        )
      : null,
    el("div", { class: "list net-tlist" }, ...NET.threads.map(netThreadRow)),
  );

  const detailPane = el("div", { class: "net-detail-pane" }, netThreadDetail());
  return el("div", { class: "net-split", "data-open": NET.selThread ? "1" : "0" }, listPane, detailPane);
}

function netRender() {
  const root = $("#v-network");
  if (!root) return;
  const activeEl = document.activeElement;
  const draftKey = activeEl && root.contains(activeEl) ? activeEl.getAttribute("data-net-draft") : null;
  const selStart = draftKey && typeof activeEl.selectionStart === "number" ? activeEl.selectionStart : null;
  const selEnd = draftKey && typeof activeEl.selectionEnd === "number" ? activeEl.selectionEnd : null;

  const prevCard = root.querySelector(".net-detail-card[data-thread-detail]");
  const prevThreadId = prevCard ? prevCard.getAttribute("data-thread-detail") : "";
  const prevTl = prevCard ? prevCard.querySelector(".net-tl") : null;
  const prevScrollTop = prevTl ? prevTl.scrollTop : 0;
  const wasAtBottom = !prevTl || prevTl.scrollHeight - prevTl.scrollTop - prevTl.clientHeight < 48;

  const nodes = [netTopBar()];
  if (!NET.loaded && !NET.fail) {
    nodes.push(emptyNode(TX("common.loading")));
  } else if (NET.fail && !NET.contacts.length && !NET.threads.length) {
    nodes.push(emptyNode(TX("network.load_failed"), () => netLoadAll(false)));
  } else if (NET.tab === "contacts") {
    nodes.push(netContactsView());
  } else {
    nodes.push(netThreadsView());
  }

  clear(root).append(...nodes);

  const nextCard = root.querySelector(".net-detail-card[data-thread-detail]");
  const nextThreadId = nextCard ? nextCard.getAttribute("data-thread-detail") : "";
  const nextTl = nextCard ? nextCard.querySelector(".net-tl") : null;
  if (nextTl) {
    if (!prevThreadId || nextThreadId !== prevThreadId || wasAtBottom) {
      nextTl.scrollTop = nextTl.scrollHeight;
    } else {
      nextTl.scrollTop = prevScrollTop;
    }
  }

  if (draftKey) {
    const nextEl = root.querySelector(`[data-net-draft="${CSS.escape(draftKey)}"]`);
    if (nextEl) {
      nextEl.focus({ preventScroll: true });
      if (selStart !== null && selEnd !== null && typeof nextEl.setSelectionRange === "function") {
        nextEl.setSelectionRange(selStart, selEnd);
      }
    }
  }
}
