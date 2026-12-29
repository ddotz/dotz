// Result card: how a mail or a monitoring result (watch report, schedule run, service post) is drawn, in 채팅 and in 모니터링 alike.
// Header (who, when in KST, a status tag), the title (subject / result in words), the summary split into labelled sections, and the raw
// original folded behind "원문 보기" with pipe text drawn as a table. No run stats, ids or paths - only what the owner acts on.
const RC_LABELS = new Set(["요약", "할 일", "할일", "다음 할 일", "핵심", "결과", "변경", "참고", "상세", "확인할 것"]);
// "요약", "## 요약", "**할 일**", "할 일:" -> the label; any other line -> "".
function rcLabel(line) {
  const m = String(line).trim().match(/^(?:#{1,6}\s*)?(?:\*\*)?\s*([^*#:\n]{1,12}?)\s*:?\s*(?:\*\*)?\s*:?$/);
  return m && RC_LABELS.has(m[1].trim()) ? m[1].trim() : "";
}
// The original goes under a "원문" line (a mail) or a ```원문 fence (a watch report); everything before it is what the poster said.
const RC_FENCE_OPEN = /^[ \t]{0,3}(`{3,})([^\r\n`]*)\r?$/;
const RC_FENCE_CLOSE = /^[ \t]{0,3}(`{3,})[ \t]*\r?$/;
function rcSplit(text) {
  const lines = String(text ?? "").replace(/\r/g, "").trim().split("\n");
  const keep = [], raws = [];
  let fence = 0, rawFence = false, rawBuf = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = RC_FENCE_CLOSE.exec(line);
      if (close && close[1].length >= fence) {
        if (rawFence) { raws.push(rawBuf.join("\n")); rawBuf = []; rawFence = false; }
        else keep.push(line);
        fence = 0;
      } else if (rawFence) rawBuf.push(line);
      else keep.push(line);
      continue;
    }
    const open = RC_FENCE_OPEN.exec(line);
    if (open) {
      fence = open[1].length;
      if (open[2].trim() === "원문") { rawFence = true; rawBuf = []; }
      else keep.push(line);
      continue;
    }
    if (/^원문[ \t]*$/.test(line) && i + 1 < lines.length) {
      raws.push(lines.slice(i + 1).join("\n"));
      break;
    }
    keep.push(line);
  }
  if (rawFence && rawBuf.length) raws.push(rawBuf.join("\n"));
  return { text: keep.join("\n").trim(), raw: raws.join("\n\n").trim() };
}
// [{h: label or "", body}]: text before the first label is its own unlabelled section.
function rcSections(text) {
  const out = [];
  let cur = { h: "", lines: [] };
  const push = () => { const body = cur.lines.join("\n").trim(); if (body) out.push({ h: cur.h, body }); };
  for (const line of String(text ?? "").split("\n")) {
    const h = rcLabel(line);
    if (h) { push(); cur = { h, lines: [] }; } else cur.lines.push(line);
  }
  push();
  return out;
}
// Lines like "a | b | c" (no outer pipes) in a run of two or more are a table: give them the outer pipes and a header separator so the
// markdown renderer (02-basic-markdown.js) draws a table. Code fences stay as they are.
function rcRawMd(raw) {
  const out = [];
  let run = [], fence = 0;
  const cellRow = l => !/^\s*\|/.test(l) && /\s\|\s/.test(l);
  const splitCells = l => l.split(/\s\|(?=\s)/).map(c => c.trim().replace(/\|/g, "\\|"));
  const flush = () => {
    const hasSep = run.length >= 2 && isSep(run[1]);
    const body = hasSep ? run.slice(2) : run.slice(1);
    if (run.length >= 2 && body.length > 0) {
      const head = splitCells(run[0]);
      out.push(`| ${head.join(" | ")} |`, `|${" --- |".repeat(head.length)}`, ...body.map(l => `| ${splitCells(l).join(" | ")} |`));
    } else out.push(...run);
    run = [];
  };
  for (const l of String(raw ?? "").replace(/\r/g, "").split("\n")) {
    if (fence) {
      const c = RC_FENCE_CLOSE.exec(l);
      if (c && c[1].length >= fence) fence = 0;
      out.push(l);
      continue;
    }
    const o = RC_FENCE_OPEN.exec(l);
    if (o) { flush(); fence = o[1].length; out.push(l); continue; }
    if (cellRow(l)) run.push(l); else { flush(); out.push(l); }
  }
  flush();
  return out.join("\n");
}
const rcWhen = t => !t || !Number.isFinite(Date.parse(t)) ? "" : kstDay(t) === kstDay(Date.now()) ? kstHM(t) : `${dayLabel(t)} ${kstHM(t)}`;
const rcPlain = s => dropIdNote(plainTable(String(s ?? ""))).replace(/<#(\d{10,})>/g, (_, id) => targetName(`ch:${id}`)).replace(/^\s*#{1,6}\s*/, "").replace(/\*\*|`/g, "").trim();
// The original folded behind "원문 보기" (raw: the text; opts.rawNode draws it itself, opts.rawOpen starts it open).
function rcRawFold(raw, opts = {}) {
  const sum = el("summary", { text: opts.rawOpen ? TX("home.result.raw_close") : TX("home.result.raw_open") }), box = el("div", { class: `rc-rawbody${opts.rawNode ? " own" : ""}` }), d = el("details", { class: "rc-raw" }, sum, box);
  const fill = () => { if (d.open && !box.firstChild) box.append(opts.rawNode ? opts.rawNode(raw) : mdNode(rcRawMd(raw))); };
  d.addEventListener("toggle", () => { sum.textContent = d.open ? TX("home.result.raw_close") : TX("home.result.raw_open"); fill(); });
  if (opts.rawOpen) { d.open = true; fill(); }
  return d;
}
// A section that is a list of "<key> <what> · <detail>" lines (a time, 답장, 가격 ...) is the prototype's key-column rows: the key muted, what it is
// in 500, the detail muted after it, a price change as the old value struck and the new one in the accent. Any other list stays a list.
const RC_KEY = /^(\d{1,2}:\d{2}|답장|가격|재고|새 글|확인|변경)\s+(\S.*)$/;
// A changed item a watch reports (hub/watchtext.ts): "[<old kind> → ]<kind>: <owner/repo>#<n> <author> <title>". It is a row of its own: the kind as a
// small tag, the number and title in front, the repository, author and old kind muted. The other lines of such a list are plain rows.
const RC_ITEM = /^(?:([^:\n]{1,20}?) → )?([^:\n]{1,20}?):\s+([\w.-]+\/[\w.-]+)#(\d+)\s+(\S+)\s+(\S.*)$/;
const rcItemHtml = m => `<div class="rc-row rc-it"><span class="rc-w"><span class="tag">${esc(m[2])}</span> <b>#${esc(m[4])} ${inline(m[6])}</b> <span class="rc-d">${esc([m[3], m[5], m[1] ? TX("home.result.changed_from", { from: m[1] }) : ""].filter(Boolean).join(" · "))}</span></span></div>`;
function rcRowsNode(text) {
  const lines = String(text ?? "").split("\n").map(l => l.trim()).filter(Boolean), out = [];
  const items = lines.some(l => RC_ITEM.test(l.replace(/^[-*\u2022]\s+/, "")));
  let n = 0;
  for (const l of lines) {
    const m = /^[-*\u2022]\s+(.*)$/.exec(l), k = m && RC_KEY.exec(m[1]), it = items && m && RC_ITEM.exec(m[1]);
    if (items && m && !k) { out.push(it ? rcItemHtml(it) : `<div class="rc-row"><span class="rc-w${/^(?:외 \d+건|\+\d+ more)$/.test(m[1]) ? " rc-d" : ""}">${inline(m[1])}</span></div>`); n++; continue; }
    if (!m) {   // a short line without punctuation is a small heading over the rows below it (오늘 일정 / 메일 / 감시)
      if (l.length > 16 || /[.!?,]/.test(l)) return null;
      out.push(`<div class="rc-sh">${esc(l)}</div>`);
      continue;
    }
    if (!k) return null;
    const chg = NW_CHANGE.exec(k[2]);
    out.push(chg ? rcRowHtml(k[1], chg[1].trim(), `<span class="rc-d nw-chg"><s>${esc(chg[2])}</s> → <em>${esc(chg[3])}</em></span>`) : rcRowHtml(k[1], k[2]));
    n++;
  }
  return n >= (items ? 1 : 2) ? el("div", { class: "rc-rows", safeHtml: out.join("") }) : null;
}
// opts: src (sender or source), at (ISO), title (else the first line of text), text (summary; may carry the original), raw (else taken
// from text), tag (a node), actions (buttons), rawNode (raw -> node: draws the original itself, as a mail does), rawOpen (the original starts open).
// null when there is nothing to show.
function resultCard(opts) {
  const sp = rcSplit(opts.text), raw = opts.raw !== undefined ? String(opts.raw).trim() : sp.raw;
  let title = opts.title !== undefined ? rcPlain(opts.title) : "", body = choiceFree(stripMarkers(sp.text, true));
  if (opts.title === undefined && body) {
    const [first, ...rest] = body.split("\n"), t = rcPlain(first);
    if (t && t.length <= 120 && !rcLabel(first)) { title = t; body = rest.join("\n").trim(); }
  }
  if (!title && !body && !raw && !opts.rawNode) return null;
  const when = rcWhen(opts.at);
  const kids = [el("div", { class: "rc-hd" }, opts.src ? el("span", { class: "rc-src", text: opts.src }) : null, opts.tag || null, when ? el("span", { class: "rc-time", text: when }) : null)];
  if (title) kids.push(el("div", { class: "rc-title", text: title }));
  for (const s of rcSections(body)) {
    // [file] lines become file chips (as in a chat bubble and on Discord), and a path in the text opens like one
    const fl = fileLines(s.body), rows = rcRowsNode(fl.text), [md, ...rest] = !rows && fl.text.trim() ? answerParts(fl, { lead: false }) : [null, ...ansFiles(fl.files), typeof spaceCardsNode === "function" ? spaceCardsNode(fl.spaces) : null];
    kids.push(el("div", { class: "rc-sec" }, s.h ? el("div", { class: "rc-sh", text: s.h }) : null, rows || md, md ? pathFiles(md) : null, rest));
  }
  if (raw || opts.rawNode) kids.push(rcRawFold(raw, opts));
  if (opts.actions && opts.actions.length) kids.push(el("div", { class: "btns cc-act" }, ...opts.actions));
  return el("div", { class: "bm alert rc" }, ...kids);
}

// A morning briefing (a run of "- 10:00 title" lines with counts and a mail line) is drawn as the time rows plus chips; the words are the
// bot's own and stay as written. Any other text returns null: its time lists are drawn by the markdown renderer (timeRowsHtml).
const HCB_ROW = /^\s*[-*\u2022]\s+\d{1,2}:\d{2}\s+\S/;
const HCB_ITEM = /^\s*(?:[-*\u2022]|\d+[.)])\s/;
const HCB_MAIL = /메일\s*\d+통/;
const HCB_COUNT = /\d+\s*(?:개|통|건|명)/;
const HCB_BRIEF = /아침\s*브리핑/;
const HCB_SCHED = /^\s*(?:#{1,6}\s*)?(?:\*\*)?오늘\s*일정(?:\s*[:·(]?\s*\d+\s*[개건]\)?|\s*없음)?(?:\*\*)?\s*$/;
const HCB_SKIP = /^\s*(?:#{1,6}\s|(?:근거:|출처:|Evidence:|Source:|-#\s))/i;
const hcbHead = s => String(s).trim().replace(/^#{1,6}\s*/, "").replace(/^\*\*|\*\*$/g, "").trim();
const hcbInlineHtml = s => inline(s).split(/(<a\b[^>]*>[\s\S]*?<\/a>|<code\b[^>]*>[\s\S]*?<\/code>|<[^>]+>|&#\d+;|&[a-z]+;)/gi).map((p, i) => i % 2 ? p : p.replace(/(\d+)/g, '<span class="hcb-n">$1</span>')).join("");
function hcBriefParse(text) {
  const lines = String(text ?? "").replace(/\r/g, "").split("\n");
  if (!HCB_BRIEF.test(text) && !HCB_MAIL.test(text)) return null;
  let a = -1, b = -1, s1 = -1, sched = -1, mail = -1, brief = false, fence = 0;
  for (let i = 0; i < lines.length; i++) {
    if (fence) {
      const c = RC_FENCE_CLOSE.exec(lines[i]);
      if (c && c[1].length >= fence) fence = 0;
      continue;
    }
    const o = RC_FENCE_OPEN.exec(lines[i]);
    if (o) { fence = o[1].length; continue; }
    if (!brief && HCB_BRIEF.test(lines[i])) brief = true;
    if (sched < 0 && HCB_SCHED.test(lines[i])) sched = i;
    if (mail < 0 && !HCB_ITEM.test(lines[i]) && !HCB_SKIP.test(lines[i]) && HCB_MAIL.test(lines[i])) mail = i;
    if (a < 0 && HCB_ROW.test(lines[i])) {
      let j = i;
      while (j + 1 < lines.length && HCB_ROW.test(lines[j + 1])) j++;
      const solo = !HCB_ITEM.test(lines[i - 1] ?? "") && !HCB_ITEM.test(lines[j + 1] ?? "");
      if (j > i && solo) { a = i; b = j; }
      else if (j === i && solo && s1 < 0) s1 = i;
      i = j;
    }
  }
  if (!brief && mail < 0) return null;
  if (a >= 0) {
    let h = a - 1;
    while (h >= 0 && !lines[h].trim()) h--;
    const head = h >= 0 && lines[h].trim().length <= 24 && !/[.!?요]$/.test(lines[h].trim()) ? hcbHead(lines[h]) : "";
    const pre = lines.slice(0, head ? h : a).join("\n").trim();
    return { pre, head, morning: brief, rows: lines.slice(a, b + 1).map(l => ({ text: l.replace(/^\s*[-*\u2022]\s+/, "").trim() })), post: lines.slice(b + 1) };
  }
  if (!brief || (mail < 0 && sched < 0)) return null;
  if (sched >= 0) {
    let r = sched + 1;
    while (r < lines.length && !lines[r].trim()) r++;
    const hasOne = r < lines.length && HCB_ROW.test(lines[r]) && !HCB_ITEM.test(lines[r + 1] ?? "");
    return {
      pre: lines.slice(0, sched).join("\n").trim(),
      head: hcbHead(lines[sched]),
      morning: brief,
      rows: hasOne ? [{ text: lines[r].replace(/^\s*[-*\u2022]\s+/, "").trim() }] : [],
      post: lines.slice(hasOne ? r + 1 : sched + 1),
    };
  }
  if (s1 >= 0 && (mail < 0 || s1 < mail)) {
    let h = s1 - 1;
    while (h >= 0 && !lines[h].trim()) h--;
    const head = h >= 0 && lines[h].trim().length <= 24 && !/[.!?요]$/.test(lines[h].trim()) ? hcbHead(lines[h]) : "";
    return {
      pre: lines.slice(0, head ? h : s1).join("\n").trim(),
      head,
      morning: brief,
      rows: [{ text: lines[s1].replace(/^\s*[-*\u2022]\s+/, "").trim() }],
      post: lines.slice(s1 + 1),
    };
  }
  return { pre: lines.slice(0, mail).join("\n").trim(), head: "", morning: brief, rows: [], post: lines.slice(mail) };
}
function hcBriefNode(text) {
  const p = hcBriefParse(text);
  if (!p) return null;
  const kids = [];
  if (p.pre) kids.push(answerNode(p.pre));
  const tag = p.morning ? el("span", { class: "tag pri", text: TX("home.result.morning") }) : null;
  const card = el("div", { class: "hcb-card", ...(p.rows.length ? { safeHtml: timeRowsHtml(p.rows) } : {}) });
  if (tag || p.head) card.prepend(el("div", { class: "hcb-hd" }, tag, p.head ? el("span", { class: "hcb-h", safeHtml: hcbInlineHtml(p.head) }) : null));
  kids.push(card);
  let plain = [], fence = 0;
  const flush = () => { const s = plain.join("\n").trim(); plain = []; if (s) kids.push(answerNode(s)); };
  for (const l of p.post) {
    if (fence) {
      const c = RC_FENCE_CLOSE.exec(l);
      if (c && c[1].length >= fence) fence = 0;
      plain.push(l);
      continue;
    }
    const o = RC_FENCE_OPEN.exec(l);
    if (o) { fence = o[1].length; plain.push(l); continue; }
    if (!l.trim()) { plain.push(l); continue; }
    if (!HCB_ITEM.test(l) && !HCB_SKIP.test(l) && HCB_MAIL.test(l)) { flush(); kids.push(el("div", { class: "hcb-chip" }, icon("mail"), el("span", { safeHtml: hcbInlineHtml(l.trim()) }))); }
    else if (!HCB_ITEM.test(l) && !HCB_SKIP.test(l) && HCB_COUNT.test(l) && l.trim().length <= 40) { flush(); kids.push(el("div", { class: "hcb-ln", safeHtml: hcbInlineHtml(l.trim()) })); }
    else plain.push(l);
  }
  flush();
  return el("div", { class: "hcb" }, ...kids);
}
