const DKV = {
  path: "", name: "", pc: "", kind: "pptx",
  slides: [], idx: 0, grid: false, notes: false, full: false, narrow: null,
  keyHandler: null, resizeHandler: null, pane: null,
};

function deckViewerReset() {
  if (DKV.keyHandler) { removeEventListener("keydown", DKV.keyHandler, true); DKV.keyHandler = null; }
  if (DKV.resizeHandler) { removeEventListener("resize", DKV.resizeHandler); DKV.resizeHandler = null; }
  if (DKV.pane) {
    DKV.pane.classList.remove("dk-full");
    for (const n of DKV.pane.querySelectorAll(".dk-print-all")) n.remove();
  }
  DKV.path = ""; DKV.name = ""; DKV.pc = ""; DKV.kind = "pptx";
  DKV.slides = []; DKV.idx = 0; DKV.grid = false; DKV.notes = false; DKV.full = false; DKV.narrow = null; DKV.pane = null;
}

function dkParseHtmlSlides(html) {
  const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
  const styles = [...doc.querySelectorAll("style")].map(s => s.outerHTML).join("");
  const secs = [...doc.querySelectorAll("section.slide, .slide, [data-slide], .slides > section, body > section")];
  const unique = [];
  for (const s of secs) if (!unique.some(u => u.contains(s))) unique.push(s);
  const rawList = unique.length ? unique : [doc.body];
  return rawList.map((sec, k) => {
    const h = sec.querySelector("h1, h2, h3");
    const noteEl = sec.querySelector("aside.notes, [data-notes], .speaker-notes");
    const notes = noteEl ? (noteEl.textContent || "").trim() : "";
    const clone = sec.cloneNode(true);
    for (const n of clone.querySelectorAll("aside.notes, [data-notes], .speaker-notes, script")) n.remove();
    const slideHtml = `<!doctype html><html><head><meta charset="utf-8">${styles}<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;display:grid;place-items:center;}</style></head><body>${clone.outerHTML}</body></html>`;
    return {
      index: k + 1,
      title: (h && h.textContent ? h.textContent : "").trim() || TX("visual.dk.slide_n", { n: k + 1 }),
      notes,
      htmlDoc: typeof canvasDoc === "function" ? canvasDoc(slideHtml) : slideHtml,
      bullets: [...clone.querySelectorAll("li, p")].map(x => (x.textContent || "").trim()).filter(Boolean).slice(0, 6),
    };
  });
}

function dkNormalizeSlides(data, path, pc) {
  const raw = Array.isArray(data && data.slides) ? data.slides : [];
  return raw.map((s, k) => {
    const idx = Number(s.index) || (k + 1);
    const imgUrl = s.imageUrl || s.image || (s.hasImage ? `/api/deck/thumb?path=${enc(path)}&slide=${idx}` : "");
    const thumb = s.thumbUrl || s.thumb || imgUrl;
    return {
      index: idx,
      title: String(s.title || "").trim() || TX("visual.dk.slide_n", { n: idx }),
      subtitle: String(s.subtitle || "").trim(),
      bullets: Array.isArray(s.bullets) ? s.bullets.map(String) : Array.isArray(s.lines) ? s.lines.map(String) : [],
      body: String(s.body || s.text || "").trim(),
      notes: String(s.notes || s.speakerNotes || "").trim(),
      imageUrl: imgUrl,
      thumbUrl: thumb,
    };
  });
}

function dkOutlineNode(s) {
  return el("div", { class: "dk-outline" },
    el("div", { class: "dk-ol-num", text: `${s.index}` }),
    el("h3", { class: "dk-ol-title", text: s.title }),
    s.subtitle ? el("p", { class: "dk-ol-sub", text: s.subtitle }) : null,
    s.bullets && s.bullets.length ? el("ul", { class: "dk-ol-list" }, ...s.bullets.map(b => el("li", { text: b })))
      : s.body ? el("p", { class: "dk-ol-body", text: s.body }) : null);
}

function dkReviseSlide() {
  const s = DKV.slides[DKV.idx];
  if (!s || typeof pkAdd !== "function") return;
  if (typeof PICK !== "undefined" && PICK.length >= 10) { toast(TX("chat.picker.limit"), true); return; }
  const prefix = DKV.kind === "pptx" ? "pptx" : "deck";
  const tagText = `${prefix}:${DKV.name} slide:${s.index}`;
  pkAdd({
    id: `dk:${Math.random().toString(36).slice(2)}`,
    n: (typeof PICK !== "undefined" ? PICK.length : 0) + 1,
    tag: "slide",
    sel: tagText,
    text: `${tagText} · ${s.title}`,
    html: [s.title, ...(s.bullets || []).slice(0, 4)].filter(Boolean).join("\n").slice(0, 600),
    view: `${prefix}:${DKV.name}`,
    title: s.title,
    node: null, doc: null, frame: null, remote: true,
  });
  toast(TX("visual.dk.slide_picked", { n: s.index }));
  const input = $("#text");
  if (input && !input.disabled) input.focus({ preventScroll: true });
}

function dkSaveSpace(btn) {
  if (!DKV.path) return;
  return busy(btn, async () => {
    const endpoint = DKV.kind === "html" ? "/api/spaces/from-canvas" : "/api/spaces/from-report";
    const markdown = DKV.kind === "html" ? "" : DKV.slides.map(s => [
      `## ${s.index}. ${s.title}`,
      s.subtitle || "",
      ...(s.bullets || []).map(b => `- ${b}`),
      !(s.bullets && s.bullets.length) && s.body ? s.body : "",
      s.notes ? `> ${s.notes}` : "",
    ].filter(Boolean).join("\n")).join("\n\n");
    const r = await api(endpoint, "POST", { path: DKV.path, title: DKV.name, archetype: "deck", ...(markdown ? { markdown } : {}) });
    toast(TX("apps.canvas.saved_space", { title: r.meta.title }));
    if (typeof spOpenBeside === "function") spOpenBeside(r.meta.id);
    else { canvasClose(); go("space", r.meta.id); }
  });
}

function dkSlidePrintNode(s) {
  let content;
  if (s.htmlDoc) {
    content = el("iframe", { class: "dk-sframe", title: s.title, sandbox: "", srcdoc: s.htmlDoc });
  } else if (s.imageUrl) {
    const img = el("img", { class: "dk-simg", src: s.imageUrl, alt: s.title, draggable: "false" });
    img.addEventListener("error", () => img.replaceWith(dkOutlineNode(s)), { once: true });
    content = img;
  } else {
    content = dkOutlineNode(s);
  }
  return el("section", { class: "dk-print-slide" },
    el("div", { class: "dk-frame" }, content),
    DKV.notes && s.notes ? el("p", { class: "dk-print-notes", text: s.notes }) : null);
}

function dkPrint() {
  const pane = DKV.pane;
  let printAll = null;
  if (pane && DKV.slides.length) {
    for (const old of pane.querySelectorAll(".dk-print-all")) old.remove();
    printAll = el("div", { class: "dk-print-all" }, ...DKV.slides.map(dkSlidePrintNode));
    pane.append(printAll);
  }
  document.body.classList.add("rv-printing");
  let cleaned = false;
  const mq = typeof matchMedia === "function" ? matchMedia("print") : null;
  const onMq = ev => { if (!ev.matches) done(); };
  const done = () => {
    if (cleaned) return;
    cleaned = true;
    document.body.classList.remove("rv-printing");
    if (printAll) printAll.remove();
    removeEventListener("afterprint", done);
    if (mq && mq.removeEventListener) mq.removeEventListener("change", onMq);
  };
  addEventListener("afterprint", done, { once: true });
  if (mq && mq.addEventListener) mq.addEventListener("change", onMq);
  window.print();
}

function dkSyncCtx() {
  const s = DKV.slides[DKV.idx];
  visualSideSet({
    kind: "deck",
    path: DKV.path,
    title: DKV.name,
    slide: s ? s.index : 1,
    totalSlides: DKV.slides.length,
  });
}

async function deckViewerOpen(path, name, pc = "", opts = {}) {
  if (typeof current === "string" && current !== "chat") go("chat");
  const pane = canvasMount("deck");
  DKV.pane = pane;
  DKV.path = path;
  DKV.name = name || path.split("/").pop() || path;
  DKV.pc = pc || "";
  DKV.kind = opts.kind || (canvasIsHtml(DKV.name) ? "html" : "pptx");
  DKV.idx = Math.max(0, Number(opts.slide || 1) - 1);
  DKV.grid = false;
  DKV.notes = false;
  DKV.full = false;
  DKV.slides = [];

  const countBadge = el("span", { class: "dk-cnt" });
  const stage = el("div", { class: "dk-stage" });
  const notesBox = el("div", { class: "dk-notes", hidden: true });
  const strip = el("div", { class: "dk-strip" });
  const gridBox = el("div", { class: "dk-grid", hidden: true });
  const gridBtn = el("button", { class: "ib dk-tog", type: "button", title: TX("visual.dk.grid_hint"), "aria-label": TX("visual.dk.grid"), onclick: () => { DKV.grid = !DKV.grid; paint(); } }, icon("grid"));
  const notesBtn = el("button", { class: "ib dk-tog", type: "button", title: TX("visual.dk.notes_hint"), "aria-label": TX("visual.dk.notes"), onclick: () => { DKV.notes = !DKV.notes; paint(); } }, icon("notes"));
  const fullBtn = el("button", { class: "ib dk-tog", type: "button", title: TX("visual.dk.fullscreen"), "aria-label": TX("visual.dk.fullscreen"), onclick: () => { DKV.full = !DKV.full; pane.classList.toggle("dk-full", DKV.full); fullBtn.classList.toggle("on", DKV.full); } }, icon("expand"));
  const reviseBtn = el("button", { class: "btn tonal sm dk-revise", type: "button", onclick: dkReviseSlide }, icon("pick"), el("span", { text: TX("visual.dk.revise_slide") }));
  const spBtn = !DKV.pc ? el("button", { class: "ib", type: "button", title: TX("visual.dk.save_space"), "aria-label": TX("visual.dk.save_space"), onclick: ev => dkSaveSpace(ev.currentTarget) }, icon("spaces")) : null;
  const prBtn = el("button", { class: "ib", type: "button", title: TX("visual.rv.print"), "aria-label": TX("visual.rv.print"), onclick: dkPrint }, icon("print"));
  const dlBtn = el("a", { class: "ib", href: fileUrl(path, true, pc), download: DKV.name, title: TX("chat.att.download"), "aria-label": TX("chat.att.download") }, icon("download"));

  const buildHead = () => {
    DKV.narrow = narrowChat();
    return el("header", { class: "apps-hd dk-hd" },
      DKV.narrow ? el("button", { class: "ib", type: "button", "aria-label": TX("common.close"), onclick: canvasClose }, icon("back")) : null,
      el("span", { class: "cv-av app-av", "aria-hidden": "true" }, icon("slides")),
      el("div", { class: "apps-hb" }, el("h2", { class: "apps-n", text: DKV.name }), el("p", { class: "apps-p", title: path }, countBadge)),
      reviseBtn, gridBtn, notesBtn, fullBtn, prBtn, spBtn, dlBtn,
      DKV.narrow ? null : el("button", { class: "ib", type: "button", "aria-label": TX("common.close"), onclick: canvasClose }, icon("close")));
  };
  const syncHead = () => {
    const old = pane.querySelector(".dk-hd");
    const next = buildHead();
    if (old) old.replaceWith(next); else pane.prepend(next);
  };

  const body = el("div", { class: "dk-body" }, stage, gridBox, notesBox, strip);
  pane.append(buildHead(), body);

  DKV.resizeHandler = () => {
    if (DKV.path !== path || !pane.isConnected || pane.hidden) return;
    if (DKV.narrow !== narrowChat()) syncHead();
  };
  addEventListener("resize", DKV.resizeHandler);

  const step = delta => {
    if (!DKV.slides.length) return;
    DKV.idx = Math.max(0, Math.min(DKV.slides.length - 1, DKV.idx + delta));
    DKV.grid = false;
    paint();
  };

  let swX = 0, swY = 0;
  stage.addEventListener("pointerdown", ev => { swX = ev.clientX; swY = ev.clientY; });
  stage.addEventListener("pointerup", ev => {
    const dx = ev.clientX - swX, dy = ev.clientY - swY;
    if (Math.abs(dx) > 44 && Math.abs(dx) > Math.abs(dy) * 1.4) step(dx < 0 ? 1 : -1);
  });

  function paint() {
    const total = DKV.slides.length;
    if (!total) return;
    DKV.idx = Math.max(0, Math.min(total - 1, DKV.idx));
    const s = DKV.slides[DKV.idx];
    countBadge.textContent = TX("visual.dk.slide_pos", { i: s.index, n: total });
    gridBtn.classList.toggle("on", DKV.grid);
    notesBtn.classList.toggle("on", DKV.notes);
    stage.hidden = DKV.grid;
    gridBox.hidden = !DKV.grid;
    dkSyncCtx();

    if (DKV.grid) {
      clear(gridBox).append(...DKV.slides.map((sl, k) => el("button", {
        type: "button",
        class: `dk-gcard${k === DKV.idx ? " on" : ""}`,
        onclick: () => { DKV.idx = k; DKV.grid = false; paint(); },
      },
        el("div", { class: "dk-gthumb" },
          sl.thumbUrl ? el("img", { src: sl.thumbUrl, alt: sl.title, loading: "lazy" })
            : el("div", { class: "dk-gmini", text: sl.title })),
        el("div", { class: "dk-gcap" }, el("span", { class: "dk-gn", text: String(sl.index) }), el("span", { class: "dk-gt", text: sl.title })))));
    } else {
      let frameContent;
      if (s.htmlDoc) {
        frameContent = el("iframe", { class: "dk-sframe", title: s.title, sandbox: "", srcdoc: s.htmlDoc });
      } else if (s.imageUrl) {
        const img = el("img", { class: "dk-simg", src: s.imageUrl, alt: s.title, draggable: "false" });
        img.addEventListener("error", () => img.replaceWith(dkOutlineNode(s)), { once: true });
        frameContent = img;
      } else {
        frameContent = dkOutlineNode(s);
      }
      const prevBtn = total > 1 ? el("button", { class: "dk-nav prev", type: "button", disabled: DKV.idx === 0, "aria-label": TX("visual.dk.prev"), onclick: () => step(-1) }, icon("back")) : null;
      const nextBtn = total > 1 ? el("button", { class: "dk-nav next", type: "button", disabled: DKV.idx === total - 1, "aria-label": TX("visual.dk.next"), onclick: () => step(1) }, icon("chev")) : null;
      clear(stage).append(el("div", { class: "dk-frame" }, frameContent), prevBtn, nextBtn);
    }

    notesBox.hidden = !DKV.notes;
    if (DKV.notes) {
      clear(notesBox).append(
        el("div", { class: "dk-notes-hd", text: TX("visual.dk.notes") }),
        el("p", { class: "dk-notes-tx", text: s.notes || TX("visual.dk.no_notes") }));
    }

    clear(strip).append(...DKV.slides.map((sl, k) => el("button", {
      type: "button",
      class: `dk-th${k === DKV.idx ? " on" : ""}`,
      title: `${sl.index}. ${sl.title}`,
      onclick: () => { DKV.idx = k; DKV.grid = false; paint(); },
    },
      sl.thumbUrl ? el("img", { src: sl.thumbUrl, alt: "", loading: "lazy" })
        : el("span", { class: "dk-th-tx", text: sl.title }),
      el("span", { class: "dk-th-n", text: String(sl.index) }))));
    const curTh = strip.querySelector(".dk-th.on");
    if (curTh) curTh.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
  }

  DKV.keyHandler = ev => {
    if (DKV.path !== path || !pane.isConnected || pane.hidden) return;
    if (document.querySelector("dialog[open]:not([data-leaving])") || openMenu || typingIn()) return;
    if (ev.key === "ArrowLeft") { ev.preventDefault(); step(-1); }
    else if (ev.key === "ArrowRight") { ev.preventDefault(); step(1); }
    else if (ev.key === " ") { ev.preventDefault(); step(ev.shiftKey ? -1 : 1); }
    else if (ev.key === "g" || ev.key === "G") { ev.preventDefault(); DKV.grid = !DKV.grid; paint(); }
    else if (ev.key === "n" || ev.key === "N") { ev.preventDefault(); DKV.notes = !DKV.notes; paint(); }
    else if (ev.key === "Escape" && (DKV.grid || DKV.full)) {
      ev.preventDefault(); ev.stopImmediatePropagation();
      if (DKV.grid) { DKV.grid = false; paint(); }
      else { DKV.full = false; pane.classList.remove("dk-full"); fullBtn.classList.remove("on"); }
    }
  };
  addEventListener("keydown", DKV.keyHandler, true);

  clear(stage).append(el("div", { class: "rv-status", text: TX("common.loading") }));
  try {
    if (DKV.kind === "html") {
      const html = typeof opts.html === "string" ? opts.html : await api(canvasUrl(path), "GET", undefined, 0, false, { raw: "text" });
      if (DKV.path !== path) return;
      DKV.slides = dkParseHtmlSlides(html);
    } else {
      const data = await api(`/api/deck/preview?path=${enc(path)}`);
      if (DKV.path !== path) return;
      DKV.slides = dkNormalizeSlides(data, path, pc);
    }
    if (!DKV.slides.length) {
      clear(stage).append(el("div", { class: "rv-status", text: TX("visual.dk.empty") }));
      return;
    }
    paint();
  } catch (e) {
    if (DKV.path === path && stage.isConnected) {
      clear(stage).append(el("div", { class: "rv-pdf-fb" },
        el("p", { class: "sup", text: (e && e.message) || TX("chat.att.cant_open_short") }),
        el("a", { class: "btn tonal", href: fileUrl(path, true, pc), download: DKV.name }, TX("chat.att.download"))));
    }
  }
}
