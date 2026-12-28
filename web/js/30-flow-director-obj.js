const FLOW_DIR_SVG_NS = "http://www.w3.org/2000/svg";

function flowDirObjKey(obj, idx) {
  if (obj && obj.id != null && String(obj.id).trim()) return String(obj.id).trim();
  return `${idx}:${Array.isArray(obj && obj.bbox) ? obj.bbox.join(",") : (obj && obj.name) || ""}`;
}

function flowDirNormalizeObjects(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const o = raw[i];
    if (o && Array.isArray(o.bbox) && o.bbox.length === 4) out.push({ ...o, objId: o.objId || flowDirObjKey(o, i) });
  }
  return out;
}

function flowDirPickMatchesObj(fd, objId, fallbackName) {
  if (!fd || (!objId && !fallbackName)) return false;
  if (fd.objectId) return !!objId && fd.objectId === objId;
  const name = fallbackName || objId;
  return !!fd.objectName && fd.objectName === name;
}

function flowDirSvg(tag, attrs) {
  const n = document.createElementNS(FLOW_DIR_SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v));
  return n;
}

function flowDirSimplify(pts) {
  if (pts.length <= 3) return pts;
  const filtered = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = filtered[filtered.length - 1], cur = pts[i];
    if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) >= 18) filtered.push(cur);
  }
  if (filtered.length <= 16) return filtered;
  const out = [];
  const step = (filtered.length - 1) / 15;
  for (let i = 0; i < 16; i++) out.push(filtered[Math.min(filtered.length - 1, Math.round(i * step))]);
  return out;
}

function flowDirPoint(ev, svg) {
  const r = svg.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  const x = Math.round(Math.max(0, Math.min(1000, ((ev.clientX - r.left) / r.width) * 1000)));
  const y = Math.round(Math.max(0, Math.min(1000, ((ev.clientY - r.top) / r.height) * 1000)));
  return [x, y];
}

function flowDirFitMediaBox(stage, mediaBox, mediaEl) {
  if (!stage || !mediaBox || !mediaEl) return false;
  const natW = mediaEl.videoWidth || mediaEl.naturalWidth, natH = mediaEl.videoHeight || mediaEl.naturalHeight, st = mediaBox.style;
  if (!natW || !natH) {
    if (!mediaBox.classList.contains("fitted")) return false;
    mediaBox.classList.remove("fitted"); st.width = st.height = "";
    return true;
  }
  const cs = getComputedStyle(stage), p = k => parseFloat(cs[k]) || 0;
  const availW = stage.clientWidth - p("paddingLeft") - p("paddingRight");
  const availH = stage.clientHeight - p("paddingTop") - p("paddingBottom");
  if (availW < 1 || availH < 1) return false;
  const scale = Math.min(1, availW / natW, availH / natH);
  const fitW = `${Math.min(availW, natW * scale).toFixed(2)}px`, fitH = `${Math.min(availH, natH * scale).toFixed(2)}px`;
  const changed = st.width !== fitW || st.height !== fitH || !mediaBox.classList.contains("fitted");
  if (changed) { st.width = fitW; st.height = fitH; mediaBox.classList.add("fitted"); }
  return changed;
}

function flowDirPlaceBox(node, box) {
  node.style.left = `${(box[0] / 10).toFixed(2)}%`;
  node.style.top = `${(box[1] / 10).toFixed(2)}%`;
  node.style.width = `${(Math.max(0, box[2] - box[0]) / 10).toFixed(2)}%`;
  node.style.height = `${(Math.max(0, box[3] - box[1]) / 10).toFixed(2)}%`;
}

function flowDirPlaceBadge(node, box) {
  const bx = box ? box[0] : 0;
  const by = box ? box[1] : 0;
  node.style.left = `${Math.max(0.6, Math.min(93, bx / 10)).toFixed(2)}%`;
  node.style.top = `${Math.max(0.6, Math.min(93, by / 10)).toFixed(2)}%`;
}

function flowDirPlaceTag(tag, box) {
  const bx = box ? box[0] : 0;
  const by = box ? box[1] : 0;
  tag.style.left = `${Math.max(0.6, Math.min(99, bx / 10)).toFixed(2)}%`;
  tag.style.top = `${Math.max(0.6, Math.min(99, by / 10)).toFixed(2)}%`;
  tag.classList.toggle("flip-x", bx > 650);
  tag.classList.toggle("flip-y", by > 880);
}

function flowDirHandlePos(cx, cy, hw, hh) {
  return [
    Math.round(Math.max(0, Math.min(1000 - hw, cx - hw / 2))),
    Math.round(Math.max(0, Math.min(1000 - hh, cy - hh / 2))),
  ];
}

function flowDirBuildCutout(srcBbox, dstBbox, mediaSrc, dragging, isSel) {
  const sw = Math.max(1, srcBbox[2] - srcBbox[0]);
  const sh = Math.max(1, srcBbox[3] - srcBbox[1]);
  const img = el("img", { class: "fd-cutout-img", draggable: "false", alt: "", src: mediaSrc });
  img.style.width = `${(100000 / sw).toFixed(3)}%`;
  img.style.height = `${(100000 / sh).toFixed(3)}%`;
  img.style.left = `${((-srcBbox[0] / sw) * 100).toFixed(3)}%`;
  img.style.top = `${((-srcBbox[1] / sh) * 100).toFixed(3)}%`;
  const attrs = { class: `fd-cutout${dragging ? " is-dragging" : ""}` };
  if (isSel) attrs["data-sel-cutout"] = "1";
  const wrap = el("div", attrs, img);
  flowDirPlaceBox(wrap, dstBbox);
  return wrap;
}

function flowDirBboxDiffers(a, b) {
  if (!a || !b) return false;
  return Math.abs(a[0] - b[0]) >= 1 || Math.abs(a[1] - b[1]) >= 1 || Math.abs(a[2] - b[2]) >= 1 || Math.abs(a[3] - b[3]) >= 1;
}

function flowDirTransformStats(srcBbox, dstBbox) {
  const src = srcBbox.map(v => Math.round(v));
  const dst = dstBbox.map(v => Math.round(v));
  const srcW = Math.max(1, src[2] - src[0]);
  const srcH = Math.max(1, src[3] - src[1]);
  const dstW = Math.max(1, dst[2] - dst[0]);
  const dstH = Math.max(1, dst[3] - dst[1]);
  const scale = Number(((dstW / srcW + dstH / srcH) / 2).toFixed(2));
  const dx = Math.round((dst[0] + dst[2]) / 2 - (src[0] + src[2]) / 2);
  const dy = Math.round((dst[1] + dst[3]) / 2 - (src[1] + src[3]) / 2);
  const changed = Math.abs(dx) >= 4 || Math.abs(dy) >= 4 || Math.abs(scale - 1) >= 0.03;
  return { src, dst, scale, dx, dy, changed };
}

function flowDirHandleSize(svg) {
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  const targetPx = coarse ? 24 : 16;
  const minUnit = coarse ? 24 : 14;
  const fallback = coarse ? 36 : 28;
  const sr = svg.getBoundingClientRect();
  const hw = sr.width > 40 ? Math.round((targetPx / sr.width) * 1000) : fallback;
  const hh = sr.height > 40 ? Math.round((targetPx / sr.height) * 1000) : fallback;
  return [Math.max(minUnit, hw), Math.max(minUnit, hh)];
}

function flowDirMoveBbox(startDst, startPt, pt) {
  const w = startDst[2] - startDst[0], h = startDst[3] - startDst[1];
  const x1 = Math.round(Math.max(0, Math.min(1000 - w, startDst[0] + (pt[0] - startPt[0]))));
  const y1 = Math.round(Math.max(0, Math.min(1000 - h, startDst[1] + (pt[1] - startPt[1]))));
  return [x1, y1, x1 + w, y1 + h];
}

function flowDirResizeBbox(srcBbox, startDst, handle, pt) {
  let ax = startDst[0], ay = startDst[1], dxSign = 1, dySign = 1;
  if (handle === "nw") { ax = startDst[2]; ay = startDst[3]; dxSign = -1; dySign = -1; }
  else if (handle === "ne") { ax = startDst[0]; ay = startDst[3]; dxSign = 1; dySign = -1; }
  else if (handle === "sw") { ax = startDst[2]; ay = startDst[1]; dxSign = -1; dySign = 1; }
  const ar = Math.max(0.05, (srcBbox[2] - srcBbox[0]) / Math.max(1, srcBbox[3] - srcBbox[1]));
  const maxW = dxSign > 0 ? 1000 - ax : ax;
  const maxH = dySign > 0 ? 1000 - ay : ay;
  const maxFitW = Math.min(maxW, maxH * ar);
  const minW = Math.min(maxFitW, ar >= 1 ? 30 * ar : 30);
  const rawW = (pt[0] - ax) * dxSign;
  const rawH = (pt[1] - ay) * dySign;
  const t = (rawW * ar + rawH) / (ar * ar + 1);
  const w = Math.max(minW, Math.min(maxFitW, t * ar));
  const h = w / ar;
  const x1 = Math.round(dxSign > 0 ? ax : ax - w);
  const x2 = Math.round(dxSign > 0 ? ax + w : ax);
  const y1 = Math.round(dySign > 0 ? ay : ay - h);
  const y2 = Math.round(dySign > 0 ? ay + h : ay);
  return [Math.max(0, x1), Math.max(0, y1), Math.min(1000, x2), Math.min(1000, y2)];
}

function flowDirObjPickSpec(selObj, ctx) {
  const st = flowDirTransformStats(selObj.srcBbox, selObj.dstBbox);
  let mode = "object", tag = "object";
  let sel = `object=${selObj.name} bbox=${st.src.join(",")}`;
  let text = TX("chat.fd.region_object", { name: selObj.name });
  let dstOut = st.src, scaleOut = 1, dxOut = 0, dyOut = 0;
  if (selObj.deleted) {
    mode = "delete";
    sel = `object=${selObj.name} action=delete bbox=${st.src.join(",")}`;
    text = TX("chat.fd.region_delete", { name: selObj.name });
  } else if (st.changed) {
    mode = "transform";
    tag = "transform";
    sel = `object=${selObj.name} src=${st.src.join(",")} dst=${st.dst.join(",")} scale=${st.scale}`;
    text = Math.abs(st.scale - 1) >= 0.03
      ? TX("chat.fd.region_transform", { name: selObj.name, scale: st.scale })
      : TX("chat.fd.region_move", { name: selObj.name });
    dstOut = st.dst;
    scaleOut = st.scale;
    dxOut = st.dx;
    dyOut = st.dy;
  }
  const payload = {
    path: ctx.path,
    ...(ctx.flowMeta ? ctx.flowMeta : {}),
    mode,
    ...(selObj.id ? { objectId: selObj.id } : {}),
    objectName: selObj.name,
    srcBbox: st.src,
    dstBbox: dstOut,
    scale: scaleOut,
    dx: dxOut,
    dy: dyOut,
  };
  return {
    tag,
    sel,
    text,
    html: JSON.stringify(payload).slice(0, 600),
    fd: {
      path: ctx.path,
      view: ctx.view,
      mode,
      objectId: selObj.id || "",
      objectName: selObj.name,
      bbox: dstOut,
      srcBbox: st.src,
      dstBbox: dstOut,
      scale: scaleOut,
      dx: dxOut,
      dy: dyOut,
      polygon: null,
      frameSec: ctx.frameSec,
    },
  };
}

function flowDirPatchObjDrag(svg, badges, fx, ctx) {
  const selObj = ctx.selectedObj;
  if (!selObj) return;
  const box = selObj.dstBbox;
  const xform = svg.querySelector(".fd-xform-box");
  if (xform) {
    xform.classList.remove("danger");
    xform.setAttribute("x", String(box[0]));
    xform.setAttribute("y", String(box[1]));
    xform.setAttribute("width", String(box[2] - box[0]));
    xform.setAttribute("height", String(box[3] - box[1]));
  }
  const hasGhost = flowDirBboxDiffers(selObj.srcBbox, box);
  let ghost = svg.querySelector(".fd-src-ghost[data-sel-ghost]");
  if (hasGhost && !ghost && xform) {
    const s = selObj.srcBbox;
    ghost = flowDirSvg("rect", { class: "fd-src-ghost", "data-sel-ghost": "1", x: s[0], y: s[1], width: s[2] - s[0], height: s[3] - s[1] });
    svg.insertBefore(ghost, xform);
  } else if (!hasGhost && ghost) {
    ghost.remove();
  }
  if (fx && ctx.mediaSrc) {
    let frost = fx.querySelector(".fd-src-frost[data-sel-frost]");
    if (hasGhost && !frost) {
      frost = el("div", { class: "fd-src-frost", "data-sel-frost": "1" });
      flowDirPlaceBox(frost, selObj.srcBbox);
      fx.append(frost);
    } else if (!hasGhost && frost) {
      frost.remove();
    }
    let cutout = fx.querySelector(".fd-cutout[data-sel-cutout]");
    if (hasGhost) {
      if (!cutout) {
        cutout = flowDirBuildCutout(selObj.srcBbox, box, ctx.mediaSrc, true, true);
        fx.append(cutout);
      } else {
        cutout.classList.add("is-dragging");
        flowDirPlaceBox(cutout, box);
      }
    } else if (cutout) {
      cutout.remove();
    }
  }
  const [hw, hh] = flowDirHandleSize(svg);
  const corners = { nw: [box[0], box[1]], ne: [box[2], box[1]], sw: [box[0], box[3]], se: [box[2], box[3]] };
  for (const h of svg.querySelectorAll(".fd-handle")) {
    const pt = corners[h.dataset.handle];
    if (!pt) continue;
    const [hx, hy] = flowDirHandlePos(pt[0], pt[1], hw, hh);
    h.setAttribute("x", String(hx));
    h.setAttribute("y", String(hy));
    h.setAttribute("width", String(hw));
    h.setAttribute("height", String(hh));
  }
  const selTags = badges.querySelectorAll(".fd-obj-tag.is-sel");
  for (const tag of selTags) {
    if (!selObj.id || tag.dataset.objId === selObj.id) flowDirPlaceTag(tag, box);
  }
  if (ctx.pickId) {
    const badge = badges.querySelector(`.fd-badge[data-pick="${ctx.pickId}"]`);
    if (badge) flowDirPlaceBadge(badge, box);
  }
}

function flowDirRenderObjLayer(svg, badges, fx, ctx) {
  const objs = ctx.objects;
  if (!objs.length) return;
  const selObj = ctx.selectedObj;
  const areaOf = b => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const unpicked = [];
  const picked = [];
  for (let i = 0; i < objs.length; i++) {
    const obj = objs[i];
    const objId = obj.objId || flowDirObjKey(obj, i);
    if (selObj && (selObj.id ? selObj.id === objId : selObj.name === obj.name)) continue;
    const pick = ctx.findPick(objId, obj.name);
    const box = pick && pick.fd && pick.fd.dstBbox ? pick.fd.dstBbox : obj.bbox;
    const entry = { obj, objId, pick, box };
    if (pick) picked.push(entry);
    else unpicked.push(entry);
  }
  unpicked.sort((a, b) => areaOf(b.box) - areaOf(a.box));
  picked.sort((a, b) => areaOf(b.box) - areaOf(a.box));
  for (const { obj, objId, box } of unpicked) {
    if (fx) {
      const glow = el("div", { class: "fd-obj-glow", "data-obj": obj.name, "data-obj-id": objId });
      flowDirPlaceBox(glow, box);
      fx.append(glow);
    }
    svg.append(flowDirSvg("rect", { class: "fd-obj", "data-obj": obj.name, "data-obj-id": objId, x: box[0], y: box[1], width: box[2] - box[0], height: box[3] - box[1] }));
    const tag = el("span", { class: "fd-obj-tag", "data-obj": obj.name, "data-obj-id": objId, text: obj.name });
    flowDirPlaceTag(tag, box);
    badges.append(tag);
  }
  for (const { obj, objId, pick, box } of picked) {
    const isDel = !!(pick.fd && pick.fd.mode === "delete");
    if (!isDel && flowDirBboxDiffers(obj.bbox, box)) {
      const s = obj.bbox;
      svg.append(flowDirSvg("rect", { class: "fd-src-ghost", "data-obj-id": objId, x: s[0], y: s[1], width: s[2] - s[0], height: s[3] - s[1] }));
      if (fx && ctx.mediaSrc) {
        const frost = el("div", { class: "fd-src-frost", "data-obj-id": objId });
        flowDirPlaceBox(frost, s);
        fx.append(frost, flowDirBuildCutout(s, box, ctx.mediaSrc, false, false));
      }
    }
    if (fx && !isDel) {
      const glow = el("div", { class: "fd-obj-glow", "data-obj": obj.name, "data-obj-id": objId });
      flowDirPlaceBox(glow, box);
      fx.append(glow);
    }
    const cls = `fd-obj is-picked${isDel ? " danger" : ""}`;
    svg.append(flowDirSvg("rect", { class: cls, "data-obj": obj.name, "data-obj-id": objId, x: box[0], y: box[1], width: box[2] - box[0], height: box[3] - box[1] }));
    const tag = el("span", { class: `fd-obj-tag is-picked has-badge${isDel ? " danger" : ""}`, "data-obj": obj.name, "data-obj-id": objId, text: obj.name });
    flowDirPlaceTag(tag, box);
    badges.append(tag);
  }
  if (!selObj) return;
  const selId = selObj.id || "";
  const box = selObj.deleted ? selObj.srcBbox : selObj.dstBbox;
  if (!selObj.deleted && flowDirBboxDiffers(selObj.srcBbox, selObj.dstBbox)) {
    const s = selObj.srcBbox;
    svg.append(flowDirSvg("rect", { class: "fd-src-ghost", "data-sel-ghost": "1", x: s[0], y: s[1], width: s[2] - s[0], height: s[3] - s[1] }));
    if (fx && ctx.mediaSrc) {
      const frost = el("div", { class: "fd-src-frost", "data-sel-frost": "1" });
      flowDirPlaceBox(frost, s);
      fx.append(frost, flowDirBuildCutout(s, box, ctx.mediaSrc, ctx.dragging, true));
    }
  }
  const entering = ctx.entering ? " is-entering" : "";
  svg.append(flowDirSvg("rect", {
    class: `fd-xform-box${selObj.deleted ? " danger" : ""}${entering}`,
    "data-drag": "move",
    "data-obj": selObj.name,
    "data-obj-id": selId,
    x: box[0],
    y: box[1],
    width: box[2] - box[0],
    height: box[3] - box[1],
  }));
  if (!selObj.deleted) {
    const [hw, hh] = flowDirHandleSize(svg);
    const rx = Math.round(Math.min(hw, hh) * 0.28);
    const corners = [["nw", box[0], box[1]], ["ne", box[2], box[1]], ["sw", box[0], box[3]], ["se", box[2], box[3]]];
    for (const [hk, cx, cy] of corners) {
      const [hx, hy] = flowDirHandlePos(cx, cy, hw, hh);
      svg.append(flowDirSvg("rect", { class: `fd-handle${entering}`, "data-handle": hk, x: hx, y: hy, width: hw, height: hh, rx }));
    }
  }
  const hasPick = !!ctx.findPick(selId, selObj.name);
  const tag = el("span", { class: `fd-obj-tag is-sel${hasPick ? " has-badge" : ""}${selObj.deleted ? " danger" : ""}`, "data-obj": selObj.name, "data-obj-id": selId, text: selObj.name });
  flowDirPlaceTag(tag, box);
  badges.append(tag);
}
