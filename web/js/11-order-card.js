const ORD_STUB = new Map();

function orderHasCard(data) {
  return !!(data && typeof data === "object" && typeof data.id === "string" && data.id);
}

function ordStubGet(id) {
  return id ? ORD_STUB.get(id) || null : null;
}

function ordStubSet(order) {
  if (!orderHasCard(order)) return;
  ORD_STUB.set(order.id, order);
}

function orderCardNode(data, opts = {}) {
  if (!orderHasCard(data)) return el("div", { class: "ord-host" });
  const prev = ordStubGet(data.id);
  const seed = prev && prev.updatedAt && data.updatedAt && prev.updatedAt > data.updatedAt ? prev : data;
  ordStubSet(seed);
  const flat = !!(opts && (opts.inHub || opts.inSheet));
  const merchantName = (seed.merchant && seed.merchant.name) || "";
  const host = el("div", { class: flat ? "ord-host ord-flat" : "ord-host", "data-ord-id": seed.id },
    el("div", { class: "ord-skel" },
      merchantName ? el("div", { class: "ord-skel-m", text: merchantName }) : null,
      seed.title ? el("div", { class: "ord-skel-t", text: seed.title }) : null,
      el("div", { class: "ord-skel-bar" })));
  if (typeof orderRenderCard === "function") {
    orderRenderCard(host, ordStubGet(seed.id) || seed, opts);
  } else if (typeof loadChunk === "function") {
    loadChunk("orders").then(() => {
      if (typeof orderRenderCard === "function") {
        orderRenderCard(host, ordStubGet(seed.id) || seed, opts);
      }
    }).catch(e => console.warn(e));
  }
  return host;
}

function orderLive(e) {
  if (!e || e.kind !== "order_updated" || !orderHasCard(e.order)) return;
  ordStubSet(e.order);
  if (typeof orderLiveUpdate === "function") orderLiveUpdate(e.order);
}
