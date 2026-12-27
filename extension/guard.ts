// Worker guard (ported from the owner's orchestrator-guard extension): enforces the worker-brief rules on the main
// agent's task/wait/read calls. Blocks briefs without a done-condition or with pasted contents, appends the answer/context
// budget to every brief, and trims oversized worker outputs in every message sent to the provider (wait results and
// auto-delivered results alike; persisted history keeps the full text).
// In workers: drops the 1h cache TTL so worker prefixes use the 5-minute cache (1.25x write instead of 2x; workers
// re-read within 5 minutes). Context blow-up: the first worker compaction steers it to wrap up; the second blocks every
// further tool call so it must hand back partial findings. External-impact commands (push, PR, publish, deploy, ssh,
// outbound writes) are blocked in workers and handed back: the orchestrator judges and runs them.
// Review before apply: parallel writing workers (two or more in a call) are forced isolated, a lone one runs in place (task.isolation.apply=false keeps their <id>.patch; on OmO each
// parallel writer gets isolated + apply:false + merge:"patch", which keeps root.patch), and the orchestrator's `git apply <patch>`
// (in bash, or in an OmO eval cell) is blocked until that patch file has been read in this session.
// Budget gate: a task call is blocked when the Anthropic 5h quota is too low for the requested workers (the job is assumed
// to use `budget_default_estimate_percent` of the 5h window, or the "Estimate: N%" line of the brief), until the user runs
// /budget-ok. Silent when omp has no Anthropic usage data.
// Expensive-model gate (personal, off unless `guard.ask_before_expensive` is true): task workers on a model matching
// `guard.expensive_models` are blocked, and such a main session is flagged, unless the owner asked (/fable-ok, or
// DOTZ_OWNER_ASKED_FABLE=1 set by the dotz gateway for owner_asked_for_fable lanes).
// State: spawned workers, results, and unapplied patches are kept per project under
// ~/.omp/agent/orchestrator-state (ORCH_GUARD_STATE_DIR overrides) and re-injected after compaction or a new session.
// Workers that finished or whose patch was applied (reverse check, a named `git [-C dir] apply`, or the 30-day git-log
// fallback) leave a tombstone in `settled` for 30 days so old task-result blocks in the history do not resurrect them.
// /compact-switch compacts on the current model (its cache is still warm) before changing models.
// Config: `guard` in <DOTZ_DIR>/config.json (extension/guard-config.ts). When the owner's original orchestrator-guard.ts
// is installed in the agent directory, installGuard() leaves every hook to it and logs once.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { writeAtomic } from "../firstrun/atomic.ts";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { broadSearchProblem, expandShellVars, shellText } from "./guard-shell.ts";
import { swapExpensiveModels, workerPin } from "./guard-expensive.ts";
export { shellText };
import { callRules, expandCellVars, OMO_PROJECTS, readPaths, workerTrail } from "./guard-notes.ts";
import { dataDir, expensiveMatch, type GuardConfig, GUARD_DEFAULTS, installedOriginal, isMain, loadGuardConfig, loadLookupModel, logOnce, omoProviderName, payloadHolding, stateDir, statePath as stateFile, SUB_COMPACT_STOP, SUB_COMPACT_WRAP_UP } from "./guard-config.ts";
import { debug } from "./guard-debug.ts";
import { BUDGET_MARKER, budgetLine as briefBudgetLine, checkOmoTaskInput as briefCheckOmoTask, checkTaskInput as briefCheckTask, checkoutRoots, gitTop, isOmoTaskInput, livePin, LOOKUP_PIN, ownWorkerPin, pinOmoTaskModel, shouldIsolate, addProjectFooter } from "./guard-brief.ts";
export { addProjectFooter, FOLDER_RULES_MARKER, isNonCodingMissionBrief, livePin, LOOKUP_PIN, NON_CODING_MARKER, nonCodingMissionFooter, ownWorkerPin, pinOmoTaskModel, PROJECT_MARKER, projectFooter, relativizeRoots, shouldIsolate } from "./guard-brief.ts";
import { applyDirsOf, GIT_APPLY, GIT_APPLY_NAMED, GIT_APPLY_RE, patchIsApplied, patchLanded } from "./guard-patches.ts";
import { createLongGuard, deletionBlock } from "./guard-long.ts";
import { OUTBOUND_ZELE_MUTATION_RE } from "./guard-net.ts";
import { createRepeatGuard, type RepeatCtx, type RepeatEvent } from "./guard-repeat.ts";
import { dotzCallBlock, installDotzGate, installDotzRules, netSessionBlock, subagentCallBlock, type WorkerRunning } from "./guard-dotz.ts";
import { assignRoutes, readRoutes, sessionFileOf } from "./worker-route.ts";
import { evalSpawnBlock, reviveBrief } from "./guard-spawn.ts";
export { codeLockReason, laneMergeBlock, netSessionBlock, projectWriteBlock, quickChatBlock, settingsConvBlock, sharedWriteBlock } from "./guard-dotz.ts";
export type { WorkerRunning } from "./guard-dotz.ts";

// Active configuration: the defaults until installGuard() loads <DOTZ_DIR>/config.json. The exported checks take their
// limits as a parameter that defaults to it, so tests pass their own.
let G: GuardConfig = GUARD_DEFAULTS;
// The host `pi` object, for the agent directory the state files live under.
let host: unknown;
// The pin of explore and librarian: the configured lookup model in OmO's provider names, read once when the guard installs, not per task call.
let lookupPin = LOOKUP_PIN;
const WRAP_UP_STEER = "[orchestrator-guard] Your context was just compacted: this assignment is larger than one worker should hold. Finish only the step in progress, then return your final answer now: what is done (with changed paths), what remains, and how you verified. Do not start new steps.";
const STOP_REASON = "[orchestrator-guard] Context compacted twice: tools are disabled for this worker. Write your final answer now with partial findings: done (changed paths), remaining work, verification state.";
const EXTERNAL_COMMANDS: [RegExp, string][] = [
	[/\bgit\s+push\b/, "git push"],
	[/\bgh\s+(pr|release|issue|repo)\s+(create|merge|edit|close|comment|delete|reopen)\b/, "gh write"],
	[/\bgh\s+api\b[^|;&]*(-X|--method)\s*(POST|PUT|PATCH|DELETE)\b/i, "gh api write"],
	[/\b(npm|bun|pnpm|yarn)\s+publish\b/, "package publish"],
	[/\bwrangler\b[^|;&]*\b(deploy|publish)\b/, "wrangler deploy"],
	[/\bcurl\b(?![^|;&]*(localhost|127\.0\.0\.1))[^|;&]*(-X\s*(POST|PUT|PATCH|DELETE)\b|--data\b|\s-d\s|--form\b|-F\s)/i, "outbound HTTP write"],
	[/\b(ssh|scp|rsync)\s+(?!-V\b)[^|;&]*\S+:/, "remote host"],
	[/\bssh\s+(-\S+\s+)*[A-Za-z0-9._-]+(\s|$)/, "remote host"],
	[OUTBOUND_ZELE_MUTATION_RE, "outbound mail/calendar mutation"],
];

// `extra`: the owner's own patterns (`guard.external_commands`), regex sources matched case-insensitively.
export function externalAction(command: string, extra: readonly string[] = G.external_commands): string | undefined {
	const builtin = EXTERNAL_COMMANDS.find(([pattern]) => pattern.test(command))?.[1];
	if (builtin) return builtin;
	for (const source of extra) {
		try {
			if (new RegExp(source, "i").test(command)) return `configured pattern ${source}`;
		} catch {
			continue;
		}
	}
	return undefined;
}

// Per-job estimate in a brief: "Estimate: N%" = share of the 5h window the worker is expected to use (absent -> budget_default_estimate_percent).
const ESTIMATE_RE = /^\s*Estimate:\s*(\d+(?:\.\d+)?)\s*%?/im;
const ISOLATION_FAILED = /isolation_unavailable|Isolated subagent execution could not be prepared/;
const USAGE_CACHE_MS = 120_000;
const STATE_MAX_AGE_MS = 7 * 24 * 3600_000;
const RUNNING_MAX_AGE_MS = 6 * 3600_000; // a worker "running" for longer is a stale row, not a reason to refuse sleep
const SETTLED_MAX_AGE_MS = 30 * 24 * 3600_000;
const OMP_BIN = /(^|\/)(bun|node)$/.test(process.execPath) ? "omp" : process.execPath;

export const budgetLine = (g: GuardConfig = G) => briefBudgetLine(g);
export const checkTaskInput = (input: any, isolate = true, roots: string[] = [], g: GuardConfig = G) => briefCheckTask(input, isolate, roots, g);
export const checkOmoTaskInput = (input: any, isolate = true, roots: string[] = [], g: GuardConfig = G) => briefCheckOmoTask(input, isolate, roots, g);

type TaskInput = { context?: unknown; model?: unknown; tasks?: { task?: unknown; model?: unknown }[] };

export function estimateFrom(input: TaskInput | undefined, g: GuardConfig = G): number {
	const pick = (text: unknown) => {
		const found = ESTIMATE_RE.exec(typeof text === "string" ? text : "")?.[1];
		return found === undefined ? undefined : Number(found);
	};
	const own = (Array.isArray(input?.tasks) ? input.tasks : []).map(item => pick(item?.task)).filter((n): n is number => n !== undefined);
	const total = own.length ? own.reduce((a, b) => a + b, 0) : pick(input?.context);
	return total === undefined ? g.budget_default_estimate_percent : Math.min(total, 100);
}

export function expensiveModel(value: unknown, g: GuardConfig = G): string | undefined {
	return expensiveMatch(value, g);
}

// The worker model a task call asks for in its own arguments (a `model` on the call or on an item). Models that come from
// modelRoles / agentModelOverrides are caught at dispatch by the before_subagent_spawn hook.
export function expensiveTaskModel(input: TaskInput | undefined, g: GuardConfig = G): string | undefined {
	for (const holder of [input, ...(Array.isArray(input?.tasks) ? input.tasks : [])]) {
		const found = expensiveModel(holder?.model, g);
		if (found) return found;
	}
	return undefined;
}

export function trimWaitOutput(text: string, g: GuardConfig = G): string {
	return text.replace(
		/(<task-result\b[^>]*\bid="([^"]+)"[^>]*>\s*<output>\n?)([\s\S]*?)(\n?<\/output>)/g,
		(whole, open: string, id: string, body: string, close: string) =>
			body.length <= g.max_output_chars
				? whole
				: `${open}${body.slice(0, g.max_output_chars)}\n[orchestrator-guard: output trimmed from ${body.length} chars; full text at history://${id}]${close}`,
	);
}

export function dropLongTtl(value: any): number {
	if (Array.isArray(value)) return value.reduce((n, item) => n + dropLongTtl(item), 0);
	if (!value || typeof value !== "object") return 0;
	let dropped = 0;
	const cache = value.cache_control;
	if (cache && typeof cache === "object" && cache.ttl === "1h") {
		delete cache.ttl;
		dropped++;
	}
	for (const key of Object.keys(value)) if (key !== "cache_control") dropped += dropLongTtl(value[key]);
	return dropped;
}

type Limit = { id: string; window?: { resetsAt?: number }; amount?: { remaining?: number } };
type WorkerState = { brief: string; spawnedAt: number; status: string; patch?: string; applied?: boolean };
type ProjectState = { cwd: string; lane?: string; workers: Record<string, WorkerState>; settled?: Record<string, number> };

let usageCache: { at: number; limits: Limit[] } | undefined;

function anthropicLimits(): Promise<Limit[] | undefined> {
	if (usageCache && Date.now() - usageCache.at < USAGE_CACHE_MS) return Promise.resolve(usageCache.limits);
	const { promise, resolve } = Promise.withResolvers<Limit[] | undefined>();
	execFile(OMP_BIN, ["usage", "--json", "-p", "anthropic"], { timeout: 15_000 }, (error, stdout) => {
		if (error) {
			debug({ phase: "usage-error", message: String(error) });
			return resolve(undefined);
		}
		try {
			const limits: Limit[] = JSON.parse(stdout).reports?.find((r: any) => r.provider === "anthropic")?.limits ?? [];
			usageCache = { at: Date.now(), limits };
			resolve(limits);
		} catch (parseError) {
			debug({ phase: "usage-parse-error", message: String(parseError) });
			resolve(undefined);
		}
	});
	return promise;
}

export function budgetProblem(limits: Limit[], workers: number, est = G.budget_default_estimate_percent, margin = G.budget_margin_percent): string | undefined {
	const clock = (ms?: number) => (ms ? new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "?");
	const five = limits.find(l => l.id === "anthropic:5h");
	const week = limits.find(l => l.id === "anthropic:7d");
	if (typeof five?.amount?.remaining !== "number" || five.amount.remaining - est >= margin) return undefined;
	const weekNote = typeof week?.amount?.remaining === "number" ? `; 7d window ${week.amount.remaining}% left (info only)` : "";
	return `5h window ${five.amount.remaining}% left; this fan-out (${workers} worker(s)) is assumed to use ~${est}%, leaving under ${margin}% (resets ${clock(five.window?.resetsAt)})${weekNote}; add an "Estimate: N%" line to the brief if it is smaller`;
}

function contextTokens(ctx: any): number {
	const usage = ctx?.getContextUsage?.();
	return Number(usage?.tokens ?? usage?.usedTokens ?? usage?.contextTokens ?? 0) || 0;
}

// Worker state is per project folder and, for dotz lanes (several omp sessions in one folder), per lane, so one lane's
// workers are never reported in another lane's channel. A conversation's own session (DOTZ_CONV) shares the data dir with
// the main one, so it keys its state the same way.
export const stateOwner = (): string | undefined => process.env.DOTZ_LANE || process.env.DOTZ_CONV || undefined;

function statePath(cwd: string, lane?: string): string {
	return stateFile(stateDir(host), cwd, lane);
}

function quarantineCorrupt(file: string, error: unknown): void {
	debug({ phase: "state-corrupt", file, message: String(error) });
	try {
		renameSync(file, `${file}.corrupt-${Date.now()}`);
	} catch (renameErr) {
		debug({ phase: "state-quarantine-error", file, message: String(renameErr) });
	}
}

function loadState(cwd: string): ProjectState {
	const lane = stateOwner();
	const file = statePath(cwd, lane);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") debug({ phase: "state-read-error", file, message: String(error) });
		return { cwd, lane, workers: {} };
	}
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("worker state is not a JSON object");
		const workers = parsed.workers && typeof parsed.workers === "object" && !Array.isArray(parsed.workers) ? parsed.workers : {};
		return { ...parsed, cwd, lane, workers };
	} catch (error) {
		quarantineCorrupt(file, error);
		return { cwd, lane, workers: {} };
	}
}

function saveState(state: ProjectState): void {
	const now = Date.now();
	const cutoff = now - STATE_MAX_AGE_MS;
	for (const [id, worker] of Object.entries(state.workers)) {
		const finished = worker.status !== "running" && (!worker.patch || worker.applied);
		if (finished || worker.spawnedAt < cutoff) {
			delete state.workers[id];
			if (worker.status !== "lost") (state.settled ??= {})[id] = now;
		}
	}
	const file = statePath(state.cwd, state.lane);
	try {
		const onDisk: ProjectState = JSON.parse(readFileSync(file, "utf8"));
		if (onDisk && typeof onDisk === "object" && !Array.isArray(onDisk)) {
			for (const [id, at] of Object.entries(onDisk.settled ?? {})) if (!state.workers[id]) (state.settled ??= {})[id] ??= at;
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			if (error instanceof SyntaxError) quarantineCorrupt(file, error);
			else debug({ phase: "state-merge-error", file, message: String(error) });
		}
	}
	if (state.settled) {
		for (const [id, at] of Object.entries(state.settled)) if (at < now - SETTLED_MAX_AGE_MS) delete state.settled[id];
	}
	try {
		mkdirSync(stateDir(host), { recursive: true });
		writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`);
	} catch (error) {
		debug({ phase: "state-save-error", file, message: String(error) });
	}
}

export function stateSummary(state: ProjectState, previousSession: boolean, projects = OMO_PROJECTS): string | undefined {
	const lines = Object.entries(state.workers).map(([id, w]) => {
		if (w.status === "running" && !previousSession) return `- ${id}: still running - ${w.brief}`;
		if (w.status === "lost" || w.status === "running")
			return `- ${id}: ${w.status === "lost" ? "lost" : "was running when the previous omp session ended (its process is gone; a message cannot continue it)"} - ${w.brief}\n  ${workerTrail(id, projects)}`;
		if (w.patch && !w.applied)
			return `- ${id}: ${w.status}, patch NOT applied: ${w.patch}${existsSync(w.patch) ? "" : " (file missing)"} - ${w.brief}`;
		return `- ${id}: ${w.status} - ${w.brief}`;
	});
	return lines.length ? `[orchestrator-guard] Open worker state for this project (${state.cwd}):\n${lines.join("\n")}` : undefined;
}

function keepPatch(cwd: string, id: string, captured: string): string {
	const dir = join(stateDir(host), "patches", createHash("sha1").update(cwd).digest("hex").slice(0, 16));
	const kept = join(dir, `${id}.patch`);
	if (existsSync(kept)) return kept;
	try {
		mkdirSync(dir, { recursive: true });
		copyFileSync(captured, kept);
		return kept;
	} catch (error) {
		debug({ phase: "patch-keep-error", captured, message: String(error) });
		return captured;
	}
}

function briefLabel(task: unknown): string {
	return String(task ?? "")
		.split("\n")
		.filter(line => line.trim() && !/^\s*#/.test(line) && !line.includes(BUDGET_MARKER))
		.join(" ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 160);
}

// Settles known workers from any tool result: `<task-result id status>` blocks (task, wait, read of agent://) and the
// `### <id> [<agent>] — <status>` headers of job listings, which is the only record of a worker cancelled through
// proc://<id>/kill. Unknown ids are only created from task-result blocks, and never for a tombstoned id (`state.settled`):
// a worker that finished is deleted from the state, and its old task-result block in the history must not resurrect it.
export function settleFromText(state: ProjectState, text: string): boolean {
	let changed = false;
	for (const match of text.matchAll(/<task-result\b[^>]*\bid="([^"]+)"[^>]*\bstatus="([^"]+)"[^>]*>([\s\S]*?)<\/task-result>/g)) {
		const [, id, status, body] = match;
		const worker = state.workers[id] ?? (state.settled?.[id] ? undefined : (state.workers[id] = { brief: "(spawned before tracking)", spawnedAt: Date.now(), status: "running" }));
		if (!worker) continue;
		const captured = body.match(/changes captured at `([^`]+\.patch)`/)?.[1];
		const patch = captured && !worker.patch ? keepPatch(state.cwd, id, captured) : undefined;
		if (worker.status !== status || (patch && worker.patch !== patch)) {
			worker.status = status;
			if (patch) worker.patch = patch;
			changed = true;
		}
	}
	// OmO: "task completion name:<n> id:<st_…> … status:<s> …", then result lines and, for an isolated worker,
	// "isolation: <kind> via <backend> -> <root.patch>" (kind "retained" = apply:false, nothing merged).
	for (const match of text.matchAll(/^task completion(?: \([^)]*\))? .*?\bid:(st_\w+)\b.*?\bstatus:(\w+)[^\n]*((?:\n(?!task completion)[^\n]*)*)/gm)) {
		const [, id, status, rest] = match;
		const worker = state.workers[id] ?? (state.settled?.[id] ? undefined : (state.workers[id] = { brief: "(spawned before tracking)", spawnedAt: Date.now(), status: "running" }));
		if (!worker) continue;
		const isolation = /^isolation: ([\w-]+) via \S+ -> (\S+\.patch)\s*$/m.exec(rest);
		const patch = isolation && isolation[1] === "retained" && !worker.patch ? keepPatch(state.cwd, id, isolation[2]) : undefined;
		if (worker.status !== status || (patch && worker.patch !== patch)) {
			worker.status = status;
			if (patch) worker.patch = patch;
			changed = true;
		}
	}
	for (const [, id, status] of text.matchAll(/^###\s+(\S+)\s+\[[^\]]+\]\s+[—-]\s+(cancelled|completed|failed|aborted)\b/gm)) {
		const worker = state.workers[id];
		if (worker?.status === "running") {
			worker.status = status;
			changed = true;
		}
	}
	return changed;
}

function stripEffort(pi: { on(name: string, handler: (event: RepeatEvent) => unknown): unknown }): WorkerRunning {
	pi.on("tool_call", event => {
		const net = netSessionBlock(String(event?.toolName ?? ""), event?.input);
		if (net) return { block: true, reason: net };
		return event?.toolName === "task" ? { input: assignRoutes(event.input, undefined) } : undefined;
	});
	return () => false;
}

function installNetOnly(pi: { on(name: string, handler: (event: RepeatEvent) => unknown): unknown }): void {
	pi.on("tool_call", event => {
		const net = netSessionBlock(String(event?.toolName ?? ""), event?.input);
		return net ? { block: true, reason: net } : undefined;
	});
}

function hasOrchState(ctx: any): boolean {
	const sm = ctx?.sessionManager;
	const entries: unknown = sm?.getBranch?.() ?? sm?.getEntries?.();
	if (Array.isArray(entries)) {
		let from = 0;
		for (let i = entries.length - 1; i >= 0; i--) {
			if ((entries[i] as { type?: string } | undefined)?.type === "compaction") {
				from = i + 1;
				break;
			}
		}
		return entries.slice(from).some((e: any) => e?.customType === "orchestrator-state" || e?.message?.customType === "orchestrator-state");
	}
	const file = sm?.getSessionFile?.();
	if (typeof file === "string" && file && existsSync(file)) {
		try {
			const raw = readFileSync(file, "utf8");
			const lastCompact = raw.lastIndexOf('"type":"compaction"');
			const tail = lastCompact >= 0 ? raw.slice(lastCompact) : raw;
			return tail.includes('"customType":"orchestrator-state"');
		} catch (error) {
			debug({ phase: "session-read-error", file, message: String(error) });
		}
	}
	return false;
}

function registerCompactSwitch(pi: any, config: GuardConfig): void {
	pi.registerCommand("compact-switch", {
		description: "Compact on the current model first (its cache is still warm), then switch: /compact-switch provider/model[:thinking]",
		handler: async (args: unknown, ctx: any) => {
			const selector = String(args ?? "").trim();
			const parts = selector.match(/^([^/\s]+)\/([^:\s]+)(?::(\w+))?$/);
			debug({ phase: "switch-start", selector, parsed: Boolean(parts), tokens: contextTokens(ctx), usage: ctx?.getContextUsage?.() });
			if (!parts) return ctx.ui.notify("usage: /compact-switch provider/model[:thinking], e.g. /compact-switch anthropic/claude-opus-5-5:medium", "warning");
			const model = ctx.modelRegistry?.find(parts[1], parts[2]);
			if (!model) return ctx.ui.notify(`orchestrator-guard: model ${parts[1]}/${parts[2]} not found`, "warning");
			const tokens = contextTokens(ctx);
			try {
				if (tokens >= config.switch_compact_min_tokens) {
					try {
						await ctx.compact({ suppressContinuation: true });
					} catch (error) {
						if (!/Nothing to compact|NoOp/i.test(`${(error as Error)?.name} ${(error as Error)?.message}`)) throw error;
						debug({ phase: "switch-compact-noop" });
					}
				}
				if (!(await pi.setModel(model))) return ctx.ui.notify(`orchestrator-guard: could not switch to ${selector}`, "warning");
				if (parts[3]) pi.setThinkingLevel(parts[3]);
				debug({ phase: "switch", selector, tokensBefore: tokens, tokensAfter: contextTokens(ctx) });
				ctx.ui.notify(`orchestrator-guard: switched to ${selector} (context ${Math.round(tokens / 1000)}K -> ${Math.round(contextTokens(ctx) / 1000)}K)`, "info");
			} catch (error) {
				debug({ phase: "switch-error", message: String(error) });
				ctx.ui.notify(`orchestrator-guard: switch aborted, model unchanged (${error instanceof Error ? error.message : String(error)})`, "warning");
			}
		},
	});
}

export function installGuard(pi: any, config: GuardConfig = loadGuardConfig()): WorkerRunning {
	if (!config.enabled) return stripEffort(pi);
	const installed = config.defer_to_installed ? installedOriginal(pi, "orchestrator-guard") : undefined;
	if (installed) {
		const payload = payloadHolding("orchestrator-guard");
		logOnce(pi, "guard-deferred", payload
			? `dotz guard: ${installed} is loaded with the coding harness, so dotz's copy of the worker guard keeps only the rules that harness lacks (lane merge, shared owner files, eval-started workers, usage-limit stop line, expensive-model gate). Set guard.defer_to_installed to false in <DOTZ_DIR>/config.json to run all of it.`
			: `dotz guard: ${installed} is installed, so dotz's copy of the worker guard stays off (every hook would run twice). Set guard.defer_to_installed to false in <DOTZ_DIR>/config.json to run it anyway.`);
		if (payload) return installDotzRules(pi, config, payload);
		if (process.env.DOTZ_NET_SESSION === "1") installNetOnly(pi);
		return () => false;
	}
	G = config;
	host = pi; lookupPin = omoProviderName(loadLookupModel(dataDir(), m => logOnce(pi, "lookup-model", m)));
	let state: ProjectState | undefined;
	let budgetOkUntil = 0;
	const overrideMs = config.override_minutes * 60_000;
	const projectState = (ctx: any) => (state ??= loadState(String(ctx?.cwd ?? process.cwd())));
	const refreshApplied = (current: ProjectState, extraDirs: string[] = [], history = false): boolean => {
		let changed = false;
		const dirs = [...new Set([...extraDirs, current.cwd])];
		const cache = new Map<string, string[]>();
		for (const worker of Object.values(current.workers)) {
			if (!worker.patch || worker.applied || !existsSync(worker.patch)) continue;
			if (patchIsApplied(dirs, worker.patch, cache) || (history && patchLanded(dirs, worker.patch))) {
				worker.applied = true;
				changed = true;
			}
		}
		return changed;
	};
	const injectState = (ctx: any, previousSession: boolean) => {
		const current = projectState(ctx);
		if (refreshApplied(current, [], true)) saveState(current);
		const state = stateSummary(current, previousSession);
		const rules = previousSession && hasOrchState(ctx) ? "" : callRules(config);
		const summary = [rules, state].filter(Boolean).join("\n");
		debug({ phase: "state-inject", previousSession, summary });
		if (summary) pi.sendMessage({ customType: "orchestrator-state", content: summary, display: Boolean(state) }, { deliverAs: "nextTurn" });
		if (previousSession) {
			let lost = false;
			for (const worker of Object.values(current.workers)) {
				if (worker.status === "running") lost = Boolean((worker.status = "lost"));
			}
			if (lost) saveState(current);
		}
	};

	pi.on("session_start", (_event: any, ctx: any) => {
		if (!isMain(ctx)) return;
		state = undefined;
		injectState(ctx, true);
	});

	const repeat = createRepeatGuard(config);
	const isolationUnavailable = new Set<string>();

	pi.on("tool_result", (event: any, ctx: any) => {
		repeat.record(event, ctx);
		if (!isMain(ctx)) return;
		const current = projectState(ctx);
		const text = (event.content ?? []).map((b: { text?: string }) => b?.text ?? "").join("\n");
		// A `git apply` that went in (or a --3way apply whose conflicts are then resolved by hand) settles the patches it
		// names at once; the reverse check below cannot recognise a patch that was edited while it was merged. Variables
		// (`P=x.patch; git apply $P`) are expanded first, and `git -C <dir> apply` counts like plain `git apply`.
		const command = expandShellVars(shellText(event.input));
		const shell = event.toolName === "bash" || event.toolName === "eval";
		if (shell && GIT_APPLY_RE.test(command) && (!event.isError || /--3way/.test(command) && /with conflicts/i.test(text))) {
			const named = [...command.matchAll(GIT_APPLY_NAMED)].map(m => basename(m[1].replace(/^['"]|['"]$/g, "")));
			let marked = false;
			for (const worker of Object.values(current.workers)) {
				if (worker.patch && !worker.applied && named.includes(basename(worker.patch))) marked = worker.applied = true;
			}
			if (marked) saveState(current);
		}
		if ((event.toolName === "task" || event.toolName === "wait") && ISOLATION_FAILED.test(text)) isolationUnavailable.add(current.cwd);
		if (event?.isError) return;
		if (event.toolName === "task") {
			const fromDetails = (event.details?.progress ?? []).map((p: { id?: string; agentId?: string }) => p?.id ?? p?.agentId).filter(Boolean);
			// OmO: details.task_id (one worker) or task_id fields of a batch's details; "Started task … (st_…, running)" in the text.
			const omo = [...new Set([...JSON.stringify(event.details ?? {}).matchAll(/"task_id":"(st_\w+)"/g), ...text.matchAll(/\((st_\w+), running\)/g)].map(m => m[1]))];
			const ids: string[] = fromDetails.length
				? fromDetails
				: omo.length
					? omo
					: [...new Set([...text.matchAll(/Spawned agent `([^`]+)`/g), ...text.matchAll(/^\s*- `([^`]+)` \(job `[^`]+`\)/gm)].map(m => m[1]))];
			const items: { task?: string; prompt?: string }[] = Array.isArray(event.input?.tasks) ? event.input.tasks : [event.input ?? {}];
			ids.forEach((id, i) => {
				if (current.settled) delete current.settled[id];
				current.workers[id] ??= { brief: briefLabel(items[i]?.task ?? items[i]?.prompt), spawnedAt: Date.now(), status: "running" };
			});
			debug({ phase: "state-spawn", ids });
		}
		if (settleFromText(current, text) || event.toolName === "task") saveState(current);
		if (shell && GIT_APPLY_RE.test(command) && refreshApplied(current, applyDirsOf(command, resolve(current.cwd, String(event.input?.cwd ?? ""))))) {
			debug({ phase: "state-applied" });
			saveState(current);
		}
	});

	const longGuard = createLongGuard(pi); // after the first tool_result handler above: tests address it by index

	if (config.budget_gate) {
		pi.registerCommand("budget-ok", {
			description: `Allow worker spawns for ${config.override_minutes} minutes despite a low Anthropic quota (guard budget gate).`,
			handler: async (_args: unknown, ctx: any) => {
				budgetOkUntil = Date.now() + overrideMs;
				ctx.ui.notify(`orchestrator-guard: worker spawns allowed for ${config.override_minutes} minutes despite low quota.`, "info");
			},
		});
	}

	const gate = installDotzGate(pi, config);
	registerCompactSwitch(pi, config);
	const reviewedPatches = new Set<string>(), cellVars = new Map<string, string>();
	let compactions = 0;

	pi.on("session_compact", (_event: any, ctx: any) => {
		if (isMain(ctx)) return injectState(ctx, false);
		if (ctx?.agent?.kind !== "sub") return;
		compactions++;
		debug({ phase: "sub-compact", agent: ctx.agent.id, compactions });
		if (compactions === SUB_COMPACT_WRAP_UP) pi.sendUserMessage(WRAP_UP_STEER, { deliverAs: "steer" });
		else if (compactions === SUB_COMPACT_STOP) pi.sendUserMessage(STOP_REASON, { deliverAs: "steer" });
	});

	pi.on("before_provider_request", (event: any, ctx: any) => {
		gate.flag(event, ctx);
		if (ctx?.agent?.kind !== "sub" || !event?.payload) return;
		const payload = structuredClone(event.payload);
		const dropped = dropLongTtl(payload);
		debug({ phase: "sub-cache", agent: ctx.agent.id, dropped });
		return dropped ? payload : undefined;
	});

	const guardToolCall = async (event: any, ctx: any): Promise<any> => {
		const tool = String(event?.toolName ?? "");
		const net = netSessionBlock(tool, event?.input);
		if (net) return { block: true, reason: net };
		if (ctx?.agent?.kind === "sub" && compactions >= SUB_COMPACT_STOP) {
			debug({ phase: "sub-stop-block", agent: ctx.agent.id, tool });
			return { block: true, reason: STOP_REASON };
		}
		const broad = broadSearchProblem(tool, event?.input);
		if (broad) {
			debug({ phase: "broad-search-block", agent: ctx?.agent?.id, tool });
			return { block: true, reason: broad };
		}
		const removal = deletionBlock(tool, event?.input, ctx?.cwd);
		if (removal) {
			debug({ phase: "deletion-block", agent: ctx?.agent?.id });
			return { block: true, reason: removal };
		}
		if (ctx?.agent?.kind === "sub" && (tool === "bash" || tool === "eval")) {
			const kind = externalAction(expandShellVars(shellText(event?.input)));
			if (kind) {
				debug({ phase: "sub-external-block", agent: ctx.agent.id, kind });
				return { block: true, reason: `orchestrator-guard: workers do not run external-impact commands (${kind}). Finish the rest of the task, and list the exact command under "External actions needed" in your final answer; the orchestrator decides whether to run it.` };
			}
		}
		const own = dotzCallBlock(tool, event?.input, ctx?.cwd);
		if (own) return { block: true, reason: own };
		if (!isMain(ctx)) return;
		// phase long-bash-block / wait-again-block / polling-block: the orchestrator does not block on long work (guard-long.ts).
		const blocking = longGuard(tool, event?.input, () => Object.values(projectState(ctx).workers).filter(w => w.status === "running" && Date.now() - w.spawnedAt < RUNNING_MAX_AGE_MS).length);
		if (blocking) {
			debug({ phase: blocking.phase, agent: ctx?.agent?.id });
			return { block: true, reason: blocking.reason };
		}
		// A message to a finished worker revives it with its whole history, and it tends to redo its earlier steps.
		const target = /^agent:\/\/([^/?#]+)/.exec(String(event?.input?.path ?? ""))?.[1];
		if (tool === "write" && target && target !== "all") {
			const worker = projectState(ctx).workers[target];
			if (worker && worker.status !== "running") {
				debug({ phase: "finished-worker-message-block", target, status: worker.status });
				return { block: true, reason: `orchestrator-guard: worker ${target} already ${worker.status}; a message would revive it and it may redo its earlier work. Spawn a new worker for the follow-up (task) with only the new step.` };
			}
			if (worker?.status !== "running") {
				const brief = reviveBrief(event.input, config);
				return "reason" in brief ? { block: true, reason: brief.reason } : { input: brief.input };
			}
		}
		if (tool === "task") {
			const taskCwd = String(ctx?.cwd ?? process.cwd());
			// A repo OmO cannot snapshot for isolation (isolation_unavailable, e.g. over its size budget) gets in-place workers.
			const isolate = shouldIsolate(gitTop(taskCwd), isolationUnavailable.has(taskCwd));
			const roots = isolate ? checkoutRoots(taskCwd) : [];
			const verdict = isOmoTaskInput(event.input) ? checkOmoTaskInput(event.input, isolate, roots) : checkTaskInput(event.input, isolate, roots);
			debug({ phase: "task", verdict });
			if ("reason" in verdict) return { block: true, reason: verdict.reason };
			addProjectFooter(verdict.input, process.env.DOTZ_CONV, taskCwd);
			const gated = gate.gated && !gate.ok();
			if (gated && swapExpensiveModels(verdict.input, config)) debug({ phase: "task-model-swap", worker: workerPin() });
			const wanted = process.env.DOTZ_ORCHESTRATOR === "1" && !process.env.DOTZ_LANE && isOmoTaskInput(event.input) ? (ownWorkerPin(process.env.DOTZ_WORKER_PIN_FILE) ?? livePin(ctx?.model, pi.getThinkingLevel?.())) : undefined;
			const pin = wanted && gated && expensiveModel(wanted) ? workerPin() : wanted;
			if (pin) {
				pinOmoTaskModel(event.input, pin, model => gate.gated && !gated && Boolean(expensiveModel(model)), lookupPin);
				debug({ phase: "task-model-pin", pin });
			}
			// Last net: only a worker model that is itself on the expensive list gets here.
			const dear = gated ? expensiveTaskModel(verdict.input) : undefined;
			if (dear) return { block: true, reason: gate.reason("this task call", dear) };
			// The quota comes from `omp usage`, i.e. omp's own login; an OmO process may run on another account, so the gate
			// would block on a quota that is not the one it spends. No gate on OmO until OmO's own usage can be read.
			if (config.budget_gate && process.env.DOTZ_RUNTIME !== "omo" && Date.now() >= budgetOkUntil) {
				const workers = Array.isArray(event.input?.tasks) ? event.input.tasks.length : 1;
				const limits = await anthropicLimits();
				const est = estimateFrom(event.input, config);
				const problem = limits ? budgetProblem(limits, workers, est) : undefined;
				debug({ phase: "budget", workers, est, problem, haveLimits: Boolean(limits) });
				if (problem)
					return { block: true, reason: `orchestrator-guard budget gate: ${problem}. Stop and ask the user, showing the 5h and 7d remaining %, whether to run now, wait for the reset, or shrink the job: "run now" -> they run /budget-ok (${config.override_minutes} min); "shrink" -> fewer workers or a smaller "Estimate: N%" line.` };
			}
			return { input: assignRoutes(verdict.input, readRoutes(), sessionFileOf(ctx)) };
		}
		// One key per patch file however it was named: quotes, a read selector (x.patch:1-200), ~/ or a relative path.
		const patchKey = (raw: string, base = ".") => {
			const p = raw.replace(/^['"]|['"]$/g, "").replace(/(\.patch):.*$/, "$1");
			return p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(base, p);
		};
		const path = String(event?.input?.path ?? event?.input?.file_path ?? "");
		if (tool === "read" && /\.patch(:|$)/.test(path)) reviewedPatches.add(patchKey(path));
		// OmO has no bash tool: shell commands run inside `eval` cells (tool.bash, Bun.$, subprocess), and read() reads a file.
		if (tool === "bash" || tool === "eval") {
			const command = expandCellVars(shellText(event?.input), cellVars, tool === "eval");
			const base = String(event?.input?.cwd ?? ".");
			if (tool === "eval") for (const shown of readPaths(command, cellVars)) if (/\.patch$/.test(shown)) reviewedPatches.add(patchKey(shown, base));
			for (const shown of command.matchAll(/\b(?:cat|bat|less|head|diff)\b[^|;&]*?(\S+\.patch)/g)) reviewedPatches.add(patchKey(shown[1], base));
			const unreviewed = [...command.matchAll(new RegExp(`${GIT_APPLY}(?![^|;&]*--(?:stat|check))[^|;&]*?(\\S+\\.patch)`, "g"))]
				.map(match => match[1])
				.filter(patch => !reviewedPatches.has(patchKey(patch, base)));
			if (unreviewed.length) {
				debug({ phase: "apply-block", unreviewed });
				return { block: true, reason: `orchestrator-guard: review before apply. Read ${unreviewed.join(", ")} first with the read tool on that same path (or read('<that path>') in an eval cell; a path built from a variable counts when the variable is a plain string set in this session), check it matches the brief, then apply. For large or risky patches spawn the reviewer agent.` };
			}
		}
	};

	pi.on("tool_call", async (event: any, ctx: any) => {
		const verdict = await guardToolCall(event, ctx);
		if (verdict?.block) return verdict;
		return (await repeat.check(event, ctx)) ?? verdict;
	});

	pi.on("context", (event: any, ctx: any) => {
		if (!isMain(ctx) || !Array.isArray(event?.messages)) return;
		const current = projectState(ctx);
		let settled = false;
		for (const m of event.messages) {
			const text = typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.map((b: any) => b?.text ?? "").join("\n") : "";
			if ((text.includes("<task-result") || text.includes("task completion")) && settleFromText(current, text)) settled = true;
			if (text.includes("<task-result") && ISOLATION_FAILED.test(text)) isolationUnavailable.add(current.cwd);
		}
		if (settled) saveState(current);
		let trimmed = 0;
		const trim = (text: string) => {
			const next = trimWaitOutput(text);
			if (next !== text) trimmed++;
			return next;
		};
		const messages = event.messages.map((message: any) => {
			if (typeof message?.content === "string") return { ...message, content: trim(message.content) };
			if (!Array.isArray(message?.content)) return message;
			return {
				...message,
				content: message.content.map((block: any) =>
					block?.type === "text" && typeof block.text === "string" ? { ...block, text: trim(block.text) } : block,
				),
			};
		});
		if (trimmed) debug({ phase: "context-trim", trimmed });
		return trimmed ? { messages } : undefined;
	});
	return (ctx, id) => projectState(ctx).workers[id]?.status === "running";
}

/** The checks of installGuard that bind a task subagent, for a host that runs installGuard for the main agent alone (omp): a broad search, a quick chat's reach and a usage-limit stop line are refused, and a call repeated in a loop is blocked. The compaction wrap-up and stop stay out: the task cap owns a subagent's context. Under a coding lane's payload, whose orchestrator-guard runs the broad-search, deletion and repeat checks, only the quick chat, usage-limit stop line and eval-started worker rules stay. */
export function installSubagentGuard(pi: { on(name: string, handler: (event: RepeatEvent, ctx: RepeatCtx) => unknown): unknown }, config: GuardConfig = loadGuardConfig()): void {
	if (!config.enabled) {
		stripEffort(pi);
		return;
	}
	const installed = config.defer_to_installed ? installedOriginal(pi, "orchestrator-guard") : undefined;
	if (installed && !payloadHolding("orchestrator-guard")) {
		if (process.env.DOTZ_NET_SESSION === "1") installNetOnly(pi);
		return;
	}
	const repeat = installed ? undefined : createRepeatGuard(config);
	if (repeat) pi.on("tool_result", repeat.record);
	pi.on("before_subagent_spawn", evalSpawnBlock);
	pi.on("tool_call", async (event, ctx) => {
		const tool = String(event?.toolName ?? "");
		const net = netSessionBlock(tool, event?.input);
		if (net) return { block: true, reason: net };
		const generic = repeat ? (broadSearchProblem(tool, event?.input) ?? deletionBlock(tool, event?.input, (ctx as { cwd?: string } | undefined)?.cwd)) : undefined;
		const reason = generic ?? subagentCallBlock(tool, event?.input, (ctx as { cwd?: string } | undefined)?.cwd);
		if (!reason) return (await repeat?.check(event, ctx)) ?? (tool === "task" ? { input: assignRoutes(event?.input, undefined) } : undefined);
		debug({ phase: "sub-check-block", agent: ctx?.agent?.id, tool });
		return { block: true, reason };
	});
}
