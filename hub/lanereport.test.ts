import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type * as Lanes from "./lanes.ts";
import { cfg } from "./config.ts";
import { adapters } from "./runtime/index.ts";
import { omp } from "./runtime/omp.ts";
import { flush } from "./runtime/test-clock.ts";
import { dir } from "./lanestate.ts";
import { REPORT_DEBOUNCE_MS, scheduleReport } from "./lanereport.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode, SpawnOpts } from "./runtime/types.ts";

const DATA = process.env.DOTZ_DIR!;
const l: typeof Lanes = await import("./lanes.ts");
(await import("./lanestate.ts")).resetLaneStateForTest();

class FakeAgent implements AgentProcess {
	pid = 8400;
	private exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly events = (async function* (): AsyncGenerator<AgentEvent> {})();
	send(_text: string, _mode: SendMode): void {}
	abort = () => {};
	compact = () => {};
	refreshUsage = () => {};
	refreshSession = () => {};
	watchSubagents = () => {};
	kill = () => this.exit.resolve(0);
}

const fake: RuntimeAdapter = {
	id: "omp",
	caps: { steer: "native", subagents: "none", contextNumbers: "none", compact: "none", sessionTranscript: false, promptCacheKeepalive: false },
	start: (_opts: SpawnOpts) => new FakeAgent(),
	classifyError: omp.classifyError,
	recentExchanges: () => undefined,
	detect: async () => ({ installed: true }),
};

const savedCfg = { lanes: cfg.lanes };
const reports: string[] = [];
const CWD = join(DATA, "lanereport-work");

beforeAll(() => {
	mkdirSync(CWD, { recursive: true });
	adapters.fakereport = fake;
	cfg.lanes = { ...cfg.lanes, runtime: "fakereport" };
	l.setReportHandler((_lane, text) => void reports.push(text));
	l.setIdleHandler(() => {});
	l.setNoticeHandler(() => {});
});
afterAll(() => {
	delete adapters.fakereport;
	Object.assign(cfg, savedCfg);
});

test("scheduleReport flushes synchronously when REPORT_DEBOUNCE_MS <= 0 without arming a cancellable timer", () => {
	expect(REPORT_DEBOUNCE_MS).toBeLessThanOrEqual(0);
	reports.length = 0;
	const lane = l.launch("rep-sync", CWD, "Ship it.\nDone when: tests pass");
	lane.lastText = "[run] sync flush works";
	lane.unreported = true;
	scheduleReport(lane);
	expect(lane.timer).toBeUndefined();
	expect(reports).toEqual(["[run] sync flush works"]);
	l.stopLane("rep-sync");
});

test("gatewayCheck exception is caught and falls back to delivering the [done] report instead of silently dropping it", async () => {
	reports.length = 0;
	const lane = l.launch("rep-gw-catch", CWD, "Ship it.\nDone when: tests pass");
	// Replace brief.md with a directory so readFileSync(briefFile) inside gatewayCheck throws EISDIR.
	const briefPath = join(dir(lane.name), "brief.md");
	const { rmSync } = await import("node:fs");
	rmSync(briefPath, { force: true });
	mkdirSync(briefPath, { recursive: true });

	lane.lastText = "[done] 작업을 마쳤어요.";
	lane.unreported = true;
	scheduleReport(lane);
	await flush();
	expect(reports).toEqual(["[done] 작업을 마쳤어요."]);
	l.stopLane("rep-gw-catch");
	await flush();
});
