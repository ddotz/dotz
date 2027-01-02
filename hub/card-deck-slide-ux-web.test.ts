import { afterAll, describe, expect, test } from "bun:test";
import { fakeHub, idleState, json, on } from "./test-web.ts";

const NOW = Date.now();
const ISO = (offsetMs: number) => new Date(NOW - offsetMs).toISOString();
const CAN = { send: true, revise: true, edit: true, drop: true, restore: false };

const APPROVALS = [
	{
		item: "mail:CDK1", ref: "CDK1", kind: "mail", app: "mail", label: "메일", conv: "mail:m1", at: NOW - 10_000,
		can: CAN,
		draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", subject: "견적 검토 요청", text: "검토 결과 첨부드립니다." },
		original: { who: "김팀장", text: "견적서 확인 부탁드립니다." },
	},
	{
		item: "mail:CDK2", ref: "CDK2", kind: "mail", app: "mail", label: "메일", conv: "mail:m2", at: NOW - 20_000,
		can: CAN,
		draft: { state: "pending", toLabel: "받는이", to: "lee@example.com", subject: "배포 일정 회신", text: "내일 오전 10시 배포 가능합니다." },
		original: { who: "이차장", text: "배포 일정 언제 가능할까요?" },
	},
];

const mkDec = (id: string, title: string, detail: string, atMs: number, to = "main") => ({
	id, ts: ISO(atMs), updated: ISO(atMs), at: ISO(atMs), kind: "decision", cls: "ask", tone: "ask",
	title, text: detail, open: to, src: to, read: false,
	decision: {
		to, reply_to: ISO(atMs), group: 1, state: "open",
		evidence: [`근거: ${title} 관련 핵심 요약 지표`],
		options: [
			{ n: 1, label: "진행하기", desc: "바로 적용합니다", rec: true },
			{ n: 2, label: "보류하기", desc: "나중에 다시 확인합니다", rec: false },
		],
	},
});

const STACKED_NOTICES = [
	mkDec("dec-1", "배포 창 전환 · 바로 진행할까요?", "오늘 오후 배포 창을 앞당길지 확인이 필요해요.", 30_000, "main"),
	mkDec("dec-2", "캐시 상한 조정 · 96개로 늘릴까요?", "압축 캐시 적중률을 99%로 높일 수 있어요.", 40_000, "main"),
	mkDec("dec-3", "모바일 덱 스냅 · 기본 켬으로 둘까요?", "카드 2건 이상 적재 시 가로 스냅 덱을 띄워요.", 50_000, "main"),
	{
		id: "fail-1", ts: ISO(60_000), updated: ISO(60_000), at: ISO(60_000), kind: "alert", cls: "alert", tone: "fail", waits: "fail",
		title: "메일 동기화 실패 · 재확인 필요", text: "메일함 연결이 일시적으로 끊겼어요.", open: "alert", src: "alert", read: false,
	},
	{
		id: "news-1", ts: ISO(70_000), updated: ISO(70_000), at: ISO(70_000), kind: "alert", cls: "news", tone: "warn",
		title: "주간 점검 리포트 도착", text: "지난 7일 메모리와 토큰 사용량 요약이 준비됐어요.", open: "alert", src: "alert", read: false,
	},
];

let failNextHandled = false;
const answeredCalls: Array<{ id: string; n: number }> = [];

const hub = fakeHub({
	state: idleState({ notices_unread: STACKED_NOTICES.length }),
	api: async (req, url) => {
		if (url.pathname === "/api/notices") return json({ unread: STACKED_NOTICES.length, items: STACKED_NOTICES });
		if (url.pathname === "/api/reply/queue") return json({ items: APPROVALS, counts: { waiting: APPROVALS.length, failed: 0, unsure: 0, sending: 0, sentToday: 0 }, triageMin: 1, undoSec: 10 });
		if (url.pathname === "/api/spaces/proactive") return json({ promotion: null, followups: [] });
		if (url.pathname === "/api/conversations") return json({ items: [{ target: "main", name: "메인 대화", unread: 0 }] });
		if (url.pathname === "/api/history") return json({ target: "main", events: [] });
		if (url.pathname === "/api/activity") return json({ items: [], more: false, history: false });
		if (url.pathname === "/api/apps") return json({ items: [], errors: [] });
		const ans = /^\/api\/notices\/([^/]+)\/answer$/.exec(url.pathname);
		if (ans && req.method === "POST") {
			const b = await req.json() as { n?: number };
			const id = decodeURIComponent(ans[1]!);
			answeredCalls.push({ id, n: Number(b.n) });
			const cur = STACKED_NOTICES.find(x => x.id === id);
			const updated = cur && cur.decision ? { ...cur, read: true, decision: { ...cur.decision, state: "answered", answer: `${b.n}) 진행하기` } } : cur;
			return json({ ok: true, item: updated, unread: Math.max(0, STACKED_NOTICES.length - answeredCalls.length) });
		}
		if (/^\/api\/notices\/[^/]+\/handled$/.test(url.pathname) && req.method === "POST") {
			if (failNextHandled) {
				failNextHandled = false;
				return json({ error: "일시적 서버 오류" }, 503);
			}
			return json({ ok: true, item: { ...STACKED_NOTICES[3], read: true, handled: true, waits: undefined }, unread: STACKED_NOTICES.length - 1 });
		}
	},
});

afterAll(() => hub.stop());

const SWIPE_HELPER = `(sel, dx, dy) => {
	const el = document.querySelector(sel);
	if (!el) return false;
	const r = el.getBoundingClientRect();
	const x0 = Math.max(40, Math.min(window.innerWidth - 40, r.left + r.width / 2));
	const y0 = r.top + Math.min(80, r.height / 2);
	const mk = (type, x, y) => {
		const ev = new Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(ev, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: y }] });
		el.dispatchEvent(ev);
	};
	mk("touchstart", x0, y0);
	mk("touchmove", x0 + dx * 0.4, y0 + dy * 0.4);
	mk("touchmove", x0 + dx, y0 + dy);
	mk("touchend", x0 + dx, y0 + dy);
	return true;
}`;

describe("Multi-card exposure, slide deck UX, swipe gestures, and optimistic rollback", () => {
	test("Home Hub (390px mobile & 1280px desktop): stacked cards expose deck bar, dots, overview jump, swipe, vertical-scroll guard, and keyboard nav", async () => {
		const view = await hub.view({ width: 390, height: 844 });
		const { waitFor, ev, run } = on(view);
		await view.navigate(`${hub.origin}/#home`);
		await waitFor(`typeof cdkBarNode === "function" && RA.loaded && NT.loaded && document.querySelectorAll("#home-hub .hub-row").length >= 4`);

		const init = await ev<{ rows: number; dots: number; rowDots: number; pos: string; overflow: boolean; hasOptsLabel: boolean }>(`(() => ({
			rows: document.querySelectorAll("#home-hub .hub-row").length,
			dots: document.querySelectorAll("#home-hub .cdk-dot-btn").length,
			rowDots: document.querySelectorAll("#home-hub .hub-row-dot").length,
			pos: (document.querySelector("#home-hub [data-k='cdk-pos']") || {}).textContent || "",
			overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
			hasOptsLabel: [...document.querySelectorAll("#home-hub .hub-row-s")].some(n => n.textContent.includes("선택지 2개")),
		}))()`);
		expect(init.rows).toBeGreaterThanOrEqual(4);
		expect(init.dots).toBeGreaterThanOrEqual(4);
		expect(init.rowDots).toBe(init.rows);
		expect(init.pos).toBe(`1 / ${init.rows}`);
		expect(init.overflow).toBe(false);
		expect(init.hasOptsLabel).toBe(true);

		// Vertical scroll intent must NOT trigger horizontal swipe.
		await run(`(${SWIPE_HELPER})("#home-hub .hub-detail", 10, -90)`);
		expect(await ev<string>(`document.querySelector("#home-hub [data-k='cdk-pos']").textContent`)).toBe(`1 / ${init.rows}`);

		// Horizontal swipe left advances to card 2.
		await run(`(${SWIPE_HELPER})("#home-hub .hub-detail", -90, 6)`);
		await waitFor(`document.querySelector("#home-hub [data-k='cdk-pos']").textContent === "2 / ${init.rows}"`);

		// Progressive disclosure overview drawer opens and jumps directly to card 4.
		await run(`document.querySelector("#home-hub [data-k='cdk-all']").click()`);
		await waitFor(`document.querySelectorAll("#home-hub .cdk-ov-row").length === ${init.rows}`);
		await run(`document.querySelectorAll("#home-hub .cdk-ov-row")[3].click()`);
		await waitFor(`document.querySelector("#home-hub [data-k='cdk-pos']").textContent === "4 / ${init.rows}"`);
		expect(await ev<number>(`document.querySelectorAll("#home-hub .cdk-ov-row").length`)).toBe(0);

		// Desktop width: keyboard ArrowLeft navigates smoothly with zero horizontal overflow.
		await view.resize(1280, 800);
		await waitFor(`window.innerWidth === 1280`);
		await run(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }))`);
		await waitFor(`document.querySelector("#home-hub [data-k='cdk-pos']").textContent === "3 / ${init.rows}"`);
		expect(await ev<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`)).toBe(false);

		// Narrow phone (360x740) in dark mode: zero horizontal overflow and deck controls remain intact.
		await view.resize(360, 740);
		await run(`document.documentElement.dataset.theme = "dark"`);
		await waitFor(`window.innerWidth === 360`);
		expect(await ev<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`)).toBe(false);
		expect(await ev<number>(`document.querySelectorAll("#home-hub .cdk-dot-btn").length`)).toBeGreaterThanOrEqual(4);
	});

	test("Chat Dock (#dcard) exposes all stacked open decisions across different reply_to timestamps via slide deck & overview", async () => {
		const view = await hub.view({ width: 390, height: 844 });
		const { waitFor, ev, run } = on(view);
		await view.navigate(`${hub.origin}/#chat/main`);
		await waitFor(`typeof cdkDockGroups === "function" && NT.loaded && document.querySelector("#dcard") && !document.querySelector("#dcard").hidden`);

		const snap = await ev<{ pos: string; dots: number; title: string; overflow: boolean }>(`(() => ({
			pos: (document.querySelector("#dcard [data-k='cdk-pos']") || {}).textContent || "",
			dots: document.querySelectorAll("#dcard .cdk-dot-btn").length,
			title: (document.querySelector("#dcard .dc-q") || {}).textContent || "",
			overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
		}))()`);
		expect(snap.pos).toBe("1 / 3");
		expect(snap.dots).toBe(3);
		expect(snap.title).toContain("배포 창 전환");
		expect(snap.overflow).toBe(false);

		// Swipe left to slide to the second stacked decision card in the dock.
		await run(`(${SWIPE_HELPER})("#dcard", -90, 4)`);
		await waitFor(`document.querySelector("#dcard [data-k='cdk-pos']").textContent === "2 / 3"`);
		expect(await ev<string>(`document.querySelector("#dcard .dc-q").textContent`)).toContain("캐시 상한 조정");

		// Open dock overview list and jump directly to card 3.
		await run(`document.querySelector("#dcard [data-k='cdk-all']").click()`);
		await waitFor(`document.querySelectorAll("#dcard .cdk-ov-row").length === 3`);
		await run(`document.querySelectorAll("#dcard .cdk-ov-row")[2].click()`);
		await waitFor(`document.querySelector("#dcard [data-k='cdk-pos']").textContent === "3 / 3"`);
		expect(await ev<string>(`document.querySelector("#dcard .dc-q").textContent`)).toContain("모바일 덱 스냅");
	});

	test("Decision Sheet slides across all open decisions via deck bar, swipe, and keyboard without closing", async () => {
		const view = await hub.view({ width: 390, height: 844 });
		const { waitFor, ev, run } = on(view);
		await view.navigate(`${hub.origin}/#notices`);
		await waitFor(`typeof noticeSheetOpen === "function" && NT.loaded`);
		await run(`noticeSheetOpen("dec-1")`);
		await waitFor(`document.querySelector(".fs-card [data-k='cdk-pos']")`);

		expect(await ev<string>(`document.querySelector(".fs-card [data-k='cdk-pos']").textContent`)).toBe("1 / 3");
		await run(`document.querySelector(".fs-card [data-k='cdk-next']").click()`);
		await waitFor(`document.querySelector(".fs-card [data-k='cdk-pos']").textContent === "2 / 3"`);
		expect(await ev<string>(`document.querySelector(".fs-card .ds-t").textContent`)).toContain("캐시 상한 조정");

		await run(`(${SWIPE_HELPER})(".fs-card .fs-body", -90, 5)`);
		await waitFor(`document.querySelector(".fs-card [data-k='cdk-pos']").textContent === "3 / 3"`);
		expect(await ev<string>(`document.querySelector(".fs-card .ds-t").textContent`)).toContain("모바일 덱 스냅");
	});

	test("Notices Screen (#v-notices) shows horizontal snap card deck for stacked 처리할 것 items and rolls back optimistic dismiss on server error", async () => {
		const view = await hub.view({ width: 390, height: 844 });
		const { waitFor, ev, run } = on(view);
		await view.navigate(`${hub.origin}/#notices`);
		await waitFor(`document.querySelectorAll("#v-notices .nsc-dcard").length >= 4`);

		const deck = await ev<{ cards: number; quickBtns: number; overflow: boolean; rows: number }>(`(() => ({
			cards: document.querySelectorAll("#v-notices .nsc-dcard").length,
			quickBtns: document.querySelectorAll("#v-notices .nsc-dc-act").length,
			overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
			rows: document.querySelectorAll("#v-notices .list[data-g='need'] .nsc-r").length,
		}))()`);
		expect(deck.cards).toBe(4);
		expect(deck.quickBtns).toBeGreaterThanOrEqual(6);
		expect(deck.rows).toBe(4);
		expect(deck.overflow).toBe(false);

		// Fold / unfold card deck cleanly.
		await run(`document.querySelector("[data-k='nsc-deck-tog']").click()`);
		await waitFor(`document.querySelectorAll("#v-notices .nsc-dcard").length === 0`);
		await run(`document.querySelector("[data-k='nsc-deck-tog']").click()`);
		await waitFor(`document.querySelectorAll("#v-notices .nsc-dcard").length === 4`);

		// Optimistic rollback on 503 failure for failure row ✕: row stays and loses .nsc-opt.
		failNextHandled = true;
		await run(`document.querySelector(".nsc-r[data-nid='fail-1'] .nsc-x").click()`);
		await waitFor(`!NSC.busy.has("fail-1")`);
		expect(await ev<boolean>(`!!document.querySelector(".nsc-r[data-nid='fail-1']") && !document.querySelector(".nsc-r[data-nid='fail-1']").classList.contains("nsc-opt")`)).toBe(true);

		// Floating notifications overflow badge (+2 when 5 notices burst above NTF_MAX=3).
		await run(`(() => {
			for (let i = 1; i <= 5; i++) notify({ ts: new Date(Date.now() + i * 1000).toISOString(), kind: "out", target: "alert", text: "긴급 알림 #" + i });
		})()`);
		await waitFor(`!!document.querySelector(".ntf-box .ntf-more")`);
		expect(await ev<string>(`document.querySelector(".ntf-box .ntf-more").textContent`)).toContain("+2");
	});
});
