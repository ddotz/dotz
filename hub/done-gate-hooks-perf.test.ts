import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneOldStateFiles } from "../vendor/dotz-core/adapters/agy/hooks/lib/state.ts";
import { readTranscriptSummary, readTranscriptTail } from "../vendor/dotz-core/adapters/agy/hooks/lib/transcript.ts";
import { pinnedScript } from "../vendor/dotz-core/harness/gate/report.ts";
import { takeSnapshot } from "../vendor/dotz-core/harness/gate/snapshot.ts";
import { failureStreak } from "../vendor/dotz-core/harness/guard/loops.ts";
import { machineRuleProblem } from "../vendor/dotz-core/harness/guard/machine-rules.ts";
import { isReadOnlyShell } from "../vendor/dotz-core/harness/hosts/readonly.ts";
import { cachedGitRoot, emptyGateState, ensureBaseline, isReadOnlyShell as sessionIsReadOnlyShell, probeShell, recordShellWrites } from "../vendor/dotz-core/harness/hosts/session.ts";
import { noticeLanguage, replyLanguage } from "../vendor/dotz-core/harness/notice.ts";

const AGY_HOOKS = join(import.meta.dir, "..", "vendor", "dotz-core", "adapters", "agy");
const GIT_ENV = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "tester",
	GIT_AUTHOR_EMAIL: "tester@example.com",
	GIT_COMMITTER_NAME: "tester",
	GIT_COMMITTER_EMAIL: "tester@example.com",
};

const roots: string[] = [];
afterEach(() => {
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	roots.push(dir);
	return dir;
}

function initRepo(dir: string, files: Record<string, string> = { "app.ts": "export const value = 1;\n" }): string {
	mkdirSync(dir, { recursive: true });
	for (const [rel, content] of Object.entries(files)) writeFileSync(join(dir, rel), content);
	execFileSync("git", ["-C", dir, "init", "-q"], { env: GIT_ENV });
	execFileSync("git", ["-C", dir, "add", "-A"], { env: GIT_ENV });
	execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"], { env: GIT_ENV });
	return realpathSync(dir);
}

async function runAgyHook(scriptName: string, payload: Record<string, unknown>, envExtra: Record<string, string | undefined>): Promise<Record<string, unknown>> {
	const env: Record<string, string | undefined> = { ...process.env, ...envExtra };
	const proc = Bun.spawn([process.execPath, join(AGY_HOOKS, "hooks", scriptName)], {
		stdin: new Blob([JSON.stringify(payload)]),
		stdout: "pipe",
		stderr: "pipe",
		env,
	});
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`${scriptName} exited ${code}: ${err}`);
	return JSON.parse(out) as Record<string, unknown>;
}

test("pinnedScript, noticeLanguage, replyLanguage, and machineRuleProblem accept explicit rulesDir", () => {
	const dir = makeDir("dotz-rules-dir-");
	writeFileSync(join(dir, "machine-rules.json"), JSON.stringify({ bunOnly: true, noChrome: false, noticeLanguage: "ko", replyLanguage: "ko" }));
	expect(noticeLanguage(dir)).toBe("ko");
	expect(replyLanguage(dir)).toBe("ko");
	expect(pinnedScript(dir)).toBe("hangul");
	expect(machineRuleProblem("npm install foo", dir)).toContain("bun");
	expect(machineRuleProblem("bun install foo", dir)).toBeUndefined();

	const emptyDir = makeDir("dotz-rules-empty-");
	expect(noticeLanguage(emptyDir)).toBe("en");
	expect(replyLanguage(emptyDir)).toBeUndefined();
	expect(pinnedScript(emptyDir)).toBeUndefined();
	expect(machineRuleProblem("npm install foo", emptyDir)).toBeUndefined();
});

test("failureStreak ignores search no-match exit 1 for rg/grep/git grep while still blocking real errors", () => {
	const misses = [
		{ command: "rg foo src/", exitCode: 1, firstErrorLine: "" },
		{ command: "rg bar src/", exitCode: 1, firstErrorLine: "exit code 1" },
		{ command: "rg baz src/", exitCode: 1, firstErrorLine: "Command exited with exit status 1" },
	];
	expect(failureStreak(misses, "rg qux src/")).toEqual({});

	const gitGrepMisses = [
		{ command: "git grep foo", exitCode: 1, firstErrorLine: "" },
		{ command: "git grep bar", exitCode: 1, firstErrorLine: "" },
		{ command: "git grep baz", exitCode: 1, firstErrorLine: "" },
	];
	expect(failureStreak(gitGrepMisses, "git grep qux")).toEqual({});

	const realErrors = [
		{ command: "rg --bad-flag foo", exitCode: 2, firstErrorLine: "rg: unrecognized flag --bad-flag" },
		{ command: "rg --bad-flag bar", exitCode: 2, firstErrorLine: "rg: unrecognized flag --bad-flag" },
		{ command: "rg --bad-flag baz", exitCode: 2, firstErrorLine: "rg: unrecognized flag --bad-flag" },
	];
	expect(failureStreak(realErrors, "rg --bad-flag qux").block).toBeDefined();
});

test("isReadOnlyShell is exposed from readonly.ts and session.ts and fails closed on mutations", () => {
	expect(sessionIsReadOnlyShell).toBe(isReadOnlyShell);
	expect(isReadOnlyShell("git status && rg foo src/ | head -n 5")).toBe(true);
	expect(isReadOnlyShell("cat app.ts 2>/dev/null")).toBe(true);
	expect(isReadOnlyShell("git commit -m test")).toBe(false);
	expect(isReadOnlyShell("rg --pre=sh foo")).toBe(false);
	expect(isReadOnlyShell("echo hi > out.txt")).toBe(false);
	expect(isReadOnlyShell("find . -delete")).toBe(false);
});

test("takeSnapshot caches unchanged dirty file hashes via dirtyStats and detects edits", async () => {
	const repo = initRepo(join(makeDir("dotz-snap-cache-"), "repo"));
	const signal = AbortSignal.timeout(15_000);
	const file = join(repo, "app.ts");
	writeFileSync(file, "export const value = 2;\n");
	const snap1 = await takeSnapshot(repo, signal);
	expect(snap1.dirtyStats?.["app.ts"]).toBeDefined();
	const snap2 = await takeSnapshot(repo, signal, snap1);
	expect(snap2.dirty["app.ts"]).toBe(snap1.dirty["app.ts"]);
	writeFileSync(file, "export const value = 3;\n");
	const snap3 = await takeSnapshot(repo, signal, snap2);
	expect(snap3.dirty["app.ts"]).not.toBe(snap2.dirty["app.ts"]);
});

test("probeShell narrows targets, caps stored probes at 8, cachedGitRoot detects nested repos, and recordShellWrites inspects in parallel", async () => {
	const root = makeDir("dotz-multi-repo-");
	const repoA = initRepo(join(root, "a"));
	const repoB = initRepo(join(root, "b"));
	const state = emptyGateState();
	const signal = AbortSignal.timeout(15_000);
	await ensureBaseline(state, repoA, signal);
	await ensureBaseline(state, repoB, signal);

	expect(cachedGitRoot(state.baselines, join(repoA, "app.ts"))).toBe(repoA);
	const nested = join(repoA, "nested");
	mkdirSync(join(nested, ".git"), { recursive: true });
	expect(cachedGitRoot(state.baselines, join(nested, "sub.ts"))).toBeUndefined();

	await probeShell(state, "only-a", signal, { cwd: repoA, command: "bun test" });
	expect(Object.keys(state.shellProbes["only-a"])).toEqual([repoA]);

	await probeShell(state, "both", signal, { cwd: repoA, command: `cd ${repoB} && bun test` });
	expect(Object.keys(state.shellProbes["both"]).sort()).toEqual([repoA, repoB].sort());
	writeFileSync(join(repoA, "app.ts"), "export const value = 10;\n");
	writeFileSync(join(repoB, "app.ts"), "export const value = 20;\n");
	expect(await recordShellWrites(state, "both", signal)).toEqual([]);
	expect(state.baselines[repoA].bashWrote).toContain("app.ts");
	expect(state.baselines[repoB].bashWrote).toContain("app.ts");

	for (let i = 0; i < 10; i++) {
		await probeShell(state, `cap-${i}`, signal, { cwd: repoA, command: "bun test" });
	}
	expect(Object.keys(state.shellProbes).length).toBeLessThanOrEqual(8);
	expect(Object.keys(state.shellProbeAt).length).toBeLessThanOrEqual(8);
});

test("agy hooks.json PostToolUse matcher skips mcp_dotz_* tools while keeping other MCP and edit tools", () => {
	const raw = JSON.parse(readFileSync(join(AGY_HOOKS, "hooks.json"), "utf8")) as Record<string, { PostToolUse: Array<{ matcher: string }> }>;
	const matcher = new RegExp(`^(?:${raw["dotz-core"].PostToolUse[0].matcher})$`);
	expect(matcher.test("mcp_dotz_dotz_search")).toBe(false);
	expect(matcher.test("mcp_dotz_dotz_find")).toBe(false);
	expect(matcher.test("mcp_dotz_dotz_recall")).toBe(false);
	expect(matcher.test("mcp_dotz_dotz_lane")).toBe(false);
	expect(matcher.test("mcp_other_run")).toBe(true);
	expect(matcher.test("mcp_dot_tool")).toBe(true);
	expect(matcher.test("browser_click")).toBe(true);
	expect(matcher.test("run_command")).toBe(true);
	expect(matcher.test("edit_file")).toBe(true);
});

test("readTranscriptTail and readTranscriptSummary read large transcripts from tail and resolve truncated full entries", () => {
	const dir = makeDir("dotz-transcript-");
	const transcript = join(dir, "transcript.jsonl");
	const fullTranscript = join(dir, "transcript_full.jsonl");
	const filler = JSON.stringify({ step_index: 1, type: "TOOL_RESULT", content: "x".repeat(16 * 1024) });
	const largeReply = `최종 답변: ${"가".repeat(25 * 1024)}`;
	const userStep = JSON.stringify({ step_index: 90, type: "USER_INPUT", source: "USER_EXPLICIT", content: "한국어로 요약해 주세요." });
	const truncatedReply = JSON.stringify({ step_index: 91, type: "PLANNER_RESPONSE", content: "최종 답변: ...", truncated_fields: ["content"] });
	const fullReply = JSON.stringify({ step_index: 91, type: "PLANNER_RESPONSE", content: largeReply });

	writeFileSync(transcript, `${Array.from({ length: 10 }, () => filler).join("\n")}\n${userStep}\n${truncatedReply}\n`);
	writeFileSync(fullTranscript, `${Array.from({ length: 10 }, () => filler).join("\n")}\n${userStep}\n${fullReply}\n`);

	expect(readTranscriptTail(transcript)).toBe(truncatedReply);
	expect(readTranscriptTail(fullTranscript)).toBe(fullReply);
	const summary = readTranscriptSummary(transcript);
	expect(summary.turnKey).toBe("90");
	expect(summary.userScript).toBe("hangul");
	expect(summary.lastReply).toBe(largeReply);
});

test("pruneOldStateFiles removes closed state and orphans older than 7 days, keeps open/recent state, and rate-limits daily", () => {
	const dir = makeDir("dotz-prune-");
	const now = statSync(dir).mtimeMs;
	const oldTime = new Date(now - 9 * 24 * 60 * 60 * 1000);
	const recentTime = new Date(now - 2 * 24 * 60 * 60 * 1000);

	const oldClosed = join(dir, "old-closed.json");
	const oldClosedTexts = join(dir, "old-closed.texts.json");
	const oldOpen = join(dir, "old-open.json");
	const recentClosed = join(dir, "recent.json");
	const orphanTexts = join(dir, "orphan.texts.json");

	writeFileSync(oldClosed, JSON.stringify({ version: 2, closed: true }));
	writeFileSync(oldClosedTexts, "{}");
	writeFileSync(oldOpen, JSON.stringify({ version: 2, closed: false }));
	writeFileSync(recentClosed, JSON.stringify({ version: 2, closed: true }));
	writeFileSync(orphanTexts, "{}");

	for (const f of [oldClosed, oldClosedTexts, oldOpen, orphanTexts]) utimesSync(f, oldTime, oldTime);
	utimesSync(recentClosed, recentTime, recentTime);

	expect(pruneOldStateFiles(dir, now)).toBe(3);
	expect(existsSync(oldClosed)).toBe(false);
	expect(existsSync(oldClosedTexts)).toBe(false);
	expect(existsSync(orphanTexts)).toBe(false);
	expect(existsSync(oldOpen)).toBe(true);
	expect(existsSync(recentClosed)).toBe(true);

	const secondOld = join(dir, "second-old.json");
	writeFileSync(secondOld, JSON.stringify({ version: 2, closed: true }));
	utimesSync(secondOld, oldTime, oldTime);
	expect(pruneOldStateFiles(dir, now + 60_000)).toBe(0);
	expect(existsSync(secondOld)).toBe(true);
});

test("agy hooks skip DONE_GATE_DISABLED, skip read-only PostToolUse, respect pinnedScript, and preserve inDotz bypass", async () => {
	const root = makeDir("dotz-agy-e2e-");
	const repo = initRepo(join(root, "repo"));
	const pluginData = join(root, "plugin-data");
	const rulesHome = join(root, "rules-home");
	mkdirSync(join(rulesHome, "harness"), { recursive: true });
	writeFileSync(join(rulesHome, "harness", "machine-rules.json"), JSON.stringify({ bunOnly: false, noChrome: false, replyLanguage: "ko" }));
	const transcript = join(root, "transcript.jsonl");
	writeFileSync(
		transcript,
		`${JSON.stringify({ step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Please investigate the configuration and summarize everything clearly." })}\n${JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", content: "설정을 확인하고 변경 결과를 정리했습니다." })}\n`,
	);

	const baseEnv = {
		PLUGIN_DATA: pluginData,
		HARNESS_AGENT_HOME: rulesHome,
		DOTZ_RUNTIME: undefined,
		DOTZ_LANE: undefined,
		DOTZ_CONV: undefined,
		DOTZ_DIR: undefined,
		DONE_GATE_DISABLED: undefined,
	};

	expect(
		await runAgyHook(
			"post-tool-use.ts",
			{ conversationId: "ro-conv", cwd: repo, toolCall: { id: "c1", name: "run_command", args: { CommandLine: "git status" } } },
			baseEnv,
		),
	).toEqual({});
	expect(existsSync(join(pluginData, "state", "ro-conv.json"))).toBe(false);

	expect(
		await runAgyHook(
			"stop.ts",
			{ conversationId: "disabled-conv", cwd: repo, transcriptPath: transcript, terminationReason: "NO_TOOL_CALL" },
			{ ...baseEnv, DONE_GATE_DISABLED: "1" },
		),
	).toEqual({});
	expect(existsSync(join(pluginData, "state", "disabled-conv.json"))).toBe(false);

	expect(
		await runAgyHook(
			"stop.ts",
			{ conversationId: "pinned-ko-conv", cwd: repo, transcriptPath: transcript, terminationReason: "NO_TOOL_CALL" },
			baseEnv,
		),
	).toEqual({});

	expect(
		await runAgyHook(
			"stop.ts",
			{ conversationId: "dotz-bypass-conv", cwd: repo, transcriptPath: transcript, terminationReason: "NO_TOOL_CALL" },
			{ ...baseEnv, DOTZ_RUNTIME: "agy", DOTZ_LANE: undefined },
		),
	).toEqual({});
	expect(existsSync(join(pluginData, "state", "dotz-bypass-conv.json"))).toBe(false);
});
