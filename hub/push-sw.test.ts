import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { swScript } from "./webapp.ts";

type Shown = { title: string; opts: { body?: string; tag?: string; data?: { id?: string; url?: string } } };

function worker(opts: { navigator?: Record<string, unknown>; fetch?: (url: string) => Promise<{ ok: boolean; status?: number }> } = {}) {
	const on: Record<string, (ev: unknown) => void> = {}, shown: Shown[] = [], opened: string[] = [], posted: { url: string; body: string }[] = [];
	const self = {
		addEventListener: (k: string, f: (ev: unknown) => void) => void (on[k] = f),
		clients: { matchAll: async () => [], openWindow: async (u: string) => void opened.push(u) },
		registration: { showNotification: async (title: string, o: Shown["opts"]) => void shown.push({ title, opts: o }), getNotifications: async () => [], pushManager: { getSubscription: async () => null } },
		...(opts.navigator ? { navigator: opts.navigator } : {}),
	};
	const caches = { open: async () => ({ put: async () => {} }) };
	const answer = opts.fetch ?? (async () => ({ ok: true, status: 200 }));
	const fetchStub = (url: string, init?: { body?: string }) => (posted.push({ url, body: init?.body ?? "" }), answer(url));
	const instant = (fn: () => void) => void fn();
	const source = swScript(readFileSync(join(import.meta.dir, "..", "web", "sw.js"), "utf8"));
	new Function("self", "location", "caches", "fetch", "setTimeout", source)(self, new URL("https://dotz.test"), caches, fetchStub, instant);
	const run = async (name: string, ev: object) => {
		const wait: Promise<unknown>[] = [];
		on[name]!({ ...ev, waitUntil: (p: Promise<unknown>) => void wait.push(p) });
		await Promise.all(wait);
	};
	return {
		shown,
		opened,
		taps: () => posted.filter(p => p.url === "/api/push/tap").map(p => JSON.parse(p.body) as Record<string, string>),
		push: (msg: object) => run("push", { data: { json: () => msg } }),
		press: (action: string) => run("notificationclick", { notification: { close: () => {}, tag: "decision:n7", data: { url: "/#chat/main", id: "n7", ts: "", nid: "" } }, action }),
	};
}

test("a push's unread count sets the app badge, and 0 clears it", async () => {
	const calls: string[] = [];
	const navigator = { setAppBadge: async (n: number) => void calls.push(`set:${n}`), clearAppBadge: async () => void calls.push("clear") };
	const w = worker({ navigator });
	await w.push({ kind: "result", title: "끝", body: "본문", url: "/", tag: "t1", unread: 3 });
	await w.push({ kind: "withdraw", title: "", body: "", url: "/", withdraw: ["t1"], unread: 0 });
	expect(calls).toEqual(["set:3", "clear"]);
});

test("each decision button press is reported to the gateway with whether its answer was taken", async () => {
	const taken = worker();
	await taken.press("opt:1");
	expect(taken.taps()).toEqual([{ tag: "decision:n7", path: "action", why: "answered", reason: "" }]);
	const refused = worker({ fetch: async url => (url.endsWith("/answer") ? { ok: false, status: 503 } : { ok: true, status: 200 }) });
	await refused.press("opt:0");
	expect(refused.taps()).toEqual([{ tag: "decision:n7", path: "action", why: "failed", reason: "503" }]);
});

test("a push on a platform without the badge API still shows its notification", async () => {
	const w = worker();
	await w.push({ kind: "result", title: "끝", body: "본문", url: "/", tag: "t2", unread: 2 });
	expect(w.shown.map(s => s.title)).toEqual(["끝"]);
});

test("a decision button whose answer did not reach the gateway says so and does not open the app", async () => {
	for (const fetch of [async () => ({ ok: false }), async () => { throw new Error("offline"); }]) {
		const w = worker({ fetch });
		await w.press("opt:0");
		expect(w.opened).toEqual([]);
		expect(w.shown).toHaveLength(1);
		expect(w.shown[0]!.title).toBe("답을 보내지 못했어요");
		expect(w.shown[0]!.opts.body).toBe("앱을 열어 다시 눌러 주세요");
		expect(w.shown[0]!.opts.data).toMatchObject({ id: "n7", url: "https://dotz.test/#chat/main" });
	}
});

test("a decision button whose answer was taken confirms it and shows no failure", async () => {
	const w = worker();
	await w.press("opt:1");
	expect(w.opened).toEqual([]);
	expect(w.shown.map(s => s.title)).toEqual(["답변을 보냈어요"]);
});

test("when a focused window does not ack push-open, SW caches /push/tap, posts push-tap-pending, and opens the target URL", async () => {
	const on: Record<string, (ev: unknown) => void> = {}, opened: string[] = [], cached: string[] = [], messages: unknown[] = [];
	const win = {
		url: "https://dotz.test/#chat/main",
		focused: false,
		visibilityState: "hidden",
		focus: async () => win,
		postMessage: (msg: unknown) => void messages.push(msg),
	};
	const self = {
		addEventListener: (k: string, f: (ev: unknown) => void) => void (on[k] = f),
		clients: { matchAll: async () => [win], openWindow: async (u: string) => void opened.push(u) },
		registration: { showNotification: async () => {}, getNotifications: async () => [], pushManager: { getSubscription: async () => null } },
	};
	const caches = { open: async () => ({ put: async (k: string) => void cached.push(k) }) };
	const fetchStub = async () => ({ ok: true, status: 200 });
	const instant = (fn: () => void) => void fn();
	const source = swScript(readFileSync(join(import.meta.dir, "..", "web", "sw.js"), "utf8"));
	new Function("self", "location", "caches", "fetch", "setTimeout", source)(self, new URL("https://dotz.test"), caches, fetchStub, instant);
	const wait: Promise<unknown>[] = [];
	on["notificationclick"]!({
		notification: { close: () => {}, tag: "msg:work", data: { url: "/#chat/work", ts: "2026-04-01T00:00:00Z", nid: "n9" } },
		action: "",
		waitUntil: (p: Promise<unknown>) => void wait.push(p),
	});
	await Promise.all(wait);
	expect(cached.length).toBeGreaterThanOrEqual(1);
	expect(cached.every(k => k === "/push/tap")).toBe(true);
	expect(messages.some(m => (m as { type?: string })?.type === "push-tap-pending")).toBe(true);
	expect(opened).toEqual(["https://dotz.test/?m=2026-04-01T00%3A00%3A00Z&i=n9#chat/work"]);
});

test("on no-ack, SW prefers win.navigate before clients.openWindow and falls back when navigate fails", async () => {
	const runCase = async (navImpl: (u: string) => Promise<unknown>, openThrows = false) => {
		const on: Record<string, (ev: unknown) => void> = {};
		const opened: string[] = [], navigated: string[] = [], kept: Array<Record<string, unknown>> = [], messages: Array<Record<string, unknown>> = [];
		const win = {
			url: "https://dotz.test/#home",
			focused: false,
			visibilityState: "hidden",
			focus: async () => win,
			navigate: async (u: string) => { navigated.push(u); return navImpl(u); },
			postMessage: (msg: Record<string, unknown>) => void messages.push(msg),
		};
		const self = {
			addEventListener: (k: string, f: (ev: unknown) => void) => void (on[k] = f),
			clients: {
				matchAll: async () => [win],
				openWindow: async (u: string) => {
					opened.push(u);
					if (openThrows) throw new Error("openWindow blocked");
				},
			},
			registration: { showNotification: async () => {}, getNotifications: async () => [], pushManager: { getSubscription: async () => null } },
		};
		const caches = { open: async () => ({ put: async (_k: string, r: Response) => void kept.push(await r.json()) }) };
		const instant = (fn: () => void) => void fn();
		const source = swScript(readFileSync(join(import.meta.dir, "..", "web", "sw.js"), "utf8"));
		new Function("self", "location", "caches", "fetch", "setTimeout", source)(self, new URL("https://dotz.test"), caches, async () => ({ ok: true, status: 200 }), instant);
		const wait: Promise<unknown>[] = [];
		on["notificationclick"]!({
			notification: { close: () => {}, tag: "msg:work", data: { url: "/#chat/work", ts: "2026-04-01T00:00:00Z", nid: "n9" } },
			action: "",
			waitUntil: (p: Promise<unknown>) => void wait.push(p),
		});
		await Promise.all(wait);
		return { opened, navigated, kept, messages };
	};
	const targetUrl = "https://dotz.test/?m=2026-04-01T00%3A00%3A00Z&i=n9#chat/work";
	const viaNav = await runCase(async () => ({ url: targetUrl }));
	expect(viaNav.navigated).toEqual([targetUrl]);
	expect(viaNav.opened).toEqual([]);
	expect(typeof viaNav.kept[0]?.tapId).toBe("string");
	expect(viaNav.kept.at(-1)).toMatchObject({ href: targetUrl, why: "no-ack", tapId: viaNav.kept[0]?.tapId });
	expect(viaNav.messages.find(m => m.open)?.tapId).toBe(viaNav.kept[0]?.tapId);

	const fallback = await runCase(async () => { throw new Error("navigate refused"); }, true);
	expect(fallback.navigated).toEqual([targetUrl]);
	expect(fallback.opened).toEqual([targetUrl]);
});

test("on focus-refused, SW still posts push-tap-pending to the existing window", async () => {
	const on: Record<string, (ev: unknown) => void> = {}, opened: string[] = [], messages: Array<Record<string, unknown>> = [];
	const win = {
		url: "https://dotz.test/#home",
		focused: false,
		visibilityState: "hidden",
		focus: async () => { throw new TypeError("focus refused"); },
		postMessage: (msg: Record<string, unknown>) => void messages.push(msg),
	};
	const self = {
		addEventListener: (k: string, f: (ev: unknown) => void) => void (on[k] = f),
		clients: { matchAll: async () => [win], openWindow: async (u: string) => void opened.push(u) },
		registration: { showNotification: async () => {}, getNotifications: async () => [], pushManager: { getSubscription: async () => null } },
	};
	const caches = { open: async () => ({ put: async () => {} }) };
	const source = swScript(readFileSync(join(import.meta.dir, "..", "web", "sw.js"), "utf8"));
	new Function("self", "location", "caches", "fetch", "setTimeout", source)(self, new URL("https://dotz.test"), caches, async () => ({ ok: true, status: 200 }), (fn: () => void) => void fn());
	const wait: Promise<unknown>[] = [];
	on["notificationclick"]!({
		notification: { close: () => {}, tag: "msg:main", data: { url: "/#chat/main", ts: "2026-04-01T00:00:00Z" } },
		action: "",
		waitUntil: (p: Promise<unknown>) => void wait.push(p),
	});
	await Promise.all(wait);
	expect(messages.some(m => m.type === "push-tap-pending")).toBe(true);
	expect(opened).toEqual(["https://dotz.test/?m=2026-04-01T00%3A00%3A00Z#chat/main"]);
});

test("pushSuppressed matches space:<id> and #space/<id> when that space is focused", () => {
	const sw = readFileSync(join(import.meta.dir, "..", "web", "sw.js"), "utf8");
	const pushSuppressed = new Function(`${sw.slice(sw.indexOf("function pushSuppressed"), sw.indexOf('self.addEventListener("push"'))}\nreturn pushSuppressed;`)() as (
		wins: Array<{ url: string; visibilityState: string; focused: boolean }>,
		url: string,
		origin: string,
	) => boolean;
	const O = "https://dotz.test";
	const w = (hash: string, focused = true) => ({ url: `${O}/${hash}`, visibilityState: "visible", focused });
	expect(pushSuppressed([w("#space/tokyo-trip")], "/#space/tokyo-trip", O)).toBe(true);
	expect(pushSuppressed([w("#space/tokyo-trip")], "/#chat/space:tokyo-trip", O)).toBe(true);
	expect(pushSuppressed([w("#space/other")], "/#space/tokyo-trip", O)).toBe(false);
	expect(pushSuppressed([w("#space/tokyo-trip", false)], "/#space/tokyo-trip", O)).toBe(false);
});

test("notificationclick forwards sp in cold URL and warm tellWindow, and warmConv skips relay: and space:", async () => {
	const on: Record<string, (ev: any) => void> = {};
	const opened: string[] = [];
	const fetched: string[] = [];
	const winPosted: Record<string, unknown>[] = [];
	const store = new Map<string, string>();
	const caches = {
		open: async () => ({
			put: async (k: string, r: Response) => { store.set(k, await r.text()); },
			match: async (k: string) => (store.has(k) ? new Response(store.get(k)!) : undefined),
		}),
	};
	let wins: any[] = [];
	const self = {
		addEventListener: (t: string, fn: (ev: any) => void) => (on[t] = fn),
		clients: { matchAll: async () => wins, openWindow: async (u: string) => { opened.push(u); return null; } },
		registration: { showNotification: async () => {}, getNotifications: async () => [], pushManager: { getSubscription: async () => null } },
		navigator: {},
	};
	const source = swScript(readFileSync(join(import.meta.dir, "..", "web", "sw.js"), "utf8"));
	new Function("self", "location", "caches", "fetch", "setTimeout", source)(
		self,
		new URL("https://dotz.test"),
		caches,
		async (u: string) => { fetched.push(u); return { ok: true, status: 200, headers: new Headers(), json: async () => ({ events: [] }) }; },
		(fn: () => void) => void fn(),
	);

	const waitCold: Promise<unknown>[] = [];
	on["notificationclick"]!({
		notification: { close: () => {}, tag: "answer", data: { url: "/#chat/main", ts: "2026-12-30T01:00:00Z", sp: "tokyo-trip" } },
		action: "",
		waitUntil: (p: Promise<unknown>) => void waitCold.push(p),
	});
	await Promise.all(waitCold);
	expect(opened).toEqual(["https://dotz.test/?m=2026-12-30T01%3A00%3A00Z&sp=tokyo-trip#chat/main"]);

	wins = [{
		url: "https://dotz.test/#home",
		frameType: "top-level",
		focused: true,
		visibilityState: "visible",
		focus: async () => {},
		postMessage: (m: Record<string, unknown>, ports?: MessagePort[]) => { winPosted.push(m); ports?.[0]?.postMessage(1); },
	}];
	const waitWarm: Promise<unknown>[] = [];
	on["notificationclick"]!({
		notification: { close: () => {}, tag: "answer", data: { url: "/#chat/main", ts: "2026-12-30T01:00:00Z", sp: "tokyo-trip" } },
		action: "",
		waitUntil: (p: Promise<unknown>) => void waitWarm.push(p),
	});
	await Promise.all(waitWarm);
	expect(winPosted[0]).toMatchObject({ open: "https://dotz.test/#chat/main", ts: "2026-12-30T01:00:00Z", sp: "tokyo-trip" });

	const waitPush: Promise<unknown>[] = [];
	for (const url of ["/#chat/relay:jandi:work", "/#chat/space:tokyo-trip"]) {
		on["push"]!({
			data: { json: () => ({ kind: "conv", title: "work", body: "done", url, ts: "2026-12-30T01:00:00Z" }) },
			waitUntil: (p: Promise<unknown>) => void waitPush.push(p),
		});
	}
	await Promise.all(waitPush);
	expect(fetched).toEqual([]);
});
