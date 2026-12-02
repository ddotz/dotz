import { afterEach, expect, test } from "bun:test";
import { agyLimits, agyUsage, resetAgyUsageForTest, withAgy } from "./agy-usage.ts";
import { cfg } from "./config.ts";

const OUT = "Gemini Models\tWeekly Limit Remaining\t91%\t2026-12-08T07:52:41Z\nGemini Models\tFive Hour Limit Remaining\t81%\t2026-12-02T18:33:59Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n";
const was = { runtime: cfg.runtime, orchestrator: cfg.orchestrator, lanes: cfg.lanes };
afterEach(() => {
	cfg.runtime = was.runtime;
	cfg.orchestrator = was.orchestrator;
	cfg.lanes = was.lanes;
	resetAgyUsageForTest();
});

test("agy usage lines become limits, five hours before the week in each group, and a bucket never used has no reset time", () => {
	const limits = agyLimits(OUT);
	expect(limits.map(l => [l.id, l.label, l.remaining, l.resets_at])).toEqual([
		["agy:gemini:5h", "Gemini 5시간 한도", 81, Date.parse("2026-12-02T18:33:59Z")],
		["agy:gemini:7d", "Gemini 7일 한도", 91, Date.parse("2026-12-08T07:52:41Z")],
		["agy:claude-and-gpt:5h", "Claude and GPT 5시간 한도", 100, null],
		["agy:claude-and-gpt:7d", "Claude and GPT 7일 한도", 100, null],
	]);
	expect(agyLimits("Please sign in to view usage\n")).toEqual([]);
});

test("agy usage is read only while a role runs on agy, once per fresh window, and a read with no limits is listed as unreadable", async () => {
	let runs = 0;
	const run = (stdout: string) => async () => (runs++, { code: 0, stdout });
	cfg.runtime = "omo";
	cfg.orchestrator = {};
	cfg.lanes = {};
	expect(agyUsage(0, run(OUT))).toBeUndefined();
	expect(runs).toBe(0);
	cfg.lanes = { runtime: "agy" };
	const first = await agyUsage(0, run(OUT));
	await agyUsage(60_000, run(OUT));
	expect(runs).toBe(1);
	const quota = withAgy({ providers: [{ provider: "anthropic", limits: [] }], unavailable: [] }, first);
	expect(quota.providers.map(p => p.provider)).toEqual(["agy", "anthropic"]);
	resetAgyUsageForTest();
	expect(withAgy({ providers: [], unavailable: [] }, await agyUsage(0, run("Please sign in\n"))).unavailable.map(u => u.provider)).toEqual(["agy"]);
});
