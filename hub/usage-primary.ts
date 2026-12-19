import type { QuotaLimit } from "./usage-account.ts";

export type QuotaPressure = "normal" | "tight" | "critical";
export type QuotaPrimary = { model: string; provider: string; limit_ids: string[] };
export type QuotaProviderLike = { provider: string; name?: string; account?: string; account_label?: string; limits: QuotaLimit[] };
type QuotaLike<P extends QuotaProviderLike> = { providers: P[]; unavailable: { provider: string; name?: string; reason: string }[] };

const WINDOW_DURATION_MS: Record<string, number> = { "5h": 5 * 3600_000, "7d": 7 * 24 * 3600_000 };

/** Derives account quota pressure from active percent-based limits (remaining % and burn-rate relative to time until reset). */
export function quotaPressureOf(limits: readonly QuotaLimit[], now = Date.now()): QuotaPressure {
	let pressure: QuotaPressure = "normal";
	for (const l of limits) {
		if (l.unit !== "percent" || typeof l.remaining !== "number" || !Number.isFinite(l.remaining)) continue;
		if (l.resets_at !== null && l.resets_at <= now) continue;
		if (l.remaining <= 5) return "critical";
		if (l.remaining <= 20) {
			pressure = "tight";
			continue;
		}
		const duration = l.window ? WINDOW_DURATION_MS[l.window] : undefined;
		if (duration && l.resets_at !== null && l.remaining < 40) {
			const timeLeftShare = Math.min(1, Math.max(0.05, (l.resets_at - now) / duration));
			if ((l.remaining / 100) / timeLeftShare < 0.6) pressure = "tight";
		}
	}
	return pressure;
}

/** Account quota pressure for a target model selector across any connected provider. */
export function quotaPressureForModel(providers: readonly QuotaProviderLike[] | undefined, selector: string, now = Date.now()): QuotaPressure {
	if (!providers?.length) return "normal";
	const { provider: rawProvider, model: modelId } = parseModelTarget(selector);
	if (!rawProvider) return "normal";
	const exact = providers.filter(p => p.provider.toLowerCase() === rawProvider);
	const matched = exact.length ? exact : providers.filter(p => providerMatches(p.provider, rawProvider));
	if (!matched.length) return "normal";
	const limits = matched.flatMap(p => primaryLimitsFor(p.provider, p.limits, modelId));
	return quotaPressureOf(limits, now);
}

let activeModelReader: (() => string) | undefined;
export const setActiveModelReader = (fn: (() => string) | undefined): void => {
	activeModelReader = fn;
};
export const activeModelForQuota = (): string => activeModelReader?.().trim() ?? "";

export function parseModelTarget(selector: string): { provider: string; model: string } {
	const base = selector.trim().split(":")[0] ?? "";
	if (!base) return { provider: "", model: "" };
	const slash = base.indexOf("/");
	if (slash >= 0) return { provider: base.slice(0, slash).toLowerCase(), model: base.slice(slash + 1).toLowerCase() };
	const model = base.toLowerCase();
	const provider = /claude/.test(model) ? "anthropic" : /(?:^|[-/])(?:gpt|codex|o[134])(?:-|$)/.test(model) ? "codex" : /gemini/.test(model) ? "google" : "";
	return { provider, model };
}

export const isAnthropicProvider = (provider: string): boolean => /^(?:anthropic|anthropic-subscription|claude)$/i.test(provider);
const isCodexProvider = (provider: string): boolean => /^(?:codex|openai-codex|openai)$/i.test(provider);

export function canonicalProvider(raw: string): string {
	const r = raw.toLowerCase();
	return isAnthropicProvider(r) ? "anthropic" : isCodexProvider(r) ? "codex" : r;
}

export function providerMatches(quotaProvider: string, rawProvider: string): boolean {
	const q = quotaProvider.toLowerCase();
	const r = rawProvider.toLowerCase();
	if (!q || !r) return false;
	if (q === r) return true;
	if (isAnthropicProvider(r) && isAnthropicProvider(q)) return true;
	if (isCodexProvider(r) && isCodexProvider(q)) return true;
	if ((q === "agy" && r === "google") || (q === "google" && r === "agy")) return true;
	return false;
}

const agyTokenMatches = (token: string, modelId: string): boolean =>
	token === "gpt" ? /gpt|codex|openai|(?:^|[-/])o[134](?:-|$)/i.test(modelId) : modelId.includes(token);

export function primaryLimitsFor(provider: string, limits: readonly QuotaLimit[], modelId: string): QuotaLimit[] {
	if (provider.toLowerCase() === "agy") {
		const matched = modelId
			? limits.filter(l => {
					if (l.scope) return false;
					const group = /^agy:([^:]+):/i.exec(l.id)?.[1];
					if (!group) return false;
					const tokens = group.toLowerCase().split("-").filter(t => t && t !== "and" && t !== "models");
					return tokens.some(t => agyTokenMatches(t, modelId));
				})
			: [];
		return matched.length ? matched : limits.filter(l => !l.scope);
	}
	return limits.filter(l => !l.scope || (modelId !== "" && modelId.includes(l.scope.toLowerCase())));
}

export function withPrimaryQuota<P extends QuotaProviderLike, T extends QuotaLike<P>>(q: T, activeModel: string): T & { primary?: QuotaPrimary } {
	const trimmed = activeModel.trim();
	if (!trimmed || (q as { primary?: QuotaPrimary }).primary?.model === trimmed) return q;
	const { provider: rawProvider, model: modelId } = parseModelTarget(trimmed);
	if (!rawProvider) return q;
	const exact = q.providers.filter(p => p.provider.toLowerCase() === rawProvider);
	const matched = exact.length ? exact : q.providers.filter(p => providerMatches(p.provider, rawProvider));
	const matchedSet = new Set(matched);
	const limitIds: string[] = [];
	const seenIds = new Set<string>();
	const primaryProviders = matched.map(p => {
		const primary = primaryLimitsFor(p.provider, p.limits, modelId);
		const primarySet = new Set(primary);
		for (const l of primary) {
			if (!seenIds.has(l.id)) {
				seenIds.add(l.id);
				limitIds.push(l.id);
			}
		}
		return { ...p, limits: [...primary, ...p.limits.filter(l => !primarySet.has(l))] };
	});
	const providers = [...primaryProviders, ...q.providers.filter(p => !matchedSet.has(p))];
	const primary: QuotaPrimary = { model: trimmed, provider: matched[0]?.provider ?? canonicalProvider(rawProvider), limit_ids: limitIds };
	return { ...q, providers, primary };
}
