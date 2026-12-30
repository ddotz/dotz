// The user's 금지 낱말 목록 on a turn's final answer, at the prompt queue (hub/prompts.ts): an answer with a listed word is held and its
// session gets the note as that request's next prompt; the rewritten answer is the one posted, to the original target and reply id.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerReview, nonCodingAnswerNote } from "./answer-words.ts";
import { createOrchEvents } from "./orch-events.ts";
import { createOrchState } from "./orch-state.ts";
import type { AgentEvent, AgentProcess } from "./runtime/types.ts";
import { createPrompts, type Pending, type PromptDeps, type Reply } from "./prompts.ts";
import { wordsFile } from "./word-ban.ts";

const HIT = "zxqword";
const REQUEST: Reply = { target: "web", replyTo: "m1", owner: true };
let NOTE = "";

beforeAll(() => {
	mkdirSync(join(wordsFile(), ".."), { recursive: true });
	writeFileSync(wordsFile(), JSON.stringify({ words: [{ word: HIT }, { word: "autoold", use: "autonew" }] }));
	NOTE = answerReview(() => true)(HIT)!;
});
afterAll(() => rmSync(wordsFile(), { force: true }));

test("answerReview skips bounce when autoReplaceBanned resolves all banned words", () => {
	expect(answerReview(() => true)("answer with autoold inside")).toBeUndefined();
});

function setup() {
	const state = { working: false, keepalive: false, canTake: true, delivered: [] as { text: string; owner?: boolean }[], posts: [] as { target: string; text: string; replyTo?: string }[], saved: [] as Pending[][] };
	const deps = {
		deliver: (text: string, owner?: boolean) => void state.delivered.push({ text, owner }),
		steer: () => true,
		working: () => state.working,
		keepalive: () => state.keepalive,
		note: (_t: string, _r: string | undefined, text: string) => `[note] ${text}`,
		isNote: (text: string) => text.startsWith("[note]"),
		post: async (target: string, text: string, replyTo?: string) => (state.posts.push({ target, text, replyTo }), { delivered: true }),
		review: answerReview(() => state.canTake),
		clearProgress: () => {},
		persist: (open: Pending[]) => void state.saved.push(open),
		log: () => {},
	} as PromptDeps;
	const q = createPrompts(deps);
	// The user's message starts a turn.
	const startTurn = (text = "question", reply: Reply = REQUEST) => {
		q.deliver(text, reply);
		state.working = true;
		q.onPrompt(text);
	};
	// The turn's run goes idle, as the orchestrator's idle handler reports it.
	const idle = () => {
		state.working = false;
		q.settleTurn();
	};
	const posted = async () => (await Promise.resolve(), state.posts.map(p => [p.target, p.text, p.replyTo]));
	const notes = () => state.delivered.filter(d => d.text === NOTE);
	return { q, state, startTurn, idle, posted, notes };
}

const FIRST = `first answer with ${HIT} in it`;

test("order (i): the note is taken inside the same run and a second stop follows: one answer, the rewritten one, to the original target and reply id", async () => {
	const t = setup();
	t.startTurn();
	t.q.onAnswer(FIRST);
	expect(await t.posted()).toEqual([]);
	expect(t.notes()).toEqual([{ text: NOTE, owner: false }]);

	// The runtime takes the note in the run that is still going, and the model stops again.
	expect(t.q.onPrompt(NOTE)).toBe(false);
	t.q.onAnswer("rewritten answer");
	expect(await t.posted()).toEqual([["web", "rewritten answer", "m1"]]);

	t.idle();
	expect(await t.posted()).toEqual([["web", "rewritten answer", "m1"]]);
	expect(t.q.isAnswered("m1")).toBe(true);
});

test("order (ii): the run goes idle first and the note runs as its own turn: one answer, the rewritten one, to the original target and reply id", async () => {
	const t = setup();
	t.startTurn();
	t.q.onAnswer(FIRST);
	t.idle();
	// The idle turn-end must not post the held text through its last-text net.
	expect(await t.posted()).toEqual([]);

	t.state.working = true;
	t.q.onPrompt(NOTE);
	t.q.onAnswer("rewritten answer");
	t.idle();
	expect(await t.posted()).toEqual([["web", "rewritten answer", "m1"]]);
	expect(t.q.isAnswered("m1")).toBe(true);
});

test("the note is a gateway note: not an owner prompt, and the open list holds the one request, not a second", () => {
	const t = setup();
	t.startTurn();
	t.q.onAnswer(FIRST);
	expect(t.state.delivered.at(-1)).toEqual({ text: NOTE, owner: false });
	const open = t.state.saved.at(-1)!;
	expect(open.map(p => [p.target, p.replyTo])).toEqual([["web", "m1"]]);
});

test("the rewrite turn writes nothing: the held text is delivered once as it was", async () => {
	const t = setup();
	t.startTurn();
	t.q.onAnswer(FIRST);
	t.idle();
	t.state.working = true;
	t.q.onPrompt(NOTE);
	t.idle();
	expect(await t.posted()).toEqual([["web", FIRST, "m1"]]);
	t.idle();
	expect(await t.posted()).toHaveLength(1);
});

test("the rewrite turn answers with the no-op word: the held text is delivered once as it was", async () => {
	const t = setup();
	t.startTurn();
	t.q.onAnswer(FIRST);
	t.q.onPrompt(NOTE);
	t.q.onAnswer("-");
	t.idle();
	expect(await t.posted()).toEqual([["web", FIRST, "m1"]]);
});

test("the session cannot take the note (stopped, starting, paused): the held text is delivered at once", async () => {
	const t = setup();
	t.startTurn();
	t.state.canTake = false;
	t.q.onAnswer(FIRST);
	expect(await t.posted()).toEqual([["web", FIRST, "m1"]]);
	expect(t.notes()).toEqual([]);
});

test("a second hit in the rewrite is delivered as it is: no loop, one note in all", async () => {
	const t = setup();
	t.startTurn();
	t.q.onAnswer(`first ${HIT}`);
	t.q.onPrompt(NOTE);
	t.q.onAnswer(`second ${HIT}`);
	expect(await t.posted()).toEqual([["web", `second ${HIT}`, "m1"]]);
	expect(t.notes()).toHaveLength(1);
});

test("a clean answer is not held", async () => {
	const t = setup();
	t.startTurn();
	t.q.onAnswer("fine answer");
	expect(await t.posted()).toEqual([["web", "fine answer", "m1"]]);
	expect(t.notes()).toEqual([]);
});

test("[later], the no-op answer, a keepalive and a turn that answers no request are not checked", async () => {
	const t = setup();
	t.startTurn();
	t.q.onAnswer(`[later] ${HIT}`);
	t.q.onAnswer("-");
	expect(t.notes()).toEqual([]);

	const k = setup();
	k.startTurn();
	k.state.keepalive = true;
	k.q.onAnswer(`ok ${HIT}`);
	expect(k.notes()).toEqual([]);

	const none = setup();
	none.q.deliver("a session report");
	none.state.working = true;
	none.q.onPrompt("a session report");
	none.q.onAnswer(HIT);
	expect(none.notes()).toEqual([]);
	expect(await none.posted()).toEqual([["web", HIT, undefined]]); // posted home unchecked (6932d0b5)
});

test("an answer the turn already sent with dotz_send is not posted again, and parts held for the final answer go out with the rewrite", async () => {
	const t = setup();
	t.startTurn();
	t.q.sent("web", "already sent part");
	t.q.onAnswer(HIT);
	t.q.onPrompt(NOTE);
	t.q.onAnswer("already sent part");
	expect(await t.posted()).toEqual([]);

	const h = setup();
	h.startTurn();
	expect(h.q.holdEarly("web", "early part", "m1")).toBe(true);
	h.q.onAnswer(HIT);
	expect(await h.posted()).toEqual([]);
	h.q.onPrompt(NOTE);
	h.q.onAnswer("clean rest");
	expect(await h.posted()).toEqual([["web", "early part\n\nclean rest", "m1"]]);
});

test("a gateway restart between the hold and the rewrite replays the note and still ends with one answer", async () => {
	const t = setup();
	t.startTurn();
	t.q.onAnswer(FIRST);
	const open = t.state.saved.at(-1)!;

	for (const rewrites of [true, false]) {
		const again = setup();
		expect(again.q.replay(structuredClone(open), x => x)).toBe(1);
		expect(again.notes()).toEqual([{ text: NOTE, owner: false }]);
		again.state.working = true;
		again.q.onPrompt(NOTE);
		if (rewrites) again.q.onAnswer("rewritten answer");
		again.idle();
		expect(await again.posted()).toEqual([["web", rewrites ? "rewritten answer" : FIRST, "m1"]]);
	}
});

test("an answer to a message that joined the running turn is held the same way and is posted once, rewritten, to that message", async () => {
	const t = setup();
	t.startTurn();
	t.q.onAnswer("answer to the first");
	// The second message lands in the run after its first stop; the next stop answers it.
	expect(t.q.deliver("second message", { target: "web", replyTo: "m2", owner: true })).toBe(true);
	t.q.onPrompt("[note] second message");
	t.q.onAnswer(`answer to the second with ${HIT}`);
	expect(await t.posted()).toEqual([["web", "answer to the first", "m1"]]);
	t.q.onPrompt(NOTE);
	t.q.onAnswer("rewritten second answer");
	expect(await t.posted()).toEqual([["web", "answer to the first", "m1"], ["web", "rewritten second answer", "m2"]]);
});

test("the answer of a run a worker woke is held the same way and is posted once, rewritten, to the request that waited", async () => {
	const t = setup();
	t.startTurn("work");
	t.q.workersSpawned([{ id: "W~a.1" }]);
	t.q.onAnswer("[later]");
	t.idle();
	t.state.working = true;
	t.q.workersDone(["W~a.1"]);
	t.q.onAnswer(`result with ${HIT}`);
	expect(await t.posted()).toEqual([]);
	expect(t.notes()).toEqual([{ text: NOTE, owner: false }]);
	expect(t.state.delivered.at(-1)).toEqual({ text: NOTE, owner: false });
	t.q.onPrompt(NOTE);
	t.q.onAnswer("rewritten result");
	t.idle();
	expect(await t.posted()).toEqual([["web", "rewritten result", "m1"]]);
	expect(t.q.isAnswered("m1")).toBe(true);
});

test("the clean answer of a woken run is posted as it is, with no note", async () => {
	const t = setup();
	t.startTurn("work");
	t.q.workersSpawned([{ id: "W~a.1" }]);
	t.q.onAnswer("[later]");
	t.idle();
	t.state.working = true;
	t.q.workersDone(["W~a.1"]);
	t.q.onAnswer("clean result");
	expect(await t.posted()).toEqual([["web", "clean result", "m1"]]);
	expect(t.notes()).toEqual([]);
});

test("answerReview holds personal-data and low-limit stop asks before delivery", async () => {
	const t = setup();
	t.startTurn("checkout");
	t.q.onAnswer("배송받을 집 주소랑 전화번호 알려주세요");
	expect(await t.posted()).toEqual([]);
	expect(t.state.delivered.at(-1)?.text).toContain("dotz_auth");

	const t2 = setup();
	t2.startTurn("work");
	t2.q.onAnswer("The weekly limit is at 12%. Should I keep going or stop here?");
	expect(await t2.posted()).toEqual([]);
	expect(t2.state.delivered.at(-1)?.text).toContain("held back");
});

test("answerReview holds contradictory definitive-lowest claims with uncollected sources and zero-work question bombs, while allowing negated caveats, first-pass answers, and coding replies", async () => {
	const t1 = setup();
	t1.startTurn("bali");
	t1.q.onAnswer("결론: 리조트 A가 350만원으로 확정 최저가입니다.\n- OTA X는 403 봇 차단으로 미수집");
	expect(await t1.posted()).toEqual([]);
	expect(t1.state.delivered.at(-1)?.text).toContain("provisional verdict");

	const tNeg = setup();
	tNeg.startTurn("bali");
	tNeg.q.onAnswer("리조트 A가 현재 350만원으로 가장 저렴하지만, OTA X가 403 봇 차단으로 미수집이라 확정 최저가로 단정할 수 없어요.");
	expect(await tNeg.posted()).toHaveLength(1);

	const tBomb = setup();
	tBomb.startTurn("trip");
	tBomb.q.onAnswer("일정을 짜기 전에 먼저 아래 내용을 알려주세요:\n1. 출발 날짜는 언제인가요?\n2. 인원은 몇 명인가요?\n3. 예산은 얼마인가요?\n4. 숙소 등급은 어느 정도를 원하시나요?");
	expect(await tBomb.posted()).toEqual([]);
	expect(tBomb.state.delivered.at(-1)?.text).toContain("first-pass");

	const tFirstPass = setup();
	tFirstPass.startTurn("trip");
	tFirstPass.q.onAnswer("적용 가정(4인·2박3일)으로 1일차~3일차 추천안을 먼저 짰어요.\n출발 날짜가 다음 주 토요일 맞나요?\n렌터카로 이동하시나요?\n4성급 숙소면 괜찮나요?\n예산 120만원 내외면 될까요?");
	expect(await tFirstPass.posted()).toHaveLength(1);

	expect(
		nonCodingAnswerNote("src/parser.ts 수정 전 확인 사항:\n1. bun test 실패 원인이 타임존인가요?\n2. PR #42 기준 브랜치에서 갈까요?\n3. 기존 호환을 유지할까요?\n4. 스냅샷도 갱신할까요?"),
	).toBeUndefined();
	expect(
		nonCodingAnswerNote("src/scraper.ts에서 403 차단 시 '확정 최저가' 문구가 출력되던 버그를 고치고 bun test 통과 확인했어요."),
	).toBeUndefined();

	const tPermCard = setup();
	tPermCard.startTurn("fukuoka");
	tPermCard.q.onAnswer("추천 스타일 후보입니다.\n\n결정: 어떤 스타일로 초안을 작성할까요?\n- 1. 간결한 비즈니스 톤\n- 2. 친근한 캐주얼 톤");
	expect(await tPermCard.posted()).toHaveLength(1);

	const tPermPlain = setup();
	tPermPlain.startTurn("fukuoka");
	tPermPlain.q.onAnswer("먼저 인천-후쿠오카 항공편과 료칸 가격부터 조회해 볼까요?");
	expect(await tPermPlain.posted()).toEqual([]);
	expect(tPermPlain.state.delivered.at(-1)?.text).toContain("reversible research");

	// Lazy buck-passing without tool evidence or real blocker is held; genuine 2FA/human-only walls and irreversible booking gates pass
	const tLazy = setup();
	tLazy.startTurn("fukuoka");
	tLazy.q.onAnswer("후쿠오카 항공권은 보통 20~40만원 선이고, 정확한 실시간 요금은 스카이스캐너나 항공사 공식 홈페이지에서 직접 검색해 확인해 보시기 바랍니다.");
	expect(await tLazy.posted()).toEqual([]);
	expect(tLazy.state.delivered.at(-1)?.text).toContain("reversible public/web lookup");

	const tLazyLaw = setup();
	tLazyLaw.startTurn("lease");
	tLazyLaw.q.onAnswer("주택임대차보호법상 계약갱신청구권은 5% 상한이 적용됩니다. 자세한 조문과 최신 판례는 국가법령정보센터에서 직접 확인해 보시고, 임대인에게 의사표시를 전달하시면 됩니다.");
	expect(await tLazyLaw.posted()).toEqual([]);
	expect(tLazyLaw.state.delivered.at(-1)?.text).toContain("reversible public/web lookup");

	expect(
		nonCodingAnswerNote("리조트 A(365.7만 원) vs 리조트 B(315만 원) 비교와 메일 초안을 끝냈어요.\n\n결정: 어떤 리조트로 예약·결제를 진행할까요?\n- 1. 리조트 B 예약 진행\n- 2. 리조트 A 회신 발송"),
	).toBeUndefined();
	expect(
		nonCodingAnswerNote("예약 폼 입력까지 완료했고 결제 단계의 본인인증(SMS 2FA)만 남았어요. 열어 둔 탭에서 직접 인증을 마쳐 주세요."),
	).toBeUndefined();
	expect(
		nonCodingAnswerNote("src/auth.ts 리팩토링 방향 확인:\n\n결정: 세션 저장 방식을 바꿀까요?\n- 1. JWT 유지\n- 2. Redis 전환"),
	).toBeUndefined();
});

test("answerReview with turnFacts catches zero-tool fabricated live/math claims and 1-attempt surrender, while passing verified turns, worker wakes, explicit estimates, and coding prompts", () => {
	const fabricatedLive = `2026년 주택임대차 세제 및 주거비용 비교 결과입니다.\n\n| 항목 | 월세 (보증금 3천 / 월 85만) | 전세 (2.4억 / 대출 1.8억 4.1%) |\n|---|---|---|\n| 2년 주거비 | 2,040만 원 | 1,476만 원 |\n| 세액공제 환급 | 244.8만 원 | 180만 원 |\n| 2년 순비용 | 1,795.2만 원 | 1,296만 원 |\n\n확인 결과 2026년 기준 월세 세액공제는 총급여 8,000만 원 이하 15% 공제이며, 전세가 2년간 약 499만 원 유리합니다.`;
	const zeroTools = { tools: [], toolCalls: 0, toolErrors: 0, workerSpawned: false, promptText: "2026년 월세 vs 전세 세후 총비용 비교해 줘" };
	expect(answerReview(() => true, () => zeroTools)(fabricatedLive, "web")).toContain("no verification tool");

	// Only housekeeping todo tool (and bare "확인 결과" wording) still counts as no verification tool
	expect(
		nonCodingAnswerNote("확인 결과 현재 최저가는 28만 원입니다.", {
			tools: ["todo"],
			toolCalls: 1,
			toolErrors: 0,
			workerSpawned: false,
			promptText: "최신 항공권 최저가 확인해 줘",
		}),
	).toContain("no verification tool");

	// Zero-tool multi-amount total calculation without a table still requires calculation verification
	const mentalMath = "보증금 3,000만 원, 월세 85만 원(24개월 2,040만 원), 관리비 12만 원, 세액공제 15%를 반영하면 2년 세후 실질 총비용은 1,980만 원으로 전세가 420만 원 유리합니다.";
	expect(nonCodingAnswerNote(mentalMath, zeroTools)).toContain("no calculation tool");

	// Once real tools ran (or a worker woke the turn), the exact same verified answer passes
	expect(
		nonCodingAnswerNote(fabricatedLive, {
			tools: ["bash", "eval"],
			toolCalls: 3,
			toolErrors: 0,
			workerSpawned: false,
			promptText: "2026년 월세 vs 전세 세후 총비용 비교해 줘",
		}),
	).toBeUndefined();
	expect(
		nonCodingAnswerNote(fabricatedLive, {
			tools: [],
			toolCalls: 0,
			toolErrors: 0,
			workerSpawned: true,
			promptText: "2026년 월세 vs 전세 세후 총비용 비교해 줘",
		}),
	).toBeUndefined();

	// Explicit rough-estimate caveats pass even with 0 tools
	expect(
		nonCodingAnswerNote("기억 기준 추정치로만 말씀드리면 월세 85만 원, 보증금 3,000만 원, 대출 1.8억 연 4.1%일 때 2년 총비용 차이는 대략 수백만 원 수준이며 정확한 수치는 별도 조회 필요합니다.", zeroTools),
	).toBeUndefined();

	// Coding prompts are strictly exempt even with 0 tools and numeric tables
	expect(
		nonCodingAnswerNote(fabricatedLive, {
			tools: [],
			toolCalls: 0,
			toolErrors: 0,
			workerSpawned: false,
			promptText: "hub/pricing.ts 벤치마크 수치 표로 정리하고 PR #12 리뷰 코멘트 달아줘",
		}),
	).toBeUndefined();

	// Single failed tool call immediately giving up without pivoting is held; 2+ attempts or genuine human-only wall pass
	const surrender = "공식 사이트에 접근이 제한되어 현재 요금과 규정을 확인할 수 없습니다. 추후 다시 시도해 주세요.";
	expect(
		nonCodingAnswerNote(surrender, { tools: ["bash"], toolCalls: 1, toolErrors: 1, workerSpawned: false, promptText: "공식 요금 확인해 줘" }),
	).toContain("Only 1 tool attempt");
	expect(
		nonCodingAnswerNote(surrender, { tools: ["bash", "web_search"], toolCalls: 2, toolErrors: 2, workerSpawned: false, promptText: "공식 요금 확인해 줘" }),
	).toBeUndefined();
	expect(
		nonCodingAnswerNote("로그인 필요 및 2FA 본인인증이 걸려 있어 직접 접근할 수 없습니다. 열어 둔 탭에서 인증을 완료해 주세요.", {
			tools: ["bash"],
			toolCalls: 1,
			toolErrors: 1,
			workerSpawned: false,
			promptText: "내 계정 요금제 확인해 줘",
		}),
	).toBeUndefined();
});

test("nonCodingAnswerNote allows follow-up reformatting/summarizing and pasted-data prompts without tools while still catching live-check fabrication", () => {
	const tableAnswer = `요청하신 비교 표입니다.\n\n| 항목 | 월세 | 전세 |\n|---|---|---|\n| 보증금 | 3,000만 원 | 2.4억 |\n| 2년 비용 | 2,040만 원 | 1,476만 원 |\n| 순비용 | 1,795만 원 | 1,296만 원 |`;
	expect(
		nonCodingAnswerNote(tableAnswer, {
			tools: [],
			toolCalls: 0,
			toolErrors: 0,
			workerSpawned: false,
			promptText: "위에서 비교한 월세랑 전세 수치만 표로 다시 정리해줘",
		}),
	).toBeUndefined();

	const summaryCalc = "아까 기준 보증금 3,000만 원, 월세 85만 원(2,040만 원), 세액공제 15% 반영 시 2년 실질 총비용은 1,795만 원으로 전세가 499만 원 유리합니다.";
	expect(
		nonCodingAnswerNote(summaryCalc, {
			tools: [],
			toolCalls: 0,
			toolErrors: 0,
			workerSpawned: false,
			promptText: "아까 결과 핵심만 짧게 요약해줘",
		}),
	).toBeUndefined();

	expect(
		nonCodingAnswerNote(tableAnswer, {
			tools: [],
			toolCalls: 0,
			toolErrors: 0,
			workerSpawned: false,
			promptText: "보증금 3,000만원, 월세 85만원, 전세 2.4억, 대출금리 4.1% 비교 정리해줘",
		}),
	).toBeUndefined();

	expect(
		nonCodingAnswerNote("공식 사이트 확인 결과 현재 최저가는 28만 원입니다.", {
			tools: [],
			toolCalls: 0,
			toolErrors: 0,
			workerSpawned: false,
			promptText: "위에서 말한 항공권 다시 확인해줘",
		}),
	).toContain("no verification tool");
});

test("orch-events strips gateway wrappers from promptText, tracks agent as worker tool, and preserves pendingWorkerWake across turn_end", async () => {
	const s = createOrchState();
	const readEvents = createOrchEvents({
		opts: { key: "main", stateFile: "/tmp/s.json", source: "orchestrator", keepalive: false },
		who: "orchestrator",
		s,
		saved: () => ({}),
		save: () => {},
		compactAt: () => 999_999,
		compaction: {
			active: () => false,
			onUsage: () => {},
			limit: () => {},
			onEnd: () => {},
			port: { send: () => {}, log: () => {} },
		} as unknown as Parameters<typeof createOrchEvents>[0]["compaction"],
		stuck: { event: () => {}, begin: () => {}, ended: () => false } as unknown as Parameters<typeof createOrchEvents>[0]["stuck"],
		promptSync: { onTurnStart: () => {}, onTurnEnd: () => {}, sessionFields: () => ({}) } as unknown as Parameters<typeof createOrchEvents>[0]["promptSync"],
		recovery: {
			clearTransientTimer: () => {},
			settleChain: () => false,
			getPauseAlerted: () => false,
			setPauseAlerted: () => {},
			isResumeNote: () => false,
			getReturning: () => undefined,
			clearReturning: () => {},
			hasResumeTimer: () => false,
			clearResume: () => {},
			resetErrorState: () => {},
			limitModel: () => "",
			errorStreak: { fail: () => "go", stopped: false },
			getStreakAlerted: () => false,
			setStreakAlerted: () => {},
			handleError: () => {},
			lp: {},
		} as unknown as Parameters<typeof createOrchEvents>[0]["recovery"],
		settleRevert: () => {},
		switchInPlace: () => false,
		releaseHeld: () => {},
		armWatchdog: () => {},
		restartWhenFree: () => false,
		markError: () => {},
		clearError: () => {},
	});

	const runEvents = async (evs: AgentEvent[]) => {
		const proc = {
			events: (async function* () {
				for (const ev of evs) yield ev;
			})(),
			refreshUsage: () => {},
			abort: () => {},
		} as unknown as AgentProcess;
		s.proc = proc;
		await readEvents(proc);
	};

	const wrappedInbox = [
		"[dotz inbox] web msg=m1 from owner",
		"2026년 월세 vs 전세 세후 총비용 비교해 줘",
		"<proactive-context>",
		"Matched recipes:",
		"- deploy (hub/main.ts git commit bun test)",
		"</proactive-context>",
		"channel #dotz setup: hub/routes.ts refactor.",
		"(작업 채널 목록, 이 메시지의 채널은 아님: #dotz ch:1 (PR #12 bun test))",
		"(한국어로 답하세요)",
	].join("\n");

	await runEvents([
		{ type: "user", text: wrappedInbox },
		{ type: "turn_start" },
	]);
	expect(s.turn.promptText).toBe("2026년 월세 vs 전세 세후 총비용 비교해 줘");
	const fabricated = "보증금 3,000만 원, 월세 85만 원(2,040만 원), 관리비 12만 원, 세액공제 15%를 반영하면 2년 세후 실질 총비용은 1,980만 원으로 전세가 420만 원 유리합니다.";
	expect(nonCodingAnswerNote(fabricated, s.turn)).toContain("no calculation tool");

	await runEvents([
		{ type: "activity", row: { type: "tool_call", tool: "agent", text: "spawn" } },
		{ type: "user", text: "<system-reminder>internal check</system-reminder>" },
		{ type: "user", text: "<dotz-worker-report>worker finished</dotz-worker-report>" },
		{ type: "user", text: "<omo-hook>meta</omo-hook>" },
	]);
	expect(s.turn.workerSpawned).toBe(true);
	expect(s.turn.promptText).toBe("2026년 월세 vs 전세 세후 총비용 비교해 줘");

	await runEvents([
		{ type: "workers_done", ids: ["w-1"] },
	]);
	expect(s.turn.workerSpawned).toBe(true);
	expect(s.pendingWorkerWake).toBe(false);

	await runEvents([
		{ type: "turn_end" },
		{ type: "user", text: "[dotz inbox] web msg=m2 from owner\n다음 질문" },
		{ type: "turn_start" },
	]);
	expect(s.turn.workerSpawned).toBe(false);
	expect(s.turn.promptText).toBe("다음 질문");

	await runEvents([
		{ type: "turn_end" },
		{ type: "workers_done", ids: ["w-2"] },
	]);
	expect(s.pendingWorkerWake).toBe(true);

	await runEvents([
		{ type: "turn_start" },
	]);
	expect(s.turn.workerSpawned).toBe(true);
	expect(s.pendingWorkerWake).toBe(false);
});
