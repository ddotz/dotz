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

function netScopeLabels(policy) {
  if (!policy) return [];
  const out = [];
  if (policy.availability) out.push(TX("network.scope.availability"));
  if (policy.preferences) out.push(TX("network.scope.preferences"));
  if (policy.sharedSpaces) out.push(TX("network.scope.shared_spaces"));
  if (policy.autoReply) out.push(TX("network.scope.auto_reply"));
  if (policy.askBeforeCommit) out.push(TX("network.scope.ask_before_commit"));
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

function netTopBar() {
  const waitCount = NET.threads.filter(t => t.status === "waiting_approval" || (t.pending && t.pending.status === "open")).length;
  const reqCount = NET.contacts.filter(c => c.status === "pending_in").length;

  const tabs = segKeep(
    el(
      "div",
      { class: "net-tabs", role: "tablist" },
      el(
        "button",
        {
          type: "button",
          role: "tab",
          class: `net-tab${NET.tab === "threads" ? " on" : ""}`,
          "aria-selected": String(NET.tab === "threads"),
          "data-net-tab": "threads",
          onclick: () => netSetTab("threads"),
        },
        el("span", { text: TX("network.tab.threads") }),
        waitCount ? el("span", { class: "nb unreplied", text: String(waitCount) }) : null,
      ),
      el(
        "button",
        {
          type: "button",
          role: "tab",
          class: `net-tab${NET.tab === "contacts" ? " on" : ""}`,
          "aria-selected": String(NET.tab === "contacts"),
          "data-net-tab": "contacts",
          onclick: () => netSetTab("contacts"),
        },
        el("span", { text: TX("network.tab.contacts") }),
        reqCount ? el("span", { class: "nb unreplied", text: String(reqCount) }) : null,
      ),
    ),
  );

  const actions = el(
    "div",
    { class: "net-top-acts" },
    el(
      "button",
      {
        type: "button",
        class: "btn tonal sm",
        "data-net-act": "invite-create",
        onclick: () => netInviteCreateDialog(),
      },
      icon("add"),
      el("span", { text: TX("network.action.invite_create") }),
    ),
    el("button", {
      type: "button",
      class: "btn tonal sm",
      "data-net-act": "invite-accept",
      text: TX("network.action.invite_accept"),
      onclick: () => netInviteAcceptDialog(),
    }),
    el("button", {
      type: "button",
      class: "btn text sm",
      "data-net-act": "profile",
      text: TX("network.action.profile"),
      onclick: () => netProfileDialog(),
    }),
  );

  return el("div", { class: "net-top" }, tabs, actions);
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

  if (!NET.contacts.length) {
    return emptyNode(TX("network.contacts.empty"), null, {
      more: [el("div", { class: "sup", text: TX("network.contacts.empty_hint") })],
    });
  }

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
    return emptyNode(TX("network.threads.empty"), null, {
      more: [
        el("div", { class: "sup", text: TX("network.threads.empty_hint") }),
        hasActiveContact
          ? el("button", {
              type: "button",
              class: "btn tonal sm",
              "data-net-act": "new-thread",
              text: TX("network.action.new_thread"),
              onclick: () => netStartThreadDialog(),
            })
          : null,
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
