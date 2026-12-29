const chartDrawn = new Map();
function chartDraw(spec, width) {
  const k = `${Math.round(width / 40)}:${spec}`;
  let p = chartDrawn.get(k);
  if (!p) {
    p = api("/api/chart", "POST", { spec, width: width || undefined })
      .catch(e => e.data || { ok: false, note: TX("base.chart.load_failed") })
      .then(r => { if (!r || !r.ok) chartDrawn.delete(k); return r; });
    chartDrawn.set(k, p);
  }
  return p;
}
const chartTheme = () => document.documentElement.dataset.theme === "dark" ? "dark" : "light";
const chartSlug = label => String(label || "chart").replace(/[^\w\uAC00-\uD7A3-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "chart";
function chartCurrentSvg(fig) {
  const d = fig && fig.__chartData;
  if (!d) return "";
  return chartTheme() === "dark" ? (d.dark || d.light || "") : (d.light || d.dark || "");
}
function chartDownloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: filename, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function chartSvgToPng(svg) {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error(TX("base.chart.draw_failed")));
      i.src = url;
    });
    const w = Math.max(600, img.naturalWidth || 960), h = Math.max(320, img.naturalHeight || 540);
    const canvas = el("canvas", { width: String(w * 2), height: String(h * 2) });
    const ctx = canvas.getContext("2d");
    ctx.scale(2, 2);
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise(res => canvas.toBlob(res, "image/png"));
    if (!blob) throw new Error(TX("base.chart.draw_failed"));
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}
async function chartSavePng(fig, btn) {
  const d = fig && fig.__chartData;
  if (!d) return;
  return busy(btn, async () => {
    const theme = chartTheme(), name = `${chartSlug(d.label)}.png`;
    let blob = null;
    try {
      const b = await api("/api/chart", "POST", { spec: d.spec, width: 1200, theme, format: "png" }, 0, false, { raw: "blob" });
      if (b && b.type && b.type.startsWith("image/")) blob = b;
    } catch (err) {
      void err;
    }
    if (!blob) blob = await chartSvgToPng(chartCurrentSvg(fig));
    chartDownloadBlob(blob, name);
  });
}
function chartSaveSvg(fig) {
  const d = fig && fig.__chartData;
  const svg = chartCurrentSvg(fig);
  if (!d || !svg) return;
  chartDownloadBlob(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }), `${chartSlug(d.label)}.svg`);
}
function chartExpand(fig) {
  const d = fig && fig.__chartData;
  const svg = chartCurrentSvg(fig);
  if (!d || !svg) return;
  const item = { chartSvg: svg, chartSpec: d.spec, name: d.label || TX("base.chart.label"), isChart: true };
  loadChunk("visual").then(() => {
    if (typeof lightboxProOpen === "function") lightboxProOpen([item], 0);
    else {
      const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
      window.open(url, "_blank", "noopener");
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  }, () => toast(TX("base.chart.load_failed"), true));
}
function chartPick(fig) {
  const d = fig && fig.__chartData;
  if (!d || typeof pkAdd !== "function") return;
  if (typeof PICK !== "undefined" && PICK.length >= 10) { toast(TX("chat.picker.limit"), true); return; }
  const label = d.label || TX("base.chart.label");
  pkAdd({
    id: `chart:${Math.random().toString(36).slice(2)}`,
    n: (typeof PICK !== "undefined" ? PICK.length : 0) + 1,
    tag: "chart",
    sel: "figure.ans-chart",
    text: label,
    html: String(d.spec || "").slice(0, 600),
    view: "chart",
    title: label,
    node: null, doc: null, frame: null, remote: true,
  });
  toast(TX("visual.chart.picked"));
  const input = $("#text");
  if (input && !input.disabled) input.focus({ preventScroll: true });
}
function chartBarNode(fig) {
  return el("div", { class: "chart-bar", role: "toolbar", "aria-label": TX("base.chart.label") },
    el("button", { type: "button", class: "chart-act", title: TX("visual.chart.expand"), "aria-label": TX("visual.chart.expand"), onclick: () => chartExpand(fig) }, icon("expand")),
    el("button", { type: "button", class: "chart-act", title: TX("visual.chart.png"), "aria-label": TX("visual.chart.png"), text: "PNG", onclick: ev => chartSavePng(fig, ev.currentTarget) }),
    el("button", { type: "button", class: "chart-act", title: TX("visual.chart.svg"), "aria-label": TX("visual.chart.svg"), text: "SVG", onclick: () => chartSaveSvg(fig) }),
    el("button", { type: "button", class: "chart-act", title: TX("visual.chart.revise"), "aria-label": TX("visual.chart.revise"), onclick: () => chartPick(fig) }, icon("pick"), el("span", { text: TX("visual.chart.revise") })));
}
const chartImg = (svg, theme, label) => `<img class="ans-chart-${theme}" alt="${esc(label)}" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}">`;
async function chartFill(fig, waited = false) {
  if (!waited && (!fig.isConnected || fig.clientWidth === 0)) {
    fig.dataset.drawing = "1";
    const defer = typeof requestAnimationFrame === "function" ? requestAnimationFrame : cb => setTimeout(cb, 0);
    defer(() => {
      if (!fig.isConnected) { delete fig.dataset.drawing; return; }
      chartFill(fig, true);
    });
    return;
  }
  if (!fig.isConnected) { delete fig.dataset.drawing; return; }
  fig.dataset.drawing = "1";
  fig.classList.add("is-loading");
  const spec = fig.dataset.chart, label = fig.getAttribute("aria-label") || TX("base.chart.label"), r = await chartDraw(spec, fig.clientWidth);
  if (!fig.isConnected) { delete fig.dataset.drawing; fig.classList.remove("is-loading"); return; }
  fig.classList.remove("is-loading");
  if (r && r.ok) {
    fig.__chartData = { spec, label, light: r.light, dark: r.dark };
    fig.innerHTML = chartImg(r.light, "light", label) + chartImg(r.dark, "dark", label);
    fig.append(chartBarNode(fig));
  } else fig.outerHTML = `${codeBlockHtml("json", spec)}<p class="meta">${esc((r && r.note) || TX("base.chart.draw_failed"))}</p>`;
}
function chartsIn(node) {
  if (!node || node.nodeType !== 1) return;
  const figs = node.matches(".ans-chart[data-chart]") ? [node] : node.querySelectorAll(".ans-chart[data-chart]:not([data-drawing])");
  for (const f of figs) if (!f.dataset.drawing) chartFill(f);
}
