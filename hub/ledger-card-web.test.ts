import { afterAll, describe, expect, test } from "bun:test";
import { fakeHub, idleState, json, on } from "./test-web.ts";

const LEDGER_PAYLOAD = {
	date: "2026-12-26",
	items: [
		{ kind: "due", id: "l1", title: "세금계산서 발행", next: "국세청 홈택스", due: "2026-12-26" },
		{ kind: "overdue", id: "l2", title: "계약서 날인 회신", due: "2026-12-24" },
		{ kind: "stalled", key: "ch:42", project: "대출채권-주석-관리", line: "Windows Excel 확인 대기", days: 49 },
		{ kind: "waiting", count: 2 },
	],
};

const ts = "2026-12-26T00:00:00.000Z";
const calls: { method: string; path: string; body: unknown }[] = [];

const makeNotice = () => ({
	id: "lg1",
	cls: "news",
	kind: "watch",
	tone: "",
	title: "챙길 일",
	text: "오늘까지인 일이 1건 있어요.",
	open: "main",
	src: "main",
	at: ts,
	ts,
	updated: ts,
	read: false,
	nk: "ledger",
	key: "ledger:morning:2026-12-26",
	ledger: structuredClone(LEDGER_PAYLOAD),
});

let notice = makeNotice();

const hub = fakeHub({
	slowTimers: true,
	state: () => idleState({ notices_unread: notice.read ? 0 : 1, channels: [{ key: "ch:42", name: "대출채권-주석-관리" }] }),
	api: async (req, url) => {
		const p = url.pathname;
		if (p === "/api/history") {
			return json({
				target: url.searchParams.get("target") || "main",
				events: [
					{
						ts,
						kind: "out",
						source: "gateway",
						target: "web",
						text: "오늘까지인 일이 1건 있어요.",
						nk: "ledger",
						ledger: structuredClone(LEDGER_PAYLOAD),
					},
				],
			});
		}
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/conversations") return json({ items: [{ key: "ch:42", name: "대출채권-주석-관리", kind: "project" }] });
		if (p === "/api/notices" && req.method === "GET") return json({ items: [notice], unread: notice.read ? 0 : 1, gone: [] });
		if (req.method === "POST") {
			const body = await req.json().catch(() => ({}));
			calls.push({ method: req.method, path: p, body });
			if (p === "/api/notices/read") {
				notice.read = true;
				return json({ unread: 0 });
			}
			if (/^\/api\/ledger\/[^/]+\/(done|cancel)$/.test(p)) return json({ ok: true });
			if (p === "/api/ledger/stalled/clear") return json({ ok: true, cleared: true });
			if (p === "/api/read") return json({ ok: true });
		}
		return undefined;
	},
});

afterAll(() => hub.stop());

describe("interactive ledger card UI", () => {
	test("renders interactive ledger card in chat, executes done/cancel/clear actions, and shows completion state without overflow", async () => {
		calls.length = 0;
		notice = makeNotice();
		const v = await hub.view({ width: 390, height: 844 });
		const { waitFor, ev, run } = on(v);
		await v.navigate(`${hub.origin}/#chat/main`);
		await waitFor(`!!document.querySelector('.lg-card .lg-row[data-kind="stalled"]')`);
		const overflow = await ev<boolean>(`document.querySelector(".lg-card").scrollWidth > document.querySelector(".lg-card").clientWidth + 1`);
		expect(overflow).toBe(false);

		const kinds = await ev<string[]>(`[...document.querySelectorAll(".lg-card .lg-row")].map(r => r.dataset.kind)`);
		expect(kinds).toEqual(["due", "overdue", "stalled", "waiting"]);

		await run(`document.querySelector('.lg-card .lg-row[data-kind="due"] button[data-act="done"]').click()`);
		await waitFor(`!!document.querySelector('.lg-card .lg-row[data-kind="due"][data-state="done"]')`);

		await run(`document.querySelector('.lg-card .lg-row[data-kind="overdue"] button[data-act="cancel"]').click()`);
		await waitFor(`!!document.querySelector('.lg-card .lg-row[data-kind="overdue"][data-state="cancelled"]')`);

		await run(`document.querySelector('.lg-card .lg-row[data-kind="stalled"] button[data-act="clear"]').click()`);
		await waitFor(`!!document.querySelector(".lg-card .lg-done-bar")`);

		expect(calls.map(c => c.path)).toContain("/api/ledger/l1/done");
		expect(calls.map(c => c.path)).toContain("/api/ledger/l2/cancel");
		const clearCall = calls.find(c => c.path === "/api/ledger/stalled/clear");
		expect(clearCall?.body).toEqual({ key: "ch:42", line: "Windows Excel 확인 대기" });
	});

	test("renders interactive ledger card in Home Review Hub and Notices detail sheet", async () => {
		calls.length = 0;
		notice = makeNotice();
		const v = await hub.view({ width: 1280, height: 800 });
		const { waitFor, run } = on(v);
		await v.navigate(`${hub.origin}/#home`);
		await waitFor(`!!document.querySelector('#home-hub .lg-flat .lg-row[data-kind="stalled"]')`);
		await run(`document.querySelector('#home-hub .lg-flat button[data-act="approvals"]').click()`);
		await waitFor(`!!document.querySelector('#home-hub .hub-tabs button[data-filter="approval"].on')`);

		await run(`go("notices")`);
		await waitFor(`!!document.querySelector('#v-notices .nsc-r[data-nid="lg1"]')`);
		await run(`document.querySelector('#v-notices .nsc-r[data-nid="lg1"] .nsc-tx').click()`);
		await waitFor(`!!document.querySelector('.fs-body .lg-flat .lg-row[data-kind="due"]')`);
	});
});
