import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installCrossWorkerSession, workerTool } from "../extension/worker-tool.ts";
import { jsonZod } from "../extension/schema.ts";
import { findSubagent, subagentDetail } from "./activity.ts";
import { cfg, DATA_DIR } from "./config.ts";
import {
	buildCrossWorkerSystemNote,
	CROSS_WORKER_NON_CODING_NOTE,
	CROSS_WORKER_READONLY_NOTE,
	CROSS_WORKER_SYSTEM_NOTE,
	CrossWorkerBusyError,
	CrossWorkerConflictError,
	formatCrossWorkerNotice,
	formatCrossWorkerResult,
	getCrossWorker,
	maxConcurrentCrossWorkers,
	runCrossWorker,
	setCrossWorkerNotifier,
	shutdownCrossWorkers,
	startCrossWorker,
	type CrossWorkerRun,
} from "./cross-worker.ts";
import { setMachineProbe } from "./limits.ts";
import { convOfTarget } from "./model-guard.ts";
import { routeLanes } from "./routes-lanes.ts";
import { routeSettings } from "./routes-settings.ts";
import { agyLaunch } from "./runtime/agy-launch.ts";
import { dotzOwned, geminiDirOf, OAUTH_TOKEN_FILE } from "./runtime/agy-home.ts";
import { claude } from "./runtime/claude.ts";
import { BLOCK_EXIT_CODE, readonlyDenyReason } from "./runtime/claude-deny-hook.ts";
import { adapters } from "./runtime/index.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import { omoArgs } from "./runtime/omo.ts";
import { ompArgv } from "./runtime/omp.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SpawnOpts } from "./runtime/types.ts";
import { detectAll, lastReport, loginView, refusalFor } from "./runtime/verify.ts";

const savedModels = structuredClone(cfg.models);
const savedOrch = structuredClone(cfg.orchestrator);
const savedLanes = structuredClone(cfg.lanes);
const savedRuntime = cfg.runtime;
const origOmo = adapters.omo!;
const origOmp = adapters.omp!;
const origAgy = adapters.agy!;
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
	adapters.omp = origOmp;
	adapters.agy = origAgy;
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
			expect(calls[0]!.systemNote).toContain(CROSS_WORKER_READONLY_NOTE);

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

	test("maxTurns counts LLM turns not parallel tool_calls, maxToolCalls catches pure tool loops, maxTokens checks usage peak, and aborted preserves partial output", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-caps-"));
		try {
			adapters.omo = makeControlledAdapter((_o, push, close) => {
				queueMicrotask(() => {
					push({ type: "assistant", text: "parallel reads", stop: "other" });
					push({ type: "activity", row: { type: "tool_call", tool: "read_file", text: "read 1" } });
					push({ type: "activity", row: { type: "tool_call", tool: "read_file", text: "read 2" } });
					push({ type: "activity", row: { type: "tool_call", tool: "read_file", text: "read 3" } });
					push({ type: "activity", row: { type: "tool_call", tool: "read_file", text: "read 4" } });
					push({ type: "assistant", text: "done after parallel reads", stop: "stop" });
					push({ type: "turn_end" });
					close();
				});
			});
			const parallelOk = await runCrossWorker({
				prompt: "parallel reads",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				maxTurns: 2,
			});
			expect(parallelOk.status).toBe("done");
			expect(parallelOk.turns).toBe(2);
			expect(parallelOk.toolCalls).toBe(4);
			expect(parallelOk.output).toBe("done after parallel reads");

			adapters.omo = makeControlledAdapter((_o, push) => {
				queueMicrotask(() => {
					push({ type: "assistant", text: "turn 1", stop: "other" });
					push({ type: "assistant", text: "partial progress", stop: "other" });
					push({ type: "assistant", text: "turn 3 exceeds", stop: "other" });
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
			expect(turnCapped.output).toBe("turn 3 exceeds");

			adapters.omo = makeControlledAdapter((_o, push) => {
				queueMicrotask(() => {
					push({ type: "activity", row: { type: "tool_call", tool: "run_command", text: "cmd 1" } });
					push({ type: "activity", row: { type: "tool_call", tool: "run_command", text: "cmd 2" } });
					push({ type: "activity", row: { type: "tool_call", tool: "run_command", text: "cmd 3" } });
				});
			});
			const toolLoopCapped = await runCrossWorker({
				prompt: "pure tool loop without assistant frames",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				maxTurns: 2,
				maxToolCalls: 2,
			});
			expect(toolLoopCapped.status).toBe("aborted");
			expect(toolLoopCapped.error).toContain("max tool calls (2)");
			expect(toolLoopCapped.toolCalls).toBe(3);

			adapters.omo = makeControlledAdapter((_o, push, close) => {
				queueMicrotask(() => {
					push({ type: "usage", tokens: 8_000 });
					push({ type: "spend", tokens: 50_000 });
					push({ type: "assistant", text: "completed claude reply", stop: "stop" });
					push({ type: "turn_end" });
					close();
				});
			});
			const spendAllowed = await runCrossWorker({
				prompt: "cached multi-step",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				maxTokens: 10_000,
			});
			expect(spendAllowed.status).toBe("done");
			expect(spendAllowed.output).toBe("completed claude reply");
			expect(spendAllowed.tokens).toBe(50_000);

			adapters.omo = makeControlledAdapter((_o, push) => {
				queueMicrotask(() => {
					push({ type: "assistant", text: "before peak abort", stop: "other" });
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
			expect(tokenCapped.output).toBe("before peak abort");
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("failed resumed cross-worker evicts broken sessionKey so next run starts fresh", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-evict-"));
		const resumes: Array<string | undefined> = [];
		let attempt = 0;
		adapters.omo = makeControlledAdapter((o, push, close) => {
			resumes.push(o.resume);
			const n = ++attempt;
			queueMicrotask(() => {
				if (n === 1) {
					push({ type: "session", ref: "/tmp/cw-evict-1.jsonl" });
					push({ type: "assistant", text: "first ok", stop: "stop" });
					push({ type: "turn_end" });
					close();
				} else if (n === 2) {
					push({ type: "assistant", text: "", stop: "error", error: { text: "expired session", kind: "unknown", compaction: false } });
					close();
				} else {
					push({ type: "session", ref: "/tmp/cw-evict-3.jsonl" });
					push({ type: "assistant", text: "fresh ok", stop: "stop" });
					push({ type: "turn_end" });
					close();
				}
			});
		});
		try {
			const r1 = await runCrossWorker({ prompt: "one", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, sessionKey: "evict-key" });
			expect(r1.status).toBe("done");
			const r2 = await runCrossWorker({ prompt: "two", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, sessionKey: "evict-key" });
			expect(r2.status).toBe("failed");
			const r3 = await runCrossWorker({ prompt: "three", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, sessionKey: "evict-key" });
			expect(r3.status).toBe("done");
			expect(resumes).toEqual([undefined, "/tmp/cw-evict-1.jsonl", undefined]);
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

	test("runtime=agy without model resolves to agy/gemini-4-neon:medium and same-runtime guard falls back to sessionModel", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-agy-rt-"));
		const spawned: SpawnOpts[] = [];
		adapters.agy = {
			...origAgy,
			...makeControlledAdapter((o, push, close) => {
				spawned.push(o);
				queueMicrotask(() => {
					push({ type: "assistant", text: "agy ok", stop: "stop" });
					push({ type: "turn_end" });
					close();
				});
			}),
			detect: async () => ({ installed: true, version: "1.6.1" }),
			id: "agy",
			runsOn: origAgy.runsOn,
		};
		cfg.lanes = { ...cfg.lanes, runtime: "agy" };
		await detectAll(true);
		try {
			const agyRes = await callCw("POST", "/api/cross-workers/run", {
				prompt: "check on agy",
				runtime: "agy",
				caller_runtime: "omo",
				cwd: workDir,
				wait: true,
				force: true,
			});
			expect(agyRes.status).toBe(200);
			const agyBody = (await agyRes.json()) as { ok: boolean; worker: CrossWorkerRun };
			expect(agyBody.worker.status).toBe("done");
			expect(agyBody.worker.runtime).toBe("agy");
			expect(spawned[0]!.model).toBe("agy/gemini-4-neon:medium");

			cfg.orchestrator = { ...cfg.orchestrator, runtime: "agy" };
			cfg.models.orchestrator = { model: "agy/gemini-4-neon", thinking: "high" };
			const blockedSame = await callCw("POST", "/api/cross-workers/run", {
				prompt: "same agy model",
				model: "agy/gemini-4-neon",
				runtime: "agy",
				caller_runtime: "agy",
				source: "orchestrator",
				cwd: workDir,
				force: true,
			});
			expect(blockedSame.status).toBe(400);
			expect(((await blockedSame.json()) as { error: string }).error).toContain("same runtime and model as caller");

			const allowedDiff = await callCw("POST", "/api/cross-workers/run", {
				prompt: "different agy model",
				model: "agy/gemini-4-pro",
				runtime: "agy",
				caller_runtime: "agy",
				source: "orchestrator",
				cwd: workDir,
				wait: true,
				force: true,
			});
			expect(allowedDiff.status).toBe(200);
			expect(((await allowedDiff.json()) as { worker: CrossWorkerRun }).worker.status).toBe("done");
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("agent caller can autonomously dispatch standard/peer models without 403, while expensive or upward escalation still requires ownerGate", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-agent-gate-"));
		adapters.omo = makeControlledAdapter((_o, push, close) => {
			queueMicrotask(() => {
				push({ type: "assistant", text: "autonomous ok", stop: "stop" });
				push({ type: "turn_end" });
				close();
			});
		});
		await detectAll(true);
		const callAsAgent = (body: Record<string, unknown>) =>
			routeLanes(new Request("http://127.0.0.1/api/cross-workers/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), new URL("http://127.0.0.1/api/cross-workers/run"), ["api", "cross-workers", "run"], true);
		try {
			const autoRes = await callAsAgent({
				prompt: "standard lookup",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				caller_runtime: "agy",
				caller_model: "anthropic/claude-opus-5-5:high",
				cwd: workDir,
				wait: true,
				force: true,
			});
			expect(autoRes!.status).toBe(200);
			const escalateRes = await callAsAgent({
				prompt: "escalate to opus",
				model: "anthropic/claude-opus-5-5:high",
				runtime: "omo",
				caller_runtime: "agy",
				caller_model: "anthropic/claude-haiku-4-5:low",
				cwd: workDir,
				wait: true,
				force: true,
			});
			expect(escalateRes!.status).toBe(403);
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("cross-worker queues in FIFO order when busy, retries transient error once, and aborts hung worker via idle watchdog", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-queue-retry-"));
		const order: string[] = [];
		const releases: Array<() => void> = [];
		adapters.omo = makeControlledAdapter((o, push, close) => {
			const tag = o.model;
			const d = Promise.withResolvers<void>();
			releases.push(() => {
				push({ type: "assistant", text: `done:${tag}`, stop: "stop" });
				push({ type: "turn_end" });
				close();
			});
			void d.promise;
		});
		try {
			const limit = maxConcurrentCrossWorkers();
			const active = Array.from({ length: limit }, (_, i) =>
				startCrossWorker({ prompt: `slot ${i}`, model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, notifyOnDone: false }),
			);
			const q1 = startCrossWorker({ prompt: "queued 1", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, notifyOnDone: false });
			const q2 = startCrossWorker({ prompt: "queued 2", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, notifyOnDone: false });
			expect(releases.length).toBe(limit);
			void q1.done.then(() => order.push("q1"));
			void q2.done.then(() => order.push("q2"));
			let released = 0;
			while (released < limit + 2) {
				while (releases.length > 0) {
					releases.shift()!();
					released++;
				}
				for (let i = 0; i < 8; i++) await Promise.resolve();
			}
			const [r1, r2] = await Promise.all([q1.done, q2.done, ...active.map(a => a.done)]);
			expect(r1.status).toBe("done");
			expect(r2.status).toBe("done");
			expect(order).toEqual(["q1", "q2"]);

			let attempts = 0;
			adapters.omo = makeControlledAdapter((o, push, close) => {
				if (!o.crossWorker) return;
				attempts++;
				queueMicrotask(() => {
					if (attempts === 1) {
						push({ type: "assistant", text: "", stop: "error", error: { text: "503 Service Unavailable", kind: "transient" } });
						push({ type: "turn_end" });
						close();
					} else {
						push({ type: "assistant", text: "recovered on retry", stop: "stop" });
						push({ type: "turn_end" });
						close();
					}
				});
			});
			const retryPromise = runCrossWorker({
				prompt: "transient retry",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
			});
			await flush();
			await advance(2_000);
			await flush();
			const retried = await retryPromise;
			expect(retried.status).toBe("done");
			expect(retried.output).toBe("recovered on retry");
			expect(attempts).toBe(2);

			adapters.omo = makeControlledAdapter(() => {});
			const hungPromise = runCrossWorker({
				prompt: "hang forever",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				idleTimeoutMs: 60,
			});
			await advance(120);
			const hung = await hungPromise;
			expect(hung.status).toBe("aborted");
			expect(hung.error).toContain("stuck/idle watchdog");
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("convOfTarget preserves conversation keys instead of rewriting them to lane:*", () => {
		expect(convOfTarget("main")).toBe("main");
		expect(convOfTarget("orchestrator")).toBe("main");
		expect(convOfTarget("lanes")).toBe("main");
		expect(convOfTarget("workers")).toBe("main");
		for (const key of ["ch:123", "lane:alpha", "th:99", "alert", "worklog", "settings:foo", "quick", "mail:acme-1", "proj:demo"]) {
			expect(convOfTarget(key)).toBe(key);
		}
		expect(convOfTarget("alpha")).toBe("lane:alpha");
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
			const launched = agyLaunch({ role: "lane", crossWorker: true, crossWorkerMode: "readonly", cwd: dataDir, model: "google/gemini-4-neon:high", env: { DOTZ_DIR: dataDir } });
			expect(launched.geminiDir).toBe(cwDir);
			expect(launched.env.DOTZ_CROSS_WORKER_MODE).toBe("readonly");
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

	test("omp gives each crossWorker a unique overlay config path per DOTZ_CROSS_WORKER id and disables task spawning", () => {
		const a = ompArgv({ role: "lane", crossWorker: true, cwd: "/tmp", model: "anthropic/claude-sonnet-5-5:high", env: { DOTZ_CROSS_WORKER: "cw_one" } });
		const b = ompArgv({ role: "lane", crossWorker: true, cwd: "/tmp", model: "anthropic/claude-sonnet-5-5:high", env: { DOTZ_CROSS_WORKER: "cw_two" } });
		const cfgA = a.find(x => x.startsWith("--config="))!;
		const cfgB = b.find(x => x.startsWith("--config="))!;
		expect(cfgA).toContain("cross-worker-cw_one");
		expect(cfgB).toContain("cross-worker-cw_two");
		expect(cfgA).not.toBe(cfgB);
		const parsed = Bun.YAML.parse(readFileSync(cfgA.slice("--config=".length), "utf8")) as { task?: { maxRecursionDepth?: number; disabledAgents?: string[] } };
		expect(parsed.task?.maxRecursionDepth).toBe(0);
		expect(parsed.task?.disabledAgents).toContain("task");
		expect(parsed.task?.disabledAgents).toContain("scout");
		rmSync(join(DATA_DIR, "conv-sessions", "cross-worker-cw_one"), { recursive: true, force: true });
		rmSync(join(DATA_DIR, "conv-sessions", "cross-worker-cw_two"), { recursive: true, force: true });
	});

	test("claude-deny-hook blocks Edit/Write/MultiEdit/NotebookEdit in readonly mode", () => {
		for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) {
			expect(readonlyDenyReason(tool, "readonly")).toContain("readonly");
			expect(readonlyDenyReason(tool, "edit")).toBeUndefined();
		}
		expect(readonlyDenyReason("Read", "readonly")).toBeUndefined();
		const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "runtime", "claude-deny-hook.ts")], {
			stdin: Buffer.from(JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "/tmp/x.ts" } })),
			env: { ...process.env, DOTZ_CROSS_WORKER_MODE: "readonly" },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(r.exitCode).toBe(BLOCK_EXIT_CODE);
		expect(r.stderr.toString()).toContain("readonly");
	});

	test("shutdownCrossWorkers cleans up omp cross-worker overlays synchronously", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-omp-shut-"));
		let overlayDir = "";
		adapters.omp = {
			...origOmp,
			detect: async () => ({ installed: true, version: "19.4.1" }),
			start(o: SpawnOpts): AgentProcess {
				ompArgv(o);
				overlayDir = join(DATA_DIR, "conv-sessions", `cross-worker-${o.env.DOTZ_CROSS_WORKER}`);
				const exited = Promise.withResolvers<number>();
				return {
					pid: 7778,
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
			const started = startCrossWorker({ prompt: "long task", model: "anthropic/claude-sonnet-5-5:high", runtime: "omp", cwd: workDir, notifyOnDone: false });
			expect(existsSync(overlayDir)).toBe(true);
			shutdownCrossWorkers();
			expect(getCrossWorker(started.run.id)?.status).toBe("aborted");
			expect(existsSync(overlayDir)).toBe(false);
			await started.done;
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("driveCrossWorker emits live subagent transcript, tool, and intent updates", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-subagent-live-"));
		const transcriptPath = join(workDir, "cw-live-transcript.jsonl");
		writeFileSync(
			transcriptPath,
			`${JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "transcript marker" }] } })}\n`,
		);
		const release = Promise.withResolvers<void>();
		let liveSnap: ReturnType<typeof findSubagent>;
		adapters.omo = makeControlledAdapter((_o, push, close) => {
			void (async () => {
				push({ type: "session", ref: transcriptPath });
				push({ type: "activity", row: { type: "tool_call", tool: "read", intent: "Inspecting hub/main.ts", text: "read: hub/main.ts" } });
				await release.promise;
				push({ type: "assistant", text: "done", stop: "stop" });
				push({ type: "turn_end" });
				close();
			})();
		});
		try {
			const started = startCrossWorker({ prompt: "inspect live", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, notifyOnDone: false });
			for (let i = 0; i < 40; i++) {
				liveSnap = findSubagent(started.run.id);
				if (liveSnap?.tool === "read" && liveSnap?.intent === "Inspecting hub/main.ts") break;
				await new Promise<void>(r => queueMicrotask(r));
			}
			expect(liveSnap?.tool).toBe("read");
			expect(liveSnap?.intent).toBe("Inspecting hub/main.ts");
			const liveDetail = await subagentDetail("orchestrator", started.run.id);
			expect(liveDetail?.items.some(i => i.text.includes("transcript marker"))).toBe(true);
			release.resolve();
			const finalRun = await started.done;
			expect(finalRun.status).toBe("done");
			const finalDetail = await subagentDetail("orchestrator", started.run.id);
			expect(finalDetail?.items.some(i => i.text.includes("transcript marker"))).toBe(true);
		} finally {
			release.resolve();
			rmSync(workDir, { recursive: true, force: true });
		}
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

	test("omp cross-worker passes DOTZ_CROSS_WORKER_MODE and cleans up conv-sessions/cross-worker-<id> on completion", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-omp-clean-"));
		const calls: SpawnOpts[] = [];
		let createdOverlayDir = "";
		adapters.omp = {
			...origOmp,
			detect: async () => ({ installed: true, version: "19.4.1" }),
			start(o: SpawnOpts): AgentProcess {
				calls.push(o);
				ompArgv(o);
				createdOverlayDir = join(DATA_DIR, "conv-sessions", `cross-worker-${o.env.DOTZ_CROSS_WORKER}`);
				expect(existsSync(createdOverlayDir)).toBe(true);
				const exited = Promise.withResolvers<number>();
				return {
					pid: 7777,
					exited: exited.promise,
					events: (async function* () {
						yield { type: "assistant", text: "omp done", stop: "stop" } as AgentEvent;
						yield { type: "turn_end" } as AgentEvent;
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
			const res = await runCrossWorker({
				prompt: "inspect",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omp",
				mode: "readonly",
				cwd: workDir,
			});
			expect(res.status).toBe("done");
			expect(calls[0]!.env.DOTZ_CROSS_WORKER_MODE).toBe("readonly");
			expect(createdOverlayDir).toContain(`cross-worker-${res.id}`);
			expect(existsSync(createdOverlayDir)).toBe(false);
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("installCrossWorkerSession blocks edit and write tools when DOTZ_CROSS_WORKER_MODE=readonly", () => {
		const prevMode = process.env.DOTZ_CROSS_WORKER_MODE;
		const noop = () => {};
		const hooks = {
			enforceRules: noop,
			workerGuard: noop,
			installOutputCap: noop,
			installTaskCap: noop,
			installCompactKept: noop,
			shortCache: noop,
			keepClaudeAiConnectorsOff: noop,
			keyProvider: noop,
		};
		try {
			process.env.DOTZ_CROSS_WORKER_MODE = "readonly";
			const roHandlers: Array<(ev: any) => any> = [];
			installCrossWorkerSession({ on: (ev: string, fn: (e: any) => any) => ev === "tool_call" && roHandlers.push(fn) }, hooks);
			expect(roHandlers).toHaveLength(1);
			for (const toolName of ["edit", "write", "edit_file", "write_file", "patch", "multi_edit", "notebook_edit", "lsp_rename"]) {
				const out = roHandlers[0]!({ toolName });
				expect(out?.block).toBe(true);
				expect(out?.reason).toContain("readonly");
			}
			expect(roHandlers[0]!({ toolName: "read" })).toBeUndefined();

			process.env.DOTZ_CROSS_WORKER_MODE = "edit";
			const editHandlers: Array<(ev: any) => any> = [];
			installCrossWorkerSession({ on: (ev: string, fn: (e: any) => any) => ev === "tool_call" && editHandlers.push(fn) }, hooks);
			expect(editHandlers).toHaveLength(0);
		} finally {
			if (prevMode === undefined) delete process.env.DOTZ_CROSS_WORKER_MODE;
			else process.env.DOTZ_CROSS_WORKER_MODE = prevMode;
		}
	});

	test("startCrossWorker dynamically shrinks concurrency cap under memory pressure and queues overflow up to FIFO bound", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-limits-"));
		const releases: Array<() => void> = [];
		adapters.omo = makeControlledAdapter((_o, push, close) => {
			const gate = Promise.withResolvers<void>();
			releases.push(gate.resolve);
			void gate.promise.then(() => {
				push({ type: "assistant", text: "ok", stop: "stop" });
				push({ type: "turn_end" });
				close();
			});
		});
		setMachineProbe(() => ({ totalGb: 16, availableGb: 3.5, cpus: 10 }));
		try {
			expect(maxConcurrentCrossWorkers()).toBe(1);
			const first = startCrossWorker({ prompt: "one", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, notifyOnDone: false });
			const queued = Array.from({ length: 16 }, (_, i) => startCrossWorker({ prompt: `q-${i}`, model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, notifyOnDone: false }));
			expect(releases.length).toBe(1);
			expect(() => startCrossWorker({ prompt: "overflow", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, notifyOnDone: false })).toThrow(CrossWorkerBusyError);
			shutdownCrossWorkers();
			await Promise.all([first.done, ...queued.map(q => q.done)]);
			releases.length = 0;

			setMachineProbe(() => ({ totalGb: 16, availableGb: 4.5, cpus: 10 }));
			expect(maxConcurrentCrossWorkers()).toBe(2);
			const a = startCrossWorker({ prompt: "a", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, notifyOnDone: false });
			const b = startCrossWorker({ prompt: "b", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, notifyOnDone: false });
			const c = startCrossWorker({ prompt: "c", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir, notifyOnDone: false });
			expect(releases.length).toBe(2);
			let released = 0;
			while (released < 3) {
				while (releases.length > 0) {
					releases.shift()!();
					released++;
				}
				for (let i = 0; i < 8; i++) await Promise.resolve();
			}
			await Promise.all([a.done, b.done, c.done]);
		} finally {
			releases.splice(0).forEach(r => r());
			shutdownCrossWorkers();
			setMachineProbe(() => ({ totalGb: 64, availableGb: 56, cpus: 16 }));
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	test("buildCrossWorkerSystemNote attaches non-coding discipline only to orchestrator non-coding briefs and never to coding lanes or code tasks", () => {
		const nonRepoDir = mkdtempSync(join(tmpdir(), "dotz-cw-nc-"));
		try {
			const nc = buildCrossWorkerSystemNote("readonly", {
				source: "orchestrator",
				cwd: nonRepoDir,
				prompt: "엄마 칠순 한정식 룸 후보와 예산·알레르기 조건을 반증 검토해줘",
			});
			expect(nc).toStartWith(CROSS_WORKER_READONLY_NOTE);
			expect(nc).toContain(CROSS_WORKER_NON_CODING_NOTE);

			const codingLane = buildCrossWorkerSystemNote("readonly", {
				source: "lane:fix-pricing",
				cwd: nonRepoDir,
				prompt: "Compare vendor pricing quotes and audit caveats",
			});
			expect(codingLane).not.toContain(CROSS_WORKER_NON_CODING_NOTE);

			const codingBrief = buildCrossWorkerSystemNote("edit", {
				source: "orchestrator",
				cwd: nonRepoDir,
				prompt: "Fix rounding bug in src/pricing.ts and run bun test",
			});
			expect(codingBrief).not.toContain(CROSS_WORKER_NON_CODING_NOTE);
		} finally {
			rmSync(nonRepoDir, { recursive: true, force: true });
		}
	});

	test("cross-worker steers wrap-up near turn/tool budget and preserves partial tool trail when aborted without final text", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "dotz-cw-trail-"));
		try {
			const sent: Array<{ text: string; mode: string }> = [];
			adapters.omo = {
				...makeControlledAdapter((_o, push, close) => {
					queueMicrotask(() => {
						push({ type: "assistant", text: "step 1", stop: "other" });
						push({ type: "assistant", text: "step 2", stop: "other" });
						push({ type: "assistant", text: "step 3 triggers wrap-up", stop: "other" });
						push({ type: "assistant", text: "final synthesized report", stop: "stop" });
						push({ type: "turn_end" });
						close();
					});
				}),
				start(opts) {
					const proc = makeControlledAdapter((_o, push, close) => {
						queueMicrotask(() => {
							push({ type: "assistant", text: "step 1", stop: "other" });
							push({ type: "assistant", text: "step 2", stop: "other" });
							push({ type: "assistant", text: "step 3 triggers wrap-up", stop: "other" });
							push({ type: "assistant", text: "final synthesized report", stop: "stop" });
							push({ type: "turn_end" });
							close();
						});
					}).start(opts);
					const origSend = proc.send.bind(proc);
					proc.send = (text, mode) => {
						sent.push({ text, mode });
						origSend(text, mode);
					};
					return proc;
				},
			};
			const wrapped = await runCrossWorker({
				prompt: "deep multi-source comparison",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				maxTurns: 5,
			});
			expect(wrapped.status).toBe("done");
			expect(wrapped.output).toBe("final synthesized report");
			expect(sent.some(m => m.mode === "steer" && m.text.includes("Approaching turn/tool budget"))).toBe(true);

			adapters.omo = makeControlledAdapter((_o, push) => {
				queueMicrotask(() => {
					push({ type: "activity", row: { type: "tool_call", tool: "bash", intent: "Fetched law.go.kr article 95-2" } });
					push({ type: "activity", row: { type: "tool_call", tool: "bash", intent: "Ran bun -e tax calculation" } });
					push({ type: "activity", row: { type: "tool_call", tool: "bash", intent: "Extra call past limit" } });
				});
			});
			const aborted = await runCrossWorker({
				prompt: "hard research aborted mid-tool-loop",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				maxTurns: 2,
				maxToolCalls: 2,
			});
			expect(aborted.status).toBe("aborted");
			expect(aborted.output).toContain("Partial progress before exceeded max tool calls");
			expect(aborted.output).toContain("Fetched law.go.kr article 95-2");
			expect(aborted.output).toContain("Ran bun -e tax calculation");

			adapters.omo = makeControlledAdapter((_o, push) => {
				queueMicrotask(() => {
					push({ type: "assistant", text: "항공권 가격을 조회하고 있습니다...", stop: "other" });
					push({ type: "activity", row: { type: "tool_call", tool: "bash", intent: "Fetched ANA fare table" } });
					push({ type: "activity", row: { type: "tool_call", tool: "bash", intent: "Checked JAL baggage rule" } });
					push({ type: "activity", row: { type: "tool_call", tool: "bash", intent: "Extra call past limit" } });
				});
			});
			const abortedWithNote = await runCrossWorker({
				prompt: "compare fares with brief intermediate text before abort",
				model: "anthropic/claude-sonnet-5-5:high",
				runtime: "omo",
				cwd: workDir,
				maxTurns: 4,
				maxToolCalls: 2,
			});
			expect(abortedWithNote.status).toBe("aborted");
			expect(abortedWithNote.output).toContain("Partial progress before exceeded max tool calls");
			expect(abortedWithNote.output).toContain("Fetched ANA fare table");
			expect(abortedWithNote.output).toContain("Checked JAL baggage rule");
			expect(abortedWithNote.output).toContain("항공권 가격을 조회하고 있습니다...");
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});
});
