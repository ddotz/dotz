import { cfg, parseSelector, setDefaultModelResolver, splitThinking } from "./config.ts";
import { cleanRows } from "./effort-knee.ts";
import { shippedRows, shippedWeight } from "./effort-points.ts";
import { paretoFrontier } from "./effort-route.ts";
import { capEffort, type Effort, learnedRowsOf, learnedWeight, sweetSpot } from "./model-effort.ts";
import { runtimeIdOf } from "./runtime/runtime-id.ts";
import { type QuotaPressure, quotaPressureForModel, type QuotaProviderLike } from "./usage-primary.ts";
import type { ModelInfo } from "./providers.ts";

export type DefaultRole = "primary" | "worker" | "lookup" | "reply" | "outlang" | "summary";
export type RoleModelLike = Pick<ModelInfo, "selector" | "provider" | "reasoning" | "thinking">;
export type RoleDefaultsInput = { runtime: string; models?: readonly RoleModelLike[]; preferredProvider?: string; pressure?: QuotaPressure };

const ANTHROPIC_DEFAULTS: Record<DefaultRole, string> = {
	primary: "anthropic/claude-opus-5-5:medium",
	worker: "anthropic/claude-sonnet-5-5:high",
	lookup: "anthropic/claude-sonnet-5-5:medium",
	reply: "anthropic/claude-sonnet-5-5:high",
	outlang: "anthropic/claude-sonnet-5-5",
	summary: "anthropic/claude-sonnet-5-5:high",
};

const AGY_DEFAULTS: Record<DefaultRole, string> = {
	primary: "agy/gemini-4-neon:medium",
	worker: "agy/gemini-4-neon:medium",
	lookup: "agy/gemini-4-hydrogen:low",
	reply: "agy/gemini-4-neon:medium",
	outlang: "agy/gemini-4-hydrogen:low",
	summary: "agy/gemini-4-hydrogen:low",
};

const PROVIDER_ORDER = ["openai-codex", "chatgpt-subscription", "openai", "google", "agy"];
const FAST_RE = /(?:^|[-_/.])(?:mini|flash|nano|lite|haiku|helium|hydrogen|small)(?=$|[-_/.:\d])/i;
const PRIMARY_RE = /(?:opus|pro|codex|gpt-5|carbon|neon|max|ultra|sonnet)/i;
const WORK_RE = /(?:sonnet|codex|gpt-5|neon|helium|flash(?!-lite)|pro|carbon)/i;
const SYNTHETIC_RE = /-orchestrator(?:-|$)/i;
const AGY_NATIVE_RE = /^agy\/gemini-/i;
const FACT_MIN_EFFORTS = new Set<Effort>(["medium", "high"]);

const PRICE_CLASS_WEIGHT = { low: 0.5, medium: 2, high: 5 } as const;

export function modelHeaviness(selector: string): number | undefined {
	const w = learnedWeight(selector) ?? shippedWeight(selector);
	if (!w) return undefined;
	if (w.cost !== undefined) return w.cost;
	if (w.inputPer1m !== undefined && w.outputPer1m !== undefined) return (3 * w.inputPer1m + w.outputPer1m) / 4;
	if (w.priceClass) return PRICE_CLASS_WEIGHT[w.priceClass];
	return undefined;
}

const lightestOf = (list: readonly RoleModelLike[]): RoleModelLike | undefined => {
	const weighed = list.map(m => ({ m, h: modelHeaviness(m.selector) })).filter((x): x is { m: RoleModelLike; h: number } => x.h !== undefined);
	return weighed.length >= 2 ? weighed.sort((a, b) => a.h - b.h)[0]!.m : undefined;
};

const heaviestOf = (list: readonly RoleModelLike[]): RoleModelLike | undefined => {
	const weighed = list.map(m => ({ m, h: modelHeaviness(m.selector) })).filter((x): x is { m: RoleModelLike; h: number } => x.h !== undefined);
	return weighed.length >= 2 ? weighed.sort((a, b) => b.h - a.h)[0]!.m : undefined;
};

let modelsReader: (() => readonly RoleModelLike[] | undefined) | undefined;
export const setModelsReader = (fn: (() => readonly RoleModelLike[] | undefined) | undefined): void => {
	modelsReader = fn;
};
let quotaReader: (() => readonly QuotaProviderLike[] | undefined) | undefined;
export const setQuotaReader = (fn: (() => readonly QuotaProviderLike[] | undefined) | undefined): void => {
	quotaReader = fn;
};

const baseProvider = (selector: string): string => {
	const p = selector.split("/")[0]?.toLowerCase() ?? "";
	return p === "anthropic-subscription" || p === "anthropic-apikey" ? "anthropic" : p;
};

const withEffort = (m: RoleModelLike, role: DefaultRole): string => {
	if (role === "outlang" || !m.reasoning) return m.selector;
	const levels = m.thinking;
	if (role === "lookup") {
		const level = levels?.includes("medium") ? "medium" : levels?.includes("low") ? "low" : sweetSpot(m.selector, levels).effort;
		return level && level !== "off" ? `${m.selector}:${level}` : m.selector;
	}
	const level = sweetSpot(m.selector, levels).effort;
	return level && level !== "off" ? `${m.selector}:${level}` : m.selector;
};

type FrontierPoint = { model: RoleModelLike; effort: Effort; score: number; cost: number; minutes?: number };

const rowsForRole = (selector: string) => learnedRowsOf(selector) ?? shippedRows(selector);

function pickByPareto(role: DefaultRole, list: readonly RoleModelLike[], pressure: QuotaPressure): string | undefined {
	const real = list.filter(m => !SYNTHETIC_RE.test(m.selector));
	const withRows = real.filter(m => cleanRows(rowsForRole(m.selector)).length > 0);
	if (withRows.length < 2) return undefined;
	const rawPoints: FrontierPoint[] = withRows.flatMap(model =>
		cleanRows(rowsForRole(model.selector))
			.filter(r => r.effort !== "off" && r.effort !== "minimal" && capEffort(r.effort) === r.effort && (!model.thinking?.length || model.thinking.includes(r.effort)))
			.map(r => ({ model, effort: r.effort, score: r.score, cost: r.cost, ...(r.minutes !== undefined ? { minutes: r.minutes } : {}) })),
	);
	const frontier = paretoFrontier(rawPoints).sort((a, b) => a.cost - b.cost || b.score - a.score);
	if (!frontier.length) return undefined;
	const maxScore = Math.max(...frontier.map(p => p.score));
	const isAgyPool = withRows.every(m => m.provider === "agy");
	const fmt = (p: FrontierPoint): string => (role === "outlang" && (!p.model.reasoning || !isAgyPool) ? p.model.selector : `${p.model.selector}:${p.effort}`);
	if (role === "outlang") {
		const floor = isAgyPool ? 0 : maxScore * 0.58;
		const pool = frontier.filter(p => p.score >= floor);
		return fmt((pool.length ? pool : frontier)[0]!);
	}
	if (role === "lookup" || role === "summary") {
		const quality = frontier.filter(p => FACT_MIN_EFFORTS.has(p.effort) && p.score >= maxScore * 0.58);
		const safe = quality.length ? quality : frontier.filter(p => FACT_MIN_EFFORTS.has(p.effort));
		const pool = safe.length ? safe : frontier;
		const minCost = pool[0]!.cost;
		const near = pool.filter(p => p.cost <= Math.max(minCost * 1.15, minCost + 0.05));
		const best = near.reduce((a, b) => (b.score / Math.max(b.cost, 0.01) > a.score / Math.max(a.cost, 0.01) ? b : a));
		return fmt(best);
	}
	if (role === "worker") {
		if (pressure === "critical") return pickByPareto("lookup", list, "normal");
		const floor = pressure === "tight" ? 0.7 : 0.82;
		const eligible = frontier.filter(p => p.score >= maxScore * floor && FACT_MIN_EFFORTS.has(p.effort));
		const pool = eligible.length ? eligible : frontier;
		const best = pool.reduce((a, b) => {
			if (pressure === "tight") return b.cost < a.cost || (b.cost === a.cost && b.score > a.score) ? b : a;
			const aMin = a.minutes ?? Number.POSITIVE_INFINITY, bMin = b.minutes ?? Number.POSITIVE_INFINITY;
			return bMin < aMin || (bMin === aMin && b.cost < a.cost) ? b : a;
		});
		return fmt(best);
	}
	// primary / reply (Sync Control Plane): top non-dominated model at its sweet spot, shifted down along the frontier under quota pressure.
	const control = frontier.filter(p => FACT_MIN_EFFORTS.has(p.effort));
	const top = (control.length ? control : frontier).reduce((a, b) => (b.score > a.score || (b.score === a.score && b.cost < a.cost) ? b : a));
	if (pressure === "normal") return withEffort(top.model, role);
	const sameOrLower = (control.length ? control : frontier).filter(p => p.score >= maxScore * (pressure === "critical" ? 0.72 : 0.85) && p.cost <= top.cost);
	if (!sameOrLower.length) return fmt(top);
	const minCost = sameOrLower[0]!.cost;
	const near = sameOrLower.filter(p => p.cost <= Math.max(minCost * 1.15, minCost + 0.05));
	const shifted = near.reduce((a, b) => (b.score / Math.max(b.cost, 0.01) > a.score / Math.max(a.cost, 0.01) ? b : a));
	return fmt(shifted);
}

function pickAgy(role: DefaultRole, models?: readonly RoleModelLike[], pressure: QuotaPressure = "normal"): string {
	const agy = (models ?? []).filter(m => m.provider === "agy" && !SYNTHETIC_RE.test(m.selector));
	if (!agy.length) return AGY_DEFAULTS[role];
	const native = agy.filter(m => AGY_NATIVE_RE.test(m.selector));
	const pool = native.length ? native : agy;
	const pareto = pickByPareto(role, pool, pressure);
	if (pareto) return pareto;
	const want = AGY_DEFAULTS[role].split(":")[0]!;
	if (pool.some(m => m.selector === want)) return AGY_DEFAULTS[role];
	const reasoning = pool.filter(m => m.reasoning);
	const pick =
		(role === "lookup" || role === "outlang" || role === "summary"
			? lightestOf(reasoning.length ? reasoning : pool) ?? pool.find(m => FAST_RE.test(m.selector))
			: pool.find(m => /neon/i.test(m.selector)) ?? heaviestOf(reasoning)) ??
		pool.find(m => m.reasoning) ??
		pool[0]!;
	return withEffort(pick, role);
}

function pickFromProvider(role: DefaultRole, list: readonly RoleModelLike[], pressure: QuotaPressure = "normal"): string {
	const real = list.filter(m => !SYNTHETIC_RE.test(m.selector));
	const pool = real.length ? real : list;
	const pareto = pickByPareto(role, pool, pressure);
	if (pareto) return pareto;
	const nonFast = pool.filter(m => !FAST_RE.test(m.selector));
	const reasoning = pool.filter(m => m.reasoning);
	const pick =
		role === "primary"
			? heaviestOf(reasoning) ?? nonFast.find(m => PRIMARY_RE.test(m.selector) && m.reasoning) ?? nonFast.find(m => m.reasoning) ?? nonFast[0] ?? pool[0]!
			: role === "lookup" || role === "outlang"
				? lightestOf(pool) ?? pool.find(m => FAST_RE.test(m.selector)) ?? pool.find(m => WORK_RE.test(m.selector)) ?? pool[0]!
				: pool.find(m => WORK_RE.test(m.selector) && m.reasoning) ?? nonFast[0] ?? pool[0]!;
	return withEffort(pick, role);
}

export function roleDefault(role: DefaultRole, input: RoleDefaultsInput): string {
	const pressure = input.pressure ?? "normal";
	if (input.runtime === "agy") return pickAgy(role, input.models, pressure);
	if (input.runtime === "claude") {
		const anth = (input.models ?? []).filter(m => baseProvider(m.selector) === "anthropic");
		return anth.length ? pickFromProvider(role, anth, pressure) : ANTHROPIC_DEFAULTS[role];
	}
	const list = (input.models ?? []).filter(m => m.provider !== "agy");
	const pref = input.preferredProvider;
	if (pref) {
		if (pref === "anthropic" && (!list.length || list.some(m => baseProvider(m.selector) === "anthropic"))) {
			const anth = list.filter(m => baseProvider(m.selector) === "anthropic");
			return anth.length ? pickFromProvider(role, anth, pressure) : ANTHROPIC_DEFAULTS[role];
		}
		const prefList = list.filter(m => baseProvider(m.selector) === pref || m.provider === pref);
		if (prefList.length) return pickFromProvider(role, prefList, pressure);
	}
	if (!list.length || list.some(m => baseProvider(m.selector) === "anthropic")) {
		const anth = list.filter(m => baseProvider(m.selector) === "anthropic");
		return anth.length ? pickFromProvider(role, anth, pressure) : ANTHROPIC_DEFAULTS[role];
	}
	const provider = PROVIDER_ORDER.find(p => list.some(m => m.provider === p)) ?? list[0]!.provider;
	return pickFromProvider(role, list.filter(m => m.provider === provider), pressure);
}

export function fitsRuntime(selector: string, runtime: string, models?: readonly RoleModelLike[]): boolean {
	const trimmed = selector.trim();
	if (!trimmed) return false;
	const p = baseProvider(trimmed);
	if (runtime === "agy") return !trimmed.includes("/") || p === "agy" || p === "google";
	if (runtime === "claude") return p === "anthropic";
	if (p === "agy") return false;
	if (!models?.length) return true;
	const providers = new Set(models.map(m => baseProvider(m.selector)));
	return providers.has(p);
}

function preferredSubscriptionProvider(runtime: string, runtimeRole: "orchestrator" | "lane", models?: readonly RoleModelLike[]): string | undefined {
	const raw = (runtimeRole === "lane" ? cfg.models?.lanes?.model : cfg.models?.orchestrator?.model) ?? cfg.models?.orchestrator?.model;
	if (!raw || !fitsRuntime(raw, runtime, models)) return undefined;
	const p = baseProvider(raw);
	return p || undefined;
}

function activePressure(runtime: string, runtimeRole: "orchestrator" | "lane"): QuotaPressure {
	const providers = quotaReader?.();
	if (!providers?.length) return "normal";
	const models = modelsReader?.();
	const configured = (runtimeRole === "lane" ? cfg.models?.lanes?.model : cfg.models?.orchestrator?.model) ?? cfg.models?.orchestrator?.model;
	let probe: string;
	if (configured && fitsRuntime(configured, runtime, models)) {
		probe = configured;
	} else if (runtime === "agy") {
		probe = models?.find(m => m.provider === "agy")?.selector ?? "agy/gemini-4-neon";
	} else {
		const nonAgy = models?.filter(m => m.provider !== "agy") ?? [];
		const anth = nonAgy.find(m => baseProvider(m.selector) === "anthropic");
		const ordered = !anth && nonAgy.length ? PROVIDER_ORDER.find(p => nonAgy.some(m => m.provider === p)) : undefined;
		probe = anth?.selector ?? (ordered ? nonAgy.find(m => m.provider === ordered)?.selector : nonAgy[0]?.selector) ?? "anthropic/claude-opus-5-5";
	}
	return quotaPressureForModel(providers, probe);
}

export function defaultForRole(role: DefaultRole, runtimeRole: "orchestrator" | "lane" = role === "worker" ? "lane" : "orchestrator", rtOverride?: string): string {
	const runtime = rtOverride ?? runtimeIdOf(runtimeRole);
	const models = modelsReader?.();
	return roleDefault(role, { runtime, models, preferredProvider: preferredSubscriptionProvider(runtime, runtimeRole, models), pressure: activePressure(runtime, runtimeRole) });
}
setDefaultModelResolver(defaultForRole);

export function effectiveRoleModel(configured: string | undefined, role: DefaultRole, runtimeRole: "orchestrator" | "lane" = role === "worker" ? "lane" : "orchestrator", rtOverride?: string): string {
	const runtime = rtOverride ?? runtimeIdOf(runtimeRole);
	const models = modelsReader?.();
	if (configured && fitsRuntime(configured, runtime, models)) return configured;
	if (!configured && role === "lookup" && cfg.models?.lookups?.model) {
		const sel = cfg.models.lookups.thinking ? `${cfg.models.lookups.model}:${cfg.models.lookups.thinking}` : cfg.models.lookups.model;
		if (fitsRuntime(sel, runtime, models)) return sel;
	}
	return roleDefault(role, { runtime, models, preferredProvider: preferredSubscriptionProvider(runtime, runtimeRole, models), pressure: activePressure(runtime, runtimeRole) });
}

export type ModelChoice = ModelInfo & { family?: string; version?: string; older: boolean; promoted?: boolean };
const DATED = /-(\d{8})$/;
const cap = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1);
const ver = (major: string, minor?: string): string => (minor && minor !== "0" ? `${major}.${minor}` : major);
function modelIdentity(selector: string): { family: string; version: string; keepName?: true } | undefined {
	const id = (selector.split("/").pop() ?? "").replace(DATED, "");
	let m = id.match(/^claude-(\d+)(?:-(\d))?-([a-z]+)$/);
	if (m) return { family: cap(m[3]!), version: ver(m[1]!, m[2]) };
	m = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/);
	if (m) return { family: cap(m[1]!), version: ver(m[2]!, m[3]) };
	m = id.match(/^gemini-(\d+(?:\.\d+)?)-([a-z]+(?:-lite)?)$/);
	if (m) return { family: m[2]!.split("-").map(cap).join("-"), version: m[1]!, keepName: true };
	m = id.match(/^gemini-([a-z]+(?:-lite)?)$/);
	if (m && m[1] !== "pro" && m[1] !== "orchestrator") return { family: m[1]!.split("-").map(cap).join("-"), version: "", keepName: true };
	return undefined;
}
const FAMILY_ORDER = ["Fable", "Opus", "Sonnet", "Haiku", "Carbon", "Neon", "Helium", "Hydrogen", "Pro", "Flash", "Flash-Lite"];
export function modelChoices(list: ModelInfo[], keep?: string | Iterable<string>): ModelChoice[] {
	const kept = new Set<string>(typeof keep === "string" ? (keep ? [keep] : []) : keep ? [...keep].filter(Boolean) : []);
	const rank = (m: ModelInfo): number => (kept.has(m.selector) ? Infinity : DATED.test(m.selector) ? Number(m.selector.match(DATED)![1]) : 1e9);
	const best = new Map<string, ModelChoice>();
	for (const m of list) {
		const idn = modelIdentity(m.selector);
		const c: ModelChoice = { ...m, ...(idn ? { ...(!idn.keepName ? { name: `${idn.family} ${idn.version}` } : {}), family: idn.family, version: idn.version } : {}), older: false };
		const key = idn ? `${m.provider}|${idn.family}|${idn.version}` : `${m.provider}|${m.name}`;
		const prev = best.get(key);
		if (!prev || rank(c) > rank(prev)) best.set(key, c);
	}
	const fam = (c: ModelChoice): number => (!c.family ? 99 : FAMILY_ORDER.includes(c.family) ? FAMILY_ORDER.indexOf(c.family) : 50);
	const num = (v?: string): number[] => (v ?? "0").split(".").map(Number);
	const out = [...best.values()].sort((a, b) => {
		if (a.provider === b.provider) {
			const [ha, hb] = [modelHeaviness(a.selector), modelHeaviness(b.selector)];
			if (ha !== undefined && hb !== undefined && ha !== hb) return hb - ha;
		}
		if (fam(a) !== fam(b)) return fam(a) - fam(b);
		if (a.family !== b.family) return (a.family ?? "").localeCompare(b.family ?? "");
		const [x, y] = [num(a.version), num(b.version)];
		return (y[0]! - x[0]!) || ((y[1] ?? 0) - (x[1] ?? 0));
	});
	const seen = new Map<string, number>();
	for (const c of out) {
		if (!c.family) continue;
		const n = seen.get(c.family) ?? 0;
		seen.set(c.family, n + 1);
		const isOld = n >= 2;
		if (isOld && kept.has(c.selector)) {
			c.older = false;
			c.promoted = true;
		} else {
			c.older = isOld;
		}
	}
	return out;
}
export const modelName = (selector: string): string => {
	const m = parseSelector(selector).model;
	const id = modelIdentity(m);
	return id ? (id.version ? `${id.family} ${id.version}` : id.family) : (m.split("/").pop() ?? m);
};

const AGY_DEFAULT_CLI_MODEL = "gemini-4-neon-medium";
const AGY_THINKING_RE = /^(low|medium|high|xhigh|max)$/;
export function agyCliModel(selector: string): string {
	const { model, thinking = "" } = splitThinking(selector.trim());
	const validThinking = AGY_THINKING_RE.test(thinking);
	const slash = model.indexOf("/");
	if (!model || (slash >= 0 && !/^(?:agy|google)$/i.test(model.slice(0, slash)))) {
		return validThinking ? `gemini-4-neon-${thinking}` : AGY_DEFAULT_CLI_MODEL;
	}
	const id = slash >= 0 ? model.slice(slash + 1) : model;
	if (!id || id.includes("/")) return validThinking ? `gemini-4-neon-${thinking}` : AGY_DEFAULT_CLI_MODEL;
	return validThinking && !/-(low|medium|high|xhigh|max)$/.test(id) ? `${id}-${thinking}` : id;
}
