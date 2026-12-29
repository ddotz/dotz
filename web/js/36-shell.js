/* ---------- web terminal (셸): the shell of the computer this page is served from ---------- */
// A real terminal emulator (xterm.js, web/vendor): the owner types in the terminal itself and every keystroke goes straight to
// the PTY. Output: GET /api/pty/stream (SSE). Input: POST /api/pty/input (in order, batched while a request is in flight).
// Size: POST /api/pty/resize whenever the box changes. Each computer serves its own page, so "the computer whose chat this is"
// is simply the origin; there is no host to pick. Nothing typed here is stored; a password goes by the 암호 box, which is
// cleared before its request leaves.
ICONS.shell = "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM7 10l3 2-3 2M12 15h5";

// A password prompt: the last line of output ends in a colon and names a password, passphrase or 암호.
const SH_PW_RE = /(?:password|passphrase|암호|비밀번호|패스워드)[^\n]{0,60}[:：]\s*$/i;
const isPasswordPrompt = line => { const t = String(line ?? "").replace(/\s+$/, ""); return t.length > 0 && t.length <= 160 && SH_PW_RE.test(t); };

/* ---------- ui ---------- */
// The slim key row for a touch screen, which has no Ctrl, Esc, Tab or arrow keys. Ctrl is sticky: it turns the next letter into its control code.
const SH_KEYS = [["Esc", "\x1b"], ["Tab", "\t"], ["Ctrl", "ctrl"], ["↑", "\x1b[A"], ["↓", "\x1b[B"], ["←", "\x1b[D"], ["→", "\x1b[C"], ["^C", "\x03"], ["^D", "\x04"]];
const SH_SYMS = [["/", "/"], ["-", "-"], ["|", "|"], ["~", "~"], ["_", "_"]];
const SH = { dlg: null, term: null, fit: null, ro: null, ctl: null, alive: false, ctrl: false, pend: "", sendBuf: "", sending: false, pwRaf: 0, fitRaf: 0, ui: null };
const shTouch = () => !!(window.matchMedia && matchMedia("(pointer: coarse)").matches);

let shLibP = null;
// xterm.js loads when the terminal first opens, not with the app.
function shLib() {
  const css = document.querySelector("link[data-sh]");
  if (window.Terminal && window.FitAddon && css && css.sheet) return Promise.resolve();
  const add = (tag, attrs) => new Promise((res, rej) => { const n = el(tag, { ...attrs, onload: res, onerror: () => rej(new Error(TX("misc.sh.load_failed"))) }); document.head.append(n); });
  return (shLibP ||= (async () => {
    const jobs = [];
    if (!document.querySelector("link[data-sh]")) jobs.push(add("link", { rel: "stylesheet", href: "/vendor/xterm.css", "data-sh": "1" }));
    if (!window.Terminal) jobs.push(add("script", { src: "/vendor/xterm.js" }));
    if (jobs.length) await Promise.all(jobs);
    if (!window.FitAddon) await add("script", { src: "/vendor/addon-fit.js" });
  })().catch(e => { shLibP = null; throw e; }));
}
const shCss = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
function shTheme() {
  const bg = shCss("--tb"), fg = shCss("--tf"), cur = shCss("--tac");
  return { background: bg || "#101012", foreground: fg || "#f0f1f5", cursor: cur || "#7aa2ff", cursorAccent: bg || "#101012", selectionBackground: "rgba(122,162,255,.35)",
    black: "#525560", red: "#ff7b7b", green: "#4ade80", yellow: "#f5c451", blue: "#7aa2ff", magenta: "#d7a3ff", cyan: "#5ed3e0", white: "#e2e4ea",
    brightBlack: "#888c9b", brightRed: "#ff9d9d", brightGreen: "#7ef0a3", brightYellow: "#ffd97a", brightBlue: "#a3bdff", brightMagenta: "#e6c2ff", brightCyan: "#8fe6ef", brightWhite: "#ffffff" };
}
function shDisableAutofill(t) {
  const ta = t.textarea;
  if (!ta) return;
  for (const [k, v] of [["autocomplete", "off"], ["autocorrect", "off"], ["autocapitalize", "off"], ["spellcheck", "false"], ["enterkeyhint", "send"], ["data-lpignore", "true"], ["data-1p-ignore", "true"], ["data-bwignore", "true"], ["data-form-type", "other"], ["data-gramm", "false"], ["data-gramm_editor", "false"], ["data-enable-grammarly", "false"]]) ta.setAttribute(k, v);
}

function shShowPw(on) {
  const u = SH.ui;
  if (!u) return;
  u.pw.hidden = !on;
  if (!on) { u.pwIn.value = ""; if (SH.term) SH.term.focus(); } else u.pwIn.focus({ preventScroll: true });
}
function shStatus(text, tone) {
  const u = SH.ui;
  if (!u) return;
  u.st.textContent = text;
  u.st.dataset.tone = tone || "";
}
// The prompt line under the cursor: a password prompt lights the 암호 button (the box itself is the owner's to open).
function shWatchPw() {
  SH.pwRaf = 0;
  const t = SH.term, u = SH.ui;
  if (!t || !u) return;
  const b = t.buffer.active, line = b.getLine(b.baseY + b.cursorY);
  u.pwBtn.classList.toggle("hot", !!(SH.alive && line && isPasswordPrompt(line.translateToString(true))));
}
const shSchedulePw = () => { if (!SH.pwRaf) SH.pwRaf = requestAnimationFrame(shWatchPw); };
function shNote(text) { if (SH.term) SH.term.write(`\r\n\x1b[2m${text}\x1b[0m\r\n`); }
function shFrame(raw) {
  let ev = "", data = "";
  for (const l of raw.split("\n")) { if (l.startsWith("event:")) ev = l.slice(6).trim(); else if (l.startsWith("data:")) data += l.slice(5).trim(); }
  if (!ev || !data || !SH.term) return;
  let d;
  try { d = JSON.parse(data); } catch { return; }
  if (ev === "reset") {
    SH.term.reset(); SH.term.write(d.data || "", shSchedulePw);
    SH.alive = d.alive !== false;
    shStatus(SH.alive ? TX("connect.state.on") : TX("misc.sh.off"), SH.alive ? "ok" : "err");
    if (!SH.alive) shNote(TX("misc.sh.off_note"));
    else {
      shScheduleResize(false);
      if (SH.pend) { const c = SH.pend; SH.pend = ""; shSend(c); }
    }
  } else if (ev === "out") SH.term.write(d.data || "", shSchedulePw);
  else if (ev === "exit") { SH.alive = false; shShowPw(false); shStatus(TX("misc.sh.ended"), "err"); shNote(TX("misc.sh.ended_note")); }
}
async function shConnect() {
  shDisconnect();
  const t = SH.term;
  if (!t) return;
  const ctl = new AbortController();
  SH.ctl = ctl;
  shStatus(TX("misc.sh.connecting"));
  try {
    const r = await fetch(`/api/pty/stream?cols=${t.cols}&rows=${t.rows}`, { signal: ctl.signal, cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const rd = r.body.getReader(), dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) { shFrame(buf.slice(0, i)); buf = buf.slice(i + 2); }
    }
    if (SH.ctl === ctl) { SH.alive = false; shStatus(TX("misc.sh.lost"), "err"); shNote(TX("misc.sh.lost_note")); }
  } catch (e) {
    if (SH.ctl === ctl && e.name !== "AbortError") { SH.alive = false; shStatus(TX("misc.sh.failed"), "err"); shNote(TX("misc.sh.failed_note")); }
  }
}
function shDisconnect() { if (SH.ctl) { SH.ctl.abort(); SH.ctl = null; } }

// Keystrokes leave in order: while one request is in flight the next ones wait and go out together.
const SH_CHUNK = 16000;
async function shPost(data, secret) {
  try { await api("/api/pty/input", "POST", secret ? { data, secret: true } : { data }); return true; }
  catch (e) { toast(e.message, true); return false; }
}
async function shSend(data) {
  SH.sendBuf += data;
  if (SH.sending) return;
  SH.sending = true;
  try {
    while (SH.sendBuf) { const part = SH.sendBuf.slice(0, SH_CHUNK); SH.sendBuf = SH.sendBuf.slice(part.length); if (!(await shPost(part))) SH.sendBuf = ""; }
  } finally { SH.sending = false; }
}
async function shRestart() {
  const body = SH.term ? { cols: SH.term.cols, rows: SH.term.rows } : {};
  try { await api("/api/pty/restart", "POST", body); } catch (e) { toast(e.message, true); return; }
  shConnect();
}
async function shPaste() {
  try {
    if (!navigator.clipboard || !navigator.clipboard.readText) throw new Error("no-clipboard");
    const text = await navigator.clipboard.readText();
    if (text) shInput(text);
  } catch { toast(TX("misc.sh.paste_failed"), true); }
  if (SH.term) SH.term.focus();
}
// What the terminal produced from the keyboard, paste or the key row.
function shInput(data) {
  if (!SH.alive) { if (/[\r\n]/.test(data)) shConnect(); return; }
  if (SH.ctrl) {
    SH.ctrl = false; shCtrlPaint();
    const c = data.length === 1 ? data.toUpperCase().charCodeAt(0) : 0;
    if (c >= 64 && c <= 95) { shSend(String.fromCharCode(c - 64)); return; }
  }
  shSend(data);
}
function shCtrlPaint() { const b = SH.ui && SH.ui.keys && SH.ui.keys.querySelector("[data-k=ctrl]"); if (b) { b.classList.toggle("on", SH.ctrl); b.setAttribute("aria-pressed", String(SH.ctrl)); } }
async function shSendPw() {
  const u = SH.ui;
  if (!u || !u.pwIn.value) return;
  const secret = u.pwIn.value;
  u.pwIn.value = "";
  shShowPw(false);
  await shPost(secret, true);
}
// The size of the box goes to the PTY, so full-screen programs (vim, htop) and line wrapping match what the owner sees.
function shResize(keepBottom) {
  if (!SH.term || !SH.ui || !SH.ui.host.clientWidth) return;
  try { SH.fit.fit(); } catch {}
  if (keepBottom) SH.term.scrollToBottom();
}
function shScheduleResize(keepBottom) {
  if (SH.fitRaf) cancelAnimationFrame(SH.fitRaf);
  SH.fitRaf = requestAnimationFrame(() => { SH.fitRaf = 0; shResize(keepBottom); });
}
function shSetCommand(command) {
  if (command == null || command === "") return;
  if (SH.alive) shSend(command); else SH.pend = command;
  toast(TX("misc.sh.typed"));
  if (SH.term) SH.term.focus();
}

async function openShell({ command } = {}) {
  if (SH.dlg && SH.dlg.node.isConnected) { shSetCommand(command); return; }
  const host = el("div", { class: "sh-term", "aria-label": TX("misc.sh.terminal") });
  const st = el("span", { class: "sh-st", role: "status", "aria-live": "polite" });
  const pwIn = el("input", { class: "sh-pw-in", type: "password", name: "dz-shell-secret", autocomplete: "off", autocapitalize: "off", autocorrect: "off", spellcheck: "false", "aria-label": TX("misc.sh.pw"), placeholder: TX("misc.sh.pw"), "data-lpignore": "true", "data-1p-ignore": "true", "data-bwignore": "true", "data-form-type": "other" });
  const pw = el("div", { class: "sh-pw", hidden: true },
    el("div", { class: "sh-pw-t", text: TX("misc.sh.pw_note") }),
    el("div", { class: "sh-pw-r" }, pwIn, el("button", { type: "button", class: "btn sh-pw-send", onclick: shSendPw }, TX("common.send")), el("button", { type: "button", class: "btn text", onclick: () => shShowPw(false) }, TX("common.close"))));
  const touch = shTouch();
  const keys = touch ? el("div", { class: "sh-keys", role: "toolbar", "aria-label": TX("misc.sh.keys") },
    ...SH_KEYS.map(([label, seq]) => el("button", { type: "button", class: "btn tonal sh-k", "data-k": seq === "ctrl" ? "ctrl" : seq, ...(seq === "ctrl" ? { "aria-pressed": "false" } : {}),
      // pointerdown keeps the terminal focused, so the soft keyboard stays up while a key is pressed
      onpointerdown: ev => ev.preventDefault(),
      onclick: () => { if (seq === "ctrl") { SH.ctrl = !SH.ctrl; shCtrlPaint(); } else { shInput(seq); } if (SH.term) SH.term.focus(); } }, label))) : null;
  const syms = touch ? el("div", { class: "sh-syms", role: "toolbar", "aria-label": TX("misc.sh.syms") },
    ...SH_SYMS.map(([label, seq]) => el("button", { type: "button", class: "btn tonal sh-k sh-sym",
      onpointerdown: ev => ev.preventDefault(),
      onclick: () => { shInput(seq); if (SH.term) SH.term.focus(); } }, label)),
    el("button", { type: "button", class: "btn tonal sh-k sh-act", onpointerdown: ev => ev.preventDefault(), onclick: shPaste }, TX("misc.sh.paste"))) : null;
  const bar = touch ? el("div", { class: "sh-bar" }, keys, syms) : null;
  // a failed load answers in the body, where it has room, with the way to try again (the header holds only short states)
  const fail = el("div", { class: "sh-fail", role: "alert", hidden: true }, el("p", { class: "sup" }), el("button", { type: "button", class: "btn tonal", onclick: () => boot() }, TX("misc.retry")));
  const body = el("div", { class: "sh-wrap" }, host, fail, pw, bar);
  const name = (typeof prSelf === "function" && prSelf() && prSelf().name) || TX("project.pc.this");
  const vv = window.visualViewport;
  let lastVvH = vv ? vv.height : 0;
  const onVvResize = () => {
    const h = vv ? vv.height : 0;
    const shrank = h > 0 && h < lastVvH;
    lastVvH = h;
    shScheduleResize(shrank);
  };
  if (vv) vv.addEventListener("resize", onVvResize);
  const h = dialog({ title: TX("misc.sh.title", { name }), body, wide: true, onclose: () => {
    if (vv) vv.removeEventListener("resize", onVvResize);
    if (SH.pwRaf) cancelAnimationFrame(SH.pwRaf);
    if (SH.fitRaf) cancelAnimationFrame(SH.fitRaf);
    shDisconnect(); if (SH.ro) SH.ro.disconnect();
    if (SH.term) SH.term.dispose();
    Object.assign(SH, { dlg: null, term: null, fit: null, ro: null, ui: null, ctrl: false, pend: "", sendBuf: "", alive: false, pwRaf: 0, fitRaf: 0 });
  } });
  h.node.classList.add("shell");
  h.node.addEventListener("cancel", ev => {
    if (!pw.hidden) { ev.preventDefault(); shShowPw(false); return; }
    if (SH.term && document.activeElement === SH.term.textarea) ev.preventDefault();
  });
  // header: connection state, the small 암호 action, and the menu that holds 셸 다시 시작
  const pwBtn = el("button", { type: "button", class: "ib sh-k-pw", title: TX("misc.sh.pw_enter"), "aria-label": TX("misc.sh.pw_enter"), onclick: () => shShowPw(pw.hidden) }, icon("key"), el("span", { class: "sh-k-t", text: TX("misc.sh.pw") }));
  const more = el("button", { type: "button", class: "ib sh-more", title: TX("misc.more"), "aria-label": TX("misc.more"), text: "⋯" });
  more.onclick = () => {
    const items = [];
    if (SH.term && SH.term.hasSelection()) items.push({ value: "copy", label: TX("connect.copy") });
    items.push({ value: "paste", label: TX("misc.sh.paste") }, { value: "clear", label: TX("misc.sh.clear") }, { value: "restart", label: TX("misc.sh.restart") });
    showMenu(more, items, { onPick: v => {
      if (v === "copy" && SH.term) copyText(SH.term.getSelection()).then(ok => toast(ok ? TX("connect.copied") : TX("chat.att.copy_failed"), !ok));
      else if (v === "paste") shPaste();
      else if (v === "clear" && SH.term) { SH.term.clear(); SH.term.focus(); }
      else if (v === "restart") shRestart();
    } });
  };
  const hb = h.node.querySelector(".fs-hb");
  if (hb) hb.prepend(st, pwBtn, more);
  SH.dlg = h; SH.ui = { host, st, pw, pwIn, pwBtn, keys };
  pwIn.addEventListener("keydown", ev => { if (ev.isComposing || ev.keyCode === 229) return; if (ev.key === "Enter") { ev.preventDefault(); shSendPw(); } });
  async function boot() {
  fail.hidden = true; shStatus(TX("common.loading"));
  try { await shLib(); } catch (e) { shStatus(""); fail.firstChild.textContent = e.message; fail.hidden = false; host.hidden = true; return; }
  if (SH.dlg !== h) return;
  host.hidden = false;
  const t = new Terminal({ cursorBlink: true, scrollback: 5000, fontFamily: shCss("--mono") || "monospace", fontSize: touch ? 14 : 13, lineHeight: 1.25, theme: shTheme(), allowProposedApi: false, macOptionIsMeta: true });
  const fit = new FitAddon.FitAddon();
  t.loadAddon(fit);
  t.open(host);
  shDisableAutofill(t);
  t.attachCustomKeyEventHandler(ev => {
    if (ev.type !== "keydown") return true;
    const k = ev.key.toLowerCase();
    if ((ev.metaKey || (ev.ctrlKey && ev.shiftKey)) && !ev.altKey && k === "c" && t.hasSelection()) {
      copyText(t.getSelection()).then(ok => { if (!ok) toast(TX("chat.att.copy_failed"), true); });
      return false;
    }
    if (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && k === "k") {
      t.clear();
      return false;
    }
    return true;
  });
  SH.term = t; SH.fit = fit;
  fit.fit();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (SH.term === t) shScheduleResize(false); });
  t.onData(shInput);
  t.onResize(({ cols, rows }) => { if (SH.alive) api("/api/pty/resize", "POST", { cols, rows }).catch(() => {}); });
  SH.ro = new ResizeObserver(() => shScheduleResize(false));
  SH.ro.observe(host);
  let tap = null;
  host.addEventListener("pointerdown", ev => {
    if (!pw.hidden) return;
    tap = { x: ev.clientX, y: ev.clientY, touch: ev.pointerType === "touch" };
    if (!tap.touch && ev.target === host) t.focus();
  });
  host.addEventListener("pointerup", ev => {
    if (!tap || !pw.hidden) { tap = null; return; }
    const moved = Math.hypot(ev.clientX - tap.x, ev.clientY - tap.y);
    tap = null;
    if (moved < 10 && !t.hasSelection()) t.focus();
  });
  if (command) SH.pend = command;
  t.focus();
  shConnect();
  }
  boot();
}
