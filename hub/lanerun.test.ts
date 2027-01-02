import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as Lanes from "./lanes.ts";
import { cfg } from "./config.ts";
import { adapters } from "./runtime/index.ts";
import { omp } from "./runtime/omp.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import * as stuck from "./stuck.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode, SpawnOpts } from "./runtime/types.ts";

const DATA = process.env.DOTZ_DIR!;
const STUCK_MS = 10 * 60_000;
process.env.DOTZ_STUCK_MS = String(STUCK_MS);
const l: typeof Lanes = await import("./lanes.ts");
(await import("./lanestate.ts")).resetLaneStateForTest();

class FakeAgent implements AgentProcess {
	static next = 8300;
	pid = FakeAgent.next++;
	aborts = 0;
	awaiting = false;
	private queue: AgentEvent[] = [];
	private wake = Promise.withResolvers<void>();
	private exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly events = this.stream();
	constructor(readonly opts: SpawnOpts) {}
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
	async die(code: number): Promise<void> {
		this.exit.resolve(code);
		await flush();
	}
	awaitingAsync = () => this.awaiting;
	send(_text: string, _mode: SendMode): void {}
	abort = () => void this.aborts++;
	compact = () => {};
	refreshUsage = () => {};
	refreshSession = () => {};
	watchSubagents = () => {};
	kill = () => this.exit.resolve(0);
}

const spawns: FakeAgent[] = [];
const fake: RuntimeAdapter = {
	id: "agy",
	caps: { steer: "native", subagents: "live", contextNumbers: "exact", compact: "slash", sessionTranscript: true, promptCacheKeepalive: false, contextLimit: "rotate" },
	start(opts) {
		const agent = new FakeAgent(opts);
		spawns.push(agent);
		return agent;
	},
	classifyError: omp.classifyError,
	recentExchanges: () => "",
	detect: async () => ({ installed: true }),
};

const savedCfg = { lanes: cfg.lanes };
const reports: string[] = [];
const CWD = join(DATA, "lanerun-work");
let restoreCpu: stuck.CpuSampler | undefined;

beforeAll(() => {
	mkdirSync(CWD, { recursive: true });
	adapters.fakerun = fake;
	cfg.lanes = { ...cfg.lanes, runtime: "fakerun" };
	restoreCpu = stuck.setCpuSampler(async () => 0);
	l.setReportHandler((_lane, text) => void reports.push(text));
	l.setIdleHandler(() => {});
	l.setNoticeHandler(() => {});
});
afterAll(() => {
	if (restoreCpu) stuck.setCpuSampler(restoreCpu);
	delete adapters.fakerun;
	Object.assign(cfg, savedCfg);
});

test("laneStuck exempts an agy lane whose proc.awaitingAsync() is true even when no wait tool is open", async () => {
	const lane = l.launch("run-async-exempt", CWD, "Wait on subagents.\nDone when: tests pass");
	const agent = spawns.at(-1)!;
	const session = join(DATA, "run-async-exempt.jsonl");
	writeFileSync(session, "{}\n");
	await agent.push({ type: "session", ref: session }, { type: "turn_start" });
	// On agy, invoke_subagent returns tool_result immediately (w.waiting() is false) while awaitingAsync() stays true.
	agent.awaiting = true;
	await agent.push({ type: "subagent", update: { id: "sub-agy", description: "worker", status: "running" } });
	await advance(STUCK_MS + 2 * 60_000);
	await flush();
	expect(agent.aborts).toBe(0);
	expect(lane.status).toBe("working");
	await agent.push({ type: "activity", row: { type: "tool_call", tool: "run_command", call_id: "cmd-hung", text: "run_command" } });
	await advance(STUCK_MS + 2 * 60_000);
	await flush();
	expect(agent.aborts).toBe(1);
	l.stopLane("run-async-exempt");
	await flush();
});

test("silent pre-session exit (code 0 or 143 without explicit stop) reports failure immediately instead of disappearing", async () => {
	for (const code of [0, 143]) {
		reports.length = 0;
		const name = `run-presess-${code}`;
		const lane = l.launch(name, CWD, "Start quickly.\nDone when: tests pass");
		const agent = spawns.at(-1)!;
		expect(lane.sessionFile).toBeUndefined();
		await agent.die(code);
		expect(lane.status).toBe("exited");
		expect(reports).toHaveLength(1);
		expect(reports[0]).toStartWith("[lane exited]");
		expect(reports[0]).toContain(`code ${code}`);
	}
});

test("explicit stopLane before sessionFile stays quiet and does not emit an unexpected exit report", async () => {
	reports.length = 0;
	const lane = l.launch("run-explicit-stop", CWD, "Stop cleanly.\nDone when: tests pass");
	expect(lane.sessionFile).toBeUndefined();
	l.stopLane("run-explicit-stop");
	await flush();
	expect(lane.status).toBe("exited");
	expect(reports).toEqual([]);
});
