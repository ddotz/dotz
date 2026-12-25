import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpace } from "./spaces.ts";
import { gatherSpaceContext } from "./spaces-context.ts";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-spaces-context-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("gatherSpaceContext collects related spaces, ledger items, and recent messages within maxChars", () => {
	createSpace(dir, {
		id: "osaka-trip",
		title: "오사카 여행 일정",
		description: "항공권과 숙소 예약 정리",
		html: "<html><head></head><body>ok</body></html>",
	});
	createSpace(dir, {
		id: "tax-prep",
		title: "종합소득세 준비",
		html: "<html><head></head><body>ok</body></html>",
	});

	const soon = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);

	const res = gatherSpaceContext({
		dataDir: dir,
		query: "오사카 여행 항공 숙소 예산 정리",
		messages: [
			{ role: "owner", text: "오사카 3박 4일 여행 가려고 해" },
			{ role: "assistant", text: "항공권과 난바 숙소 후보를 정리해 드릴게요" },
			{ role: "owner", text: "예산은 120만원 정도로 잡고 있어" },
		],
		ledgerItems: [
			{ id: "l1", what: "오사카 항공권 결제", due: soon, next: "카드 할인 확인", state: "open" },
			{ id: "l2", what: "이미 끝난 일", due: soon, state: "done" },
			{ id: "l3", what: "임박한 보고서 제출", due: soon, state: "open" },
		],
		maxChars: 1200,
	});

	expect(res.relatedSpaces).toEqual([{ id: "osaka-trip", title: "오사카 여행 일정" }]);
	expect(res.sources.spaces).toBe(1);
	expect(res.sources.ledger).toBe(2);
	expect(res.sources.conversation).toBe(3);
	expect(res.packet).toContain("[Related Spaces]");
	expect(res.packet).toContain("osaka-trip");
	expect(res.packet).toContain("[Open Ledger]");
	expect(res.packet).toContain("오사카 항공권 결제");
	expect(res.packet).toContain("[Conversation]");
	expect(res.packet.length).toBeLessThanOrEqual(1200);
});

test("gatherSpaceContext strictly enforces tight maxChars bound", () => {
	const longMessages = Array.from({ length: 20 }, (_, i) => ({
		role: i % 2 === 0 ? "owner" : "assistant",
		text: `도쿄 출장 준비 상세 메모 번호 ${i} — ${"아주 긴 회의 내용과 숙소 교통 후보 비교 ".repeat(6)}`,
	}));
	const res = gatherSpaceContext({
		dataDir: dir,
		query: "도쿄 출장 준비",
		messages: longMessages,
		maxChars: 320,
	});
	expect(res.packet.length).toBeLessThanOrEqual(320);
	expect(res.sources.conversation).toBeGreaterThan(0);
});
