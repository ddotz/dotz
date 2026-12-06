import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { saveState } from "../bin/watch.ts";
import { defaultConfig, type Ctx } from "../lib/config.ts";
import { initialState, pollOnce, postSentToGateway, postToGateway } from "../lib/watchkit.ts";
import { startFakeServer, mkMail, mkSent } from "./fakeserver.ts";

const config = defaultConfig("fake");
const ctxFor = (srv: ReturnType<typeof startFakeServer>): Ctx => ({ fetch: (...a) => fetch(...a), cookieHeader: srv.cookieHeader, now: () => 1_700_000_000_000, sleep: async () => {}, log: () => {} });
const noRecover = async () => false;

test("first run seeds silently, then reports only genuinely new mail", async () => {
	const srv = startFakeServer([mkMail(2), mkMail(1)]);
	try {
		const ctx = ctxFor(srv);
		let s = initialState();

		let r = await pollOnce(ctx, srv.spec, config, s, noRecover);
		expect(r.lines).toEqual([]);
		expect(r.state.seeded).toBe(true);
		s = r.state;

		r = await pollOnce(ctx, srv.spec, config, s, noRecover);
		expect(r.lines).toEqual([]);
		expect(r.note).toContain("not modified");
		s = r.state;

		srv.addMail(mkMail(3, "hello"));
		r = await pollOnce(ctx, srv.spec, config, s, noRecover);
		expect(r.lines.length).toBe(1);
		expect(r.lines[0]).toContain("mail 3");
		expect(r.lines[0]).toContain("hello");
		s = r.state;

		r = await pollOnce(ctx, srv.spec, config, s, noRecover);
		expect(r.lines).toEqual([]);
	} finally {
		srv.close();
	}
});

test("new mail goes to the gateway as a woken mail conversation; only a mail it did not take keeps its line", async () => {
	const srv = startFakeServer([mkMail(1)]);
	try {
		const ctx = ctxFor(srv);
		const s = (await pollOnce(ctx, srv.spec, config, initialState(), noRecover)).state;
		srv.addMail(mkMail(2, "budget"));
		srv.addMail(mkMail(3, "meeting"));
		const r = await pollOnce(ctx, srv.spec, config, s, noRecover);
		expect(r.mails.map((m) => m.id)).toEqual(["2", "3"]);

		const calls: { method: string; path: string; body: any }[] = [];
		const gw = async (method: string, path: string, body?: unknown) => {
			calls.push({ method, path, body });
			if ((body as any).id === "3") throw new Error("HTTP 404");
			return { ok: true };
		};
		const left = await postToGateway(gw, "fake", r, () => {});
		expect(calls.map((c) => [c.method, c.path, c.body.source, c.body.id, c.body.wake])).toEqual([
			["POST", "/api/mail", "fake", "2", true],
			["POST", "/api/mail", "fake", "3", true],
		]);
		expect(calls[0].body.subject).toContain("budget");
		expect(left.length).toBe(1);
		expect(left[0]).toContain("mail 3");

		const down = await postToGateway(async () => { throw new Error("게이트웨이에 연결하지 못했어요"); }, "fake", r, () => {});
		expect(down).toEqual(r.lines);
	} finally {
		srv.close();
	}
});

test("an old mail sliding back into the window is not reported again", async () => {
	const srv = startFakeServer([mkMail(5), mkMail(4)]);
	try {
		const ctx = ctxFor(srv);
		let s = (await pollOnce(ctx, srv.spec, config, initialState(), noRecover)).state;
		srv.setMails([mkMail(6, "new"), mkMail(5), mkMail(2, "old-returning")]);
		const r = await pollOnce(ctx, srv.spec, config, s, noRecover);
		expect(r.lines.length).toBe(1);
		expect(r.lines[0]).toContain("mail 6");
	} finally {
		srv.close();
	}
});

test("recovers from a dropped login once, then continues", async () => {
	const srv = startFakeServer([mkMail(1)]);
	try {
		const ctx = ctxFor(srv);
		let s = (await pollOnce(ctx, srv.spec, config, initialState(), noRecover)).state;
		srv.setLoggedOut(true);
		const recover = async () => {
			srv.setLoggedOut(false);
			return true;
		};
		const r = await pollOnce(ctx, srv.spec, config, s, recover);
		expect(r.fail).toBeUndefined();
		expect(r.state.loggedOut).toBe(false);
	} finally {
		srv.close();
	}
});

// The gateway alerts after two failures in a row and shows the app as disconnected while the watch fails (hub/watch.ts, hub/watch-status.ts):
// a watch that went quiet (exit 0) after its first logged-out poll was never alerted and read as connected for the whole outage.
test("keeps failing every poll while logged out, tries the recovery once", async () => {
	const srv = startFakeServer([mkMail(1)]);
	try {
		const ctx = ctxFor(srv);
		let s = (await pollOnce(ctx, srv.spec, config, initialState(), noRecover)).state;
		srv.setLoggedOut(true);
		let tries = 0;
		const recover = async () => (tries++, false);

		let r = await pollOnce(ctx, srv.spec, config, s, recover);
		expect(r.fail).toBe("DOTZ_FAIL webmail-login");
		s = r.state;

		r = await pollOnce(ctx, srv.spec, config, s, recover);
		expect(r.fail).toBe("DOTZ_FAIL webmail-login");
		expect(r.state.loggedOut).toBe(true);
		expect(r.lines).toEqual([]);
		expect(tries).toBe(1);

		srv.setLoggedOut(false);
		r = await pollOnce(ctx, srv.spec, config, r.state, recover);
		expect(r.fail).toBeUndefined();
		expect(r.state.loggedOut).toBe(false);
	} finally {
		srv.close();
	}
});

test("a transient network error is absorbed until three in a row", async () => {
	const srv = startFakeServer([mkMail(1)]);
	const ctx: Ctx = { ...ctxFor(srv), fetch: (async () => {
		throw new Error("ECONNREFUSED");
	}) as unknown as typeof fetch };
	try {
		let s = initialState();
		let r = await pollOnce(ctx, srv.spec, config, s, noRecover);
		expect(r.fail).toBeUndefined();
		s = r.state;
		r = await pollOnce(ctx, srv.spec, config, s, noRecover);
		expect(r.fail).toBeUndefined();
		s = r.state;
		r = await pollOnce(ctx, srv.spec, config, s, noRecover);
		expect(r.fail).toBe("DOTZ_FAIL network");
	} finally {
		srv.close();
	}
});

test("pollOnce cools down before recursive retry on recover, caps recursion depth to 1, and treats 429 as transient", async () => {
	const srv = startFakeServer([mkMail(1)]);
	try {
		const sleeps: number[] = [];
		const ctx: Ctx = { ...ctxFor(srv), sleep: async ms => void sleeps.push(ms) };
		const seeded = (await pollOnce(ctx, srv.spec, config, initialState(), noRecover)).state;
		srv.setLoggedOut(true);
		// recover returns true but server stays logged out: depth cap stops after 1 recursive poll
		let recovers = 0;
		const stillOut = await pollOnce(ctx, srv.spec, config, seeded, async () => (recovers++, true));
		expect(stillOut.fail).toBe("DOTZ_FAIL webmail-login");
		expect(recovers).toBe(1);
		expect(sleeps).toHaveLength(1);
		expect(sleeps[0]! >= 500 && sleeps[0]! < 1_500).toBe(true);

		const rateCtx: Ctx = {
			...ctxFor(srv),
			fetch: (async () => new Response(JSON.stringify({ error: "rate limit" }), { status: 429 })) as unknown as typeof fetch,
		};
		const r = await pollOnce(rateCtx, srv.spec, config, seeded, async () => { throw new Error("must not recover on 429"); });
		expect(r.fail).toBeUndefined();
		expect(r.state.fails).toBe(1);
		expect(r.state.loggedOut).toBe(false);
	} finally {
		srv.close();
	}
});

test("bin/watch saveState writes cursor atomically with 0600 permissions", () => {
	const dir = mkdtempSync(join(tmpdir(), "wm-watch-state-"));
	try {
		const f = join(dir, "state.json");
		saveState(f, { ...initialState(), seeded: true, etag: "e1" });
		expect(existsSync(f)).toBe(true);
		expect(statSync(f).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir)).toEqual(["state.json"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a logged-out poll the owner approved signs in again (second factor included), even after the silent recover was spent", async () => {
	const srv = startFakeServer([mkMail(1)]);
	try {
		const ctx = ctxFor(srv);
		const seeded = (await pollOnce(ctx, srv.spec, config, initialState(), noRecover)).state;
		srv.setLoggedOut(true);
		const down = await pollOnce(ctx, srv.spec, config, seeded, noRecover);
		expect([down.fail, down.state.recoverTried]).toEqual(["DOTZ_FAIL webmail-login", true]);
		const still = await pollOnce(ctx, srv.spec, config, down.state, noRecover);
		expect(still.note).toBe("logged out, waiting");
		let signIns = 0;
		const refused = await pollOnce(ctx, srv.spec, config, still.state, noRecover, async () => (signIns++, false));
		expect([refused.fail, refused.note, signIns]).toEqual(["DOTZ_FAIL webmail-login", "logged out, approved sign-in failed", 1]);
		srv.addMail(mkMail(2, "after login"));
		const back = await pollOnce(ctx, srv.spec, config, refused.state, noRecover, async () => (signIns++, srv.setLoggedOut(false), true));
		expect([back.fail, back.state.loggedOut, signIns]).toEqual([undefined, false, 2]);
		expect(back.mails.map((m) => m.id)).toEqual(["2"]);
	} finally {
		srv.close();
	}
});

test("page-1 sent polling seeds silently once, polls only page 1 even on 304 inbox, posts new sent mails via /api/mail, and absorbs transient sent errors", async () => {
	const srv = startFakeServer([mkMail(1)]);
	try {
		const ctx = ctxFor(srv);
		// Multi-page sent box (pageSize=2 on fakeserver): page 1 has 12 & 11, page 2 has 10 & 9
		srv.setSent([mkSent(12), mkSent(11), mkSent(10), mkSent(9)], { pageSize: 2 });
		const spec = {
			...srv.spec,
			sent: { path: "/mail/mboxes/{mailbox}/mails", mailbox: "200", listPath: "mails", params: { page: "{page}" }, fields: { id: "id", from: "from", to: "to", subject: "subject", time: "date", read: "read" } },
		};

		// First run: silent seed of page 1 only (1 HTTP GET)
		const r1 = await pollOnce(ctx, spec, config, initialState(), noRecover);
		expect(r1.fail).toBeUndefined();
		expect(r1.sentMails).toBeUndefined();
		expect(r1.state.sentSeeded).toBe(true);
		expect(r1.state.seenSentIds).toEqual(["12", "11"]);
		expect(srv.sentPages).toEqual([1]);

		// Second run: 304 inbox + new sent item 13 pushed -> detects 13 in 1 HTTP GET
		srv.setSent([mkSent(13), mkSent(12), mkSent(11), mkSent(10)], { pageSize: 2 });
		const r2 = await pollOnce(ctx, spec, config, r1.state, noRecover);
		expect(r2.note).toBe("not modified");
		expect(r2.sentMails?.map(m => m.id)).toEqual(["13"]);
		expect(r2.state.seenSentIds?.slice(0, 3)).toEqual(["13", "12", "11"]);
		expect(srv.sentPages).toEqual([1, 1]);

		// postSentToGateway posts direction:"out" with body and survives readBody errors
		const posted: { path: string; body: any }[] = [];
		const n = await postSentToGateway(
			async (_m, path, body) => (posted.push({ path, body }), { ok: true }),
			"fake",
			r2.sentMails!,
			() => {},
			{ from: "me@fake.test", readBody: async () => { throw new Error("read transient error"); } },
		);
		expect(n).toBe(1);
		expect(posted[0]).toMatchObject({ path: "/api/mail", body: { source: "fake", id: "13", direction: "out", from: "me@fake.test", to: "rcpt13@example.test", subject: "Re: subject 13" } });

		// Transient sent endpoint failure never fails inbox poll
		const badSentSpec = { ...spec, sent: { ...spec.sent, path: "/mail/missing-sent" } };
		srv.addMail(mkMail(2, "still gets inbox"));
		const r3 = await pollOnce(ctx, badSentSpec, config, r2.state, noRecover);
		expect(r3.fail).toBeUndefined();
		expect(r3.mails.map(m => m.id)).toEqual(["2"]);
	} finally {
		srv.close();
	}
});
