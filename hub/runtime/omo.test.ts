import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import dotz, { shellText } from "../../extension/index.ts";
import { cfg } from "../config.ts";
import { jsonZod, params } from "../../extension/schema.ts";
import { eventsFromFrame } from "./omp.ts";
import { hostsOf, listHosts } from "./omo-hosts.ts";
import { workerRoutesOf } from "../worker-routes.ts";
import { LOOKUP_MODEL, omo, ORCHESTRATOR_WORKERS, omoArgs, omoConfigFile, omoSelector, orchestratorWorkerModel, parseJsonc, translateFrame, WORKER_CATEGORIES, WORKER_RULE, WORKER_TASK, writeOrchestratorProfile, writeWorkerProfile } from "./omo.ts";

test("a lane's worker model becomes a dotz profile of omo.json with difficulty-based category routing and fallbacks; other keys stay", () => {
	const file = join(mkdtempSync(join(tmpdir(), "omo-home-")), "omo.json");
	writeFileSync(file, JSON.stringify({ categories: { quick: { model: "x/y" } }, profiles: { mine: { categories: {} } } }));
	const anchor = "anthropic/claude-sonnet-5-5:high";
	const routes = workerRoutesOf(anchor);
	const expectedOf = (selector: string) => {
		const mapped = omoSelector(selector);
		const i = mapped.lastIndexOf(":");
		return { model: mapped.slice(0, i), reasoning: mapped.slice(i + 1) };
	};
	const name = writeWorkerProfile({ workerModel: anchor, workerFallback: ["anthropic/claude-opus-5-5:medium"], workerSlots: 2 }, file);
	expect(name).toBe("dotz-workers-anthropic-claude-sonnet-5-5-high");
	const doc = JSON.parse(readFileSync(file, "utf8"));
	expect(doc.categories).toEqual({ quick: { model: "x/y" } });
	expect(doc.profiles.mine).toEqual({ categories: {} });
	expect(Object.keys(doc.profiles[name!].categories)).toEqual(WORKER_CATEGORIES);
	expect(doc.profiles[name!].categories.quick.models[0]).toEqual(expectedOf(routes.light.selector));
	expect(doc.profiles[name!].categories["unspecified-low"].models[0]).toEqual(expectedOf(routes.light.selector));
	expect(doc.profiles[name!].categories["unspecified-high"].models).toEqual([
		{ model: "anthropic-subscription/claude-sonnet-5-5", reasoning: "high" },
		{ model: "anthropic-subscription/claude-opus-5-5", reasoning: "medium" },
	]);
	expect(doc.profiles[name!].categories.writing.models[0]).toEqual(expectedOf(routes.standard.selector));
	expect(doc.profiles[name!].categories["deep-high"].models[0]).toEqual(expectedOf(routes.hard.selector));
	expect(doc.profiles[name!].categories.ultrabrain.models[0]).toEqual(expectedOf(routes.hard.selector));
	expect(doc.profiles[name!].categories.architect.models[0]).toEqual(expectedOf(routes.hard.selector));
	expect(doc.profiles[name!].categories.quick.models).toContainEqual({ model: "anthropic-subscription/claude-sonnet-5-5", reasoning: "high" });
	expect(doc.profiles[name!].task).toEqual({ max_depth: 2, process_runner: "child-process", default_execution_mode: "process", resident_idle_timeout_ms: 300_000, default_concurrency: 2, global_concurrency: 2 });
	for (const c of WORKER_CATEGORIES) expect(doc.profiles[name!].categories[c].prompt_append).toBe(WORKER_RULE);
	expect(WORKER_RULE).toContain("[fail]");
	expect(doc.profiles[name!].memory).toEqual({ enabled: false });
	expect(omo.caps.modeInSystem).toBe(true);
});

test("lanes.max_workers and lanes.worker_idle_min set the lane profile's worker cap and release time; the orchestrator's workers are not capped", () => {
	const saved = cfg.lanes;
	try {
		cfg.lanes = { ...cfg.lanes, max_workers: 3, worker_idle_min: 2 };
		const file = join(mkdtempSync(join(tmpdir(), "omo-home-")), "omo.json");
		const name = writeWorkerProfile({ workerModel: "anthropic/claude-sonnet-5-5:high" }, file)!;
		expect(JSON.parse(readFileSync(file, "utf8")).profiles[name].task).toMatchObject({ default_concurrency: 3, global_concurrency: 3, resident_idle_timeout_ms: 120_000 });
		cfg.lanes = { ...cfg.lanes, max_workers: 0, worker_idle_min: -1 };
		const bad = JSON.parse(readFileSync(file, "utf8"));
		writeWorkerProfile({ workerModel: "anthropic/claude-sonnet-5-5:high" }, file);
		const task = JSON.parse(readFileSync(file, "utf8")).profiles[name].task;
		expect(bad.profiles[name].task.global_concurrency).toBe(3);
		expect(task.global_concurrency).toBeUndefined();
		expect(task.resident_idle_timeout_ms).toBe(300_000);
		writeWorkerProfile({ workerModel: "anthropic/claude-sonnet-5-5:high", workerSlots: 4 }, file);
		expect(JSON.parse(readFileSync(file, "utf8")).profiles[name].task).toMatchObject({ default_concurrency: 4, global_concurrency: 4 });
		writeOrchestratorProfile(file, "anthropic/claude-sonnet-5-5:high", []);
		expect(JSON.parse(readFileSync(file, "utf8")).profiles[ORCHESTRATOR_WORKERS].task.global_concurrency).toBeUndefined();
	} finally {
		cfg.lanes = saved;
	}
});

test("omp's anthropic provider maps to OmO's subscription provider; others and the thinking level pass through", () => {
	expect(omoSelector("anthropic/claude-opus-5-5:medium")).toBe("anthropic-subscription/claude-opus-5-5:medium");
	expect(omoSelector("openai-codex/gpt-5.5:high")).toBe("openai-codex/gpt-5.5:high");
});

test("spawn arguments: rpc mode, mapped model, dotz extension, no OmO fallback chain, --session to resume", () => {
	const args = omoArgs({ role: "orchestrator", cwd: "/tmp", model: "anthropic/claude-opus-5-5:medium", env: {}, resume: "/s/a.jsonl" });
	expect(args.slice(1, 5)).toEqual(["--mode", "rpc", "--model", "anthropic-subscription/claude-opus-5-5:medium"]);
	expect(args).toContain("--no-model-fallback");
	expect(args).toContain("--omo-senpi-memory-disabled");
	expect(args).toContain("--no-ask-user");
	expect(args[args.indexOf("--extension") + 1]).toEndWith("extension/index.ts");
	expect(args.slice(-2)).toEqual(["--session", "/s/a.jsonl"]);
});

test("OmO compaction frames become the hub's compaction events; a requested one is reported once (by the compact response)", () => {
	const kinds = (f: Parameters<typeof translateFrame>[0]) => eventsFromFrame(translateFrame(f), new Map()).filter(e => e.type === "compaction");
	expect(kinds({ type: "compaction_end", reason: "threshold", result: {} } as never)).toEqual([{ type: "compaction", state: "done" }]);
	expect(kinds({ type: "compaction_end", reason: "threshold", errorMessage: "Compaction failed: x" } as never)).toEqual([{ type: "compaction", state: "error", error: "Compaction failed: x", requested: false }]);
	expect(kinds({ type: "compaction_end", reason: "manual", result: {} } as never)).toEqual([]);
	expect(kinds({ type: "response", command: "compact", success: true, data: {} })).toEqual([{ type: "compaction", state: "done", tokensBefore: undefined }]);
});

test("rpc hosts are matched to the dotz-started omo process by pid and start time, never a reused pid", () => {
	const root = mkdtempSync(join(tmpdir(), "omo-hosts-"));
	const host = (shard: string, pid: number, start: string) => {
		mkdirSync(join(root, shard, "generations", "g"), { recursive: true });
		writeFileSync(join(root, shard, "endpoint.json"), JSON.stringify({ socket: `/s/${shard}.sock` }));
		writeFileSync(join(root, shard, "generations", "g", "owner.json"), JSON.stringify({ owner: { pid, startTime: start } }));
	};
	const at = Date.parse("2026-10-19T14:00:39Z");
	host("a", 4242, "Mon Oct 19 14:00:39 2026 UTC");
	host("b", 4242, "Mon Oct 19 18:00:00 2026 UTC");
	host("c", 777, "Mon Oct 19 14:00:39 2026 UTC");
	expect(hostsOf({ pid: 4242, at }, listHosts(root)).map(h => h.socket)).toEqual(["/s/a.sock"]);
});

test("deny lines see OmO's eval cells as shell text, and an eval's summary becomes the call's intent", () => {
	expect(shellText({ toolName: "eval", input: { code: "await Bun.$`agent-discord send x`" } })).toContain("agent-discord");
	expect(shellText({ toolName: "bash", input: { command: "ls" } })).toBe("ls");
	expect(shellText({ toolName: "read", input: { path: "x" } })).toBeUndefined();
	expect(translateFrame({ type: "tool_execution_start", toolName: "eval", toolCallId: "t", args: { summary: "run tests" } } as never).intent).toBe("run tests");
});

test("tool parameters without zod are plain JSON Schema with required keys", () => {
	const z = jsonZod;
	const schema = params(z.object({ action: z.enum(["add", "list"]), est: z.number().min(0).max(100).optional(), tags: z.array(z.string()).optional() }));
	expect(schema).toEqual({
		type: "object",
		properties: { action: { type: "string", enum: ["add", "list"] }, est: { type: "number", minimum: 0, maximum: 100 }, tags: { type: "array", items: { type: "string" } } },
		required: ["action"],
		additionalProperties: false,
	});
});

test("on a host without zod (OmO) every orchestrator and lane tool registers: a missing schema builder drops them all", async () => {
	const load = async (role: "DOTZ_ORCHESTRATOR" | "DOTZ_LANE") => {
		const names: string[] = [];
		const host = new Proxy({ registerTool: (t: { name: string; parameters: unknown }) => names.push(t.name) } as Record<string, unknown>, {
			get: (o, k) => (k in o ? o[k as string] : k === "then" || k === "zod" ? undefined : () => undefined),
		});
		const saved = { ...process.env };
		// Exactly one role in a top-level session, whatever the runner's own environment holds (a lane worker's shell has
		// DOTZ_LANE and OMO_SENPI_TASK_DEPTH set, which would select the task-worker profile instead).
		for (const k of ["DOTZ_ORCHESTRATOR", "DOTZ_LANE", "OMO_SENPI_TASK_DEPTH"]) delete process.env[k];
		process.env[role] = role === "DOTZ_LANE" ? "probe" : "1";
		try {
			await dotz(host);
		} finally {
			process.env = saved;
		}
		return names;
	};
	expect(await load("DOTZ_ORCHESTRATOR")).toEqual(expect.arrayContaining(["dotz_send", "dotz_lane", "dotz_schedule", "dotz_watch", "dotz_verify"]));
	expect(await load("DOTZ_LANE")).toContain("dotz_verify");
});

test("lookup work (the quick category) runs Sonnet 5.5 medium first, then the orchestrator's models; on an API-key entry it follows the worker", () => {
	const file = join(mkdtempSync(join(tmpdir(), "omo-home-")), "omo.json");
	writeOrchestratorProfile(file, "anthropic/claude-opus-5-5:high", [{ model: "anthropic/claude-sonnet-5-5:medium", when: "quota" as const }]);
	const cats = JSON.parse(readFileSync(file, "utf8")).profiles[ORCHESTRATOR_WORKERS].categories;
	expect(LOOKUP_MODEL).toBe("anthropic/claude-sonnet-5-5:medium");
	expect(cats.quick.models).toEqual([{ model: "anthropic-subscription/claude-sonnet-5-5", reasoning: "medium" }, { model: "anthropic-subscription/claude-opus-5-5", reasoning: "high" }]);
	expect(cats["unspecified-high"].models[0]).toEqual({ model: "anthropic-subscription/claude-opus-5-5", reasoning: "high" });
	expect(cats.quick.prompt_append).toBe(WORKER_RULE);
	writeOrchestratorProfile(file, "anthropic-apikey/claude-opus-5-5:high", [], null);
	expect(JSON.parse(readFileSync(file, "utf8")).profiles[ORCHESTRATOR_WORKERS].categories.quick.models).toEqual([{ model: "anthropic-apikey/claude-opus-5-5", reasoning: "high" }]);
});

// The lookup model is the install's setting (config.json models.lookups); the ids here are made up.
function quickOf(lookups: unknown, lookup?: string | null) {
	const saved = cfg.models;
	const file = join(mkdtempSync(join(tmpdir(), "omo-home-")), "omo.json");
	try {
		cfg.models = lookups === undefined ? undefined : ({ lookups } as typeof cfg.models);
		if (lookup === undefined) writeOrchestratorProfile(file, "acme/main-1:high", []);
		else writeOrchestratorProfile(file, "acme/main-1:high", [], lookup);
	} finally {
		cfg.models = saved;
	}
	return JSON.parse(readFileSync(file, "utf8")).profiles[ORCHESTRATOR_WORKERS].categories as Record<string, { models: Array<{ model: string; reasoning: string }> }>;
}
const DEFAULT_QUICK = { model: "anthropic-subscription/claude-sonnet-5-5", reasoning: "medium" };

test("a configured lookup model is the first model of the quick category; other categories keep the orchestrator's", () => {
	const cats = quickOf({ model: "acme/scout-1", thinking: "low" });
	expect(cats.quick.models).toEqual([{ model: "acme/scout-1", reasoning: "low" }, { model: "acme/main-1", reasoning: "high" }]);
	expect(cats["unspecified-high"].models[0]).toEqual({ model: "acme/main-1", reasoning: "high" });
	expect(quickOf({ model: "acme/scout-1" }).quick.models[0]).toEqual({ model: "acme/scout-1", reasoning: "medium" });
	expect(quickOf({ thinking: "high" }).quick.models[0]).toEqual({ ...DEFAULT_QUICK, reasoning: "high" });
	expect(quickOf({ model: "anthropic/scout-1", thinking: "low" }).quick.models[0]).toEqual({ model: "anthropic-subscription/scout-1", reasoning: "low" });
});

test("no lookup setting, an empty one or a malformed one gives the built-in default first in the quick category", () => {
	expect(LOOKUP_MODEL).toBe("anthropic/claude-sonnet-5-5:medium");
	for (const setting of [undefined, {}, { model: "", thinking: "" }, { model: 42 }, { model: "no-provider" }, { model: "acme/scout-1 extra" }, { thinking: "turbo" }, "acme/scout-1", null, []]) {
		expect(quickOf(setting).quick.models[0]).toEqual(DEFAULT_QUICK);
	}
});

test("on an API-key entry the lookup setting is ignored: lookups follow the worker", () => {
	const cats = quickOf({ model: "acme/scout-1", thinking: "low" }, null);
	expect(cats.quick.models).toEqual([{ model: "acme/main-1", reasoning: "high" }]);
});

test("the orchestrator's task workers get a dotz profile too: child processes, memory off, every category on the subscription (never the API key), the owner's own config untouched", () => {
	const file = join(mkdtempSync(join(tmpdir(), "omo-home-")), "omo.json");
	writeFileSync(file, JSON.stringify({ categories: { quick: { model: "x/y" } }, profiles: { mine: { categories: {} } } }));
	const chain = [{ model: "anthropic/claude-opus-5-5:high", key_file: "fake-key" }, { model: "anthropic/claude-opus-5-5:medium", when: "quota" as const }];
	expect(writeOrchestratorProfile(file, "anthropic/claude-sonnet-5-5:high", chain)).toBe(ORCHESTRATOR_WORKERS);
	const doc = JSON.parse(readFileSync(file, "utf8"));
	expect(doc.categories).toEqual({ quick: { model: "x/y" } });
	expect(doc.profiles.mine).toEqual({ categories: {} });
	const p = doc.profiles[ORCHESTRATOR_WORKERS];
	expect(p.task).toEqual({ ...WORKER_TASK, resident_idle_timeout_ms: 300_000 });
	expect(p.memory).toEqual({ enabled: false });
	expect(Object.keys(p.categories).sort()).toEqual([...WORKER_CATEGORIES].sort());
	for (const c of WORKER_CATEGORIES.filter(c => c !== "quick")) {
		expect(p.categories[c].models).toEqual([{ model: "anthropic-subscription/claude-sonnet-5-5", reasoning: "high" }, { model: "anthropic-subscription/claude-opus-5-5", reasoning: "medium" }]);
		expect(p.categories[c].models.some((m: { model: string }) => m.model.startsWith("anthropic/"))).toBe(false);
	}
});

for (const [role, value] of [["DOTZ_LANE", "probe"], ["DOTZ_ORCHESTRATOR", "1"]] as const)
test(`an OmO task worker of ${role === "DOTZ_LANE" ? "a lane" : "the orchestrator"} (its environment + OMO_SENPI_TASK_DEPTH) gets the output caps, the owner's rules and the 5-minute cache, and of its tools only the deferred dotz_recall`, async () => {
	const names: string[] = [];
	const handlers: Record<string, (e: any, ctx?: any) => any> = {};
	const host = new Proxy({ registerTool: (t: { name: string }) => names.push(t.name), on: (n: string, fn: (e: any) => any) => (handlers[n] = fn) } as Record<string, unknown>, {
		get: (o, k) => (k in o ? o[k as string] : k === "then" || k === "zod" ? undefined : () => undefined),
	});
	const saved = { role: process.env[role], depth: process.env.OMO_SENPI_TASK_DEPTH };
	process.env[role] = value;
	process.env.OMO_SENPI_TASK_DEPTH = "1";
	try {
		await dotz(host);
		expect(names).toEqual(["dotz_recall"]);
		const big = Array.from({ length: 1000 }, (_, i) => `${i} ${"x".repeat(95)}`).join("\n");
		const capped = handlers.tool_result!({ toolName: "read", input: { path: "/x" }, content: [{ type: "text", text: big }] });
		expect(capped.content[0].text.length).toBeLessThan(61_000);
		expect(handlers.tool_call!({ toolName: "bash", input: { command: "echo ok" } })).toBeUndefined();
		const payload = handlers.before_provider_request!({ payload: { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }] } }, {});
		expect(payload.system[0].cache_control).toEqual({ type: "ephemeral" });
	} finally {
		for (const [key, was] of [[role, saved.role], ["OMO_SENPI_TASK_DEPTH", saved.depth]] as const) {
			if (was === undefined) delete process.env[key];
			else process.env[key] = was;
		}
	}
});

test("light profile: tools dotz never uses are left out (goal loop, html viewer; the orchestrator also lsp, workpool, pty resize); every tool dotz relies on stays", () => {
	const excluded = (role: "orchestrator" | "lane") => {
		const args = omoArgs({ role, cwd: "/tmp", model: "anthropic/claude-opus-5-5:medium", env: {} });
		return args.includes("--exclude-tools") ? args[args.indexOf("--exclude-tools") + 1]!.split(",") : [];
	};
	expect(excluded("lane")).toEqual(["create_goal", "get_goal", "update_goal", "show_html_page"]);
	expect(excluded("orchestrator")).toEqual(["create_goal", "get_goal", "update_goal", "show_html_page", "lsp_diagnostics", "lsp_find_references", "lsp_goto_definition", "lsp_prepare_rename", "lsp_rename", "lsp_symbols", "workpool", "bash_resize"]);
	for (const role of ["orchestrator", "lane"] as const)
		for (const kept of ["task", "task_output", "task_send", "task_cancel", "memory", "eval", "edit", "write", "Read", "todo", "web_search", "webfetch", "tool_search", "bash_output", "bash_input", "kill_bash"]) expect(excluded(role)).not.toContain(kept);
	expect(excluded("lane")).not.toContain("lsp_diagnostics");
	expect(excluded("lane")).not.toContain("workpool");
});


test("the profile goes to the user config OmO reads: omo.jsonc when it exists, else omo.json; OMO_USER_CONFIG wins", () => {
	const home = mkdtempSync(join(tmpdir(), "omo-home-"));
	expect(omoConfigFile({ HOME: home })).toBe(join(home, ".omo", "omo.json"));
	mkdirSync(join(home, ".omo"));
	writeFileSync(join(home, ".omo", "omo.json"), "{}");
	expect(omoConfigFile({ HOME: home })).toBe(join(home, ".omo", "omo.json"));
	writeFileSync(join(home, ".omo", "omo.jsonc"), "{}");
	expect(omoConfigFile({ HOME: home })).toBe(join(home, ".omo", "omo.jsonc"));
	expect(omoConfigFile({ HOME: home, OMO_USER_CONFIG: "/x/omo.json" })).toBe("/x/omo.json");
});

// The Mac mini's ~/.omo/omo.jsonc (2026-10-27), shortened: comments, the owner's categories, no profiles.
const OWNER_JSONC = `{
  "$schema": "https://example.test/omo.schema.json",
  // User rule 2026-09-29: never Haiku; use Sonnet where omo defaults to Haiku.
  "agents": { "explore": { "model": "anthropic-subscription/claude-sonnet-5-5", "reasoning": "medium" } },
  "categories": {
    // 2026-09-30: route GPT-default categories to Opus high.
    "quick": { "model": "anthropic-subscription/claude-sonnet-5-5", "reasoning": "medium" },
    "deep-low": { "model": "anthropic-subscription/claude-opus-5-5", "reasoning": "medium" }, /* trailing comma below */
  },
}
`;

test("an owner's commented omo.jsonc gets the orchestrator profile in place: comments and categories kept, a rewrite replaces it", () => {
	const file = join(mkdtempSync(join(tmpdir(), "omo-home-")), "omo.jsonc");
	writeFileSync(file, OWNER_JSONC);
	expect(writeOrchestratorProfile(file, "anthropic/claude-opus-5-5:medium", [])).toBe(ORCHESTRATOR_WORKERS);
	const text = readFileSync(file, "utf8");
	expect(text).toContain("// User rule 2026-09-29: never Haiku");
	expect(text).toContain("/* trailing comma below */");
	const doc = parseJsonc(text) as any;
	expect(doc.categories.quick).toEqual({ model: "anthropic-subscription/claude-sonnet-5-5", reasoning: "medium" });
	expect(doc.profiles[ORCHESTRATOR_WORKERS].categories["unspecified-high"].models).toEqual([{ model: "anthropic-subscription/claude-opus-5-5", reasoning: "medium" }]);
	// The model switched in place (or a restart on a fallback entry): the same profile is replaced, nothing is appended.
	writeOrchestratorProfile(file, "anthropic/claude-sonnet-5-5:high", []);
	const again = readFileSync(file, "utf8");
	expect(again.match(/dotz-orchestrator-workers/g)).toHaveLength(1);
	expect((parseJsonc(again) as any).profiles[ORCHESTRATOR_WORKERS].categories["deep-low"].models).toEqual([{ model: "anthropic-subscription/claude-sonnet-5-5", reasoning: "high" }]);
	expect(again).toContain("// 2026-09-30: route GPT-default categories to Opus high.");
	// A lane's profile lands beside it in the same profiles object.
	const lane = writeWorkerProfile({ workerModel: "anthropic/claude-sonnet-5-5:high" }, file)!;
	expect(Object.keys((parseJsonc(readFileSync(file, "utf8")) as any).profiles).sort()).toEqual([ORCHESTRATOR_WORKERS, lane].sort());
	// A config dotz cannot read is left alone.
	writeFileSync(file, "{ broken");
	expect(writeOrchestratorProfile(file, "anthropic/claude-opus-5-5:medium", [])).toBeUndefined();
	expect(readFileSync(file, "utf8")).toBe("{ broken");
});

test("the orchestrator's workers run on the model the orchestrator starts on, not the subagent model; its fallbacks follow", () => {
	const saved = cfg.models;
	try {
		cfg.models = { orchestrator: { model: "anthropic/claude-opus-5-5", thinking: "medium", fallback: [{ model: "anthropic/claude-sonnet-5-5:high", when: "quota" }] }, workers: { model: "anthropic/claude-haiku-4-5", thinking: "low" } };
		const file = join(mkdtempSync(join(tmpdir(), "omo-home-")), "omo.json");
		writeOrchestratorProfile(file);
		expect(JSON.parse(readFileSync(file, "utf8")).profiles[ORCHESTRATOR_WORKERS].categories["deep-low"].models).toEqual([
			{ model: "anthropic-subscription/claude-opus-5-5", reasoning: "medium" },
			{ model: "anthropic-subscription/claude-sonnet-5-5", reasoning: "high" },
		]);
	} finally {
		cfg.models = saved;
	}
	expect(orchestratorWorkerModel({ role: "orchestrator", cwd: "/tmp", model: "anthropic/claude-opus-5-5:medium", env: {} })).toBe("anthropic/claude-opus-5-5:medium");
	// On an API-key entry whose workers stay on the subscription: the entry's own model on the subscription, never the key provider.
	const key = { DOTZ_KEY_PROVIDER: JSON.stringify({ id: "anthropic-apikey", baseModel: "anthropic/claude-opus-5-5", models: [{ id: "claude-opus-5-5" }] }), DOTZ_KEY_VALUE: "sk-test" };
	expect(orchestratorWorkerModel({ role: "orchestrator", cwd: "/tmp", model: "anthropic-apikey/claude-opus-5-5:medium", env: key })).toBe("anthropic/claude-opus-5-5:medium");
});
