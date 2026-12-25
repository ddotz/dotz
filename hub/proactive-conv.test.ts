import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	detectPromotion,
	detectSpacePromotion,
	dismissProactive,
	isQuietHours,
	listFollowups,
	scanSpaceFollowups,
} from "./proactive-conv.ts";
import { createSpace } from "./spaces.ts";

let dir = "";
const DAYTIME = new Date(2026, 4, 15, 14, 0, 0).getTime();

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-proactive-conv-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("detectSpacePromotion detects all 7 archetypes without mutating spaces-proactive.json on passive reads", () => {
	const cases: { archetype: string; conv: string; messages: { role: string; text: string }[] }[] = [
		{
			archetype: "planner",
			conv: "c-plan",
			messages: [
				{ role: "owner", text: "제주도 2박 3일 여행 일정 짜고 싶어. 숙소랑 렌터카, 맛집 동선까지 같이 정리해 줘. 전체 예산은 70만원 정도로 생각 중이야." },
				{ role: "assistant", text: "좋아요! 1일차 10:00 공항 도착 -> 12:00 애월 점심 -> 15:00 호텔 체크인 -> 18:30 흑돼지 저녁, 2일차 성산일출봉과 우도 코스 기준으로 타임라인과 예산을 잡아드릴게요." },
			],
		},
		{
			archetype: "compare",
			conv: "c-cmp",
			messages: [
				{ role: "owner", text: "업무용 노트북 후보 비교 좀 도와줘. 맥북 에어 M4 vs 씽크패드 X1 카본 가격과 장단점이 고민돼. 무게랑 배터리 기준으로 고르고 싶어." },
				{ role: "assistant", text: "후보 A 맥북 에어(159만원): 배터리와 휴대성이 큰 장점이고 포트 수가 적은 게 단점이에요. 후보 B 씽크패드 X1(210만원): 키보드와 확장성이 장점이고 가격이 단점이에요." },
			],
		},
		{
			archetype: "tracker",
			conv: "c-trk",
			messages: [
				{ role: "owner", text: "다음 달 이사 준비 체크리스트 정리해야 해. 이번 주 금요일까지 마감할 할 일이 꽤 많아서 하나씩 완료 여부를 체크하고 싶어." },
				{ role: "assistant", text: "- 전입신고 및 확정일자 신청 (금요일까지)\n- 인터넷 이전 설치 예약\n- 관리비 및 공과금 정산 확인\n- 우편물 주소 이전 서비스 신청\n- 입주 청소 업체 예약 확인까지 순서대로 챙겨야 해요." },
			],
		},
	];

	for (const c of cases) {
		const promo = detectPromotion({ dataDir: dir, conv: c.conv, messages: c.messages, now: DAYTIME });
		expect(promo).not.toBeNull();
		expect(promo?.archetype).toBe(c.archetype);
		expect(promo?.conv).toBe(c.conv);
	}
	expect(existsSync(join(dir, "spaces-proactive.json"))).toBe(false);

	const resMessages = [
		{ role: "owner", text: "AI 에이전트 벤치마크 리서치 자료 좀 모아줘. 최근 공개된 참고 논문과 기술 기사 링크 요약이 필요해서 주제별로 정리해 두고 싶어." },
		{ role: "assistant", text: "- https://example.org/paper1 에이전트 평가 핵심 요약과 출처 정리\n- https://example.org/paper2 도구 호출 정확도 비교 리서치\n- https://example.org/blog3 실제 프로덕션 사례 참고 자료를 모았어요." },
	];
	const researchPromo = detectSpacePromotion({ dataDir: dir, conv: "c-res", messages: resMessages, now: DAYTIME });
	expect(researchPromo).toBeNull();

	const nextDay = DAYTIME + 86_400_000;
	const resNext = detectSpacePromotion({ dataDir: dir, conv: "c-res", messages: resMessages, now: nextDay });
	expect(resNext?.archetype).toBe("research");

	const dashNext = detectSpacePromotion({
		dataDir: dir,
		conv: "c-dash",
		messages: [
			{ role: "owner", text: "이번 주 서비스 매출과 트래픽 KPI 지표 현황을 대시보드로 모니터링하고 싶어. 전주 대비 변화와 주요 경보 상태를 한눈에 보고 싶어." },
			{ role: "assistant", text: "전주 대비 주간 방문자 12% 증가, 결제 전환율 3.4% -> 4.1%, API 응답 지연 140ms 추이, 오류율 0.3% 기준으로 핵심 지표와 상태 항목을 대시보드에 정리해 드릴게요." },
		],
		now: nextDay,
	});
	expect(dashNext?.archetype).toBe("dashboard");

	const reportNext = detectPromotion({
		dataDir: dir,
		conv: "c-rep",
		messages: [
			{ role: "owner", text: "2026년 4분기 클라우드 비용 분석 보고서 작성해 줘. 경영 보고용으로 배경과 핵심 요약, 비용 절감 제언까지 정리해야 해." },
			{ role: "assistant", text: "## 요약\n4분기 인프라 지출이 전분기 대비 14% 증가했습니다.\n## 배경 및 분석\n컴퓨트 인스턴스 과할당이 주요 원인입니다.\n## 결론 및 제언\n예약 인스턴스 전환으로 월 22% 절감이 가능합니다." },
		],
		now: nextDay,
	});
	expect(reportNext?.archetype).toBe("report");
	expect(reportNext?.title).toBe("2026년 4분기 클라우드 비용 분석 보고서");

	const day3 = nextDay + 86_400_000;
	const deckPromo = detectPromotion({
		dataDir: dir,
		conv: "c-deck",
		messages: [
			{ role: "owner", text: "신규 결제 서비스 출시 발표 자료 슬라이드 만들어 줘. 임원진 프레젠테이션용으로 총 8장 구성으로 피피티 장표 흐름을 잡고 싶어." },
			{ role: "assistant", text: "슬라이드 1 표지: 신규 결제 서비스 런칭\n슬라이드 2 문제 정의 및 배경\n슬라이드 3 핵심 기능과 전환율 목표\n슬라이드 4 출시 로드맵 순으로 발표 구성을 잡았어요." },
		],
		now: day3,
	});
	expect(deckPromo?.archetype).toBe("deck");
	expect(deckPromo?.title).toBe("신규 결제 서비스 출시 발표 자료 슬라이드");
	expect(existsSync(join(dir, "spaces-proactive.json"))).toBe(false);

	const tooShort = detectSpacePromotion({
		dataDir: dir,
		conv: "c-short",
		messages: [
			{ role: "owner", text: "체크리스트 만들어줘" },
			{ role: "assistant", text: "네 준비해 드릴게요" },
		],
		now: day3,
	});
	expect(tooShort).toBeNull();
});

test("detectSpacePromotion suppresses when existing space matches or key is dismissed", () => {
	createSpace(dir, {
		id: "kyoto-trip",
		title: "교토 여행 일정",
		html: "<html><head></head><body>ok</body></html>",
	});

	const dup = detectSpacePromotion({
		dataDir: dir,
		conv: "c-dup",
		messages: [
			{ role: "owner", text: "교토 여행 일정 다시 짜보자. 1일차 기요미즈데라랑 2일차 아라시야마 코스 숙소 예산까지 정리해 줘." },
			{ role: "assistant", text: "교토 2박 3일 1일차 10:00 체크인, 2일차 코스 동선과 예산 80만원 기준으로 일정표를 맞춰 드릴게요." },
		],
		now: DAYTIME,
	});
	expect(dup).toBeNull();

	const freshMessages = [
		{ role: "owner", text: "이번 주말 가족 캠핑 장비 준비물 체크리스트 만들어줘. 금요일 저녁 출발 전까지 빠진 물건 없이 패킹 완료하고 진행 상황을 체크해야 해." },
		{ role: "assistant", text: "- 텐트와 타프 폴대 및 팩 상태 점검하기\n- 동계 침낭과 자충 매트 챙기기\n- 메인 랜턴과 보조 배터리 완충 확인\n- 코펠, 버너, 이소가스, 아이스박스 패킹 체크해 주세요." },
	];
	const first = detectSpacePromotion({ dataDir: dir, conv: "c-camp", messages: freshMessages, now: DAYTIME });
	expect(first).not.toBeNull();

	dismissProactive(dir, first!.key, undefined, DAYTIME);
	const suppressed = detectSpacePromotion({ dataDir: dir, conv: "c-camp", messages: freshMessages, now: DAYTIME + 3600_000 });
	expect(suppressed).toBeNull();

	const afterCooldown = detectSpacePromotion({ dataDir: dir, conv: "c-camp", messages: freshMessages, now: DAYTIME + 8 * 86_400_000 });
	expect(afterCooldown).not.toBeNull();
});

test("scanSpaceFollowups and listFollowups detect due_soon, refreshed, and stale_open, and respect quiet hours and snooze", () => {
	const tomorrow = new Date(DAYTIME + 24 * 3600_000).toISOString().slice(0, 10);
	createSpace(dir, {
		id: "due-space",
		title: "세금 신고 체크",
		html: "<html><head></head><body>ok</body></html>",
		state: {
			items: [
				{ id: "1", text: "서류 제출", done: false, due: tomorrow },
				{ id: "2", text: "이미 끝남", done: true, due: tomorrow },
			],
		},
	});

	createSpace(dir, {
		id: "refreshed-space",
		title: "주가 모니터",
		html: "<html><head></head><body>ok</body></html>",
		refresh: { watch: "stocks", lastAt: new Date(DAYTIME - 1800_000).toISOString() },
	});

	createSpace(dir, {
		id: "stale-space",
		title: "오래된 할 일",
		html: "<html><head></head><body>ok</body></html>",
		state: { items: [{ id: "s1", text: "미완료 작업", done: false }] },
	});
	const stalePath = join(dir, "spaces", "stale-space", "state.json");
	const staleRaw = JSON.parse(readFileSync(stalePath, "utf8"));
	staleRaw.updatedAt = new Date(DAYTIME - 5 * 86_400_000).toISOString();
	writeFileSync(stalePath, JSON.stringify(staleRaw, null, 2));

	const quietTime = new Date(2026, 4, 15, 2, 0, 0).getTime();
	expect(isQuietHours(quietTime)).toBe(true);
	expect(isQuietHours(DAYTIME)).toBe(false);
	expect(scanSpaceFollowups(dir, quietTime)).toEqual([]);
	expect(listFollowups(dir, quietTime, { ignoreQuiet: true }).length).toBeGreaterThanOrEqual(2);

	const found = listFollowups(dir, DAYTIME);
	expect(found.map(f => `${f.spaceId}:${f.kind}`)).toEqual([
		"due-space:due_soon",
		"refreshed-space:refreshed",
		"stale-space:stale_open",
	]);

	dismissProactive(dir, found[0]!.key, 24, DAYTIME);
	const afterSnooze = scanSpaceFollowups(dir, DAYTIME + 12 * 3600_000);
	expect(afterSnooze.some(f => f.key === found[0]!.key)).toBe(false);
	const afterExpiry = scanSpaceFollowups(dir, DAYTIME + 25 * 3600_000);
	expect(afterExpiry.some(f => f.key === found[0]!.key)).toBe(true);
});
