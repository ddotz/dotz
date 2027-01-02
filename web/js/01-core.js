"use strict";
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// A .btn whose click handler returns a promise (it sends a request) is disabled until the answer comes, so a second press sends nothing.
function holdWhileSending(btn, fn) {
  return ev => {
    const r = fn.call(btn, ev);
    if (r && typeof r.then === "function" && !btn.disabled) {
      btn.disabled = true;
      const free = () => { btn.disabled = false; };
      r.then(free, e => { free(); throw e; });
    }
    return r;
  };
}
// DOM builder: strings become text nodes; safeHtml is used only with already-escaped markup.
function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k === "safeHtml") n.innerHTML = v;
    else if (k === "onclick" && tag === "button" && /(^| )btn( |$)/.test(props.class || "")) n.addEventListener("click", holdWhileSending(n, v));
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : document.createTextNode(String(c)));
  return n;
}
const clear = n => { while (n.firstChild) n.removeChild(n.firstChild); return n; };
const KEPT_PREFIX = "dotz.kept.", KEPT_ALIVE = "dotz.alive.", KEPT_TTL_MS = 24 * 3600 * 1000, KEPT_DEAD_MS = 90 * 1000, KEPT_OPEN_MS = 45 * 1000, KEPT_HOLD = {}, KEPT_SEEN = {}, KEPT_AT = {}, KEPT_LOAD = {}, KEPT_TOUCHED = new Set();
const keptAliveAt = raw => parseInt(raw, 10) || 0;
const keptClosed = raw => typeof raw === "string" && raw.endsWith(":closed");
const keptHidden = raw => typeof raw === "string" && raw.endsWith(":hidden");
const keptAdopted = raw => typeof raw === "string" && raw.endsWith(":adopted");
const KEPT_TAB_RE = /^t[a-z0-9]{8,}$/;
const keptEmpty = v => v == null || v === "" || v === false || (Array.isArray(v) ? v.every(keptEmpty) : typeof v === "object" && Object.values(v).every(keptEmpty));
const keptText = v => (keptEmpty(v) ? null : JSON.stringify(v));
const keptParse = t => { try { return t == null ? undefined : JSON.parse(t); } catch { return undefined; } };
function keptEntry(raw, now) {
  try {
    const o = JSON.parse(raw || "null");
    return o && typeof o.text === "string" && typeof o.at === "number" && now - o.at <= KEPT_TTL_MS ? o : null;
  } catch { return null; }
}
const KEPT_TAB = (() => {
  const fresh = () => `t${[...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, "0")).join("")}`;
  try {
    let t = sessionStorage.getItem("dotz.tab");
    const stamp = KEPT_TAB_RE.test(t || "") ? localStorage.getItem(KEPT_ALIVE + t) : null;
    const taken = !!stamp && !keptClosed(stamp) && (keptHidden(stamp) || keptAdopted(stamp) || Date.now() - keptAliveAt(stamp) < KEPT_OPEN_MS);
    if (!KEPT_TAB_RE.test(t || "") || taken) sessionStorage.setItem("dotz.tab", t = fresh());
    return t;
  } catch { return fresh(); }
})();
const KEPT_OWN = `${KEPT_PREFIX}${KEPT_TAB}.`;
let keptBlocked = false, keptMode = "";
const keptFailed = e => { if (!(e instanceof DOMException)) throw e; keptBlocked = true; };
function keptStamp(state) {
  if (keptMode === "closed" || (keptMode === "hidden" && state !== "closed")) return;
  if (state) keptMode = state;
  try { localStorage.setItem(KEPT_ALIVE + KEPT_TAB, state ? `${Date.now()}:${state}` : String(Date.now())); keptBlocked = false; } catch { keptBlocked = true; }
}
const KEPT = (() => {
  const out = {}, now = Date.now(), tabs = new Map(), legacy = [];
  try {
    localStorage.removeItem("dotz.kept");
    const own = (field, raw, e) => { if (field in out) return false; localStorage.setItem(KEPT_OWN + field, raw); out[field] = e.text; KEPT_AT[field] = e.at; return true; };
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (k.startsWith(KEPT_ALIVE)) { if (!(now - keptAliveAt(localStorage.getItem(k)) <= KEPT_TTL_MS)) localStorage.removeItem(k); continue; }
      if (!k.startsWith(KEPT_PREFIX)) continue;
      const raw = localStorage.getItem(k), e = keptEntry(raw, now);
      if (!e) { localStorage.removeItem(k); continue; }
      const rest = k.slice(KEPT_PREFIX.length), dot = rest.indexOf("."), id = dot > 0 ? rest.slice(0, dot) : "";
      if (id === KEPT_TAB) { out[rest.slice(dot + 1)] = e.text; KEPT_AT[rest.slice(dot + 1)] = e.at; }
      else if (KEPT_TAB_RE.test(id)) { if (!tabs.has(id)) tabs.set(id, []); tabs.get(id).push([rest.slice(dot + 1), k, e]); }
      else legacy.push([rest, raw, e, k]);
    }
    for (const [field, raw, e, k] of legacy) { own(field, raw, e); localStorage.removeItem(k); }
    try {
      const old = JSON.parse(sessionStorage.getItem("dotz.kept") || "null");
      sessionStorage.removeItem("dotz.kept");
      for (const [name, v] of Object.entries(old && typeof old === "object" ? old : {})) {
        const e = { text: JSON.stringify(v), at: now };
        if (!keptEmpty(v)) own(name, JSON.stringify(e), e);
      }
    } catch (e) { if (!(e instanceof SyntaxError)) keptFailed(e); }
    if (!Object.keys(out).length) {
      const stamp = id => localStorage.getItem(KEPT_ALIVE + id);
      const gone = [...tabs].filter(([id]) => !keptAdopted(stamp(id)) && (keptClosed(stamp(id)) || keptHidden(stamp(id)) || !(now - keptAliveAt(stamp(id)) < KEPT_DEAD_MS))).map(([id, es]) => [id, es, Math.max(keptAliveAt(stamp(id)), ...es.map(x => x[2].at))]).sort((a, b) => b[2] - a[2]);
      for (const [id, es] of gone) {
        const copy = keptHidden(stamp(id));
        for (const [field, k] of es) {
          const raw = localStorage.getItem(k), e = keptEntry(raw, now);
          if (!e || field in out) continue;
          own(field, raw, e);
          if (!copy) localStorage.removeItem(k);
        }
        if (copy) localStorage.setItem(KEPT_ALIVE + id, `${keptAliveAt(stamp(id))}:adopted`);
        else if (!es.some(([, k]) => localStorage.getItem(k) != null)) localStorage.removeItem(KEPT_ALIVE + id);
      }
    }
  } catch (e) { keptFailed(e); }
  return out;
})();
Object.assign(KEPT_LOAD, KEPT);
keptStamp();
setInterval(() => { keptStamp(); keptLate(); }, 30000);
function kept(name, from, fill) {
  KEPT_HOLD[name] = { from, fill };
  KEPT_SEEN[name] = KEPT[name] ?? null;
  setTimeout(() => keptMark(name), 0);
  return keptParse(KEPT[name]);
}
function keptMap(name, from, fill) {
  KEPT_HOLD[name] = { from, map: true, fill };
  const whole = keptParse(KEPT[name]);
  if (Array.isArray(whole)) {
    const at = KEPT_AT[name] ?? Date.now();
    delete KEPT[name]; delete KEPT_AT[name];
    try { localStorage.removeItem(KEPT_OWN + name); } catch (e) { keptFailed(e); }
    for (const [r, v] of whole) {
      const f = `${name}.${r}`;
      KEPT[f] = JSON.stringify(v); KEPT_AT[f] = at;
      try { localStorage.setItem(KEPT_OWN + f, JSON.stringify({ text: KEPT[f], at })); } catch (e) { keptFailed(e); }
    }
  }
  const out = {};
  for (const [f, t] of Object.entries(KEPT)) {
    if (!f.startsWith(`${name}.`)) continue;
    const v = keptParse(t);
    if (v !== undefined) out[f.slice(name.length + 1)] = v;
  }
  setTimeout(() => keptMark(name), 0);
  return out;
}
function keptCur(name) {
  const h = KEPT_HOLD[name], out = {};
  let v;
  try { v = h.from(); } catch { return null; }
  if (h.map) for (const [k, x] of Object.entries(v || {})) out[`${name}.${k}`] = keptText(x);
  else out[name] = keptText(v);
  return out;
}
function keptMark(name) {
  const cur = keptCur(name);
  if (cur) Object.assign(KEPT_SEEN, cur);
}
const keptWatch = (f, text) => { if ((text ?? null) !== (KEPT_LOAD[f] ?? null)) KEPT_TOUCHED.add(f); };
function keptHolder(field) {
  let best = null;
  for (const [name, h] of Object.entries(KEPT_HOLD)) if ((field === name || (h.map && field.startsWith(`${name}.`))) && (!best || name.length > best[0].length)) best = [name, h];
  return best;
}
function keptOwnText(field) {
  const e = keptEntry(localStorage.getItem(KEPT_OWN + field), Date.now());
  return e && !keptEmpty(keptParse(e.text)) ? e.text : null;
}
function keptLate() {
  if (keptBlocked) return;
  try {
    for (const name of Object.keys(KEPT_HOLD)) {
      const cur = keptCur(name);
      if (cur) for (const [f, text] of Object.entries(cur)) keptWatch(f, text);
    }
    const now = Date.now(), gone = new Map();
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(KEPT_PREFIX)) continue;
      const rest = k.slice(KEPT_PREFIX.length), dot = rest.indexOf("."), id = dot > 0 ? rest.slice(0, dot) : "";
      const stamp = id === KEPT_TAB ? "" : localStorage.getItem(KEPT_ALIVE + id);
      if (id === KEPT_TAB || !KEPT_TAB_RE.test(id) || keptHidden(stamp) || keptAdopted(stamp) || now - keptAliveAt(stamp) < KEPT_DEAD_MS) continue;
      if (!gone.has(id)) gone.set(id, []);
      gone.get(id).push([rest.slice(dot + 1), k]);
    }
    const newest = es => Math.max(0, ...es.map(([, k]) => keptEntry(localStorage.getItem(k), now)?.at ?? 0));
    for (const [id, es] of [...gone].sort((a, b) => newest(b[1]) - newest(a[1]))) {
      for (const [field, k] of es) {
        const held = keptHolder(field), e = keptEntry(localStorage.getItem(k), now);
        if (!held || !held[1].fill || !e || KEPT_TOUCHED.has(field) || keptOwnText(field) != null) continue;
        const [name, h] = held, v = keptParse(e.text);
        if (!(h.map ? h.fill(field.slice(name.length + 1), v) : h.fill(v))) continue;
        localStorage.setItem(KEPT_OWN + field, JSON.stringify(e));
        localStorage.removeItem(k);
        KEPT[field] = e.text; KEPT_AT[field] = e.at; KEPT_SEEN[field] = e.text; KEPT_LOAD[field] = e.text;
      }
      if (!es.some(([, k]) => localStorage.getItem(k) != null)) localStorage.removeItem(KEPT_ALIVE + id);
    }
  } catch { keptBlocked = true; }
}
function keptSave() {
  keptStamp();
  const now = Date.now();
  for (const name of Object.keys(KEPT_HOLD)) {
    const cur = keptCur(name);
    if (!cur) continue;
    if (KEPT_HOLD[name].map) for (const f of Object.keys(KEPT_SEEN)) if (f.startsWith(`${name}.`) && !(f in cur)) cur[f] = null;
    for (const [f, text] of Object.entries(cur)) {
      keptWatch(f, text);
      const had = KEPT_SEEN[f] ?? null, key = KEPT_OWN + f;
      try {
        if (text == null) {
          if (had == null) continue;
          localStorage.removeItem(key);
          delete KEPT_AT[f];
        } else {
          if (text === had && localStorage.getItem(key) != null) continue;
          localStorage.setItem(key, JSON.stringify({ text, at: KEPT_AT[f] ??= now }));
        }
        KEPT_SEEN[f] = text;
      } catch (e) { keptFailed(e); }
    }
  }
}
addEventListener("pagehide", () => { keptSave(); keptStamp("closed"); });
addEventListener("pageshow", () => { keptMode = ""; keptStamp(); });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") { keptSave(); keptStamp("hidden"); } else { keptMode = ""; keptStamp(); keptLate(); } });
// why(platform): Chrome sends the Enter that commits a composition with isComposing true, Safari sends it after compositionend with keyCode 229, https://bugs.webkit.org/show_bug.cgi?id=165004
const imeKey = ev => !!ev.isComposing || ev.keyCode === 229;
const plainEnter = ev => ev.key === "Enter" && !imeKey(ev);
const enterSends = () => !matchMedia("(pointer: coarse)").matches;
// A filter or tab row that scrolls sideways keeps its chosen item in view after it is drawn (a repaint starts the row at its left end).
// Only the row scrolls, never the page. Returns the row.
function segKeep(row) {
  requestAnimationFrame(() => {
    const on = row.isConnected && row.querySelector(".on"), box = on && on.parentElement;
    if (!box || box.scrollWidth <= box.clientWidth) return;
    const b = box.getBoundingClientRect(), r = on.getBoundingClientRect();
    if (r.left < b.left) box.scrollLeft += r.left - b.left; else if (r.right > b.right) box.scrollLeft += r.right - b.right;
  });
  return row;
}
// The text field the owner is typing in (on a phone its keyboard is up), or null.
function typingIn() {
  const a = document.activeElement;
  return a && (a.isContentEditable || a.matches("textarea, input:not([type=button], [type=checkbox], [type=radio], [type=range], [type=file], [type=submit], [type=reset], [type=color])")) ? a : null;
}
// A live repaint that rebuilds the field being typed in drops a phone's keyboard (the focused node leaves the page) and the refocus raises
// it again. So `box` takes `kids` unless it holds that field and the new paint keeps it (same kind of field, still editable); a paint that
// ends the field (sent, closed) goes through, and so does one whose `subject` (what the field belongs to, e.g. the card on screen) changed.
// A held box stays as it is and `again` repaints once the field is left, after the tap that left it, so that tap's click still lands on
// the button it pressed. Returns false when held.
const HELD = new WeakMap(), SUBJ = new WeakMap();
let ptrDown = false;
addEventListener("pointerdown", () => { ptrDown = true; }, true);
for (const t of ["pointerup", "pointercancel"]) addEventListener(t, () => { ptrDown = false; }, true);
function afterTap(fn) {
  if (!ptrDown) { setTimeout(fn); return; }
  const go = () => { removeEventListener("pointerup", go, true); removeEventListener("pointercancel", go, true); setTimeout(fn); };
  addEventListener("pointerup", go, true); addEventListener("pointercancel", go, true);
}
function paintKeep(box, kids, again, subject = "") {
  const a = typingIn(), same = f => f.tagName === a.tagName && f.className === a.className && f.dataset.k === a.dataset.k && !f.disabled && !f.readOnly;
  if (!a || !box.contains(a) || (SUBJ.get(box) || "") !== subject || !kids.some(k => k instanceof Element && (same(k) || [...k.getElementsByTagName(a.tagName)].some(same)))) { clear(box).append(...kids); SUBJ.set(box, subject); return true; }
  if (!HELD.has(a)) a.addEventListener("focusout", () => afterTap(() => { const h = HELD.get(a); HELD.delete(a); delete h.box.dataset.sig; h.again(); }), { once: true });
  HELD.set(a, { box, again });
  return false;
}
const enc = encodeURIComponent;
// The one right-hand slot of a settings row (.li > .li-end, docs/ui-spec.md 설정 행): a 행 안 button, a switch, a field or a value.
const liEnd = (...kids) => el("span", { class: "li-end" }, ...kids);
// A setting with exactly two values (docs/ui-spec.md 두 값 설정): one small pill showing the current value; a tap, Enter or Space moves to the
// other one. Unset shows `unset` and the first tap picks the first value. An on/off setting uses the switch (.hs-sw); three or more values a menu.
// aria-pressed is true on the second value, so the state reads like a switch; the label always names the value now in force.
function rowToggle({ label, opts, value, unset = TX("shell.toggle.unset"), onPick }) {
  const i = opts.findIndex(([v]) => v === value), next = opts[i < 0 ? 0 : (i + 1) % opts.length];
  return el("button", { type: "button", class: `chip tgl${i < 0 ? " unset" : ""}`, "data-v": i < 0 ? "" : value, "aria-pressed": String(i === 1),
    "aria-label": TX("shell.toggle.label", { label, value: i < 0 ? unset : opts[i][1], next: next[1] }), text: i < 0 ? unset : opts[i][1], onclick: ev => onPick(next[0], ev.currentTarget) });
}

/* ---------- icons (24px stroke set) ---------- */
const ICONS = {
  home: "M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
  chat: "M21 12a8 8 0 0 1-11.6 7.1L3 21l1.9-5.4A8 8 0 1 1 21 12z",
  projects: "M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z",
  activity: "M3 12h4l3-8 4 16 3-8h4",
  lanes: "M5 4h14a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM5 14h14a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1z",
  bell: "M6 16V11a6 6 0 1 1 12 0v5l2 2H4zM10 20a2 2 0 0 0 4 0",
  list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
  settings: "M4 7h9M17 7h3M4 17h3M11 17h9M13 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0M7 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0",
  back: "M15 5l-7 7 7 7",
  send: "M12 19V5M5 12l7-7 7 7",
  refresh: "M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7",
  check: "M5 12.5l4.5 4.5L19 7",
  drop: "M6 9l6 6 6-6",
  chev: "M9 6l6 6-6 6",
  grip: "M6 9.5h12M6 14.5h12",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3",
  add: "M12 5v14M5 12h14",
  sun: "M12 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4",
  moon: "M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z",
  usage: "M5 20v-9M12 20V4M19 20v-6",
  context: "M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6",
  model: "M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4",
  key: "M4.5 15a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0M10.5 12.5L20 3M16 7l3 3M13.5 9.5l2 2",
  open: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  down: "M12 5v14M5 12l7 7 7-7",
  search: "M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14zM20 20l-4-4",
  discord: "M5 7a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-3l-3 3v-3H8a3 3 0 0 1-3-3zM9.5 11h.01M14.5 11h.01",
  close: "M6 6l12 12M18 6L6 18",
  harness: "M4 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0M16 5a2 2 0 1 0 4 0a2 2 0 1 0-4 0M16 19a2 2 0 1 0 4 0a2 2 0 1 0-4 0M8 11l8-5M8 13l8 5",
  pencil: "M4 20h4L19.5 8.5a2.8 2.8 0 0 0-4-4L4 16zM13.5 6.5l4 4",
  clip: "M20 11.5l-8.6 8.6a5 5 0 0 1-7-7L13.3 4.7a3.4 3.4 0 0 1 4.8 4.8l-8.5 8.5a1.8 1.8 0 0 1-2.5-2.5l7.8-7.8",
  mail: "M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zM3.5 7.5L12 13l8.5-5.5",
  image: "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM21 16l-5-5-8 8",
  file: "M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM14 3v5h5",
  download: "M12 4v11M7 10l5 5 5-5M5 20h14",
  upload: "M12 15V4M7 9l5-5 5 5M5 20h14",
  // three small rings: with the 1.75 stroke each dot is about 3.5 units wide, so the ⋯ reads at a glance (a bare h.01 dot was 1.75 wide and faint)
  more: "M4.15 12a0.85 0.85 0 1 0 1.7 0a0.85 0.85 0 1 0 -1.7 0M11.15 12a0.85 0.85 0 1 0 1.7 0a0.85 0.85 0 1 0 -1.7 0M18.15 12a0.85 0.85 0 1 0 1.7 0a0.85 0.85 0 1 0 -1.7 0",
  term: "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM7 10l3 2-3 2M12 15h4",
  desktop: "M4 4h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM8 20h8M12 16v4",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM18 16l.7 1.8L20.5 18.5l-1.8.7L18 21l-.7-1.8-1.8-.7 1.8-.7z",
  code: "M9 8l-4 4 4 4M15 8l4 4-4 4M13.5 6l-3 12",
  braces: "M9 4C7 4 6 5 6 7v3c0 1-1 2-2 2 1 0 2 1 2 2v3c0 2 1 3 3 3M15 4c2 0 3 1 3 3v3c0 1 1 2 2 2-1 0-2 1-2 2v3c0 2-1 3-3 3",
  apps: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  spaces: "M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6zm6-2v16M3 10h6",
  network: "M12 5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM5.5 15a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM18.5 15a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM10.4 9.3 6.9 15.3M13.6 9.3l3.5 6M8 17.5h8",
  side: "M14 6.4 10.5 12l3.5 5.6",
  pick: "M6 3l13 8-5.6 1.6L10 19zM13 13l4 6",
  up: "M6 15l6-6 6 6",
  bellOff: "M6 16V11a6 6 0 0 1 11.4-2.5M18 14v2l2 2H4l2-2v-3M10 20a2 2 0 0 0 4 0M3 3l18 18",
  radio: "M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16z",
  checkCircle: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM8.5 12.5l2.5 2.5 4.5-5",
  compare: "M12 3v18M4 7a2 2 0 0 1 2-2h3v14H6a2 2 0 0 1-2-2zM20 7a2 2 0 0 0-2-2h-3v14h3a2 2 0 0 0 2-2z",
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  notes: "M5 5h14v14H5zM8 9h8M8 13h8M8 17h5",
  print: "M6 9V4h12v5M6 17H4a1 1 0 0 1-1-1v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a1 1 0 0 1-1 1h-2M6 14h12v6H6z",
  copy: "M9 9h10v10H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
  info: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 11v5M12 8h.01",
  expand: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  slides: "M3 5a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM8 21h8M12 17v4",
  zoomIn: "M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14zM20 20l-4-4M11 8v6M8 11h6",
  zoomOut: "M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14zM20 20l-4-4M8 11h6",
};
const icon = (n, cls = "") => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"); s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("class", `ic ${cls}`.trim()); s.setAttribute("aria-hidden", "true"); const p = document.createElementNS("http://www.w3.org/2000/svg", "path"); p.setAttribute("d", ICONS[n]); s.append(p); return s; };
function svgQuotaRing(size, r, sw, trackCls, arcCls, svgCls) {
  const ns = "http://www.w3.org/2000/svg", c = size / 2, circ = 2 * Math.PI * r;
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("width", String(size)); s.setAttribute("height", String(size)); s.setAttribute("viewBox", `0 0 ${size} ${size}`);
  s.setAttribute("class", svgCls); s.setAttribute("aria-hidden", "true");
  const mk = cls => { const ci = document.createElementNS(ns, "circle"); ci.setAttribute("cx", String(c)); ci.setAttribute("cy", String(c)); ci.setAttribute("r", String(r)); ci.setAttribute("fill", "none"); ci.setAttribute("stroke-width", String(sw)); ci.setAttribute("class", cls); return ci; };
  const track = mk(trackCls), arc = mk(arcCls);
  arc.setAttribute("stroke-linecap", "round"); arc.setAttribute("stroke-dasharray", circ.toFixed(2)); arc.setAttribute("stroke-dashoffset", circ.toFixed(2));
  s.append(track, arc);
  return { svg: s, arc, set: pct => { const p = Math.max(0, Math.min(100, pct)); arc.setAttribute("stroke-dashoffset", (circ * (1 - p / 100)).toFixed(2)); } };
}

/* ---------- formatting ---------- */
const KST = { timeZone: "Asia/Seoul" };
const kstTime = ts => { const d = new Date(ts); return isNaN(d) ? "" : d.toLocaleTimeString(TX_LOCALE, KST); };
const kstStamp = ts => { const d = new Date(ts); return isNaN(d) ? "" : d.toLocaleString(TX_LOCALE, { ...KST, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }); };
// A time left, rounded down to its two largest units (6일 23시간 59분 reads 6일 23시간, never 7일): 6일 23시간, 3시간 12분, 12분.
function leftText(ms) {
  const m = Math.floor(ms / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  return d ? (h ? TX("shell.left.dh", { d, h }) : TX("shell.left.d", { d })) : h ? (mm ? TX("shell.left.hm", { h, m: mm }) : TX("shell.left.h", { h })) : TX("shell.left.m", { m: mm });
}
// The short date of a row or a reset, KST, every part two digits: "11.10" this year, "25.12.31" another year ("" for a value that is not a date).
const KST_YMD = new Intl.DateTimeFormat("en-GB", { ...KST, year: "2-digit", month: "2-digit", day: "2-digit" });
const ymdOf = t => Object.fromEntries(KST_YMD.formatToParts(t).map(x => [x.type, x.value]));
// Other languages write the date their own way ("Nov 10", "Dec 31, 2025") through Intl.
const KST_LOCAL = I18N_LANG === "ko" ? null : [{ month: "short", day: "numeric" }, { year: "numeric", month: "short", day: "numeric" }].map(o => new Intl.DateTimeFormat(TX_LOCALE, { ...KST, ...o }));
const kstShort = t => {
  const d = new Date(t);
  if (isNaN(d)) return "";
  const p = ymdOf(d), thisYear = p.year === ymdOf(Date.now()).year;
  if (KST_LOCAL) return KST_LOCAL[thisYear ? 0 : 1].format(d);
  return `${thisYear ? "" : `${p.year}.`}${p.month}.${p.day}`;
};
// The clock time of a reset in KST, 24-hour: "09:05".
const REL_HM = I18N_LANG === "ko" ? new Intl.DateTimeFormat("en-GB", { ...KST, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : new Intl.DateTimeFormat(TX_LOCALE, { ...KST, hour: "numeric", minute: "2-digit" });
// When a usage window or budget resets (epoch ms): the time left until then with the clock time it falls on
// ("3시간 38분 후 초기화 (14:18)", "12시간 후 초기화 (11.12 09:05)"), or that it is resetting now.
function rel(ms) {
  const now = Date.now(), d = ms - now;
  if (d <= 0) return TX("shell.rel.now");
  if (d < 60000) return TX("shell.rel.soon");
  return TX("shell.rel.at", { left: leftText(d), when: `${kstDay(ms) === kstDay(now) ? "" : `${kstShort(ms)} `}${REL_HM.format(ms)}` });
}
const oneLine = s => String(s).replace(/\s+/g, " ").trim().slice(0, 160);
// The one line a 생각 row shows: the model's thinking when it is Korean, else a Korean label (the raw English stays in the row's fold).
const thinkLine = (s, max = 80) => { const t = oneLine(s ?? ""); return txInLang(t) ? t.slice(0, max) : TX("shell.think.working"); };
const num = n => Number(n || 0).toLocaleString(TX_LOCALE);
// JSON kept in localStorage, or `fallback` when the key is missing, unparsable or storage is blocked.
const lsJson = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; } catch { return fallback; } };

const APP_CHUNKS_LOADED = new Map();
const APP_CHUNKS_READY = new Set();
function loadChunk(name) {
  if (APP_CHUNKS_LOADED.has(name)) return APP_CHUNKS_LOADED.get(name);
  const meta = typeof APP_CHUNK_META !== "undefined" ? APP_CHUNK_META[name] : null;
  if (!meta) { APP_CHUNKS_READY.add(name); return Promise.resolve(); }
  const q = typeof WEB_BUILD !== "undefined" && WEB_BUILD ? `?v=${enc(WEB_BUILD)}` : "";
  const pre = Array.isArray(meta.deps) && meta.deps.length ? Promise.all(meta.deps.map(loadChunk)) : Promise.resolve();
  const p = pre.then(() => {
    const wait = [];
    if (meta.css && !document.querySelector(`link[data-chunk="${name}"]`)) {
      wait.push(new Promise(res => {
        const l = document.createElement("link");
        l.rel = "stylesheet"; l.href = `/app-chunk/${name}.css${q}`; l.dataset.chunk = name;
        l.onload = l.onerror = () => res();
        document.head.append(l);
      }));
    }
    wait.push(new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = `/app-chunk/${name}.js${q}`; s.dataset.chunk = name;
      s.onload = () => res();
      s.onerror = () => { s.remove(); rej(new Error(`chunk load failed: ${name}`)); };
      document.head.append(s);
    }));
    return Promise.all(wait);
  }).then(() => { APP_CHUNKS_READY.add(name); if (typeof globalThis.__lazyClear === "function") globalThis.__lazyClear(name); return true; }, err => { APP_CHUNKS_LOADED.delete(name); throw err; });
  APP_CHUNKS_LOADED.set(name, p);
  return p;
}
const KK_KEY = "i:kakao";
const kkItem = it => !!it && (it.key === KK_KEY || !!it.kk);
const appFail = (e, what) => { const m = String((e && e.message) || ""); return !m || /^(offline|failed to fetch|load failed|networkerror.*)$/i.test(m) ? TX("mon.cm.fail_net", { what }) : m; };
const kkDay = t => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const kkTime = t => new Date(t).toLocaleTimeString(TX_LOCALE, { hour: "numeric", minute: "2-digit" });
const kkDate = t => { const now = new Date(), y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1); return kkDay(t) === kkDay(now) ? TX("apps.kk.today") : kkDay(t) === kkDay(y) ? TX("apps.kk.yesterday") : new Date(t).toLocaleDateString(TX_LOCALE, { year: "numeric", month: "long", day: "numeric", weekday: "long" }); };
function kkListTime(t) {
  if (!t) return "";
  const d = new Date(t), now = new Date(), y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1), thisYear = d.getFullYear() === now.getFullYear();
  if (kkDay(t) === kkDay(now)) return kkTime(t);
  if (kkDay(t) === kkDay(y)) return TX("apps.kk.yesterday");
  return I18N_LANG !== "ko" ? d.toLocaleDateString(TX_LOCALE, thisYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" }) : thisYear ? d.toLocaleDateString(TX_LOCALE, { month: "long", day: "numeric" }) : `${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()}`;
}
const kkSys = m => Number(m.type) === 0;
const kkWho = m => (m.fromMe ? "me" : String(m.authorId ?? m.sender ?? ""));
const kkSame = (a, b) => !kkSys(a) && !kkSys(b) && kkWho(a) === kkWho(b) && Math.floor(a.sentAt / 60000) === Math.floor(b.sentAt / 60000);
const kkDateNode = t => el("div", { class: "kk-date", text: kkDate(t) });
const kkHue = s => { let h = 0; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) % 360; return h; };
const kkInitial = s => [...String(s ?? "").trim()][0] || "?";
function kkAvatar(name, cls = "") {
  const n = el("span", { class: `kk-av ${cls}`.trim(), "aria-hidden": "true", text: kkInitial(name) });
  n.style.setProperty("--h", String(kkHue(name)));
  return n;
}
function kkSwitch(on, label, key, change, small) {
  return el("button", { class: `kk-sw${on ? " on" : ""}${small ? " sm" : ""}`, type: "button", role: "switch", "aria-checked": on ? "true" : "false", "aria-label": label, "data-k": key, onclick: ev => { ev.stopPropagation(); change(!on); } }, el("span", { class: "kk-knob" }));
}
function cmThumb(title, thumb) {
  const av = kkAvatar(title);
  if (!thumb) return av;
  const img = el("img", { class: "kk-av kk-thumb", src: thumb, alt: "", loading: "lazy", referrerpolicy: "no-referrer" });
  img.addEventListener("error", () => img.replaceWith(av), { once: true });
  return img;
}
function ensureCharts(node) {
  if (!node || node.nodeType !== 1) return;
  if (typeof chartsIn === "function") { chartsIn(node); return; }
  loadChunk("chart").then(() => { if (typeof chartsIn === "function") chartsIn(node); }, e => console.warn(e));
}
// localStorage.setItem that never throws (storage full or blocked): the value is lost, the page goes on.
const lsSet = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
// Hide pure-unread indicators across monitoring/mail/comments/chat while keeping needs-reply, drafts, failures and checks visible.
const HIDE_UNREAD_KEY = "dotz-hide-unread";
function hideUnreadOn() {
  try { return localStorage.getItem(HIDE_UNREAD_KEY) === "1"; } catch { return false; }
}
function applyHideUnread() {
  if (typeof document !== "undefined" && document.body) document.body.classList.toggle("hide-unread", hideUnreadOn());
}
function setHideUnread(on) {
  lsSet(HIDE_UNREAD_KEY, on ? "1" : "0");
  applyHideUnread();
  if (typeof monDirty === "function") monDirty(true);
  if (typeof homeSoon === "function") homeSoon();
  if (typeof convRepaint === "function") convRepaint();
  if (typeof paintAttn === "function") paintAttn();
  if (typeof cmRoomsSig === "function") cmRoomsSig("");
  if (typeof current !== "undefined" && current === "settings" && typeof renderSettings === "function") renderSettings();
}
applyHideUnread();
const PENDING_INVITE_KEY = "dotz_pending_invite";
function extractInviteToken(raw) {
  if (typeof raw !== "string") return "";
  let cur = raw.trim();
  for (let i = 0; i < 3 && cur; i++) {
    const m = /dotz-invite:v1:[A-Za-z0-9_-]+/.exec(cur);
    if (m) return m[0];
    const v1 = /(?:^|[\s#?&=])v1\.([A-Za-z0-9_-]{16,})(?![A-Za-z0-9_.-])/.exec(cur);
    if (v1) return `dotz-invite:v1:${v1[1]}`;
    try {
      const dec = decodeURIComponent(cur);
      if (dec === cur) break;
      cur = dec;
    } catch (err) { void err; break; }
  }
  return "";
}
function capturePendingInvite() {
  try {
    const sp = new URLSearchParams(location.search);
    const fromQuery = sp.get("invite") || "";
    const h = location.hash.slice(1);
    const fromHash = h.startsWith("connect=") ? h.slice(8) : h.startsWith("network/connect/") ? h.slice(16) : "";
    const raw = fromQuery || fromHash;
    let fallback = "";
    if (fromHash) { try { fallback = decodeURIComponent(fromHash).trim(); } catch (err) { void err; fallback = fromHash.trim(); } }
    else if (fromQuery) fallback = fromQuery.trim();
    const code = extractInviteToken(raw) || fallback;
    if (code) sessionStorage.setItem(PENDING_INVITE_KEY, code);
    if (sp.has("invite")) {
      sp.delete("invite");
      const qs = sp.toString();
      history.replaceState(history.state, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
    }
  } catch (err) { void err; }
}
function takePendingInvite() {
  try {
    const v = sessionStorage.getItem(PENDING_INVITE_KEY) || "";
    if (v) sessionStorage.removeItem(PENDING_INVITE_KEY);
    return v;
  } catch (err) { void err; return ""; }
}
capturePendingInvite();
const capAdd = (set, key, max = 500) => { set.add(key); while (set.size > max) set.delete(set.values().next().value); };
const capSet = (map, key, val, max = 500) => { if (map.has(key)) map.delete(key); map.set(key, val); while (map.size > max) map.delete(map.keys().next().value); };
