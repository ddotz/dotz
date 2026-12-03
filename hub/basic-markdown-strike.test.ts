import { afterAll, expect, test } from "bun:test";
import { ev, fakeHub, waitFor } from "./test-web.ts";

// Two tildes are drawn as strikethrough only for a deliberate pair (web/js/02-basic-markdown.js inline()); a range or an approximation keeps them.
// The real page is loaded and inline() is called on it.
const hub = fakeHub();
afterAll(() => hub.stop());
const view = await hub.view({}, "/");
await waitFor(view, `typeof inline === "function" && S`);
const inline = (s: string) => ev<string>(view, `inline(${JSON.stringify(s)})`);

// The same table is in hub/spec-inline.test.ts; web/js/02-basic-markdown.js and hub/spec-inline.ts keep one rule.
// [input, the text struck through (none when the tildes are a range or an approximation)]
const TILDE_CASES: [string, string[]][] = [
	["10~~20명, 30~~40명", []],
	["A ~~ B, C ~~ D", []],
	["약 3~~5일", []],
	["~~지운 글~~", ["지운 글"]],
	["앞 ~~지운 글~~ 뒤", ["지운 글"]],
	["(~~지운 글~~)", ["지운 글"]],
	["`~~지운 글~~`", []],
	["약 3~~5일, ~~지운 글~~ 끝", ["지운 글"]],
];

test("two tildes are a strike only for a deliberate pair", async () => {
	for (const [input, struck] of TILDE_CASES) {
		const html = await inline(input);
		expect({ input, struck: [...html.matchAll(/<s>(.*?)<\/s>/g)].map(m => m[1]) }).toEqual({ input, struck });
	}
});

test("a pair inside bold, italics and quotes still strikes", async () => {
	expect(await inline("**~~지운 글~~**")).toContain("<s>지운 글</s>");
	expect(await inline("*~~지운 글~~*")).toContain("<s>지운 글</s>");
	expect(await inline('"~~지운 글~~"')).toContain("<s>지운 글</s>");
	expect(await inline("~~지운 글~~, 남은 글")).toContain("<s>지운 글</s>");
});

test("file:// links render as path chips with decoded data-path and clickable preview wiring", async () => {
	const src = "보고서는 [analysis_report.md](file:///tmp/work/analysis_report.md)와 [파일(수정).xlsx](file:///tmp/내%20파일(수정).xlsx), [보고서 (2).pdf](file:///tmp/내 폴더/보고서 (2).pdf), [hub.ts](file:///tmp/hub.ts#L10-L20), [261203](file:///tmp/files/261203)에 있어요.";
	const html = await inline(src);
	expect(html).not.toContain("file://");
	expect(html).not.toContain("<a ");
	expect(html).toContain('data-path="/tmp/work/analysis_report.md"');
	expect(html).toContain('data-path="/tmp/내 파일(수정).xlsx"');
	expect(html).toContain('data-path="/tmp/내 폴더/보고서 (2).pdf"');
	expect(html).toContain(">hub.ts:10-20</code>");
	expect(html).toContain(">261203</code>");
	const wired = await ev<{ fp: string[]; plain: string[] }>(view, `(() => {
		const d = document.createElement("div");
		d.innerHTML = inline(${JSON.stringify(src)});
		pathFiles(d);
		const all = [...d.querySelectorAll("code.path")];
		return { fp: all.filter(c => c.classList.contains("fp")).map(c => c.textContent), plain: all.filter(c => !c.classList.contains("fp")).map(c => c.textContent) };
	})()`);
	expect(wired.fp).toEqual(["analysis_report.md", "파일(수정).xlsx", "보고서 (2).pdf", "hub.ts:10-20"]);
	expect(wired.plain).toEqual(["261203"]);
});

test("notice helpers and lane plainKo strip file:// links cleanly without corrupting paths or hashes", async () => {
	const res = await ev<{ codeHtml: string; partsTitle: string; plainTitle: string; bodyFp: string[]; laneText: string }>(view, `(() => {
		const text = "수정: [control.ts](file:///tmp/59e1975e/control.ts#L5-L9)와 [파일(수정).xlsx](file:///tmp/내 폴더/파일(수정).xlsx) 확인했어요.";
		const codeHtml = inline(ntCode(text));
		const parts = ntParts({ title: "수정: [파일(수정).xlsx](file:///tmp/내 폴더/파일(수정).xlsx) 확인했어요", text: "[done] " + text });
		const plainTitle = ntPlain("[파일(수정).xlsx](file:///tmp/내 폴더/파일(수정).xlsx) 완료");
		const body = ntBody({ text });
		const bodyFp = body[0] ? [...body[0].querySelectorAll("code.path.fp")].map(c => c.textContent) : [];
		const laneText = plainKo(text);
		return { codeHtml, partsTitle: parts.title, plainTitle, bodyFp, laneText };
	})()`);
	expect(res.codeHtml).not.toContain("file://");
	expect(res.codeHtml).toContain('data-path="/tmp/59e1975e/control.ts"');
	expect(res.partsTitle).not.toContain("file://");
	expect(res.plainTitle).toBe("파일(수정).xlsx 완료");
	expect(res.bodyFp).toEqual(["control.ts:5-9", "파일(수정).xlsx"]);
	expect(res.laneText).not.toContain("file://");
	expect(res.laneText).toContain("control.ts");
});
