import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type * as Lanes from "./lanes.ts";
import { cfg } from "./config.ts";
import { msg } from "./i18n.ts";
import { adapters } from "./runtime/index.ts";
import { omp } from "./runtime/omp.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import { WATCHDOG_MS } from "./laneprompt.ts";
import { RECOVERY_MAX } from "./lanerun.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode, SpawnOpts } from "./runtime/types.ts";

const DATA = process.env.DOTZ_DIR!;
const l: typeof Lanes = await import("./lanes.ts");
(await import("./lanestate.ts")).resetLaneStateForTest();

class FakeAgent implements AgentProcess {
	static next = 8200;
	pid = FakeAgent.next++;
	sent: { text: string; mode: SendMode }[] = [];
	kills: (boolean | undefined)[] = [];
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
	send = (text: string, mode: SendMode) => void this.sent.push({ text, mode });
	abort = () => {};
	compact = () => {};
	refreshUsage = () => {};
	refreshSession = () => {};
	watchSubagents = () => {};
	kill = (force?: boolean) => {
		this.kills.push(force);
		this.exit.resolve(137);
	};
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
const CWD = join(DATA, "laneprompt-work");

beforeAll(() => {
	mkdirSync(CWD, { recursive: true });
	adapters.fakeprompt = fake;
	cfg.lanes = { ...cfg.lanes, runtime: "fakeprompt" };
	l.setReportHandler((_lane, text) => void reports.push(text));
	l.setIdleHandler(() => {});
	l.setNoticeHandler(() => {});
});
afterAll(() => {
	delete adapters.fakeprompt;
	Object.assign(cfg, savedCfg);
});

test("pre-session watchdog preserves original brief.md prompt instead of msg().laneStopped and is bounded by RECOVERY_MAX", async () => {
	reports.length = 0;
	const before = spawns.length;
	const lane = l.launch("prompt-wd", CWD, "Unique brief task 9912.\nDone when: tests pass");
	expect(lane.sessionFile).toBeUndefined();

	for (let attempt = 1; attempt <= RECOVERY_MAX; attempt++) {
		await advance(WATCHDOG_MS + 100);
		await flush();
		expect(spawns.length).toBe(before + 1 + attempt);
		const revived = spawns.at(-1)!;
		expect(revived.opts.resume).toBeUndefined();
		const text = revived.sent.map(s => s.text).join("\n");
		expect(text).toContain("Unique brief task 9912.");
		expect(text).not.toContain(msg().laneStopped);
	}

	// Next watchdog expiration hits RECOVERY_MAX and reports [lane stuck] instead of looping infinitely.
	const countAtCap = spawns.length;
	await advance(WATCHDOG_MS + 100);
	await flush();
	expect(spawns.length).toBe(countAtCap);
	expect(reports.some(r => r.startsWith("[lane stuck]"))).toBe(true);
	l.stopLane("prompt-wd");
	await flush();
});

test("watchdog is not armed while gateBootstrap is running and arms for full WATCHDOG_MS once bootstrap flushes", async () => {
	const before = spawns.length;
	const lane = l.launch("prompt-boot", CWD, "Bootstrap task.\nDone when: tests pass");
	const agent = spawns.at(-1)!;
	// Simulate an active gateBootstrap holding the prompt: re-send with bootstrapping=true.
	clearTimeout(lane.watchdog);
	lane.watchdog = undefined;
	lane.bootstrapping = true;
	const { prompt } = await import("./laneprompt.ts");
	prompt(lane, "Held during bootstrap");

	// Even after 110s (bootstrap takes up to 100s) and even 130s while bootstrapping, watchdog must NOT fire.
	await advance(WATCHDOG_MS + 10_000);
	await flush();
	expect(agent.kills).toEqual([]);
	expect(spawns.length).toBe(before + 1);

	// Bootstrap completes and flushes: watchdog now arms for full WATCHDOG_MS from flush time.
	lane.bootstrapping = false;
	const flushCb = lane.onBootstrapFlush;
	lane.onBootstrapFlush = undefined;
	flushCb?.();

	await advance(WATCHDOG_MS - 10_000);
	await flush();
	expect(agent.kills).toEqual([]);

	await advance(15_000);
	await flush();
	expect(agent.kills).toContain(true);
	expect(spawns.length).toBe(before + 2);
	l.stopLane("prompt-boot");
	await flush();
});
