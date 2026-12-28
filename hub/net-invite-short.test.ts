import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worker from "../site/_worker.js";
import { createInvite, parseInviteCode } from "./net-contacts.ts";
import { loadOrCreateIdentity } from "./net-crypto.ts";
import {
	createShortInviteLink,
	extractShortInviteUrl,
	resolveShortInviteUrl,
	revokeShortInviteLink,
} from "./net-invite-short.ts";

const SITE_INVITE_HTML = readFileSync(join(import.meta.dir, "..", "site", "invite", "index.html"), "utf8");

function makeMockEnv() {
	const store = new Map<string, { value: string; ttl?: number }>();
	const assetsCalls: string[] = [];
	const env = {
		INVITES: {
			async get(key: string) {
				return store.get(key)?.value ?? null;
			},
			async put(key: string, value: string, opts?: { expirationTtl?: number }) {
				store.set(key, { value, ttl: opts?.expirationTtl });
			},
			async delete(key: string) {
				store.delete(key);
			},
		},
		ASSETS: {
			async fetch(req: Request) {
				const u = new URL(req.url);
				assetsCalls.push(u.pathname);
				if (u.pathname === "/invite/index.html") {
					return new Response(SITE_INVITE_HTML, {
						status: 200,
						headers: { "content-type": "text/html; charset=utf-8" },
					});
				}
				return new Response(`asset:${u.pathname}`, { status: 200 });
			},
		},
	};
	return { env, store, assetsCalls };
}

function makeInviteCode(opts?: { displayName?: string; note?: string; space?: { id: string; title: string; role: "editor" | "viewer" }; ttlHours?: number; now?: number }) {
	const dir = mkdtempSync(join(tmpdir(), "dotz-short-inv-"));
	try {
		loadOrCreateIdentity(dir, opts?.displayName ?? "Alice");
		return createInvite(dir, { note: opts?.note, space: opts?.space, ttlHours: opts?.ttlHours ?? 24, now: opts?.now }).code;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("site/_worker.js POST /api/invite creates 8-char short link with proper TTL and rejects invalid/expired/oversized payloads", async () => {
	const { env, store } = makeMockEnv();
	const timedCode = makeInviteCode({ displayName: "Alice", note: "주말 약속", ttlHours: 24 });

	const noKvRes = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: timedCode }),
		}),
		{ ASSETS: env.ASSETS },
	);
	expect(noKvRes.status).toBe(503);
	expect(await noKvRes.json()).toEqual({ error: "shortener_unavailable" });

	const okRes = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: timedCode }),
		}),
		env,
	);
	expect(okRes.status).toBe(201);
	expect(okRes.headers.get("cache-control")).toBe("no-store");
	const created = (await okRes.json()) as { ok: boolean; id: string; url: string; revokeToken: string };
	expect(created.ok).toBe(true);
	expect(created.id).toMatch(/^[A-Za-z0-9]{8}$/);
	expect(created.url).toBe(`https://dotz-1fv.pages.dev/i/${created.id}`);
	expect(created.revokeToken).toMatch(/^[A-Za-z0-9]{24}$/);

	const stored = store.get(`inv:${created.id}`);
	expect(stored).toBeDefined();
	expect(stored!.ttl).toBeGreaterThanOrEqual(86000);
	expect(stored!.ttl).toBeLessThanOrEqual(86460);
	const storedJson = JSON.parse(stored!.value) as Record<string, unknown>;
	expect(storedJson.code).toBe(timedCode);
	expect(storedJson.displayName).toBeUndefined();
	expect(storedJson.note).toBe("주말 약속");
	expect(storedJson.revokeHash).toMatch(/^[0-9a-f]{64}$/);
	expect(storedJson.revokeHash).not.toBe(created.revokeToken);

	const permCode = makeInviteCode({ displayName: "PermUser", ttlHours: 0 });
	const permRes = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: permCode }),
		}),
		env,
	);
	expect(permRes.status).toBe(201);
	const permData = (await permRes.json()) as { id: string };
	expect(store.get(`inv:${permData.id}`)?.ttl).toBe(365 * 86400);

	const expiredCode = makeInviteCode({ displayName: "Old", ttlHours: 1, now: Date.now() - 10 * 3_600_000 });
	const expRes = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: expiredCode }),
		}),
		env,
	);
	expect(expRes.status).toBe(400);

	const badCodeRes = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: "not-a-dotz-invite" }),
		}),
		env,
	);
	expect(badCodeRes.status).toBe(400);

	const badJsonRes = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{broken",
		}),
		env,
	);
	expect(badJsonRes.status).toBe(400);

	const bigRes = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: `dotz-invite:v1:${"A".repeat(4200)}` }),
		}),
		env,
	);
	expect(bigRes.status).toBe(413);
});

test("site/_worker.js GET/HEAD /i/:id injects escaped dynamic OG tags and JSON data, handles missing/expired, and passes through other routes", async () => {
	const { env, store, assetsCalls } = makeMockEnv();
	const xssName = `Bob"><script>alert(1)</script>&'$&`;
	const xssNote = `</script><img src=x onerror=alert(2)> & $1`;
	const code = makeInviteCode({ displayName: xssName, note: xssNote, ttlHours: 24 });

	const createRes = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code }),
		}),
		env,
	);
	const { id } = (await createRes.json()) as { id: string };

	const getRes = await worker.fetch(new Request(`https://dotz-1fv.pages.dev/i/${id}`), env);
	expect(getRes.status).toBe(200);
	expect(getRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
	expect(getRes.headers.get("cache-control")).toBe("private, no-store");
	const html = await getRes.text();

	expect(html).not.toContain("<script>alert(1)</script>");
	expect(html).not.toContain("<img src=x onerror=alert(2)>");
	expect(html).not.toContain("Bob");
	expect(html).toContain("<title>dotz 초대</title>");
	expect(html).toContain(`property="og:title" content="dotz 초대"`);
	expect(html).toContain(`name="twitter:title" content="dotz 초대"`);
	expect(html).toContain(`property="og:url" content="https://dotz-1fv.pages.dev/i/${id}"`);
	expect(html).toContain(`property="og:image" content="https://dotz-1fv.pages.dev/invite/og.png"`);
	expect(html).toContain(`property="og:description" content="&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt; &amp; $1 · 눌러서 내 dotz에서 바로 연결하세요"`);
	const scriptMatch = /<script id="dotz-invite-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
	expect(scriptMatch).not.toBeNull();
	expect(JSON.parse(scriptMatch![1]!)).toEqual({ code });

	const headRes = await worker.fetch(new Request(`https://dotz-1fv.pages.dev/i/${id}`, { method: "HEAD" }), env);
	expect(headRes.status).toBe(200);
	expect(await headRes.text()).toBe("");

	const missingRes = await worker.fetch(new Request("https://dotz-1fv.pages.dev/i/NoSuch99"), env);
	expect(missingRes.status).toBe(200);
	const missingHtml = await missingRes.text();
	expect(missingHtml).toContain(`<script id="dotz-invite-data" type="application/json">{"expired":true}</script>`);

	store.set("inv:Exp12345", {
		value: JSON.stringify({ code, note: "", expiresAt: new Date(Date.now() - 60_000).toISOString(), revokeHash: "0".repeat(64) }),
	});
	const expPage = await worker.fetch(new Request("https://dotz-1fv.pages.dev/i/Exp12345"), env);
	expect(expPage.status).toBe(200);
	expect(await expPage.text()).toContain(`{"expired":true}`);

	const passRes = await worker.fetch(new Request("https://dotz-1fv.pages.dev/invite/og.png"), env);
	expect(passRes.status).toBe(200);
	expect(await passRes.text()).toBe("asset:/invite/og.png");
	expect(assetsCalls).toContain("/invite/og.png");
});

test("site/_worker.js DELETE /api/invite/:id enforces Bearer revokeToken and deletes on valid token", async () => {
	const { env } = makeMockEnv();
	const code = makeInviteCode({ displayName: "Alice", ttlHours: 24 });
	const createRes = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code }),
		}),
		env,
	);
	const { id, revokeToken } = (await createRes.json()) as { id: string; revokeToken: string };

	const noAuth = await worker.fetch(new Request(`https://dotz-1fv.pages.dev/api/invite/${id}`, { method: "DELETE" }), env);
	expect(noAuth.status).toBe(403);

	const wrongAuth = await worker.fetch(
		new Request(`https://dotz-1fv.pages.dev/api/invite/${id}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${"wrong-".repeat(4)}` },
		}),
		env,
	);
	expect(wrongAuth.status).toBe(403);

	const notFound = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite/Missing9", {
			method: "DELETE",
			headers: { authorization: `Bearer ${revokeToken}` },
		}),
		env,
	);
	expect(notFound.status).toBe(404);

	const delOk = await worker.fetch(
		new Request(`https://dotz-1fv.pages.dev/api/invite/${id}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${revokeToken}` },
		}),
		env,
	);
	expect(delOk.status).toBe(200);
	expect(await delOk.json()).toEqual({ ok: true });

	const afterDel = await worker.fetch(new Request(`https://dotz-1fv.pages.dev/i/${id}`), env);
	expect(await afterDel.text()).toContain(`{"expired":true}`);
});

test("hub/net-invite-short.ts client creates, resolves, revokes, skips in test env without fetch, and blocks SSRF", async () => {
	const { env } = makeMockEnv();
	const workerFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const req = input instanceof Request ? input : new Request(String(input), init);
		return worker.fetch(req, env);
	}) as typeof fetch;

	const code = makeInviteCode({ displayName: "ClientAlice", note: "짧은 링크" });

	expect(await createShortInviteLink(code, "https://dotz-1fv.pages.dev/invite/")).toBeNull();

	const created = await createShortInviteLink(code, "https://dotz-1fv.pages.dev/invite/", { fetch: workerFetch });
	expect(created).not.toBeNull();
	expect(created!.url).toMatch(/^https:\/\/dotz-1fv\.pages\.dev\/i\/[A-Za-z0-9]{8}$/);
	expect(created!.url.length).toBe(37);

	expect(extractShortInviteUrl(`초대예요:\n${created!.url}`)).toBe(created!.url);
	expect(extractShortInviteUrl("https://example.com/about")).toBeNull();

	const resolved = await resolveShortInviteUrl(`링크: ${created!.url}`, { fetch: workerFetch });
	expect(resolved).toBe(code);
	expect(parseInviteCode(resolved!).profile.displayName).toBe("ClientAlice");

	for (const unsafe of [
		"http://127.0.0.1:7420/i/Ab3xK9mQ",
		"https://10.0.0.1/i/Ab3xK9mQ",
		"https://169.254.169.254/i/Ab3xK9mQ",
		"http://dotz-1fv.pages.dev/i/Ab3xK9mQ",
		"https://metadata.google.internal/i/Ab3xK9mQ",
	]) {
		expect(await resolveShortInviteUrl(unsafe, { fetch: workerFetch, allowLoopback: false })).toBeNull();
	}

	const evilOriginFetch = (async () =>
		new Response(JSON.stringify({ ok: true, id: "Ab3xK9mQ", url: "https://evil.example/i/Ab3xK9mQ", revokeToken: "x".repeat(24) }), {
			status: 201,
			headers: { "content-type": "application/json" },
		})) as unknown as typeof fetch;
	expect(await createShortInviteLink(code, "https://dotz-1fv.pages.dev/invite/", { fetch: evilOriginFetch })).toBeNull();

	const revoked = await revokeShortInviteLink(created!.url, created!.id, created!.revokeToken, { fetch: workerFetch });
	expect(revoked).toBe(true);
	expect(await resolveShortInviteUrl(created!.url, { fetch: workerFetch })).toBeNull();
});

test("site/_worker.js stores spaceTitle/spaceRole without displayName, renders space OG tags with XSS escaping, and rejects invalid space payloads", async () => {
	const { env, store } = makeMockEnv();
	const xssTitle = `도쿄"><script>alert(9)</script>&'$&`;
	const codeWithNote = makeInviteCode({
		displayName: "SecretAlice",
		note: `일정 <img src=x onerror=alert(3)>`,
		space: { id: "tokyo-trip", title: xssTitle, role: "editor" },
		ttlHours: 24,
	});
	const codeNoNote = makeInviteCode({
		displayName: "SecretBob",
		space: { id: "home-buy", title: "신혼집 매수 플레이북", role: "viewer" },
		ttlHours: 24,
	});

	const res1 = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: codeWithNote }),
		}),
		env,
	);
	expect(res1.status).toBe(201);
	const { id: id1 } = (await res1.json()) as { id: string };
	const stored1 = JSON.parse(store.get(`inv:${id1}`)!.value) as Record<string, unknown>;
	expect(stored1.displayName).toBeUndefined();
	expect(stored1.spaceTitle).toBe(xssTitle);
	expect(stored1.spaceRole).toBe("editor");

	const page1 = await (await worker.fetch(new Request(`https://dotz-1fv.pages.dev/i/${id1}`), env)).text();
	expect(page1).not.toContain("SecretAlice");
	expect(page1).not.toContain("<script>alert(9)</script>");
	expect(page1).not.toContain("<img src=x onerror=alert(3)>");
	const escapedTitle = `도쿄&quot;&gt;&lt;script&gt;alert(9)&lt;/script&gt;&amp;&#39;$&amp; · dotz 초대`;
	expect(page1).toContain(`<title>${escapedTitle}</title>`);
	expect(page1).toContain(`property="og:title" content="${escapedTitle}"`);
	expect(page1).toContain(`name="twitter:title" content="${escapedTitle}"`);
	expect(page1).toContain(`property="og:image:alt" content="${escapedTitle}"`);
	expect(page1).toContain(`property="og:description" content="일정 &lt;img src=x onerror=alert(3)&gt; · 눌러서 내 dotz에서 바로 참여하세요"`);

	const res2 = await worker.fetch(
		new Request("https://dotz-1fv.pages.dev/api/invite", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: codeNoNote }),
		}),
		env,
	);
	expect(res2.status).toBe(201);
	const { id: id2 } = (await res2.json()) as { id: string };
	const page2 = await (await worker.fetch(new Request(`https://dotz-1fv.pages.dev/i/${id2}`), env)).text();
	expect(page2).not.toContain("SecretBob");
	expect(page2).toContain(`<title>신혼집 매수 플레이북 · dotz 초대</title>`);
	expect(page2).toContain(`property="og:title" content="신혼집 매수 플레이북 · dotz 초대"`);
	expect(page2).toContain(`property="og:description" content="눌러서 내 dotz에서 바로 참여하세요"`);

	const basePayload = JSON.parse(Buffer.from(codeNoNote.slice("dotz-invite:v1:".length), "base64url").toString("utf8"));
	for (const badSpace of [null, "bad", { id: "", title: "x", role: "editor" }, { id: "a", title: "", role: "editor" }, { id: "a", title: "x", role: "owner" }]) {
		const badCode = `dotz-invite:v1:${Buffer.from(JSON.stringify({ ...basePayload, space: badSpace }), "utf8").toString("base64url")}`;
		const badRes = await worker.fetch(
			new Request("https://dotz-1fv.pages.dev/api/invite", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ code: badCode }),
			}),
			env,
		);
		expect(badRes.status).toBe(400);
	}
});
