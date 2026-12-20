import { afterEach, describe, expect, test } from "bun:test";
import { cfg, DEFAULT_MODEL, DEFAULT_WORKER_MODEL, lanesModel, orchestratorModel, selectorOf, setDefaultModelResolver, workerModel } from "./config.ts";
import { defaultCrossWorkerModel } from "./cross-worker.ts";
import { lookupModel } from "./lanegates.ts";
import { sweetSpot } from "./model-effort.ts";
import { defaultForRole, setModelsReader, setQuotaReader } from "./role-defaults.ts";

const saved = {
	runtime: cfg.runtime,
	orchestrator: structuredClone(cfg.orchestrator),
	lanes: structuredClone(cfg.lanes),
	models: structuredClone(cfg.models),
};

afterEach(() => {
	cfg.runtime = saved.runtime;
	cfg.orchestrator = structuredClone(saved.orchestrator);
	cfg.lanes = structuredClone(saved.lanes);
	cfg.models = structuredClone(saved.models);
	setModelsReader(undefined);
	setQuotaReader(undefined);
	setDefaultModelResolver(defaultForRole);
});

const CODEX_MODELS = [
	{ selector: "openai-codex/gpt-5.5", provider: "openai-codex", reasoning: true, thinking: ["low", "medium", "high"] },
	{ selector: "openai-codex/gpt-5.5-mini", provider: "openai-codex", reasoning: true, thinking: ["low", "medium", "high"] },
];

const GOOGLE_MODELS = [
	{ selector: "google/gemini-2.5-pro", provider: "google", reasoning: true, thinking: ["low", "medium", "high"] },
	{ selector: "google/gemini-2.5-flash", provider: "google", reasoning: true, thinking: ["low", "medium", "high"] },
];

const AGY_MODELS = [
	{ selector: "agy/gemini-4-neon", provider: "agy", reasoning: true, thinking: ["low", "medium", "high", "xhigh"] },
	{ selector: "agy/gemini-helium", provider: "agy", reasoning: true, thinking: ["low", "medium", "high", "xhigh"] },
	{ selector: "agy/gemini-4-hydrogen", provider: "agy", reasoning: true, thinking: ["low", "medium", "high"] },
];

describe("dynamic provider/runtime defaults in hub/config.ts", () => {
	test("resolves orchestrator, lanes, worker, lookup, and cross-worker models dynamically for agy", () => {
		cfg.runtime = "agy";
		cfg.orchestrator = undefined;
		cfg.lanes = {};
		cfg.models = {};
		setModelsReader(() => AGY_MODELS);

		expect(orchestratorModel()).toEqual({ model: "agy/gemini-4-neon", thinking: "medium" });
		expect(lanesModel()).toEqual({ model: "agy/gemini-4-neon", thinking: "medium" });
		expect(workerModel()).toBe("agy/gemini-helium:high");
		expect(lookupModel()).toBe("agy/gemini-helium:medium");
		expect(defaultCrossWorkerModel("agy")).toBe("agy/gemini-helium:high");
	});

	test("resolves defaults from connected openai-codex or google providers on omo/omp without anthropic", () => {
		cfg.runtime = "omp";
		cfg.orchestrator = undefined;
		cfg.lanes = {};
		cfg.models = {};

		setModelsReader(() => CODEX_MODELS);
		expect(orchestratorModel()).toEqual({ model: "openai-codex/gpt-5.5", thinking: "medium" });
		expect(lanesModel()).toEqual({ model: "openai-codex/gpt-5.5", thinking: "medium" });
		expect(workerModel()).toBe("openai-codex/gpt-5.5:medium");
		expect(lookupModel()).toBe("openai-codex/gpt-5.5-mini:medium");
		expect(defaultCrossWorkerModel("omp")).toBe("openai-codex/gpt-5.5:medium");

		setModelsReader(() => GOOGLE_MODELS);
		expect(orchestratorModel()).toEqual({ model: "google/gemini-2.5-pro", thinking: "medium" });
		expect(workerModel()).toBe("google/gemini-2.5-pro:medium");
		expect(lookupModel()).toBe("google/gemini-2.5-flash:medium");
	});

	test("always preserves explicit config.json model and thinking over dynamic defaults", () => {
		cfg.runtime = "agy";
		cfg.orchestrator = undefined;
		cfg.lanes = {};
		setModelsReader(() => AGY_MODELS);

		cfg.models = {
			orchestrator: { model: "agy/gemini-4-neon", thinking: "high" },
			lanes: { model: "openai-codex/gpt-5.5" },
			workers: { model: "agy/gemini-4-hydrogen", thinking: "low" },
			lookups: { model: "agy/gemini-4-hydrogen", thinking: "low" },
		};
		expect(orchestratorModel()).toEqual({ model: "agy/gemini-4-neon", thinking: "high" });
		expect(lanesModel()).toEqual({ model: "openai-codex/gpt-5.5", thinking: sweetSpot("openai-codex/gpt-5.5").effort });
		expect(workerModel()).toBe("agy/gemini-4-hydrogen:low");
		expect(lookupModel()).toBe("agy/gemini-4-hydrogen:low");

		cfg.models = { orchestrator: { thinking: "high" }, workers: { thinking: "low" } };
		expect(orchestratorModel()).toEqual({ model: "agy/gemini-4-neon", thinking: "high" });
		expect(workerModel()).toBe("agy/gemini-helium:low");
	});

	test("respects workers.runtime override and offline fallback when no resolver or models exist", () => {
		cfg.runtime = "omp";
		cfg.orchestrator = undefined;
		cfg.lanes = {};
		cfg.models = { workers: { runtime: "agy" } };
		setModelsReader(() => [...CODEX_MODELS, ...AGY_MODELS]);

		expect(orchestratorModel()).toEqual({ model: "openai-codex/gpt-5.5", thinking: "medium" });
		expect(workerModel()).toBe("agy/gemini-helium:high");

		setDefaultModelResolver(undefined);
		cfg.models = {};
		cfg.runtime = "agy";
		expect(orchestratorModel()).toEqual({ model: "agy/gemini-4-neon", thinking: "medium" });
		expect(workerModel()).toBe("agy/gemini-4-neon:medium");

		cfg.runtime = "omo";
		expect(selectorOf(orchestratorModel())).toBe(selectorOf(DEFAULT_MODEL));
		expect(workerModel()).toBe(DEFAULT_WORKER_MODEL);
	});
});
