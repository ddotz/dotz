import { afterAll, expect, test } from "bun:test";
import { fakeHub, idleState, json, on } from "./test-web.ts";

const NOW = Date.now();
const ASK_AT = new Date(NOW - 30_000).toISOString();
const canSkip = { send: true, revise: true, edit: true, drop: true, skip: true, restore: false };

const queueItems = [
	{
		item: "mail:RHOLD01",
		ref: "RHOLD01",
		kind: "mail",
		app: "mail",
		label: "메일",
		conv: "mail:thread-hold",
		at: NOW - 1000,
		can: canSkip,
		draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", subject: "보류 테스트", text: "보류 시 지워지면 안 돼요.", hash: "h-hold-1" },
		original: { who: "김팀장", text: "확인 부탁드립니다." },
	},
];

const notices: Record<string, any>[] = [
	{
		id: "q-hold-1",
		kind: "decision",
		tone: "ask",
		title: "배포 방식을 고를까요?",
		text: "배포 방식을 고를까요?\n[space:tokyo-trip]",
		open: "main",
		src: "main",
		ts: ASK_AT,
		updated: ASK_AT,
		at: ASK_AT,
		read: false,
		decision: {
			kind: "choice",
			state: "open",
			to: "main",
			reply_to: ASK_AT,
			group: 1,
			options: [
				{ n: 1, label: "카나리 배포", desc: "일부만 먼저 올려요" },
				{ n: 2, label: "직접 입력", desc: "항목을 적어 주세요\n- 대상: 전체\n- 시점: 내일", detail: true },
			],
		},
	},
	{
		id: "q-sched-1",
		kind: "decision",
		tone: "ask",
		title: "예약 작업이 실패했어요",
		text: "예약 작업이 실패했어요",
		open: "alert",
		src: "alert",
		ts: new Date(NOW - 20_000).toISOString(),
		updated: new Date(NOW - 20_000).toISOString(),
		at: new Date(NOW - 20_000).toISOString(),
		read: false,
		decision: {
			kind: "run",
			state: "open",
			to: "schedule:run-1",
			reply_to: new Date(NOW - 20_000).toISOString(),
			group: 1,
			options: [
				{ n: 1, label: "다시 실행", desc: "지금 실행해요" },
				{ n: 2, label: "건너뛰기", desc: "다음 차례에 실행해요" },
			],
		},
	},
	{
		id: "q-gone-1",
		kind: "decision",
		tone: "ask",
		title: "종료된 세션 질문",
		text: "종료된 세션 질문",
		open: "lane:dead-lane",
		src: "lane:dead-lane",
		ts: new Date(NOW - 15_000).toISOString(),
		updated: new Date(NOW - 15_000).toISOString(),
		at: new Date(NOW - 15_000).toISOString(),
		read: false,
		decision: {
			kind: "choice",
			state: "open",
			to: "lane:dead-lane",
			reply_to: new Date(NOW - 15_000).toISOString(),
			group: 1,
			options: [
				{ n: 1, label: "진행", desc: "계속해요" },
				{ n: 2, label: "중단", desc: "멈춰요" },
			],
		},
	},
	{
		id: "al-handled-1",
		kind: "alert",
		tone: "ask",
		by: "gateway",
		cls: "alert",
		title: "게이트웨이 참고 질문",
		text: "게이트웨이 참고 질문입니다.",
		open: "alert",
		src: "alert",
		ts: new Date(NOW - 10_000).toISOString(),
		updated: new Date(NOW - 10_000).toISOString(),
		at: new Date(NOW - 10_000).toISOString(),
		read: false,
	},
];

const replyPosts: Record<string, unknown>[] = [];
const ignoreCalls: string[] = [];
let ignoreFail = false;

const hub = fakeHub({
	stream: "fake",
	state: idleState({
		notices_unread: notices.length,
		lanes: [
			{
				name: "settled-lane",
				title: "끝난 질문 세션",
				status: "idle",
				live: true,
				alive: true,
				lastText: "[ask] 어느 쪽으로 할까요?",
				last_report_at: ASK_AT,
				pendingAsk: { text: "[ask] 어느 쪽으로 할까요?\n결정: 어느 쪽으로 할까요?\n**1) A**\n**2) B**", at: ASK_AT },
			},
		],
	}),
	api: async (req, url) => {
		if (url.pathname === "/api/notices") return json({ unread: notices.length, items: notices });
		if (url.pathname === "/api/reply/queue") return json({ items: queueItems, counts: { waiting: 1, failed: 0, unsure: 0, sending: 0, sentToday: 0 }, triageMin: 1, undoSec: 10 });
		if (url.pathname === "/api/integrations") return json({ items: [{ key: "kakao", app: "kakao", label: "카카오톡", state: "disconnected", since: "2026-12-01T00:00:00.000Z", own: ["w-kakao"] }], available: [] });
		if (url.pathname === "/api/monitors") return json({ items: [{ name: "w-kakao", watch: "w-kakao", kind: "watch", connection: "disconnected", conn_reason: "login", since: "2026-12-01T00:00:00.000Z" }] });
		if (url.pathname === "/api/spaces") return json({ spaces: [{ id: "tokyo-trip", title: "도쿄 여행", archetype: "planner" }] });
		if (url.pathname === "/api/reply/act" && req.method === "POST") {
			replyPosts.push((await req.json()) as Record<string, unknown>);
			return json({ ok: true });
		}
		if (url.pathname === "/api/drafts/DRF1/files" && req.method === "POST") {
			return json({ files: [{ name: "a.pdf", size: "10KB", bytes: 10240 }], canAttach: true, library: false, editable: true, attachIssues: [], tracked: true, original: [{ name: "orig.pdf" }] });
		}
		const ig = /^\/api\/notices\/([^/]+)\/ignore$/.exec(url.pathname);
		if (ig && req.method === "POST") {
			const id = decodeURIComponent(ig[1]!);
			ignoreCalls.push(id);
			if (ignoreFail) return json({ error: "ignore failed" }, 500);
			const n = notices.find(x => x.id === id);
			const item = n ? { ...n, read: true, ignored: new Date().toISOString() } : null;
			return json({ ok: true, item, ids: [id], unread: 0 });
		}
		const ans = /^\/api\/notices\/([^/]+)\/answer$/.exec(url.pathname);
		if (ans && req.method === "POST") {
			const id = decodeURIComponent(ans[1]!);
			const body = (await req.json()) as Record<string, unknown>;
			if (id === "q-gone-1") return json({ code: "session_ended", error: "이 세션은 이미 끝나서 전달하지 못했어요" }, 409);
			const n = notices.find(x => x.id === id)!;
			const held = { state: "held", label: `${body.n ?? 1}) 카나리 배포`, until: Date.now() + 5000, left: 5000, n: body.n ?? 1 };
			return json({ ok: true, held, item: { ...n, decision: { ...n.decision, hold: held } }, unread: 0 });
		}
	},
});

const view = await hub.view({ width: 1280, height: 900 });
afterAll(() => hub.stop());
const { waitFor, ev, run } = on(view);

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof homeHubNode === "function" && RA.loaded && NT.loaded && INTG.loaded && NM.loaded`);

test("Home Hub hold defers without calling skip, plain card answer shows 5s undo toast, and lost-login timestamp is stable", async () => {
	replyPosts.length = 0;
	await run(`go("home"); HUB.filter = "approval"; HUB.selectedId = "ap:|RHOLD01"; hubRepaint(true)`);
	await run(`document.querySelector("#home-hub .hub-btn-hold").click()`);
	await waitFor(`HUB.deferred.has("ap:|RHOLD01")`);
	expect(replyPosts).toEqual([]);

	const loginAts = await ev<number[]>(`(() => {
		const a = hubCollectQuestions().items.find(x => x.id === "q:l:i:kakao")?.at;
		const b = hubCollectQuestions().items.find(x => x.id === "q:l:i:kakao")?.at;
		return [a, b];
	})()`);
	expect(loginAts[0]).toBe(Date.parse("2026-12-01T00:00:00.000Z"));
	expect(loginAts[0]).toBe(loginAts[1]);

	await run(`HUB.filter = "question"; HUB.selectedId = "q:n:q-hold-1"; hubRepaint(true)`);
	await run(`document.querySelector("#home-hub .hub-btn-q-done").click()`);
	await waitFor(`!HUB.busyId && !!document.querySelector(".snack .sa")`);
	expect(await ev(`document.querySelector(".snack .sa")?.textContent`)).toBe("되돌리기");
});

test("Home Hub hides custom input for schedule decisions, shows dcGoneNodes on session_ended, ignores nyHandled alerts, and syncs immediately while typing", async () => {
	await run(`go("home"); HUB.filter = "question"; HUB.selectedId = "q:n:q-sched-1"; hubRepaint(true)`);
	expect(await ev(`document.querySelector("#home-hub .hub-custom-in")`)).toBeNull();

	await run(`HUB.selectedId = "q:n:q-gone-1"; hubRepaint(true)`);
	await run(`document.querySelector("#home-hub .hub-btn-q-done").click()`);
	await waitFor(`!HUB.busyId && !!document.querySelector("#home-hub .dc-gonebox")`);
	expect(await ev(`!!document.querySelector('#home-hub .dc-gonebox button[data-k="main"]')`)).toBe(true);

	ignoreCalls.length = 0;
	ignoreFail = true;
	await run(`HUB.filter = "alert"; HUB.selectedId = "al:al-handled-1"; hubRepaint(true)`);
	await run(`document.querySelector("#home-hub .hub-foot-alert .btn.tonal").click()`);
	await waitFor(`!HUB.busyId`);
	expect(ignoreCalls).toEqual(["al-handled-1"]);
	expect(await ev(`HUB.selectedId`)).toBe("al:al-handled-1");

	ignoreFail = false;
	await run(`document.querySelector("#home-hub .hub-foot-alert .btn.tonal").click()`);
	await waitFor(`!HUB.busyId && HUB.selectedId !== "al:al-handled-1"`);
	expect(ignoreCalls).toEqual(["al-handled-1", "al-handled-1"]);

	await run(`(() => {
		const liveQ = { id: "q-live-1", kind: "decision", tone: "ask", title: "입력 중 닫힐 질문", text: "입력 중 닫힐 질문", open: "main", src: "main", ts: ${JSON.stringify(ASK_AT)}, updated: ${JSON.stringify(ASK_AT)}, at: ${JSON.stringify(ASK_AT)}, read: false, decision: { kind: "choice", state: "open", to: "main", reply_to: ${JSON.stringify(ASK_AT)}, group: 1, options: [] } };
		NT.items.push(liveQ);
		HUB.filter = "question"; HUB.selectedId = "q:n:q-live-1"; hubRepaint(true);
		document.querySelector("#home-hub .hub-custom-in").focus();
		noticeLive({ kind: "notice", item: { ...liveQ, read: true, decision: { ...liveQ.decision, state: "answered", answer: "1) 완료" } }, unread: 0 });
	})()`);
	expect(await ev(`HUB.selectedId`)).not.toBe("q:n:q-live-1");
});

test("settled lane ghost cards are suppressed, reopened/unheld cards unlock DC state, drfWrite preserves tracked/original, space lines render, multi-field undo restores values, and fold works while editing", async () => {
	const got = JSON.parse((await view.evaluate(`(async () => {
		const settledDec = { id: "dec-settled-lane", kind: "decision", tone: "ask", title: "어느 쪽으로 할까요?", text: "어느 쪽으로 할까요?", open: "lane:settled-lane", src: "lane:settled-lane", ts: ${JSON.stringify(ASK_AT)}, updated: ${JSON.stringify(ASK_AT)}, at: ${JSON.stringify(ASK_AT)}, read: true, decision: { kind: "choice", state: "answered", answer: "1) A", to: "lane:settled-lane", reply_to: ${JSON.stringify(ASK_AT)}, group: 1, options: [{ n: 1, label: "A", desc: "" }, { n: 2, label: "B", desc: "" }] } };
		NT.items.push(settledDec);
		const docked = decisionOne("lane:settled-lane");
		const nyHasSettled = nyList().some(x => x.t === "lane:settled-lane");

		DC.st["main|k1"] = "sent";
		DC.st["dk:reopen-1"] = "sent";
		DC.picks["dk:reopen-1"] = [{ n: 1, label: "A" }];
		const closedItem = { id: "reopen-1", kind: "decision", tone: "ask", title: "다시 열릴 카드", text: "다시 열릴 카드", open: "main", src: "main", ts: ${JSON.stringify(ASK_AT)}, updated: ${JSON.stringify(ASK_AT)}, at: ${JSON.stringify(ASK_AT)}, read: true, decision: { kind: "choice", state: "answered", to: "main", reply_to: ${JSON.stringify(ASK_AT)}, group: 1, options: [{ n: 1, label: "A", desc: "" }, { n: 2, label: "B", desc: "" }] } };
		NT.items.push(closedItem);
		noticeLive({ kind: "notice", item: { ...closedItem, read: false, decision: { ...closedItem.decision, state: "open" } }, unread: 1 });
		const unlockedAfterLive = !DC.st["main|k1"] && !DC.st["dk:reopen-1"] && !DC.picks["dk:reopen-1"];

		await drfWrite("DRF1", { remove: 0 });
		const drfKept = { tracked: DRF.st["DRF1"].tracked, original: DRF.st["DRF1"].original };

		const longBody = "첫 문장입니다. 둘째 문장입니다. 셋째 문장입니다. " + "긴 세부 내용이 아주 많이 이어집니다. ".repeat(12) + "\\n[space:tokyo-trip]";
		const ntFoldHasSpace = ntFold(longBody).head.includes("[space:tokyo-trip]");
		const evN = { id: "ev-sp", title: "스페이스 확인", text: "근거 한 줄\\n\\n리드 본문\\n[space:tokyo-trip]", decision: { evidence: ["근거 한 줄"], options: [{ n: 1, label: "네", desc: "" }, { n: 2, label: "아니요", desc: "" }], state: "open", to: "main" } };
		const ntEvFoldHasSpace = ntEvFold(evN, evN.text).head.includes("[space:tokyo-trip]");
		const bodyParts = ntBody(evN, "본문\\n[space:tokyo-trip]");
		const ntBodyHasSpace = bodyParts.some(p => p && (p.classList?.contains("sp-chat-cards") || p.querySelector?.(".sp-chat-card")));
		const monNode = monDecisionNode(evN);
		const monHasSpace = !!monNode.querySelector(".sp-chat-card, .sp-chat-cards");

		const mfOpt = { n: 2, label: "직접 입력", desc: "입력\\n- 대상: 전체\\n- 시점: 내일", detail: true };
		const mfNotice = { id: "mf-1", kind: "decision", tone: "ask", title: "다중 필드", text: "다중 필드", open: "main", src: "main", ts: ${JSON.stringify(ASK_AT)}, updated: ${JSON.stringify(ASK_AT)}, at: ${JSON.stringify(ASK_AT)}, read: false, decision: { kind: "values", state: "open", to: "main", reply_to: ${JSON.stringify(ASK_AT)}, group: 1, options: [{ n: 1, label: "그대로", desc: "" }, mfOpt] } };
		NT.items = [mfNotice];
		ntGiveBack(mfNotice, { n: 2, note: "대상: 팀 전체; 시점: 모레" });
		const dc = decisionOf("main");
		const multiFieldRestored = { dc: DC.fv[dc.key] || [], ns: (NS.stash.get("mf-1") || {}).fv || [] };

		const box = document.createElement("div");
		DC.fold["main"] = false;
		DC.edit[dc.key] = { bi: 0, opt: mfOpt };
		renderDecision(box, dc, [], 0);
		box.querySelector(".dc-fold").click();
		renderDecision(box, dc, [], 0);
		const foldedWhileEdit = box.classList.contains("fold");

		return JSON.stringify({ docked, nyHasSettled, unlockedAfterLive, drfKept, ntFoldHasSpace, ntEvFoldHasSpace, ntBodyHasSpace, monHasSpace, multiFieldRestored, foldedWhileEdit });
	})()`)) as string) as {
		docked: unknown;
		nyHasSettled: boolean;
		unlockedAfterLive: boolean;
		drfKept: { tracked?: boolean; original?: unknown };
		ntFoldHasSpace: boolean;
		ntEvFoldHasSpace: boolean;
		ntBodyHasSpace: boolean;
		monHasSpace: boolean;
		multiFieldRestored: { dc: string[]; ns: string[] };
		foldedWhileEdit: boolean;
	};

	expect(got.docked).toBeNull();
	expect(got.nyHasSettled).toBe(false);
	expect(got.unlockedAfterLive).toBe(true);
	expect(got.drfKept).toEqual({ tracked: true, original: [{ name: "orig.pdf" }] });
	expect(got.ntFoldHasSpace).toBe(true);
	expect(got.ntEvFoldHasSpace).toBe(true);
	expect(got.ntBodyHasSpace).toBe(true);
	expect(got.monHasSpace).toBe(true);
	expect(got.multiFieldRestored).toEqual({ dc: ["팀 전체", "모레"], ns: ["팀 전체", "모레"] });
	expect(got.foldedWhileEdit).toBe(true);
});
