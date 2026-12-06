import { describe, expect, test } from "bun:test";
import { checkBrief } from "./lanegates.ts";

describe("checkBrief", () => {
	test("rejects empty, oversized, or done-condition-less briefs", () => {
		expect(checkBrief("   ")).toBe("brief is empty");
		expect(checkBrief("x".repeat(8001))).toContain("max 8000");
		expect(checkBrief("Fix hub/routes.ts timeout.")).toContain("Done when:");
	});

	test("red: rejects briefs mentioning multi-surface paths without Surfaces or peer surfaces", () => {
		const cases: [string, string][] = [
			["web/js/36-shell.js 터미널 패딩을 고쳐요.\nDone when: bun test passes", "web UI/CSS"],
			["web/css/07-chat.css 모바일 레이아웃을 고쳐요.\nDone when: bun test passes", "web UI/CSS"],
			["hub/orchestrator.ts 프롬프트를 손봐요.\nDone when: bun test passes", "orchestrator/conv"],
			["hub/convsessions.ts 라우팅을 고쳐요.\nDone when: bun test passes", "orchestrator/conv"],
			["hub/mail-sync.ts 재시도 로직을 고쳐요.\nDone when: bun test passes", "mail"],
			["features/webmail-no-api/sync.ts 파서를 고쳐요.\nDone when: bun test passes", "mail"],
			["web/js/03-screens.js 수정.\nSurfaces:\nDone when: bun test passes", "web UI/CSS"],
		];
		for (const [brief, expected] of cases) {
			const res = checkBrief(brief);
			expect(res).toBeString();
			expect(res!).not.toContain("\n");
			expect(res!).toContain(expected);
			expect(res!).toContain("Surfaces:");
		}
	});

	test("green: accepts briefs with an explicit Surfaces or 표면 line", () => {
		const ok = [
			"web/css/07-chat.css 레이아웃을 고쳐요.\nSurfaces: 모바일(390), 데스크톱(1280)\nDone when: bun test passes",
			"web/js/36-shell.js 터미널 시트를 고쳐요.\n표면: 390 모바일, 1280 데스크톱\nDone when: bun test passes",
			"hub/orchestrator-parts.ts와 hub/convsessions.ts를 정리해요.\n- **표면:** 메인 채팅, 프로젝트 채널\nDone when: bun test passes",
			"hub/mail-sync.ts를 고쳐요.\n- Surfaces: 내부 메일함, 외부 발신\nDone when: bun test passes",
		];
		for (const brief of ok) expect(checkBrief(brief)).toBeUndefined();
	});

	test("green: accepts briefs that explicitly name both peer surfaces", () => {
		const ok = [
			"web/css/10-conversations.css를 모바일과 데스크톱 모두 깨지지 않게 고쳐요.\nDone when: bun test passes",
			"web/js/03-screens.js를 390과 1280 뷰포트에서 맞춰요.\nDone when: bun test passes",
			"hub/orchestrator.ts 규칙을 메인과 프로젝트 채널 모두에 적용해요.\nDone when: bun test passes",
			"hub/convsessions.ts 변경을 main과 conv 세션 양쪽에 맞춰요.\nDone when: bun test passes",
			"hub/mail.ts 동작을 내부/외부 메일 경로 모두 확인해요.\nDone when: bun test passes",
			"web/css/20-mail-box.css를 mobile과 desktop에서 정렬해요.\nDone when: bun test passes",
		];
		for (const brief of ok) expect(checkBrief(brief)).toBeUndefined();
	});

	test("green: passes briefs on unrelated paths or prose without multi-surface paths", () => {
		const ok = [
			"Polish the theme.\nDone when: owner approves",
			"Build it.\nDone when: tests pass",
			"Fix timeout in hub/routes.ts and send an email summary.\nDone when: bun test hub/routes.test.ts",
			"Update hub/lanegates.ts validation.\nDone when: bun test hub/lanegates.test.ts",
		];
		for (const brief of ok) expect(checkBrief(brief)).toBeUndefined();
	});
});
