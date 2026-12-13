import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerTool } from "../extension/worker-tool.ts";
import { jsonZod } from "../extension/schema.ts";
import { cfg, DATA_DIR } from "./config.ts";
import {
	CROSS_WORKER_READONLY_NOTE,
	CROSS_WORKER_SYSTEM_NOTE,
	CrossWorkerConflictError,
	formatCrossWorkerNotice,
	formatCrossWorkerResult,
	getCrossWorker,
	runCrossWorker,
	setCrossWorkerNotifier,
	startCrossWorker,
	type CrossWorkerRun,
} from "./cross-worker.ts";
import { routeLanes } from "./routes-lanes.ts";
import { routeSettings } from "./routes-settings.ts";
import { agyLaunch } from "./runtime/agy-launch.ts";
import { dotzOwned, geminiDirOf, OAUTH_TOKEN_FILE } from "./runtime/agy-home.ts";
import { claude } from "./runtime/claude.ts";
import { adapters } from "./runtime/index.ts";
import { omoArgs } from "./runtime/omo.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SpawnOpts } from "./runtime/types.ts";
import { detectAll, lastReport, loginView, refusalFor } from "./runtime/verify.ts";

const savedModels = structuredClone(cfg.models);
const savedOrch = structuredClone(cfg.orchestrator);
const savedLanes = structuredClone(cfg.lanes);
const savedRuntime = cfg.runtime;
const origOmo = adapters.omo!;
const patchableBun = Bun as unknown as { spawn: unknown };

const callCw = async (method: string, path: string, body?: unknown) => {
	const url = new URL(`http://hub.test${path}`);
	const req = new Request(url, {
		method,
		headers: { "content-type": "application/json" },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
	return (await routeLanes(req, url, url.pathname.split("/").filter(Boolean), false))!;
};

function makeControlledAdapter(onStart?: (o: SpawnOpts, push: (ev: AgentEvent) => void, close: () => void, state: { killed: boolean }) => void): RuntimeAdapter {
	return {
		...origOmo,
		detect: async () => ({ installed: true, version: "1.0.0", path: "/fake/omo" }),
		start(o: SpawnOpts): AgentProcess {
			const queue: AgentEvent[] = [];
			let wake: (() => void) | undefined;
			let closed = false;
			const state = { killed: false };
			const exited = Promise.withResolvers<number>();
			const push = (ev: AgentEvent) => {
				queue.push(ev);
				wake?.();
			};
			const close = () => {
				if (closed) return;
				closed = true;
				exited.resolve(0);
				wake?.();
			};
			onStart?.(o, push, close, state);
			return {
				pid: 9999,
				exited: exited.promise,
				events: (async function* () {
					for (;;) {
						while (queue.length) yield queue.shift()!;
						if (closed) return;
						const w = Promise.withResolvers<void>();
						wake = w.resolve;
						await w.promise;
						wake = undefined;
					}
				})(),
				send() {},
				abort() {},
				compact() {},
				refreshUsage() {},
				refreshSession() {},
				watchSubagents() {},
				kill() {
					state.killed = true;
					close();
				},
			};
		},
	};
}

afterEach(async () => {
	adapters.omo = origOmo;
	await detectAll(true);
	setCrossWorkerNotifier(undefined);
	cfg.models = structuredClone(savedModels);
	cfg.orchestrator = structuredClone(savedOrch);
	cfg.lanes = structuredClone(savedLanes);
	cfg.runtime = savedRuntime;
});

describe("async cross-worker, concurrency lock, caps, and output overflow", () => {
	test("startCrossWorker returns running immediately, tracks getCrossWorker, and notifies on completion", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-async-"));
		const release = Promise.withResolvers<void>();
		const notified = Promise.withResolvers<CrossWorkerRun>();
		const calls: SpawnOpts[] = [];
		adapters.omo = makeControlledAdapter((o, push, close) => {
			calls.push(o);
			void release.promise.then(() => {
				push({ type: "session", ref: "/tmp/s-async.jsonl" });
				push({ type: "assistant", text: "async summary ok", stop: "stop" });
				push({ type: "spend", tokens: 1200 });
				push({ type: "turn_end" });
				close();
			});
		});
		setCrossWorkerNotifier(run => notified.resolve(run));
		try {
			const started = startCrossWorker({
				prompt: "inspect code",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				mode: "readonly",
				source: "lane:demo",
			});
			expect(started.run.status).toBe("running");
			expect(started.run.mode).toBe("readonly");
			expect(getCrossWorker(started.run.id)?.status).toBe("running");
			expect(calls[0]!.crossWorkerMode).toBe("readonly");
			expect(calls[0]!.systemNote).toBe(CROSS_WORKER_READONLY_NOTE);

			release.resolve();
			const finished = await started.done;
			const delivered = await notified.promise;
			expect(finished.status).toBe("done");
			expect(finished.output).toBe("async summary ok");
			expect(finished.turns).toBe(1);
			expect(finished.tokens).toBe(1200);
			expect(delivered.id).toBe(finished.id);
			expect(formatCrossWorkerNotice(delivered)).toContain(`[cross-worker ${finished.id} done]`);
			expect(formatCrossWorkerNotice(delivered)).toContain("async summary ok");
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("sessionKey concurrency lock throws CrossWorkerConflictError and HTTP route returns 409", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-lock-"));
		const release = Promise.withResolvers<void>();
			adapters.omo = makeControlledAdapter((_o, push, close) => {
				void release.promise.then(() => {
					push({ type: "assistant", text: "ok", stop: "stop" });
					push({ type: "turn_end" });
					close();
				});
			});
			await detectAll(true);
		try {
			const first = startCrossWorker({
				prompt: "first",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				sessionKey: "shared-task",
				notifyOnDone: false,
			});
			expect(() =>
				startCrossWorker({
					prompt: "second",
					model: "anthropic/claude-sonnet-5-5:high",
					runtime: "omo",
					cwd: workDir,
					sessionKey: "shared-task",
					notifyOnDone: false,
				}),
			).toThrow(CrossWorkerConflictError);

			const conflictRes = await callCw("POST", "/api/cross-workers/run", {
				prompt: "second http",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				session_key: "shared-task",
				force: true,
			});
			expect(conflictRes.status).toBe(409);
			expect(((await conflictRes.json()) as { error: string }).error).toContain("already running");

			release.resolve();
			await first.done;

			const afterRes = await callCw("POST", "/api/cross-workers/run", {
				prompt: "after release",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				session_key: "shared-task",
				wait: true,
				force: true,
			});
			expect(afterRes.status).toBe(200);
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("maxTurns and maxTokens caps abort runaway workers", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-caps-"));
		try {
			adapters.omo = makeControlledAdapter((_o, push) => {
				queueMicrotask(() => {
					push({ type: "assistant", text: "step 1", stop: "other" });
					push({ type: "assistant", text: "step 2", stop: "other" });
					push({ type: "assistant", text: "step 3", stop: "stop" });
				});
			});
			const turnCapped = await runCrossWorker({
				prompt: "loop",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				maxTurns: 2,
			});
			expect(turnCapped.status).toBe("aborted");
			expect(turnCapped.error).toContain("max turns (2)");
			expect(turnCapped.turns).toBe(3);

			adapters.omo = makeControlledAdapter((_o, push) => {
				queueMicrotask(() => {
					push({ type: "usage", tokens: 12_000 });
					push({ type: "assistant", text: "done", stop: "stop" });
				});
			});
			const tokenCapped = await runCrossWorker({
				prompt: "heavy",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				maxTokens: 10_000,
			});
			expect(tokenCapped.status).toBe("aborted");
			expect(tokenCapped.error).toContain("max tokens (10000)");
			expect(tokenCapped.tokens).toBe(12_000);
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("output exceeding 4KB writes cross-worker-<id>.md and returns head+tail summary with file path", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-overflow-"));
		const big = `${"HEAD-".repeat(600)}${"MID-".repeat(600)}${"TAIL-".repeat(600)}`;
		adapters.omo = makeControlledAdapter((_o, push, close) => {
			queueMicrotask(() => {
				push({ type: "assistant", text: big, stop: "stop" });
				push({ type: "turn_end" });
				close();
			});
		});
		try {
			const res = await runCrossWorker({
				prompt: "dump",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
			});
			expect(res.status).toBe("done");
			expect(res.outputFile).toBe(join(DATA_DIR, "tmp", `cross-worker-${res.id}.md`));
			expect(existsSync(res.outputFile!)).toBe(true);
			expect(readFileSync(res.outputFile!, "utf8")).toBe(big);

			const formatted = formatCrossWorkerResult(res);
			expect(formatted).toContain(`[... full output saved to ${res.outputFile} ...]`);
			expect(formatted.startsWith(big.slice(0, 2200))).toBe(true);
			expect(formatted.endsWith(big.slice(-1200))).toBe(true);
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});
});

describe("routeCrossWorkers async default, wait cap, abort, GET :id, and guards", () => {
	test("rejects missing model+runtime and same runtime+model as caller", async () => {
		const missing = await callCw("POST", "/api/cross-workers/run", { prompt: "hi" });
		expect(missing.status).toBe(400);
		expect(((await missing.json()) as { error: string }).error).toContain("specify at least one of model or runtime");

		const sameRtNoModel = await callCw("POST", "/api/cross-workers/run", {
			prompt: "hi",
			runtime: "omo",
			caller_runtime: "omo",
		});
		expect(sameRtNoModel.status).toBe(400);
		expect(((await sameRtNoModel.json()) as { error: string }).error).toContain("same runtime and model as caller");

		const sameRtAndModel = await callCw("POST", "/api/cross-workers/run", {
			prompt: "hi",
			model: "anthropic/claude-sonnet-5-5:high",
			runtime: "omo",
			caller_runtime: "omo",
			caller_model: "anthropic/claude-sonnet-5-5:medium",
		});
		expect(sameRtAndModel.status).toBe(400);
		expect(((await sameRtAndModel.json()) as { error: string }).error).toContain("same runtime and model as caller");
	});

	test("default run returns 202 async, GET :id fetches worker, abort cancels, and wait=true caps sync timeout", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-route-"));
		const release = Promise.withResolvers<void>();
		adapters.omo = makeControlledAdapter((_o, push, close) => {
			void release.promise.then(() => {
				push({ type: "assistant", text: "finished", stop: "stop" });
				push({ type: "turn_end" });
				close();
			});
		});
		await detectAll(true);
		try {
			const asyncRes = await callCw("POST", "/api/cross-workers/run", {
				prompt: "background check",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				caller_runtime: "agy",
				cwd: workDir,
				force: true,
			});
			expect(asyncRes.status).toBe(202);
			const asyncBody = (await asyncRes.json()) as { ok: boolean; async: boolean; worker: CrossWorkerRun };
			expect(asyncBody.async).toBe(true);
			expect(asyncBody.worker.status).toBe("running");

			const getRes = await callCw("GET", `/api/cross-workers/${asyncBody.worker.id}`);
			expect(getRes.status).toBe(200);
			expect(((await getRes.json()) as { worker: CrossWorkerRun }).worker.id).toBe(asyncBody.worker.id);

			const missingRes = await callCw("GET", "/api/cross-workers/cw_doesnotexist");
			expect(missingRes.status).toBe(404);

			const abortRes = await callCw("POST", `/api/cross-workers/${asyncBody.worker.id}/abort`);
			expect(abortRes.status).toBe(200);
			expect(((await abortRes.json()) as { ok: boolean }).ok).toBe(true);
			expect(getCrossWorker(asyncBody.worker.id)?.status).toBe("aborted");

			release.resolve();
			const syncRes = await callCw("POST", "/api/cross-workers/run", {
				prompt: "quick sync check",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				caller_runtime: "omo",
				caller_model: "anthropic/claude-opus-5-5:high",
				cwd: workDir,
				wait: true,
				timeout_ms: 999_000,
				force: true,
			});
			expect(syncRes.status).toBe(200);
			const syncBody = (await syncRes.json()) as { ok: boolean; worker: CrossWorkerRun };
			expect(syncBody.worker.status).toBe("done");
			expect(syncBody.worker.output).toBe("finished");
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});
});

describe("runtime adapter isolation and caps", () => {
	test("claude disables promptCacheKeepalive and isolates crossWorker args/env with readonly and maxTurns", () => {
		expect(claude.caps.promptCacheKeepalive).toBe(false);
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-claude-"));
		const cfgDir = mkdtempSync(join(tmpdir(), "dotz-cw-claude-cfg-"));
		const savedCfg = process.env.CLAUDE_CONFIG_DIR;
		const realSpawn = Bun.spawn;
		let capturedCmd: string[] = [];
		let capturedEnv: Record<string, string> = {};
		patchableBun.spawn = (cmd: string[], opts: { env: Record<string, string> }) => {
			capturedCmd = cmd;
			capturedEnv = opts.env;
			return {
				pid: 4244,
				stdout: new ReadableStream<Uint8Array>({ start: c => c.close() }),
				stderr: new ReadableStream<Uint8Array>({ start: c => c.close() }),
				stdin: { write: () => 0, flush: () => 0 },
				exited: Promise.resolve(0),
				kill() {},
			};
		};
		try {
			process.env.CLAUDE_CONFIG_DIR = cfgDir;
			claude.start({
				role: "lane",
				crossWorker: true,
				crossWorkerMode: "readonly",
				maxTurns: 7,
				cwd: workDir,
				model: "anthropic/claude-sonnet-5-5:high",
				env: { DOTZ_DIR: workDir },
				systemNote: CROSS_WORKER_SYSTEM_NOTE,
			});
			expect(capturedCmd).toContain("--setting-sources");
			expect(capturedCmd[capturedCmd.indexOf("--setting-sources") + 1]).toBe("project,local");
			expect(capturedCmd[capturedCmd.indexOf("--max-turns") + 1]).toBe("7");
			expect(capturedCmd[capturedCmd.indexOf("--disallowedTools") + 1]).toBe("Edit,Write,MultiEdit,NotebookEdit");
			expect(capturedEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");

			writeFileSync(join(cfgDir, "settings.json"), JSON.stringify({ apiKeyHelper: "~/bin/key" }));
			claude.start({
				role: "lane",
				crossWorker: true,
				crossWorkerMode: "edit",
				maxTurns: 5,
				cwd: workDir,
				model: "anthropic/claude-sonnet-5-5:high",
				env: { DOTZ_DIR: workDir },
			});
			expect(capturedCmd).not.toContain("--setting-sources");
			expect(capturedCmd).not.toContain("--disallowedTools");
			expect(capturedCmd[capturedCmd.indexOf("--max-turns") + 1]).toBe("5");
			expect(capturedEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBeUndefined();
		} finally {
			patchableBun.spawn = realSpawn;
			if (savedCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = savedCfg;
			rmSync(workDir, { recursive: true, force: true });
			rmSync(cfgDir, { recursive: true, force: true });
		}
	});

	test("agy-home isolates crossWorker in <data>/runtime/agy-cw unless fileLoginBlocked, and dotzOwned accepts agy-cw", () => {
		const dataDir = mkdtempSync(join(tmpdir(), "dotz-cw-agy-data-"));
		const fakeGem = mkdtempSync(join(tmpdir(), "dotz-cw-agy-gem-"));
		const savedAgyGem = process.env.AGY_GEMINI_DIR;
		try {
			process.env.AGY_GEMINI_DIR = fakeGem;
			const cwDir = join(dataDir, "runtime", "agy-cw");
			expect(dotzOwned(cwDir, dataDir)).toBe(true);
			expect(geminiDirOf({ crossWorker: true, env: { DOTZ_DIR: dataDir } })).toBe(cwDir);

			const stalePlugin = join(cwDir, "config", "plugins", "stale-plugin");
			mkdirSync(stalePlugin, { recursive: true });
			writeFileSync(join(stalePlugin, "plugin.json"), "{}");
			const launched = agyLaunch({ role: "lane", crossWorker: true, cwd: dataDir, model: "google/gemini-4-neon:high", env: { DOTZ_DIR: dataDir } });
			expect(launched.geminiDir).toBe(cwDir);
			expect(readdirSync(join(cwDir, "config", "plugins"))).toEqual(["dotz"]);

			const tokenFile = join(fakeGem, OAUTH_TOKEN_FILE);
			mkdirSync(join(fakeGem, "antigravity-cli"), { recursive: true });
			writeFileSync(tokenFile, "token");
			expect(geminiDirOf({ crossWorker: true, env: { DOTZ_DIR: dataDir } })).toBeUndefined();
		} finally {
			if (savedAgyGem === undefined) delete process.env.AGY_GEMINI_DIR;
			else process.env.AGY_GEMINI_DIR = savedAgyGem;
			rmSync(dataDir, { recursive: true, force: true });
			rmSync(fakeGem, { recursive: true, force: true });
		}
	});

	test("omo excludes edit/write tools for readonly crossWorker only", () => {
		const roArgs = omoArgs({ role: "lane", crossWorker: true, crossWorkerMode: "readonly", cwd: "/tmp", model: "anthropic/claude-sonnet-5-5:high", env: {} });
		const roExcluded = roArgs[roArgs.indexOf("--exclude-tools") + 1]!.split(",");
		expect(roExcluded).toContain("edit");
		expect(roExcluded).toContain("write");
		expect(roExcluded).toContain("lsp_rename");

		const editArgs = omoArgs({ role: "lane", crossWorker: true, crossWorkerMode: "edit", cwd: "/tmp", model: "anthropic/claude-sonnet-5-5:high", env: {} });
		const editExcluded = editArgs[editArgs.indexOf("--exclude-tools") + 1]!.split(",");
		expect(editExcluded).not.toContain("edit");
		expect(editExcluded).not.toContain("write");
	});
});

describe("GET /api/runtimes/:id SSOT and extension dotz_worker tool", () => {
	test("GET /api/runtimes/:id includes version, login, switchable, and refusal matching refusalFor", async () => {
		const url = new URL("http://hub.test/api/runtimes/omo");
		const res = (await routeSettings(new Request(url, { method: "GET" }), url, ["api", "runtimes", "omo"]))!;
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, any>;
		const detected = (await detectAll()).find(d => d.id === "omo");
		const login = await loginView("omo", false);
		const expectedRefusal = refusalFor("omo", detected, lastReport("omo"), login) ?? null;
		expect(body.id).toBe("omo");
		expect(body.version).toBe(detected?.version ?? null);
		expect(body.login).toEqual(login);
		expect(body.refusal).toBe(expectedRefusal);
		expect(body.switchable).toBe(!expectedRefusal);
	});

	test("dotz_worker tool supports async run, sync wait=true with outputFile, and abort", async () => {
		let registered: any;
		const calls: Array<{ path: string; init?: any }> = [];
		workerTool(
			{ zod: jsonZod, registerTool: (t: any) => (registered = t) },
			async (path, init) => {
				calls.push({ path, init });
				if (path.endsWith("/abort")) return { ok: true };
				const body = init?.body ? JSON.parse(String(init.body)) : {};
				if (body.wait) {
					return { ok: true, worker: { id: "cw_sync", runtime: "claude", model: "anthropic/claude-sonnet-5-5", status: "done", output: "x".repeat(5000), outputFile: "/tmp/cross-worker-cw_sync.md" } };
				}
				return { ok: true, async: true, worker: { id: "cw_bg", runtime: "claude", model: "anthropic/claude-sonnet-5-5", status: "running" } };
			},
		);

		const asyncRes = await registered.execute("1", { action: "run", prompt: "review", runtime: "claude", mode: "readonly" });
		expect(asyncRes.content[0].text).toContain("id=cw_bg");
		expect(asyncRes.content[0].text).toContain('action="abort"');

		const syncRes = await registered.execute("2", { action: "run", prompt: "check", runtime: "claude", wait: true });
		expect(syncRes.content[0].text).toContain("/tmp/cross-worker-cw_sync.md");
		expect(syncRes.content[0].text.length).toBeLessThanOrEqual(4500);

		const missingId = await registered.execute("3", { action: "abort" });
		expect(missingId.isError).toBe(true);

		const aborted = await registered.execute("4", { action: "abort", id: "cw_bg" });
		expect(aborted.content[0].text).toContain("aborted cross-worker cw_bg");
		expect(calls.at(-1)?.path).toBe("/api/cross-workers/cw_bg/abort");
	});
});
