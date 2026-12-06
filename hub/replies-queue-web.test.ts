// 답장 대기 over the one reply queue (design 4.4, lane U2): horizontal 1-card deck by default (with list toggle),
// failures first, instant tab/nav count updates on send, and peer items routed through /api/peer/proxy.
import { afterAll, expect, test } from "bun:test";
import { fakeHub, json, on } from "./test-web.ts";

const NOW = Date.now();
const item = (ref: string, at: number, o: Record<string, unknown> = {}) => ({ item: `mail:${ref}`, ref, kind: "mail", app: "mail", label: "메일", conv: `mail:${ref}`, at, can: { send: true, revise: true, edit: true, drop: true, restore: false }, draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", text: `초안 ${ref}` }, original: { who: "김팀장", text: "자료 되나요?" }, ...o });
const failed = { state: "failed", at: NOW, reason: { code: "offline", text: "인터넷에 연결되지 않았어요" }, safeToAuto: false, attempts: 1, actions: ["retry"] };
const posts: { path: string; body: Record<string, unknown> }[] = [];
let posted: () => void = () => undefined;
const baseItems = () => [
	item("RAAAAAA", NOW - 2000),
	item("RBBBBBB", NOW - 1000),
	item("RCCCCCC", NOW - 5000, { send: failed }),
	item("RDDDDDD", NOW - 60_000, { send: { state: "sent", at: NOW - 60_000, how: "owner", today: true, actions: [] }, draft: { state: "sent", toLabel: "받는이", to: "lee@example.com", text: "보낸 답장" } }),
	item("REEEEEE", NOW - 30_000, { send: { state: "sent", at: NOW - 30_000, how: "owner", today: false, actions: [] }, draft: { state: "sent", toLabel: "받는이", to: "park@example.com", text: "어제로 센 답장" } }),
];
let returnUndo = false;
const hub = fakeHub({
	api: async (req, url) => {
		if (url.pathname === "/api/reply/queue") return json({ items: baseItems(), counts: {}, triageMin: 1, undoSec: 10 });
		if (req.method === "POST" && (url.pathname === "/api/reply/act" || url.pathname === "/api/peer/proxy")) {
			const body = (await req.json()) as Record<string, unknown>;
			posts.push({ path: url.pathname, body });
			posted();
			if (returnUndo && url.pathname === "/api/reply/act" && body.action === "send") {
				return json({ ok: true, item: item(String(body.ref), NOW - 1000, { send: { state: "undo", until: Date.now() + 10_000, actions: ["undo"] } }) });
			}
			return json({ ok: true });
		}
	},
});
const view = await hub.view({ width: 1280, height: 900 });
afterAll(() => hub.stop());
const { waitFor, ev, run } = on(view);

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof rqItemCard === "function" && RA.loaded`);
await run(`go("monitoring", "replies")`);
await waitFor(`document.querySelector("#mon-timeline .rq-deck .rq-c")`);

test("horizontal deck defaults to 1 card at a time with split view, pager buttons and ArrowLeft/ArrowRight navigation", async () => {
	expect(await ev(`document.querySelectorAll("#mon-timeline .rq-deck .rq-c").length`)).toBe(1);
	expect(await ev(`document.querySelector("#mon-timeline .rq-deck .rq-c .ra-card").classList.contains("rq-split")`)).toBe(true);
	expect(await ev(`document.querySelector("#mon-timeline .rq-deck-pos").textContent`)).toBe("1 / 3");
	expect(await ev(`document.querySelector("#mon-timeline .rq-deck .ra-card").dataset.ref`)).toBe("RCCCCCC");
	expect(await ev(`document.querySelector("#mon-timeline [data-k=rq-prev]").disabled`)).toBe(true);

	await run(`document.querySelector("#mon-timeline [data-k=rq-next]").click()`);
	await waitFor(`document.querySelector("#mon-timeline .rq-deck .ra-card").dataset.ref === "RBBBBBB"`);
	expect(await ev(`document.querySelector("#mon-timeline .rq-deck-pos").textContent`)).toBe("2 / 3");

	await run(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`);
	await waitFor(`document.querySelector("#mon-timeline .rq-deck .ra-card").dataset.ref === "RAAAAAA"`);
	expect(await ev(`document.querySelector("#mon-timeline .rq-deck-pos").textContent`)).toBe("3 / 3");
	expect(await ev(`document.querySelector("#mon-timeline [data-k=rq-next]").disabled`)).toBe(true);

	await run(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }))`);
	await waitFor(`document.querySelector("#mon-timeline .rq-deck .ra-card").dataset.ref === "RBBBBBB"`);
});

test("mode toggle switches between card deck and full list view while preserving order and lead styling", async () => {
	await run(`document.querySelector("#mon-timeline [data-k=rq-mode]").click()`);
	await waitFor(`document.querySelectorAll("#mon-timeline .rq-c").length === 3`);
	expect(await ev(`[...document.querySelectorAll("#mon-timeline .rq-c [data-ref]")].map(n => n.dataset.ref).filter((r, i, a) => a.indexOf(r) === i)`)).toEqual(["RCCCCCC", "RBBBBBB", "RAAAAAA"]);
	expect(await ev(`[...document.querySelectorAll("#mon-timeline .rq-c [data-k=send]")].map(b => b.classList.contains("tonal"))`)).toEqual([false, true]);
	expect(await ev(`rqWaiting()`)).toBe(3);

	await run(`document.querySelector("#mon-timeline [data-k=rq-mode]").click()`);
	await waitFor(`document.querySelector("#mon-timeline .rq-deck .rq-c")`);
});

test("the tab counts and the 모니터링 badge are the one number; what went out today is a row that opens ONE sheet with the same card", async () => {
	expect(await ev(`[...document.querySelectorAll(".rq-tabs .n")].map(n => n.textContent)`)).toEqual(["", "2", "1", "1"]);
	expect(await ev(`document.querySelector("#nav-mon").textContent`)).toBe("3");
	expect(await ev(`[...document.querySelectorAll("#mon-timeline .rq-r.sent")].length`)).toBe(1);
	await run(`document.querySelector('#mon-timeline .rq-r.sent .tx').click()`);
	await waitFor(`RQ.sheet && document.querySelector(".rq-pane .ra-card[data-ref=RDDDDDD] .rq-sent")`);
	await run(`RQ.sheet.close()`);
	await waitFor(`!RQ.sheet && document.querySelector("#mon-timeline .rq-r.sent.on")`);
});

test("보내기 on active deck card immediately decrements tab/nav counts on undo and swaps smoothly in place", async () => {
	returnUndo = true;
	await run(`RQ.idx = 1; monRenderNow()`);
	await waitFor(`document.querySelector("#mon-timeline .rq-deck .ra-card").dataset.ref === "RBBBBBB"`);
	const p = new Promise<void>(r => (posted = r));
	await run(`document.querySelector("#mon-timeline .rq-deck [data-ref=RBBBBBB] [data-k=send]").click()`);
	await p;
	expect(posts.at(-1)).toEqual({ path: "/api/reply/act", body: { ref: "RBBBBBB", action: "send" } });
	await waitFor(`document.querySelector(".rq-tabs [data-n=ask]").textContent === "1" && !!document.querySelector("#mon-timeline .rq-undo-bar [data-k=undo]")`);
	expect(await ev(`document.querySelector("#nav-mon").textContent`)).toBe("2");
	expect(await ev(`document.querySelector("#mon-timeline .rq-deck-pos").textContent`)).toBe("2 / 2");
	expect(await ev(`document.querySelector("#mon-timeline .rq-deck .ra-card").dataset.ref`)).toBe("RAAAAAA");
	returnUndo = false;
});

test("another computer's item is acted on through /api/peer/act as reply, with the hash of the version shown, and patches PQ.list immediately (C6)", async () => {
	const peerItem = { ref: "RPEER01", item: "mail:RPEER01", kind: "mail", app: "mail", label: "메일", conv: "mail:RPEER01", at: NOW, can: { send: true, revise: true, edit: true, drop: true, restore: false }, draft: { state: "pending", toLabel: "받는이", to: "p@example.com", text: "초안", hash: "RPEER01-v1" } };
	await run(`PQ.list = [{ name: "맥미니", url: "http://peer.test", online: true, stale: false, items: { reply: { items: [${JSON.stringify(peerItem)}] } } }]`);
	await run(`(() => {
		const origApi = api;
		window.__origApiPeer = origApi;
		api = (path, method, body, wait) => {
			if (path.startsWith("/api/peer/proxy") && body && body.action === "reply" && body.args && body.args.ref === "RPEER01") {
				origApi(path, method, body, wait).catch(() => { /* test probe */ });
				return Promise.resolve({ ok: true, item: { ...${JSON.stringify(peerItem)}, send: { state: "undo", until: Date.now() + 10_000, actions: ["undo"] } } });
			}
			return origApi(path, method, body, wait);
		};
	})()`);
	const p = new Promise<void>(r => (posted = r));
	await run(`raAct({ ...${JSON.stringify(peerItem)}, pc: { url: "http://peer.test", name: "맥미니" } }, "send")`);
	await p;
	expect(posts.at(-1)).toMatchObject({ path: "/api/peer/proxy", body: { action: "reply", args: { ref: "RPEER01", action: "send", hash: "RPEER01-v1" } } });
	expect(await ev(`PQ.list[0].items.reply.items[0].send?.state`)).toBe("undo");
	await run(`api = window.__origApiPeer; delete window.__origApiPeer; PQ.list = []; monRenderNow()`);
});

test("H11 & M4: send.slow stays visible in Reply Queue (excluded from rqWaiting) and Arrow keys work on desktop mon-home", async () => {
	await run(`(() => {
		RA.items.set("RSLOW01", {
			item: "comment:RSLOW01", ref: "RSLOW01", kind: "comment", app: "site-indi", label: "인디사이트", conv: "comment:site-indi",
			at: ${NOW + 1000}, can: { send: false, revise: true, edit: true, drop: true, restore: false },
			draft: { state: "pending", toLabel: "대상", to: "독자", text: "천천히 올리는 답글" },
			send: { state: "queued", slow: true, at: ${NOW}, actions: [] },
		});
		RQ.tab = "all"; RQ.mode = "card"; RQ.idx = 0;
		go("monitoring");
		monRenderNow();
	})()`);
	await waitFor(`MON.list && !narrowChat() && document.querySelector("#mon-timeline .rq-deck .ra-card")`);
	expect(await ev(`rqRows().find(r => r.it.ref === "RSLOW01")?.state`)).toBe("ask");
	expect(await ev(`rqRows().find(r => r.it.ref === "RSLOW01")?.slow`)).toBe(true);
	// Slow item is excluded from rqWaiting count
	const waitWithSlow = await ev<number>(`rqWaiting()`);
	// Desktop mon-home ArrowRight advances deck card
	const firstRef = await ev<string>(`document.querySelector("#mon-timeline .rq-deck .ra-card").dataset.ref`);
	await run(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`);
	await waitFor(`document.querySelector("#mon-timeline .rq-deck .ra-card").dataset.ref !== ${JSON.stringify(firstRef)}`);
	const secondRef = await ev<string>(`document.querySelector("#mon-timeline .rq-deck .ra-card").dataset.ref`);
	expect(secondRef).not.toBe(firstRef);
	await run(`RA.items.delete("RSLOW01"); monRenderNow()`);
	expect(await ev<number>(`rqWaiting()`)).toBe(waitWithSlow);
});
