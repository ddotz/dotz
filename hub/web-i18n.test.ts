import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bundle, chunkBundle, coreI18nView, setAppLang } from "./webapp.ts";
import { diskReader, fillPage, formatter, injectedConsts, mapReader, resolveView, setCatalogProvider, webText, type View } from "./web-i18n.ts";

afterEach(() => { setAppLang("ko"); setCatalogProvider(undefined); });

const view = (lang: string, catalog: View["catalog"]): View => ({ lang, catalog });
const web = (rel: string) => readFileSync(join(import.meta.dir, "..", "web", rel), "utf8");

test("TX fills variables, picks plural forms, and leaves a missing key and an unknown variable as they are", () => {
	const { TX } = formatter(view("en", { "t.one": "{a} and {b}", "t.n": { one: "{n} item", other: "{n} items" } }));
	expect(TX("t.one", { a: "x", b: 2 })).toBe("x and 2");
	expect(TX("t.one", { a: "x" })).toBe("x and {b}");
	expect(TX("t.n", { n: 1 })).toBe("1 item");
	expect(TX("t.n", { n: 3 })).toBe("3 items");
	expect(TX("t.nope")).toBe("t.nope");
});

test("Korean particles follow the last syllable", () => {
	const { TX } = formatter(view("ko", { "t.p": "{w+을/를} {w+으로/로}" }));
	expect(TX("t.p", { w: "\uBB38\uC11C" })).toBe("\uBB38\uC11C\uB97C \uBB38\uC11C\uB85C");
	expect(TX("t.p", { w: "\uC9D1" })).toBe("\uC9D1\uC744 \uC9D1\uC73C\uB85C");
	expect(TX("t.p", { w: "\uC11C\uC6B8" })).toBe("\uC11C\uC6B8\uC744 \uC11C\uC6B8\uB85C");
	expect(TX("t.p", { w: "0" })).toBe("0\uC744 0\uC73C\uB85C");
	expect(TX("t.p", { w: "1" })).toBe("1\uC744 1\uB85C");
	expect(TX("t.p", { w: "2" })).toBe("2\uB97C 2\uB85C");
	expect(TX("t.p", { w: "3" })).toBe("3\uC744 3\uC73C\uB85C");
	expect(TX("t.p", { w: "6" })).toBe("6\uC744 6\uC73C\uB85C");
	expect(TX("t.p", { w: "7" })).toBe("7\uC744 7\uB85C");
	expect(TX("t.p", { w: "8" })).toBe("8\uC744 8\uB85C");
	expect(TX("t.p", { w: "9" })).toBe("9\uB97C 9\uB85C");
	expect(TX("t.p", { w: "\uC2AC\uB77C\uC774\uB4DC 14" })).toBe("\uC2AC\uB77C\uC774\uB4DC 14\uB97C \uC2AC\uB77C\uC774\uB4DC 14\uB85C");
	expect(TX("t.p", { w: "\uC2AC\uB77C\uC774\uB4DC 13" })).toBe("\uC2AC\uB77C\uC774\uB4DC 13\uC744 \uC2AC\uB77C\uC774\uB4DC 13\uC73C\uB85C");
	expect(TX("t.p", { w: "Tern" })).toBe("Tern\uC744 Tern\uC73C\uB85C");
	expect(TX("t.p", { w: "npm" })).toBe("npm\uC744 npm\uC73C\uB85C");
	expect(TX("t.p", { w: "a.html" })).toBe("a.html\uC744 a.html\uB85C");
});

test("catalog particles, delete body names, and singular logout plural work", () => {
	const ko = formatter(resolveView("ko", diskReader())).TX;
	const en = formatter(resolveView("en", diskReader())).TX;
	expect(ko("decision.note.go_answer", { label: "\uC9C0\uAE08" })).toBe("\uC9C0\uAE08\uC73C\uB85C \uB2F5\uD558\uAE30");
	expect(ko("decision.note.go_answer", { label: "\uB0B4\uC77C" })).toBe("\uB0B4\uC77C\uB85C \uB2F5\uD558\uAE30");
	expect(ko("visual.dk.slide_picked", { n: 3 })).toBe("\uC2AC\uB77C\uC774\uB4DC 3\uC744 \uC218\uC815 \uB300\uC0C1\uC73C\uB85C \uB2F4\uC558\uC5B4\uC694");
	expect(ko("visual.dk.slide_picked", { n: 2 })).toBe("\uC2AC\uB77C\uC774\uB4DC 2\uB97C \uC218\uC815 \uB300\uC0C1\uC73C\uB85C \uB2F4\uC558\uC5B4\uC694");
	expect(ko("settings.skills.del_body", { name: "pack-a" })).toContain("pack-a");
	expect(en("settings.skills.del_body", { name: "pack-a" })).toContain("pack-a");
	expect(ko("settings.plugins.del_body", { name: "plug-a" })).toContain("plug-a");
	expect(en("settings.plugins.del_body", { name: "plug-a" })).toContain("plug-a");
	expect(en("settings.logout.all", { name: "Claude", n: 1 })).toBe("1 Claude account will be signed out.");
	expect(en("settings.logout.all", { name: "Claude", n: 2 })).toBe("All 2 Claude accounts will be signed out.");
});

test("txInLang: Korean needs Hangul, every other language takes any text", () => {
	expect(formatter(view("ko", {})).txInLang("plain english")).toBe(false);
	expect(formatter(view("ko", {})).txInLang("\uC548\uB155")).toBe(true);
	expect(formatter(view("en", {})).txInLang("plain english")).toBe(true);
	expect(formatter(view("en", {})).txInLang("  ")).toBe(false);
});

test("the language is ko for ko and en for the rest, until a provider has a catalog for it", () => {
	const reader = mapReader(new Map([["i18n/ko/a.json", '{"a.x":"k"}'], ["i18n/en/a.json", '{"a.x":"e"}']]));
	expect(resolveView("ko-KR", reader)).toEqual({ lang: "ko", catalog: { "a.x": "k" } });
	expect(resolveView("de", reader)).toEqual({ lang: "en", catalog: { "a.x": "e" } });
	setCatalogProvider(l => (l === "de" ? { "a.x": "d" } : undefined));
	expect(resolveView("de", reader)).toEqual({ lang: "de", catalog: { "a.x": "d" } });
	expect(resolveView("fr", reader).lang).toBe("en");
});

test("the bundle carries the catalog right after WEB_BUILD, and the language follows setAppLang", () => {
	const ko = bundle("js").text;
	expect(ko.startsWith('"use strict";\nconst WEB_BUILD = "')).toBe(true);
	expect(ko.split("\n")[2]).toBe(injectedConsts(coreI18nView(resolveView("ko", diskReader()))));
	const koNet = chunkBundle("network", "js")?.text ?? "";
	expect(koNet).toContain('Object.assign(I18N,{"network.');
	expect(chunkBundle("spaces", "js")?.text ?? "").toContain('Object.assign(I18N,{"spaces.');
	expect(chunkBundle("harness", "js")?.text ?? "").toContain('Object.assign(I18N,{"system.');
	setAppLang("en");
	const en = bundle("js").text;
	expect(en.split("\n")[2]).toBe(injectedConsts(coreI18nView(resolveView("en", diskReader()))));
	expect(en.split("\n")[2]).toContain('const I18N_LANG = "en"');
	expect(en).not.toBe(ko);
	const enNet = chunkBundle("network", "js")?.text ?? "";
	expect(enNet).toContain('Object.assign(I18N,{"network.');
	expect(enNet).not.toBe(koNet);
});

test("the English page is lang=en and holds no Hangul outside comments", () => {
	const view = resolveView("en", diskReader());
	const page = fillPage(web("index.html"), view.lang, view.catalog);
	expect(page).toContain('<html lang="en">');
	expect(page).not.toMatch(/\{\{[a-z0-9_.]+\}\}/);
	const body = page.replace(/<!--[\s\S]*?-->/g, "").replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
	expect(body).not.toMatch(/[\uAC00-\uD7A3]/);
});

test("webText speaks the app language", () => {
	expect(webText("shell.sw.reply_sent")).toBe(webText("shell.sw.reply_sent", {}, resolveView("ko", diskReader())));
	setAppLang("en");
	expect(webText("shell.sw.reply_sent")).toBe(webText("shell.sw.reply_sent", {}, resolveView("en", diskReader())));
	expect(webText("shell.sw.reply_sent")).not.toBe(webText("shell.sw.reply_sent", {}, resolveView("ko", diskReader())));
});
