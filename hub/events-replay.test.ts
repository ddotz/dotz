import { expect, test } from "bun:test";
import { broadcast, emit, emitDelivery, historyEvents, historyPage, lastEventId, locateMessage, recentEvents, replayAfter, sseResponse, workAnswer } from "./events.ts";

test("a reconnect replays exactly the frames after the last seen id", () => {
	const seen = lastEventId();
	broadcast({ kind: "out", n: 1 });
	broadcast({ kind: "out", n: 2 });
	const missed = replayAfter(seen);
	expect(missed?.map(f => JSON.parse(f.split("data: ")[1]).n)).toEqual([1, 2]);
	expect(missed?.[1].startsWith(`id: ${lastEventId()}\n`)).toBe(true);
	expect(replayAfter(lastEventId())).toEqual([]);
});

test("ids from another boot or the future cannot be replayed", () => {
	expect(replayAfter("zzz-1")).toBeNull();
	expect(replayAfter(`${lastEventId().split("-")[0]}-999999999`)).toBeNull();
	expect(replayAfter("garbage")).toBeNull();
	expect(replayAfter(null)).toBeNull();
});

test("a delivery state is one event in the conversation of its target, and a message without an id has none", () => {
	const before = recentEvents(300).length;
	emitDelivery("lane:deliv-a", undefined, "received");
	expect(recentEvents(300).length).toBe(before);
	emitDelivery("lane:deliv-a", "r1", "steered");
	emitDelivery("lane:deliv-a", "r1", "answered");
	const states = historyEvents("lane:deliv-a", 10).filter(e => e.kind === "delivery");
	expect(states.map(e => [e.ref, e.state])).toEqual([["r1", "steered"], ["r1", "answered"]]);
});

test("recentEvents(0) is empty (the page asks /api/state for limit=0), not the whole list", () => {
	broadcast({ kind: "out", n: 3 });
	expect(recentEvents(0)).toEqual([]);
	expect(recentEvents(1)).toHaveLength(1);
});

test("a worker's result is the answer to its request, else the first real answer in its conversation after it ended", () => {
	// Later than any date another test file leaves in this process's log (notices.test.ts posts to main in 2052): workAnswer takes the first match in log order.
	const base = Date.parse("2099-01-01T00:00:00.000Z"), at = (s: number) => new Date(base + s * 1000).toISOString();
	const out = (s: number, target: string, over: object = {}) => emit("outbox", { ts: at(s), kind: "out", source: "orchestrator", target, text: "답", ...over });
	out(0, "ch:9", { reply_to: "m-1" });
	const w = { target: "ch:9", reply_to: "m-1", ended_at: base + 1000 };
	expect(workAnswer(w)).toBeUndefined();
	out(2, "ch:9", { update_key: "progress" });
	out(3, "ch:9", { source: "gateway", system: "deferred" });
	out(4, "main");
	expect(workAnswer(w)).toBeUndefined();
	out(5, "ch:9");
	expect(workAnswer(w)).toEqual({ at: at(5), conv: "ch:9", exact: false });
	expect(workAnswer({ target: "ch:9", ended_at: base + 1000 })).toEqual({ at: at(5), conv: "ch:9", exact: true });
	out(6, "ch:9", { reply_to: "m-1" });
	expect(workAnswer(w)).toEqual({ at: at(6), conv: "ch:9", exact: true });
	expect(workAnswer({ target: "web", ended_at: base + 1000 })).toEqual({ at: at(4), conv: "main", exact: true });
});

test("the conversations holding a message stored at an exact time are found, a delivery state and a replaced version of a keyed post are not it", () => {
	const at = (i: number) => new Date(Date.UTC(2051, 4, 1, 0, 0, i)).toISOString();
	emit("outbox", { ts: at(0), kind: "out", source: "gateway", target: "worklog", text: "기록" });
	emit("outbox", { ts: at(1), kind: "out", source: "orchestrator", target: "lane:locate-a", text: "보고" });
	emit("outbox", { ts: at(2), kind: "out", source: "gateway", target: "alert", text: "올드", update_key: "k" });
	emit("outbox", { ts: at(3), kind: "out", source: "gateway", target: "alert", text: "뉴", update_key: "k" });
	expect(locateMessage(at(0))).toEqual(["worklog"]);
	expect(locateMessage(at(1))).toEqual(["lane:locate-a"]);
	expect(locateMessage(at(3))).toEqual(["alert"]);
	expect(locateMessage(at(2))).toEqual([]);
	expect(locateMessage(at(9))).toEqual([]);
});

test("a page around a message is centred on it, tells its neighbours, and a message the history lacks finds nothing", () => {
	const t = "lane:page-a", at = (i: number) => new Date(Date.UTC(2050, 4, 1, 0, 0, i)).toISOString();
	for (let i = 0; i < 20; i++) emit("outbox", { ts: at(i), kind: "out", source: "orchestrator", target: t, text: `m${i}`, ...(i === 10 ? { mid: "wanted" } : {}) });
	const page = historyPage(t, 6, { around: "wanted" });
	expect(page.at).toBe(at(10));
	expect(page.events.map(e => e.text)).toEqual(["m7", "m8", "m9", "m10", "m11", "m12"]);
	expect([page.prev, page.next]).toEqual([at(6), at(13)]);
	expect(historyPage(t, 6, { around: at(1) }).prev).toBeUndefined();
	expect(historyPage(t, 6, { around: "gone" })).toEqual({ events: [] });
	const after = historyPage(t, 3, { after: at(15) });
	expect(after.events.map(e => e.text)).toEqual(["m16", "m17", "m18"]);
	expect(after.next).toBe(at(19));
	expect(historyPage(t, 3, { after: at(19) }).events).toEqual([]);
});

test("broadcast serialization throw does not create a seq hole in replayAfter", () => {
	const seen = lastEventId();
	const circular: Record<string, unknown> = { kind: "bad" };
	circular.self = circular;
	expect(() => broadcast(circular)).toThrow();
	expect(lastEventId()).toBe(seen);
	broadcast({ kind: "out", ok: "after-throw" });
	const missed = replayAfter(seen);
	expect(missed).toHaveLength(1);
	expect(JSON.parse(missed![0]!.split("data: ")[1]!).ok).toBe("after-throw");
});

test("oversized SSE frames deliver full payload live while storing slim summary in replay ring without evicting prior frames", async () => {
	const beforeId = lastEventId();
	broadcast({ kind: "out", marker: "keep-me" });
	const reader = sseResponse().body!.getReader();
	await reader.read();
	const huge = "z".repeat(80_000);
	broadcast({ kind: "net_event", event: "thread_updated", thread: { id: "thr_big", status: "active", blob: huge } });
	const liveChunk = String((await reader.read()).value);
	await reader.cancel();
	expect(liveChunk).toContain(huge);
	const replayed = replayAfter(beforeId);
	expect(replayed).toHaveLength(2);
	expect(JSON.parse(replayed![0]!.split("data: ")[1]!).marker).toBe("keep-me");
	const slim = JSON.parse(replayed![1]!.split("data: ")[1]!) as Record<string, unknown>;
	expect(slim.kind).toBe("net_event");
	expect(slim.event).toBe("thread_updated");
	expect(slim.threadId).toBe("thr_big");
	expect(slim.trimmed).toBe(true);
	expect(replayed![1]!.length).toBeLessThan(1024);
});
