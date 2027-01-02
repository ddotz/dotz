import { afterAll, expect, test } from "bun:test";
import { advanceTimers, ev, fakeHub, inbox, json, on, run } from "./test-web.ts";

// A message sent while the gateway cannot be reached waits as a dimmed bubble and goes out by itself, once. The stub keeps no memory of ids (a gateway that restarted),
// so only the page's own check of the history can keep a message whose answer was lost from going out twice.
type Mode = "ok" | "down" | "lose" | "refuse";
let mode: Mode = "ok";
const stored: { ts: string; kind: string; source: string; target: string; mid: string; text: string; cid: string }[] = [];
const queued: { id: string; target: string; text: string; ts: string; cid?: string }[] = [];
const posts = inbox<{ cid: string; text: string; reply_to?: string; mode?: string }>();
const checks = inbox<number>();

const hub = fakeHub({
	slowTimers: true,
	api: async (req, url) => {
		if (url.pathname === "/api/message" && req.method === "POST") {
			const b = (await req.json()) as { cid: string; text: string; reply_to?: string; mode?: string };
			posts.push(b);
			if (mode === "down") return new Response("bad gateway", { status: 502 });
			if (mode === "refuse") return json({ error: "text required" }, 400);
			if (b.mode === "queue") {
				if (!queued.some(i => i.cid === b.cid)) queued.push({ id: `q${queued.length}`, target: "main", text: b.text, ts: new Date().toISOString(), cid: b.cid });
				return mode === "lose" ? new Response("bad gateway", { status: 502 }) : json({ ok: true, queued: true });
			}
			stored.push({ ts: new Date().toISOString(), kind: "message", source: "web", target: "web", mid: `m${stored.length}`, text: b.text, cid: b.cid });
			return mode === "lose" ? new Response("bad gateway", { status: 502 }) : json({ ok: true });
		}
		if (url.pathname === "/api/queue" && req.method === "GET") return json({ items: queued });
		if (url.pathname === "/api/history") {
			if (url.searchParams.has("after")) checks.push(1);
			return json({ target: "main", events: stored });
		}
		return undefined;
	},
});
afterAll(() => hub.stop());
const view = await hub.view({ width: 390, height: 844 });
const { waitFor } = on(view);

const look = () => ev<{ bubbles: string[]; toasts: number; box: string }>(view, `({
	bubbles: [...tl.querySelectorAll(".qd .ub")].map(n => n.textContent),
	toasts: document.querySelectorAll(".snack").length,
	box: ta.value,
})`);
const send = (text: string) => run(view, `ta.value = ${JSON.stringify(text)}; sendChat()`);

async function ready() {
	mode = "ok"; stored.length = 0; queued.length = 0; posts.length = 0; checks.length = 0;
	await view.navigate(`${hub.origin}/`);
	await run(view, `localStorage.removeItem("dotz.outbox")`);
	await view.navigate(`${hub.origin}/`);
	await waitFor(`typeof sendChat === "function" && S && typeof openTarget === "function"`);
	await run(view, `openTarget("main", "chat")`);
	await waitFor(`everConnected`);
}

test("a send during an outage shows the pending bubble and no toast, and goes out once when the gateway answers", async () => {
	await ready();
	mode = "down";
	await send("내일 오전 회의 자료를 정리해 주세요");
	await posts.until(a => a.length >= 1);
	await waitFor(`tl.querySelector(".qd")`);
	expect(await look()).toEqual({ bubbles: ["내일 오전 회의 자료를 정리해 주세요"], toasts: 0, box: "" });
	mode = "ok";
	await advanceTimers(view, 2_000);
	await posts.until(a => a.length >= 2);
	await waitFor(`!tl.querySelector(".qd")`);
	expect(stored.map(m => m.text)).toEqual(["내일 오전 회의 자료를 정리해 주세요"]);
	expect(posts[1]!.cid).toBe(posts[0]!.cid);
	expect((await look()).toasts).toBe(0);
}, 40_000);

test("the gateway stored the message but the answer was lost: after recovery the gateway holds exactly one copy", async () => {
	await ready();
	mode = "lose";
	await send("사진 두 장을 메일로 보내 주세요");
	await posts.until(a => a.length >= 1);
	await waitFor(`tl.querySelector(".qd")`);
	expect(stored.length).toBe(1);
	mode = "ok";
	await advanceTimers(view, 2_000);
	await checks.until(a => a.length >= 1, 8000, "history read before any resend");
	await waitFor(`!tl.querySelector(".qd")`);
	expect(posts.length).toBe(1);
	expect(stored.length).toBe(1);
	expect((await look()).toasts).toBe(0);
}, 40_000);

test("a reload while a message waits keeps it, and it goes out once when the stream attaches", async () => {
	await ready();
	mode = "down";
	await send("점심 약속은 열두 시 반이에요");
	await posts.until(a => a.length >= 1);
	await waitFor(`OUTBOX.length === 1`);
	mode = "ok";
	await view.navigate(`${hub.origin}/`);
	await posts.until(a => a.length >= 2, 8000, "sent at the first attach");
	await waitFor(`OUTBOX.length === 0`);
	expect(stored.map(m => m.text)).toEqual(["점심 약속은 열두 시 반이에요"]);
}, 40_000);

test("an answer to a decision card sent during an outage waits the same way", async () => {
	await ready();
	mode = "down";
	await run(view, `answerDecision({ t: "main", key: "k1", blocks: [{ title: "진행할까요?", options: [] }], at: "2026-11-10T01:00:00.000Z", question: "진행할까요?" }, "1) 진행해 주세요", null)`);
	await posts.until(a => a.length >= 1);
	await waitFor(`tl.querySelector(".qd")`);
	expect(await look()).toEqual({ bubbles: ["1) 진행해 주세요"], toasts: 0, box: "" });
	mode = "ok";
	await advanceTimers(view, 2_000);
	await posts.until(a => a.length >= 2);
	await waitFor(`!tl.querySelector(".qd")`);
	expect(stored.length).toBe(1);
	expect(posts[1]!.reply_to).toBe("2026-11-10T01:00:00.000Z");
}, 40_000);

test("a refusal from a reachable gateway stays an error and the text goes back to the box", async () => {
	await ready();
	mode = "refuse";
	await send("   보낼 말");
	await waitFor(`document.querySelectorAll(".snack").length === 1`);
	expect(await look()).toEqual({ bubbles: [], toasts: 1, box: "보낼 말" });
	expect(posts.length).toBe(1);
}, 40_000);

test("two identical messages queued in one outage both arrive", async () => {
	await ready();
	mode = "down";
	await send("응");
	await waitFor(`OUTBOX.length === 1`);
	await send("응");
	await waitFor(`OUTBOX.length === 2`);
	expect(new Set(posts.map(p => p.cid)).size).toBe(2);
	mode = "ok";
	await advanceTimers(view, 2_000);
	await waitFor(`OUTBOX.length === 0`);
	expect(stored.map(m => m.text)).toEqual(["응", "응"]);
	expect(new Set(stored.map(m => m.cid)).size).toBe(2);
	expect((await look()).toasts).toBe(0);
}, 40_000);

test("a flush the gateway refuses keeps the text in the draft, after what the owner typed meanwhile", async () => {
	await ready();
	mode = "down";
	await send("보낼 말");
	await waitFor(`OUTBOX.length === 1`);
	await run(view, `ta.value = "그 사이에 쓴 글"; saveDraft()`);
	mode = "refuse";
	await advanceTimers(view, 2_000);
	await waitFor(`OUTBOX.length === 0`);
	expect(await look()).toEqual({ bubbles: [], toasts: 1, box: "그 사이에 쓴 글\n보낼 말" });
	expect(await ev(view, `localStorage.getItem(DRAFT_KEY("main"))`)).toBe("그 사이에 쓴 글\n보낼 말");
	expect(stored.length).toBe(0);
}, 40_000);

test("a flush the gateway refuses puts the text back into the draft of the conversation it was sent from", async () => {
	await ready();
	mode = "down";
	await send("다른 방에서 보낸 말");
	await waitFor(`OUTBOX.length === 1`);
	await run(view, `openTarget("alert", "chat")`);
	await waitFor(`target === "alert"`);
	mode = "refuse";
	await advanceTimers(view, 2_000);
	await waitFor(`OUTBOX.length === 0`);
	expect((await look()).box).toBe("");
	expect(await ev(view, `ts("main").draft`)).toBe("다른 방에서 보낸 말");
	expect(await ev(view, `localStorage.getItem(DRAFT_KEY("main"))`)).toBe("다른 방에서 보낸 말");
}, 40_000);

test("P2-12: outboxHas checks /api/queue when mode === queue so a lost-response queued send is not re-POSTed", async () => {
	await ready();
	mode = "lose";
	await run(view, `sendMsgOut("main", "대기열 메시지", { text: "대기열 메시지", target: "main", mode: "queue", cid: "cid-q-1" })`);
	await posts.until(a => a.length >= 1);
	await waitFor(`OUTBOX.length === 1`);
	expect(queued.map(i => i.cid)).toEqual(["cid-q-1"]);
	mode = "ok";
	await advanceTimers(view, 2_000);
	await waitFor(`OUTBOX.length === 0`);
	expect(posts.length).toBe(1);
	expect(queued.map(i => i.cid)).toEqual(["cid-q-1"]);
}, 40_000);

test("sendChat shows optimistic .um.opt-send immediately, replaces it smoothly on cid SSE, and removes it on 400 error", async () => {
	await ready();
	await waitFor(`ts("main").hLoaded && CV.full`);
	const raw = (await view.evaluate(`(async () => {
		let release;
		const origFetch = window.fetch;
		window.fetch = (url, init) => {
			if (String(url).includes("/api/message")) return new Promise(resolve => { release = () => resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } })); });
			return origFetch(url, init);
		};
		try {
			ta.value = "바로 보이는 메시지";
			const sending = sendChat();
			const opt = tl.querySelector(".um.opt-send");
			const cid = opt ? opt.dataset.cid : "";
			const beforeSse = tl.querySelectorAll(".um.opt-send").length;
			const beforeQd = tl.querySelectorAll(".qd").length;
			release();
			await sending;
			ingestMsg({ ts: new Date().toISOString(), kind: "message", source: "web", channel: "web", author: "local", mid: "m-opt-1", cid, text: "바로 보이는 메시지" });
			return JSON.stringify({
				beforeSse,
				beforeQd,
				afterSseOpt: tl.querySelectorAll(".um.opt-send").length,
				afterSseUm: [...tl.querySelectorAll(".um .ub")].filter(n => n.textContent === "바로 보이는 메시지").length,
				cid,
			});
		} finally {
			window.fetch = origFetch;
		}
	})()`)) as string;
	const res = JSON.parse(raw) as { beforeSse: number; beforeQd: number; afterSseOpt: number; afterSseUm: number; cid: string };
	expect(res.cid).toBeTruthy();
	expect(res.beforeSse).toBe(1);
	expect(res.beforeQd).toBe(0);
	expect(res.afterSseOpt).toBe(0);
	expect(res.afterSseUm).toBe(1);

	mode = "refuse";
	await send("실패할 메시지");
	await waitFor(`document.querySelectorAll(".snack").length === 1`);
	expect(await ev<number>(view, `tl.querySelectorAll(".um.opt-send").length`)).toBe(0);
	expect((await look()).box).toBe("실패할 메시지");
}, 40_000);

test("scheduleState(150) refreshes state promptly and coalesces bursts", async () => {
	await ready();
	const res = await ev<{ delays: number[]; calls: number }>(view, `(() => {
		const delays = [];
		const q = [];
		let calls = 0;
		const origST = window.setTimeout;
		const origCT = window.clearTimeout;
		const origRefresh = refreshState;
		window.setTimeout = (fn, ms) => { delays.push(ms); q.push(fn); return q.length; };
		window.clearTimeout = () => {};
		refreshState = () => { calls++; return Promise.resolve(); };
		try {
			scheduleState(800);
			scheduleState(150);
			scheduleState(150);
			scheduleState(800);
			q.at(-1)();
			return { delays, calls };
		} finally {
			window.setTimeout = origST;
			window.clearTimeout = origCT;
			refreshState = origRefresh;
		}
	})()`);
	expect(res.delays).toEqual([800, 150]);
	expect(res.calls).toBe(1);
}, 40_000);
