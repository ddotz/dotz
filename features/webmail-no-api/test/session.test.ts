import { afterAll, expect, test } from "bun:test";
import { classifyList, fetchList, keepalive } from "../lib/session.ts";
import { type Ctx } from "../lib/config.ts";
import { startFakeServer, mkMail } from "./fakeserver.ts";

const srv = startFakeServer([mkMail(2), mkMail(1)]);
const ctx: Ctx = { fetch: (...a) => fetch(...a), cookieHeader: srv.cookieHeader, now: () => 0, sleep: async () => {}, log: () => {} };
afterAll(() => srv.close());

test("classifyList: array = ok, redirect/401/login page = logged out", () => {
	expect(classifyList(srv.spec, 200, JSON.stringify({ mails: [] })).kind).toBe("ok");
	expect(classifyList(srv.spec, 302, "").kind).toBe("loggedout");
	expect(classifyList(srv.spec, 401, "").kind).toBe("loggedout");
	expect(classifyList(srv.spec, 200, "<html><form>password</form></html>").kind).toBe("loggedout");
	expect(classifyList(srv.spec, 200, JSON.stringify({ nope: 1 })).kind).toBe("loggedout");
});

test("keepalive returns an etag, then 304 not-modified when nothing changed", async () => {
	const cookie = await srv.cookieHeader();
	const first = await keepalive(ctx, srv.spec, cookie, {});
	expect(first.status).toBe("ok");
	expect(first.etag).toBeTruthy();
	expect(Array.isArray((first.body as any).mails)).toBe(true);

	const second = await keepalive(ctx, srv.spec, cookie, { etag: first.etag });
	expect(second.status).toBe("notmodified");
});

test("classifyList: 429 is rate_limited and 5xx is error before checking listPath or HTML login patterns", () => {
	expect(classifyList(srv.spec, 429, JSON.stringify({ error: "too many requests" })).kind).toBe("rate_limited");
	expect(classifyList(srv.spec, 429, "<html>login required</html>").kind).toBe("rate_limited");
	expect(classifyList(srv.spec, 503, JSON.stringify({ error: "unavailable" })).kind).toBe("error");
	expect(classifyList(srv.spec, 502, "<html>password</html>").kind).toBe("error");
});

test("fetchList and keepalive retry idempotent GET 429/503 up to 2 times with Retry-After + jitter, never retrying POST", async () => {
	const sleeps: number[] = [];
	let tries = 0;
	const retryCtx: Ctx = {
		cookieHeader: async () => "s=1",
		now: () => 1_700_000_000_000,
		sleep: async ms => void sleeps.push(ms),
		log: () => {},
		fetch: (async () => {
			tries++;
			if (tries <= 2) return new Response("{}", { status: tries === 1 ? 429 : 503, headers: { "Retry-After": "2" } });
			return Response.json({ mails: [] });
		}) as unknown as typeof fetch,
	};
	expect((await keepalive(retryCtx, srv.spec, "s=1")).status).toBe("ok");
	expect(tries).toBe(3);
	expect(sleeps).toHaveLength(2);
	expect(sleeps.every(ms => ms >= 2_000 && ms < 2_500)).toBe(true);

	tries = 0;
	sleeps.length = 0;
	const postSpec = { ...srv.spec, list: { ...srv.spec.list, method: "POST" as const } };
	const postRes = await fetchList(retryCtx, postSpec, "s=1");
	expect(postRes.kind).toBe("rate_limited");
	expect(tries).toBe(1);
	expect(sleeps).toEqual([]);
});

test("keepalive sees a logged-out session", async () => {
	srv.setLoggedOut(true);
	const cookie = await srv.cookieHeader();
	const r = await keepalive(ctx, srv.spec, cookie, {});
	expect(r.status).toBe("loggedout");
	srv.setLoggedOut(false);
});
