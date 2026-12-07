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
let integrationItems: Record<string, unknown>[] = [];

const hub = fakeHub({
	state: idleState({ notices_unread: notices.length }),
	api: async (req, url) => {
		if (url.pathname === "/api/notices") return json({ unread: notices.length, items: notices });
		if (url.pathname === "/api/integrations") return json({ items: integrationItems, available: [] });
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
			mailPut("mail:thread-9", { subject: "기존 메일", from: "a@example.com", at: new Date().toISOString() });
			mailPut("mail:peer-1", { subject: "피어 메일", from: "p@example.com", at: new Date().toISOString() });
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
			mailDrop("mail:thread-9");
			mailDrop("mail:peer-1");
			PQ.of.delete("mail:peer-1");
			go = origGo; loadChunk = origLoad; if (origKk) kkOpen = origKk;
		}
	})()`);
	expect(log.fsLeft).toBe(0);
	expect(log.sheetLeft).toBe(false);
	expect(log.bound).toEqual({ pc: { url: "http://peer:8", name: "Mini" }, key: "p:http://peer:8|i:mail" });
	expect(log.kk).toEqual(["room-42"]);
	expect(log.nav).toEqual([
		["monitoring", "c:mail:thread-9"],
		["monitoring", "i:mail-work/mail-work/all"],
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
	// Desktop chat review pane shows both Original and Draft simultaneously without hiding Original behind a tab click
	expect(await ev(`!!document.querySelector("#chat-review-pane .crv-sec-orig") && !!document.querySelector("#chat-review-pane .crv-sec-draft")`)).toBe(true);
	expect(await ev(`document.querySelectorAll("#chat-review-pane .crv-tabs").length`)).toBe(0);
});

test("raOpenChannel routes unsure/orphan mail:indi:* & indi-dm:* to Sent mail search with Gmail #search URL and mailbox reset", async () => {
	const got = await ev<{ nav: unknown[]; filter: string; q: string; gmailUrl: string; webmailHasBtn: boolean; indiDmNav: unknown[] }>(`(() => {
		const nav = [], opened = [];
		const origGo = go, origOpen = window.open;
		go = (...a) => nav.push(a);
		window.open = u => opened.push(u);
		try {
			raOpenChannel({ kind: "mail", app: "mail", conv: "mail:indi:57640796", send: { state: "unsure" }, draft: { to: "김선생 <teacher@example.com>" } });
			const sa = document.querySelector(".snack .sa");
			if (sa) sa.click();
			const gmailUrl = opened[0] || "";
			const filter = MON.mailFilter, q = MON.mailQ;
			const nav2 = [];
			go = (...a) => nav2.push(a);
			mailPut("mail:indi-dm:99", { subject: "DM", from: "a@b.com", at: new Date().toISOString() });
			raOpenChannel({ kind: "webmail", app: "mail", conv: "mail:indi-dm:99", draft: { to: "dm@example.com" } });
			const webmailHasBtn = !!document.querySelector(".snack .sa");
			mailDrop("mail:indi-dm:99");
			return { nav, filter, q, gmailUrl, webmailHasBtn, indiDmNav: nav2 };
		} finally {
			monMailFilter("all");
			monMailQ("");
			go = origGo;
			window.open = origOpen;
		}
	})()`);
	expect(got.nav).toEqual([["monitoring", "i:mail/all/all"]]);
	expect(got.indiDmNav).toEqual([["monitoring", "i:mail/all/all"]]);
	expect(got.filter).toBe("sent");
	expect(got.q).toBe("teacher@example.com");
	expect(got.gmailUrl).toBe("https://mail.google.com/mail/u/0/#search/in%3Asent%20to%3Ateacher%40example.com");
	expect(got.webmailHasBtn).toBe(false);
});

test("Home Hub renders linked mail & post title, skips undo/sending, and link-mail button renders on missing-mail comment drafts", async () => {
	await run(`(() => {
		RA.items.set("DCOM01", {
			item: "comment:DCOM01", ref: "DCOM01", kind: "comment", app: "instagram", label: "인스타그램", conv: "comment:ig:1",
			at: Date.now(), can: { send: true, revise: true, edit: true, drop: true, restore: false },
			original: { who: "박교사", post: "수업 자료 나눔 글", text: "자료 메일로 부탁드려요!" },
			draft: {
				state: "pending", toLabel: "대상", to: "박교사", text: "메일로 보내드렸어요!",
				mail: { ref: "RML01", to: "park@example.com", subject: "수업 자료 보내드립니다", text: "첨부 확인해 주세요.", attachments: [{ name: "lesson.pdf", size: "120KB" }] },
			},
		});
		RA.items.set("DCOM02", {
			item: "comment:DCOM02", ref: "DCOM02", kind: "comment", app: "instagram", label: "인스타그램", conv: "comment:ig:2",
			at: Date.now() - 100, can: { send: true, revise: true, edit: true, drop: true, restore: false },
			original: { who: "이교사", text: "이메일로 보내주세요" },
			draft: { state: "pending", toLabel: "대상", to: "이교사", text: "확인했습니다", notes: ["메일 초안이 없어요"] },
		});
		RA.items.set("RUNDO1", {
			item: "mail:RUNDO1", ref: "RUNDO1", kind: "mail", app: "mail", label: "메일", conv: "mail:RUNDO1",
			at: Date.now(), can: { send: false, revise: false, edit: false, drop: false, restore: false },
			send: { state: "undo", until: Date.now() + 10_000, actions: ["undo"] },
			draft: { state: "pending", toLabel: "받는이", to: "a@b.com", text: "보내는 중" },
		});
		go("home"); HUB.filter = "approval"; HUB.selectedId = "ap:|DCOM01"; hubRepaint(true);
	})()`);
	expect(await ev(`hubCollectApprovals().some(a => a.item.ref === "RUNDO1")`)).toBe(false);
	expect(await ev(`document.querySelector("#home-hub .hub-orig-post-v")?.textContent`)).toBe("수업 자료 나눔 글");
	expect(await ev(`document.querySelector("#home-hub .hub-linked-mail")?.textContent || ""`)).toContain("park@example.com");
	expect(await ev(`document.querySelector("#home-hub .hub-linked-mail")?.textContent || ""`)).toContain("수업 자료 보내드립니다");
	// link-mail button on comment draft with "메일 초안이 없어요" note
	await run(`(() => {
		const box = document.getElementById("ws1-test") || document.body.appendChild(Object.assign(document.createElement("div"), { id: "ws1-test" }));
		box.replaceChildren(rqItemCard(RA.items.get("DCOM02"), { split: true }));
	})()`);
	expect(await ev(`!!document.querySelector('#ws1-test [data-k="link-mail"]')`)).toBe(true);
	await run(`RA.items.delete("DCOM01"); RA.items.delete("DCOM02"); RA.items.delete("RUNDO1"); hubRepaint(true)`);
});

test("hideUnread toggle hides unread indicators while preserving needs-reply and Connections splits 채널 | 감시 cleanly", async () => {
	await run(`go("monitoring")`);
	await waitFor(`document.querySelector("#mon-side #cn-top")`);
	expect(await ev(`document.querySelectorAll("#mon-side .cn-tabs, #mon-side [data-cn-gw]").length`)).toBe(0);
	expect(await ev(`[...document.querySelectorAll("#mon-side .cn-seg [data-mon-tab]")].map(b => [b.dataset.monTab, b.getAttribute("aria-selected")])`)).toEqual([
		["channels", "true"],
		["monitors", "false"],
	]);
	expect(await ev(`!!document.querySelector('#mon-side [data-k="toggle-unread"]')`)).toBe(true);
	expect(await ev(`document.body.classList.contains("hide-unread")`)).toBe(false);
	await run(`document.querySelector('#mon-side [data-k="toggle-unread"]').click()`);
	expect(await ev(`document.body.classList.contains("hide-unread")`)).toBe(true);
	expect(await ev(`hideUnreadOn()`)).toBe(true);
	expect(await ev(`rqWaiting()`)).toBeGreaterThan(0);
	await run(`setHideUnread(false)`);
	expect(await ev(`document.body.classList.contains("hide-unread")`)).toBe(false);
	// Switching to 감시 tab hides replies/apps/unread-toggle and shows 모니터링 header
	await run(`document.querySelector('#mon-side [data-mon-tab="monitors"]').click()`);
	await waitFor(`monTab() === "monitors" && !!document.querySelector('#mon-side .mon-sec-go[data-k="notice"]')`);
	expect(await ev(`document.querySelectorAll('#mon-side [data-k="replies"], #mon-side [data-k="add-app"], #mon-side [data-k="toggle-unread"]').length`)).toBe(0);
	await run(`document.querySelector('#mon-side [data-mon-tab="channels"]').click()`);
	await waitFor(`monTab() === "channels" && !!document.querySelector('#mon-side [data-k="replies"]')`);
});

test("C4: Home Hub and Chat Review keep 10s undo reachable via inline .rq-undo-bar and undo toast", async () => {
	replyPosts.length = 0;
	await run(`(() => {
		RA.items.set("RUND99", {
			item: "mail:RUND99", ref: "RUND99", kind: "mail", app: "mail", label: "메일", conv: "mail:RUND99",
			at: Date.now(), can: { send: true, revise: true, edit: true, drop: true, restore: false },
			original: { who: "최대리", text: "확인 부탁드려요" },
			draft: { state: "pending", toLabel: "받는이", to: "choi@example.com", text: "확인했습니다.", hash: "h-u99" },
		});
		go("home"); HUB.filter = "approval"; HUB.selectedId = "ap:|RUND99"; hubRepaint(true);
	})()`);
	// Simulate server returning send.state === "undo"
	await run(`(() => {
		const origApi = api;
		window.__origApiC4 = origApi;
		api = (path, method, body, wait) => {
			if (path === "/api/reply/act" && body && body.ref === "RUND99" && body.action === "send") {
				return Promise.resolve({ ok: true, item: { ...RA.items.get("RUND99"), send: { state: "undo", until: Date.now() + 10_000, actions: ["undo"] } } });
			}
			return origApi(path, method, body, wait);
		};
	})()`);
	await run(`document.querySelector("#home-hub .hub-btn-send").click()`);
	await waitFor(`!HUB.busyId && !!document.querySelector('#home-hub .rq-undo-bar [data-k="undo"]')`);
	expect(await ev(`document.querySelector(".snack .sa")?.textContent || ""`)).toBe("되돌리기");
	expect(await ev(`document.querySelector("#home-hub").classList.contains("has-undo")`)).toBe(true);

	// Chat Review also renders compact undo strip while item is in undo
	await run(`go("chat", MAIN); $("#v-chat").classList.remove("mail-open", "canvas-open", "in-pane", "pv-on"); CRV.sig = ""; crvSync(true)`);
	expect(await ev(`!!document.querySelector('#chat-review-pane .rq-undo-bar [data-k="undo"]')`)).toBe(true);

	await run(`document.querySelector('#chat-review-pane .rq-undo-bar [data-k="undo"]').click()`);
	await waitFor(`!RA.busy.has("RUND99")`);
	expect(replyPosts.at(-1)).toMatchObject({ ref: "RUND99", action: "undo" });
	await run(`api = window.__origApiC4; delete window.__origApiC4; RA.items.delete("RUND99"); hubRepaint(true); crvSync(true)`);
});

test("C5: hideUnread preserves 답장 대기 and app draft badges (.nb.drafted) while hiding pure unread", async () => {
	integrationItems = [
		{ key: "mail", app: "mail", label: "메일", icon: "mail", kind: "app", conv: [], notices: [], needs: { drafts: 2, unread: 5, sentToday: 0 } },
		{ key: "kakao", app: "kakao", label: "카카오톡", icon: "chat", kind: "app", conv: [], notices: [], needs: { drafts: 0, unread: 4, sentToday: 0 } },
	];
	await run(`(() => {
		INTG.items = ${JSON.stringify(integrationItems)};
		go("monitoring");
		setHideUnread(true);
		monRenderNow();
	})()`);
	await waitFor(`document.querySelector('#mon-side [data-k="replies"] .nb.drafted') && document.querySelector('#mon-side [data-k="i:mail"] .nb.drafted')`);
	expect(await ev(`getComputedStyle(document.querySelector('#mon-side [data-k="replies"] .nb.drafted')).display`)).not.toBe("none");
	expect(await ev(`getComputedStyle(document.querySelector('#mon-side [data-k="i:mail"] .nb.drafted')).display`)).not.toBe("none");
	expect(await ev(`document.querySelector('#mon-side [data-k="i:kakao"] .nb')`)).toBeNull();
	integrationItems = [];
	await run(`setHideUnread(false); INTG.items = []; monRenderNow()`);
});

test("C1/H8/H9/H10/H11/M6: mail_claim_unsent, peer MON_MAIL, Home/CRV link-mail, hidden-node hubOpenFix, and send.slow", async () => {
	replyPosts.length = 0;
	// H8: peer mail route parsing
	expect(await ev(`monParse("p:http://peer:8|i:mail/all/box1")`)).toEqual({
		list: false,
		sel: "p:http://peer:8|i:mail",
		mx: { acct: "all", box: "box1", scr: "" },
	});

	// C1 UI: mail_claim_unsent sends reply-only on send-as-is and labels send as 답글·메일 함께 보내기
	await run(`(() => {
		RA.items.set("DCLM01", {
			item: "comment:DCLM01", ref: "DCLM01", kind: "comment", app: "site-indi", label: "인디사이트", conv: "comment:site-indi",
			at: Date.now(), can: { send: true, revise: true, edit: true, drop: true, restore: false },
			draft: { state: "pending", toLabel: "대상", to: "독자D", text: "메일로 보냈어요", notes: ["메일 초안이 없어요"], mail: { ref: "RCLM01", to: "d@example.com", subject: "자료", text: "첨부" } },
			send: { state: "failed", at: Date.now(), reason: { code: "mail_claim_unsent", text: "메일이 아직 나가지 않았어요" }, safeToAuto: false, attempts: 1, actions: ["send", "send_as_is"] },
		});
		RA.items.set("DSLW01", {
			item: "comment:DSLW01", ref: "DSLW01", kind: "comment", app: "site-indi", label: "인디사이트", conv: "comment:site-indi",
			at: Date.now() - 50, can: { send: false, revise: true, edit: true, drop: true, restore: false },
			draft: { state: "pending", toLabel: "대상", to: "독자E", text: "천천히 올리는 중" },
			send: { state: "queued", slow: true, at: Date.now(), actions: [] },
		});
		RA.items.set("DLNK01", {
			item: "comment:DLNK01", ref: "DLNK01", kind: "comment", app: "site-indi", label: "인디사이트", conv: "comment:site-indi",
			at: Date.now() - 80, can: { send: true, revise: true, edit: true, drop: true, restore: false },
			draft: { state: "pending", toLabel: "대상", to: "독자F", text: "메일로 보내드릴게요", notes: ["메일 초안이 없어요"] },
		});
		go("home"); HUB.filter = "approval"; HUB.selectedId = "ap:|DCLM01"; hubRepaint(true);
	})()`);
	expect(await ev(`document.querySelector('#home-hub button[data-k="send"]')?.textContent || ""`)).toBe("답글·메일 함께 보내기");
	await run(`document.querySelector('#home-hub button[data-k="send-as-is"]').click()`);
	await waitFor(`!HUB.busyId`);
	expect(replyPosts.at(-1)).toMatchObject({ ref: "DCLM01", action: "send", part: "reply", asIs: true });

	// H11: send.slow item stays visible on Home Hub with fix & drop controls
	expect(await ev(`hubCollectApprovals().some(a => a.item.ref === "DSLW01")`)).toBe(true);
	await run(`HUB.selectedId = "ap:|DSLW01"; hubRepaint(true)`);
	expect(await ev(`!!document.querySelector('#home-hub .rq-send.slow [data-k="fix"]') && !!document.querySelector('#home-hub .rq-send.slow [data-k="drop"]')`)).toBe(true);

	// H9: Home Hub & Chat Review show link-mail button for missing-mail comment draft
	await run(`HUB.selectedId = "ap:|DLNK01"; hubRepaint(true)`);
	expect(await ev(`!!document.querySelector('#home-hub [data-k="link-mail"]')`)).toBe(true);
	await run(`go("chat", MAIN); $("#v-chat").classList.remove("mail-open", "canvas-open", "in-pane", "pv-on"); CRV.ref = "DLNK01"; CRV.sig = ""; crvSync(true)`);
	expect(await ev(`!!document.querySelector('#chat-review-pane [data-k="link-mail"]')`)).toBe(true);
	// M6: Chat Review includes mailLeft item DMLF001
	expect(await ev(`crvItems().some(i => i.ref === "DMLF001")`)).toBe(true);

	// H10: hubOpenFix opens RQ.sheet even when a hidden #v-monitoring node for item.ref exists in RA.nodes
	await run(`(() => {
		document.getElementById("ws1-test")?.remove();
		const wrap = document.createElement("div");
		wrap.hidden = true;
		const card = document.createElement("div");
		wrap.append(card);
		document.body.append(wrap);
		raReg("RACC001", { node: card, opts: {} });
		go("home");
		hubOpenFix(RA.items.get("RACC001"));
		wrap.remove();
	})()`);
	expect(await ev(`!!RQ.sheet`)).toBe(true);
	await run(`if (RQ.sheet) RQ.sheet.close(false); RA.items.delete("DCLM01"); RA.items.delete("DSLW01"); RA.items.delete("DLNK01"); hubRepaint(true)`);
});

test("Home Hub question and alert cards render markdown (bold, code, lists, links, fold) without raw symbols", async () => {
	const mdQuestion = {
		id: "q-md-1",
		kind: "decision",
		tone: "ask",
		title: "반영 결과를 확인해 주세요",
		text: "반영 결과를 확인해 주세요.\n\n요청하신 **내장 도구** 변경을 `origin/main`에 올렸어요.\n\n- **보안 강화** 항목에서 `agent/` 경로를 정리했어요\n- **안내 문서**의 `check.sh` 절차를 갱신했어요",
		open: "main",
		src: "main",
		ts: new Date(NOW - 500).toISOString(),
		updated: new Date(NOW - 500).toISOString(),
		at: new Date(NOW - 500).toISOString(),
		read: false,
		decision: {
			kind: "choice",
			state: "open",
			to: "main",
			group: 1,
			options: [
				{ n: 1, label: "`origin/main` 유지", desc: "**현재 반영**을 그대로 둬요", rec: true },
				{ n: 2, label: "되돌리기", desc: "이전 상태로 돌아가요" },
			],
		},
	};
	const longQuestion = {
		id: "q-md-long",
		kind: "decision",
		tone: "ask",
		title: "긴 보고 확인",
		text: "긴 보고 확인.\n\n첫째 문장 **요약**이에요. 둘째 문장 `check.sh` 통과했어요. 셋째 문장 `agent/` 반영했어요.\n\n" + "- **세부 항목** `origin/main` 브랜치와 설정 화면 정리를 포함해 전체 검증 결과를 길게 이어서 적어요.\n".repeat(4),
		open: "main",
		src: "main",
		ts: new Date(NOW - 600).toISOString(),
		updated: new Date(NOW - 600).toISOString(),
		at: new Date(NOW - 600).toISOString(),
		read: false,
		decision: {
			kind: "choice",
			state: "open",
			to: "main",
			group: 1,
			options: [{ n: 1, label: "확인", desc: "계속 진행해요", rec: true }],
		},
	};
	const mdAlert = {
		id: "al-md-1",
		kind: "alert",
		tone: "warn",
		title: "점검 알림",
		text: "점검 알림.\n\n**주의**: `check.sh`에서 항목을 확인했어요.\n\n- `origin/main` 브랜치 점검\n- `agent/` 권한 점검",
		open: "alert",
		src: "alert",
		ts: new Date(NOW - 400).toISOString(),
		updated: new Date(NOW - 400).toISOString(),
		at: new Date(NOW - 400).toISOString(),
		read: false,
	};

	await run(`(() => {
		NT.items.push(${JSON.stringify(mdQuestion)}, ${JSON.stringify(longQuestion)}, ${JSON.stringify(mdAlert)});
		go("home");
		HUB.filter = "question";
		HUB.selectedId = "q:n:q-md-1";
		hubRepaint(true);
	})()`);

	const qRes = await ev<{ bold: number; code: number; listItems: number; ctxText: string; optCode: number; optBold: number; optText: string; linkHref: string }>(`(() => {
		const ctx = document.querySelector("#home-hub .hub-q-ctx");
		const choices = document.querySelector("#home-hub .hub-choices");
		const linkBox = document.createElement("div");
		linkBox.append(...hubBodyNodes("참고: [가이드](https://example.com/guide)", null));
		return {
			bold: ctx.querySelectorAll(".hub-q-body b, .hub-q-body strong").length,
			code: ctx.querySelectorAll(".hub-q-body code").length,
			listItems: ctx.querySelectorAll(".hub-q-body ul li").length,
			ctxText: ctx.textContent || "",
			optCode: choices.querySelectorAll(".hub-choice-t code").length,
			optBold: choices.querySelectorAll(".hub-choice-d b, .hub-choice-d strong").length,
			optText: choices.textContent || "",
			linkHref: linkBox.querySelector("a")?.getAttribute("href") || "",
		};
	})()`);
	expect(qRes.bold).toBeGreaterThanOrEqual(3);
	expect(qRes.code).toBeGreaterThanOrEqual(3);
	expect(qRes.listItems).toBe(2);
	expect(qRes.linkHref).toBe("https://example.com/guide");
	expect(qRes.ctxText).not.toContain("**");
	expect(qRes.ctxText).not.toContain("`");
	expect(qRes.optCode).toBe(1);
	expect(qRes.optBold).toBe(1);
	expect(qRes.optText).not.toContain("**");
	expect(qRes.optText).not.toContain("`");

	await run(`HUB.selectedId = "q:n:q-md-long"; hubRepaint(true)`);
	expect(await ev(`!!document.querySelector("#home-hub .hub-q-ctx details.ds-more")`)).toBe(true);
	await run(`document.querySelector("#home-hub .hub-q-ctx details.ds-more > summary").click()`);
	expect(await ev(`document.querySelector("#home-hub .hub-q-ctx details.ds-more").open`)).toBe(true);
	expect(await ev(`document.querySelector("#home-hub .hub-q-ctx details.ds-more .hub-q-body code")?.textContent || ""`)).toBe("origin/main");

	await run(`HUB.filter = "alert"; HUB.selectedId = "al:al-md-1"; hubRepaint(true)`);
	const alRes = await ev<{ bold: number; code: number; listItems: number; ctxText: string }>(`(() => {
		const ctx = document.querySelector("#home-hub .hub-q-ctx");
		return {
			bold: ctx.querySelectorAll(".hub-q-body b, .hub-q-body strong").length,
			code: ctx.querySelectorAll(".hub-q-body code").length,
			listItems: ctx.querySelectorAll(".hub-q-body ul li").length,
			ctxText: ctx.textContent || "",
		};
	})()`);
	expect(alRes.bold).toBeGreaterThanOrEqual(1);
	expect(alRes.code).toBeGreaterThanOrEqual(3);
	expect(alRes.listItems).toBe(2);
	expect(alRes.ctxText).not.toContain("**");
	expect(alRes.ctxText).not.toContain("`");

	await run(`NT.items = NT.items.filter(x => !["q-md-1", "q-md-long", "al-md-1"].includes(x.id)); HUB.moreOpen.clear(); hubRepaint(true)`);
});
