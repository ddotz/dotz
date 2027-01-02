import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertPreference } from "./preference-graph.ts";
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
	expect(res.sources.ledger).toBe(1);
	expect(res.sources.conversation).toBe(3);
	expect(res.packet).toContain("[Related Spaces]");
	expect(res.packet).toContain("osaka-trip");
	expect(res.packet).toContain("[Open Ledger]");
	expect(res.packet).toContain("오사카 항공권 결제");
	expect(res.packet).not.toContain("임박한 보고서 제출");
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

test("gatherSpaceContext injects [Owner Preferences] section for active preferences", () => {
	upsertPreference(dir, { category: "compare_criteria", signal: "선호 후보 기준: 긴 배터리, 저소음", weight: 0.9, pinned: true });
	upsertPreference(dir, { category: "compare_criteria", signal: "숨길 기준", weight: 1, muted: true });

	const res = gatherSpaceContext({
		dataDir: dir,
		query: "노트북 비교표",
		maxChars: 1200,
	});

	expect(res.sources.preferences).toBe(1);
	expect(res.packet).toContain("[Owner Preferences]");
	expect(res.packet).toContain("긴 배터리");
	expect(res.packet).not.toContain("숨길 기준");
	expect(res.sources.recall).toBe(0);
});

test("gatherSpaceContext loads recent mails and upcoming schedules from dataDir and filters paused schedules", () => {
	const soonAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
	const farAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
	writeFileSync(join(dir, "mail-conversations.json"), JSON.stringify([
		{
			key: "m-quote-1",
			source: "zele",
			id: "1",
			subject: "오피스 인테리어 견적서",
			from: "vendor-a@example.test",
			at: new Date(Date.now() - 86_400_000).toISOString(),
			summary: "총 견적 3,200만원",
			todo: ["도면 검토 회신"],
		},
		{
			key: "m-unrelated",
			source: "zele",
			id: "2",
			subject: "주간 뉴스레터",
			from: "news@example.test",
			at: new Date(Date.now() - 86_400_000).toISOString(),
			summary: "이번 주 소식",
		},
	]));
	writeFileSync(join(dir, "schedules.json"), JSON.stringify([
		{ id: "s1", name: "인테리어 현장 미팅", text: "업체A 실측 방문", at: soonAt, created: new Date().toISOString() },
		{ id: "s2", name: "중지된 알림", text: "인테리어 확인", at: soonAt, created: new Date().toISOString(), paused: true },
		{ id: "s3", name: "먼 일정", text: "세금 준비", at: farAt, created: new Date().toISOString() },
	]));

	const res = gatherSpaceContext({
		dataDir: dir,
		query: "오피스 인테리어 견적 비교",
		maxChars: 2400,
	});

	expect(res.sources.mail).toBe(1);
	expect(res.sources.schedules).toBe(1);
	expect(res.packet).toContain("[Related Mail]");
	expect(res.packet).toContain("오피스 인테리어 견적서");
	expect(res.packet).toContain("도면 검토 회신");
	expect(res.packet).not.toContain("주간 뉴스레터");
	expect(res.packet).toContain("[Upcoming Schedules]");
	expect(res.packet).toContain("인테리어 현장 미팅");
	expect(res.packet).not.toContain("중지된 알림");
	expect(res.packet).not.toContain("먼 일정");
});

test("gatherSpaceContext blocks unrelated cron/ledger/messages and matches Korean particles & synonyms", () => {
	const soonAt = new Date(Date.now() + 86_400_000).toISOString();
	const soonDate = soonAt.slice(0, 10);
	const res = gatherSpaceContext({
		dataDir: dir,
		query: "제주 여행 스페이스 하나 만들자. 리조트 숙소 골라야하고 항공권이랑 이런것도 다 표기해야함",
		messages: [
			{ role: "owner", text: "서버 배포 로그 확인해줘" },
			{ role: "owner", text: "제주 리조트 견적 비교해 보자" },
		],
		ledgerItems: [
			{ id: "l1", what: "치과 정기 검진", due: soonDate, state: "open" },
			{ id: "l2", what: "제주 투어 상담 예약", due: soonDate, state: "open" },
		],
		mails: [
			{
				key: "m-flight",
				subject: "[항공사A] e-티켓 확인증",
				from: "noreply@airline.test",
				summary: "김포-제주 왕복 항공편 확정",
				at: new Date().toISOString(),
			},
			{
				key: "m-noise",
				subject: "월간 카드 명세서",
				from: "card@example.test",
				summary: "결제 예정 금액 안내",
				at: new Date().toISOString(),
			},
		],
		schedules: [
			{ id: "cron-1", name: "일일 보고", text: "ssh -o BatchMode=yes peer@10.0.0.1 bun run report.ts", at: soonAt },
			{ id: "s-trip", name: "제주 상담", text: "제주 리조트 투어 상담", at: soonAt },
		],
		maxChars: 3000,
	});

	expect(res.sources.mail).toBe(1);
	expect(res.packet).toContain("e-티켓");
	expect(res.packet).not.toContain("월간 카드 명세서");
	expect(res.sources.schedules).toBe(1);
	expect(res.packet).toContain("제주 상담");
	expect(res.packet).not.toContain("ssh -o BatchMode");
	expect(res.sources.ledger).toBe(1);
	expect(res.packet).toContain("제주 투어 상담 예약");
	expect(res.packet).not.toContain("치과 정기 검진");
	expect(res.sources.conversation).toBe(1);
	expect(res.packet).toContain("제주 리조트");
	expect(res.packet).not.toContain("서버 배포 로그");
});
