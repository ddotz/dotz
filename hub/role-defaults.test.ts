import { afterEach, expect, test } from "bun:test";
import { parseAgyModels } from "./agy-usage.ts";
import { cfg } from "./config.ts";
import { callModel, modelDeps, oneShotStore, outlangModel } from "./outlang.ts";
import { replyDefault } from "./reply-model.ts";
import { agyCliModel, defaultForRole, effectiveRoleModel, fitsRuntime, modelChoices, modelHeaviness, modelName, roleDefault, setModelsReader, setQuotaReader } from "./role-defaults.ts";
import { agyModel } from "./runtime/agy-launch.ts";
import { useRows, useWeights } from "./model-effort.ts";

const was = { runtime: cfg.runtime, orchestrator: cfg.orchestrator, lanes: cfg.lanes, models: cfg.models };
const realSpawn = modelDeps.spawn;

afterEach(() => {
	cfg.runtime = was.runtime;
	cfg.orchestrator = was.orchestrator;
	cfg.lanes = was.lanes;
	cfg.models = was.models;
	modelDeps.spawn = realSpawn;
	setModelsReader(undefined);
	setQuotaReader(undefined);
	useWeights(() => undefined);
	useRows(() => undefined);
});

const AGY_MODELS_OUT = `
\r⠋ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)
gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)
gemini-4-neon-medium           Gemini 4 Neon (Medium)
gemini-4-neon-low              Gemini 4 Neon (Low)
gemini-4-carbon-medium         Gemini 4 Carbon (Medium)
gemini-4-carbon-high           Gemini 4 Carbon (High)
gemini-4-carbon-low            Gemini 4 Carbon (Low)
gemini-4-hydrogen-medium       Gemini 4 Hydrogen (Medium)
gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)
gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)
gemini-pro-orchestrator-neon   Orchestrator (Neon)
claude-opus-5-5-medium         Claude Opus 5.5 (Medium)
claude-opus-5-5-high           Claude Opus 5.5 (High)
`;

test("parseAgyModels groups effort-suffixed agy models and keeps non-effort models", () => {
	const models = parseAgyModels(AGY_MODELS_OUT);
	expect(models).toEqual([
		{ selector: "agy/gemini-4-neon", name: "Gemini 4 Neon", provider: "agy", reasoning: true, thinking: ["low", "medium", "high", "xhigh"] },
		{ selector: "agy/gemini-4-carbon", name: "Gemini 4 Carbon", provider: "agy", reasoning: true, thinking: ["low", "medium", "high"] },
		{ selector: "agy/gemini-4-hydrogen", name: "Gemini 4 Hydrogen", provider: "agy", reasoning: true, thinking: ["low", "medium", "high"] },
		{ selector: "agy/gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", provider: "agy", reasoning: false, thinking: [] },
		{ selector: "agy/claude-opus-5-5", name: "Claude Opus 5.5", provider: "agy", reasoning: true, thinking: ["medium", "high"] },
	]);
});

test("roleDefault adapts to agy, claude, anthropic, and non-anthropic connected providers", () => {
	const agyList = parseAgyModels(AGY_MODELS_OUT);
	expect(roleDefault("primary", { runtime: "agy", models: agyList })).toBe("agy/gemini-4-neon:medium");
	expect(roleDefault("worker", { runtime: "agy", models: agyList })).toBe("agy/gemini-4-neon:medium");
	expect(roleDefault("lookup", { runtime: "agy", models: agyList })).toBe("agy/gemini-4-hydrogen:medium");
	expect(roleDefault("reply", { runtime: "agy", models: agyList })).toBe("agy/gemini-4-neon:medium");
	expect(roleDefault("outlang", { runtime: "agy", models: agyList })).toBe("agy/gemini-4-hydrogen:low");
	expect(roleDefault("summary", { runtime: "agy", models: agyList })).toBe("agy/gemini-4-hydrogen:medium");

	expect(roleDefault("primary", { runtime: "claude" })).toBe("anthropic/claude-opus-5-5:medium");
	expect(roleDefault("reply", { runtime: "claude" })).toBe("anthropic/claude-sonnet-5-5:high");

	const codexOnly = [
		{ selector: "openai-codex/gpt-5.5", provider: "openai-codex", reasoning: true, thinking: ["low", "medium", "high"] },
		{ selector: "openai-codex/gpt-5.5-mini", provider: "openai-codex", reasoning: true, thinking: ["low", "medium", "high"] },
	];
	expect(roleDefault("primary", { runtime: "omp", models: codexOnly })).toBe("openai-codex/gpt-5.5:medium");
	expect(roleDefault("worker", { runtime: "omp", models: codexOnly })).toBe("openai-codex/gpt-5.5:medium");
	expect(roleDefault("lookup", { runtime: "omp", models: codexOnly })).toBe("openai-codex/gpt-5.5-mini:medium");
	expect(roleDefault("outlang", { runtime: "omp", models: codexOnly })).toBe("openai-codex/gpt-5.5-mini");
});

test("effectiveRoleModel replaces incompatible Claude defaults on agy while preserving compatible picks", () => {
	cfg.orchestrator = { runtime: "agy" };
	cfg.lanes = { runtime: "agy" };
	setModelsReader(() => parseAgyModels(AGY_MODELS_OUT));
	expect(fitsRuntime("anthropic/claude-haiku-5-5:medium", "agy")).toBe(false);
	expect(fitsRuntime("agy/claude-opus-5-5:high", "agy")).toBe(true);
	expect(effectiveRoleModel("anthropic/claude-haiku-5-5:medium", "lookup", "orchestrator")).toBe("agy/gemini-4-hydrogen:medium");
	expect(effectiveRoleModel("anthropic/claude-sonnet-5-5:high", "worker", "lane")).toBe("agy/gemini-4-neon:medium");
	expect(effectiveRoleModel("agy/claude-opus-5-5:high", "primary", "orchestrator")).toBe("agy/claude-opus-5-5:high");
	expect(replyDefault({})).toBe("agy/gemini-4-neon:medium");
	expect(outlangModel()).toBe("agy/gemini-4-hydrogen:low");
	expect(defaultForRole("summary")).toBe("agy/gemini-4-hydrogen:medium");
	expect(oneShotStore()).toBe("agy");
	expect(agyCliModel("agy/gemini-4-hydrogen:low")).toBe("gemini-4-hydrogen-low");
	expect(agyCliModel("anthropic/claude-sonnet-5-5:high")).toBe("gemini-4-neon-high");
	expect(agyCliModel("anthropic/claude-opus-5-5:medium")).toBe("gemini-4-neon-medium");
	expect(agyCliModel("openai-codex/gpt-5:low")).toBe("gemini-4-neon-low");
	expect(agyCliModel("anthropic/claude-sonnet-5-5")).toBe("gemini-4-neon-medium");
});

test("callModel runs agy print mode when orchestrator runtime is agy", async () => {
	cfg.orchestrator = { runtime: "agy" };
	let captured: string[] = [];
	modelDeps.spawn = ((argv: string[]) => {
		captured = argv;
		const payload = JSON.stringify({ status: "SUCCESS", response: "안녕", usage: { input_tokens: 100, output_tokens: 4, cache_read_tokens: 20 } });
		return {
			stdout: new Response(`${payload}\n`).body,
			stderr: new Response("").body,
			exited: Promise.resolve(0),
			signalCode: null,
		} as unknown as ReturnType<typeof Bun.spawn>;
	}) as typeof modelDeps.spawn;
	const r = await callModel("Translate to Korean", "Hello");
	expect(captured).toContain("--output-format");
	expect(captured).toContain("json");
	expect(captured).toContain("gemini-4-hydrogen-low");
	expect(r.text).toBe("안녕");
	expect(r.inputTokens).toBe(120);
	expect(r.outputTokens).toBe(4);
});

test("modelHeaviness and modelChoices rank Gemini 4 Carbon > Neon > Hydrogen and follow learned weights for new models", () => {
	expect(modelHeaviness("agy/gemini-4-carbon")!).toBeGreaterThan(modelHeaviness("agy/gemini-4-neon")!);
	expect(modelHeaviness("agy/gemini-4-neon")!).toBeGreaterThan(modelHeaviness("agy/gemini-4-hydrogen")!);

	const agyList = parseAgyModels(AGY_MODELS_OUT);
	const ordered = modelChoices(agyList).filter(m => m.selector.startsWith("agy/gemini-4-")).map(m => m.selector);
	expect(ordered).toEqual(["agy/gemini-4-carbon", "agy/gemini-4-neon", "agy/gemini-4-hydrogen"]);

	useWeights(() => new Map([
		["gemini-5-argon", { cost: 8.2, priceClass: "high", inputPer1m: 6, outputPer1m: 30 }],
		["gemini-5-helium", { cost: 0.4, priceClass: "low", inputPer1m: 0.5, outputPer1m: 2 }],
	]));
	const nextGen = [
		{ selector: "agy/gemini-5-helium", name: "Gemini 5 Helium", provider: "agy", reasoning: true, thinking: ["low", "medium", "high"] },
		{ selector: "agy/gemini-5-argon", name: "Gemini 5 Argon", provider: "agy", reasoning: true, thinking: ["low", "medium", "high"] },
	];
	expect(modelChoices(nextGen).map(m => m.selector)).toEqual(["agy/gemini-5-argon", "agy/gemini-5-helium"]);
	expect(roleDefault("lookup", { runtime: "agy", models: nextGen })).toBe("agy/gemini-5-helium:medium");
	expect(roleDefault("primary", { runtime: "agy", models: nextGen })).toBe("agy/gemini-5-argon:medium");
});

test("lookup follows the user's active subscription provider and respects explicit models.lookups", () => {
	const mixed = [
		{ selector: "anthropic/claude-opus-5-5", provider: "anthropic", reasoning: true, thinking: ["low", "medium", "high"] },
		{ selector: "anthropic/claude-sonnet-5-5", provider: "anthropic", reasoning: true, thinking: ["low", "medium", "high"] },
		{ selector: "openai-codex/gpt-5.5", provider: "openai-codex", reasoning: true, thinking: ["low", "medium", "high"] },
		{ selector: "openai-codex/gpt-5.5-mini", provider: "openai-codex", reasoning: true, thinking: ["low", "medium", "high"] },
	];
	cfg.orchestrator = { runtime: "omp" };
	setModelsReader(() => mixed);
	// Claude subscriber -> Claude lookup
	cfg.models = { orchestrator: { model: "anthropic/claude-opus-5-5", thinking: "medium" } };
	expect(effectiveRoleModel(undefined, "lookup", "orchestrator")).toBe("anthropic/claude-sonnet-5-5:medium");
	// OpenAI Codex subscriber -> OpenAI Codex lookup even when Anthropic is also listed
	cfg.models = { orchestrator: { model: "openai-codex/gpt-5.5", thinking: "high" } };
	expect(effectiveRoleModel(undefined, "lookup", "orchestrator")).toBe("openai-codex/gpt-5.5-mini:medium");
	// Explicit models.lookups override wins when compatible
	cfg.models = { orchestrator: { model: "anthropic/claude-opus-5-5" }, lookups: { model: "openai-codex/gpt-5.5-mini", thinking: "low" } };
	expect(effectiveRoleModel(undefined, "lookup", "orchestrator")).toBe("openai-codex/gpt-5.5-mini:low");
});

test("agyModel and agyCliModel are unified across selectors and edge cases", () => {
	const cases: [string, string][] = [
		["google/gemini-4-neon:high", "gemini-4-neon-high"],
		["agy/claude-sonnet-5-5-medium", "claude-sonnet-5-5-medium"],
		["gemini-4-carbon-low:high", "gemini-4-carbon-low"],
		["anthropic/claude-opus-5-5:medium", "gemini-4-neon-medium"],
		["anthropic/claude-sonnet-5-5:high", "gemini-4-neon-high"],
		["anthropic/claude-sonnet-5-5", "gemini-4-neon-medium"],
		["anthropic/claude-opus-5-5:off", "gemini-4-neon-medium"],
		["openai-codex/gpt-5:low", "gemini-4-neon-low"],
		["agy/gemini-4-hydrogen:low", "gemini-4-hydrogen-low"],
		["agy/gemini-pro-orchestrator-neon", "gemini-pro-orchestrator-neon"],
		["AGY/gemini-4-neon:high", "gemini-4-neon-high"],
		["", "gemini-4-neon-medium"],
		["   ", "gemini-4-neon-medium"],
	];
	for (const [selector, expected] of cases) {
		expect(agyCliModel(selector)).toBe(expected);
		expect(agyModel(selector)).toBe(agyCliModel(selector));
	}
});

test("Flash-Lite stays distinct from Flash in modelName, modelChoices, and worker defaults", () => {
	const googleModels = [
		{ selector: "google/gemini-2.5-flash-lite", name: "Gemini 2.5 Flash-Lite", provider: "google", reasoning: true, thinking: ["low", "medium", "high"] },
		{ selector: "google/gemini-2.5-flash", name: "Gemini 2.5 Flash", provider: "google", reasoning: true, thinking: ["low", "medium", "high"] },
		{ selector: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google", reasoning: true, thinking: ["low", "medium", "high"] },
	];
	expect(modelName("google/gemini-2.5-flash-lite")).toBe("Flash-Lite 2.5");
	expect(modelName("google/gemini-2.5-flash")).toBe("Flash 2.5");
	expect(modelName("google/gemini-2.5-pro")).toBe("Pro 2.5");

	const choices = modelChoices(googleModels);
	expect(choices.map(c => [c.selector, c.family])).toEqual([
		["google/gemini-2.5-pro", "Pro"],
		["google/gemini-2.5-flash", "Flash"],
		["google/gemini-2.5-flash-lite", "Flash-Lite"],
	]);

	expect(roleDefault("worker", { runtime: "omp", models: googleModels })).toBe("google/gemini-2.5-flash:medium");
	expect(roleDefault("worker", { runtime: "omp", models: [googleModels[0]!, googleModels[2]!] })).toBe("google/gemini-2.5-pro:medium");
});

test("Pareto selection promotes Gemini Helium, adapts to unknown future models via learned rows, and responds to quota pressure", () => {
	const withHelium = parseAgyModels(`${AGY_MODELS_OUT}
gemini-helium-low              Gemini Helium (Low)
gemini-helium-medium           Gemini Helium (Medium)
gemini-helium-high             Gemini Helium (High)
gemini-helium-xhigh            Gemini Helium (XHigh)
`);
	expect(modelName("agy/gemini-helium")).toBe("Helium");
	expect(roleDefault("primary", { runtime: "agy", models: withHelium })).toBe("agy/gemini-4-neon:medium");
	expect(roleDefault("worker", { runtime: "agy", models: withHelium })).toBe("agy/gemini-helium:high");
	expect(roleDefault("lookup", { runtime: "agy", models: withHelium })).toBe("agy/gemini-helium:medium");
	expect(roleDefault("outlang", { runtime: "agy", models: withHelium })).toBe("agy/gemini-helium:low");
	expect(roleDefault("worker", { runtime: "agy", models: withHelium, pressure: "critical" })).toBe("agy/gemini-helium:medium");

	// Brand-new future model learned at runtime (no source edits) automatically beats older models on the Pareto frontier
	useRows(() => new Map([
		["gemini-lithium", [
			{ effort: "low", score: 35, cost: 0.15, minutes: 0.8 },
			{ effort: "medium", score: 52, cost: 0.7, minutes: 2.0 },
			{ effort: "high", score: 62, cost: 1.9, minutes: 5.0 },
		]],
		["gemini-4-neon", [
			{ effort: "medium", score: 50.51, cost: 2.18, minutes: 7.79 },
			{ effort: "high", score: 56.83, cost: 4.39, minutes: 14.14 },
		]],
	]));
	const future = [
		...withHelium,
		{ selector: "agy/gemini-lithium", name: "Gemini Lithium", provider: "agy", reasoning: true, thinking: ["low", "medium", "high"] },
	];
	expect(roleDefault("primary", { runtime: "agy", models: future })).toBe("agy/gemini-lithium:medium");
	expect(roleDefault("worker", { runtime: "agy", models: future })).toBe("agy/gemini-lithium:medium");
	expect(roleDefault("lookup", { runtime: "agy", models: future })).toBe("agy/gemini-lithium:medium");
});

test("claude runtime and single-model anthropic catalog pick dynamically instead of hardcoded unavailable models", () => {
	const singleSonnet = [
		{ selector: "anthropic/claude-sonnet-5-5", provider: "anthropic", reasoning: true, thinking: ["low", "medium", "high"] },
	];
	expect(roleDefault("primary", { runtime: "claude", models: singleSonnet })).toBe("anthropic/claude-sonnet-5-5:high");
	expect(roleDefault("primary", { runtime: "omp", models: singleSonnet })).toBe("anthropic/claude-sonnet-5-5:high");
	expect(roleDefault("lookup", { runtime: "omp", models: singleSonnet })).toBe("anthropic/claude-sonnet-5-5:medium");

	const codexWithPressure = [
		{ selector: "openai-codex/gpt-5.5", provider: "openai-codex", reasoning: true, thinking: ["low", "medium", "high"] },
		{ selector: "openai-codex/gpt-5.5-mini", provider: "openai-codex", reasoning: true, thinking: ["low", "medium", "high"] },
	];
	cfg.orchestrator = { runtime: "omp" };
	cfg.models = {};
	setModelsReader(() => codexWithPressure);
	setQuotaReader(() => [{ provider: "openai-codex", limits: [{ id: "codex:5h", amount: { remaining: 5 } }] }]);
	expect(defaultForRole("primary", "orchestrator")).toBe("openai-codex/gpt-5.5:medium");
});
