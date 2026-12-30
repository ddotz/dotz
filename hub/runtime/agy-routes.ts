import { cachedAgyModels } from "../agy-usage.ts";
import { splitThinking, workerModel } from "../config.ts";
import { heldModels, type ModelInfo } from "../providers.ts";
import { workerRoutesOf } from "../worker-routes.ts";
import type { SpawnOpts } from "./types.ts";

const AGY_EFFORT_LABEL: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" };

const normalizeAgySelector = (selector: string): string => {
	const trimmed = selector.trim();
	if (!trimmed) return "";
	return /^google\//i.test(trimmed) ? `agy/${trimmed.slice("google/".length)}` : trimmed;
};

/** Formats a dotz selector (`agy/gemini-helium:high`) into the exact `agy` `invoke_subagent` `Model` label using the live `agy models` catalog. */
export function agySubagentModelLabel(selector: string, models: readonly ModelInfo[] | undefined = heldModels()): string | undefined {
	if (!models?.length) return undefined;
	const { model, thinking } = splitThinking(normalizeAgySelector(selector));
	if (!model) return undefined;
	const info = models.find(m => m.provider === "agy" && m.selector === model);
	if (!info) return undefined;
	if (thinking) {
		const eff = AGY_EFFORT_LABEL[thinking.toLowerCase()];
		if (!eff || (info.thinking?.length && !info.thinking.includes(thinking.toLowerCase()))) return undefined;
		return `${info.name} (${eff})`;
	}
	return !info.thinking?.length ? info.name : undefined;
}

export type AgyWorkerRoutePlan = { light?: string; standard?: string; hard?: string; allowed: string[]; line: string };

/** Quota-invariant worker route plan for an `agy` session (orchestrator or lane), computed from `workerRoutesOf` + live `agy models` to preserve the `agy` prompt prefix cache. */
export function agyWorkerRoutePlan(
	role: SpawnOpts["role"],
	opts?: Partial<Pick<SpawnOpts, "env" | "model" | "lane" | "crossWorker">>,
	models: readonly ModelInfo[] | undefined = heldModels() ?? cachedAgyModels(),
): AgyWorkerRoutePlan | undefined {
	if (!opts || opts.crossWorker || !models?.length) return undefined;
	const lightSession = opts.env?.DOTZ_CONV === "quick" || Boolean(opts.env?.DOTZ_CONV_SCOPE) || opts.env?.DOTZ_LIGHT === "1";
	if (lightSession) return undefined;
	const rawAnchor = role === "lane" ? opts.lane?.workerModel : (workerModel() || opts.model);
	if (!rawAnchor) return undefined;
	const anchor = normalizeAgySelector(rawAnchor);
	if (!anchor.startsWith("agy/")) return undefined;
	const routes = workerRoutesOf(anchor, "normal", models);
	const light = agySubagentModelLabel(routes.light.selector, models);
	const standard = agySubagentModelLabel(routes.standard.selector, models);
	const hard = agySubagentModelLabel(routes.hard.selector, models);
	const allowed = [...new Set([light, standard, hard].filter((x): x is string => Boolean(x)))];
	if (!allowed.length) return undefined;
	const sessionLabel = opts.model ? agySubagentModelLabel(opts.model, models) : undefined;
	if (sessionLabel && allowed.length === 1 && allowed[0] === sessionLabel) return undefined;
	const parts: string[] = [];
	if (light && standard && hard && standard === hard && light !== standard) {
		parts.push(`light (lookup/research/read-only check/test run): "${light}"`, `standard/hard (coding/debug/review): "${standard}"`);
	} else if (light && standard && hard && light === standard && hard !== standard) {
		parts.push(`light/standard (lookup/routine work): "${standard}"`, `hard (complex coding/debug/review): "${hard}"`);
	} else {
		if (light) parts.push(`light (lookup/research/read-only check): "${light}"`);
		if (standard) parts.push(`standard (scoped implementation/tests): "${standard}"`);
		if (hard && hard !== standard) parts.push(`hard (complex debug/cross-module/review): "${hard}"`);
	}
	return {
		light,
		standard,
		hard,
		allowed,
		line: `AGY worker routing (auto): pass Model on invoke_subagent — ${parts.join(", ")}. Route read-only lookup/research/verification to light and implementation/debugging to standard/hard (never pass abstract tiers flash_lite/flash/pro).`,
	};
}
