import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	loadPreferences,
	parsePrefPrice,
	preferenceSummaryForContext,
	recordCommunicationTonePreference,
	recordNaturalPreference,
	recordSpacePreference,
	removePreference,
	updatePreference,
	upsertPreference,
} from "./preference-graph.ts";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-pref-graph-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("preference-graph", () => {
	test("upserts, increments count & weight up to 1.0, persists with 0600, updates, and removes", () => {
		const first = upsertPreference(dir, {
			category: "compare_criteria",
			signal: "선호 후보 기준: 가벼운 무게, 긴 배터리",
			evidence: "노트북 비교 (맥북 에어)",
			weight: 0.6,
		});
		expect(first.count).toBe(1);
		expect(first.weight).toBe(0.6);

		const mode = statSync(join(dir, "preferences.json")).mode & 0o777;
		expect(mode).toBe(0o600);

		const second = upsertPreference(dir, {
			category: "compare_criteria",
			signal: "선호 후보 기준: 가벼운 무게, 긴 배터리",
			evidence: "출장 노트북 비교 (그램)",
		});
		expect(second.id).toBe(first.id);
		expect(second.count).toBe(2);
		expect(second.weight).toBe(0.75);

		upsertPreference(dir, { category: "compare_criteria", signal: "선호 후보 기준: 가벼운 무게, 긴 배터리" });
		const maxed = upsertPreference(dir, { category: "compare_criteria", signal: "선호 후보 기준: 가벼운 무게, 긴 배터리" });
		expect(maxed.count).toBe(4);
		expect(maxed.weight).toBe(1);

		const pinned = updatePreference(dir, first.id, { pinned: true, muted: false });
		expect(pinned?.pinned).toBe(true);
		expect(pinned?.muted).toBeUndefined();

		const muted = updatePreference(dir, first.id, { muted: true });
		expect(muted?.muted).toBe(true);

		expect(loadPreferences(dir)).toHaveLength(1);
		expect(removePreference(dir, first.id)).toBe(true);
		expect(removePreference(dir, first.id)).toBe(false);
		expect(loadPreferences(dir)).toEqual([]);
	});

	test("records preferences from compare picks and planner budgets", () => {
		const prevCmp = {
			options: [
				{ id: "o1", name: "맥북 에어", price: "159만원", score: 8.8, pros: ["긴 배터리", "가벼운 무게"], picked: false },
				{ id: "o2", name: "워크스테이션", price: "320만원", score: 9.2, pros: ["강력한 GPU"], picked: false },
			],
		};
		const nextCmp = {
			options: [
				{ ...prevCmp.options[0], picked: true },
				prevCmp.options[1],
			],
		};

		const recordedCmp = recordSpacePreference(dir, { id: "cmp-1", title: "노트북 비교", archetype: "compare" }, prevCmp, nextCmp);
		expect(recordedCmp.length).toBeGreaterThanOrEqual(1);
		expect(recordedCmp.some(p => p.category === "compare_criteria" && p.signal.includes("긴 배터리"))).toBe(true);
		expect(recordedCmp.some(p => p.signal.includes("가성비"))).toBe(true);

		const noop = recordSpacePreference(dir, { id: "cmp-1", title: "노트북 비교", archetype: "compare" }, nextCmp, nextCmp);
		expect(noop).toEqual([]);

		const recordedTrip = recordSpacePreference(
			dir,
			{ id: "trip-1", title: "도쿄 여행", archetype: "planner" },
			{ days: [{ id: "day-1", label: "1일차", items: [] }] },
			{ days: [{ id: "day-1", label: "1일차", items: [] }, { id: "day-2", label: "2일차", items: [] }], budget: 1_200_000 },
		);
		expect(recordedTrip).toHaveLength(1);
		expect(recordedTrip[0]!.category).toBe("travel_style");
		expect(recordedTrip[0]!.signal).toContain("실속 여행 예산대");
		expect(recordedTrip[0]!.evidence).toContain("1,200,000원");
	});

	test("preferenceSummaryForContext prioritizes pinned items, excludes muted, matches query, and bounds maxChars", () => {
		const pMuted = upsertPreference(dir, { category: "compare_criteria", signal: "무시할 기준", weight: 1, muted: true });
		const pPin = upsertPreference(dir, { category: "decision_habit", signal: "항상 총소유비용 확인", weight: 0.4, pinned: true });
		upsertPreference(dir, { category: "travel_style", signal: "여유 여행 예산대 (도쿄 호텔)", weight: 0.8 });
		upsertPreference(dir, { category: "communication_tone", signal: "간결한 결론 우선 말투", weight: 0.9 });

		const summary = preferenceSummaryForContext(dir, "도쿄 여행 호텔 예산 계획", 240);
		expect(summary).not.toContain(pMuted.signal);
		expect(summary.split("\n")[0]).toContain(pPin.signal);
		expect(summary).toContain("여유 여행 예산대");
		expect(summary.length).toBeLessThanOrEqual(240);

		const tight = preferenceSummaryForContext(dir, "도쿄 여행", 60);
		expect(tight.length).toBeLessThanOrEqual(60);
	});

	test("recordCommunicationTonePreference learns actionable tone rules and ignores vague complaints", () => {
		expect(recordCommunicationTonePreference(dir, "여전히 안되네")).toBeNull();
		expect(recordCommunicationTonePreference(dir, "이거 좀 이상해 별로야")).toBeNull();
		expect(loadPreferences(dir)).toEqual([]);

		const first = recordCommunicationTonePreference(dir, "결론부터 짧게 말해줘", "오너 교정");
		expect(first).not.toBeNull();
		expect(first?.category).toBe("communication_tone");
		expect(first?.evidence).toBe("오너 교정");

		const aiTone = recordCommunicationTonePreference(dir, "표현이 너무 AI 티 나고 딱딱해");
		expect(aiTone?.signal).toContain("AI 티");

		const polite = recordCommunicationTonePreference(dir, "고객 답장은 존댓말 해요체로 써줘");
		expect(polite?.signal).toContain("존댓말");

		const oneBrief = recordCommunicationTonePreference(dir, "묻지 말고 바로 한 번에 끝내줘");
		expect(oneBrief?.signal).toContain("원브리프");

		const tablePref = recordCommunicationTonePreference(dir, "앞으로는 표로 정리해줘");
		expect(tablePref?.signal).toContain("표·불릿");

		const repeated = recordCommunicationTonePreference(dir, "결론 우선으로 답해줘");
		expect(repeated?.count).toBe(2);
		expect(loadPreferences(dir).every(p => p.category === "communication_tone")).toBe(true);
	});

	test("recordNaturalPreference learns from casual Korean/English preferences and guards against questions, commands, chatter, and long docs", () => {
		expect(recordNaturalPreference(dir, "도쿄 호텔 15만원 이하 어떨까")).toEqual([]);
		expect(recordNaturalPreference(dir, "배터리 오래 가는 노트북 추천해줘")).toEqual([]);
		expect(recordNaturalPreference(dir, "가성비 좋은 숙소 알려줘")).toEqual([]);
		expect(recordNaturalPreference(dir, "직항 위주로 잡을까?")).toEqual([]);
		expect(recordNaturalPreference(dir, "/model sonnet")).toEqual([]);
		expect(recordNaturalPreference(dir, "오늘 점심에 김치찌개 먹었어")).toEqual([]);
		expect(recordNaturalPreference(dir, `${"가".repeat(501)} 선호해`)).toEqual([]);
		expect(loadPreferences(dir)).toEqual([]);

		const r1 = recordNaturalPreference(dir, "앞으로 보고서나 답변은 결론부터 3줄로 써줘");
		expect(r1.length).toBeGreaterThanOrEqual(1);
		expect(r1.length).toBeLessThanOrEqual(2);
		expect(r1.some(p => p.category === "communication_tone" && p.signal.includes("결론부터"))).toBe(true);

		const r2 = recordNaturalPreference(dir, "표 말고 짧은 불릿으로 정리해줘");
		expect(r2).toHaveLength(1);
		expect(r2[0]!.signal).toContain("표 대신 짧은 불릿");

		const r3 = recordNaturalPreference(dir, "존댓말 말고 반말로 편하게 해줘");
		expect(r3).toHaveLength(1);
		expect(r3[0]!.signal).toContain("반말");
		expect(r3.some(p => p.signal.includes("존댓말"))).toBe(false);

		const r4 = recordNaturalPreference(dir, "AI 티 빼고 자연스럽게");
		expect(r4).toHaveLength(1);
		expect(r4[0]!.signal).toContain("AI 티");

		const r5 = recordNaturalPreference(dir, "호텔은 역세권 15만원 이하가 좋아");
		expect(r5).toHaveLength(2);
		expect(r5.every(p => p.category === "travel_style")).toBe(true);
		expect(r5.some(p => p.signal.includes("15만원"))).toBe(true);
		expect(r5.some(p => p.signal.includes("역세권"))).toBe(true);

		const r6 = recordNaturalPreference(dir, "여행 숙소는 20만원 안쪽으로");
		expect(r6).toHaveLength(1);
		expect(r6[0]!.category).toBe("travel_style");
		expect(r6[0]!.signal).toContain("20만원");

		const r7 = recordNaturalPreference(dir, "나는 가성비 좋은 숙소 선호해");
		expect(r7).toHaveLength(1);
		expect(r7[0]!.category).toBe("travel_style");
		expect(r7[0]!.signal).toContain("가성비");

		const r8 = recordNaturalPreference(dir, "직항 위주로 잡아줘");
		expect(r8).toHaveLength(1);
		expect(r8[0]!.category).toBe("travel_style");
		expect(r8[0]!.signal).toContain("직항");

		const r9 = recordNaturalPreference(dir, "나는 배터리 오래 가는 걸 최우선으로 봐");
		expect(r9).toHaveLength(1);
		expect(r9[0]!.category).toBe("compare_criteria");
		expect(r9[0]!.signal).toContain("배터리");

		const r10 = recordNaturalPreference(dir, "가성비 위주로 골라줘");
		expect(r10).toHaveLength(1);
		expect(r10[0]!.category).toBe("decision_habit");
		expect(r10[0]!.signal).toContain("가성비");

		const r11 = recordNaturalPreference(dir, "무조건 가벼운 게 최고야");
		expect(r11).toHaveLength(1);
		expect(r11[0]!.category).toBe("compare_criteria");
		expect(r11[0]!.signal).toContain("가벼운");

		const r12 = recordNaturalPreference(dir, "조용하고 전기세 적게 나오는 걸 선호해");
		expect(r12).toHaveLength(2);
		expect(r12.every(p => p.category === "compare_criteria")).toBe(true);
		expect(r12.some(p => p.signal.includes("저소음"))).toBe(true);
		expect(r12.some(p => p.signal.includes("전기세"))).toBe(true);

		const r13 = recordNaturalPreference(dir, "I always prefer direct flights and lightweight laptops");
		expect(r13).toHaveLength(2);
		expect(r13.some(p => p.signal.includes("직항"))).toBe(true);
		expect(r13.some(p => p.signal.includes("가벼운"))).toBe(true);
		expect(r13.find(p => p.signal.includes("직항"))?.count).toBe(2);
	});

	test("loadPreferences caches by stat signature, isolates caller mutations, and refreshes on external write or removal", () => {
		upsertPreference(dir, { category: "communication_tone", signal: "짧고 간결한 답변 선호", weight: 0.8 });
		const first = loadPreferences(dir);
		expect(first).toHaveLength(1);
		first[0]!.signal = "mutated";
		first.push({ id: "fake", category: "decision_habit", signal: "fake", weight: 1, count: 1, updatedAt: "2026-01-01T00:00:00Z" });

		const second = loadPreferences(dir);
		expect(second).toHaveLength(1);
		expect(second[0]!.signal).toBe("짧고 간결한 답변 선호");

		writeFileSync(join(dir, "preferences.json"), JSON.stringify([
			{ id: "ext-1", category: "travel_style", signal: "외부에서 수정된 선호 기준", weight: 0.9, count: 2, updatedAt: "2026-12-14T00:00:00Z" },
		]));
		const reloaded = loadPreferences(dir);
		expect(reloaded).toHaveLength(1);
		expect(reloaded[0]!.id).toBe("ext-1");

		rmSync(join(dir, "preferences.json"), { force: true });
		expect(loadPreferences(dir)).toEqual([]);
	});

	test("applies negation guards in tone rules, parses compound KRW prices only, scrubs PII in space preferences, and quarantines corrupt preferences.json", () => {
		recordCommunicationTonePreference(dir, "존댓말 말고 반말로 말해줘");
		let prefs = loadPreferences(dir);
		expect(prefs.some(p => p.signal.includes("반말"))).toBe(true);
		expect(prefs.some(p => p.signal.includes("존댓말"))).toBe(false);

		rmSync(join(dir, "preferences.json"), { force: true });
		recordCommunicationTonePreference(dir, "반말 말고 존댓말로 말해줘");
		prefs = loadPreferences(dir);
		expect(prefs.some(p => p.signal.includes("존댓말"))).toBe(true);
		expect(prefs.some(p => p.signal.includes("반말"))).toBe(false);

		rmSync(join(dir, "preferences.json"), { force: true });
		recordCommunicationTonePreference(dir, "표 말고 불릿으로 정리해줘");
		prefs = loadPreferences(dir);
		expect(prefs).toHaveLength(1);
		expect(prefs[0]!.signal).toContain("표 대신 짧은 불릿");

		rmSync(join(dir, "preferences.json"), { force: true });
		recordCommunicationTonePreference(dir, "불릿 말고 표로 정리해줘");
		prefs = loadPreferences(dir);
		expect(prefs).toHaveLength(1);
		expect(prefs[0]!.signal).toContain("불릿 대신 표");

		rmSync(join(dir, "preferences.json"), { force: true });
		recordNaturalPreference(dir, "존댓말 말고 반말로 해줘. 호텔은 역세권 15만원 이하가 좋아", "오너 대화", { skipTone: true });
		prefs = loadPreferences(dir);
		expect(prefs.some(p => p.category === "communication_tone")).toBe(false);
		expect(prefs.some(p => p.category === "travel_style")).toBe(true);

		expect(parsePrefPrice("5천만원")).toBe(50_000_000);
		expect(parsePrefPrice("7억 2천만원")).toBe(720_000_000);
		expect(parsePrefPrice("3억 5천")).toBe(350_000_000);
		expect(parsePrefPrice("500만원")).toBe(5_000_000);
		expect(parsePrefPrice("8만 5천원")).toBe(85_000);
		expect(parsePrefPrice("$500")).toBeNull();
		expect(parsePrefPrice("USD 1200")).toBeNull();
		expect(parsePrefPrice("€99")).toBeNull();
		expect(parsePrefPrice("EUR 99")).toBeNull();
		expect(parsePrefPrice("¥15,000")).toBeNull();
		expect(parsePrefPrice("15,000엔")).toBeNull();
		expect(parsePrefPrice("200달러")).toBeNull();
		expect(parsePrefPrice("150불")).toBeNull();
		expect(parsePrefPrice("150 불 정도")).toBeNull();
		expect(parsePrefPrice("선불 50,000원")).toBe(50_000);

		rmSync(join(dir, "preferences.json"), { force: true });
		expect(recordCommunicationTonePreference(dir, "발표 정리해줘")).toBeNull();
		expect(recordCommunicationTonePreference(dir, "목표 작성해줘")).toBeNull();
		expect(recordNaturalPreference(dir, "앞으로 발표 정리와 목표 작성은 항상 우선 처리해줘")).toEqual([]);
		expect(loadPreferences(dir)).toEqual([]);

		rmSync(join(dir, "preferences.json"), { force: true });
		const recorded = recordSpacePreference(
			dir,
			{ id: "sec-cmp", title: "업체 비교", archetype: "compare" },
			{ options: [{ id: "o1", name: "secret@company.test", pros: ["sk-abcdefghij123456", "빠른 응답"], note: "010-1234-5678", picked: false }] },
			{ options: [{ id: "o1", name: "secret@company.test", pros: ["sk-abcdefghij123456", "빠른 응답"], note: "010-1234-5678", picked: true }] },
		);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]!.signal).toContain("빠른 응답");
		expect(JSON.stringify(recorded)).not.toContain("sk-abcdefghij123456");
		expect(JSON.stringify(recorded)).not.toContain("010-1234-5678");
		expect(JSON.stringify(recorded)).not.toContain("secret@company.test");

		writeFileSync(join(dir, "preferences.json"), "{broken json");
		expect(loadPreferences(dir)).toEqual([]);
		const files = readdirSync(dir);
		expect(files.some(f => f.startsWith("preferences.json.corrupt-"))).toBe(true);
		expect(files.includes("preferences.json")).toBe(false);
	});
});
