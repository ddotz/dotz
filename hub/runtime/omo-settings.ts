// The OmO files dotz keeps in step: the orchestrator's compaction tail, and the Claude-login models OmO's catalog lacks.
// The orchestrator's compaction tail. OmO reads `compaction.keepRecentTokens` (default 20000) from the global settings.json
// or from <cwd>/.omo/settings.json, and reads the project file only when the project is trusted; the gateway starts the
// orchestrator with --approve (omo.ts), which keeps the data folder exactly as trusted as it is without the file.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cfg, DEFAULTS, log, writeAtomic } from "../config.ts";
import { type DevCatalog, type DevModel, readDevCatalog } from "../fallback.ts";

export const ORCH_KEEP_RECENT_MIN = 5_000;

// orchestrator.keep_recent in OmO's token estimate (4 characters per token); a missing or invalid value is the default, a small one is raised.
export function orchestratorKeepRecent(): number {
	const v = cfg.orchestrator?.keep_recent;
	return Math.max(ORCH_KEEP_RECENT_MIN, typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULTS.orch_keep_recent);
}

// Sets compaction.keepRecentTokens in <cwd>/.omo/settings.json, keeping every other key; writes only when the value differs.
// A file that is not a JSON object is left alone. Returns true when the file was written.
export function syncKeepRecent(cwd: string, value = orchestratorKeepRecent()): boolean {
	const file = join(cwd, ".omo", "settings.json");
	let doc: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
		doc = parsed as Record<string, unknown>;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
			log(`omo project settings left alone (${file}): ${(e as Error).message}`);
			return false;
		}
	}
	const compaction = doc.compaction && typeof doc.compaction === "object" && !Array.isArray(doc.compaction) ? (doc.compaction as Record<string, unknown>) : {};
	if (compaction.keepRecentTokens === value) return false;
	mkdirSync(join(cwd, ".omo"), { recursive: true });
	writeAtomic(file, `${JSON.stringify({ ...doc, compaction: { ...compaction, keepRecentTokens: value } }, null, 2)}\n`);
	return true;
}

// OmO's bundled catalog for the Claude login (`anthropic-subscription`) has no Mythos models, so they never reach a model picker.
// The one in the newest omo-ai (5.1.164, senpi 2026.12.19-12) has no Opus 5.6 either: a worker category pinned to it was refused. Its row is senpi 2026.12.23-7's.
// OmO takes extra models from <agent dir>/models.json; these entries are complete (an entry without `api` stops OmO loading any
// model, for every provider: MacBook 2026-11-25). Costs and limits are omp's Anthropic catalog rows (read 2026-11-26); the shape is
// the Claude-login entry that ran claude-mythos-5-2. supportsMidConvoEffort follows those rows' supportsPerMessageEffort.
export type SubscriptionProvider = "anthropic-subscription" | "chatgpt-subscription";
export type SubscriptionModelEntry = {
	id: string;
	name: string;
	api: string;
	baseUrl: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	thinkingLevelMap: Record<string, string | null>;
	compat: Record<string, boolean>;
};

const subscriptionModel = (id: string, name: string, cost: [input: number, output: number, cacheRead: number, cacheWrite: number], midConvoEffort: boolean): SubscriptionModelEntry => ({
	id,
	name,
	api: "claude-sdk-oauth",
	baseUrl: "claude-sdk-oauth",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: cost[0], output: cost[1], cacheRead: cost[2], cacheWrite: cost[3] },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
	thinkingLevelMap: { xhigh: "xhigh", max: "max" },
	compat: { forceAdaptiveThinking: true, supportsStrictTools: true, supportsTemperature: false, ...(midConvoEffort ? { supportsMidConvoEffort: true } : {}) },
});
export const SUBSCRIPTION_MODELS: SubscriptionModelEntry[] = [
	subscriptionModel("claude-mythos-5", "Claude Mythos 5", [10, 50, 1, 12.5], false),
	subscriptionModel("claude-mythos-5-1", "Claude Mythos 5.1", [10, 50, 0.25, 12.5], true),
	subscriptionModel("claude-mythos-5-2", "Claude Mythos 5.2", [8, 40, 0.2, 10], true),
	subscriptionModel("claude-opus-5-6", "Claude Opus 5.6", [4, 20, 0.2, 5], true),
];
const SUBSCRIPTION = "anthropic-subscription";
const CHATGPT_SUBSCRIPTION = "chatgpt-subscription";
const SUBSCRIPTION_PROVIDERS: readonly SubscriptionProvider[] = [SUBSCRIPTION, CHATGPT_SUBSCRIPTION];
const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,80}$/;
const DATED_OR_ALIAS = /(?:-20\d{6}|-\d{4}-\d{2}-\d{2}|-latest)$/i;
const NON_CHAT_ID = /(?:^|-)(?:embedding|image|audio|realtime|whisper|tts|transcribe|moderation|dall-e|sora|search|computer-use|codex-mini)(?:-|$)/i;
const RETIRED_STATUS = /^(?:deprecated|retired|sunset|legacy)$/i;
const OPENAI_EXCLUDED_TIER = new Set(["pro", "mini", "nano", "healthcare", "chat", "audio", "realtime", "image", "search", "preview", "latest", "codex"]);

type ParsedModel = { family: string; version: [number, number] };
const compareVersion = (a: [number, number], b: [number, number]): number => a[0] - b[0] || a[1] - b[1];

function parseProviderModel(provider: SubscriptionProvider, id: string, familyHint?: string): ParsedModel | undefined {
	if (!SAFE_ID.test(id) || DATED_OR_ALIAS.test(id) || NON_CHAT_ID.test(id)) return undefined;
	if (provider === SUBSCRIPTION) {
		const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(id);
		if (!m) return undefined;
		const major = Number(m[2]), minor = Number(m[3] ?? 0);
		if (major < 4) return undefined;
		return { family: `claude-${m[1]}`, version: [major, minor] };
	}
	const m = /^gpt-(\d+)(?:\.(\d+))?(?:-([a-z]+))?$/.exec(id);
	if (!m) return undefined;
	const major = Number(m[1]), minor = Number(m[2] ?? 0), tier = m[3];
	if (major < 5 || (tier && OPENAI_EXCLUDED_TIER.has(tier))) return undefined;
	const family = tier ? `gpt-${tier}` : (familyHint && /^gpt(?:-[a-z]+)?$/.test(familyHint) ? familyHint : "gpt");
	return { family, version: [major, minor] };
}

function devContextWindow(m: DevModel): number | undefined {
	const v = m.limit?.input && m.limit.input > 0 ? m.limit.input : m.limit?.context;
	return typeof v === "number" && Number.isFinite(v) && v >= 64_000 ? Math.floor(v) : undefined;
}

function validDevModel(m: DevModel): boolean {
	if (m.status && RETIRED_STATUS.test(m.status)) return false;
	if (m.reasoning !== true || m.tool_call !== true) return false;
	if (m.modalities?.input && !m.modalities.input.includes("text")) return false;
	if (m.modalities?.output && !m.modalities.output.includes("text")) return false;
	if (devContextWindow(m) === undefined) return false;
	if (typeof m.limit?.output !== "number" || !Number.isFinite(m.limit.output) || m.limit.output < 16_000) return false;
	const c = m.cost;
	if (!c || typeof c.input !== "number" || !Number.isFinite(c.input) || c.input < 0) return false;
	if (typeof c.output !== "number" || !Number.isFinite(c.output) || c.output < 0) return false;
	return c.input > 0 || c.output > 0;
}

function buildSubscriptionEntry(provider: SubscriptionProvider, id: string, m: DevModel): SubscriptionModelEntry {
	const rawInput = (m.modalities?.input ?? ["text", "image"]).filter((x): x is "text" | "image" => x === "text" || x === "image");
	const input: ("text" | "image")[] = rawInput.includes("text") ? rawInput : ["text", ...rawInput];
	const cost = {
		input: m.cost!.input!,
		output: m.cost!.output!,
		cacheRead: typeof m.cost?.cache_read === "number" && Number.isFinite(m.cost.cache_read) && m.cost.cache_read >= 0 ? m.cost.cache_read : 0,
		cacheWrite: typeof m.cost?.cache_write === "number" && Number.isFinite(m.cost.cache_write) && m.cost.cache_write >= 0 ? m.cost.cache_write : 0,
	};
	const contextWindow = devContextWindow(m)!;
	const maxTokens = Math.floor(m.limit!.output!);
	const name = typeof m.name === "string" && m.name.trim() ? m.name.trim() : id;
	if (provider === SUBSCRIPTION) {
		return {
			id,
			name,
			api: "claude-sdk-oauth",
			baseUrl: "claude-sdk-oauth",
			reasoning: true,
			input,
			cost,
			contextWindow,
			maxTokens,
			thinkingLevelMap: { xhigh: "xhigh", max: "max" },
			compat: { forceAdaptiveThinking: true, supportsStrictTools: true, supportsTemperature: false, supportsMidConvoEffort: true },
		};
	}
	return {
		id,
		name,
		api: "openai-codex-responses",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		input,
		cost,
		contextWindow,
		maxTokens,
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
		compat: { supportsToolSearch: true },
	};
}

function listedIdsOf(table: string, provider: SubscriptionProvider): Set<string> {
	return new Set(
		table.split("\n").flatMap(line => {
			const [p, model] = line.trim().split(/\s+/);
			return p === provider && model ? [model] : [];
		}),
	);
}

export function discoverSubscriptionModels(provider: SubscriptionProvider, table: string, catalog: DevCatalog | undefined): SubscriptionModelEntry[] {
	const listed = listedIdsOf(table, provider);
	const devKey = provider === SUBSCRIPTION ? "anthropic" : "openai";
	const models = catalog?.[devKey]?.models;
	const dynamic: SubscriptionModelEntry[] = [];
	if (isObject(models)) {
		const listedMaxByFamily = new Map<string, [number, number]>();
		let listedMaxMajor = 0;
		for (const id of listed) {
			const parsed = parseProviderModel(provider, id.replace(/-(?:fast|ultrafast)$/, ""));
			if (!parsed) continue;
			listedMaxMajor = Math.max(listedMaxMajor, parsed.version[0]);
			const prev = listedMaxByFamily.get(parsed.family);
			if (!prev || compareVersion(parsed.version, prev) > 0) listedMaxByFamily.set(parsed.family, parsed.version);
		}
		const bestByFamily = new Map<string, { id: string; model: DevModel; version: [number, number]; release: string }>();
		let catalogMaxMajor = 0;
		for (const [id, raw] of Object.entries(models)) {
			if (!isObject(raw)) continue;
			const m = raw as DevModel;
			if (!validDevModel(m)) continue;
			const parsed = parseProviderModel(provider, id, typeof m.family === "string" ? m.family : undefined);
			if (!parsed) continue;
			catalogMaxMajor = Math.max(catalogMaxMajor, parsed.version[0]);
			const release = typeof m.release_date === "string" ? m.release_date : "";
			const prev = bestByFamily.get(parsed.family);
			if (!prev || compareVersion(parsed.version, prev.version) > 0 || (compareVersion(parsed.version, prev.version) === 0 && (release > prev.release || (release === prev.release && id > prev.id)))) {
				bestByFamily.set(parsed.family, { id, model: m, version: parsed.version, release });
			}
		}
		const minNewFamilyMajor = listedMaxMajor > 0 ? listedMaxMajor : catalogMaxMajor;
		for (const [family, best] of [...bestByFamily.entries()].sort((a, b) => a[1].id.localeCompare(b[1].id))) {
			if (listed.has(best.id)) continue;
			const listedMax = listedMaxByFamily.get(family);
			if (listedMax ? compareVersion(best.version, listedMax) <= 0 : best.version[0] < minNewFamilyMajor) continue;
			dynamic.push(buildSubscriptionEntry(provider, best.id, best.model));
		}
	}
	const seeds = provider === SUBSCRIPTION ? SUBSCRIPTION_MODELS.filter(m => !listed.has(m.id)) : [];
	const seen = new Set(seeds.map(m => m.id));
	return [...seeds, ...dynamic.filter(m => !seen.has(m.id))];
}

// Adds to <agentDir>/models.json each SUBSCRIPTION_MODELS entry that neither OmO's catalog (`table`: `omo --list-models` output) nor
// the file has, when OmO holds the Claude login (`auth` is its auth.json). Every entry already in the file stays as written; a file
// that is not a JSON object of that shape is left alone. Returns the ids it added; the write moves the file's mtime, which is in the
// model list's cache stamp (hub/providers.ts modelsStamp), so the next list read shows them.
export function syncSubscriptionModels(agentDir: string, auth: Record<string, unknown> | undefined, table: string, catalog: DevCatalog | undefined = readDevCatalog()): string[] {
	if (!auth) return [];
	const active = SUBSCRIPTION_PROVIDERS.filter(sub => sub in auth);
	if (!active.length) return [];
	const file = join(agentDir, "models.json");
	let doc: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!isObject(parsed)) throw new Error("not an object");
		doc = parsed;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
			log(`omo models.json left alone (${file}): ${(e as Error).message}`);
			return [];
		}
	}
	const providers = doc.providers ?? {};
	if (!isObject(providers)) {
		log(`omo models.json left alone (${file}): providers is not an object`);
		return [];
	}
	const nextProviders: Record<string, unknown> = { ...providers };
	const added: string[] = [];
	const addedByProvider: string[] = [];
	for (const sub of active) {
		const provider = providers[sub] ?? {};
		const models = isObject(provider) ? (provider.models ?? []) : undefined;
		if (!isObject(provider) || !Array.isArray(models)) {
			log(`omo models.json left alone (${file}): providers.${sub}.models is not a list`);
			return [];
		}
		const have = new Set(models.map(m => (isObject(m) && typeof m.id === "string" ? m.id : undefined)));
		const blacklist = new Set(Array.isArray(provider.blacklist) ? provider.blacklist.filter((x): x is string => typeof x === "string") : []);
		const add = discoverSubscriptionModels(sub, table, catalog).filter(m => !have.has(m.id) && !blacklist.has(m.id));
		if (!add.length) continue;
		nextProviders[sub] = { ...provider, models: [...models, ...add] };
		added.push(...add.map(m => m.id));
		addedByProvider.push(`${sub}: ${add.map(m => m.id).join(", ")}`);
	}
	if (!added.length) return [];
	mkdirSync(agentDir, { recursive: true });
	writeAtomic(file, `${JSON.stringify({ ...doc, providers: nextProviders }, null, 2)}\n`);
	log(`omo models.json: added ${addedByProvider.join("; ")}`);
	return added;
}

/** OmO's model table (`list`: `omo --list-models`), read once more when syncSubscriptionModels just added models, so the first list already shows them. */
export async function listWithSubscriptionModels(agentDir: string, auth: Record<string, unknown> | undefined, list: () => Promise<string | undefined>, catalog?: DevCatalog): Promise<string | undefined> {
	const table = await list();
	if (table === undefined || !syncSubscriptionModels(agentDir, auth, table, catalog).length) return table;
	return (await list()) ?? table;
}
