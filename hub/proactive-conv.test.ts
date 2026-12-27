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

test("detectSpacePromotion detects all 7 archetypes with high confidence, enforces MAX_PROMOTIONS_PER_DAY = 1, and never writes spaces-proactive.json on passive reads", () => {
	const cases: { archetype: string; conv: string; titleIncludes?: string; messages: { role: string; text: string }[] }[] = [
		{
			archetype: "planner",
			conv: "c-osaka",
			messages: [
				{ role: "owner", text: "오사카 1박 2일 여행 일정표 짜줘. 숙소 체크인이랑 맛집, 이동 동선, 대략적인 비용까지 정리해서 보고 싶어." },
				{ role: "assistant", text: "1일차 10:00 간사이 공항 도착 -> 12:30 도톤보리 라멘 점심(1,500엔) -> 15:00 난바 호텔 체크인(18만원) -> 18:30 신사이바시 저녁.\n2일차 09:30 오사카성 산책 -> 13:00 우메다 점심 -> 16:00 공항 이동 코스로 정리해 드릴게요." },
			],
		},
		{
			archetype: "compare",
			conv: "c-laptops",
			messages: [
				{ role: "owner", text: "업무용 노트북 3개 후보 비교표 만들어줘. 맥북 에어 M4 vs 씽크패드 X1 카본 vs LG 그램 가격과 장단점을 비교해 보고 고르고 싶어." },
				{ role: "assistant", text: "- 후보 A 맥북 에어 M4(159만원): 배터리와 휴대성이 장점이고 포트 수가 적은 게 단점이에요.\n- 후보 B 씽크패드 X1 카본(210만원): 키보드와 확장성이 장점이고 가격이 단점이에요.\n- 후보 C LG 그램 16(185만원): 대화면과 가벼운 무게가 장점이고 스피커가 단점이에요." },
			],
		},
		{
			archetype: "tracker",
			conv: "c-packing",
			messages: [
				{ role: "owner", text: "오사카 여행 준비물 체크리스트 정리해줘. 출발 전날까지 빠짐없이 패킹 완료 여부를 체크하고 싶어." },
				{ role: "assistant", text: "- [ ] 여권 및 항공권 바우처 출력 확인\n- [ ] 엔화 환전 및 트래블월렛 카드 충전\n- [ ] 일본용 110V 돼지코 어댑터와 보조배터리\n- [ ] 일본 이심 개통 및 로밍 설정 확인\n- [ ] 상비약과 세면도구 파우치 챙기기" },
			],
		},
		{
			archetype: "research",
			conv: "c-res",
			messages: [
				{ role: "owner", text: "AI 에이전트 벤치마크 리서치 자료 좀 모아줘. 최근 공개된 참고 논문과 기술 기사 링크를 주제별로 정리해 두고 싶어." },
				{ role: "assistant", text: "- https://example.org/paper1 에이전트 평가 핵심 요약과 출처 정리\n- https://example.org/paper2 도구 호출 정확도 비교 리서치\n- https://example.org/blog3 실제 프로덕션 사례 참고 자료를 모았어요." },
			],
		},
		{
			archetype: "dashboard",
			conv: "c-dash",
			messages: [
				{ role: "owner", text: "이번 주 서비스 매출과 트래픽 KPI 지표 현황을 대시보드로 정리하고 싶어. 전주 대비 변화와 핵심 수치를 한눈에 보고 싶어." },
				{ role: "assistant", text: "전주 대비 주간 방문자 12% 증가, 결제 전환율 3.4% -> 4.1%, API 응답 지연 140ms 추이, 오류율 0.3% 기준으로 핵심 지표와 상태 항목을 대시보드에 정리해 드릴게요." },
			],
		},
		{
			archetype: "report",
			conv: "c-rep",
			titleIncludes: "2026년 4분기 클라우드 비용 분석 보고서",
			messages: [
				{ role: "owner", text: "2026년 4분기 클라우드 비용 분석 보고서 작성해 줘. 경영 보고용으로 배경과 핵심 요약, 비용 절감 제언까지 정리해야 해." },
				{ role: "assistant", text: "## 요약\n4분기 인프라 지출이 전분기 대비 14% 증가했습니다.\n## 배경 및 분석\n컴퓨트 인스턴스 과할당이 주요 원인입니다.\n## 결론 및 제언\n예약 인스턴스 전환으로 월 22% 절감이 가능합니다." },
			],
		},
		{
			archetype: "deck",
			conv: "c-deck",
			titleIncludes: "신규 결제 서비스 출시 발표 자료 슬라이드",
			messages: [
				{ role: "owner", text: "신규 결제 서비스 출시 발표 자료 슬라이드 만들어 줘. 임원진 프레젠테이션용으로 총 8장 구성으로 피피티 장표 흐름을 잡고 싶어." },
				{ role: "assistant", text: "슬라이드 1 표지: 신규 결제 서비스 런칭\n슬라이드 2 문제 정의 및 배경\n슬라이드 3 핵심 기능과 전환율 목표\n슬라이드 4 출시 로드맵 순으로 발표 구성을 잡았어요." },
			],
		},
	];

	for (let i = 0; i < cases.length; i++) {
		const c = cases[i]!;
		const dayTs = DAYTIME + i * 86_400_000;
		const promo = detectPromotion({ dataDir: dir, conv: c.conv, messages: c.messages, now: dayTs });
		expect(promo).not.toBeNull();
		expect(promo?.archetype).toBe(c.archetype);
		expect(promo?.conv).toBe(c.conv);
		expect(promo?.confidence).toBe("high");
		if (c.titleIncludes) expect(promo?.title).toBe(c.titleIncludes);
	}
	expect(existsSync(join(dir, "spaces-proactive.json"))).toBe(false);

	const sameDaySecond = detectSpacePromotion({
		dataDir: dir,
		conv: "c-second-same-day",
		messages: cases[1]!.messages,
		now: DAYTIME + (cases.length - 1) * 86_400_000 + 3600_000,
	});
	expect(sameDaySecond).toBeNull();

	const tooShort = detectSpacePromotion({
		dataDir: dir,
		conv: "c-short",
		messages: [
			{ role: "owner", text: "체크리스트 만들어줘" },
			{ role: "assistant", text: "네 준비해 드릴게요" },
		],
		now: DAYTIME + 10 * 86_400_000,
	});
	expect(tooShort).toBeNull();
});

test("detectSpacePromotion returns null for coding, monitoring, 1-link Q&A, mail replies, and assistant-only verbosity", () => {
	const negativeCases: { name: string; messages: { role: string; text: string }[] }[] = [
		{
			name: "coding/git/bug-fix conversation with bullets",
			messages: [
				{ role: "owner", text: "hub/proactive-conv.ts 버그 수정하고 PR #142 올리기 전에 체크리스트 확인해줘. git rebase랑 bun test도 돌려야 해." },
				{ role: "assistant", text: "- git rebase origin/main 충돌 해결 및 커밋 정리\n- hub/proactive-conv.ts TypeError 원인 수정\n- bun test 전체 실행해서 테스트 통과 확인\n- PR #142 코멘트 반영 후 푸시 진행하세요." },
			],
		},
		{
			name: "routine monitoring status alert",
			messages: [
				{ role: "owner", text: "워치 알림이랑 모니터링 현황 대시보드 상태 어때? 문제 생긴 거 있으면 바로 알려줘." },
				{ role: "assistant", text: "모니터링 3건 정상 작동 중이에요. API 지연 120ms, 오류율 0.0%, 메모리 42%로 모두 이상 없음 상태입니다. 별도 조치할 항목은 없습니다." },
			],
		},
		{
			name: "1-link Q&A with generic 참고 자료",
			messages: [
				{ role: "owner", text: "이 참고 자료 https://example.org/guide-1 한번 보고 핵심만 간단하게 요약해서 알려줄래? 어떤 내용인지 궁금해." },
				{ role: "assistant", text: "참고 자료 https://example.org/guide-1 핵심 내용을 요약해 드릴게요.\n- 기본 설치 방법과 초기 설정 안내\n- 자주 묻는 질문과 문제 해결 팁이 정리되어 있어요.\n전체적으로 입문자용 빠른 시작 문서입니다." },
			],
		},
		{
			name: "short mail reply discussion",
			messages: [
				{ role: "owner", text: "방금 온 거래처 메일 답장 초안 좀 써줘. 다음 주 화요일 오후 2시 미팅 일정 가능하다고 정중하게 회신하고 싶어." },
				{ role: "assistant", text: "메일 답장 초안입니다:\n- 안녕하세요, 제안 주신 다음 주 화요일 14:00 미팅 가능합니다.\n- 사전 공유해 주신 자료 확인 후 참석하겠습니다.\n- 변동 사항 있으면 미리 말씀 부탁드립니다." },
			],
		},
		{
			name: "assistant-only list mentioning 할 일 and 비교 on casual owner question",
			messages: [
				{ role: "owner", text: "요즘 저녁에 집에서 시간 날 때 뭐 하면 좋을까? 그냥 가볍게 아이디어 좀 들려줘." },
				{ role: "assistant", text: "할 일과 취미 후보 비교를 정리해 봤어요!\n- 후보 A 독서(15,000원): 집중력이 장점이고 눈 피로가 단점이에요.\n- 후보 B 홈트레이닝(0원): 체력 향상이 장점이고 꾸준함이 단점이에요.\n- 후보 C 요리 연습(20,000원): 성취감이 장점이고 뒷정리가 단점이에요." },
			],
		},
		{
			name: "weather and today schedule lookup",
			messages: [
				{ role: "owner", text: "오늘 날씨 어때? 그리고 오늘 일정 알려줘. 우산 챙겨야 하는지도 같이 확인해 주면 좋겠어." },
				{ role: "assistant", text: "오늘 서울은 오후부터 비 예보가 있어 우산을 챙기세요.\n- 10:00 주간 스탠드업\n- 14:00 디자인 리뷰\n- 16:30 파트너사 통화\n총 3건의 일정이 잡혀 있습니다." },
			],
		},
		{
			name: "auth/token/settings troubleshooting",
			messages: [
				{ role: "owner", text: "로그인 토큰 만료돼서 인증 실패가 떠. OAuth 설정 변경이랑 체크리스트 확인 좀 해줘." },
				{ role: "assistant", text: "- settings.json에서 만료된 OAuth 토큰 제거\n- dotz_auth로 새 로그인 세션 발급\n- 2FA 코드 입력 후 재연결 확인\n- 게이트웨이 재시작 뒤 정상 여부 점검" },
			],
		},
		{
			name: "vague casual comparison without explicit deliverable keyword",
			messages: [
				{ role: "owner", text: "맥북 에어 M4 vs LG 그램 장단점 좀 알려줘. 가볍게 둘 중에 뭐가 나을지 의견이 궁금해." },
				{ role: "assistant", text: "- 후보 A 맥북 에어 M4(159만원): 배터리와 성능이 장점이고 포트가 적은 게 단점이에요.\n- 후보 B LG 그램(185만원): 무게와 화면 크기가 장점이고 스피커가 단점이에요." },
			],
		},
		{
			name: "vague metrics question without dashboard keyword",
			messages: [
				{ role: "owner", text: "이번 주 매출과 트래픽 성과 지표 현황 어땠는지 간단히 숫자로만 짚어줄래?" },
				{ role: "assistant", text: "이번 주 방문자 12% 증가, 결제 전환율 3.4% -> 4.1%, 응답 지연 140ms, 오류율 0.3%로 집계됐어요." },
			],
		},
		{
			name: "vague link collection without research deliverable keyword",
			messages: [
				{ role: "owner", text: "관련 링크 모아줘. 방금 이야기한 주제 참고할 만한 기사 몇 개만 추려서 보내줄래?" },
				{ role: "assistant", text: "- https://example.org/a 기사 핵심 요약\n- https://example.org/b 추가 배경 설명\n- https://example.org/c 현장 사례 정리" },
			],
		},
	];

	for (let i = 0; i < negativeCases.length; i++) {
		const c = negativeCases[i]!;
		const promo = detectSpacePromotion({
			dataDir: dir,
			conv: `c-neg-${i}`,
			messages: c.messages,
			now: DAYTIME + i * 86_400_000,
		});
		expect(promo, c.name).toBeNull();
	}

	const disabledPromo = detectSpacePromotion({
		dataDir: dir,
		conv: "c-disabled",
		enabled: false,
		messages: [
			{ role: "owner", text: "오사카 1박 2일 여행 일정표 짜줘. 숙소랑 맛집, 이동 동선까지 정리해서 보고 싶어." },
			{ role: "assistant", text: "1일차 10:00 도착 -> 12:30 도톤보리 점심 -> 15:00 호텔 체크인.\n2일차 09:30 오사카성 -> 13:00 우메다 -> 16:00 공항 이동 코스로 정리해 드릴게요." },
		],
		now: DAYTIME + 20 * 86_400_000,
	});
	expect(disabledPromo).toBeNull();
});

test("detectSpacePromotion suppresses matching space, enforces 14-day dismiss snooze, and enforces per-conv 24h cooldown", () => {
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
			{ role: "assistant", text: "교토 2박 3일 1일차 10:00 체크인, 13:00 기요미즈데라, 2일차 09:30 아라시야마 코스 동선과 예산 80만원 기준으로 일정표를 맞춰 드릴게요." },
		],
		now: DAYTIME,
	});
	expect(dup).toBeNull();

	const campMessages = [
		{ role: "owner", text: "이번 주말 가족 캠핑 장비 준비물 체크리스트 만들어줘. 금요일 저녁 출발 전까지 빠진 물건 없이 패킹 완료하고 진행 상황을 체크해야 해." },
		{ role: "assistant", text: "- 텐트와 타프 폴대 및 팩 상태 점검하기\n- 동계 침낭과 자충 매트 챙기기\n- 메인 랜턴과 보조 배터리 완충 확인\n- 코펠, 버너, 이소가스, 아이스박스 패킹 체크해 주세요." },
	];
	const laptopMessages = [
		{ role: "owner", text: "작업용 노트북 후보 비교표 만들어줘. 맥북 프로 M4 vs 씽크패드 X1 카본 가격과 장단점을 꼼꼼하게 비교해 보고 최종 모델을 결정하고 싶어." },
		{ role: "assistant", text: "- 후보 A 맥북 프로 M4(249만원): 성능과 배터리 지속시간이 장점이고 무게가 단점이에요.\n- 후보 B 씽크패드 X1 카본(210만원): 키보드와 포트 확장성이 장점이고 화면 밝기가 단점이에요." },
	];

	const lateEvening = new Date(2026, 4, 15, 23, 0, 0).getTime();
	const first = detectSpacePromotion({ dataDir: dir, conv: "c-camp", messages: campMessages, now: lateEvening });
	expect(first).not.toBeNull();
	expect(first?.confidence).toBe("high");

	const sameKeyRepeat = detectSpacePromotion({ dataDir: dir, conv: "c-camp", messages: campMessages, now: lateEvening + 60_000 });
	expect(sameKeyRepeat?.key).toBe(first?.key);

	const nextMorningSameConv = detectSpacePromotion({
		dataDir: dir,
		conv: "c-camp",
		messages: laptopMessages,
		now: lateEvening + 2 * 3600_000,
	});
	expect(nextMorningSameConv).toBeNull();

	dismissProactive(dir, first!.key, undefined, lateEvening);
	const suppressedDay1 = detectSpacePromotion({ dataDir: dir, conv: "c-camp", messages: campMessages, now: lateEvening + 3600_000 });
	expect(suppressedDay1).toBeNull();

	const otherTopicAfter24h = detectSpacePromotion({
		dataDir: dir,
		conv: "c-camp",
		messages: laptopMessages,
		now: lateEvening + 26 * 3600_000,
	});
	expect(otherTopicAfter24h).not.toBeNull();
	expect(otherTopicAfter24h?.archetype).toBe("compare");

	const suppressedDay8 = detectSpacePromotion({ dataDir: dir, conv: "c-camp", messages: campMessages, now: lateEvening + 8 * 86_400_000 });
	expect(suppressedDay8).toBeNull();

	const suppressedDay13 = detectSpacePromotion({ dataDir: dir, conv: "c-camp", messages: campMessages, now: lateEvening + 13 * 86_400_000 });
	expect(suppressedDay13).toBeNull();

	const after14Days = detectSpacePromotion({ dataDir: dir, conv: "c-camp", messages: campMessages, now: lateEvening + 15 * 86_400_000 });
	expect(after14Days).not.toBeNull();
	expect(after14Days?.key).toBe(first?.key);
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

test("detectSpacePromotion promotes recurring expense/subscription trackers while keeping 0% FP on non-space chats", () => {
	const tpCases: { conv: string; messages: { role: string; text: string }[] }[] = [
		{
			conv: "c-exp-bullets",
			messages: [
				{ role: "owner", text: "이번 달 회사 법인카드 지출 트래커로 관리하고 싶어. AWS 120만원, 피그마 18만원, 슬랙 25만원, 노션 15만원 고정비 추적할래" },
				{ role: "assistant", text: "이번 달 법인카드 고정 지출 트래커 항목을 정리했습니다:\n- AWS 클라우드: 120만원 (인프라, 매월 1일 결제)\n- 피그마: 18만원 (디자인 툴, 매월 5일 결제)\n- 슬랙: 25만원 (커뮤니케이션, 매월 10일 결제)\n- 노션: 15만원 (문서 협업, 매월 15일 결제)\n총 고정 지출: 178만원" },
			],
		},
		{
			conv: "c-exp-inline",
			messages: [
				{ role: "owner", text: "매달 나가는 팀 SaaS 구독 관리할래. 고정비 추적하면서 결제일마다 빠짐없이 체크하고 싶어." },
				{ role: "assistant", text: "이번 달 팀 고정 구독 내역은 AWS 120만원, 피그마 18만원, 슬랙 25만원, 노션 15만원으로 총 178만원입니다. 매월 결제 일정과 담당 팀별로 고정비 지출 현황을 꾸준히 추적하고 정산 여부를 확인할 수 있도록 정리해 두었습니다." },
			],
		},
		{
			conv: "c-exp-en",
			messages: [
				{ role: "owner", text: "Set up a monthly team expense tracker for our recurring SaaS bills so we can check each renewal." },
				{ role: "assistant", text: "Here is your recurring monthly expense breakdown:\n- AWS Hosting: $1,200 (renews 1st)\n- Figma Organization: $180 (renews 5th)\n- Slack Pro: $250 (renews 10th)\n- Notion Plus: $150 (renews 15th)" },
			],
		},
	];

	for (let i = 0; i < tpCases.length; i++) {
		const tc = tpCases[i]!;
		const promo = detectSpacePromotion({
			dataDir: dir,
			conv: tc.conv,
			messages: tc.messages,
			now: DAYTIME + i * 86_400_000,
		});
		expect(promo, tc.conv).not.toBeNull();
		expect(promo?.archetype).toBe("tracker");
		expect(promo?.confidence).toBe("high");
	}

	const nonSpaceCases: { name: string; messages: { role: string; text: string }[] }[] = [
		{
			name: "greeting and server status",
			messages: [
				{ role: "owner", text: "안녕, 오늘 서버 상태랑 일정 별일 없어?" },
				{ role: "assistant", text: "안녕하세요! 현재 서버는 정상 동작 중이며, 오전 10시 팀 스탠드업과 오후 3시 디자인 리뷰 일정이 있습니다. 별도 에러나 긴급 알림은 없으니 안심하셔도 됩니다." },
			],
		},
		{
			name: "typescript bug fix",
			messages: [
				{ role: "owner", text: "TypeScript 타입 에러 좀 고쳐줘. users.ts에서 null 체크 빠진 것 같아" },
				{ role: "assistant", text: "확인했습니다. users.ts 42번 줄의 user.profile 접근 전 optional chaining을 추가하고 아래 순서로 검증하세요:\n- 1. user?.profile?.name으로 수정\n- 2. tsc --noEmit으로 strictNullChecks 통과 확인\n- 3. bun test hub/users.test.ts 실행하여 회귀 테스트" },
			],
		},
		{
			name: "single mail reply",
			messages: [
				{ role: "owner", text: "김 과장님 메일에 내일 오후 2시 미팅 가능하다고 정중하게 답장 초안 써줘" },
				{ role: "assistant", text: "안녕하세요 김 과장님,\n내일 오후 2시 미팅 참석 가능합니다. 공유해 주신 안건은 회의 전까지 미리 검토해 두겠습니다. 일정 조율해 주셔서 감사합니다." },
			],
		},
		{
			name: "three-line meeting summary",
			messages: [
				{ role: "owner", text: "방금 올린 회의록 핵심만 3줄로 요약해줘" },
				{ role: "assistant", text: "회의록 핵심 요약입니다:\n- 1. 신규 결제 모듈 배포를 다음 주 화요일로 확정\n- 2. QA 체크리스트 담당자를 박민수 님으로 지정\n- 3. 고객 공지 배너는 배포 24시간 전 노출" },
			],
		},
		{
			name: "weather lookup",
			messages: [
				{ role: "owner", text: "오늘 서울 날씨 어때? 우산 챙겨야 해?" },
				{ role: "assistant", text: "오늘 서울은 맑다가 오후 늦게 구름이 많아지겠습니다. 최고 기온은 18도, 최저 기온은 9도이며 강수 확률은 10% 미만이라 우산은 따로 챙기지 않으셔도 괜찮습니다." },
			],
		},
		{
			name: "short tech qa",
			messages: [
				{ role: "owner", text: "파이썬이랑 Go 중에 CLI 툴 만들 때 뭐가 더 빨라?" },
				{ role: "assistant", text: "실행 속도와 단일 바이너리 배포 면에서는 Go가 훨씬 빠르고 가볍습니다. 반면 데이터 처리 스크립트나 빠른 프로토타이핑은 Python이 유리합니다. 배포용 CLI라면 Go를 추천합니다." },
			],
		},
		{
			name: "git rebase help",
			messages: [
				{ role: "owner", text: "git rebase 하다가 충돌 났는데 되돌리는 명령어 뭐였지?" },
				{ role: "assistant", text: "진행 중인 리베이스를 취소하고 이전 상태로 돌아가려면 아래 명령어를 실행하세요:\n- git rebase --abort: 리베이스 완전 취소\n- git status: 현재 충돌 파일 확인\n- 충돌 해결 후 이어가려면 git add . && git rebase --continue" },
			],
		},
		{
			name: "casual fx question",
			messages: [
				{ role: "owner", text: "일본 엔화 환율 요즘 얼마야? 환전 지금 할까?" },
				{ role: "assistant", text: "최근 엔화 환율은 100엔당 약 900~920원대에서 등락하고 있습니다. 여행 시점이 임박했다면 필요한 예산의 절반 정도만 먼저 분할 환전하고 추이를 보는 편이 안전합니다." },
			],
		},
		{
			name: "single quick reminder",
			messages: [
				{ role: "owner", text: "아 맞다, 오늘 퇴근 전에 영수증 제출해야 하는데 까먹지 않게 기억해줘" },
				{ role: "assistant", text: "알겠습니다. 오늘 퇴근 전 영수증 제출 건을 기억해 두겠습니다. 오후 5시 30분쯤 다시 리마인드해 드릴까요? 추가로 챙길 서류가 있으면 말씀해 주세요." },
			],
		},
		{
			name: "oauth concept qa with bullets",
			messages: [
				{ role: "owner", text: "OAuth 2.0에서 access token이랑 refresh token 차이가 뭐야?" },
				{ role: "assistant", text: "두 토큰의 핵심 차이는 수명과 용도입니다:\n- Access Token: API 요청 인증에 직접 사용하며 수명이 짧습니다 (보통 15분~1시간)\n- Refresh Token: 만료된 Access Token을 재발급받을 때만 사용하며 수명이 깁니다 (며칠~몇 주)\n- 보안상 Refresh Token은 HttpOnly 쿠키 등 안전한 저장소에 보관합니다" },
			],
		},
	];

	for (let i = 0; i < nonSpaceCases.length; i++) {
		const nc = nonSpaceCases[i]!;
		const promo = detectSpacePromotion({
			dataDir: dir,
			conv: `c-fp-${i}`,
			messages: nc.messages,
			now: DAYTIME + (i + 10) * 86_400_000,
		});
		expect(promo, nc.name).toBeNull();
	}
});

test("detectSpacePromotion promotes P2 natural compare intent and P4 payment-gateway postmortem while keeping N1-N6 strictly null", () => {
	const p2 = detectSpacePromotion({
		dataDir: dir,
		conv: "c-p2-apt",
		messages: [
			{ role: "owner", text: "이사 갈 아파트 4곳 전세가·학군·출퇴근 시간·관리비 표로 비교해서 고르고 싶어" },
			{
				role: "assistant",
				text: [
					"| 단지명 | 전세가 | 학군 | 출퇴근 시간 | 관리비 |",
					"| --- | --- | --- | --- | --- |",
					"| 래미안 퍼스티지 | 8억원 | 우수 | 25분 | 28만원 |",
					"| 반포 자이 | 7.5억원 | 우수 | 30분 | 25만원 |",
					"| 잠실 리센츠 | 6.8억원 | 양호 | 35분 | 22만원 |",
					"| 마포 래미안푸르지오 | 6.2억원 | 보통 | 20분 | 20만원 |",
				].join("\n"),
			},
		],
		now: DAYTIME,
	});
	expect(p2).not.toBeNull();
	expect(p2?.archetype).toBe("compare");
	expect(p2?.confidence).toBe("high");

	const p4 = detectSpacePromotion({
		dataDir: dir,
		conv: "c-p4-postmortem",
		messages: [
			{ role: "owner", text: "Q4 결제 게이트웨이 장애 포스트모텀 보고서랑 임원 공유용 발표 자료를 구조화해서 만들어줘" },
			{
				role: "assistant",
				text: [
					"## 요약",
					"슬라이드 1: Q4 결제 게이트웨이 장애 타임라인 및 고객 영향 요약",
					"## 근본 원인 및 재발 방지",
					"슬라이드 2: 타임아웃 풀 고갈 원인과 서킷 브레이커 도입 로드맵",
					"슬라이드 3: 임원 보고용 분기별 안정성 목표와 후속 조치 일정",
				].join("\n"),
			},
		],
		now: DAYTIME + 86_400_000,
	});
	expect(p4).not.toBeNull();
	expect(p4?.archetype).toBe("deck");
	expect(p4?.confidence).toBe("high");

	const negativeRegressionCases: { name: string; messages: { role: string; text: string }[] }[] = [
		{
			name: "N1 casual greeting and weather",
			messages: [
				{ role: "owner", text: "오늘 서울 날씨 어때? 저녁에 비 올까?" },
				{ role: "assistant", text: "오늘 서울은 종일 맑고 저녁에도 비 소식은 없습니다. 최고 기온 21도, 최저 기온 11도로 외출하기 쾌적한 날씨예요. 얇은 겉옷 하나만 챙기시면 충분합니다." },
			],
		},
		{
			name: "N2 quick 2-item comparison question",
			messages: [
				{ role: "owner", text: "맥북에어랑 그램 중에 뭐가 더 가벼워?" },
				{ role: "assistant", text: "13인치 맥북 에어는 약 1.24kg이고, LG 그램 14인치는 약 1.12kg(16인치는 1.19kg)이라 무게만 보면 LG 그램이 더 가볍습니다. 휴대성을 최우선으로 보신다면 그램이 유리합니다." },
			],
		},
		{
			name: "N3 TypeError bug debugging",
			messages: [
				{ role: "owner", text: "TypeError: Cannot read properties of undefined 에러가 자꾸 뜨는데 원인 찾아서 비교표로 정리해줘" },
				{ role: "assistant", text: "- 후보 A: null 가드 누락으로 인한 TypeError 발생\n- 후보 B: 비동기 응답 순서 꼬임\n- stack trace 기준으로 hub/app.ts 88번 줄을 먼저 점검하세요." },
			],
		},
		{
			name: "N4 dotz gateway restart and debugging",
			messages: [
				{ role: "owner", text: "dotz 게이트웨이 재시작 후에 로그 확인하는 체크리스트 정리해줘" },
				{ role: "assistant", text: "- [ ] 게이트웨이 재시작 상태 확인\n- [ ] 게이트웨이 로그에서 포트 충돌 여부 점검\n- [ ] 클라이언트 재연결 정상 여부 확인" },
			],
		},
		{
			name: "N5 short email reply draft",
			messages: [
				{ role: "owner", text: "협력사 메일 답장 초안 좀 써줘. 내일 오전 11시 화상 회의 가능하다고 회신할래" },
				{ role: "assistant", text: "안녕하세요 담당자님,\n제안해 주신 내일 오전 11시 화상 회의 참석 가능합니다. 회의 링크 공유해 주시면 시간에 맞춰 접속하겠습니다. 감사합니다." },
			],
		},
		{
			name: "N6 routine health check monitoring",
			messages: [
				{ role: "owner", text: "게이트웨이 status랑 워치 알림 헬스 체크 결과 대시보드로 보여줘" },
				{ role: "assistant", text: "모니터링 4건 정상 작동 중이며 이상 없음 상태입니다. 응답 지연 95ms, 오류율 0.0%, 메모리 38%로 안정적입니다." },
			],
		},
	];

	for (let i = 0; i < negativeRegressionCases.length; i++) {
		const nc = negativeRegressionCases[i]!;
		const promo = detectSpacePromotion({
			dataDir: dir,
			conv: `c-n-${i}`,
			messages: nc.messages,
			now: DAYTIME + (i + 2) * 86_400_000,
		});
		expect(promo, nc.name).toBeNull();
	}
});
