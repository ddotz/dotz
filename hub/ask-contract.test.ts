import { expect, test } from "bun:test";
import { answerReview, askSendNote } from "./answer-words.ts";
import { askFault, brokenDecisions, genericTitle, numberLedQuestion, proseAsk, unreadQuestions } from "./ask-normalize.ts";
import { HUB_TOKEN } from "./config.ts";
import { answersOption } from "./notices-rules.ts";
import { createPrompts, type Pending, type PromptDeps, type Reply } from "./prompts.ts";
import { makeRoute } from "./routes.ts";

const CARD = "결정: 백업 위치는 어디로 할까요?\n**1) 외장 디스크**\n**2) 클라우드**";

test("D5: a message that ends asking the owner in words, with no card, is a request in prose; an offer or a card is not", () => {
	for (const ask of ["어느 색이 좋은지 말해 주세요.", "배포 시각을 알려 주세요", "둘 중 하나로 정해 주세요.", "키 이름을 적어 주시면 바로 넣을게요.", "Please choose one of the two."])
		expect(proseAsk(`[done] sample-2 설정 화면을 고쳤어요.\n- web/app.ts\n${ask}\n-# 근거: 테스트 3개 통과`)).toBe(ask);
	for (const offer of ["다른 색을 원하면 말해 주세요.", "궁금한 게 있으면 알려 주세요.", "더 필요하시면 말씀해 주세요.", "If you want another color, let me know."])
		expect(proseAsk(`[done] sample-2 설정 화면을 고쳤어요.\n${offer}`)).toBeUndefined();
	expect(proseAsk(`[ask] 백업을 옮길게요.\n\n${CARD}\n\n번호로 답해 주세요.`)).toBeUndefined();
	expect(proseAsk("[done] 어느 색이 좋은지 알려 주세요.\n\n```\necho done\n```\n대신 확인: 화면 다시 읽기")).toBeUndefined();
	expect(proseAsk("[done] I've checked both options. Let me know which you'd prefer.")).toBe("I've checked both options. Let me know which you'd prefer.");
});

test("a card titled with no subject is generic; a title that names its subject is not", () => {
	for (const title of ["어떻게 할까요?", "이걸 만들까요?", "어떻게 진행할까요?", "그대로 반영할까요?", "How should I proceed?"])
		expect(genericTitle(`[ask] 정리 끝났어요.\n\n결정: ${title}\n**1) 바로 반영**\n**2) 보류**`)).toBe(title);
	for (const title of ["SSH 복구 명령을 만들까요?", "sample-2 알림 문구를 바꿀까요?", "Shall I merge the sample-2 branch?"])
		expect(genericTitle(`[ask] 정리 끝났어요.\n\n결정: ${title}\n**1) 바로 반영**\n**2) 보류**`)).toBeUndefined();
});

test("a question whose list became no card is named, and so is its fault before any other", () => {
	const text = `[ask] 정할 게 두 가지예요.\n\n배포 시각은 어느 쪽으로 할까요?\n- 오늘 밤에 바로 올려요.\n- 내일 아침에 올려요.\n\n${CARD}`;
	expect(unreadQuestions(text)).toEqual(["배포 시각은 어느 쪽으로 할까요?"]);
	expect(askFault(text)).toEqual({ kind: "unread", questions: ["배포 시각은 어느 쪽으로 할까요?"] });
	expect(unreadQuestions(`[ask] 정할 게 하나예요.\n\n${CARD}`)).toEqual([]);
	expect(unreadQuestions("[done] 원인을 찾았어요. 왜 멈췄을까요?\n- 디스크가 찼어요.\n- 로그가 커졌어요.")).toEqual([]);
	expect(askFault(`[ask] 정리 끝났어요.\n\n결정: 어떻게 할까요?\n**1) 바로 반영**\n**2) 보류**`)).toEqual({ kind: "title", title: "어떻게 할까요?" });
	expect(askFault("[run] 고치는 중이에요. 어느 쪽이 나은지 알려 주세요.")).toEqual({ kind: "prose", line: "고치는 중이에요. 어느 쪽이 나은지 알려 주세요." });
	expect(askFault(`[ask] 백업을 옮길게요.\n\n${CARD}`)).toBeUndefined();
});

test("D2: a typed message that starts with a number but asks back is a question, never the pick of that option", () => {
	for (const back of ["1. 근데 이거 왜 이렇게 되냐", "1. 근데 …냐", "2번이 뭐예요?", "1) 이건 언제 끝나나요", "1, 2 둘 다 되는지"]) expect(numberLedQuestion(back)).toBe(true);
	for (const pick of ["1", "1.", "1번", "1번으로 해 주세요", "2) 클라우드", "1. 네", "1번 좋아요", "근데 이거 왜 이래?"]) expect(numberLedQuestion(pick)).toBe(false);
});

test("D2: a typed answer that starts with a number but asks back picks no option of the open card; a plain pick still does", () => {
	const options = [{ n: 1, label: "외장 디스크" }, { n: 2, label: "클라우드" }];
	for (const back of ["1. 근데 이거 왜 이렇게 되냐", "2번이 뭐예요?"]) expect(answersOption(options, back)).toBe(false);
	for (const pick of ["1", "2번으로 해 주세요", "2) 클라우드"]) expect(answersOption(options, pick)).toBe(true);
});

test("a quoted line or a quoted wording at the end of a report asks the owner nothing", () => {
	for (const end of ["> 배포 시각을 알려 주세요", "버튼 문구를 `알려 주세요`로 바꿨어요.", "버튼 문구를 \"선택해 주세요\"로 바꿨어요", "입력창 안내를 결과를 알려 주세요로 바꿨어요"])
		expect(askFault(`[done] sample-2 설정 화면을 고쳤어요.\n${end}`)).toBeUndefined();
});

test("a question an [ask] answers itself with a list, above its card, is no unread question", () => {
	const text = `[ask] 정리했어요.\n\n무엇이 바뀌나요?\n- 화면 제목이 바뀌어요.\n- 푸시 문구가 바뀌어요.\n\n${CARD}`;
	expect(unreadQuestions(text)).toEqual([]);
	expect(askFault(text)).toBeUndefined();
});

const titleOf = (n: number): string => {
	const subject = "sample-2 알림 문구", question = " · 문구를 바꿀까요?";
	return subject + "긴".repeat(n - [...subject].length - [...question].length) + question;
};
const cardOf = (title: string, own = ""): string => `결정: ${title}\n${own ? `${own}\n` : ""}**1) 바꿔요**\n버튼 문구가 바뀌어요\n**2) 그대로 둬요**\n아무것도 안 바뀌어요`;

test("a card title over 60 characters is too long to read at a glance; 60 or fewer is not", () => {
	expect([...titleOf(61)].length).toBe(61);
	expect(askFault(`[ask] 정리했어요.\n\n${cardOf(titleOf(61))}`)).toEqual({ kind: "long", title: titleOf(61) });
	for (const n of [40, 60]) expect(askFault(`[ask] 정리했어요.\n\n${cardOf(titleOf(n))}`)).toBeUndefined();
});

test("several cards that all show only the shared lead are a fault; one line of a card's own under its head or after its options is enough", () => {
	const three = (own: string[]) => `[ask] 정할 게 세 가지예요.\n\n${["백업 위치 · 옮길까요?", "알림 시각 · 바꿀까요?", "로그 보관 · 줄일까요?"].map((t, i) => cardOf(t, own[i])).join("\n\n")}\n\n번호로 답해 주세요.`;
	expect(askFault(three([]))).toEqual({ kind: "lead", cards: 3 });
	expect(askFault(`${three([])}\n-# 근거: 테스트 3개 통과`)).toEqual({ kind: "lead", cards: 3 });
	expect(askFault(three(["디스크 92% 찼어요(어제부터)", "지금 08:00, 11-20부터", "`~/.dotz/logs` 4.1GB"]))).toBeUndefined();
	expect(askFault(three(["", "", "지금 08:00, 11-20부터"]))).toBeUndefined();
	expect(askFault(three([]).replace("아무것도 안 바뀌어요\n\n결정: 알림", "아무것도 안 바뀌어요\n지금은 08:00에 와요\n\n결정: 알림"))).toBeUndefined();
	expect(askFault(`[ask] 정할 게 하나예요.\n\n${cardOf("백업 위치 · 옮길까요?")}`)).toBeUndefined();
});

test("the shared-lead rule reads any closing line as one, including the English closing MODE asks for", () => {
	const ko = `[ask] 정할 게 세 가지예요.\n\n${["백업 위치 · 옮길까요?", "알림 시각 · 바꿀까요?", "로그 보관 · 줄일까요?"].map(t => cardOf(t)).join("\n\n")}`;
	for (const close of ["각각 번호로 골라 주세요.", "추천: 둘 다 1번이에요."]) expect(askFault(`${ko}\n\n${close}`)).toEqual({ kind: "lead", cards: 3 });
	const enCard = (t: string) => `결정: ${t}\n**1) Change it**\nThe button text changes\n**2) Leave it**\nNothing changes`;
	const en = `[ask] Three things to settle.\n\n${["Backup location · move it?", "Alert time · change it?", "Log retention · shorten it?"].map(enCard).join("\n\n")}\n\nReply with the numbers.`;
	expect(askFault(en)).toEqual({ kind: "lead", cards: 3 });
	expect(askFault(en.replace("**1) Change it**\nThe button text changes\n**2) Leave it**\nNothing changes\n\n결정: Alert", "**1) Change it**\nThe button text changes\n**2) Leave it**\nNothing changes\nThe disk is 92% full since yesterday\n\n결정: Alert"))).toBeUndefined();
});

test("a card title is counted as the owner reads it: a markdown link counts as its text, not its URL", () => {
	const shown = "PR #1234 백업 경로 정리 · 머지할까요?";
	const linked = `[PR #1234 백업 경로 정리](https://github.com/example-owner/example-repo/pull/1234) · 머지할까요?`;
	expect([...linked].length).toBeGreaterThan(60);
	expect(askFault(`[ask] 정리했어요.\n\n${cardOf(linked)}`)).toBeUndefined();
	const longLinked = `[${titleOf(61).split(" · ")[0]}](https://example.com/x) · ${titleOf(61).split(" · ")[1]}`;
	expect(askFault(`[ask] 정리했어요.\n\n${cardOf(longLinked)}`)).toEqual({ kind: "long", title: titleOf(61) });
	expect([...shown].length).toBeLessThan(60);
});

test("a label line under one card's options is that card's own line; only after the last card is it message-wide", () => {
	const labelled = (labels: string[]) => `[ask] 정할 게 두 가지예요.\n\n${["백업 위치 · 옮길까요?", "로그 보관 · 줄일까요?"].map((t, i) => `${cardOf(t)}${labels[i] ? `\n${labels[i]}` : ""}`).join("\n\n")}\n\n번호로 답해 주세요.`;
	expect(askFault(labelled(["영향: 외장 디스크가 꽂혀 있어야 해요", ""]))).toBeUndefined();
	expect(askFault(labelled(["", "주의: 지운 로그는 되돌릴 수 없어요"]))).toEqual({ kind: "lead", cards: 2 });
	expect(askFault(labelled(["", ""]))).toEqual({ kind: "lead", cards: 2 });
});

test("an English sentence that only mentions replying and numbers is not a closing line", () => {
	const enCard = (t: string, own = "") => `결정: ${t}\n**1) Change it**\nThe button text changes\n**2) Leave it**\nNothing changes${own ? `\n${own}` : ""}`;
	const two = (own: string) => `[ask] Two things to settle.\n\n${enCard("Backup location · move it?", own)}\n\n${enCard("Log retention · shorten it?")}`;
	expect(askFault(two("Pick 1 if the numbers on the disk report worry you: 92% full since Monday"))).toBeUndefined();
	expect(askFault(two(""))).toEqual({ kind: "lead", cards: 2 });
	const list = "[done] Compared both exports.\n\nWhich format should the export use?\n1. JSON with numbers as strings\n2. CSV with one row per day";
	expect(askFault(`${list}\n\nI'll reply with the numbers after the rerun.`)?.kind).toBe("unread");
	expect(askFault(`${list}\n\nI'll rerun them after lunch.`)?.kind).toBe("unread");
});

test("several values packed into one typed option go back; the same values on the card's face with 이대로 / 고칠 게 있어 pass", () => {
	const packed = "[ask] 초안을 만들었어요.\n\n결정: 신청서 · 비어 있는 칸 채우기\n**1) 지금 바로 정하기 …**\n아래 세 가지를 한 번에 답해 주세요\n- 공개일은 언제로 할지\n- 부른 사람\n- 회원 번호\n**2) 사이트에서 같이 하기**\n로그인해 주면 칸을 채워 둘게요";
	expect(askFault(packed)).toEqual({ kind: "packed", label: "지금 바로 정하기" });
	const onFace = "[ask] 비어 있는 칸이 세 개예요.\n\n결정: 남은 신청 칸 · 이 값으로 채울까요?\n- 공개일: 빈칸 → 6월 29일\n- 부른 사람: 빈칸 → 항목A\n- 회원 번호: 빈칸 → 번호A\n**1) 이대로 채워**\n세 칸을 넣어 둬요. 제출은 안 해요\n**2) 고칠 게 있어 …**\n바꿀 칸과 값을 알려 주세요";
	expect(askFault(onFace)).toBeUndefined();
	// A plain option (no typing) with a list under it says what it does, step by step: no fault.
	expect(askFault(packed.replace("지금 바로 정하기 …", "이대로 진행").replace("아래 세 가지를 한 번에 답해 주세요", "이 순서로 해요"))).toBeUndefined();
});

test("a title link with a quoted link title counts as its text, as the push shows it", () => {
	const linked = `[PR #1234 백업 경로 정리](https://github.com/example-owner/example-repo/pull/1234 "백업 경로를 한곳으로") · 머지할까요?`;
	expect([...linked].length).toBeGreaterThan(60);
	expect(askFault(`[ask] 정리했어요.\n\n${cardOf(linked)}`)).toBeUndefined();
});

test("waiting on owner OK/approval or ending with a cardless decision question is caught as proseAsk; external waits and offers are not", () => {
	for (const ask of [
		"빌드와 메일 발송은 사용자 OK를 기다리고 있어요.",
		"배포 진행 전 오너 승인을 기다리고 있어요.",
		"Waiting for your approval before deploying.",
		"로컬 사본도 지울까요?",
		"이렇게 진행할까요?",
		"Should I deploy this now?",
	]) {
		expect(proseAsk(`수정을 올렸어요.\n${ask}\n-# 근거: 테스트 통과`)).toBe(ask);
	}
	for (const ok of [
		"세션의 완료 보고를 기다리고 있어요.",
		"외부 CI 빌드 완료를 기다리고 있어요.",
		"알림에 올려 확인을 기다리고 있어요.",
		"다음 릴리스만 기다리고 있어요.",
		"정시 모니터링은 여전히 사용자 답을 기다리고 있어요.",
		"왜 실패했을까요?",
		"원하시면 바로 반영해 드릴까요?",
		"자세히 정리해 드릴까요?",
	]) {
		expect(proseAsk(`상태를 확인했어요.\n${ok}`)).toBeUndefined();
	}
});

test("orchestrator final answers without a decision card are held once by answerReview and delivered once rewritten as a card", async () => {
	const state = { delivered: [] as string[], posts: [] as { target: string; text: string; replyTo?: string }[] };
	const q = createPrompts({
		deliver: (text: string) => void state.delivered.push(text),
		steer: () => true,
		working: () => true,
		keepalive: () => false,
		note: (_t, _r, text) => text,
		isNote: () => false,
		post: async (target, text, replyTo) => (state.posts.push({ target, text, replyTo }), { delivered: true }),
		review: answerReview(() => true),
		clearProgress: () => {},
		persist: (_open: Pending[]) => {},
		log: () => {},
	} as PromptDeps);
	const req: Reply = { target: "ch:101", replyTo: "m1", owner: true };
	q.deliver("수정해 줘", req);
	q.onPrompt("수정해 줘");
	q.onAnswer("수정을 마쳤고 배포는 사용자 OK를 기다리고 있어요.");
	await Promise.resolve();
	expect(state.posts).toEqual([]);
	const note = state.delivered.at(-1)!;
	expect(note).toContain("결정:");

	q.onPrompt(note);
	const card = "[ask] 수정이 끝났어요.\n\n결정: 0.2.11 배포 · 지금 진행할까요?\n**1) 지금 진행**\n빌드 후 발송해요.\n**2) 보류**\n기다려요.";
	q.onAnswer(card);
	await Promise.resolve();
	expect(state.posts).toEqual([{ target: "ch:101", text: card, replyTo: "m1" }]);
});

test("answerReview skips ask checks on worklog and refuses bare [ask] on normal channels", () => {
	const review = answerReview(() => true);
	expect(review("수정을 마쳤고 배포는 사용자 OK를 기다리고 있어요.", "worklog")).toBeUndefined();
	expect(review("[ask] 배포할까요?", "ch:101")).toContain("결정:");
	expect(askSendNote("[ask] 카드 없는 질문이에요.")).toContain("결정:");
	expect(askSendNote("[ask] 카드 없는 질문이에요.")).toBeUndefined();
});

test("/api/send returns a cardless prose ask once, then lets the same text through on retry", async () => {
	const route = makeRoute({ busyNow: () => [], restartGateway: () => "", restartGatewayNow: () => "" });
	const send = async (text: string) => {
		const r = await route(new Request("http://127.0.0.1/api/send", { method: "POST", headers: { "x-dotz-token": HUB_TOKEN }, body: JSON.stringify({ target: "web", text, session: "main" }) }));
		return (await r!.json()) as { delivered?: boolean; reason?: string };
	};
	const text = "수정 완료됐어요. 지금 배포 진행할까요?";
	const first = await send(text);
	expect(first.delivered).toBe(false);
	expect(first.reason).toContain("결정:");
	expect((await send(text)).delivered).toBe(true);
});

test("a broken 결정: head without 2+ options is caught by askFault, answerReview and /api/send, while inline numbered options and past-tense records pass", () => {
	const review = answerReview(() => true);
	const brokenCases = [
		"검토를 마쳤어요.\n\n결정: 세션 방식(안 1 자동 갱신 / 안 2 확장 연동)과 `0.2.15` 빌드·발송 진행 여부",
		"확인했어요.\n\n결정: 브라우저 확장 로드 가능 여부 확인 결과(가능 시 브리지 구현 / 불가 시 단독 구현)",
		"결정: 세션 방식 ((1) 자동 갱신 / (2) 확장 연동)과 `0.2.15` 진행 여부",
		"결정: 지금 배포할까요?\n**1) 지금 배포**",
	];
	for (const text of brokenCases) {
		expect(brokenDecisions(text)).toHaveLength(1);
		expect(askFault(text)?.kind).toBe("broken");
		expect(review(text, "ch:101")).toContain("결정:");
	}
	const inline = "작업을 마쳤어요.\n\n결정: `0.2.15` 진행 방식 — (1) `ToolA(Shell)`까지 `bundle_deps`에 추가한 뒤 `deps=true`로 빌드·발송 / (2) 지금 커밋(`abc1234`)을 먼저 `slim` 1통으로 빌드·발송\n\n-# 근거: 테스트 10개 통과";
	expect(review(inline, "ch:101")).toBeUndefined();
	expect(review("결정: 사이드바를 유지했어요.\n- 너비 고정\n- 아이콘 교체", "ch:101")).toBeUndefined();
	expect(review("오늘 한 일이에요 — (1) 빌드 / (2) 배포 순서로 정리했어요.", "ch:101")).toBeUndefined();
	expect(askSendNote(brokenCases[0]!)).toContain("결정:");
	expect(askSendNote(brokenCases[0]!)).toBeUndefined();
});

test("cardless permission/confirmation asks and bulleted 결정 heads are caught while MODE 정한 것 lines and future offers pass", () => {
	const review = answerReview(() => true);
	for (const ask of [
		"지금 바로 배포해도 될까요?",
		"이대로 진행해도 괜찮을까요?",
		"1안으로 갈까요?",
		"먼저 실행해 볼까요?",
		"어느 쪽으로 진행하시겠어요?",
		"배포 승인 부탁드려요.",
		"진행 여부 확인 부탁드립니다.",
		"OK 주시면 바로 빌드할게요.",
		"Would you like me to deploy this now?",
		"Do you want me to proceed?",
	]) {
		expect(proseAsk(`작업을 마쳤어요.\n${ask}`)).toBe(ask);
		expect(review(`작업을 마쳤어요.\n${ask}`, "ch:101")).toContain("결정:");
	}
	for (const ok of [
		"정한 것: 0.2.15는 slim으로 먼저 내요 (바꾸려면 말해 주세요)",
		"정한 것: 캐릭터는 3x3 격자 배치 (다른 배치가 좋으면 말해 주세요)",
		"정한 것: 이 설정은 그대로 유지해요(변경하려면 알려 주세요).",
		"Decided: keep the compact layout (let me know if you prefer to change it).",
		"나중에 다시 켤 때 말씀해 주시면 기존 설정 그대로 바로 복구해 둘게요.",
	]) {
		expect(proseAsk(`작업을 마쳤어요.\n${ok}`)).toBeUndefined();
		expect(review(`작업을 마쳤어요.\n${ok}`, "ch:101")).toBeUndefined();
	}
	expect(brokenDecisions("확인했어요.\n- 결정: 세션 방식(안 1 / 안 2)")).toHaveLength(1);
	expect(review("확인했어요.\n- 결정: 세션 방식(안 1 / 안 2)", "ch:101")).toContain("결정:");
	expect(review("확인했어요.\n- 결정: 세션 방식 — (1) 자동 갱신 / (2) 확장 연동", "ch:101")).toBeUndefined();
	expect(review("확인했어요.\n- 결정: 기존 배치를 유지했어요.", "ch:101")).toBeUndefined();
});

test("loud quiet-check, handback, and unasked report turns without a decision card are held once by answerReview", async () => {
	const make = () => {
		const state = { delivered: [] as string[], posts: [] as { target: string; text: string; replyTo?: string }[], quietNotes: [] as string[] };
		const q = createPrompts({
			deliver: (text: string) => void state.delivered.push(text),
			steer: () => true,
			working: () => true,
			keepalive: () => false,
			note: (_t, _r, text) => text,
			isNote: () => false,
			post: async (target, text, replyTo) => (state.posts.push({ target, text, replyTo }), { delivered: true }),
			quietNote: (_t, text) => void state.quietNotes.push(text),
			review: answerReview(() => true),
			clearProgress: () => {},
			persist: (_open: Pending[]) => {},
			log: () => {},
		} as PromptDeps);
		return { q, state };
	};
	const card = "[ask] 확인이 필요해요.\n\n결정: 캐시 정리 · 지금 지울까요?\n**1) 지금 지우기**\n여유 공간을 확보해요.\n**2) 그대로 두기**\n지우지 않아요.";

	const qCheck = make();
	qCheck.q.deliver("정기 점검", { target: "web", quiet: true });
	qCheck.q.onPrompt("정기 점검");
	qCheck.q.onAnswer("[ask] 캐시를 지금 지울까요?");
	await Promise.resolve();
	expect(qCheck.state.posts).toEqual([]);
	expect(qCheck.state.delivered.at(-1)).toContain("결정:");
	qCheck.q.onPrompt(qCheck.state.delivered.at(-1)!);
	qCheck.q.onAnswer(card);
	await Promise.resolve();
	expect(qCheck.state.posts).toEqual([{ target: "web", text: card, replyTo: undefined }]);

	const qQuiet = make();
	qQuiet.q.deliver("정기 점검", { target: "web", quiet: true });
	qQuiet.q.onPrompt("정기 점검");
	qQuiet.q.onAnswer("이상 없어요. 필요할 때 알려 주세요.");
	await Promise.resolve();
	expect(qQuiet.state.delivered).toHaveLength(1);
	expect(qQuiet.state.quietNotes).toEqual(["이상 없어요. 필요할 때 알려 주세요."]);

	const qHandback = make();
	qHandback.q.deliver("[dotz gateway] 일을 넘긴 세션이 답했어요: 확인 완료", { target: "ch:101", replyTo: "m1", handback: true });
	qHandback.q.onPrompt("[dotz gateway] 일을 넘긴 세션이 답했어요: 확인 완료");
	qHandback.q.onAnswer("확인을 마쳤어요. 지금 바로 배포해도 될까요?");
	await Promise.resolve();
	expect(qHandback.state.posts).toEqual([]);
	expect(qHandback.state.delivered.at(-1)).toContain("결정:");
	qHandback.q.onPrompt(qHandback.state.delivered.at(-1)!);
	qHandback.q.onAnswer(card);
	await Promise.resolve();
	expect(qHandback.state.posts).toEqual([{ target: "ch:101", text: card, replyTo: "m1" }]);

	const qUnasked = make();
	qUnasked.q.deliver("[dotz inbox] 세션 보고 1건:\n- lane work status=done\n[done] 완료됐어요.");
	qUnasked.q.onPrompt("[dotz inbox] 세션 보고 1건:\n- lane work status=done\n[done] 완료됐어요.");
	qUnasked.q.onAnswer("[ask] 바로 배포할까요?");
	await Promise.resolve();
	expect(qUnasked.state.posts).toEqual([]);
	expect(qUnasked.state.delivered.at(-1)).toContain("결정:");
	qUnasked.q.onPrompt(qUnasked.state.delivered.at(-1)!);
	qUnasked.q.onAnswer(card);
	await Promise.resolve();
	expect(qUnasked.state.posts).toEqual([{ target: "web", text: card, replyTo: undefined }]);
});
