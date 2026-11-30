import { afterAll, expect, test } from "bun:test";
import { ev, fakeHub, waitFor } from "./test-web.ts";
import { listBlock } from "./listblock.ts";
import { deriveBasicSpec } from "./message-spec-derive.ts";
import { specChildren } from "./message-spec.ts";

// The web side: the 목록 fence becomes a Rows element (hub/message-spec-derive.ts, the page runs the same code) and specRowsHtml of 02-answer-shapes.js draws it,
// here in the real page.
const hub = fakeHub();
afterAll(() => hub.stop());
const view = await hub.view({}, "/");
await waitFor(view, `typeof specRowsHtml === "function" && S`);
const webListHtml = (block: string) => ev<string>(view, `specRowsHtml(specChildren(deriveBasicSpec(${JSON.stringify(block)}))[0].props)`);

test("a 목록 block: title line, one row per item, empty trailing fields and zero badges dropped, separators and fences neutralised", () => {
	expect(listBlock("카톡 대화방", [
		{ title: "가족", sub: "단체", meta: "20:58" },
		{ title: "Alex", sub: "1:1", meta: "21:26", badge: 2 },
		{ title: "a | b```", badge: 0 },
	])).toBe("```목록\n# 카톡 대화방\n가족 | 단체 | 20:58\nAlex | 1:1 | 21:26 | 2\na / b'''\n```");
});

const rowsOf = (block: string) => (specChildren(deriveBasicSpec(block))[0]!.props as { rows: unknown[] }).rows;

test("an empty column stays empty: `| |` or `||` between two cells never reaches a field as a bar, and a bar inside a word stays", () => {
	expect(rowsOf("```목록\nDoReMi · Christmas Bell | 오선 한 줄, 4마디 | | 12.5px\n가족 | 단체 || 3\nA|B | 그대로\n```")).toEqual([
		{ title: "DoReMi · Christmas Bell", sub: "오선 한 줄, 4마디", badge: "12.5px" },
		{ title: "가족", sub: "단체", badge: "3" },
		{ title: "A|B", sub: "그대로" },
	]);
});

test("a last column that is a web link is the row's source: after four columns or fewer; a four-column line and a fifth column that is no link keep today's row", () => {
	expect(rowsOf("```목록\n뮤직노트 · 뉴진스 | 오선 4줄 | 11-29 | 3 | https://musicnote.example.kr/a\nFlow Music | 오선 한 줄 | | | https://flow.example.com/b\n가족 | 단체 | 20:58 | 2\n문서 | 설명 | 어제 | 1 | 링크 아님\n```")).toEqual([
		{ title: "뮤직노트 · 뉴진스", sub: "오선 4줄", meta: "11-29", badge: "3", url: "https://musicnote.example.kr/a" },
		{ title: "Flow Music", sub: "오선 한 줄", url: "https://flow.example.com/b" },
		{ title: "가족", sub: "단체", meta: "20:58", badge: "2" },
		{ title: "문서", sub: "설명", meta: "어제", badge: "1" },
	]);
	expect(listBlock("", [{ title: "자료", badge: "12.5px", url: "https://flow.example.com/b" }])).toBe("```목록\n자료 |  |  | 12.5px | https://flow.example.com/b\n```");
	expect(listBlock("", [{ title: "자료", url: "javascript:alert(1)" }])).toBe("```목록\n자료\n```");
});

test("the web opens a row's source in a new tab, shows a badge that is not a count as text, and draws no bar", async () => {
	const html = await webListHtml(listBlock("자료", [{ title: "Silent Night", sub: "오선 한 줄", badge: "12.5px", url: "https://example.com/silent?a=1&b=2" }, { title: "가족", meta: "20:58", badge: 2 }]));
	expect(html).toContain('<a class="mlist-row" href="https://example.com/silent?a=1&amp;b=2" title="https://example.com/silent?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">');
	expect(html.match(/<a /g)).toHaveLength(1);
	expect(html).toContain('<span class="mlist-m">12.5px</span>');
	expect(html.match(/class="mlist-b"/g)).toHaveLength(1);
	expect(html).not.toContain("|");
});

test("the web renders a 목록 block as rows: initial, title, subtitle, meta, and a badge only for a positive count", async () => {
	const html = await webListHtml(listBlock("Rooms", [{ title: "<b>Alex</b>", sub: "1:1", meta: "21:26", badge: 3 }, { title: "🍀 Club", meta: "9/30" }]));
	expect(html.match(/class="mlist-row"/g)).toHaveLength(2);
	expect(html).toContain('<div class="mlist-h">Rooms</div>');
	expect(html).toContain("&lt;b&gt;Alex&lt;/b&gt;");
	expect(html).not.toContain("<b>");
	expect(html.match(/class="mlist-b"/g)).toHaveLength(1);
	expect(html).toContain('<span class="mlist-av" aria-hidden="true">C</span>');
});
