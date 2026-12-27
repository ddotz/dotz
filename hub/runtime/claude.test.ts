// Claude Code adapter: a recorded stream-json transcript (fixtures/claude-stream.jsonl; real runs of claude 2.1.296 on a
// cheap model, scrubbed of paths, hook output and the tool/command lists) goes through the adapter frame by frame and must
// give the events in fixtures/claude-stream.golden.json (reviewed by hand; CAPTURE_GOLDEN=1 rewrites it, as in
// omp-replay.test.ts). Segments: a tool turn, a context report, an interrupted turn, a requested compaction, a turn after
// it | an API error | a model fallback | a background task worker. Around it: spawn arguments, the per-run settings
// with the deny hook, the hook itself, and reading a saved session.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claude, claudeModel, recentExchanges, userAuthSettings } from "./claude.ts";
import { denyReason } from "./claude-deny-hook.ts";
import { detectBinary } from "./detect.ts";
import { flush } from "./test-clock.ts";
import type { AgentEvent, SpawnOpts } from "./types.ts";

// Bun's namespace is read-only in the types; the test swaps its spawn for a scripted process.
const patchable = Bun as unknown as { spawn: unknown };
const fixture = (name: string) => Bun.file(join(import.meta.dir, "fixtures", name)).text();

type Scripted = { cmd: string[]; env: Record<string, string>; stdin: string[]; out: ReadableStreamDefaultController<Uint8Array> };

function spawnScripted(o: SpawnOpts): { proc: ReturnType<typeof claude.start>; script: Scripted } {
	const script = { cmd: [], env: {}, stdin: [] } as unknown as Scripted;
	const realSpawn = Bun.spawn;
	patchable.spawn = (cmd: string[], opts: { env: Record<string, string> }) => {
		script.cmd = cmd;
		script.env = opts.env;
		return {
			pid: 4243,
			stdout: new ReadableStream<Uint8Array>({ start: c => void (script.out = c) }),
			stderr: new ReadableStream<Uint8Array>({ start() {} }),
			stdin: { write: (s: string) => script.stdin.push(s.trim()), flush: () => 0 },
			exited: Promise.withResolvers<number>().promise,
			kill() {},
		};
	};
	try {
		return { proc: claude.start(o), script };
	} finally {
		patchable.spawn = realSpawn;
	}
}

const summarize = (ev: AgentEvent): string | undefined => {
	switch (ev.type) {
		case "alive":
			return undefined;
		case "user":
			return `user: ${ev.text}`;
		case "assistant":
			return `assistant(${ev.stop}): ${ev.text}${ev.stop === "error" ? ` [kind=${ev.error.kind ?? "none"}]` : ""}`;
		case "activity":
			return `row ${ev.row.type}${ev.row.tool ? ` ${ev.row.tool}` : ""}: ${(ev.row.intent ?? ev.row.text).slice(0, 80)}${ev.row.is_error ? " (error)" : ""}`;
		case "usage":
			return `usage tokens=${ev.tokens ?? "-"} window=${ev.window ?? "-"}`;
		case "compaction":
			return ev.state === "done" ? `compaction done before=${ev.tokensBefore ?? "-"}` : `compaction error requested=${ev.requested}: ${ev.error}`;
		case "subagent":
			return `subagent ${ev.update.id} ${ev.update.status}${ev.update.agent ? ` (${ev.update.agent})` : ""}`;
		case "session":
			return `session ${ev.ref}`;
		case "fallback":
			return `fallback ${ev.from} -> ${ev.to} (${ev.reason})`;
		default:
			return ev.type;
	}
};

test("a recorded Claude Code stream becomes the expected events", async () => {
	const lines = (await fixture("claude-stream.jsonl")).split("\n").filter(Boolean);
	const { proc, script } = spawnScripted({ role: "orchestrator", cwd: process.env.DOTZ_DIR!, model: "anthropic/claude-haiku-5-5:low", env: {} });
	const arrived: AgentEvent[] = [];
	void (async () => {
		for await (const ev of proc.events) arrived.push(ev);
	})();

	const result: Record<string, string[]> = {};
	let segment = "";
	for (const line of lines) {
		const frame = JSON.parse(line);
		if (frame.type === "dotz_fixture_segment") {
			segment = frame.name;
			result[segment] = [];
			if (segment === "session") proc.refreshUsage(); // request usage1 is answered inside this segment
			continue;
		}
		// What the hub did at this point of the recording.
		if (frame.type === "user" && frame.message?.content?.[0]?.text === "[Request interrupted by user]") proc.abort();
		if (frame.type === "system" && frame.status === "compacting") proc.compact();
		script.out.enqueue(new TextEncoder().encode(`${line}\n`));
		await flush();
		for (const ev of arrived.splice(0)) {
			const s = summarize(ev);
			if (s) result[segment].push(s);
		}
	}
	if (process.env.CAPTURE_GOLDEN === "1") return void (await Bun.write(join(import.meta.dir, "fixtures", "claude-stream.golden.json"), `${JSON.stringify(result, null, 1)}\n`));
	expect(result).toEqual(JSON.parse(await fixture("claude-stream.golden.json")));

	// Properties the golden is meant to show, stated on their own.
	const session = result.session;
	expect(session.filter(s => s === "turn_start")).toHaveLength(3); // the requested compaction is not a turn
	expect(session.filter(s => s === "turn_end")).toHaveLength(3);
	expect(session).toContain("assistant(stop): hello\n\ndone");
	expect(session.some(s => s.startsWith("assistant(aborted)"))).toBe(true);
	expect(session).toContain("compaction done before=32984");
	expect(session).toContain("usage tokens=32665 window=1000000"); // get_context_usage answered
	expect(result.error.some(s => s.startsWith("assistant(error)"))).toBe(true);
	expect(result.fallback).toContain("fallback bogus-model-x -> claude-haiku-5-5 (model_not_found)");
	expect(result.agent).toContain("subagent af70bf0abd349996f running (general-purpose)");
	expect(result.agent.at(-1)).toBe("turn_start"); // a finished background worker wakes the agent by itself

	// What the adapter wrote to the process: the usage request, the interrupt, the compaction.
	expect(script.stdin.map(s => JSON.parse(s))).toEqual([
		{ type: "control_request", request_id: "usage1", request: { subtype: "get_context_usage" } },
		{ type: "control_request", request_id: "interrupt2", request: { subtype: "interrupt" } },
		{ type: "user", message: { role: "user", content: "/compact" } },
	]);
});

test("spawn arguments: model, effort, fallback, settings with the deny hook, resume", () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-claude-args-"));
	const sessionId = "6ef33b26-e94f-4b04-9d66-f280e6ab5f90";
	const { script } = spawnScripted({
		role: "lane",
		cwd: dir,
		model: "anthropic/claude-opus-4-5:xhigh",
		resume: sessionId,
		fallback: ["anthropic/claude-sonnet-4-5:high", "openai/gpt-5", "haiku"],
		env: { DOTZ_LANE: "x", DOTZ_DIR: "/data dir's" },
		lane: { name: "x", dir, workerModel: "anthropic/claude-haiku-5-5", compactAt: 300_000, keepRecent: 30_000 },
	});
	const arg = (flag: string) => script.cmd[script.cmd.indexOf(flag) + 1];
	expect(script.cmd.slice(0, 3)).toEqual(["/usr/bin/nice", "-n", "10"]);
	expect(script.cmd.slice(4, 7)).toEqual(["-p", "--input-format", "stream-json"]);
	expect(arg("--model")).toBe("claude-opus-4-5");
	expect(arg("--effort")).toBe("xhigh");
	expect(arg("--fallback-model")).toBe("claude-sonnet-4-5,haiku"); // the openai model cannot run here
	expect(arg("--resume")).toBe(sessionId);
	expect(arg("--autocompact")).toBe("300000");
	expect(arg("--permission-mode")).toBe("bypassPermissions");
	expect(script.env.DOTZ_LANE).toBe("x");
	expect(script.env.DOTZ_RUNTIME).toBe("claude");

	const settings = JSON.parse(readFileSync(arg("--settings"), "utf8"));
	const hook = settings.hooks.PreToolUse[0];
	expect(hook.matcher).toBe("Bash|Edit|Write|MultiEdit|NotebookEdit");
	expect(hook.hooks[0].command).toContain("DOTZ_DIR='/data dir'\\''s'"); // shell-quoted
	expect(hook.hooks[0].command).toContain("claude-deny-hook.ts");

	// An omp session file or no effort suffix: fresh session, the default thinking level.
	const other = spawnScripted({ role: "orchestrator", cwd: dir, model: "anthropic/claude-haiku-5-5:auto", resume: "/x/session.jsonl", env: {} }).script;
	expect(other.cmd).not.toContain("--resume");
	expect(other.cmd).not.toContain("--effort");
	expect(other.cmd).not.toContain("--autocompact");
	expect(() => claudeModel("openai/gpt-5")).toThrow("Anthropic models only");
	expect(claudeModel("opus")).toBe("opus");
});

test("spawn arguments name dotz's own MCP server with the session's role, so a Claude Code session has the dotz tools", () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-claude-mcp-"));
	const lane = { name: "x", dir, workerModel: "anthropic/claude-haiku-5-5", compactAt: 300_000, keepRecent: 30_000 };
	const { script } = spawnScripted({ role: "lane", cwd: dir, model: "anthropic/claude-haiku-5-5", env: { DOTZ_LANE: "x", DOTZ_DIR: dir, DOTZ_KEY_VALUE: "sk-secret", OTHER: "1" }, lane });
	const at = script.cmd.indexOf("--mcp-config");
	expect(at).toBeGreaterThan(0);
	expect(script.cmd[at + 2]).toStartWith("--"); // the flag takes several values: the next argument must be a flag again
	const server = JSON.parse(script.cmd[at + 1]!).mcpServers.dotz;
	expect(server.args[0]).toEndWith("extension/mcp-server.ts");
	expect(server.env).toEqual({ DOTZ_LANE: "x", DOTZ_DIR: dir, DOTZ_AGENT_CWD: dir });

	const conv = spawnScripted({ role: "orchestrator", cwd: dir, model: "anthropic/claude-haiku-5-5", env: { DOTZ_ORCHESTRATOR: "1", DOTZ_CONV: "ch:7" } }).script;
	expect(JSON.parse(conv.cmd[conv.cmd.indexOf("--mcp-config") + 1]!).mcpServers.dotz.env).toMatchObject({ DOTZ_ORCHESTRATOR: "1", DOTZ_CONV: "ch:7" });
});

test("a process handed the coding harness runs stock Claude Code plus the payload plugin and its instructions; any other process is spawned exactly as before", () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-claude-harness-"));
	const payload = join(dir, "dotz-core");
	const files: Record<string, string> = {
		"extensions/done-gate.ts": "",
		"harness/gate/bootstrap.ts": "",
		".claude-plugin/plugin.json": "{}",
		"adapters/claude/hooks.json": "{}",
		"AGENTS.md": "# Agents\n",
		"rules/harness-rules.md": '---\ndescription: "x"\nalwaysApply: true\n---\n# Orchestrator rules\n',
		"rules/typescript.md": "---\nscope: x\n---\nTypeScript only.\n",
	};
	for (const [f, text] of Object.entries(files)) {
		mkdirSync(dirname(join(payload, f)), { recursive: true });
		writeFileSync(join(payload, f), text);
	}
	const lane = { name: "x", dir: join(dir, "lane"), workerModel: "anthropic/claude-haiku-5-5", compactAt: 300_000, keepRecent: 30_000 };
	const opts: SpawnOpts = { role: "lane", cwd: dir, model: "anthropic/claude-haiku-5-5", systemNote: "steer rule", env: { DOTZ_LANE: "x", DOTZ_DIR: dir }, lane };
	const inherited = { HARNESS_AGENT_HOME: process.env.HARNESS_AGENT_HOME, DOTZ_CODING_HARNESS: process.env.DOTZ_CODING_HARNESS };
	Object.assign(process.env, { HARNESS_AGENT_HOME: "/inherited", DOTZ_CODING_HARNESS: "/inherited" });
	const plain = spawnScripted(opts).script;
	for (const [k, v] of Object.entries(inherited)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	const settingsOf = (cmd: string[]) => JSON.parse(readFileSync(cmd[cmd.indexOf("--settings") + 1]!, "utf8"));
	const plainSettings = settingsOf(plain.cmd);
	const coding = spawnScripted({ ...opts, codingHarness: payload }).script;
	// The payload plugin is switched on in the per-run settings, which win over a repo's .claude/settings(.local).json that switches it off.
	expect(settingsOf(coding.cmd)).toEqual({ ...plainSettings, enabledPlugins: { "dotz-core@inline": true } });
	expect("enabledPlugins" in plainSettings).toBe(false);
	const harness = ["--setting-sources", "project,local", "--strict-mcp-config", "--plugin-dir", payload, "--append-system-prompt-file", join(lane.dir, "claude-harness-instructions.md")];
	const at = coding.cmd.indexOf("--setting-sources");
	expect(coding.cmd.slice(at, at + harness.length)).toEqual(harness);
	expect([...coding.cmd.slice(0, at), ...coding.cmd.slice(at + harness.length)]).toEqual(plain.cmd);
	expect(coding.cmd[coding.cmd.indexOf("--append-system-prompt") + 1]).toBe("steer rule");
	expect(readFileSync(join(lane.dir, "claude-harness-instructions.md"), "utf8")).toBe("# Agents\n\n# Orchestrator rules\n");

	expect(coding.env).toMatchObject({ HARNESS_AGENT_HOME: payload, DOTZ_CODING_HARNESS: payload, DOTZ_LANE: "x", DOTZ_RUNTIME: "claude", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
	expect(coding.env.PATH!.split(":")[0]).toBe(dirname(process.execPath));
	const { HARNESS_AGENT_HOME: _h, DOTZ_CODING_HARNESS: _c, PATH: _p, CLAUDE_CODE_DISABLE_AUTO_MEMORY: _m, ...rest } = coding.env;
	const { PATH: plainPath, ...plainRest } = plain.env;
	expect(rest).toEqual(plainRest);
	expect(plainPath).toBe(process.env.PATH!);
	expect("HARNESS_AGENT_HOME" in plain.env || "DOTZ_CODING_HARNESS" in plain.env).toBe(false);

	rmSync(join(payload, ".claude-plugin"), { recursive: true });
	expect(() => spawnScripted({ ...opts, codingHarness: payload })).toThrow("is not an absolute folder holding a Claude Code plugin");
});

test("a compiled skill-pack payload passes --plugin-dir <compiled> while keeping HARNESS_AGENT_HOME on the persistent coreDir", () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-claude-compiled-"));
	const coreDir = join(dir, "dotz-core");
	const compiled = join(dir, "compiled-packs", "0123456789abcdef");
	for (const [f, text] of Object.entries({
		"extensions/done-gate.ts": "",
		"harness/gate/bootstrap.ts": "",
		"adapters/claude/hooks.json": "{}",
		"AGENTS.md": "# Core\n",
	})) {
		mkdirSync(dirname(join(coreDir, f)), { recursive: true });
		writeFileSync(join(coreDir, f), text);
	}
	mkdirSync(join(compiled, ".claude-plugin"), { recursive: true });
	mkdirSync(join(compiled, "rules"), { recursive: true });
	mkdirSync(join(compiled, "skills", "s1"), { recursive: true });
	writeFileSync(join(compiled, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "dotz-core", hooks: "./adapters/claude/hooks.json" }));
	writeFileSync(join(compiled, "AGENTS.md"), "# Core\n\n# Pack\n");
	writeFileSync(join(compiled, "rules", "routines.md"), "---\nalwaysApply: true\n---\nRoutines.\n");
	writeFileSync(join(compiled, "skills", "s1", "SKILL.md"), "skill body\n");
	for (const sub of ["harness", "extensions", "adapters"]) symlinkSync(join(coreDir, sub), join(compiled, sub), "dir");

	const lane = { name: "x", dir: join(dir, "lane"), workerModel: "anthropic/claude-haiku-5-5", compactAt: 300_000, keepRecent: 30_000 };
	const { script } = spawnScripted({ role: "lane", cwd: dir, model: "anthropic/claude-haiku-5-5", env: { DOTZ_LANE: "x", DOTZ_DIR: dir }, lane, codingHarness: compiled, codingHarnessHome: coreDir });
	expect(script.cmd[script.cmd.indexOf("--plugin-dir") + 1]).toBe(compiled);
	expect(script.env.HARNESS_AGENT_HOME).toBe(coreDir);
	expect(script.env.DOTZ_CODING_HARNESS).toBe(compiled);
	const inst = readFileSync(join(lane.dir, "claude-harness-instructions.md"), "utf8");
	expect(inst).toContain("# Pack");
	expect(inst).toContain("Routines.");
	expect(inst).toContain(`\`${join(compiled, "skills")}/<name>/SKILL.md\``);
});

test("login or network settings in the user's Claude Code settings block the harness; anything else, or no file, does not", () => {
	const home = mkdtempSync(join(tmpdir(), "dotz-claude-user-"));
	const config = mkdtempSync(join(tmpdir(), "dotz-claude-config-"));
	expect(userAuthSettings([home, config])).toBeUndefined();
	writeFileSync(join(home, "settings.json"), JSON.stringify({ model: "opus", env: { DISABLE_TELEMETRY: "1" }, hooks: {} }));
	writeFileSync(join(config, "settings.json"), "not json");
	expect(userAuthSettings([home, config])).toBeUndefined();
	writeFileSync(join(home, "settings.json"), JSON.stringify({ apiKeyHelper: "~/bin/key", env: { HTTPS_PROXY: "http://proxy:1", ANTHROPIC_BASE_URL: "https://x", DISABLE_TELEMETRY: "1" } }));
	writeFileSync(join(config, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_PROFILE: "p" }, awsAuthRefresh: "aws sso login" }));
	const found = userAuthSettings([home, config])!;
	expect(found).toBe(`${join(home, "settings.json")}: apiKeyHelper, env.HTTPS_PROXY, env.ANTHROPIC_BASE_URL; ${join(config, "settings.json")}: awsAuthRefresh, env.CLAUDE_CODE_USE_BEDROCK, env.AWS_PROFILE`);
	expect(found).not.toContain("~/bin/key");
	for (const key of ["awsCredentialExport", "gcpAuthRefresh", "forceLoginMethod"]) {
		writeFileSync(join(home, "settings.json"), JSON.stringify({ [key]: "x" }));
		expect(userAuthSettings([home])).toBe(`${join(home, "settings.json")}: ${key}`);
	}
	for (const env of ["CLAUDE_CODE_USE_VERTEX", "NO_PROXY", "http_proxy", "AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_VERTEX_PROJECT_ID", "ANTHROPIC_FOUNDRY_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "SSL_CERT_FILE", "CLAUDE_CODE_CLIENT_CERT", "CLAUDE_CODE_CLIENT_KEY"]) {
		writeFileSync(join(home, "settings.json"), JSON.stringify({ env: { [env]: "x" } }));
		expect(userAuthSettings([home])).toBe(`${join(home, "settings.json")}: env.${env}`);
	}
	// Model picks do not touch the login (dotz passes --model), and a profile alone picks no Bedrock login.
	writeFileSync(join(home, "settings.json"), JSON.stringify({ env: { ANTHROPIC_MODEL: "x", ANTHROPIC_DEFAULT_SONNET_MODEL: "x", ANTHROPIC_SMALL_FAST_MODEL: "x", AWS_PROFILE: "p" } }));
	expect(userAuthSettings([home])).toBeUndefined();
});

test("with CLAUDE_CONFIG_DIR set only that folder is checked, the folder Claude Code reads instead of ~/.claude", () => {
	const config = mkdtempSync(join(tmpdir(), "dotz-claude-config-"));
	const saved = process.env.CLAUDE_CONFIG_DIR;
	try {
		process.env.CLAUDE_CONFIG_DIR = config;
		expect(userAuthSettings()).toBeUndefined();
		writeFileSync(join(config, "settings.json"), JSON.stringify({ apiKeyHelper: "~/bin/key" }));
		expect(userAuthSettings()).toBe(`${join(config, "settings.json")}: apiKeyHelper`);
	} finally {
		if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = saved;
	}
});

test("the session the hub keeps is Claude Code's session file once it exists, and a start with that file resumes its id", async () => {
	const config = mkdtempSync(join(tmpdir(), "dotz-claude-ref-"));
	const id = "6ef33b26-e94f-4b04-9d66-f280e6ab5f91";
	const file = join(config, "projects", "-work-y", `${id}.jsonl`);
	mkdirSync(join(config, "projects", "-work-y"), { recursive: true });
	writeFileSync(file, "");
	const before = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = config;
	try {
		const { proc, script } = spawnScripted({ role: "orchestrator", cwd: config, model: "anthropic/claude-haiku-5-5", env: {} });
		script.out.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: "system", subtype: "init", session_id: id, model: "claude-haiku-5-5" })}\n`));
		let ref: string | undefined;
		for await (const ev of proc.events)
			if (ev.type === "session") {
				ref = ev.ref;
				break;
			}
		expect(ref).toBe(file);
		const again = spawnScripted({ role: "orchestrator", cwd: config, model: "anthropic/claude-haiku-5-5", resume: file, env: {} }).script;
		expect(again.cmd[again.cmd.indexOf("--resume") + 1]).toBe(id);
	} finally {
		if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = before;
	}
});

test("the deny hook blocks Bash commands with the RULES.md deny lines and the feature deny lists", async () => {
	const data = mkdtempSync(join(tmpdir(), "dotz-claude-deny-"));
	writeFileSync(join(data, "RULES.md"), "## Rules\n- be nice\n\n## Blocked commands\n- deny: git\\s+push | pushing is an external action\n- deny: ( | broken regex is skipped\n\n## Later\n- deny: rm | not in the section\n");
	mkdirSync(join(data, "features", "no-drop"), { recursive: true });
	writeFileSync(join(data, "features", "no-drop", "feature.md"), "---\nname: No drop\nwhat: refuses DROP TABLE\ntrigger: 도구 실행 직전\nstage: tools\ndeny:\n  - DROP\\s+TABLE | tables are not dropped\n---\nbody\n");
	expect(denyReason("git push origin main", data, data)).toContain("pushing is an external action");
	expect(denyReason("echo ( ok", data, data)).toBeUndefined();
	expect(denyReason("rm -rf x", data, data)).toBeUndefined();
	expect(denyReason("psql -c 'drop table users'", data, data)).toContain("tables are not dropped");

	// The hook as Claude Code runs it: JSON on stdin, exit code 2 and the reason on stderr to block.
	const run = async (payload: unknown) => {
		const proc = Bun.spawn([process.execPath, join(import.meta.dir, "claude-deny-hook.ts")], { cwd: data, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, DOTZ_DIR: data } });
		proc.stdin.write(JSON.stringify(payload));
		proc.stdin.end();
		return { code: await proc.exited, err: await new Response(proc.stderr).text() };
	};
	const blocked = await run({ tool_name: "Bash", tool_input: { command: "git push" } });
	expect(blocked.code).toBe(2);
	expect(blocked.err).toContain("pushing is an external action");
	expect((await run({ tool_name: "Bash", tool_input: { command: "ls" } })).code).toBe(0);
	expect((await run({ tool_name: "Read", tool_input: { file_path: "git push" } })).code).toBe(0);
	expect((await run("not an object")).code).toBe(0);

	// No answer in time (here: stdin never closes) blocks instead of letting Claude Code run the command after its own hook
	// timeout. A real process and a real (short) deadline: the timeout is the hook process's own behaviour under test.
	const stuck = Bun.spawn([process.execPath, join(import.meta.dir, "claude-deny-hook.ts")], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, DOTZ_DIR: data, DOTZ_HOOK_DEADLINE_MS: "200" } });
	expect(await stuck.exited).toBe(2);
	expect((await new Response(stuck.stderr).text()).trim()).not.toBe("");
	stuck.stdin.end();
	// Unreadable input blocks too.
	const bad = Bun.spawn([process.execPath, join(import.meta.dir, "claude-deny-hook.ts")], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, DOTZ_DIR: data } });
	bad.stdin.write("{not json");
	bad.stdin.end();
	expect(await bad.exited).toBe(2);
});

test("recentExchanges reads a saved Claude Code session by id, keeping prompts and final answers only", () => {
	const config = mkdtempSync(join(tmpdir(), "dotz-claude-sessions-"));
	const id = "11111111-2222-4333-8444-555555555555";
	mkdirSync(join(config, "projects", "-work-x"), { recursive: true });
	const entry = (type: string, message: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ type, message, ...extra });
	writeFileSync(
		join(config, "projects", "-work-x", `${id}.jsonl`),
		[
			JSON.stringify({ type: "queue-operation", operation: "enqueue" }),
			entry("user", { role: "user", content: "first question" }),
			entry("assistant", { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", name: "Bash", input: {} }] }),
			entry("user", { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "out" }] }),
			entry("assistant", { role: "assistant", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: "first answer" }] }),
			entry("user", { role: "user", content: "<local-command-stdout>Compacted</local-command-stdout>" }),
			entry("user", { role: "user", content: "side question" }, { isSidechain: true }),
			entry("user", { role: "user", content: [{ type: "text", text: "second question" }] }),
			entry("assistant", { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "second answer" }] }),
		].join("\n"),
	);
	const before = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = config;
	try {
		expect(recentExchanges(id)).toBe("IN: first question\n\nYOU: first answer\n\nIN: second question\n\nYOU: second answer");
		expect(recentExchanges(join(config, "projects", "-work-x", `${id}.jsonl`))).toContain("YOU: second answer");
		expect(recentExchanges("99999999-2222-4333-8444-555555555555")).toBeUndefined();
		expect(recentExchanges("not-an-id")).toBeUndefined();
	} finally {
		if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = before;
	}
});

test("detect: a missing binary says why, a present one gives path and version", async () => {
	const missing = await detectBinary("dotz-no-such-binary-xyz");
	expect(missing.installed).toBe(false);
	expect(missing.reason).toBeTruthy();
	const present = await detectBinary(process.execPath);
	expect(present.installed).toBe(true);
	expect(present.version).toMatch(/^\d+\.\d+\.\d+/);
	expect(present.path).toBe(process.execPath);
});

test("recentExchanges lists the paths Claude's edit tools touched, most recent first, and never reads shell commands", () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-claude-files-"));
	const file = join(dir, "session.jsonl");
	const call = (name: string, input: Record<string, unknown>) => JSON.stringify({ type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", name, input }] } });
	const text = (role: string, t: string) => JSON.stringify({ type: role, message: { role, stop_reason: "end_turn", content: [{ type: "text", text: t }] } });
	writeFileSync(file, [text("user", "fix it"), call("Edit", { file_path: "/work/a.ts", old_string: "x", new_string: "y" }), call("Bash", { command: "echo ghp_SECRETTOKEN > /work/leak.txt" }), call("Write", { file_path: "/work/b.ts", content: "body" }), call("NotebookEdit", { notebook_path: "/work/n.ipynb", new_source: "" }), call("Edit", { file_path: "/work/a.ts" }), text("assistant", "done")].join("\n"));
	const out = recentExchanges(file)!;
	expect(out).toBe("IN: fix it\n\nYOU: done\n\nFiles touched:\n- /work/a.ts\n- /work/n.ipynb\n- /work/b.ts");
	expect(out).not.toContain("SECRETTOKEN");
});

test("DOTZ_NET_SESSION=1 writes a catch-all PreToolUse matcher while normal sessions keep the narrower matcher", () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-claude-net-"));
	const savedNet = process.env.DOTZ_NET_SESSION;
	try {
		delete process.env.DOTZ_NET_SESSION;
		const normal = spawnScripted({ role: "orchestrator", cwd: dir, model: "anthropic/claude-haiku-5-5", env: { DOTZ_DIR: dir } }).script;
		const normalSettingsPath = normal.cmd[normal.cmd.indexOf("--settings") + 1]!;
		const normalSettings = JSON.parse(readFileSync(normalSettingsPath, "utf8"));
		expect(normalSettings.hooks.PreToolUse[0].matcher).toBe("Bash|Edit|Write|MultiEdit|NotebookEdit");

		const netViaOpts = spawnScripted({ role: "orchestrator", cwd: dir, model: "anthropic/claude-haiku-5-5", env: { DOTZ_DIR: dir, DOTZ_NET_SESSION: "1" } }).script;
		const netSettingsPath = netViaOpts.cmd[netViaOpts.cmd.indexOf("--settings") + 1]!;
		expect(netSettingsPath).not.toBe(normalSettingsPath);
		const netSettings = JSON.parse(readFileSync(netSettingsPath, "utf8"));
		expect(netSettings.hooks.PreToolUse[0].matcher).toBe(".*");
		expect(netSettings.hooks.PreToolUse[0].hooks[0].command).toContain("claude-deny-hook.ts");

		process.env.DOTZ_NET_SESSION = "1";
		const netViaEnv = spawnScripted({ role: "orchestrator", cwd: dir, model: "anthropic/claude-haiku-5-5", env: { DOTZ_DIR: dir } }).script;
		const envSettings = JSON.parse(readFileSync(netViaEnv.cmd[netViaEnv.cmd.indexOf("--settings") + 1]!, "utf8"));
		expect(envSettings.hooks.PreToolUse[0].matcher).toBe(".*");
	} finally {
		if (savedNet === undefined) delete process.env.DOTZ_NET_SESSION;
		else process.env.DOTZ_NET_SESSION = savedNet;
		rmSync(dir, { recursive: true, force: true });
	}
});
