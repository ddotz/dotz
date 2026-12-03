import { afterEach, expect, test } from "bun:test";
import { agyLimits, agyUsage, parseAgyModels, resetAgyUsageForTest, resetsInMs, withAgy } from "./agy-usage.ts";
import { cfg } from "./config.ts";
import { classifyProviderError, resumeDelay } from "./providers.ts";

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
	await agyUsage(60_000, run(OUT), true);
	expect(runs).toBe(2);
	const quota = withAgy({ providers: [{ provider: "anthropic", limits: [] }], unavailable: [] }, first);
	expect(quota.providers.map(p => p.provider)).toEqual(["agy", "anthropic"]);
	resetAgyUsageForTest();
	expect(withAgy({ providers: [], unavailable: [] }, await agyUsage(0, run("Please sign in\n"))).unavailable.map(u => u.provider)).toEqual(["agy"]);
});

test("agy quota errors classify as rate and parse Resets in durations for automatic resume", () => {
	const msg = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 29m7s.";
	expect(classifyProviderError(msg)).toBe("rate");
	expect(resetsInMs(msg)).toBe((29 * 60 + 7) * 1000);
	expect(resetsInMs("Resets in 1h5m3s")).toBe((3600 + 5 * 60 + 3) * 1000);
	expect(resetsInMs("Resets in 45s")).toBe(45_000);
	expect(resetsInMs("no duration here")).toBeUndefined();
	expect(resumeDelay(msg, [], 1_000_000)).toEqual({ ms: (29 * 60 + 7) * 1000 + 60_000, reset: true });
});

test("parseAgyModels reads piped tab-separated agy models output as well as spaced TTY output", () => {
	const piped = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\n";
	expect(parseAgyModels(piped)).toEqual([
		{ selector: "agy/gemini-4-neon", name: "Gemini 4 Neon", provider: "agy", reasoning: true, thinking: ["low", "high"] },
		{ selector: "agy/gemini-4-hydrogen", name: "Gemini 4 Hydrogen", provider: "agy", reasoning: true, thinking: ["medium"] },
		{ selector: "agy/gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", provider: "agy", reasoning: false, thinking: [] },
	]);
});
