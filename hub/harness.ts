// "구성" view backend (read-only): the harness as a graph (inbound channels -> gateway -> orchestrator -> lanes -> workers,
// plus the support systems), built at runtime from the live process state and ~/.dotz, with the whitelist of config.json
// keys and the prompt files the owner can ask the orchestrator to change. This module writes nothing: edits are requests
// the web UI sends to the main orchestrator. Secrets, Discord ids, ports and the allowed-login list are shown as
// "설정됨"/counts only.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { runningSubagents } from "./activity.ts";
import { AGY_LANE_ROTATE_TOKENS, AGY_ROTATE_TOKENS, cfg, COALESCE_MAX_MS, CONFIG_FILE, DATA_DIR, DEFAULTS, HOST, IDENTITY_FILE, LANES_COMPACT_AT, NAME, orchestratorModel, lanesModel, parseSelector, paths, selectorOf, THINKING_LEVELS, uiOriginView, workerModel } from "./config.ts";
import { kTokens, percentOf } from "./context.ts";
import * as discord from "./discord.ts";
import { modeFile, lang, msg } from "./i18n.ts";
import { BUDGET_MARGIN, BUDGET_WINDOW_HOURS, DEFAULT_EST, laneLive, lanes, RECOVERY_MAX, RECOVERY_WINDOW_MS, laneSlotsNow, workerSlotsNow } from "./lanes.ts";
import { KEEPALIVE_FROM_MS, KEEPALIVE_MAX, KEEPALIVE_TO_MS, keepaliveSupported, MAX_RESTARTS as ORCH_RESTARTS, orch, RESTART_WINDOW_MS } from "./orchestrator.ts";
import { availableModels, ControlError, type ModelInfo, quota, TRANSIENT_RETRIES } from "./providers.ts";
import { modelName } from "./control.ts";
import { listSchedules, MIN_EVERY_MINUTES } from "./schedule.ts";
import { CHECK_MS as MEM_CHECK_MS, MAX_RESTARTS as MEM_RESTARTS, WINDOW_MS as MEM_WINDOW_MS } from "./memguard.ts";
import { FIRST_AFTER_MS } from "./livestatus.ts";
import { WORKTREE_EVERY_MS } from "./hygiene.ts";
import { RESTART_NOTICE_MS } from "./restart.ts";
import { NO_ACCOUNT_RETRY_MS, zeleState } from "./zele.ts";
import { loadGuardConfig, SUB_COMPACT_STOP, SUB_COMPACT_WRAP_UP } from "./lanegates.ts";
import { harnessProjects, denyLines } from "./harnessprojects.ts";
import { listSetups } from "./workchannels.ts";
import { allWatches, FAIL_ALERT_AFTER } from "./watch.ts";
import { failAlertGapMs } from "./watch-backoff.ts";
import { activeHarness, EXTENSION_DIRS, runningParts, runningPartsFor, runtimeFor, runtimeForLane } from "./runtime/index.ts";
import { workerRuntimeId } from "./runtime/runtime-id.ts";

export type Applies = "live" | "restart" | "next-turn";
type SettingType = "text" | "number" | "bool" | "select" | "model" | "effort";
export type Setting = {
	key: string;
	label: string;
	value: string | number | boolean;
	type: SettingType;
	options?: { value: string; label: string }[];
	editable: boolean;
	applies: Applies;
	source: string;
	default?: string | number | boolean;
	hint?: string;
	unit?: string;
	min?: number;
	max?: number;
	multiline?: boolean;
	pending?: boolean;
};
export type HarnessNode = {
	id: string;
	kind: "channel" | "gateway" | "orchestrator" | "lanes" | "workers" | "file" | "system";
	group: "flow" | "files" | "support";
	anchor?: string;
	order?: number;
	label: string;
	summary: string;
	desc: string;
	status?: "ok" | "busy" | "warn" | "err" | "off";
	facts: { label: string; value: string }[];
	settings: Setting[];
	file?: string;
	fileEditable?: boolean;
	// only with `ui.origin_view`: which side the node belongs to, the settings whose value differs from their default, and a personal file's size/mtime
	origin?: "shipped" | "personal";
	custom?: { key: string; label: string; value: string | number | boolean; default: string | number | boolean; unit?: string }[];
	fileMeta?: { bytes: number; modified?: string };
};
export type HarnessEdge = { from: string; to: string; label: string };

// ---- editable config keys ----------------------------------------------------------------------------------------
// Defaults mirror the module that owns each key (the comment names it); the owner's values live in config.json only.
type Def = {
	type: SettingType;
	applies: Applies;
	default?: string | number | boolean;
	options?: string[]; // option values; their labels, like the setting's label/hint/unit, are in the i18n catalog (harness.settings)
	min?: number;
	max?: number;
	multiline?: boolean;
	mirror?: boolean; // the owner module reads cfg per use (a changed value needs no restart); false = read once at start
	source?: string;
};

const EFFORT_OPTIONS = THINKING_LEVELS.map(v => ({ value: v, label: v }));

const DEFS = new Map<string, Def>([
	["orchestrator.model", { type: "model", applies: "live", mirror: true, source: "config.json:models.orchestrator.model" }],
	["orchestrator.thinking", { type: "effort", applies: "live", mirror: true, source: "config.json:models.orchestrator.thinking" }],
	// orchestrator.ts ROTATE_TOKENS
	["orchestrator.rotate_tokens", { type: "number", applies: "restart", default: DEFAULTS.rotate_tokens, min: 20_000, max: 1_000_000 }],
	// nightly-fresh.ts: the main session's fresh start at the nightly hygiene time (read at each nightly run)
	["orchestrator.nightly_fresh", { type: "bool", applies: "live", mirror: true, default: DEFAULTS.nightly_fresh }],
	["orchestrator.effort_learn", { type: "bool", applies: "live", mirror: true, default: DEFAULTS.effort_learn }],
	["orchestrator.keep_recent", { type: "number", applies: "restart", default: DEFAULTS.orch_keep_recent, min: 5_000, max: 100_000 }],
	["lanes.model", { type: "model", applies: "next-turn", mirror: true, source: "config.json:models.lanes.model" }],
	["lanes.thinking", { type: "effort", applies: "next-turn", mirror: true, source: "config.json:models.lanes.thinking" }],
	// lanes.ts launchWait: a hard cap on top of hub/limits.ts; unset = computed from the machine
	["lanes.max_active", { type: "number", applies: "restart", min: 1, max: 16 }],
	// config.ts lanesCompactAt / lanesKeepRecent (read when a lane process starts)
	["lanes.compact_at", { type: "number", applies: "next-turn", mirror: true, default: LANES_COMPACT_AT, min: 50_000, max: 2_000_000 }],
	["lanes.keep_recent", { type: "number", applies: "next-turn", mirror: true, default: DEFAULTS.keep_recent, min: 5_000, max: 400_000 }],
	["lanes.worker_model", { type: "model", applies: "next-turn", mirror: true, source: "config.json:models.workers.model" }],
	["lanes.worker_effort", { type: "effort", applies: "next-turn", mirror: true, source: "config.json:models.workers.thinking" }],
	// config.ts lanesNightlyAt (hygiene.ts arms its timer at start)
	["lanes.nightly_at", { type: "text", applies: "restart", default: DEFAULTS.nightly_at }],
	["lanes.nightly_compact_at", { type: "number", applies: "live", mirror: true, default: DEFAULTS.nightly_compact_at, min: 50_000, max: 2_000_000 }],
	["lanes.rotate_mb", { type: "number", applies: "live", mirror: true, default: DEFAULTS.rotate_mb, min: 5, max: 1000 }],
	// memguard.ts reads the limit on every check, but only starts its timer when it is above 0 at start
	["lanes.max_rss_gb", { type: "number", applies: "restart", default: DEFAULTS.max_rss_gb, min: 1, max: 128 }],
	// main.ts COALESCE_MS
	["gateway.coalesce_ms", { type: "number", applies: "restart", default: DEFAULTS.coalesce_ms, min: 0, max: COALESCE_MAX_MS }],
	// main.ts restartGate (read at start)
	["gateway.restart_cap_min", { type: "number", applies: "restart", default: DEFAULTS.restart_cap_min, min: 10, max: 1440 }],
	// reflect.ts / token-audit.ts / update.ts
	["reflect_at", { type: "text", applies: "restart", default: DEFAULTS.reflect_at }],
	["token_audit_at", { type: "text", applies: "restart", default: DEFAULTS.token_audit_at }],
	// day-note.ts: enabled and model are read at each nightly run, the time when the timer is armed
	["day_note.enabled", { type: "bool", applies: "live", mirror: true, default: false }],
	["day_note.at", { type: "text", applies: "restart", default: DEFAULTS.day_note_at }],
	["day_note.model", { type: "text", applies: "live", mirror: true, default: "" }],
	["doctor_at", { type: "text", applies: "restart", default: DEFAULTS.doctor_at }],
	["doctor_mode", { type: "select", applies: "restart", default: DEFAULTS.doctor_mode, options: ["ask", "fix"] }],
	["omp_update.mode", { type: "select", applies: "restart", default: "install", options: ["check", "install", "off"] }],
	["omp_update.at", { type: "text", applies: "restart", default: DEFAULTS.update_at }],
	// reflect.ts reads backup.remote on every snapshot
	["backup.remote", { type: "text", applies: "live", mirror: true, default: "" }],
	// watch.ts reads watch.self_heal at each failure
	["watch.self_heal", { type: "bool", applies: "live", mirror: true, default: true }],
	// outlang.ts
	["output_language.mode", { type: "select", applies: "live", mirror: true, default: "rewrite", options: ["rewrite", "off"] }],
	["output_language.model", { type: "text", applies: "live", mirror: true, default: "" }],
	["output_language.timeout_s", { type: "number", applies: "live", mirror: true, default: DEFAULTS.outlang_timeout_s, min: 5, max: 300 }],
	// zele.ts
	["zele.enabled", { type: "bool", applies: "restart", default: true }],
	["zele.poll_sec", { type: "number", applies: "restart", default: DEFAULTS.zele_poll_sec, min: 60, max: 3600 }],
	["zele.brief_hour", { type: "number", applies: "restart", default: DEFAULTS.zele_brief_hour, min: 0, max: 23 }],
	["identity.name", { type: "text", applies: "restart" }],
	["identity.language", { type: "text", applies: "live", mirror: true, default: "" }],
	["identity.character", { type: "text", applies: "next-turn", mirror: true, multiline: true }],
	["identity.tone", { type: "text", applies: "next-turn", mirror: true, multiline: true }],
]);

// ---- config.json access ------------------------------------------------------------------------------------------
// The keys this view reads from disk; everything else in config.json passes through untouched.
type Disk = {
	identity?: { name?: string };
	discord?: { token_file?: string; owner_id?: string; guild?: string };
	web?: { port?: number; tailscale_https_port?: number; allow_logins?: string[] };
	lanes?: { max_active?: number; compact_at?: number; nightly_at?: string; max_rss_gb?: number };
	gateway?: { coalesce_ms?: number; restart_cap_min?: number };
	zele?: { enabled?: boolean; poll_sec?: number; brief_hour?: number };
	omp_update?: { mode?: string; at?: string };
	output_language?: string | { mode?: string };
	backup?: { remote?: string };
	day_note?: { enabled?: boolean; at?: string; model?: string };
	reflect_at?: string;
	token_audit_at?: string;
	doctor_at?: string;
	doctor_mode?: string;
};
type Tree = Record<string, unknown>;
const readDisk = (): Disk => JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Disk;
const STARTED: Tree = JSON.parse(JSON.stringify(cfg)) as Tree; // what this process was started with
const getPath = (o: unknown, p: string): unknown => p.split(".").reduce<unknown>((a, k) => (a && typeof a === "object" ? (a as Tree)[k] : undefined), o);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
// output_language may be a bare string ("off"); address it as { mode } for reading.
const outLang = (o: Tree): Tree => (typeof o.output_language === "string" ? { ...o, output_language: { mode: o.output_language } } : o);
const modeOf = (d: Disk) => (typeof d.output_language === "string" ? d.output_language : d.output_language?.mode);

function settingDefault(path: string, d: Def): string | number | boolean | undefined {
	if (path === "orchestrator.rotate_tokens" && runtimeFor("orchestrator").id === "agy") return AGY_ROTATE_TOKENS;
	if (path === "lanes.compact_at" && runtimeFor("lane").id === "agy") return AGY_LANE_ROTATE_TOKENS;
	return d.default;
}

function effective(path: string, disk: Disk): unknown {
	switch (path) {
		case "orchestrator.model": return runningParts("orchestrator", selectorOf(orchestratorModel())).model;
		case "orchestrator.thinking": return runningParts("orchestrator", selectorOf(orchestratorModel())).thinking;
		case "lanes.model": return runningParts("lane", selectorOf(lanesModel())).model;
		case "lanes.thinking": return runningParts("lane", selectorOf(lanesModel())).thinking;
		case "lanes.worker_model": return runningPartsFor(workerRuntimeId(), workerModel()).model;
		case "lanes.worker_effort": return runningPartsFor(workerRuntimeId(), workerModel()).thinking;
		case "identity.name": return disk.identity?.name ?? NAME;
	}
	const def = DEFS.get(path);
	return getPath(outLang(disk as Tree), path) ?? (def ? settingDefault(path, def) : undefined);
}

function settingOf(path: string, disk: Disk, over: Partial<Setting> = {}): Setting {
	const d = DEFS.get(path)!;
	const t = msg().harness.settings[path]!;
	const value = effective(path, disk);
	const defVal = settingDefault(path, d);
	const startedValue = getPath(outLang(STARTED), path);
	const stored = getPath(outLang(disk as Tree), path);
	return {
		key: path,
		label: t.label,
		value: (value ?? "") as string | number | boolean,
		type: d.type,
		...(d.type === "effort" ? { options: EFFORT_OPTIONS } : d.options ? { options: d.options.map(v => ({ value: v, label: t.options?.[v] ?? v })) } : {}),
		editable: true,
		applies: d.applies,
		source: d.source ?? `config.json:${path}`,
		...(defVal !== undefined ? { default: defVal } : {}),
		...(t.hint ? { hint: t.hint.replaceAll("{harness}", activeHarness().name) } : {}),
		...(t.unit ? { unit: t.unit } : {}),
		...(d.min !== undefined ? { min: d.min } : {}),
		...(d.max !== undefined ? { max: d.max } : {}),
		...(d.multiline ? { multiline: true } : {}),
		...(d.applies === "restart" && !d.mirror && !same(stored, startedValue) ? { pending: true } : {}),
		...over,
	};
}

// ---- prompt files ------------------------------------------------------------------------------------------------
type FileDef = { path: () => string; editable: boolean; cap?: number; applies: Applies }; // label and note: i18n catalog, harness.files
const FILES: Record<string, FileDef> = {
	"MODE.md": { path: modeFile, editable: false, applies: "next-turn" },
	"RULES.md": { path: () => paths.rules, editable: true, cap: 12_000, applies: "next-turn" },
	"LESSONS.md": { path: () => paths.lessons, editable: true, cap: 3_000, applies: "next-turn" },
	"identity/IDENTITY.md": { path: () => IDENTITY_FILE, editable: true, cap: 3_000, applies: "next-turn" },
};

function fileDef(name: string): FileDef {
	const d = FILES[name === "IDENTITY.md" ? "identity/IDENTITY.md" : name];
	if (!d) throw new ControlError(msg().harness.notOpenable(name), 404);
	return d;
}

export function readHarnessFile(name: string) {
	const d = fileDef(name);
	const text = msg().harness.files[name === "IDENTITY.md" ? "identity/IDENTITY.md" : name]!;
	const file = d.path();
	const exists = existsSync(file);
	const st = exists ? statSync(file) : undefined;
	return { name, label: text.label, path: file, text: exists ? readFileSync(file, "utf8") : "", exists, editable: d.editable, bytes: st?.size ?? 0, modified: st?.mtime.toISOString(), applies: d.applies, note: text.note, cap: d.cap };
}

// ---- the graph ---------------------------------------------------------------------------------------------------
function ago(ms: number): string {
	const a = msg().harness.ago;
	const m = Math.round(ms / 60_000);
	return m < 1 ? a.now : m < 60 ? a.min(m) : m < 48 * 60 ? a.hourMin(Math.floor(m / 60), m % 60) : a.day(Math.round(m / 1440));
}
const fileFact = (name: string): { label: string; value: string }[] => {
	const h = msg().harness, t = h.fileFact;
	const f = fileDef(name).path();
	if (!existsSync(f)) return [{ label: t.label, value: t.missing }];
	const st = statSync(f);
	return [{ label: t.size, value: t.chars(readFileSync(f, "utf8").length.toLocaleString(h.locale)) }, { label: t.modified, value: h.ago.before(ago(Date.now() - st.mtimeMs)) }];
};
// A duration in the catalog's units (seconds under a minute, minutes under an hour, else hours).
const dur = (ms: number) => { const u = msg().harness.common.unit; return ms < 60_000 ? u.s(Math.round(ms / 1000)) : ms < 3600_000 ? u.min(Math.round(ms / 60_000)) : u.h(Math.round(ms / 3600_000)); };
const timeOr = (v: unknown, dflt: string) => { const c = msg().harness.common; return String(v ?? dflt) === "off" ? c.off : c.daily(String(v ?? dflt)); };

// `ui.origin_view`: prompt files the owner wrote and the owner's own orchestrator-guard (when the harness loads it) are personal; MODE and the gateway's own systems ship with dotz.
const PERSONAL_NODES: Record<string, true> = { rules: true, lessons: true, identity: true };
function markOrigin(nodes: HarnessNode[], ownGuard: boolean): void {
	for (const n of nodes) {
		n.origin = PERSONAL_NODES[n.id] || (n.id === "guard" && ownGuard) ? "personal" : "shipped";
		n.custom = n.settings.filter(s => s.editable && s.default !== undefined && !same(s.value, s.default)).map(s => ({ key: s.key, label: s.label, value: s.value, default: s.default!, ...(s.unit ? { unit: s.unit } : {}) }));
		if (n.origin === "personal" && n.file) {
			const f = fileDef(n.file).path();
			if (existsSync(f)) {
				const st = statSync(f);
				n.fileMeta = { bytes: readFileSync(f, "utf8").length, modified: st.mtime.toISOString() };
			}
		}
	}
}

export async function harnessGraph(opts: { terminals?: number; light?: boolean } = {}) {
	const disk = readDisk();
	const models = opts.light ? ([] as ModelInfo[]) : await Promise.race([availableModels().catch((): ModelInfo[] => []), Bun.sleep(2500).then((): ModelInfo[] => [])]);
	// the same names as the 모델 screen (Opus 5.5), not the raw id an OmO model list without names would leave (claude-opus-5-5)
	const mName = (sel: string) => {
		// OmO's model list names a model by its id, so the readable name (Opus 5.5) comes first whenever the id is a known one
		const nice = modelName(sel);
		return nice !== (sel.split("/").pop() ?? sel) ? nice : (models.find(m => m.selector === sel)?.name ?? nice);
	};
	const om = runningParts("orchestrator", selectorOf(orchestratorModel())), lm = runningParts("lane", selectorOf(lanesModel())), wm = runningPartsFor(workerRuntimeId(), workerModel());
	const S = (p: string, over: Partial<Setting> = {}) => settingOf(p, disk, over);
	const ro = (key: string, label: string, value: string | number, source: string, extra: Partial<Setting> = {}): Setting => ({ key, label, value, type: "text", editable: false, applies: "restart", source, ...extra });
	const T = msg().harness, N = T.nodes, c = T.common, E = T.edges;
	const stamp = (t: number | string) => new Date(t).toLocaleString(T.locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

	// -- live state
	const dStat = discord.status;
	const laneList = [...lanes.values()];
	const aliveLanes = laneList.filter(laneLive);
	const working = laneList.filter(l => l.status === "working" || l.status === "starting").length;
	const schedules = listSchedules();
	const watches = allWatches();
	const failing = watches.filter(w => w.state.fails >= FAIL_ALERT_AFTER).length;
	const setups = listSetups();
	const maxActive = typeof disk.lanes?.max_active === "number" ? disk.lanes.max_active : laneSlotsNow();
	// The worker guard of the harness that runs dotz: the owner's original orchestrator-guard.ts in that harness's extension
	// folder wins (dotz's port then steps aside); otherwise dotz's port (extension/guard.ts) rides on every OmO and omp process.
	const hx = activeHarness();
	const guardOriginal = hx.ids.filter(i => Object.hasOwn(EXTENSION_DIRS, i)).map(i => join(EXTENSION_DIRS[i](), "orchestrator-guard.ts")).find(f => existsSync(f));
	const guardOn = Boolean(guardOriginal) || hx.ids.some(i => i === "omo" || i === "omp" || i === "agy" || i === "claude");
	const guardShown = guardOriginal ? guardOriginal.replace(homedir(), "~") : hx.ids.some(i => i === "omo" || i === "omp") ? "dotz/extension/guard.ts" : hx.ids.includes("agy") ? "dotz/hub/runtime/agy-deny-hook.ts" : "dotz/hub/runtime/claude-deny-hook.ts";
	// The work guard's rules as this install configures them (config.json guard, extension/guard-config.ts).
	const g = loadGuardConfig(DATA_DIR);
	const expensiveOn = g.ask_before_expensive;
	const expensiveModels = g.expensive_models.join(", ") || c.none;
	const laneOmo = runtimeFor("lane").id === "omo";
	const ompUsed = hx.ids.includes("omp");
	const updatable = ompUsed || hx.ids.includes("omo");
	const tailnet = Boolean(disk.web?.tailscale_https_port);
	const rules = existsSync(paths.rules) ? readFileSync(paths.rules, "utf8") : "";
	const subagents = ["orchestrator", ...laneList.map(l => `lane:${l.name}`)].reduce((n, s) => n + runningSubagents(s), 0);
	const mailState = disk.zele?.enabled === false ? "off" : zeleState() === "missing" ? "missing" : "on";
	const nextSchedule = schedules.map(s => Date.parse(s.at)).filter(Number.isFinite).sort((a, b) => a - b)[0];
	const orchTone: HarnessNode["status"] = ({ idle: "ok", working: "busy", starting: "busy", "rate-limited": "warn", stopped: "err" } as const)[orch.status];

	// -- provider quota (one 2.5 s try; the usage call finishes in the background and the next refresh has it)
	const q = opts.light ? undefined : await Promise.race([quota().catch(() => undefined), new Promise<undefined>(r => setTimeout(() => r(undefined), 2500))]);
	const used = [...new Set([om.model, lm.model, wm.model].map(m => m.split("/")[0]))];
	const limits = (q?.providers ?? []).filter(p => used.includes(p.provider)).flatMap(p => p.limits.filter(l => !l.scope && l.limit && l.remaining != null).map(l => ({ p: p.provider, label: l.label, pct: Math.round((l.remaining! / l.limit!) * 100) })));
	const low = limits.length ? Math.min(...limits.map(l => l.pct)) : undefined;

	const nodes: HarnessNode[] = [
		// ---- inbound
		{
			id: "discord", kind: "channel", group: "flow", label: "Discord", status: !dStat.enabled ? "off" : dStat.connected ? "ok" : "err",
			summary: !dStat.enabled ? c.disabled : dStat.connected ? N.discord.summary.connected(Object.keys(discord.channels.work).length) : N.discord.summary.disconnected,
			desc: N.discord.desc,
			facts: [{ label: c.state, value: !dStat.enabled ? N.discord.state.off : dStat.connected ? N.discord.state.connected : N.discord.state.disconnected(dStat.error?.slice(0, 80) ?? "") }, { label: N.discord.workChannels, value: c.count(Object.keys(discord.channels.work).length) }, { label: N.discord.laneThreads, value: c.count(Object.keys(discord.channels.lanes ?? {}).length) }],
			settings: [ro("discord.token_file", N.discord.token, disk.discord?.token_file ? c.set : c.none, "config.json:discord.token_file"), ro("discord.owner_id", N.discord.owner, disk.discord?.owner_id ? c.set : c.none, "config.json:discord.owner_id"), ro("discord.guild", N.discord.guild, disk.discord?.guild ? c.set : c.none, "config.json:discord.guild")],
		},
		{
			id: "web", kind: "channel", group: "flow", label: N.web.label, status: "ok", summary: N.web.summary(tailnet),
			desc: N.web.desc(HOST, tailnet),
			facts: [{ label: N.web.access, value: N.web.accessValue(tailnet, (disk.web?.allow_logins ?? []).length) }],
			settings: [ro("web.port", N.web.port, String(disk.web?.port ?? DEFAULTS.web_port), "config.json:web.port"), ro("web.tailscale_https_port", N.web.tailscalePort, tailnet ? String(disk.web?.tailscale_https_port) : c.none, "config.json:web.tailscale_https_port"), ro("web.allow_logins", N.web.logins, N.web.loginCount((disk.web?.allow_logins ?? []).length), "config.json:web.allow_logins")],
		},
		{
			id: "terminal", kind: "channel", group: "flow", label: N.terminal.label, status: opts.terminals ? "ok" : "off", summary: opts.terminals ? N.terminal.summary(opts.terminals) : N.terminal.none,
			desc: N.terminal.desc(NAME),
			facts: [{ label: N.terminal.connected, value: c.count(opts.terminals ?? 0) }], settings: [],
		},
		{
			id: "schedule", kind: "channel", group: "flow", label: N.schedule.label, status: "ok",
			summary: schedules.length ? N.schedule.summary(schedules.length, nextSchedule ? N.schedule.next(ago(Math.abs(nextSchedule - Date.now())), nextSchedule > Date.now()) : "") : N.schedule.none,
			desc: N.schedule.desc(MIN_EVERY_MINUTES),
			facts: [{ label: N.schedule.schedules, value: c.count(schedules.length) }, ...(nextSchedule ? [{ label: N.schedule.nextRun, value: stamp(nextSchedule) }] : []), { label: N.schedule.repeating, value: c.count(schedules.filter(s => s.every_minutes).length) }], settings: [],
		},
		{
			id: "watch", kind: "channel", group: "flow", label: N.watch.label, status: failing ? "warn" : watches.length ? "ok" : "off", summary: watches.length ? N.watch.summary(watches.length, failing) : N.watch.none,
			desc: N.watch.desc(FAIL_ALERT_AFTER, dur(failAlertGapMs(1)), dur(failAlertGapMs(2)), dur(failAlertGapMs(3))),
			facts: [{ label: N.watch.watches, value: c.count(watches.length) }, { label: N.watch.setups, value: c.count(setups.length) }, { label: N.watch.failing, value: c.count(failing) }], settings: [S("watch.self_heal")],
		},
		{
			id: "mail", kind: "channel", group: "flow", label: N.mail.label, status: mailState === "on" ? "ok" : "off", summary: mailState === "on" ? N.mail.summary(disk.zele?.poll_sec ?? DEFAULTS.zele_poll_sec, disk.zele?.brief_hour ?? DEFAULTS.zele_brief_hour) : mailState === "off" ? c.disabled : N.mail.missing,
			desc: N.mail.desc,
			facts: [{ label: c.state, value: mailState === "on" ? N.mail.on(dur(NO_ACCOUNT_RETRY_MS)) : mailState === "off" ? c.off : N.mail.missing }],
			settings: [S("zele.enabled"), S("zele.poll_sec"), S("zele.brief_hour")],
		},
		// ---- gateway
		{
			id: "gateway", kind: "gateway", group: "flow", label: N.gateway.label, status: "ok", summary: N.gateway.summary,
			desc: N.gateway.desc(dur(FIRST_AFTER_MS)),
			facts: [{ label: N.gateway.merge, value: N.gateway.mergeValue(disk.gateway?.coalesce_ms ?? DEFAULTS.coalesce_ms, dur(COALESCE_MAX_MS)) }, { label: N.gateway.direct, value: N.gateway.directValue }, { label: N.gateway.route, value: N.gateway.routeValue }, { label: N.gateway.restart, value: N.gateway.restartValue(dur(RESTART_NOTICE_MS)) }],
			settings: [S("gateway.coalesce_ms"), S("gateway.restart_cap_min")],
		},
		// ---- orchestrator
		{
			id: "orchestrator", kind: "orchestrator", group: "flow", label: N.orchestrator.label(NAME), status: orchTone,
			summary: `${mName(om.model)} · ${om.thinking} · ${T.status[orch.status] ?? orch.status}`,
			desc: N.orchestrator.desc(hx.name, TRANSIENT_RETRIES, ORCH_RESTARTS, dur(RESTART_WINDOW_MS)),
			facts: [
				{ label: c.state, value: T.status[orch.status] ?? orch.status },
				{ label: N.orchestrator.context, value: orch.ctx.window ? `${kTokens(orch.ctx.tokens)} / ${kTokens(orch.ctx.window)} (${percentOf(orch.ctx) ?? 0}%)` : orch.ctx.tokens ? kTokens(orch.ctx.tokens) : "-" },
				...(orch.status === "rate-limited" && orch.rateLimitedUntil ? [{ label: N.orchestrator.resumes, value: stamp(orch.rateLimitedUntil) }] : []),
				{ label: N.orchestrator.cache, value: keepaliveSupported() ? N.orchestrator.cacheValue(Math.round(KEEPALIVE_FROM_MS / 60_000), Math.round(KEEPALIVE_TO_MS / 60_000), KEEPALIVE_MAX) : N.orchestrator.cacheNa },
				{ label: N.orchestrator.startPrompt, value: N.orchestrator.startPromptValue },
			],
			settings: [S("orchestrator.model"), S("orchestrator.thinking"), S("orchestrator.rotate_tokens"), S("orchestrator.keep_recent"), S("orchestrator.nightly_fresh"), S("orchestrator.effort_learn")],
		},
		// ---- prompt files
		{ id: "mode", kind: "file", group: "files", anchor: "orchestrator", order: 1, label: N.mode.label, status: existsSync(modeFile()) ? "ok" : "err", summary: N.mode.summary(modeFile().split("/").pop() ?? ""), desc: N.mode.desc, facts: [{ label: N.mode.file, value: modeFile().split("/").pop() ?? "" }, { label: N.mode.language, value: lang() }], settings: [], file: "MODE.md", fileEditable: false },
		{ id: "identity", kind: "file", group: "files", anchor: "orchestrator", order: 2, label: N.identity.label, status: existsSync(IDENTITY_FILE) ? "ok" : "warn", summary: N.identity.summary(NAME, lang()), desc: N.identity.desc, facts: fileFact("identity/IDENTITY.md"), settings: [S("identity.name"), S("identity.language"), S("identity.character"), S("identity.tone")], file: "identity/IDENTITY.md", fileEditable: true },
		{ id: "rules", kind: "file", group: "files", anchor: "orchestrator", order: 3, label: N.rules.label, status: "ok", summary: N.rules.summary(denyLines(rules).length), desc: N.rules.desc, facts: [...fileFact("RULES.md"), { label: N.rules.blocked, value: c.count(denyLines(rules).length) }], settings: [], file: "RULES.md", fileEditable: true },
		{ id: "lessons", kind: "file", group: "files", anchor: "orchestrator", order: 4, label: N.lessons.label, status: "ok", summary: N.lessons.summary, desc: N.lessons.desc, facts: fileFact("LESSONS.md"), settings: [], file: "LESSONS.md", fileEditable: true },
		// ---- lanes
		{
			id: "lanes", kind: "lanes", group: "flow", label: N.lanes.label, status: working ? "busy" : aliveLanes.length ? "ok" : "off",
			summary: aliveLanes.length ? N.lanes.summary(aliveLanes.length, working, maxActive) : N.lanes.none(maxActive),
			desc: N.lanes.desc(RECOVERY_MAX, dur(RECOVERY_WINDOW_MS)),
			facts: [{ label: N.lanes.lanes, value: N.lanes.lanesValue(aliveLanes.length, working) }, ...aliveLanes.slice(0, 8).map(l => ({ label: l.name, value: `${mName(runningPartsFor(runtimeForLane(l).id, l.model).model)} · ${T.status[l.status] ?? l.status}` })), { label: N.lanes.workDir, value: N.lanes.workDirValue }, { label: N.lanes.compaction, value: N.lanes.compactionValue((disk.lanes?.compact_at ?? LANES_COMPACT_AT).toLocaleString(T.locale)) }],
			settings: [S("lanes.model"), S("lanes.thinking"), S("lanes.max_active"), S("lanes.compact_at"), S("lanes.keep_recent")],
		},
		// ---- workers
		{
			id: "workers", kind: "workers", group: "flow", label: N.workers.label, status: subagents ? "busy" : "ok", summary: `${mName(wm.model)} · ${wm.thinking}${subagents ? N.workers.running(subagents) : ""}`,
			desc: N.workers.desc,
			facts: [{ label: N.workers.kinds, value: N.workers.kindsValue(laneOmo) }, { label: N.workers.limit, value: N.workers.limitValue(workerSlotsNow()) }, { label: N.workers.runningFact, value: c.count(subagents) }, { label: N.workers.isolation, value: N.workers.isolationValue(guardOn && g.enabled) }, { label: N.workers.expensive, value: expensiveOn ? N.workers.expensiveValue(expensiveModels) : N.guard.expensiveOff }],
			settings: [S("lanes.worker_model"), S("lanes.worker_effort")],
		},
		// ---- support: around the gateway
		{ id: "outlang", kind: "system", group: "support", anchor: "gateway", order: 1, label: N.outlang.label, status: modeOf(disk) === "off" ? "off" : "ok", summary: modeOf(disk) === "off" ? c.disabled : N.outlang.summary(lang()), desc: N.outlang.desc, facts: [{ label: N.outlang.reference, value: lang() }], settings: [S("output_language.mode"), S("output_language.model"), S("output_language.timeout_s")] },
		{ id: "update", kind: "system", group: "support", anchor: "gateway", order: 2, label: N.update.label, status: !updatable || disk.omp_update?.mode === "off" || disk.omp_update?.at === "off" ? "off" : "ok", summary: !updatable ? N.update.na(hx.name) : disk.omp_update?.mode === "off" ? c.disabled : `${timeOr(disk.omp_update?.at, DEFAULTS.update_at)} · ${N.update[disk.omp_update?.mode === "check" ? "check" : "install"]}`, desc: N.update.desc, facts: [], settings: [S("omp_update.mode"), S("omp_update.at")] },
		{ id: "doctor", kind: "system", group: "support", anchor: "gateway", order: 3, label: N.doctor.label, status: String(disk.doctor_at ?? DEFAULTS.doctor_at) === "off" ? "off" : "ok", summary: String(disk.doctor_at ?? DEFAULTS.doctor_at) === "auto" ? N.doctor.auto : timeOr(disk.doctor_at, DEFAULTS.doctor_at), desc: N.doctor.desc, facts: [], settings: [S("doctor_at"), S("doctor_mode"), S("token_audit_at")] },
		{ id: "reflect", kind: "system", group: "support", anchor: "gateway", order: 4, label: N.reflect.label, status: String(disk.reflect_at ?? DEFAULTS.reflect_at) === "off" ? "off" : "ok", summary: N.reflect.summary(timeOr(disk.reflect_at, DEFAULTS.reflect_at)), desc: N.reflect.desc, facts: [], settings: [S("reflect_at"), S("day_note.enabled"), S("day_note.at"), S("day_note.model")] },
		{ id: "backup", kind: "system", group: "support", anchor: "reflect", order: 1, label: N.backup.label, status: disk.backup?.remote ? "ok" : "off", summary: disk.backup?.remote ? N.backup.remote : N.backup.local, desc: N.backup.desc, facts: [{ label: N.backup.external, value: disk.backup?.remote ? c.set : c.none }], settings: [S("backup.remote", disk.backup?.remote && /\/\/[^/@\s]+@/.test(String(disk.backup.remote)) ? { value: N.backup.credentialed, editable: false, hint: N.backup.credentialedHint } : {})] },
		// ---- support: orchestrator column
		{ id: "providers", kind: "system", group: "support", anchor: "orchestrator", order: 5, label: N.providers.label, status: low === undefined ? "ok" : low <= 10 ? "err" : low <= 30 ? "warn" : "ok", summary: N.providers.summary(used.length, low), desc: N.providers.desc(BUDGET_WINDOW_HOURS, BUDGET_MARGIN, DEFAULT_EST), facts: [{ label: N.providers.used, value: used.join(", ") }, ...limits.slice(0, 6).map(l => ({ label: `${l.p} ${l.label}`, value: N.providers.remaining(l.pct) }))], settings: [] },
		// ---- support: lanes column
		{ id: "hygiene", kind: "system", group: "support", anchor: "lanes", order: 1, label: N.hygiene.label, status: String(disk.lanes?.nightly_at ?? DEFAULTS.nightly_at) === "off" ? "off" : "ok", summary: N.hygiene.summary(timeOr(disk.lanes?.nightly_at, DEFAULTS.nightly_at)), desc: N.hygiene.desc(dur(WORKTREE_EVERY_MS)), facts: [], settings: [S("lanes.nightly_at"), S("lanes.nightly_compact_at"), S("lanes.rotate_mb")] },
		{ id: "memguard", kind: "system", group: "support", anchor: "lanes", order: 2, label: N.memguard.label, status: (disk.lanes?.max_rss_gb ?? DEFAULTS.max_rss_gb) === 0 ? "off" : "ok", summary: (disk.lanes?.max_rss_gb ?? DEFAULTS.max_rss_gb) === 0 ? c.disabled : N.memguard.summary(disk.lanes?.max_rss_gb ?? DEFAULTS.max_rss_gb), desc: N.memguard.desc(dur(MEM_CHECK_MS), MEM_RESTARTS, dur(MEM_WINDOW_MS)), facts: [], settings: [S("lanes.max_rss_gb")] },
		// ---- support: workers column
		{
			id: "guard", kind: "system", group: "support", anchor: "workers", order: 1, label: N.guard.label(hx.name), status: guardOn ? "ok" : "warn", summary: guardOn ? N.guard.summary : N.guard.missing,
			desc: N.guard.desc(hx.name, guardShown),
			facts: [
				{ label: c.state, value: guardOn ? N.guard.installed : N.guard.notInstalled },
				{ label: N.guard.briefing, value: N.guard.briefingValue(g.max_brief_chars, g.max_fence_lines, g.worker_answer_chars) },
				{ label: N.guard.patch, value: N.guard.patchValue },
				{ label: N.guard.budget, value: g.budget_gate ? N.guard.budgetValue(BUDGET_WINDOW_HOURS, g.budget_margin_percent) : N.guard.budgetOff },
				{ label: N.guard.expensive, value: expensiveOn ? N.guard.expensiveValue(expensiveModels) : N.guard.expensiveOff },
				{ label: N.guard.external, value: N.guard.externalValue },
				{ label: N.guard.context, value: N.guard.contextValue(SUB_COMPACT_WRAP_UP, SUB_COMPACT_STOP) },
				{ label: N.guard.blocked, value: c.count(denyLines(rules).length) },
			], settings: [],
		},
	];
	const edges: HarnessEdge[] = [
		{ from: "discord", to: "gateway", label: E.discord },
		{ from: "web", to: "gateway", label: E.web },
		{ from: "terminal", to: "gateway", label: E.terminal },
		{ from: "schedule", to: "gateway", label: E.schedule },
		{ from: "watch", to: "gateway", label: E.watch },
		{ from: "mail", to: "gateway", label: E.mail },
		{ from: "gateway", to: "orchestrator", label: E.batch },
		{ from: "orchestrator", to: "lanes", label: E.delegate },
		{ from: "lanes", to: "workers", label: E.parallel },
		{ from: "mode", to: "orchestrator", label: E.mode },
		{ from: "identity", to: "orchestrator", label: E.identity },
		{ from: "rules", to: "orchestrator", label: E.rules },
		{ from: "rules", to: "lanes", label: E.rulesLanes },
		{ from: "lessons", to: "orchestrator", label: E.lessons },
		{ from: "reflect", to: "lessons", label: E.lessonsWrite },
		{ from: "reflect", to: "backup", label: E.snapshot },
		{ from: "reflect", to: "orchestrator", label: E.review },
		{ from: "outlang", to: "gateway", label: E.outlang },
		{ from: "update", to: "gateway", label: E.update },
		{ from: "doctor", to: "gateway", label: E.doctor },
		{ from: "providers", to: "orchestrator", label: E.providers },
		{ from: "providers", to: "lanes", label: E.budget },
		{ from: "hygiene", to: "lanes", label: E.hygiene },
		{ from: "memguard", to: "lanes", label: E.memguard },
		{ from: "memguard", to: "orchestrator", label: E.memguard },
		{ from: "guard", to: "workers", label: E.guard },
	];
	const originView = uiOriginView();
	if (originView) markOrigin(nodes, Boolean(guardOriginal));
	const gateway = nodes.find(n => n.id === "gateway")!, orchestrator = nodes.find(n => n.id === "orchestrator")!;
	const projects = harnessProjects({ disk, mName, gateway, orchestrator });
	return { generated: new Date().toISOString(), name: NAME, nodes, edges, projects, ...(originView ? { origin_view: true, data_dir: DATA_DIR.startsWith(`${homedir()}/`) ? `~${DATA_DIR.slice(homedir().length)}` : DATA_DIR } : {}) };
}
