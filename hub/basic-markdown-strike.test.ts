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

test("inline stashes links before emphasis, stops bare URLs before entities and Hangul, supports balanced parens and nested emphasis", async () => {
	const nested = await inline("[https://a.com](https://b.com)");
	expect((nested.match(/<a /g) || []).length).toBe(1);
	expect(nested).toContain('href="https://b.com"');

	const withStar = await inline("https://example.com/a*b*c 그리고 https://example.com/~~old~~ 끝");
	expect(withStar).toContain('href="https://example.com/a*b*c"');
	expect(withStar).toContain('href="https://example.com/~~old~~"');
	expect(withStar).not.toContain("<i>");
	expect(withStar).not.toContain("<s>");

	const angle = await inline("<https://a.com>");
	expect(angle).toContain('href="https://a.com"');
	expect(angle).toContain("&lt;<a ");
	expect(angle).toContain("</a>&gt;");

	const quoted = await inline('"https://a.com"');
	expect(quoted).toContain('href="https://a.com"');
	expect(quoted).toContain("&quot;<a ");
	expect(quoted).toContain("</a>&quot;");

	const hangul = await inline("https://example.com에서 확인해요");
	expect(hangul).toContain('href="https://example.com"');
	expect(hangul).toContain("</a>에서 확인해요");

	const wiki = await inline("[Foo](https://en.wikipedia.org/wiki/Foo_(bar))");
	expect(wiki).toContain('href="https://en.wikipedia.org/wiki/Foo_(bar)"');

	const boldItalic = await inline("**bold *italic* bold**");
	expect(boldItalic).toBe("<b>bold <i>italic</i> bold</b>");

	const spLead = await ev<string>(view, `(() => {
		const prev = window.spMentionPool;
		window.spMentionPool = () => [{ id: "s1", title: "기획" }];
		try { return inline('"#기획" <#기획>'); } finally { window.spMentionPool = prev; }
	})()`);
	expect((spLead.match(/class="sp-mn"/g) || []).length).toBe(2);
});

test("sourceListHtml guards empty site avatar and invitePillHtml hides raw URL text while keeping href/data-dotz-invite and non-selectable CTA, and mlist-row restores href on blur/pointercancel", async () => {
	const res = await ev<{ srcHtml: string; pillHref: string; pillCode: string; pillText: string; ctaSelect: string; afterCancel: string | null; afterBlur: string | null }>(view, `(() => {
		const srcHtml = sourceListHtml({ head: "출처", items: [{ href: "https://www./foo" }] });
		const pillWrap = document.createElement("div");
		pillWrap.innerHTML = invitePillHtml("dotz-invite:v1:abc", "https://dotz-1fv.pages.dev/i/Ab3xK9mQ");
		document.body.append(pillWrap);
		const pillEl = pillWrap.querySelector("a.inv-pill");
		const pillHref = pillEl?.getAttribute("href") ?? "";
		const pillCode = pillEl?.getAttribute("data-dotz-invite") ?? "";
		const pillText = pillEl?.textContent ?? "";
		const ctaEl = pillWrap.querySelector(".inv-pill-cta");
		const ctaCs = ctaEl ? getComputedStyle(ctaEl) : null;
		const ctaSelect = ctaCs?.userSelect || ctaCs?.webkitUserSelect || "";
		pillWrap.remove();

		const listWrap = document.createElement("div");
		listWrap.innerHTML = sourceListHtml({ head: "출처", items: [{ href: "https://example.com/a" }] });
		document.body.append(listWrap);
		const row = listWrap.querySelector("a.mlist-row");
		row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
		window.dispatchEvent(new Event("pointercancel"));
		const afterCancel = row.getAttribute("href");
		row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
		window.dispatchEvent(new Event("blur"));
		const afterBlur = row.getAttribute("href");
		listWrap.remove();
		return { srcHtml, pillHref, pillCode, pillText, ctaSelect, afterCancel, afterBlur };
	})()`);
	expect(res.srcHtml).toContain(">W</span>");
	expect(res.pillHref).toBe("https://dotz-1fv.pages.dev/i/Ab3xK9mQ");
	expect(res.pillCode).toBe("dotz-invite:v1:abc");
	expect(res.pillText).not.toContain("dotz-1fv.pages.dev");
	expect(res.ctaSelect).toBe("none");
	expect(res.afterCancel).toBe("https://example.com/a");
	expect(res.afterBlur).toBe("https://example.com/a");
});

test("stripMarkers removes resolves, confidence tags, case-insensitive for-lines, and skips fenced project-info", async () => {
	const res = await ev<{ a: string; b: string; c: string; d: string }>(view, `(() => ({
		a: stripMarkers("확인했어요 [High].\\n다음 항목 \`[Medium]\`\\n<resolves>오래된 질문</resolves>"),
		b: stripMarkers("for " + botName + ": 작업 메모\\n본문"),
		c: stripMarkers("예시:\\n\`\`\`xml\\n<project-info>\\nkeep\\n</project-info>\\n<resolves>keep</resolves>\\n[Low]\\n\`\`\`\\n<project-info>\\ndrop\\n</project-info>"),
		d: stripMarkers("확인 [Unknown]"),
	}))()`);
	expect(res.a).toBe("확인했어요.\n다음 항목");
	expect(res.b).toBe("본문");
	expect(res.c).toContain("<project-info>\nkeep\n</project-info>");
	expect(res.c).toContain("<resolves>keep</resolves>");
	expect(res.c).toContain("[Low]");
	expect(res.c).not.toContain("drop");
	expect(res.d).toBe("확인");
});

test("nested brackets and backticks in file:// and https:// links render cleanly across inline, notices, lanes, conversations, and source specs", async () => {
	const repro = "[`[이해중심]의미를 살려 함께 만드는 졸업 노래_샘플_r2.hwpx`](file:///tmp/sample/workspace/curriculum_design/build/가창_수업의실제_r2/%5B%EC%9D%B4%ED%95%B4%EC%A4%91%EC%8B%AC%5D%EC%9D%98%EB%AF%B8%EB%A5%BC%20%EC%82%B4%EB%A0%A4%20%ED%95%A8%EA%BB%98%20%EB%A7%8C%EB%93%9C%EB%8A%94%20%EC%A1%B8%EC%97%85%20%EB%85%B8%EB%9E%98_%EC%83%98%ED%94%8C_r2.hwpx)";
	const res = await ev<{
		html: string;
		plainNestedFile: string;
		webBacktick: string;
		webNested: string;
		xss: string;
		ntCodeHtml: string;
		ntPlainText: string;
		ntPartsTitle: string;
		laneText: string;
		lanePlainNested: string;
		convText: string;
		srcItems: unknown;
	}>(view, `(() => {
		const repro = ${JSON.stringify(repro)};
		const plainNestedFile = inline("[[이해중심]졸업노래.hwpx](file:///tmp/%5B%EC%9D%B4%ED%95%B4%EC%A4%91%EC%8B%AC%5D.hwpx#L5)");
		const webBacktick = inline("[\`[이해중심] 문서\`](https://example.com/a_(b))");
		const webNested = inline("[[이해중심] 가이드](https://example.com/guide)");
		const xss = inline("[[x]](javascript:alert(1))");
		const ntCodeHtml = inline(ntCode("완료: " + repro));
		const ntPlainText = ntPlain("완료: " + repro);
		const ntPartsTitle = ntParts({ title: "완료: " + repro, text: "[done] 완료: " + repro }).title;
		const laneText = plainKo("완료: " + repro);
		const lanePlainNested = plainKo("완료: [[이해중심]졸업노래.hwpx](file:///tmp/a.hwpx)");
		const convText = previewLines("완료: " + repro, 1)[0] || "";
		const spec = deriveSpec("출처:\\n- [[이해중심] 참고자료](https://example.com/a_(b))");
		const srcItems = spec && Object.values(spec.elements).find(e => e.type === "Sources")?.props?.items;
		return { html: inline(repro), plainNestedFile, webBacktick, webNested, xss, ntCodeHtml, ntPlainText, ntPartsTitle, laneText, lanePlainNested, convText, srcItems };
	})()`);
	expect(res.html).not.toContain("file://");
	expect(res.html).not.toContain("%5B");
	expect(res.html).toContain('data-path="/tmp/sample/workspace/curriculum_design/build/가창_수업의실제_r2/[이해중심]의미를 살려 함께 만드는 졸업 노래_샘플_r2.hwpx"');
	expect(res.html).toContain(">[이해중심]의미를 살려 함께 만드는 졸업 노래_샘플_r2.hwpx</code>");
	expect(res.plainNestedFile).not.toContain("file://");
	expect(res.plainNestedFile).toContain(">[이해중심]졸업노래.hwpx:5</code>");
	expect(res.webBacktick).toContain('href="https://example.com/a_(b)"');
	expect(res.webBacktick).toContain("<code>[이해중심] 문서</code>");
	expect(res.webNested).toContain('href="https://example.com/guide"');
	expect(res.webNested).toContain(">[이해중심] 가이드</a>");
	expect(res.xss).not.toContain("<a ");
	expect(res.ntCodeHtml).not.toContain("file://");
	expect(res.ntCodeHtml).toContain('data-path="/tmp/sample/workspace/curriculum_design/build/가창_수업의실제_r2/[이해중심]의미를 살려 함께 만드는 졸업 노래_샘플_r2.hwpx"');
	expect(res.ntPlainText).toBe("완료: [이해중심]의미를 살려 함께 만드는 졸업 노래_샘플_r2.hwpx");
	expect(res.ntPartsTitle).not.toContain("file://");
	expect(res.laneText).not.toContain("file://");
	expect(res.lanePlainNested).not.toContain("file://");
	expect(res.lanePlainNested).toContain("이해중심");
	expect(res.convText).toBe("완료: [이해중심]의미를 살려 함께 만드는 졸업 노래샘플r2.hwpx");
	expect(res.srcItems).toEqual([{ href: "https://example.com/a_(b)", title: "[이해중심] 참고자료" }]);
});
