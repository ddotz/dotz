import { afterAll, describe, expect, test } from "bun:test";
import { fakeHub, idleState, json, on } from "./test-web.ts";

type Rect = { x: number; y: number; w: number; h: number; right: number; bottom: number };

type HubSnap = {
	docOverflow: boolean;
	viewOverflow: boolean;
	classes: string[];
	hub: Rect | null;
	undo: Rect | null;
	tabs: Rect | null;
	detail: Rect | null;
	list: Rect | null;
	extras: Rect | null;
	extraRows: Rect[];
	tabButtons: Array<{ text: string; w: number; scrollW: number; clientW: number }>;
};

const NOW = Date.now();
const CAN = { send: true, revise: true, edit: true, drop: true, restore: false };

const SAMPLE_ITEMS = [
	{
		item: "mail:RLAY001",
		ref: "RLAY001",
		kind: "mail",
		app: "mail",
		label: "메일",
		conv: "mail:t1",
		at: NOW - 1000,
		can: CAN,
		draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", subject: "일정 확인", text: "내일 오후 2시 괜찮습니다." },
		original: { who: "김팀장", text: "내일 오후 2시 미팅 가능할까요?" },
	},
	{
		item: "mail:RLAY002",
		ref: "RLAY002",
		kind: "mail",
		app: "mail",
		label: "메일",
		conv: "mail:t2",
		at: NOW - 2000,
		can: CAN,
		draft: { state: "pending", toLabel: "받는이", to: "park@example.com", subject: "자료 공유", text: "요청하신 자료 첨부합니다." },
		original: { who: "박대리", text: "자료 공유 부탁드립니다." },
	},
];

const UNDO_ITEM = {
	item: "mail:RUNDO01",
	ref: "RUNDO01",
	kind: "mail",
	app: "mail",
	label: "메일",
	conv: "mail:t0",
	at: NOW - 500,
	can: CAN,
	draft: { state: "pending", toLabel: "받는이", to: "choi@example.com", subject: "회신", text: "확인했습니다." },
	original: { who: "최과장", text: "확인 부탁드립니다." },
	send: { state: "undo", at: NOW, undoUntil: NOW + 10_000 },
};

const SAMPLE_FOLLOWUPS = [
	{ key: "fu-1", spaceId: "home-buy", title: "신혼집 매수·네고 플레이북", summary: "후속 확인" },
];

const hub = fakeHub({
	state: idleState({ notices_unread: 0 }),
	api: (_req, url) => {
		if (url.pathname === "/api/notices") return json({ unread: 0, items: [] });
		if (url.pathname === "/api/reply/queue") return json({ items: [], counts: { waiting: 0, failed: 0, unsure: 0, sending: 0, sentToday: 0 }, triageMin: 1, undoSec: 10 });
		if (url.pathname === "/api/spaces/proactive") return json({ promotion: null, followups: [] });
		if (url.pathname === "/api/activity") return json({ items: [], more: false, history: false });
		if (url.pathname === "/api/conversations") return json({ items: [] });
		if (url.pathname === "/api/apps") return json({ items: [], errors: [] });
	},
});

const view = await hub.view({ width: 390, height: 844 });
afterAll(() => hub.stop());
const { waitFor, ev } = on(view);

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof hubRepaint === "function" && typeof spFollowupsSet === "function" && RA.loaded && NT.loaded && !!document.querySelector("#home-hub")`);

type Scenario = {
	name: string;
	rows: number;
	undo: boolean;
	extras: boolean;
};

const SCENARIOS: readonly Scenario[] = [
	{ name: "hub-single", rows: 0, undo: false, extras: false },
	{ name: "hub-single + has-extras", rows: 0, undo: false, extras: true },
	{ name: "hub-single + has-undo", rows: 0, undo: true, extras: false },
	{ name: "hub-single + has-undo + has-extras", rows: 0, undo: true, extras: true },
	{ name: "single-row + has-extras", rows: 1, undo: false, extras: true },
	{ name: "multi-row + has-extras", rows: 2, undo: false, extras: true },
	{ name: "multi-row + has-undo + has-extras", rows: 2, undo: true, extras: true },
];

async function applyScenario(sc: Scenario): Promise<void> {
	const items = [
		...(sc.undo ? [UNDO_ITEM] : []),
		...SAMPLE_ITEMS.slice(0, sc.rows),
	];
	const followups = sc.extras ? SAMPLE_FOLLOWUPS : [];
	await ev(`(() => {
		RA.items = ${JSON.stringify(items)};
		spFollowupsSet(${JSON.stringify(followups)});
		HUB.filter = "all";
		HUB.selectedId = "";
		HUB.editingId = "";
		hubRepaint(true);
		return 0;
	})()`);
	await waitFor(`(() => {
		const h = document.querySelector("#home-hub");
		return !!h
			&& h.classList.contains("hub-single") === ${sc.rows === 0}
			&& h.classList.contains("has-undo") === ${sc.undo}
			&& h.classList.contains("has-extras") === ${sc.extras};
	})()`);
}

async function measureHub(): Promise<HubSnap> {
	return ev<HubSnap>(`(() => {
		const rectOf = el => {
			if (!el) return null;
			const cs = getComputedStyle(el);
			if (cs.display === "none") return null;
			const b = el.getBoundingClientRect();
			if (b.width === 0 && b.height === 0) return null;
			return { x: b.left, y: b.top, w: b.width, h: b.height, right: b.right, bottom: b.bottom };
		};
		const view = document.querySelector("#v-home");
		const hub = document.querySelector("#home-hub");
		return {
			docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
			viewOverflow: !!view && view.scrollWidth > view.clientWidth,
			classes: hub ? [...hub.classList] : [],
			hub: rectOf(hub),
			undo: rectOf(hub && hub.querySelector(".hub-undo")),
			tabs: rectOf(hub && hub.querySelector(".hub-tabs")),
			detail: rectOf(hub && hub.querySelector(".hub-detail")),
			list: rectOf(hub && hub.querySelector(".hub-list")),
			extras: rectOf(hub && hub.querySelector(".hub-extras")),
			extraRows: hub ? [...hub.querySelectorAll(".hub-extra-row")].map(rectOf).filter(Boolean) : [],
			tabButtons: hub ? [...hub.querySelectorAll(".hub-tabs button")].map(b => ({
				text: (b.textContent || "").trim(),
				w: b.getBoundingClientRect().width,
				scrollW: b.scrollWidth,
				clientW: b.clientWidth,
			})) : [],
		};
	})()`);
}

const expectClose = (a: number, b: number, tol = 1.5) => {
	expect(Math.abs(a - b)).toBeLessThanOrEqual(tol);
};

for (const [w, h] of [[390, 844], [412, 915]] as const) {
	describe(`home hub mobile layout at ${w}x${h}`, () => {
		for (const sc of SCENARIOS) {
			test(sc.name, async () => {
				await view.resize?.(w, h);
				await applyScenario(sc);
				const snap = await measureHub();

				expect(snap.docOverflow).toBe(false);
				expect(snap.viewOverflow).toBe(false);
				expect(snap.hub).not.toBeNull();
				expect(snap.tabs).not.toBeNull();
				expect(snap.detail).not.toBeNull();
				expect(snap.hub!.w).toBeGreaterThanOrEqual(w - 40);

				const ordered = [
					sc.undo ? snap.undo : null,
					snap.tabs,
					snap.detail,
					sc.rows >= 2 ? snap.list : null,
					sc.extras ? snap.extras : null,
				].filter((r): r is Rect => r !== null);

				expect(ordered.length).toBe(
					2 + (sc.undo ? 1 : 0) + (sc.rows >= 2 ? 1 : 0) + (sc.extras ? 1 : 0),
				);
				if (sc.rows < 2) expect(snap.list).toBeNull();

				for (const box of ordered) {
					expectClose(box.x, snap.hub!.x);
					expectClose(box.w, snap.hub!.w);
					expectClose(box.right, snap.hub!.right);
				}

				for (let i = 1; i < ordered.length; i++) {
					const gap = ordered[i]!.y - ordered[i - 1]!.bottom;
					expectClose(gap, 12);
				}

				expect(snap.tabButtons.length).toBe(4);
				for (const btn of snap.tabButtons) {
					expect(btn.w).toBeGreaterThanOrEqual(60);
					expect(btn.scrollW).toBeLessThanOrEqual(btn.clientW + 1);
				}

				if (sc.extras) {
					expect(snap.extraRows.length).toBe(1);
					expectClose(snap.extraRows[0]!.x, snap.hub!.x, 2);
					expectClose(snap.extraRows[0]!.w, snap.hub!.w, 3);
				}
			});
		}
	});
}

for (const [w, h, colW] of [[1024, 800, 320], [1280, 800, 330]] as const) {
	describe(`home hub desktop layout at ${w}x${h}`, () => {
		for (const sc of SCENARIOS) {
			test(sc.name, async () => {
				await view.resize?.(w, h);
				await applyScenario(sc);
				const snap = await measureHub();

				expect(snap.docOverflow).toBe(false);
				expect(snap.viewOverflow).toBe(false);
				expect(snap.hub).not.toBeNull();
				expect(snap.tabs).not.toBeNull();
				expect(snap.detail).not.toBeNull();

				expectClose(snap.tabs!.x, snap.hub!.x);
				expectClose(snap.tabs!.w, colW);
				expect(snap.detail!.x).toBeGreaterThan(snap.tabs!.right);
				expectClose(snap.detail!.right, snap.hub!.right);
				expect(snap.detail!.w).toBeGreaterThanOrEqual(400);

				if (sc.rows > 0) {
					expect(snap.list).not.toBeNull();
					expectClose(snap.list!.x, snap.tabs!.x);
					expectClose(snap.list!.w, snap.tabs!.w);
					expect(snap.list!.y).toBeGreaterThan(snap.tabs!.bottom);
				} else {
					expect(snap.list).toBeNull();
				}

				if (sc.undo) {
					expect(snap.undo).not.toBeNull();
					expectClose(snap.undo!.x, snap.hub!.x);
					expectClose(snap.undo!.w, snap.hub!.w);
					expect(snap.tabs!.y).toBeGreaterThan(snap.undo!.bottom);
					expect(snap.detail!.y).toBeGreaterThan(snap.undo!.bottom);
				}

				if (sc.extras) {
					expect(snap.extras).not.toBeNull();
					expectClose(snap.extras!.x, snap.hub!.x);
					expectClose(snap.extras!.w, snap.hub!.w);
					expect(snap.extras!.y).toBeGreaterThan(snap.detail!.bottom);
					if (snap.list) expect(snap.extras!.y).toBeGreaterThan(snap.list.bottom);
				}
			});
		}
	});
}
