import { afterAll, expect, test } from "bun:test";
import { fakeHub, idleState, json, on } from "./test-web.ts";

const NOW = Date.now();
const can = { send: true, revise: true, edit: true, drop: true, restore: false };

const queueItems = [
	{
		item: "comment:DIND001",
		ref: "DIND001",
		kind: "comment",
		app: "site-indi",
		label: "인디사이트",
		conv: "comment:site-indi",
		at: NOW - 1000,
		can,
		draft: { state: "pending", toLabel: "대상", to: "독자A", text: "문의 감사합니다." },
		original: { who: "독자A", text: "입고 일정 문의드립니다." },
		send: {
			state: "failed",
			at: NOW - 500,
			reason: { code: "rejected", text: "인디사이트에서 이 글을 받지 않았어요 (금칙어)" },
			safeToAuto: false,
			attempts: 1,
			actions: ["retry", "drop"],
		},
	},
	{
		item: "comment:DYTB001",
		ref: "DYTB001",
		kind: "comment",
		app: "youtube",
		label: "유튜브",
		conv: "comment:youtube",
		at: NOW - 2000,
		can,
		draft: { state: "pending", toLabel: "대상", to: "시청자B", text: "시청해 주셔서 감사합니다!" },
		original: { who: "시청자B", text: "영상 잘 봤어요" },
		send: {
			state: "failed",
			at: NOW - 1500,
			reason: { code: "login_expired", text: "유튜브 로그인이 풀렸어요" },
			safeToAuto: false,
			attempts: 1,
			actions: ["relogin", "retry"],
		},
	},
	{
		item: "mail:RUNS001",
		ref: "RUNS001",
		kind: "mail",
		app: "mail",
		label: "메일",
		conv: "mail:thread-1",
		at: NOW - 3000,
		can: { send: false, revise: false, edit: false, drop: false, restore: false },
		draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", subject: "Re: 일정", text: "내일 오후 2시에 뵙겠습니다.", hash: "h-uns-1" },
		original: { who: "김팀장", text: "내일 미팅 가능할까요?" },
		send: {
			state: "unsure",
			at: NOW - 2500,
			reason: { code: "timeout", text: "보내는 데 너무 오래 걸려서 멈췄어요" },
			attempts: 1,
			actions: ["resolve_sent", "open_channel", "resolve_retry"],
		},
	},
	{
		item: "mail:RACC001",
		ref: "RACC001",
		kind: "mail",
		app: "mail",
		label: "메일",
		conv: "mail:",
		at: NOW - 4000,
		can,
		draft: { state: "pending", toLabel: "받는이", to: "lee@example.com", subject: "안내", text: "안내 메일입니다." },
		send: {
			state: "failed",
			at: NOW - 3500,
			reason: { code: "account_needed", text: "어느 메일 계정으로 보낼지 정해지지 않았어요" },
			safeToAuto: false,
			attempts: 1,
			actions: ["pick_account", "open_channel", "retry", "dismiss"],
		},
	},
	{
		item: "comment:DMLF001",
		ref: "DMLF001",
		kind: "comment",
		app: "site-indi",
		label: "인디사이트",
		conv: "comment:site-indi",
		at: NOW - 5000,
		can: { send: false, revise: true, edit: false, drop: true, restore: false, sends: ["send-mail"] },
		draft: {
			state: "sent",
			toLabel: "대상",
			to: "독자C",
			text: "답글 완료",
			decide: ["첨부 파일 포함 여부 확인", "발송 계정 확인"],
			mail: { ref: "RMLF001", to: "c@example.com", subject: "자료 전달", text: "요청 자료 전달드립니다." },
		},
		original: { who: "독자C", text: "자료 메일로 부탁해요" },
	},
];

const notices = [
	{
		id: "q-detail-1",
		kind: "decision",
		tone: "ask",
		title: "초안을 어떻게 처리할까요?",
		text: "초안을 어떻게 처리할까요?",
		open: "main",
		src: "main",
		ts: new Date(NOW - 1000).toISOString(),
		updated: new Date(NOW - 1000).toISOString(),
		at: new Date(NOW - 1000).toISOString(),
		read: false,
		decision: {
			kind: "choice",
			state: "open",
			to: "main",
			group: 1,
			options: [
				{ n: 1, label: "그대로 진행", desc: "바로 적용해요", rec: true },
				{ n: 2, label: "고치기", desc: "바꿀 내용을 적어 주세요", detail: true },
			],
		},
	},
	{
		id: "q-fields-1",
		kind: "decision",
		tone: "ask",
		title: "일정 값을 입력해 주세요",
		text: "일정 값을 입력해 주세요",
		open: "main",
		src: "main",
		ts: new Date(NOW - 2000).toISOString(),
		updated: new Date(NOW - 2000).toISOString(),
		at: new Date(NOW - 2000).toISOString(),
		read: false,
		decision: {
			kind: "values",
			state: "open",
			to: "main",
			group: 1,
			options: [
				{ n: 1, label: "값 입력", desc: "- 날짜: 5/1\n- 시간: 14:00", detail: true, fields: ["날짜", "시간"] },
				{ n: 2, label: "건너뛰기", desc: "이번엔 넘어가요" },
			],
		},
	},
	{
		id: "q-free-1",
		kind: "decision",
		tone: "ask",
		title: "추가 메모가 있나요?",
		text: "추가 메모가 있나요?",
		open: "main",
		src: "main",
		ts: new Date(NOW - 3000).toISOString(),
		updated: new Date(NOW - 3000).toISOString(),
		at: new Date(NOW - 3000).toISOString(),
		read: false,
		decision: {
			kind: "choice",
			state: "open",
			to: "main",
			group: 1,
			options: [],
		},
	},
	{
		id: "q-auth-1",
		kind: "decision",
		tone: "ask",
		title: "로그인 요청",
		text: "인증 코드를 입력해 주세요",
		open: "main",
		src: "main",
		ts: new Date(NOW - 4000).toISOString(),
		updated: new Date(NOW - 4000).toISOString(),
		at: new Date(NOW - 4000).toISOString(),
		read: false,
		decision: {
			kind: "auth",
			state: "open",
			to: "auth:auth-req-1",
			group: 1,
			options: [
				{ n: 1, label: "입력하기", desc: "", rec: true, action: "form" },
				{ n: 2, label: "취소", desc: "", rec: false, action: "cancel" },
			],
		},
	},
];

const replyPosts: Record<string, unknown>[] = [];
const answerPosts: { id: string; body: Record<string, unknown> }[] = [];

const hub = fakeHub({
	state: idleState({ notices_unread: notices.length }),
	api: async (req, url) => {
		if (url.pathname === "/api/notices") return json({ unread: notices.length, items: notices });
		if (url.pathname === "/api/reply/queue") return json({ items: queueItems, counts: { waiting: 1, failed: 3, unsure: 1, sending: 0, sentToday: 0 }, triageMin: 1, undoSec: 10 });
		if (url.pathname === "/api/reply/act" && req.method === "POST") {
			const b = (await req.json()) as Record<string, unknown>;
			replyPosts.push(b);
			return json({ ok: true });
		}
		const m = /^\/api\/notices\/([^/]+)\/answer$/.exec(url.pathname);
		if (m && req.method === "POST") {
			const b = (await req.json()) as Record<string, unknown>;
			answerPosts.push({ id: decodeURIComponent(m[1]!), body: b });
			const n = notices.find(x => x.id === decodeURIComponent(m[1]!));
			return json({ ok: true, item: n ? { ...n, read: true, decision: { ...n.decision, state: "answered" } } : null, unread: 0 });
		}
	},
});

const view = await hub.view({ width: 1280, height: 900 });
afterAll(() => hub.stop());
const { waitFor, ev, run } = on(view);

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof raOpenChannel === "function" && typeof homeHubNode === "function" && RA.loaded && NT.loaded`);

test("raOpenChannel closes FS overlays and RQ.sheet and routes every channel kind properly", async () => {
	const log = await ev<{ nav: unknown[]; bound: unknown; kk: string[]; fsLeft: number; sheetLeft: boolean }>(`(() => {
		const nav = [], kk = [];
		const origGo = go, origLoad = loadChunk, origKk = typeof kkOpen === "function" ? kkOpen : null;
		go = (...a) => nav.push(a);
		loadChunk = () => ({ then: fn => fn() });
		kkOpen = id => kk.push(id);
		const h = fsOpen({ label: "test" });
		RQ.sheet = { close: () => { RQ.sheet = null; } };
		try {
			raOpenChannel({ kind: "mail", app: "mail", conv: "mail:thread-9" });
			const fsLeft = FS.length, sheetLeft = !!RQ.sheet;
			raOpenChannel({ kind: "mail", app: "mail-work", conv: "mail:" });
			raOpenChannel({ kind: "mail", app: "mail", conv: "mail:peer-1", pc: { url: "http://peer:8", name: "Mini" } });
			const bound = PQ.of.get("mail:peer-1");
			raOpenChannel({ kind: "comment", app: "site-indi", conv: "comment:site-indi" });
			raOpenChannel({ kind: "comment", app: "youtube", conv: "comment:youtube", pc: { url: "http://peer:8", name: "Mini" } });
			raOpenChannel({ kind: "kakao", app: "kakao", conv: "kakao:room-42" });
			return { nav, bound, kk, fsLeft, sheetLeft };
		} finally {
			h.close(false);
			PQ.of.delete("mail:peer-1");
			go = origGo; loadChunk = origLoad; if (origKk) kkOpen = origKk;
		}
	})()`);
	expect(log.fsLeft).toBe(0);
	expect(log.sheetLeft).toBe(false);
	expect(log.bound).toEqual({ pc: { url: "http://peer:8", name: "Mini" }, key: "peer-1" });
	expect(log.kk).toEqual(["room-42"]);
	expect(log.nav).toEqual([
		["monitoring", "c:mail:thread-9"],
		["monitoring", "i:mail-work"],
		["monitoring", "c:mail:peer-1"],
		["monitoring", "i:site-indi"],
		["monitoring", "p:http://peer:8|i:youtube"],
		["monitoring", "i:kakao"],
	]);
});

test("rqSendNode renders open_channel, relogin, pick_account, dismiss on failed and wires open_channel via raOpenChannel on unsure", async () => {
	await run(`(() => {
		const box = document.getElementById("ws1-test") || document.body.appendChild(Object.assign(document.createElement("div"), { id: "ws1-test" }));
		box.replaceChildren(...["DYTB001", "RACC001", "RUNS001"].map(r => rqItemCard(RA.items.get(r))));
	})()`);
	expect(await ev(`[...document.querySelectorAll('#ws1-test [data-ref="DYTB001"] .rq-send button[data-k]')].map(b => [b.dataset.k, b.textContent])`)).toEqual([
		["retry", "다시 보내기"],
		["relogin", "다시 로그인"],
		["fix", "고치기"],
		["drop", "보내지 않기"],
	]);
	expect(await ev(`[...document.querySelectorAll('#ws1-test [data-ref="RACC001"] .rq-send button[data-k]')].map(b => b.dataset.k)`)).toEqual([
		"retry",
		"open",
		"pick-account",
		"fix",
		"drop",
		"dismiss",
	]);
	expect(await ev(`[...document.querySelectorAll('#ws1-test [data-ref="RUNS001"] .rq-send button[data-k]')].map(b => [b.dataset.k, b.textContent])`)).toEqual([
		["resolve-sent", "나갔어요"],
		["open", "확인하러 가기"],
		["resolve-retry", "다시 보내기"],
	]);
});

test("Home Hub hubDetailApproval renders failed, unsure, mailLeft, decide, and revise-only items with working actions", async () => {
	replyPosts.length = 0;
	await run(`HUB.filter = "approval"; HUB.selectedId = "ap:|DIND001"; hubRepaint(true)`);
	expect(await ev(`document.querySelector("#home-hub .hub-send-banner.failed")?.textContent || ""`)).toContain("인디사이트에서 이 글을 받지 않았어요");
	expect(await ev(`[...document.querySelectorAll("#home-hub .hub-foot button[data-k]")].map(b => b.dataset.k)`)).toEqual(["fix", "drop", "retry"]);
	await run(`document.querySelector('#home-hub .hub-foot button[data-k="retry"]').click()`);
	await waitFor(`!HUB.busyId`);
	expect(replyPosts.at(-1)).toMatchObject({ ref: "DIND001", action: "retry" });

	await run(`HUB.selectedId = "ap:|DYTB001"; hubRepaint(true)`);
	expect(await ev(`[...document.querySelectorAll("#home-hub .hub-foot button[data-k]")].map(b => [b.dataset.k, b.textContent])`)).toEqual([
		["fix", "고치기"],
		["drop", "버리기"],
		["retry", "다시 보내기"],
		["relogin", "다시 로그인"],
	]);

	await run(`HUB.selectedId = "ap:|RUNS001"; hubRepaint(true)`);
	expect(await ev(`document.querySelector("#home-hub .hub-send-banner.unsure")?.textContent || ""`)).toContain("보냈는지 확인되지 않았어요");
	expect(await ev(`[...document.querySelectorAll("#home-hub .hub-foot button[data-k]")].map(b => [b.dataset.k, b.textContent])`)).toEqual([
		["resolve-sent", "나갔어요"],
		["open", "확인하러 가기"],
		["resolve-retry", "다시 보내기"],
	]);
	await run(`document.querySelector('#home-hub .hub-foot button[data-k="resolve-sent"]').click()`);
	await waitFor(`!HUB.busyId`);
	expect(replyPosts.at(-1)).toEqual({ ref: "RUNS001", action: "resolve", as: "sent" });

	await run(`HUB.selectedId = "ap:|DMLF001"; hubRepaint(true)`);
	expect(await ev(`document.querySelector("#home-hub .hub-decide")?.textContent || ""`)).toContain("첨부 파일 포함 여부 확인");
	expect(await ev(`document.querySelector("#home-hub .hub-btn-edit").disabled`)).toBe(false);
	expect(await ev(`document.querySelector('#home-hub button[data-k="send-mail"]')?.textContent || ""`)).toBe("메일만 보내기");
	await run(`document.querySelector('#home-hub button[data-k="send-mail"]').click()`);
	await waitFor(`!HUB.busyId`);
	expect(replyPosts.at(-1)).toMatchObject({ ref: "DMLF001", action: "send", part: "mail" });
});

test("Home Hub hubDetailQuestion handles detail:true, multi-field, free-text, and auth cancel choices cleanly", async () => {
	answerPosts.length = 0;

	// 1. detail: true option requires text and passes note to ntPost
	await run(`HUB.filter = "question"; HUB.selectedId = "q:n:q-detail-1"; hubRepaint(true)`);
	await run(`document.querySelector('#home-hub .hub-choice[data-n="2"]').click()`);
	expect(await ev(`!!document.querySelector("#home-hub .hub-detail-in")`)).toBe(true);
	expect(await ev(`document.querySelector("#home-hub .hub-btn-q-done").disabled`)).toBe(true);
	await run(`const inp = document.querySelector("#home-hub .hub-detail-in"); inp.value = "짧게 줄여줘"; inp.dispatchEvent(new Event("input"))`);
	expect(await ev(`document.querySelector("#home-hub .hub-btn-q-done").disabled`)).toBe(false);
	await run(`document.querySelector("#home-hub .hub-btn-q-done").click()`);
	await waitFor(`!HUB.busyId`);
	expect(answerPosts.at(-1)).toMatchObject({ id: "q-detail-1", body: { n: 2, label: "고치기", note: "짧게 줄여줘" } });

	// 2. multi-field option renders per-field inputs and formats note
	await run(`HUB.filter = "question"; HUB.selectedId = "q:n:q-fields-1"; hubRepaint(true)`);
	expect(await ev(`document.querySelectorAll("#home-hub .hub-field-in").length`)).toBe(2);
	expect(await ev(`document.querySelector("#home-hub .hub-btn-q-done").disabled`)).toBe(true);
	await run(`const fs = document.querySelectorAll("#home-hub .hub-field-in"); fs[0].value = "5/2"; fs[0].dispatchEvent(new Event("input")); fs[1].value = "15:00"; fs[1].dispatchEvent(new Event("input"))`);
	expect(await ev(`document.querySelector("#home-hub .hub-btn-q-done").disabled`)).toBe(false);
	await run(`document.querySelector("#home-hub .hub-btn-q-done").click()`);
	await waitFor(`!HUB.busyId`);
	expect(answerPosts.at(-1)).toMatchObject({ id: "q-fields-1", body: { n: 1, label: "값 입력", note: "날짜: 5/2; 시간: 15:00" } });

	// 3. 0-option free-text question submits custom text
	await run(`HUB.filter = "question"; HUB.selectedId = "q:n:q-free-1"; hubRepaint(true)`);
	await run(`const ci = document.querySelector("#home-hub .hub-custom-in"); ci.value = "내일 오전으로 부탁해요"; ci.dispatchEvent(new Event("input"))`);
	await run(`document.querySelector("#home-hub .hub-btn-q-done").click()`);
	await waitFor(`!HUB.busyId`);
	expect(answerPosts.at(-1)).toMatchObject({ id: "q-free-1", body: { note: "내일 오전으로 부탁해요" } });

	// 4. auth card cancel option posts via ntPost (not hijacked by ntLoginOpen)
	await run(`HUB.filter = "question"; HUB.selectedId = "q:n:q-auth-1"; hubRepaint(true)`);
	expect(await ev(`!!document.querySelector('#home-hub .hub-choice[data-n="2"]')`)).toBe(true);
	await run(`document.querySelector('#home-hub .hub-choice[data-n="2"]').click()`);
	await run(`document.querySelector("#home-hub .hub-btn-q-done").click()`);
	await waitFor(`!HUB.busyId`);
	expect(answerPosts.at(-1)).toMatchObject({ id: "q-auth-1", body: { n: 2, label: "취소" } });
});

test("Chat Review Pane includes failed and unsure items with valid recovery actions", async () => {
	await run(`go("chat", MAIN); $("#v-chat").classList.remove("mail-open", "canvas-open", "in-pane", "pv-on"); CRV.ref = "RUNS001"; CRV.sig = ""; crvSync(true)`);
	expect(await ev(`crvItems().map(i => i.ref)`)).toContain("RUNS001");
	expect(await ev(`crvItems().map(i => i.ref)`)).toContain("DIND001");
	expect(await ev(`document.querySelector("#chat-review-pane .crv-warn")?.textContent || ""`)).toContain("보냈는지 확인되지 않았어요");
	expect(await ev(`[...document.querySelectorAll("#chat-review-pane .crv-acts button[data-k]")].map(b => b.dataset.k)`)).toEqual([
		"resolve-sent",
		"open",
		"resolve-retry",
	]);
});
