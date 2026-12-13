import { cfg, parseSelector, splitThinking } from "./config.ts";
import { shippedWeight } from "./effort-points.ts";
import { learnedWeight, sweetSpot } from "./model-effort.ts";
import { runtimeIdOf } from "./runtime/runtime-id.ts";
import type { ModelInfo } from "./providers.ts";

export type DefaultRole = "primary" | "worker" | "lookup" | "reply" | "outlang" | "summary";
export type RoleModelLike = Pick<ModelInfo, "selector" | "provider" | "reasoning" | "thinking">;
export type RoleDefaultsInput = { runtime: string; models?: readonly RoleModelLike[]; preferredProvider?: string };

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
const FAST_RE = /(?:mini|flash|nano|lite|haiku|hydrogen|small)/i;
const PRIMARY_RE = /(?:opus|pro|codex|gpt-5|carbon|neon|max|ultra|sonnet)/i;
const WORK_RE = /(?:sonnet|codex|gpt-5|neon|flash(?!-lite)|pro|carbon)/i;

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

function pickAgy(role: DefaultRole, models?: readonly RoleModelLike[]): string {
	const agy = (models ?? []).filter(m => m.provider === "agy");
	if (!agy.length) return AGY_DEFAULTS[role];
	const want = AGY_DEFAULTS[role].split(":")[0]!;
	if (agy.some(m => m.selector === want)) return AGY_DEFAULTS[role];
	const reasoning = agy.filter(m => m.reasoning);
	const pick =
		(role === "lookup" || role === "outlang" || role === "summary"
			? lightestOf(reasoning.length ? reasoning : agy) ?? agy.find(m => FAST_RE.test(m.selector))
			: agy.find(m => /neon/i.test(m.selector)) ?? heaviestOf(reasoning)) ??
		agy.find(m => m.reasoning) ??
		agy[0]!;
	return withEffort(pick, role);
}

function pickFromProvider(role: DefaultRole, list: readonly RoleModelLike[]): string {
	const nonFast = list.filter(m => !FAST_RE.test(m.selector));
	const reasoning = list.filter(m => m.reasoning);
	const pick =
		role === "primary"
			? heaviestOf(reasoning) ?? nonFast.find(m => PRIMARY_RE.test(m.selector) && m.reasoning) ?? nonFast.find(m => m.reasoning) ?? nonFast[0] ?? list[0]!
			: role === "lookup" || role === "outlang"
				? lightestOf(list) ?? list.find(m => FAST_RE.test(m.selector)) ?? list.find(m => WORK_RE.test(m.selector)) ?? list[0]!
				: list.find(m => WORK_RE.test(m.selector) && m.reasoning) ?? nonFast[0] ?? list[0]!;
	return withEffort(pick, role);
}

export function roleDefault(role: DefaultRole, input: RoleDefaultsInput): string {
	if (input.runtime === "agy") return pickAgy(role, input.models);
	if (input.runtime === "claude") return ANTHROPIC_DEFAULTS[role];
	const list = (input.models ?? []).filter(m => m.provider !== "agy");
	const pref = input.preferredProvider;
	if (pref) {
		if (pref === "anthropic" && (!list.length || list.some(m => baseProvider(m.selector) === "anthropic"))) return ANTHROPIC_DEFAULTS[role];
		const prefList = list.filter(m => baseProvider(m.selector) === pref || m.provider === pref);
		if (prefList.length) return pickFromProvider(role, prefList);
	}
	if (!list.length || list.some(m => baseProvider(m.selector) === "anthropic")) return ANTHROPIC_DEFAULTS[role];
	const provider = PROVIDER_ORDER.find(p => list.some(m => m.provider === p)) ?? list[0]!.provider;
	return pickFromProvider(role, list.filter(m => m.provider === provider));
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

export function defaultForRole(role: DefaultRole, runtimeRole: "orchestrator" | "lane" = role === "worker" ? "lane" : "orchestrator", rtOverride?: string): string {
	const runtime = rtOverride ?? runtimeIdOf(runtimeRole);
	const models = modelsReader?.();
	return roleDefault(role, { runtime, models, preferredProvider: preferredSubscriptionProvider(runtime, runtimeRole, models) });
}

export function effectiveRoleModel(configured: string | undefined, role: DefaultRole, runtimeRole: "orchestrator" | "lane" = role === "worker" ? "lane" : "orchestrator", rtOverride?: string): string {
	const runtime = rtOverride ?? runtimeIdOf(runtimeRole);
	const models = modelsReader?.();
	if (configured && fitsRuntime(configured, runtime, models)) return configured;
	if (!configured && role === "lookup" && cfg.models?.lookups?.model) {
		const sel = cfg.models.lookups.thinking ? `${cfg.models.lookups.model}:${cfg.models.lookups.thinking}` : cfg.models.lookups.model;
		if (fitsRuntime(sel, runtime, models)) return sel;
	}
	return roleDefault(role, { runtime, models, preferredProvider: preferredSubscriptionProvider(runtime, runtimeRole, models) });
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
	return undefined;
}
const FAMILY_ORDER = ["Fable", "Opus", "Sonnet", "Haiku", "Carbon", "Neon", "Hydrogen", "Pro", "Flash", "Flash-Lite"];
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
	return id ? `${id.family} ${id.version}` : (m.split("/").pop() ?? m);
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
