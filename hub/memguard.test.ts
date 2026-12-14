import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shutdownCrossWorkers, startCrossWorker } from "./cross-worker.ts";
import { checkMemoryGuard, guardedAgents, MAX_RESTARTS, resetMemoryGuardState, restartWording, rssOf, startMemoryGuard } from "./memguard.ts";
import { onEmit, type HubEvent } from "./events.ts";
import { adapters } from "./runtime/index.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter } from "./runtime/types.ts";

test("a restart held for running omp subagents says so and does not claim a restart", () => {
	const w = restartWording(["build", "review"], "9.0", "8", true);
	expect(w.log).toContain("held");
	expect(w.log).toContain("build, review");
	expect(w.status).toContain("held");
	expect(w.status).not.toContain("restarted");
	expect("notify" in w).toBe(false);
});

test("a restart that goes ahead says restarted without owner alert copy", () => {
	for (const held of [undefined, []]) {
		const w = restartWording(held, "9.0", "8", true);
		expect(w.status).toContain("restarted");
		expect("notify" in w).toBe(false);
	}
});

test("checkMemoryGuard restarts over-limit agents and caps restarts without emitting owner alerts", async () => {
	resetMemoryGuardState();
	const emitted: HubEvent[] = [];
	const listener = (e: HubEvent) => emitted.push(e);
	onEmit(listener);
	const restarts: string[] = [];
	const agent = { key: "orchestrator", pid: 999999, busy: true, restart: (note: string) => { restarts.push(note); } };
	const overKb = 9 * 1024 * 1024;
	let nowMs = 1_700_000_000_000;
	try {
		for (let i = 0; i < MAX_RESTARTS + 2; i++) {
			await checkMemoryGuard({
				agents: () => [agent],
				rss: async () => new Map([[agent.pid, overKb]]),
				limitGb: () => 8,
				now: () => (nowMs += 60_000),
			});
		}
		expect(restarts).toHaveLength(MAX_RESTARTS);
		expect(restarts[0]).toContain("9.0");
		expect(emitted.filter(e => e.kind === "out" || e.nk === "alert")).toHaveLength(0);
		expect(startMemoryGuard.length).toBe(0);
	} finally {
		resetMemoryGuardState();
	}
});

test("rssOf sums descendant process tree RSS rather than only the root pid", async () => {
	const ps = [
		"  100     1   50000 00:01.00 Mon Dec 14 01:00:00 2026",
		"  101   100 1500000 00:10.00 Mon Dec 14 01:00:01 2026",
		"  102   101 2500000 00:20.00 Mon Dec 14 01:00:02 2026",
		"  200     1  300000 00:02.00 Mon Dec 14 01:00:03 2026",
	].join("\n");
	const rss = await rssOf([100, 200, 999], ps);
	expect(rss.get(100)).toBe(4050000);
	expect(rss.get(200)).toBe(300000);
	expect(rss.has(999)).toBe(false);
});

test("guardedAgents includes running cross-workers and aborts them when memory guard triggers", async () => {
	const origOmo = adapters.omo!;
	const workDir = mkdtempSync(join(tmpdir(), "dotz-mg-cw-"));
	let killed = false;
	const gate = Promise.withResolvers<void>();
	adapters.omo = {
		...origOmo,
		start(): AgentProcess {
			const exited = Promise.withResolvers<number>();
			const close = () => exited.resolve(0);
			return {
				pid: 424242,
				exited: exited.promise,
				events: (async function* (): AsyncGenerator<AgentEvent> {
					await gate.promise;
				})(),
				send() {},
				abort() {},
				compact() {},
				refreshUsage() {},
				refreshSession() {},
				watchSubagents() {},
				kill() {
					killed = true;
					gate.resolve();
					close();
				},
			};
		},
	} as RuntimeAdapter;
	try {
		const started = startCrossWorker({ prompt: "heavy scan", model: "anthropic/claude-sonnet-5-5:high", runtime: "omo", cwd: workDir });
		const cwAgent = guardedAgents().find(a => a.key === `cw:${started.run.id}`);
		expect(cwAgent).toBeDefined();
		expect(cwAgent?.pid).toBe(424242);
		await cwAgent!.restart("memory limit exceeded");
		await started.done;
		expect(killed).toBe(true);
	} finally {
		gate.resolve();
		shutdownCrossWorkers();
		adapters.omo = origOmo;
		rmSync(workDir, { recursive: true, force: true });
	}
});
