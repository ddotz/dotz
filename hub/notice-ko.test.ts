import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { buildNoticeKoWeb } from "./gen-notice-ko-web.ts";
import { cronKo, dropIdNote, errorKo, noticeKo, plainTable } from "./notice-ko.ts";
import * as hubNotice from "./notice.ts";
import { stripMarkers } from "./tone.ts";
import { clockKo } from "./watchtext.ts";
import { diskReader, HANGUL, i18nPrelude, resolveView, webText } from "./web-i18n.ts";

// What reaches a toast, the bell, an 알림 row or a push is everyday Korean: raw names, commands, ids and paths are gone, the data stays.
const RAW = /dotz_|\/Users|\*\/5|\bssh\b|\[(?:done|ask|run|fail)\]|\blane:|\bch:\d|`|[0-9a-f]{8}-[0-9a-f]{4}|launchctl/;
const lanes = (name: string) => (name === "mail-reply-drafts" ? "메일 답장 초안" : undefined);

test("raw identifiers become words and the data stays", () => {
	const text = "[done] `dotz_watch`로 메일 3통을 확인했어요. 초안은 /Users/me/.dotz/drafts/weekly_report.md 에 있어요 (id=3f2a9b1c-1111-2222-3333-444455556666)";
	const out = noticeKo(text, { lane: lanes });
	expect(out).not.toMatch(RAW);
	expect(out).toContain("메일 3통");
	expect(out).toContain("weekly_report.md");
	expect(out).toContain("모니터링으로");
});

test("commands, schedules, remote logins and session ids read as plain phrases", () => {
	const out = noticeKo("ssh macmini 'launchctl kickstart gateway' 뒤에 `*/5 * * * *` 예약을 `bun test` 로 확인했고 lane:mail-reply-drafts 가 ch:123456 에서 끝났어요", { lane: lanes });
	expect(out).not.toMatch(RAW);
	expect(out).toContain("macmini");
	expect(out).toContain("5분마다");
	expect(out).toContain("메일 답장 초안");
	expect(noticeKo("`0 9 * * 1`")).toBe(cronKo("0 9 * * 1"));
});

test("text that is already plain passes through, twice over too", () => {
	for (const t of ["가격이 9,900원에서 8,900원으로 내려갔어요", "일정 4개 · 답장할 메일 2통", "오전/오후 10/23 and/or 2개"]) {
		expect(noticeKo(t)).toBe(t);
		expect(noticeKo(noticeKo(t))).toBe(noticeKo(t));
	}
	const mixed = noticeKo("[가격 페이지] `dotz_watch` 확인했어요");
	expect(noticeKo(mixed)).toBe(mixed);
});

test("[file] lines are dropped, or kept for a body that draws them", () => {
	const t = "끝났어요\n[file] /tmp/out/report.pdf";
	expect(noticeKo(t)).not.toContain("[file]");
	expect(noticeKo(t, { keepFiles: true })).toContain("[file] /tmp/out/report.pdf");
});

test("an error message is worded; its name stays", () => {
	expect(errorKo("HTTP 500")).not.toMatch(/HTTP|500/);
	expect(noticeKo("Failed to fetch", { error: true })).not.toMatch(/fetch/i);
	expect(noticeKo("a.png: HTTP 413", { error: true })).toStartWith("a.png: ");
	expect(noticeKo("저장하지 못했어요: ENOENT: x", { error: true })).toBe("저장하지 못했어요");
});

test("the page's copy is this code, and runs to the same answers", () => {
	const shipped = readFileSync(join(import.meta.dir, "..", "web/js/01-notice-ko.js"), "utf8");
	return buildNoticeKoWeb().then(built => {
		expect(shipped).toBe(built);
		const web = new Function("stripMarkers", "clockKo", `${shipped}; return NOTICE_KO.noticeKo;`)(stripMarkers, clockKo) as typeof noticeKo;
		for (const t of ["[ask] `dotz_schedule` 를 /restart 로 다시 켰어요 ssh me@box 'ls'", "https://www.example.com/a?b=1 과 web/js/30-notices.js 와 lane:x", "[가격 페이지] 확인했어요", "```bash\nrm -rf x\n```\n끝"]) {
			expect(web(t, { lane: lanes })).toBe(noticeKo(t, { lane: lanes }));
			expect(web(t, { error: true })).toBe(noticeKo(t, { error: true }));
		}
	});
});

test("an id cut out of a bracket's list leaves no comma behind", () => {
	expect(noticeKo("00:00 릴리스(v261110.1, ecb372f) 재시작을 다시 확인해요")).toBe("00:00 릴리스(v261110.1) 재시작을 다시 확인해요");
	expect(noticeKo("PR #71(프로젝트 목록 컴퓨터별 묶기, 5ec3dd7b) 실제 확인")).toBe("PR #71(프로젝트 목록 컴퓨터별 묶기) 실제 확인");
	expect(noticeKo("배포(ecb372f, 어제) 확인")).toBe("배포(어제) 확인");
});

test("an id that was all of a code span leaves no marks behind", () => {
	expect(noticeKo("근거: `a1b2c3d` · 테스트 24개 통과")).toBe("근거: 테스트 24개 통과");
	expect(noticeKo("커밋 `e1b86a59`, 테스트 · `a1b2c3d` · 끝")).not.toContain("``");
});

test("the update-failure alert keeps the version it tried and the one it went back to", () => {
	const out = noticeKo("업데이트 4c1e2d9 가 시작되지 않아 e40f212으로 되돌렸어요.");
	expect(out).toMatch(/^업데이트 4c1e2d9 ?가 시작되지 않아 e40f212(?:으로|로) 되돌렸어요\.$/);
	expect(noticeKo("업데이트 4c1e2d9 가 시작되지 않았는데 e40f212으로 되돌리지 못했어요: 폴더를 되돌리지 못했어요")).toContain("e40f212");
});

test("a short id with Korean attached to it is part of a word and stays; one that stands alone goes", () => {
	expect(noticeKo("마지막 커밋 c64bb4b에서 전체 테스트는 통과했어요")).toContain("c64bb4b에서");
	expect(noticeKo("원인은 a9e15d3의 설정이에요")).toContain("a9e15d3의");
	expect(noticeKo("작업 00aaa00각 끝났어요")).toContain("00aaa00각");
	expect(noticeKo("커밋 e1b86a5 이전 상태로 되돌렸어요")).not.toContain("e1b86a5");
});

const shortId = fc.stringMatching(/^[0-9a-f]{7,12}$/).filter(s => /\d/.test(s) && /[a-f]/.test(s));
const proseAround = fc.stringMatching(/^[가-힣 .,!?'"()0-9]{0,20}$/);

test("property: whatever Korean is attached to a short id, the id stays with it", () => {
	fc.assert(
		fc.property(proseAround, shortId, fc.stringMatching(/^[가-힣]{1,3}$/), (around, id, tail) => {
			expect(noticeKo(`${around}\n작업 ${id}${tail} 끝났어요`)).toContain(`${id}${tail}`);
		}),
	);
});

test("property: a short id that stands alone before a plain word is removed", () => {
	fc.assert(
		fc.property(proseAround, shortId, (around, id) => {
			expect(noticeKo(`${around}\n작업 ${id} done`)).not.toContain(id);
		}),
	);
});

test("a table reads as words in a one-line preview", () => {
	expect(plainTable("앞\n| | 기본 | 넉넉 |\n|---|:--|---|\n| 요금 | 1 | 2 |")).toBe("앞\n기본 · 넉넉\n요금 · 1 · 2");
	expect(plainTable("a | b 는 그대로예요")).toBe("a | b 는 그대로예요");
});

// The page's functions for one language: the Korean engine's file, then the hand-written 01-notice.js, as the page loads them.
const pageFor = (lang: string) => {
	const js = (f: string) => readFileSync(join(import.meta.dir, "..", "web/js", f), "utf8");
	return new Function("stripMarkers", "clockKo", `${i18nPrelude(lang)}\n${js("01-notice-ko.js")}\n${js("01-notice.js")}\nreturn { noticeKo, errorKo, cronKo, plainTable, dropIdNote };`)(stripMarkers, clockKo) as Pick<typeof hubNotice, "noticeKo" | "errorKo" | "cronKo" | "plainTable" | "dropIdNote">;
};
const enView = resolveView("en", diskReader());
const enWord = (key: string, vars?: Record<string, unknown>) => webText(key, vars, enView);

test("in ko the page's functions are the Korean engine's answers", () => {
	const page = pageFor("ko");
	for (const t of ["[done] `dotz_watch` 확인했어요 (st_01a1a07f)", "`*/5 * * * *` 예약", "st_01a1a07f, st_01a1a07e 가 멈췄어요"]) {
		expect(page.noticeKo(t, { lane: lanes })).toBe(noticeKo(t, { lane: lanes }));
		expect(page.dropIdNote(t)).toBe(dropIdNote(t));
	}
	expect(page.errorKo("HTTP 404")).toBe(errorKo("HTTP 404"));
	expect(page.cronKo("0 9 * * 1")).toBe(cronKo("0 9 * * 1"));
});

test("in en a mark is stripped, a tool name stays, and no Korean word is added", () => {
	const page = pageFor("en");
	const out = page.noticeKo("[done] `dotz_watch` checked 3 mails, saved to /tmp/out/report.pdf");
	expect(out).not.toContain("[done]");
	expect(out).toContain("`dotz_watch`");
	expect(out).toContain("/tmp/out/report.pdf");
	expect(out).not.toMatch(HANGUL);
	expect(page.noticeKo("done `[ok]` and [ok] again")).toBe("done `[ok]` and again");
	expect(page.noticeKo("ok\n[file] /tmp/a.pdf", { keepFiles: true })).toContain("[file] /tmp/a.pdf");
	expect(page.noticeKo("ok\n[file] /tmp/a.pdf")).not.toContain("[file]");
});

test("in en an error is the catalog sentence of its branch, an unknown one stays as written", () => {
	const page = pageFor("en");
	const cases: [string, string][] = [["HTTP 401", "notice.err.signin"], ["HTTP 403", "notice.err.denied"], ["HTTP 404", "notice.err.notfound"], ["HTTP 429", "notice.err.toomany"], ["HTTP 500", "notice.err.server"], ["HTTP 413", "notice.err.request"], ["Failed to fetch", "notice.err.network"], ["request timed out", "notice.err.slow"]];
	for (const [msg, key] of cases) {
		expect(page.errorKo(msg)).toBe(enWord(key));
		expect(page.noticeKo(msg, { error: true })).toBe(enWord(key));
	}
	expect(page.errorKo("disk is full")).toBe("disk is full");
	expect(page.noticeKo("a.png: HTTP 413", { error: true })).toBe(`a.png: ${enWord("notice.err.request")}`);
	expect(page.errorKo("저장하지 못했어요")).toBe("저장하지 못했어요");
});

test("in en a schedule and a worker id are catalog words without Hangul", () => {
	const page = pageFor("en");
	expect(page.cronKo("*/5 * * * *")).toBe(enWord("notice.cron.minutes", { n: 5 }));
	expect(page.cronKo("0 9 * * *")).toContain("9");
	for (const e of ["* * * * *", "*/5 * * * *", "30 * * * *", "0 */2 * * *", "0 9 * * *", "30 18 * * 1", "0 9 * * 1-5", "1 2 3 4 5"]) expect(page.cronKo(e)).not.toMatch(HANGUL);
	expect(page.cronKo("1 2 3 4 5")).toBe(enWord("notice.cron.other"));
	expect(page.dropIdNote("st_01a1a07f stopped (st_01a1a07e)")).toBe(`${enWord("notice.worker.one")} stopped`);
	expect(page.dropIdNote("st_01a1a07f, st_01a1a07e stopped")).toBe(`${enWord("notice.worker.many", { n: 2 })} stopped`);
});

test("the hub words a push with the language of the view it is given", () => {
	const text = "[done] `dotz_watch` HTTP 404";
	expect(hubNotice.noticeFor(undefined).noticeKo(text)).toBe(noticeKo(text));
	expect(hubNotice.noticeFor(resolveView("ko", diskReader())).noticeKo(text)).toBe(noticeKo(text));
	const en = hubNotice.noticeFor(enView);
	expect(en.noticeKo(text)).toBe(pageFor("en").noticeKo(text));
	expect(en.noticeKo(text)).not.toMatch(HANGUL);
	expect(en.errorKo("HTTP 404")).toBe(enWord("notice.err.notfound"));
	expect(hubNotice.noticeFor(enView)).toBe(en);
});

test("a command the owner is told to run in a terminal stays whole, folder and commit included, on the hub and on the page in both languages", () => {
	const undo = 'git -C "/Users/me/.local/share/dotz" stash && git -C "/Users/me/.local/share/dotz" reset --keep 0a1b2c3d4e5f';
	for (const line of [`되돌리려면 터미널에서: \`${undo}\``, `To put it back, run in a terminal: \`${undo}\``])
		for (const read of [noticeKo, pageFor("ko").noticeKo, pageFor("en").noticeKo, hubNotice.noticeFor(enView).noticeKo]) expect(read(line, { keepFiles: true })).toBe(line);
	expect(noticeKo("`git status`로 확인하고 /Users/me/.local/share/dotz/hub/main.ts 를 고쳤어요 (0a1b2c3d4e5f)")).not.toMatch(/git|\/Users|0a1b2c3d4e5f/);
});

test("directory paths stay identifiable instead of collapsing to a bare folder word", () => {
	const text = [
		"정리 후보를 확인했어요:",
		"- `~/Code/app-a/target` (4.2GB)",
		"- `~/Code/app-b/target` (1.8GB)",
		"- `~/.cache/plugins-target` (900MB)",
		"- `~/Code/.git`",
		"- /Users/me/Code/app-c/target/",
		"- /home/me/work/cache",
		"- /tmp/build/cache, ./dist/out, packages/app/dist",
	].join("\n");
	const out = noticeKo(text);
	expect(out).not.toContain("폴더");
	expect(out).not.toMatch(/\/Users|\/home/);
	expect(out).toContain("~/Code/app-a/target");
	expect(out).toContain("~/Code/app-b/target");
	expect(out).toContain("~/.cache/plugins-target");
	expect(out).toContain("~/Code/.git");
	expect(out).toContain("~/Code/app-c/target");
	expect(out).toContain("~/work/cache");
	expect(out).toContain("/tmp/build/cache");
	expect(out).toContain("./dist/out");
	expect(out).toContain("packages/app/dist");
	expect(noticeKo(out)).toBe(out);
	expect(pageFor("ko").noticeKo(text)).toBe(out);
});

test("directory paths keep segments that resemble commands, tools, hashes or Hangul tails", () => {
	expect(noticeKo("`~/.ssh`에서 확인했어요")).toBe("~/.ssh에서 확인했어요");
	expect(noticeKo("~/.ssh에서 확인했어요")).toBe("~/.ssh에서 확인했어요");
	expect(noticeKo("`~/status`와 `~/Code/cron/jobs`와 `~/Code/dotz_watch`")).toBe("~/status와 ~/Code/cron/jobs와 ~/Code/dotz_watch");
	expect(noticeKo("/tmp/a1b2c3d4/cache 와 `bun/install/cache`")).toBe("/tmp/a1b2c3d4/cache 와 bun/install/cache");
	expect(noticeKo("~/Desktop/회의록 과 /Users/me/문서/회의록")).toBe("~/Desktop/회의록 과 ~/문서/회의록");
	expect(noticeKo("경로는 ~/Code/.git.")).toBe("경로는 ~/Code/.git.");
	expect(noticeKo("파일은 /Users/me/dir/report.md.")).toBe("파일은 report.md.");
});

test("notice body code wrapping formats home and absolute directory paths as inline code", () => {
	const mdSrc = readFileSync(join(import.meta.dir, "..", "web/js/02-basic-markdown.js"), "utf8");
	const scanFn = /function scanMdLink\([\s\S]*?\n\}/.exec(mdSrc)?.[0];
	const mapFn = /function mapOutsideMdLinks\([\s\S]*?\n\}/.exec(mdSrc)?.[0];
	const src = readFileSync(join(import.meta.dir, "..", "web/js/30-notices.js"), "utf8");
	const fn = /function ntCode\(text\) \{[\s\S]*?\n\}/.exec(src)?.[0];
	expect(scanFn && mapFn && fn).toBeTruthy();
	const ntCode = new Function(`${scanFn}\n${mapFn}\n${fn}; return ntCode;`)() as (text: string) => string;
	expect(ntCode("대상: ~/Code/app-a/target, ~/.cache/plugins-target, ~/Code/.git., /tmp/build/cache")).toBe(
		"대상: `~/Code/app-a/target`, `~/.cache/plugins-target`, `~/Code/.git`., `/tmp/build/cache`",
	);
	expect(ntCode("명령 /status 와 [링크](foo/bar) 는 그대로예요")).toBe("명령 /status 와 [링크](foo/bar) 는 그대로예요");
	const repro = "[`[이해중심]졸업노래.hwpx`](file:///tmp/work/build/a1b2c3d4/%5B%EC%9D%B4%ED%95%B4%5D.hwpx)";
	expect(ntCode(`완료: ${repro}`)).toBe(`완료: ${repro}`);
});
