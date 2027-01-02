import { afterAll, expect, test } from "bun:test";
import { setupEnv } from "../features/reply-drafts/test/helpers.ts";
import { HUB_TOKEN } from "./config.ts";
import { broadcast } from "./events.ts";
import { msg } from "./i18n.ts";
import { makeRoute } from "./routes.ts";
import { createStateCache } from "./routes-util.ts";
import { advance } from "./runtime/test-clock.ts";

// What the web shows as it comes (web/js/01-notice-ko.js turns any English text into one generic line) is the catalog entry of the install language.
const env = setupEnv();
afterAll(env.cleanup);
const route = makeRoute({ busyNow: () => [], restartGateway: () => "", restartGatewayNow: () => "" });
const call = async (method: string, path: string) => {
	const res = (await route(new Request(`http://hub.test${path}`, { method, headers: { "x-dotz-token": HUB_TOKEN, "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) })))!;
	return { status: res.status, error: ((await res.json()) as { error: string }).error };
};

test("cancelling or sending a queued message that is already gone is a 404 with the catalog text", async () => {
	expect(await call("DELETE", "/api/queue/gone")).toEqual({ status: 404, error: msg().refuse.queueGone });
	expect(await call("POST", "/api/queue/gone/send")).toEqual({ status: 404, error: msg().refuse.queueGone });
});

test("an unknown or finished subagent is a 404 with the catalog text", async () => {
	expect(await call("GET", "/api/subagents/gone")).toEqual({ status: 404, error: msg().refuse.subagentGone });
});

test("mail routes in a process without mail answer 503 with the catalog text", async () => {
	for (const path of ["/api/mail/compose", "/api/mail/reconcile", "/api/mail"]) expect(await call("POST", path)).toEqual({ status: 503, error: msg().refuse.mailNotReady });
});

test("/api/state includes live convs/runs/waitlist and unknown app settings returns 404", async () => {
	const stateRes = await route(new Request("http://hub.test/api/state", { headers: { "x-dotz-token": HUB_TOKEN } }));
	expect(stateRes?.status).toBe(200);
	const body = (await stateRes!.json()) as { runs: unknown; convs: unknown; waitlist: unknown };
	expect([typeof body.runs, Array.isArray(body.convs), Array.isArray(body.waitlist)]).toEqual(["object", true, true]);
	expect(await call("GET", "/api/integrations/unknown/settings")).toMatchObject({ status: 404 });
});

test("createStateCache memoizes within TTL, invalidates immediately, and /api/state reuses ETag until broadcast", async () => {
	let builds = 0;
	const cache = createStateCache<number>(200, 2);
	expect(cache.get("a", () => ++builds)).toBe(1);
	expect(cache.get("a", () => ++builds)).toBe(1);
	await advance(199);
	expect(cache.get("a", () => ++builds)).toBe(1);
	await advance(1);
	expect(cache.get("a", () => ++builds)).toBe(2);
	cache.invalidate();
	expect(cache.get("a", () => ++builds)).toBe(3);
	expect(cache.get("a", () => ++builds, true)).toBe(4);

	process.env.DOTZ_TEST_STATE_CACHE = "1";
	try {
		const r1 = await route(new Request("http://hub.test/api/state?limit=0", { headers: { "x-dotz-token": HUB_TOKEN } }));
		const etag = r1!.headers.get("etag")!;
		const r2 = await route(new Request("http://hub.test/api/state?limit=0", { headers: { "x-dotz-token": HUB_TOKEN, "if-none-match": etag } }));
		expect(r2!.status).toBe(304);
		broadcast({ kind: "status" });
		const r3 = await route(new Request("http://hub.test/api/state?limit=0", { headers: { "x-dotz-token": HUB_TOKEN } }));
		expect(r3!.status).toBe(200);
	} finally {
		delete process.env.DOTZ_TEST_STATE_CACHE;
	}
});
