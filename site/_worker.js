const INVITE_PREFIX = "dotz-invite:v1:";
const INVITE_CODE_RE = /^dotz-invite:v1:[A-Za-z0-9_-]{32,3500}$/;
const SHORT_ID_RE = /^[A-Za-z0-9]{6,16}$/;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const MAX_BODY_BYTES = 4096;
const MAX_TIMED_TTL = 30 * 86400;
const PERMANENT_TTL = 365 * 86400;

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function randomAlnum(len) {
  const out = [];
  const limit = 256 - (256 % ALPHABET.length);
  while (out.length < len) {
    const buf = new Uint8Array(Math.max(16, (len - out.length) * 2));
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < len; i++) {
      if (buf[i] < limit) out.push(ALPHABET[buf[i] % ALPHABET.length]);
    }
  }
  return out.join("");
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function decodeBase64Url(b64u) {
  const pad = "=".repeat((4 - (b64u.length % 4)) % 4);
  const std = (b64u + pad).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(std);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function readBodyCapped(request, maxBytes) {
  const cl = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(cl) && cl > maxBytes) return { ok: false, status: 413, error: "payload_too_large" };
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (err) { void err; }
        return { ok: false, status: 413, error: "payload_too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

function validateInviteCode(code, nowMs) {
  if (typeof code !== "string" || !INVITE_CODE_RE.test(code)) {
    return { ok: false, error: "invalid_code" };
  }
  let payload;
  try {
    payload = JSON.parse(decodeBase64Url(code.slice(INVITE_PREFIX.length)));
  } catch (err) {
    void err;
    return { ok: false, error: "invalid_payload" };
  }
  if (!payload || typeof payload !== "object") return { ok: false, error: "invalid_payload" };
  const p = payload.profile;
  if (
    payload.v !== 1 ||
    typeof payload.nonce !== "string" || !payload.nonce ||
    typeof payload.sig !== "string" || !payload.sig ||
    !p || typeof p !== "object" ||
    typeof p.userId !== "string" || !p.userId ||
    typeof p.displayName !== "string" ||
    typeof p.signPub !== "string" || !p.signPub ||
    typeof p.kxPub !== "string" || !p.kxPub ||
    (payload.note !== undefined && typeof payload.note !== "string") ||
    typeof payload.expiresAt !== "string"
  ) {
    return { ok: false, error: "invalid_fields" };
  }
  let spaceTitle = "";
  let spaceRole = "";
  if (payload.space !== undefined) {
    const sp = payload.space;
    if (
      !sp || typeof sp !== "object" ||
      typeof sp.id !== "string" || !sp.id.trim() ||
      typeof sp.title !== "string" || !sp.title.trim() ||
      (sp.role !== "editor" && sp.role !== "viewer")
    ) {
      return { ok: false, error: "invalid_fields" };
    }
    spaceTitle = sp.title.trim().slice(0, 60);
    spaceRole = sp.role;
  }
  let expirationTtl = PERMANENT_TTL;
  if (payload.expiresAt !== "") {
    const expMs = Date.parse(payload.expiresAt);
    if (!Number.isFinite(expMs)) return { ok: false, error: "invalid_expiry" };
    if (expMs <= nowMs) return { ok: false, error: "invite_expired" };
    expirationTtl = Math.max(60, Math.min(MAX_TIMED_TTL, Math.ceil((expMs - nowMs) / 1000)));
  }
  return {
    ok: true,
    note: typeof payload.note === "string" ? payload.note.trim().slice(0, 120) : "",
    spaceTitle,
    spaceRole,
    expiresAt: payload.expiresAt,
    expirationTtl,
  };
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeInlineJson(obj) {
  return JSON.stringify(obj)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function injectHeadScript(html, obj) {
  const tag = `<script id="dotz-invite-data" type="application/json">${safeInlineJson(obj)}</script>`;
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, () => `${tag}\n</head>`);
  return `${html}\n${tag}`;
}

function applyDynamicMeta(html, meta) {
  const eTitle = escapeHtml(meta.title);
  const eDesc = escapeHtml(meta.desc);
  const eUrl = escapeHtml(meta.ogUrl);
  const eImg = escapeHtml(meta.ogImg);
  return html
    .replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${eTitle}</title>`)
    .replace(/<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i, () => `<meta property="og:title" content="${eTitle}">`)
    .replace(/<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i, () => `<meta property="og:description" content="${eDesc}">`)
    .replace(/<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i, () => `<meta property="og:url" content="${eUrl}">`)
    .replace(/<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/i, () => `<meta property="og:image" content="${eImg}">`)
    .replace(/<meta\s+property="og:image:alt"\s+content="[^"]*"\s*\/?>/i, () => `<meta property="og:image:alt" content="${eTitle}">`)
    .replace(/<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i, () => `<meta name="twitter:title" content="${eTitle}">`)
    .replace(/<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i, () => `<meta name="twitter:description" content="${eDesc}">`)
    .replace(/<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/?>/i, () => `<meta name="twitter:image" content="${eImg}">`);
}

function isStoredExpired(expiresAt, nowMs) {
  if (!expiresAt) return false;
  const ms = Date.parse(expiresAt);
  return !Number.isFinite(ms) || ms <= nowMs;
}

async function handleCreate(request, env, url) {
  if (!env || !env.INVITES) return jsonRes({ error: "shortener_unavailable" }, 503);
  const raw = await readBodyCapped(request, MAX_BODY_BYTES);
  if (!raw.ok) return jsonRes({ error: raw.error }, raw.status);
  let parsed;
  try {
    parsed = JSON.parse(raw.text);
  } catch (err) {
    void err;
    return jsonRes({ error: "invalid_json" }, 400);
  }
  const valid = validateInviteCode(parsed && parsed.code, Date.now());
  if (!valid.ok) return jsonRes({ error: valid.error }, 400);

  let id = randomAlnum(8);
  const existing = await env.INVITES.get(`inv:${id}`);
  if (existing !== null) {
    id = randomAlnum(8);
    if ((await env.INVITES.get(`inv:${id}`)) !== null) {
      return jsonRes({ error: "id_collision" }, 503);
    }
  }
  const revokeToken = randomAlnum(24);
  const revokeHash = await sha256Hex(revokeToken);
  const record = {
    code: parsed.code,
    note: valid.note,
    ...(valid.spaceTitle ? { spaceTitle: valid.spaceTitle, spaceRole: valid.spaceRole } : {}),
    expiresAt: valid.expiresAt,
    revokeHash,
  };
  await env.INVITES.put(`inv:${id}`, JSON.stringify(record), { expirationTtl: valid.expirationTtl });
  return jsonRes({ ok: true, id, url: `${url.origin}/i/${id}`, revokeToken }, 201);
}

async function handleDelete(request, env, id) {
  if (!env || !env.INVITES) return jsonRes({ error: "shortener_unavailable" }, 503);
  if (!SHORT_ID_RE.test(id)) return jsonRes({ error: "invalid_id" }, 400);
  const auth = request.headers.get("authorization") || "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  if (!m) return jsonRes({ error: "unauthorized" }, 403);
  const raw = await env.INVITES.get(`inv:${id}`);
  if (raw === null) return jsonRes({ error: "not_found" }, 404);
  let record;
  try {
    record = JSON.parse(raw);
  } catch (err) {
    void err;
    return jsonRes({ error: "not_found" }, 404);
  }
  const hash = await sha256Hex(m[1]);
  if (!record || !constantTimeEqual(hash, record.revokeHash)) {
    return jsonRes({ error: "forbidden" }, 403);
  }
  await env.INVITES.delete(`inv:${id}`);
  return jsonRes({ ok: true }, 200);
}

async function handleShortPage(request, env, url, id) {
  const baseRes = await env.ASSETS.fetch(new Request(new URL("/invite/index.html", request.url)));
  let html = await baseRes.text();
  let record = null;
  if (SHORT_ID_RE.test(id) && env && env.INVITES) {
    const raw = await env.INVITES.get(`inv:${id}`);
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.code === "string" && !isStoredExpired(parsed.expiresAt, Date.now())) {
          record = parsed;
        }
      } catch (err) {
        void err;
      }
    }
  }
  if (record) {
    const note = typeof record.note === "string" ? record.note.trim().slice(0, 120) : "";
    const spaceTitle = typeof record.spaceTitle === "string" ? record.spaceTitle.trim().slice(0, 60) : "";
    const title = spaceTitle ? `${spaceTitle} · dotz 초대` : "dotz 초대";
    const desc = spaceTitle
      ? (note ? `${note} · 눌러서 내 dotz에서 바로 참여하세요` : "눌러서 내 dotz에서 바로 참여하세요")
      : (note ? `${note} · 눌러서 내 dotz에서 바로 연결하세요` : "눌러서 내 dotz에서 바로 연결하세요");
    html = applyDynamicMeta(html, {
      title,
      desc,
      ogUrl: `${url.origin}/i/${id}`,
      ogImg: `${url.origin}/invite/og.png`,
    });
    html = injectHeadScript(html, { code: record.code });
  } else {
    html = applyDynamicMeta(html, {
      title: "만료된 초대 · dotz",
      desc: "초대 링크가 만료되었거나 유효하지 않아요",
      ogUrl: `${url.origin}/i/${id}`,
      ogImg: `${url.origin}/invite/og.png`,
    });
    html = injectHeadScript(html, { expired: true });
  }
  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "private, no-store",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (request.method === "POST" && p === "/api/invite") {
      return handleCreate(request, env, url);
    }
    const delMatch = /^\/api\/invite\/([^/]+)$/.exec(p);
    if (request.method === "DELETE" && delMatch) {
      return handleDelete(request, env, delMatch[1]);
    }
    const pageMatch = /^\/i\/([^/]+)\/?$/.exec(p);
    if ((request.method === "GET" || request.method === "HEAD") && pageMatch) {
      return handleShortPage(request, env, url, pageMatch[1]);
    }
    if ((request.method === "GET" || request.method === "HEAD") && (p === "/invite" || p === "/invite/" || p === "/invite/index.html")) {
      const res = await env.ASSETS.fetch(request);
      const ct = res.headers.get("content-type") || "";
      if (!res.ok || !ct.includes("text/html")) return res;
      let html = await res.text();
      const ogUrl = escapeHtml(`${url.origin}/invite/`);
      const ogImg = escapeHtml(`${url.origin}/invite/og.png`);
      html = html
        .replace(/<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i, () => `<meta property="og:url" content="${ogUrl}">`)
        .replace(/<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/i, () => `<meta property="og:image" content="${ogImg}">`)
        .replace(/<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/?>/i, () => `<meta name="twitter:image" content="${ogImg}">`);
      const headers = new Headers(res.headers);
      headers.delete("content-length");
      return new Response(request.method === "HEAD" ? null : html, { status: res.status, headers });
    }
    return env.ASSETS.fetch(request);
  },
};
