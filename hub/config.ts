import { stripSteerMark } from "./steer-mark.ts";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { writeAtomic } from "./atomic.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { testDataRefusal } from "./live-guard.ts";
import { readObjectForUpdate } from "./json-update.ts";
import { sweetSpot } from "./model-effort.ts";

export const HOME = homedir();
export const DATA_DIR = process.env.DOTZ_DIR ?? join(HOME, ".dotz");
export const DOTZ_ROOT = join(import.meta.dir, "..");
const refused = testDataRefusal(DATA_DIR);
if (refused) throw new Error(refused);
export const expand = (p: string) => p.replace(/^~(?=\/|$)/, HOME);

// `language`: BCP-47-ish code of the identity's main language ("ko", "en", "ja", ...); setup writes it. See hub/i18n.ts.
// `address` (what the bot calls the owner) and `timezone` (IANA name for every time shown to the owner) are per install too.
export type Identity = { name: string; character?: string; tone?: string; avatar?: string; language?: string; address?: string; notices?: string; timezone?: string };
export type SkillPackSpec = string | { pack: string; only?: string[]; disabled?: string[] };
export type Config = {
	identity?: Identity;
	// Agent runtime of the orchestrator and the lanes unless their own section names one; see hub/runtime/index.ts.
	runtime?: string;
	// Extra hosts an API-key fallback entry's base_url may point at (https only); the providers' own API hosts are always allowed.
	key_hosts?: string[];
	discord: { token_file: string; owner_id: string; guild: string; app_id?: string; category?: string; work_category?: string; /** Largest file (MB) the bot attaches to a Discord message; default 10 (hub/discord-files.ts). */ attach_max_mb?: number };
	web: { port: number; tailscale_https_port: number; allow_logins: string[]; /** How the web app is reached: "tailscale" (default), "cloudflare" (tunnel + Cloudflare Access, hub/cf-access.ts) or "local". */ access?: "tailscale" | "cloudflare" | "local"; /** false turns the entry check off (hub/entry-check.ts: own Host names, tailnet identity only through tailscale serve, no cross-site writes); default on. */ entry_check?: boolean; cloudflare?: { /** The tunnel's Public Hostname, or without a domain the <name>.<account>.workers.dev of extras/cf-worker (Workers VPC). */ hostname: string; team: string; aud: string; /** In DATA_DIR/secrets unless absolute (default cloudflared-tunnel-token). */ tunnel_token_file?: string }; machine_name?: string; peers?: string[]; peer_discovery?: boolean; peer_ports?: number[]; /** Waiting approval cards in one conversation that open the web's triage view (hub/approval-wire.ts; default 3). */ triage_min?: number; /** Seconds an approved send waits so the owner can cancel it (hub/approval-send.ts); default 10, 0 = off. */ send_undo_sec?: number; /** Largest saved file snapshot (MB, default 200), days a snapshot is kept (default 90) and total snapshot size (MB, default 1024), hub/filesnap.ts. */ snapshot_max_mb?: number; snapshot_keep_days?: number; snapshot_max_total_mb?: number; /** Largest upload (MB, default 50) and extra folders the file screens may open (hub/files.ts). */ upload_max_mb?: number; file_roots?: string[] };
	// The day note (hub/day-note.ts): a short memory file of the day written every night; off by default. `model` empty = follow OmO's quick chain.
	day_note?: { enabled?: boolean; at?: string; model?: string };
	orchestrator?: { rotate_tokens?: number; keep_recent?: number; runtime?: string; /** The main session starts a fresh conversation with a handover every night (default true); false: only past lanes.rotate_mb. */ nightly_fresh?: boolean; /** Each install reads a new model's published per-effort benchmark and sets its default effort from it (default true). */ effort_learn?: boolean };
	// `restart_cap_min`: a gateway restart that waited this long for running work alerts the owner once (hub/restart.ts); nothing is killed.
	// `stuck_turn_min`: an open turn with no event, no session-file growth and no process-tree CPU for this long is aborted, then restarted (hub/stuck.ts).
	gateway?: { coalesce_ms?: number; restart_cap_min?: number; stuck_turn_min?: number };
	ui?: { origin_view?: boolean };
	// The zele mail connection (hub/zele.ts).
	zele?: { enabled?: boolean; poll_sec?: number; brief_hour?: number; mail_noise?: string[]; accounts?: string[]; calendar_accounts?: string[] };
	// Monthly spend limit (USD) the owner set on the Anthropic platform console; the usage screen shows how much of it is used. Empty = none.
	api_budget?: { monthly_usd?: number };
	// Days the account switch history (bottom of the usage screen) is kept; older entries are pruned.
	accounts?: { history_days?: number };
	// One agent session per conversation (hub/convsessions.ts): `sessions: false` turns it off (on by default, read at boot), `kinds` the conversation kinds that
	// get one (hub/session-key.ts CONV_KINDS), `idle_stop_min` parks an idle one, `max_live` fixes how many run at once (main and lanes not counted; unset: sized from the
	// computer's free memory and load, hub/convcapacity.ts). `quick_chat: true` adds the 가벼운 대화 (hub/quick-chat.ts): a second, cheaper session next to main.
	conversations?: { sessions?: boolean; kinds?: string[]; idle_stop_min?: number; max_live?: number; quick_chat?: boolean };
	lanes: { runtime?: string; max_active?: number; compact_at?: number; keep_recent?: number; nightly_at?: string; nightly_compact_at?: number; rotate_mb?: number; max_rss_gb?: number; max_workers?: number; idle_stop_min?: number; worker_idle_min?: number; min_free_disk_gb?: number; harness_gate?: boolean; gate_rules?: { no_comments?: boolean; strict_forms?: boolean; mistakes?: boolean }; skill_packs?: SkillPackSpec[] };
	// Days an idle OmO session file is kept before the nightly hygiene deletes it (its pairs stay in recall); 0 keeps them. Default 90.
	sessions?: { keep_days?: number };
	// Model choice and fallback order, one block per target (the web 모델 · 폴백 screen edits exactly this).
	models?: ModelsConfig;
	// Per-model context window and auto-compaction point, keyed by model id without the thinking level (the 컨텍스트 screen edits this).
	context?: { models?: Record<string, ContextLimits> };
	// Web push per notice class (hub/notice-class.ts); a missing class takes CLASS_PUSH_DEFAULTS. The 앱 · 알림 settings edit it.
	notify?: { push?: Record<string, boolean> };
	// Fleet (docs/fleet.md): auto_place sends a launch that would wait here to a paired computer with room (default false).
	fleet?: { auto_place?: boolean };
	/** `style_judge`: a draft's wording is checked against the owner's style conditions by one more model call (hub/style-judge.ts); default true. The other guard.* keys are read by extension/guard-config.ts. */
	guard?: { style_judge?: boolean };
};
export type ContextLimits = { window?: number; compact_at?: number };
// One target's model, thinking level and ordered fallback chain: the orchestrator, the lanes (default of every lane) and the
// lanes' task workers. Missing values take the defaults below.
type TargetModels = { model?: string; thinking?: string; runtime?: string; fallback?: Array<string | FallbackEntry> };
// `lookups`: the model lookup work (the `quick` category, explore, librarian) runs on; missing or empty = the built-in default (read by hub/lanegates.ts lookupModel through extension/guard-config.ts lookupModelFrom).
// `model_runtimes`: default runtime bound per model id (without thinking suffix); `pinned_models`: extra models pinned to the main list.
type ModelsConfig = Partial<Record<FallbackTarget, TargetModels>> & { lookups?: { model?: string; thinking?: string }; model_runtimes?: Record<string, string>; pinned_models?: string[] };

export const CONFIG_FILE = join(DATA_DIR, "config.json");
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"] as const;
// A state file that no longer parses must not keep the gateway from starting: it is moved aside as <file>.corrupt-<time> (never deleted or
// overwritten), the last copy that parsed at a start (<file>.good, not for big files) is put back, else `fallback()` is used. What happened waits in
// takeRecoveries() until hub/main.ts can raise a notice (this file loads before the notice store exists).
export type Recovery = { file: string; moved: string; restored: boolean };
const recoveries: Recovery[] = [];
export const takeRecoveries = (): Recovery[] => recoveries.splice(0);
export function readJsonOrQuarantine<T>(file: string, fallback: () => T, opts: { keepGood?: boolean } = {}): T {
	if (!existsSync(file)) return fallback();
	const keepGood = opts.keepGood ?? true;
	const text = readFileSync(file, "utf8");
	try {
		const value = JSON.parse(text) as T;
		if (keepGood && (!existsSync(`${file}.good`) || readFileSync(`${file}.good`, "utf8") !== text)) writeAtomic(`${file}.good`, text);
		return value;
	} catch (e) {
		const moved = `${file}.corrupt-${Date.now()}`;
		renameSync(file, moved);
		let value: T | undefined, restored = false;
		if (keepGood && existsSync(`${file}.good`)) {
			try {
				const good = readFileSync(`${file}.good`, "utf8");
				value = JSON.parse(good) as T;
				writeAtomic(file, good);
				restored = true;
			} catch {
				// The last good copy is unreadable too: the defaults below take over.
			}
		}
		if (!restored) {
			value = fallback();
			writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
		}
		recoveries.push({ file, moved, restored });
		try {
			appendFileSync(join(DATA_DIR, "hub.log"), `${new Date().toISOString()} ${file} did not parse (${(e as Error).message}); kept as ${moved}, started from ${restored ? "its last good copy" : "defaults"}\n`);
		} catch {
			// No log file yet (first start): the notice still tells the owner.
		}
		return value as T;
	}
}
const defaultConfig = (): Config => ({ discord: { token_file: "", owner_id: "", guild: "" }, web: { port: 7420, tailscale_https_port: 0, allow_logins: [] }, lanes: {} });
function loadConfig(): Config {
	return readJsonOrQuarantine(CONFIG_FILE, defaultConfig, { keepGood: !process.env.DOTZ_TEST_DIR });
}
export const cfg: Config = loadConfig();
// Model + thinking level a section of config.json selects; omp takes them as one `--model <model>:<thinking>` selector.
export const DEFAULT_MODEL = { model: "anthropic/claude-opus-5-5", thinking: "medium" };
export type DefaultModelResolver = (role: "primary" | "worker", runtimeRole: "orchestrator" | "lane", rtOverride?: string) => string;
let defaultModelResolver: DefaultModelResolver | undefined;
export const setDefaultModelResolver = (fn: DefaultModelResolver | undefined): void => {
	defaultModelResolver = fn;
};
const targetOf = (t: FallbackTarget): TargetModels => cfg.models?.[t] ?? {};
const defaultForTarget = (t: FallbackTarget): { model: string; thinking: string } => {
	const runtimeRole: "orchestrator" | "lane" = t === "orchestrator" ? "orchestrator" : "lane";
	const rtOverride = t === "workers" ? workerRuntime() : undefined;
	if (defaultModelResolver) {
		return parseSelector(defaultModelResolver(t === "workers" ? "worker" : "primary", runtimeRole, rtOverride));
	}
	const rt = rtOverride ?? cfg[runtimeRole === "lane" ? "lanes" : "orchestrator"]?.runtime ?? cfg.runtime;
	if (rt === "agy") return { model: "agy/gemini-4-neon", thinking: "medium" };
	return t === "workers" ? parseSelector(DEFAULT_WORKER_MODEL) : DEFAULT_MODEL;
};
// A target that names a model but no thinking level runs that model at its sweet spot (hub/model-effort.ts); a level in config.json wins.
const modelOf = (t: FallbackTarget) => {
	const c = targetOf(t);
	if (c.model) {
		const p = splitThinking(c.model);
		return { model: p.model, thinking: c.thinking ?? p.thinking ?? sweetSpot(p.model).effort };
	}
	const d = defaultForTarget(t);
	return { model: d.model, thinking: c.thinking ?? d.thinking };
};
export const orchestratorModel = () => modelOf("orchestrator");
export const lanesModel = () => modelOf("lanes");
export const selectorOf = (m: { model: string; thinking: string }) => `${m.model}:${m.thinking}`;
// Model the lanes' task workers (implementation, tests, renders, grind) run on: a "<model>:<thinking>" selector, set per run through an omp overlay.
export const DEFAULT_WORKER_MODEL = "anthropic/claude-sonnet-5-5:high";
export function workerModel(): string {
	const w = targetOf("workers");
	if (w.model) {
		const p = splitThinking(w.model);
		const thinking = w.thinking ?? p.thinking ?? sweetSpot(p.model).effort;
		return thinking ? `${p.model}:${thinking}` : p.model;
	}
	const d = defaultForTarget("workers");
	const thinking = w.thinking ?? d.thinking;
	return thinking ? `${d.model}:${thinking}` : d.model;
}
export const workerRuntime = (): string | undefined => targetOf("workers").runtime || undefined;
export const modelRuntimes = (): Record<string, string> => ({ ...(cfg.models?.model_runtimes ?? {}) });
export const modelRuntimeOf = (selector: string): string | undefined => {
	const id = parseSelector(selector).model;
	return cfg.models?.model_runtimes?.[id] || undefined;
};
export function setModelRuntime(model: string, runtime: string | null): Record<string, string> {
	const id = parseSelector(model).model;
	const apply = (c: Config) => {
		const next = { ...(c.models?.model_runtimes ?? {}) };
		if (runtime) next[id] = runtime;
		else delete next[id];
		c.models = { ...c.models, model_runtimes: next };
	};
	const disk = readObjectForUpdate<Record<string, any>>(CONFIG_FILE);
	apply(disk as Config);
	writeAtomic(CONFIG_FILE, `${JSON.stringify(disk, null, 2)}\n`);
	apply(cfg);
	return modelRuntimes();
}
export const pinnedModels = (): string[] => (Array.isArray(cfg.models?.pinned_models) ? [...new Set(cfg.models.pinned_models.filter((s): s is string => typeof s === "string" && Boolean(s.trim())))] : []);
export function setPinnedModel(model: string, pinned: boolean): string[] {
	const id = parseSelector(model).model;
	const apply = (c: Config) => {
		const set = new Set(Array.isArray(c.models?.pinned_models) ? c.models.pinned_models.filter((s): s is string => typeof s === "string") : []);
		if (pinned) set.add(id);
		else set.delete(id);
		c.models = { ...c.models, pinned_models: [...set] };
	};
	const disk = readObjectForUpdate<Record<string, any>>(CONFIG_FILE);
	apply(disk as Config);
	writeAtomic(CONFIG_FILE, `${JSON.stringify(disk, null, 2)}\n`);
	apply(cfg);
	return pinnedModels();
}
// Model fallback chains: entries tried in order after the primary fails at request time. One chain per layer: the
// orchestrator, the lanes (every lane's own model) and the lanes' task workers. They apply the next time a process starts.
// An entry is a model selector ("<provider>/<id>[:<thinking>]") or an object with conditions (hub/fallback.ts owns them):
//   when     "any" (default) | "quota" (the previous entry hit a usage limit) | "error" (a provider error)
//   cap      stop using the entry once it spent that much in the period (KST month/day); usd and/or tokens
//   revert   go back to an earlier entry when its limit resets
//   key_file name of a file under <data dir>/secrets/ with an API key: the same model billed through that key
//   base_url / api  override of the key provider's endpoint (default: the provider's own API)
//   enabled  false = registered but never used (an API-key entry added from the settings starts off; unset = on, so entries saved before this field keep working)
//   workers  API-key entry only: the task subagents and sessions of a process running on this entry bill the same key too
export type FallbackEntry = { model: string; when?: "quota" | "error"; cap?: { period: "month" | "day"; usd?: number; tokens?: number }; revert?: boolean; key_file?: string; base_url?: string; api?: string; enabled?: boolean; workers?: boolean };
export type FallbackTarget = "orchestrator" | "lanes" | "workers";
export const FALLBACK_MAX = 6;
const positiveNumber = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
export function entryOf(x: unknown): FallbackEntry | undefined {
	const o = typeof x === "string" ? { model: x } : x && typeof x === "object" ? (x as Record<string, unknown>) : undefined;
	const model = typeof o?.model === "string" ? o.model.trim() : "";
	if (!o || !model) return undefined;
	const cap = o.cap && typeof o.cap === "object" ? (o.cap as Record<string, unknown>) : undefined;
	const usd = positiveNumber(cap?.usd);
	const tokens = positiveNumber(cap?.tokens);
	const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
	return {
		model,
		...(o.when === "quota" || o.when === "error" ? { when: o.when } : {}),
		...(cap && (usd || tokens) ? { cap: { period: cap.period === "day" ? ("day" as const) : ("month" as const), ...(usd ? { usd } : {}), ...(tokens ? { tokens } : {}) } } : {}),
		...(o.revert === true || o.revert === false ? { revert: o.revert } : {}),
		...(str(o.key_file) ? { key_file: str(o.key_file) } : {}),
		...(str(o.base_url) ? { base_url: str(o.base_url) } : {}),
		...(str(o.api) ? { api: str(o.api) } : {}),
		...(typeof o.enabled === "boolean" ? { enabled: o.enabled } : {}),
		...(typeof o.workers === "boolean" && str(o.key_file) ? { workers: o.workers } : {}),
	};
}
// An entry the owner has not switched off.
export const entryOn = (e: FallbackEntry) => e.enabled !== false;
// Same model through the same key counts once.
export const entryId = (e: FallbackEntry) => `${e.model}|${e.key_file ?? ""}`;
export function chainOf(v: unknown): FallbackEntry[] {
	const seen = new Set<string>();
	const out: FallbackEntry[] = [];
	for (const x of Array.isArray(v) ? v : []) {
		const e = entryOf(x);
		if (e && !seen.has(entryId(e))) {
			seen.add(entryId(e));
			out.push(e);
		}
	}
	return out.slice(0, FALLBACK_MAX);
}
export const fallbackChain = (target: FallbackTarget): FallbackEntry[] => chainOf(targetOf(target).fallback);
// An entry omp can walk by itself: a bare model, no condition, cap, key or revert.
// `revert: false` (stay on this entry once used) is a setting too, so such an entry is not plain.
export const isPlain = (e: FallbackEntry) => !e.when && !e.cap && e.revert === undefined && !e.key_file;
// The entries a process starts with: the stored ones without the primary itself (an entry equal to the primary model would
// only retry the model that just failed, unless it is that model through its own key).
// A switched-off entry is not part of any process's chain.
export const chainAfter = (primary: string, chain: FallbackEntry[]): FallbackEntry[] => chain.filter(e => entryOn(e) && (e.key_file || (e.model !== primary && parseSelector(e.model).model !== parseSelector(primary).model)));
// Stored form: bare selector strings for plain entries, objects for the rest.
const storedOf = (e: FallbackEntry): string | FallbackEntry => (isPlain(e) && !e.base_url && !e.api && e.enabled === undefined ? e.model : e);
export function setFallbackChain(target: FallbackTarget, chain: FallbackEntry[]): void {
	updateModels(target, { fallback: chainOf(chain).map(storedOf) });
}
// Edits one target's block of `models` in config.json (re-read from disk) and mirrors it into `cfg`.
export function updateModels(target: FallbackTarget, values: TargetModels): void {
	const disk = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
	disk.models = { ...disk.models, [target]: { ...disk.models?.[target], ...values } };
	writeAtomic(CONFIG_FILE, `${JSON.stringify(disk, null, 2)}\n`);
	cfg.models = { ...cfg.models, [target]: { ...cfg.models?.[target], ...values } };
}
// Edits config.json's notify.push (re-read from disk) and mirrors it into `cfg`.
export function updateNotifyPush(values: Record<string, boolean>): void {
	const disk = readObjectForUpdate<Record<string, any>>(CONFIG_FILE);
	disk.notify = { ...disk.notify, push: { ...disk.notify?.push, ...values } };
	writeAtomic(CONFIG_FILE, `${JSON.stringify(disk, null, 2)}\n`);
	cfg.notify = { ...cfg.notify, push: { ...cfg.notify?.push, ...values } };
}
// Lane context management: omp compacts a lane's session at `compact_at` tokens keeping the last `keep_recent`; each night
// at `nightly_at` (local time, "off" disables) idle lanes past `rotate_mb` of session file start a fresh session with a
// handover and idle lanes at `nightly_compact_at` tokens or more are compacted.
const positive = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback);
// Owner value 2026-10-20 (was 400K); the 구성 page shows this default when config.json leaves it unset.
export const LANES_COMPACT_AT = 400_000;
export const AGY_LANE_ROTATE_TOKENS = 250_000;
// Antigravity (`agy`) uses a 5-min prompt cache and rotate-only context management: keep its default ceiling at 150K and
// rotate idle keepalive sessions at >= 80K (0 LLM tokens via disk handover) so the next turn avoids a cold uncached bust.
export const AGY_ROTATE_TOKENS = 150_000;
export const AGY_IDLE_ROTATE_TOKENS = 80_000;
export const rotateTokensFor = (runtimeId: string): number => {
	const configured = cfg.orchestrator?.rotate_tokens;
	if (runtimeId === "agy") return configured !== undefined && configured !== DEFAULTS.rotate_tokens ? configured : AGY_ROTATE_TOKENS;
	return configured ?? DEFAULTS.rotate_tokens;
};
export const lanesCompactAtFor = (runtimeId: string): number => {
	const configured = positive(cfg.lanes?.compact_at, 0);
	if (runtimeId === "agy") return configured > 0 && configured !== LANES_COMPACT_AT ? configured : AGY_LANE_ROTATE_TOKENS;
	return configured > 0 ? configured : LANES_COMPACT_AT;
};
// Defaults of the config.json keys the 구성 view shows and edits: the module that reads each key and the view (hub/harness.ts)
// take them from here, so the screen never shows a value the gateway does not use (owner 2026-10-21: per-install values).
// coalesce_ms 400 ms (was 2 s): catches rapid multi-paste splits while cutting 1.6 s of dead-air off single messages;
// messages arriving after the turn starts are steered in natively.
export const DEFAULTS = {
	rotate_tokens: 400_000, nightly_fresh: true, effort_learn: true, nightly_at: "04:30", nightly_compact_at: 400_000, keep_recent: 40_000, rotate_mb: 50, max_rss_gb: 8, idle_stop_min: 20, worker_idle_min: 5,
	conv_idle_stop_min: 45,
	orch_keep_recent: 10_000, // orchestrator.keep_recent, in the runtime's own estimate (4 characters per token): 10000 keeps about 40,000 characters of recent conversation at a compaction
	coalesce_ms: 400, restart_cap_min: 90, stuck_turn_min: 15, reflect_at: "04:40", day_note_at: "04:36", token_audit_at: "04:30", doctor_at: "auto", doctor_mode: "fix", update_at: "04:20", zele_poll_sec: 120, zele_brief_hour: 8, outlang_timeout_s: 30, web_port: 7420,
} as const;
// The web server listens only here; the tailnet reaches it through `tailscale serve` (web.tailscale_https_port).
export const HOST = "127.0.0.1";
// Messages of one channel merge for at most this long after the first (hub/main.ts intake).
export const COALESCE_MAX_MS = 20_000;
// The owner is mid-burst when the message comes at most BURST_GAP_MS after the previous one in that conversation and that one is
// still unanswered, or when a burst is already gathering. BURST_WAIT_MS 3 s (was 12 s): merges rapid follow-ups without 9 s dead-air,
// while late follow-ups are steered cleanly into the active turn (hub/promptburst.ts).
export const BURST_GAP_MS = 30_000;
export const BURST_WAIT_MS = 3_000;
export const ACCOUNT_HISTORY_DAYS = 3;
export const accountHistoryDays = () => positive(cfg.accounts?.history_days, ACCOUNT_HISTORY_DAYS);
export const lanesCompactAt = () => positive(cfg.lanes?.compact_at, LANES_COMPACT_AT);
export const restartCapMs = () => positive(cfg.gateway?.restart_cap_min, DEFAULTS.restart_cap_min) * 60_000;
// How long an open turn may show no progress before it is treated as stuck. Basis: over 5 days of OmO sessions (6091 tool results) the longest
// normal tool call took 10.2 min (p99.9 7.6 min, p99 1 min) and those burn CPU (tests), which counts as progress; the stall seen was 34 min.
// DOTZ_STUCK_MS (ms) overrides it. Lanes use the same value.
export const stuckTurnMs = () => {
	const env = Number(process.env.DOTZ_STUCK_MS);
	return Number.isFinite(env) && env > 0 ? env : positive(cfg.gateway?.stuck_turn_min, DEFAULTS.stuck_turn_min) * 60_000;
};
// Per-model context limits (config.json `context.models[<model id>]`). `window` replaces the window the runtime reports
// (shown and used for the percent); `compact_at` is the token count at which the hub compacts a session on that model,
// in place of the role's default (orchestrator.rotate_tokens / lanes.compact_at). With only `window` set, the default
// point stays below it by OmO's own reserve (OmO compacts at window - reserveTokens, 16384 by default). Read on every
// turn end, so a saved value applies from the next turn.
export const CONTEXT_RESERVE = 16_384;
export const CONTEXT_LIMITS = { window: { min: 32_000, max: 10_000_000 }, compact_at: { min: 20_000 } } as const;
export const contextLimitsOf = (model: string): ContextLimits => cfg.context?.models?.[parseSelector(model).model] ?? {};
export function compactAtFor(model: string, roleDefault: number): number {
	const l = contextLimitsOf(model);
	if (l.compact_at) return l.compact_at;
	return l.window ? Math.min(roleDefault, l.window - CONTEXT_RESERVE) : roleDefault;
}
export class ContextLimitError extends Error {}
// Checks and stores one model's limits; `null` (or a missing key) resets that value to the default. `nativeWindow` is the
// window the runtime reported for the model (0 = not known yet), used to check `compact_at` when no window is set.
export function setContextLimits(model: string, values: { window?: number | null; compact_at?: number | null }, nativeWindow = 0): ContextLimits {
	const id = parseSelector(model).model;
	if (!id || !id.includes("/")) throw new ContextLimitError("모델을 알 수 없어요");
	const whole = (v: unknown, name: string) => {
		if (v === null || v === undefined) return undefined;
		if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new ContextLimitError(`${name}는 양의 정수여야 해요`);
		return v;
	};
	const window = whole(values.window, "컨텍스트 크기");
	const at = whole(values.compact_at, "자동 압축 시점");
	const W = CONTEXT_LIMITS.window, A = CONTEXT_LIMITS.compact_at;
	if (window !== undefined && (window < W.min || window > W.max)) throw new ContextLimitError(`컨텍스트 크기는 ${W.min.toLocaleString("en-US")}~${W.max.toLocaleString("en-US")} 토큰이어야 해요`);
	if (at !== undefined && at < A.min) throw new ContextLimitError(`자동 압축 시점은 ${A.min.toLocaleString("en-US")} 토큰 이상이어야 해요`);
	const cap = window ?? nativeWindow;
	if (at !== undefined && cap > 0 && at >= cap) throw new ContextLimitError(`자동 압축 시점은 컨텍스트 크기(${cap.toLocaleString("en-US")})보다 작아야 해요`);
	const next: ContextLimits = { ...(window !== undefined ? { window } : {}), ...(at !== undefined ? { compact_at: at } : {}) };
	const apply = (c: Config) => {
		const models = { ...c.context?.models };
		if (Object.keys(next).length) models[id] = next;
		else delete models[id];
		c.context = { ...c.context, models };
	};
	const disk = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
	apply(disk);
	writeAtomic(CONFIG_FILE, `${JSON.stringify(disk, null, 2)}\n`);
	apply(cfg);
	return next;
}
export const lanesNightlyCompactAt = () => positive(cfg.lanes?.nightly_compact_at, DEFAULTS.nightly_compact_at);
export const lanesKeepRecent = () => positive(cfg.lanes?.keep_recent, DEFAULTS.keep_recent);
export const lanesRotateMb = () => positive(cfg.lanes?.rotate_mb, DEFAULTS.rotate_mb);
export const lanesNightlyAt = () => String(cfg.lanes?.nightly_at ?? DEFAULTS.nightly_at);
export const SESSIONS_KEEP_DAYS = 90;
export const sessionsKeepDays = () => (typeof cfg.sessions?.keep_days === "number" && Number.isFinite(cfg.sessions.keep_days) && cfg.sessions.keep_days >= 0 ? cfg.sessions.keep_days : SESSIONS_KEEP_DAYS);
// RSS limit of one agent process (orchestrator or lane, task workers included) before the memory guard restarts it; 0 turns the guard off.
export const lanesMaxRssGb = () => (typeof cfg.lanes?.max_rss_gb === "number" && cfg.lanes.max_rss_gb >= 0 ? cfg.lanes.max_rss_gb : DEFAULTS.max_rss_gb);
// Memory (owner 2026-10-21: one agent costs ~1 GB, senpi ~600 MB + its claude child ~400 MB). Task workers one lane runs at once
// (each is a full agent process); minutes a lane with no turn and no worker waits before its process is stopped (the session
// stays, the next message resumes it; 0 = never); minutes a finished task worker stays resident for follow-ups (OmO's default is 15).
const count = (v: unknown, d: number, min: number) => (typeof v === "number" && Number.isFinite(v) && v >= min ? Math.floor(v) : d);
// lanes.max_active and lanes.max_workers are hard caps when set; unset, hub/limits.ts computes both from this machine's memory and cores.
const cap = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : undefined);
export const lanesMaxActive = () => cap(cfg.lanes?.max_active);
export const lanesMaxWorkers = () => cap(cfg.lanes?.max_workers);
// Free space (GB) the data dir and a lane's working volume keep before new lanes wait (hub/diskguard.ts); 0 turns the guard off.
export const lanesMinFreeDiskGb = () => (typeof cfg.lanes?.min_free_disk_gb === "number" && cfg.lanes.min_free_disk_gb >= 0 ? cfg.lanes.min_free_disk_gb : 10);
/** On unless `lanes.harness_gate` is false (2026-11-18): an omp lane in coding mode (hub/lanestate.ts laneMode) loads the whole coding harness dotz installed in its data dir (done gate, guard, rules, skills; hub/done-gate.ts), never the owner's omp agent folder. A payload that is not installed makes it do nothing. */
export const lanesHarnessGate = () => cfg.lanes?.harness_gate !== false;
/** Optional done-gate rule toggles (`lanes.gate_rules`); off by default unless explicitly enabled. */
export const lanesGateRules = () => cfg.lanes?.gate_rules;
function cleanSkillPackSpec(v: unknown): SkillPackSpec | undefined {
	if (typeof v === "string") {
		const pack = v.trim();
		return pack || undefined;
	}
	if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
	const o = v as Record<string, unknown>;
	const pack = typeof o.pack === "string" ? o.pack.trim() : "";
	if (!pack) return undefined;
	const clean = (arr: unknown): string[] | undefined => {
		if (!Array.isArray(arr)) return undefined;
		const list = [...new Set(arr.filter((s): s is string => typeof s === "string").map(s => s.trim()).filter(Boolean))];
		return list.length ? list : undefined;
	};
	const only = clean(o.only);
	const disabled = clean(o.disabled);
	return only || disabled ? { pack, ...(only ? { only } : {}), ...(disabled ? { disabled } : {}) } : pack;
}
/** Optional skill packs mounted onto coding lanes (`lanes.skill_packs`); empty by default. */
export const lanesSkillPacks = (): SkillPackSpec[] =>
	Array.isArray(cfg.lanes?.skill_packs) ? cfg.lanes.skill_packs.map(cleanSkillPackSpec).filter((p): p is SkillPackSpec => p !== undefined) : [];
/** Atomically updates `lanes.skill_packs` in config.json (preserving all other keys) and mirrors it into in-memory `cfg`. */
export function setLanesSkillPacks(specs: SkillPackSpec[]): void {
	const cleaned = specs.map(cleanSkillPackSpec).filter((p): p is SkillPackSpec => p !== undefined);
	const disk = readObjectForUpdate<Record<string, any>>(CONFIG_FILE);
	disk.lanes = { ...disk.lanes, skill_packs: cleaned };
	writeAtomic(CONFIG_FILE, `${JSON.stringify(disk, null, 2)}\n`);
	cfg.lanes = { ...cfg.lanes, skill_packs: cleaned };
}
// On unless set to false (2026-11-01): with one shared session, an owner message that came while that session ran another
// conversation's turn or one the gateway started (watch, schedule, lane report) waited for the turn to end; its own session
// steers it into its conversation's running turn at once, as on the owner's Mac mini.
export const convSessionsIn = (c: { conversations?: { sessions?: boolean } }): boolean => c.conversations?.sessions !== false;
export const convSessionsOn = () => convSessionsIn(cfg);
// Off unless `conversations.quick_chat` is true, and only with conversation sessions on.
export const convQuickChatIn = (c: { conversations?: { sessions?: boolean; quick_chat?: boolean } }): boolean => convSessionsIn(c) && c.conversations?.quick_chat === true;
export const convQuickChatOn = () => convQuickChatIn(cfg);
export const convKinds = (): string[] | undefined => (Array.isArray(cfg.conversations?.kinds) ? cfg.conversations.kinds.filter(k => typeof k === "string") : undefined);
export const convIdleStopMin = () => count(cfg.conversations?.idle_stop_min, DEFAULTS.conv_idle_stop_min, 0);
export const convMaxLive = (): number | undefined => cap(cfg.conversations?.max_live);
export const lanesIdleStopMin = () => count(cfg.lanes?.idle_stop_min, DEFAULTS.idle_stop_min, 0);
export const workerIdleMin = () => count(cfg.lanes?.worker_idle_min, DEFAULTS.worker_idle_min, 1);
// `ui.origin_view` (default false): the 구성 view marks what the owner changed against what ships with dotz, and its requests carry a
// 범위 (개인/배포) line. Off, the view shows no such distinction. Read once at start like the other cfg flags.
export const uiOriginView = () => cfg.ui?.origin_view === true;
/** On unless `guard.style_judge` is false: mail, comment and KakaoTalk drafts are judged against the owner's style conditions (hub/style-judge.ts). */
export const styleJudgeIn = (c: { guard?: { style_judge?: boolean } }): boolean => c.guard?.style_judge !== false;
export const styleJudgeOn = () => styleJudgeIn(cfg);
// Splits "<model>:<thinking>" at the last colon when the suffix is a thinking level (model ids may contain colons).
export function parseSelector(selector: string): { model: string; thinking: string } {
	const i = selector.lastIndexOf(":");
	const tail = selector.slice(i + 1);
	return i > 0 && (THINKING_LEVELS as readonly string[]).includes(tail) ? { model: selector.slice(0, i), thinking: tail } : { model: selector, thinking: sweetSpot(selector).effort };
}
/** A kind of conversation's own model, in the shape of models.* (model + thinking). Read from the setting's "<model>:<thinking>"; unset or empty = follows main. */
export type KindModel = { model: string; thinking: string };
export const kindModelOf = (value: unknown): KindModel | undefined => (typeof value === "string" && value.trim() ? parseSelector(value.trim()) : undefined);
// "<model>[:<thinking>]" typed as one argument: the thinking level when the suffix is one, else just the model.
export function splitThinking(input: string): { model: string; thinking?: string } {
	const i = input.lastIndexOf(":");
	return i > 0 && (THINKING_LEVELS as readonly string[]).includes(input.slice(i + 1)) ? { model: input.slice(0, i), thinking: input.slice(i + 1) } : { model: input };
}
export { writeAtomic };
export function setRuntime(roles: ("orchestrator" | "lanes")[], runtime: string): void {
	const disk = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
	for (const role of roles) {
		disk[role] = { ...disk[role], runtime };
		if (disk.models?.[role] && "runtime" in disk.models[role]) delete disk.models[role].runtime;
		if (role === "orchestrator") cfg.orchestrator = { ...cfg.orchestrator, runtime };
		else cfg.lanes = { ...cfg.lanes, runtime };
		if (cfg.models?.[role] && "runtime" in cfg.models[role]!) delete cfg.models[role]!.runtime;
	}
	writeAtomic(CONFIG_FILE, `${JSON.stringify(disk, null, 2)}\n`);
}
export function pendingRuntimes(): { orchestrator?: string; lanes?: string } {
	const disk = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
	return {
		orchestrator: disk.orchestrator?.runtime ?? disk.models?.orchestrator?.runtime ?? disk.runtime,
		lanes: disk.lanes?.runtime ?? disk.models?.lanes?.runtime ?? disk.runtime,
	};
}
// Sets this computer's name (web.machine_name; "" clears it back to the hostname-derived default), keeping every other key of config.json.
export function setMachineName(name: string): void {
	const disk = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
	disk.web = { ...disk.web };
	if (name) disk.web.machine_name = name;
	else delete disk.web.machine_name;
	writeAtomic(CONFIG_FILE, `${JSON.stringify(disk, null, 2)}\n`);
	if (name) cfg.web.machine_name = name;
	else delete cfg.web.machine_name;
}
// Sets the monthly API spend limit in USD (null clears it), keeping every other key of config.json.
export function setApiBudgetLimit(usd: number | null): void {
	const disk = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
	if (usd == null) delete disk.api_budget;
	else disk.api_budget = { ...disk.api_budget, monthly_usd: usd };
	writeAtomic(CONFIG_FILE, `${JSON.stringify(disk, null, 2)}\n`);
	if (usd == null) delete cfg.api_budget;
	else cfg.api_budget = { ...cfg.api_budget, monthly_usd: usd };
}
// The bot's name (onboarding asks for it); every user-facing string and Discord name derives from it.
export const NAME = cfg.identity?.name?.trim() || "dotz";
export const IDENTITY_FILE = join(DATA_DIR, "identity", "IDENTITY.md");
// The owner's clock: identity.timezone, else this machine's zone. Times shown to the owner use it; tzLabel() is its short name.
export const TZ = cfg.identity?.timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
export const tzLabel = () => (TZ === "Asia/Seoul" ? "KST" : TZ);
// What the bot calls the owner (identity.address); empty = no title.
export const ADDRESS = cfg.identity?.address?.trim() ?? "";
export const PORT = Number(process.env.DOTZ_PORT ?? cfg.web?.port ?? DEFAULTS.web_port);
export const OMP = process.env.DOTZ_OMP ?? "omp";
export const paths = {
	inbox: join(DATA_DIR, "inbox.jsonl"),
	outbox: join(DATA_DIR, "outbox.jsonl"),
	log: join(DATA_DIR, "hub.log"),
	notices: join(DATA_DIR, "notices.json"),
	reads: join(DATA_DIR, "reads.json"),
	channels: join(DATA_DIR, "channels.json"),
	lanes: join(DATA_DIR, "lanes"),
	hubToken: join(DATA_DIR, "secrets", "hub-token"),
	pid: join(DATA_DIR, "hub.pid"),
	schedules: join(DATA_DIR, "schedules.json"),
	scheduleRuns: join(DATA_DIR, "schedule-runs.json"),
	scheduleNaming: join(DATA_DIR, "schedule-naming.json"),
	watches: join(DATA_DIR, "watches.json"),
	setups: join(DATA_DIR, "channel-setups.json"),
	rules: join(DATA_DIR, "RULES.md"),
	ruleTitles: join(DATA_DIR, "rule-titles.json"),
	lessons: join(DATA_DIR, "LESSONS.md"),
	corrections: join(DATA_DIR, "corrections.jsonl"),
	repeatAlerts: join(DATA_DIR, "repeat-alerts.json"),
	recipeChoices: join(DATA_DIR, "recipe-choices.json"),
	// Owner memory (modeled on the earlier secretary's human card / boundaries / observations): owner.md and boundaries.md go into the
	// orchestrator's start prompt, observations.md only into the nightly reflection.
	memory: join(DATA_DIR, "memory"),
	owner: join(DATA_DIR, "memory", "owner.md"),
	boundaries: join(DATA_DIR, "memory", "boundaries.md"),
	observations: join(DATA_DIR, "memory", "observations.md"),
	laneHygiene: join(DATA_DIR, "lane-hygiene.json"),
	agentTrees: join(DATA_DIR, "agent-trees.json"),
};

export const TEMPLATES: Record<string, string> = {
	[paths.rules]: `# Owner rules

Standing rules and prohibitions from the owner, one short line each (this file is read every session). The bot adds one
the moment the owner states it and changes or removes one only when the owner says so; the owner's own words go to
RULES.history.md. They override MODE.md defaults and lessons, and lanes read this file too.

## Rules

## Blocked commands
Shell commands refused before they run (orchestrator, lanes and their workers). One per line, the reason after the
last " | " (spaces around the bar; a bar inside the regex has none): \`- deny: <regex> | <reason>\`
- deny: (^|[\\s;&|(])agent-discord\\s | messages go out only as the bot (bot token), never with the owner's user token
`,
	[paths.lessons]: `# Lessons

Self-learned notes from the nightly reflection, dated, at most ~30 lines; outdated or duplicate ones are removed.
Owner rules win over these.
`,
	[paths.owner]: `# Owner

Durable preferences and context about the owner, read every session. Only what the owner said or did here, never a
guess and never about other people: \`- [YYYY-MM-DD] <fact> <!-- src: <message id or file> -->\`.
`,
	[paths.boundaries]: `# Boundaries

Owner don'ts the nightly review found, not in RULES.md yet; kept until moved there or dropped:
\`- [YYYY-MM-DD] "<their words>" (<what it covers>) <!-- src: <message id or file> -->\`. Their current instruction wins.
`,
	[paths.observations]: `# Observations

How my work landed with the owner, one sourced line each (not in prompts; the nightly reflection reads them):
\`- [YYYY-MM-DD] cond: <situation> | reaction: "<their words>" (<src>) | next: <what to do differently>\`.
Lines older than 90 days are dropped; a pattern seen twice moves to owner.md or LESSONS.md.
`,
};

mkdirSync(join(DATA_DIR, "secrets"), { recursive: true, mode: 0o700 });
mkdirSync(paths.memory, { recursive: true });
mkdirSync(paths.lanes, { recursive: true });
for (const [file, text] of Object.entries(TEMPLATES)) if (!existsSync(file)) writeAtomic(file, text);
if (!existsSync(paths.hubToken)) {
	writeAtomic(paths.hubToken, randomBytes(24).toString("hex"), 0o600);
	chmodSync(paths.hubToken, 0o600);
}
export const HUB_TOKEN = readFileSync(paths.hubToken, "utf8").trim();
export const now = () => new Date().toISOString();
export const log = (msg: string) => appendFileSync(paths.log, `${now()} ${stripSteerMark(msg)}\n`);
