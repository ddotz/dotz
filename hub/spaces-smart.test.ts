import { describe, expect, test } from "bun:test";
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
});
