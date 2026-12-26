import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";
import { fileRoute } from "./files.ts";
import { loadProjectInfo, mergeProjectInfo, projectFiles, projectInfoContext, recordProjectInfo, removeProjectInfo, stalledBlocked } from "./projectinfo.ts";
import { stripHandoff } from "./tone.ts";
import { channelContext } from "./workchannels.ts";

const block = (...lines: string[]) => `답이에요\n\n<project-info>\n${lines.join("\n")}\n</project-info>`;

test("the owner never sees the block, closed or cut off", () => {
	expect(stripHandoff(block("next: 확인"))).toBe("답이에요");
	expect(stripHandoff("답이에요\n<project-info>\nnext: 확인")).toBe("답이에요");
	expect(stripHandoff("그대로예요")).toBe("그대로예요");
});

test("summary and next lists replace, decisions add once, and drop takes one back", () => {
	let i = mergeProjectInfo(undefined, "summary: 처음\ndecided: 가\nnext: 하나\nnext: 둘\nblocked: 막힘", "t1");
	i = mergeProjectInfo(i, "summary: 나중\ndecided: 가\ndecided: 나\nnext: 셋\nblocked:", "t2");
	expect(i.summary).toBe("나중");
	expect(i.decided.map(d => d.text)).toEqual(["가", "나"]);
	expect(i.next).toEqual(["셋"]);
	expect(i.blocked).toEqual([]);
	expect(mergeProjectInfo(i, "drop: 가", "t3").decided.map(d => d.text)).toEqual(["나"]);
});

test("a line with a path or file name stays off non-decision fields; decided and pref keep technical wording while scrubbing home paths and secrets", () => {
	const fakeHome = ["", "Users", "alice"].join("/");
	const i = mergeProjectInfo(
		undefined,
		`decided: \`hub/config.ts\`와 settings.json은 strict 모드로 유지하고 ${fakeHome}/secret/key.txt 토큰 token=supersecret123456은 가려요\npref: \`bun test\`로 *.ts 검증하기\nresult: ~/.dotz/projects/a/b.txt 만들었어요\nnext: \`bun test\` 돌리기\nfile: 설계 메모 | /tmp/a/README.md\nfile: README.md | /tmp/b`,
		"t",
	);
	expect(i.decided).toHaveLength(1);
	expect(i.decided[0]!.text).toContain("`hub/config.ts`");
	expect(i.decided[0]!.text).toContain("settings.json");
	expect(i.decided[0]!.text).not.toContain(fakeHome);
	expect(i.decided[0]!.text).not.toContain("supersecret123456");
	expect(i.prefs.map(p => p.text)).toEqual(["`bun test`로 *.ts 검증하기"]);
	expect(i.results).toEqual([]);
	expect(i.next).toEqual([]);
	expect(i.files.map(f => [f.label, f.path])).toEqual([["설계 메모", "/tmp/a/README.md"]]);
});

test("the same block twice changes nothing, so the page is not told twice", () => {
	const text = block("decided: 정했어요", "next: 다음 일");
	expect(recordProjectInfo("ch:101", text)).toBe(true);
	expect(recordProjectInfo("ch:101", text)).toBe(false);
	expect(recordProjectInfo("ch:101", "블록 없는 답")).toBe(false);
	expect(recordProjectInfo("ch:102", block("이건 필드가 아니에요"))).toBe(false);
	expect(loadProjectInfo()["ch:102"]).toBeUndefined();
	removeProjectInfo("ch:101");
	expect(loadProjectInfo()["ch:101"]).toBeUndefined();
});

test("a preference said in a project reaches every later message, with no setup too", () => {
	expect(channelContext("103")).not.toContain("결론부터");
	recordProjectInfo("ch:103", block("summary: 설계 중이에요", "pref: 답은 결론부터"));
	const ctx = channelContext("103");
	expect(ctx).toContain("결론부터");
	expect(ctx).toContain("설계 중이에요");
	expect(ctx).toContain("<project-info>");
});

test("a key file of a project opens from its page, and only a listed one", async () => {
	const dir = join(DATA_DIR, "projects", "open-test"), memo = join(dir, "README.md"), other = join(dir, "other.md");
	mkdirSync(dir, { recursive: true });
	writeFileSync(memo, "메모");
	writeFileSync(other, "다른 글");
	recordProjectInfo("ch:105", block(`file: 설계 메모 | ${memo}`));
	const head = async (p: string) => (await fileRoute(new Request("http://x/api/file", { method: "HEAD" }), new URL(`http://x/api/file?path=${encodeURIComponent(p)}`), [], new Set(projectFiles()))).status;
	expect(await head(memo)).toBe(200);
	expect(await head(other)).toBe(403);
});

test("what every message carries stays bounded with raised CONTEXT_MAX however much the project keeps", () => {
	const long = "가".repeat(190);
	const lines = Array.from({ length: 12 }, (_, n) => `pref: ${n}${long}`);
	recordProjectInfo("ch:104", block(`summary: ${long}`, ...lines, "next: 다음", "blocked: 막힘"));
	const ctx = projectInfoContext("ch:104");
	expect(ctx.length).toBeGreaterThan(900);
	expect(ctx.length).toBeLessThan(1700);
});

test("a blocked line is said on day 3 and every 7th day, not in between, and a project with nothing blocked says nothing", () => {
	const DAY = 24 * 3600_000, at = Date.parse("2026-11-29T08:00:00+09:00");
	const info = (daysAgo: number, blocked: string[]) => ({ decided: [], next: [], blocked, results: [], files: [], prefs: [], updated: new Date(at - daysAgo * DAY - 3600_000).toISOString() });
	const told = (daysAgo: number) => stalledBlocked(at, { "ch:1": info(daysAgo, ["LINE-A", "LINE-B"]), "ch:2": info(daysAgo, []) });
	expect(told(3)).toEqual([{ key: "ch:1", line: "LINE-A", days: 3 }, { key: "ch:1", line: "LINE-B", days: 3 }]);
	expect([0, 1, 2, 4, 5, 6, 8, 13, 15].flatMap(told)).toEqual([]);
	expect([7, 14, 21].map(d => told(d).length)).toEqual([2, 2, 2]);
});

test("forbid_write and allow_write preserve URLs, sheet IDs, and path patterns without scrubDecisionLine stripping them", () => {
	const homePath = ["", "Users", "alice", "docs", "prod", "**"].join("/");
	const allowPath = ["", "Users", "alice", "docs", "prod", "drafts", "**"].join("/");
	const i = mergeProjectInfo(
		undefined,
		[
			`forbid_write: https://docs.example.com/spreadsheets/d/1SheetIdProd999`,
			`forbid_write: ${homePath}`,
			`forbid_write: 1SheetIdProd999`,
			`allow_write: ${allowPath}`,
			`verify: bun verify.ts`,
		].join("\n"),
		"t1",
	);
	expect(i.forbid_write).toEqual([
		"https://docs.example.com/spreadsheets/d/1SheetIdProd999",
		homePath,
		"1SheetIdProd999",
	]);
	expect(i.allow_write).toEqual([allowPath]);
	expect(i.verify).toBe("bun verify.ts");

	// drop removes a guard entry without touching others
	const afterDrop = mergeProjectInfo(i, "drop: forbid_write: 1SheetIdProd999", "t2");
	expect(afterDrop.forbid_write).toEqual([
		"https://docs.example.com/spreadsheets/d/1SheetIdProd999",
		homePath,
	]);

	// recorded guards appear in projectInfoContext
	recordProjectInfo("ch:109", block("forbid_write: SHEET_LOCKED_1", "allow_write: /tmp/drafts/**"));
	const ctx = projectInfoContext("ch:109");
	expect(ctx).toContain("forbid_write: SHEET_LOCKED_1");
	expect(ctx).toContain("allow_write: /tmp/drafts/**");
	removeProjectInfo("ch:109");
});

test("clearProjectBlocked removes a single blocked line or all blockers and stops stalledBlocked from reporting it", async () => {
	const { clearProjectBlocked, loadProjectInfo } = await import("./projectinfo.ts");
	const key = "ch:clear-blocked-test";
	recordProjectInfo(key, block("blocked: LINE-1", "blocked: LINE-2"), "2026-10-01T00:00:00.000Z");
	expect(clearProjectBlocked(key, "LINE-1", "2026-11-29T08:00:00.000Z")).toBe(true);
	expect(loadProjectInfo()[key]?.blocked).toEqual(["LINE-2"]);
	expect(clearProjectBlocked(key, "NO-SUCH-LINE")).toBe(false);
	expect(clearProjectBlocked(key, undefined, "2026-11-29T08:00:00.000Z")).toBe(true);
	expect(loadProjectInfo()[key]?.blocked).toEqual([]);
	expect(stalledBlocked(Date.parse("2026-12-20T08:00:00.000Z"), loadProjectInfo()).filter(s => s.key === key)).toEqual([]);
	removeProjectInfo(key);
});
