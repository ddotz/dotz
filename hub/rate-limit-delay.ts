import { agyRateLimits, resetsInMs } from "./agy-usage.ts";
import { poolRetryAt, resumeDelay } from "./provider-errors.ts";
import { runtimeIdOf } from "./runtime/runtime-id.ts";
import type { QuotaLimit } from "./usage-account.ts";
import { parseModelTarget, primaryLimitsFor } from "./usage-primary.ts";

export type RateLimitQuotaReader = (provider: string, role: "orchestrator" | "lane", runtimeId: string) => Promise<QuotaLimit[]>;

let quotaLimitsReader: RateLimitQuotaReader | undefined;

export function setRateLimitQuotaReader(fn: RateLimitQuotaReader | undefined): void {
	quotaLimitsReader = fn;
}

export async function rateLimitDelay(err: string, model: string, role: "orchestrator" | "lane" = "orchestrator", runtimeOverride?: string): Promise<{ ms: number; reset: boolean }> {
	const id = runtimeOverride ?? runtimeIdOf(role);
	const now = Date.now();
	if ((poolRetryAt(err) ?? 0) > now || resetsInMs(err) !== undefined) return resumeDelay(err, [], now);
	const parsed = parseModelTarget(model);
	const provider = parsed.provider || model.split("/")[0]?.toLowerCase() || "";
	const modelId = parsed.model;
	if (id === "agy" || model.startsWith("agy/")) {
		const limits = primaryLimitsFor("agy", await agyRateLimits(model), modelId);
		return resumeDelay(err, limits, now);
	}
	const raw = quotaLimitsReader ? await quotaLimitsReader(provider, role, id) : [];
	const limits = primaryLimitsFor(provider, raw, modelId);
	return resumeDelay(err, limits, now);
}
