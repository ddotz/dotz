const RPV = { path: "", name: "", pc: "", kind: "", text: "", tocOpen: false, pdfMode: "", scrollEl: null, activeSec: "", narrow: null, resizeHandler: null };

function reportViewerReset() {
  if (RPV.resizeHandler) { removeEventListener("resize", RPV.resizeHandler); RPV.resizeHandler = null; }
  RPV.path = ""; RPV.name = ""; RPV.pc = ""; RPV.kind = ""; RPV.text = ""; RPV.tocOpen = false; RPV.pdfMode = ""; RPV.scrollEl = null; RPV.activeSec = ""; RPV.narrow = null;
}

function rvSaveSpace(btn) {
  if (!RPV.path || RPV.kind === "pdf") return;
  return busy(btn, async () => {
    const r = await api("/api/spaces/from-report", "POST", { path: RPV.path, title: RPV.name, ...(RPV.text ? { markdown: RPV.text } : {}) });
    toast(TX("apps.canvas.saved_space", { title: r.meta.title }));
    if (typeof spOpenBeside === "function") spOpenBeside(r.meta.id);
    else { canvasClose(); go("space", r.meta.id); }
  });
}

function rvPrint() {
  if (RPV.kind === "pdf") {
    const frame = document.querySelector("#canvas .rv-pdf-frame");
    if (frame && frame.contentWindow) {
      try {
        frame.contentWindow.focus();
        frame.contentWindow.print();
        return;
      } catch (err) {
        void err;
      }
    }
    if (RPV.pdfMode === "native") {
      window.open(fileUrl(RPV.path, false, RPV.pc), "_blank", "noopener");
      return;
    }
  }
  document.body.classList.add("rv-printing");
  let cleaned = false;
  const mq = typeof matchMedia === "function" ? matchMedia("print") : null;
  const onMq = ev => { if (!ev.matches) done(); };
  const done = () => {
    if (cleaned) return;
    cleaned = true;
    document.body.classList.remove("rv-printing");
    removeEventListener("afterprint", done);
    if (mq && mq.removeEventListener) mq.removeEventListener("change", onMq);
  };
  addEventListener("afterprint", done, { once: true });
  if (mq && mq.addEventListener) mq.addEventListener("change", onMq);
  window.print();
}

function rvPickSection(heading, excerpt) {
  if (typeof pkAdd !== "function") return;
  if (typeof PICK !== "undefined" && PICK.length >= 10) { toast(TX("chat.picker.limit"), true); return; }
  const label = `${RPV.name} · ${heading}`;
  pkAdd({
    id: `rv:${Math.random().toString(36).slice(2)}`,
    n: (typeof PICK !== "undefined" ? PICK.length : 0) + 1,
    tag: "section",
    sel: heading,
    text: label,
    html: String(excerpt || heading).slice(0, 600),
    view: `report:${RPV.name}`,
    title: heading,
    node: null, doc: null, frame: null, remote: true,
  });
  visualSideSet({ kind: RPV.kind === "pdf" ? "pdf" : "report", path: RPV.path, title: RPV.name, section: heading });
  toast(TX("visual.rv.section_picked"));
  const input = $("#text");
  if (input && !input.disabled) input.focus({ preventScroll: true });
}

function rvBuildHead(pane, hasToc, onToggleToc, extraBtns = []) {
  const narrow = narrowChat();
  RPV.narrow = narrow;
  const tocBtn = hasToc ? el("button", {
    class: `ib rv-toc-tog${RPV.tocOpen ? " on" : ""}`,
    type: "button",
    "aria-label": TX("visual.rv.toc"),
    title: TX("visual.rv.toc"),
    onclick: onToggleToc,
  }, icon("list")) : null;
  const isPdf = RPV.kind === "pdf";
  const spBtn = !RPV.pc && !isPdf ? el("button", {
    class: "ib",
    type: "button",
    "aria-label": TX("visual.rv.save_space"),
    title: TX("visual.rv.save_space"),
    onclick: ev => rvSaveSpace(ev.currentTarget),
  }, icon("spaces")) : null;
  const prBtn = el("button", {
    class: "ib",
    type: "button",
    "aria-label": TX("visual.rv.print"),
    title: TX("visual.rv.print"),
    onclick: rvPrint,
  }, icon("print"));
  const dlBtn = el("a", {
    class: "ib",
    href: fileUrl(RPV.path, true, RPV.pc),
    download: RPV.name,
    "aria-label": TX("chat.att.download"),
    title: TX("chat.att.download"),
  }, icon("download"));
  return el("header", { class: "apps-hd rv-hd" },
    narrow ? el("button", { class: "ib", type: "button", "aria-label": TX("common.close"), title: TX("common.close"), onclick: canvasClose }, icon("back")) : null,
    el("span", { class: "cv-av app-av", "aria-hidden": "true" }, icon("file")),
    el("div", { class: "apps-hb" },
      el("h2", { class: "apps-n", text: RPV.name }),
      el("p", { class: "apps-p", title: RPV.path, text: RPV.kind === "pdf" ? TX("visual.rv.pdf_label") : TX("visual.rv.report_label") })),
    tocBtn, ...extraBtns, prBtn, spBtn, dlBtn,
    narrow ? null : el("button", { class: "ib", type: "button", "aria-label": TX("common.close"), title: TX("common.close"), onclick: canvasClose }, icon("close")));
}

function rvEnhanceMd(article, tocList) {
  const headings = [...article.querySelectorAll("h1, h2, h3, p.h")];
  const entries = [];
  headings.forEach((h, idx) => {
    const title = (h.textContent || "").trim();
    if (!title) return;
    const id = `rv-sec-${idx}`;
    h.id = id;
    h.classList.add("rv-h");
    const level = h.tagName === "H1" ? 1 : h.tagName === "H2" || h.tagName === "P" ? 2 : 3;
    const next = h.nextElementSibling;
    const excerpt = next ? (next.textContent || "").trim().slice(0, 240) : "";
    const pickBtn = el("button", {
      class: "rv-pick-btn",
      type: "button",
      title: TX("visual.rv.pick_section"),
      "aria-label": TX("visual.rv.pick_section"),
      onclick: ev => { ev.stopPropagation(); rvPickSection(title, excerpt); },
    }, icon("pick"), el("span", { text: TX("visual.rv.revise_short") }));
    h.append(pickBtn);
    entries.push({ id, title, level, node: h });
  });
  const imgs = [...article.querySelectorAll("img")].filter(im => !im.closest(".ans-chart"));
  if (imgs.length) {
    const items = imgs.map((im, k) => ({ path: "", name: im.alt || `${RPV.name}-${k + 1}`, raw: null, src: im.getAttribute("src") || "" }));
    imgs.forEach((im, k) => {
      im.classList.add("rv-img");
      im.addEventListener("click", () => {
        if (typeof lightboxProOpen === "function") {
          const list = items.map(x => {
            const p = x.src.startsWith("/api/file?path=") ? decodeURIComponent(x.src.slice(15).split("&")[0]) : "";
            const base = p ? p.split("/").pop() : "";
            return { name: base || x.name, path: p, pc: RPV.pc };
          });
          if (list[k].path) lightboxProOpen(list, k);
        }
      });
    });
  }
  clear(tocList).append(
    el("div", { class: "rv-toc-hd", text: TX("visual.rv.toc") }),
    ...entries.map(en => el("button", {
      type: "button",
      class: `rv-toc-i lv-${en.level}`,
      "data-sec": en.id,
      text: en.title,
      onclick: () => {
        en.node.scrollIntoView({ behavior: "smooth", block: "start" });
        visualSideSet({ kind: "report", path: RPV.path, title: RPV.name, section: en.title });
      },
    })));
  return entries;
}

function rvBindScrollSpy(scroller, entries, tocList) {
  if (!entries.length) return;
  let raf = 0;
  const sync = () => {
    raf = 0;
    const top = scroller.getBoundingClientRect().top + 48;
    let cur = entries[0];
    for (const en of entries) {
      if (en.node.getBoundingClientRect().top <= top) cur = en;
      else break;
    }
    if (!cur || RPV.activeSec === cur.id) return;
    RPV.activeSec = cur.id;
    for (const b of tocList.querySelectorAll(".rv-toc-i")) b.classList.toggle("on", b.dataset.sec === cur.id);
  };
  scroller.addEventListener("scroll", () => { if (!raf) raf = requestAnimationFrame(sync); }, { passive: true });
  sync();
}

async function rvRenderPdfPages(host, path, name, pc) {
  clear(host).append(el("div", { class: "rv-status", text: TX("common.loading") }));
  try {
    const r = await api(`/api/doc/pages?path=${enc(path)}`);
    const pages = Array.isArray(r && r.pages) ? r.pages : [];
    if (!pages.length) throw new Error("empty");
    const items = pages.map((p, k) => ({
      path: typeof p === "string" ? "" : (p.path || ""),
      name: `${name} · ${TX("visual.rv.page_n", { n: k + 1 })}`,
      url: typeof p === "string" ? p : (p.url || (p.path ? fileUrl(p.path, false, pc) : "")),
      thumbUrl: typeof p === "string" ? p : (p.thumbUrl || p.url || ""),
    }));
    const list = el("div", { class: "rv-pdf-pages" }, ...items.map((it, k) => el("figure", { class: "rv-pdf-pg" },
      el("img", {
        src: it.url,
        alt: it.name,
        loading: k < 2 ? "eager" : "lazy",
        decoding: "async",
        onclick: () => { if ((it.url || it.path) && typeof lightboxProOpen === "function") lightboxProOpen(items, k); },
      }),
      el("figcaption", { class: "rv-pdf-cap", text: `${k + 1} / ${items.length}` }))));
    clear(host).append(list);
  } catch {
    clear(host).append(el("div", { class: "rv-pdf-fb" },
      el("p", { class: "sup", text: TX("visual.rv.pdf_fallback") }),
      el("div", { class: "rv-pdf-acts" },
        el("a", { class: "btn tonal", href: fileUrl(path, false, pc), target: "_blank", rel: "noopener" }, TX("chat.att.new_tab")),
        el("a", { class: "btn", href: fileUrl(path, true, pc), download: name }, TX("chat.att.download")))));
  }
}

async function reportViewerOpen(path, name, pc = "", opts = {}) {
  if (typeof current === "string" && current !== "chat") go("chat");
  const pane = canvasMount("report");
  const kind = opts.kind || (PDF_RE.test(name || path) ? "pdf" : "md");
  RPV.path = path;
  RPV.name = name || path.split("/").pop() || path;
  RPV.pc = pc || "";
  RPV.kind = kind;
  RPV.tocOpen = !narrowChat();
  RPV.activeSec = "";
  visualSideSet({ kind: kind === "pdf" ? "pdf" : "report", path, title: RPV.name });

  if (kind === "pdf") {
    const preferPages = matchMedia("(pointer: coarse)").matches || narrowChat();
    RPV.pdfMode = preferPages ? "pages" : "native";
    const body = el("div", { class: "rv-body rv-pdf-body" });
    const switchBtn = !RPV.pc ? el("button", {
      class: "btn tonal sm",
      type: "button",
      text: RPV.pdfMode === "native" ? TX("visual.rv.pdf_pages") : TX("visual.rv.pdf_native"),
      onclick: () => {
        RPV.pdfMode = RPV.pdfMode === "native" ? "pages" : "native";
        switchBtn.textContent = RPV.pdfMode === "native" ? TX("visual.rv.pdf_pages") : TX("visual.rv.pdf_native");
        paintPdf();
      },
    }) : null;
    const paintPdf = () => {
      if (RPV.pdfMode === "native") {
        clear(body).append(el("iframe", { class: "rv-pdf-frame", title: RPV.name, src: fileUrl(path, false, pc) }));
      } else {
        rvRenderPdfPages(body, path, RPV.name, pc);
      }
    };
    const syncPdfHead = () => {
      const old = pane.querySelector(".rv-hd");
      const next = rvBuildHead(pane, false, null, [switchBtn].filter(Boolean));
      if (old) old.replaceWith(next); else pane.prepend(next);
    };
    pane.append(rvBuildHead(pane, false, null, [switchBtn].filter(Boolean)), body);
    RPV.resizeHandler = () => {
      if (RPV.path !== path || !pane.isConnected || pane.hidden) return;
      if (RPV.narrow !== narrowChat()) syncPdfHead();
    };
    addEventListener("resize", RPV.resizeHandler);
    paintPdf();
    return;
  }

  let hasEntries = true;
  const toc = el("nav", { class: "rv-toc", "aria-label": TX("visual.rv.toc") });
  const scroller = el("div", { class: "rv-scroll" }, el("div", { class: "rv-status", text: TX("common.loading") }));
  const wrap = el("div", { class: `rv-wrap${RPV.tocOpen ? " toc-on" : ""}` }, toc, scroller);
  const toggleToc = () => {
    RPV.tocOpen = !RPV.tocOpen;
    wrap.classList.toggle("toc-on", RPV.tocOpen);
    const btn = pane.querySelector(".rv-toc-tog");
    if (btn) btn.classList.toggle("on", RPV.tocOpen);
  };
  const syncMdHead = () => {
    const old = pane.querySelector(".rv-hd");
    const next = rvBuildHead(pane, hasEntries, toggleToc);
    if (old) old.replaceWith(next); else pane.prepend(next);
  };
  pane.append(rvBuildHead(pane, true, toggleToc), wrap);
  RPV.scrollEl = scroller;
  RPV.resizeHandler = () => {
    if (RPV.path !== path || !pane.isConnected || pane.hidden) return;
    if (RPV.narrow !== narrowChat()) syncMdHead();
  };
  addEventListener("resize", RPV.resizeHandler);

  try {
    let text = typeof opts.text === "string" ? opts.text : await api(fileUrl(path, false, pc), "GET", undefined, 0, false, { raw: "text" });
    if (RPV.path !== path || !scroller.isConnected) return;
    const cut = opts.cut || text.length > 200000;
    if (text.length > 200000) text = text.slice(0, 200000);
    RPV.text = text;
    const article = el("article", { class: "rv-article" },
      answerNode(text, { cls: "md rv-md", lead: false }),
      cut ? el("p", { class: "tv-st", text: TX("chat.att.cut") }) : null);
    clear(scroller).append(article);
    const entries = rvEnhanceMd(article, toc);
    if (!entries.length) {
      hasEntries = false;
      toc.hidden = true;
      wrap.classList.remove("toc-on");
      const btn = pane.querySelector(".rv-toc-tog");
      if (btn) btn.hidden = true;
    } else {
      rvBindScrollSpy(scroller, entries, toc);
    }
  } catch (e) {
    if (RPV.path === path && scroller.isConnected) {
      clear(scroller).append(el("div", { class: "rv-status", text: (e && e.message) || TX("chat.att.cant_open_short") }));
    }
  }
}
