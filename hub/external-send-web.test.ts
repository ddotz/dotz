import { afterAll, beforeEach, expect, test } from "bun:test";
import { fakeHub, idleState, inbox, json, on, waitFor } from "./test-web.ts";

// End-to-end checks for external-send visibility across Reply Queue, folded mail drafts,
// mail list/thread badges, live SSE queue refresh (mail_unreplied / comment), and
// on-demand "외부 발송 확인" across Reply Queue, Home Hub, and Chat Review.
const NOW = Date.now();
const iso = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const can = { send: true, revise: true, edit: true, drop: true, restore: false };

let queueItems: Record<string, unknown>[] = [];
let noticesList: Record<string, unknown>[] = [];
let conversationsList: Record<string, unknown>[] = [];
let historyByTarget: Record<string, Record<string, unknown>[]> = {};
let checkSentAnswer: { state: "sent" | "unknown"; checked: true } = { state: "unknown", checked: true };
let checkGate: Promise<void> | null = null;
const reqLog = inbox<{ method: string; path: string; query: string }>();

const hub = fakeHub({
	stream: "fake",
	state: idleState(),
	api: async (req, url) => {
		const p = url.pathname;
		if (p === "/api/reply/queue") {
			reqLog.push({ method: req.method, path: p, query: url.search });
			return json({ items: queueItems, counts: {}, triageMin: 1, undoSec: 10 });
		}
		if (p === "/api/reply/check-sent") {
			reqLog.push({ method: req.method, path: p, query: url.search });
			if (checkGate) await checkGate;
			if (checkSentAnswer.state === "sent") {
				const ref = url.searchParams.get("ref");
				queueItems = queueItems.map(it => (it.ref === ref ? { ...it, draft: { ...(it.draft as object), state: "sent" }, send: { state: "sent", how: "external", at: Date.now(), today: true, actions: [] } } : it));
			}
			return json(checkSentAnswer);
		}
		if (p === "/api/notices") return json({ items: noticesList, unread: noticesList.filter(n => !n.read).length });
		if (p === "/api/integrations") return json({ items: [{ key: "mail", label: "메일", icon: "mail", kind: "app", conv: ["mail:"], notices: [], unread: 0, needs: { drafts: 0, unread: 0, sentToday: 0 } }], available: [] });
		if (p === "/api/conversations") return json({ items: conversationsList });
		if (p === "/api/history") {
			const t = url.searchParams.get("target") ?? "";
			return json({ target: t, events: historyByTarget[t] ?? [] });
		}
		if (p === "/api/comments/sources") return json({ on: true, sources: [] });
	},
});

const view = await hub.view({ width: 1280, height: 900 });
afterAll(() => hub.stop());
const { ev, run } = on(view);

beforeEach(() => {
	queueItems = [];
	noticesList = [];
	conversationsList = [];
	historyByTarget = {};
	checkSentAnswer = { state: "unknown", checked: true };
	checkGate = null;
	reqLog.splice(0);
});

await view.navigate(`${hub.origin}/`);
await hub.streamConnected();
await waitFor(view, `typeof rqItemCard === "function" && typeof drState === "function" && typeof cmLive === "function" && RA.loaded && NT.loaded`);

test("Reply Queue shows external-sent items in 보낸 것 with 외부에서 보냄 (never pending) and avoids empty sent tags", async () => {
	queueItems = [
		{
			item: "mail:REXT01", ref: "REXT01", kind: "mail", app: "mail", label: "메일", conv: "mail:m-ext", at: NOW - 10_000, can,
			// Even if draft.state lags as pending, send.state === "sent" must never show as actionable/pending.
			draft: { state: "pending", toLabel: "받는이", to: "Lee <lee@example.com>", subject: "Re: 계약서", text: "외부에서 이미 보냈어요" },
			original: { who: "이팀장", text: "계약서 부탁드립니다." },
			send: { state: "sent", how: "external", at: NOW - 5_000, today: true, actions: [] },
		},
		{
			item: "mail:RAUTO1", ref: "RAUTO1", kind: "mail", app: "mail", label: "메일", conv: "mail:m-auto", at: NOW - 20_000, can,
			draft: { state: "sent", toLabel: "받는이", to: "Park <park@example.com>", text: "자동 발송" },
			send: { state: "sent", how: "auto", at: NOW - 15_000, today: true, actions: [] },
		},
		{
			item: "mail:RCONF1", ref: "RCONF1", kind: "mail", app: "mail", label: "메일", conv: "mail:m-conf", at: NOW - 30_000, can,
			draft: { state: "sent", toLabel: "받는이", to: "Kim <kim@example.com>", text: "확인 완료" },
			send: { state: "sent", how: "confirmed", at: NOW - 25_000, today: true, actions: [] },
		},
		{
			item: "mail:RPROV1", ref: "RPROV1", kind: "mail", app: "mail", label: "메일", conv: "mail:m-prov", at: NOW - 40_000, can,
			draft: { state: "sent", toLabel: "받는이", to: "Han <han@example.com>", text: "확인됨" },
			send: { state: "sent", how: "proved", at: NOW - 35_000, today: true, actions: [] },
		},
	];
	await run(`go("monitoring", "replies"); rqLoad()`);
	await waitFor(view, `RA.items.has("REXT01")`);
	await run(`rqTab("sent"); monRenderNow()`);
	await waitFor(view, `document.querySelectorAll('#mon-timeline .rq-r.sent').length === 4`);

	expect(await ev<number>(`rqWaiting()`)).toBe(0);
	expect(await ev<number>(`rqAskCount()`)).toBe(0);
	expect(await ev<number>(`raItems("waiting").length`)).toBe(0);

	const tags = await ev<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll('#mon-timeline .rq-r.sent')].map(r => [r.dataset.qr, r.querySelector('.tag')?.textContent || ""]))`);
	expect(tags["i:|REXT01"]).toBe("외부에서 보냄");
	expect(tags["i:|RAUTO1"]).toBe("자동 발송");
	expect(tags["i:|RCONF1"]).toBe("확인 후 발송");
	expect(tags["i:|RPROV1"]).toBe("확인 후 발송");
	expect(Object.values(tags).every(t => t.length > 0)).toBe(true);

	await run(`document.querySelector('#mon-timeline .rq-r.sent[data-qr="i:|REXT01"] .tx').click()`);
	await waitFor(view, `!!document.querySelector('.rq-pane [data-ref="REXT01"] .rq-sent[data-state="external"]')`);
	expect(await ev<string>(`document.querySelector('.rq-pane [data-ref="REXT01"] .rq-sent').textContent`)).toContain("외부에서 보냄");
	await run(`if (RQ.sheet) RQ.sheet.close(false)`);
});

test("Folded draft and monitoring mail badges distinguish 외부에서 보냄 and 외부에서 답장 cleanly", async () => {
	const OPTS = [{ n: 1, label: "보내기", desc: "", rec: true }, { n: 2, label: "고치기", desc: "", rec: false, detail: true }, { n: 3, label: "보내지 않기", desc: "", rec: false }];
	const draft = { toLabel: "받는이", to: "Min <min@example.com>", subject: "Re: 일정 안내", body: "내일 오후에 뵙겠습니다." };
	noticesList = [
		{
			id: "dec-ext-1", ts: iso(20), updated: iso(5), kind: "decision", tone: "ask",
			title: "이 답장 보낼까요?", text: "이 답장 보낼까요?", open: "mail:fx-ext-in", src: "mail:fx-ext-in", at: iso(20), read: true,
			decision: { options: OPTS, to: "mail:fx-ext-in", reply_to: iso(25), group: 1, state: "answered", resolved: true, closed_how: "external", answered_at: iso(5), draft },
		},
	];
	conversationsList = [
		{ target: "mail:fx-ext-in", unread: 0, read: iso(5), last: { ts: iso(25), text: "일정 안내", from: "bot" }, mail: { subject: "일정 안내", from: "Min <min@example.com>", to: "나 <me@example.com>", source: "mail", at: iso(25), summary: "일정 문의예요.", reply: "replied", reply_by: "external" } },
		{ target: "mail:fx-dotz-in", unread: 0, read: iso(10), last: { ts: iso(30), text: "자료 확인", from: "bot" }, mail: { subject: "자료 확인", from: "Park <park@example.com>", to: "나 <me@example.com>", source: "mail", at: iso(30), summary: "자료 확인 부탁해요.", reply: "replied", reply_by: "dotz" } },
		{ target: "mail:fx-card-out", unread: 0, read: iso(8), last: null, mail: { dir: "out", subject: "Re: 자료 확인", from: "나 <me@example.com>", to: "Park <park@example.com>", source: "mail", at: iso(8), summary: "자료 보냅니다.", card: { draft: "R1", at: iso(8) } } },
		{ target: "mail:fx-ext-out", unread: 0, read: iso(4), last: null, mail: { dir: "out", subject: "Re: 일정 안내", from: "나 <me@example.com>", to: "Min <min@example.com>", source: "mail", at: iso(4), summary: "외부에서 보낸 답장이에요." } },
	];
	historyByTarget["mail:fx-ext-in"] = [{ ts: iso(25), kind: "mail", source: "mail", channel: "mail:fx-ext-in", conv: "mail:fx-ext-in", mail: "fx-ext-in", subject: "일정 안내", from: "Min <min@example.com>", to: "나 <me@example.com>", text: "Min <min@example.com> · 일정 안내\n\n원문\n일정 확인 부탁드립니다." }];
	historyByTarget["mail:fx-ext-out"] = [{ ts: iso(4), kind: "mail", dir: "out", source: "mail", channel: "mail:fx-ext-out", conv: "mail:fx-ext-out", mail: "fx-ext-out", subject: "Re: 일정 안내", from: "나 <me@example.com>", to: "Min <min@example.com>", text: "나 <me@example.com> · Re: 일정 안내\n\n외부에서 보낸 답장이에요." }];

	await run(`loadNotices(); convLoad(); loadIntegrations()`);
	await waitFor(view, `NT.items.some(n => n.id === "dec-ext-1") && MAILS.has("mail:fx-ext-out")`);
	await run(`go("monitoring", "i:mail"); monMailFilter("all"); monDirty()`);
	await waitFor(view, `document.querySelectorAll('#mon-tl .mr').length === 2`);

	// drState + draftCardNode must label closed_how: "external" as 외부에서 보냄 (never 만료 / 만료된 초안)
	expect(await ev<string>(`drState(NT.items.find(n => n.id === "dec-ext-1").decision)`)).toBe("external");
	expect(await ev<string>(`draftCardNode(NT.items.find(n => n.id === "dec-ext-1")).querySelector('.dr-st').textContent`)).toContain("외부에서 보냄");

	// Incoming mail list row badges: 외부에서 답장 vs 답장함
	const inStates = await ev<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll('#mon-tl .mr')].map(r => [r.dataset.t, r.querySelector('.rc-hd .mr-state')?.textContent || ""]))`);
	expect(inStates["mail:fx-ext-in"]).toBe("외부에서 답장");
	expect(inStates["mail:fx-dotz-in"]).toBe("답장함");

	// Outgoing mail list row badges: 카드로 보냄 vs 외부에서 보냄
	await run(`monMailFilter("sent"); monDirty()`);
	await waitFor(view, `document.querySelector('#mon-tl .mr[data-t="mail:fx-ext-out"]')`);
	const outStates = await ev<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll('#mon-tl .mr')].map(r => [r.dataset.t, r.querySelector('.rc-hd .mr-card')?.textContent || ""]))`);
	expect(outStates["mail:fx-card-out"]).toBe("카드로 보냄");
	expect(outStates["mail:fx-ext-out"]).toBe("외부에서 보냄");

	// Open incoming mail conversation: folded draft shows 외부에서 보냄 (never 만료된 초안) and thread panel shows 외부에서 보냄 on outgoing mail
	await run(`go("monitoring", "c:mail:fx-ext-in")`);
	await waitFor(view, `document.querySelector('#tl .ms-card[data-nid="dec-ext-1"]')`);
	const foldedLine = await ev<string>(`document.querySelector('#tl .ms-card[data-nid="dec-ext-1"] .ms-line').textContent`);
	expect(foldedLine).toContain("외부에서 보냄");
	expect(foldedLine).not.toContain("만료");

	// Open outgoing external mail conversation: open mail header shows subtle 외부에서 보냄 tag
	await run(`go("monitoring", "c:mail:fx-ext-out")`);
	await waitFor(view, `target === "mail:fx-ext-out" && document.querySelector('#tl .mhd-line .mr-card')`);
	expect(await ev<string>(`document.querySelector('#tl .mhd-line .mr-card').textContent`)).toBe("외부에서 보냄");
});

test("SSE mail_unreplied and comment/comment_draft events trigger rqSoon and settle RA.items", async () => {
	queueItems = [{
		item: "mail:RSSE01", ref: "RSSE01", kind: "mail", app: "mail", label: "메일", conv: "mail:m-sse", at: NOW, can,
		draft: { state: "pending", toLabel: "받는이", to: "s@example.com", text: "SSE 대기 초안" },
	}];
	await run(`raLoad()`);
	await waitFor(view, `RA.items.has("RSSE01")`);

	// External send settled the draft on the server; mail_unreplied pushes queue refresh
	reqLog.splice(0);
	queueItems = [{
		item: "mail:RSSE01", ref: "RSSE01", kind: "mail", app: "mail", label: "메일", conv: "mail:m-sse", at: NOW, can,
		draft: { state: "sent", toLabel: "받는이", to: "s@example.com", text: "SSE 대기 초안" },
		send: { state: "sent", how: "external", at: Date.now(), today: true, actions: [] },
	}];
	hub.push({ kind: "mail_unreplied", ts: new Date().toISOString(), source: "gateway", channel: "web", text: "" });
	await reqLog.until(r => r.some(x => x.path === "/api/reply/queue"), 5000, "mail_unreplied triggers /api/reply/queue");
	await waitFor(view, `RA.items.get("RSSE01")?.send?.state === "sent" && raItems("waiting").length === 0`);

	// comment & comment_draft events in cmLive trigger rqSoon -> /api/reply/queue
	reqLog.splice(0);
	const cmReq = reqLog.until(r => r.some(x => x.path === "/api/reply/queue"), 5000, "comment triggers /api/reply/queue");
	hub.push({ kind: "comment", source: "youtube", thread: "v1" });
	await cmReq;

	reqLog.splice(0);
	const draftReq = reqLog.until(r => r.some(x => x.path === "/api/reply/queue"), 5000, "comment_draft triggers /api/reply/queue");
	hub.push({ kind: "comment_draft", source: "youtube", thread: "v1" });
	await draftReq;
});

test("외부 발송 확인 button appears on pending cards across Reply Queue, Home Hub, and Chat Review, guards double-click, and settles on sent", async () => {
	const pend = {
		item: "mail:RCHK99", ref: "RCHK99", kind: "mail", app: "mail", label: "메일", conv: "mail:m-chk", at: NOW, can,
		original: { who: "김대리", text: "파일 확인 부탁드립니다." },
		draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", subject: "Re: 파일 확인", text: "확인했습니다.", hash: "h-chk-1" },
	};
	queueItems = [pend];
	await run(`raLoad()`);
	await waitFor(view, `RA.items.has("RCHK99")`);

	// 1. Reply Queue card renders button with double-click guard and no-send toast
	await run(`go("monitoring", "replies"); RQ.tab = "all"; RQ.mode = "card"; monRenderNow()`);
	await waitFor(view, `!!document.querySelector('#mon-timeline [data-ref="RCHK99"] [data-k="check-external"]')`);
	// Design rules preserved: .rq-acts still keeps only send/fix/drop and button[data-k="check-external"] uses text variant (not filled accent)
	expect(await ev<string[]>(`[...document.querySelectorAll('#mon-timeline [data-ref="RCHK99"] .rq-acts .btn')].map(b => b.dataset.k)`)).toEqual(["send", "fix", "drop"]);
	expect(await ev<boolean>(`document.querySelector('#mon-timeline [data-ref="RCHK99"] [data-k="check-external"]').classList.contains("text")`)).toBe(true);

	const gate = Promise.withResolvers<void>();
	checkGate = gate.promise;
	checkSentAnswer = { state: "unknown", checked: true };
	reqLog.splice(0);
	await run(`const b = document.querySelector('#mon-timeline [data-ref="RCHK99"] [data-k="check-external"]'); b.click(); b.click()`);
	await reqLog.until(r => r.some(x => x.path === "/api/reply/check-sent"), 3000, "check-sent called");
	expect(await ev<boolean>(`document.querySelector('#mon-timeline [data-ref="RCHK99"] [data-k="check-external"]').disabled`)).toBe(true);
	checkGate = null;
	gate.resolve();
	await waitFor(view, `!RA.checking.has("RCHK99") && document.querySelector('.snack')?.textContent === "외부 발송 내역이 아직 없어요"`);
	expect(reqLog.filter(r => r.path === "/api/reply/check-sent")).toHaveLength(1);

	// 2. Chat Review renders check-external (outside .crv-acts, and preserves .crv-acts) on desktop and mobile
	await run(`go("chat", MAIN); $("#v-chat").classList.remove("mail-open", "canvas-open", "in-pane", "pv-on"); CRV.ref = "RCHK99"; CRV.sig = ""; crvSync(true)`);
	await waitFor(view, `!!document.querySelector('#chat-review-pane [data-k="check-external"]')`);
	expect(await ev<string>(`document.querySelector('#chat-review-pane [data-k="check-external"]').textContent`)).toBe("외부 발송 확인");
	expect(await ev<boolean>(`!!document.querySelector('#chat-review-pane .crv-acts [data-k="check-external"]')`)).toBe(false);
	await view.resize(390, 844);
	await run(`CRV.sig = ""; crvSync(true)`);
	await waitFor(view, `!!document.querySelector('#chat-review-sheet [data-k="check-external"]')`);
	expect(await ev<string>(`document.querySelector('#chat-review-sheet [data-k="check-external"]').textContent`)).toBe("외부 발송 확인");
	await view.resize(1280, 900);

	// 3. Home Hub renders check-external and settles card into sent when check-sent returns state: "sent"
	await run(`go("home"); HUB.filter = "approval"; HUB.selectedId = "ap:|RCHK99"; hubRepaint(true)`);
	await waitFor(view, `!!document.querySelector('#home-hub [data-k="check-external"]')`);
	checkSentAnswer = { state: "sent", checked: true };
	reqLog.splice(0);
	const homeReq = reqLog.until(r => r.some(x => x.path === "/api/reply/check-sent" && x.query === "?ref=RCHK99"), 5000, "Home Hub check-sent called");
	await run(`document.querySelector('#home-hub [data-k="check-external"]').click()`);
	await homeReq;
	await waitFor(view, `RA.items.get("RCHK99")?.send?.state === "sent" && document.querySelector('.snack')?.textContent === "외부에서 보낸 내역을 확인해 정리했어요"`);
	expect(await ev<boolean>(`!!document.querySelector('#home-hub .hub-detail [data-id="ap:|RCHK99"]')`)).toBe(false);

	// 4. Unsure card also offers check-external across Home Hub and keeps existing .hub-foot buttons untouched
	const unsure = {
		item: "mail:RUNS99", ref: "RUNS99", kind: "mail", app: "mail", label: "메일", conv: "mail:m-uns", at: NOW, can,
		original: { who: "박과장", text: "발송 확인 부탁드려요" },
		draft: { state: "pending", toLabel: "받는이", to: "park@example.com", subject: "Re: 발송 확인", text: "확인 중입니다.", hash: "h-uns-1" },
		send: { state: "unsure", at: NOW, reason: { code: "unknown", text: "확인 필요" }, attempts: 1, actions: ["resolve_sent", "open_channel", "resolve_retry"] },
	};
	queueItems = [unsure];
	await run(`raLoad()`);
	await waitFor(view, `RA.items.has("RUNS99")`);
	await run(`go("home"); HUB.filter = "approval"; HUB.selectedId = "ap:|RUNS99"; hubRepaint(true)`);
	await waitFor(view, `!!document.querySelector('#home-hub [data-k="check-external"]')`);
	expect(await ev<string[]>(`[...document.querySelectorAll('#home-hub .hub-foot button[data-k]')].map(b => b.dataset.k)`)).toEqual(["resolve-sent", "open", "resolve-retry"]);
});
