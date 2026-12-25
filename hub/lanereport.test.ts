import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as Lanes from "./lanes.ts";
import { cfg } from "./config.ts";
import { wordsFile } from "./word-ban.ts";
import { adapters } from "./runtime/index.ts";
import { omp } from "./runtime/omp.ts";
import { flush } from "./runtime/test-clock.ts";
import { dir } from "./lanestate.ts";
import { REPORT_DEBOUNCE_MS, scheduleReport } from "./lanereport.ts";
import { FakeAgent } from "./test-helpers.ts";
import type { RuntimeAdapter, SpawnOpts } from "./runtime/types.ts";

const DATA = process.env.DOTZ_DIR!;
const l: typeof Lanes = await import("./lanes.ts");
(await import("./lanestate.ts")).resetLaneStateForTest();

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

test("[done] is bounced back once when unread owner messages sit in lane.held, delivering them before completion", async () => {
	reports.length = 0;
	const lane = l.launch("rep-held-done", CWD, "Ship it.\nDone when: tests pass");
	const proc = lane.proc as unknown as FakeAgent;
	proc.sent.length = 0;
	lane.held = ["[owner via web] 하나 더 확인해주세요"];
	lane.lastText = "[done] 작업을 마쳤어요.";
	lane.unreported = true;
	scheduleReport(lane);
	await flush();
	expect(reports).toEqual([]);
	expect(lane.held).toEqual([]);
	expect(proc.sent.some(s => s.text.includes("하나 더 확인해주세요"))).toBe(true);

	lane.lastText = "[done] 추가 요청까지 반영했어요.";
	lane.unreported = true;
	scheduleReport(lane);
	await flush();
	expect(reports).toEqual(["[done] 추가 요청까지 반영했어요."]);
	l.stopLane("rep-held-done");
	await flush();
});

test("lanereport auto-replaces banned words before bouncing and skips full-lane bounce when only non-owner language differs", async () => {
	const savedLang = cfg.identity?.language;
	cfg.identity = { ...cfg.identity, language: "ko" };
	mkdirSync(join(wordsFile(), ".."), { recursive: true });
	writeFileSync(wordsFile(), JSON.stringify({ words: [{ word: "빨간 시험", use: "red test" }] }));
	try {
		reports.length = 0;
		const lane = l.launch("rep-opt", CWD, "Ship it.\nDone when: tests pass");
		const proc = lane.proc as unknown as FakeAgent;
		proc.sent.length = 0;

		lane.lastText = "[run] 빨간 시험이 통과했어요";
		lane.unreported = true;
		scheduleReport(lane);
		expect(proc.sent).toEqual([]);
		expect(reports.at(-1)).toBe("[run] red test이 통과했어요");

		lane.lastText = "[run] The prototype build passes now and all tests are green.";
		lane.unreported = true;
		scheduleReport(lane);
		expect(proc.sent).toEqual([]);
		expect(reports.at(-1)).toBe("[run] The prototype build passes now and all tests are green.");

		lane.lastText = "Summary before status line.\n[run] 진행 중이에요";
		lane.unreported = true;
		scheduleReport(lane);
		expect(proc.sent).toHaveLength(1);
		l.stopLane("rep-opt");
		await flush();
	} finally {
		rmSync(wordsFile(), { force: true });
		cfg.identity = { ...cfg.identity, language: savedLang };
	}
});
