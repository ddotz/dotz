import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, truncateSync } from "node:fs";
import { now, paths } from "./config.ts";
import { emit } from "./events.ts";
import { answerDecision, JUDGING_MS, laterNotice, markJudging, resetNoticesForTest, type Notice } from "./notices.ts";
import { holds } from "./notices-decisions.ts";
import { unholdDecision } from "./notices-answers.ts";
import { flushNotices, items, reconcileStored, settleDecision } from "./notices-store.ts";

const outboxSize = existsSync(paths.outbox) ? statSync(paths.outbox).size : 0;
const inboxSize = existsSync(paths.inbox) ? statSync(paths.inbox).size : 0;
afterAll(() => {
	if (existsSync(paths.outbox)) truncateSync(paths.outbox, outboxSize);
	if (existsSync(paths.inbox)) truncateSync(paths.inbox, inboxSize);
});
let clock = Date.parse(now()) - 2 * 3_600_000;
const ts = () => new Date((clock += 1000)).toISOString();
const stored = (): Notice[] => (flushNotices(), JSON.parse(readFileSync(paths.notices, "utf8")));
const ask = () => emit("outbox", { ts: ts(), kind: "out", source: "orchestrator", target: "web", text: "[ask] 보고서를 언제 보낼까요?\n결정: 보고서를 언제 보낼까요?\n**1) 오늘**\n**2) 내일**" });
const owner = (text: string) => emit("inbox", { ts: ts(), kind: "message", source: "web", channel: "web", text });
const state = () => stored().find(n => n.kind === "decision")!.decision!;

beforeEach(resetNoticesForTest);

test("an answer by number, numbered label or label text closes it", () => {
	for (const text of ["2", "2)", "2번", "2) 내일", "내일", "내일, 부탁해요"]) {
		resetNoticesForTest();
		ask();
		owner(text);
		expect({ text, state: state().state }).toEqual({ text, state: "answered" });
	}
});

test("plain words pointing at an option's number close it", () => {
	for (const text of ["1번으로 해", "1로 하자", "2번", "ㄱㄱ 1로", "2) 그걸로 해요", "2번 부탁해요", "1이요"]) {
		resetNoticesForTest();
		ask();
		owner(text);
		expect({ text, state: state().state }).toEqual({ text, state: "answered" });
	}
});

test("another subject, even one holding a number that matches an option, leaves it open", () => {
	for (const text of ["그건 그렇고 날씨 어때?", "맥북도 재시작했어요.", "1시에 재시작했어요", "2분 뒤에 다시 해줘", "1 시간 뒤에 봐요", "2026-11-10에 보내요", "1.5배로 해줘"]) {
		resetNoticesForTest();
		ask();
		owner(text);
		expect({ text, state: state().state }).toEqual({ text, state: "open" });
	}
});

test("a number that is no option, or a label inside another sentence, leaves it open", () => {
	ask();
	owner("7");
	owner("내일 날씨 어때?");
	expect(state().state).toBe("open");
});

const reask = (q: string) => emit("outbox", { ts: ts(), kind: "out", source: "orchestrator", target: "web", text: `[ask] 근거를 붙였어요.\n결정: ${q}\n**1) 오늘**\n**2) 내일**` });
const open = () => stored().filter(n => n.decision?.state === "open").map(n => n.title);

test("a card asked again after the owner wrote back closes the earlier one", () => {
	ask();
	owner("근거와 같이 물어봐야지");
	reask("보고서를 언제 보내면 좋을까요? (근거 포함)");
	expect(open()).toEqual(["보고서를 언제 보내면 좋을까요? (근거 포함)"]);
});

test("a second question the owner has not written after leaves the first one open", () => {
	ask();
	reask("회의는 언제 할까요?");
	expect(open().length).toBe(2);
});

const first = () => stored().find(n => n.title === "보고서를 언제 보낼까요?")!;

test("the cards one reply brings after the owner wrote stay open together, and the card it replaces closes as done", () => {
	ask();
	owner("근거와 같이 물어봐야지");
	reask("보고서를 언제 보내면 좋을까요? (근거 포함)");
	reask("받는 사람도 바꿀까요?");
	expect(open()).toEqual(["보고서를 언제 보내면 좋을까요? (근거 포함)", "받는 사람도 바꿀까요?"]);
	expect(first().decision).toMatchObject({ state: "answered", resolved: true, closed_how: "done" });
});

test("a card put off until later stays open when a new card comes after the owner wrote", () => {
	ask();
	expect(laterNotice(first().id, { for: "hour" }).status).toBe(200);
	owner("근거와 같이 물어봐야지");
	reask("회의는 언제 할까요?");
	expect(open()).toEqual(["보고서를 언제 보낼까요?", "회의는 언제 할까요?"]);
});

test("a card being judged that a new card replaces drops its judging line", () => {
	ask();
	const card = first();
	markJudging([{ id: card.id, title: card.title, updated: card.updated }], { ts: ts(), text: "근거와 같이 물어봐야지" });
	expect(first().decision!.judging).toBeDefined();
	owner("근거와 같이 물어봐야지");
	reask("보고서를 언제 보내면 좋을까요? (근거 포함)");
	expect(first().decision!.state).toBe("answered");
	expect(first().decision!.judging).toBeUndefined();
});

test("the same question asked again after the owner wrote is the same card counted again, not a card closing it", () => {
	ask();
	owner("음");
	clock += 31 * 60_000;
	ask();
	expect(open()).toEqual(["보고서를 언제 보낼까요?"]);
	expect(first().decision!.asked?.n).toBe(2);
});

test("a gateway card stays open when the owner wrote back and another producer's card follows; the orchestrator's own earlier card still closes", () => {
	emit("outbox", { ts: ts(), kind: "out", source: "gateway", target: "alert", text: "[ask] 디스크가 부족해요\n결정: 디스크 공간 · 정리할까요?\n**1) 정리해요**\n**2) 두기**", card_ids: ["disk:low"] });
	ask();
	owner("다른 얘기예요");
	emit("inbox", { ts: ts(), kind: "message", source: "web", channel: "web:alert", text: "다른 얘기예요" });
	reask("보고서를 언제 보내면 좋을까요? (근거 포함)");
	emit("outbox", { ts: ts(), kind: "out", source: "orchestrator", target: "web:alert", text: "[ask] 확인해 주세요\n결정: 적용할까요?\n**1) 적용**\n**2) 그대로 둬요**" });
	expect(open().sort()).toEqual(["보고서를 언제 보내면 좋을까요? (근거 포함)", "디스크 공간 · 정리할까요?", "적용할까요?"].sort());
});

test("typed words answer the newest question only: an older card with the same option number stays open, and two cards of one message both close", () => {
	const post = (text: string) => emit("outbox", { ts: ts(), kind: "out", source: "orchestrator", target: "web", text });
	const one = (q: string) => `[ask] ${q}\n결정: ${q}\n**1) 진행**\n**2) 보류**`;
	post(one("항목A를 진행할까요?"));
	post(one("항목B를 진행할까요?"));
	owner("1");
	const states = () => Object.fromEntries(stored().filter(n => n.kind === "decision").map(n => [n.title, n.decision!.state]));
	expect(states()).toEqual({ "항목A를 진행할까요?": "open", "항목B를 진행할까요?": "answered" });
	owner("1");
	expect(states()).toEqual({ "항목A를 진행할까요?": "answered", "항목B를 진행할까요?": "answered" });
	resetNoticesForTest();
	post("[ask] 둘을 정해 주세요.\n\n**1) 결정: 항목C를 진행할까요?**\n- **1) 진행**: 바로 해요.\n- **2) 보류**: 둬요.\n\n**2) 결정: 항목D를 진행할까요?**\n- **1) 진행**: 바로 해요.\n- **2) 보류**: 둬요.");
	owner("1");
	expect(Object.values(states())).toEqual(["answered", "answered"]);
});

test("multi-block and fallback picks without decision id scope to reply_to and pick titles without closing older unrelated cards", () => {
	const post = (text: string) => {
		const at = ts();
		emit("outbox", { ts: at, kind: "out", source: "orchestrator", target: "web", text });
		return at;
	};
	const one = (q: string) => `[ask] ${q}\n결정: ${q}\n**1) 진행**\n**2) 보류**`;
	post(one("오래된 무관한 질문할까요?"));
	const atNew = post("[ask] 둘을 정해 주세요.\n\n결정: 새 질문 A?\n**1) 진행**\n**2) 보류**\n\n결정: 새 질문 B?\n**1) 진행**\n**2) 보류**");
	emit("inbox", {
		ts: ts(),
		kind: "message",
		source: "web",
		channel: "web",
		text: "결정 답: 1) 진행 · 2) 보류",
		reply_to: atNew,
		picks: [
			{ q: "새 질문 A?", n: 1, label: "진행" },
			{ q: "새 질문 B?", n: 2, label: "보류" },
		],
	});
	const states = () => Object.fromEntries(stored().filter(n => n.kind === "decision").map(n => [n.title, n.decision!.state]));
	expect(states()).toEqual({ "오래된 무관한 질문할까요?": "open", "새 질문 A?": "answered", "새 질문 B?": "answered" });

	resetNoticesForTest();
	post(one("예전 카드할까요?"));
	post(one("최신 카드할까요?"));
	emit("inbox", {
		ts: ts(),
		kind: "message",
		source: "web",
		channel: "web",
		text: "1) 진행",
		picks: [{ q: "최신 카드할까요?", n: 1, label: "진행" }],
	});
	expect(states()).toEqual({ "예전 카드할까요?": "open", "최신 카드할까요?": "answered" });
});

test("settleDecision cancels a pending 5s hold timer and reconcileStored clears stale persisted judging", async () => {
	ask();
	const c = first();
	const res = await answerDecision(c.id, { n: 1, hold: true }, async () => {});
	expect(res.status).toBe(200);
	expect(holds.by.has(c.id)).toBe(true);
	settleDecision(c, "", ts(), true);
	expect(holds.by.has(c.id)).toBe(false);
	expect(unholdDecision(c.id).status).toBe(409);

	resetNoticesForTest();
	ask();
	const stale = items.find(n => n.kind === "decision")!;
	const oldAt = new Date(Date.parse(now()) - JUDGING_MS - 60_000).toISOString();
	stale.decision!.judging = { at: oldAt, text: "오래된 확인 중" };
	reconcileStored();
	expect(stale.decision!.judging).toBeUndefined();
	expect(stale.decision!.kept_open).toEqual({ at: oldAt });
});
