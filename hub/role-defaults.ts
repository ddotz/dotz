import { parseSelector } from "./config.ts";
import { sweetSpot } from "./model-effort.ts";
import { runtimeIdOf } from "./runtime/runtime-id.ts";
import type { ModelInfo } from "./providers.ts";

export type DefaultRole = "primary" | "worker" | "lookup" | "reply" | "outlang" | "summary";
export type RoleModelLike = Pick<ModelInfo, "selector" | "provider" | "reasoning" | "thinking">;
export type RoleDefaultsInput = { runtime: string; models?: readonly RoleModelLike[] };

const ANTHROPIC_DEFAULTS: Record<DefaultRole, string> = {
	primary: "anthropic/claude-opus-5-5:medium",
	worker: "anthropic/claude-sonnet-5-5:high",
	lookup: "anthropic/claude-sonnet-5-5:medium",
	reply: "anthropic/claude-sonnet-5-5:high",
	outlang: "anthropic/claude-sonnet-5-5",
	summary: "anthropic/claude-sonnet-5-5:high",
};

const AGY_DEFAULTS: Record<DefaultRole, string> = {
	primary: "agy/gemini-4-neon:high",
	worker: "agy/gemini-4-neon:high",
	lookup: "agy/gemini-4-carbon:medium",
	reply: "agy/gemini-4-neon:high",
	outlang: "agy/gemini-4-carbon:low",
	summary: "agy/gemini-4-carbon:medium",
};

const PROVIDER_ORDER = ["openai-codex", "chatgpt-subscription", "openai", "google", "agy"];
const FAST_RE = /(?:mini|flash|nano|lite|haiku|carbon|hydrogen|small)/i;
const PRIMARY_RE = /(?:opus|pro|codex|gpt-5|neon|max|ultra|sonnet)/i;
const WORK_RE = /(?:sonnet|codex|gpt-5|carbon|flash|pro|neon)/i;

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
	const pick =
		(role === "lookup" || role === "outlang" || role === "summary" ? agy.find(m => FAST_RE.test(m.selector)) : agy.find(m => /neon/i.test(m.selector))) ??
		agy.find(m => m.reasoning) ??
		agy[0]!;
	return withEffort(pick, role);
}

function pickFromProvider(role: DefaultRole, list: readonly RoleModelLike[]): string {
	const nonFast = list.filter(m => !FAST_RE.test(m.selector));
	const pick =
		role === "primary"
			? nonFast.find(m => PRIMARY_RE.test(m.selector) && m.reasoning) ?? nonFast.find(m => m.reasoning) ?? nonFast[0] ?? list[0]!
			: role === "lookup" || role === "outlang"
				? list.find(m => FAST_RE.test(m.selector)) ?? list.find(m => WORK_RE.test(m.selector)) ?? list[0]!
				: list.find(m => WORK_RE.test(m.selector) && m.reasoning) ?? nonFast[0] ?? list[0]!;
	return withEffort(pick, role);
}

export function roleDefault(role: DefaultRole, input: RoleDefaultsInput): string {
	if (input.runtime === "agy") return pickAgy(role, input.models);
	if (input.runtime === "claude") return ANTHROPIC_DEFAULTS[role];
	const list = input.models ?? [];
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
	if (!models?.length) return true;
	const providers = new Set(models.map(m => baseProvider(m.selector)));
	return providers.has(p);
}

export function defaultForRole(role: DefaultRole, runtimeRole: "orchestrator" | "lane" = role === "worker" ? "lane" : "orchestrator"): string {
	return roleDefault(role, { runtime: runtimeIdOf(runtimeRole), models: modelsReader?.() });
}

export function effectiveRoleModel(configured: string | undefined, role: DefaultRole, runtimeRole: "orchestrator" | "lane" = role === "worker" ? "lane" : "orchestrator"): string {
	const runtime = runtimeIdOf(runtimeRole);
	const models = modelsReader?.();
	if (configured && fitsRuntime(configured, runtime, models)) return configured;
	return roleDefault(role, { runtime, models });
}

export type ModelChoice = ModelInfo & { family?: string; version?: string; older: boolean };
const DATED = /-(\d{8})$/;
const cap = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1);
const ver = (major: string, minor?: string): string => (minor && minor !== "0" ? `${major}.${minor}` : major);
function modelIdentity(selector: string): { family: string; version: string } | undefined {
	const id = (selector.split("/").pop() ?? "").replace(DATED, "");
	let m = id.match(/^claude-(\d+)(?:-(\d))?-([a-z]+)$/);
	if (m) return { family: cap(m[3]!), version: ver(m[1]!, m[2]) };
	m = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/);
	if (m) return { family: cap(m[1]!), version: ver(m[2]!, m[3]) };
	return undefined;
}
const FAMILY_ORDER = ["Opus", "Sonnet"];
export function modelChoices(list: ModelInfo[], keep?: string): ModelChoice[] {
	const rank = (m: ModelInfo): number => (m.selector === keep ? Infinity : DATED.test(m.selector) ? Number(m.selector.match(DATED)![1]) : 1e9);
	const best = new Map<string, ModelChoice>();
	for (const m of list) {
		const idn = modelIdentity(m.selector);
		const c: ModelChoice = { ...m, ...(idn ? { name: `${idn.family} ${idn.version}`, family: idn.family, version: idn.version } : {}), older: false };
		const key = idn ? `${m.provider}|${idn.family}|${idn.version}` : `${m.provider}|${m.name}`;
		const prev = best.get(key);
		if (!prev || rank(c) > rank(prev)) best.set(key, c);
	}
	const fam = (c: ModelChoice): number => (!c.family ? 99 : FAMILY_ORDER.includes(c.family) ? FAMILY_ORDER.indexOf(c.family) : 50);
	const num = (v?: string): number[] => (v ?? "0").split(".").map(Number);
	const out = [...best.values()].sort((a, b) => {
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
		c.older = n >= 2;
	}
	return out;
}
export const modelName = (selector: string): string => {
	const m = parseSelector(selector).model;
	const id = modelIdentity(m);
	return id ? `${id.family} ${id.version}` : (m.split("/").pop() ?? m);
};

export function agyCliModel(selector: string): string {
	const [raw, thinking = ""] = selector.trim().split(":");
	const id = (raw ?? "").replace(/^(?:agy|google)\//i, "");
	if (!id || id.includes("/")) return "gemini-4-neon-high";
	return /^(low|medium|high|xhigh|max)$/.test(thinking) && !/-(low|medium|high|xhigh|max)$/.test(id) ? `${id}-${thinking}` : id;
}
