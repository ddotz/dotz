import { splitThinking, workerModel } from "../config.ts";
import { heldModels, heldQuota, type ModelInfo } from "../providers.ts";
import { quotaPressureForModel } from "../usage-primary.ts";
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

/** Dynamic worker route plan for an `agy` session (orchestrator or lane), computed from `workerRoutesOf` + live `agy models` + account quota pressure. */
export function agyWorkerRoutePlan(
	role: SpawnOpts["role"],
	opts?: Partial<Pick<SpawnOpts, "env" | "model" | "lane" | "crossWorker">>,
	models: readonly ModelInfo[] | undefined = heldModels(),
): AgyWorkerRoutePlan | undefined {
	if (!opts || opts.crossWorker || !models?.length) return undefined;
	const lightSession = opts.env?.DOTZ_CONV === "quick" || Boolean(opts.env?.DOTZ_CONV_SCOPE) || opts.env?.DOTZ_LIGHT === "1";
	if (lightSession) return undefined;
	const rawAnchor = role === "lane" ? opts.lane?.workerModel : (workerModel() || opts.model);
	if (!rawAnchor) return undefined;
	const anchor = normalizeAgySelector(rawAnchor);
	if (!anchor.startsWith("agy/")) return undefined;
	const routes = workerRoutesOf(anchor, undefined, models);
	const light = agySubagentModelLabel(routes.light.selector, models);
	const standard = agySubagentModelLabel(routes.standard.selector, models);
	const hard = agySubagentModelLabel(routes.hard.selector, models);
	const allowed = [...new Set([light, standard, hard].filter((x): x is string => Boolean(x)))];
	if (!allowed.length) return undefined;
	const sessionLabel = opts.model ? agySubagentModelLabel(opts.model, models) : undefined;
	if (sessionLabel && allowed.length === 1 && allowed[0] === sessionLabel) return undefined;
	const pressure = quotaPressureForModel(heldQuota(), anchor);
	const parts = [
		light ? `light (lookup/research): "${light}"` : "",
		standard ? `standard (implementation/tests): "${standard}"` : "",
		hard ? `hard (deep debug/review): "${hard}"` : "",
	].filter(Boolean);
	return {
		light,
		standard,
		hard,
		allowed,
		line: `AGY worker routing (auto, quota=${pressure}): pass Model on invoke_subagent — ${parts.join(", ")} (or omit/"inherit"). Never pass abstract tiers (flash_lite/flash/pro).`,
	};
}
