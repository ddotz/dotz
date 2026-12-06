import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as Lanes from "./lanes.ts";
import { cfg } from "./config.ts";
import { adapters } from "./runtime/index.ts";
import { omp } from "./runtime/omp.ts";
import { flush } from "./runtime/test-clock.ts";
import { dir } from "./lanestate.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode, SpawnOpts } from "./runtime/types.ts";

const DATA = process.env.DOTZ_DIR!;
const l: typeof Lanes = await import("./lanes.ts");
(await import("./lanestate.ts")).resetLaneStateForTest();

let failNextSpawn: string | undefined;

class FakeAgent implements AgentProcess {
	pid = 8500;
	private queue: AgentEvent[] = [];
	private wake = Promise.withResolvers<void>();
	private exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly events = this.stream();
	private async *stream(): AsyncGenerator<AgentEvent> {
		for (;;) {
			while (this.queue.length) yield this.queue.shift()!;
			await this.wake.promise;
			this.wake = Promise.withResolvers<void>();
		}
	}
	async push(...events: AgentEvent[]): Promise<void> {
		this.queue.push(...events);
		this.wake.resolve();
		await flush();
	}
	send(_text: string, _mode: SendMode): void {}
	abort = () => {};
	compact = () => {};
	refreshUsage = () => {};
	refreshSession = () => {};
	watchSubagents = () => {};
	kill = () => this.exit.resolve(0);
}

const spawns: FakeAgent[] = [];
const fake: RuntimeAdapter = {
	id: "omp",
	caps: { steer: "native", subagents: "none", contextNumbers: "none", compact: "none", sessionTranscript: true, promptCacheKeepalive: false },
	start(_opts: SpawnOpts) {
		if (failNextSpawn) {
			const msg = failNextSpawn;
			failNextSpawn = undefined;
			throw new Error(msg);
		}
		const a = new FakeAgent();
		spawns.push(a);
		return a;
	},
	classifyError: omp.classifyError,
	recentExchanges: () => "",
	detect: async () => ({ installed: true }),
};

const savedCfg = { lanes: cfg.lanes };
const reports: string[] = [];
const CWD = join(DATA, "laneops-work");

beforeAll(() => {
	mkdirSync(CWD, { recursive: true });
	adapters.fakeops = fake;
	cfg.lanes = { ...cfg.lanes, runtime: "fakeops" };
	l.setReportHandler((_lane, text) => void reports.push(text));
	l.setIdleHandler(() => {});
	l.setNoticeHandler(() => {});
});
afterAll(() => {
	delete adapters.fakeops;
	Object.assign(cfg, savedCfg);
});

test("startQueuedLanes marks a queued lane exited with startError and reports [fail] when brief.md is unreadable", () => {
	reports.length = 0;
	const lane = l.launch("ops-missing-brief", CWD, "Queued work.\nDone when: tests pass");
	l.stopLane("ops-missing-brief");
	lane.status = "starting";
	lane.waiting = "slot limit";
	lane.proc = undefined;
	rmSync(join(dir(lane.name), "brief.md"), { force: true });

	const started = l.startQueuedLanes();
	expect(started).not.toContain("ops-missing-brief");
	expect(lane.status).toBe("exited");
	expect(lane.startError).toBeTruthy();
	expect(reports.some(r => r.startsWith("[fail]"))).toBe(true);
});

test("handoverLane guards spawn() failure: preserves pendingHandover, sets exited state, reports [fail], and throws", async () => {
	reports.length = 0;
	const lane = l.launch("ops-handover-fail", CWD, "Handover test.\nDone when: tests pass");
	l.stopLane("ops-handover-fail");
	await flush();
	const oldSession = join(DATA, "old-omo.jsonl");
	writeFileSync(oldSession, "{}\n");
	lane.sessionFile = oldSession;
	lane.runtime = "omo";

	failNextSpawn = "boom spawn failed";
	expect(() => l.handoverLane("ops-handover-fail", "keep this owner note")).toThrow("boom spawn failed");
	expect(lane.status).toBe("exited");
	expect(lane.proc).toBeUndefined();
	expect(lane.pendingHandover).toBe("keep this owner note");
	expect(reports.some(r => r.startsWith("[fail]") && r.includes("boom spawn failed"))).toBe(true);
});

test("rotateLane guards spawn() failure: sets exited state, reports [fail], and rejects", async () => {
	reports.length = 0;
	const lane = l.launch("ops-rotate-fail", CWD, "Rotate test.\nDone when: tests pass");
	const agent = spawns.at(-1)!;
	await agent.push({ type: "turn_start" }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });
	expect(lane.status).toBe("idle");

	failNextSpawn = "rotate spawn broke";
	await expect(l.rotateLane("ops-rotate-fail", "context limit")).rejects.toThrow("rotate spawn broke");
	expect(lane.status).toBe("exited");
	expect(lane.proc).toBeUndefined();
	expect(reports.some(r => r.startsWith("[fail]") && r.includes("rotate spawn broke"))).toBe(true);
});
