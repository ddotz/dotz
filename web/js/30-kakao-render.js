const kkBig = s => { try { return BigInt(s); } catch { return 0n; } };
const kkGt = (a, b) => kkBig(a) > kkBig(b);
const KK_TYPE = { 2: TX("apps.kk.type.photo"), 27: TX("apps.kk.type.photo"), 3: TX("apps.kk.type.video"), 4: TX("apps.kk.type.voice"), 5: TX("apps.kk.type.voice"), 12: TX("apps.kk.type.sticker"), 20: TX("apps.kk.type.sticker"), 25: TX("apps.kk.type.sticker"), 18: TX("apps.kk.type.file"), 16: TX("apps.kk.type.location") };
const KK_OTHER = TX("apps.kk.type.other");
const KK_DEL_FLAG = 16384;
const kkDeleted = m => Boolean(m && (m.deleted || ((Number(m.type) & KK_DEL_FLAG) !== 0 && Number(m.type) < 32768)));
const kkBaseType = t => { const n = Number(t); return (n & KK_DEL_FLAG) !== 0 && n < 32768 ? n & ~KK_DEL_FLAG : n; };
const kkHiddenSys = m => kkSys(m) && !kkSysText(m.text);
const kkParseRec = s => {
  if (!/^\s*[\[{]/.test(String(s))) return null;
  try { const v = JSON.parse(String(s).replace(/("logId"\s*:\s*)(-?\d+)/, '$1"$2"')); return v && typeof v === "object" ? v : null; } catch { return null; }
};
const kkRecord = s => !!kkParseRec(s);
function kkBody(m) {
  const type = kkBaseType(m.type), text = String(m.text ?? ""), del = kkDeleted(m);
  const words = type === 0 ? kkSysText(text) : type === 1 || type === 26 || !kkRecord(text) ? text : "";
  if (words) return { text: words, ph: false };
  if (KK_TYPE[type]) return { text: KK_TYPE[type], ph: true };
  return { text: del ? TX("apps.kk.deleted_msg") : KK_OTHER, ph: true };
}
const kkHint = m => { const chars = [...kkBody(m).text.replace(/\s+/g, " ").trim()]; return chars.length > 32 ? `${chars.slice(0, 31).join("").trimEnd()}…` : chars.join(""); };
function kkSysText(text) {
  const s = String(text ?? "").trim(), v = kkParseRec(s);
  if (!v) return s;
  if (v.feedType === undefined || v.hidden) return "";
  const names = (Array.isArray(v.members) ? v.members : []).map(x => x && (x.nickName || x.nickname)).filter(Boolean).join(", ");
  if (!names) return "";
  const ft = Number(v.feedType);
  return ft === 1 || ft === 4 ? TX("apps.kk.sys.joined", { names }) : ft === 2 ? TX("apps.kk.sys.left", { names }) : ft === 6 ? TX("apps.kk.sys.removed", { names }) : "";
}

const KK_URL = /\bhttps?:\/\/[^\s<>"'`]+/gu;
const kkTrimUrl = u => u.replace(/[.,!?;:)\]]+$/u, "");
const kkUrls = text => [...new Set((String(text).match(KK_URL) || []).map(kkTrimUrl).filter(Boolean))].slice(0, 3);
function kkLinkText(text) {
  const out = document.createDocumentFragment();
  let at = 0;
  for (const m of String(text).matchAll(KK_URL)) {
    const raw = m[0], url = kkTrimUrl(raw);
    if (m.index > at) out.append(document.createTextNode(text.slice(at, m.index)));
    out.append(el("a", { class: "kk-link", href: url, target: "_blank", rel: "noopener noreferrer", text: url }));
    if (raw.length > url.length) out.append(document.createTextNode(raw.slice(url.length)));
    at = m.index + raw.length;
  }
  if (at < String(text).length) out.append(document.createTextNode(String(text).slice(at)));
  return out;
}
const kkLpCard = url => el("a", { class: "kk-lp", href: url, target: "_blank", rel: "noopener noreferrer", "data-url": url }, el("span", { class: "kk-lp-ph", text: TX("apps.kk.link_preview") }));

const KK_GONE = TX("apps.kk.gone");
const kkMediaUrl = (m, i, v) => pqLink(`/api/kakao/media/${enc(KK.open)}/${enc(m.logId)}?i=${i | 0}&v=${v}`);
const kkFileUrl = m => pqLink(`/api/kakao/media/${enc(KK.open)}/${enc(m.logId)}/file`);
const kkNum = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
function kkSize(n) {
  n = kkNum(n);
  if (!n) return "";
  return n < 1024 ? `${n}B` : n < 1048576 ? `${Math.round(n / 1024)}KB` : `${(n / 1048576).toFixed(1)}MB`;
}
function kkDur(sec) {
  sec = Math.round(kkNum(sec) / (kkNum(sec) > 3600 * 10 ? 1000 : 1));
  return sec ? `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}` : "";
}
const kkGoneCard = () => el("div", { class: "kk-bub card gone", role: "status", text: KK_GONE });
function kkImg(m, i, v, alt, box) {
  return el("img", { src: kkMediaUrl(m, i, v), alt, loading: "lazy", decoding: "async", draggable: "false", onerror: ev => {
    ev.currentTarget.remove();
    box.classList.add("gone");
    if (v === "thumb" && box.dataset.k === "video") return;
    box.append(el("span", { class: "kk-gonet", text: KK_GONE }));
  } });
}
function kkRatio(box, w, h, max) {
  w = kkNum(w) || 4; h = kkNum(h) || 3;
  box.style.setProperty("--ar", `${w} / ${h}`);
  box.style.setProperty("--pw", `${Math.min(kkNum(w) > 20 ? w : max, max)}px`);
}
function kkPhotoBtn(m, md, i, alt) {
  const b = el("button", { class: "kk-photo", type: "button", "data-k": "photo", "aria-label": TX("apps.kk.enlarge", { alt }), onclick: () => kkViewer(m, md, i) });
  b.append(kkImg(m, i, "thumb", alt, b));
  return b;
}
function kkPhotoNode(m, md) {
  if (md.expired) return kkGoneCard();
  const count = Math.max(1, md.count | 0);
  if (count === 1) {
    const b = kkPhotoBtn(m, md, 0, TX("apps.kk.photo"));
    kkRatio(b, md.w, md.h, 240);
    return el("div", { class: "kk-media" }, b);
  }
  const cols = count >= 5 ? 3 : 2, shown = Math.min(count, 6), grid = el("div", { class: `kk-media kk-album c${cols}`, "data-count": String(count) });
  for (let i = 0; i < shown; i++) {
    const b = kkPhotoBtn(m, md, i, TX("apps.kk.photo_n", { n: i + 1 }));
    if (i === shown - 1 && count > shown) b.append(el("span", { class: "kk-more-n", text: `+${count - shown + 1}` }));
    grid.append(b);
  }
  return grid;
}
function kkVideoNode(m, md) {
  if (md.expired) return kkGoneCard();
  const b = el("button", { class: "kk-photo kk-video", type: "button", "data-k": "video", "aria-label": TX("apps.kk.play"), onclick: () => kkViewer(m, md, 0) });
  kkRatio(b, md.w, md.h, 240);
  b.append(kkImg(m, 0, "thumb", TX("apps.kk.video"), b), el("span", { class: "kk-play", "aria-hidden": "true" }));
  if (kkDur(md.d)) b.append(el("span", { class: "kk-dur", text: kkDur(md.d) }));
  return el("div", { class: "kk-media" }, b);
}
function kkVoiceNode(m, md) {
  if (md.expired) return kkGoneCard();
  return el("div", { class: "kk-bub card voice" },
    el("audio", { controls: true, preload: "none", src: kkMediaUrl(m, 0, "full") }),
    kkDur(md.d) ? el("span", { class: "kk-sub", text: kkDur(md.d) }) : null);
}
function kkFileNode(m, md) {
  const sub = [kkSize(md.size), md.local ? "" : md.expired ? KK_GONE : ""].filter(Boolean).join(" · ");
  return el("div", { class: `kk-bub card file${md.local ? "" : " off"}` },
    icon("file", "kk-fi"),
    el("span", { class: "kk-fb" }, el("span", { class: "kk-fn", title: md.name, text: md.name }), sub ? el("span", { class: "kk-sub", text: sub }) : null),
    md.local ? el("a", { class: "btn tonal inrow kk-open", href: kkFileUrl(m), target: "_blank", rel: "noopener", download: md.name, text: TX("apps.kk.open") }) : el("span", { class: "kk-sub kk-nopc", text: TX("apps.kk.not_on_pc") }));
}
function kkReplyNode(m, md) {
  const { text } = kkBody(m);
  return el("div", { class: "kk-bub reply" },
    el("button", { class: `kk-quote${md.srcLogId ? " kk-qjump" : ""}`, type: "button", disabled: !md.srcLogId, "data-src": md.srcLogId || null, "aria-label": md.srcLogId ? TX("apps.kk.go_original") : null, onclick: ev => { ev.stopPropagation(); kkJump(md.srcLogId, ev.currentTarget); } },
      el("span", { class: "kk-qn" }, el("span", { text: md.quoteSender ? TX("apps.kk.reply_to", { name: md.quoteSender }) : TX("apps.kk.reply") }), md.srcLogId ? el("span", { class: "kk-qgo", text: TX("apps.kk.see_original") }) : null), el("span", { class: "kk-qt", text: md.quote })),
    el("div", { class: "kk-rt", text }));
}
const kkGapNode = after => el("div", { class: "kk-gap", role: "separator", "aria-label": TX("apps.kk.gap_aria") },
  el("button", { class: "btn text", type: "button", "data-k": "gap", text: TX("apps.kk.gap"), onclick: () => kkFillGap(after) }));
const kkEmoChip = md => el("div", { class: "kk-bub ph kk-emo-chip", text: md.alt || TX("apps.kk.sticker") });
function kkEmoticonNode(m, md) {
  const sticker = md.image
    ? el("div", { class: "kk-sticker" }, el("img", { src: kkMediaUrl(m, 0, "full"), alt: md.alt || TX("apps.kk.sticker"), loading: "lazy", decoding: "async", draggable: "false", onerror: ev => ev.currentTarget.parentNode.replaceWith(kkEmoChip(md)) }))
    : kkEmoChip(md);
  const words = String(md.text ?? "").trim();
  return words ? el("div", { class: "kk-emo" }, sticker, el("div", { class: "kk-bub kk-emo-t", text: words })) : sticker;
}
function kkLocationNode(md) {
  const href = `https://map.kakao.com/link/map/${enc(md.label)},${Number(md.lat)},${Number(md.lng)}`;
  return el("a", { class: "kk-bub card loc", href, target: "_blank", rel: "noopener" }, el("span", { class: "kk-fn", text: TX("apps.kk.loc", { label: md.label }) }), el("span", { class: "kk-sub", text: TX("apps.kk.map") }));
}
function kkMediaNode(m, md) {
  switch (md.kind) {
    case "photo": return kkPhotoNode(m, md);
    case "video": return kkVideoNode(m, md);
    case "voice": return kkVoiceNode(m, md);
    case "file": return kkFileNode(m, md);
    case "emoticon": return kkEmoticonNode(m, md);
    case "reply": return kkReplyNode(m, md);
    case "location": return kkLocationNode(md);
    default: return null;
  }
}
function kkViewer(m, md, start) {
  const count = md.kind === "photo" ? Math.max(1, md.count | 0) : 1;
  let i = Math.min(Math.max(start | 0, 0), count - 1);
  const title = el("span", { class: "lb-n" }), body = el("div", { class: "lb-img kk-vw", tabindex: "-1", autofocus: true, onclick: ev => { if (ev.target === ev.currentTarget) d.close(); } });
  const prev = el("button", { class: "x", type: "button", "data-k": "prev", "aria-label": TX("apps.kk.prev"), onclick: () => go(i - 1) }, icon("back"));
  const next = el("button", { class: "x", type: "button", "data-k": "next", "aria-label": TX("apps.kk.next"), onclick: () => go(i + 1) }, icon("chev"));
  const d = el("dialog", { class: "lbox kk-vwd", "aria-label": md.kind === "video" ? TX("apps.kk.view_video") : TX("apps.kk.view_photo") },
    el("div", { class: "lb-in" }, el("div", { class: "lb-bar" }, title, prev, next, el("button", { class: "x", type: "button", "data-k": "close", "aria-label": TX("common.close"), onclick: () => d.close() }, icon("close"))), body));
  const gone = ev => ev.currentTarget.replaceWith(el("p", { class: "tv-st", role: "status", text: KK_GONE }));
  const paint = () => {
    title.textContent = md.kind === "video" ? TX("apps.kk.video") : count > 1 ? TX("apps.kk.photo_of", { i: i + 1, count }) : TX("apps.kk.photo");
    prev.hidden = i <= 0; next.hidden = i >= count - 1;
    const src = kkMediaUrl(m, i, "full");
    clear(body).append(md.kind === "video" ? el("video", { src, controls: true, autoplay: true, playsinline: true, onerror: gone }) : el("img", { src, alt: title.textContent, onerror: gone }));
  };
  const go = n => { if (n >= 0 && n < count) { i = n; paint(); } };
  d.addEventListener("keydown", ev => { if (ev.key === "ArrowLeft") go(i - 1); else if (ev.key === "ArrowRight") go(i + 1); });
  d.addEventListener("close", () => d.remove());
  paint();
  document.body.append(d); d.showModal(); dialogHist(d);
  return d;
}

const kkMin = ms => (ms === undefined || ms === null ? "" : ms < 60000 ? TX("apps.kk.sec", { n: Math.max(1, Math.round(ms / 1000)) }) : ms < 3600000 ? TX("apps.kk.min", { n: Math.round(ms / 60000) }) : TX("apps.kk.hour", { n: (ms / 3600000).toFixed(1) }));
function kkBars(values, labels, title) {
  const max = Math.max(1, ...values);
  return el("div", { class: "kk-hist" }, ...values.map((v, i) => el("span", { class: "kk-hb", title: title(labels ? labels[i] : i, v), style: `height:${Math.max(2, Math.round((v / max) * 100))}%` })));
}
function kkPerson(uid) {
  uid = String(uid || "");
  const id = KK.open;
  if (!uid || !id || document.querySelector("dialog.kk-pd[data-uid]:not([data-leaving])")) return;
  const who = KK.msgs.find(m => !m.fromMe && String(m.authorId) === uid);
  const name = who ? who.sender || TX("apps.kk.other") : TX("apps.kk.other");
  const body = el("div", null, el("div", { class: "kk-note", role: "status", text: TX("common.loading") }));
  const d = dialog({ title: TX("apps.kk.person"), body: [el("div", { class: "kk-pwho" }, kkAvatar(name), el("span", { class: "cv-n", text: name })), body] }).node;
  d.classList.add("kk-pd"); d.dataset.uid = uid; d.setAttribute("aria-label", TX("apps.kk.person_aria", { name }));
  d.querySelector(".fs-x").dataset.k = "close";
  api(`/api/kakao/person/${enc(uid)}?room=${enc(id)}`).then(r => { if (d.isConnected) kkPersonPaint(d, body, r); }, e => { if (d.isConnected) clear(body).append(el("div", { class: "kk-note", role: "status", text: e.message })); });
}
function kkPersonPaint(d, body, r) {
  const s = (r && r.stats) || {}, row = (k, v) => el("div", { class: "kk-prow" }, el("span", { class: "kk-pk", text: k }), el("span", { class: "kk-pv", text: v }));
  const span = [s.firstAt ? kstStamp(s.firstAt) : "", s.lastAt ? kstStamp(s.lastAt) : ""].filter(Boolean).join(" ~ ");
  const reply = [s.replyToOwnerMs !== undefined ? TX("apps.kk.reply_to_me", { t: kkMin(s.replyToOwnerMs) }) : "", s.ownerReplyMs !== undefined ? TX("apps.kk.me_to_other", { t: kkMin(s.ownerReplyMs) }) : ""].filter(Boolean).join(" · ") || TX("apps.kk.not_yet");
  const unanswered = Array.isArray(s.recentUnanswered) ? s.recentUnanswered : [];
  const sum = el("div", { class: "kk-sum" });
  const paintSum = a => clear(sum).append(...[
    a && a.text ? el("div", { class: "kk-dh", text: TX("apps.kk.summary") }) : null,
    a && a.text ? el("div", { class: "kk-dt", text: a.text }) : null,
    a && a.at ? el("div", { class: "kk-sub", text: TX("apps.kk.summary_at", { at: kstStamp(a.at) }) }) : null,
    el("button", { class: "btn tonal", type: "button", "data-k": "analyze", text: a ? TX("apps.kk.reanalyze") : TX("apps.kk.analyze"), onclick: ev => kkAnalyze(d, ev.currentTarget, paintSum) }),
  ].filter(Boolean));
  paintSum(r && r.analysis);
  const some = a => Array.isArray(a) && a.some(v => v > 0), wd = [TX("apps.kk.wd.sun"), TX("apps.kk.wd.mon"), TX("apps.kk.wd.tue"), TX("apps.kk.wd.wed"), TX("apps.kk.wd.thu"), TX("apps.kk.wd.fri"), TX("apps.kk.wd.sat")];
  const rows = [
    (s.roomMessages | 0) || (s.watchedMessages | 0) ? row(TX("apps.kk.stat.messages"), TX("apps.kk.stat.messages_v", { room: s.roomMessages | 0, watched: s.watchedMessages | 0, n: s.watchedRooms | 0 })) : null,
    span ? row(TX("apps.kk.stat.span"), span) : null,
    s.replyToOwnerMs !== undefined || s.ownerReplyMs !== undefined ? row(TX("apps.kk.stat.reply", { n: s.windowDays || 30 }), reply) : null,
    s.mentions | 0 ? row(TX("apps.kk.stat.mentions"), TX("apps.kk.stat.mentions_v", { pct: Math.round((s.mentionShare || 0) * 100), n: s.mentions | 0 })) : null,
  ].filter(Boolean);
  clear(body).append(...[
    rows.length ? el("div", { class: "kk-psec" }, ...rows) : null,
    some(s.hours) ? el("div", { class: "kk-psec" }, el("div", { class: "kk-dh", text: TX("apps.kk.active_hours") }), kkBars(s.hours, Array.from({ length: 24 }, (_, i) => String(i)), (h, v) => TX("apps.kk.hist_hour", { h, v })),
      el("div", { class: "kk-hax" }, ...[0, 6, 12, 18, 24].map(h => el("span", { text: TX("apps.kk.hour_mark", { h }) })))) : null,
    some(s.weekdays) ? el("div", { class: "kk-psec" }, el("div", { class: "kk-dh", text: TX("apps.kk.weekday") }), kkBars(s.weekdays, wd, (d, v) => TX("apps.kk.hist_day", { d, v })),
      el("div", { class: "kk-hax kk-hax7" }, ...wd.map(t => el("span", { text: t })))) : null,
    el("div", { class: "kk-psec" }, el("div", { class: "kk-dh", text: TX("apps.kk.waiting") }),
      ...(unanswered.length ? unanswered.map(m => el("div", { class: "kk-pun" }, el("span", { class: "kk-sub", text: kstStamp(m.at) }), el("span", { class: "kk-put", text: m.text }))) : [el("div", { class: "kk-sub", text: TX("apps.kk.none") })])),
    sum].filter(Boolean));
}
async function kkAnalyze(d, btn, paint) {
  const id = KK.open, uid = d.getAttribute("data-uid");
  if (!id || !uid) return;
  btn.disabled = true; btn.textContent = TX("apps.kk.analyzing");
  try {
    const r = await api(`/api/kakao/person/${enc(uid)}/analyze`, "POST", { room: id });
    if (!d.isConnected) return;
    if (r && r.error) throw new Error(r.error);
    paint(r.analysis);
  } catch (e) {
    if (d.isConnected) { btn.disabled = false; btn.textContent = TX("apps.kk.analyze"); }
    toast(e.message, true);
  }
}

const kkKindLine = r => (r.kind === "group" || r.kind === "multi" ? TX("apps.kk.kind.group") : r.kind === "direct" || r.kind === "dm" ? TX("apps.kk.kind.direct") : r.kind === "open" ? TX("apps.kk.kind.open") : "");
const kkTag = r => (r.kind === "group" || r.kind === "multi" ? TX("apps.kk.tag.group") : r.kind === "open" ? TX("apps.kk.kind.open") : "");
const kkSubLine = r => r.hint || (kkTag(r) ? "" : kkKindLine(r));
const kkRoom = id => KK.rooms.find(r => r.chatId === id) || null;

function kkAccSig(it) {
  const hu = typeof hideUnreadOn === "function" && hideUnreadOn();
  const isSel = current === "monitoring" && !MON.list && MON.sel === it.key;
  const isCur = KK.vis && kkCacheKey(KK.pc) === kkCacheKey(it.pc) && isSel;
  const entry = isCur ? KK : (KK.cache.get(kkCacheKey(it.pc)) || { rooms: [], loaded: false, failed: false, on: true, error: "" });
  return [hu, isSel, isCur, entry.loaded, entry.failed, entry.on, entry.error, KK.view, isCur ? KK.open : "", entry.rooms.map(r => [r.chatId, r.name, r.watched, r.unread, r.unreplied, r.hint, r.lastAt])];
}
function kkAccNodes(it) {
  const hu = typeof hideUnreadOn === "function" && hideUnreadOn();
  const isSel = current === "monitoring" && !MON.list && MON.sel === it.key;
  const isCur = KK.vis && kkCacheKey(KK.pc) === kkCacheKey(it.pc) && isSel;
  const entry = isCur ? KK : (KK.cache.get(kkCacheKey(it.pc)) || { rooms: [], loaded: false, failed: false, on: true, error: "", loading: false });
  if (!isCur && !entry.loaded && !entry.loading) kkEnsureLoaded(it.pc);
  const watched = entry.rooms.filter(r => r.watched).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  const note = !entry.loaded ? TX("common.loading") : !entry.on ? TX("apps.kk.off") : entry.error, ready = entry.loaded && !note;
  const accViews = [["all", TX("apps.kk.view.all"), () => true], ["unreplied", TX("apps.unreplied"), r => r.unreplied]];
  const curV = KK.view === "unreplied" ? "unreplied" : "all";
  const pred = curV === "unreplied" ? (r => r.unreplied) : () => true;
  const shown = watched.filter(pred);
  const bar = el("div", { class: "mon-acc-bar" },
    ready && watched.length ? el("div", { class: "mon-acc-pills", role: "tablist", "aria-label": TX("apps.kk.view_aria") }, ...accViews.map(([k, label, ok]) => {
      const n = k === "all" ? watched.length : watched.filter(ok).length;
      return el("button", { class: `cchip mr-f${k === curV ? " on" : ""}`, type: "button", role: "tab", "aria-selected": String(k === curV), "data-view": k, onclick: () => kkViewSet(k) }, label, n ? el("span", { class: "mr-fn", text: String(n) }) : null);
    })) : null,
    isCur && ready && entry.rooms.length ? el("button", { class: "btn tonal sm mon-acc-add-btn", type: "button", "data-k": "kk-add", onclick: () => kkAddOpen() }, icon("add"), el("span", { text: TX("apps.kk.add") })) : null);
  const out = [];
  if (bar.childNodes.length) out.push(bar);
  if (note) {
    out.push(el("div", { class: "mon-acc-note", role: "status", text: note }));
    if (entry.failed) out.push(appRetry(() => (isCur ? kkLoadRooms() : (kkCacheDel(it.pc), kkEnsureLoaded(it.pc)))));
    return out;
  }
  if (!shown.length) {
    out.push(el("div", { class: "mon-acc-note", role: "status", text: watched.length ? TX("apps.kk.view.no_unreplied") : entry.rooms.length ? TX("apps.kk.add_prompt") : TX("apps.kk.no_rooms") }));
    return out;
  }
  const lim = typeof MON_ACC_LIMIT === "number" ? MON_ACC_LIMIT : 8;
  const all = typeof monAccShownAll === "function" && monAccShownAll(it.key);
  const vis = all ? shown : shown.slice(0, lim);
  const list = el("div", { class: "mon-acc-list" }, ...vis.map(r => {
    const on = isSel && KK.open === r.chatId, sub = kkSubLine(r);
    const unread = hu ? 0 : (r.unread | 0);
    const owed = r.unreplied && curV !== "unreplied";
    return el("button", { class: `mon-acc-item${unread ? " unread" : ""}${on ? " on" : ""}`, type: "button", "data-chat": r.chatId, "aria-current": on ? "true" : null, onclick: () => kkAccOpen(it, r.chatId) },
      kkAvatar(r.name),
      el("span", { class: "mon-acc-b" },
        el("span", { class: "mon-acc-t", title: r.name, text: r.name }),
        sub ? el("span", { class: "mon-acc-sub", text: sub }) : null),
      owed || unread ? el("span", { class: "mon-acc-end" },
        owed ? unrepPill() : null,
        unread ? el("span", { class: "nb", "aria-label": TX("apps.kk.unread_aria", { n: unread }), text: unread > 99 ? "99+" : String(unread) }) : null) : null);
  }));
  out.push(list);
  if (!all && shown.length > lim) {
    out.push(el("button", { class: "btn text sm mon-acc-more", type: "button", "data-acc-more": it.key, text: TX("mon.acc.more", { n: shown.length - lim }), onclick: () => { if (typeof monAccShowAll === "function") monAccShowAll(it.key); } }));
  }
  return out;
}

const kkLine1 = (r, name) => el("span", { class: "kk-l1" }, name, kkTag(r) ? el("span", { class: "kk-grp", text: kkTag(r) }) : null);
const kkPickRow = r => el("button", { class: `pl-row kk-pr${r.watched ? " on" : ""}`, type: "button", role: "checkbox", "aria-checked": r.watched ? "true" : "false", "data-chat": r.chatId, onclick: () => kkSetRoom(r, { watched: !r.watched }) },
  kkAvatar(r.name),
  el("span", { class: "cv-b" }, kkLine1(r, el("span", { class: "cv-n", title: r.name, text: r.name })), kkSubLine(r) ? el("span", { class: "cv-p", text: kkSubLine(r) }) : null),
  r.watched ? icon("check", "kk-ck") : null);
function kkPickRows() {
  const list = KK.rooms.filter(r => kkMatch(r.name, KK.q));
  return list.length ? list.map(kkPickRow) : [emptyNode(TX("apps.kk.no_match"), null, { id: "kk-nomatch", role: "status" })];
}
function kkRow(r) {
  const on = KK.open === r.chatId, sub = kkSubLine(r), time = r.lastAt ? el("span", { class: "kk-t", text: kkListTime(r.lastAt) }) : null;
  const owed = r.unreplied && kkViewOf()[0] !== "unreplied";
  return el("button", { class: `cv-row pv kk-row${r.unread ? " unread" : ""}${on ? " on" : ""}`, type: "button", "data-chat": r.chatId, "aria-current": on ? "true" : null, onclick: () => kkOpen(r.chatId) },
      kkAvatar(r.name),
      el("span", { class: "cv-b" }, kkLine1(r, el("span", { class: "cv-n", title: r.name, text: r.name })), sub ? el("span", { class: "cv-p", text: sub }) : null),
      time || r.unread || owed ? el("span", { class: "cv-m" }, time, r.unread || owed ? el("span", { class: "kk-rmeta" },
        owed ? unrepPill() : null,
        r.unread ? el("span", { class: "nb", "aria-label": TX("apps.kk.unread_aria", { n: r.unread }), text: r.unread > 99 ? "99+" : String(r.unread) }) : null) : null) : null);
}

const kkMarkNode = () => el("div", { class: "kk-new", role: "separator", "aria-label": TX("apps.kk.unread_from") }, el("span", { text: TX("apps.kk.read_upto") }));
function kkMsgNode(m, first, last) {
  if (kkSys(m)) { const line = kkSysText(m.text); return line ? el("div", { class: "kk-sys", role: "note", "data-log": m.logId, text: line }) : null; }
  const group = m.group ?? !!(KK.room && KK.room.group), { text, ph } = kkBody(m), del = kkDeleted(m);
  const urls = !m.media && !ph ? kkUrls(text) : [];
  const bub = (m.media && kkMediaNode(m, m.media)) || el("div", { class: `kk-bub${ph ? " ph" : ""}${urls.length ? " kk-lb" : ""}` }, urls.length ? kkLinkText(text) : text);
  const previews = urls.length ? el("div", { class: "kk-lps" }, ...urls.map(kkLpCard)) : null;
  const n = m.unread | 0, meta = del || n > 0 || last ? el("span", { class: "kk-meta" }, del ? el("span", { class: "kk-del", text: TX("apps.kk.deleted") }) : null, n > 0 ? el("span", { class: "kk-rd", "aria-label": TX("apps.kk.unread_people", { n }), text: String(n) }) : null, last ? el("span", { class: "kk-time", text: kkTime(m.sentAt) }) : null) : null;
  if (m.fromMe) return el("div", { class: `kk-m me${first ? " first" : ""}${del ? " del" : ""}`, "data-log": m.logId }, el("div", { class: "kk-line" }, meta, bub), previews);
  return el("div", { class: `kk-m in${first ? " first" : ""}${del ? " del" : ""}`, "data-log": m.logId, "data-author": m.authorId || null },
    group ? (first ? kkAvatar(m.sender) : el("span", { class: "kk-av sp", "aria-hidden": "true" })) : null,
    el("div", { class: "kk-mb" }, first ? el("div", { class: "kk-name", text: m.sender || TX("apps.kk.unknown") }) : null, el("div", { class: "kk-line" }, bub, meta), previews));
}
function kkPending() {
  return KK.sends.filter(s => {
    if (KK.hidden.has(s.id)) return false;
    if (s.state === "failed") return true;
    const last = String(s.text).split(/\n[ \t]*\n/).map(p => p.trim()).filter(Boolean).pop();
    if (KK.msgs.some(m => m.fromMe && (m.text === s.text || m.text === last) && m.sentAt >= s.at - 60000)) return false;
    return s.state !== "sent" || Date.now() - s.at < 120000;
  });
}
function kkSendNode(s) {
  const failed = s.state === "failed", st = failed ? (s.reason ? TX("apps.kk.send.failed_why", { reason: s.reason }) : TX("apps.kk.send.failed")) : s.state === "sent" ? TX("apps.kk.send.sent") : TX("apps.kk.send.sending");
  const parts = String(s.text || "").split(/\n[ \t]*\n/).map(p => p.trim()).filter(Boolean);
  const bubs = (parts.length > 1 ? parts : [s.text]).map(p => el("div", { class: "kk-line" }, el("div", { class: "kk-bub", text: p })));
  return el("div", { class: `kk-m me pend ${s.state} first`, "data-send": s.id },
    ...bubs,
    el("div", { class: "kk-st", role: failed ? "alert" : "status" }, s.state === "sent" ? rqSentNode() : el("span", { class: "kk-state", text: st })));
}
function kkTimeline() {
  const out = [], msgs = KK.msgs;
  if (KK.more) out.push(el("div", { class: "kk-top", id: "kk-top" }, el("button", { class: "btn text kk-more", type: "button", text: TX("apps.kk.older"), onclick: () => kkOlder() })));
  let prev = null;
  msgs.forEach((m, i) => {
    const next = msgs[i + 1];
    if (kkHiddenSys(m)) {
      if (next && KK.gaps.has(m.logId)) out.push(kkGapNode(m.logId));
      return;
    }
    let nextVis = null;
    for (let j = i + 1; j < msgs.length; j++) if (!kkHiddenSys(msgs[j])) { nextVis = msgs[j]; break; }
    const newDay = !prev || kkDay(prev.sentAt) !== kkDay(m.sentAt), mark = !!KK.div && m.logId === KK.div, gapBefore = !!prev && KK.gaps.has(prev.logId);
    if (newDay) out.push(kkDateNode(m.sentAt));
    if (mark) out.push(kkMarkNode());
    const cont = !!prev && !newDay && !mark && !gapBefore && !kkSys(prev) && kkWho(prev) === kkWho(m);
    const nextCont = !!nextVis && !KK.gaps.has(m.logId) && kkDay(nextVis.sentAt) === kkDay(m.sentAt) && !(KK.div && nextVis.logId === KK.div) && kkSame(m, nextVis);
    const node = kkMsgNode(m, !cont, !nextCont);
    if (node && (node.textContent.trim() || node.querySelector("img, audio, video, button, a"))) out.push(node);
    if (next && KK.gaps.has(m.logId)) out.push(kkGapNode(m.logId));
    prev = m;
  });
  out.push(...kkPending().map(kkSendNode));
  if (!out.length) out.push(el("div", { class: "kk-note", text: TX("apps.kk.no_msgs") }));
  return out;
}
function kkMarker(msgs, read, unread) {
  if (read != null) { const m = msgs.find(x => !x.fromMe && kkGt(x.logId, read)); return m ? m.logId : ""; }
  if (unread > 0) { const tail = msgs.filter(x => !x.fromMe).slice(-unread); return tail.length ? tail[0].logId : ""; }
  return "";
}
