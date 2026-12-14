import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DATA_DIR, DOTZ_ROOT, log, parseSelector, selectorOf, workerModel, writeAtomic } from "./config.ts";
import { emitEventActivity, statusActivity } from "./activity.ts";
import { limitsNow, REFRESH_MS } from "./limits.ts";
import { resolveModelRuntime, runningModelFor, runtimeById, runtimeSupportsModel, splitHyphenThinking } from "./runtime/index.ts";
import { parseRuntimeId } from "./runtime/runtime-id.ts";
import type { AgentProcess, RuntimeId } from "./runtime/types.ts";

export type CrossWorkerStatus = "running" | "done" | "failed" | "aborted";
export type CrossWorkerMode = "readonly" | "edit";

export type CrossWorkerRun = {
	id: string;
	label: string;
	source: string;
	cwd: string;
	model: string;
	runtime: string;
	mode: CrossWorkerMode;
	status: CrossWorkerStatus;
	pid?: number;
	startedAt: number;
	endedAt?: number;
	output?: string;
	outputFile?: string;
	tokens?: number;
	turns?: number;
	error?: string;
};

export class CrossWorkerBusyError extends Error {
	readonly status = 429;
	constructor(limit: number) {
		super(`too many cross-workers running (max ${limit})`);
	}
}

export class CrossWorkerConflictError extends Error {
	readonly status = 409;
	constructor(sessionKey: string) {
		super(`cross-worker session "${sessionKey}" is already running`);
	}
}

export const CROSS_WORKER_SYSTEM_NOTE =
	"You are a focused cross-runtime worker executing a single delegated task. Complete the task directly and return a conclusion-first, concise summary (under 3KB) with exact file paths and verification evidence.";

export const CROSS_WORKER_READONLY_NOTE =
	"You are a focused read-only cross-runtime worker. Do NOT modify, create, or delete any files or run mutating commands. Inspect directly and return a conclusion-first, concise summary (under 3KB) with exact file paths and evidence.";

type ActiveRun = CrossWorkerRun & { proc?: AgentProcess };
type SessionEntry = { sessionRef: string; runtime: string; model: string; cwd: string; savedAt: number };

const runs = new Map<string, ActiveRun>();
const sessions = new Map<string, SessionEntry>();
const inFlightSessions = new Set<string>();
let notifier: ((run: CrossWorkerRun) => void) | undefined;

const MAX_HISTORY = 40;
const MAX_CONCURRENT = 4;
const MAX_SESSIONS = 16;
const SESSION_TTL_MS = 270_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_INLINE_CHARS = 4000;
const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MAX_TURNS = 25;
const DEFAULT_MAX_TOKENS = 250_000;

function activitySource(source: string): string {
	if (source === "main") return "orchestrator";
	return source === "orchestrator" || source.startsWith("lane:") || source.startsWith("conv:") ? source : `conv:${source}`;
}

export function defaultCrossWorkerModel(explicitRuntime?: RuntimeId): string {
	if (explicitRuntime === "agy") return "agy/gemini-4-neon:medium";
	const wm = workerModel();
	if (!explicitRuntime || runtimeSupportsModel(explicitRuntime, wm)) return wm;
	return "anthropic/claude-sonnet-5-5:high";
}

export function setCrossWorkerNotifier(fn: ((run: CrossWorkerRun) => void) | undefined): void {
	notifier = fn;
}

function snapshot(run: ActiveRun): CrossWorkerRun {
	const { proc, ...rest } = run;
	return { ...rest, ...(run.status === "running" && proc ? { pid: proc.pid } : {}) };
}

function trimHistory(): void {
	if (runs.size <= MAX_HISTORY) return;
	const finished = [...runs.values()].filter(r => r.status !== "running").sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
	while (runs.size > MAX_HISTORY && finished.length) {
		const oldest = finished.shift()!;
		runs.delete(oldest.id);
	}
}

function capOutput(text: string): string {
	if (Buffer.byteLength(text, "utf8") <= MAX_OUTPUT_BYTES) return text;
	return Buffer.from(text, "utf8").subarray(0, MAX_OUTPUT_BYTES).toString("utf8");
}

export function formatCrossWorkerResult(run: CrossWorkerRun, maxInlineChars = DEFAULT_INLINE_CHARS): string {
	const text = run.output ?? "";
	if (text.length <= maxInlineChars) return text;
	let file = run.outputFile;
	if (!file || !existsSync(file)) {
		const dir = join(DATA_DIR, "tmp");
		mkdirSync(dir, { recursive: true });
		file = file ?? join(dir, `cross-worker-${run.id}.md`);
		writeAtomic(file, text);
	}
	run.outputFile = file;
	const stored = runs.get(run.id);
	if (stored) stored.outputFile = file;
	const headLen = Math.min(2200, Math.floor(maxInlineChars * 0.55));
	const tailLen = Math.min(1200, Math.floor(maxInlineChars * 0.3));
	return `${text.slice(0, headLen)}\n\n[... full output saved to ${file} ...]\n\n${text.slice(-tailLen)}`;
}

export function formatCrossWorkerNotice(run: CrossWorkerRun): string {
	const head = `[cross-worker ${run.id} ${run.status}] ${run.label} (${run.runtime} · ${run.model})`;
	const body = run.error
		? run.output
			? `Error: ${run.error}\n\n${formatCrossWorkerResult(run, 2000)}`
			: `Error: ${run.error}`
		: formatCrossWorkerResult(run);
	return body ? `${head}\n${body}` : head;
}

function lookupSession(key: string, runtime: string, model: string, cwd: string): string | undefined {
	const now = Date.now();
	for (const [k, entry] of sessions) {
		if (now - entry.savedAt > SESSION_TTL_MS) sessions.delete(k);
	}
	const hit = sessions.get(key);
	if (!hit || hit.runtime !== runtime || hit.model !== model || hit.cwd !== cwd) return undefined;
	sessions.delete(key);
	sessions.set(key, hit);
	return hit.sessionRef;
}

function saveSession(key: string, sessionRef: string, runtime: string, model: string, cwd: string): void {
	sessions.delete(key);
	sessions.set(key, { sessionRef, runtime, model, cwd, savedAt: Date.now() });
	while (sessions.size > MAX_SESSIONS) {
		const oldest = sessions.keys().next().value;
		if (oldest === undefined) break;
		sessions.delete(oldest);
	}
}

function cleanupOmpOverlay(runtimeId: RuntimeId, id: string): void {
	if (runtimeId !== "omp") return;
	try {
		rmSync(join(DATA_DIR, "conv-sessions", `cross-worker-${id}`), { recursive: true, force: true });
	} catch {}
}

function validateCwd(cwd: string): void {
	if (!isAbsolute(cwd)) throw new Error(`working directory must be an absolute path: ${cwd}`);
	let isDir = false;
	try {
		isDir = statSync(cwd).isDirectory();
	} catch {
		isDir = false;
	}
	if (!isDir) throw new Error(`working directory does not exist: ${cwd}`);
}

export function listCrossWorkers(source?: string): CrossWorkerRun[] {
	const items = [...runs.values()].map(snapshot);
	return (source ? items.filter(r => r.source === source) : items).sort((a, b) => b.startedAt - a.startedAt);
}

export function getCrossWorker(id: string): CrossWorkerRun | undefined {
	const run = runs.get(id);
	return run ? snapshot(run) : undefined;
}

export function runningCrossWorkers(): CrossWorkerRun[] {
	return [...runs.values()].filter(r => r.status === "running").map(snapshot);
}

export function maxConcurrentCrossWorkers(): number {
	const now = Date.now();
	const active = [...runs.values()].filter(r => r.status === "running");
	const running = active.length;
	const ramping = active.filter(r => now - r.startedAt < REFRESH_MS).length;
	const { spare } = limitsNow({ lanes: 0, workers: running, ramping });
	return Math.max(1, Math.min(MAX_CONCURRENT, running + spare));
}

export function abortCrossWorker(id: string, reason?: string): boolean {
	const run = runs.get(id);
	if (!run || run.status !== "running" || !run.proc) return false;
	run.status = "aborted";
	run.endedAt = Date.now();
	if (reason) run.error = reason;
	run.proc.kill(true);
	return true;
}

export function shutdownCrossWorkers(): void {
	for (const run of runs.values()) {
		if (run.status === "running" && run.proc) {
			run.status = "aborted";
			run.endedAt = Date.now();
			run.proc.kill(true);
			cleanupOmpOverlay(run.runtime as RuntimeId, run.id);
		}
	}
}

export type CrossWorkerOpts = {
	prompt: string;
	model?: string;
	thinking?: string;
	runtime?: string;
	cwd?: string;
	label?: string;
	source?: string;
	mode?: CrossWorkerMode;
	sessionKey?: string;
	timeoutMs?: number;
	maxTurns?: number;
	maxTokens?: number;
	notifyOnDone?: boolean;
	signal?: AbortSignal;
};

type DriveCtx = {
	run: ActiveRun;
	proc: AgentProcess;
	text: string;
	runtimeId: RuntimeId;
	selector: string;
	cwd: string;
	sessionKey?: string;
	resume?: string;
	timeoutMs: number;
	maxTurns: number;
	maxTokens: number;
	notifyOnDone: boolean;
	signal?: AbortSignal;
};

async function driveCrossWorker(ctx: DriveCtx): Promise<CrossWorkerRun> {
	const { run, proc, text, runtimeId, selector, cwd, sessionKey, resume, timeoutMs, maxTurns, maxTokens, notifyOnDone, signal } = ctx;
	const actSource = activitySource(run.source);
	const thinking = parseSelector(selector).thinking;
	const emitSubagent = (status: CrossWorkerStatus, extra: { transcript?: string; tool?: string; intent?: string } = {}) =>
		emitEventActivity(actSource, {
			type: "subagent",
			update: { id: run.id, agent: runtimeId, description: run.label, status, model: run.model, thinking, name: run.label, ...extra },
		});
	let finalText = "";
	let lastError = "";
	let settled = false;
	let capturedSession = resume;
	let turns = 0;
	let spendTokens = 0;
	let peakUsageTokens = 0;

	const timer = setTimeout(() => {
		if (settled) return;
		lastError = `timed out after ${Math.round(timeoutMs / 1000)}s`;
		run.status = "aborted";
		proc.kill(true);
	}, timeoutMs);
	timer.unref?.();

	const onAbort = () => {
		if (settled || run.status !== "running") return;
		lastError = "aborted by caller";
		run.status = "aborted";
		proc.kill(true);
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		if (signal?.aborted) {
			onAbort();
		} else {
			proc.refreshSession();
			proc.send(text, "prompt");
			for await (const ev of proc.events) {
				if (ev.type === "session" && ev.ref) {
					capturedSession = ev.ref;
					emitSubagent("running", { transcript: capturedSession });
				} else if (ev.type === "activity" && ev.row.type === "tool_call") {
					turns++;
					emitSubagent("running", {
						...(capturedSession ? { transcript: capturedSession } : {}),
						...(ev.row.tool ? { tool: ev.row.tool } : {}),
						...(ev.row.intent ? { intent: ev.row.intent } : {}),
					});
					if (turns > maxTurns) {
						lastError = `exceeded max turns (${maxTurns})`;
						run.status = "aborted";
						proc.kill(true);
						break;
					}
				} else if (ev.type === "assistant") {
					if (ev.stop === "error") {
						lastError = ev.error.text;
					} else if (ev.text) {
						finalText = ev.text;
					}
				} else if (ev.type === "spend") {
					spendTokens += ev.tokens;
				} else if (ev.type === "usage") {
					if (typeof ev.tokens === "number") {
						peakUsageTokens = Math.max(peakUsageTokens, ev.tokens);
						if (peakUsageTokens > maxTokens) {
							lastError = `exceeded max tokens (${maxTokens})`;
							run.status = "aborted";
							proc.kill(true);
							break;
						}
					}
				} else if (ev.type === "turn_end") {
					if (turns === 0) turns = 1;
					settled = true;
					break;
				}
			}
		}
	} catch (err) {
		if (!lastError) lastError = (err as Error).message;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		if (sessionKey) inFlightSessions.delete(sessionKey);
		proc.kill();
		cleanupOmpOverlay(runtimeId, run.id);
		run.proc = undefined;
		run.endedAt = Date.now();
		const totalTokens = Math.max(spendTokens, peakUsageTokens);
		if (turns > 0) run.turns = turns;
		if (totalTokens > 0) run.tokens = totalTokens;
		if (run.status === "running") {
			if (lastError || !settled) {
				run.status = "failed";
				run.error = lastError || "worker exited without completing turn";
			} else {
				run.status = "done";
				run.output = capOutput(finalText);
				if (sessionKey && capturedSession) saveSession(sessionKey, capturedSession, runtimeId, run.model, cwd);
			}
		} else if (lastError) {
			run.error = lastError;
		}
		if (finalText && !run.output) run.output = capOutput(finalText);
		if (resume && sessionKey && run.status !== "done") sessions.delete(sessionKey);
		if (run.output && run.output.length > DEFAULT_INLINE_CHARS) formatCrossWorkerResult(run);
		emitSubagent(run.status, capturedSession ? { transcript: capturedSession } : {});
		log(`cross-worker ${run.id} ${run.status} (${runtimeId}, ${run.model})`);
	}

	const result = snapshot(run);
	if (notifyOnDone && notifier) {
		try {
			notifier(result);
		} catch (err) {
			log(`cross-worker ${run.id} notify failed: ${(err as Error).message}`);
		}
	}
	return result;
}

export function startCrossWorker(opts: CrossWorkerOpts): { run: CrossWorkerRun; done: Promise<CrossWorkerRun> } {
	const text = opts.prompt.trim();
	if (!text) throw new Error("prompt is required");
	const cwd = opts.cwd?.trim() || DATA_DIR;
	validateCwd(cwd);
	const rawRuntime = opts.runtime?.trim() || undefined;
	const explicitRuntime = rawRuntime ? parseRuntimeId(rawRuntime) : undefined;
	if (rawRuntime && !explicitRuntime) throw new Error(`unknown runtime "${rawRuntime}"`);
	const rawModel = opts.model?.trim() || undefined;
	const stripped = rawModel && !rawModel.includes("/") ? splitHyphenThinking(rawModel) : undefined;
	const normalizedRaw = stripped ? (stripped.thinking ? `${stripped.model}:${stripped.thinking}` : stripped.model) : rawModel;
	const baseSelector = normalizedRaw || defaultCrossWorkerModel(explicitRuntime);
	const parsed = parseSelector(baseSelector);
	const selector = opts.thinking?.trim() ? selectorOf({ model: parsed.model, thinking: opts.thinking.trim() }) : baseSelector;
	const runtimeId = resolveModelRuntime(selector, { explicit: explicitRuntime, explicitModel: Boolean(rawModel), role: "worker" });
	if (!runtimeSupportsModel(runtimeId, selector)) {
		throw new Error(`runtime "${runtimeId}" does not support model "${parsed.model}"`);
	}
	const maxConcurrent = maxConcurrentCrossWorkers();
	if (runningCrossWorkers().length >= maxConcurrent) throw new CrossWorkerBusyError(maxConcurrent);
	const sessionKey = opts.sessionKey?.trim() || undefined;
	if (sessionKey && inFlightSessions.has(sessionKey)) throw new CrossWorkerConflictError(sessionKey);
	const mode: CrossWorkerMode = opts.mode === "readonly" ? "readonly" : "edit";
	const maxTurns = Math.max(1, Math.min(Math.round(opts.maxTurns ?? DEFAULT_MAX_TURNS), 80));
	const maxTokens = Math.max(10_000, Math.min(Math.round(opts.maxTokens ?? DEFAULT_MAX_TOKENS), 1_000_000));
	const timeoutMs = Math.max(10_000, Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, 30 * 60_000));
	const adapter = runtimeById(runtimeId);
	const id = `cw_${randomUUID().slice(0, 8)}`;
	const source = opts.source?.trim() || "orchestrator";
	const label = opts.label?.trim() || `${parsed.model.split("/").pop() ?? parsed.model} (${runtimeId})`;
	const resolvedModel = runningModelFor(runtimeId, selector);
	const resume = sessionKey ? lookupSession(sessionKey, runtimeId, resolvedModel, cwd) : undefined;
	const run: ActiveRun = {
		id,
		label,
		source,
		cwd,
		model: resolvedModel,
		runtime: runtimeId,
		mode,
		status: "running",
		startedAt: Date.now(),
	};
	if (sessionKey) inFlightSessions.add(sessionKey);
	runs.set(id, run);
	trimHistory();

	const env: Record<string, string> = { DOTZ_ROOT, DOTZ_CROSS_WORKER: id, DOTZ_CROSS_WORKER_MODE: mode, PI_CACHE_RETENTION: "short" };
	let proc: AgentProcess;
	try {
		proc = adapter.start({
			role: "lane",
			crossWorker: true,
			crossWorkerMode: mode,
			maxTurns,
			cwd,
			model: selector,
			...(resume ? { resume } : {}),
			env,
			systemNote: mode === "readonly" ? CROSS_WORKER_READONLY_NOTE : CROSS_WORKER_SYSTEM_NOTE,
		});
		run.proc = proc;
		const actSource = activitySource(source);
		emitEventActivity(actSource, {
			type: "subagent",
			update: { id, agent: runtimeId, description: label, status: "running", model: run.model, thinking: parseSelector(selector).thinking, name: label },
		});
		statusActivity(actSource, `cross-worker ${id} started on ${runtimeId} (${run.model})`);
		log(`cross-worker ${id} started (${runtimeId}, ${run.model}, mode=${mode}, cwd=${cwd}${resume ? ", resumed" : ""})`);
	} catch (err) {
		if (sessionKey) inFlightSessions.delete(sessionKey);
		run.proc?.kill(true);
		cleanupOmpOverlay(runtimeId, id);
		run.proc = undefined;
		run.status = "failed";
		run.endedAt = Date.now();
		run.error = (err as Error).message;
		throw err;
	}

	const done = driveCrossWorker({
		run,
		proc,
		text,
		runtimeId,
		selector,
		cwd,
		sessionKey,
		resume,
		timeoutMs,
		maxTurns,
		maxTokens,
		notifyOnDone: opts.notifyOnDone !== false,
		signal: opts.signal,
	});
	return { run: snapshot(run), done };
}

export async function runCrossWorker(opts: CrossWorkerOpts): Promise<CrossWorkerRun> {
	return startCrossWorker({ ...opts, notifyOnDone: false }).done;
}
