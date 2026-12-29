import { expect, test } from "bun:test";
import { parseMarkdownToReport } from "./spaces-arch-report.ts";
import {
	ARCHETYPE_CATALOG,
	buildArchetypeSpace,
	isSpaceArchetype,
	renderArchetypeSpace,
	SPACE_ARCHETYPES,
	STUDIO_KIT_SPEC,
} from "./spaces-archetypes.ts";
import { verifySpaceHtml } from "./spaces-verify.ts";

test("ARCHETYPE_CATALOG lists all 7 archetypes and isSpaceArchetype validates values", () => {
	expect(ARCHETYPE_CATALOG.map(x => x.id)).toEqual([...SPACE_ARCHETYPES]);
	expect(SPACE_ARCHETYPES).toContain("report");
	expect(SPACE_ARCHETYPES).toContain("deck");
	for (const id of SPACE_ARCHETYPES) expect(isSpaceArchetype(id)).toBe(true);
	expect(isSpaceArchetype("unknown")).toBe(false);
	expect(isSpaceArchetype(null)).toBe(false);
});

test("all 7 archetypes render valid self-contained HTML passing verifySpaceHtml with dotzSpace.bind", () => {
	const samples: Record<(typeof SPACE_ARCHETYPES)[number], Record<string, unknown>> = {
		tracker: {
			items: [
				{ id: "a", text: "여권 챙기기", done: false, tag: "필수", due: "2026-05-10", note: "만료일 확인" },
				{ id: "b", text: "어댑터 준비", done: true, tag: "전자" },
			],
		},
		planner: {
			budget: 500000,
			days: [
				{
					id: "d1",
					label: "1일차",
					items: [
						{ id: "p1", time: "09:30", title: "공항 이동", place: "인천공항", cost: 18000, done: false },
						{ id: "p2", time: "14:00", title: "호텔 체크인", place: "신주쿠", cost: 180000, done: false },
					],
				},
			],
		},
		compare: {
			criteria: ["가격", "휴대성", "배터리"],
			options: [
				{ id: "o1", name: "맥북 에어", price: "159만원", score: 9.2, pros: ["가벼움"], cons: ["포트 적음"], picked: true },
				{ id: "o2", name: "맥북 프로", price: "239만원", score: 9.5, pros: ["성능 우수"], cons: ["무거움"], picked: false },
			],
		},
		research: {
			notes: [
				{ id: "n1", title: "경쟁사 요금제", summary: "팀 플랜 월 20달러 기준", url: "https://example.org/pricing", tags: ["가격", "SaaS"], pinned: true },
			],
		},
		dashboard: {
			metrics: [
				{ id: "m1", label: "주간 활성 사용자", value: "1,420", prev: "1,180", unit: "명", tone: "ok" },
				{ id: "m2", label: "오류율", value: "0.4", prev: "0.9", unit: "%", tone: "warn" },
			],
			items: [
				{ id: "i1", title: "결제 워커", detail: "응답 지연 정상 범위", status: "ok", updatedAt: "방금" },
			],
		},
		report: {
			author: "분석팀",
			date: "2026-12-25",
			theme: "paper",
			summary: "4분기 핵심 성과를 정리한 요약입니다.",
			metrics: [{ id: "rm1", label: "월 매출", value: "4.2억", prev: "3.8억", tone: "ok" }],
			sections: [
				{
					id: "sec-1",
					heading: "성장 요약",
					body: "유료 전환율이 상승했습니다.",
					callout: "모바일 온보딩 개선이 핵심 동력이었어요.",
					table: { headers: ["월", "매출"], rows: [["10월", "1.3억"], ["11월", "1.4억"]] },
				},
			],
			sources: [{ title: "내부 실적 집계", note: "2026 Q4" }],
		},
		deck: {
			theme: "clean",
			sourcePptx: "/tmp/q4-review.pptx",
			slides: [
				{ id: "s1", layout: "cover", title: "2026 Q4 리뷰", subtitle: "주요 지표와 다음 계획", notes: "오프닝 멘트" },
				{ id: "s2", layout: "bullets", title: "핵심 성과", bullets: ["전환율 12% 상승", "응답 속도 35% 단축"] },
				{ id: "s3", layout: "stats", title: "지표 요약", kpis: [{ label: "MAU", value: "14,200", unit: "명" }] },
				{ id: "s4", layout: "quote", title: "고객 피드백", quote: "보고서와 발표 준비 시간이 절반으로 줄었어요", author: "운영 리드" },
			],
		},
	};

	for (const archetype of SPACE_ARCHETYPES) {
		const rendered = buildArchetypeSpace(archetype, {
			title: `${archetype} 테스트`,
			subtitle: "서브 설명이에요",
			data: samples[archetype],
		});
		const verified = verifySpaceHtml(rendered.html, rendered.state);
		expect(verified.ok).toBe(true);
		expect(verified.errors).toEqual([]);
		expect(verified.warnings).toEqual([]);
		expect(rendered.html).toContain("S.bind(");
		expect(rendered.html).toContain("window.dotzSpace");
		expect(rendered.html).toContain("dz-wrap");
	}
});

test("archetype fixes keep ephemeral state local, remove dead events/raw icons, and support pros/cons & readonly", () => {
	const tr = renderArchetypeSpace("tracker", { title: "체크" });
	expect(tr.html).not.toContain("dz-rerender");
	expect(tr.html).not.toContain("d.filter=filter");
	expect(tr.html).toContain("data-edit-only");

	const pl = renderArchetypeSpace("planner", { title: "플랜" });
	expect(pl.html).not.toContain("d.activeDay=activeDay");
	expect(pl.html).toContain("data-edit-only");

	const cp = renderArchetypeSpace("compare", { title: "비교" });
	expect(cp.html).toContain('id="cp-pros"');
	expect(cp.html).toContain('id="cp-cons"');

	const rs = renderArchetypeSpace("research", { title: "노트" });
	expect(rs.html).not.toContain("★");
	expect(rs.html).toContain("@media(max-width:560px)");

	const db = renderArchetypeSpace("dashboard", { title: "대시" });
	expect(db.html).toContain('t==="ok"?"정상"');

	const rp = renderArchetypeSpace("report", { title: "리포트" });
	expect(rp.html).toContain('data-dotz-kit="editorial"');
	expect(rp.html).toContain("S.renderChart");
	expect(rp.html).toContain("res.ok!==false");
	expect(rp.html).toContain("S.loadImage");
	expect(rp.html).toContain("S.print");

	const dk = renderArchetypeSpace("deck", { title: "발표" });
	expect(dk.html).toContain('data-dotz-kit="deck"');
	expect(dk.html).toContain("res.ok!==false");
	expect(dk.html).toContain("S.setContext");
	expect(dk.html).toContain("S.print");
});

test("parseMarkdownToReport extracts headings, tables, charts, callouts, images, and sources", () => {
	const md = [
		"# 2026 시장 분석 리포트",
		"",
		"전체 시장은 전년 대비 18% 성장했습니다.",
		"",
		"## 핵심 수치",
		"",
		"> 가장 큰 변화는 모바일 전환율 개선입니다.",
		"",
		"| 분기 | 매출 |",
		"| --- | --- |",
		"| Q3 | 12억 |",
		"| Q4 | 15억 |",
		"",
		"```chart",
		'{"type":"bar","title":"분기 매출","data":[{"label":"Q3","value":12},{"label":"Q4","value":15}]}',
		"```",
		"",
		"![매출 추이](asset:abc123-chart.png)",
		"",
		"## 참고 자료",
		"- [공식 리포트](https://example.org/report)",
	].join("\n");

	const parsed = parseMarkdownToReport(md, { author: "리서치팀", theme: "paper" });
	expect(parsed.title).toBe("2026 시장 분석 리포트");
	expect(parsed.state.theme).toBe("paper");
	expect(parsed.state.summary).toContain("18% 성장");
	const secs = parsed.state.sections as Record<string, unknown>[];
	expect(secs.length).toBe(1);
	expect(secs[0]?.heading).toBe("핵심 수치");
	expect(secs[0]?.callout).toContain("모바일 전환율");
	expect((secs[0]?.table as { headers: string[]; rows: string[][] }).rows.length).toBe(2);
	expect((secs[0]?.chart as { type: string }).type).toBe("bar");
	expect(secs[0]?.imagePath).toBe("asset:abc123-chart.png");
	expect((parsed.state.sources as { title: string; url?: string }[])[0]?.title).toBe("공식 리포트");
});

test("renderArchetypeSpace escapes untrusted title and subtitle cleanly", () => {
	const rendered = renderArchetypeSpace("tracker", {
		title: `<img src=x onerror="alert(1)">`,
		subtitle: `</title><script>evil()</script>`,
	});
	expect(rendered.html).not.toContain("<img src=x");
	expect(rendered.html).not.toContain("<script>evil()</script>");
	expect(rendered.html).toContain("&lt;img src=x");
	const verified = verifySpaceHtml(rendered.html, rendered.state);
	expect(verified.ok).toBe(true);
});

test("redesign keeps form IDs, collapsible drawers, embed bootstrap, report TOC dedup, and deck auto theme", () => {
	const tr = renderArchetypeSpace("tracker", { title: "체크" });
	expect(tr.html).toContain('id="tr-form"');
	expect(tr.html).toContain('id="tr-board"');
	expect(tr.html).toContain('location.search.indexOf("embed=1")');

	const pl = renderArchetypeSpace("planner", { title: "일정" });
	expect(pl.html).toContain('id="pl-form" hidden');
	expect(pl.html).toContain('id="pl-add-btn"');

	const cp = renderArchetypeSpace("compare", { title: "비교" });
	expect(cp.html).toContain('id="cp-form" hidden');
	expect(cp.html).toContain('id="cp-verdict"');
	expect(cp.html).toContain('id="cp-table-wrap"');

	const rs = renderArchetypeSpace("research", { title: "리서치" });
	expect(rs.html).toContain('id="rs-form" hidden');
	expect(rs.html).toContain("hostOf(");

	const db = renderArchetypeSpace("dashboard", { title: "현황" });
	expect(db.html).toContain("buildBarChart");
	expect(db.html).toContain('id="db-filters"');

	const rp = renderArchetypeSpace("report", {
		title: "리포트",
		data: { sections: [{ id: "s1", heading: "1. 핵심 성과 요약", body: "내용" }] },
	});
	expect(rp.html).toContain("function cleanHeading(");

	const dk = renderArchetypeSpace("deck", { title: "발표" });
	expect(dk.state.theme).toBe("auto");
	expect(dk.html).toContain('THEMES=["auto","paper","dark"]');
	expect(dk.html).toContain("dk-thumb-t");
});

test("core archetypes include distinct moods, kanban stages, planner reorder/budget rail, and compare studio controls", () => {
	const tr = renderArchetypeSpace("tracker", {
		title: "작업",
		data: {
			items: [
				{ id: "1", text: "설계", status: "doing" },
				{ id: "2", text: "배포", done: true },
			],
		},
	});
	expect(tr.html).toContain('data-mood="focus"');
	expect(tr.html).toContain("data-stage");
	expect(tr.state.items).toEqual([
		{ id: "1", text: "설계", status: "doing", done: false },
		{ id: "2", text: "배포", status: "done", done: true },
	]);

	const pl = renderArchetypeSpace("planner", { title: "여행" });
	expect(pl.html).toContain('data-mood="travel"');
	expect(pl.html).toContain("pl-layout");
	expect(pl.html).toContain("pl-seg-bar");
	expect(pl.html).toContain('data-move="up"');
	expect(pl.html).toContain('data-move="down"');

	const cp = renderArchetypeSpace("compare", { title: "노트북" });
	expect(cp.html).toContain('data-mood="commerce"');
	expect(cp.html).toContain('id="cp-sort"');
	expect(cp.html).toContain("data-crit");
	expect(cp.html).toContain("scoreRing(");
	expect(cp.html).toContain("data-act-ledger");
	expect(cp.html).toContain("원장에 결정 등록");
	expect(cp.html).toContain("S.runAction");

	expect(pl.html).toContain('id="pl-remind-btn"');
	expect(pl.html).toContain("리마인더 등록");
	expect(pl.html).toContain("schedule_reminder");

	expect(tr.html).toContain("data-ledger");
	expect(tr.html).toContain("원장에 등록");
	expect(tr.html).toContain("create_ledger");

	expect(STUDIO_KIT_SPEC.htmlAttr).toBe('data-dotz-kit="studio"');
	expect(STUDIO_KIT_SPEC.layoutClasses).toContain(".st-shell");
	expect(STUDIO_KIT_SPEC.jsApi.global).toBe("window.dotzStudio");
	expect(STUDIO_KIT_SPEC.actionsApi.method).toBe("window.dotzSpace.runAction(action)");
});

test("planner preserves cancelled/status/note and excludes cancelled cost; compare parsePrice handles compound KRW and non-unit text", () => {
	const pl = renderArchetypeSpace("planner", {
		title: "오사카 일정",
		data: {
			days: [{ id: "day-1", label: "1일차", items: [{ id: "p-1", time: "15:00", title: "호텔 체크인", cost: 200_000, done: false, cancelled: true, status: "cancelled", note: "자동 감지: 예약 취소" }] }],
		},
	});
	const pItem = ((pl.state.days as Array<{ items: Record<string, unknown>[] }>)[0]!.items)[0]!;
	expect(pItem).toMatchObject({ id: "p-1", cancelled: true, status: "cancelled", note: "자동 감지: 예약 취소" });
	expect(pl.html).toContain("취소됨");
	expect(pl.html).toContain("arr[j].cancelled===true");
	expect(pl.html).toContain("items[c].cancelled===true");
	expect(pl.html).toContain("pl-note");

	const cp = renderArchetypeSpace("compare", { title: "매물 비교" });
	const fnMatch = /function parsePrice\(raw\)\{[\s\S]*?\n\}/.exec(cp.html);
	expect(fnMatch).not.toBeNull();
	const parsePrice = new Function(`${fnMatch![0]}; return parsePrice;`)() as (v: unknown) => number | null;
	expect(parsePrice("7억 2천만원")).toBe(720_000_000);
	expect(parsePrice("7억 2,500만원")).toBe(725_000_000);
	expect(parsePrice("3만 5천원")).toBe(35_000);
	expect(parsePrice("54만원")).toBe(540_000);
	expect(parsePrice("1200원 (만족도 높음)")).toBe(1200);
	expect(parsePrice("만족도 9.5")).toBe(9.5);
	expect(parsePrice("$1,299 (만족도 1위)")).toBe(1299);
});

test("archetypes hide ask/pptx controls in readonly, use dotzSpace copyText/downloadFile, and re-render charts on theme change", () => {
	for (const arch of ["tracker", "planner", "compare", "research", "dashboard", "report", "deck"] as const) {
		const out = renderArchetypeSpace(arch, { title: "테스트" });
		expect(out.html).toMatch(/id="dz-ask"[^>]*data-edit-only/);
	}
	const rs = renderArchetypeSpace("research", { title: "리서치" });
	expect(rs.html).toContain('data-ask-note="\'+S.esc(note.id)+\'" data-edit-only');
	expect(rs.html).toContain("S.copyText(u)");

	const rp = renderArchetypeSpace("report", { title: "리포트" });
	expect(rp.html).toContain('data-ask-sec="\'+S.esc(sec.id)+\'" data-no-print data-edit-only');
	expect(rp.html).toContain("S.copyText(u)");
	expect(rp.html).toContain('window.addEventListener("dotz-space:theme"');

	const dk = renderArchetypeSpace("deck", { title: "덱", data: { sourcePptx: "/tmp/a.pptx" } });
	expect(dk.html).toContain('id="dk-pptx" data-edit-only hidden');
	expect(dk.html).toContain("S.downloadFile(latestData.sourcePptx)");
	expect(dk.html).toContain('window.addEventListener("dotz-space:theme"');
	expect(dk.html).toContain('prefix!=="pr"&&isDarkDeck()');
});
