import { expect, test } from "bun:test";
import { createPrompts } from "./prompts.ts";

// A turn the gateway started with no owner message waiting on it (a lane report, a watch with no channel) names no target. Its final
// answer still reaches the owner in the session's home conversation (2026-11-30 06:18Z: the orchestrator's own [ask] "시험 A 메일 · 어떻게
// 보낼까요?" at the end of a lane report turn went nowhere, and the owner was never asked).
function setup() {
	const posts: { target: string; text: string; replyTo?: string }[] = [];
	const logs: string[] = [];
	const q = createPrompts({
		deliver: () => {},
		steer: () => true,
		working: () => false,
		note: (_t, _r, text) => "[note] " + text,
		isNote: text => text.startsWith("[note]"),
		post: async (target, text, replyTo) => (posts.push({ target, text, replyTo }), { delivered: true }),
		clearProgress: () => {},
		persist: () => {},
		log: (line: string) => void logs.push(line),
		answered: [],
		recent: () => [],
	} as never);
	const reportTurn = (text: string, answer: string) => {
		q.deliver(text);
		q.onPrompt(text);
		q.onAnswer(answer);
	};
	return { posts, logs, reportTurn };
}

const DONE_REPORT = "[dotz inbox] 세션 보고 1건 (일상 진행은 report.md와 지금 도는 것 줄에만 있어요):\n- lane dotz-internal-p13 status=done (full: /tmp/report.md)\n[done] P13이 끝났어요.";
const ASK_REPORT = "[dotz inbox] 세션 보고 1건 (일상 진행은 report.md와 지금 도는 것 줄에만 있어요):\n- lane pv-1 status=ask (full: /tmp/report.md)\n[ask] 긴 글이 없어요.\n\n결정: 글을 줄 수 있나요?\n**1) 줘요**\n**2) 없어요**";
const OWN_ASK = "[ask] 회사망 dotz 시험 A 빌드가 끝났어요.\n\n결정: 시험 A 메일 · 어떻게 보낼까요?\n**1) 세 통으로 나눠 보내기**\n**2) 한 통으로 보내기**\n**3) 보내지 않기**";

test("the orchestrator's own [ask] at the end of a lane report turn is posted once to its home conversation", () => {
	const { posts, logs, reportTurn } = setup();
	reportTurn(DONE_REPORT, OWN_ASK);
	expect(posts).toEqual([{ target: "web", text: OWN_ASK, replyTo: undefined }]);
	expect(logs.some(l => l.includes("no one waits on"))).toBe(true);
});

test("\"-\" and an empty answer of such a turn post nothing", () => {
	const { posts, reportTurn } = setup();
	reportTurn(DONE_REPORT, "-");
	reportTurn(DONE_REPORT, "");
	expect(posts).toEqual([]);
});

test("a turn that heard a session's [ask] posts no reworded question of its own, but a plain note goes out", () => {
	const { posts, logs, reportTurn } = setup();
	reportTurn(ASK_REPORT, "[ask] 형 글이 없대요.\n\n결정: 글을 줄 수 있나요?\n**1) 주소를 줘요**\n**2) 없어요**");
	expect(posts).toEqual([]);
	expect(logs.some(l => l.includes("repeats the session's open question"))).toBe(true);
	reportTurn(ASK_REPORT, "세션에 긴 글 관련 질문이 올라갔어요.");
	expect(posts.map(p => p.text)).toEqual(["세션에 긴 글 관련 질문이 올라갔어요."]);
});
