import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { noticePush } from "./push.ts";
import { fakeHub, idleState, inbox, json, on, waitForViewPool, type View } from "./test-web.ts";

setDefaultTimeout(20_000);
import type { Notice } from "./notices.ts";

// A tapped notice ends on the exact message or row that caused it (web/js/30-notices.js noticeOpen), in a headless browser against fixture
// conversations, from the bell's rows, a push (web/sw.js, run as shipped) and a cold start, at phone and desktop widths.
const ts = (i: number) => new Date(Date.UTC(2026, 9, 20, 1, 0, i)).toISOString();
const says = (i: number) => ({ ts: ts(i), kind: "out", source: "orchestrator", target: "main", text: `메시지 ${i}번이에요.` });
const MAIN = Array.from({ length: 420 }, (_, i) => says(i));
const OLD_AT = ts(5), ASK_AT = ts(410), LANE_AT = ts(500), MAIL_AT = ts(501), ALERT_AT = ts(502), GAP_AT = "2026-10-20T01:03:20.500Z";
const LANE = [{ ts: ts(499), kind: "lane_report", lane: "a", source: "lane:a", text: "[run] 하는 중" }, { ts: LANE_AT, kind: "lane_report", lane: "a", source: "lane:a", text: "[done] 빌드 끝났어요" }];
const MAIL = [{ ts: MAIL_AT, kind: "mail", incoming: true, source: "zele", channel: "mail:abc", conv: "mail:abc", mail: "abc", subject: "견적서", from: "김철수", text: "견적서 보내요" }];
const ALERTS = [{ ts: ALERT_AT, kind: "out", source: "gateway", target: "alert", text: "[fail] 게이트웨이 오류" }];
// A worklog post a notice stored before the producer named its conversation points at main, and a report of a session that has ended (it left the state's lanes).
const WL_AT = ts(600), OLD_LANE_AT = ts(601), RESTART_AT = ts(780), FAR_AT = ts(900);
const WORKLOG = [{ ts: WL_AT, kind: "out", source: "gateway", target: "worklog", text: "작업을 마쳤어요" }, { ts: RESTART_AT, kind: "out", source: "gateway", target: "worklog", text: "게이트웨이를 다시 시작했어요. 끊긴 작업은 없어요." }];
const OLD_LANE = [{ ts: OLD_LANE_AT, kind: "lane_report", lane: "old", source: "lane:old", text: "[done] 옛 세션이 끝났어요" }];
const CONVS: [string, { ts: string }[]][] = [["main", MAIN], ["worklog", WORKLOG], ["lane:old", OLD_LANE]];
const base = { read: false, tone: "", text: "내용" };
const decision = { options: [{ n: 1, label: "네" }, { n: 2, label: "아니요" }], to: "main", reply_to: ASK_AT, group: 1, state: "open" };
const report = (i: number) => ({ ...base, id: `w${i}`, kind: "watch", cls: "news", title: "디스크 감시", text: `사용량 ${i}%`, open: "alert", src: "alert", watch: "disk", ts: ts(200 + i), updated: ts(200 + i), at: ts(200 + i) });
const notices = [
	{ ...base, id: "rep", kind: "result", tone: "done", cls: "result", title: "빌드 세션", open: "lane:a", src: "lane:a", key: "lane:a", ts: LANE_AT, updated: LANE_AT, at: LANE_AT },
	{ ...base, id: "dec", kind: "decision", tone: "ask", cls: "ask", title: "배포할까요?", open: "main", src: "main", ts: ASK_AT, updated: ASK_AT, at: ASK_AT, decision },
	{ ...base, id: "ml", kind: "watch", cls: "news", title: "김철수", text: "견적서", open: "mail:abc", src: "mail:abc", key: "mail:abc", ts: MAIL_AT, updated: MAIL_AT, at: MAIL_AT },
	{ ...base, id: "old", kind: "message", cls: "conv", title: "땃쥐", open: "main", src: "main", ts: OLD_AT, updated: OLD_AT, at: OLD_AT },
	{ ...base, id: "newest", kind: "message", cls: "conv", title: "땃쥐", open: "main", src: "main", ts: ts(415), updated: ts(415), at: ts(415) },
	{ ...base, id: "gap", kind: "message", cls: "conv", title: "지워진 메시지", open: "main", src: "main", ts: GAP_AT, updated: GAP_AT, at: GAP_AT },
	{ ...base, id: "wl", kind: "worklog", cls: "news", title: "작업내역", open: "main", src: "main", ts: WL_AT, updated: WL_AT, at: WL_AT },
	{ ...base, id: "oldlane", kind: "result", tone: "done", cls: "result", title: "옛 세션", open: "lane:old", src: "lane:old", key: "lane:old", ts: OLD_LANE_AT, updated: OLD_LANE_AT, at: OLD_LANE_AT },
	{ ...base, id: "restart", kind: "worklog", cls: "news", title: "작업내역", open: "worklog", src: "worklog", ts: RESTART_AT, updated: RESTART_AT, at: RESTART_AT },
	{ ...base, id: "far", kind: "message", cls: "conv", title: "멀리 지워진 메시지", open: "main", src: "main", ts: FAR_AT, updated: FAR_AT, at: FAR_AT },
	{ ...base, id: "lost", kind: "message", cls: "conv", title: "없는 메일", open: "mail:lost", src: "mail:lost", ts: MAIL_AT, updated: MAIL_AT, at: "2026-10-20T02:00:00.000Z" },
	{ ...base, id: "al", kind: "alert", tone: "fail", cls: "alert", title: "게이트웨이 오류", open: "alert", src: "alert", ts: ALERT_AT, updated: ALERT_AT, at: ALERT_AT },
	...Array.from({ length: 40 }, (_, i) => report(i)),
];
const monitor = { name: "디스크 감시", watch: "disk", kind: "watch", every: "1시간마다", last_result: "ok", last_run: ts(300), next_run: ts(900) };
const lane: { name: string; title: string; status: string; kind: string; live?: boolean } = { name: "a", title: "빌드 세션", status: "idle", kind: "work" };
// A session the open page has not heard of yet (it started and ended while the phone slept), and one the owner deleted.
const LATE_AT = ts(503), late = { name: "late", title: "막 끝난 세션", status: "exited", live: false, kind: "work" };
const LATE = [{ ts: LATE_AT, kind: "lane_report", lane: "late", source: "lane:late", text: "[done] 정리 끝났어요" }];
let lateKnown = false;
notices.push(
	{ ...base, id: "late", kind: "result", tone: "done", cls: "result", title: "막 끝난 세션", open: "lane:late", src: "lane:late", key: "lane:late", ts: LATE_AT, updated: LATE_AT, at: LATE_AT },
	{ ...base, id: "ghost", kind: "result", tone: "done", cls: "result", title: "지워진 세션", open: "lane:ghost", src: "lane:ghost", key: "lane:ghost", ts: LATE_AT, updated: LATE_AT, at: LATE_AT },
);

const taps = inbox<Record<string, string>>();
let historyHold: Promise<void> | null = null;
const hub = fakeHub({
	state: () => ({ ...idleState(), lanes: lateKnown ? [lane, late] : [lane], notices_unread: notices.length }),
	api: async (req, url) => {
		if (url.pathname === "/api/push/tap") { taps.push(await req.json() as Record<string, string>); return json({ ok: true }); }
		if (url.pathname === "/api/history") {
			if (historyHold) await historyHold;
			const at = url.searchParams.get("locate");
			if (at) return json({ convs: CONVS.filter(([, l]) => l.some(e => e.ts === at)).map(([t]) => t) });   // hub/events.ts locateMessage
			const t = url.searchParams.get("target"), before = url.searchParams.get("before");
			const all = t === "worklog" ? WORKLOG : t === "lane:old" ? OLD_LANE : t === "main" ? MAIN : t === "lane:a" ? LANE : t === "lane:late" ? LATE : t === "mail:abc" ? MAIL : t === "alert" ? ALERTS : [];
			const list = before ? all.filter(e => e.ts < before) : all;
			return json({ target: t, events: list.slice(-Number(url.searchParams.get("limit") ?? 60) || -60) });
		}
		if (url.pathname === "/api/activity") return json({ items: [], more: false, history: false });
		if (url.pathname === "/api/notices") return json({ unread: notices.length, items: notices });
		if (url.pathname === "/api/monitors") return json({ items: [monitor] });
	},
});
afterEach(async () => { hub.release(); await waitForViewPool(); });
afterAll(() => hub.stop());

const open = async (width: number, path = "/#home") => {
	const view = await hub.view({ width, height: 844 }, path);
	await on(view).waitFor(`NT.loaded`);
	return view;
};
// The conversation and message the highlight sits on, and whether that message is inside the timeline's visible box.
const landed = async (view: View) => {
	const { waitFor, ev } = on(view);
	await waitFor(`tl.querySelector(".nt-hl") && timeline.clientHeight`);
	return ev<{ t: string; at: string; seen: boolean }>(`(() => {
		const m = tl.querySelector(".nt-hl").closest("[data-ts]"), r = m.getBoundingClientRect(), a = timeline.getBoundingClientRect();
		return { t: target, at: m.dataset.ts, seen: r.bottom > a.top && r.top < a.bottom };
	})()`);
};
const monLanded = async (view: View) => {
	const { waitFor, ev } = on(view);
	await waitFor(`$("#mon-tl .nt-hl")`);
	return ev<{ id: string; seen: boolean; sel: string }>(`(() => {
		const m = $("#mon-tl .nt-hl").closest("[data-nid]"), r = m.getBoundingClientRect(), a = $("#mon-timeline").getBoundingClientRect();
		return { id: m.dataset.nid, sel: MON.sel, seen: r.bottom > a.top && r.top < a.bottom };
	})()`);
};
// A tap on the notice's row on the 알림 screen, under the filter it is listed in.
const tapRow = async (view: View, tab: string, id: string) => {
	const { run, waitFor } = on(view);
	await run(`go("notices");`);
	await waitFor(`current === "notices" && $('#v-notices .nsc-fb[data-f="${tab}"]')`);
	await run(`$('#v-notices .nsc-fb[data-f="${tab}"]').click();`);
	await waitFor(`$('#v-notices .nsc-r[data-nid="${id}"] .nsc-tx')`);
	await run(`$('#v-notices .nsc-r[data-nid="${id}"] .nsc-tx').click();`);
};

// web/sw.js as shipped, with its platform stubbed: what a push shows, and what a tap on it does.
const swOf = (wins: unknown[]) => {
	const h: Record<string, (ev: unknown) => void> = {}, shown: { data: unknown }[] = [], opened: string[] = [], kept: string[] = [];
	const self = {
		addEventListener: (k: string, f: (ev: unknown) => void) => { h[k] = f; },
		clients: { matchAll: async () => wins, openWindow: async (u: string) => { opened.push(u); } },
		registration: { showNotification: async (_t: string, o: { data: unknown }) => { shown.push(o); }, getNotifications: async () => [], pushManager: { getSubscription: async () => null } },
	};
	new Function("self", "location", "caches", readFileSync(join(import.meta.dir, "..", "web", "sw.js"), "utf8"))(self, new URL(hub.origin), { open: async () => ({ put: async (_k: string, r: Response) => { kept.push(await r.text()); } }) });
	return {
		opened,
		kept,
		tap: async (msg: object) => {
			const wait: Promise<unknown>[] = [];
			h.push!({ data: { json: () => msg }, waitUntil: (p: Promise<unknown>) => wait.push(p) });
			await Promise.all(wait);
			const data = shown[shown.length - 1]!.data;
			wait.length = 0;
			h.notificationclick!({ notification: { close: () => {}, data }, action: "", waitUntil: (p: Promise<unknown>) => wait.push(p) });
			await Promise.all(wait);
		},
	};
};
const pushOf = (id: string) => noticePush(notices.find(n => n.id === id) as unknown as Notice)!;
const OPEN_WINDOW = (view: View, posted: unknown[]) => ({ url: `${hub.origin}/#home`, focus: async () => {}, postMessage: (m: unknown, ports?: MessagePort[]) => { posted.push(m); ports?.[0]?.postMessage(1); void view; } });
// What the worker posted, delivered the way the page receives it from an open window.
const deliver = (view: View, m: unknown) => on(view).run(`navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(m)} }));`);
// A tap on `msg` with the app closed (it starts at the address the worker opens), and with it open.
const tapCold = async (width: number, msg: object) => {
	const sw = swOf([]);
	await sw.tap(msg);
	return open(width, sw.opened[0]!.slice(hub.origin.length));
};
const tapOpen = async (view: View, msg: object) => {
	const posted: unknown[] = [];
	await swOf([OPEN_WINDOW(view, posted)]).tap(msg);
	await deliver(view, posted[0]);
};
const ALERT_PUSH = { kind: "alert", title: "dotz · 경고", body: "게이트웨이 오류", url: "/#chat/alert", tag: "alert", ts: ALERT_AT };   // from the event: no notice id
const GONE_DECISION = { kind: "ask", title: "답변이 필요해요", body: "지워진 질문", url: "/#chat/main", tag: "decision:gone", ts: ts(300), id: "gone" };

describe.each([["phone", 390], ["desktop", 1280]] as const)("%s", (_name, width) => {
	test("a session report lands on the report in that session", async () => {
		const view = await open(width);
		await tapRow(view, "result", "rep");
		expect(await landed(view)).toEqual({ t: "lane:a", at: LANE_AT, seen: true });
	});

	test("a decision row opens its sheet over the 알림 screen; from the home card or a push it lands on the asking message, with its sheet over it", async () => {
		const view = await open(width);
		await tapRow(view, "ask", "dec");
		await on(view).waitFor(`NS.h`);
		expect(await on(view).ev(`current`)).toBe("notices");
		const second = await open(width);
		await on(second).run(`noticeOpenId("dec");`);
		expect(await landed(second)).toEqual({ t: "main", at: ASK_AT, seen: true });
		expect(await on(second).ev(`!!NS.h`)).toBe(true);
	});

	test("a mail opens inside 모니터링 on that mail", async () => {
		const view = await open(width);
		await tapRow(view, "news", "ml");
		expect(await landed(view)).toEqual({ t: "mail:abc", at: MAIL_AT, seen: true });
		expect(await on(view).ev(`location.hash`)).toBe("#monitoring/c:mail%3Aabc");
	});

	test("a monitor report lands on its own row, past the first page, unfolded", async () => {
		const view = await open(width);
		await tapRow(view, "news", "w2");
		expect(await monLanded(view)).toEqual({ id: "w2", sel: "m:디스크 감시", seen: true });
		expect(await on(view).ev(`$('#mon-tl [data-nid="w2"]').textContent`)).toContain("사용량 2%");
	});

	test("a message older than the loaded page is fetched, then landed on", async () => {
		const view = await open(width);
		await on(view).run(`noticeOpenId("old");`);
		expect(await landed(view)).toEqual({ t: "main", at: OLD_AT, seen: true });
	});

	test("a repeat jump does not replay the screen's entry", async () => {
		const view = await open(width, "/#chat/main");
		const { run, ev, waitFor } = on(view);
		await run(`noticeOpenId("old");`);
		await landed(view);
		await run(`window.__rose = 0; const a = Element.prototype.animate; Element.prototype.animate = function (...x) { if (this.id === "v-chat" || this.id === "tl") window.__rose++; return a.apply(this, x); }; tl.querySelector(".nt-hl").classList.remove("nt-hl"); noticeOpenId("old");`);
		await waitFor(`tl.querySelector(".nt-hl")`);
		expect(await ev(`window.__rose`)).toBe(0);
	});

	test("a push tapped with the app open lands on the message", async () => {
		const view = await open(width), posted: unknown[] = [];
		await swOf([OPEN_WINDOW(view, posted)]).tap(pushOf("rep"));
		expect(posted).toHaveLength(1);
		expect(posted[0]).toMatchObject({ open: `${hub.origin}/?m=${encodeURIComponent(LANE_AT)}&i=rep#chat/lane:a`, ts: LANE_AT, nid: "rep", tap: { path: "open-window", tag: "" } });
		expect(typeof (posted[0] as { tapId?: string }).tapId).toBe("string");
		await deliver(view, posted[0]);
		expect(await landed(view)).toEqual({ t: "lane:a", at: LANE_AT, seen: true });
	});

	test("a push tapped with the app closed starts it on the message", async () => {
		const sw = swOf([]);
		await sw.tap(pushOf("rep"));
		const view = await open(width, sw.opened[0]!.slice(hub.origin.length));
		expect(await landed(view)).toEqual({ t: "lane:a", at: LANE_AT, seen: true });
		expect(await on(view).ev(`location.search`)).toBe("");
	});

	test("a message notice's push lands on the message it carried, not on the conversation's newest reply, open or cold", async () => {
		const earlier = { ...pushOf("newest"), ts: ts(8) };
		const view = await open(width);
		await tapOpen(view, earlier);
		expect(await landed(view)).toEqual({ t: "main", at: ts(8), seen: true });
		const sw = swOf([]);
		await sw.tap(earlier);
		expect(await landed(await open(width, sw.opened[0]!.slice(hub.origin.length)))).toEqual({ t: "main", at: ts(8), seen: true });
	});

	test("a monitor's push opens its row, not the 알림 conversation", async () => {
		const view = await open(width), posted: unknown[] = [];
		await swOf([OPEN_WINDOW(view, posted)]).tap(pushOf("w2"));
		await deliver(view, posted[0]);
		expect((await monLanded(view)).id).toBe("w2");
	});

	test("a monitor's push with the app closed opens its row", async () => {
		expect((await monLanded(await tapCold(width, pushOf("w2")))).id).toBe("w2");
	});

	test("a mail's push with the app closed lands on the mail inside 모니터링", async () => {
		const view = await tapCold(width, pushOf("ml"));
		expect(await landed(view)).toEqual({ t: "mail:abc", at: MAIL_AT, seen: true });
		expect(await on(view).ev(`location.hash`)).toBe("#monitoring/c:mail%3Aabc");
	});

	test("a failure's push with the app closed lands on its message, the detail sheet over it", async () => {
		const view = await tapCold(width, pushOf("al"));
		expect(await landed(view)).toEqual({ t: "alert", at: ALERT_AT, seen: true });
		await on(view).waitFor(`FS.length === 1`);
	});

	test("a push about a message older than the loaded history, app closed: fetched, then landed on", async () => {
		expect(await landed(await tapCold(width, pushOf("old")))).toEqual({ t: "main", at: OLD_AT, seen: true });
	});

	test("an alert's push without a notice id finds its notice by time, app closed or open", async () => {
		const view = await tapCold(width, ALERT_PUSH);
		expect(await landed(view)).toEqual({ t: "alert", at: ALERT_AT, seen: true });
		const second = await open(width);
		await tapOpen(second, ALERT_PUSH);
		expect(await landed(second)).toEqual({ t: "alert", at: ALERT_AT, seen: true });
	});

	test("an open page that slept through the notice reads the list again, then opens it by kind", async () => {
		const view = await open(width);
		await on(view).run(`NT.items = NT.items.filter(n => n.id !== "w2");`);
		await tapOpen(view, pushOf("w2"));
		expect((await monLanded(view)).id).toBe("w2");
	});

	test("a sheet left open does not cover the landing", async () => {
		const view = await open(width);
		await on(view).run(`noticeOpenId("dec");`);
		await on(view).waitFor(`NS.h`);
		await tapOpen(view, pushOf("rep"));
		expect(await landed(view)).toEqual({ t: "lane:a", at: LANE_AT, seen: true });
		expect(await on(view).ev(`FS.length`)).toBe(0);
	});

	test("a decision no longer listed still lands on its message, app closed or open", async () => {
		const at = ts(300), view = await tapCold(width, GONE_DECISION);
		expect(await landed(view)).toEqual({ t: "main", at, seen: true });
		const second = await open(width);
		await tapOpen(second, GONE_DECISION);
		expect(await landed(second)).toEqual({ t: "main", at, seen: true });
	});

	test("a window that refuses focus is replaced by one opened at the item", async () => {
		const posted: unknown[] = [], sw = swOf([{ url: `${hub.origin}/#home`, focus: async () => { throw new TypeError("not allowed"); }, postMessage: (m: unknown) => posted.push(m) }]);
		await sw.tap(pushOf("rep"));
		expect(posted.some(m => (m as { type?: string }).type === "push-tap-pending")).toBe(true);
		expect(sw.opened).toEqual([`${hub.origin}/?m=${encodeURIComponent(LANE_AT)}&i=rep#chat/lane:a`]);
	});

	test("a phone that brings the app back at an older push's address follows the tapped push, and the old address never lands again", async () => {
		const first = swOf([]), second = swOf([]);
		await first.tap({ kind: "ask", title: "답변이 필요해요", body: "배포할까요?", url: "/#chat/main", tag: "decision:dec", ts: ASK_AT, id: "dec" });
		await second.tap(pushOf("rep"));
		const view = await open(width);
		const { run, waitFor, ev } = on(view);
		const keep = (kept: string) => view.evaluate(`caches.open("dotz-share").then(c => c.put("/push/tap", new Response(JSON.stringify({ ...${kept}, at: Date.now() }))))`);
		try {
			await run(`reloadPage = () => {};`);
			await keep(first.kept.at(-1)!);
			await view.navigate("about:blank");
			await view.navigate(first.opened[0]!);
			await waitFor(`localStorage.getItem("dotz-push-spent") && target === "main" && CV.jump === ${JSON.stringify(ASK_AT)}`);
			await view.navigate("about:blank");
			await view.navigate(first.opened[0]!);
			await waitFor(`NT.loaded`);
			expect(await ev(`[location.search, pushOpenTs, NS.h]`)).toEqual(["", "", null]);
			await keep(second.kept.at(-1)!);
			await run(`window.__reloadedAt = ""; reloadPage = () => { window.__reloadedAt = location.href; }; pushTapCheck();`);
			expect(await landed(view)).toEqual({ t: "lane:a", at: LANE_AT, seen: true });
			expect(await ev(`window.__reloadedAt`)).toBe("");
		} finally {
			await view.evaluate(`caches.delete("dotz-share"), localStorage.removeItem("dotz-push-spent")`);
		}
	});

	test("a decision's push, cold: its conversation at the message, the sheet over it", async () => {
		const sw = swOf([]);
		await sw.tap({ kind: "ask", title: "답변이 필요해요", body: "배포할까요?", url: "/#chat/main", tag: "decision:dec", ts: ASK_AT, id: "dec" });
		expect(sw.opened).toEqual([`${hub.origin}/?m=${encodeURIComponent(ASK_AT)}&n=dec#chat/main`]);
		const view = await open(width, sw.opened[0]!.slice(hub.origin.length));
		expect(await landed(view)).toEqual({ t: "main", at: ASK_AT, seen: true });
		await on(view).waitFor(`NS.h`);
	});

	test("a message that is gone opens its direct neighbour and says so", async () => {
		const view = await open(width);
		const { run, waitFor, ev } = on(view);
		await run(`noticeOpenId("gap");`);
		await waitFor(`$(".snack")`);
		expect(await ev(`[target, $(".snack").textContent, !!tl.querySelector(".nt-hl")]`)).toEqual(["main", "그 메시지가 없어서 바로 옆 메시지를 열었어요", false]);
	});

	test("a message that is gone with no neighbour close by keeps the conversation at its end and says it is not found", async () => {
		const view = await open(width);
		const { run, waitFor, ev } = on(view);
		await run(`noticeOpenId("far");`);
		await waitFor(`$(".snack") && target === "main" && timeline.clientHeight && timeline.scrollTop + timeline.clientHeight >= timeline.scrollHeight - 40`);
		expect(await ev(`[target, $(".snack").textContent, !!tl.querySelector(".nt-hl")]`)).toEqual(["main", "그 메시지를 찾을 수 없어요", false]);
	});

	test("a restart line the conversation never draws is not reported as a missing message", async () => {
		const view = await open(width);
		const { run, waitFor, ev } = on(view);
		await run(`noticeOpenId("restart");`);
		await waitFor(`$(".snack") && target === "worklog"`);
		expect(await ev(`[target, $(".snack").textContent, ts("worklog").msgs.some(e => e.ts === "${RESTART_AT}"), !!tl.querySelector(".nt-hl")]`)).toEqual(["worklog", "이 알림은 대화에 따로 표시하지 않아요", true, false]);
	});

	test("a notice that names the wrong conversation lands on the exact message where the gateway holds it", async () => {
		const view = await open(width);
		await on(view).run(`noticeOpenId("wl");`);
		expect(await landed(view)).toEqual({ t: "worklog", at: WL_AT, seen: true });
		expect(await on(view).ev(`$(".snack")?.textContent ?? ""`)).toBe("");
	});

	test("a report of a session that has ended and left the state lands on its report in that session's history", async () => {
		const view = await open(width);
		await on(view).run(`noticeOpenId("oldlane");`);
		expect(await landed(view)).toEqual({ t: "lane:old", at: OLD_LANE_AT, seen: true });
	});

	test("a session that ends while its report is on screen stays on the report", async () => {
		const view = await open(width);
		const { run, waitFor } = on(view);
		try {
			await tapOpen(view, pushOf("rep"));
			expect(await landed(view)).toEqual({ t: "lane:a", at: LANE_AT, seen: true });
			Object.assign(lane, { status: "exited", live: false });
			await run(`refreshState();`);
			await waitFor(`S.lanes.some(l => l.status === "exited")`);
			expect(await on(view).ev(`target`)).toBe("lane:a");
		} finally {
			Object.assign(lane, { status: "idle" });
			delete lane.live;
		}
	});

	test("a session this page has not heard of yet still lands on its report", async () => {
		const view = await open(width);
		lateKnown = true;   // it started and ended after this page last read the state
		try {
			await tapOpen(view, pushOf("late"));
			expect(await landed(view)).toEqual({ t: "lane:late", at: LATE_AT, seen: true });
		} finally {
			lateKnown = false;
		}
	});

	test("a session the owner deleted opens the main chat and says so, not an unrelated message", async () => {
		const view = await open(width);
		const { waitFor, ev } = on(view);
		await tapOpen(view, pushOf("ghost"));
		await waitFor(`$(".snack")`);
		expect(await ev(`[target, $(".snack").textContent, !!tl.querySelector(".nt-hl")]`)).toEqual(["main", "이 세션은 이미 지워졌어요", false]);
	});

	test("a jump that throws is warned about and its push tap is not reported as landed", async () => {
		const view = await open(width);
		const { run, ev } = on(view);
		await run(`window.__warns = []; console.warn = (...a) => window.__warns.push(String(a[0])); chatShow = () => { throw new Error("boom"); };`);
		taps.length = 0;
		await tapOpen(view, pushOf("old"));
		await taps.until(t => t.length > 0, 4_000, "push tap report");
		expect(taps.map(t => t.reason)).toEqual(["error"]);
		expect(await ev<string[]>(`window.__warns`)).toContain("notice jump");
		expect(await ev(`!!tl.querySelector(".nt-hl")`)).toBe(false);
	});

	test("a direct answer whose jump throws does not quote the question as if the owner had landed on it", async () => {
		const view = await open(width);
		const { run, ev } = on(view);
		await run(`window.__quoted = []; rpStart = (...a) => window.__quoted.push(String(a[1])); console.warn = () => {}; chatShow = () => { throw new Error("boom"); };`);
		await view.evaluate(`ntDirect(ntById("dec")).then(() => 0)`);
		expect(await ev(`window.__quoted`)).toEqual([]);
	});

	test("a mail that is gone, and a report that is gone, say so", async () => {
		const view = await open(width);
		const { run, waitFor, ev } = on(view);
		await run(`noticeOpenId("lost");`);
		await waitFor(`$(".snack")`);
		expect(await ev(`[target, $(".snack").textContent]`)).toEqual(["mail:lost", "그 메시지를 찾을 수 없어요"]);
		await run(`document.querySelectorAll(".snack").forEach(n => n.remove()); noticeOpen({ id: "nope", kind: "watch", tone: "", title: "없는 감시", src: "alert", open: "alert", at: ${JSON.stringify(ts(1))} });`);
		await waitFor(`$(".snack")`);
		expect(await ev(`[current, $(".snack").textContent]`)).toEqual(["monitoring", "그 소식을 찾을 수 없어요"]);
	});

	test("stale dotz-snap with delayed network holds CV.placed until history loads and lands on the target message", async () => {
		const view = await open(width);
		const { waitFor, ev } = on(view);
		const staleMsgs = MAIN.slice(0, 60);
		await view.evaluate(`new Promise((res, rej) => {
			const q = indexedDB.open("dotz-snap", 1);
			q.onupgradeneeded = () => q.result.createObjectStore("conv");
			q.onerror = () => rej(q.error);
			q.onsuccess = () => {
				const tx = q.result.transaction("conv", "readwrite");
				tx.objectStore("conv").put({ v: 1, t: "main", at: Date.now(), msgs: ${JSON.stringify(staleMsgs)}, acts: [], hmore: true, amore: false, ahist: false, read: "" }, "main");
				tx.oncomplete = () => { q.result.close(); res(true); };
			};
		})`);
		let release!: () => void;
		historyHold = new Promise<void>(r => (release = r));
		try {
			await view.navigate(`${hub.origin}/?m=${encodeURIComponent(ts(415))}&i=newest#chat/main`);
			await waitFor(`CV.seeded && !ts("main").hLoaded && tl.querySelector("[data-ts]")`);
			expect(await ev(`CV.placed`)).toBe(false);
			release();
			historyHold = null;
			expect(await landed(view)).toEqual({ t: "main", at: ts(415), seen: true });
		} finally {
			historyHold = null;
			release();
			await view.evaluate(`indexedDB.deleteDatabase("dotz-snap")`);
		}
	});

	test("jumping near #tl-top keeps CV.pin at the target message when auto-older load triggers", async () => {
		const view = await open(width, "/#chat/main");
		const { run, waitFor, ev } = on(view);
		await waitFor(`ts("main").hLoaded && CV.placed`);
		const topTarget = ts(275);
		await run(`ntJump({ src: "main", open: "main", at: ${JSON.stringify(topTarget)} });`);
		expect(await landed(view)).toEqual({ t: "main", at: topTarget, seen: true });
		expect(await ev(`[CV.pin, CV.pinTs]`)).toEqual(["at", topTarget]);
		await run(`loadOlderMsgs(true); timeline.dispatchEvent(new Event("scroll"));`);
		await waitFor(`CV.pin === "at" && CV.pinTs === ${JSON.stringify(topTarget)}`);
		expect(await ev(`[CV.pin, CV.pinTs]`)).toEqual(["at", topTarget]);
	});

	test("dcShowDraft does not overwrite an active jump pin to a different target message", async () => {
		const view = await open(width, "/#chat/main");
		const { run, ev } = on(view);
		await run(`noticeOpenId("old");`);
		expect(await landed(view)).toEqual({ t: "main", at: OLD_AT, seen: true });
		const beforePin = await ev<[string, string]>(`[CV.pin, CV.pinTs]`);
		expect(beforePin).toEqual(["at", OLD_AT]);
		await view.evaluate(`new Promise(res => { dcShowDraft({ t: "main", at: ${JSON.stringify(ASK_AT)}, draft: true }); requestAnimationFrame(() => requestAnimationFrame(() => res(true))); })`);
		expect(await ev<[string, string]>(`[CV.pin, CV.pinTs]`)).toEqual(["at", OLD_AT]);
		const inView = await ev<boolean>(`(() => { const m = [...tl.querySelectorAll("[data-ts]")].find(x => x.dataset.ts === ${JSON.stringify(OLD_AT)}); const r = m.getBoundingClientRect(), a = timeline.getBoundingClientRect(); return r.bottom > a.top && r.top < a.bottom; })()`);
		expect(inView).toBe(true);
	});
});
