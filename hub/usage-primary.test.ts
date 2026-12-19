import { expect, test } from "bun:test";
import type { QuotaLimit } from "./usage-account.ts";
import { parseModelTarget, quotaPressureForModel, quotaPressureOf, withPrimaryQuota } from "./usage-primary.ts";

const lim = (id: string, label: string, window: string, remaining: number, extra: Partial<QuotaLimit> = {}): QuotaLimit => ({
	id, label, window, used: 100 - remaining, limit: 100, remaining, unit: "percent", resets_at: null, status: remaining <= 0 ? "exhausted" : "ok", ...extra,
});

const AGY = {
	provider: "agy",
	name: "Antigravity",
	limits: [
		lim("agy:gemini:5h", "Gemini 5시간 한도", "5h", 31),
		lim("agy:gemini:7d", "Gemini 7일 한도", "7d", 35),
		lim("agy:claude-and-gpt:5h", "Claude and GPT 5시간 한도", "5h", 100),
		lim("agy:claude-and-gpt:7d", "Claude and GPT 7일 한도", "7d", 90),
	],
};
const ANTHROPIC = {
	provider: "anthropic",
	name: "Claude 구독",
	limits: [
		lim("anthropic:5h", "Claude 5 Hour", "5h", 40),
		lim("anthropic:7d", "Claude 7 Day", "7d", 0),
		lim("anthropic:7d:fable", "Claude 7 Day (Fable)", "7d", 16, { scope: "fable" }),
	],
};
const CODEX = {
	provider: "codex",
	name: "Codex",
	limits: [lim("codex:5h", "5시간 한도", "5h", 82), lim("codex:7d", "7일 한도", "7d", 64)],
};

test("agy on a Gemini model leads with Antigravity and picks only its Gemini limits", () => {
	const out = withPrimaryQuota({ providers: [ANTHROPIC, AGY, CODEX], unavailable: [] }, "agy/gemini-4-neon-high");
	expect(out.providers.map(p => p.provider)).toEqual(["agy", "anthropic", "codex"]);
	expect(out.providers[0]!.limits.map(l => l.id)).toEqual(["agy:gemini:5h", "agy:gemini:7d", "agy:claude-and-gpt:5h", "agy:claude-and-gpt:7d"]);
	expect(out.primary).toEqual({ model: "agy/gemini-4-neon-high", provider: "agy", limit_ids: ["agy:gemini:5h", "agy:gemini:7d"] });
});

test("agy on a Claude or GPT model leads with the Claude and GPT bucket", () => {
	for (const model of ["agy/claude-opus-4-6", "agy/gpt-5.3-codex", "agy/o3-mini"]) {
		const out = withPrimaryQuota({ providers: [AGY, ANTHROPIC], unavailable: [] }, model);
		expect(out.providers[0]!.provider).toBe("agy");
		expect(out.providers[0]!.limits.slice(0, 2).map(l => l.id)).toEqual(["agy:claude-and-gpt:5h", "agy:claude-and-gpt:7d"]);
		expect(out.primary?.limit_ids).toEqual(["agy:claude-and-gpt:5h", "agy:claude-and-gpt:7d"]);
	}
});

test("anthropic leads when orchestrator runs Claude, excluding Fable scope unless running Fable", () => {
	const opus = withPrimaryQuota({ providers: [AGY, ANTHROPIC, CODEX], unavailable: [] }, "anthropic/claude-opus-5-5:medium");
	expect(opus.providers.map(p => p.provider)).toEqual(["anthropic", "agy", "codex"]);
	expect(opus.primary).toEqual({ model: "anthropic/claude-opus-5-5:medium", provider: "anthropic", limit_ids: ["anthropic:5h", "anthropic:7d"] });

	const fable = withPrimaryQuota({ providers: [AGY, ANTHROPIC], unavailable: [] }, "anthropic-subscription/claude-fable-5:high");
	expect(fable.providers[0]!.provider).toBe("anthropic");
	expect(fable.primary?.limit_ids).toEqual(["anthropic:5h", "anthropic:7d", "anthropic:7d:fable"]);
});

test("openai-codex leads with Codex", () => {
	const out = withPrimaryQuota({ providers: [AGY, ANTHROPIC, CODEX], unavailable: [] }, "openai-codex/gpt-5.3-codex:high");
	expect(out.providers.map(p => p.provider)).toEqual(["codex", "agy", "anthropic"]);
	expect(out.primary).toEqual({ model: "openai-codex/gpt-5.3-codex:high", provider: "codex", limit_ids: ["codex:5h", "codex:7d"] });
});

test("when the active provider has no readable limits or runs an API key, primary never falls back to another provider", () => {
	const agyDown = withPrimaryQuota({ providers: [ANTHROPIC], unavailable: [{ provider: "agy", name: "Antigravity", reason: "읽기 실패" }] }, "agy/gemini-4-neon-high");
	expect(agyDown.primary).toEqual({ model: "agy/gemini-4-neon-high", provider: "agy", limit_ids: [] });

	const apiKey = withPrimaryQuota({ providers: [ANTHROPIC], unavailable: [] }, "anthropic-apikey/claude-sonnet-5-5:high");
	expect(apiKey.primary).toEqual({ model: "anthropic-apikey/claude-sonnet-5-5:high", provider: "anthropic-apikey", limit_ids: [] });
});

test("empty selector leaves quota unchanged and bare model ids infer provider", () => {
	const base = { providers: [ANTHROPIC, AGY], unavailable: [] };
	expect(withPrimaryQuota(base, "")).toBe(base);
	expect(parseModelTarget("claude-opus-5-5:medium")).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
	expect(parseModelTarget("gpt-5.3-codex")).toEqual({ provider: "codex", model: "gpt-5.3-codex" });
	const googleOnAgy = withPrimaryQuota({ providers: [ANTHROPIC, AGY], unavailable: [] }, "google/gemini-4-neon:high");
	expect(googleOnAgy.providers[0]!.provider).toBe("agy");
	expect(googleOnAgy.primary?.limit_ids).toEqual(["agy:gemini:5h", "agy:gemini:7d"]);
});

test("quotaPressureOf and quotaPressureForModel classify normal, tight (low % or high burn-rate), and critical per provider bucket", () => {
	const now = Date.parse("2026-12-19T12:00:00Z");
	expect(quotaPressureOf([lim("a:5h", "5h", "5h", 80, { resets_at: now + 3 * 3600_000 })], now)).toBe("normal");
	expect(quotaPressureOf([lim("a:7d", "7d", "7d", 18, { resets_at: now + 2 * 86400_000 })], now)).toBe("tight");
	// 30% remaining with 6 days left on 7d window -> remaining/timeLeftShare = 0.30 / 0.857 = 0.35 < 0.6 -> tight
	expect(quotaPressureOf([lim("a:7d", "7d", "7d", 30, { resets_at: now + 6 * 86400_000 })], now)).toBe("tight");
	// Expired window is ignored
	expect(quotaPressureOf([lim("a:5h", "5h", "5h", 0, { resets_at: now - 1000 })], now)).toBe("normal");
	expect(quotaPressureOf([lim("a:7d", "7d", "7d", 2, { resets_at: now + 18 * 3600_000 })], now)).toBe("critical");

	const agyLowGemini = {
		provider: "agy",
		limits: [
			lim("agy:gemini:7d", "Gemini 7d", "7d", 2, { resets_at: now + 18 * 3600_000 }),
			lim("agy:claude-and-gpt:7d", "Claude 7d", "7d", 100, { resets_at: now + 6 * 86400_000 }),
		],
	};
	expect(quotaPressureForModel([agyLowGemini], "agy/gemini-4-neon:high", now)).toBe("critical");
	expect(quotaPressureForModel([agyLowGemini], "agy/claude-opus-5-5:medium", now)).toBe("normal");
});
