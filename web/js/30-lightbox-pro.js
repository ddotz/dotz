const LBP = { dlg: null, blobs: [], metaCache: new Map() };

function lbpCleanupBlobs(deferMs = 0) {
  const old = LBP.blobs;
  LBP.blobs = [];
  if (!old.length) return;
  const revoke = () => { for (const u of old) URL.revokeObjectURL(u); };
  if (deferMs > 0) setTimeout(revoke, deferMs);
  else revoke();
}

function lbpSrcOf(item) {
  if (!item) return "";
  if (item.chartSvg) {
    const u = URL.createObjectURL(new Blob([item.chartSvg], { type: "image/svg+xml;charset=utf-8" }));
    LBP.blobs.push(u);
    return u;
  }
  if (item.raw) {
    const u = URL.createObjectURL(item.raw);
    LBP.blobs.push(u);
    return u;
  }
  if (item.url) return item.url;
  return item.path ? fileUrl(item.path, false, item.pc) : "";
}

function lbpThumbOf(item) {
  if (!item) return "";
  if (item.thumbUrl) return item.thumbUrl;
  if (item.url) return item.url;
  if (item.chartSvg || item.raw) return lbpSrcOf(item);
  return item.path ? thumbUrl(item.path, item.pc) : "";
}

async function lbpBlobToPng(blob) {
  if (!blob || blob.type === "image/png") return blob;
  if (typeof createImageBitmap !== "function") return blob;
  const bmp = await createImageBitmap(blob);
  try {
    const c = el("canvas", { width: String(bmp.width), height: String(bmp.height) });
    c.getContext("2d").drawImage(bmp, 0, 0);
    return await new Promise(res => c.toBlob(res, "image/png"));
  } finally {
    if (typeof bmp.close === "function") bmp.close();
  }
}

async function lbpCopyImage(imgEl, item) {
  try {
    if (!navigator.clipboard || typeof ClipboardItem === "undefined") throw new Error("no-clip");
    let blob = null;
    if (imgEl && imgEl.complete && imgEl.naturalWidth > 0) {
      const c = el("canvas", { width: String(imgEl.naturalWidth), height: String(imgEl.naturalHeight) });
      c.getContext("2d").drawImage(imgEl, 0, 0);
      blob = await new Promise(res => c.toBlob(res, "image/png"));
    }
    if (!blob && item && item.path) {
      blob = await api(fileUrl(item.path, false, item.pc), "GET", undefined, 0, false, { raw: "blob" });
    }
    if (!blob) throw new Error("no-blob");
    const pngBlob = await lbpBlobToPng(blob);
    if (!pngBlob) throw new Error("no-blob");
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
    toast(TX("visual.lb.copied"));
  } catch {
    toast(TX("visual.lb.copy_failed"), true);
  }
}

function lbpRevise(item, close) {
  if (!item || typeof pkAdd !== "function") return;
  if (typeof PICK !== "undefined" && PICK.length >= 10) { toast(TX("chat.picker.limit"), true); return; }
  const name = item.name || (item.path ? item.path.split("/").pop() : "image");
  const tag = item.isChart ? "chart" : "media";
  const label = item.isChart ? name : `[media:${name}]`;
  pkAdd({
    id: `lbp:${Math.random().toString(36).slice(2)}`,
    n: (typeof PICK !== "undefined" ? PICK.length : 0) + 1,
    tag,
    sel: label,
    text: label,
    html: item.chartSpec ? String(item.chartSpec).slice(0, 600) : String(item.path || name),
    view: item.isChart ? "chart" : `media:${name}`,
    title: name,
    node: null, doc: null, frame: null, remote: true,
  });
  close();
  toast(TX("visual.lb.revised"));
  const input = $("#text");
  if (input && !input.disabled) input.focus({ preventScroll: true });
}

async function lbpLoadMeta(item, imgEl, drawer) {
  if (!item || !drawer) return;
  const rows = [];
  const addRow = (k, v) => { if (v) rows.push(el("div", { class: "lbp-mrow" }, el("span", { class: "lbp-mk", text: k }), el("span", { class: "lbp-mv", text: v }))); };
  const name = item.name || (item.path ? item.path.split("/").pop() : "");
  addRow(TX("visual.lb.meta_file"), name);
  if (imgEl && imgEl.naturalWidth > 0) addRow(TX("visual.lb.meta_res"), `${imgEl.naturalWidth} × ${imgEl.naturalHeight}`);
  if (item.size) addRow(TX("visual.lb.meta_size"), fsize(item.size));
  const paint = (extra = []) => {
    clear(drawer).append(
      el("div", { class: "lbp-mhd" }, el("span", { text: TX("visual.lb.info") })),
      ...rows, ...extra,
      item.path ? pathCopy(item.path, "lb-p") : null);
  };
  paint();
  if (!item.path || item.pc) return;
  let info = LBP.metaCache.get(item.path);
  if (!info) {
    const [head, asset] = await Promise.all([
      api(fileUrl(item.path, false, item.pc), "HEAD", undefined, 0, false, { raw: "head" }).catch(err => { void err; return null; }),
      api(`/api/flow/asset?path=${enc(item.path)}`).catch(err => { void err; return null; }),
    ]);
    info = { len: head && head.len ? head.len : 0, asset };
    LBP.metaCache.set(item.path, info);
  }
  if (!drawer.isConnected) return;
  const extra = [];
  if (!item.size && info.len) extra.push(el("div", { class: "lbp-mrow" }, el("span", { class: "lbp-mk", text: TX("visual.lb.meta_size") }), el("span", { class: "lbp-mv", text: fsize(info.len) })));
  const a = info.asset && info.asset.asset ? info.asset.asset : info.asset;
  const prompt = a && (a.prompt || a.revisedPrompt || a.instruction);
  const model = a && (a.model || a.generator);
  if (model) extra.push(el("div", { class: "lbp-mrow" }, el("span", { class: "lbp-mk", text: TX("common.model") }), el("span", { class: "lbp-mv", text: String(model) })));
  if (prompt) extra.push(el("div", { class: "lbp-mprompt" }, el("span", { class: "lbp-mk", text: TX("visual.lb.meta_prompt") }), el("p", { class: "lbp-mp-tx", text: String(prompt) })));
  paint(extra);
}

function lbpCompareStage(items, idxA, idxB, mode, splitPct, onSplit, onPickA, onPickB) {
  const a = items[idxA], b = items[idxB], srcA = lbpSrcOf(a), srcB = lbpSrcOf(b);
  const pickBar = el("div", { class: "lbp-cpicks" },
    el("div", { class: "lbp-cpgrp" }, el("span", { class: "lbp-cplab", text: "A" }),
      ...items.map((it, k) => el("button", { type: "button", class: `lbp-cpbtn${k === idxA ? " on" : ""}`, text: String(k + 1), title: it.name, onclick: () => onPickA(k) }))),
    el("div", { class: "lbp-cpgrp" }, el("span", { class: "lbp-cplab", text: "B" }),
      ...items.map((it, k) => el("button", { type: "button", class: `lbp-cpbtn${k === idxB ? " on" : ""}`, text: String(k + 1), title: it.name, onclick: () => onPickB(k) }))));
  if (mode === "side") {
    const sidePane = (item, src, idx) => {
      const im = el("img", { src, alt: item.name || "", draggable: "false" });
      const err = el("div", { class: "lbp-err", role: "status", hidden: true }, el("span", { class: "lbp-err-t", text: TX("chat.att.cant_open") }));
      const fail = () => { im.hidden = true; err.hidden = false; };
      im.onerror = fail;
      if (!src) fail();
      return el("figure", { class: "lbp-side-pane" }, im, err, el("figcaption", { text: `#${idx + 1} · ${item.name || ""}` }));
    };
    return el("div", { class: "lbp-cmp lbp-cmp-side" }, pickBar,
      el("div", { class: "lbp-side-grid" }, sidePane(a, srcA, idxA), sidePane(b, srcB, idxB)));
  }
  const imgA = el("img", { class: "lbp-curtain-base", src: srcA, alt: a.name || "", draggable: "false" });
  const imgB = el("img", { src: srcB, alt: b.name || "", draggable: "false" });
  const over = el("div", { class: "lbp-curtain-over" }, imgB);
  const line = el("div", { class: "lbp-curtain-line" }, el("span", { class: "lbp-curtain-knob", "aria-hidden": "true" }));
  const applyPct = pct => {
    const p = Math.max(0, Math.min(100, pct));
    over.style.clipPath = `inset(0 ${100 - p}% 0 0)`;
    line.style.left = `${p}%`;
    onSplit(p);
  };
  const tagA = el("span", { class: "lbp-tag-a", text: `#${idxA + 1}` });
  const tagB = el("span", { class: "lbp-tag-b", text: `#${idxB + 1}` });
  const rng = el("input", { class: "lbp-range", type: "range", min: "0", max: "100", value: String(Math.round(splitPct)), "aria-label": TX("visual.lb.split_slider"), oninput: ev => applyPct(Number(ev.currentTarget.value)) });
  const errName = el("span", { class: "lbp-err-n" });
  const errBox = el("div", { class: "lbp-err", role: "status", hidden: true }, el("span", { class: "lbp-err-t", text: TX("chat.att.cant_open") }), errName);
  const stage = el("div", { class: "lbp-curtain" }, imgA, over, line, tagA, tagB, rng, errBox);
  const failed = [];
  let broken = false;
  const markErr = label => {
    if (label && !failed.includes(label)) failed.push(label);
    broken = true;
    imgA.hidden = true;
    over.hidden = true;
    line.hidden = true;
    tagA.hidden = true;
    tagB.hidden = true;
    rng.hidden = true;
    stage.classList.add("is-err");
    errName.textContent = failed.join(" · ");
    errName.hidden = !failed.length;
    errBox.hidden = false;
  };
  const labelA = `#${idxA + 1}${a.name ? ` ${a.name}` : ""}`;
  const labelB = `#${idxB + 1}${b.name ? ` ${b.name}` : ""}`;
  imgA.onerror = () => markErr(labelA);
  imgB.onerror = () => markErr(labelB);
  if (!srcA) markErr(labelA);
  if (!srcB) markErr(labelB);
  let dragging = false;
  const move = ev => {
    const r = stage.getBoundingClientRect();
    if (!r.width) return;
    const p = ((ev.clientX - r.left) / r.width) * 100;
    applyPct(p);
    rng.value = String(Math.round(Math.max(0, Math.min(100, p))));
  };
  stage.addEventListener("pointerdown", ev => { if (broken || ev.target.tagName === "INPUT") return; dragging = true; stage.setPointerCapture(ev.pointerId); move(ev); });
  stage.addEventListener("pointermove", ev => { if (dragging) move(ev); });
  stage.addEventListener("pointerup", () => { dragging = false; });
  stage.addEventListener("pointercancel", () => { dragging = false; });
  applyPct(splitPct);
  return el("div", { class: "lbp-cmp lbp-cmp-split" }, pickBar, stage);
}

function lightboxProOpen(items, start = 0, opts = null) {
  if (!Array.isArray(items) || !items.length) return;
  if (LBP.dlg && LBP.dlg.isConnected) LBP.dlg.close();
  const imgOnly = items.filter(f => !VID_RE.test(f.name || f.path || ""));
  const canCompare = imgOnly.length >= 2;
  let i = Math.max(0, Math.min(items.length - 1, start || 0));
  let mode = canCompare && opts && (opts.compare === "split" || opts.compare === "side") ? opts.compare : "single";
  let cmpA = 0, cmpB = Math.min(1, items.length - 1), splitPct = 50;
  let infoOpen = false, z = 1, x = 0, y = 0, pinch = null, drag = null, tapAt = 0;
  const pts = new Map();
  const h = dialog({ title: items[i].name || "", body: el("div"), onclose: () => {
    stopVid(); lbpCleanupBlobs(5000); img.removeAttribute("src");
    if (LBP.dlg === d) LBP.dlg = null;
  } });
  const d = h.node;
  LBP.dlg = d;
  d.className = "lbox lb-pro";
  d.setAttribute("aria-label", items[i].name || TX("base.chart.label"));
  if (d.getAnimations) for (const a of d.getAnimations()) a.finish();

  const title = el("span", { class: "lb-n" });
  const zoomLab = el("span", { class: "lbp-zlab", text: "100%" });
  const stageHost = el("div", { class: "lb-img", tabindex: "-1" });
  const img = el("img", { draggable: "false" });
  const vid = el("video", { class: "lb-vid", controls: true, playsinline: true, "webkit-playsinline": "", preload: "metadata", hidden: true });
  const drawer = el("aside", { class: "lbp-drawer", hidden: true });
  const strip = el("div", { class: "lbp-strip", hidden: items.length < 2 });
  const tab = el("a", { class: "lbp-act", target: "_blank", rel: "noopener", onclick: () => {
    const u = tab.getAttribute("href") || "";
    const k = LBP.blobs.indexOf(u);
    if (k >= 0) { LBP.blobs.splice(k, 1); setTimeout(() => URL.revokeObjectURL(u), 5000); }
  } }, TX("chat.att.new_tab"));
  const dl = el("a", { class: "lbp-act" }, TX("chat.att.download"));

  const stopVid = () => { vid.pause(); vid.removeAttribute("src"); vid.load(); };
  const zoom = (nz, nx = 0, ny = 0) => {
    z = Math.max(1, Math.min(5, nz));
    x = z > 1 ? nx : 0; y = z > 1 ? ny : 0;
    img.style.transform = z > 1 ? `translate(${x}px, ${y}px) scale(${z})` : "";
    stageHost.classList.toggle("zoomed", z > 1);
    zoomLab.textContent = `${Math.round(z * 100)}%`;
  };
  const cmpBtn = canCompare ? el("button", { class: "lbp-act", type: "button", title: TX("visual.lb.compare_hint"), onclick: () => { mode = mode === "single" ? "split" : mode === "split" ? "side" : "single"; paint(); } }, icon("compare"), el("span", { class: "lbp-bt" })) : null;
  const infoBtn = el("button", { class: "lbp-act", type: "button", title: TX("visual.lb.info_hint"), "aria-label": TX("visual.lb.info"), onclick: () => { infoOpen = !infoOpen; drawer.hidden = !infoOpen; infoBtn.classList.toggle("on", infoOpen); if (infoOpen) lbpLoadMeta(items[i], img, drawer); } }, icon("info"));
  const copyBtn = el("button", { class: "lbp-act", type: "button", title: TX("visual.lb.copy_img"), "aria-label": TX("visual.lb.copy_img"), onclick: () => lbpCopyImage(img, items[i]) }, icon("copy"));
  const reviseBtn = el("button", { class: "lbp-act pri", type: "button", onclick: () => lbpRevise(items[i], () => d.close()) }, icon("pick"), el("span", { text: TX("visual.lb.revise") }));
  const editBtn = el("button", { class: "lb-edit lbp-act", type: "button", text: TX("chat.att.edit"), onclick: () => { const cur = items[i]; d.close(); if (cur && cur.path) openFlowDirector(cur.path, cur.name, cur.pc); } });
  const zoomOutBtn = el("button", { class: "lbp-act lbp-ic", type: "button", "aria-label": TX("visual.lb.zoom_out"), onclick: () => zoom(z - 0.5, x, y) }, icon("zoomOut"));
  const zoomInBtn = el("button", { class: "lbp-act lbp-ic", type: "button", "aria-label": TX("visual.lb.zoom_in"), onclick: () => zoom(z + 0.5, x, y) }, icon("zoomIn"));
  const zoomResetBtn = el("button", { class: "lbp-act lbp-zbtn", type: "button", title: TX("visual.lb.zoom_reset"), onclick: () => zoom(1) }, zoomLab);

  const navBtns = items.length > 1 ? [
    el("button", { class: "lb-nav prev", type: "button", "data-k": "prev", "aria-label": TX("chat.att.prev"), onclick: () => { i = (i - 1 + items.length) % items.length; paint(); } }, icon("back")),
    el("button", { class: "lb-nav next", type: "button", "data-k": "next", "aria-label": TX("chat.att.next"), onclick: () => { i = (i + 1) % items.length; paint(); } }, icon("chev")),
  ] : [];

  function paintStrip() {
    if (items.length < 2) return;
    clear(strip).append(...items.map((it, k) => {
      const on = mode === "single" ? k === i : k === cmpA || k === cmpB;
      const th = el("span", { class: "lbp-th-bg" });
      if (!VID_RE.test(it.name || it.path || "")) th.style.backgroundImage = `url("${lbpThumbOf(it).replace(/"/g, '\\"')}")`;
      return el("button", { type: "button", class: `lbp-th${on ? " on" : ""}`, "aria-label": `${k + 1} · ${it.name || ""}`, onclick: () => { if (mode === "single") { i = k; paint(); } else { cmpB = k === cmpA ? cmpB : k; paint(); } } }, th, el("span", { class: "lbp-th-n", text: String(k + 1) }));
    }));
  }

  function paint() {
    const f = items[i], isVid = VID_RE.test(f.name || f.path || "");
    stopVid();
    lbpCleanupBlobs();
    const src = lbpSrcOf(f);
    if (cmpBtn) {
      cmpBtn.classList.toggle("on", mode !== "single");
      cmpBtn.querySelector(".lbp-bt").textContent = mode === "split" ? TX("visual.lb.side_by_side") : mode === "side" ? TX("visual.lb.single") : TX("visual.lb.compare");
    }
    title.textContent = mode !== "single" ? TX("visual.lb.compare_title", { a: cmpA + 1, b: cmpB + 1 }) : items.length > 1 ? `${f.name || ""} · ${i + 1}/${items.length}` : f.name || "";
    editBtn.hidden = !f.path || mode !== "single";
    copyBtn.hidden = isVid || mode !== "single";
    zoomOutBtn.hidden = zoomInBtn.hidden = zoomResetBtn.hidden = isVid || mode !== "single";
    tab.hidden = !src || mode !== "single";
    dl.hidden = !src || mode !== "single";
    if (src) {
      tab.href = src;
      dl.href = f.path ? fileUrl(f.path, true, f.pc) : src;
      dl.download = f.chartSvg
        ? (f.name ? (/\.svg$/i.test(f.name) ? f.name : `${f.name}.svg`) : "chart.svg")
        : (f.name || (f.path ? f.path.split("/").pop() : "") || "image");
    }
    if (mode !== "single" && canCompare) {
      clear(stageHost).append(lbpCompareStage(items, cmpA, cmpB, mode, splitPct, p => { splitPct = p; }, k => { cmpA = k; paint(); }, k => { cmpB = k; paint(); }));
    } else {
      clear(stageHost).append(img, vid, ...navBtns);
      if (isVid) {
        img.hidden = true; img.removeAttribute("src"); vid.hidden = false; vid.src = src;
        const onPlayErr = err => { if (err && err.name !== "NotAllowedError" && err.name !== "AbortError") console.warn(err); };
        try { const p = vid.play(); if (p && typeof p.catch === "function") p.catch(onPlayErr); } catch (err) { onPlayErr(err); }
      } else {
        vid.hidden = true; img.hidden = false; img.src = src; img.alt = f.name || "";
        img.onload = () => { if (infoOpen) lbpLoadMeta(f, img, drawer); };
      }
      zoom(1);
    }
    if (infoOpen) lbpLoadMeta(f, img, drawer);
    paintStrip();
  }

  stageHost.addEventListener("click", ev => { if (ev.target === stageHost && mode === "single") d.close(); });
  stageHost.addEventListener("wheel", ev => {
    if (mode !== "single" || img.hidden) return;
    if (!ev.ctrlKey && !ev.metaKey && z === 1) return;
    ev.preventDefault();
    zoom(z + (ev.deltaY < 0 ? 0.35 : -0.35), x, y);
  }, { passive: false });

  const gap = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  img.addEventListener("pointerdown", ev => {
    img.setPointerCapture(ev.pointerId);
    pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pts.size === 2) { pinch = { d: gap(), z }; drag = null; } else drag = { x: ev.clientX, y: ev.clientY, ox: x, oy: y };
  });
  img.addEventListener("pointermove", ev => {
    if (!pts.has(ev.pointerId)) return;
    pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pinch && pts.size === 2) zoom(pinch.z * gap() / pinch.d, x, y);
    else if (drag && z > 1) zoom(z, drag.ox + ev.clientX - drag.x, drag.oy + ev.clientY - drag.y);
  });
  const lift = ev => {
    if (!pts.delete(ev.pointerId)) return;
    pinch = null;
    if (!drag) return;
    const dx = ev.clientX - drag.x, still = Math.abs(dx) < 8 && Math.abs(ev.clientY - drag.y) < 8;
    drag = null;
    if (z === 1 && items.length > 1 && Math.abs(dx) > 48) { i = (i + (dx < 0 ? 1 : -1) + items.length) % items.length; paint(); return; }
    if (!still || ev.pointerType === "mouse") return;
    if (ev.timeStamp - tapAt < 300) { zoom(z > 1 ? 1 : 2.5); tapAt = 0; } else tapAt = ev.timeStamp;
  };
  img.addEventListener("pointerup", lift);
  img.addEventListener("pointercancel", lift);
  img.addEventListener("dblclick", () => zoom(z > 1 ? 1 : 2.5));

  d.addEventListener("keydown", ev => {
    if (ev.key === "ArrowLeft" && items.length > 1 && mode === "single") { ev.preventDefault(); i = (i - 1 + items.length) % items.length; paint(); }
    else if (ev.key === "ArrowRight" && items.length > 1 && mode === "single") { ev.preventDefault(); i = (i + 1) % items.length; paint(); }
    else if (/^[1-9]$/.test(ev.key) && Number(ev.key) <= items.length) { ev.preventDefault(); i = Number(ev.key) - 1; mode = "single"; paint(); }
    else if ((ev.key === "c" || ev.key === "C") && canCompare) { ev.preventDefault(); mode = mode === "single" ? "split" : mode === "split" ? "side" : "single"; paint(); }
    else if (ev.key === "i" || ev.key === "I") { ev.preventDefault(); infoBtn.click(); }
    else if ((ev.key === "+" || ev.key === "=") && mode === "single") { ev.preventDefault(); zoom(z + 0.5, x, y); }
    else if (ev.key === "-" && mode === "single") { ev.preventDefault(); zoom(z - 0.5, x, y); }
    else if (ev.key === "0" && mode === "single") { ev.preventDefault(); zoom(1); }
  });

  const bar = el("div", { class: "lb-bar" },
    title,
    el("div", { class: "lbp-acts" }, cmpBtn, zoomOutBtn, zoomResetBtn, zoomInBtn, copyBtn, infoBtn, reviseBtn, editBtn, tab, dl),
    el("button", { class: "x", type: "button", "aria-label": TX("common.close"), onclick: () => d.close() }, icon("close")));
  const body = el("div", { class: "lbp-body" }, stageHost, drawer);
  clear(d).append(el("div", { class: "lb-in lbp-in" }, bar, body, strip));
  paint();
  stageHost.focus({ preventScroll: true });
}
