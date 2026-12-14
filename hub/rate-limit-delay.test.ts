import { afterEach, expect, test } from "bun:test";
import { resumeDelay } from "./provider-errors.ts";
import { rateLimitDelay, setRateLimitQuotaReader } from "./rate-limit-delay.ts";
import type { QuotaLimit } from "./usage-account.ts";

afterEach(() => {
	setRateLimitQuotaReader(undefined);
});

test("exhausted unrelated model-scoped weekly limit (Fable) does not pause Opus or Sonnet for 5 days", async () => {
	const now = Date.now();
	const fiveDays = 5 * 24 * 3_600_000;
	const twoHours = 2 * 3_600_000;
	const limits: QuotaLimit[] = [
		{ id: "anthropic:5h", label: "5h", window: "5h", used: 40, limit: 100, remaining: 60, unit: "percent", status: "ok", resets_at: now + twoHours },
		{ id: "anthropic:7d", label: "7d", window: "7d", used: 50, limit: 100, remaining: 50, unit: "percent", status: "ok", resets_at: now + fiveDays },
		{ id: "anthropic:7d:fable", label: "Claude 7 Day (Fable)", window: "7d", used: 100, limit: 100, remaining: 0, unit: "percent", status: "exhausted", resets_at: now + fiveDays, scope: "Fable", active: false },
	];
	setRateLimitQuotaReader(async () => limits);

	const opusDelay = await rateLimitDelay("429 rate_limit_error", "anthropic/claude-opus-4-6:high", "orchestrator", "omo");
	expect(opusDelay.reset).toBe(false);
	expect(opusDelay.ms).toBe(11 * 60_000);

	const sonnetDelay = await rateLimitDelay("429 rate_limit_error", "anthropic/claude-sonnet-4-6", "lane", "omo");
	expect(sonnetDelay.reset).toBe(false);
	expect(sonnetDelay.ms).toBe(11 * 60_000);

	const fableDelay = await rateLimitDelay("429 rate_limit_error", "anthropic/claude-fable-1", "orchestrator", "omo");
	expect(fableDelay.reset).toBe(true);
	expect(fableDelay.ms).toBeGreaterThan(fiveDays - 5_000);

	const direct = resumeDelay("429 rate_limit_error", limits, now, "anthropic/claude-opus-4-6");
	expect(direct.reset).toBe(false);
	expect(direct.ms).toBe(11 * 60_000);
});

test("exhausted unscoped 5h limit still sets exact reset delay for Opus", async () => {
	const now = Date.now();
	const twoHours = 2 * 3_600_000;
	const fiveDays = 5 * 24 * 3_600_000;
	const limits: QuotaLimit[] = [
		{ id: "anthropic:5h", label: "5h", window: "5h", used: 100, limit: 100, remaining: 0, unit: "percent", status: "exhausted", resets_at: now + twoHours },
		{ id: "anthropic:7d:fable", label: "Claude 7 Day (Fable)", window: "7d", used: 100, limit: 100, remaining: 0, unit: "percent", status: "exhausted", resets_at: now + fiveDays, scope: "Fable", active: false },
	];
	setRateLimitQuotaReader(async () => limits);

	const opusDelay = await rateLimitDelay("429 rate_limit_error", "anthropic/claude-opus-4-6", "orchestrator", "omo");
	expect(opusDelay.reset).toBe(true);
	expect(opusDelay.ms).toBeGreaterThan(twoHours - 5_000);
	expect(opusDelay.ms).toBeLessThan(twoHours + 120_000);
});
