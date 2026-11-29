import { beforeEach, expect, test } from "bun:test";
import { unreadOf } from "./conversations.ts";
import { emit, type HubEvent } from "./events.ts";
import { relayedResultsRead } from "./lanewire.ts";
import { allNotices, resetNoticesForTest, unreadCount } from "./notices.ts";

beforeEach(resetNoticesForTest);

let tick = Date.parse("2031-04-01T00:00:00.000Z");
const at = () => new Date((tick += 1000)).toISOString();
const sessionDone = (lane: string) => emit("outbox", { ts: at(), kind: "out", source: "orchestrator", target: "worklog", text: `[done] ${lane} 세션이 끝났어요`, update_key: `lane:${lane}` });
const mainSays = (extra: Record<string, unknown> = {}): HubEvent => ({ ts: at(), kind: "out", source: "orchestrator", target: "web", text: "✅ 세션이 표를 다 만들었어요", session: "main", auto: true, ...extra });
const result = (lane: string) => allNotices().find(n => n.key === `lane:${lane}`)!;
const heard = (...lanes: string[]) => () => lanes;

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
	expect(result("relay2").read).toBe(false);
});
