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
  });
}

async function spShareSubmit(meta, contact, role, btn, onDone) {
  await busy(btn, async () => {
    await api(`/api/spaces/${enc(meta.id)}/share`, "POST", { contactId: contact.userId, role });
    toast(TX("spaces.share.shared_toast", { name: contact.displayName }));
    if (onDone) await onDone();
    if (typeof spDetailLoad === "function") spDetailLoad(meta.id);
    if (typeof spListLoad === "function") spListLoad();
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

  let picked = addable[0];
  let role = "editor";
  const contactChips = el("div", { class: "chips", role: "radiogroup", "aria-label": TX("spaces.share.contact_label") });
  const roleChips = el("div", { class: "chips", role: "radiogroup", "aria-label": TX("spaces.share.role_label") });

  function paintContacts() {
    clear(contactChips).append(
      ...addable.map(c =>
        el("button", {
          type: "button",
          role: "radio",
          class: `chip${picked.userId === c.userId ? " on" : ""}`,
          "aria-checked": String(picked.userId === c.userId),
          "data-sp-share-contact": c.userId,
          text: c.displayName,
          onclick: () => {
            picked = c;
            paintContacts();
          },
        }),
      ),
    );
  }

  function paintRoles() {
    clear(roleChips).append(
      ...[["editor", TX("spaces.share.role.editor")], ["viewer", TX("spaces.share.role.viewer")]].map(([k, label]) =>
        el("button", {
          type: "button",
          role: "radio",
          class: `chip${role === k ? " on" : ""}`,
          "aria-checked": String(role === k),
          "data-sp-share-role": k,
          text: label,
          onclick: () => {
            role = k;
            paintRoles();
          },
        }),
      ),
    );
  }

  paintContacts();
  paintRoles();

  const submitBtn = el("button", {
    type: "button",
    class: "btn fill sm",
    "data-sp-share-submit": "1",
    text: TX("spaces.share.submit"),
    onclick: () => spShareSubmit(meta, picked, role, submitBtn, onDone),
  });

  return el(
    "div",
    { class: "sp-sh-add col" },
    el("div", { class: "tf" }, el("span", { class: "lb", text: TX("spaces.share.contact_label") }), contactChips),
    el("div", { class: "tf" }, el("span", { class: "lb", text: TX("spaces.share.role_label") }), roleChips),
    el("div", { class: "row" }, submitBtn),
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
        ? el("button", { class: "btn pri inrow", type: "button", "data-sp-fu-act": f.key, text: TX("spaces.followups.act"), onclick: ev => spFollowupRun(f, ev.currentTarget) })
        : null,
      el("button", { class: "btn tonal inrow", type: "button", text: TX("spaces.followups.open"), onclick: () => go("space", f.spaceId) }),
      el("button", { class: "btn text inrow", type: "button", text: TX("spaces.followups.later"), onclick: () => spFollowupSnooze(f) }),
    ),
  );
}

function spMenu(anchor, meta, opts) {
  const readonly = !!(opts && opts.readonly);
  const viewer = !!(opts && opts.viewer);
  const narrow = !!(opts && opts.narrow);
  const items = [];
  if (narrow && !readonly) items.push({ value: "edit", label: TX("spaces.edit_agent") });
  if (narrow) items.push({ value: "print", label: TX("spaces.print_pdf") });
  if (narrow && !readonly) items.push({ value: "history", label: TX("spaces.history") });
  items.push({ value: "activity", label: TX("spaces.activity.title") });
  if (!viewer && !readonly) items.push({ value: "pin", label: meta.pinned ? TX("spaces.unpin") : TX("spaces.pin") });
  items.push({ value: "reload", label: TX("spaces.reload") });
  items.push({ value: "delete", label: TX("common.delete"), danger: true });
  showMenu(anchor, items, {
    onPick: v => {
      if (v === "edit") spEditWithAgent(meta);
      else if (v === "print") spOpenPrint(meta.id);
      else if (v === "history") spHistoryOpen(meta, { readonly });
      else if (v === "activity") spActivityDialog(meta);
      else if (v === "pin") spTogglePin(meta);
      else if (v === "reload") spReloadFrame();
      else if (v === "delete") spDelete(meta);
    },
  });
}
