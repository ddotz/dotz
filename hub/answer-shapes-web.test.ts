import { afterAll, expect, test } from "bun:test";
import { fakeHub, json, on } from "./test-web.ts";

// An assistant answer drawn by its written shape (web/js/02-answer-shapes.js), in a headless browser: each shape's trigger, the text it falls back to,
// that all of a card's words can be selected as they read on screen, and that an answer never turns from text into a card after it is on screen.
const ts = (n: number) => `2026-11-04T08:${String(10 + n).padStart(2, "0")}:00.000Z`;
const answer = (text: string, extra: object = {}) => ({ kind: "out", source: "orchestrator", target: "web", text, ...extra });
const LABELS = "- **원인:** 썸네일이 늦게 만들어졌어요.\n- **고친 것:** 원본을 줄여서 먼저 보여 줘요.";
const cases: Record<string, object> = {
	labels: answer(`앨범을 고쳤어요. 새로고침하면 돼요.\n\n${LABELS}\n\n내일 다시 볼게요.`),
	wordy: answer("- **원인:** 새로 올린 사진의 썸네일이 만들어지기 전에 목록을 먼저 불러와서 빈 칸으로 보였어요.\n- **확인:** 봤어요."),
	oneItem: answer("하나예요.\n\n- **원인:** 늦었어요."),
	nested: answer("- **원인:** 늦었어요.\n  - 세부 내용이에요.\n- **고친 것:** 줄였어요."),
	mixed: answer("- **원인:** 늦었어요.\n- 라벨 없는 줄이에요."),
	talk: answer("네, 그렇게 하면 돼요. 내일 다시 볼게요."),
	gateway: answer(LABELS, { source: "gateway" }),
	started: answer(`\u23f3 시작했어요.\n\n${LABELS}`),
	relay: answer(LABELS, { relay: true }),
	result: { kind: "result", source: "gateway", target: "web", title: "앨범", verified: true, open: "lane:a", text: `앨범을 고쳤어요.\n${LABELS}` },
	alreadyBold: answer(`**앨범을 고쳤어요. 새로고침**하면 돼요.\n\n${LABELS}`),
	version: answer(`v1.2 버전에서 고쳤어요. 끝이에요.\n\n${LABELS}`),
	files: answer("가계부를 정리했어요. 식비가 늘었어요.\n\n[file] /files/가계부.xlsx\n[file] /files/요약.pdf\n\n근거: 카드 212건 대조 · 빠진 건 없음"),
	picture: answer("사진이에요.\n\n[file] /files/앨범.png"),
	video: answer("6초 영상이에요.\n\n[file] /files/장면.jpg\n[file] /files/테스트3_6초.mp4"),
	evidence: answer("고쳤어요. 끝이에요.\n\n근거: `a1b2c3d` · 테스트 24개 통과"),
	evidenceMid: answer("고쳤어요. 끝이에요.\n\n근거: 로그를 봤어요.\n\n내일 다시 볼게요."),
	bundle: answer("문의를 묶어 봤어요. 둘은 남았어요.\n\n**아직 남음**\n- **배송 늦음 (6회):** 주말 주문이 몰렸어요.\n\n**처리함**\n- **영수증 재발급 (4회):** 바로 받을 수 있어요.\n- **비밀번호 찾기:** 스팸함으로 갔어요.\n\n오늘 안에 볼게요."),
	loneTitle: answer("**아직 남음**\n- **배송 늦음:** 주말 주문이 몰렸어요."),
	titleOverText: answer("**아직 남음**\n- 라벨 없는 줄이에요.\n- 또 하나예요."),
	steps: answer("다시 연결하려면 이렇게 해 주세요.\n\n1. 전원을 꺼요.\n2) 버튼을 눌러요.\n3. 다시 찾아요."),
	oneStep: answer("1. 전원을 꺼요."),
	table: answer("두 요금제예요. 기본형이 나아요.\n\n| | 기본형 | 넉넉형 |\n|---|---|---|\n| 월 요금 | 19,000원 | 33,000원 |\n| 데이터 | 20GB | 무제한 |"),
	wideTable: answer("| a | b | c | d | e | f |\n|---|---|---|---|---|---|\n| 1 | 2 | 3 | 4 | 5 | 6 |"),
	noHeader: answer("| 월 요금 | 19,000원 |\n| 데이터 | 20GB |"),
	titledTimes: answer("**내일 일정**\n- 09:30 치과 · 3층 접수\n- 13:00 점심"),
	// Real shape of a 2026-11-05 report: two of the nine names hold inline code, and one such name used to drop the whole list to plain lines.
	inlineCode: answer(`✅ 지난 7일치 답을 화면 그리는 경로로 전부 돌려서, 일반 글자로 나오거나 카드가 빠진 곳을 찾아 고쳤어요.\n\n- 글자 그대로 나오던 \`**\`: 14 → 0\n- \`---\` 줄: 8 → 0\n- 채널 태그 원문: 5 → 0\n- 카드가 안 되던 선택지: 2 → 0\n- 고를 게 없는 질문 표시: 7 → 4\n- 내부 번호 노출: 41 → 1\n- 확인됨 같은 상태 글자: 42 → 20\n- 전 → 후 목록: 7 → 4\n- 숫자 목록: 3 → 2`),
	user: { kind: "in", source: "web", target: "web", text: LABELS },
	last: answer("끝이에요."),
};
const names = Object.keys(cases);
const events = names.map((n, i) => ({ ts: ts(i), ...cases[n] }));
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
const msg = (name: string) => `document.querySelector('[data-ts="${ts(names.indexOf(name))}"]')`;
const count = (name: string, sel: string) => page<number>(`${msg(name)}.querySelectorAll(${JSON.stringify(sel)}).length`);
const lead = (name: string) => page<string | null>(`${msg(name)}.querySelector(".ans-lead")?.textContent ?? null`);
const copied = (sel: string) => page<string>(`(() => { const s = getSelection(); s.selectAllChildren(${sel}); const t = s.toString(); s.removeAllRanges(); return t; })()`);
const lines = (t: string) => t.trim().split(/\n+/).map(l => l.trim());

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof openTarget === "function" && S`);
await view.evaluate(`(openTarget("main", "chat"), 0)`);
await waitFor(`${msg("last")} !== null`);

test("two or more label lines are key-column rows in one card, the closing paragraph stays text", async () => {
	expect(await count("labels", ".ans-card .rc-row")).toBe(2);
	expect(await count("labels", ".ans-card")).toBe(1);
	expect(await count("labels", "li")).toBe(0);
	expect(await page<string[]>(`[...${msg("labels")}.querySelectorAll(".rc-k")].map(e => e.textContent)`)).toEqual(["원인", "고친 것"]);
	expect(await page<string>(`${msg("labels")}.querySelector(".ans-card ~ p").textContent`)).toBe("내일 다시 볼게요.");
});

test("a name with inline code keeps the list a card, and the code is drawn as code", async () => {
	expect(await count("inlineCode", ".ans-card .ans-keys")).toBe(1);
	expect(await count("inlineCode", ".ans-keys .rc-row")).toBe(9);
	expect(await count("inlineCode", "li")).toBe(0);
	expect(await page<string[]>(`[...${msg("inlineCode")}.querySelectorAll(".rc-k code")].map(e => e.textContent)`)).toEqual(["**", "---"]);
	expect(await page<boolean>(`${msg("inlineCode")}.textContent.includes("\`")`)).toBe(false);
});

test("the first sentence is the one bold thing of a shaped answer", async () => {
	expect(await lead("labels")).toBe("앨범을 고쳤어요.");
	expect(await count("labels", ".ans-lead")).toBe(1);
	expect(await lead("version")).toBe("v1.2 버전에서 고쳤어요.");
});

test("a long value stacks the label over the value on a phone", async () => {
	const left = await page<number[]>(`[".rc-k", ".rc-w"].map(s => Math.round(${msg("wordy")}.querySelector(s).getBoundingClientRect().left))`);
	expect(left[0]).toBe(left[1]);
	expect(await page<boolean>(`document.documentElement.scrollWidth > innerWidth`)).toBe(false);
});

test("no card for a single item, a nested or a mixed list, or a conversation line", async () => {
	for (const n of ["oneItem", "nested", "mixed", "talk"]) {
		expect(await count(n, ".ans-card")).toBe(0);
		expect(await lead(n)).toBeNull();
	}
	expect(await count("oneItem", "li")).toBe(1);
	expect(await count("nested", "li")).toBe(3);
});

test("a mark open across the cut keeps the paragraph as written", async () => {
	expect(await lead("alreadyBold")).toBeNull();
	expect(await count("alreadyBold", ".ans-card")).toBe(1);
});

test("a gateway line, a relayed line and the owner's words get no shapes", async () => {
	for (const n of ["gateway", "relay", "user"]) expect(await count(n, ".ans-card")).toBe(0);
});

test("a start notice and a session's result are one card each, in their own row", async () => {
	expect(await count("started", ".ans-keys")).toBe(1);
	expect(await count("result", ".ccard .ans-keys")).toBe(1);
	expect(await page<number>(`document.querySelectorAll(".bm.res").length`)).toBe(1);
	expect(await page<number>(`[...document.querySelectorAll("#tl [data-ts]")].filter(n => n.textContent.includes("시작했어요")).length`)).toBe(1);
});

test("a selected answer gives the words on screen, a selected part only that part", async () => {
	expect(lines(await copied(`${msg("labels")}.querySelector(".md")`))).toEqual(["앨범을 고쳤어요. 새로고침하면 돼요.", "원인", "썸네일이 늦게 만들어졌어요.", "고친 것", "원본을 줄여서 먼저 보여 줘요.", "내일 다시 볼게요."]);
	expect(await copied(`${msg("labels")}.querySelector(".rc-w")`)).toBe("썸네일이 늦게 만들어졌어요.");
});

test("every word of a card can be selected, and nothing hidden is there to copy", async () => {
	const shaped = names.filter(n => n !== "user");
	const stuck = await page<string[]>(`[...document.querySelectorAll(".ans-card")].flatMap(c => {
		const walk = document.createTreeWalker(c, NodeFilter.SHOW_TEXT), out = [];
		while (walk.nextNode()) { const e = walk.currentNode.parentElement; if (walk.currentNode.data.trim() && !e.closest("button, .fi-ic") && getComputedStyle(e).userSelect === "none") out.push(e.className + ":" + walk.currentNode.data); }
		return out;
	})`);
	expect(stuck).toEqual([]);
	for (const n of shaped) expect(await count(n, ".ans-card .mlist-url, .ans-card [aria-hidden='true']:not(svg)")).toBe(0);
});

test("a right click and a drag on a card are the browser's own", async () => {
	expect(await page<boolean[]>(`["contextmenu", "selectstart"].map(type => !${msg("labels")}.querySelector(".rc-w").dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true })))`)).toEqual([false, false]);
});

test("a file row's name starts a selection, and a click with text selected in it does not open the file", async () => {
	expect(await count("files", ".ans-files a .fi-n, .ans-files button .fi-n")).toBe(0);
	const opened = await page<number[]>(`(() => {
		const row = ${msg("files")}.querySelector(".ans-files .fatt"), was = window.open, sel = getSelection();
		let n = 0;
		window.open = () => { n++; return null; };
		const run = f => { const from = n; f(); return n - from; };
		const out = [run(() => row.click()), run(() => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })))];
		sel.selectAllChildren(row.querySelector(".fi-n"));
		out.push(run(() => row.click()));
		sel.removeAllRanges();
		window.open = was;
		return out;
	})()`);
	expect(opened).toEqual([1, 1, 0]);
});

test("[file] lines are rows in one card with the name first, the evidence line under them", async () => {
	expect(await count("files", ".ans-files .fitem")).toBe(2);
	expect(await page<string[]>(`[...${msg("files")}.querySelectorAll(".ans-files .fi-n")].map(e => e.textContent)`)).toEqual(["가계부.xlsx", "요약.pdf"]);
	expect(await page<string[]>(`[...${msg("files")}.querySelectorAll(":scope > *")].map(e => e.className.split(" ")[0]).slice(-2)`)).toEqual(["mfiles", "ans-ev"]);
	expect(await lead("files")).toBe("가계부를 정리했어요.");
});

test("a picture and a video stay out of .ans-files and share one media preview container", async () => {
	expect(await count("picture", ".ans-files")).toBe(0);
	expect(await count("picture", ".mfiles")).toBe(1);
	expect(await count("video", ".ans-files")).toBe(0);
	expect(await count("video", ".mfiles")).toBe(1);
	expect(await count("video", ".mfiles video.vthumb")).toBe(1);
	expect(await count("video", ".mfiles .fitem, .mfiles .fatt.off")).toBe(2);
	const folded = await page<{ head: string; rest: string }>(`ntFold("첫 문장이에요. 둘째 문장이에요. 셋째 문장이에요. " + "아주 긴 설명이에요. ".repeat(20) + "\\n\\n[file] /files/테스트3_6초.mp4")`);
	expect(folded.head).toContain("[file] /files/테스트3_6초.mp4");
	expect(folded.rest).not.toContain("[file]");
});

test("a last 근거: line is small pieces and turns the lead on; with text after it, it stays a meta line", async () => {
	expect(await page<string[]>(`[...${msg("evidence")}.querySelectorAll(".ans-ev > span")].map(e => e.textContent)`)).toEqual(["a1b2c3d", "테스트 24개 통과"]);
	expect(await lead("evidence")).toBe("고쳤어요.");
	expect(await count("evidenceMid", ".ans-ev")).toBe(0);
	expect(await count("evidenceMid", "p.meta")).toBe(1);
	expect(await lead("evidenceMid")).toBeNull();
});

test("a selected answer gives the file names and evidence pieces, not the lines behind them", async () => {
	const got = lines(await copied(msg("files")));
	expect(got).toEqual(expect.arrayContaining(["가계부.xlsx", "요약.pdf", "카드 212건 대조", "빠진 건 없음"]));
	expect(got.join("\n")).not.toMatch(/\[file\]|\/files\/|근거:/);
});

test("titles over label lists share one card, the count on the right", async () => {
	expect(await count("bundle", ".ans-card")).toBe(1);
	expect(await page<string[]>(`[...${msg("bundle")}.querySelectorAll(".ans-card .rc-sh")].map(e => e.textContent)`)).toEqual(["아직 남음", "처리함"]);
	expect(await page<string[]>(`[...${msg("bundle")}.querySelectorAll(".ans-card .ans-li")].map(e => [e.querySelector(".rc-k").textContent, e.querySelector(".ans-n")?.textContent ?? ""].join("|"))`)).toEqual(["배송 늦음|6회", "영수증 재발급|4회", "비밀번호 찾기|"]);
	expect(await lead("bundle")).toBe("문의를 묶어 봤어요.");
});

test("a lone title with one item, or a title over a plain list, stays as written", async () => {
	expect(await count("loneTitle", ".ans-card")).toBe(0);
	expect(await page<string>(`${msg("loneTitle")}.querySelector("p b").textContent`)).toBe("아직 남음");
	expect(await count("titleOverText", ".ans-card")).toBe(0);
	expect(await count("titleOverText", "li")).toBe(2);
	expect(await count("titleOverText", "p b")).toBe(1);
});

test("a selected bundle gives its titles and rows", async () => {
	expect(lines(await copied(`${msg("bundle")}.querySelector(".ans-card")`))).toEqual(["아직 남음", "배송 늦음", "6회", "주말 주문이 몰렸어요.", "처리함", "영수증 재발급", "4회", "바로 받을 수 있어요.", "비밀번호 찾기", "스팸함으로 갔어요."]);
});

test("numbered lines are steps with their number in a small cell", async () => {
	expect(await count("steps", ".ans-steps .rc-row")).toBe(3);
	expect(await page<string[]>(`[...${msg("steps")}.querySelectorAll(".rc-k")].map(e => e.textContent)`)).toEqual(["1", "2", "3"]);
	expect(await count("steps", "ol")).toBe(0);
	expect(await count("oneStep", ".ans-card")).toBe(0);
	expect(await count("oneStep", "ol")).toBe(1);
});

test("a table of five columns or fewer wraps in a card, its first column a row label", async () => {
	expect(await count("table", ".ans-tb table")).toBe(1);
	expect(await count("table", "tbody th")).toBe(2);
	expect(await page<boolean>(`(t => t.scrollWidth <= t.clientWidth)(${msg("table")}.querySelector(".ans-tb"))`)).toBe(true);
});

test("a wider table or one with no header stays today's table", async () => {
	for (const n of ["wideTable", "noHeader"]) {
		expect(await count(n, ".ans-card")).toBe(0);
		expect(await count(n, ".tbl table")).toBe(1);
	}
});

test("selected steps read in order, a selected table keeps its rows and cells", async () => {
	expect(lines(await copied(`${msg("steps")}.querySelector(".ans-card")`))).toEqual(["1", "전원을 꺼요.", "2", "버튼을 눌러요.", "3", "다시 찾아요."]);
	expect(lines(await copied(`${msg("table")}.querySelector(".ans-card")`))).toEqual(["기본형\t넉넉형", "월 요금\t19,000원\t33,000원", "데이터\t20GB\t무제한"]);
});

test("a time list is the same card, its title kept above it", async () => {
	expect(await count("titledTimes", ".ans-card .rc-row")).toBe(2);
	expect(await count("titledTimes", ".hcb-card")).toBe(0);
	expect(await page<string>(`${msg("titledTimes")}.querySelector("p b").textContent`)).toBe("내일 일정");
});

test("ansLeadHtml bails when sentence cut falls inside links, italics, or strike; Schedule renders directly without crashing", async () => {
	const got = await page<{ link: string; em: string; strike: string; okLead: string; sched: string }>(`({
		link: ansLeadHtml(["[안녕. 세상](https://example.com) 확인"]),
		em: ansLeadHtml(["*안녕. 세상* 확인"]),
		strike: ansLeadHtml(["~~안녕. 세상~~ 확인"]),
		okLead: ansLeadHtml(["[문서](https://example.com)를 봤어요. 이어서 설명할게요."]),
		sched: SPEC_HTML.Schedule({ rows: [{ time: "09:30", text: "회의 · 1층\\n메모" }] }),
	})`);
	expect(got.link).toBe("");
	expect(got.em).toBe("");
	expect(got.strike).toBe("");
	expect(got.okLead).toContain('class="ans-lead"');
	expect(got.okLead).toContain('href="https://example.com"');
	expect(got.sched).toContain("09:30");
	expect(got.sched).toContain("회의");
});
