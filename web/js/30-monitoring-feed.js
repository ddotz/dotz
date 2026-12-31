function monRowNode(n, names) {
  if (ntIsDec(n) || n.item) return monNoticeNode(n, names);
  const key = `n:${n.id}`, src = ntPlain(names[0] || n.title) || TX("common.alerts"), more = monHasMore(n, names);
  if (n.id === MON.want) monOpenKey(key);
  if (more && MON.open.has(key)) {
    const full = monNoticeNode(n, names);
    if (!full) return null;
    full.classList.add("fr-open");
    full.append(el("div", { class: "btns cc-act" }, el("button", { class: "btn text", type: "button", "aria-label": TX("mon.row.fold_aria", { src }), onclick: () => monToggle(key), text: TX("mon.fold") })));
    return full;
  }
  const need = monNeed(n);
  return el("div", { class: `bm alert rc fr${n.read ? "" : " un"}${more ? "" : " fr-all"}`, "data-nid": n.id, role: more ? "button" : null, tabindex: more ? "0" : null, "aria-expanded": more ? "false" : null, "aria-label": more ? TX("mon.row.unfold_aria", { src }) : null, onclick: more ? () => monToggle(key) : null, onkeydown: more ? ev => monKey(ev, () => monToggle(key)) : null },
    el("div", { class: "rc-hd" }, el("span", { class: "rc-src", text: src }), n.pc ? el("span", { class: "tag", text: n.pc.name }) : null, need ? monTag("ask") : monTag(n.tone), el("span", { class: "rc-time", text: monWhen(n) })),
    monSumNode(n, names, src),
    need ? el("div", { class: "btns cc-act" }, el("button", { class: "btn tonal", type: "button", onclick: ev => { ev.stopPropagation(); noticeOpen(n); }, text: TX("mon.reply_go") })) : null);
}
const MON_LR_DOT = { fail: "err", changed: "pri", warn: "warn", ask: "warn", ok: "ok" };
const monAgo = at => { const ms = Date.now() - Date.parse(at); return ms < 86_400_000 ? monRel(ms, true) : monTime(at); };
const MON_ROWS = new WeakMap();
function monLogLine({ tone, main, sub, at, unread, nid, onclick, label }) {
  const l2 = el("span", { class: "mon-l2", title: typeof sub === "string" ? sub : null, text: sub || "" });
  const row = el("div", { class: `mon-lr${unread ? " un" : ""}`, "data-nid": nid || null, role: onclick ? "button" : null, tabindex: onclick ? "0" : null, "aria-label": label || null, onclick: onclick || null, onkeydown: onclick ? ev => monKey(ev, onclick) : null },
    el("span", { class: `dot${MON_LR_DOT[tone] ? ` ${MON_LR_DOT[tone]}` : ""}`, "aria-hidden": "true" }),
    el("span", { class: "mon-lb" }, el("span", { class: "mon-l1" }, main), l2),
    el("span", { class: "mon-lt", text: at ? monAgo(at) : "" }));
  MON_ROWS.set(row, l2);
  return row;
}
function monLogRow(n, names) {
  const key = `n:${n.id}`;
  if (n.id === MON.want) monOpenKey(key);
  const more = monHasMore(n, names);
  if (ntIsDec(n) || n.item || monNeed(n) || (more && MON.open.has(key))) return monRowNode(n, names);
  const lines = monLines(n, names);
  const chg = nwChangeNode(nwChangeLine(n.text)), plain = lines.filter(l => !l.includes("→")).map(l => l.replace(/^\[[^\]]*\]\s*/, ""));
  const main = chg || plain[0] || ntPlain(n.title) || TX("common.alerts"), sub = chg ? plain[0] || "" : plain[1] || "";
  const src = ntPlain(names[0] || n.title) || TX("common.alerts");
  return monLogLine({ tone: chg ? "changed" : n.tone, main, sub, at: n.updated || n.ts, unread: !n.read, nid: n.id, onclick: more ? () => monToggle(key) : null, label: more ? TX("mon.row.unfold_aria", { src }) : null });
}
function monRunRow(it) {
  const m = it.mon;
  if (!m.last_run) return null;
  const same = m.kind === "watch" && m.last_result === "ok" && monStatus(m).key === "ok";
  const facts = [m.fails ? TX("mon.fails", { n: m.fails }) : "", monLastOk(m), monLastOut(m), m.every || ""].filter(Boolean);
  return monLogLine({ tone: m.last_result || "ok", main: same ? TX("mon.run.checked") : monRunLine(m), sub: facts.join(" · "), at: m.last_run });
}
function monRunChips(it) {
  const m = it.mon, chips = m.kind === "watch" && m.watch ? asChipTexts(m) : [];
  return chips.length ? el("div", { class: "btns cc-act mon-chips" }, ...chips.map(c => el("button", { class: "as-tpl", type: "button", "data-chip": c, onclick: () => asAsk(`w:${m.watch}`, c) }, c))) : null;
}
function monGroupNode(g, names) {
  if (g.length === 1) return [monRowNode(g[0], names)];
  const n0 = g[0], need = monNeed(n0), key = `g:${need ? `need|${monSummary(n0, names)}|` : ""}${monSrcKey(n0)}`, want = g.findIndex(n => n.id === MON.want);
  if (want >= 0) { monOpenKey(key); monPageTo(key, want); }
  const open = MON.open.has(key), unread = g.filter(n => !n.read).length, src = ntPlain(names[0] || n0.title) || TX("common.alerts");
  const head = el("div", { class: `bm alert rc fr grp${unread ? " un" : ""}${open ? " open" : ""}`, "data-nid": open ? null : n0.id, "data-group": key, role: "button", tabindex: "0", "aria-expanded": String(open), "aria-label": TX(open ? "mon.grp.fold_aria" : "mon.grp.unfold_aria", { src, n: g.length }), onclick: () => monToggle(key), onkeydown: ev => monKey(ev, () => monToggle(key)) },
    el("div", { class: "rc-hd" }, el("span", { class: "rc-src", text: src }), n0.pc ? el("span", { class: "tag", text: n0.pc.name }) : null, need ? monTag("ask") : monTag(n0.tone), el("span", { class: "tag fr-n", text: need ? TX("mon.grp.same_q", { n: g.length }) : TX("mon.grp.n", { n: g.length }) }), unread ? el("span", { class: "nb", "aria-label": TX("mon.state.unread", { n: unread }), text: unread > 99 ? "99+" : String(unread) }) : null, el("span", { class: "rc-time", text: monWhen(n0) }), el("span", { class: "fr-chev", "aria-hidden": "true" }, icon("drop"))),
    open ? null : monSumNode(n0, names, src),
    need && !open ? el("div", { class: "btns cc-act" }, el("button", { class: "btn tonal", type: "button", onclick: ev => { ev.stopPropagation(); noticeOpen(n0); }, text: TX("mon.reply_go") })) : null);
  if (!open) return [head];
  const page = MON.more.get(key) || MON_PAGE;
  return [head, el("div", { class: "fr-list" }, ...g.slice(0, page).map(n => monRowNode(n, names)).filter(Boolean), g.length > page ? monMoreBtn(key, g.length - page) : null)];
}
function monFeedNodes(it, names) {
  const ok = monFilterOf()[2], list = it.notices.filter(ok).sort((a, b) => ntAt(b) - ntAt(a));
  const asked = new Map(), by = new Map();
  for (const n of list) if (monNeed(n)) { const k = `${monSrcKey(n)}|${monSummary(n, names)}`; asked.set(k, [...(asked.get(k) || []), n]); }
  for (const n of list) if (!monNeed(n)) { const k = n.item ? `item|${n.id}` : monSrcKey(n); by.set(k, [...(by.get(k) || []), n]); }
  const groups = [...by.values()], bad = groups.filter(g => g.some(n => monFailed(n) && !n.read));
  const secs = [[TX("mon.filter.need"), [...asked.values()]], [TX("mon.tag.fail"), bad], [TX("mon.sec.news"), groups.filter(g => !bad.includes(g))]].filter(s => s[1].length);
  monPageTo("feed", secs.flatMap(s => s[1]).findIndex(g => g.some(n => n.id === MON.want)));
  const page = MON.more.get("feed") || MON_PAGE, out = [];
  let shown = 0, left = 0;
  for (const [label, gs] of secs) {
    if (shown >= page) { left += gs.length; continue; }
    if (secs.length > 1) out.push(el("div", { class: "mon-sh", role: "heading", "aria-level": "3", text: label }));
    let day = "";
    for (const g of gs) {
      if (shown >= page) { left++; continue; }
      shown++;
      const d = label === TX("mon.filter.need") ? "" : dayLabel(ntAt(g[0]));
      if (d && d !== day) { day = d; out.push(el("div", { class: "mon-day", text: d })); }
      const nodes = monGroupNode(g, names), time = d && nodes[0] && nodes[0].querySelector(":scope > .rc-hd > .rc-time");
      if (time) time.textContent = kstHM(g[0].updated || g[0].ts);
      out.push(...nodes);
    }
  }
  if (left) out.push(monMoreBtn("feed", left));
  return out.filter(Boolean);
}
function monChronoNodes(it, names) {
  const ok = monFilterOf()[2], withMails = monMailList(it), mf = withMails ? mailFilterOf() : null, held = mf && mf[0] === "pending";
  const newestDraft = mailDraftLive(it.notices);
  const rowMail = n => { const t = n.src || n.open; return !!mf && !(n.decision && n.decision.draft) && !!t && isMailT(t) && (MAILS.has(t) ? it.mails.includes(t) : !n.item); };
  const notices = it.notices.filter(n => ok(n) && !rowMail(n) && (!mf || (mailDraftHeld(n) === held && !mailDraftDone(n))) && !mailDraftGone(n, newestDraft));
  const runs = [];
  for (const n of notices.sort((a, b) => ntAt(a) - ntAt(b))) {
    const last = runs[runs.length - 1], k = monNeed(n) || ntIsDec(n) ? "" : monFoldKey(n, names);
    if (k && last && last.k === k) { last.all.push(n); last.n = n; } else runs.push({ k, n, all: [n] });
  }
  const wanted = runs.findIndex(r => r.all.some(n => n.id === MON.want));
  if (wanted >= 0) monPageTo(it.key, runs.length - 1 - wanted);
  const page = MON.more.get(it.key) || MON_PAGE, cut = Math.max(0, runs.length - page);
  const rep = r => {
    const draw = it.mon ? monLogRow : monNoticeNode;
    if (r.all.length < MON_FOLD_MIN) return r.all.map(n => ({ at: ntAt(n), node: () => draw(n, names) }));
    return [{ at: ntAt(r.n), node: () => {
      const x = draw(r.n, names);
      if (!x) return null;
      x.dataset.nids = r.all.map(n => n.id).join(",");
      const rep = TX("mon.rep", { n: r.all.length, t: monWhen(r.all[0]) });
      if (MON_ROWS.has(x)) MON_ROWS.get(x).textContent = rep;
      else x.querySelector(".rc-hd").after(el("div", { class: "mon-rep", text: rep }));
      return x;
    } }];
  };
  const mailMatch = t => MAILS.has(t) && mf[2](MAILS.get(t), t) && (!MON.mailQ || mailMatchQ(MAILS.get(t), MON.mailQ));
  const msgs = [...(it.mon && !held ? [{ at: Date.parse(it.mon.last_run) || 0, node: () => monRunRow(it) }] : []), ...runs.slice(cut).flatMap(rep), ...(held ? [] : mf ? it.mails.filter(mailMatch) : it.mails).map(t => ({ at: Date.parse((CONV.get(t) || {}).ts) || Date.parse((MAILS.get(t) || {}).at) || 0, mail: true, node: () => withMails ? mbRow(t, it.name) : monConvNode(t, it.name) }))];
  const newestTop = monMailList(it) || !!it.mon;
  msgs.sort((a, b) => newestTop ? b.at - a.at : a.at - b.at);
  const hidden = withMails ? new Set(msgs.filter(x => x.mail).slice(mbDrawn(`${it.key}${it.mxk || ""}|${MON.mailFilter}`))) : null;
  let nodes = msgs.filter(x => !hidden || !hidden.has(x)).map(x => x.node()).filter(Boolean);
  if (it.mon) {
    const out = [];
    let box = null;
    for (const x of nodes) {
      if (MON_ROWS.has(x)) { if (!box) out.push(box = el("div", { class: "mon-log" })); box.append(x); } else { box = null; out.push(x); }
    }
    const chips = monRunChips(it);
    nodes = chips ? [...out, chips] : out;
  }
  if (cut && newestTop) nodes.push(...(it.mon ? [monOlderSentinel(it.key, cut, "end")] : []), monMoreBtn(it.key, cut, TX("mon.older_n", { n: cut })));
  else if (cut) nodes.unshift(monOlderSentinel(it.key, cut), monMoreBtn(it.key, cut, TX("mon.older_n", { n: cut })));
  if (hidden && (hidden.size || CVP.more)) nodes.push(...mbMoreNodes(hidden.size));
  if (withMails) mbRowsPrune();
  if (withMails) {
    if (MX.scr) {
      if (typeof mxScreen === "function") return mxScreen();
      loadChunk("mailboxes-set").then(() => monRedraw(), e => toast(e.message, true));
      return [];
    }
    return [...mxTop(it), ...mailFilterBar(it.mails, it.notices.filter(ok)), ...[mbList(held ? [] : it.mails.filter(mailMatch))].filter(Boolean), ...(nodes.length ? nodes : [emptyNode(mailEmptyText())]), ...(held ? [] : [el("div", { class: "mbox-fab-gap", "aria-hidden": "true" }), mbFab()])];
  }
  return nodes;
}
const MON_COMPACT = 6;
const monFeedCards = (it, names) => it.notices.filter(monFilterOf()[2]).sort((a, b) => ntAt(b) - ntAt(a)).map(n => {
  const x = monNoticeNode(n, names), src = x && n.pc && x.querySelector(".rc-src");
  if (src) src.after(el("span", { class: "tag", text: n.pc.name }));
  return x;
}).filter(Boolean);
function monTopNodes(it) {
  if (!narrowChat()) return [];
  const out = [], banner = monBannerOf(it);
  if (it.mon) out.push(el("div", { class: "cv-p mon-desc" }, monDesc(it.mon), ...(pqLabel(it) ? [" ", pqLabel(it)] : [])), monProgNode(it.mon, { tag: !banner }));
  if (banner) out.push(banner);
  const acts = [...(monRunnable(it) && !banner ? [monRunBtn(it.mon)] : []), asChatOn(monSettingsApp(it)) ? null : monConvBtn(it)].filter(Boolean);
  if (acts.length) out.push(el("div", { class: "mon-actions" }, ...acts));
  return out.length ? [el("div", { class: "mon-topcard" }, ...out)] : [];
}
function monConvBtn(it) {
  const app = monSettingsApp(it);
  if (!app || monMailList(it) || kkItem(it)) return null;
  return el("button", { class: "btn tonal sm mon-continue", type: "button", "data-k": "continue", title: TX("mon.conv.title"), text: TX("mon.conv.btn"), onclick: () => (NM.other ? rvmTalk(app) : go("monitoring", `c:${asConv(app)}`)) });
}
const monOvLine = m => { const t = m.connection === "disconnected" ? monConnLine(m) : monClean(m.last_summary || ""); return t ? el("span", { class: "mon-ov-s", text: t }) : null; };
function monOverview(it) {
  if (it.key !== "notice") return null;
  const now = Date.now(), list = monItems().filter(i => i.mon);
  const rank = i => { const m = i.mon; return m.connection === "disconnected" ? 0 : m.last_result === "fail" ? 1 : m.paused ? 4 : (Date.parse(m.next_run) || Infinity) < now ? 2 : m.last_run ? 3 : 2; };
  const sorted = list.slice().sort((a, b) => rank(a) - rank(b) || (Date.parse(a.mon.next_run) || Infinity) - (Date.parse(b.mon.next_run) || Infinity));
  const fine = i => monCalm(i, now);
  const loud = sorted.filter(i => !fine(i)), calm = sorted.filter(fine), open = !!MON.ovOpen;
  const row = i => {
    const m = i.mon, peerBar = i.pc && !m.paused && !(Date.parse(m.next_run) > 0);
    return el("button", { class: "mon-ov-row", type: "button", "data-ov": i.key, onclick: () => go("monitoring", i.key) },
      el("span", { class: "mon-ov-hd" }, el("span", { class: "mon-ov-n", text: monTitle(m) }), i.pc ? el("span", { class: "tag", text: i.pc.name }) : null),
      peerBar ? el("span", { class: "mon-ov-peer", text: TX("mon.ov.peer") }) : monProgNode(m, { compact: true }),
      monOvLine(m));
  };
  let head = null;
  if (calm.length) {
    const sum = monFineSum(calm, now), ht = loud.length ? TX("mon.ov.rest", { n: calm.length }) : TX("mon.ov.count", { n: calm.length });
    head = el("button", { class: "mon-ov-h", type: "button", "aria-expanded": String(open), "aria-label": `${ht} · ${sum} · ${open ? TX("mon.fold") : TX("mon.unfold")}`, onclick: () => monToggleOv(open) },
      el("span", { class: "mon-ov-ht", text: ht }), el("span", { class: "mon-ov-sum", text: sum }), icon("chev", "chev"));
  }
  return sorted.length ? el("div", { class: "mon-ov" }, ...loud.map(row), head, ...(head && open ? calm.map(row) : [])) : emptyNode(TX("mon.ov.empty"), null, { compact: true });
}
function monTimeline(it) {
  if (it.off) return [emptyNode(TX("mon.state.off"))];
  const names = it.mon ? monNames(it.mon) : [];
  const bar = monBarWanted(it) ? [monBar(it)] : [], nodes = !monFeed(it) ? monChronoNodes(it, names) : it.notices.length > MON_COMPACT ? monFeedNodes(it, names) : monFeedCards(it, names);
  const ov = monOverview(it), head = [...monTopNodes(it), ...bar, ...(ov ? [ov] : [])];
  const sec = it.mon ? [el("div", { class: "mon-sec", role: "heading", "aria-level": "3", text: it.mon.kind === "schedule" ? TX("mon.log.sched") : TX("mon.log.watch") })] : [];
  if (nodes.length) return [...head, ...sec, ...nodes];
  if (head.length) return [...head, emptyNode(it.notices.length || (it.mails || []).length || it.mon ? TX("mon.empty.view") : TX("mon.empty.none"))];
  return [emptyNode(!NT.loaded && !NM.loaded ? TX("common.loading") : it.mon ? monRunLine(it.mon) : TX("mon.empty.none"))];
}
