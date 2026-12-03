import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeProbes, withRealProbes } from "./claude-probes.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SpawnOpts } from "./types.ts";

function fakeClaude(init: Record<string, unknown>, hook = true, answer = "TANGERINE-7"): RuntimeAdapter & { spawned: SpawnOpts[] } {
	const spawned: SpawnOpts[] = [];
	return {
		id: "claude",
		caps: { steer: "native", subagents: "live", contextNumbers: "exact", compact: "slash", sessionTranscript: true, promptCacheKeepalive: true },
		spawned,
		start(o) {
			spawned.push(o);
			const queue: AgentEvent[] = [];
			let wake: (() => void) | undefined;
			const exit = Promise.withResolvers<number>();
			const proc: AgentProcess & { lastInitFrame: Record<string, unknown> } = {
				lastInitFrame: init,
				pid: 1,
				exited: exit.promise,
				events: (async function* () {
					for (;;) {
						while (queue.length) yield queue.shift()!;
						await new Promise<void>(r => (wake = r));
					}
				})(),
				send() {
					if (hook && o.codingHarness) writeFileSync(join(o.codingHarness, "hook-ran"), "");
					queue.push({ type: "turn_start" }, { type: "assistant", text: answer, stop: "stop" }, { type: "turn_end" });
					wake?.();
				},
				abort() {},
				compact() {},
				refreshUsage() {},
				refreshSession() {},
				watchSubagents() {},
				kill: () => exit.resolve(0),
			};
			return proc;
		},
		classifyError: () => undefined,
		recentExchanges: () => undefined,
		detect: async () => ({ installed: true }),
	};
}

const clean = {
	plugins: [{ name: "dotz-probe-harness", path: "/x" }, { name: "cc-plugin-verbs", path: "builtin" }],
	mcp_servers: [{ name: "dotz" }],
	skills: ["dotz-probe-harness:probe-skill", "simplify"],
	agents: ["Explore", "dotz-probe-harness:probe-agent"],
};

mkdirSync(join(process.env.CLAUDE_CONFIG_DIR!, "skills", "owner-skill"), { recursive: true });

const isolation = (adapter: RuntimeAdapter) => withRealProbes(() => makeProbes(adapter).user_isolation!({ cwd: mkdtempSync(join(tmpdir(), "dotz-claude-iso-")), model: "haiku", log: () => {}, timeoutMs: 5000 }));

test("user_isolation starts a lane with a payload of its own and passes when only that plugin, dotz's MCP server and built-ins loaded", async () => {
	const adapter = fakeClaude(clean);
	const r = await isolation(adapter);
	expect(r).toMatchObject({ result: "ok" });
	expect(adapter.spawned[0]!.codingHarness).toEndWith(".dotz-probe-payload");
});

test("user_isolation fails for an owner's plugin, MCP server or skill beside the payload, a payload that did not load, and a hook that did not run", async () => {
	expect((await isolation(fakeClaude({ ...clean, plugins: [...clean.plugins, { name: "owner-plugin", path: "/home" }] }))).note).toContain("plugin owner-plugin");
	expect((await isolation(fakeClaude({ ...clean, mcp_servers: [{ name: "dotz" }, { name: "owner-mail" }] }))).note).toContain("MCP server owner-mail");
	expect((await isolation(fakeClaude({ ...clean, skills: [...clean.skills, "owner-skill"] }))).note).toContain("skill owner-skill");
	expect((await isolation(fakeClaude({ ...clean, skills: ["simplify"] }))).note).toContain("did not load");
	expect((await isolation(fakeClaude(clean, false))).note).toContain("hook did not run");
	expect((await isolation(fakeClaude({ ...clean, memory_paths: { auto: "/home/you/.claude/projects/x/memory/" } }))).note).toContain("auto-memory is loaded");
	expect((await isolation(fakeClaude({ ...clean, agents: [...clean.agents, "dotz-probe-harness:probe-omp-agent"] }))).note).toContain("Claude Code agents are not what loaded");
	expect((await isolation(fakeClaude({ ...clean, agents: ["Explore"] }))).note).toContain("Claude Code agents are not what loaded");
	expect((await isolation(fakeClaude(clean, true, "I cannot use that skill"))).note).toContain("skill:// reference was not read");
});

test("user_isolation surfaces a turn error when the CLI fails before sending an init frame", async () => {
	const adapter: RuntimeAdapter = {
		id: "claude",
		caps: { steer: "native", subagents: "live", contextNumbers: "exact", compact: "slash", sessionTranscript: true, promptCacheKeepalive: true },
		start() {
			const queue: AgentEvent[] = [];
			let wake: (() => void) | undefined;
			const exit = Promise.withResolvers<number>();
			return {
				pid: 1,
				exited: exit.promise,
				events: (async function* () {
					for (;;) {
						while (queue.length) yield queue.shift()!;
						await new Promise<void>(r => (wake = r));
					}
				})(),
				send() {
					queue.push(
						{ type: "turn_start" },
						{ type: "assistant", text: "", stop: "error", error: { text: "Not logged in", kind: "owner", compaction: false } },
						{ type: "turn_end" },
					);
					wake?.();
				},
				abort() {},
				compact() {},
				refreshUsage() {},
				refreshSession() {},
				watchSubagents() {},
				kill: () => exit.resolve(0),
			};
		},
		classifyError: () => undefined,
		recentExchanges: () => undefined,
		detect: async () => ({ installed: true }),
	};
	expect(await isolation(adapter)).toEqual({ result: "fail", note: "Not logged in" });
});
