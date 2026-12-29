import { afterAll, expect, test } from "bun:test";
import { fakeHub, json, on } from "./test-web.ts";

// A time list in a chat answer (web/js/02-basic-markdown.js timeRowsHtml), drawn in a headless browser: rows in one card for an answer, a
// plain list or text for anything else, the words on screen in a copied selection.
const ts = (n: number) => `2026-11-04T08:${String(10 + n).padStart(2, "0")}:00.000Z`;
const answer = (n: number, text: string) => ({ ts: ts(n), kind: "out", source: "orchestrator", target: "web", text });
const events = [
	answer(0, "오늘 일정은 두 개예요.\n\n- 10:00 팀 주간 회의\n- 13:30 치과 예약 · 강남역 · 2번 출구"),
	answer(1, "섞인 목록이에요.\n\n- 10:00 팀 주간 회의\n- 13:30 치과 예약\n- 장 보기"),
	answer(2, "한 줄이에요.\n\n- 10:00 팀 주간 회의"),
	answer(3, "코드예요.\n\n```\n- 10:00 팀 주간 회의\n- 13:30 치과 예약\n```"),
	answer(4, "| 시각 | 일 |\n|---|---|\n| 10:00 | 회의 |\n| 13:30 | 치과 |"),
	{ ts: ts(5), kind: "in", source: "web", target: "web", text: "- 10:00 팀 주간 회의\n- 13:30 치과 예약" },
	answer(6, "아침 브리핑이에요.\n\n- 09:00 스탠드업\n- 11:00 리뷰\n\n메일 3통이 왔어요."),
	answer(7, "12.21 월요일 아침 브리핑이에요.\n\n오늘 일정 0개\n\n새 메일 5통, 답장할 메일 0통이에요.\n\n장부 마감/할 일\n- 12.22 마감: 회의"),
	answer(8, "12.21 월요일 아침 브리핑이에요.\n\n오늘 일정 1개\n- 10:00 회의\n\n새 메일 5통, 답장할 메일 0통이에요."),
	answer(9, "12.21 월요일 아침 브리핑이에요.\n\n새 메일 5통, 답장할 메일 0통이에요.\n\n장부 마감/할 일\n- 12.22 마감: 회의"),
	answer(10, "아침 브리핑을 보냈어요.\n\n- 10:00 팀 주간 회의"),
];
const hub = fakeHub({
	api: (_req, url) => {
		if (url.pathname === "/api/history") return json({ target: url.searchParams.get("target"), events: url.searchParams.get("target") === "main" ? events : [] });
		if (url.pathname === "/api/activity") return json({ items: [], more: false, history: false });
		if (url.pathname === "/api/notices") return json({ unread: 0, items: [] });
	},
});
const view = await hub.view({ width: 390, height: 844 });
afterAll(() => hub.stop());
const { waitFor } = on(view);
const page = async <T>(expr: string) => (await view.evaluate(`JSON.stringify(${expr})`).then(s => JSON.parse(s as string))) as T;
const msg = (i: number) => `[...document.querySelectorAll(".bm, .ub")].filter(m => m.querySelector(".md, .hcb") || m.matches(".ub"))[${i}]`;
const shape = (i: number) => page<{ cards: number; rows: number; lis: number; pre: number; table: number }>(`(m => ({ cards: m.querySelectorAll(".hcb-card, .ans-card:has(.rc-row)").length, rows: m.querySelectorAll(".rc-row").length, lis: m.querySelectorAll("li").length, pre: m.querySelectorAll("pre").length, table: m.querySelectorAll("table").length }))(${msg(i)})`);

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof openTarget === "function" && S`);
await view.evaluate(`(openTarget("main", "chat"), 0)`);
await waitFor(`${msg(events.length - 1)} !== undefined`);

test("two time lines in an answer are key-column rows in one card, the detail kept whole", async () => {
	expect(await shape(0)).toEqual({ cards: 1, rows: 2, lis: 0, pre: 0, table: 0 });
	const got = await page<{ k: string[]; w: string[]; d: string[]; same: boolean; over: boolean }>(`(m => ({
		k: [...m.querySelectorAll(".rc-k")].map(e => e.textContent), w: [...m.querySelectorAll(".rc-w b")].map(e => e.textContent), d: [...m.querySelectorAll(".rc-d")].map(e => e.textContent),
		same: new Set([...m.querySelectorAll(".rc-w")].map(e => e.getBoundingClientRect().left)).size === 1, over: document.documentElement.scrollWidth > innerWidth }))(${msg(0)})`);
	expect(got.k).toEqual(["10:00", "13:30"]);
	expect(got.w).toEqual(["팀 주간 회의", "치과 예약"]);
	expect(got.d).toEqual(["강남역 · 2번 출구"]);
	expect(got.same).toBe(true);
	expect(got.over).toBe(false);
});

test("a copied selection gives the rows as they read", async () => {
	const copied = await page<string>(`(() => { const s = getSelection(); s.selectAllChildren(${msg(0)}.querySelector(".md")); const t = s.toString(); s.removeAllRanges(); return t; })()`);
	expect(copied.trim().split(/\n+/).map(l => l.trim())).toEqual(["오늘 일정은 두 개예요.", "10:00", "팀 주간 회의", "13:30", "치과 예약 강남역 · 2번 출구"]);
});

test("a mixed list stays a list and a single time line stays as written", async () => {
	expect(await shape(1)).toMatchObject({ cards: 0, rows: 0, lis: 3 });
	expect(await shape(2)).toMatchObject({ cards: 0, rows: 0, lis: 1 });
});

test("a code fence and a table stay as they are", async () => {
	expect(await shape(3)).toMatchObject({ cards: 0, rows: 0, pre: 1 });
	expect(await shape(4)).toMatchObject({ cards: 0, rows: 0, table: 1 });
});

test("the owner's bubble keeps its list", async () => {
	expect(await shape(5)).toMatchObject({ cards: 0, rows: 0 });
});

test("a morning briefing keeps its tag and mail chip around the same rows", async () => {
	expect(await shape(6)).toMatchObject({ cards: 1, rows: 2, lis: 0 });
	expect(await page<string[]>(`(m => [m.querySelector(".hcb-hd .tag")?.textContent, m.querySelector(".hcb-chip")?.textContent])(${msg(6)})`)).toEqual(["아침 브리핑", "메일 3통이 왔어요."]);
});

test("a zero-event morning briefing renders a briefing card, mail chip, and ledger items without overflow", async () => {
	expect(await shape(7)).toMatchObject({ cards: 1, rows: 0, lis: 1 });
	const got = await page<{ hcb: number; rcRows: number; tag: string | null; head: string | null; chip: string | null; li: string | null; padSame: boolean; over: boolean }>(`(m => {
		const hd = m.querySelector(".hcb-hd");
		const cs = hd ? getComputedStyle(hd) : null;
		return {
			hcb: m.querySelectorAll(".hcb").length,
			rcRows: m.querySelectorAll(".rc-rows").length,
			tag: m.querySelector(".hcb-hd .tag")?.textContent ?? null,
			head: m.querySelector(".hcb-h")?.textContent ?? null,
			chip: m.querySelector(".hcb-chip")?.textContent ?? null,
			li: m.querySelector("li")?.textContent ?? null,
			padSame: !!cs && cs.paddingTop === cs.paddingBottom && parseFloat(cs.paddingBottom) > 0,
			over: document.documentElement.scrollWidth > innerWidth,
		};
	})(${msg(7)})`);
	expect(got).toEqual({
		hcb: 1,
		rcRows: 0,
		tag: "아침 브리핑",
		head: "오늘 일정 0개",
		chip: "새 메일 5통, 답장할 메일 0통이에요.",
		li: "12.22 마감: 회의",
		padSame: true,
		over: false,
	});
});

test("a one-event morning briefing renders one schedule row inside the briefing card", async () => {
	expect(await shape(8)).toMatchObject({ cards: 1, rows: 1, lis: 0 });
	const got = await page<{ tag: string | null; head: string | null; k: string[]; w: string[]; chip: string | null }>(`(m => ({
		tag: m.querySelector(".hcb-hd .tag")?.textContent ?? null,
		head: m.querySelector(".hcb-h")?.textContent ?? null,
		k: [...m.querySelectorAll(".rc-k")].map(e => e.textContent),
		w: [...m.querySelectorAll(".rc-w b")].map(e => e.textContent),
		chip: m.querySelector(".hcb-chip")?.textContent ?? null,
	}))(${msg(8)})`);
	expect(got).toEqual({
		tag: "아침 브리핑",
		head: "오늘 일정 1개",
		k: ["10:00"],
		w: ["회의"],
		chip: "새 메일 5통, 답장할 메일 0통이에요.",
	});
});

test("a calendar-free morning briefing renders a briefing card and mail chip", async () => {
	expect(await shape(9)).toMatchObject({ cards: 1, rows: 0, lis: 1 });
	expect(await page<{ tag: string | null; head: string | null; chip: string | null }>(`(m => ({
		tag: m.querySelector(".hcb-hd .tag")?.textContent ?? null,
		head: m.querySelector(".hcb-h")?.textContent ?? null,
		chip: m.querySelector(".hcb-chip")?.textContent ?? null,
	}))(${msg(9)})`)).toEqual({
		tag: "아침 브리핑",
		head: null,
		chip: "새 메일 5통, 답장할 메일 0통이에요.",
	});
});

test("a casual morning-briefing mention with a single time line stays a plain list", async () => {
	expect(await shape(10)).toMatchObject({ cards: 0, rows: 0, lis: 1 });
	expect(await page<number>(`${msg(10)}.querySelectorAll(".hcb").length`)).toBe(0);
});

test("hcBriefParse, hcBriefNode, rcSplit, rcRawMd, and msgNode handle fences, triggers, inline formatting, paths, and handoff cleanly", async () => {
	const got = await page<{
		normalSched: boolean;
		fencedChip: number;
		inlineChipHtml: string;
		headingInPost: number;
		evCount: number;
		pathWired: boolean;
		rcSplitRaw: string;
		rcRawOut: string;
		handoffText: string;
	}>(`(() => {
		const normalSched = !!hcBriefParse("오늘 일정이에요.\\n\\n- 08:30 아침 운동\\n- 10:00 회의");
		const briefNode = hcBriefNode("아침 브리핑이에요.\\n\\n- 09:00 스탠드업\\n- 11:00 리뷰\\n\\n**새 메일 3통** 왔어요.\\n\\n## 항목 2개\\n\\n\`\`\`txt\\n메일 9통\\n항목 4개\\n\`\`\`\\n\\n근거: 메일 3통 확인");
		const fencedChip = briefNode ? briefNode.querySelectorAll(".hcb-chip").length : 0;
		const inlineChipHtml = briefNode?.querySelector(".hcb-chip")?.innerHTML ?? "";
		const headingInPost = briefNode ? briefNode.querySelectorAll("p.h").length : 0;
		const msgWithBrief = msgNode({
			ts: "2026-11-04T09:00:00.000Z",
			kind: "out",
			source: "orchestrator",
			target: "web",
			text: "아침 브리핑이에요.\\n\\n- 09:00 스탠드업\\n- 11:00 리뷰\\n\\n새 메일 2통이에요.\\n참고 파일: \`/tmp/notes.md\`\\n\\n[file] /tmp/report.pdf\\n\\n근거: 캘린더 2건",
		});
		const evCount = msgWithBrief ? msgWithBrief.querySelectorAll(".ans-ev").length : 0;
		const pathWired = !!msgWithBrief?.querySelector("code.path.fp");
		const rcSplitRaw = rcSplit("요약\\n\`\`\`md\\n원문\\n예시\\n\`\`\`").raw;
		const rcRawOut = rcRawMd("항목 | 값\\n--- | ---\\na|b | 1");
		const handoffNode = msgNode({
			ts: "2026-11-04T09:01:00.000Z",
			kind: "out",
			source: "orchestrator",
			target: "web",
			text: "<project-info>\\nmeta\\n</project-info>\\nAsk: do x\\nFor you: summary\\nNow: done\\n\\n실제 답변이에요.",
		});
		const handoffText = handoffNode?.querySelector(".md")?.textContent?.trim() ?? "";
		return { normalSched, fencedChip, inlineChipHtml, headingInPost, evCount, pathWired, rcSplitRaw, rcRawOut, handoffText };
	})()`);
	expect(got.normalSched).toBe(false);
	expect(got.fencedChip).toBe(1);
	expect(got.inlineChipHtml).toContain("<b>새 메일 ");
	expect(got.inlineChipHtml).toContain('class="hcb-n"');
	expect(got.headingInPost).toBe(1);
	expect(got.evCount).toBe(1);
	expect(got.pathWired).toBe(true);
	expect(got.rcSplitRaw).toBe("");
	expect(got.rcRawOut).toBe("| 항목 | 값 |\n| --- | --- |\n| a\\|b | 1 |");
	expect(got.handoffText).toBe("실제 답변이에요.");
});
