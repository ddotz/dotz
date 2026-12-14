import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AGY_ROTATE_TOKENS,
	CONFIG_FILE,
	DATA_DIR,
	DEFAULTS,
	HUB_TOKEN,
	cfg,
	modelRuntimeOf,
	modelRuntimes,
	pinnedModels,
	rotateTokensFor,
	setModelRuntime,
	setPinnedModel,
	updateModels,
} from "./config.ts";
import { VerifyRequired, contextView, ensureRuntimeReady, modelCommandChange, modelsView, runCommand, sessionModel, setModelBinding, targetView } from "./control.ts";
import { setLaneWorker } from "./models-control.ts";
import { usesOmo, usesOmp } from "./credential-stores.ts";
import { CROSS_WORKER_SYSTEM_NOTE, runCrossWorker } from "./cross-worker.ts";
import { emit } from "./events.ts";
import { lanes, stopLane } from "./lanes.ts";
import type { MailDeps } from "./mail.ts";
import { orch, start as startOrchestrator, stop as stopOrchestrator } from "./orchestrator.ts";
import { anthropicUsage, rateLimitDelay, type ModelInfo } from "./providers.ts";
import { defaultForRole, effectiveRoleModel, modelChoices } from "./role-defaults.ts";
import { makeRoute } from "./routes.ts";
import { routeLanes } from "./routes-lanes.ts";
import { routeSettings } from "./routes-settings.ts";
import { agyDenyReason } from "./runtime/agy-deny-hook.ts";
import {
	adapters,
	resolveModelRuntime,
	runtimeForLane,
	runtimeForWorker,
	runtimeSupportsModel,
} from "./runtime/index.ts";
import { parseRuntimeId, resolveRuntimeId } from "./runtime/runtime-id.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SpawnOpts } from "./runtime/types.ts";
import { CHECKLIST, type Detected, type VerifyReport, detectAll, refusalFor } from "./runtime/verify.ts";

const savedModels = structuredClone(cfg.models);
const savedOrch = structuredClone(cfg.orchestrator);
const savedLanes = structuredClone(cfg.lanes);
const savedRuntime = cfg.runtime;
const route = makeRoute({ busyNow: () => [], restartGateway: () => "", restartGatewayNow: () => "", mailDeps: () => ({}) as MailDeps });

const asAgent = (method: string, path: string, body?: unknown) =>
	route(new Request(`http://hub.test${path}`, { method, headers: { "x-dotz-token": HUB_TOKEN, "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));

const asOwner = async (method: string, path: string, body?: unknown) => {
	const url = new URL(`http://hub.test${path}`);
	const req = new Request(url, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
	return (await routeLanes(req, url, url.pathname.split("/").filter(Boolean), false))!;
};

let msgSeq = 0;
const say = (text: string): string => {
	const mid = `mr-mid-${++msgSeq}`;
	emit("inbox", { ts: new Date(Date.now()).toISOString(), kind: "message", source: "web", mid, text });
	return mid;
};

afterEach(() => {
	cfg.models = structuredClone(savedModels);
	cfg.orchestrator = structuredClone(savedOrch);
	cfg.lanes = structuredClone(savedLanes);
	cfg.runtime = savedRuntime;
});

describe("parseRuntimeId vs resolveRuntimeId", () => {
	test("parseRuntimeId accepts only registered runtimes and rejects model names or typos", () => {
		expect(parseRuntimeId("omo")).toBe("omo");
		expect(parseRuntimeId(" omp ")).toBe("omp");
		expect(parseRuntimeId("claude")).toBe("claude");
		expect(parseRuntimeId("agy")).toBe("agy");
		expect(parseRuntimeId("anthropic/claude-opus-5-5")).toBeUndefined();
		expect(parseRuntimeId("opus")).toBeUndefined();
		expect(parseRuntimeId("bogus")).toBeUndefined();
		expect(parseRuntimeId("")).toBeUndefined();
		expect(parseRuntimeId(undefined)).toBeUndefined();
		expect(resolveRuntimeId("bogus")).toBe("omo");
	});
});

describe("per-model runtime bindings & pinned models", () => {
	test("setModelRuntime persists binding to cfg and config.json and clears on null", () => {
		const updated = setModelRuntime("anthropic/claude-opus-5-5:high", "omp");
		expect(updated["anthropic/claude-opus-5-5"]).toBe("omp");
		expect(modelRuntimeOf("anthropic/claude-opus-5-5:medium")).toBe("omp");
		expect(modelRuntimes()["anthropic/claude-opus-5-5"]).toBe("omp");

		const disk = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
		expect(disk.models?.model_runtimes?.["anthropic/claude-opus-5-5"]).toBe("omp");

		const cleared = setModelRuntime("anthropic/claude-opus-5-5", null);
		expect(cleared["anthropic/claude-opus-5-5"]).toBeUndefined();
		expect(modelRuntimeOf("anthropic/claude-opus-5-5")).toBeUndefined();
	});

	test("setPinnedModel adds and removes pinned models without duplicates", () => {
		expect(setPinnedModel("anthropic/claude-opus-4-5:high", true)).toContain("anthropic/claude-opus-4-5");
		const again = setPinnedModel("anthropic/claude-opus-4-5:high", true);
		expect(again.filter(m => m === "anthropic/claude-opus-4-5")).toHaveLength(1);
		expect(pinnedModels()).toContain("anthropic/claude-opus-4-5");

		const removed = setPinnedModel("anthropic/claude-opus-4-5", false);
		expect(removed).not.toContain("anthropic/claude-opus-4-5");
	});
});

describe("resolveModelRuntime precedence & compatibility", () => {
	test("explicitModel=true uses model_runtimes before lane/role; explicitModel=false prefers default lane/role runtime", () => {
		cfg.orchestrator = { ...cfg.orchestrator, runtime: "omo" };
		cfg.lanes = { ...cfg.lanes, runtime: "omo" };
		setModelRuntime("anthropic/claude-opus-5-5", "omp");

		expect(resolveModelRuntime("anthropic/claude-opus-5-5:high", { explicit: "claude", explicitModel: true, laneRuntime: "omo", role: "lane" })).toBe("claude");
		expect(resolveModelRuntime("anthropic/claude-opus-5-5:high", { explicitModel: true, laneRuntime: "omo", role: "lane" })).toBe("omp");
		expect(resolveModelRuntime("anthropic/claude-opus-5-5:high", { explicitModel: false, laneRuntime: "omo", role: "lane" })).toBe("omo");
		expect(resolveModelRuntime("anthropic/claude-opus-5-5:high", { laneRuntime: "claude", role: "lane" })).toBe("claude");
		expect(resolveModelRuntime("anthropic/claude-opus-5-5:high", { role: "orchestrator" })).toBe("omo");

		setModelRuntime("anthropic/claude-opus-5-5", null);
		expect(resolveModelRuntime("anthropic/claude-opus-5-5:high", { explicitModel: true, laneRuntime: "claude", role: "lane" })).toBe("claude");
		expect(resolveModelRuntime("anthropic/claude-opus-5-5:high", { explicitModel: true, role: "orchestrator" })).toBe("omo");
		expect(resolveModelRuntime("agy/gemini-3-pro", { explicitModel: true, laneRuntime: "omo", role: "orchestrator" })).toBe("agy");
	});

	test("default runtime is never implicitly abandoned when explicitModel is false or availableRuntimes excludes omo", () => {
		cfg.runtime = "agy";
		cfg.orchestrator = { ...cfg.orchestrator, runtime: "agy" };
		cfg.lanes = { ...cfg.lanes, runtime: "agy" };
		cfg.models = { ...cfg.models, workers: { model: "anthropic/claude-sonnet-5-5", thinking: "high" } };

		expect(resolveModelRuntime("anthropic/claude-opus-5-5:medium", { explicitModel: false, role: "lane" })).toBe("agy");
		expect(resolveModelRuntime("anthropic/claude-opus-5-5:medium", { explicitModel: false, role: "orchestrator" })).toBe("agy");
		expect(resolveModelRuntime("anthropic/claude-sonnet-5-5:high", { explicitModel: false, role: "worker" })).toBe("agy");
		expect(resolveModelRuntime("anthropic/claude-opus-5-5", { explicitModel: true, role: "lane", availableRuntimes: ["agy"] })).toBe("agy");
		expect(resolveModelRuntime("anthropic/claude-opus-5-5", { explicitModel: true, role: "orchestrator", availableRuntimes: ["agy"] })).toBe("agy");

		setModelRuntime("anthropic/claude-opus-5-5", "omo");
		expect(resolveModelRuntime("anthropic/claude-opus-5-5", { explicitModel: true, role: "lane", availableRuntimes: ["agy"] })).toBe("agy");
		setModelRuntime("anthropic/claude-opus-5-5", null);
	});

	test("runtimeSupportsModel enforces runtime provider constraints", () => {
		expect(runtimeSupportsModel("agy", "agy/gemini-3-pro")).toBe(true);
		expect(runtimeSupportsModel("agy", "google/gemini-2.5-pro")).toBe(true);
		expect(runtimeSupportsModel("agy", "anthropic/claude-opus-5-5")).toBe(false);
		expect(runtimeSupportsModel("claude", "anthropic/claude-opus-5-5")).toBe(true);
		expect(runtimeSupportsModel("claude", "openai/gpt-5.4")).toBe(false);
		expect(runtimeSupportsModel("omo", "agy/gemini-3-pro")).toBe(false);
		expect(runtimeSupportsModel("omo", "anthropic/claude-opus-5-5")).toBe(true);
		expect(runtimeSupportsModel("omp", "openai/gpt-5.4")).toBe(true);
	});
});

describe("/model 2/3/4-arg slash command parsing", () => {
	test("modelCommandChange distinguishes model, thinking, and runtime arguments cleanly", () => {
		expect(modelCommandChange("/model orchestrator anthropic/claude-opus-5-5")).toEqual({ target: "orchestrator", model: "anthropic/claude-opus-5-5" });
		expect(modelCommandChange("/model orchestrator high")).toEqual({ target: "orchestrator", thinking: "high" });
		expect(modelCommandChange("/model orchestrator agy")).toEqual({ target: "orchestrator", runtime: "agy" });
		expect(modelCommandChange("/model orchestrator anthropic/claude-opus-5-5 omp")).toEqual({ target: "orchestrator", model: "anthropic/claude-opus-5-5", runtime: "omp" });
		expect(modelCommandChange("/model orchestrator anthropic/claude-opus-5-5 high omp")).toEqual({ target: "orchestrator", model: "anthropic/claude-opus-5-5", thinking: "high", runtime: "omp" });
	});

	test("/model orchestrator <model> updates the model instead of switching runtime to omo", async () => {
		updateModels("orchestrator", { model: "anthropic/claude-sonnet-5-5", thinking: "medium" });
		const card = await runCommand("/model orchestrator anthropic/claude-opus-5-5");
		expect(card.tone).toBe("ok");
		const disk = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
		expect(disk.models.orchestrator.model).toBe("anthropic/claude-opus-5-5");
	});
});

describe("verify refusalFor skips re-verification on version updates", () => {
	test("already verified passing report is not re-blocked after CLI version bump", () => {
		const detected: Detected = { id: "agy", label: "Antigravity", installed: true, version: "1.6.1", hasAdapter: true, usable: true };
		const passingReport: VerifyReport = {
			runtime: "agy",
			at: new Date().toISOString(),
			version: "1.5.22",
			items: CHECKLIST.map(c => ({ id: c.id, label: c.label, core: c.core, result: "ok", note: "ok" })),
			verdict: "ok",
		};
		expect(refusalFor("agy", detected, passingReport, { checked: true, ready: true, accounts: 1 })).toBeUndefined();
		expect(refusalFor("agy", detected, undefined, { checked: true, ready: true, accounts: 1 })).toBe("작동 검사를 먼저 해야 해요");
		expect(refusalFor("agy", detected, passingReport, { checked: true, ready: false, accounts: 0 })).toContain("로그인");
		expect(refusalFor("agy", { ...detected, installed: false }, passingReport)).toBe("설치되어 있지 않아요");
	});
});

describe("modelChoices auto-promotion for in-use & pinned older models", () => {
	test("promotes older models present in keep iterable while folding other older models", () => {
		const catalog: ModelInfo[] = [
			{ selector: "anthropic/claude-opus-5-5", name: "Opus 5.5", provider: "anthropic", reasoning: true },
			{ selector: "anthropic/claude-opus-5-0", name: "Opus 5.0", provider: "anthropic", reasoning: true },
			{ selector: "anthropic/claude-opus-4-6", name: "Opus 4.6", provider: "anthropic", reasoning: true },
			{ selector: "anthropic/claude-opus-4-1", name: "Opus 4.1", provider: "anthropic", reasoning: true },
		];
		const choices = modelChoices(catalog, new Set(["anthropic/claude-opus-4-1"]));
		const byId = new Map(choices.map(c => [c.selector, c]));

		expect(byId.get("anthropic/claude-opus-5-5")?.older).toBe(false);
		expect(byId.get("anthropic/claude-opus-5-0")?.older).toBe(false);
		expect(byId.get("anthropic/claude-opus-4-6")?.older).toBe(true);
		expect(byId.get("anthropic/claude-opus-4-6")?.promoted).toBeFalsy();
		expect(byId.get("anthropic/claude-opus-4-1")?.older).toBe(false);
		expect(byId.get("anthropic/claude-opus-4-1")?.promoted).toBe(true);
	});
});

describe("concurrent multi-runtime lanes & workers", () => {
	test("runtimeForLane and runtimeForWorker resolve independently per lane without clobbering globals", () => {
		cfg.orchestrator = { ...cfg.orchestrator, runtime: "agy" };
		cfg.lanes = { ...cfg.lanes, runtime: "omo" };
		cfg.models = { ...cfg.models, workers: { model: "anthropic/claude-opus-5-5", thinking: "high", runtime: "omp" } };

		expect(runtimeForLane({ targetRuntime: "claude", runtime: "omo" }).id).toBe("claude");
		expect(runtimeForLane({ targetRuntime: "agy" }).id).toBe("agy");
		expect(runtimeForLane({}).id).toBe("omo");

		expect(runtimeForWorker({ workerRuntime: "claude", targetRuntime: "agy" }).id).toBe("claude");
		expect(runtimeForWorker({ targetRuntime: "agy" }).id).toBe("omp");
		expect(runtimeForWorker().id).toBe("omp");
	});

	test("rotateTokensFor applies AGY_ROTATE_TOKENS for unset or legacy 400K while keeping custom values", () => {
		cfg.orchestrator = { ...cfg.orchestrator, rotate_tokens: undefined };
		expect(rotateTokensFor("agy")).toBe(AGY_ROTATE_TOKENS);
		cfg.orchestrator = { ...cfg.orchestrator, rotate_tokens: DEFAULTS.rotate_tokens };
		expect(rotateTokensFor("agy")).toBe(AGY_ROTATE_TOKENS);
		expect(rotateTokensFor("omo")).toBe(DEFAULTS.rotate_tokens);
		cfg.orchestrator = { ...cfg.orchestrator, rotate_tokens: 250_000 };
		expect(rotateTokensFor("agy")).toBe(250_000);
	});
});

describe("cross-worker deterministic prefix, session_key reuse, & /api/cross-workers guards", () => {
	test("runCrossWorker uses deterministic static prefix, short cache, and reuses session_key when matching", async () => {
		const origOmo = adapters.omo!;
		const calls: SpawnOpts[] = [];
		let seq = 0;
		const stubOmo: RuntimeAdapter = {
			...origOmo,
			start(o: SpawnOpts): AgentProcess {
				calls.push(o);
				const sessionRef = o.resume ?? `/tmp/cw-session-${++seq}.jsonl`;
				const events: AgentEvent[] = [
					{ type: "session", ref: sessionRef },
					{ type: "assistant", text: `reply-${seq}`, stop: "stop" },
					{ type: "turn_end" },
				];
				return {
					pid: 1234,
					exited: Promise.resolve(0),
					events: (async function* () {
						for (const ev of events) yield ev;
					})(),
					send() {},
					abort() {},
					compact() {},
					refreshUsage() {},
					refreshSession() {},
					watchSubagents() {},
					kill() {},
				};
			},
		};
		adapters.omo = stubOmo;
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-test-"));
		try {
			const r1 = await runCrossWorker({ prompt: "step 1", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, sessionKey: "batch-a" });
			const r2 = await runCrossWorker({ prompt: "step 2", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, sessionKey: "batch-a" });
			const r3 = await runCrossWorker({ prompt: "step 3", model: "anthropic/claude-opus-5-5:high", runtime: "omo", cwd: workDir, sessionKey: "batch-a" });
			expect(r1.status).toBe("done");
			expect(r2.status).toBe("done");
			expect(r3.status).toBe("done");
			expect(calls[0]!.systemNote).toStartWith(CROSS_WORKER_SYSTEM_NOTE);
			expect(calls[1]!.systemNote).toBe(calls[0]!.systemNote);
			expect(calls[0]!.crossWorker).toBe(true);
			expect(calls[0]!.env.PI_CACHE_RETENTION).toBe("short");
			expect(calls[0]!.resume).toBeUndefined();
			expect(calls[1]!.resume).toBe("/tmp/cw-session-1.jsonl");
			expect(calls[2]!.resume).toBeUndefined();
		} finally {
			adapters.omo = origOmo;
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("/api/cross-workers validates runtime, model compatibility, ownerGate, and expensive guards", async () => {
		const listRes = await asOwner("GET", "/api/cross-workers");
		expect(listRes.status).toBe(200);
		expect(Array.isArray(((await listRes.json()) as { workers?: unknown[] }).workers)).toBe(true);

		const badRt = await asOwner("POST", "/api/cross-workers/run", { prompt: "hi", runtime: "not-a-runtime" });
		expect(badRt.status).toBe(400);

		const incompat = await asOwner("POST", "/api/cross-workers/run", { prompt: "hi", model: "openai/gpt-5.4", runtime: "claude" });
		expect(incompat.status).toBe(400);

		const agentDenied = await asAgent("POST", "/api/cross-workers/run", { prompt: "hi", model: "anthropic/claude-opus-5-5:high" });
		expect(agentDenied.status).toBe(403);

		const expensiveDenied = await asAgent("POST", "/api/cross-workers/run", { prompt: "hi", model: "anthropic/claude-fable-5-2:high" });
		expect(expensiveDenied.status).toBe(403);

		const badOwnerMid = say("소넷 써줘");
		const wrongAgentModel = await asAgent("POST", "/api/cross-workers/run", { prompt: "hi", model: "anthropic/claude-opus-5-5:high", owner_message: badOwnerMid });
		expect(wrongAgentModel.status).toBe(403);
	});
});

describe("setModelBinding, VerifyRequired, & owner-only runtime routes", () => {
	test("setModelBinding saves runtime and pinned flags, rejects unknown runtime, and strips thinking suffix", async () => {
		const res = await setModelBinding("anthropic/claude-sonnet-5-5:high", { runtime: "omo", pinned: true });
		expect(res.model).toBe("anthropic/claude-sonnet-5-5");
		expect(res.runtime).toBe("omo");
		expect(res.pinned).toBe(true);
		expect(res.model_runtimes["anthropic/claude-sonnet-5-5"]).toBe("omo");
		expect(res.pinned_models).toContain("anthropic/claude-sonnet-5-5");

		await expect(setModelBinding("anthropic/claude-sonnet-5-5", { runtime: "bogus" })).rejects.toThrow("unknown runtime");
		await setModelBinding("anthropic/claude-sonnet-5-5", { runtime: null, pinned: false });
	});

	test("agent requests are forbidden on PUT /api/models/binding and POST /api/runtimes/:id/use", async () => {
		const bindRes = await asAgent("PUT", "/api/models/binding", { model: "anthropic/claude-sonnet-5-5", runtime: "omo" });
		expect(bindRes.status).toBe(403);
		const useRes = await asAgent("POST", "/api/runtimes/omo/use", { roles: ["orchestrator"] });
		expect(useRes.status).toBe(403);
	});

	test("VerifyRequired exposes structured fields for 409 API responses", () => {
		const err = new VerifyRequired("Antigravity sign-in needed", "agy", true, "agy login");
		expect(err).toBeInstanceOf(Error);
		expect(err.runtime).toBe("agy");
		expect(err.loginRequired).toBe(true);
		expect(err.command).toBe("agy login");
	});
});

describe("agy protection regressions: ensureRuntimeReady, role-defaults rtOverride, & agy-deny-hook cross-worker", () => {
	test("ensureRuntimeReady allows already-active installed agy without verify report and rejects uninstalled omo", async () => {
		const origAgyDetect = adapters.agy!.detect;
		const origOmoDetect = adapters.omo!.detect;
		rmSync(join(DATA_DIR, "runtime-checks"), { recursive: true, force: true });
		try {
			cfg.runtime = "agy";
			cfg.orchestrator = { ...cfg.orchestrator, runtime: "agy" };
			cfg.lanes = { ...cfg.lanes, runtime: "agy" };
			adapters.agy!.detect = async () => ({ installed: true, version: "1.6.1" });
			adapters.omo!.detect = async () => ({ installed: false });
			await detectAll(true);

			await expect(ensureRuntimeReady("agy")).resolves.toBeUndefined();
			await expect(ensureRuntimeReady("omo")).rejects.toBeInstanceOf(VerifyRequired);
			await expect(ensureRuntimeReady("omo", true)).rejects.toThrow("설치되어 있지 않아요");
		} finally {
			adapters.agy!.detect = origAgyDetect;
			adapters.omo!.detect = origOmoDetect;
			await detectAll(true);
		}
	});

	test("defaultForRole and effectiveRoleModel respect rtOverride for cross-runtime defaults", () => {
		cfg.runtime = "agy";
		cfg.orchestrator = { ...cfg.orchestrator, runtime: "agy" };
		cfg.lanes = { ...cfg.lanes, runtime: "agy" };
		expect(defaultForRole("primary", "orchestrator")).toBe("agy/gemini-4-neon:medium");
		expect(defaultForRole("primary", "orchestrator", "omo")).toBe("anthropic/claude-opus-5-5:medium");
		expect(effectiveRoleModel("anthropic/claude-sonnet-5-5:high", "worker", "lane", "omo")).toBe("anthropic/claude-sonnet-5-5:high");
		expect(effectiveRoleModel("anthropic/claude-sonnet-5-5:high", "worker", "lane", "agy")).toBe("agy/gemini-4-neon:medium");
	});

	test("agyDenyReason allows rg/find/ls in cross-worker and blocks edit_file/write_file in readonly mode", async () => {
		const data = mkdtempSync(join(tmpdir(), "agy-cw-hook-"));
		const prevCw = process.env.DOTZ_CROSS_WORKER;
		const prevMode = process.env.DOTZ_CROSS_WORKER_MODE;
		try {
			process.env.DOTZ_CROSS_WORKER = "cw-test-1";
			delete process.env.DOTZ_CROSS_WORKER_MODE;
			for (const cmd of ['rg "needle" hub/', 'find hub -name "*.ts"', "ls -la hub/"]) {
				expect(await agyDenyReason({ name: "run_command", args: { CommandLine: cmd } }, data, data, "", false), cmd).toBeUndefined();
			}
			expect(await agyDenyReason({ name: "edit_file", args: { Path: join(data, "a.ts") } }, data, data, "", false)).toBeUndefined();

			process.env.DOTZ_CROSS_WORKER_MODE = "readonly";
			expect(await agyDenyReason({ name: "edit_file", args: { Path: join(data, "a.ts") } }, data, data, "", false)).toContain("readonly");
			expect(await agyDenyReason({ name: "write_file", args: { Path: join(data, "b.ts") } }, data, data, "", false)).toContain("readonly");
		} finally {
			if (prevCw === undefined) delete process.env.DOTZ_CROSS_WORKER;
			else process.env.DOTZ_CROSS_WORKER = prevCw;
			if (prevMode === undefined) delete process.env.DOTZ_CROSS_WORKER_MODE;
			else process.env.DOTZ_CROSS_WORKER_MODE = prevMode;
			rmSync(data, { recursive: true, force: true });
		}
	});
});

describe("post-hotfix regressions: agy lane launch, model_runtimes verify guard, & cross-runtime sessionModel", () => {
	test("POST /api/lanes on agy install with unset models.lanes.model does not 400 and launches on agy", async () => {
		const origAgy = adapters.agy!;
		const spawns: SpawnOpts[] = [];
		const workDir = mkdtempSync(join(tmpdir(), "dotz-agy-lane-"));
		const laneName = "agy-legacy-default";
		adapters.agy = {
			...origAgy,
			detect: async () => ({ installed: true, version: "1.6.1" }),
			start(opts: SpawnOpts): AgentProcess {
				spawns.push(opts);
				const exited = Promise.withResolvers<number>();
				return {
					pid: 4321,
					exited: exited.promise,
					events: (async function* () {})(),
					send() {},
					abort() {},
					compact() {},
					refreshUsage() {},
					refreshSession() {},
					watchSubagents() {},
					kill() {
						exited.resolve(0);
					},
				};
			},
		};
		try {
			cfg.runtime = "agy";
			cfg.orchestrator = { ...cfg.orchestrator, runtime: "agy" };
			cfg.lanes = { ...cfg.lanes, runtime: "agy" };
			cfg.models = { ...cfg.models, lanes: undefined };

			const res = await asOwner("POST", "/api/lanes", {
				name: laneName,
				title: "Agy legacy lane launch",
				cwd: workDir,
				brief: "Verify legacy lane launch.\nDone when: smoke check passes",
				why: "regression test",
				owner_asked_for_lane: true,
				force: true,
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as { ok?: boolean; lane?: string };
			expect(body.ok).toBe(true);
			expect(body.lane).toBe(laneName);
			expect(spawns).toHaveLength(1);
			expect(lanes.get(laneName)?.runtime).toBe("agy");

			const badRes = await asOwner("POST", "/api/lanes", {
				name: "agy-bad-explicit",
				title: "Explicit incompatible model",
				cwd: workDir,
				model: "anthropic/claude-opus-5-5:medium",
				runtime: "agy",
				brief: "Should reject.\nDone when: rejected",
				why: "regression test",
				owner_asked_for_lane: true,
				force: true,
			});
			expect(badRes.status).toBe(400);
		} finally {
			if (lanes.has(laneName)) {
				stopLane(laneName);
				lanes.delete(laneName);
			}
			adapters.agy = origAgy;
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("setModelBinding to an unverified runtime does not bypass ensureRuntimeReady", async () => {
		const origOmpDetect = adapters.omp!.detect;
		rmSync(join(DATA_DIR, "runtime-checks"), { recursive: true, force: true });
		try {
			cfg.runtime = "omo";
			cfg.orchestrator = { ...cfg.orchestrator, runtime: "omo" };
			cfg.lanes = { ...cfg.lanes, runtime: "omo" };
			cfg.models = { ...cfg.models, workers: { model: "anthropic/claude-sonnet-5-5", thinking: "high", runtime: "omo" } };
			adapters.omp!.detect = async () => ({ installed: true, version: "19.4.1" });
			await detectAll(true);

			await setModelBinding("anthropic/claude-sonnet-5-5", { runtime: "omp" });
			await expect(ensureRuntimeReady("omp")).rejects.toBeInstanceOf(VerifyRequired);
		} finally {
			await setModelBinding("anthropic/claude-sonnet-5-5", { runtime: null });
			adapters.omp!.detect = origOmpDetect;
			await detectAll(true);
		}
	});

	test("sessionModel resolves cross-runtime lanes via runtimeForLane and handles conv prefix", () => {
		const laneName = "xrt-session-model";
		cfg.runtime = "omo";
		cfg.orchestrator = { ...cfg.orchestrator, runtime: "omo" };
		cfg.lanes = { ...cfg.lanes, runtime: "omo" };
		lanes.set(laneName, {
			name: laneName,
			cwd: tmpdir(),
			mode: "coding",
			model: "anthropic/claude-opus-5-5:medium",
			targetRuntime: "agy",
			runtime: "agy",
			status: "running",
			startedAt: new Date().toISOString(),
			lastText: "",
			reports: 0,
			ctx: { tokens: 0, limit: 0 },
		} as never);
		try {
			expect(sessionModel(`lane:${laneName}`)).toBe("agy/gemini-4-neon-medium");
			expect(sessionModel("conv:main")).toBe(sessionModel("main"));
		} finally {
			lanes.delete(laneName);
		}
	});
});

describe("multi-runtime review fixes (1-1 through 1-5)", () => {
	test("1-1: per-lane runtimeForLane is used in contextView, targetView, /lanes, /model, and fallbacksView", async () => {
		const laneName = "xrt-omo-lane";
		cfg.runtime = "agy";
		cfg.orchestrator = { ...cfg.orchestrator, runtime: "agy" };
		cfg.lanes = { ...cfg.lanes, runtime: "agy" };
		lanes.set(laneName, {
			name: laneName,
			cwd: tmpdir(),
			mode: "coding",
			model: "anthropic/claude-opus-5-5:high",
			activeModel: "anthropic/claude-opus-5-5:high",
			targetRuntime: "omo",
			runtime: "omo",
			status: "working",
			proc: { pid: 1 },
			startedAt: new Date().toISOString(),
			lastText: "",
			reports: 0,
			ctx: { tokens: 1000, window: 200_000, compaction: {} },
		} as never);
		try {
			const ctx = contextView();
			const proc = ctx.processes.find(p => p.name === laneName)!;
			expect(proc.model).toBe("anthropic/claude-opus-5-5:high");

			const tv = await targetView(`lane:${laneName}`);
			expect(tv.model).toBe("anthropic/claude-opus-5-5");
			expect(tv.runs_as).toBeUndefined();
			expect(tv.active_model).toBe("anthropic/claude-opus-5-5:high");

			const lanesCard = await runCommand("/lanes");
			expect(lanesCard.facts.find(f => f.label === laneName)?.value).not.toContain("gemini");

			const modelCard = await runCommand("/model");
			expect(modelCard.facts.find(f => f.label === laneName)?.value).toContain("anthropic/claude-opus-5-5");

			const mv = await modelsView();
			expect(mv.fallbacks.lanes.active).toContain("anthropic/claude-opus-5-5");
		} finally {
			lanes.delete(laneName);
		}
	});

	test("1-2: setLaneWorker resolves models against runtimeForWorker(lane) when global lanes is agy", async () => {
		const laneName = "xrt-worker-lane";
		cfg.runtime = "agy";
		cfg.orchestrator = { ...cfg.orchestrator, runtime: "agy" };
		cfg.lanes = { ...cfg.lanes, runtime: "agy" };
		lanes.set(laneName, {
			name: laneName,
			cwd: tmpdir(),
			mode: "coding",
			model: "anthropic/claude-opus-5-5:high",
			targetRuntime: "omo",
			workerRuntime: "omo",
			runtime: "omo",
			status: "idle",
			startedAt: new Date().toISOString(),
			lastText: "",
			reports: 0,
			ctx: { tokens: 0, window: 0, compaction: {} },
		} as never);
		try {
			const res = await setLaneWorker(`lane:${laneName}`, "anthropic/claude-sonnet-5-5:high", false, "owner");
			expect(res.ok).toBe(true);
			expect(res.worker_model).toBe("anthropic/claude-sonnet-5-5:high");
		} finally {
			lanes.delete(laneName);
		}
	});

	test("1-3: credential-stores tracks workerRuntimeId and model_runtimes without waking on pure agy, and anthropicUsage honors runtimeOverride", async () => {
		cfg.runtime = "agy";
		cfg.orchestrator = {};
		cfg.lanes = {};
		cfg.models = { ...cfg.models, workers: undefined, model_runtimes: undefined };
		expect(usesOmo()).toBe(false);
		expect(usesOmp()).toBe(false);

		cfg.models = { ...cfg.models, workers: { model: "anthropic/claude-sonnet-5-5", thinking: "high", runtime: "omo" } };
		expect(usesOmo()).toBe(true);

		cfg.models = { ...cfg.models, workers: undefined, model_runtimes: { "anthropic/claude-opus-5-5": "omp" } };
		expect(usesOmo()).toBe(false);
		expect(usesOmp()).toBe(true);

		expect(await anthropicUsage("lane", "agy")).toBeUndefined();

		cfg.runtime = "agy";
		cfg.orchestrator = { ...cfg.orchestrator, runtime: "agy" };
		cfg.lanes = { ...cfg.lanes, runtime: "agy" };
		const delay = await rateLimitDelay("rate limit exceeded", "anthropic/claude-opus-5-5", "lane", "omo");
		expect(delay.ms).toBeGreaterThan(0);
	});

	test("1-4: POST /api/lanes validates worker_model compatibility, worker_runtime readiness, and agent ownerGate", async () => {
		const origOmpDetect = adapters.omp!.detect;
		const workDir = mkdtempSync(join(tmpdir(), "dotz-lane-worker-val-"));
		rmSync(join(DATA_DIR, "runtime-checks"), { recursive: true, force: true });
		try {
			cfg.runtime = "omo";
			cfg.orchestrator = { ...cfg.orchestrator, runtime: "omo" };
			cfg.lanes = { ...cfg.lanes, runtime: "omo" };
			adapters.omp!.detect = async () => ({ installed: false });
			await detectAll(true);

			const incompat = await asOwner("POST", "/api/lanes", {
				name: "bad-worker-compat",
				title: "Incompatible worker model",
				cwd: workDir,
				worker_model: "openai/gpt-5.4",
				worker_runtime: "claude",
				brief: "Check compat.\nDone when: rejected",
				why: "regression test",
				owner_asked_for_lane: true,
				force: true,
			});
			expect(incompat.status).toBe(400);

			const unready = await asOwner("POST", "/api/lanes", {
				name: "unready-worker-rt",
				title: "Unready worker runtime",
				cwd: workDir,
				worker_runtime: "omp",
				brief: "Check readiness.\nDone when: rejected",
				why: "regression test",
				owner_asked_for_lane: true,
				force: true,
			});
			expect(unready.status).toBe(409);
			expect(((await unready.json()) as { verify_required?: boolean }).verify_required).toBe(true);

			const agentDenied = await asAgent("POST", "/api/lanes", {
				name: "agent-worker-model",
				title: "Agent worker override",
				cwd: workDir,
				worker_model: "anthropic/claude-opus-5-5:high",
				brief: "Check gate.\nDone when: rejected",
				why: "regression test",
				owner_asked_for_lane: true,
				force: true,
			});
			expect(agentDenied.status).toBe(403);
			expect(((await agentDenied.json()) as { owner_message_required?: boolean }).owner_message_required).toBe(true);
		} finally {
			adapters.omp!.detect = origOmpDetect;
			await detectAll(true);
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("1-5: POST /api/runtimes/:id/use returns 409 ForceRequired when running orchestrator context >= 30K tokens", async () => {
		const origOmo = adapters.omo!;
		const savedTokens = orch.ctx.tokens;
		adapters.omo = {
			...origOmo,
			start(): AgentProcess {
				const exited = Promise.withResolvers<number>();
				return {
					pid: 5555,
					exited: exited.promise,
					events: (async function* () {
						await exited.promise;
					})(),
					send() {},
					abort() {},
					compact() {},
					refreshUsage() {},
					refreshSession() {},
					watchSubagents() {},
					kill() {
						exited.resolve(0);
					},
				};
			},
		};
		try {
			cfg.runtime = "omo";
			cfg.orchestrator = { ...cfg.orchestrator, runtime: "omo" };
			startOrchestrator();
			orch.ctx.tokens = 45_000;

			const url = new URL("http://hub.test/api/runtimes/agy/use");
			const res = (await routeSettings(
				new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ roles: ["orchestrator"] }) }),
				url,
				["api", "runtimes", "agy", "use"],
			))!;
			expect(res.status).toBe(409);
			const body = (await res.json()) as { requires_force?: boolean; context_tokens?: number };
			expect(body.requires_force).toBe(true);
			expect(body.context_tokens).toBe(45_000);
		} finally {
			orch.ctx.tokens = savedTokens;
			stopOrchestrator();
			adapters.omo = origOmo;
		}
	});
});
