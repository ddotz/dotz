const NET = {
  me: null,
  settings: null,
  contacts: [],
  threads: [],
  loaded: false,
  fail: false,
  tab: "threads",
  selThread: "",
  detail: null,
  loading: false,
  drafts: {},
  replying: new Set(),
};

const NET_PRESET_DEFAULTS = {
  family: { availability: true, preferences: false, sharedSpaces: true, autoReply: true, askBeforeCommit: true },
  friend: { availability: true, preferences: false, sharedSpaces: false, autoReply: true, askBeforeCommit: true },
  colleague: { availability: true, preferences: false, sharedSpaces: false, autoReply: false, askBeforeCommit: true },
  custom: { availability: false, preferences: false, sharedSpaces: false, autoReply: false, askBeforeCommit: true },
};

function netDeliveryToast(r, okMsg) {
  if (r && r.delivery && r.delivery.ok === false) {
    toast(
      r.delivery.error ? TX("network.delivery.failed_detail", { err: r.delivery.error }) : TX("network.delivery.queued"),
      true,
    );
    return;
  }
  toast(okMsg);
}

function netIsReplying(thread, isBlocked) {
  if (!thread || isBlocked || thread.status !== "active") return false;
  if (thread.pending && thread.pending.status === "open") return false;
  if (NET.replying.has(thread.id) || thread.replying) return true;
  const entries = Array.isArray(thread.entries) ? thread.entries : [];
  const last = entries.length ? entries[entries.length - 1] : null;
  return !!(last && (last.from === "me" || last.from === "owner"));
}

function netUpsertContact(contact) {
  if (!contact || !contact.userId) return;
  const idx = NET.contacts.findIndex(c => c.userId === contact.userId);
  if (idx >= 0) NET.contacts[idx] = contact;
  else NET.contacts.unshift(contact);
}

function netThreadNewer(next, prev, forceSameMs) {
  if (!prev) return true;
  const a = Date.parse(next.updatedAt || "") || 0;
  const b = Date.parse(prev.updatedAt || "") || 0;
  if (a && b && a !== b) return a > b;
  const nA = Array.isArray(next.entries) ? next.entries.length : 0;
  const nB = Array.isArray(prev.entries) ? prev.entries.length : 0;
  if (nA !== nB) return nA > nB;
  return !!forceSameMs;
}

function netUpsertThread(thread, forceSameMs) {
  if (!thread || !thread.id) return;
  const idx = NET.threads.findIndex(t => t.id === thread.id);
  const prev = idx >= 0 ? NET.threads[idx] : (NET.selThread === thread.id ? NET.detail : null);
  if (!netThreadNewer(thread, prev, forceSameMs)) return;
  if (idx >= 0) NET.threads[idx] = thread;
  else NET.threads.unshift(thread);
  NET.threads.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  if (NET.selThread === thread.id) NET.detail = thread;
}

function netSetDraft(key, value) {
  if (!value) delete NET.drafts[key];
  else NET.drafts[key] = value;
}

function netSetTab(tab) {
  NET.tab = tab === "contacts" ? "contacts" : "threads";
  if (current === "network") netRender();
}

async function netSelectThread(threadId) {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  NET.selThread = id;
  NET.tab = "threads";
  NET.detail = id ? NET.threads.find(t => t.id === id) || null : null;
  navSync("network", id ? `network/${enc(id)}` : "network");
  if (current === "network") netRender();
  if (!id) return;
  NET.loading = true;
  if (current === "network") netRender();
  try {
    const r = await api(`/api/network/threads/${enc(id)}`);
    if (NET.selThread === id && r && r.thread) netUpsertThread(r.thread);
  } catch (e) {
    toast(e.message, true);
  } finally {
    NET.loading = false;
    if (current === "network") netRender();
  }
}

async function netLoadAll(silent) {
  if (!silent) NET.fail = false;
  try {
    const [meRes, contactsRes, threadsRes] = await Promise.all([
      api("/api/network/me"),
      api("/api/network/contacts"),
      api("/api/network/threads"),
    ]);
    NET.me = meRes.identity || null;
    NET.settings = meRes.settings || {};
    NET.contacts = Array.isArray(contactsRes.items) ? contactsRes.items : [];
    const prevById = new Map(NET.threads.map(t => [t.id, t]));
    const incoming = Array.isArray(threadsRes.items) ? threadsRes.items : [];
    NET.threads = incoming.map(t => {
      const prev = prevById.get(t.id);
      return prev && !netThreadNewer(t, prev) ? prev : t;
    });
    NET.loaded = true;
    NET.fail = false;
    if (NET.selThread) {
      const hit = NET.threads.find(t => t.id === NET.selThread);
      if (hit && netThreadNewer(hit, NET.detail)) NET.detail = hit;
    } else if (innerWidth >= 1100 && NET.threads.length) {
      NET.selThread = NET.threads[0].id;
      NET.detail = NET.threads[0];
    }
  } catch (e) {
    if (!silent) NET.fail = true;
    else toast(e.message, true);
  }
  if (current === "network") netRender();
}

async function netCopy(text) {
  const ok = await copyText(text);
  toast(ok ? TX("network.invite.copied") : TX("network.invite.copy_failed"), !ok);
}

function netInviteCreateDialog() {
  const settings = NET.settings || {};
  const hasEndpoint = !!(String(settings.directUrl || "").trim() || String(settings.relayUrl || "").trim());
  let ttlHours = 72;
  let closeRef = () => {};
  const noteInput = el("input", {
    class: "fi",
    type: "text",
    placeholder: TX("network.invite.note_ph"),
    autocomplete: "off",
  });
  const resultBox = el("div", { class: "net-inv-out", hidden: true });
  const ttlChoices = [
    [24, TX("network.invite.ttl_24")],
    [72, TX("network.invite.ttl_72")],
    [168, TX("network.invite.ttl_168")],
  ];
  const ttlRow = el("div", { class: "chips net-dlg-chips", role: "radiogroup", "aria-label": TX("network.invite.ttl_label") });
  function paintTtl() {
    clear(ttlRow).append(
      ...ttlChoices.map(([hrs, label]) =>
        el("button", {
          type: "button",
          role: "radio",
          class: `chip${ttlHours === hrs ? " on" : ""}`,
          "aria-checked": String(ttlHours === hrs),
          text: label,
          onclick: () => {
            ttlHours = hrs;
            paintTtl();
          },
        }),
      ),
    );
  }
  paintTtl();

  const warnBox = !hasEndpoint
    ? el(
        "div",
        { class: "card att net-warn-box" },
        el("div", { class: "sup", text: TX("network.invite.no_endpoint_warn") }),
        el("div", { class: "row" }, el("button", { type: "button", class: "btn tonal sm", "data-net-act": "setup-endpoint", text: TX("network.invite.setup_endpoint"), onclick: () => { closeRef(); netProfileDialog(); } })),
      )
    : null;

  const body = el(
    "div",
    { class: "col" },
    warnBox,
    el("div", { class: "tf" }, el("label", { text: TX("network.invite.note_label") }), noteInput),
    el("div", { class: "tf" }, el("span", { class: "lb", text: TX("network.invite.ttl_label") }), ttlRow),
    resultBox,
  );

  const h = dialog({
    classic: true,
    title: TX("network.invite.create_title"),
    body,
    actions: [
      { label: TX("common.close"), onclick: c => c() },
      {
        label: TX("network.invite.generate"),
        kind: "pri",
        disabled: !hasEndpoint,
        onclick: async (_close, btn) => {
          await busy(btn, async () => {
            const note = noteInput.value.trim();
            const r = await api("/api/network/invites", "POST", {
              ttlHours,
              ...(note ? { note } : {}),
            });
            resultBox.hidden = false;
            clear(resultBox).append(
              el("code", { class: "net-code", text: r.code }),
              el(
                "div",
                { class: "row net-inv-meta" },
                el("span", { class: "sup", text: TX("network.invite.expires", { at: kstStamp(r.invite.expiresAt) }) }),
                el("span", { class: "sp" }),
                el("button", {
                  type: "button",
                  class: "btn tonal sm",
                  text: TX("network.action.copy"),
                  onclick: () => netCopy(r.code),
                }),
              ),
            );
            h.setActions([{ label: TX("common.close"), kind: "pri", onclick: c => c() }]);
          });
        },
      },
    ],
  });
  closeRef = h.close;
}

function netInviteAcceptDialog() {
  const codeArea = el("textarea", {
    class: "fi net-ta",
    rows: "4",
    placeholder: TX("network.invite.code_ph"),
    autocomplete: "off",
    spellcheck: "false",
  });
  const body = el(
    "div",
    { class: "col" },
    el("div", { class: "tf" }, el("label", { text: TX("network.invite.code_label") }), codeArea),
  );
  dialog({
    classic: true,
    title: TX("network.invite.accept_title"),
    body,
    actions: [
      { label: TX("common.cancel"), onclick: c => c() },
      {
        label: TX("network.invite.accept_submit"),
        kind: "pri",
        onclick: async (close, btn) => {
          const code = codeArea.value.trim();
          if (!code) return;
          await busy(btn, async () => {
            const r = await api("/api/network/invites/accept", "POST", { code });
            if (r && r.contact) netUpsertContact(r.contact);
            NET.tab = "contacts";
            close();
            netDeliveryToast(r, TX("network.invite.accepted"));
            if (current === "network") netRender();
            netLoadAll(true);
          });
        },
      },
    ],
  });
}

function netProfileDialog() {
  const me = NET.me || {};
  const settings = NET.settings || {};
  const nameIn = el("input", { class: "fi", type: "text", value: settings.displayName || me.displayName || "" });
  const directIn = el("input", { class: "fi", type: "url", value: settings.directUrl || "", placeholder: "https://..." });
  const relayIn = el("input", { class: "fi", type: "url", value: settings.relayUrl || "", placeholder: "https://..." });
  const pullBtn = el("button", {
    type: "button",
    class: "btn tonal sm",
    text: TX("network.action.relay_pull"),
    onclick: ev =>
      busy(ev.currentTarget, async () => {
        const liveRelay = relayIn.value.trim();
        const r = await api("/api/network/relay/pull", "POST", liveRelay ? { relayUrl: liveRelay } : {});
        if (r && Array.isArray(r.errors) && r.errors.length) {
          toast(TX("network.profile.relay_error", { n: r.errors.length, err: String(r.errors[0] || "") }), true);
        } else {
          toast(TX("network.profile.relay_pulled", { n: Number(r.pulled || 0) }));
        }
        await netLoadAll(true);
      }),
  });
  const idRow = el(
    "div",
    { class: "row net-id-row" },
    el("code", { class: "net-code-sm", text: me.userId || "" }),
    me.userId
      ? el("button", {
          type: "button",
          class: "btn text sm",
          text: TX("network.action.copy"),
          onclick: () => netCopy(me.userId),
        })
      : null,
  );
  const body = el(
    "div",
    { class: "col" },
    el("div", { class: "tf" }, el("span", { class: "lb", text: TX("network.profile.user_id") }), idRow),
    el("div", { class: "tf" }, el("label", { text: TX("network.profile.name") }), nameIn),
    el("div", { class: "tf" }, el("label", { text: TX("network.profile.direct_url") }), directIn),
    el("div", { class: "tf" }, el("label", { text: TX("network.profile.relay_url") }), relayIn),
    el("div", { class: "row" }, pullBtn),
  );
  dialog({
    classic: true,
    title: TX("network.profile.title"),
    body,
    actions: [
      { label: TX("common.cancel"), onclick: c => c() },
      {
        label: TX("common.save"),
        kind: "pri",
        onclick: async (close, btn) => {
          await busy(btn, async () => {
            const r = await api("/api/network/me", "PATCH", {
              displayName: nameIn.value.trim(),
              directUrl: directIn.value.trim(),
              relayUrl: relayIn.value.trim(),
            });
            NET.me = r.identity || NET.me;
            NET.settings = r.settings || NET.settings;
            close();
            toast(TX("network.profile.saved"));
            if (current === "network") netRender();
          });
        },
      },
    ],
  });
}

async function netApproveContact(contact, btn) {
  await busy(btn, async () => {
    const r = await api(`/api/network/contacts/${enc(contact.userId)}/approve`, "POST", {});
    if (r && r.contact) netUpsertContact(r.contact);
    netDeliveryToast(r, TX("network.contact.approved", { name: contact.displayName }));
    if (current === "network") netRender();
  });
}

async function netToggleVerify(contact, verified, btn) {
  let ok = false;
  await busy(btn, async () => {
    const r = await api(`/api/network/contacts/${enc(contact.userId)}/verify`, "POST", { verified: !!verified });
    if (r && r.contact) netUpsertContact(r.contact);
    else netUpsertContact({ ...contact, verified: !!verified });
    ok = true;
    toast(verified ? TX("network.safety.verified_toast") : TX("network.safety.unverified_toast"));
    if (current === "network") netRender();
  });
  return ok;
}

async function netToggleBlock(contact, blocked, btn) {
  await busy(btn, async () => {
    const r = await api(`/api/network/contacts/${enc(contact.userId)}/block`, "POST", { blocked });
    if (r && r.contact) netUpsertContact(r.contact);
    toast(blocked ? TX("network.contact.blocked", { name: contact.displayName }) : TX("network.contact.unblocked", { name: contact.displayName }));
    if (current === "network") netRender();
  });
}

async function netRemoveContact(contact) {
  const ok = await ask(
    TX("network.contact.remove_title", { name: contact.displayName }),
    TX("network.contact.remove_body"),
    TX("network.action.remove"),
    true,
  );
  if (!ok) return false;
  try {
    await api(`/api/network/contacts/${enc(contact.userId)}`, "DELETE");
    NET.contacts = NET.contacts.filter(c => c.userId !== contact.userId);
    toast(TX("network.contact.removed", { name: contact.displayName }));
    if (current === "network") netRender();
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

function netPolicyDialog(contact) {
  const st = { ...contact.policy };
  let verified = !!contact.verified;
  const presets = ["family", "friend", "colleague", "custom"];
  const presetRow = el("div", { class: "chips net-dlg-chips", role: "radiogroup", "aria-label": TX("network.preset.label") });
  const scopeList = el("div", { class: "list" });
  const safetyHead = el("div", { class: "heads" });
  const verifySlot = el("div", { class: "row net-verify-row" });
  const notesArea = el("textarea", {
    class: "fi net-ta",
    rows: "3",
    placeholder: TX("network.scope.custom_notes_ph"),
  });
  notesArea.value = st.customNotes || "";

  const scopeFields = [
    ["availability", TX("network.scope.availability"), TX("network.scope.availability_desc")],
    ["preferences", TX("network.scope.preferences"), TX("network.scope.preferences_desc")],
    ["sharedSpaces", TX("network.scope.shared_spaces"), TX("network.scope.shared_spaces_desc")],
    ["autoReply", TX("network.scope.auto_reply"), TX("network.scope.auto_reply_desc")],
    ["askBeforeCommit", TX("network.scope.ask_before_commit"), TX("network.scope.ask_before_commit_desc")],
  ];

  function paintSafety() {
    clear(safetyHead).append(
      el("span", { class: "sup", text: TX("network.safety_number") }),
      verified ? el("span", { class: "tag ok", text: TX("network.safety.verified_badge") }) : null,
    );
    clear(verifySlot).append(
      el(
        "button",
        {
          type: "button",
          role: "checkbox",
          class: `chip net-verify-btn${verified ? " on" : ""}`,
          "aria-checked": String(verified),
          "data-net-act": "verify-safety",
          onclick: async ev => {
            const next = !verified;
            const changed = await netToggleVerify(contact, next, ev.currentTarget);
            if (changed) {
              verified = next;
              paintSafety();
            }
          },
        },
        icon(verified ? "checkCircle" : "radio"),
        el("span", { text: TX("network.safety.verify_label") }),
      ),
    );
  }

  function paintForm() {
    clear(presetRow).append(
      ...presets.map(p =>
        el("button", {
          type: "button",
          role: "radio",
          class: `chip${st.preset === p ? " on" : ""}`,
          "aria-checked": String(st.preset === p),
          text: netPresetLabel(p),
          onclick: () => {
            st.preset = p;
            Object.assign(st, NET_PRESET_DEFAULTS[p]);
            paintForm();
          },
        }),
      ),
    );
    clear(scopeList).append(
      ...scopeFields.map(([key, label, desc]) =>
        el(
          "div",
          { class: "li" },
          el(
            "span",
            { class: "tx" },
            el("div", { class: "hd", text: label }),
            el("div", { class: "sup", text: desc }),
          ),
          liEnd(
            kkSwitch(!!st[key], label, `net-scope:${key}`, next => {
              st[key] = next;
              st.preset = "custom";
              paintForm();
            }),
          ),
        ),
      ),
    );
  }
  paintSafety();
  paintForm();

  const isBlocked = contact.status === "blocked";
  let closeRef = () => {};
  const dangerRow = el(
    "div",
    { class: "row net-policy-danger" },
    el("button", {
      type: "button",
      class: "btn tonal sm",
      text: isBlocked ? TX("network.action.unblock") : TX("network.action.block"),
      onclick: async ev => {
        await netToggleBlock(contact, !isBlocked, ev.currentTarget);
        closeRef();
      },
    }),
    el("button", {
      type: "button",
      class: "btn text sm err-t",
      text: TX("network.action.remove"),
      onclick: async () => {
        const gone = await netRemoveContact(contact);
        if (gone) closeRef();
      },
    }),
  );

  const body = el(
    "div",
    { class: "col" },
    el(
      "div",
      { class: "net-safety-box" },
      safetyHead,
      el(
        "div",
        { class: "row net-safety-row" },
        el("code", { class: "net-safety-num", text: contact.safetyNumber || "" }),
        contact.safetyNumber
          ? el("button", {
              type: "button",
              class: "btn tonal sm net-safety-copy",
              text: TX("network.action.copy"),
              onclick: () => netCopy(contact.safetyNumber),
            })
          : null,
      ),
      el("span", { class: "sup", text: TX("network.safety_hint") }),
      verifySlot,
    ),
    el("div", { class: "tf" }, el("span", { class: "lb", text: TX("network.preset.label") }), presetRow),
    scopeList,
    el("div", { class: "tf" }, el("label", { text: TX("network.scope.custom_notes") }), notesArea),
    dangerRow,
  );

  const h = dialog({
    classic: true,
    title: TX("network.policy.title", { name: contact.displayName }),
    body,
    actions: [
      { label: TX("common.cancel"), onclick: c => c() },
      {
        label: TX("common.save"),
        kind: "pri",
        onclick: async (close, btn) => {
          await busy(btn, async () => {
            const r = await api(`/api/network/contacts/${enc(contact.userId)}/policy`, "PATCH", {
              preset: st.preset,
              availability: !!st.availability,
              preferences: !!st.preferences,
              sharedSpaces: !!st.sharedSpaces,
              autoReply: !!st.autoReply,
              askBeforeCommit: !!st.askBeforeCommit,
              customNotes: notesArea.value.trim(),
            });
            if (r && r.contact) netUpsertContact(r.contact);
            close();
            toast(TX("network.policy.saved"));
            if (current === "network") netRender();
          });
        },
      },
    ],
  });
  closeRef = h.close;
}

function netStartThreadDialog(preselectedContact) {
  const active = NET.contacts.filter(c => c.status === "active");
  if (!active.length) {
    netSetTab("contacts");
    return;
  }
  let contactId = preselectedContact ? preselectedContact.userId : active[0].userId;
  let isProposal = false;

  const contactChips = el("div", { class: "chips net-dlg-chips", role: "radiogroup", "aria-label": TX("network.start.contact") });
  function paintContacts() {
    clear(contactChips).append(
      ...active.map(c =>
        el("button", {
          type: "button",
          role: "radio",
          class: `chip${contactId === c.userId ? " on" : ""}`,
          "aria-checked": String(contactId === c.userId),
          text: c.displayName,
          onclick: () => {
            contactId = c.userId;
            paintContacts();
          },
        }),
      ),
    );
  }
  paintContacts();

  const topicIn = el("input", { class: "fi", type: "text", placeholder: TX("network.start.topic_ph"), autocomplete: "off" });
  const textArea = el("textarea", { class: "fi net-ta", rows: "3", placeholder: TX("network.start.text_ph") });
  const propSlot = el("div", { class: "list" });
  function paintProp() {
    clear(propSlot).append(
      el(
        "div",
        { class: "li" },
        el("span", { class: "tx" }, el("div", { class: "hd", text: TX("network.start.proposal") })),
        liEnd(
          kkSwitch(isProposal, TX("network.start.proposal"), "net-start:proposal", next => {
            isProposal = next;
            paintProp();
          }),
        ),
      ),
    );
  }
  paintProp();

  const body = el(
    "div",
    { class: "col" },
    el("div", { class: "tf" }, el("span", { class: "lb", text: TX("network.start.contact") }), contactChips),
    el("div", { class: "tf" }, el("label", { text: TX("network.start.topic") }), topicIn),
    el("div", { class: "tf" }, el("label", { text: TX("network.start.text") }), textArea),
    propSlot,
  );

  dialog({
    classic: true,
    title: TX("network.start.title"),
    body,
    actions: [
      { label: TX("common.cancel"), onclick: c => c() },
      {
        label: TX("network.start.submit"),
        kind: "pri",
        onclick: async (close, btn) => {
          const topic = topicIn.value.trim();
          const text = textArea.value.trim();
          if (!contactId || !topic || !text) return;
          await busy(btn, async () => {
            const r = await api("/api/network/threads", "POST", {
              contactId,
              topic,
              text,
              kind: isProposal ? "proposal" : "message",
            });
            if (r && r.thread) {
              netUpsertThread(r.thread, true);
              NET.selThread = r.thread.id;
              NET.detail = r.thread;
              NET.tab = "threads";
              navSync("network", `network/${enc(r.thread.id)}`);
            }
            close();
            netDeliveryToast(r, TX("network.start.created"));
            if (current === "network") netRender();
          });
        },
      },
    ],
  });
}

async function netThreadStatus(threadId, status, btn) {
  await busy(btn, async () => {
    const r = await api(`/api/network/threads/${enc(threadId)}/status`, "POST", { status });
    if (r && r.thread) netUpsertThread(r.thread, true);
    toast(TX("network.status.updated"));
    if (current === "network") netRender();
  });
}

async function netResolveApproval(threadId, approvalId, decision, editedText, btn) {
  await busy(btn, async () => {
    const payload = { approvalId, decision };
    if (decision === "edit") payload.editedText = editedText;
    const r = await api(`/api/network/threads/${enc(threadId)}/approve`, "POST", payload);
    if (r && r.thread) netUpsertThread(r.thread, true);
    delete NET.drafts[`apr:${approvalId}`];
    const msg =
      decision === "approve"
        ? TX("network.approval.resolved_approve")
        : decision === "edit"
          ? TX("network.approval.resolved_edit")
          : TX("network.approval.resolved_reject");
    if (decision === "reject") toast(msg);
    else netDeliveryToast(r, msg);
    if (current === "network") netRender();
  });
}

async function netSendIntervention(threadId, text, btn) {
  const clean = String(text || "").trim();
  if (!clean) return;
  await busy(btn, async () => {
    const r = await api(`/api/network/threads/${enc(threadId)}/send`, "POST", {
      text: clean,
      from: "owner",
      kind: "intervention",
    });
    if (r && r.thread) netUpsertThread(r.thread, false);
    netSetDraft(`msg:${threadId}`, "");
    netDeliveryToast(r, TX("network.compose.sent"));
    if (current === "network") netRender();
  });
}

function netLive(e) {
  if (!e || typeof e !== "object") return;
  if (e.event === "auto_reply_started" && e.threadId) NET.replying.add(e.threadId);
  if (e.contact) netUpsertContact(e.contact);
  if (e.thread) {
    NET.replying.delete(e.thread.id);
    netUpsertThread(e.thread, true);
  }
  if (current === "network") {
    netRender();
    if (!e.contact && !e.thread && e.event !== "auto_reply_started") netLoadAll(true);
  }
}

function netRoute(tgt) {
  const id = typeof tgt === "string" ? tgt.trim() : "";
  if (id) { NET.selThread = id; NET.tab = "threads"; }
}
function netHash(tgt) {
  const id = (typeof tgt === "string" && tgt.trim()) || NET.selThread;
  return id ? `network/${enc(id)}` : "network";
}
function netTitle() { return TX("common.network"); }
function netEnter(tgt) { netRoute(tgt); netRender(); netLoadAll(false); }
function netBack() {
  if (innerWidth < 1100 && NET.tab === "threads" && NET.selThread) {
    NET.selThread = "";
    NET.detail = null;
    navSync("network", "network");
    netRender();
    return true;
  }
  return false;
}
function netAway() {}
screenHooks("network", { enter: netEnter, route: netRoute, hash: netHash, title: netTitle, back: netBack, away: netAway });
