import { describe, expect, test } from "bun:test";
import { longTitle } from "./ask-normalize.ts";
import { previewOf } from "./conversations.ts";
import { deriveSpec } from "./message-spec-derive.ts";
import { inlinePlain, inlineTokens, replaceFileLinks } from "./spec-inline.ts";

// The same table is in hub/basic-markdown-strike.test.ts (web) and hub/spec-inline.test.ts; web/js/02-basic-markdown.js and hub/spec-inline.ts keep one rule.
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

describe("inlineTokens", () => {
	test("reads each mark", () => {
		expect(inlineTokens("a **b** *i* ~~s~~ `c` z")).toEqual([
			{ t: "text", text: "a " },
			{ t: "b", text: "b" },
			{ t: "text", text: " " },
			{ t: "i", text: "i" },
			{ t: "text", text: " " },
			{ t: "s", text: "s" },
			{ t: "text", text: " " },
			{ t: "code", text: "c" },
			{ t: "text", text: " z" },
		]);
	});
	test("a link needs http(s); a bare url loses the closing punctuation", () => {
		expect(inlineTokens("[문서](https://a.example/x?y=1)")).toEqual([{ t: "link", text: "문서", href: "https://a.example/x?y=1" }]);
		expect(inlineTokens("see https://a.example/p.")).toEqual([{ t: "text", text: "see " }, { t: "link", text: "https://a.example/p", href: "https://a.example/p" }, { t: "text", text: "." }]);
		for (const bad of ["[x](javascript:alert(1))", "[x](file:///etc/passwd)", "[x](data:text/html,a)", "[x](ftp://a.example)"]) {
			expect(inlineTokens(bad).some(k => k.t === "link")).toBe(false);
		}
	});
	test("code keeps its marks literal and a lone star is text", () => {
		expect(inlineTokens("`**x**`")).toEqual([{ t: "code", text: "**x**" }]);
		expect(inlineTokens("2 * 3 * 4")).toEqual([{ t: "text", text: "2 * 3 * 4" }]);
	});
	test("inlinePlain drops marks and shows a link as label and url", () => {
		expect(inlinePlain("**a** [b](https://c.example) ~~d~~")).toBe("a b https://c.example d");
		expect(inlinePlain("https://c.example")).toBe("https://c.example");
	});
	test("two tildes are a strike only for a deliberate pair", () => {
		for (const [input, struck] of TILDE_CASES) {
			expect({ input, struck: inlineTokens(input).filter(k => k.t === "s").map(k => k.text) }).toEqual({ input, struck });
		}
	});
	test("a range keeps its tildes as text", () => {
		expect(inlinePlain("10~~20명, 30~~40명")).toBe("10~~20명, 30~~40명");
		expect(inlinePlain("약 3~~5일, ~~지운 글~~ 끝")).toBe("약 3~~5일, 지운 글 끝");
	});
	test("file:// markdown links render as code tokens with line ranges, never clickable links", () => {
		const sample = "체크리스트는 [analysis_report.md](file:///tmp/work/analysis_report.md)와 [file(수정).xlsx](file:///tmp/file name(수정).xlsx), [hub.ts](file:///tmp/hub.ts#L18-L30)에 있어요.";
		expect(inlineTokens(sample).filter(k => k.t === "code").map(k => k.text)).toEqual(["analysis_report.md", "file(수정).xlsx", "hub.ts:18-30"]);
		expect(inlineTokens(sample).some(k => k.t === "link")).toBe(false);
		expect(replaceFileLinks(sample, t => `\`${t}\``)).toBe("체크리스트는 `analysis_report.md`와 `file(수정).xlsx`, `hub.ts:18-30`에 있어요.");
		expect(replaceFileLinks("`[x](file:///a)` keeps literal", t => `\`${t}\``)).toBe("`[x](file:///a)` keeps literal");
	});
	test("balanced parentheses stay intact inside markdown links and bare autolinks", () => {
		expect(inlineTokens("[Foo](https://en.wikipedia.org/wiki/Foo_(bar))")).toEqual([
			{ t: "link", text: "Foo", href: "https://en.wikipedia.org/wiki/Foo_(bar)" },
		]);
		expect(inlineTokens("see https://en.wikipedia.org/wiki/Foo_(bar).")).toEqual([
			{ t: "text", text: "see " },
			{ t: "link", text: "https://en.wikipedia.org/wiki/Foo_(bar)", href: "https://en.wikipedia.org/wiki/Foo_(bar)" },
			{ t: "text", text: "." },
		]);
		expect(inlineTokens("(https://en.wikipedia.org/wiki/Foo_(bar))")).toEqual([
			{ t: "text", text: "(" },
			{ t: "link", text: "https://en.wikipedia.org/wiki/Foo_(bar)", href: "https://en.wikipedia.org/wiki/Foo_(bar)" },
			{ t: "text", text: ")" },
		]);
	});
	test("nested brackets and backticks in file:// and https:// links stay intact across inline, preview, title, and source specs", () => {
		const repro = "[`[이해중심]의미를 살려 함께 만드는 졸업 노래_샘플_r2.hwpx`](file:///tmp/sample/workspace/curriculum_design/build/가창_수업의실제_r2/%5B%EC%9D%B4%ED%95%B4%EC%A4%91%EC%8B%AC%5D%EC%9D%98%EB%AF%B8%EB%A5%BC%20%EC%82%B4%EB%A0%A4%20%ED%95%A8%EA%BB%98%20%EB%A7%8C%EB%93%9C%EB%8A%94%20%EC%A1%B8%EC%97%85%20%EB%85%B8%EB%9E%98_%EC%83%98%ED%94%8C_r2.hwpx)";
		const plainNested = "[[이해중심]졸업노래.hwpx](file:///tmp/%5B%EC%9D%B4%ED%95%B4%EC%A4%91%EC%8B%AC%5D.hwpx#L3-L7)";
		const webNested = "[`[이해중심] 문서`](https://example.com/a_(b))";
		const webPlainNested = "[[이해중심] 가이드](https://example.com/guide)";

		expect(inlineTokens(repro)).toEqual([{ t: "code", text: "[이해중심]의미를 살려 함께 만드는 졸업 노래_샘플_r2.hwpx" }]);
		expect(inlineTokens(plainNested)).toEqual([{ t: "code", text: "[이해중심]졸업노래.hwpx:3-7" }]);
		expect(inlineTokens(webNested)).toEqual([{ t: "link", text: "[이해중심] 문서", href: "https://example.com/a_(b)" }]);
		expect(inlineTokens(webPlainNested)).toEqual([{ t: "link", text: "[이해중심] 가이드", href: "https://example.com/guide" }]);
		expect(replaceFileLinks(`파일: ${repro}`, t => `\`${t}\``)).toBe("파일: `[이해중심]의미를 살려 함께 만드는 졸업 노래_샘플_r2.hwpx`");
		expect(previewOf(`완성본: ${repro}`)).toBe("완성본: [이해중심]의미를 살려 함께 만드는 졸업 노래샘플r2.hwpx");
		expect(previewOf(`참고: ${webPlainNested}`)).toBe("참고: [이해중심] 가이드");
		expect(longTitle(`결정: ${repro} 보낼까요?\n1) 보내기\n2) 보류`)).toBeUndefined();
		const spec = deriveSpec(`출처:\n- [[이해중심] 참고자료](https://example.com/a_(b))\n- [\`[이해중심] 문서\`](https://example.com/doc)`);
		const sources = Object.values(spec?.elements ?? {}).find(e => e.type === "Sources");
		expect(sources?.props.items).toEqual([
			{ href: "https://example.com/a_(b)", title: "[이해중심] 참고자료" },
			{ href: "https://example.com/doc", title: "[이해중심] 문서" },
		]);
	});
});
