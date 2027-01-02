import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { paths } from "./config.ts";
import { DOTZ_ENGINEERING_NOTE, footer } from "./lanefooter.ts";
import type { Lane } from "./lanestate.ts";
import { recordProjectInfo, removeProjectInfo } from "./projectinfo.ts";

const PROJECT_KEY = "ch:777888";
const origOwner = existsSync(paths.owner) ? readFileSync(paths.owner, "utf8") : undefined;

afterEach(() => {
	removeProjectInfo(PROJECT_KEY);
	if (origOwner === undefined) rmSync(paths.owner, { force: true });
	else writeFileSync(paths.owner, origOwner);
});

const makeLane = (overrides: Partial<Lane> = {}): Lane => ({
	name: "proj-lane",
	cwd: "/tmp/repo",
	model: "anthropic/claude-sonnet-4-6",
	status: "idle",
	startedAt: "2026-12-14T00:00:00Z",
	reports: 0,
	lastText: "",
	ctx: { compaction: { state: "idle" } } as Lane["ctx"],
	...overrides,
});

test("project-homed lane footer injects parent project prefs, decisions and core owner invariants within 700 chars", () => {
	mkdirSync(dirname(paths.owner), { recursive: true });
	writeFileSync(paths.owner, "# Owner\n\n## 핵심 불변 규칙\n- 절대 테스트 스킵 금지\n- 한국어 해요체 사용\n\n## 최근 동향\n- 어제 새 서버 설치\n");
	recordProjectInfo(PROJECT_KEY, "ok\n<project-info>\npref: 결과는 표로 먼저 보여줘\ndecided: API 응답은 JSON으로 통일\n</project-info>");

	const plain = footer(makeLane());
	const homed = footer(makeLane({ home: PROJECT_KEY }));

	expect(plain).not.toContain("Project preferences:");
	expect(homed).toContain("Project preferences: 결과는 표로 먼저 보여줘");
	expect(homed).toContain("Project decisions: API 응답은 JSON으로 통일");
	expect(homed).toContain("Owner invariants:");
	expect(homed).toContain("절대 테스트 스킵 금지");
	expect(homed).not.toContain("어제 새 서버 설치");

	const extraLen = homed.length - plain.length;
	expect(extraLen).toBeLessThanOrEqual(710);
});

test("project-homed lane context stays strictly bounded even with huge prefs, decisions and owner invariants", () => {
	mkdirSync(dirname(paths.owner), { recursive: true });
	const manyCore = Array.from({ length: 30 }, (_, i) => `- 핵심 규칙 ${i} ${"규칙내용".repeat(15)}`).join("\n");
	writeFileSync(paths.owner, `# Owner\n\n## 핵심 불변 규칙\n${manyCore}\n\n## 최근 동향\n- 최근 항목\n`);
	const manyPrefs = Array.from({ length: 12 }, (_, i) => `pref: 선호 ${i} ${"선호내용".repeat(20)}`);
	const manyDecided = Array.from({ length: 12 }, (_, i) => `decided: 결정 ${i} ${"결정내용".repeat(20)}`);
	recordProjectInfo(PROJECT_KEY, `ok\n<project-info>\n${[...manyPrefs, ...manyDecided].join("\n")}\n</project-info>`);

	const plain = footer(makeLane());
	const homed = footer(makeLane({ from: PROJECT_KEY }));
	expect(homed.length - plain.length).toBeLessThanOrEqual(710);
});

test("dotz repo lane footer includes concise engineering principles while non-dotz repos add zero bytes", () => {
	const root = mkdtempSync(join(tmpdir(), "lanefooter-dotz-"));
	try {
		const dotzDir = join(root, "dotz-repo");
		const otherDir = join(root, "other-repo");
		mkdirSync(join(dotzDir, "hub"), { recursive: true });
		mkdirSync(otherDir, { recursive: true });
		writeFileSync(join(dotzDir, "package.json"), JSON.stringify({ name: "dotz" }));
		writeFileSync(join(dotzDir, "hub", "public-scrub.ts"), "export {};\n");
		writeFileSync(join(otherDir, "package.json"), JSON.stringify({ name: "other" }));
		execFileSync("git", ["init", "-q"], { cwd: dotzDir });
		execFileSync("git", ["init", "-q"], { cwd: otherDir });

		const otherFooter = footer(makeLane({ cwd: otherDir }));
		const dotzFooter = footer(makeLane({ cwd: dotzDir }));
		expect(otherFooter).not.toContain("docs/engineering-standards.md");
		expect(dotzFooter).toContain(DOTZ_ENGINEERING_NOTE);
		expect(Buffer.byteLength(dotzFooter) - Buffer.byteLength(otherFooter)).toBe(Buffer.byteLength(`\n\n${DOTZ_ENGINEERING_NOTE}`));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
