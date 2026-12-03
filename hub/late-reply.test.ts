import { afterAll, expect, test } from "bun:test";
import { settleWaiting } from "./awaiting.ts";
import { buildPayloads } from "./discord-format.ts";
import { emit, ownerMessage } from "./events.ts";
import { awaiting, out } from "./outbound.ts";
import { createPrompts } from "./prompts.ts";
import { isLate, lateQuote, lateRequestId, LATE_MS, replyRef, snowflakeTime, withQuote } from "./threads.ts";
import { ev, fakeHub, waitFor } from "./test-web.ts";

const SNOW = "1500000000001908448";
const snowAt = (ms: number) => ((BigInt(ms) - 1420070400000n) << 22n).toString();

test("a web short id resolves to the owner message it names", () => {
	emit("inbox", { ts: "2026-10-23T07:22:48.000Z", kind: "message", source: "web", channel: "ch:1", author: "owner", text: "계정 고정 스위치 만들어 줘", mid: "cbfba25d" });
	expect(ownerMessage("cbfba25d")).toEqual({ text: "계정 고정 스위치 만들어 줘", ts: "2026-10-23T07:22:48.000Z", author: "owner", conv: "ch:1" });
	expect(ownerMessage("00000000")).toBeUndefined();
});

test("a Discord id carries message_reference, and a late answer pings the owner through it", () => {
	const plain = buildPayloads("[done] 끝", SNOW)[0]!;
	expect(plain.message_reference).toEqual({ message_id: SNOW, fail_if_not_exists: false });
	expect(plain.allowed_mentions).toEqual({ parse: [] });
	const late = buildPayloads("[done] 끝", SNOW, undefined, "42")[0]!;
	expect(late.message_reference?.message_id).toBe(SNOW);
	expect(late.allowed_mentions).toEqual({ parse: [], replied_user: true });
	expect(late.content).not.toContain("<@");
});

test("a late answer to a web message has no reference to send, so it mentions the owner and quotes the request after the marker", () => {
	const quote = lateQuote({ text: "계정 고정\n스위치", ts: "2026-10-23T07:22:48.000Z" }, "Asia/Seoul");
	expect(quote).toContain("10. 23.");
	expect(quote).toContain("\"계정 고정 스위치\"");
	const body = buildPayloads(withQuote("[done] 바꿨어요", quote), "cbfba25d", undefined, "42")[0]!;
	expect(body.message_reference).toBeUndefined();
	expect(body.content.startsWith("<@42> ✅ 원본 메시지(")).toBe(true);
	expect(body.content).toContain("바꿨어요");
	expect(body.allowed_mentions).toEqual({ parse: [], users: ["42"] });
	expect(withQuote("그냥 답", "")).toBe("그냥 답");
});

test("an answer is late when the owner wrote newer or the request is over two minutes old", () => {
	const now = Date.parse("2026-10-23T07:40:00Z");
	expect(isLate("a", "a", now - 10_000, now)).toBe(false);
	expect(isLate("a", "b", now - 10_000, now)).toBe(true);
	expect(isLate("a", "a", now - LATE_MS - 1, now)).toBe(true);
	expect(isLate(undefined, "b", 0, now)).toBe(false);
	expect(snowflakeTime(snowAt(now))).toBe(now);
	expect(replyRef("th:700", SNOW, SNOW)).toBeUndefined();
	expect(replyRef("th:700", SNOW, SNOW, true)).toBe(SNOW);
});

test("a post that names no request gets the running turn's late request and nothing else", () => {
	const now = Date.parse("2026-10-23T07:40:00Z");
	const old = now - 15 * 60_000;
	const at = () => old;
	expect(lateRequestId("ch:1", { target: "ch:1", replyTo: "r1" }, "r2", at, now)).toBe("r1");
	expect(lateRequestId("ch:1", { target: "ch:1", replyTo: "r1" }, "r1", () => now - 5_000, now)).toBeUndefined();
	expect(lateRequestId("ch:1", { target: "ch:1", replyTo: "r1", done: true }, "r1", at, now)).toBe(undefined);
	expect(lateRequestId("ch:1", { target: "ch:2", replyTo: "x" }, "r1", at, now)).toBeUndefined();
	expect(lateRequestId("ch:9", undefined, "r1", at, now)).toBeUndefined();
});

test("an answer to one request does not mark an older waiting request answered", () => {
	const open = [{ ref: "cbfba25d", by: "cbfba25d" }, { ref: "907d13a8", by: "5f483c2a" }, { ref: "5f483c2a", by: "5f483c2a" }];
	const r = settleWaiting(open, "5f483c2a", false);
	expect(r.done.map(w => w.ref)).toEqual(["907d13a8", "5f483c2a"]);
	expect(r.keep.map(w => w.ref)).toEqual(["cbfba25d"]);
	expect(settleWaiting(open, "5f483c2a", true).keep).toEqual([]);
	expect(settleWaiting(open, undefined, false).keep).toEqual([]);
});

// The real page draws the quote: rpQuote of web/js/39-reply.js, with the messages loaded for the conversation in its own store.
const hub = fakeHub();
afterAll(() => hub.stop());
const quoteOf = async (msgs: Record<string, unknown>[], events: Record<string, unknown>[]) => {
	const view = await hub.view({}, "/");
	await waitFor(view, `typeof rpQuote === "function" && S`);
	return ev<({ cls: string; texts: string[] } | null)[]>(view, `(target = "ch:1", ts("ch:1").msgs = ${JSON.stringify(msgs)}, ${JSON.stringify(events)}.map(e => { const n = rpQuote(e); return n && { cls: n.className, texts: [...n.children].map(c => c.textContent) }; }))`);
};

test("the web draws a bot message that replies to an owner message with the same quote block, from the hub's reply or from the loaded message", async () => {
	const [sent, old, unknown, none] = await quoteOf([{ kind: "message", mid: "cbfba25d", author: "owner", text: "계정 고정 만들어 줘" }], [
		{ kind: "out", reply_to: "cbfba25d", reply: { id: "cbfba25d", author: "owner", content: "계정 고정 만들어 줘" } },
		{ kind: "out", reply_to: "cbfba25d" },
		{ kind: "out", reply_to: "ffffffff" },
		{ kind: "out" },
	]);
	expect(sent!.cls).toBe("rpq");
	expect(sent!.texts).toEqual(["나", "계정 고정 만들어 줘"]);
	expect(old!.texts).toEqual(["나", "계정 고정 만들어 줘"]);
	expect(unknown).toBeNull();
	expect(none).toBeNull();
});

test("a turn that ends with [later] leaves its request waiting until a real answer, and the woken run answers that request alone", async () => {
	const posts: { target: string; text: string; replyTo?: string }[] = [];
	const q = createPrompts({
		deliver: () => {},
		steer: () => true,
		working: () => false,
		note: () => "",
		isNote: () => false,
		post: async (target, text, replyTo) => (posts.push({ target, text, replyTo }), { delivered: true }),
		clearProgress: () => {},
		persist: () => {},
		log: () => {},
	});
	q.deliver("[dotz inbox] ch:1 msg=a1111111\n계정 고정", { target: "ch:1", replyTo: "a1111111", owner: true });
	q.deliver("[dotz inbox] ch:1 msg=b2222222\n다른 일", { target: "ch:1", replyTo: "b2222222", owner: true });
	q.onPrompt("[dotz inbox] ch:1 msg=a1111111\n계정 고정");
	q.workersSpawned([{ id: "st_a" }]);
	q.onAnswer("[later]");
	q.settleTurn();
	expect(posts).toEqual([]);
	expect(q.isAnswered("a1111111")).toBe(false);
	expect(q.deferredOpen().map(d => d.replyTo)).toEqual(["a1111111"]);
	q.workersDone(["st_a"]);
	q.onAnswer("[done] 바꿨어요");
	await Promise.resolve();
	await Promise.resolve();
	expect(posts).toEqual([{ target: "ch:1", text: "[done] 바꿨어요", replyTo: "a1111111" }]);
	expect(q.isAnswered("b2222222")).toBe(false);
});

test("an answer in the web settles what waits there, except requests with a worker's result or a turn still to come (2026-11-04 23e38963)", () => {
	const open = [{ ref: "a", by: "a" }, { ref: "b", by: "b" }, { ref: "c", by: "c" }, { ref: "steered" }];
	const r = settleWaiting(open, "a", true, ["a", "b", "c"]);
	expect(r.done.map(w => w.ref)).toEqual(["a", "steered"]);
	expect(r.keep.map(w => w.ref)).toEqual(["b", "c"]);
	expect(settleWaiting(open, undefined, false, ["c"]).keep.map(w => w.ref)).toEqual(["c"]);
});

test("a mid-turn dotz_send with reply_to in web settles only that message and leaves other steered messages open", async () => {
	const prev = awaiting.get("web");
	awaiting.set("web", [{ ref: "turn-root", by: "turn-root" }, { ref: "steer-1", by: "steer-1" }, { ref: "steer-2", by: "steer-2" }]);
	try {
		await out("web", "첫 번째 질문 답이에요", "steer-1", { cross: "dotz_send" });
		expect((awaiting.get("web") ?? []).map(w => w.ref)).toEqual(["turn-root", "steer-2"]);
	} finally {
		if (prev) awaiting.set("web", prev);
		else awaiting.delete("web");
	}
});
