/* ---------- 120Hz rAF incremental token streaming bubble renderer ---------- */
const STREAM_UI = (() => {
  const streams = new Map();
  let rafId = 0;
  const CLEANUP_MS = 1200;
  const TAIL_MAX_CHARS = 600;

  const isFenceLine = line => /^\s*```/.test(line);

  function streamName(t, source) {
    if (typeof source === "string" && source.startsWith("lane:")) return targetName(source);
    if (t === "alert") return TX("common.alerts");
    if (t === "worklog") return TX("common.worklog");
    return botName;
  }

  function makeBubble(rec) {
    const head = el("div", { class: "mt" }, el("span", { class: "mn", text: streamName(rec.target, rec.source) }));
    const tailEl = el("p", { class: "st-tail" });
    const md = el("div", { class: "md" }, tailEl);
    const node = el("div", { class: "bm streaming", "data-stream-target": rec.target }, head, md);
    rec.node = node;
    rec.md = md;
    rec.tailEl = tailEl;
    rec.tailCode = null;
    rec.tailMode = "p";
  }

  function attachNode(rec) {
    if (!rec.node || rec.target !== target || current !== "chat") return;
    if (rec.node.parentNode === tl) return;
    csEmptyDrop();
    const anchor = tl.querySelector(":scope > .opt-send, :scope > .qd");
    if (anchor) tl.insertBefore(rec.node, anchor);
    else tl.append(rec.node);
  }

  function commitBlock(rec, blockText) {
    const text = blockText.trim();
    if (!text) return;
    const parsed = mdNode(text);
    const frag = document.createDocumentFragment();
    while (parsed.firstChild) frag.appendChild(parsed.firstChild);
    rec.md.insertBefore(frag, rec.tailEl);
  }

  function extractBlocks(rec) {
    const src = rec.tail;
    if (!src.includes("\n")) return;
    let fence = false;
    let lastCommit = 0;
    let pos = 0;
    const len = src.length;
    while (pos < len) {
      const nl = src.indexOf("\n", pos);
      if (nl < 0) break;
      const line = src.slice(pos, nl);
      const nextPos = nl + 1;
      if (isFenceLine(line)) {
        fence = !fence;
        if (!fence) {
          commitBlock(rec, src.slice(lastCommit, nextPos));
          lastCommit = nextPos;
        }
      } else if (!fence && line.trim() === "" && nextPos > lastCommit) {
        const block = src.slice(lastCommit, pos);
        if (block.trim()) commitBlock(rec, block);
        lastCommit = nextPos;
      } else if (!fence && nextPos - lastCommit >= TAIL_MAX_CHARS) {
        commitBlock(rec, src.slice(lastCommit, nextPos));
        lastCommit = nextPos;
      }
      pos = nextPos;
    }
    if (lastCommit > 0) rec.tail = src.slice(lastCommit);
  }

  function paintTail(rec) {
    const raw = rec.tail;
    const fenceOpen = /^\s*```([^\n]*)(?:\n([\s\S]*))?$/.exec(raw);
    if (fenceOpen) {
      if (rec.tailMode !== "pre") {
        const code = el("code");
        const pre = el("pre", { class: "st-tail" }, code);
        rec.tailEl.replaceWith(pre);
        rec.tailEl = pre;
        rec.tailCode = code;
        rec.tailMode = "pre";
      }
      rec.tailCode.textContent = fenceOpen[2] ?? "";
    } else {
      if (rec.tailMode !== "p") {
        const p = el("p", { class: "st-tail" });
        rec.tailEl.replaceWith(p);
        rec.tailEl = p;
        rec.tailCode = null;
        rec.tailMode = "p";
      }
      if (!raw) {
        rec.tailEl.textContent = "";
      } else {
        rec.tailEl.innerHTML = inline(raw).replace(/\n/g, "<br>");
      }
    }
  }

  function flushRecord(rec) {
    if (!rec.queue.length) return false;
    const add = rec.queue.join("");
    rec.queue.length = 0;
    if (!add) return false;
    if (!rec.node) makeBubble(rec);
    rec.tail += add;
    extractBlocks(rec);
    paintTail(rec);
    attachNode(rec);
    return rec.target === target && current === "chat";
  }

  function tick() {
    rafId = 0;
    const shouldStick = chatStick && current === "chat";
    let paintedActive = false;
    for (const rec of streams.values()) {
      if (flushRecord(rec)) paintedActive = true;
    }
    if (paintedActive && shouldStick) {
      timeline.scrollTop = timeline.scrollHeight;
    }
  }

  function schedule() {
    if (!rafId) rafId = requestAnimationFrame(tick);
  }

  function dropRecord(t) {
    const rec = streams.get(t);
    if (!rec) return null;
    if (rec.endTimer) clearTimeout(rec.endTimer);
    streams.delete(t);
    return rec;
  }

  function push(e) {
    if (!e || typeof e.delta !== "string" || !e.delta) return;
    const t = e.target || targetOfSource(e.source || "orchestrator") || MAIN;
    let rec = streams.get(t);
    if (rec && ((e.turn && rec.turn && e.turn !== rec.turn) || rec.ended)) {
      if (rec.node && rec.node.isConnected) rec.node.remove();
      dropRecord(t);
      rec = null;
    }
    if (!rec) {
      rec = {
        target: t,
        source: e.source || "",
        turn: e.turn || 0,
        queue: [],
        tail: "",
        node: null,
        md: null,
        tailEl: null,
        tailCode: null,
        tailMode: "",
        ended: false,
        endTimer: 0,
      };
      streams.set(t, rec);
    }
    rec.queue.push(e.delta);
    schedule();
  }

  function end(e) {
    if (!e) return;
    const t = e.target || targetOfSource(e.source || "orchestrator") || MAIN;
    const rec = streams.get(t);
    if (!rec) return;
    if (e.turn && rec.turn && e.turn !== rec.turn) return;
    if (e.reason === "assistant") {
      if (rec.queue.length) flushRecord(rec);
      rec.ended = true;
      if (rec.endTimer) clearTimeout(rec.endTimer);
      rec.endTimer = setTimeout(() => {
        const cur = streams.get(t);
        if (cur === rec) {
          if (cur.node && cur.node.isConnected) cur.node.remove();
          dropRecord(t);
        }
      }, CLEANUP_MS);
      return;
    }
    if (rec.node && rec.node.isConnected) rec.node.remove();
    dropRecord(t);
  }

  function swap(t, node) {
    const rec = streams.get(t);
    if (!rec) return false;
    dropRecord(t);
    if (rec.node && rec.node.parentNode === tl) {
      rec.node.replaceWith(node);
      return true;
    }
    if (rec.node && rec.node.isConnected) rec.node.remove();
    return false;
  }

  function sync(t) {
    for (const [key, rec] of streams) {
      if (!rec.node) continue;
      if (key === t && current === "chat") {
        attachNode(rec);
      } else if (rec.node.isConnected) {
        rec.node.remove();
      }
    }
  }

  return { push, end, swap, sync };
})();

function onStreamDelta(e) { STREAM_UI.push(e); }
function onStreamDeltaEnd(e) { STREAM_UI.end(e); }
function streamSwapNode(t, node) { return STREAM_UI.swap(t, node); }
function streamSyncTarget(t) { STREAM_UI.sync(t); }
