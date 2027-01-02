import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { realSetTimeout, realClearTimeout } from "./runtime/test-clock.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fakeHub, json, waitFor, run, type View } from "./test-web.ts";

// 모니터링 > 앱 > 유튜브 (web/js/30-monitoring-comments.js): the app entry's status line, the posts as conversations, the draft as the one reply
// queue's card with 보내기 / 고치기 / 보내지 않기 (POST /api/reply/act), a failed reply's state, run as shipped in a headless browser (Bun.WebView)
// against a stubbed /api/comments/* (docs/comments-api.md) and /api/reply/*.
// Names and texts are placeholders. Screenshots are written only when COMMENTS_SHOTS names a folder.
const SHOTS = process.env.COMMENTS_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

type Req = { method: string; path: string; body: Record<string, unknown> | null };
const at = (d: number, h: number, m: number) => Date.UTC(2026, 9, d, h, m);
const COMMENTS = [
	{ id: "cm:youtube:c1", parent: null, author: "가나", text: "영상 잘 봤어요! 자막은 언제 나와요?", at: at(22, 1, 0), mine: false, needsReply: true },
	{ id: "cm:youtube:c2", parent: null, author: "다라", text: "<b>굵게</b> & <img src=x onerror=alert(1)> 그대로 보여야 해요", at: at(22, 1, 30), mine: false, needsReply: true },
	{ id: "cm:youtube:c3", parent: "c1", author: "나", text: "다음 주에 올릴게요", at: at(22, 2, 0), mine: true, needsReply: false },
];
let drafts: { code: string; commentId: string; text: string; notes: string[]; clean: boolean; created: number }[] = [];
let sends: { id: string; commentId: string; text: string; state: string; reason?: string; at: number }[] = [];
let reqs: Req[] = [];
let threadRows: Record<string, unknown>[] | null = null;
let igThreads: Record<string, unknown>[] | null = null;
let waiters: { pred: (r: Req) => boolean; res: (r: Req) => void }[] = [];
const reset = () => { drafts = [{ code: "Dabc234", commentId: "cm:youtube:c1", text: "고마워요! 자막은 이번 주 안에 올릴게요.", notes: [], clean: true, created: at(22, 3, 0) }]; sends = []; reqs = []; waiters = []; threadRows = null; igThreads = null; };
const record = (r: Req) => { reqs.push(r); waiters = waiters.filter(w => (w.pred(r) ? (w.res(r), false) : true)); };
const expectReq = (pred: (r: Req) => boolean, ms = 3500): Promise<Req> => {
	const have = reqs.find(pred);
	if (have) return Promise.resolve(have);
	return new Promise((res, rej) => {
		const t = realSetTimeout(() => rej(new Error(`no matching request; got ${JSON.stringify(reqs.map(r => `${r.method} ${r.path}`))}`)), ms);
		waiters.push({ pred, res: r => { realClearTimeout(t); res(r); } });
	});
};


// A thread draft as the reply queue's item (ref = the draft's code).
const queueItem = (d: (typeof drafts)[number]) => ({ item: `comment:${d.code}`, ref: d.code, kind: "comment", app: "youtube", label: "유튜브", conv: "i:youtube", at: d.created,
	can: { send: true, revise: true, edit: false, drop: true, restore: false }, draft: { state: "pending", toLabel: "대상", to: "가나", text: d.text } });
// What the hub's reply / comment_draft events make the page do after an action: read the queue and the thread again.
const settle = (v: View) => run(v, `raLoad().then(() => cmReload())`);

const hub = fakeHub({
	stream: "fake",
	api: async (req, url) => {
		const p = url.pathname;
		if (p === "/api/history") return json({ target: url.searchParams.get("target"), events: [] });
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/conversations") return json({ items: [] });
		if (p === "/api/notices") return json({ unread: 0, items: [] });
		if (p === "/api/monitors") return json({ items: [] });
		if (p === "/api/integrations") return json({ items: [
			{ key: "youtube", label: "유튜브", icon: "youtube", kind: "app", conv: [], notices: [], unread: 2, needs: { drafts: drafts.length, unread: 2, sentToday: 0 } },
			...(igThreads ? [{ key: "instagram", label: "인스타그램", icon: "instagram", kind: "app", conv: [], notices: [], unread: 1, needs: { drafts: 0, unread: 1, sentToday: 0 } }] : []),
		] });
		if (p === "/api/comments/sources") return json({ on: true, sources: [
			{ key: "youtube", kind: "youtube", label: "유튜브 댓글", watch: ["*"], autoDraft: false, autoSend: false, error: null, ranAt: at(22, 3, 0) },
			...(igThreads ? [{ key: "instagram", kind: "instagram", label: "인스타그램 댓글", watch: ["*"], autoDraft: false, autoSend: false, error: null, ranAt: at(22, 3, 0) }] : []),
		] });
		if (p === "/api/comments/threads") {
			const app = url.searchParams.get("app");
			if (app === "instagram" && igThreads) return json({ threads: igThreads });
			return json({ threads: threadRows ?? [{ source: "youtube", thread: "v1", title: "첫 번째 영상", link: "https://video.example/v1", lastAt: at(22, 2, 0), lastText: "다음 주에 올릴게요", lastAuthor: "나", unread: 2, drafts: drafts.length }] });
		}
		if (p === "/api/comments/thread/instagram/ig1" && req.method === "GET")
			return json({ source: { key: "instagram", kind: "instagram", label: "인스타그램 댓글" }, thread: { id: "ig1", title: "인스타 첫 게시물", link: "https://ig.example/ig1" }, comments: [{ id: "cm:instagram:ic1", parent: null, author: "인스타팬", text: "자료 공유 감사해요", at: at(22, 2, 0), mine: false, needsReply: true, unreplied: true }], read: null, drafts: [], sends: [] });
		if (p === "/api/comments/thread/instagram/ig1/read") return json({ ok: true });
		if (p === "/api/integrations/youtube/settings") return json({ fields: [] });
		if (p === "/api/reply/queue") return json({ items: drafts.map(queueItem), counts: {}, triageMin: 1, undoSec: 10 });
		const body = req.method === "GET" ? null : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
		if (p === "/api/comments/thread/youtube/v1" && req.method === "GET")
			return json({ source: { key: "youtube", kind: "youtube", label: "유튜브 댓글" }, thread: { id: "v1", title: "첫 번째 영상", link: "https://video.example/v1" }, comments: COMMENTS, read: null, drafts, sends });
		if (p === "/api/comments/thread/youtube/v1/read") { record({ method: "POST", path: p, body }); return json({ ok: true }); }
		if (decodeURIComponent(p) === "/api/comments/comment/cm:youtube:c2/draft" && req.method === "POST") { record({ method: "POST", path: p, body }); return json({ state: "drafting" }, 202); }
		if (p === "/api/reply/act" && req.method === "POST") {
			record({ method: "POST", path: p, body });
			const a = body!.action;
			if (a === "send") { sends = [{ id: "send:cm:youtube:c1", commentId: "cm:youtube:c1", text: drafts[0]!.text, state: "sent", at: Date.now() }]; drafts = []; }
			else if (a === "drop") drafts = [];
			else if (a === "revise") drafts = [{ ...drafts[0]!, code: "Dnew999", text: "짧게 답할게요." }];
			return json({ ok: true });
		}
	},
});

const open = (width: number, height: number): Promise<View> => hub.view({ width, height });
afterAll(() => { hub.stop(); });
beforeEach(reset);

const q = async <T = unknown>(v: View, code: string): Promise<T> => JSON.parse((await v.evaluate(`JSON.stringify((() => { ${code} })())`)) as string) as T;
const shot = async (v: View, name: string) => { if (SHOTS) { await new Promise(res => realSetTimeout(res, 600)); await Bun.write(join(SHOTS, name), await v.screenshot()); } };
const boot = async (v: View) => {
	const opened = hub.nextStream();
	await v.navigate(`${hub.origin}/`);
	await opened;
	await waitFor(v, `typeof NT !== "undefined" && NT.loaded && S`);
	await run(v, `if (dotzTheme.get() === "dark") dotzTheme.toggle()`);
	await run(v, `loadChunk("monitoring")`);
	await waitFor(v, `typeof CM !== "undefined" && CM.apps.has("youtube")`);
	await run(v, `go("monitoring", "i:youtube")`);
	await waitFor(v, `!$("#cm").hidden && CM.loaded && document.querySelector("#cm .kk-row")`);
};

const FILTER_ROWS = () => {
	const row = (thread: string, extra: Record<string, unknown>) => ({ source: "youtube", thread, title: `글 ${thread}`, link: null, lastAt: at(22, 2, 0), lastText: "마지막 댓글", lastAuthor: "가나", unread: 0, drafts: 0, unreplied: 0, ...extra });
	return [
		row("a", { unreplied: 3, mails: { failed: 1, drafted: 0, sent: 0 }, lastAuthor: "마리", lastText: "영상 감사해요" }),
		row("b", { unreplied: 2, title: "기타 연주 영상" }),
		row("c", { drafts: 1, lastText: "자막 부탁해요" }),
		row("d", {}),
	];
};
const listed = (v: View) => q<{ titles: string[]; chips: string[]; on: string; empty: string; q: string; focused: boolean }>(v, `return { titles: [...document.querySelectorAll("#cm-rooms .kk-row .cv-n")].map(n => n.textContent), chips: [...document.querySelectorAll("#cm-rooms .cm-filter .mr-f")].map(b => b.textContent), on: (document.querySelector("#cm-rooms .cm-filter .mr-f.on") || {dataset: {}}).dataset.filter || "", empty: (document.querySelector("#cm-rooms .empty") || {}).textContent || "", q: document.querySelector("#cm-q").value, focused: document.activeElement === document.querySelector("#cm-q") }`);
const chip = async (v: View, f: string) => { await run(v, `document.querySelector('#cm-rooms .cm-filter [data-filter="${f}"]').click()`); await waitFor(v, `document.querySelector('#cm-rooms .cm-filter .mr-f.on').dataset.filter === "${f}"`); };

describe("댓글 on a phone (390x844)", async () => {
	const v = await open(390, 844);

	test("the app entry says what waits, the post is a conversation, and the draft sends once", async () => {
		await boot(v);
		const row = await q<{ name: string; badge: string }>(v, `const r = document.querySelector("#cm .kk-row"); return { name: r.querySelector(".cv-n").textContent, badge: r.querySelector(".nb").textContent }`);
		expect(row).toEqual({ name: "첫 번째 영상", badge: "초안 1" });
		await shot(v, "comments-list-390.png");

		await run(v, `document.querySelector("#cm .kk-row").click()`);
		await waitFor(v, `CM.open && !CM.loading && document.querySelector("#cm .ra-card")`);
		const s = await q<{ names: string[]; texts: string[]; bubbles: number; xss: boolean; draft: string; buttons: string[]; overflow: boolean }>(v, `
			const ts = [...document.querySelectorAll("#cm .kk-bub")].map(b => b.textContent);
			return { names: [...document.querySelectorAll("#cm .kk-name")].map(n => n.textContent), texts: ts, bubbles: ts.length, xss: !!document.querySelector("#cm .kk-bub img, #cm .kk-bub b"),
				draft: document.querySelector("#cm .ra-card .rq-text").textContent, buttons: [...document.querySelectorAll("#cm .ra-card .rq-acts .btn")].map(b => b.dataset.k), overflow: document.documentElement.scrollWidth > 390 }`);
		expect(s.names).toEqual(["가나", "다라"]);
		expect(s.bubbles).toBe(3);
		expect(s.texts[2]).toContain("<b>굵게</b>");
		expect(s.xss).toBe(false);
		expect(s.draft).toBe("고마워요! 자막은 이번 주 안에 올릴게요.");
		expect(s.buttons).toEqual(["send", "fix", "drop"]);   // the one reply card's actions (10-reply-card.js)
		expect(s.overflow).toBe(false);
		await shot(v, "comments-thread-390.png");

		await run(v, `document.querySelector('#cm [data-k="send"]').click(); document.querySelector('#cm [data-k="send"]').click()`);
		expect((await expectReq(r => r.path === "/api/reply/act")).body).toEqual({ ref: "Dabc234", action: "send" });
		await settle(v);
		await waitFor(v, `!document.querySelector("#cm .ra-card") && document.querySelector("#cm .kk-m.me.pend.sent")`);
		expect(reqs.filter(r => r.path === "/api/reply/act")).toHaveLength(1);
		await shot(v, "comments-sent-390.png");
	});

	test("a post row is two lines with at most one marker: failed mail, then unanswered, then draft", async () => {
		const row = (thread: string, extra: Record<string, unknown>) => ({ source: "youtube", thread, title: `글 ${thread}`, link: null, lastAt: at(22, 2, 0), lastText: "마지막 댓글", lastAuthor: "가나", unread: 0, drafts: 0, unreplied: 0, ...extra });
		threadRows = [
			row("a", { unread: 2, drafts: 2, unreplied: 3, mails: { failed: 1, drafted: 1, sent: 1 } }),
			row("b", { unreplied: 2 }),
			row("c", { drafts: 1 }),
			row("d", {}),
			row("e", { drafts: 1, unreplied: 1 }),
		];
		await boot(v);
		const rows = await q<{ lines: number; marks: number; kind: string | null; text: string }[]>(v, `return [...document.querySelectorAll("#cm-rooms .kk-row")].map(r => ({ lines: r.querySelectorAll(".cv-b > *").length, marks: r.querySelectorAll(".kk-rmeta > *").length, kind: (r.querySelector("[data-mark]") || {dataset: {}}).dataset.mark || null, text: (r.querySelector("[data-mark]") || {}).textContent || "" }))`);
		expect(rows.map(r => r.lines)).toEqual([2, 2, 2, 2, 2]);   // title and the last comment, no third line
		expect(rows.map(r => r.marks)).toEqual([1, 1, 1, 0, 1]);
		expect(rows.map(r => r.kind)).toEqual(["failed", "unreplied", "draft", null, "unreplied"]);   // failed > unanswered > draft
		expect(rows.map(r => r.text)).toEqual(["실패 1", "미답장 2", "초안 1", "", "미답장 1"]);
		expect(await q(v, `return document.querySelectorAll("#cm-rooms .cm-tr, #cm-rooms .cm-st").length`)).toBe(0);
		await shot(v, "comments-markers-390.png");
	});

	test("the post list filters by 전체 / 미답장 / 실패 and searches title, author and last comment; the choice resets on leaving (S10)", async () => {
		threadRows = FILTER_ROWS();
		await boot(v);
		await shot(v, "comments-list-all-390.png");
		const all = await listed(v);
		expect(all.titles).toEqual(["글 a", "기타 연주 영상", "글 c", "글 d"]);
		expect(all.chips).toEqual(["전체", "미답장2", "실패1"]);
		expect(all.on).toBe("all");

		await chip(v, "unreplied");
		expect((await listed(v)).titles).toEqual(["글 a", "기타 연주 영상"]);
		await chip(v, "failed");
		expect((await listed(v)).titles).toEqual(["글 a"]);
		await chip(v, "all");

		await run(v, `document.querySelector("#cm-q").focus()`);
		await v.type("기타");
		await waitFor(v, `document.querySelectorAll("#cm-rooms .kk-row").length === 1`);
		const byTitle = await listed(v);
		expect(byTitle.titles).toEqual(["기타 연주 영상"]);
		expect(byTitle.focused).toBe(true);
		await v.type(" 없는말");
		await waitFor(v, `!document.querySelector("#cm-rooms .kk-row")`);
		expect((await listed(v)).empty).toContain("찾는 글이 없어요");
		await run(v, `const i = document.querySelector("#cm-q"); i.value = "마리"; i.dispatchEvent(new Event("input"))`);
		await waitFor(v, `document.querySelectorAll("#cm-rooms .kk-row").length === 1`);
		expect((await listed(v)).titles).toEqual(["글 a"]);
		await run(v, `const i = document.querySelector("#cm-q"); i.value = "자막"; i.dispatchEvent(new Event("input"))`);
		await waitFor(v, `document.querySelector('#cm-rooms .kk-row .cv-n').textContent === "글 c"`);
		await chip(v, "unreplied");
		await waitFor(v, `!document.querySelector("#cm-rooms .kk-row")`);
		expect((await listed(v)).empty).toContain("찾는 글이 없어요");
		await shot(v, "comments-filter-390.png");

		await run(v, `go("monitoring", "list")`);
		await waitFor(v, `MON.list && !CM.vis`);
		await run(v, `go("monitoring", "i:youtube")`);
		await waitFor(v, `!$("#cm").hidden && CM.loaded && document.querySelector("#cm .kk-row")`);
		const back = await listed(v);
		expect([back.on, back.q, back.titles.length]).toEqual(["all", "", 4]);
	});

	test("a comment_draft event for another post leaves this post's draft spinner alone (S10)", async () => {
		await boot(v);
		await run(v, `document.querySelector("#cm .kk-row").click()`);
		await waitFor(v, `CM.open && !CM.loading && document.querySelector('#cm [data-k="draft"]')`);
		await run(v, `document.querySelector('#cm [data-k="draft"]').click()`);
		await expectReq(r => decodeURIComponent(r.path) === "/api/comments/comment/cm:youtube:c2/draft");
		await waitFor(v, `CM.drafting.has("cm:youtube:c2") && document.querySelector('#cm [data-k="draft"]').disabled`);
		hub.push({ kind: "comment_draft", source: "youtube", thread: "v2" });
		await new Promise(res => realSetTimeout(res, 400));
		expect(await q(v, `return [CM.drafting.has("cm:youtube:c2"), document.querySelector('#cm [data-k="draft"]').disabled]`)).toEqual([true, true]);
		hub.push({ kind: "comment_draft", source: "youtube", thread: "v1" });
		await waitFor(v, `!CM.drafting.has("cm:youtube:c2")`);
		await waitFor(v, `!document.querySelector('#cm [data-k="draft"]').disabled`);
	});

	test("replies stand under the comment they answer (his own marked), the draft sits under its comment, not pinned below, and each comment shows how far its follow-up got", async () => {
		await boot(v);
		await run(v, `document.querySelector("#cm .kk-row").click()`);
		await waitFor(v, `CM.open && !CM.loading && document.querySelector("#cm .ra-card")`);
		const s = await q<{ roots: string[]; replies: string[]; mine: string; draftIn: string; row: string; quote: boolean; steps: string[]; owed: string[]; pinned: boolean }>(v, `
			const th = id => document.querySelector('#cm .cm-th[data-root="cm:youtube:' + id + '"]');
			return { roots: [...document.querySelectorAll("#cm .cm-th")].map(t => t.dataset.root), replies: [...th("c1").querySelectorAll(".cm-replies .kk-bub")].map(b => b.textContent),
				mine: th("c1").querySelector(".cm-mine").textContent, draftIn: th("c1").querySelector(".ra-card") ? "c1" : "", row: th("c1").querySelector(".cm-c").textContent, quote: !!document.querySelector("#cm .cm-dq"),
				steps: [...th("c1").querySelectorAll(":scope > .cm-c .cm-st")].map(x => x.dataset.s + ":" + x.textContent), owed: [...th("c2").querySelectorAll(":scope > .cm-c .cm-st")].map(x => x.dataset.s + ":" + x.textContent), pinned: !document.querySelector("#cm-foot").hidden }`);
		expect(s.roots).toEqual(["cm:youtube:c1", "cm:youtube:c2"]);
		expect(s.replies).toEqual(["다음 주에 올릴게요"]);
		expect(s.mine).toBe("나 · 내 답글");
		expect(s.draftIn).toBe("c1");
		expect(s.row).toContain("영상 잘 봤어요! 자막은 언제 나와요?");   // the comment is the row right above its draft, so the draft repeats no quote of it
		expect(s.quote).toBe(false);
		expect(s.steps).toEqual(["done:초안", "ask:확인 대기", "todo:보냄"]);   // a pending draft: written, waits for his OK, not sent yet
		expect(s.owed).toEqual(["ask:초안 필요", "todo:확인", "todo:보냄"]);   // a comment that wants a reply and has no draft yet
		expect(s.pinned).toBe(false);
		// one bold lead per card (QA V11): per card (the conversation, the reply card inside it) at most one bold text; names, the "나 · 내 답글" mark and track names stay regular
		const bold = await q<number[]>(v, `const by = new Map(); for (const e of document.querySelectorAll("#cm-chat *")) { if (![...e.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim()) || !e.getClientRects().length || parseInt(getComputedStyle(e).fontWeight) < 600 || e.closest("button, .btn, .tag, .cm-st, .kk-av, .rq-av")) continue; const k = e.closest(".rq") || document.querySelector("#cm-chat"); by.set(k, (by.get(k) || 0) + 1); } return [...by.values()]`);
		expect(bold.every(n => n <= 1)).toBe(true);
	});

	test("고치기 takes what to change in its line to the AI and shows the rewritten draft; 보내지 않기 removes it", async () => {
		await boot(v);
		await run(v, `document.querySelector("#cm .kk-row").click()`);
		await waitFor(v, `CM.open && !CM.loading && document.querySelector("#cm .ra-card")`);
		await run(v, `document.querySelector('#cm [data-k="fix"]').click()`);
		await waitFor(v, `document.querySelector('#cm [data-k="fix-apply"]')`);
		await run(v, `const i = document.querySelector("#cm .rq-edit input"); i.value = "더 짧게"; i.dispatchEvent(new Event("input")); document.querySelector('#cm [data-k="fix-apply"]').click()`);
		const req = await expectReq(r => r.path === "/api/reply/act" && r.body!.action === "revise");
		expect(req.body).toEqual({ ref: "Dabc234", action: "revise", change: "더 짧게" });
		await settle(v);
		await waitFor(v, `document.querySelector("#cm .ra-card .rq-text") && document.querySelector("#cm .ra-card .rq-text").textContent === "짧게 답할게요."`);
		await run(v, `document.querySelector('#cm [data-k="drop"]').click()`);
		expect((await expectReq(r => r.path === "/api/reply/act" && r.body!.action === "drop")).body).toEqual({ ref: "Dnew999", action: "drop" });
		await settle(v);
		await waitFor(v, `!document.querySelector("#cm .ra-card")`);
	});

	// Owner 2026-11-04: typing what to change, then Backspace or moving the caret, wiped the field. The thread repaints on its own (the timer, a live
	// event, a read mark), and the repaint drew a fresh, empty field. What he typed stays, and so do the focus and the caret.
	test("고치기 keeps what he typed, the focus and the caret through Backspace, the arrow keys and a repaint", async () => {
		await boot(v);
		await run(v, `document.querySelector("#cm .kk-row").click()`);
		await waitFor(v, `CM.open && !CM.loading && document.querySelector("#cm .ra-card")`);
		await run(v, `document.querySelector('#cm [data-k="fix"]').click()`);
		await waitFor(v, `document.querySelector("#cm .rq-edit input")`);
		await run(v, `document.querySelector("#cm .rq-edit input").focus()`);
		await v.type("shorter please");
		await v.press("Backspace");
		await v.press("ArrowLeft");
		await v.press("ArrowLeft");
		await run(v, `window.__in = document.querySelector("#cm .rq-edit input")`);
		await run(v, `cmPaintAll()`);   // what the timer or a live event does to the open thread
		sends = [{ id: "send:cm:youtube:c2", commentId: "cm:youtube:c2", text: "곧 올릴게요", state: "failed", reason: "403", at: at(22, 4, 0) }];
		await run(v, `cmReload()`);
		await waitFor(v, `CM.view && CM.view.sends.some(s => s.state === "failed")`);
		// the field being typed in is never replaced (a phone would drop and raise its keyboard): the same node keeps text, focus and caret
		const s = await q<{ same: boolean; value: string; focused: boolean; caret: number | null; go: boolean }>(v, `const i = document.querySelector("#cm .rq-edit input");
			return { same: i === window.__in, value: i.value, focused: document.activeElement === i, caret: i.selectionStart, go: !document.querySelector('#cm [data-k="fix-apply"]').disabled }`);
		expect(s).toEqual({ same: true, value: "shorter pleas", focused: true, caret: 11, go: true });
		await v.type("X");   // still typing into the same field, at the caret
		expect(await q<string>(v, `return document.querySelector("#cm .rq-edit input").value`)).toBe("shorter pleXas");
		// leaving the field draws what arrived meanwhile (the failed reply's bubble); the text stays
		await run(v, `document.activeElement.blur()`);
		await waitFor(v, `document.querySelector("#cm .kk-m.pend.failed")`);
		expect(await q<string>(v, `return document.querySelector("#cm .rq-edit input").value`)).toBe("shorter pleXas");
		await run(v, `document.querySelector('#cm [data-k="fix-close"]').click()`);
		await run(v, `document.querySelector('#cm [data-k="fix"]').click()`);
		expect(await q<string>(v, `return document.querySelector("#cm .rq-edit input").value`)).toBe("");   // 닫기 lets it go
	});

	test("a reply that did not go out stays under its comment with its state and no buttons of its own (its queue card answers it)", async () => {
		sends = [{ id: "send:cm:youtube:c2", commentId: "cm:youtube:c2", text: "곧 올릴게요", state: "failed", reason: "403 forbidden", at: at(22, 4, 0) }];
		const v = await open(390, 844);
		await boot(v);
		await run(v, `document.querySelector("#cm .kk-row").click()`);
		await waitFor(v, `CM.view && CM.view.sends.length && document.querySelector("#cm .kk-m.pend.failed")`);
		const got = await q<{ state: string; buttons: number }>(v, `const s = document.querySelector("#cm .kk-m.pend.failed"); return { state: s.querySelector(".kk-state").textContent, buttons: s.querySelectorAll("button").length }`);
		expect(got).toEqual({ state: "실패 · 403 forbidden", buttons: 0 });
		await shot(v, "comments-send-failed-390.png");
	});

	test("지켜볼 글 lives in the app's settings: the row shows the count and opens the picker, the post list has no section for it", async () => {
		await boot(v);
		expect(await q(v, `return document.querySelector("#cm-rooms").textContent.includes("지켜볼 글")`)).toBe(false);
		await run(v, `asScreen("youtube")`);
		await waitFor(v, `document.querySelector('[data-setting="watch-posts"] [data-k="pick-open"]')`);
		expect(await q(v, `return document.querySelector('[data-setting="watch-posts"] .as-v').textContent`)).toBe("전부");
		await run(v, `document.querySelector('[data-setting="watch-posts"] [data-k="pick-open"]').click()`);
		await waitFor(v, `document.querySelector('#cm-pick[open] .kk-pick-src[data-src="youtube"] [data-k="all"]')`);
		// the title is the sibling sheet's own heading (h2.fs-t, same size), and 지켜볼 글 고르기 is the settings list row: a button.li with a chevron
		expect(await q(v, `const d = document.querySelector('#cm-pick'), t = d.querySelector('.fs-t'), b = d.querySelector('[data-k="posts"]'); return { tag: t.tagName, size: getComputedStyle(t).fontSize, row: b.tagName + (b.classList.contains('li') ? '.li' : ''), chev: !!b.querySelector('.li-end svg') }`)).toEqual({ tag: "H2", size: "18px", row: "BUTTON.li", chev: true });
		await run(v, `document.querySelector('#cm-pick .fs-x').click(); ASC.h.close()`);
		await waitFor(v, `!CM.pickD && !ASC.h`);
	});

	test("the app list row says no count in its line: 미답장 and 안 읽음 stay with the row's number", async () => {
		await boot(v);
		await run(v, `go("monitoring", "list")`);
		await waitFor(v, `document.querySelector("#mon-side") && document.querySelector("#mon-side .cv-row")`);
		expect(await q(v, `const t = document.querySelector("#mon-side").textContent; return t.includes("답장 대기 1건") || t.includes("안 읽음 2")`)).toBe(false);
	});
});

describe("댓글 at 1280x800", async () => {
	const v = await open(1280, 800);

	test("the post list at the wide size: search and filters sit above the posts (S10)", async () => {
		threadRows = FILTER_ROWS();
		await boot(v);
		await shot(v, "comments-list-all-1280.png");
		await chip(v, "unreplied");
		expect((await listed(v)).titles).toEqual(["글 a", "기타 연주 영상"]);
		await shot(v, "comments-filter-1280.png");
		await chip(v, "all");
	});

	test("unified desktop accordion keeps #mon-side visible with inline posts, ‹ closes a post first and then leaves for the list", async () => {
		const seen = () => q<Record<string, unknown>>(v, `return { list: !!document.querySelector("#mon-side").offsetParent, sideW: document.querySelector("#mon-side").offsetWidth, roomsHidden: !document.querySelector("#cm-rooms").offsetParent, accItems: document.querySelectorAll('#mon-side .mon-acc-body[data-acc="i:youtube"] .mon-acc-item').length, chat: !!document.querySelector("#cm-chat").offsetParent, back: document.querySelector("#back").hidden ? "" : document.querySelector("#back").textContent, hash: location.hash }`);
		await boot(v);
		await waitFor(v, `document.querySelector('#mon-side .mon-acc-body[data-acc="i:youtube"] .mon-acc-item')`);
		const app = await seen();
		expect(app).toMatchObject({ list: true, roomsHidden: true, accItems: 1, chat: true, back: "유튜브" });
		await run(v, `document.querySelector('#mon-side .mon-acc-body[data-acc="i:youtube"] .mon-acc-item').click()`);
		await waitFor(v, `CM.open && document.querySelector("#cm-chat").offsetParent`);
		expect((await seen()).sideW).toBe(app.sideW);
		await run(v, `document.querySelector("#back").click()`);
		await waitFor(v, `!CM.open`);
		expect(await seen()).toMatchObject({ list: true, sideW: app.sideW, back: "유튜브" });
		await run(v, `document.querySelector("#back").click()`);
		await waitFor(v, `MON.list && document.querySelector("#mon-side").offsetParent`);
		expect(await seen()).toMatchObject({ back: "", hash: "#monitoring" });
		await run(v, `go("monitoring", "i:youtube")`);
		await waitFor(v, `!MON.list && document.querySelector('#mon-side .mon-acc-body[data-acc="i:youtube"]')`);
		expect(await q(v, `return history.state.c`)).toEqual(["home", "monitoring", "monitoring/i%3Ayoutube"]);
	});

	test("desktop accordion caps visible threads at 8 with 더 보기 (N개) and toggles cleanly via chevron", async () => {
		threadRows = Array.from({ length: 12 }, (_, i) => ({
			source: "youtube", thread: `t${i}`, title: `영상 ${i + 1}`, link: null, lastAt: at(22, 2, i), lastText: `댓글 ${i + 1}`, lastAuthor: "시청자", unread: 0, drafts: 0, unreplied: 0,
		}));
		await boot(v);
		await waitFor(v, `document.querySelectorAll('#mon-side .mon-acc-body[data-acc="i:youtube"] .mon-acc-item').length === 8`);
		expect(await q<string>(v, `return document.querySelector('#mon-side [data-acc-more="i:youtube"]').textContent`)).toBe("더 보기 (4개)");
		await run(v, `document.querySelector('#mon-side [data-acc-more="i:youtube"]').click()`);
		await waitFor(v, `document.querySelectorAll('#mon-side .mon-acc-body[data-acc="i:youtube"] .mon-acc-item').length === 12`);
		// Clicking chevron collapses without breaking selection
		await run(v, `document.querySelector('#mon-side [data-acc-tog="i:youtube"]').click()`);
		await waitFor(v, `!document.querySelector('#mon-side .mon-acc-body[data-acc="i:youtube"]')`);
		expect(await q<string>(v, `return MON.sel`)).toBe("i:youtube");
		await run(v, `document.querySelector('#mon-side [data-acc-tog="i:youtube"]').click()`);
		await waitFor(v, `document.querySelector('#mon-side .mon-acc-body[data-acc="i:youtube"]')`);
	});

	test("expanding and switching between two comment apps isolates their threads in the accordion", async () => {
		igThreads = [{ source: "instagram", thread: "ig1", title: "인스타 첫 게시물", link: "https://ig.example/ig1", lastAt: at(22, 2, 0), lastText: "자료 공유 감사해요", lastAuthor: "인스타팬", unread: 1, drafts: 0, unreplied: 1 }];
		await boot(v);
		await waitFor(v, `document.querySelector('#mon-side .cv-row[data-k="i:instagram"]') && document.querySelector('#mon-side .mon-acc-body[data-acc="i:youtube"] .mon-acc-item')`);
		await run(v, `document.querySelector('#mon-side [data-acc-tog="i:instagram"]').click()`);
		await waitFor(v, `document.querySelector('#mon-side .mon-acc-body[data-acc="i:instagram"] .mon-acc-item[data-thread="ig1"]')`);
		const both = await q<{ yt: string[]; ig: string[] }>(v, `return {
			yt: [...document.querySelectorAll('#mon-side .mon-acc-body[data-acc="i:youtube"] .mon-acc-t')].map(n => n.textContent),
			ig: [...document.querySelectorAll('#mon-side .mon-acc-body[data-acc="i:instagram"] .mon-acc-t')].map(n => n.textContent),
		}`);
		expect(both.yt).toEqual(["첫 번째 영상"]);
		expect(both.ig).toEqual(["인스타 첫 게시물"]);
		// Clicking an Instagram thread from the accordion switches CM.app to instagram and opens it in cards mode
		await run(v, `document.querySelector('#mon-side .mon-acc-body[data-acc="i:instagram"] .mon-acc-item[data-thread="ig1"]').click()`);
		await waitFor(v, `CM.app === "instagram" && CM.open && CM.open.thread === "ig1" && document.querySelector("#cm-in .cm-deck")`);
		expect(await q<string>(v, `return cmViewMode()`)).toBe("cards");
	});

	test("individual card mode defaults on for instagram and toggles cleanly between cards and thread", async () => {
		await boot(v);
		await run(v, `document.querySelector("#cm .kk-row").click()`);
		await waitFor(v, `CM.open && document.querySelector("#cm-head [data-cm-mode=cards]")`);
		// youtube defaults to thread; clicking 개별 카드 switches to split card deck
		expect(await q(v, `return cmViewMode()`)).toBe("thread");
		await run(v, `document.querySelector("#cm-head [data-cm-mode=cards]").click()`);
		await waitFor(v, `document.querySelector("#cm-in .cm-deck .cm-deck-card")`);
		expect(await q(v, `return { mode: cmViewMode(), pos: document.querySelector("#cm-in .rq-deck-pos").textContent, split: !!document.querySelector("#cm-in .rq-split") }`)).toEqual({ mode: "cards", pos: "1 / 2", split: true });
		// instagram app defaults to cards when viewMode is unset
		expect(await q(v, `const prev = CM.app, prevM = CM.viewMode; CM.app = "instagram"; CM.viewMode = ""; const m = cmViewMode(); CM.app = prev; CM.viewMode = prevM; return m`)).toBe("cards");
		await run(v, `document.querySelector("#cm-head [data-cm-mode=thread]").click()`);
		await waitFor(v, `document.querySelector("#cm-in .cm-th")`);
	});
});
