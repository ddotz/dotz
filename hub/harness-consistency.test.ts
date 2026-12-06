import { afterEach, expect, test } from "bun:test";
import { cfg } from "./config.ts";
import { contextView, modelsView } from "./control.ts";
import { convKindModel } from "./conv-model.ts";
import { convs } from "./convsessions.ts";
import { providerOf } from "./limit-alert.ts";
import { pickReplyModel } from "./reply-model.ts";
import { replyModelChoices } from "./reply-model-choices.ts";
import { setModelsReader } from "./role-defaults.ts";
import { routeSettings } from "./routes-settings.ts";
import { QUICK } from "./session-key.ts";

const was = { runtime: cfg.runtime, orchestrator: cfg.orchestrator, lanes: cfg.lanes, models: cfg.models };
afterEach(() => {
	cfg.runtime = was.runtime;
	cfg.orchestrator = was.orchestrator;
	cfg.lanes = was.lanes;
	cfg.models = was.models;
	setModelsReader(undefined);
});

test("on agy, contextView, convKindModel(QUICK), pickReplyModel, and replyModelChoices reflect agy models rather than hardcoded Anthropic defaults", () => {
	cfg.runtime = "agy";
	cfg.orchestrator = { runtime: "agy" };
	cfg.lanes = { runtime: "agy" };
	cfg.models = { orchestrator: "anthropic/claude-opus-5-5:medium", lanes: "anthropic/claude-opus-5-5:medium", workers: "anthropic/claude-sonnet-5-5:high" };
	const agyModels = [
		{ selector: "agy/gemini-4-neon", name: "Gemini 4 Neon", provider: "agy", reasoning: true, thinking: ["low", "medium", "high", "xhigh"] },
		{ selector: "agy/gemini-4-carbon", name: "Gemini 4 Carbon", provider: "agy", reasoning: true, thinking: ["low", "medium", "high"] },
	];
	setModelsReader(() => agyModels);

	const ctx = contextView();
	expect(ctx.processes[0]!.model).toBe("agy/gemini-4-neon-medium");
	expect(ctx.models.map(m => m.model)).toEqual(["agy/gemini-4-neon"]);
	expect(ctx.limits.applies).toContain("Antigravity");

	expect(convKindModel("/tmp", QUICK)).toBe("agy/gemini-4-neon:medium");
	expect(pickReplyModel({ models: { mail: "anthropic/claude-sonnet-5-5:high" } }, "mail")).toBe("agy/gemini-4-neon:medium");

	const choices = replyModelChoices(agyModels);
	expect(choices.options).toContain("agy/gemini-4-neon:xhigh");
	expect(choices.labels["agy/gemini-4-neon:xhigh"]).toBe("Gemini 4 Neon · 매우 높음");
});

test("limit-alert providerOf does not default unknown or bare non-claude models to anthropic", () => {
	expect(providerOf("agy/gemini-4-neon-high")).toBe("agy");
	expect(providerOf("gemini-4-neon")).toBe("google");
	expect(providerOf("gpt-6-astra")).toBe("codex");
	expect(providerOf("unknown-model")).toBe("unknown");
});

test("modelsView workers note uses active runtime worker default", async () => {
	cfg.runtime = "agy";
	cfg.orchestrator = { runtime: "agy" };
	cfg.lanes = { runtime: "agy" };
	setModelsReader(() => [{ selector: "agy/gemini-4-neon", name: "Gemini 4 Neon", provider: "agy", reasoning: true, thinking: ["low", "medium", "high", "xhigh"] }]);
	const mv = await modelsView();
	expect(mv.notes.workers).toContain("agy/gemini-4-neon:medium");
});

test("POST /api/orchestrator/resume with a conversation target resumes that conversation session instead of main", async () => {
	const resumed: string[] = [];
	const origForTarget = convs.forTarget;
	(convs as { forTarget: typeof convs.forTarget }).forTarget = (target =>
		target === "ch:999" ? ({ o: { resumeNow: (why: string) => (resumed.push(why), "resumed") } } as never) : undefined) as typeof convs.forTarget;
	try {
		const url = new URL("http://localhost/api/orchestrator/resume");
		const res = await routeSettings(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target: "ch:999" }) }), url, ["api", "orchestrator", "resume"]);
		expect(res?.status).toBe(200);
		expect(resumed).toHaveLength(1);
	} finally {
		(convs as { forTarget: typeof convs.forTarget }).forTarget = origForTarget;
	}
});
