import { expect, test } from "bun:test";
import { isSilent, leaksHandoff, normalizeOwnerProse, stripHandoff } from "./tone.ts";

test("stripHandoff drops a leading handoff paragraph, keeps For you when nothing else is left, leaves other text alone", () => {
	expect(stripHandoff("Ask: fix it - wanted: fixed. For you: done. Now: none. Next: none.\n\n[done] 고쳤어요.\n- 근거")).toBe("[done] 고쳤어요.\n- 근거");
	expect(stripHandoff("Ask: a - wanted: b.\nFor you: 3/4 끝났어요. Now: 확인. Next: 커밋.")).toBe("3/4 끝났어요.");
	expect(stripHandoff("Ask: 이건 그냥 질문이에요\n\n다음 줄")).toBe("Ask: 이건 그냥 질문이에요\n\n다음 줄");
	expect(stripHandoff("[done] 끝\n\nAsk: x For you: y")).toBe("[done] 끝\n\nAsk: x For you: y");
});

test("leaksHandoff needs For you, Now and Next together, so ordinary text and the owner's For <bot> line pass", () => {
	expect(leaksHandoff("[done] 끝\n\nFor you: 요약. Now: 없음. Next: 없음.")).toBe(true);
	expect(leaksHandoff("[done] 끝\n- 근거: 테스트\nFor dotz: 재시작이 필요해요")).toBe(false);
	expect(leaksHandoff("Now: 확인. Next: 커밋.")).toBe(false);
});

test("isSilent: a lone \"-\" or a short meta note ending in a standalone \"-\" is a no-op; real answers with dashes are not", () => {
	for (const t of ["-", "  -\n", "Already posted. -", "Already posted.\n-", "이미 올렸어요. -"]) expect(isSilent(t)).toBe(true);
	for (const t of [
		"- first item\n- second item",
		"- first item\n- second item\n-",
		"The build is green - foo",
		"이걸로 보낼까요? -",
		"[done] Deployed the fix. -",
		"[file] report.pdf\n-",
		"> 받는이: a\n-",
		"Pick one:\n1) yes\n2) no\n-",
		"First paragraph.\n\nSecond paragraph. -",
		`${"x".repeat(200)} -`,
		"plain answer",
		"",
	])
		expect(isSilent(t)).toBe(false);
});

test("normalizeOwnerProse rewrites pass/0 fail for ko and converts bare ISO UTC timestamps while preserving fences, inline code, and URLs", () => {
	const input = [
		"결과: 30 pass, 0 fail · 시각 2026-11-05T09:30:00Z",
		"인라인 `30 pass, 0 fail` `2026-11-05T09:30:00Z` 및 https://example.com/log?at=2026-11-05T09:30:00Z",
		"```",
		"30 pass, 0 fail at 2026-11-05T09:30:00Z",
		"```",
	].join("\n");
	const out = normalizeOwnerProse(input, { language: "ko", timeZone: "Asia/Seoul" });
	const lines = out.split("\n");
	expect(lines[0]).toBe("결과: 테스트 30개 통과 · 시각 2026-11-05 18:30");
	expect(lines[1]).toBe("인라인 `30 pass, 0 fail` `2026-11-05T09:30:00Z` 및 https://example.com/log?at=2026-11-05T09:30:00Z");
	expect(lines[3]).toBe("30 pass, 0 fail at 2026-11-05T09:30:00Z");

	const enOut = normalizeOwnerProse("Result: 12 pass, 0 fail at 2026-11-05T09:30:00Z", { language: "en", timeZone: "Asia/Seoul" });
	expect(enOut).toBe("Result: 12 pass, 0 fail at 2026-11-05 18:30");
});
