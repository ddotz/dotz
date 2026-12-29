const NET = {
  me: null,
  settings: null,
  effective: null,
  readiness: null,
  relayProvision: null,
  pendingInvite: "",
  onboardHint: "",
  contacts: [],
  invites: [],
  sharedSpaces: [],
  threads: [],
  loaded: false,
  fail: false,
  tab: "threads",
  selThread: "",
  detail: null,
  loading: false,
  drafts: {},
  replying: new Set(),
  replyingTimers: {},
};

const NET_PRESET_DEFAULTS = {
  family: { availability: true, preferences: false, sharedSpaces: true, autoReply: true, askBeforeCommit: true, meshRelay: true },
  friend: { availability: true, preferences: false, sharedSpaces: true, autoReply: true, askBeforeCommit: true, meshRelay: false },
  colleague: { availability: true, preferences: false, sharedSpaces: true, autoReply: false, askBeforeCommit: true, meshRelay: false },
  custom: { availability: false, preferences: false, sharedSpaces: false, autoReply: false, askBeforeCommit: true, meshRelay: false },
};

function netDeliveryToast(r, okMsg) {
  if (r && r.delivery && r.delivery.ok === false) {
    toast(r.delivery.error ? TX("network.delivery.failed_detail", { err: r.delivery.error }) : TX("network.delivery.queued"), true);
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
  NET.loading = false;
  navSync("network", id ? `network/${enc(id)}` : "network");
  if (current === "network") netRender();
  if (!id) return;
  NET.loading = true;
  if (current === "network") netRender();
  try {
    const r = await api(`/api/network/threads/${enc(id)}`);
    if (NET.selThread !== id) return;
    if (r && r.thread) netUpsertThread(r.thread);
  } catch (e) {
    if (NET.selThread !== id) return;
    toast(e.message, true);
  } finally {
    if (NET.selThread !== id) return;
    NET.loading = false; if (current === "network") netRender();
  }
}

async function netLoadAll(silent) {
  if (!silent) NET.fail = false;
  try {
    const [meRes, contactsRes, threadsRes, invitesRes] = await Promise.all([
      api("/api/network/me"),
      api("/api/network/contacts"),
      api("/api/network/threads"),
      api("/api/network/invites").catch(err => { void err; return { items: [] }; }),
    ]);
    netApplyMe(meRes);
    NET.contacts = Array.isArray(contactsRes.items) ? contactsRes.items : [];
    NET.sharedSpaces = Array.isArray(contactsRes.sharedSpaces) ? contactsRes.sharedSpaces : [];
    NET.invites = Array.isArray(invitesRes && invitesRes.items) ? invitesRes.items : [];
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

function netApplyMe(r) {
  if (!r || typeof r !== "object") return;
  if (r.identity) NET.me = r.identity;
  if (r.settings) NET.settings = r.settings;
  if (r.effective) NET.effective = r.effective;
  if (r.readiness) NET.readiness = r.readiness;
  else if (r.effective) NET.readiness = null;
  if (r.relayProvision) NET.relayProvision = r.relayProvision;
}

function netEffective() {
  if (NET.effective) return NET.effective;
  const s = NET.settings || {};
  const d = String(s.directUrl || "").trim();
  const r = String(s.relayUrl || "").trim();
  return { effectiveDirectUrl: d || "", effectiveRelayUrl: r || "", directSource: d ? "manual" : "none", relaySource: r ? "manual" : "none", ready: !!(d || r) };
}

function netReadiness() {
  const srv = NET.readiness;
  if (srv && typeof srv === "object") return { ...srv, installHint: NET.onboardHint || srv.installHint || "" };
  const eff = netEffective();
  const direct = String(eff.effectiveDirectUrl || "").trim();
  const relay = String(eff.effectiveRelayUrl || "").trim();
  const src = String(eff.directSource || "");
  const dl = direct.toLowerCase();
  const hasMeshHelper = NET.contacts.some(c => c.status === "active" && c.policy && c.policy.meshRelay);
  let method = "none";
  if (src === "tunnel" || dl.includes("trycloudflare.com")) method = "quick_tunnel";
  else if (src === "funnel" || dl.includes(".ts.net")) method = "tailscale_funnel";
  else if (direct) method = "direct";
  else if (relay) method = "relay";
  else if (hasMeshHelper) method = "mesh";
  return { ready: method !== "none", method, hasMeshHelper, installHint: NET.onboardHint || "" };
}

async function netAutoConnect(btn, hooks) {
  await busy(btn, async () => {
    try {
      const r = await api("/api/network/connect/auto", "POST", {});
      NET.onboardHint = "";
      netApplyMe(r);
      netDeliveryToast(null, TX("network.auto.ok"));
      if (hooks && hooks.onReady) hooks.onReady(r);
      if (current === "network") netRender();
    } catch (e) {
      if (e && e.data && e.data.installHint) {
        NET.onboardHint = e.data.installHint;
        if (hooks && hooks.onInstallHint) hooks.onInstallHint(e.data.installHint);
        if (current === "network") netRender();
      }
      throw e;
    }
  });
}

async function netProvisionRelay(btn, hooks) {
  await busy(btn, async () => {
    try {
      const r = await api("/api/network/relay/provision", "POST", {});
      netApplyMe(r);
      toast(TX("network.relay.provision_ok"));
      if (hooks && hooks.onReady) hooks.onReady(r);
      if (current === "network") netRender();
    } catch (e) {
      if (e && e.data && e.data.code === "cf_auth_required" && hooks && hooks.onAuthRequired) hooks.onAuthRequired(e.data.loginHint || "bunx wrangler login");
      throw e;
    }
  });
}

async function netTriggerRelayLogin(btn) {
  await busy(btn, async () => { await api("/api/network/relay/login", "POST", {}); toast(TX("network.relay.login_started")); });
}
async function netDisconnectRelay(btn, hooks) {
  await busy(btn, async () => {
    const r = await api("/api/network/me", "PATCH", { relayUrl: "", peerRelayUrl: "" });
    netApplyMe(r);
    toast(TX("network.relay.disconnected"));
    if (hooks && hooks.onDone) hooks.onDone(r);
    if (current === "network") netRender();
  });
}

async function netPullMesh(btn) {
  await busy(btn, async () => {
    const r = await api("/api/network/mesh/pull", "POST", {});
    const count = Number((r && r.pulled) || 0);
    toast(count > 0 ? TX("network.mesh.pulled_toast", { count }) : TX("network.mesh.empty_toast"));
    if (count > 0) await netLoadAll(true);
  });
}

async function netCopy(text) {
  const ok = await copyText(text);
  toast(ok ? TX("network.invite.copied") : TX("network.invite.copy_failed"), !ok);
}

function netInviteCreateDialog() {
  let ttlHours = 0;
  let spaceId = "";
  let spaceRole = "editor";
  let ownedSpaces = [];
  let generated = false;
  let dialogHandle = null;
  const noteInput = el("input", { class: "fi", type: "text", placeholder: TX("network.invite.note_ph"), autocomplete: "off" });
  const spaceSlot = el("div", { class: "col net-inv-space-slot" });
  const hintSlot = el("div", { hidden: true });
  const resultBox = el("div", { class: "net-inv-out", hidden: true });
  const ttlChoices = [[24, TX("network.invite.ttl_24")], [72, TX("network.invite.ttl_72")], [168, TX("network.invite.ttl_168")], [0, TX("network.invite.ttl_never")]];
  const ttlRow = el("div", { class: "chips net-dlg-chips", role: "radiogroup", "aria-label": TX("network.invite.ttl_label") });
  function paintTtl() {
    clear(ttlRow).append(...ttlChoices.map(([hrs, label]) =>
      el("button", { type: "button", role: "radio", class: `chip${ttlHours === hrs ? " on" : ""}`, "aria-checked": String(ttlHours === hrs), text: label, onclick: () => { ttlHours = hrs; paintTtl(); } })));
  }
  function paintSpace() {
    const spBtn = selectButton({
      label: TX("network.invite.space_label"),
      items: [{ value: "", label: TX("network.invite.space_none") }, ...ownedSpaces.map(s => ({ value: s.id, label: s.title || s.id }))],
      value: spaceId,
      onPick: v => { spaceId = v; paintSpace(); },
    });
    spBtn.classList.add("net-pol-sel");
    spBtn.setAttribute("data-net-inv-space", "1");
    const roleRow = spaceId
      ? el("div", { class: "chips net-dlg-chips", role: "radiogroup", "aria-label": TX("network.spaces.role_label") },
          ...[["editor", TX("network.spaces.role_editor")], ["viewer", TX("network.spaces.role_viewer")]].map(([val, label]) =>
            el("button", { type: "button", role: "radio", class: `chip${spaceRole === val ? " on" : ""}`, "aria-checked": String(spaceRole === val), "data-net-inv-role": val, text: label, onclick: () => { spaceRole = val; paintSpace(); } })))
      : null;
    clear(spaceSlot).append(el("div", { class: "row net-inv-space-row" }, spBtn, roleRow));
  }
  paintTtl();
  paintSpace();
  api("/api/spaces").then(r => {
    const blocked = new Set((NET.sharedSpaces || []).filter(s => s.role !== "owner" || s.revoked).map(s => s.spaceId));
    ownedSpaces = (Array.isArray(r && r.items) ? r.items : []).filter(s => s && s.id && !blocked.has(s.id));
    paintSpace();
  }).catch(err => { void err; });

  function buildActions() {
    if (generated) return [{ label: TX("common.close"), onclick: c => c() }];
    return [
      { label: TX("common.close"), onclick: c => c() },
      {
        label: TX("network.invite.generate"), kind: "pri",
        onclick: async (_close, btn) => {
          await busy(btn, async () => {
            if (!netEffective().ready) {
              try {
                const conn = await api("/api/network/connect/auto", "POST", {});
                NET.onboardHint = ""; netApplyMe(conn); hintSlot.hidden = true;
                if (current === "network") netRender();
              } catch (e) {
                if (e && e.data && e.data.installHint) {
                  NET.onboardHint = e.data.installHint; hintSlot.hidden = false;
                  clear(hintSlot).append(el("div", { class: "sup net-ob-hint", text: TX("network.auto.install_hint", { cmd: e.data.installHint }) }));
                  if (current === "network") netRender();
                }
                throw e;
              }
            }
            const note = noteInput.value.trim();
            const r = await api("/api/network/invites", "POST", { ttlHours, ...(note ? { note } : {}), ...(spaceId ? { spaceId, spaceRole } : {}) });
            generated = true; resultBox.hidden = false;
            clear(resultBox).append(netInviteResultNode(r));
            if (dialogHandle) dialogHandle.setActions(buildActions());
            netLoadAll(true);
          });
        },
      },
    ];
  }

  const body = el("div", { class: "col" },
    el("div", { class: "tf" }, el("span", { class: "lb", text: TX("network.invite.space_label") }), spaceSlot),
    el("div", { class: "tf" }, el("label", { text: TX("network.invite.note_label") }), noteInput),
    el("div", { class: "tf" }, el("span", { class: "lb", text: TX("network.invite.ttl_label") }), ttlRow),
    hintSlot, resultBox);
  dialogHandle = dialog({ classic: true, title: TX("network.invite.create_title"), body, actions: buildActions() });
}

function netInviteDetailDialog(inv) {
  const body = el("div", { class: "net-inv-out" }, netInviteResultNode({
    code: inv.code, inviteUrl: inv.inviteUrl, shareText: inv.shareText, qrSvg: inv.qrSvg,
    invite: { expiresAt: inv.expiresAt || "", note: inv.note || "", ...(inv.space ? { space: inv.space } : {}) },
  }));
  dialog({ classic: true, title: TX("network.invites.detail_title"), body, actions: [{ label: TX("common.close"), onclick: c => c() }] });
}

async function netRevokeInvite(inv, btn, skipConfirm) {
  if (!skipConfirm) {
    const ok = await ask(TX("network.invites.revoke_title"), TX("network.invites.revoke_body"), TX("network.invites.revoke"), true);
    if (!ok) return;
  }
  await busy(btn, async () => {
    await api(`/api/network/invites/${enc(inv.nonce)}`, "DELETE");
    NET.invites = NET.invites.filter(i => i.nonce !== inv.nonce);
    toast(skipConfirm ? TX("network.invites.deleted_toast") : TX("network.invites.revoked_toast"));
    if (current === "network") netRender();
  });
}

function netInviteLinkDialog(code) {
  const box = el("div", { class: "col net-link-box" }, emptyNode(TX("common.loading"), null, { compact: true }));
  const h = dialog({ classic: true, title: TX("network.invite.link_title"), body: box, actions: [{ label: TX("common.close"), onclick: c => c() }] });
  api("/api/network/invites/preview", "POST", { code }).then(r => {
    clear(box).append(netInvitePreviewNode(r));
    const space = r.invite && r.invite.space ? r.invite.space : null;
    const blocked = r.isSelf || r.existingStatus === "blocked" || (!space && r.existingStatus === "active");
    h.setActions(blocked
      ? [{ label: TX("common.close"), onclick: c => c() }]
      : [
          { label: TX("common.cancel"), onclick: c => c() },
          {
            label: space ? TX("network.invite.join_space") : TX("network.invite.connect_now"), kind: "pri",
            onclick: async (close, btn) => {
              await busy(btn, async () => {
                const acc = await api("/api/network/invites/accept", "POST", { code });
                if (acc && acc.contact) netUpsertContact(acc.contact);
                NET.tab = "contacts"; close();
                const okMsg = space
                  ? (r.existingStatus === "active" ? TX("network.invite.space_joined_active", { title: space.title }) : TX("network.invite.space_accepted", { title: space.title }))
                  : TX("network.invite.accepted");
                netDeliveryToast(acc, okMsg);
                if (current === "network") netRender();
                netLoadAll(true);
              });
            },
          },
        ]);
  }).catch(err => {
    clear(box).append(el("div", { class: "col net-link-card" },
      el("span", { class: "tag err", text: TX("network.invite.preview_invalid") }),
      err && err.message ? el("div", { class: "sup", text: err.message }) : null));
    h.setActions([
      { label: TX("common.close"), onclick: c => c() },
      { label: TX("network.invite.paste_manual"), kind: "pri", onclick: close => { close(); netInviteAcceptDialog(); } },
    ]);
  });
}

async function netOpenSpaceShare(sp) {
  try {
    if (typeof spShareDialog !== "function") await loadChunk("spaces");
    if (typeof spShareDialog === "function") spShareDialog({ id: sp.spaceId, title: sp.title });
  } catch (e) { toast(e.message, true); }
}

function netInviteAcceptDialog(prefillCode) {
  const codeArea = el("textarea", { class: "fi net-ta", rows: "4", placeholder: TX("network.invite.code_ph"), autocomplete: "off", spellcheck: "false" });
  if (typeof prefillCode === "string" && prefillCode.trim()) codeArea.value = prefillCode.trim();
  const body = el("div", { class: "col" }, el("div", { class: "tf" }, el("label", { text: TX("network.invite.code_label") }), codeArea));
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

function netProfileDialog(openAdvanced) {
  const me = NET.me || {};
  const settings = NET.settings || {};
  let authHint = "";
  let installHint = "";
  const statusSlot = el("div");
  const advConnSlot = el("div", { class: "col" });
  const relayAdvSlot = el("div");
  const nameIn = el("input", { class: "fi", type: "text", value: settings.displayName || me.displayName || "" });
  const directIn = el("input", { class: "fi", type: "url", value: settings.directUrl || "", placeholder: "https://..." });
  const relayIn = el("input", { class: "fi", type: "url", value: settings.relayUrl || "", placeholder: "https://..." });
  const inviteBaseIn = el("input", { class: "fi", type: "url", "data-net-field": "inviteUrlBase", value: settings.inviteUrlBase || "", placeholder: "https://example.com/invite/" });

  function paintStatus() {
    const s = NET.settings || {};
    const eff = netEffective();
    clear(statusSlot).append(
      netProfileConnCard({
        eff,
        installHint,
        onAutoConnect: btn => netAutoConnect(btn, { onReady: () => { installHint = ""; paintStatus(); }, onInstallHint: hint => { installHint = hint; paintStatus(); } }),
        onPull: btn => busy(btn, async () => {
          const liveRelay = relayIn.value.trim();
          const r = await api("/api/network/relay/pull", "POST", liveRelay ? { relayUrl: liveRelay } : {});
          if (r && Array.isArray(r.errors) && r.errors.length) toast(TX("network.profile.relay_error", { n: r.errors.length, err: String(r.errors[0] || "") }), true);
          else toast(TX("network.profile.relay_pulled", { n: Number(r.pulled || 0) }));
          await netLoadAll(true); paintStatus();
        }),
        onDisconnectRelay: btn => netDisconnectRelay(btn, { onDone: () => { relayIn.value = ""; paintStatus(); } }),
      }),
    );
    clear(advConnSlot).append(
      netConnEndpointLine(TX("network.profile.direct_short"), eff.effectiveDirectUrl, eff.directSource),
      netConnEndpointLine(TX("network.profile.relay_short"), eff.effectiveRelayUrl, eff.relaySource),
    );
    clear(relayAdvSlot).append(
      netRelayAdvNode({
        hasOwnRelay: !!String(s.relayUrl || "").trim(),
        authHint,
        onProvision: btn => netProvisionRelay(btn, { onReady: r => { authHint = ""; if (r && r.relayUrl) relayIn.value = r.relayUrl; paintStatus(); }, onAuthRequired: hint => { authHint = hint; paintStatus(); } }),
        onLogin: btn => netTriggerRelayLogin(btn),
      }),
    );
  }
  paintStatus();

  const idRow = el("div", { class: "row net-id-row" },
    el("code", { class: "net-code-sm", text: me.userId || "" }),
    me.userId ? el("button", { type: "button", class: "btn text inrow", text: TX("network.action.copy"), onclick: () => netCopy(me.userId) }) : null);
  const advDetails = el("details", { class: "net-adv", ...(openAdvanced ? { open: true } : {}) },
    el("summary", { class: "sup", text: TX("network.profile.advanced") }),
    el("div", { class: "col" },
      el("div", { class: "sup", text: TX("network.profile.advanced_desc") }),
      el("div", { class: "tf" }, el("span", { class: "lb", text: TX("network.profile.user_id") }), idRow),
      advConnSlot, relayAdvSlot,
      el("div", { class: "tf" }, el("label", { text: TX("network.profile.direct_url") }), directIn),
      el("div", { class: "tf" }, el("label", { text: TX("network.profile.relay_url") }), relayIn),
      el("div", { class: "tf" }, el("label", { text: TX("network.profile.invite_url_base") }), inviteBaseIn, el("div", { class: "sup", text: TX("network.profile.invite_url_base_hint") }))));
  dialog({
    classic: true,
    title: TX("network.profile.title"),
    body: el("div", { class: "col" }, el("div", { class: "tf" }, el("label", { text: TX("network.profile.name") }), nameIn), statusSlot, advDetails),
    actions: [
      { label: TX("common.cancel"), onclick: c => c() },
      {
        label: TX("common.save"), kind: "pri",
        onclick: async (close, btn) => {
          await busy(btn, async () => {
            const nextBase = inviteBaseIn.value.trim();
            const baseChanged = nextBase !== (settings.inviteUrlBase || "");
            const r = await api("/api/network/me", "PATCH", { displayName: nameIn.value.trim(), directUrl: directIn.value.trim(), relayUrl: relayIn.value.trim(), inviteUrlBase: nextBase });
            netApplyMe(r); close(); toast(TX("network.profile.saved"));
            if (baseChanged) netLoadAll(true);
            else if (current === "network") netRender();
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
    const okMsg = r && r.spaceShared && r.spaceShared.ok
      ? TX("network.contact.approved_space", { name: contact.displayName, title: r.spaceShared.title })
      : TX("network.contact.approved", { name: contact.displayName });
    netDeliveryToast(r, okMsg);
    if (r && r.spaceShared && r.spaceShared.ok) netLoadAll(true);
    else if (current === "network") netRender();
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
  const ok = await ask(TX("network.contact.remove_title", { name: contact.displayName }), TX("network.contact.remove_body"), TX("network.action.remove"), true);
  if (!ok) return false;
  try {
    await api(`/api/network/contacts/${enc(contact.userId)}`, "DELETE");
    NET.contacts = NET.contacts.filter(c => c.userId !== contact.userId);
    toast(TX("network.contact.removed", { name: contact.displayName }));
    if (current === "network") netRender();
    return true;
  } catch (e) { toast(e.message, true); return false; }
}

function netPolicyDialog(contact) {
  const st = { ...contact.policy };
  let verified = !!contact.verified;
  let allSpaces = [];
  let closeRef = () => {};
  const presets = ["family", "friend", "colleague", "custom"];
  const spacesSlot = el("div", { class: "col net-pol-spaces" });
  const presetRow = el("div", { class: "chips net-dlg-chips", role: "radiogroup", "aria-label": TX("network.preset.label") });
  const coreList = el("div", { class: "list" });
  const extraList = el("div", { class: "list" });
  const safetyHead = el("div", { class: "heads" });
  const verifySlot = el("div", { class: "row net-verify-row" });
  const notesArea = el("textarea", { class: "fi net-ta", rows: "2", placeholder: TX("network.scope.custom_notes_ph") });
  notesArea.value = st.customNotes || "";
  const coreFields = [["sharedSpaces", TX("network.scope.shared_spaces"), TX("network.scope.shared_spaces_desc")], ["availability", TX("network.scope.availability"), TX("network.scope.availability_desc")], ["autoReply", TX("network.scope.auto_reply"), TX("network.scope.auto_reply_desc")]];
  const extraFields = [["preferences", TX("network.scope.preferences"), TX("network.scope.preferences_desc")], ["askBeforeCommit", TX("network.scope.ask_before_commit"), TX("network.scope.ask_before_commit_desc")], ["meshRelay", TX("network.scope.mesh_relay"), TX("network.scope.mesh_relay_desc")]];

  function paintSpaces() {
    clear(spacesSlot).append(...netPolicySpacesNodes({
      contact,
      allSpaces,
      onRole: (sp, nextRole, btn) => busy(btn, async () => {
        await api(`/api/spaces/${enc(sp.spaceId)}/share`, "POST", { contactId: contact.userId, role: nextRole });
        toast(TX("network.spaces.role_updated", { title: sp.title, role: netSpaceRoleLabel(nextRole) }));
        await netLoadAll(true); paintSpaces();
      }),
      onOpen: sp => { closeRef(); go("space", sp.spaceId); },
      onUnshare: (sp, btn) => busy(btn, async () => {
        await api(`/api/spaces/${enc(sp.spaceId)}/share/${enc(contact.userId)}`, "DELETE");
        toast(TX("network.spaces.unshared_toast", { title: sp.title }));
        await netLoadAll(true); paintSpaces();
      }),
      onAdd: (picked, role, btn) => {
        if (!picked) return;
        return busy(btn, async () => {
          await api(`/api/spaces/${enc(picked.id)}/share`, "POST", { contactId: contact.userId, role });
          toast(TX("network.spaces.shared_toast", { title: picked.title || picked.id }));
          await netLoadAll(true); paintSpaces();
        });
      },
    }));
  }

  function paintSafety() {
    clear(safetyHead).append(el("span", { class: "sup", text: TX("network.safety_number") }), verified ? el("span", { class: "tag ok", text: TX("network.safety.verified_badge") }) : null);
    clear(verifySlot).append(el("button", {
      type: "button", role: "checkbox", class: `chip net-verify-btn${verified ? " on" : ""}`, "aria-checked": String(verified), "data-net-act": "verify-safety",
      onclick: async ev => { const next = !verified; if (await netToggleVerify(contact, next, ev.currentTarget)) { verified = next; paintSafety(); } },
    }, icon(verified ? "checkCircle" : "radio"), el("span", { text: TX("network.safety.verify_label") })));
  }

  const paintSwitchRow = ([key, label, desc]) =>
    el("div", { class: "li" }, el("span", { class: "tx" }, el("div", { class: "hd", text: label }), el("div", { class: "sup", text: desc })), liEnd(kkSwitch(!!st[key], label, `net-scope:${key}`, next => { st[key] = next; st.preset = "custom"; paintForm(); })));

  function paintForm() {
    clear(presetRow).append(...presets.map(p => el("button", { type: "button", role: "radio", class: `chip${st.preset === p ? " on" : ""}`, "aria-checked": String(st.preset === p), text: netPresetLabel(p), onclick: () => { st.preset = p; Object.assign(st, NET_PRESET_DEFAULTS[p]); paintForm(); } })));
    clear(coreList).append(...coreFields.map(paintSwitchRow));
    clear(extraList).append(...extraFields.map(paintSwitchRow));
  }
  paintSpaces();
  paintSafety();
  paintForm();
  api("/api/spaces").then(r => { allSpaces = Array.isArray(r && r.items) ? r.items : []; paintSpaces(); }).catch(err => { void err; });

  const isBlocked = contact.status === "blocked";
  const dangerRow = el("div", { class: "row net-policy-danger" },
    el("button", { type: "button", class: "btn tonal sm", text: isBlocked ? TX("network.action.unblock") : TX("network.action.block"), onclick: async ev => { await netToggleBlock(contact, !isBlocked, ev.currentTarget); closeRef(); } }),
    el("button", { type: "button", class: "btn text sm err-t", text: TX("network.action.remove"), onclick: async () => { if (await netRemoveContact(contact)) closeRef(); } }));
  const advPolicy = el("details", { class: "net-adv" },
    el("summary", { class: "sup", text: TX("network.policy.advanced") }),
    el("div", { class: "col" },
      el("div", { class: "tf" }, el("span", { class: "lb", text: TX("network.preset.label") }), presetRow),
      extraList,
      el("div", { class: "tf" }, el("label", { text: TX("network.scope.custom_notes") }), notesArea),
      el("div", { class: "net-safety-box" }, safetyHead,
        el("div", { class: "row net-safety-row" }, el("code", { class: "net-safety-num", text: contact.safetyNumber || "" }), contact.safetyNumber ? el("button", { type: "button", class: "btn tonal sm net-safety-copy", text: TX("network.action.copy"), onclick: () => netCopy(contact.safetyNumber) }) : null),
        el("span", { class: "sup", text: TX("network.safety_hint") }), verifySlot)));

  const h = dialog({
    classic: true,
    title: TX("network.policy.title", { name: contact.displayName }),
    body: el("div", { class: "col" }, spacesSlot, coreList, advPolicy, dangerRow),
    actions: [
      { label: TX("common.cancel"), onclick: c => c() },
      {
        label: TX("common.save"), kind: "pri",
        onclick: async (close, btn) => {
          await busy(btn, async () => {
            const r = await api(`/api/network/contacts/${enc(contact.userId)}/policy`, "PATCH", {
              preset: st.preset, availability: !!st.availability, preferences: !!st.preferences, sharedSpaces: !!st.sharedSpaces,
              autoReply: !!st.autoReply, askBeforeCommit: !!st.askBeforeCommit, meshRelay: !!st.meshRelay, customNotes: notesArea.value.trim(),
            });
            if (r && r.contact) netUpsertContact(r.contact);
            close();
            toast(TX("network.policy.saved"));
            if (current === "network") netRender();
            netLoadAll(true);
          });
        },
      },
    ],
  });
  closeRef = h.close;
}

function netStartThreadDialog(preselectedContact) {
  const active = NET.contacts.filter(c => c.status === "active");
  if (!active.length) { netSetTab("contacts"); return; }
  let contactId = preselectedContact ? preselectedContact.userId : active[0].userId;
  let isProposal = false;
  const contactChips = el("div", { class: "chips net-dlg-chips", role: "radiogroup", "aria-label": TX("network.start.contact") });
  function paintContacts() {
    clear(contactChips).append(...active.map(c => el("button", { type: "button", role: "radio", class: `chip${contactId === c.userId ? " on" : ""}`, "aria-checked": String(contactId === c.userId), text: c.displayName, onclick: () => { contactId = c.userId; paintContacts(); } })));
  }
  paintContacts();
  const topicIn = el("input", { class: "fi", type: "text", placeholder: TX("network.start.topic_ph"), autocomplete: "off" });
  const textArea = el("textarea", { class: "fi net-ta", rows: "3", placeholder: TX("network.start.text_ph") });
  const propSlot = el("div", { class: "net-toggle-row" });
  function paintProp() {
    clear(propSlot).append(
      el("span", { class: "net-toggle-lbl", text: TX("network.start.proposal") }),
      kkSwitch(isProposal, TX("network.start.proposal"), "net-start:proposal", next => { isProposal = next; paintProp(); }),
    );
  }
  paintProp();
  const body = el("div", { class: "col" },
    el("div", { class: "tf" }, el("span", { class: "lb", text: TX("network.start.contact") }), contactChips),
    el("div", { class: "tf" }, el("label", { text: TX("network.start.topic") }), topicIn),
    el("div", { class: "tf" }, el("label", { text: TX("network.start.text") }), textArea), propSlot);
  dialog({
    classic: true,
    title: TX("network.start.title"),
    body,
    actions: [
      { label: TX("common.cancel"), onclick: c => c() },
      {
        label: TX("network.start.submit"), kind: "pri",
        onclick: async (close, btn) => {
          const topic = topicIn.value.trim(), text = textArea.value.trim();
          if (!contactId) return;
          if (!topic) { topicIn.focus(); return; }
          if (!text) { textArea.focus(); return; }
          await busy(btn, async () => {
            const r = await api("/api/network/threads", "POST", { contactId, topic, text, kind: isProposal ? "proposal" : "message" });
            if (r && r.thread) {
              netUpsertThread(r.thread, true);
              NET.selThread = r.thread.id; NET.detail = r.thread; NET.tab = "threads";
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
    const payload = decision === "edit" ? { approvalId, decision, editedText } : { approvalId, decision };
    const r = await api(`/api/network/threads/${enc(threadId)}/approve`, "POST", payload);
    if (r && r.thread) netUpsertThread(r.thread, true);
    delete NET.drafts[`apr:${approvalId}`];
    const msg = decision === "approve" ? TX("network.approval.resolved_approve") : decision === "edit" ? TX("network.approval.resolved_edit") : TX("network.approval.resolved_reject");
    if (decision === "reject") toast(msg);
    else netDeliveryToast(r, msg);
    if (current === "network") netRender();
  });
}

async function netSendIntervention(threadId, text, btn) {
  const clean = String(text || "").trim();
  if (!clean) return;
  await busy(btn, async () => {
    const r = await api(`/api/network/threads/${enc(threadId)}/send`, "POST", { text: clean, from: "owner", kind: "intervention" });
    if (r && r.thread) netUpsertThread(r.thread, false);
    netSetDraft(`msg:${threadId}`, "");
    netDeliveryToast(r, TX("network.compose.sent"));
    if (current === "network") netRender();
  });
}

function netSetReplying(id, on) {
  if (!id) return;
  if (NET.replyingTimers[id]) { clearTimeout(NET.replyingTimers[id]); delete NET.replyingTimers[id]; }
  if (!on) { NET.replying.delete(id); return; }
  NET.replying.add(id);
  NET.replyingTimers[id] = setTimeout(() => { delete NET.replyingTimers[id]; if (NET.replying.delete(id) && current === "network") netRender(); }, 60000);
}
function netLive(e) {
  if (!e || typeof e !== "object") return;
  if (e.event === "auto_reply_started" && e.threadId) netSetReplying(e.threadId, true);
  else if ((e.event === "auto_reply_stopped" || e.event === "auto_reply_error" || e.event === "auto_reply_failed" || e.event === "error") && e.threadId) netSetReplying(e.threadId, false);
  if (e.event === "settings_updated") { netApplyMe(e); if (!e.identity && !e.effective) netLoadAll(true); }
  if (e.contact) netUpsertContact(e.contact);
  if (e.thread) { netSetReplying(e.thread.id, false); netUpsertThread(e.thread, true); }
  if (e.event === "invites_updated" || e.event === "invite_received" || e.event === "contact_removed") {
    if (current === "network") netLoadAll(true);
    return;
  }
  if (current === "network") { netRender(); if (!e.contact && !e.thread && e.event !== "auto_reply_started" && e.event !== "settings_updated") netLoadAll(true); }
}

function netRoute(tgt) {
  const id = typeof tgt === "string" ? tgt.trim() : "";
  if (id.startsWith("connect/")) { NET.pendingInvite = id.slice(8).trim(); return; }
  if (id) { NET.selThread = id; NET.tab = "threads"; }
}
function netHash(tgt) {
  const raw = typeof tgt === "string" ? tgt.trim() : "";
  if (raw.startsWith("connect/")) return "network";
  const id = raw || NET.selThread;
  return id ? `network/${enc(id)}` : "network";
}
function netTitle() { return TX("common.network"); }
function netEnter(tgt) {
  netRoute(tgt); netRender(); netLoadAll(false);
  const stored = typeof takePendingInvite === "function" ? takePendingInvite() : "";
  const code = NET.pendingInvite || stored;
  if (code) { NET.pendingInvite = ""; navSync("network", "network"); netInviteLinkDialog(code); }
}
function netBack() {
  if (innerWidth < 1100 && NET.tab === "threads" && NET.selThread) {
    NET.selThread = ""; NET.detail = null; navSync("network", "network"); netRender();
    return true;
  }
  return false;
}
function netAway() {}
screenHooks("network", { enter: netEnter, route: netRoute, hash: netHash, title: netTitle, back: netBack, away: netAway });
