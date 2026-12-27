import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeSpaces } from "./routes-spaces.ts";
import { createSpace } from "./spaces.ts";
import { fetchSpaceExternalData, isHostAllowed, normalizeAllowedHosts } from "./spaces-fetch.ts";
import { writeSpaceSharing } from "./spaces-sync-core.ts";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-spaces-fetch-test-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("normalizeAllowedHosts and isHostAllowed accept exact/wildcard public domains and reject wildcards/IPs/private hosts", () => {
	expect(normalizeAllowedHosts(["https://new.land.naver.com/complexes/1", "*.naver.com", "APIS.DATA.GO.KR"])).toEqual([
		"new.land.naver.com",
		"*.naver.com",
		"apis.data.go.kr",
	]);
	expect(isHostAllowed("fin.land.naver.com", ["*.naver.com"])).toBe(true);
	expect(isHostAllowed("naver.com", ["*.naver.com"])).toBe(false);
	expect(isHostAllowed("evilnaver.com", ["*.naver.com"])).toBe(false);
	expect(isHostAllowed("apis.data.go.kr", ["apis.data.go.kr"])).toBe(true);

	expect(() => normalizeAllowedHosts(["*"])).toThrow();
	expect(() => normalizeAllowedHosts(["localhost"])).toThrow();
	expect(() => normalizeAllowedHosts(["127.0.0.1"])).toThrow();
	expect(() => normalizeAllowedHosts(["my-mac.ts.net"])).toThrow();
	expect(() => normalizeAllowedHosts(["internal.local"])).toThrow();
});

test("fetchSpaceExternalData enforces allowedHosts, owner-only gate, SSRF guard, redirect allowlist, and parses live JSON", async () => {
	createSpace(dir, {
		id: "no-hosts",
		title: "No Hosts",
		html: "<!doctype html><html><head></head><body>ok</body></html>",
	});
	await expect(fetchSpaceExternalData(dir, "no-hosts", { url: "https://apis.data.go.kr/test" })).rejects.toThrow("allowedHosts");

	createSpace(dir, {
		id: "real-estate",
		title: "부동산 트래킹",
		html: "<!doctype html><html><head></head><body>ok</body></html>",
		refresh: { allowedHosts: ["loopback.test", "apis.data.go.kr"] },
	});

	await expect(fetchSpaceExternalData(dir, "real-estate", { url: "https://evil.example.com/leak" })).rejects.toThrow("허용 목록에 없는");
	await expect(fetchSpaceExternalData(dir, "real-estate", { url: "http://127.0.0.1:9999/secret" })).rejects.toThrow();

	const liveServer = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req) {
			const p = new URL(req.url).pathname;
			if (p === "/prices") {
				return Response.json({ complex: "반포자이", minPriceMan: 345000, count: 12 });
			}
			if (p === "/redir-evil") {
				return Response.redirect("https://evil.example.com/leak", 302);
			}
			if (p === "/waf") {
				return new Response("<html><body>Verify you are human (turnstile)</body></html>", { status: 403, headers: { "content-type": "text/html" } });
			}
			if (p === "/rate") {
				return new Response("too many requests", { status: 429 });
			}
			return new Response("not found", { status: 404 });
		},
	});
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	try {
		const res = await fetchSpaceExternalData(dir, "real-estate", { url: `http://127.0.0.1:${liveServer.port}/prices` });
		expect(res.ok).toBe(true);
		expect(res.status).toBe(200);
		expect(res.json).toEqual({ complex: "반포자이", minPriceMan: 345000, count: 12 });
		expect(res.truncated).toBe(false);

		// Anti-bot / rate-limit responses are surfaced explicitly instead of silent failure
		const waf = await fetchSpaceExternalData(dir, "real-estate", { url: `http://127.0.0.1:${liveServer.port}/waf` });
		expect(waf.ok).toBe(false);
		expect(waf.blocked).toBe(true);
		expect(waf.blockReason).toBe("anti_bot");

		const rate = await fetchSpaceExternalData(dir, "real-estate", { url: `http://127.0.0.1:${liveServer.port}/rate` });
		expect(rate.ok).toBe(false);
		expect(rate.blocked).toBe(true);
		expect(rate.blockReason).toBe("rate_limited");

		// Redirect to disallowed host is blocked
		await expect(fetchSpaceExternalData(dir, "real-estate", { url: `http://127.0.0.1:${liveServer.port}/redir-evil` })).rejects.toThrow("허용 목록에 없는");

		// Route POST /api/spaces/:id/fetch works end-to-end
		const req = new Request(`http://localhost/api/spaces/real-estate/fetch`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ url: `http://127.0.0.1:${liveServer.port}/prices` }),
		});
		const routeRes = await routeSpaces(req, new URL(req.url), {
			dataDir: dir,
			broadcast: () => undefined,
			fileRoots: () => [],
			listedFiles: () => new Set(),
			actor: "owner",
		});
		expect(routeRes?.status).toBe(200);
		const body = await routeRes!.json() as { ok: boolean; json: { complex: string } };
		expect(body.ok).toBe(true);
		expect(body.json.complex).toBe("반포자이");

		// Non-owner shared Space is blocked from live external fetch
		writeSpaceSharing(dir, {
			sharedId: "sh-1",
			spaceId: "real-estate",
			ownerId: "dotz:alice",
			role: "editor",
			spaceKey: "k".repeat(32),
			keyVersion: 1,
			lamport: 1,
			keyClocks: {},
			itemClocks: {},
			seenOps: [],
			members: [],
			activity: [],
		});
		await expect(fetchSpaceExternalData(dir, "real-estate", { url: `http://127.0.0.1:${liveServer.port}/prices` })).rejects.toThrow("공유받은 스페이스");
	} finally {
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
		liveServer.stop(true);
	}
});
