function spRoleLabel(role) {
  if (role === "owner") return TX("spaces.share.role.owner");
  if (role === "editor") return TX("spaces.share.role.editor");
  return TX("spaces.share.role.viewer");
}

function spRoleTagClass(role) {
  if (role === "owner") return "tag pri";
  if (role === "viewer") return "tag off";
  return "tag";
}

function spShareInitial(name) {
  const s = String(name || "").trim();
  return s ? s.slice(0, 1).toUpperCase() : "?";
}

async function spShareRemove(meta, member, onDone) {
  const ok = await ask(
    TX("spaces.share.remove_title", { name: member.displayName }),
    TX("spaces.share.remove_body"),
    TX("spaces.share.remove_btn"),
    true,
  );
  if (!ok) return;
  try {
    await api(`/api/spaces/${enc(meta.id)}/share/${enc(member.userId)}`, "DELETE");
    toast(TX("spaces.share.removed_toast", { name: member.displayName }));
    if (onDone) await onDone();
    if (typeof spDetailLoad === "function") spDetailLoad(meta.id);
    if (typeof spListLoad === "function") spListLoad();
    if (typeof netLoadAll === "function" && current === "network") netLoadAll(true);
  } catch (e) {
    toast(e.message, true);
  }
}

async function spShareUpdateRole(meta, member, nextRole, btn, onDone) {
  await busy(btn, async () => {
    await api(`/api/spaces/${enc(meta.id)}/share`, "POST", { contactId: member.userId, role: nextRole });
    toast(TX("spaces.share.role_updated", { name: member.displayName, role: spRoleLabel(nextRole) }));
    if (onDone) await onDone();
    if (typeof spDetailLoad === "function") spDetailLoad(meta.id);
    if (typeof spListLoad === "function") spListLoad();
    if (typeof netLoadAll === "function" && current === "network") netLoadAll(true);
  });
}

async function spShareSubmit(meta, contact, role, btn, onDone) {
  await busy(btn, async () => {
    const r = await api(`/api/spaces/${enc(meta.id)}/share`, "POST", { contactId: contact.userId, role });
    const d = r && r.delivery;
    const msg =
      d && d.via === "direct"
        ? TX("spaces.share.shared_direct", { name: contact.displayName })
        : d && (d.via === "relay" || d.via === "mesh")
          ? TX("spaces.share.shared_relay", { name: contact.displayName })
          : d && d.queued
            ? TX("spaces.share.shared_queued", { name: contact.displayName })
            : TX("spaces.share.shared_toast", { name: contact.displayName });
    toast(msg);
    if (onDone) await onDone();
    if (typeof spDetailLoad === "function") spDetailLoad(meta.id);
    if (typeof spListLoad === "function") spListLoad();
    if (typeof netLoadAll === "function" && current === "network") netLoadAll(true);
  });
}

function spShareMemberRow(meta, member, isOwner, onDone) {
  const canManage = isOwner && member.role !== "owner";
  return el(
    "div",
    { class: "li sp-sh-row", "data-member-id": member.userId },
    el("span", { class: "lead sp-sh-av", "aria-hidden": "true", text: spShareInitial(member.displayName) }),
    el(
      "span",
      { class: "tx" },
      el(
        "div",
        { class: "heads" },
        el("span", { class: "hd", text: member.displayName }),
        el("span", { class: spRoleTagClass(member.role), text: spRoleLabel(member.role) }),
      ),
      member.joinedAt ? el("div", { class: "sup", text: kstStamp(member.joinedAt) }) : null,
    ),
    canManage
      ? el(
          "span",
          { class: "li-end sp-sh-acts" },
          rowToggle({
            label: TX("spaces.share.role_label"),
            opts: [
              ["editor", TX("spaces.share.role.editor")],
              ["viewer", TX("spaces.share.role.viewer")],
            ],
            value: member.role === "viewer" ? "viewer" : "editor",
            onPick: (nextRole, btn) => spShareUpdateRole(meta, member, nextRole, btn, onDone),
          }),
          el("button", {
            type: "button",
            class: "btn text inrow err-t",
            "data-sp-share-rm": member.userId,
            text: TX("spaces.share.remove_btn"),
            onclick: () => spShareRemove(meta, member, onDone),
          }),
        )
      : null,
  );
}

function spShareAddSection(meta, contacts, contactsFailed, existingIds, closeDlg, onDone) {
  if (contactsFailed) {
    return el("div", { class: "sp-sh-add" }, emptyNode(TX("spaces.share.contacts_failed"), () => onDone(), { compact: true }));
  }
  const active = contacts.filter(c => c && c.status === "active");
  if (!active.length) {
    return el(
      "div",
      { class: "sp-sh-add" },
      emptyNode(TX("spaces.share.no_contacts"), null, { compact: true }),
      el(
        "div",
        { class: "row sp-sh-net-row" },
        el("button", {
          type: "button",
          class: "btn tonal sm",
          "data-sp-share-net": "1",
          text: TX("spaces.share.go_network"),
          onclick: () => {
            closeDlg();
            go("network");
          },
        }),
      ),
    );
  }

  const addable = active.filter(c => !existingIds.has(c.userId));
  if (!addable.length) {
    return el("div", { class: "sup sp-sh-note", text: TX("spaces.share.all_shared") });
  }

  return el(
    "div",
    { class: "list sp-sh-add" },
    ...addable.map(c =>
      el(
        "div",
        { class: "li sp-sh-add-row" },
        el("span", { class: "lead sp-sh-av", "aria-hidden": "true", text: spShareInitial(c.displayName) }),
        el("span", { class: "tx" }, el("div", { class: "hd", text: c.displayName })),
        el(
          "span",
          { class: "li-end" },
          el("button", {
            type: "button",
            class: "btn tonal inrow",
            "data-sp-share-contact": c.userId,
            text: TX("spaces.share.submit"),
            onclick: ev => spShareSubmit(meta, c, "editor", ev.currentTarget, onDone),
          }),
        ),
      ),
    ),
  );
}

function spShareInviteSection(meta) {
  let role = "editor";
  const roleRow = el("div", { class: "chips sp-sh-inv-roles", role: "radiogroup", "aria-label": TX("spaces.share.role_label") });
  const outSlot = el("div", { class: "net-inv-out sp-sh-inv-out", hidden: true });
  const roleOpts = [
    ["editor", TX("spaces.share.role.editor")],
    ["viewer", TX("spaces.share.role.viewer")],
  ];
  function paintRoles() {
    clear(roleRow).append(
      ...roleOpts.map(([val, label]) =>
        el("button", {
          type: "button",
          role: "radio",
          class: `chip${role === val ? " on" : ""}`,
          "aria-checked": String(role === val),
          "data-sp-invite-role": val,
          text: label,
          onclick: () => {
            role = val;
            paintRoles();
          },
        }),
      ),
    );
  }
  paintRoles();
  const createBtn = el("button", {
    type: "button",
    class: "btn pri sm",
    "data-sp-share-invite": "1",
    text: TX("spaces.share.invite_btn"),
    onclick: ev =>
      busy(ev.currentTarget, async () => {
        if (typeof netInviteResultNode !== "function" && typeof loadChunk === "function") await loadChunk("network");
        const r = await api("/api/network/invites", "POST", { spaceId: meta.id, spaceRole: role, ttlHours: 0 });
        outSlot.hidden = false;
        createBtn.classList.remove("pri");
        createBtn.classList.add("tonal");
        if (typeof netInviteResultNode === "function") clear(outSlot).append(netInviteResultNode(r));
        if (typeof netLoadAll === "function" && current === "network") netLoadAll(true);
      }),
  });
  return el(
    "div",
    { class: "col sp-sh-inv", "data-sp-share-invite-sec": "1" },
    el("div", { class: "sup", text: TX("spaces.share.invite_hint") }),
    el("div", { class: "row sp-sh-inv-bar" }, roleRow, createBtn),
    outSlot,
  );
}

async function spShareDialog(meta) {
  const box = el("div", { class: "sp-sh-box col" }, emptyNode(TX("common.loading"), null, { compact: true }));
  const h = dialog({ title: TX("spaces.share.title", { title: meta.title }), body: box, mid: true });

  async function load() {
    try {
      const shRes = await api(`/api/spaces/${enc(meta.id)}/sharing`);
      const sharing = shRes && shRes.sharing ? shRes.sharing : null;
      const members = sharing && Array.isArray(sharing.members) ? sharing.members : [];
      const isOwner = !sharing || (sharing.role === "owner" && !sharing.revoked);
      let contacts = [];
      let contactsFailed = false;
      if (isOwner) {
        try {
          const ctRes = await api("/api/network/contacts");
          contacts = ctRes && Array.isArray(ctRes.items) ? ctRes.items : [];
        } catch (err) {
          void err;
          contactsFailed = true;
        }
      }
      const existingIds = new Set(members.map(m => m.userId));
      const nodes = [];

      if (sharing && sharing.revoked) {
        nodes.push(
          el(
            "div",
            { class: "heads" },
            el("span", { class: "tag err", text: TX("spaces.share.revoked_tag") }),
            el("span", { class: "sup", text: TX("spaces.share.revoked_notice") }),
          ),
        );
      }

      nodes.push(el("div", { class: "sec sp-sh-sec", text: TX("spaces.share.members") }));
      if (!members.length) {
        nodes.push(emptyNode(TX("spaces.share.empty_members"), null, { compact: true }));
      } else {
        nodes.push(
          el("div", { class: "list sp-sh-list" }, ...members.map(m => spShareMemberRow(meta, m, isOwner, load))),
        );
      }

      if (isOwner) {
        nodes.push(el("div", { class: "sec sp-sh-sec", text: TX("spaces.share.add_title") }));
        nodes.push(spShareAddSection(meta, contacts, contactsFailed, existingIds, h.close, load));
        nodes.push(el("div", { class: "sec sp-sh-sec", text: TX("spaces.share.invite_title") }));
        nodes.push(spShareInviteSection(meta));
      }

      clear(box).append(...nodes);
    } catch (err) {
      void err;
      clear(box).append(emptyNode(TX("spaces.share.load_failed"), () => load(), { compact: true }));
    }
  }

  await load();
}

async function spActivityDialog(meta) {
  const box = el("div", { class: "sp-act-box" }, emptyNode(TX("common.loading"), null, { compact: true }));
  const h = dialog({ title: TX("spaces.activity.title"), body: box, mid: true });
  try {
    const r = await api(`/api/spaces/${enc(meta.id)}/activity`);
    const items = Array.isArray(r.items) ? r.items : [];
    clear(box);
    if (!items.length) {
      box.append(emptyNode(TX("spaces.activity.empty"), null, { compact: true }));
      return;
    }
    box.append(
      el(
        "div",
        { class: "list sp-act-list" },
        ...items.map(it =>
          el(
            "div",
            { class: "li sp-act-row" },
            el(
              "span",
              { class: "tx" },
              el(
                "div",
                { class: "heads" },
                el("span", { class: "hd", text: it.authorName || it.authorId || "" }),
                el("span", {
                  class: it.authorKind === "agent" ? "tag pri" : "tag",
                  text: it.authorKind === "agent" ? TX("spaces.activity.author.agent") : TX("spaces.activity.author.human"),
                }),
                it.kind === "alert" ? el("span", { class: "tag warn", text: TX("notice.row.plain") }) : null,
              ),
              el("div", { class: "sup", text: it.summary || "" }),
            ),
            el("span", { class: "li-end sup sp-when", text: kstStamp(it.at) }),
          ),
        ),
      ),
    );
  } catch (err) {
    void err;
    clear(box).append(
      emptyNode(
        TX("spaces.activity.failed"),
        () => {
          h.close();
          spActivityDialog(meta);
        },
        { compact: true },
      ),
    );
  }
}

async function spRollback(id, snap, closeDlg) {
  const sure = await ask(
    TX("spaces.rollback_confirm_title"),
    TX("spaces.rollback_confirm_body", { uiRev: snap.uiRev, at: kstStamp(snap.at) }),
    TX("spaces.rollback"),
  );
  if (!sure) return;
  try {
    const r = await api(`/api/spaces/${enc(id)}/rollback`, "POST", { snapId: snap.id });
    if (closeDlg) closeDlg();
    toast(TX("spaces.rolled_back"));
    if (typeof spAfterRollback === "function") spAfterRollback(r);
  } catch (e) {
    toast(e.message, true);
  }
}

async function spHistoryOpen(meta, opts) {
  const readonly = !!(opts && opts.readonly);
  const box = el("div", { class: "sp-hist" }, emptyNode(TX("common.loading"), null, { compact: true }));
  const h = dialog({ title: TX("spaces.history"), body: box, mid: true });
  try {
    const r = await api(`/api/spaces/${enc(meta.id)}/history`);
    const items = Array.isArray(r.items) ? r.items : [];
    clear(box);
    if (!items.length) {
      box.append(emptyNode(TX("spaces.history_empty"), null, { compact: true }));
      return;
    }
    box.append(
      el(
        "div",
        { class: "list" },
        ...items.map(snap =>
          el(
            "div",
            { class: "li sp-hrow" },
            el(
              "span",
              { class: "tx" },
              el("div", { class: "hd", text: `${TX("spaces.rev", { rev: snap.uiRev })} · ${snap.reason}` }),
              el("div", {
                class: "sup",
                text: `${kstStamp(snap.at)} · ${TX("spaces.state_rev", { rev: snap.stateRev })}`,
              }),
            ),
            readonly
              ? null
              : el(
                  "span",
                  { class: "li-end" },
                  el("button", {
                    class: "btn tonal inrow",
                    type: "button",
                    text: TX("spaces.rollback"),
                    onclick: () => spRollback(meta.id, snap, h.close),
                  }),
                ),
          ),
        ),
      ),
    );
  } catch (err) {
    void err;
    clear(box).append(
      emptyNode(
        TX("spaces.history_failed"),
        () => {
          h.close();
          spHistoryOpen(meta, opts);
        },
        { compact: true },
      ),
    );
  }
}

async function spFollowupSnooze(f) {
  try {
    await api("/api/spaces/proactive/dismiss", "POST", { key: f.key, snoozeHours: 24 });
    if (typeof spFollowupsGet === "function" && typeof spFollowupsSet === "function") {
      spFollowupsSet(spFollowupsGet().filter(item => item.key !== f.key));
    }
    toast(TX("spaces.followups.snoozed"));
    if (current === "spaces") spRenderList();
  } catch (e) {
    toast(e.message, true);
  }
}

async function spFollowupRun(f, btn) {
  if (!f || !f.actionPrompt) return;
  await busy(btn, async () => {
    await api("/api/message", "POST", spMessageBody(f.actionPrompt, MAIN));
    api("/api/spaces/proactive/dismiss", "POST", { key: f.key, snoozeHours: 24 }).catch(err => {
      void err;
    });
    if (typeof spFollowupsGet === "function" && typeof spFollowupsSet === "function") {
      spFollowupsSet(spFollowupsGet().filter(item => item.key !== f.key));
    }
    toast(TX("spaces.followups.act_sent"));
    if (f.spaceId && typeof spaceSideOpen === "function") spaceSideOpen(f.spaceId);
    else if (current === "spaces") spRenderList();
  });
}

function spFollowupRow(f) {
  return el(
    "div",
    { class: "li sp-fu-row" },
    el("span", { class: `dot ${f.kind === "due_soon" ? "warn" : "pri"}`, "aria-hidden": "true" }),
    el("span", { class: "tx" }, el("div", { class: "hd", text: f.title }), el("div", { class: "sup", text: f.summary })),
    el(
      "span",
      { class: "li-end sp-fu-acts" },
      f.actionPrompt
        ? el("button", { class: "btn tonal inrow", type: "button", "data-sp-fu-act": f.key, text: TX("spaces.followups.act"), onclick: ev => spFollowupRun(f, ev.currentTarget) })
        : null,
      el("button", { class: "btn tonal inrow", type: "button", text: TX("spaces.followups.open"), onclick: () => go("space", f.spaceId) }),
      el("button", { class: "btn text inrow", type: "button", text: TX("spaces.followups.later"), onclick: () => spFollowupSnooze(f) }),
    ),
  );
}

function spRenameDialog(meta, onSaved) {
  if (!meta || !meta.id) return;
  const titleIn = el("input", { class: "in", type: "text", value: meta.title || "", maxlength: "60", placeholder: TX("spaces.rename_name") });
  const descIn = el("input", { class: "in", type: "text", value: meta.description || "", maxlength: "200", placeholder: TX("spaces.rename_desc") });
  const form = el(
    "form",
    { class: "col sp-rename-form" },
    el("label", { class: "col sp-rename-fld" }, el("span", { class: "sup", text: TX("spaces.rename_name") }), titleIn),
    el("label", { class: "col sp-rename-fld" }, el("span", { class: "sup", text: TX("spaces.rename_desc") }), descIn),
  );
  const saveBtn = el("button", { type: "submit", class: "btn pri sm", text: TX("common.save") });
  const cancelBtn = el("button", { type: "button", class: "btn text sm", text: TX("common.cancel") });
  const foot = el("div", { class: "row sp-rename-foot" }, cancelBtn, saveBtn);
  form.append(foot);
  const h = dialog({ title: TX("spaces.rename_title"), body: form, mid: true });
  cancelBtn.onclick = () => h.close();
  form.onsubmit = async ev => {
    ev.preventDefault();
    const nextTitle = titleIn.value.trim();
    if (!nextTitle) {
      titleIn.focus();
      return;
    }
    const nextDesc = descIn.value.trim();
    await busy(saveBtn, async () => {
      const r = await api(`/api/spaces/${enc(meta.id)}`, "PATCH", {
        title: nextTitle,
        description: nextDesc || null,
      });
      if (r && r.meta) {
        if (typeof spApplyMeta === "function") spApplyMeta(r.meta);
        if (typeof spSideApplyMeta === "function") spSideApplyMeta(r.meta);
        if (typeof spListLoad === "function") spListLoad();
        if (onSaved) onSaved(r.meta);
      }
      toast(TX("spaces.rename_saved"));
      h.close();
    });
  };
  setTimeout(() => { titleIn.focus(); titleIn.select(); }, 20);
}

async function spDuplicateSpace(meta) {
  if (!meta || !meta.id) return;
  try {
    const src = await api(`/api/spaces/${enc(meta.id)}`);
    if (!src || !src.meta || !src.html) return;
    const copyTitle = `${src.meta.title} (복사본)`.slice(0, 60);
    const created = await api("/api/spaces", "POST", {
      title: copyTitle,
      description: src.meta.description,
      icon: src.meta.icon,
      archetype: src.meta.archetype,
      html: src.html,
      state: src.state && src.state.data ? src.state.data : {},
    });
    const nextMeta = created && created.meta;
    if (nextMeta && nextMeta.id) {
      toast(TX("spaces.duplicated_toast", { title: nextMeta.title }));
      if (typeof spListLoad === "function") spListLoad();
    }
  } catch (e) {
    toast((e && e.message) || TX("spaces.sync_failed"), true);
  }
}

function spCardQuickMenu(anchor, s) {
  const readonly = !!(s.shared && (s.shared.revoked || s.shared.role === "viewer")), viewer = !!(s.shared && s.shared.role === "viewer");
  const items = [];
  if (!readonly) items.push({ value: "rename", label: TX("spaces.rename") });
  if (!viewer && !readonly) items.push({ value: "pin", label: s.pinned ? TX("spaces.unpin") : TX("spaces.pin") });
  items.push({ value: "share", label: TX("spaces.share.btn") }, { value: "duplicate", label: TX("spaces.duplicate") }, { value: "delete", label: TX("common.delete"), danger: true });
  showMenu(anchor, items, {
    onPick: v => {
      if (v === "rename") spRenameDialog(s);
      else if (v === "pin") spTogglePin(s);
      else if (v === "share") spShareDialog(s);
      else if (v === "duplicate") spDuplicateSpace(s);
      else if (v === "delete") spDelete(s);
    },
  });
}

function spMenu(anchor, meta, opts) {
  const readonly = !!(opts && opts.readonly);
  const viewer = !!(opts && opts.viewer);
  const narrow = !!(opts && opts.narrow);
  const side = !!(opts && opts.side);
  const items = [];
  if (narrow && !readonly && !side) items.push({ value: "edit", label: TX("spaces.edit_agent") });
  if (!readonly) items.push({ value: "rename", label: TX("spaces.rename") });
  if (narrow && !side) items.push({ value: "print", label: TX("spaces.print_pdf") });
  if (narrow && !readonly && !side) items.push({ value: "history", label: TX("spaces.history") });
  items.push({ value: "activity", label: TX("spaces.activity.title") });
  if (!viewer && !readonly) items.push({ value: "pin", label: meta.pinned ? TX("spaces.unpin") : TX("spaces.pin") });
  items.push({ value: "duplicate", label: TX("spaces.duplicate") });
  items.push({ value: "reload", label: TX("spaces.reload") });
  items.push({ value: "delete", label: TX("common.delete"), danger: true });
  showMenu(anchor, items, {
    onPick: v => {
      if (v === "edit") spEditWithAgent(meta);
      else if (v === "rename") spRenameDialog(meta);
      else if (v === "print") spOpenPrint(meta.id);
      else if (v === "history") spHistoryOpen(meta, { readonly });
      else if (v === "activity") spActivityDialog(meta);
      else if (v === "pin") spTogglePin(meta);
      else if (v === "duplicate") spDuplicateSpace(meta);
      else if (v === "reload") {
        if (opts && typeof opts.onReload === "function") opts.onReload();
        else spReloadFrame();
      } else if (v === "delete") spDelete(meta);
    },
  });
}

function spFreshnessText(meta, state) {
  const updatedAt = (state && state.updatedAt) || (meta && (meta.stateUpdatedAt || meta.updatedAt || meta.createdAt)) || "";
  if (!updatedAt) return "";
  const ms = Date.parse(updatedAt);
  const actor = String((state && state.updatedBy) || (meta && meta.updatedBy) || "").toLowerCase();
  const isAgent = !!actor && actor !== "human" && actor !== "owner" && actor !== "web";
  if (isAgent && Number.isFinite(ms) && Date.now() - ms < 120_000) return TX("spaces.fresh.agent_just_now");
  const when = spRelTime(updatedAt);
  return when ? TX("spaces.fresh.updated", { when }) : "";
}

async function spConvertOpen(text, btn) {
  const reqTarget = typeof spSafeCreateTarget === "function" ? spSafeCreateTarget() : MAIN;
  const prompt = String(text || "").slice(0, 1800);
  await busy(btn, async () => {
    const r = await api("/api/spaces/smart-create", "POST", { prompt, target: reqTarget, gatherContext: true });
    const meta = (r && r.space && r.space.meta) || (r && r.meta);
    if (!meta || !meta.id) return;
    if (typeof spPrependItem === "function") spPrependItem(meta);
    if (typeof spListLoad === "function") spListLoad();
    if (typeof narrowChat === "function" && narrowChat()) go("space", meta.id);
    else spOpenBeside(meta.id);
    const arch = meta.archetype || (r && r.inferred && r.inferred.archetype) || "tracker";
    if (r && r.needsEnrichment === true && typeof spDispatchAgentBuild === "function") {
      spDispatchAgentBuild(meta, prompt, arch, reqTarget).catch(e => {
        toast((e && e.message) || TX("spaces.sync_failed"), true);
      });
      toast(TX("spaces.create.shell_ready"));
    } else {
      toast(r && r.seededCount > 0 ? TX("spaces.create.smart_ready", { title: meta.title, n: r.seededCount }) : TX("spaces.create.arch_ready", { title: meta.title }));
    }
  });
}

async function spResolvePending(spaceId, pendingId, action, rowEl, opts, targetItemId) {
  const btns = rowEl ? [...rowEl.querySelectorAll("button")] : [];
  btns.forEach(b => (b.disabled = true));
  try {
    const body = targetItemId ? { pendingId, action, targetItemId } : { pendingId, action };
    const r = await api(`/api/spaces/${enc(spaceId)}/converge/resolve`, "POST", body);
    if (r && r.state) {
      spPushState(r.state, opts && opts.frame, spaceId);
      if (opts && opts.onState) opts.onState(r.state);
    }
    toast(action === "apply" ? TX("spaces.converge.applied_toast") : TX("spaces.converge.dismissed_toast"));
  } catch (e) {
    btns.forEach(b => (b.disabled = false));
    toast((e && e.message) || TX("spaces.converge.resolve_failed"), true);
  }
}

function spConvShouldOpen(prevConv, state, readonly) {
  const nextCnt = !readonly && state && state.data && Array.isArray(state.data._pendingConverge) ? state.data._pendingConverge.length : 0;
  if (!prevConv) return nextCnt > 0 ? true : undefined;
  const prevCnt = Number(prevConv.dataset.pendingCount || "0");
  return nextCnt > prevCnt ? true : !!prevConv.open;
}

function spConvergeBar(meta, state, opts) {
  const readonly = !!(opts && opts.readonly);
  const rawPend = !readonly && state && state.data && Array.isArray(state.data._pendingConverge) ? state.data._pendingConverge : [];
  const pending = rawPend.filter(it => it && typeof it === "object" && typeof it.id === "string" && it.id.trim() && typeof it.summary === "string" && it.summary.trim());
  const rawLog = state && state.data && Array.isArray(state.data._convergeLog) ? state.data._convergeLog : [];
  const log = rawLog.filter(it => it && typeof it === "object" && typeof it.summary === "string" && it.summary.trim());
  if (!pending.length && !log.length) return null;
  const latest = pending.length ? pending[pending.length - 1] : log[log.length - 1];
  const recent = log.slice(-5).reverse();
  const isOpen = opts && opts.open !== undefined ? !!opts.open : pending.length > 0;
  const pendingNode = pending.length
    ? el(
        "ul",
        { class: "sp-conv-pend-list" },
        ...pending.map(it => {
          const metaTxt = [it.from, it.at ? spRelTime(it.at) || kstStamp(it.at) : ""].filter(Boolean).join(" · ");
          const cands = Array.isArray(it.ambiguousCandidates) ? it.ambiguousCandidates.filter(c => typeof c === "string" && c.trim()) : [];
          const row = el(
            "li",
            { class: "sp-conv-pend-item", "data-pending-id": it.id },
            el(
              "div",
              { class: "sp-conv-pend-info" },
              el("span", {
                class: "tag pri sp-conv-pend-tag",
                text: it.reason === "external_destructive" || it.reason === "external_signal" ? TX("spaces.converge.reason_external") : TX("spaces.converge.reason_review"),
              }),
              el("span", { class: "sp-conv-txt", text: it.summary }),
              metaTxt ? el("span", { class: "sp-conv-at", title: it.at ? kstStamp(it.at) : "", text: metaTxt }) : null,
            ),
            el(
              "div",
              { class: "sp-conv-pend-acts" },
              ...(cands.length
                ? cands.map(c => el("button", { type: "button", class: "btn tonal inrow sp-conv-apply", "data-sp-converge-apply": it.id, "data-sp-converge-candidate": c, text: c, onclick: () => spResolvePending(meta.id, it.id, "apply", row, opts, c) }))
                : [el("button", { type: "button", class: "btn tonal inrow sp-conv-apply", "data-sp-converge-apply": it.id, text: TX("spaces.converge.apply"), onclick: () => spResolvePending(meta.id, it.id, "apply", row, opts) })]),
              el("button", {
                type: "button",
                class: "btn text inrow sp-conv-dismiss",
                "data-sp-converge-dismiss": it.id,
                text: TX("spaces.converge.dismiss"),
                onclick: () => spResolvePending(meta.id, it.id, "dismiss", row, opts),
              }),
            ),
          );
          return row;
        }),
      )
    : null;
  return el(
    "details",
    {
      class: `sp-conv-bar${opts && opts.side ? " is-side" : ""}${pending.length ? " has-pending" : ""}`,
      "data-sp-converge": "1",
      "data-pending-count": String(pending.length),
      ...(isOpen ? { open: true } : {}),
    },
    el(
      "summary",
      { class: "sp-conv-sum" },
      icon("refresh", "sp-conv-ic"),
      el("span", {
        class: "sp-conv-cnt",
        text: pending.length ? TX("spaces.converge.card_pending", { count: pending.length }) : TX("spaces.converge.banner", { count: log.length }),
      }),
      el("span", { class: "sp-conv-latest", text: latest.summary }),
      icon("drop", "sp-conv-chev"),
    ),
    el(
      "div",
      { class: "sp-conv-body" },
      pendingNode,
      pending.length && log.length ? el("div", { class: "sp-conv-subsec", text: TX("spaces.converge.banner", { count: log.length }) }) : null,
      log.length
        ? el(
            "ul",
            { class: "sp-conv-list" },
            ...recent.map(it =>
              el(
                "li",
                { class: "sp-conv-item" },
                el("span", { class: "sp-conv-txt", text: it.summary }),
                it.at ? el("span", { class: "sp-conv-at", title: kstStamp(it.at), text: spRelTime(it.at) || kstStamp(it.at) }) : null,
              ),
            ),
          )
        : null,
    ),
  );
}
