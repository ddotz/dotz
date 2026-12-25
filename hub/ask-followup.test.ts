import { afterAll, beforeEach, expect, test } from "bun:test";
import { createAskFollowup, isCardRelevant } from "./ask-followup.ts";
import { emit } from "./events.ts";
import { flush, intake, sendWeb } from "./intake.ts";
import { allNotices, resetNoticesForTest } from "./notices.ts";
import { queue } from "./outbound.ts";

process.env.DOTZ_NO_ORCHESTRATOR = "1";
afterAll(() => void delete process.env.DOTZ_NO_ORCHESTRATOR);

const TITLE = "그쪽 방식 중 무엇을 dotz에 가져올까요?";
const ask = () => emit("outbox", { ts: new Date(new Date().getTime() - 30 * 60_000).toISOString(), kind: "out", source: "orchestrator", target: "web", text: `[ask] ${TITLE}\n결정: ${TITLE}\n**1) 셋 다 가져오기**\n**2) 분리와 창 순서만**\n**3) 그대로 두기**` });
const open = () => allNotices().filter(n => n.kind === "decision" && n.title === TITLE && n.decision?.state === "open");
const followUps = () => queue.queued().filter(p => p.text.startsWith("[dotz gateway]") && p.text.includes(TITLE));

async function ownerTurn(answer: string): Promise<void> {
	await sendWeb({ channel: "web", text: "return으로 열기만 반영하자", mode: "default", login: "local" });
	flush("web");
	const p = queue.queued().at(-1)!;
	expect(p.text).toContain(TITLE);
	queue.onPrompt(p.text);
	queue.onAnswer(answer);
	queue.settleTurn();
}

beforeEach(() => {
	resetNoticesForTest();
	ask();
});

test("a free-text answer whose turn closes no listed question gets one follow-up turn, and only the bot closes the question", async () => {
	queue.settleTurn();
	expect(followUps()).toHaveLength(0);
	await ownerTurn("반영했어요.");
	expect(followUps()).toHaveLength(1);
	queue.settleTurn();
	expect(followUps()).toHaveLength(1);
	queue.onPrompt(followUps()[0].text);
	queue.onAnswer("-");
	queue.settleTurn();
	expect(followUps()).toHaveLength(0);
	expect(open()).toHaveLength(1);
});

test("a turn that closes the question with a <resolves> line gets no follow-up", async () => {
	await ownerTurn("반영했어요.\n<resolves>무엇을 dotz에 가져올까요</resolves>");
	expect(open()).toHaveLength(0);
	expect(followUps()).toHaveLength(0);
});

test("an unrelated new topic message does not trigger a wasteful follow-up turn", async () => {
	await sendWeb({ channel: "web", text: "내일 오후 3시에 서울역 미팅 일정 등록하고 관련 메일 찾아줘", mode: "default", login: "local" });
	flush("web");
	const p = queue.queued().at(-1)!;
	queue.onPrompt(p.text);
	queue.onAnswer("일정 등록하고 메일을 확인했어요.");
	queue.settleTurn();
	expect(followUps()).toHaveLength(0);
	expect(open()).toHaveLength(1);
});

test("relevance gate recognizes numbers, option labels, subject keywords and skips unrelated questions", () => {
	const card = { title: TITLE };
	const labels = ["1) 셋 다 가져오기", "2) 분리와 창 순서만", "3) 그대로 두기"];
	expect(isCardRelevant("2번으로 진행해줘", card, labels)).toBe(true);
	expect(isCardRelevant("분리와 창 순서로 해보자, 나머지는 나중에 볼게", card, labels)).toBe(true);
	expect(isCardRelevant("dotz에 가져오는 건 이번 주 안으로 끝내자", card, labels)).toBe(true);
	expect(isCardRelevant("오늘 날씨 어때?", card, labels)).toBe(false);
	expect(isCardRelevant("오늘 날씨", card, labels)).toBe(false);
	expect(isCardRelevant("점심 메뉴 추천", card, labels)).toBe(false);
	expect(isCardRelevant("내일 일정 정리해줘", card, labels)).toBe(false);
	expect(isCardRelevant("이번 주 법인카드 영수증 정리해서 엑셀로 만들어줘", card, labels)).toBe(false);
	for (const ack of ["고마워", "고마워요", "감사", "감사합니다", "알겠어", "알겠어요", "확인", "확인했어", "ㅇㅇ", "ok", "OK!", "thanks", "thx"]) {
		expect(isCardRelevant(ack, card, labels)).toBe(false);
	}
});

test("per-(cardId, msgId) dedup prevents firing duplicate follow-up turns for the same message", () => {
	let waiting = ["m-1"];
	const fired: string[][] = [];
	const af = createAskFollowup({
		untouched: listed => [...listed],
		waiting: () => waiting,
		followUp: (_k, _t, titles) => {
			fired.push(titles);
			return `followup:${titles.join(",")}`;
		},
		judging: () => {},
		keptOpen: () => {},
		log: () => {},
	});
	const listed = [{ id: "card-1", title: TITLE, updated: "2026-12-14T00:00:00Z" }];
	af.asked("web", { key: "main", refs: ["m-1"], listed, said: { ts: "t1", text: "2번으로 해줘" } });
	waiting = [];
	af.turnEnded("main");
	expect(fired).toHaveLength(1);

	waiting = ["m-1"];
	af.asked("web", { key: "main", refs: ["m-1"], listed, said: { ts: "t1", text: "2번으로 해줘" } });
	waiting = [];
	af.turnEnded("main");
	expect(fired).toHaveLength(1);
});

test("a structured card button pick on a multi-card [ask] does not trigger openQuestionsLeft follow-up turns for sibling cards", () => {
	const SIBLING = "남은 형제 카드 질문도 처리할까요?";
	emit("outbox", { ts: new Date(new Date().getTime() - 20 * 60_000).toISOString(), kind: "out", source: "orchestrator", target: "web", text: `[ask] ${SIBLING}\n결정: ${SIBLING}\n**1) 지금 처리**\n**2) 나중에**` });
	const firstCard = open()[0]!;
	const pickEvent = {
		ts: new Date().toISOString(),
		kind: "message",
		source: "web",
		channel: "web",
		author: "owner",
		text: `결정 답: ${TITLE} → 2) 분리와 창 순서만`,
		decision: firstCard.id,
		picks: [{ q: TITLE, n: 2, label: "분리와 창 순서만" }],
	};
	emit("inbox", pickEvent);
	intake(pickEvent, "web", "");
	flush("web");
	const p = queue.queued().at(-1)!;
	expect(p.text).not.toContain(SIBLING);
	queue.onPrompt(p.text);
	queue.onAnswer("2번 선택을 반영했어요.");
	queue.settleTurn();
	expect(queue.queued().filter(q => q.text.startsWith("[dotz gateway]"))).toHaveLength(0);
	expect(allNotices().filter(n => n.kind === "decision" && n.title === SIBLING && n.decision?.state === "open")).toHaveLength(1);
});

test("overwriting pending/following or calling forget settles every prior entry so judging is never stranded", () => {
	let waiting = ["m-1", "m-2"];
	const settled: { ids: string[]; at: string }[] = [];
	const af = createAskFollowup({
		untouched: listed => [...listed],
		waiting: () => waiting,
		followUp: (_k, _t, titles) => `fu:${titles.join(",")}`,
		judging: () => {},
		keptOpen: (listed, at) => settled.push({ ids: listed.map(q => q.id), at }),
		log: () => {},
	});
	const c1 = [{ id: "c1", title: "첫째 질문", updated: "u1" }];
	const c2 = [{ id: "c2", title: "둘째 질문", updated: "u2" }];
	af.asked("web", { key: "main", refs: ["m-1"], listed: c1, said: { ts: "t1", text: "1번으로" } });
	af.asked("web", { key: "main", refs: ["m-2"], listed: c2, said: { ts: "t2", text: "2번으로" } });
	expect(settled).toEqual([{ ids: ["c1"], at: "t1" }]);
	waiting = [];
	af.turnEnded("main");
	waiting = ["m-3"];
	af.asked("web", { key: "main", refs: ["m-3"], listed: c1, said: { ts: "t3", text: "1번으로" } });
	af.forget("web");
	expect(settled).toEqual([
		{ ids: ["c1"], at: "t1" },
		{ ids: ["c1"], at: "t3" },
		{ ids: ["c2"], at: "t2" },
	]);
});
