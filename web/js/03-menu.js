/* ---------- menu: the single dropdown component ---------- */
let openMenu = null;
// The state is released at once; the node fades out (150ms, [data-leaving] like a dialog) and is removed after. `now`: remove it at once (another menu opens in its place).
function closeMenu(restore = true, now = false) {
  if (!openMenu) return;
  const m = openMenu; openMenu = null;
  ovDone(m.ov);
  for (const [t, f, o] of m.listeners) t.removeEventListener(f.type, f.fn, o);
  if (now || reducedMotion()) m.node.remove();
  else { m.node.dataset.leaving = "1"; m.node.style.pointerEvents = "none"; motionOut(m.node).then(() => m.node.remove()); }
  m.anchor.setAttribute("aria-expanded", "false");
  if (restore && m.anchor.isConnected) m.anchor.focus();
}
function menuGuard(anchor) {
  let gone = false;
  if (anchor && anchor.isConnected && typeof anchor.focus === "function") anchor.focus({ preventScroll: true });
  const off = () => { gone = true; };
  const onFocus = ev => { if (ev.target && ev.target !== anchor) gone = true; };
  document.addEventListener("pointerdown", off, true);
  document.addEventListener("focusin", onFocus, true);
  document.addEventListener("input", off, true);
  document.addEventListener("compositionstart", off, true);
  document.addEventListener("keydown", off, true);
  return {
    ok: () => {
      if (gone || !anchor.isConnected) return false;
      const ae = document.activeElement;
      return !(ae && ae !== anchor && (ae.tagName === "TEXTAREA" || ae.tagName === "INPUT" || ae.isContentEditable));
    },
    done: () => {
      document.removeEventListener("pointerdown", off, true);
      document.removeEventListener("focusin", onFocus, true);
      document.removeEventListener("input", off, true);
      document.removeEventListener("compositionstart", off, true);
      document.removeEventListener("keydown", off, true);
    },
  };
}
// items: [{value, label, sub?, off?}] or [{header}]; `off` stays listed, greyed, and does nothing when chosen. onPick(value) runs after the menu closes.
// sheet: a bottom sheet across the screen above the anchor (the phone tab bar), instead of a dropdown at the anchor.
function showMenu(anchor, items, { value, onPick, sheet, end, search }) {
  if (openMenu && openMenu.anchor === anchor) { closeMenu(); return; }
  closeMenu(false, true);
  for (const n of document.querySelectorAll(".menu[data-leaving]")) n.remove();   // a menu still fading out never sits beside the new one
  const countSelectable = list => {
    let n = 0;
    for (const it of list || []) {
      if (it.header != null || it.sep) continue;
      if (it.fold) n += countSelectable(it.fold);
      else n++;
    }
    return n;
  };
  const searchable = search === true || (search !== false && countSelectable(items) >= 8);
  const node = el("div", {
    class: `${sheet ? "menu msheet" : "menu"}${searchable ? " has-search" : ""}`,
    role: searchable ? null : "listbox",
    tabindex: "-1",
  });
  let searchWrap = null, searchIn = null;
  const listEl = searchable ? el("div", { class: "mlist", role: "listbox" }) : node;
  if (searchable) {
    const searchLabel = typeof TX === "function" ? TX("settings.menu.search") : "Search...";
    searchIn = el("input", {
      type: "search",
      class: "msearch-in",
      placeholder: searchLabel,
      "aria-label": searchLabel,
      autocomplete: "off",
      autocapitalize: "off",
      spellcheck: "false",
    });
    searchWrap = el("div", { class: "msearch" }, searchIn);
    node.append(searchWrap, listEl);
  }
  const emptyRow = searchable ? el("div", { class: "mempty", role: "status", text: typeof TX === "function" ? TX("settings.menu.no_results") : "No matches" }) : null;
  const opts = [];
  const entries = [];
  const paintList = raw => {
    const q = searchable ? String(raw || "").trim().toLowerCase() : "";
    const nodes = [];
    opts.length = 0;
    if (!q) {
      for (const e of entries) {
        if (e.kind === "fold") {
          if ((!e.parent || e.parent.expanded) && !e.group.expanded) {
            nodes.push(e.node);
            opts.push(e.node);
          }
        } else if (!e.group || e.group.expanded) {
          nodes.push(e.node);
          if (e.kind === "opt") opts.push(e.node);
        }
      }
    } else {
      let pendingHeader = null;
      let pendingSep = null;
      let hasShown = false;
      for (const e of entries) {
        if (e.kind === "fold") continue;
        if (e.kind === "header") { pendingHeader = e.node; continue; }
        if (e.kind === "sep") {
          if (hasShown) pendingSep = e.node;
          pendingHeader = null;
          continue;
        }
        if (e.kind === "opt" && e.search.includes(q)) {
          if (pendingSep) { nodes.push(pendingSep); pendingSep = null; }
          if (pendingHeader) { nodes.push(pendingHeader); pendingHeader = null; }
          nodes.push(e.node);
          opts.push(e.node);
          hasShown = true;
        }
      }
      if (!hasShown && emptyRow) nodes.push(emptyRow);
    }
    listEl.replaceChildren(...nodes);
  };
  const buildEntries = (list, group, initHeader) => {
    let hdr = initHeader;
    for (const it of list || []) {
      if (it.header != null) {
        hdr = String(it.header);
        const n = el("div", { class: "mh", role: "presentation", text: it.header });
        const e = { kind: "header", node: n, group };
        entries.push(e);
        if (group) group.entries.push(e);
      } else if (it.sep) {
        hdr = "";
        const n = el("div", { class: "msep", role: "separator" });
        const e = { kind: "sep", node: n, group };
        entries.push(e);
        if (group) group.entries.push(e);
      } else if (it.fold) {
        const grp = { expanded: false, entries: [] };
        const b = el("button", { type: "button", class: "mi more", tabindex: "-1", onclick: ev => {
          ev.stopPropagation();
          grp.expanded = true;
          const first = grp.entries.find(x => x.kind === "opt");
          paintList("");
          place();
          if (first) focusAt(opts.indexOf(first.node));
        } }, el("span", { class: "ck" }), el("span", { class: "ml", text: it.label }), icon("drop"));
        b._label = String(it.label).toLowerCase();
        const fe = { kind: "fold", node: b, group: grp, parent: group };
        entries.push(fe);
        if (group) group.entries.push(fe);
        buildEntries(it.fold, grp, hdr);
      } else {
        const on = it.value === value;
        const b = el("button", { type: "button", role: "option", class: `mi${on ? " sel-on" : ""}${it.off ? " off" : ""}${it.indent ? " ind" : ""}${it.danger ? " danger" : ""}`, "aria-selected": on ? "true" : "false", tabindex: "-1", "aria-disabled": it.off ? "true" : null, onclick: () => { if (it.off) return; closeMenu(); onPick(it.value); } },
          on ? icon("check", "ck") : el("span", { class: "ck" }),
          it.tone != null ? el("span", { class: `dot ${it.tone}` }) : null,
          el("span", { class: "ml" }, it.label, it.sub ? el("small", { text: it.sub }) : null),
          it.flag ? el("span", { class: "sb warn", text: it.flag }) : null,
          it.badge ? el("span", { class: "nb", text: String(it.badge) }) : null);
        b._label = String(it.label).toLowerCase();
        const e = {
          kind: "opt",
          node: b,
          off: Boolean(it.off),
          group,
          search: [it.label, it.sub, it.value, hdr].filter(Boolean).join(" ").toLowerCase(),
        };
        entries.push(e);
        if (group) group.entries.push(e);
      }
    }
  };
  buildEntries(items, null, "");
  paintList("");
  if (searchIn) {
    searchIn.addEventListener("input", () => {
      paintList(searchIn.value);
      listEl.scrollTop = 0;
    });
  }
  const host = anchor.closest("dialog") || document.body;
  host.append(node);
  const place = () => {
    const r = anchor.getBoundingClientRect(), vw = innerWidth, vh = innerHeight;
    if (sheet) {
      node.style.left = "8px"; node.style.width = `${vw - 16}px`;
      // an anchor with no box (the tab bar hides while typing) puts the sheet at the screen's bottom edge
      const top = r.height ? r.top : vh, above = top - 16, below = vh - r.bottom - 16;
      const contentH = listEl === node ? node.scrollHeight : (searchWrap ? searchWrap.offsetHeight : 0) + listEl.scrollHeight;
      // an anchor high on the screen (the app bar) leaves no room above for its menu: the sheet opens below it instead
      const under = !!r.height && above < Math.min(contentH, vh * 0.6) && below > above;
      node.style.top = under ? `${r.bottom + 8}px` : "auto";
      node.style.bottom = under ? "auto" : `${vh - top + 8}px`;
      node.style.maxHeight = `${Math.max(160, Math.min(vh * 0.6, under ? below : above))}px`;
      return;
    }
    node.style.minWidth = `${Math.max(112, r.width, lockedW)}px`;
    node.style.maxWidth = `${vw - 16}px`;
    // inside a window the list stays inside its box (a long account list near the box's foot opens upwards or scrolls), never over the page behind it
    // (a box too small to hold a usable list on either side lets it use the screen, as outside a window)
    const hb = host === document.body ? { top: 0, bottom: vh } : host.getBoundingClientRect();
    const fits = Math.max(Math.min(vh, hb.bottom) - r.bottom, r.top - Math.max(0, hb.top)) - 12 >= 160;
    const box = fits ? hb : { top: 0, bottom: vh };
    const below = Math.min(vh, box.bottom) - r.bottom - 12, above = r.top - Math.max(0, box.top) - 12;
    const up = below < 220 && above > below;
    node.style.maxHeight = `${Math.min(400, up ? above : below)}px`;
    const w = node.offsetWidth, h = node.offsetHeight;
    let left = Math.max(8, end && r.left + r.width / 2 > vw / 2 ? r.right - w : r.left);   // end: a ⋯ in the right half of the screen ends its menu where it ends; one in the left half opens rightwards as before
    if (left + w > vw - 8) left = Math.max(8, r.right - w);
    node.style.left = `${left}px`;
    node.style.top = `${Math.max(8, up ? r.top - h - 4 : r.bottom + 4)}px`;
  };
  let lockedW = 0;
  place();
  if (searchable && !sheet) {
    lockedW = Math.min(innerWidth - 16, node.offsetWidth);
    node.style.minWidth = `${lockedW}px`;
  }
  // a window still sliding in moves the anchor under the list: place it again once the window's own motion ends
  const again = () => { if (openMenu && openMenu.node === node) place(); };
  if (host !== document.body) for (const a of host.getAnimations()) a.finished.then(again, again);
  anchor.setAttribute("aria-expanded", "true");
  const focusAt = i => { const o = opts[Math.max(0, Math.min(opts.length - 1, i))]; if (o) { o.focus(); o.scrollIntoView({ block: "nearest" }); } };
  const start = opts.findIndex(o => o.getAttribute("aria-selected") === "true");
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  const sel = opts[start];
  if (searchIn && !coarse) {
    if (sel) listEl.scrollTop = Math.max(0, sel.offsetTop - listEl.clientHeight / 2);
    searchIn.focus({ preventScroll: true });
  } else {
    focusAt(start < 0 ? 0 : start);
    if (sel) listEl.scrollTop = Math.max(0, sel.offsetTop - listEl.clientHeight / 2);
  }
  let typed = "", typedTimer;
  const keydown = ev => {
    const inSearch = Boolean(searchIn && ev.target === searchIn);
    const cur = opts.indexOf(document.activeElement);
    if (ev.key === "Escape") {
      ev.preventDefault(); ev.stopPropagation();
      if (inSearch && searchIn.value) {
        searchIn.value = "";
        paintList("");
        listEl.scrollTop = 0;
      } else closeMenu();
    } else if (ev.key === "Enter" && inSearch) {
      if (ev.isComposing) return;
      if (searchIn.value.trim()) {
        const first = opts.find(o => !o.classList.contains("off") && !o.classList.contains("more"));
        if (first) { ev.preventDefault(); ev.stopPropagation(); first.click(); }
      }
    } else if (ev.key === "ArrowDown") {
      ev.preventDefault();
      focusAt(inSearch ? 0 : cur + 1);
    } else if (ev.key === "ArrowUp") {
      if (inSearch) return;
      ev.preventDefault();
      if (cur === 0 && searchIn) searchIn.focus();
      else focusAt(cur < 0 ? 0 : cur - 1);
    } else if (ev.key === "Home") {
      if (inSearch) return;
      ev.preventDefault(); focusAt(0);
    } else if (ev.key === "End") {
      if (inSearch) return;
      ev.preventDefault(); focusAt(opts.length - 1);
    } else if (ev.key === "Tab") closeMenu(false);
    else if (!inSearch && ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      clearTimeout(typedTimer); typed += ev.key.toLowerCase(); typedTimer = setTimeout(() => { typed = ""; }, 700);
      const i = opts.findIndex(o => o._label.startsWith(typed));
      if (i >= 0) focusAt(i);
    }
  };
  const outside = ev => { if (!node.contains(ev.target) && !anchor.contains(ev.target)) closeMenu(false); };
  // only a scroll that moves the anchor closes it: a late scroll event from before the menu opened, or a list scrolling elsewhere, leaves it open
  let at0 = anchor.getBoundingClientRect();
  const onScroll = ev => {
    if (node.contains(ev.target)) return;
    if (searchIn && document.activeElement === searchIn) { at0 = anchor.getBoundingClientRect(); place(); return; }
    const r = anchor.getBoundingClientRect();
    if (Math.abs(r.top - at0.top) > 2 || Math.abs(r.left - at0.left) > 2) closeMenu(false);
  };
  const onResize = () => {
    if (searchIn && document.activeElement === searchIn) { at0 = anchor.getBoundingClientRect(); place(); return; }
    closeMenu(false);
  };
  const L = [[document, { type: "keydown", fn: keydown }, true], [document, { type: "pointerdown", fn: outside }, true], [window, { type: "scroll", fn: onScroll }, true], [window, { type: "resize", fn: onResize }, false]];
  for (const [t, f, o] of L) t.addEventListener(f.type, f.fn, o);
  openMenu = { node, anchor, listeners: L };
  openMenu.ov = ovOpen(() => closeMenu(false));
}
// The one select control: a .sel button on the shared menu. b.value holds the choice, as on a native <select>, and the button shows the chosen item's label.
// text (a string, or a function of the value) replaces that label when items is a function or the value is not in the list; frame dresses the shown text.
function selectButton({ label, items, value, onPick, text, frame = t => t, search }) {
  const val = el("span", { class: "val" });
  const b = el("button", { type: "button", class: "sel", "aria-haspopup": "listbox", "aria-expanded": "false" }, val, icon("drop"));
  const list = () => typeof items === "function" ? items() : items;
  const paint = v => {
    value = v; b.value = v ?? "";
    const t = typeof text === "function" ? text(v) : text ?? (list().find(o => o.value === v) || {}).label ?? String(v ?? "");
    val.textContent = frame(t); b.setAttribute("aria-label", `${label}: ${t}`);
  };
  b.addEventListener("click", () => showMenu(b, list(), { value, search, onPick: v => { const was = value; paint(v); if (onPick) Promise.resolve(onPick(v)).then(ok => { if (ok === false) paint(was); }, () => paint(was)); } }));
  paint(value);
  return b;
}
function selectField(label, text, items, value, onPick, opts) {
  return el("div", { class: "tf" }, el("span", { class: "lb", text: label }), selectButton({ label, text, items, value, onPick, ...(opts || {}) }));
}
function textField(label, input) {
  return el("div", { class: "tf" }, el("label", { text: label, for: input.id }), input);
}
let fieldSeq = 0;
const input = (opts = {}) => el("input", { id: `f${++fieldSeq}`, class: "fi", autocomplete: "off", autocapitalize: "off", spellcheck: "false", ...opts });
