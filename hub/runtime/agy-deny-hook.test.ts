import { expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedAgyModels } from "../agy-usage.ts";
import { cfg, DATA_DIR } from "../config.ts";
import * as providers from "../providers.ts";
import { workerRoutesOf } from "../worker-routes.ts";
import { agyDenyReason } from "./agy-deny-hook.ts";
import { AGY_ORCHESTRATOR_ASYNC, AGY_TOOL_HYGIENE, installPlugin, WORKER_AGENT, WORKER_AGENT_MD } from "./agy-launch.ts";
import { agySubagentModelLabel, agyWorkerRoutePlan } from "./agy-routes.ts";
import { AGY_SUBAGENT_CTX_HARD_TOKENS, AGY_SUBAGENT_CTX_WARN_TOKENS, pollSubagentTranscript, readDeltaLines, scanParentTranscript, type ParentSubState, type TrackedSubagent } from "./agy-subagents.ts";
import { AGY_SUBAGENT_TURN_HARD, AGY_SUBAGENT_TURN_WARN, countSubagentTurns } from "./agy-subagent-tail.ts";
import { BG_TASK_RE } from "./agy-updates.ts";

test("AGY_ORCHESTRATOR_ASYNC encodes the 4/5 tool-step, subagent model, and research-split delegation rules concisely", () => {
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("<=4 tool steps");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("5+ tool-step");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("bug investigations");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("without `[later]`");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("1-line plan");
	expect(AGY_ORCHESTRATOR_ASYNC).not.toContain('Model: "flash"');
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("never `flash_lite`/`flash`/`pro`");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("owner_message");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("<250K");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("dotz_lane");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("run_workflow");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("1-2 independent workers");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("3+ parallel fan-outs or join-all fan-outs");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain(`TypeName: "${WORKER_AGENT}"`);
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("Wave/multi-feature");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("~50t/<250K");
	expect(AGY_ORCHESTRATOR_ASYNC.length).toBeLessThanOrEqual(860);
});

test("installPlugin registers manage_subagents and explore tools in PreToolUse matcher while allowing non-subagent read_file", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-hooks-matcher-"));
	installPlugin(dir);
	const hooks = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8"))["dotz-deny"].PreToolUse[0];
	const tools = hooks.matcher.split("|");
	expect(tools).toEqual(expect.arrayContaining(["run_command", "invoke_subagent", "manage_subagents", "edit_file", "read_file", "search_web"]));

	const data = mkdtempSync(join(tmpdir(), "agy-hooks-sub-"));
	const runHook = async (toolCall: Record<string, unknown>, env: Record<string, string | undefined>, extra: Record<string, unknown> = {}) => {
		const merged: Record<string, string | undefined> = { ...process.env, DOTZ_DIR: data, ...env };
		if (env.DOTZ_LANE === undefined) delete merged.DOTZ_LANE;
		const p = Bun.spawn(["/bin/sh", "-c", hooks.hooks[0].command], {
			stdin: new Response(JSON.stringify({ hookEventName: "PreToolUse", cwd: data, toolCall, ...extra })),
			stdout: "pipe",
			env: merged,
		});
		return JSON.parse(await new Response(p.stdout).text());
	};

	expect(await runHook({ name: "manage_subagents", args: { Action: "list" } }, { DOTZ_AGY_HOOK: "1" })).toEqual({
		decision: "deny",
		reason: "서브에이전트가 끝나면 시스템이 자동으로 깨워 줍니다. list로 폴링하지 말고 [later]로 대기하거나 다른 작업을 이어가세요.",
	});
	expect(await runHook({ name: "manage_subagents", args: { Action: "kill", ConversationIds: ["c1"] } }, { DOTZ_AGY_HOOK: "1" })).toEqual({ decision: "allow" });
	expect(await runHook({ name: "manage_subagents", args: { Action: "list" } }, { DOTZ_AGY_HOOK: "" })).toEqual({ decision: "allow" });
	expect(await runHook({ name: "read_file", args: { Path: join(data, "a.ts") } }, { DOTZ_AGY_HOOK: "1" }, { conversationId: "root-1", rootConversationId: "root-1" })).toEqual({ decision: "allow" });
	expect(await runHook({ name: "search_web", args: { query: "dotz" } }, { DOTZ_AGY_HOOK: "1" }, { conversationId: "root-1", rootConversationId: "root-1" })).toEqual({ decision: "allow" });
});

test("agyDenyReason blocks manage_subagents list only in orchestrator and allows kill/kill_all and lanes", async () => {
	const data = mkdtempSync(join(tmpdir(), "agy-sub-poll-"));
	const expected = "서브에이전트가 끝나면 시스템이 자동으로 깨워 줍니다. list로 폴링하지 말고 [later]로 대기하거나 다른 작업을 이어가세요.";
	expect(await agyDenyReason({ name: "manage_subagents", args: { Action: "list" } }, data, data, "")).toBe(expected);
	expect(await agyDenyReason({ name: "manage_subagents", args: { action: "LIST" } }, data, data, undefined)).toBe(expected);
	expect(await agyDenyReason({ name: "manage_subagents", args: { Action: "kill", ConversationIds: ["c1"] } }, data, data, "")).toBeUndefined();
	expect(await agyDenyReason({ name: "manage_subagents", args: { Action: "kill_all" } }, data, data, "")).toBeUndefined();
	expect(await agyDenyReason({ name: "manage_subagents", args: { Action: "list" } }, data, data, "demo")).toBeUndefined();
});

test("agyDenyReason blocks standalone sleep and allows sleep in strings, comments, tests, and compound commands", async () => {
	const data = mkdtempSync(join(tmpdir(), "agy-sleep-"));
	for (const cmd of ["sleep 5", "sleep 30", "sleep 0.5", "sleep 2s", "sleep 1m", "  sleep 10\n", "/bin/sleep 5", "sleep infinity"]) {
		const reason = await agyDenyReason({ name: "run_command", args: { CommandLine: cmd } }, data, data, "");
		expect(reason, cmd).toContain("schedule");
	}
	for (const cmd of [
		'echo "sleep 5"',
		"# sleep 5",
		'bun test -t "sleep 10"',
		"bun -e 'const wait = \"sleep 10\"; console.log(wait)'",
		"server & sleep 1 && curl http://127.0.0.1:7420/health",
		"sleep 1 && echo ok",
		'git commit -m "avoid sleep 5"',
	]) {
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: cmd } }, data, data, ""), cmd).toBeUndefined();
	}
});

test("agyDenyReason blocks non-local curl without timeout and preserves loopback, bounded, and non-command curl", async () => {
	const data = mkdtempSync(join(tmpdir(), "agy-curl-"));
	for (const cmd of [
		"curl https://example.com",
		'curl -sS -L -H "Accept: application/json" "https://api.github.com/repos/a/b"',
		"curl -s https://example.com | jq .",
		"TOKEN=1 curl -s https://example.com",
		"cd /tmp && curl -s https://example.com",
		"curl -s http://127.0.0.1:7420/a && curl -s https://example.com/b",
		"curl -s https://localhost.evil.com/x",
		'curl -s "https://evil.com/?next=http://localhost:3000"',
		"curl -s -Xmethod https://example.com",
		"curl -s -Hfoo-m https://example.com",
		"curl --url https://example.com",
	]) {
		const reason = await agyDenyReason({ name: "run_command", args: { CommandLine: cmd } }, data, data, "");
		expect(reason, cmd).toContain("--max-time");
	}
	for (const cmd of [
		'curl -s -X POST -H "x-dotz-token: $(cat ~/.dotz/secrets/hub-token)" http://127.0.0.1:7420/api/gateway/restart',
		"curl -s http://localhost:3000/api",
		"curl -s https://localhost:8443/api",
		"curl -s http://[::1]:7420/health",
		'curl -s "http://127.0.0.1:${PORT}/api"',
		"curl -s http://localhost:7420/api > /tmp/out.json 2>&1",
		'curl -s http://localhost:7420 -H "Referer: https://example.com"',
		"curl -s --unix-socket /tmp/app.sock http://d/health",
		"curl --max-time 10 https://example.com",
		"curl --max-time=10 https://example.com",
		"curl -m 10 https://example.com",
		"curl -m10 https://example.com",
		"curl -sSm 15 https://example.com",
		"curl -sSm15 https://example.com | jq .",
		"curl --version",
		'echo "curl https://example.com"',
		"# curl https://example.com",
		'git commit -m "require curl --max-time"',
		"cat <<'EOF'\ncurl https://example.com\nEOF",
	]) {
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: cmd } }, data, data, ""), cmd).toBeUndefined();
	}
});

test("agyDenyReason redirects only simple standalone rg/grep/find/ls and allows pipelines, chains, redirections, subshells, and -exec", async () => {
	const data = mkdtempSync(join(tmpdir(), "agy-search-"));
	for (const cmd of ['rg "pattern" hub/', 'grep -rn "pattern" hub/', "LC_ALL=C grep foo bar.ts", "/usr/bin/grep foo bar.ts"]) {
		const reason = await agyDenyReason({ name: "run_command", args: { CommandLine: cmd } }, data, data, "");
		expect(reason, cmd).toContain("dotz_search");
	}
	for (const cmd of ["rg --files hub/", 'find hub -name "*.ts"', "ls -la hub/", "ls hub/"]) {
		const reason = await agyDenyReason({ name: "run_command", args: { CommandLine: cmd } }, data, data, "");
		expect(reason, cmd).toContain("dotz_find");
	}
	for (const cmd of [
		'rg "pattern" hub/ | head -n 5',
		"grep foo bar.ts && echo ok",
		"grep foo bar.ts || true",
		"ls hub/; echo done",
		"ls hub/ > /tmp/files.txt",
		'rg "pattern" $(echo hub)',
		'find . -name "*.tmp" -exec rm {} +',
		'find . -name "*.tmp" -delete',
		'find . -name "*.tmp" | xargs wc -l',
		"rg --version",
		"git ls-files",
		"git grep foo",
		'echo "rg foo hub/"',
	]) {
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: cmd } }, data, data, ""), cmd).toBeUndefined();
	}
});

test("RULES.md policy denies take precedence over agy tool hygiene hints", async () => {
	const data = mkdtempSync(join(tmpdir(), "agy-precedence-"));
	writeFileSync(data + "/RULES.md", "## Blocked commands\n- deny: curl\\s+.*forbidden\\.example | forbidden host\n");
	const reason = await agyDenyReason({ name: "run_command", args: { CommandLine: "curl https://forbidden.example/api" } }, data, data, "");
	expect(reason).toContain("forbidden host");
});

test("installPlugin writes dotz-worker subagent without disabling hooks or listing MCP tools", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-worker-agent-"));
	installPlugin(dir);
	const md = readFileSync(join(dir, "agents", `${WORKER_AGENT}.md`), "utf8");
	expect(md).toContain(`name: ${WORKER_AGENT}`);
	expect(md).toContain("subagent: true");
	expect(md).toContain("mainAgent: false");
	expect(md).not.toContain("inheritCustomizations: false");
	expect(md).not.toContain("mcp_dotz_");
	expect(md).toContain("~250K");
	expect(md).toContain("done-gate");
	expect(md).toContain("ONE concise final report");
});

test("agyDenyReason blocks flash_lite, flash, pro, and arbitrary non-inherit Model on invoke_subagent while allowing inherit or omitted", async () => {
	const data = mkdtempSync(join(tmpdir(), "agy-sub-model-"));
	for (const model of ["flash_lite", "flash", "pro", "PRO", "Flash", "gemini-4-neon-high"]) {
		const r1 = await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "Worker", Prompt: "x", Model: model } }, data, data, "");
		expect(r1, model).toContain("flash_lite/flash/pro");
		expect(r1, model).toContain("dotz_lane");
		const r2 = await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "Worker", Prompt: "x", model } }, data, data, "demo");
		expect(r2, `lane ${model}`).toContain("inherit");
	}
	for (const args of [
		{ TypeName: "dotz-worker", Role: "Worker", Prompt: "x" },
		{ TypeName: "dotz-worker", Role: "Worker", Prompt: "x", Model: "inherit" },
		{ TypeName: "dotz-worker", Role: "Worker", Prompt: "x", Model: "INHERIT" },
		{ TypeName: "dotz-worker", Role: "Worker", Prompt: "x", Model: "" },
		{ TypeName: "image-generator", Role: "Image", Prompt: "draw" },
	]) {
		expect(await agyDenyReason({ name: "invoke_subagent", args }, data, data, ""), JSON.stringify(args)).toBeUndefined();
	}

	// Dynamic worker routing: routed agy display labels in DOTZ_AGY_WORKER_MODELS are allowed, while abstract tiers and unrouted models remain blocked.
	const prev = process.env.DOTZ_AGY_WORKER_MODELS;
	process.env.DOTZ_AGY_WORKER_MODELS = JSON.stringify(["Gemini Helium (Medium)", "Gemini Helium (High)", "Gemini Neon (High)"]);
	try {
		expect(await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W", Prompt: "x", Model: "Gemini Helium (High)" } }, data, data, "demo")).toBeUndefined();
		expect(await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "research", Role: "R", Prompt: "x", Model: "Gemini Helium (Medium)" } }, data, data, "")).toBeUndefined();
		expect(await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W", Prompt: "x", Model: "flash" } }, data, data, "demo")).toContain("flash_lite/flash/pro");
		expect(await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W", Prompt: "x", Model: "Gemini Carbon (High)" } }, data, data, "demo")).toContain("허용된 워커 라우트");
	} finally {
		if (prev === undefined) delete process.env.DOTZ_AGY_WORKER_MODELS;
		else process.env.DOTZ_AGY_WORKER_MODELS = prev;
	}

	const catalog = [
		{ selector: "agy/gemini-4-neon", name: "Gemini Neon", provider: "agy", reasoning: true, thinking: ["low", "medium", "high", "xhigh"] },
		{ selector: "agy/gemini-helium", name: "Gemini Helium", provider: "agy", reasoning: true, thinking: ["low", "medium", "high", "xhigh"] },
		{ selector: "agy/gemini-lithium", name: "Gemini Lithium", provider: "agy", reasoning: true, thinking: ["medium", "high"] },
	];
	expect(agySubagentModelLabel("agy/gemini-helium:high", catalog)).toBe("Gemini Helium (High)");
	expect(agySubagentModelLabel("agy/gemini-lithium:high", catalog)).toBe("Gemini Lithium (High)");
	const plan = agyWorkerRoutePlan("lane", { model: "agy/gemini-4-neon:high", env: {}, lane: { name: "l1", dir: data, workerModel: "agy/gemini-helium:high", compactAt: 300_000, keepRecent: 30_000 } }, catalog);
	expect(plan?.standard).toBe("Gemini Helium (High)");
	expect(plan?.allowed).toContain("Gemini Helium (High)");
	expect(plan?.line).toContain("AGY worker routing (auto):");
	expect(plan?.line).not.toContain("quota=");
});

test("agyDenyReason allows standalone rg/grep/find/ls in subagents while keeping sleep, curl, and policy denies enforced", async () => {
	const data = mkdtempSync(join(tmpdir(), "agy-subagent-search-"));
	writeFileSync(data + "/RULES.md", "## Blocked commands\n- deny: rg\\s+.*secret-needle | blocked secret scan\n");
	for (const cmd of ['rg "pattern" hub/', 'grep -rn "pattern" hub/', 'find hub -name "*.ts"', "ls -la hub/"]) {
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: cmd } }, data, data, "", true), cmd).toBeUndefined();
	}
	expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "rg secret-needle hub/" } }, data, data, "", true)).toContain("blocked secret scan");
	expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "sleep 5" } }, data, data, "", true)).toContain("schedule");
	expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "curl https://example.com" } }, data, data, "", true)).toContain("--max-time");

	const dir = mkdtempSync(join(tmpdir(), "agy-subagent-hook-"));
	installPlugin(dir);
	const hooks = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8"))["dotz-deny"].PreToolUse[0];
	const runHook = async (payload: Record<string, unknown>) => {
		const p = Bun.spawn(["/bin/sh", "-c", hooks.hooks[0].command], {
			stdin: new Response(JSON.stringify({ hookEventName: "PreToolUse", cwd: data, ...payload })),
			stdout: "pipe",
			env: { ...process.env, DOTZ_DIR: data, DOTZ_AGY_HOOK: "1" },
		});
		return JSON.parse(await new Response(p.stdout).text());
	};
	expect(await runHook({ conversationId: "root-1", rootConversationId: "root-1", toolCall: { name: "run_command", args: { CommandLine: 'rg "foo" hub/' } } })).toMatchObject({ decision: "deny" });
	expect(await runHook({ conversationId: "sub-2", rootConversationId: "root-1", toolCall: { name: "run_command", args: { CommandLine: 'rg "foo" hub/' } } })).toEqual({ decision: "allow" });
	expect(await runHook({ conversationId: "sub-2", rootConversationId: "root-1", toolCall: { name: "run_command", args: { CommandLine: "sleep 5" } } })).toMatchObject({ decision: "deny" });
});

test("installPlugin registers manage_task and agyDenyReason blocks repeated manage_task status polling within 60s", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-hooks-task-"));
	installPlugin(dir);
	const hooks = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8"))["dotz-deny"].PreToolUse[0];
	expect(hooks.matcher.split("|")).toContain("manage_task");

	const data = mkdtempSync(join(tmpdir(), "agy-task-poll-"));
	const t0 = 1_700_000_000_000;
	expect(await agyDenyReason({ name: "manage_task", args: { Action: "status", TaskId: "t-1" } }, data, data, "", true, t0)).toBeUndefined();
	expect(await agyDenyReason({ name: "manage_task", args: { Action: "status", TaskId: "t-1" } }, data, data, "", true, t0 + 15_000)).toContain("manage_task status");
	expect(await agyDenyReason({ name: "manage_task", args: { Action: "status", TaskId: "t-2" } }, data, data, "", true, t0 + 20_000)).toBeUndefined();
	expect(await agyDenyReason({ name: "manage_task", args: { Action: "kill", TaskId: "t-1" } }, data, data, "", true, t0 + 25_000)).toBeUndefined();
	expect(await agyDenyReason({ name: "manage_task", args: { Action: "list" } }, data, data, "", true, t0 + 25_000)).toBeUndefined();
	expect(await agyDenyReason({ name: "manage_task", args: { Action: "status", TaskId: "t-1" } }, data, data, "", true, t0 + 61_000)).toBeUndefined();
});

test("agyDenyReason warns a subagent once at 260K, blocks new explore tools after warn, allows 260K-319K wrap-up, and hard-blocks at 320K+", async () => {
	const data = mkdtempSync(join(tmpdir(), "agy-sub-ctx-data-"));
	const geminiDir = mkdtempSync(join(tmpdir(), "agy-sub-ctx-gemini-"));
	const writeTx = (convId: string, lines: Record<string, unknown>[]) => {
		const dir = join(geminiDir, "antigravity-cli", "brain", convId, ".system_generated", "logs");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "transcript.jsonl"), `${lines.map(l => JSON.stringify(l)).join("\n")}\n`);
	};

	const prevWarn = process.env.DOTZ_AGY_SUBAGENT_CTX_WARN;
	const prevHard = process.env.DOTZ_AGY_SUBAGENT_CTX_HARD;
	delete process.env.DOTZ_AGY_SUBAGENT_CTX_WARN;
	delete process.env.DOTZ_AGY_SUBAGENT_CTX_HARD;
	try {
		expect(AGY_SUBAGENT_CTX_WARN_TOKENS).toBe(260_000);
		expect(AGY_SUBAGENT_CTX_HARD_TOKENS).toBe(320_000);

		const t0 = 1_700_000_000_000;
		writeTx("sub-under", [{ type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 200_000 }]);
		expect(
			await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0, { conversationId: "sub-under", geminiDir }),
		).toBeUndefined();
		expect(
			await agyDenyReason({ name: "read_file", args: { Path: join(data, "a.ts") } }, data, data, "", true, t0, { conversationId: "sub-under", geminiDir }),
		).toBeUndefined();
		expect(
			await agyDenyReason({ name: "search_web", args: { query: "dotz" } }, data, data, "", true, t0, { conversationId: "sub-under", geminiDir }),
		).toBeUndefined();

		writeTx("sub-over", [{ type: "PLANNER_RESPONSE", input_tokens: 15_000, cache_read_tokens: 260_000 }]);
		const first = await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0, { conversationId: "sub-over", geminiDir });
		expect(first).toContain("275K");
		expect(first).toContain("260K");
		expect(
			await agyDenyReason({ name: "read_file", args: { Path: join(data, "a.ts") } }, data, data, "", true, t0 + 500, { conversationId: "sub-over", geminiDir }),
		).toContain("경고 이후 신규 탐색");
		expect(
			await agyDenyReason({ name: "search_web", args: { query: "dotz" } }, data, data, "", true, t0 + 600, { conversationId: "sub-over", geminiDir }),
		).toContain("경고 이후 신규 탐색");
		expect(
			await agyDenyReason({ name: "read_file", args: { Path: join(data, "a.ts") } }, data, data, "", false, t0 + 700, { conversationId: "sub-over", geminiDir }),
		).toBeUndefined();
		expect(
			await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0 + 1000, { conversationId: "sub-over", geminiDir }),
		).toBeUndefined();
		expect(
			await agyDenyReason({ name: "edit_file", args: { Path: join(data, "a.ts") } }, data, data, "", true, t0 + 2000, { conversationId: "sub-over", geminiDir }),
		).toBeUndefined();

		writeTx("sub-over", [
			{ type: "PLANNER_RESPONSE", input_tokens: 15_000, cache_read_tokens: 260_000 },
			{ type: "PLANNER_RESPONSE", input_tokens: 15_000, cache_read_tokens: 290_000 },
		]);
		expect(
			await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0 + 2500, { conversationId: "sub-over", geminiDir }),
		).toBeUndefined();
		expect(
			await agyDenyReason({ name: "edit_file", args: { Path: join(data, "a.ts") } }, data, data, "", true, t0 + 2600, { conversationId: "sub-over", geminiDir }),
		).toBeUndefined();

		writeTx("sub-over", [
			{ type: "PLANNER_RESPONSE", input_tokens: 15_000, cache_read_tokens: 260_000 },
			{ type: "PLANNER_RESPONSE", input_tokens: 19_000, cache_read_tokens: 300_000 },
		]);
		expect(
			await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0 + 2700, { conversationId: "sub-over", geminiDir }),
		).toBeUndefined();
		expect(
			await agyDenyReason({ name: "edit_file", args: { Path: join(data, "a.ts") } }, data, data, "", true, t0 + 2800, { conversationId: "sub-over", geminiDir }),
		).toBeUndefined();

		writeTx("sub-over", [
			{ type: "PLANNER_RESPONSE", input_tokens: 15_000, cache_read_tokens: 260_000 },
			{ type: "PLANNER_RESPONSE", input_tokens: 20_000, cache_read_tokens: 300_000 },
		]);
		const hardAtBoundary = await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0 + 2900, {
			conversationId: "sub-over",
			geminiDir,
		});
		expect(hardAtBoundary).toContain("320K");
		expect(hardAtBoundary).toContain("강제 상한(320K)");

		writeTx("sub-over", [
			{ type: "PLANNER_RESPONSE", input_tokens: 15_000, cache_read_tokens: 260_000 },
			{ type: "PLANNER_RESPONSE", input_tokens: 25_000, cache_read_tokens: 300_000 },
		]);
		const hardCmd = await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0 + 3000, {
			conversationId: "sub-over",
			geminiDir,
		});
		expect(hardCmd).toContain("325K");
		expect(hardCmd).toContain("강제 상한(320K)");
		const hardEdit = await agyDenyReason({ name: "edit_file", args: { Path: join(data, "a.ts") } }, data, data, "", true, t0 + 4000, {
			conversationId: "sub-over",
			geminiDir,
		});
		expect(hardEdit).toContain("강제 상한(320K)");

		writeTx("sub-jump-hard", [{ type: "PLANNER_RESPONSE", input_tokens: 25_000, cache_read_tokens: 300_000 }]);
		const jumpHard = await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0 + 5000, {
			conversationId: "sub-jump-hard",
			geminiDir,
		});
		expect(jumpHard).toContain("325K");
		expect(jumpHard).toContain("강제 상한(320K)");

		writeTx("sub-read-burst", [
			{ type: "GENERIC", content: "x".repeat(530_000) },
			{ type: "PLANNER_RESPONSE", input_tokens: 20_000, cache_read_tokens: 255_000 },
		]);
		const readBurstWarn = await agyDenyReason({ name: "read_file", args: { Path: join(data, "big.ts") } }, data, data, "", true, t0 + 6000, {
			conversationId: "sub-read-burst",
			geminiDir,
		});
		expect(readBurstWarn).toContain("275K");
		expect(readBurstWarn).toContain("상한(260K)");
		expect(
			await agyDenyReason({ name: "read_file", args: { Path: join(data, "big2.ts") } }, data, data, "", true, t0 + 6100, {
				conversationId: "sub-read-burst",
				geminiDir,
			}),
		).toContain("경고 이후 신규 탐색");

		writeTx("sub-compacted", [
			{ type: "PLANNER_RESPONSE", input_tokens: 20_000, cache_read_tokens: 260_000 },
			{ type: "CHECKPOINT", input_tokens: 5_000, cache_read_tokens: 10_000 },
		]);
		expect(
			await agyDenyReason({ name: "edit_file", args: { Path: join(data, "b.ts") } }, data, data, "", true, t0, { conversationId: "sub-compacted", geminiDir }),
		).toBeUndefined();

		expect(
			await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", false, t0, { conversationId: "sub-over", geminiDir }),
		).toBeUndefined();
	} finally {
		if (prevWarn === undefined) delete process.env.DOTZ_AGY_SUBAGENT_CTX_WARN;
		else process.env.DOTZ_AGY_SUBAGENT_CTX_WARN = prevWarn;
		if (prevHard === undefined) delete process.env.DOTZ_AGY_SUBAGENT_CTX_HARD;
		else process.env.DOTZ_AGY_SUBAGENT_CTX_HARD = prevHard;
	}
});

test("agyDenyReason enforces subagent turn limits (60 warn + explore block, 85 hard) and counts only post-checkpoint PLANNER_RESPONSE steps", async () => {
	const data = mkdtempSync(join(tmpdir(), "agy-sub-turn-data-"));
	const geminiDir = mkdtempSync(join(tmpdir(), "agy-sub-turn-gemini-"));
	const txPath = (convId: string) => join(geminiDir, "antigravity-cli", "brain", convId, ".system_generated", "logs", "transcript.jsonl");
	const writeTx = (convId: string, lines: Record<string, unknown>[]) => {
		const file = txPath(convId);
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, `${lines.map(l => JSON.stringify(l)).join("\n")}\n`);
		return file;
	};
	const plannerLine = (i: number) => ({ step_index: i * 2 + 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 5_000, cache_read_tokens: 40_000 });
	const genericWithNoise = (i: number) => ({
		step_index: i * 2 + 2,
		source: "MODEL",
		type: "GENERIC",
		status: "DONE",
		content: `read_file output containing {"type":"PLANNER_RESPONSE"} and ${"a".repeat(200)}`,
	});

	const prevTurnWarn = process.env.DOTZ_AGY_SUBAGENT_TURN_WARN;
	const prevTurnHard = process.env.DOTZ_AGY_SUBAGENT_TURN_HARD;
	delete process.env.DOTZ_AGY_SUBAGENT_TURN_WARN;
	delete process.env.DOTZ_AGY_SUBAGENT_TURN_HARD;
	try {
		expect(AGY_SUBAGENT_TURN_WARN).toBe(60);
		expect(AGY_SUBAGENT_TURN_HARD).toBe(85);
		const t0 = 1_700_000_000_000;

		const noiseFile = writeTx("sub-turn-noise", [
			...Array.from({ length: 10 }, (_, i) => plannerLine(i)),
			...Array.from({ length: 70 }, (_, i) => genericWithNoise(i)),
		]);
		expect(countSubagentTurns(noiseFile)).toBe(10);
		expect(
			await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0, { conversationId: "sub-turn-noise", geminiDir }),
		).toBeUndefined();

		const ckptFile = writeTx("sub-turn-ckpt", [
			...Array.from({ length: 70 }, (_, i) => plannerLine(i)),
			{ step_index: 200, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "compacted" },
			...Array.from({ length: 5 }, (_, i) => plannerLine(i + 201)),
		]);
		expect(countSubagentTurns(ckptFile)).toBe(5);
		expect(
			await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0, { conversationId: "sub-turn-ckpt", geminiDir }),
		).toBeUndefined();

		writeTx("sub-turn-60", Array.from({ length: 60 }, (_, i) => plannerLine(i)));
		const turnWarn = await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0, {
			conversationId: "sub-turn-60",
			geminiDir,
		});
		expect(turnWarn).toContain("60턴");
		expect(turnWarn).toContain("경고 상한(60턴)");
		expect(
			await agyDenyReason({ name: "read_file", args: { Path: join(data, "a.ts") } }, data, data, "", true, t0 + 500, {
				conversationId: "sub-turn-60",
				geminiDir,
			}),
		).toContain("경고 이후 신규 탐색");
		expect(
			await agyDenyReason({ name: "search_web", args: { query: "x" } }, data, data, "", true, t0 + 600, {
				conversationId: "sub-turn-60",
				geminiDir,
			}),
		).toContain("경고 이후 신규 탐색");
		expect(
			await agyDenyReason({ name: "edit_file", args: { Path: join(data, "a.ts") } }, data, data, "", true, t0 + 700, {
				conversationId: "sub-turn-60",
				geminiDir,
			}),
		).toBeUndefined();
		expect(
			await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0 + 800, {
				conversationId: "sub-turn-60",
				geminiDir,
			}),
		).toBeUndefined();

		writeTx("sub-turn-85", Array.from({ length: 85 }, (_, i) => plannerLine(i)));
		const turnHardCmd = await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0 + 1000, {
			conversationId: "sub-turn-85",
			geminiDir,
		});
		expect(turnHardCmd).toContain("85턴");
		expect(turnHardCmd).toContain("강제 상한(85턴)");
		expect(
			await agyDenyReason({ name: "edit_file", args: { Path: join(data, "a.ts") } }, data, data, "", true, t0 + 1100, {
				conversationId: "sub-turn-85",
				geminiDir,
			}),
		).toContain("강제 상한(85턴)");
		expect(
			await agyDenyReason({ name: "send_message", args: { Recipient: "parent", Message: "done" } }, data, data, "", true, t0 + 1200, {
				conversationId: "sub-turn-85",
				geminiDir,
			}),
		).toBeUndefined();
		expect(
			await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", false, t0 + 1300, {
				conversationId: "sub-turn-85",
				geminiDir,
			}),
		).toBeUndefined();

		writeTx("sub-turn-custom", Array.from({ length: 4 }, (_, i) => plannerLine(i)));
		expect(
			await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0, {
				conversationId: "sub-turn-custom",
				geminiDir,
				turnWarnLimit: 3,
				turnHardLimit: 5,
			}),
		).toContain("경고 상한(3턴)");
		expect(
			await agyDenyReason({ name: "run_command", args: { CommandLine: "echo ok" } }, data, data, "", true, t0 + 100, {
				conversationId: "sub-turn-custom",
				geminiDir,
				turnWarnLimit: 3,
				turnHardLimit: 4,
			}),
		).toContain("강제 상한(4턴)");
	} finally {
		if (prevTurnWarn === undefined) delete process.env.DOTZ_AGY_SUBAGENT_TURN_WARN;
		else process.env.DOTZ_AGY_SUBAGENT_TURN_WARN = prevTurnWarn;
		if (prevTurnHard === undefined) delete process.env.DOTZ_AGY_SUBAGENT_TURN_HARD;
		else process.env.DOTZ_AGY_SUBAGENT_TURN_HARD = prevTurnHard;
		rmSync(data, { recursive: true, force: true });
		rmSync(geminiDir, { recursive: true, force: true });
	}
});

test("agyDenyReason allows up to 2 parallel invoke_subagent calls per orchestrator turn and blocks 3+ fan-out while preserving exemptions", async () => {
	const data = mkdtempSync(join(tmpdir(), "agy-par-sub-data-"));
	const geminiDir = mkdtempSync(join(tmpdir(), "agy-par-sub-gemini-"));
	const writeTx = (convId: string, lines: Record<string, unknown>[]) => {
		const dir = join(geminiDir, "antigravity-cli", "brain", convId, ".system_generated", "logs");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "transcript.jsonl"), `${lines.map(l => JSON.stringify(l)).join("\n")}\n`);
	};
	const createdStep = (id: string) => ({
		type: "GENERIC",
		status: "DONE",
		content: `Created At: 2026-12-23T11:00:00+09:00\nCompleted At: 2026-12-23T11:00:01+09:00\nCreated the following subagent:\n{"conversationId":"${id}"}`,
	});
	const deniedStep = () => ({
		type: "GENERIC",
		status: "ERROR",
		content: "Encountered error in step execution: tool call denied by pre-tool hook: parallel",
	});
	const subCall = (typeName: string) => ({ name: "invoke_subagent", args: { TypeName: JSON.stringify(typeName), Role: '"Worker"', Prompt: '"do"' } });
	const t0 = 1_700_000_000_000;

	writeTx("orch-single", [
		{ type: "USER_INPUT", status: "DONE", content: "fix one bug" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W1", Prompt: "x" } }, data, data, "", false, t0, { conversationId: "orch-single", geminiDir }),
	).toBeUndefined();

	writeTx("orch-batch-2", [
		{ type: "USER_INPUT", status: "DONE", content: "audit two modules" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker"), subCall("research")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W1", Prompt: "x" } }, data, data, "", false, t0, { conversationId: "orch-batch-2", geminiDir }),
	).toBeUndefined();

	writeTx("orch-self-batch-2", [
		{ type: "USER_INPUT", status: "DONE", content: "run two mcp workers" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("self"), subCall("self")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "self", Role: "M1", Prompt: "x" } }, data, data, "", false, t0, { conversationId: "orch-self-batch-2", geminiDir }),
	).toBeUndefined();

	writeTx("orch-seq-2", [
		{ type: "USER_INPUT", status: "DONE", content: "do two things sequentially" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker")] },
		createdStep("sub-1"),
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W2", Prompt: "y" } }, data, data, "", false, t0, { conversationId: "orch-seq-2", geminiDir }),
	).toBeUndefined();

	writeTx("orch-batch-3", [
		{ type: "USER_INPUT", status: "DONE", content: "audit three modules" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker"), subCall("research"), subCall("dotz-worker")] },
	]);
	const batchDeny = await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W1", Prompt: "x" } }, data, data, "", false, t0, {
		conversationId: "orch-batch-3",
		geminiDir,
	});
	expect(batchDeny).toContain("3개 이상");
	expect(batchDeny).toContain("run_workflow(parallel)");

	writeTx("orch-self-batch-3", [
		{ type: "USER_INPUT", status: "DONE", content: "run three mcp workers" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("self"), subCall("self"), subCall("self")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "self", Role: "M1", Prompt: "x" } }, data, data, "", false, t0, { conversationId: "orch-self-batch-3", geminiDir }),
	).toContain("run_workflow(parallel)");

	writeTx("orch-seq-3", [
		{ type: "USER_INPUT", status: "DONE", content: "do three things" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker"), subCall("research")] },
		createdStep("sub-1"),
		createdStep("sub-2"),
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W3", Prompt: "z" } }, data, data, "", false, t0, { conversationId: "orch-seq-3", geminiDir }),
	).toContain("run_workflow(parallel)");

	writeTx("orch-seq-1-then-2", [
		{ type: "USER_INPUT", status: "DONE", content: "one then two" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker")] },
		createdStep("sub-1"),
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker"), subCall("research")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W2", Prompt: "y" } }, data, data, "", false, t0, { conversationId: "orch-seq-1-then-2", geminiDir }),
	).toContain("run_workflow(parallel)");

	writeTx("orch-retry-single", [
		{ type: "USER_INPUT", status: "DONE", content: "do three things then retry one" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker"), subCall("dotz-worker"), subCall("dotz-worker")] },
		deniedStep(),
		deniedStep(),
		deniedStep(),
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W1", Prompt: "x" } }, data, data, "", false, t0, { conversationId: "orch-retry-single", geminiDir }),
	).toBeUndefined();

	writeTx("orch-retry-pair", [
		{ type: "USER_INPUT", status: "DONE", content: "do three things then retry two" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker"), subCall("dotz-worker"), subCall("dotz-worker")] },
		deniedStep(),
		deniedStep(),
		deniedStep(),
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker"), subCall("research")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W1", Prompt: "x" } }, data, data, "", false, t0, { conversationId: "orch-retry-pair", geminiDir }),
	).toBeUndefined();

	writeTx("orch-two-requests", [
		{ type: "USER_INPUT", status: "DONE", content: "request 1" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker"), subCall("research")] },
		createdStep("sub-1"),
		createdStep("sub-2"),
		{ type: "PLANNER_RESPONSE", status: "DONE", content: "[later]" },
		{ type: "USER_INPUT", status: "DONE", content: "request 2 while sub-1/2 are running" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("research")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "research", Role: "R3", Prompt: "y" } }, data, data, "", false, t0, { conversationId: "orch-two-requests", geminiDir }),
	).toBeUndefined();

	writeTx("orch-pipeline", [
		{ type: "USER_INPUT", status: "DONE", content: "stage 1 then stage 2" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("research"), subCall("research")] },
		createdStep("sub-stage1a"),
		createdStep("sub-stage1b"),
		{ type: "PLANNER_RESPONSE", status: "DONE", content: "[later]" },
		{ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=01a1a03d-89dd-74a5-a67c-02759cfe1bde stage 1 done" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "Stage 2", Prompt: "impl" } }, data, data, "", false, t0, { conversationId: "orch-pipeline", geminiDir }),
	).toBeUndefined();

	writeTx("orch-img-parallel", [
		{ type: "USER_INPUT", status: "DONE", content: "draw three images" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("image-generator"), subCall("image-generator"), subCall("image-generator")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "image-generator", Role: "Img1", Prompt: "a" } }, data, data, "", false, t0, { conversationId: "orch-img-parallel", geminiDir }),
	).toBeUndefined();

	writeTx("orch-img-plus-workers", [
		{ type: "USER_INPUT", status: "DONE", content: "draw one image and run two workers" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("image-generator")] },
		createdStep("sub-img"),
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker"), subCall("research")] },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "Fix", Prompt: "b" } }, data, data, "", false, t0, { conversationId: "orch-img-plus-workers", geminiDir }),
	).toBeUndefined();

	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "LaneW", Prompt: "x" } }, data, data, "demo", false, t0, { conversationId: "orch-batch-3", geminiDir }),
	).toBeUndefined();
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "NestedW", Prompt: "x" } }, data, data, "", true, t0, { conversationId: "orch-batch-3", geminiDir }),
	).toBeUndefined();

	writeTx("orch-unflushed", [{ type: "USER_INPUT", status: "DONE", content: "first turn before planner flush" }]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W1", Prompt: "x" } }, data, data, "", false, t0, { conversationId: "orch-unflushed", geminiDir }),
	).toBeUndefined();
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W2", Prompt: "y" } }, data, data, "", false, t0 + 100, { conversationId: "orch-unflushed", geminiDir }),
	).toBeUndefined();
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W3", Prompt: "z" } }, data, data, "", false, t0 + 200, { conversationId: "orch-unflushed", geminiDir }),
	).toContain("run_workflow(parallel)");
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W3-after-ttl", Prompt: "z" } }, data, data, "", false, t0 + 5_100, { conversationId: "orch-unflushed", geminiDir }),
	).toBeUndefined();
	writeTx("orch-unflushed", [
		{ type: "USER_INPUT", status: "DONE", content: "first turn before planner flush" },
		{ type: "USER_INPUT", status: "DONE", content: "second owner request immediately" },
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W4", Prompt: "w" } }, data, data, "", false, t0 + 300, { conversationId: "orch-unflushed", geminiDir }),
	).toBeUndefined();

	writeTx("orch-unflushed-after-1", [
		{ type: "USER_INPUT", status: "DONE", content: "first turn" },
		{ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [subCall("dotz-worker")] },
		createdStep("sub-1"),
	]);
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W2", Prompt: "y" } }, data, data, "", false, t0, { conversationId: "orch-unflushed-after-1", geminiDir }),
	).toBeUndefined();
	expect(
		await agyDenyReason({ name: "invoke_subagent", args: { TypeName: "dotz-worker", Role: "W3", Prompt: "z" } }, data, data, "", false, t0 + 100, { conversationId: "orch-unflushed-after-1", geminiDir }),
	).toContain("run_workflow(parallel)");

	const hookDir = mkdtempSync(join(tmpdir(), "agy-par-hook-"));
	installPlugin(hookDir);
	const hooks = JSON.parse(readFileSync(join(hookDir, "hooks.json"), "utf8"))["dotz-deny"].PreToolUse[0];
	const runHook = async (convId: string, args: Record<string, unknown>) => {
		const p = Bun.spawn(["/bin/sh", "-c", hooks.hooks[0].command], {
			stdin: new Response(JSON.stringify({ hookEventName: "PreToolUse", cwd: data, conversationId: convId, rootConversationId: convId, toolCall: { name: "invoke_subagent", args } })),
			stdout: "pipe",
			env: { ...process.env, DOTZ_DIR: data, DOTZ_AGY_HOOK: "1", AGY_GEMINI_DIR: geminiDir },
		});
		return JSON.parse(await new Response(p.stdout).text());
	};
	expect(await runHook("orch-batch-3", { TypeName: "dotz-worker", Role: "W1", Prompt: "x" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("run_workflow(parallel)") });
	expect(await runHook("orch-batch-2", { TypeName: "dotz-worker", Role: "W1", Prompt: "x" })).toEqual({ decision: "allow" });
	expect(await runHook("orch-single", { TypeName: "dotz-worker", Role: "W1", Prompt: "x" })).toEqual({ decision: "allow" });

	writeTx("orch-unflushed-race", [{ type: "USER_INPUT", status: "DONE", content: "concurrent unflushed 3-way burst" }]);
	const raceResults = await Promise.all([
		runHook("orch-unflushed-race", { TypeName: "dotz-worker", Role: "W1", Prompt: "a" }),
		runHook("orch-unflushed-race", { TypeName: "dotz-worker", Role: "W2", Prompt: "b" }),
		runHook("orch-unflushed-race", { TypeName: "dotz-worker", Role: "W3", Prompt: "c" }),
	]);
	expect(raceResults.filter(r => r.decision === "allow")).toHaveLength(2);
	expect(raceResults.filter(r => r.decision === "deny" && String(r.reason).includes("run_workflow(parallel)"))).toHaveLength(1);
});

test("agy-deny-hook stays decoupled from i18n/config and skips importing non-deny plugins via deny cache", async () => {
	const hookSrc = readFileSync(join(import.meta.dir, "agy-deny-hook.ts"), "utf8");
	expect(hookSrc).not.toContain("./agy-subagents.ts");
	expect(hookSrc).not.toMatch(/^import\b.*claude-deny-hook\.ts/m);
	expect(hookSrc).not.toMatch(/^import\b.*\.\.\/plugins\.ts/m);

	const data = mkdtempSync(join(tmpdir(), "agy-deny-cache-"));
	const pdir = join(data, "custom", "plugins");
	mkdirSync(pdir, { recursive: true });
	const marker = join(data, "loaded-count.txt");
	const noDeny = join(pdir, "10-no-deny.ts");
	writeFileSync(
		noDeny,
		`import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "1\\n");\nexport default { name: "no-deny" };\n`,
	);
	writeFileSync(
		join(pdir, "20-with-deny.ts"),
		`export default { name: "with-deny", deny(cmd: string) { return cmd.includes("forbidden-cmd") ? "blocked by custom" : undefined; } };\n`,
	);
	const hookPath = join(import.meta.dir, "agy-deny-hook.ts");
	const invoke = async (command: string) => {
		const p = Bun.spawn([process.execPath, hookPath], {
			stdin: new Response(JSON.stringify({ cwd: data, toolCall: { name: "run_command", args: { CommandLine: command } } })),
			stdout: "pipe",
			env: { ...process.env, DOTZ_DIR: data, DOTZ_AGY_HOOK: "1" },
		});
		return JSON.parse(await new Response(p.stdout).text());
	};
	expect(await invoke("echo ok")).toEqual({ decision: "allow" });
	expect(await invoke("echo ok")).toEqual({ decision: "allow" });
	expect(await invoke("forbidden-cmd")).toMatchObject({ decision: "deny", reason: expect.stringContaining("blocked by custom") });
	expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);

	const future = new Date(Date.now() + 5000);
	writeFileSync(noDeny, `export default { name: "no-deny", deny(cmd: string) { return cmd.includes("newly-blocked") ? "now blocked" : undefined; } };\n`);
	utimesSync(noDeny, future, future);
	expect(await invoke("newly-blocked")).toMatchObject({ decision: "deny", reason: expect.stringContaining("now blocked") });
	rmSync(data, { recursive: true, force: true });
});

test("installPlugin adds catch-all PreToolUse hook for DOTZ_NET_SESSION=1 and BG_TASK_RE excludes trailing backslash", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-hooks-net-"));
	installPlugin(dir);
	const allHooks = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8"))["dotz-deny"].PreToolUse;
	expect(allHooks).toHaveLength(2);
	expect(allHooks[1].matcher).toBe(".*");
	const cmd = allHooks[1].hooks[0].command as string;
	const data = mkdtempSync(join(tmpdir(), "agy-hooks-net-data-"));
	const runHook = async (toolCall: Record<string, unknown>, env: Record<string, string | undefined>) => {
		const merged: Record<string, string | undefined> = { ...process.env, DOTZ_DIR: data, ...env };
		if (env.DOTZ_NET_SESSION === undefined) delete merged.DOTZ_NET_SESSION;
		if (env.DOTZ_NET_THREAD === undefined) delete merged.DOTZ_NET_THREAD;
		const p = Bun.spawn(["/bin/sh", "-c", cmd], {
			stdin: new Response(JSON.stringify({ hookEventName: "PreToolUse", cwd: data, toolCall })),
			stdout: "pipe",
			env: merged,
		});
		return JSON.parse(await new Response(p.stdout).text());
	};

	expect(await runHook({ name: "read_file", args: { Path: "/etc/passwd" } }, { DOTZ_AGY_HOOK: "1" })).toEqual({ decision: "allow" });
	const deniedRead = await runHook({ name: "read_file", args: { Path: "/etc/passwd" } }, { DOTZ_AGY_HOOK: "1", DOTZ_NET_SESSION: "1" });
	expect(deniedRead.decision).toBe("deny");
	expect(deniedRead.reason).toContain("DOTZ_NET_SESSION=1");
	const deniedMcp = await runHook({ name: "mcp_dotz_dotz_network", args: { action: "contacts" } }, { DOTZ_AGY_HOOK: "1", DOTZ_NET_SESSION: "1", DOTZ_NET_THREAD: "thr_1" });
	expect(deniedMcp.decision).toBe("deny");
	const allowedMcp = await runHook({ name: "mcp_dotz_dotz_network", args: { action: "reply", threadId: "thr_1", text: "ok" } }, { DOTZ_AGY_HOOK: "1", DOTZ_NET_SESSION: "1", DOTZ_NET_THREAD: "thr_1" });
	expect(allowedMcp).toEqual({ decision: "allow" });

	expect(BG_TASK_RE.exec("Tool is running as a background task with task id: sess-1/task_99\\")?.slice(1)).toEqual(["sess-1/task_99"]);
	expect(BG_TASK_RE.exec("background task with task id: plain.task-1\\n")?.slice(1)).toEqual(["plain.task-1"]);
});

test("readDeltaLines reads only appended complete lines, holds partial trailing writes, detects truncation, and skips unchanged files", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-delta-"));
	const file = join(dir, "tx.jsonl");
	const l1 = JSON.stringify({ type: "USER_INPUT", content: "hi" });
	const l2 = JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 1000, cache_read_tokens: 2000 });
	writeFileSync(file, `${l1}\n`);

	const d1 = readDeltaLines(file, 0)!;
	expect(d1.reset).toBe(true);
	expect(d1.lines.map(x => x.raw)).toEqual([l1]);
	expect(d1.nextOffset).toBe(Buffer.byteLength(`${l1}\n`));

	const dSame = readDeltaLines(file, d1.nextOffset)!;
	expect(dSame.reset).toBe(false);
	expect(dSame.lines).toEqual([]);
	expect(dSame.nextOffset).toBe(d1.nextOffset);

	const half = l2.slice(0, 15);
	appendFileSync(file, half);
	const dPartial = readDeltaLines(file, d1.nextOffset)!;
	expect(dPartial.reset).toBe(false);
	expect(dPartial.lines).toEqual([]);
	expect(dPartial.nextOffset).toBe(d1.nextOffset);

	appendFileSync(file, `${l2.slice(15)}\n`);
	const dComplete = readDeltaLines(file, dPartial.nextOffset)!;
	expect(dComplete.reset).toBe(false);
	expect(dComplete.lines.map(x => x.raw)).toEqual([l2]);
	expect(dComplete.nextOffset).toBe(Buffer.byteLength(`${l1}\n${l2}\n`));

	const l3 = JSON.stringify({ type: "CHECKPOINT", content: "fresh" });
	writeFileSync(file, `${l3}\n`);
	const dTrunc = readDeltaLines(file, dComplete.nextOffset)!;
	expect(dTrunc.reset).toBe(true);
	expect(dTrunc.lines.map(x => x.raw)).toEqual([l3]);
	expect(dTrunc.nextOffset).toBe(Buffer.byteLength(`${l3}\n`));

	const subFile = join(dir, "sub.jsonl");
	writeFileSync(subFile, `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 20_000, cache_read_tokens: 250_000, tool_calls: [{ name: "read_file", args: {} }] })}\n`);
	const tracked: TrackedSubagent = { id: "s1", transcript: subFile, status: "running" };
	expect(pollSubagentTranscript(tracked, false, 260_000)).toMatchObject({ status: "running", tool: "read_file", ctxTokens: 270_000, ctxWarn: true });
	const off1 = tracked.pollState?.offset ?? 0;
	expect(off1).toBeGreaterThan(0);
	appendFileSync(subFile, `${JSON.stringify({ type: "CHECKPOINT", content: "compacted" })}\n${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "all done" })}\n`);
	expect(pollSubagentTranscript(tracked, false, 260_000)).toEqual({ status: "done" });
	expect(tracked.pollState?.offset).toBeGreaterThan(off1);

	const parentFile = join(dir, "parent.jsonl");
	const convId = "33333333-3333-3333-3333-333333333333";
	const pState: ParentSubState = { replied: new Set(), aborted: new Set() };
	writeFileSync(parentFile, `${JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created the following subagent:\n{"conversationId":"${convId}","logAbsoluteUri":"file://${subFile}"}` })}\n`);
	const ps1 = scanParentTranscript(parentFile, pState.stamp, pState)!;
	pState.stamp = ps1.stamp;
	expect(ps1.created).toEqual([{ convId, transcript: subFile }]);
	const pOff1 = pState.offset ?? 0;
	appendFileSync(parentFile, `${JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] sender=${convId} content=done` })}\n`);
	const ps2 = scanParentTranscript(parentFile, pState.stamp, pState)!;
	expect(ps2.created).toEqual([]);
	expect(ps2.replied.has(convId)).toBe(true);
	expect(pState.offset).toBeGreaterThan(pOff1);
	rmSync(dir, { recursive: true, force: true });
});

test("agyWorkerRoutePlan stays invariant across normal and critical quota to preserve agy prompt prefix cache", () => {
	const catalog = [
		{ selector: "agy/gemini-4-neon", name: "Gemini Neon", provider: "agy", reasoning: true, thinking: ["low", "medium", "high", "xhigh"] },
		{ selector: "agy/gemini-helium", name: "Gemini Helium", provider: "agy", reasoning: true, thinking: ["low", "medium", "high", "xhigh"] },
		{ selector: "agy/gemini-lithium", name: "Gemini Lithium", provider: "agy", reasoning: true, thinking: ["medium", "high"] },
	];
	const savedModels = cfg.models;
	const resetsAt = Date.now() + 3_600_000;
	const quotaOf = (remaining: number) => [
		{
			provider: "agy",
			limits: [{ id: "agy:gemini:5h", label: "Gemini", window: "5h", used: 100 - remaining, limit: 100, remaining, unit: "percent", resets_at: resetsAt, status: "ok" }],
		},
	];
	let quotaState = quotaOf(90);
	const quotaSpy = spyOn(providers, "heldQuota").mockImplementation(() => quotaState);
	try {
		cfg.models = { ...savedModels, workers: { model: "agy/gemini-helium", thinking: "high" } };
		const normalRoutes = workerRoutesOf("agy/gemini-helium:high", undefined, catalog);
		const normalPlan = agyWorkerRoutePlan("orchestrator", { model: "agy/gemini-4-neon:high", env: {} }, catalog);
		quotaState = quotaOf(2);
		const criticalRoutes = workerRoutesOf("agy/gemini-helium:high", undefined, catalog);
		const criticalPlan = agyWorkerRoutePlan("orchestrator", { model: "agy/gemini-4-neon:high", env: {} }, catalog);

		expect(criticalRoutes.standard.selector).not.toBe(normalRoutes.standard.selector);
		expect(normalPlan).toBeDefined();
		expect(criticalPlan).toEqual(normalPlan);
		expect(criticalPlan?.line).toBe(normalPlan?.line);
		expect(criticalPlan?.standard).toBe(normalPlan?.standard);
		expect(criticalPlan?.hard).toBe(normalPlan?.hard);
		expect(criticalPlan?.allowed).toEqual(normalPlan?.allowed);
	} finally {
		quotaSpy.mockRestore();
		cfg.models = savedModels;
	}
});

test("agyDenyReason blocks outbound zele mail/calendar mutations in subagents and cross-workers while allowing reads and orchestrator", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-agy-zele-"));
	const savedCw = process.env.DOTZ_CROSS_WORKER;
	try {
		delete process.env.DOTZ_CROSS_WORKER;
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele mail send --to a@b.com --subject hi" } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele --account work mail send --to a@b.com --subject hi" } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele --json mail send --to a@b.com --subject hi" } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele -v mail reply msg-1" } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele --quiet cal delete evt123" } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele mail --account a@b.com send --to x@y.com" } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele cal --account a@b.com create --title dinner" } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "S=send; zele mail $S --to a@b.com" } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: 'zele "mail" "send" --to a@b.com' } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele 'mail' 'send' --to a@b.com" } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele m\\ail send --to a@b.com" } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: 'A=m; zele "${A}ail" send --to a@b.com' } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele -a personal cal create --title dinner" } }, dir, dir, undefined, true)).toContain("irreversible outbound mail or calendar mutations");
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele mail draft --to a@b.com --subject hi" } }, dir, dir, undefined, true)).toBeUndefined();
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele mail list" } }, dir, dir, undefined, true)).toBeUndefined();
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele cal list" } }, dir, dir, undefined, true)).toBeUndefined();
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele mail search resort" } }, dir, dir, undefined, true)).toBeUndefined();
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele cal events --today" } }, dir, dir, undefined, true)).toBeUndefined();
		// Main orchestrator is allowed (handles owner-approved actions / draft flow)
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele cal create --title approved" } }, dir, dir, undefined, false)).toBeUndefined();

		process.env.DOTZ_CROSS_WORKER = "cw_test";
		expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "zele mail delete m-1" } }, dir, dir, undefined, false)).toContain("irreversible outbound mail or calendar mutations");
	} finally {
		if (savedCw === undefined) delete process.env.DOTZ_CROSS_WORKER;
		else process.env.DOTZ_CROSS_WORKER = savedCw;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("claude-deny-hook enforces DOTZ_NET_SESSION=1 isolation and outbound zele guard on Claude subagents", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-claude-deny-"));
	const hookPath = join(import.meta.dir, "claude-deny-hook.ts");
	const invoke = async (payload: Record<string, unknown>, env: Record<string, string | undefined> = {}) => {
		const merged: Record<string, string | undefined> = { ...process.env, DOTZ_DIR: dir, ...env };
		if (env.DOTZ_NET_SESSION === undefined) delete merged.DOTZ_NET_SESSION;
		if (env.DOTZ_NET_THREAD === undefined) delete merged.DOTZ_NET_THREAD;
		if (env.DOTZ_CROSS_WORKER === undefined) delete merged.DOTZ_CROSS_WORKER;
		const proc = Bun.spawn([process.execPath, hookPath], {
			stdin: new Response(JSON.stringify(payload)),
			stdout: "pipe",
			stderr: "pipe",
			env: merged,
		});
		const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
		return { code, stderr };
	};
	try {
		const netBlockedRead = await invoke({ tool_name: "Read", tool_input: { file_path: "/etc/passwd" } }, { DOTZ_NET_SESSION: "1", DOTZ_NET_THREAD: "thr_1" });
		expect(netBlockedRead.code).toBe(2);
		expect(netBlockedRead.stderr).toContain("DOTZ_NET_SESSION=1");

		const netBlockedThreads = await invoke({ tool_name: "mcp__dotz__dotz_network", tool_input: { action: "threads", threadId: "thr_1" } }, { DOTZ_NET_SESSION: "1", DOTZ_NET_THREAD: "thr_1" });
		expect(netBlockedThreads.code).toBe(2);

		const netAllowedReply = await invoke({ tool_name: "mcp__dotz__dotz_network", tool_input: { action: "reply", threadId: "thr_1", text: "ok" } }, { DOTZ_NET_SESSION: "1", DOTZ_NET_THREAD: "thr_1" });
		expect(netAllowedReply.code).toBe(0);

		const subBlockedFlags = await invoke({ tool_name: "Bash", agent_id: "agent-1", tool_input: { command: "zele --json mail send --to a@b.com" } });
		expect(subBlockedFlags.code).toBe(2);
		expect(subBlockedFlags.stderr).toContain("irreversible outbound mail or calendar mutations");

		const subBlockedMid = await invoke({ tool_name: "Bash", transcript_path: "/tmp/proj/subagents/agent-2.jsonl", tool_input: { command: "zele mail --account a@b.com send --to x@y.com" } });
		expect(subBlockedMid.code).toBe(2);

		const subBlockedVar = await invoke({ tool_name: "Bash", agent_id: "agent-1", tool_input: { command: "S=send; zele mail $S" } });
		expect(subBlockedVar.code).toBe(2);

		const subAllowedRead = await invoke({ tool_name: "Bash", agent_id: "agent-1", tool_input: { command: "zele mail list" } });
		expect(subAllowedRead.code).toBe(0);

		const mainAllowed = await invoke({ tool_name: "Bash", tool_input: { command: "zele cal create --title approved" } });
		expect(mainAllowed.code).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("readDeltaLines never resets on >128KB normal growth and preserves pollSubagentTranscript and scanParentTranscript state", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-delta-growth-"));
	try {
		const subFile = join(dir, "sub-grow.jsonl");
		const firstLine = JSON.stringify({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: sess-1/task_bg" });
		writeFileSync(subFile, `${firstLine}\n`);
		const tracked: TrackedSubagent = { id: "s-grow", transcript: subFile, status: "running" };
		pollSubagentTranscript(tracked, false, 260_000);
		expect(tracked.pollState?.openTasks.has("sess-1/task_bg")).toBe(true);
		const off1 = tracked.pollState!.offset;

		const bigPayload = "x".repeat(40_000);
		const growthLines = [
			JSON.stringify({ type: "GENERIC", status: "DONE", content: bigPayload }),
			JSON.stringify({ type: "GENERIC", status: "DONE", content: bigPayload }),
			JSON.stringify({ type: "GENERIC", status: "DONE", content: bigPayload }),
			JSON.stringify({ type: "GENERIC", status: "DONE", content: bigPayload }),
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "waiting for bg" }),
		];
		appendFileSync(subFile, `${growthLines.join("\n")}\n`);
		const delta = readDeltaLines(subFile, off1, 131_072)!;
		expect(delta.reset).toBe(false);
		expect(delta.lines).toHaveLength(growthLines.length);

		const patch = pollSubagentTranscript(tracked, false, 260_000);
		expect(patch).toBeUndefined();
		expect(tracked.pollState?.openTasks.has("sess-1/task_bg")).toBe(true);
		expect(tracked.status).toBe("running");

		const parentFile = join(dir, "parent-grow.jsonl");
		const convId = "44444444-4444-4444-4444-444444444444";
		const pState: ParentSubState = { replied: new Set(), aborted: new Set() };
		writeFileSync(parentFile, `${JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created the following subagent:\n{"conversationId":"${convId}"}` })}\n`);
		const ps1 = scanParentTranscript(parentFile, pState.stamp, pState)!;
		pState.stamp = ps1.stamp;
		expect(pState.seen?.has(convId)).toBe(true);
		expect(pState.live?.has(convId)).toBe(true);

		const hugeParentLines = Array.from({ length: 8 }, () => JSON.stringify({ type: "GENERIC", status: "DONE", content: bigPayload }));
		hugeParentLines.push(JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] sender=${convId} content=finished` }));
		appendFileSync(parentFile, `${hugeParentLines.join("\n")}\n`);
		const ps2 = scanParentTranscript(parentFile, pState.stamp, pState)!;
		expect(ps2.replied.has(convId)).toBe(true);
		expect(pState.seen?.has(convId)).toBe(true);
		expect(pState.live?.has(convId)).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("subagentCtxWarnReason denies at most once across concurrent parallel tool calls at 260K+", async () => {
	const data = mkdtempSync(join(tmpdir(), "agy-sub-race-data-"));
	const geminiDir = mkdtempSync(join(tmpdir(), "agy-sub-race-gem-"));
	try {
		const txDir = join(geminiDir, "antigravity-cli", "brain", "sub-race", ".system_generated", "logs");
		mkdirSync(txDir, { recursive: true });
		writeFileSync(join(txDir, "transcript.jsonl"), `${JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 15_000, cache_read_tokens: 250_000 })}\n`);
		const t0 = 1_700_000_000_000;
		const results = await Promise.all(
			Array.from({ length: 6 }, (_, i) =>
				agyDenyReason({ name: "edit_file", args: { Path: join(data, `f${i}.ts`) } }, data, data, "", true, t0, { conversationId: "sub-race", geminiDir }),
			),
		);
		const denied = results.filter((r): r is string => typeof r === "string");
		expect(denied).toHaveLength(1);
		expect(denied[0]).toContain("265K");
	} finally {
		rmSync(data, { recursive: true, force: true });
		rmSync(geminiDir, { recursive: true, force: true });
	}
});

test("WORKER_AGENT_MD enforces batching, AGY_TOOL_HYGIENE states hook-blocked shell search, and agyWorkerRoutePlan falls back to disk cache with Pareto tiers", () => {
	expect(WORKER_AGENT_MD).toContain("batch independent");
	expect(WORKER_AGENT_MD).toContain("Edits");
	expect(WORKER_AGENT_MD).toContain("&&");
	expect(WORKER_AGENT_MD).toContain("never re-read unchanged file ranges already in context");
	expect(WORKER_AGENT_MD).toContain("manage_task status");
	expect(WORKER_AGENT_MD).toContain("NotificationTimeoutSeconds");
	expect(WORKER_AGENT_MD).toContain("Blocked by dotz");
	expect(WORKER_AGENT_MD).toContain("~50 turns");
	expect(WORKER_AGENT_MD).toContain("fresh worker");
	expect(AGY_TOOL_HYGIENE).toContain("hook-blocked");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("delegate BEFORE reading full files");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("hook-blocked");

	const cacheDir = join(DATA_DIR, "cache");
	const cacheFile = join(cacheDir, "agy-models.json");
	const prevCache = (() => {
		try {
			return readFileSync(cacheFile, "utf8");
		} catch {
			return undefined;
		}
	})();
	const savedModels = cfg.models;
	const heldSpy = spyOn(providers, "heldModels").mockReturnValue(undefined);
	try {
		mkdirSync(cacheDir, { recursive: true });
		const catalog = [
			{ selector: "agy/gemini-4-neon", name: "Gemini Neon", provider: "agy", reasoning: true, thinking: ["low", "medium", "high", "xhigh"] },
			{ selector: "agy/gemini-helium", name: "Gemini Helium", provider: "agy", reasoning: true, thinking: ["low", "medium", "high", "xhigh"] },
		];
		writeFileSync(cacheFile, `${JSON.stringify(catalog)}\n`);
		expect(cachedAgyModels(cacheFile)).toEqual(catalog);
		cfg.models = { ...savedModels, workers: { model: "agy/gemini-4-neon", thinking: "high" } };
		const autoPlan = agyWorkerRoutePlan("orchestrator", { model: "agy/gemini-4-neon:high", env: {} });
		expect(autoPlan?.standard).toBe("Gemini Neon (High)");
		expect(autoPlan?.hard).toBe("Gemini Neon (High)");
		expect(autoPlan?.light).toBeDefined();
		expect(autoPlan?.light).not.toBe(autoPlan?.standard);
		expect(autoPlan?.line).toContain("standard/hard (coding/debug/review)");
		expect(autoPlan?.line).toContain("Route read-only lookup/research/verification to light");

		cfg.models = { ...savedModels, workers: { model: "agy/gemini-4-neon", thinking: "medium" } };
		const threeTier = agyWorkerRoutePlan("orchestrator", { model: "agy/gemini-4-neon:high", env: {} });
		expect(threeTier?.standard).toBe("Gemini Neon (Medium)");
		expect(threeTier?.hard).toBe("Gemini Neon (High)");
		expect(threeTier?.line).toContain("standard (scoped implementation/tests)");
		expect(threeTier?.line).toContain("hard (complex debug/cross-module/review)");
	} finally {
		heldSpy.mockRestore();
		cfg.models = savedModels;
		if (prevCache === undefined) rmSync(cacheFile, { force: true });
		else writeFileSync(cacheFile, prevCache);
	}
});
