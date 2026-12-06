import { describe, expect, test } from "bun:test";
import { auditCss, PANEL_MEDIA_ALLOWED, realCss } from "./design-rules.ts";

describe("panel CSS @media (max-width) ceiling", () => {
	test("real panel CSS files stay within their @media (max-width) ceilings", () => {
		const panelSheets = realCss().filter(([file]) => file in PANEL_MEDIA_ALLOWED);
		expect(panelSheets.map(([f]) => f).sort()).toEqual(Object.keys(PANEL_MEDIA_ALLOWED).sort());
		expect(auditCss(panelSheets).filter(f => f.startsWith("media:"))).toEqual([]);
	});

	test("red: exceeding a panel CSS ceiling with @media (max-width) fails and points to @container", () => {
		for (const [file, max] of Object.entries(PANEL_MEDIA_ALLOWED)) {
			const over = Array.from({ length: max + 1 }, (_, i) => `@media (max-width: ${600 + i}px) { .p${i} { display: block; } }`).join("\n");
			const found = auditCss([[file, over]]).filter(f => f.startsWith("media:"));
			expect(found).toEqual([`media: ${file} has ${max + 1} @media (max-width) queries, allowed ${max}; use @container instead`]);
		}
	});

	test("red: compound @media and range syntax (width <=) count toward the ceiling", () => {
		const css = [
			"@media (pointer: coarse), (max-width: 639px) { .a { display: block; } }",
			"@media (width <= 639px) { .b { display: block; } }",
		].join("\n");
		const found = auditCss([["07-chat.css", css]]).filter(f => f.startsWith("media:"));
		expect(found).toHaveLength(1);
		expect(found[0]).toContain("@container");
	});

	test("green: staying at or under the ceiling, or using @container, passes", () => {
		const ok = [
			"@media (pointer: coarse), (max-width: 639px) { .a { display: block; } }",
			"@container tlcol (max-width: 520px) { .b { display: grid; } }",
			"@container cv-task (max-width: 300px) { .c { display: none; } }",
			"@media (hover: hover) { .d:hover { opacity: .8; } }",
			"/* @media (max-width: 639px) { .commented { display: none; } } */",
		].join("\n");
		expect(auditCss([["07-chat.css", ok]])).toEqual([]);
	});

	test("green: real panel CSS plus a new @container query stays green, while plus a new @media (max-width) goes red", () => {
		const chatCss = realCss().find(([f]) => f === "07-chat.css")![1];
		expect(auditCss([["07-chat.css", `${chatCss}\n@container tlcol (max-width: 480px) { .x { display: block; } }`]]).filter(f => f.startsWith("media:"))).toEqual([]);
		expect(auditCss([["07-chat.css", `${chatCss}\n@media (max-width: 480px) { .x { display: block; } }`]]).filter(f => f.startsWith("media:"))).toEqual([
			"media: 07-chat.css has 2 @media (max-width) queries, allowed 1; use @container instead",
		]);
	});
});
