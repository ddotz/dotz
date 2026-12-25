import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cfg, paths } from "./config.ts";
import { unreadOf } from "./conversations.ts";
import { directRelay } from "./direct-relay.ts";
import { answeredSince, emit, eventTarget, type HubEvent, onEmit } from "./events.ts";
import { hooks, type Lane } from "./lanestate.ts";
import { directResultRead, installLaneHandlers, relayedResultsRead } from "./lanewire.ts";
import { allNotices, listNotices, needsAnswer, resetNoticesForTest, unreadCount } from "./notices.ts";
import { queue } from "./outbound.ts";
import { classify } from "./push.ts";
import { markRead } from "./reads.ts";
import { MAIN } from "./session-key.ts";

const delivered: { text: string; opts?: unknown }[] = [];
const realDeliver = queue.deliver;
const savedOutlang = Reflect.get(cfg, "output_language");
const seen: HubEvent[] = [];
const waiters: ((e: HubEvent) => void)[] = [];

beforeAll(() => {
	Reflect.set(cfg, "output_language", "off");
	process.env.DOTZ_NO_ORCHESTRATOR = "1";
	queue.deliver = ((text: string, opts?: unknown) => (delivered.push({ text, opts }), false)) as typeof queue.deliver;
	onEmit(e => {
		seen.push(e);
		if (e.kind === "lane_report") for (const w of waiters.splice(0)) w(e);
	});
	installLaneHandlers();
});

afterAll(() => {
	queue.deliver = realDeliver;
	Reflect.set(cfg, "output_language", savedOutlang);
	delete process.env.DOTZ_NO_ORCHESTRATOR;
});

beforeEach(() => {
	resetNoticesForTest();
	directRelay.clear();
	delivered.length = 0;
	seen.length = 0;
	markRead({ target: "worklog", ts: new Date(tick).toISOString() });
});

let tick = Date.parse("2031-04-01T00:00:00.000Z");
const at = () => new Date((tick += 1000)).toISOString();
const sessionDone = (lane: string) => emit("outbox", { ts: at(), kind: "out", source: "orchestrator", target: "worklog", text: `[done] ${lane} 세션이 끝났어요`, update_key: `lane:${lane}` });
const mainSays = (extra: Record<string, unknown> = {}): HubEvent => ({ ts: at(), kind: "out", source: "orchestrator", target: "web", text: "✅ 세션이 표를 다 만들었어요", session: "main", auto: true, ...extra });
const result = (lane: string) => allNotices().find(n => n.key === `lane:${lane}`)!;
const heard = (...lanes: string[]) => () => lanes;

const reportViaWire = async (lane: Partial<Lane> & { name: string }, raw: string) => {
	mkdirSync(join(paths.lanes, lane.name), { recursive: true });
	const done = new Promise<HubEvent>(resolve => waiters.push(resolve));
	hooks.report({ orchAsked: true, ...lane } as Lane, raw, false);
	await done;
};

test("main's own word after a session's result reads that session's result notice and its line in 작업내역", () => {
	sessionDone("relay1");
	expect([result("relay1").read, unreadCount()]).toEqual([false, 1]);
	const before = unreadOf("worklog");
	expect(relayedResultsRead(mainSays(), heard("relay1"))).toEqual([result("relay1").id]);
	expect([result("relay1").read, unreadCount(), unreadOf("worklog")]).toEqual([true, 0, before - 1]);
});

test("a result main did not hear, an answer to the owner's own message, a progress line and a post outside main's conversation leave the session's notice unread", () => {
	sessionDone("relay2");
	expect(relayedResultsRead(mainSays(), heard("another"))).toEqual([]);
	expect(relayedResultsRead(mainSays({ reply_to: "d2f1c6e6" }), heard("relay2"))).toEqual([]);
	expect(relayedResultsRead(mainSays({ update_key: "progress" }), heard("relay2"))).toEqual([]);
	expect(relayedResultsRead(mainSays({ target: "worklog" }), heard("relay2"))).toEqual([]);
	expect(relayedResultsRead({ ...mainSays(), source: "gateway" }, heard("relay2"))).toEqual([]);
	expect(relayedResultsRead(mainSays({ direct_lane: "other" }), heard("relay2"))).toEqual([]);
	expect(result("relay2").read).toBe(false);
});

test("direct [done] posts to main chat without waking main, suppresses duplicate lane_report push, and does not count as answeredSince", async () => {
	const before = Date.now() - 1_000;
	await reportViaWire({ name: "dir-done", title: "직접 보고", claim: { state: "verified", at: at() } }, "[done] 모든 검증을 통과했어요.");
	expect(delivered).toEqual([]);
	const laneRep = seen.find(e => e.kind === "lane_report" && e.lane === "dir-done")!;
	expect(laneRep.direct_posted).toBe(true);
	expect(classify(laneRep)).toBeUndefined();
	const mainPosts = seen.filter(e => e.kind === "out" && e.source === "orchestrator" && e.target === "web" && e.direct_lane === "dir-done" && eventTarget(e) === MAIN);
	expect(mainPosts).toHaveLength(1);
	expect(classify(mainPosts[0]!)).toBeDefined();
	expect(answeredSince("web", before)).toBe(false);
	expect(mainPosts[0]!.text).toContain("직접 보고");
	expect(mainPosts[0]!.text).toContain("모든 검증을 통과했어요.");
	expect(result("dir-done").read).toBe(true);
	expect(directRelay.peek().map(x => [x.lane, x.tone])).toEqual([["dir-done", "done"]]);
});

test("directResultRead syncs a worklog result notice and its unread count in 작업내역", () => {
	sessionDone("dir-wl");
	expect([result("dir-wl").read, unreadCount()]).toEqual([false, 1]);
	expect(unreadOf("worklog")).toBeGreaterThan(0);
	expect(directResultRead("dir-wl")).toEqual([result("dir-wl").id]);
	expect([result("dir-wl").read, unreadCount(), unreadOf("worklog")]).toEqual([true, 0, 0]);
});

test("direct [fail] posts to main chat without waking main, records context, and marks result notice read", async () => {
	await reportViaWire({ name: "dir-fail", title: "빌드 작업" }, "[fail] 린트 검사가 실패했어요.");
	expect(delivered).toEqual([]);
	const mainPosts = seen.filter(e => e.kind === "out" && e.source === "orchestrator" && e.target === "web" && e.direct_lane === "dir-fail" && eventTarget(e) === MAIN);
	expect(mainPosts).toHaveLength(1);
	expect(mainPosts[0]!.text).toContain("빌드 작업");
	expect(mainPosts[0]!.text).toContain("린트 검사가 실패했어요.");
	expect(result("dir-fail").read).toBe(true);
	expect(directRelay.peek().map(x => [x.lane, x.tone])).toEqual([["dir-fail", "fail"]]);
});

test("direct [ask] does not wake main, creates one decision card for lane:<name>, and emits no duplicate outbox post", async () => {
	const ask = "[ask] 어느 방식으로 진행할까요?\n\n결정: 배포 방식을 골라 주세요\n**1) 바로 배포**\n지금 올려요.\n**2) 스테이징 먼저**\n스테이징에 먼저 올려요.";
	await reportViaWire({ name: "dir-ask", title: "배포 선택" }, ask);
	expect(delivered).toEqual([]);
	const mainPosts = seen.filter(e => e.kind === "out" && e.direct_lane === "dir-ask" && eventTarget(e) === MAIN);
	expect(mainPosts).toEqual([]);
	const cards = listNotices().items.filter(needsAnswer);
	expect(cards).toHaveLength(1);
	expect(cards[0]!.decision!.to).toBe("lane:dir-ask");
	expect(directRelay.peek().map(x => [x.lane, x.tone])).toEqual([["dir-ask", "ask"]]);
});

test("contradicted [done] and relay='orchestrator' wake main instead of posting directly", async () => {
	await reportViaWire(
		{ name: "dir-bad", title: "모순 보고", claim: { state: "reported", at: at(), problems: ["test failed"] } },
		"[done] 끝났어요.",
	);
	await reportViaWire(
		{ name: "dir-orch", title: "오케 경유", relay: "orchestrator", claim: { state: "verified", at: at() } },
		"[done] 오케스트레이터를 거쳐요.",
	);
	expect(delivered).toHaveLength(2);
	expect(seen.filter(e => e.kind === "out" && typeof e.direct_lane === "string" && eventTarget(e) === MAIN)).toEqual([]);
	expect(directRelay.peek()).toEqual([]);
});

test("directResultRead is idempotent when no unread result notice exists", () => {
	expect(directResultRead("no-such-lane")).toEqual([]);
});
