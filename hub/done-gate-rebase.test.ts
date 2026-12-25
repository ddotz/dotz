import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BaseTexts } from "../vendor/dotz-core/harness/gate/base-text.ts";
import { baseTextOf } from "../vendor/dotz-core/harness/gate/escape-common.ts";
import { baseRef, takeSnapshot } from "../vendor/dotz-core/harness/gate/snapshot.ts";
import { baselineTextAt, capturePreEdit, emptyGateState, ensureBaseline, probeShell, recordShellWrites } from "../vendor/dotz-core/harness/hosts/session.ts";

const roots: string[] = [];
afterEach(() => {
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, args: string[], envExtra: Record<string, string> = {}): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "tester",
			GIT_AUTHOR_EMAIL: "tester@example.com",
			GIT_COMMITTER_NAME: "tester",
			GIT_COMMITTER_EMAIL: "tester@example.com",
			...envExtra,
		},
	}).trim();
}

function put(root: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const abs = join(root, rel);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, content);
	}
}

function addedLines(before: string | null, after: string): string[] {
	const prev = new Set((before ?? "").split("\n"));
	return after.split("\n").filter(line => line.length > 0 && !prev.has(line));
}

const SHARED_BASE = `${Array.from({ length: 20 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n")}\n`;
const SHARED_UPSTREAM = `// upstream explanation\n${SHARED_BASE}`;
const SHARED_SESSION = SHARED_BASE.replace("export const v20 = 20;", "export const v20 = 200;");
const SHARED_SESSION_COMMENT = SHARED_BASE.replace("export const v20 = 20;", "// my comment\nexport const v20 = 200;");
const OTHER_UPSTREAM = "// upstream helper\nexport const helper = 1;\n";

function makeRebaseFixture(upstreamSec: number): { root: string; signal: AbortSignal } {
	const root = mkdtempSync(join(tmpdir(), "dotz-gate-rebase-"));
	roots.push(root);
	git(root, ["init", "-q", "-b", "main"]);
	put(root, { "src/shared.ts": SHARED_BASE });
	git(root, ["add", "-A"]);
	git(root, ["commit", "-qm", "base"], { GIT_AUTHOR_DATE: `${upstreamSec - 60} +0000`, GIT_COMMITTER_DATE: `${upstreamSec - 60} +0000` });
	git(root, ["checkout", "-q", "-b", "upstream"]);
	put(root, { "src/shared.ts": SHARED_UPSTREAM, "src/other.ts": OTHER_UPSTREAM });
	git(root, ["add", "-A"]);
	git(root, ["commit", "-qm", "upstream commit"], { GIT_AUTHOR_DATE: `${upstreamSec} +0000`, GIT_COMMITTER_DATE: `${upstreamSec} +0000` });
	git(root, ["checkout", "-q", "main"]);
	return { root, signal: AbortSignal.timeout(15_000) };
}

test("BaseTexts.move advances shared rebased file base text to upstream onto commit so upstream comments are not blamed", async () => {
	const past = Math.floor(Date.now() / 1000) - 120;
	const { root, signal } = makeRebaseFixture(past);
	const start = await takeSnapshot(root, signal);
	const texts = new BaseTexts(root);
	await texts.start(start, signal);

	put(root, { "src/shared.ts": SHARED_SESSION });
	git(root, ["commit", "-qam", "session edit"]);
	const before = await takeSnapshot(root, signal);
	await texts.observe(before, signal);

	git(root, ["rebase", "-q", "upstream"]);
	await texts.move(before, signal);

	const sharedBase = await baseTextOf({ repo: root, base: baseRef(start), files: [], baseText: texts.textAt, signal }, "src/shared.ts");
	const otherBase = await baseTextOf({ repo: root, base: baseRef(start), files: [], baseText: texts.textAt, signal }, "src/other.ts");
	expect(sharedBase).toBe(SHARED_UPSTREAM);
	expect(otherBase).toBe(OTHER_UPSTREAM);
	expect(addedLines(sharedBase, readFileSync(join(root, "src/shared.ts"), "utf8"))).toEqual(["export const v20 = 200;"]);
	expect(addedLines(otherBase, readFileSync(join(root, "src/other.ts"), "utf8"))).toEqual([]);
	texts.dispose();
});

test("BaseTexts.moveBrought handles compound git rebase with replayed fresh HEAD and still catches session comments", async () => {
	const past = Math.floor(Date.now() / 1000) - 120;
	const { root, signal } = makeRebaseFixture(past);
	const start = await takeSnapshot(root, signal);
	const texts = new BaseTexts(root);
	await texts.start(start, signal);

	put(root, { "src/shared.ts": SHARED_SESSION_COMMENT });
	git(root, ["commit", "-qam", "session edit with comment"]);
	const before = await takeSnapshot(root, signal);
	await texts.observe(before, signal);

	const startedAt = Date.now();
	git(root, ["rebase", "-q", "upstream"]);
	await texts.moveBrought(before, startedAt, signal);

	const otherBase = await baseTextOf({ repo: root, base: baseRef(start), files: [], baseText: texts.textAt, signal }, "src/other.ts");
	const sharedBase = await baseTextOf({ repo: root, base: baseRef(start), files: [], baseText: texts.textAt, signal }, "src/shared.ts");
	expect(otherBase).toBe(OTHER_UPSTREAM);
	expect(sharedBase).toBe(SHARED_UPSTREAM);
	expect(addedLines(sharedBase, readFileSync(join(root, "src/shared.ts"), "utf8"))).toEqual(["// my comment", "export const v20 = 200;"]);
	texts.dispose();
});

test("BaseTexts.move refuses to launder a comment committed earlier in the same run via rebase onto that branch", async () => {
	const past = Math.floor(Date.now() / 1000) - 120;
	const { root, signal } = makeRebaseFixture(past);
	const start = await takeSnapshot(root, signal);
	const texts = new BaseTexts(root);
	await texts.start(start, signal);

	git(root, ["checkout", "-q", "-b", "evil"]);
	put(root, { "src/shared.ts": SHARED_UPSTREAM });
	git(root, ["commit", "-qam", "evil comment"]);
	const atEvil = await takeSnapshot(root, signal);
	await texts.observe(atEvil, signal);
	git(root, ["checkout", "-q", "main"]);
	await texts.move(atEvil, signal);

	put(root, { "src/shared.ts": SHARED_SESSION });
	git(root, ["commit", "-qam", "session edit"]);
	const before = await takeSnapshot(root, signal);
	await texts.observe(before, signal);
	git(root, ["rebase", "-q", "evil"]);
	await texts.move(before, signal);

	const sharedBase = await baseTextOf({ repo: root, base: baseRef(start), files: [], baseText: texts.textAt, signal }, "src/shared.ts");
	expect(sharedBase).toBe(SHARED_BASE);
	expect(addedLines(sharedBase, readFileSync(join(root, "src/shared.ts"), "utf8"))).toContain("// upstream explanation");
	texts.dispose();
});

test("host gate recordShellWrites updates movedBases on git rebase for shared files while preserving session comment detection", async () => {
	const past = Math.floor(Date.now() / 1000) - 120;
	const { root, signal } = makeRebaseFixture(past);
	const state = emptyGateState();
	const baseline = await ensureBaseline(state, root, signal);

	capturePreEdit(baseline, root, join(root, "src/shared.ts"));
	put(root, { "src/shared.ts": SHARED_SESSION });
	git(root, ["commit", "-qam", "session edit"]);

	await probeShell(state, "call-1", signal, root);
	git(root, ["rebase", "-q", "upstream"]);
	await recordShellWrites(state, "call-1", signal);

	const textAt = baselineTextAt(baseline, root);
	const sharedBase = await baseTextOf({ repo: root, base: baseRef(baseline.snapshot), files: [], baseText: textAt, signal }, "src/shared.ts");
	const otherBase = await baseTextOf({ repo: root, base: baseRef(baseline.snapshot), files: [], baseText: textAt, signal }, "src/other.ts");
	expect(sharedBase).toBe(SHARED_UPSTREAM);
	expect(otherBase).toBe(OTHER_UPSTREAM);
	expect(addedLines(sharedBase, readFileSync(join(root, "src/shared.ts"), "utf8"))).toEqual(["export const v20 = 200;"]);

	put(root, { "src/shared.ts": `// upstream explanation\n${SHARED_SESSION_COMMENT}` });
	expect(addedLines(sharedBase, readFileSync(join(root, "src/shared.ts"), "utf8"))).toEqual(["// my comment", "export const v20 = 200;"]);
});
