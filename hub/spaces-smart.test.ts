import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertPreference } from "./preference-graph.ts";
import { renderArchetypeSpace, type SpaceArchetype } from "./spaces-archetypes.ts";
import {
	applySpaceItemOps,
	countSeededDataItems,
	deepMergeSpaceData,
	extractSmartSeed,
	inferSpaceArchetype,
	repairSpaceHtml,
} from "./spaces-smart.ts";
import { verifySpaceHtml } from "./spaces-verify.ts";

describe("inferSpaceArchetype", () => {
	test("classifies all 7 Korean archetypes with clean extracted titles", () => {
		const cases: [string, SpaceArchetype, string][] = [
			["도쿄 3박4일 여행 계획표 만들어줘", "planner", "도쿄 3박4일 여행 계획표"],
			["맥북 프로 vs 씽크패드 vs 그램 비교표", "compare", "맥북 프로 vs 씽크패드 vs 그램 비교표"],
			["2026 Q4 성과 보고서 만들어줘", "report", "2026 Q4 성과 보고서"],
			["신규 서비스 피치덱 PPT 발표자료", "deck", "신규 서비스 피치덱 PPT 발표자료"],
			["출장 준비물 체크리스트", "tracker", "출장 준비물 체크리스트"],
			["AI 에이전트 논문 링크 모음 리서치", "research", "AI 에이전트 논문 링크 모음 리서치"],
			["서버 KPI 대시보드", "dashboard", "서버 KPI 대시보드"],
		];
		for (const [prompt, expectedArch, expectedTitle] of cases) {
			const res = inferSpaceArchetype(prompt);
			expect(res.archetype).toBe(expectedArch);
			expect(res.confidence).toBe("high");
			expect(res.title).toBe(expectedTitle);
			expect(res.reason.length).toBeGreaterThan(4);
		}
	});

	test("handles English prompts, filler stripping, URLs, metric deltas, and fallback", () => {
		const trip = inferSpaceArchetype("create a space for Tokyo 3 day trip itinerary");
		expect(trip.archetype).toBe("planner");
		expect(trip.title).toBe("Tokyo 3 day trip itinerary");

		const cmp = inferSpaceArchetype("build me a MacBook Pro vs ThinkPad comparison");
		expect(cmp.archetype).toBe("compare");
		expect(cmp.title).toBe("MacBook Pro vs ThinkPad comparison");

		const urls = inferSpaceArchetype("https://arxiv.org/abs/2401.0001 https://github.com/oven-sh/bun");
		expect(urls.archetype).toBe("research");

		const dash = inferSpaceArchetype("API 지연: 220ms -> 110ms, 에러율: 0.1%");
		expect(dash.archetype).toBe("dashboard");

		const fallback = inferSpaceArchetype("아이디어 메모");
		expect(fallback.archetype).toBe("tracker");
		expect(fallback.confidence).toBe("low");
	});
});

describe("extractSmartSeed", () => {
	test("compare parses A vs B vs C with prices and criteria without enrichment needed", () => {
		const seed = extractSmartSeed("맥북 프로 280만원 vs 씽크패드 240만원 vs 그램 $1,299 비교표", "compare");
		const options = seed.data.options as Record<string, unknown>[];
		expect(options.length).toBe(3);
		expect(options[0]).toMatchObject({ name: "맥북 프로", price: "280만원" });
		expect(options[1]).toMatchObject({ name: "씽크패드", price: "240만원" });
		expect(options[2]).toMatchObject({ name: "그램", price: "$1,299" });
		expect(Array.isArray(seed.data.criteria)).toBe(true);
		expect(seed.seededCount).toBe(3);
		expect(seed.needsEnrichment).toBe(false);
	});

	test("planner parses N박M일 tabs, explicit day items, times, places, and budget", () => {
		const multi = extractSmartSeed("도쿄 3박4일 여행 계획표 예산 150만원", "planner");
		expect((multi.data.days as unknown[]).length).toBe(4);
		expect(multi.data.budget).toBe(1_500_000);
		expect(multi.needsEnrichment).toBe(true);

		const detailed = extractSmartSeed(
			"도쿄 여행 1일차: 10:00 아사쿠사 (센소지) 2만원, 오후 2시 시부야 / 2일차: 11:00 신주쿠 교엔 15,000원",
			"planner",
		);
		const days = detailed.data.days as { label: string; items: Record<string, unknown>[] }[];
		expect(days.length).toBe(2);
		expect(days[0]!.items[0]).toMatchObject({ time: "10:00", title: "아사쿠사", place: "센소지", cost: 20_000 });
		expect(days[0]!.items[1]).toMatchObject({ time: "14:00", title: "시부야" });
		expect(days[1]!.items[0]).toMatchObject({ time: "11:00", title: "신주쿠 교엔", cost: 15_000 });
		expect(detailed.seededCount).toBe(3);
		expect(detailed.needsEnrichment).toBe(false);
	});

	test("tracker parses inline bullets/colon lists and falls back to open ledger context", () => {
		const fromList = extractSmartSeed("출장 준비물: 여권 #필수 2026-12-28, 충전기, 어댑터", "tracker");
		const items = fromList.data.items as Record<string, unknown>[];
		expect(items.length).toBe(3);
		expect(items[0]).toMatchObject({ text: "여권", tag: "필수", due: "2026-12-28", done: false });
		expect(fromList.needsEnrichment).toBe(false);

		const fromLedger = extractSmartSeed("이번 주 할일 체크리스트", "tracker", {
			ledgerItems: [
				{ id: "l1", what: "항공권 발권", due: "2026-12-27", state: "open" },
				{ id: "l2", what: "호텔 확정", next: "조식 포함 확인", state: "open" },
				{ id: "l3", what: "완료된 일", state: "done" },
			],
		});
		expect((fromLedger.data.items as unknown[]).length).toBe(2);
		expect(fromLedger.needsEnrichment).toBe(false);
	});

	test("research extracts URLs from prompt and context with domain tags", () => {
		const seed = extractSmartSeed(
			"AI 에이전트 논문 모음\n- [ReAct Paper](https://arxiv.org/abs/2210.03629)\n- Bun 런타임 https://github.com/oven-sh/bun",
			"research",
			{ packet: "[Conversation]\n- [owner] 참고: https://docs.python.org/3/library/asyncio.html" },
		);
		const notes = seed.data.notes as Record<string, unknown>[];
		expect(notes.length).toBe(3);
		expect(notes[0]).toMatchObject({ title: "ReAct Paper", url: "https://arxiv.org/abs/2210.03629", tags: ["arxiv"] });
		expect(notes[1]).toMatchObject({ url: "https://github.com/oven-sh/bun", tags: ["github"] });
		expect(notes[2]).toMatchObject({ tags: ["python"] });
		expect(seed.needsEnrichment).toBe(false);
	});

	test("dashboard parses metric deltas, key:value metrics, and status items", () => {
		const seed = extractSmartSeed(
			"서버 KPI 대시보드: 응답시간 210ms → 140ms (정상), 에러율: 0.2%, API 게이트웨이: 주의 (트래픽 증가)",
			"dashboard",
		);
		const metrics = seed.data.metrics as Record<string, unknown>[];
		const items = seed.data.items as Record<string, unknown>[];
		expect(metrics.length).toBe(2);
		expect(metrics[0]).toMatchObject({ label: "응답시간", prev: "210", value: "140", unit: "ms", tone: "ok" });
		expect(metrics[1]).toMatchObject({ label: "에러율", value: "0.2", unit: "%" });
		expect(items[0]).toMatchObject({ title: "API 게이트웨이", status: "warn" });
		expect(seed.needsEnrichment).toBe(false);
	});

	test("report and deck populate structured sections/slides with zero placeholder warnings", () => {
		const rep = extractSmartSeed(
			"# 2026 Q4 성과 보고서\n## 매출 요약\n전분기 대비 22% 성장했습니다.\n## 핵심 리스크\n인프라 비용 증가를 점검합니다.\n매출: 18억\nhttps://example.com/q4",
			"report",
		);
		expect((rep.data.sections as unknown[]).length).toBe(2);
		expect((rep.data.metrics as unknown[]).length).toBe(1);
		expect((rep.data.sources as unknown[]).length).toBe(1);
		expect(rep.needsEnrichment).toBe(false);

		const deck = extractSmartSeed(
			"신규 서비스 피치덱\n1. 문제 정의: 수동 정리 비용, 컨텍스트 분산\n2. 솔루션: 0-LLM 스페이스 즉시 생성, 실시간 협업\nMAU: 15,000명",
			"deck",
		);
		const slides = deck.data.slides as Record<string, unknown>[];
		expect(slides[0]).toMatchObject({ layout: "cover" });
		expect(slides.some(s => s.layout === "bullets")).toBe(true);
		expect(slides.some(s => s.layout === "stats")).toBe(true);
		expect(deck.needsEnrichment).toBe(false);

		const samples: [SpaceArchetype, string][] = [
			["compare", "A 10만원 vs B 20만원"],
			["planner", "도쿄 2박3일 1일차: 아사쿠사, 시부야"],
			["tracker", "준비물: 여권, 충전기"],
			["research", "https://example.com/a"],
			["dashboard", "CPU: 40%, 에러율: 0.1%"],
			["report", "## 요약\n핵심 내용\n## 계획\n다음 단계"],
			["deck", "1. 개요: 핵심 목표\n2. 전략: 실행 계획"],
		];
		for (const [arch, prompt] of samples) {
			const seeded = extractSmartSeed(prompt, arch);
			const rendered = renderArchetypeSpace(arch, { title: "테스트", data: seeded.data });
			const verified = verifySpaceHtml(rendered.html, rendered.state);
			expect(verified.ok).toBe(true);
			expect(verified.checks.noPlaceholders).toBe(true);
			expect(countSeededDataItems(arch, rendered.state)).toBeGreaterThan(0);
		}
	});
});

describe("repairSpaceHtml and atomic helpers", () => {
	test("repairSpaceHtml injects viewport, converts /api/file images, and strips HTML placeholders without breaking scripts", () => {
		const raw = `<html><head></head><body><h1>{{TITLE}}</h1><p>[TBD]</p><img src="/api/file?path=chart.png" alt="c"><script>var x = "{{KEEP_IN_JS}}"; window.dotzSpace.bind(function(){});</script></body></html>`;
		const { html, repairs } = repairSpaceHtml(raw);
		expect(repairs).toEqual(["viewport", "dz-file-img", "placeholders"]);
		expect(html).toContain('name="viewport"');
		expect(html).toContain('data-dz-file="/api/file?path=chart.png"');
		expect(html).toContain("S.loadImage(ref)");
		expect(html).not.toContain("{{TITLE}}");
		expect(html).not.toContain("[TBD]");
		expect(html).toContain('var x = "{{KEEP_IN_JS}}"');

		const v = verifySpaceHtml(html);
		expect(v.ok).toBe(true);
		expect(v.checks.hasViewport).toBe(true);
		expect(v.checks.noExternalNet).toBe(true);
		expect(v.checks.scriptSyntax).toBe(true);
	});

	test("applySpaceItemOps and deepMergeSpaceData mutate lists atomically and block proto keys", () => {
		const err = (msg: string, status: number): never => {
			throw Object.assign(new Error(msg), { status });
		};
		const proto = new Set(["__proto__", "constructor", "prototype"]);
		const base = { items: [{ id: "a", text: "first", done: false }], meta: { a: 1 } };

		const appended = applySpaceItemOps(base, { appendItem: { item: { text: "second", done: false } } }, () => undefined, proto, err);
		const items1 = appended.data.items as Record<string, unknown>[];
		expect(items1.length).toBe(2);
		expect(typeof items1[1]!.id).toBe("string");

		const upserted = applySpaceItemOps(appended.data, { upsertItem: { id: "a", fields: { text: "first-edited" } } }, () => undefined, proto, err);
		expect((upserted.data.items as Record<string, unknown>[])[0]).toMatchObject({ id: "a", text: "first-edited", done: false });

		const toggled = applySpaceItemOps(upserted.data, { toggleItem: { id: "a", field: "done" } }, () => undefined, proto, err);
		expect((toggled.data.items as Record<string, unknown>[])[0]).toMatchObject({ id: "a", done: true });

		const removed = applySpaceItemOps(toggled.data, { removeItem: { id: "a" } }, () => undefined, proto, err);
		expect((removed.data.items as Record<string, unknown>[]).length).toBe(1);

		expect(() => applySpaceItemOps(base, { appendItem: { listKey: "__proto__", item: { x: 1 } } }, () => undefined, proto, err)).toThrow();
		expect(() => applySpaceItemOps(base, { toggleItem: { id: "missing" } }, () => undefined, proto, err)).toThrow();

		const merged = deepMergeSpaceData({ nested: { a: 1, b: 2 }, keep: true }, { nested: { b: 9, c: 3 } });
		expect(merged).toEqual({ nested: { a: 1, b: 9, c: 3 }, keep: true });
	});

	test("extractSmartSeed seeds compare criteria from owner preferences when explicit criteria are absent", () => {
		const prefDir = mkdtempSync(join(tmpdir(), "dotz-smart-pref-"));
		try {
			upsertPreference(prefDir, {
				category: "compare_criteria",
				signal: "선호 후보 기준: 저소음 키보드, 긴 배터리",
				weight: 0.9,
				pinned: true,
			});
			const seeded = extractSmartSeed("맥북 프로 280만원 vs 그램 190만원 비교표", "compare", { dataDir: prefDir });
			const criteria = seeded.data.criteria as string[];
			expect(criteria).toContain("저소음 키보드");
			expect(criteria).toContain("긴 배터리");

			const explicit = extractSmartSeed("맥북 프로 vs 그램 기준: 화면, 무게", "compare", { dataDir: prefDir });
			expect(explicit.data.criteria).toEqual(["화면", "무게"]);
		} finally {
			rmSync(prefDir, { recursive: true, force: true });
		}
	});

	test("seedPlanner consumes mail, schedules, ledger, conversation, and preference budget on travel prompts", () => {
		const packet = [
			"[Owner Preferences]",
			"- [여행·예산] 여유 여행 예산대 (150만~300만원)",
			"[Related Mail]",
			"- [2026-12-20] 도쿄 항공편 예약 확정 (air@example.test) — 2026-12-28 09:30 인천 출발 (인천공항) 45만원",
			"- [2026-12-21] 신주쿠 호텔 예약 확정 (hotel@example.test) — 2026-12-28 15:00 체크인 (신주쿠) 42만원",
			"[Upcoming Schedules]",
			"- [2026-12-29 11:00] 시부야 파트너 미팅",
		].join("\n");

		const trip = extractSmartSeed("도쿄 2박3일 여행 계획표", "planner", { packet });
		const days = trip.data.days as { label: string; items: Record<string, unknown>[] }[];
		expect(trip.data.budget).toBe(2_000_000);
		expect(days.length).toBe(3);
		expect(trip.seededCount).toBeGreaterThanOrEqual(3);
		expect(trip.needsEnrichment).toBe(false);
		expect(trip.seededFrom).toContain("preferences");
		expect(trip.seededFrom).toContain("mail");
		expect(trip.seededFrom).toContain("schedules");
		expect(days[0]!.items.some(i => i.time === "09:30" && i.cost === 450_000)).toBe(true);
		expect(days[1]!.items.some(i => i.time === "11:00" && String(i.title).includes("시부야"))).toBe(true);

		const nonTravel = extractSmartSeed("주간 개발 일정표", "planner", { packet });
		expect(nonTravel.data.budget).toBeUndefined();
	});

	test("seedCompare mines priced quote candidates and enriches missing prices from related mail", () => {
		const quotePacket = [
			"[Related Mail]",
			"- [2026-12-20] 스튜디오A 인테리어 견적서 (a@example.test) — 총 견적 3,200만원, 공사 4주",
			"- [2026-12-21] 디자인B 견적 안내 (b@example.test) — 총 비용 2,850만원, 무상 A/S 1년",
		].join("\n");

		const fromMail = extractSmartSeed("인테리어 견적 비교표 만들어줘", "compare", { packet: quotePacket });
		const opts = fromMail.data.options as Record<string, unknown>[];
		expect(opts.length).toBe(2);
		expect(opts[0]).toMatchObject({ name: "스튜디오A 인테리어", price: "3,200만원" });
		expect(opts[1]).toMatchObject({ name: "디자인B", price: "2,850만원" });
		expect(fromMail.needsEnrichment).toBe(false);
		expect(fromMail.seededFrom).toContain("mail");

		const enrichPrices = extractSmartSeed("스튜디오A vs 디자인B 비교표", "compare", { packet: quotePacket });
		const enrichedOpts = enrichPrices.data.options as Record<string, unknown>[];
		expect(enrichedOpts[0]!.price).toBe("3,200만원");
		expect(enrichedOpts[1]!.price).toBe("2,850만원");
		expect(enrichPrices.seededFrom).toContain("mail");
	});

	test("seedTracker and seedDeck populate real-life context from schedules, mail, ledger, and conversation", () => {
		const trackerPacket = [
			"[Open Ledger]",
			"- [2026-12-27] 분기 보고서 마감",
			"[Upcoming Schedules]",
			"- [2026-12-28 10:00] 법무 검토 미팅",
			"[Related Mail]",
			"- [2026-12-26] 계약서 날인 요청 (legal@example.test) — 2026-12-29까지 서명 필요 [할일: 계약서 날인 회신]",
		].join("\n");

		const tr = extractSmartSeed("이번 주 할일 체크리스트", "tracker", { packet: trackerPacket });
		const trItems = tr.data.items as Record<string, unknown>[];
		expect(trItems.length).toBe(3);
		expect(trItems.some(i => i.tag === "일정")).toBe(true);
		expect(trItems.some(i => i.tag === "메일" && String(i.text).includes("계약서 날인 회신"))).toBe(true);
		expect(tr.seededFrom).toEqual(expect.arrayContaining(["ledger", "schedules", "mail"]));

		const deckPacket = [
			"[Open Ledger]",
			"- [2026-12-30] Q4 매출 정산 완료",
			"[Related Mail]",
			"- [2026-12-22] Q4 실적 요약 (finance@example.test) — 매출: 18억원, 전환율: 4.5%",
			"[Conversation]",
			"- [owner] 이번 분기 핵심은 신규 엔터프라이즈 고객 확보야",
		].join("\n");

		const deck = extractSmartSeed("Q4 사업 현황 발표자료", "deck", { packet: deckPacket });
		const slides = deck.data.slides as Record<string, unknown>[];
		expect(deck.needsEnrichment).toBe(false);
		expect(slides.some(s => s.layout === "stats")).toBe(true);
		expect(slides.some(s => s.layout === "bullets" && s.title === "주요 진행 과제 및 마감")).toBe(true);
		expect(slides.some(s => s.layout === "bullets" && s.title === "최근 관련 메일 요약")).toBe(true);
		expect(deck.seededFrom).toEqual(expect.arrayContaining(["ledger", "mail", "conversation"]));

		const rendered = renderArchetypeSpace("deck", { title: "Q4 사업 현황", data: deck.data });
		expect(verifySpaceHtml(rendered.html, rendered.state).ok).toBe(true);
	});
});

describe("colloquial Korean and English briefs", () => {
	test("detects spoken Korean/English comparisons and extracts options and natural criteria without vs", () => {
		const acPrompt = "에어컨 사야되는데 LG 휘센이랑 삼성 무풍 중에 전기세 적게 나오고 조용한거로 골라줘";
		const acInf = inferSpaceArchetype(acPrompt);
		expect(acInf.archetype).toBe("compare");
		expect(acInf.confidence).toBe("high");
		const acSeed = extractSmartSeed(acPrompt, acInf.archetype);
		const acOpts = acSeed.data.options as Record<string, unknown>[];
		expect(acOpts.map(o => o.name)).toEqual(["LG 휘센", "삼성 무풍"]);
		const acCrit = acSeed.data.criteria as string[];
		expect(acCrit).toContain("전기세/전력효율");
		expect(acCrit).toContain("저소음/소음");

		const laptopPrompt = "맥북이랑 그램 중에 가볍고 배터리 오래가는 걸로 뭐가 나아?";
		expect(inferSpaceArchetype(laptopPrompt).archetype).toBe("compare");
		const laptopSeed = extractSmartSeed(laptopPrompt, "compare");
		expect((laptopSeed.data.options as Record<string, unknown>[]).map(o => o.name)).toEqual(["맥북", "그램"]);
		expect(laptopSeed.data.criteria as string[]).toEqual(expect.arrayContaining(["무게/휴대성", "배터리"]));

		const phonePrompt = "아이폰하고 갤럭시 고민 중";
		expect(inferSpaceArchetype(phonePrompt).archetype).toBe("compare");
		expect((extractSmartSeed(phonePrompt, "compare").data.options as Record<string, unknown>[]).map(o => o.name)).toEqual(["아이폰", "갤럭시"]);

		const enBetween = "deciding between MacBook Air and ThinkPad X1 for battery and weight";
		expect(inferSpaceArchetype(enBetween).archetype).toBe("compare");
		expect((extractSmartSeed(enBetween, "compare").data.options as Record<string, unknown>[]).map(o => o.name)).toEqual(["MacBook Air", "ThinkPad X1"]);

		const enOr = "iPhone 16 or Galaxy S25 which is better?";
		expect(inferSpaceArchetype(enOr).archetype).toBe("compare");
		expect((extractSmartSeed(enOr, "compare").data.options as Record<string, unknown>[]).map(o => o.name)).toEqual(["iPhone 16", "Galaxy S25"]);
	});

	test("parses spoken Korean travel briefs, place hints, and spoken Korean currency budgets", () => {
		const jeju = "담주에 제주도 2박 갈건데 애월쪽 카페랑 흑돼지 맛집 위주로 동선 짜줘 예산은 백만원 안쪽으로";
		const jejuInf = inferSpaceArchetype(jeju);
		expect(jejuInf.archetype).toBe("planner");
		expect(jejuInf.confidence).toBe("high");
		const jejuSeed = extractSmartSeed(jeju, jejuInf.archetype);
		const days = jejuSeed.data.days as { label: string; items: Record<string, unknown>[] }[];
		expect(days).toHaveLength(3);
		expect(jejuSeed.data.budget).toBe(1_000_000);
		expect(days[0]!.items.map(i => i.title)).toEqual(["애월쪽 카페", "흑돼지 맛집"]);
		expect(days[0]!.items[0]!.place).toBe("애월");

		for (const p of ["제주도 2박 갈건데", "주말에 강릉 갈건데 동선 짜줘", "부산 1박2일 맛집 코스"]) {
			const inf = inferSpaceArchetype(p);
			expect(inf.archetype).toBe("planner");
			expect(["high", "medium"]).toContain(inf.confidence);
		}

		const budgetCases: [string, number][] = [
			["제주도 2박 예산 백만원", 1_000_000],
			["제주도 2박 예산 백만", 1_000_000],
			["강릉 여행 예산 이백만원", 2_000_000],
			["도쿄 여행 삼백만원 이내", 3_000_000],
			["부산 여행 오십만원 안쪽으로", 500_000],
			["주말 여행 삼십만원 이하", 300_000],
			["당일치기 십만원 이내", 100_000],
			["유럽 여행 천만원 이내", 10_000_000],
			["강릉 1박 50만원 안쪽으로", 500_000],
			["제주 여행 백만원 이내", 1_000_000],
		];
		for (const [text, expected] of budgetCases) {
			expect(extractSmartSeed(text, "planner").data.budget).toBe(expected);
		}
	});

	test("detects spoken Korean routine/tracker briefs and seeds spoken routine items", () => {
		const routine = "요즘 살쪄서 아침 러닝이랑 식단 체크 루틴 관리할래";
		const inf = inferSpaceArchetype(routine);
		expect(inf.archetype).toBe("tracker");
		expect(inf.confidence).toBe("high");
		const seeded = extractSmartSeed(routine, inf.archetype);
		const items = seeded.data.items as Record<string, unknown>[];
		expect(items.map(i => i.text)).toEqual(["아침 러닝", "식단 체크"]);

		for (const p of ["루틴 관리", "매일 체크", "아침 러닝이랑 식단 체크", "습관 만들기"]) {
			const r = inferSpaceArchetype(p);
			expect(r.archetype).toBe("tracker");
			expect(["high", "medium"]).toContain(r.confidence);
		}
	});
});

describe("deterministic bare one-brief seeding", () => {
	test("seeds all 6 bare 1-sentence briefs with >= 3.0 average items and zero verify warnings", () => {
		const briefs: [string, SpaceArchetype[], number][] = [
			["담주 금~일 2박3일 도쿄 여행 일정 짜줘, 항공 62만 호텔 48만, 이치란·시부야스카이 포함", ["planner"], 4],
			["노션 vs 옵시디언 vs 리니어 가격·오프라인·협업 기능 비교표 만들어줘", ["compare"], 3],
			["이번 달 회사 법인카드 지출 트래커 만들어줘: AWS 120만, 피그마 18만, 슬랙 25만", ["tracker"], 3],
			["2026 Q4 SaaS 제품 리텐션 분석 보고서 정리해줘, 핵심 지표랑 개선안 포함", ["report"], 3],
			["투자자 미팅용 시드 라운드 5장 발표 슬라이드 덱 만들어줘", ["deck"], 4],
			["AI 에이전트 프레임워크 생태계 리서치 대시보드 만들어줘", ["research", "dashboard"], 3],
		];

		let totalItems = 0;
		for (const [prompt, expectedArchs, minItems] of briefs) {
			const inferred = inferSpaceArchetype(prompt);
			expect(expectedArchs).toContain(inferred.archetype);
			const seed = extractSmartSeed(prompt, inferred.archetype);
			expect(seed.seededCount).toBeGreaterThanOrEqual(minItems);
			const rendered = renderArchetypeSpace(inferred.archetype, { title: inferred.title, data: seed.data });
			const verified = verifySpaceHtml(rendered.html, rendered.state);
			expect(verified.ok).toBe(true);
			expect(verified.errors).toEqual([]);
			expect(verified.warnings).toEqual([]);
			expect(verified.checks.noPlaceholders).toBe(true);
			totalItems += countSeededDataItems(inferred.archetype, rendered.state);
		}
		expect(totalItems / briefs.length).toBeGreaterThanOrEqual(3);
	});

	test("planner parses weekday spans, inline KRW expenses with auto budget, and middot spots", () => {
		const seed = extractSmartSeed(
			"담주 금~일 2박3일 도쿄 여행 일정 짜줘, 항공 62만 호텔 48만, 이치란·시부야스카이 포함",
			"planner",
		);
		const days = seed.data.days as { label: string; items: Record<string, unknown>[] }[];
		expect(days.map(d => d.label)).toEqual(["1일차 (금)", "2일차 (토)", "3일차 (일)"]);
		expect(seed.data.budget).toBe(1_100_000);
		expect(days[0]!.items).toEqual([
			expect.objectContaining({ title: "항공", cost: 620_000 }),
			expect.objectContaining({ title: "호텔", cost: 480_000 }),
		]);
		expect(days[1]!.items[0]).toMatchObject({ title: "이치란", place: "이치란" });
		expect(days[2]!.items[0]).toMatchObject({ title: "시부야스카이", place: "시부야스카이" });
	});

	test("report, deck, research, and dashboard ground bare briefs in topic, facets, and clamped slide counts", () => {
		const rep = extractSmartSeed("2026 Q4 SaaS 제품 리텐션 분석 보고서 정리해줘, 핵심 지표랑 개선안 포함", "report");
		const sections = rep.data.sections as { heading: string; body: string }[];
		expect(sections.length).toBe(3);
		expect(sections[0]!.heading).toContain("2026 Q4 SaaS 제품 리텐션 분석");
		expect(sections.map(s => s.heading)).toEqual(expect.arrayContaining(["핵심 지표", "개선안"]));
		expect(sections.every(s => s.body.trim().length > 10)).toBe(true);
		expect(rep.needsEnrichment).toBe(true);

		const enRep = extractSmartSeed("Q4 SaaS retention report including churn drivers and growth roadmap", "report");
		const enHeadings = (enRep.data.sections as { heading: string }[]).map(s => s.heading);
		expect(enHeadings).toEqual(expect.arrayContaining(["churn drivers", "growth roadmap"]));

		const deck5 = extractSmartSeed("투자자 미팅용 시드 라운드 5장 발표 슬라이드 덱 만들어줘", "deck");
		const slides5 = deck5.data.slides as Record<string, unknown>[];
		expect(slides5).toHaveLength(5);
		expect(slides5[0]).toMatchObject({ layout: "cover" });
		expect(slides5.slice(1).every(s => String(s.title).includes("투자자 미팅용 시드 라운드"))).toBe(true);
		expect(deck5.seededCount).toBe(4);

		const deckClampedHi = extractSmartSeed("시리즈 A 투자자 피치 20장 발표 덱 만들어줘", "deck");
		expect((deckClampedHi.data.slides as unknown[]).length).toBe(12);
		const deckClampedLo = extractSmartSeed("제품 소개 1장 슬라이드 덱 만들어줘", "deck");
		expect((deckClampedLo.data.slides as unknown[]).length).toBe(3);

		for (const arch of ["research", "dashboard"] as const) {
			const seeded = extractSmartSeed("AI 에이전트 프레임워크 생태계 리서치 대시보드 만들어줘", arch);
			expect(seeded.seededCount).toBeGreaterThanOrEqual(3);
			const rendered = renderArchetypeSpace(arch, { title: "AI 에이전트 프레임워크 생태계", data: seeded.data });
			const verified = verifySpaceHtml(rendered.html, rendered.state);
			expect(verified.ok).toBe(true);
			expect(verified.warnings).toEqual([]);
		}
	});

	test("applySpaceItemOps toggleItem syncs tracker status alongside done", () => {
		const base = { items: [{ id: "t1", text: "비자 준비", status: "todo", done: false }] };
		const proto = new Set(["__proto__", "constructor", "prototype"]);
		const fail = (m: string, s: number): never => { throw new Error(`${s}:${m}`); };
		const r1 = applySpaceItemOps(base, { toggleItem: { id: "t1" } }, () => {}, proto, fail);
		expect((r1.data.items as Record<string, unknown>[])[0]).toMatchObject({ id: "t1", done: true, status: "done" });
		const r2 = applySpaceItemOps(r1.data, { toggleItem: { id: "t1" } }, () => {}, proto, fail);
		expect((r2.data.items as Record<string, unknown>[])[0]).toMatchObject({ id: "t1", done: false, status: "todo" });
	});

	test("extractCleanTitle strips multi-sentence colloquial phrasing and parsePlanItem ignores email/ssh @hosts", () => {
		const inf = inferSpaceArchetype("신혼여행 스페이스 하나 만들자. 몰디브 숙소 골라야하고 항공권이랑 이런것도 다 표기해야함");
		expect(inf.title).toBe("신혼여행");
		expect(inf.title.length).toBeLessThanOrEqual(24);

		const seed = extractSmartSeed("1일차: 10:00 ssh user@10.0.0.1 점검, 14:00 리조트 체크인 @말레공항", "planner");
		const items = (seed.data.days as { items: Record<string, unknown>[] }[])[0]!.items;
		expect(items[0]!.place).toBeUndefined();
		expect(items[1]!.place).toBe("말레공항");
	});
});
