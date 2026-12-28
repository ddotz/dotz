const FLOW_DIR = {
  open: false,
  path: "",
  name: "",
  pc: "",
  isVideo: false,
  mode: "box",
  meta: null,
  asset: null,
  versions: [],
  comparing: false,
  frameSec: null,
  narrow: null,
  draw: null,
  drag: null,
  selectedObj: null,
  enteringObj: false,
  upserting: false,
  untrack: null,
  ro: null,
  mediaSrc: "",
  refs: null,
};

function flowDirFitMedia() {
  if (!FLOW_DIR.open || !FLOW_DIR.refs) return false;
  const { stage, mediaBox, media } = FLOW_DIR.refs;
  return flowDirFitMediaBox(stage, mediaBox, media);
}

function flowDirUntrack() {
  if (typeof FLOW_DIR.untrack === "function") {
    const fn = FLOW_DIR.untrack;
    FLOW_DIR.untrack = null;
    fn();
  }
}

function flowDirView() {
  if (FLOW_DIR.meta && FLOW_DIR.meta.flow && FLOW_DIR.asset && FLOW_DIR.asset.assetId) {
    return `flow:${FLOW_DIR.meta.projectId}/${FLOW_DIR.asset.assetId}`;
  }
  return `media:${FLOW_DIR.name}`;
}

function flowDirActivePicks() {
  return PICK.filter(p => p && p.fd && p.fd.path === FLOW_DIR.path);
}

function flowDirAssetObjects() {
  return flowDirNormalizeObjects(FLOW_DIR.asset && FLOW_DIR.asset.objects);
}

function flowDirFindObjPick(objId, fallbackName) {
  return PICK.find(p => p && p.fd && p.fd.path === FLOW_DIR.path && flowDirPickMatchesObj(p.fd, objId, fallbackName)) || null;
}

function flowDirStopVideo() {
  const vid = FLOW_DIR.refs && FLOW_DIR.refs.video;
  if (!vid) return;
  try { vid.pause(); } catch { return; }
  vid.removeAttribute("src");
  try { vid.load(); } catch { return; }
}

function flowDirPreview() {
  if (!FLOW_DIR.refs || !FLOW_DIR.refs.svg) return;
  const old = FLOW_DIR.refs.svg.querySelector(".fd-preview");
  if (old) old.remove();
  if (!FLOW_DIR.draw) return;
  if (FLOW_DIR.draw.mode === "box") {
    const [sx, sy] = FLOW_DIR.draw.start, [cx, cy] = FLOW_DIR.draw.cur;
    const x = Math.min(sx, cx), y = Math.min(sy, cy), w = Math.abs(cx - sx), h = Math.abs(cy - sy);
    FLOW_DIR.refs.svg.append(flowDirSvg("rect", { class: "fd-shape fd-preview", x, y, width: w, height: h }));
  } else if (FLOW_DIR.draw.pts.length >= 2) {
    const points = FLOW_DIR.draw.pts.map(p => `${p[0]},${p[1]}`).join(" ");
    FLOW_DIR.refs.svg.append(flowDirSvg("polyline", { class: "fd-shape fd-preview", points }));
  }
}

function flowDirCommit(shape) {
  if (PICK.length >= 10) { toast(TX("chat.picker.limit"), true); return; }
  const view = flowDirView();
  const n = PICK.length + 1;
  const baseSel = shape.mode === "box"
    ? `bbox=${shape.bbox.join(",")}`
    : `polygon=${shape.polygon.map(p => `${p[0]},${p[1]}`).join(";")}`;
  const sel = FLOW_DIR.frameSec != null ? `${baseSel} frame=${FLOW_DIR.frameSec}s` : baseSel;
  const text = FLOW_DIR.frameSec != null
    ? TX("chat.fd.region_frame", { n, sec: FLOW_DIR.frameSec })
    : shape.mode === "box"
      ? TX("chat.fd.region_box", { n })
      : TX("chat.fd.region_lasso", { n });
  const payload = {
    path: FLOW_DIR.path,
    ...(FLOW_DIR.meta && FLOW_DIR.meta.flow && FLOW_DIR.asset ? { projectId: FLOW_DIR.meta.projectId, assetId: FLOW_DIR.asset.assetId, version: FLOW_DIR.asset.version } : {}),
    mode: shape.mode,
    bbox: shape.bbox,
    ...(shape.polygon ? { polygon: shape.polygon } : {}),
    ...(FLOW_DIR.frameSec != null ? { frameSec: FLOW_DIR.frameSec } : {}),
  };
  pkAdd({
    id: `fd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    n,
    tag: "region",
    sel,
    text,
    html: JSON.stringify(payload).slice(0, 600),
    view,
    title: FLOW_DIR.name,
    node: null,
    doc: null,
    frame: null,
    remote: true,
    fd: { path: FLOW_DIR.path, view, mode: shape.mode, bbox: shape.bbox, polygon: shape.polygon || null, frameSec: FLOW_DIR.frameSec },
  });
}

function flowDirUpsertObjPick(selObj) {
  if (!selObj) return;
  const existing = flowDirFindObjPick(selObj.id, selObj.name);
  if (!existing && PICK.length >= 10) { toast(TX("chat.picker.limit"), true); return; }
  const view = flowDirView();
  const flowMeta = FLOW_DIR.meta && FLOW_DIR.meta.flow && FLOW_DIR.asset
    ? { projectId: FLOW_DIR.meta.projectId, assetId: FLOW_DIR.asset.assetId, version: FLOW_DIR.asset.version }
    : null;
  const spec = flowDirObjPickSpec(selObj, { path: FLOW_DIR.path, view, frameSec: FLOW_DIR.frameSec, flowMeta });
  FLOW_DIR.upserting = true;
  try {
    if (existing) {
      existing.tag = spec.tag;
      existing.sel = spec.sel;
      existing.text = spec.text;
      existing.html = spec.html;
      existing.fd = spec.fd;
      renderPicks();
    } else {
      pkAdd({
        id: `fd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        n: PICK.length + 1,
        tag: spec.tag,
        sel: spec.sel,
        text: spec.text,
        html: spec.html,
        view,
        title: FLOW_DIR.name,
        node: null,
        doc: null,
        frame: null,
        remote: true,
        fd: spec.fd,
      });
    }
  } finally {
    FLOW_DIR.upserting = false;
  }
}

function flowDirSelectObject(objId, fallbackName) {
  if (!objId && !fallbackName) return;
  const objs = flowDirAssetObjects();
  const obj = objId ? objs.find(o => o.objId === objId) : objs.find(o => o.name === fallbackName);
  if (!obj) return;
  const existing = flowDirFindObjPick(obj.objId, obj.name);
  if (!existing && PICK.length >= 10) { toast(TX("chat.picker.limit"), true); return; }
  const prevId = FLOW_DIR.selectedObj ? FLOW_DIR.selectedObj.id : "";
  const dstBbox = existing && existing.fd && Array.isArray(existing.fd.dstBbox) ? [...existing.fd.dstBbox] : [...obj.bbox];
  FLOW_DIR.selectedObj = {
    id: obj.objId,
    name: obj.name,
    srcBbox: [...obj.bbox],
    dstBbox,
    deleted: !!(existing && existing.fd && existing.fd.mode === "delete"),
  };
  FLOW_DIR.enteringObj = prevId !== obj.objId;
  flowDirUpsertObjPick(FLOW_DIR.selectedObj);
}

function flowDirApplyDrag(pt) {
  if (!FLOW_DIR.drag || FLOW_DIR.drag.kind === "toggle" || !FLOW_DIR.selectedObj || !FLOW_DIR.refs) return;
  const d = FLOW_DIR.drag;
  if (Math.abs(pt[0] - d.startPt[0]) >= 2 || Math.abs(pt[1] - d.startPt[1]) >= 2) d.moved = true;
  if (!d.moved) return;
  FLOW_DIR.selectedObj.deleted = false;
  FLOW_DIR.selectedObj.dstBbox = d.kind === "resize"
    ? flowDirResizeBbox(FLOW_DIR.selectedObj.srcBbox, d.startDst, d.handle, pt)
    : flowDirMoveBbox(d.startDst, d.startPt, pt);
  const pick = flowDirFindObjPick(FLOW_DIR.selectedObj.id, FLOW_DIR.selectedObj.name);
  flowDirPatchObjDrag(FLOW_DIR.refs.svg, FLOW_DIR.refs.badges, FLOW_DIR.refs.fx, {
    selectedObj: FLOW_DIR.selectedObj,
    mediaSrc: FLOW_DIR.mediaSrc,
    pickId: pick ? pick.id : "",
  });
}

function flowDirToggleHover(objId, on) {
  if (!objId || !FLOW_DIR.refs) return;
  for (const layer of [FLOW_DIR.refs.svg, FLOW_DIR.refs.badges, FLOW_DIR.refs.fx]) {
    if (!layer) continue;
    for (const node of layer.querySelectorAll("[data-obj-id]")) {
      if (node.dataset.objId === objId) node.classList.toggle("is-hover", on);
    }
  }
}

function flowDirTryCapture(svg, id) {
  if (typeof svg.setPointerCapture === "function") {
    try { svg.setPointerCapture(id); } catch { return; }
  }
}

function flowDirStartObjectPointer(ev, svg, pt, trackWindow) {
  const ds = ev.target && ev.target.dataset ? ev.target.dataset : null;
  const beginDrag = (kind, handle, startPt, wasAlreadySelected) => {
    flowDirTryCapture(svg, ev.pointerId);
    FLOW_DIR.drag = { id: ev.pointerId, kind, handle, startPt, startDst: [...FLOW_DIR.selectedObj.dstBbox], moved: false, wasAlreadySelected };
    trackWindow();
  };
  if (ds && ds.handle && FLOW_DIR.selectedObj) {
    ev.preventDefault();
    beginDrag("resize", ds.handle, pt, false);
    return;
  }
  if (ds && ds.drag === "move" && FLOW_DIR.selectedObj) {
    ev.preventDefault();
    beginDrag(FLOW_DIR.selectedObj.deleted ? "toggle" : "move", "", pt, true);
    return;
  }
  if (ds && (ds.objId || ds.obj)) {
    ev.preventDefault();
    const objId = ds.objId || "", objName = ds.obj || "";
    const isSel = () => !!(FLOW_DIR.selectedObj && (objId ? FLOW_DIR.selectedObj.id === objId : FLOW_DIR.selectedObj.name === objName));
    if (isSel()) {
      beginDrag(FLOW_DIR.selectedObj.deleted ? "toggle" : "move", "", pt, true);
      return;
    }
    flowDirSelectObject(objId, objName);
    if (isSel() && !FLOW_DIR.selectedObj.deleted) beginDrag("move", "", flowDirPoint(ev, svg) || pt, false);
    return;
  }
  FLOW_DIR.selectedObj = null;
  flowDirectorSyncPicks();
}

function flowDirBindSvg(svg) {
  let lastEv = null;
  let skipClickId = "";
  const onMove = ev => {
    if (ev === lastEv) return;
    lastEv = ev;
    if (FLOW_DIR.drag && FLOW_DIR.drag.id === ev.pointerId) {
      const pt = flowDirPoint(ev, svg);
      if (!pt) return;
      ev.preventDefault();
      flowDirApplyDrag(pt);
      return;
    }
    if (!FLOW_DIR.draw || FLOW_DIR.draw.id !== ev.pointerId) return;
    const pt = flowDirPoint(ev, svg);
    if (!pt) return;
    ev.preventDefault();
    if (FLOW_DIR.draw.mode === "box") FLOW_DIR.draw.cur = pt;
    else {
      const last = FLOW_DIR.draw.pts[FLOW_DIR.draw.pts.length - 1];
      if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) >= 10) FLOW_DIR.draw.pts.push(pt);
    }
    flowDirPreview();
  };
  const finish = ev => {
    if (ev === lastEv) return;
    lastEv = ev;
    if (FLOW_DIR.drag && FLOW_DIR.drag.id === ev.pointerId) {
      const d = FLOW_DIR.drag;
      const pt = flowDirPoint(ev, svg);
      if (pt && d.kind !== "toggle") flowDirApplyDrag(pt);
      const moved = d.moved;
      const wasAlreadySelected = !!d.wasAlreadySelected;
      FLOW_DIR.drag = null;
      flowDirUntrack();
      if (!moved && wasAlreadySelected && FLOW_DIR.selectedObj) {
        const prev = FLOW_DIR.selectedObj;
        skipClickId = prev.id || prev.name;
        setTimeout(() => { skipClickId = ""; }, 0);
        FLOW_DIR.selectedObj = null;
        const pick = flowDirFindObjPick(prev.id, prev.name);
        if (pick) pkDrop(pick.id);
        else flowDirectorSyncPicks();
        return;
      }
      if (moved && FLOW_DIR.selectedObj) flowDirUpsertObjPick(FLOW_DIR.selectedObj);
      return;
    }
    if (!FLOW_DIR.draw || FLOW_DIR.draw.id !== ev.pointerId) return;
    const d = FLOW_DIR.draw;
    FLOW_DIR.draw = null;
    flowDirUntrack();
    const pt = flowDirPoint(ev, svg);
    if (pt) { if (d.mode === "box") d.cur = pt; else d.pts.push(pt); }
    flowDirPreview();
    if (d.mode === "box") {
      const x1 = Math.min(d.start[0], d.cur[0]), y1 = Math.min(d.start[1], d.cur[1]);
      const x2 = Math.max(d.start[0], d.cur[0]), y2 = Math.max(d.start[1], d.cur[1]);
      if (x2 - x1 < 12 && y2 - y1 < 12) return;
      flowDirCommit({ mode: "box", bbox: [x1, y1, x2, y2] });
    } else {
      const poly = flowDirSimplify(d.pts);
      if (poly.length < 3) return;
      const xs = poly.map(p => p[0]), ys = poly.map(p => p[1]);
      const x1 = Math.min(...xs), y1 = Math.min(...ys), x2 = Math.max(...xs), y2 = Math.max(...ys);
      if (x2 - x1 < 12 && y2 - y1 < 12) return;
      flowDirCommit({ mode: "lasso", bbox: [x1, y1, x2, y2], polygon: poly });
    }
  };
  const onCancel = ev => {
    if (ev && ev === lastEv) return;
    if (ev) lastEv = ev;
    flowDirUntrack();
    if (FLOW_DIR.drag && FLOW_DIR.selectedObj) {
      FLOW_DIR.selectedObj.dstBbox = [...FLOW_DIR.drag.startDst];
      FLOW_DIR.drag = null;
      flowDirectorSyncPicks();
      return;
    }
    FLOW_DIR.drag = null;
    FLOW_DIR.draw = null;
    flowDirPreview();
  };
  const trackWindow = () => {
    flowDirUntrack();
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", onCancel);
    FLOW_DIR.untrack = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", onCancel);
    };
  };
  svg.addEventListener("pointerdown", ev => {
    skipClickId = "";
    if (ev.button !== 0 && ev.pointerType === "mouse") return;
    if (FLOW_DIR.comparing) return;
    const pt = flowDirPoint(ev, svg);
    if (!pt) return;
    if (FLOW_DIR.mode === "object") { flowDirStartObjectPointer(ev, svg, pt, trackWindow); return; }
    ev.preventDefault();
    flowDirTryCapture(svg, ev.pointerId);
    FLOW_DIR.draw = FLOW_DIR.mode === "box"
      ? { id: ev.pointerId, mode: "box", start: pt, cur: pt }
      : { id: ev.pointerId, mode: "lasso", pts: [pt] };
    trackWindow();
    flowDirPreview();
  });
  svg.addEventListener("pointermove", onMove);
  svg.addEventListener("pointerup", finish);
  svg.addEventListener("pointercancel", onCancel);
  svg.addEventListener("lostpointercapture", ev => {
    if ((FLOW_DIR.drag && FLOW_DIR.drag.id === ev.pointerId) || (FLOW_DIR.draw && FLOW_DIR.draw.id === ev.pointerId)) {
      onCancel(ev);
    }
  });
  svg.addEventListener("click", ev => {
    if (FLOW_DIR.mode !== "object" || FLOW_DIR.comparing) return;
    const ds = ev.target && ev.target.dataset ? ev.target.dataset : null;
    if (!ds || (!ds.objId && !ds.obj)) { skipClickId = ""; return; }
    const objId = ds.objId || "";
    const objName = ds.obj || "";
    const key = objId || objName;
    if (skipClickId && skipClickId === key) { skipClickId = ""; return; }
    const sameSel = !!(FLOW_DIR.selectedObj && (objId ? FLOW_DIR.selectedObj.id === objId : FLOW_DIR.selectedObj.name === objName));
    if (!sameSel) flowDirSelectObject(objId, objName);
  });
  svg.addEventListener("pointerover", ev => {
    if (FLOW_DIR.mode !== "object" || ev.pointerType === "touch") return;
    const objId = ev.target && ev.target.dataset ? ev.target.dataset.objId : "";
    if (objId) flowDirToggleHover(objId, true);
  });
  svg.addEventListener("pointerout", ev => {
    const objId = ev.target && ev.target.dataset ? ev.target.dataset.objId : "";
    if (objId) flowDirToggleHover(objId, false);
  });
}

function flowDirStatus() {
  if (!FLOW_DIR.refs) return;
  const list = flowDirActivePicks();
  const selObj = FLOW_DIR.mode === "object" && !FLOW_DIR.comparing ? FLOW_DIR.selectedObj : null;
  FLOW_DIR.refs.undoBtn.disabled = list.length === 0;
  FLOW_DIR.refs.clearBtn.disabled = list.length === 0;
  const grabbed = FLOW_DIR.frameSec != null && !FLOW_DIR.comparing;
  if (FLOW_DIR.refs.grabBtn) {
    FLOW_DIR.refs.grabBtn.classList.toggle("on", grabbed);
    FLOW_DIR.refs.grabBtn.setAttribute("aria-pressed", grabbed ? "true" : "false");
  }
  FLOW_DIR.refs.obar.hidden = !selObj;
  if (selObj) {
    const moved = flowDirBboxDiffers(selObj.srcBbox, selObj.dstBbox);
    FLOW_DIR.refs.objResetBtn.disabled = !moved && !selObj.deleted;
    FLOW_DIR.refs.objDelBtn.classList.toggle("on", !!selObj.deleted);
    FLOW_DIR.refs.objDelBtn.setAttribute("aria-pressed", selObj.deleted ? "true" : "false");
  }
  FLOW_DIR.refs.doneBtn.hidden = !(narrowChat() && list.length > 0);
  if (FLOW_DIR.comparing) {
    FLOW_DIR.refs.pill.hidden = false;
    FLOW_DIR.refs.pill.textContent = TX("chat.fd.comparing");
  } else if (FLOW_DIR.frameSec != null) {
    FLOW_DIR.refs.pill.hidden = false;
    FLOW_DIR.refs.pill.textContent = TX("chat.fd.frame_at", { sec: FLOW_DIR.frameSec });
  } else {
    FLOW_DIR.refs.pill.hidden = true;
    FLOW_DIR.refs.pill.textContent = "";
  }
  if (FLOW_DIR.mode === "object" && !FLOW_DIR.comparing) {
    FLOW_DIR.refs.hintEl.textContent = selObj
      ? TX("chat.fd.hint_object_selected", { name: selObj.name })
      : list.length > 0
        ? TX("chat.fd.hint_count", { n: list.length })
        : TX("chat.fd.hint_object");
  } else {
    FLOW_DIR.refs.hintEl.textContent = list.length > 0
      ? TX("chat.fd.hint_count", { n: list.length })
      : FLOW_DIR.isVideo
        ? TX("chat.fd.hint_video")
        : TX("chat.fd.hint_empty");
  }
}

function flowDirectorSyncPicks() {
  if (!FLOW_DIR.open || !FLOW_DIR.refs) return;
  if (!FLOW_DIR.upserting && FLOW_DIR.selectedObj && !flowDirFindObjPick(FLOW_DIR.selectedObj.id, FLOW_DIR.selectedObj.name)) {
    FLOW_DIR.selectedObj = null;
  }
  const { svg, badges, fx } = FLOW_DIR.refs;
  if (FLOW_DIR.comparing) {
    clear(svg);
    clear(badges);
    if (fx) clear(fx);
    svg.classList.remove("has-sel", "has-pick");
    FLOW_DIR.refs.obar.hidden = true;
    flowDirStatus();
    return;
  }
  const preview = svg.querySelector(".fd-preview");
  clear(svg);
  clear(badges);
  if (fx) clear(fx);
  const inObjMode = FLOW_DIR.mode === "object";
  const list = flowDirActivePicks();
  svg.classList.toggle("has-sel", !!(inObjMode && FLOW_DIR.selectedObj));
  svg.classList.toggle("has-pick", !!(inObjMode && list.some(p => p.fd && (p.fd.objectId || p.fd.objectName))));
  for (const p of list) {
    const fd = p.fd;
    const isDel = fd.mode === "delete";
    if (!inObjMode || (!fd.objectId && !fd.objectName)) {
      if (fd.mode === "lasso" && Array.isArray(fd.polygon) && fd.polygon.length >= 3) {
        svg.append(flowDirSvg("polygon", { class: "fd-shape fd-done", "data-pick": p.id, points: fd.polygon.map(pt => `${pt[0]},${pt[1]}`).join(" ") }));
      } else if (Array.isArray(fd.bbox) && fd.bbox.length === 4) {
        const [x1, y1, x2, y2] = fd.bbox;
        svg.append(flowDirSvg("rect", { class: `fd-shape fd-done${isDel ? " danger" : ""}`, "data-pick": p.id, x: x1, y: y1, width: x2 - x1, height: y2 - y1 }));
      }
    }
    const isSelPick = !!(inObjMode && FLOW_DIR.selectedObj && flowDirPickMatchesObj(fd, FLOW_DIR.selectedObj.id, FLOW_DIR.selectedObj.name));
    const useBox = isSelPick && !FLOW_DIR.selectedObj.deleted
      ? FLOW_DIR.selectedObj.dstBbox
      : fd.bbox;
    const badge = el("span", { class: `fd-badge${isDel ? " danger" : ""}`, "data-pick": p.id, text: String(p.n) });
    flowDirPlaceBadge(badge, useBox);
    badges.append(badge);
  }
  if (inObjMode) {
    flowDirRenderObjLayer(svg, badges, fx, {
      objects: flowDirAssetObjects(),
      selectedObj: FLOW_DIR.selectedObj,
      entering: !!FLOW_DIR.enteringObj,
      mediaSrc: FLOW_DIR.mediaSrc,
      dragging: !!FLOW_DIR.drag,
      findPick: flowDirFindObjPick,
    });
    FLOW_DIR.enteringObj = false;
  }
  if (preview) svg.append(preview);
  flowDirStatus();
}

function flowDirSetMode(nextMode) {
  flowDirUntrack();
  FLOW_DIR.mode = nextMode;
  FLOW_DIR.draw = null;
  FLOW_DIR.drag = null;
  if (!FLOW_DIR.refs) return;
  for (const btn of FLOW_DIR.refs.modeBtns) {
    const on = btn.dataset.mode === nextMode;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
  }
  if (FLOW_DIR.refs.mediaBox) FLOW_DIR.refs.mediaBox.classList.toggle("obj-mode", nextMode === "object");
  flowDirectorSyncPicks();
}

function flowDirSyncObjectMode(preferObject) {
  if (!FLOW_DIR.refs) return;
  const { seg, objBtn, boxBtn, lassoBtn } = FLOW_DIR.refs;
  const hasObjects = flowDirAssetObjects().length > 0 && !FLOW_DIR.isVideo;
  if (hasObjects) {
    if (!objBtn.isConnected) seg.prepend(objBtn);
    FLOW_DIR.refs.modeBtns = [objBtn, boxBtn, lassoBtn];
    const picks = flowDirActivePicks();
    const wantObj = preferObject && (picks.length === 0 || picks.some(p => p.fd && (p.fd.objectId || p.fd.objectName)));
    flowDirSetMode(wantObj ? "object" : FLOW_DIR.mode);
    return;
  }
  if (objBtn.isConnected) objBtn.remove();
  FLOW_DIR.refs.modeBtns = [boxBtn, lassoBtn];
  FLOW_DIR.selectedObj = null;
  flowDirSetMode(FLOW_DIR.mode === "object" ? "box" : FLOW_DIR.mode);
}

function flowDirHeader() {
  if (!FLOW_DIR.refs || !FLOW_DIR.refs.pane) return;
  FLOW_DIR.narrow = narrowChat();
  const editUrl = FLOW_DIR.meta && FLOW_DIR.meta.flow && ((FLOW_DIR.asset && FLOW_DIR.asset.editUrl) || FLOW_DIR.meta.projectUrl) || "";
  const title = (FLOW_DIR.meta && FLOW_DIR.meta.flow && FLOW_DIR.meta.title) || FLOW_DIR.name || TX("chat.fd.title");
  const sub = FLOW_DIR.meta && FLOW_DIR.meta.flow ? TX("chat.fd.sub_flow") : TX("chat.fd.sub_media");
  const head = el("header", { class: "apps-hd fd-hd" },
    FLOW_DIR.narrow ? el("button", { class: "ib", type: "button", "aria-label": TX("chat.fd.close"), title: TX("common.close"), onclick: canvasClose }, icon("back")) : null,
    el("span", { class: "cv-av app-av", "aria-hidden": "true" }, icon("image")),
    el("div", { class: "apps-hb" },
      el("h2", { class: "apps-n", text: title }),
      el("p", { class: "apps-p", title: FLOW_DIR.path, text: sub })),
    editUrl ? el("a", { class: "btn text sm fd-flow-link", href: editUrl, target: "_blank", rel: "noopener" }, icon("open"), el("span", { text: TX("chat.fd.open_flow") })) : null,
    FLOW_DIR.narrow ? null : el("button", { class: "ib", type: "button", "aria-label": TX("chat.fd.close"), title: TX("common.close"), onclick: canvasClose }, icon("close")));
  const old = $(".fd-hd", FLOW_DIR.refs.pane);
  if (old) old.replaceWith(head);
  else FLOW_DIR.refs.pane.prepend(head);
}

function flowDirRenderMedia() {
  if (!FLOW_DIR.refs) return;
  flowDirUntrack();
  flowDirStopVideo();
  const { mediaBox, stage } = FLOW_DIR.refs;
  clear(mediaBox);
  mediaBox.classList.remove("fitted");
  mediaBox.style.width = "";
  mediaBox.style.height = "";
  const showPath = FLOW_DIR.comparing && FLOW_DIR.versions.length > 0 ? FLOW_DIR.versions[0].localPath : FLOW_DIR.path;
  const showVideo = FLOW_DIR.comparing && FLOW_DIR.versions.length > 0
    ? (FLOW_DIR.versions[0].kind === "video" || VID_RE.test(FLOW_DIR.versions[0].localPath))
    : FLOW_DIR.isVideo;
  const src = fileUrl(showPath, false, FLOW_DIR.pc);
  FLOW_DIR.mediaSrc = showVideo ? "" : src;
  let mediaEl;
  if (showVideo) {
    stage.classList.remove("loading");
    mediaEl = el("video", { class: "fd-vid", controls: true, playsinline: true, preload: "metadata", src });
    mediaEl.addEventListener("loadedmetadata", () => {
      flowDirFitMedia();
      try { if (mediaEl.currentTime === 0 && mediaEl.duration > 0.1) mediaEl.currentTime = 0.05; } catch { return; }
      if (FLOW_DIR.open) flowDirectorSyncPicks();
    }, { once: true });
    mediaEl.addEventListener("resize", flowDirFitMedia);
    FLOW_DIR.refs.video = mediaEl;
    mediaBox.classList.toggle("drawing", !FLOW_DIR.comparing && FLOW_DIR.frameSec != null);
  } else {
    stage.classList.add("loading");
    mediaEl = el("img", { class: "fd-img", draggable: "false", src, alt: FLOW_DIR.name });
    const onReady = () => {
      stage.classList.remove("loading");
      mediaEl.classList.add("fd-reveal");
      flowDirFitMedia();
      if (FLOW_DIR.open) flowDirectorSyncPicks();
    };
    mediaEl.addEventListener("load", onReady, { once: true });
    mediaEl.addEventListener("error", () => stage.classList.remove("loading"), { once: true });
    FLOW_DIR.refs.video = null;
    mediaBox.classList.toggle("drawing", !FLOW_DIR.comparing);
  }
  mediaBox.classList.toggle("obj-mode", FLOW_DIR.mode === "object");
  const fx = el("div", { class: "fd-fx", "aria-hidden": "true" });
  const svg = flowDirSvg("svg", { class: "fd-svg", viewBox: "0 0 1000 1000", preserveAspectRatio: "none" });
  flowDirBindSvg(svg);
  const badges = el("div", { class: "fd-badges", "aria-hidden": "true" });
  FLOW_DIR.refs.media = mediaEl;
  FLOW_DIR.refs.fx = fx;
  FLOW_DIR.refs.svg = svg;
  FLOW_DIR.refs.badges = badges;
  mediaBox.append(mediaEl, fx, svg, badges);
  if (!showVideo && mediaEl.complete && mediaEl.naturalWidth > 0) {
    stage.classList.remove("loading");
    mediaEl.classList.add("fd-reveal");
  }
  flowDirFitMedia();
  FLOW_DIR.refs.vbar.hidden = !showVideo || FLOW_DIR.comparing;
  flowDirectorSyncPicks();
}

function flowDirRenderVersions() {
  if (!FLOW_DIR.refs) return;
  const { verWrap, verList, cmpBtn } = FLOW_DIR.refs;
  const vers = FLOW_DIR.versions;
  verWrap.hidden = vers.length === 0;
  cmpBtn.hidden = vers.length <= 1;
  cmpBtn.textContent = FLOW_DIR.comparing ? TX("chat.fd.compare_back") : TX("chat.fd.compare");
  cmpBtn.classList.toggle("on", FLOW_DIR.comparing);
  cmpBtn.setAttribute("aria-pressed", FLOW_DIR.comparing ? "true" : "false");
  clear(verList);
  for (const v of vers) {
    const active = !!(FLOW_DIR.asset && FLOW_DIR.asset.version === v.version && FLOW_DIR.asset.localPath === v.localPath);
    verList.append(el("button", {
      class: `fd-ver${active ? " on" : ""}`,
      type: "button",
      "data-asset": v.assetId,
      "data-version": String(v.version),
      "aria-pressed": active ? "true" : "false",
      text: `v${v.version}`,
      onclick: () => flowDirSelectVersion(v),
    }));
  }
}

function flowDirSelectVersion(v) {
  if (!v || !v.localPath) return;
  flowDirUntrack();
  FLOW_DIR.asset = v;
  FLOW_DIR.path = v.localPath;
  FLOW_DIR.name = v.localPath.split("/").pop() || FLOW_DIR.name;
  FLOW_DIR.isVideo = v.kind === "video" || VID_RE.test(v.localPath);
  FLOW_DIR.comparing = false;
  FLOW_DIR.frameSec = null;
  FLOW_DIR.selectedObj = null;
  FLOW_DIR.enteringObj = false;
  FLOW_DIR.drag = null;
  flowDirHeader();
  flowDirRenderVersions();
  flowDirRenderMedia();
  flowDirSyncObjectMode(true);
}

function flowDirObjReset() {
  if (!FLOW_DIR.selectedObj) return;
  FLOW_DIR.selectedObj.dstBbox = [...FLOW_DIR.selectedObj.srcBbox];
  FLOW_DIR.selectedObj.deleted = false;
  flowDirUpsertObjPick(FLOW_DIR.selectedObj);
}

function flowDirObjDelete() {
  if (!FLOW_DIR.selectedObj) return;
  FLOW_DIR.selectedObj.dstBbox = [...FLOW_DIR.selectedObj.srcBbox];
  FLOW_DIR.selectedObj.deleted = true;
  flowDirUpsertObjPick(FLOW_DIR.selectedObj);
}

function flowDirGrabFrame() {
  const vid = FLOW_DIR.refs && FLOW_DIR.refs.video;
  if (!vid) return;
  try { vid.pause(); } catch { FLOW_DIR.frameSec = 0; }
  FLOW_DIR.frameSec = Number((vid.currentTime || 0).toFixed(1));
  if (FLOW_DIR.refs.mediaBox) FLOW_DIR.refs.mediaBox.classList.add("drawing");
  flowDirStatus();
}

function flowDirPlayVideo() {
  const vid = FLOW_DIR.refs && FLOW_DIR.refs.video;
  if (!vid) return;
  FLOW_DIR.frameSec = null;
  if (FLOW_DIR.refs.mediaBox) FLOW_DIR.refs.mediaBox.classList.remove("drawing");
  const p = vid.play();
  if (p && typeof p.catch === "function") p.catch(() => false);
  flowDirStatus();
}

function flowDirUndo() {
  const list = flowDirActivePicks();
  if (!list.length) return;
  pkDrop(list[list.length - 1].id);
}

function flowDirClear() {
  const ids = flowDirActivePicks().map(p => p.id);
  for (const id of ids) pkDrop(id);
}

function flowDirCompare() {
  if (FLOW_DIR.versions.length <= 1) return;
  FLOW_DIR.comparing = !FLOW_DIR.comparing;
  flowDirRenderVersions();
  flowDirRenderMedia();
}

async function flowDirLoadMeta(path) {
  try {
    const res = await api(`/api/flow/asset?path=${enc(path)}`);
    if (!FLOW_DIR.open || FLOW_DIR.path !== path) return;
    if (res && res.ok && res.flow) {
      FLOW_DIR.meta = res;
      FLOW_DIR.asset = res.asset || null;
      FLOW_DIR.versions = Array.isArray(res.versions) ? [...res.versions].sort((a, b) => (a.version || 0) - (b.version || 0)) : [];
      flowDirHeader();
      flowDirRenderVersions();
      flowDirSyncObjectMode(true);
    }
  } catch {
    return;
  }
}

function flowDirectorReset() {
  flowDirUntrack();
  flowDirStopVideo();
  if (FLOW_DIR.ro) { FLOW_DIR.ro.disconnect(); FLOW_DIR.ro = null; }
  FLOW_DIR.open = false;
  FLOW_DIR.path = "";
  FLOW_DIR.name = "";
  FLOW_DIR.pc = "";
  FLOW_DIR.isVideo = false;
  FLOW_DIR.meta = null;
  FLOW_DIR.asset = null;
  FLOW_DIR.versions = [];
  FLOW_DIR.comparing = false;
  FLOW_DIR.frameSec = null;
  FLOW_DIR.draw = null;
  FLOW_DIR.drag = null;
  FLOW_DIR.selectedObj = null;
  FLOW_DIR.enteringObj = false;
  FLOW_DIR.upserting = false;
  FLOW_DIR.mediaSrc = "";
  FLOW_DIR.refs = null;
}

function flowDirectorOpen(path, name, pc) {
  if (!path) return;
  if (typeof current === "string" && current !== "chat") go("chat");
  flowDirectorReset();
  FLOW_DIR.open = true;
  FLOW_DIR.path = path;
  FLOW_DIR.name = name || path.split("/").pop() || TX("chat.fd.title");
  FLOW_DIR.pc = pc || "";
  FLOW_DIR.isVideo = VID_RE.test(FLOW_DIR.name || FLOW_DIR.path);
  FLOW_DIR.mode = "box";
  const pane = canvasMount();
  const objBtn = el("button", { class: "fd-mode", type: "button", "data-mode": "object", "aria-pressed": "false", text: TX("chat.fd.object"), onclick: () => flowDirSetMode("object") });
  const boxBtn = el("button", { class: "fd-mode on", type: "button", "data-mode": "box", "aria-pressed": "true", text: TX("chat.fd.box"), onclick: () => flowDirSetMode("box") });
  const lassoBtn = el("button", { class: "fd-mode", type: "button", "data-mode": "lasso", "aria-pressed": "false", text: TX("chat.fd.lasso"), onclick: () => flowDirSetMode("lasso") });
  const seg = el("div", { class: "fd-seg", role: "group" }, boxBtn, lassoBtn);
  const grabBtn = el("button", { class: "fd-btn fd-grab", type: "button", "aria-pressed": "false", text: TX("chat.fd.grab_frame"), onclick: flowDirGrabFrame });
  const playBtn = el("button", { class: "fd-btn fd-play", type: "button", text: TX("chat.fd.play"), onclick: flowDirPlayVideo });
  const vbar = el("div", { class: "fd-vbar", hidden: !FLOW_DIR.isVideo }, grabBtn, playBtn);
  const objResetBtn = el("button", { class: "fd-btn fd-obj-reset", type: "button", disabled: true, text: TX("chat.fd.obj_reset"), onclick: flowDirObjReset });
  const objDelBtn = el("button", { class: "fd-btn fd-obj-del danger", type: "button", "aria-pressed": "false", text: TX("chat.fd.obj_delete"), onclick: flowDirObjDelete });
  const obar = el("div", { class: "fd-obar", hidden: true }, objResetBtn, objDelBtn);
  const undoBtn = el("button", { class: "fd-btn fd-undo", type: "button", disabled: true, text: TX("chat.fd.undo"), onclick: flowDirUndo });
  const clearBtn = el("button", { class: "fd-btn fd-clear", type: "button", disabled: true, text: TX("chat.fd.clear"), onclick: flowDirClear });
  const cmpBtn = el("button", { class: "fd-btn fd-cmp", type: "button", hidden: true, "aria-pressed": "false", text: TX("chat.fd.compare"), onclick: flowDirCompare });
  const toolbar = el("div", { class: "fd-bar" },
    seg,
    vbar,
    el("div", { class: "fd-acts" }, undoBtn, clearBtn, cmpBtn));
  const mediaBox = el("div", { class: "fd-media" });
  const stage = el("div", { class: "fd-stage" }, mediaBox, obar);
  const verList = el("div", { class: "fd-vers-list" });
  const verWrap = el("div", { class: "fd-vers", hidden: true }, el("span", { class: "fd-vers-lab", text: TX("chat.fd.versions") }), verList);
  const pill = el("span", { class: "fd-pill", hidden: true });
  const hintEl = el("span", { class: "fd-st-tx" });
  const doneBtn = el("button", { class: "fd-btn fd-done-btn", type: "button", hidden: true, text: TX("chat.fd.done_back"), onclick: canvasClose });
  const status = el("div", { class: "fd-status" }, pill, hintEl, doneBtn);
  const body = el("div", { class: "fd-body" }, toolbar, stage, verWrap, status);
  FLOW_DIR.refs = { pane, stage, seg, objBtn, boxBtn, lassoBtn, modeBtns: [boxBtn, lassoBtn], vbar, grabBtn, obar, objResetBtn, objDelBtn, undoBtn, clearBtn, cmpBtn, doneBtn, mediaBox, media: null, fx: null, svg: null, badges: null, video: null, verWrap, verList, pill, hintEl };
  pane.append(body);
  if (typeof ResizeObserver === "function") {
    FLOW_DIR.ro = new ResizeObserver(() => {
      if (flowDirFitMedia() && FLOW_DIR.mode === "object" && FLOW_DIR.selectedObj && !FLOW_DIR.drag) flowDirectorSyncPicks();
    });
    FLOW_DIR.ro.observe(stage);
  }
  flowDirHeader();
  flowDirRenderMedia();
  if (!FLOW_DIR.pc) flowDirLoadMeta(path);
}

addEventListener("resize", () => {
  if (!FLOW_DIR.open) return;
  if (FLOW_DIR.narrow !== narrowChat()) {
    flowDirHeader();
    flowDirStatus();
  }
  flowDirFitMedia();
});
