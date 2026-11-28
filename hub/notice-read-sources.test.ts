import { beforeEach, expect, test } from "bun:test";
import { unreadOf } from "./conversations.ts";
import { emit } from "./events.ts";
import { allNotices, answerDecision, dismissNotice, ignoreNotice, readNoticesByOwner, type Notice, readSeenMessage, resetNoticesForTest, unreadCount } from "./notices.ts";
import { settleExpiredQuestions } from "./notices-answers.ts";

beforeEach(resetNoticesForTest);

let tick = Date.parse("2031-03-01T00:00:00.000Z");
const at = () => new Date((tick += 1000)).toISOString();
const say = (target: string, text: string, extra: Record<string, unknown> = {}) => {
	const ts = at();
	emit("outbox", { ts, kind: "out", source: "orchestrator", target, text, ...extra });
	return ts;
};
const ASK = (title: string) => `[ask] 정해 주세요\n결정: ${title}\n**1) 예**\n해요.\n**2) 아니요**\n안 해요.`;
const unread = (conv: string) => allNotices().filter(n => (n.src ?? n.open) === conv && !n.read);
const one = (conv: string, kind: Notice["kind"]) => allNotices().find(n => (n.src ?? n.open) === conv && n.kind === kind)!;

test("a conversation's notice read in the bell reads that conversation up to its message", () => {
	say("ch:9101", "프로젝트가 표를 만들었어요");
	expect(unreadOf("ch:9101")).toBe(1);
	readNoticesByOwner({ ids: [one("ch:9101", "message").id] });
	expect(unreadOf("ch:9101")).toBe(0);
});

test("read all in the bell reads every conversation its notices came from", () => {
	say("ch:9102", "첫 프로젝트 소식");
	say("ch:9103", "둘째 프로젝트 소식");
	say("alert", "디스크가 거의 찼어요");
	readNoticesByOwner({ all: true });
	expect([unreadOf("ch:9102"), unreadOf("ch:9103"), unreadOf("alert")]).toEqual([0, 0, 0]);
});

test("a notice swiped away reads its conversation", () => {
	say("ch:9104", "지울 소식");
	expect(dismissNotice(one("ch:9104", "message").id).ok).toBe(true);
	expect(unreadOf("ch:9104")).toBe(0);
});

test("a card answered from the bell reads its conversation and the unread answer notice beside it, and a later message counts again", async () => {
	say("ch:9105", "먼저 표를 만들었어요", { session: "ch:9105" });
	say("ch:9105", ASK("표 실험 · 올릴까요?"), { session: "ch:9105" });
	expect(unreadOf("ch:9105")).toBe(2);
	const r = await answerDecision(one("ch:9105", "decision").id, { n: 1 }, async () => {});
	expect(r.status).toBe(200);
	expect(unreadOf("ch:9105")).toBe(0);
	expect(unread("ch:9105")).toEqual([]);
	say("ch:9105", "올렸어요", { session: "ch:9105" });
	expect(unreadOf("ch:9105")).toBe(1);
});

test("a card set aside with 무시 reads its conversation", () => {
	say("ch:9106", ASK("무시 실험 · 올릴까요?"), { session: "ch:9106" });
	expect(ignoreNotice(one("ch:9106", "decision").id).status).toBe(200);
	expect(unreadOf("ch:9106")).toBe(0);
});

test("a session result read in the bell reads the 작업내역 line it lives in and the session's conversation", () => {
	const ts = at();
	emit("outbox", { ts, kind: "out", source: "orchestrator", target: "worklog", text: "[done] 세션이 끝났어요", update_key: "lane:src9107" });
	const result = allNotices().find(n => n.key === "lane:src9107")!;
	expect(result).toMatchObject({ kind: "result", msg: "worklog", read: false });
	expect(unreadOf("worklog")).toBeGreaterThan(0);
	readNoticesByOwner({ ids: [result.id] });
	expect(unreadOf("worklog")).toBe(0);
});

test("a result read because its own line was on screen leaves the rest of that conversation as it was", () => {
	const first = at();
	emit("outbox", { ts: first, kind: "out", source: "orchestrator", target: "worklog", text: "[done] 먼저 끝난 세션", update_key: "lane:src9108" });
	say("worklog", "그 뒤에 온 기록");
	const before = unreadOf("worklog");
	expect(readSeenMessage("worklog", first)).toMatchObject({ ok: true, read: 1 });
	expect(unreadOf("worklog")).toBe(before - 1);
});

test("a question closed because its time was up leaves the conversation unread: the owner has not seen it", () => {
	say("ch:9109", ASK("기한이 지나는 질문 · 올릴까요?"), { session: "ch:9109" });
	const before = unreadOf("ch:9109");
	expect(settleExpiredQuestions("9999-12-31T00:00:00.000Z")).toBe(1);
	expect(unreadOf("ch:9109")).toBe(before);
	expect(unreadCount()).toBe(0);
});
