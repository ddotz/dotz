import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { emitEventActivity, statusActivity } from "./activity.ts";
import { boundedMap } from "./bounded.ts";
import { cfg, DATA_DIR, DOTZ_ROOT, log, parseSelector, paths, selectorOf, workerModel, writeAtomic } from "./config.ts";
import { limitsNow, REFRESH_MS } from "./limits.ts";
import { classifyProviderError } from "./provider-errors.ts";
import { defaultForRole } from "./role-defaults.ts";
import { resolveModelRuntime, runningModelFor, runtimeById, runtimeSupportsModel, splitHyphenThinking } from "./runtime/index.ts";
import { hasGitRepoOutside, isNonCodingMissionText } from "./codeguard.ts";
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
	toolCalls?: number;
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
	"You are a focused cross-runtime worker executing a single delegated task. Batch independent reads/checks in parallel, never re-read unchanged file ranges already in context, chain shell commands with && (avoid piping test/build/push through | head/| tail), keep tool output bounded, and return a conclusion-first, concise summary (under 3KB) with exact file paths and verification evidence.";

export const CROSS_WORKER_READONLY_NOTE =
	"You are a focused read-only cross-runtime worker. Do NOT modify, create, or delete any files or run mutating commands. Batch independent reads/searches in parallel, never re-read unchanged file ranges already in context, keep tool output bounded, and return a conclusion-first, concise summary (under 3KB) with exact file paths and evidence.";

export const CROSS_WORKER_NON_CODING_NOTE =
	"Non-coding discipline: verify primary sources over snippets, surface hidden caveats and uncollected sources with reasons, run a short bun/python script instead of mental arithmetic for multi-number/date/rule math, separate verified facts from estimates, self-critique gaps, and stop before irreversible external actions.";

const GUARDRAIL_CAP = 500;
const BLOCKED_RULE_RE = /\b(?:secret|password|token|api[_ -]?key|credential|cookie)\b/i;

function compactRulesSummary(): string {
	try {
		if (!existsSync(paths.rules)) return "";
		const raw = readFileSync(paths.rules, "utf8");
		const kept: string[] = [];
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("<!--") || BLOCKED_RULE_RE.test(trimmed)) continue;
			if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) kept.push(trimmed.slice(2).trim());
			if (kept.length >= 6) break;
		}
		return kept.join(" | ");
	} catch (err) {
		log(`cross-worker rules read skipped: ${(err as Error).message}`);
		return "";
	}
}

export function buildCrossWorkerSystemNote(
	mode: CrossWorkerMode,
	opts?: { source?: string; cwd?: string; prompt?: string },
): string {
	const base = mode === "readonly" ? CROSS_WORKER_READONLY_NOTE : CROSS_WORKER_SYSTEM_NOTE;
	const nonCoding =
		opts?.prompt &&
		isNonCodingMissionText(opts.prompt, {
			isCodeRepo: hasGitRepoOutside(opts.cwd ?? "", DATA_DIR),
			env: opts.source?.startsWith("lane:") ? { DOTZ_LANE: opts.source.slice(5) } : { DOTZ_ORCHESTRATOR: "1" },
		});
	const withNonCoding = nonCoding ? `${base}\n\n${CROSS_WORKER_NON_CODING_NOTE}` : base;
	const lang = cfg.identity?.language?.trim();
	const rules = compactRulesSummary();
	const parts: string[] = [];
	if (lang) parts.push(`Reply language: ${lang}.`);
	if (rules) parts.push(`Core rules: ${rules}`);
	if (!parts.length) return withNonCoding;
	const suffix = `\n\nGuardrails: ${parts.join(" ")}`.slice(0, GUARDRAIL_CAP);
	return `${withNonCoding}${suffix}`;
}

type ActiveRun = CrossWorkerRun & { proc?: AgentProcess };
type SessionEntry = { sessionRef: string; runtime: string; model: string; cwd: string; savedAt: number };
type QueuedLaunch = {
	run: ActiveRun;
	sessionKey?: string;
	launch: () => Promise<CrossWorkerRun>;
	resolve: (result: CrossWorkerRun) => void;
	cancel: (reason: string) => void;
};

const runs = new Map<string, ActiveRun>();
const sessions = boundedMap<string, SessionEntry>(32, { lru: true });
const inFlightSessions = new Set<string>();
const waitQueue: QueuedLaunch[] = [];
let notifier: ((run: CrossWorkerRun) => void) | undefined;

const MAX_HISTORY = 40;
const MAX_CONCURRENT = 4;
const MAX_QUEUED = 16;
const SESSION_TTL_MS = 30 * 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_INLINE_CHARS = 4000;
const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_IDLE_WATCHDOG_MS = 3 * 60_000;
const TRANSIENT_RETRY_DELAY_MS = 1_500;
const DEFAULT_MAX_TURNS = 25;
const DEFAULT_MAX_TOKENS = 250_000;

function activitySource(source: string): string {
	if (source === "main") return "orchestrator";
	return source === "orchestrator" || source.startsWith("lane:") || source.startsWith("conv:") ? source : `conv:${source}`;
}

export function defaultCrossWorkerModel(explicitRuntime?: RuntimeId): string {
	if (explicitRuntime) {
		const wm = workerModel();
		if (cfg.models?.workers?.model && runtimeSupportsModel(explicitRuntime, wm)) return wm;
		return defaultForRole("worker", "lane", explicitRuntime);
	}
	return workerModel();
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
	return hit.sessionRef;
}

function saveSession(key: string, sessionRef: string, runtime: string, model: string, cwd: string): void {
	sessions.set(key, { sessionRef, runtime, model, cwd, savedAt: Date.now() });
}

function cleanupOmpOverlay(runtimeId: RuntimeId, id: string): void {
	if (runtimeId !== "omp") return;
	try {
		rmSync(join(DATA_DIR, "conv-sessions", `cross-worker-${id}`), { recursive: true, force: true });
	} catch (err) {
		log(`cross-worker ${id} overlay cleanup failed: ${(err as Error).message}`);
	}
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

function activeSlotRuns(): ActiveRun[] {
	return [...runs.values()].filter(r => r.status === "running" && r.proc !== undefined);
}

export function maxConcurrentCrossWorkers(): number {
	const now = Date.now();
	const active = activeSlotRuns();
	const running = active.length;
	const ramping = active.filter(r => now - r.startedAt < REFRESH_MS).length;
	const { spare } = limitsNow({ lanes: 0, workers: running, ramping });
	return Math.max(1, Math.min(MAX_CONCURRENT, running + spare));
}

function drainQueue(): void {
	while (waitQueue.length > 0 && activeSlotRuns().length < maxConcurrentCrossWorkers()) {
		const next = waitQueue.shift()!;
		if (next.run.status !== "running") continue;
		void next.launch().then(next.resolve);
	}
}

export function abortCrossWorker(id: string, reason?: string): boolean {
	const idx = waitQueue.findIndex(q => q.run.id === id);
	if (idx >= 0) {
		const queued = waitQueue.splice(idx, 1)[0]!;
		queued.cancel(reason || "aborted while queued");
		return true;
	}
	const run = runs.get(id);
	if (!run || run.status !== "running" || !run.proc) return false;
	run.status = "aborted";
	run.endedAt = Date.now();
	if (reason) run.error = reason;
	run.proc.kill(true);
	return true;
}

export function shutdownCrossWorkers(): void {
	for (const queued of waitQueue.splice(0)) {
		queued.cancel("gateway shutting down");
	}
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
	idleTimeoutMs?: number;
	maxTurns?: number;
	maxToolCalls?: number;
	maxTokens?: number;
	notifyOnDone?: boolean;
	signal?: AbortSignal;
};

type DriveCtx = {
	run: ActiveRun;
	spawnProc: (resume?: string) => AgentProcess;
	text: string;
	runtimeId: RuntimeId;
	selector: string;
	cwd: string;
	sessionKey?: string;
	resume?: string;
	timeoutMs: number;
	idleTimeoutMs: number;
	maxTurns: number;
	maxToolCalls: number;
	maxTokens: number;
	notifyOnDone: boolean;
	signal?: AbortSignal;
};

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0 || signal?.aborted) return;
	await new Promise<void>(resolve => {
		const t = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		t.unref?.();
		const onAbort = () => {
			clearTimeout(t);
			resolve();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function driveCrossWorker(ctx: DriveCtx): Promise<CrossWorkerRun> {
	const { run, spawnProc, text, runtimeId, selector, cwd, sessionKey, resume, timeoutMs, idleTimeoutMs, maxTurns, maxToolCalls, maxTokens, notifyOnDone, signal } = ctx;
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
	let toolCalls = 0;
	let spendTokens = 0;
	let peakUsageTokens = 0;
	const deadlineAt = Date.now() + timeoutMs;
	const toolTrail: string[] = [];
	const textTrail: string[] = [];
	const nativeSteer = runtimeById(runtimeId).caps.steer === "native";
	const wrapUpNote =
		"[dotz cross-worker] Approaching turn/tool budget — stop starting new lookups now and return your synthesized findings (conclusions, verified facts, uncollected sources, and any saved temp-file paths).";

	const timer = setTimeout(() => {
		if (settled) return;
		lastError = `timed out after ${Math.round(timeoutMs / 1000)}s`;
		run.status = "aborted";
		run.proc?.kill(true);
	}, timeoutMs);
	timer.unref?.();

	const onAbort = () => {
		if (settled || run.status !== "running") return;
		lastError = "aborted by caller";
		run.status = "aborted";
		run.proc?.kill(true);
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		for (let attempt = 0; attempt < 2; attempt++) {
			if (signal?.aborted) {
				onAbort();
				break;
			}
			if (attempt > 0) {
				const remaining = deadlineAt - Date.now();
				if (remaining <= 5_000) break;
				log(`cross-worker ${run.id} transient error (${lastError.slice(0, 120)}); retrying once`);
				await sleepAbortable(Math.min(TRANSIENT_RETRY_DELAY_MS, remaining - 1_000), signal);
				if (signal?.aborted || run.status !== "running") break;
				lastError = "";
				finalText = "";
				settled = false;
				turns = 0;
				toolCalls = 0;
				toolTrail.length = 0;
				textTrail.length = 0;
			}
			let proc: AgentProcess;
			try {
				proc = spawnProc(attempt === 0 ? resume : undefined);
			} catch (err) {
				lastError = (err as Error).message;
				break;
			}
			run.proc = proc;
			if (attempt === 0) {
				emitSubagent("running");
				statusActivity(actSource, `cross-worker ${run.id} started on ${runtimeId} (${run.model})`);
				log(`cross-worker ${run.id} started (${runtimeId}, ${run.model}, mode=${run.mode}, cwd=${cwd}${resume ? ", resumed" : ""})`);
			}
			let lastEventAt = Date.now();
			const watchInterval = Math.min(15_000, Math.max(25, Math.floor(idleTimeoutMs / 3)));
			const idleWatch = setInterval(() => {
				if (settled || run.status !== "running") return;
				if (Date.now() - lastEventAt >= idleTimeoutMs) {
					lastError = `stuck/idle watchdog: no activity for ${Math.round(idleTimeoutMs / 1000)}s`;
					run.status = "aborted";
					proc.kill(true);
				}
			}, watchInterval);
			idleWatch.unref?.();
			let wrapUpSent = false;
			const maybeSteerWrapUp = (): void => {
				if (wrapUpSent || !nativeSteer) return;
				const nearTurns = maxTurns >= 5 && turns >= maxTurns - 2;
				const nearTools = maxToolCalls >= 10 && toolCalls >= Math.floor(maxToolCalls * 0.85);
				if (!nearTurns && !nearTools) return;
				wrapUpSent = true;
				try {
					proc.send(wrapUpNote, "steer");
				} catch (err) {
					log(`cross-worker ${run.id} wrap-up steer skipped: ${(err as Error).message}`);
				}
			};
			try {
				proc.refreshSession();
				proc.send(text, "prompt");
				for await (const ev of proc.events) {
					lastEventAt = Date.now();
					if (ev.type === "session" && ev.ref) {
						capturedSession = ev.ref;
						emitSubagent("running", { transcript: capturedSession });
					} else if (ev.type === "activity" && ev.row.type === "tool_call") {
						toolCalls++;
						const step = (ev.row.intent || ev.row.text || ev.row.tool || "").replace(/\s+/g, " ").trim().slice(0, 120);
						if (step) {
							toolTrail.push(step);
							if (toolTrail.length > 12) toolTrail.shift();
						}
						emitSubagent("running", {
							...(capturedSession ? { transcript: capturedSession } : {}),
							...(ev.row.tool ? { tool: ev.row.tool } : {}),
							...(ev.row.intent ? { intent: ev.row.intent } : {}),
						});
						if (toolCalls > maxToolCalls) {
							lastError = `exceeded max tool calls (${maxToolCalls})`;
							run.status = "aborted";
							proc.kill(true);
							break;
						}
						maybeSteerWrapUp();
					} else if (ev.type === "assistant") {
						if (ev.stop === "error") {
							lastError = ev.error.text;
						} else {
							turns++;
							if (ev.text) {
								finalText = ev.text;
								const snippet = ev.text.trim().slice(0, 500);
								if (snippet) {
									textTrail.push(snippet);
									if (textTrail.length > 4) textTrail.shift();
								}
							}
							if (turns > maxTurns) {
								lastError = `exceeded max turns (${maxTurns})`;
								run.status = "aborted";
								proc.kill(true);
								break;
							}
							maybeSteerWrapUp();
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
			} catch (err) {
				if (!lastError) lastError = (err as Error).message;
			} finally {
				clearInterval(idleWatch);
				proc.kill();
				cleanupOmpOverlay(runtimeId, run.id);
				run.proc = undefined;
			}
			const canRetry = attempt === 0 && run.status === "running" && Boolean(lastError) && classifyProviderError(lastError) === "transient" && !signal?.aborted && deadlineAt - Date.now() > 5_000;
			if (!canRetry) break;
		}
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		if (sessionKey) inFlightSessions.delete(sessionKey);
		run.proc = undefined;
		run.endedAt = Date.now();
		const totalTokens = Math.max(spendTokens, peakUsageTokens);
		if (turns > 0) run.turns = turns;
		if (toolCalls > 0) run.toolCalls = toolCalls;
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
		if ((run.status === "aborted" || run.status === "failed") && !settled && toolTrail.length > 0) {
			const parts: string[] = [`[Partial progress before ${run.error ?? run.status}]`];
			parts.push(`Recent tool steps:\n${toolTrail.map(s => `- ${s}`).join("\n")}`);
			const notes = textTrail.length ? textTrail.join("\n---\n") : finalText.trim();
			if (notes) parts.push(`Recent notes:\n${notes}`);
			run.output = capOutput(parts.join("\n\n"));
		} else if (finalText && !run.output) {
			run.output = capOutput(finalText);
		} else if (!run.output && (run.status === "aborted" || run.status === "failed") && textTrail.length) {
			run.output = capOutput(`[Partial progress before ${run.error ?? run.status}]\n\nRecent notes:\n${textTrail.join("\n---\n")}`);
		}
		if (resume && sessionKey && run.status !== "done") sessions.delete(sessionKey);
		if (run.output && run.output.length > DEFAULT_INLINE_CHARS) formatCrossWorkerResult(run);
		const failIntent = (run.status === "failed" || run.status === "aborted") && run.error ? `error: ${run.error}` : undefined;
		emitSubagent(run.status, { ...(capturedSession ? { transcript: capturedSession } : {}), ...(failIntent ? { intent: failIntent } : {}) });
		log(`cross-worker ${run.id} ${run.status} (${runtimeId}, ${run.model})${run.error ? `: ${run.error}` : ""}`);
		drainQueue();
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
	const busy = activeSlotRuns().length >= maxConcurrent;
	if (busy && waitQueue.length >= MAX_QUEUED) throw new CrossWorkerBusyError(maxConcurrent);
	const sessionKey = opts.sessionKey?.trim() || undefined;
	if (sessionKey && inFlightSessions.has(sessionKey)) throw new CrossWorkerConflictError(sessionKey);
	const mode: CrossWorkerMode = opts.mode === "readonly" ? "readonly" : "edit";
	const maxTurns = Math.max(1, Math.min(Math.round(opts.maxTurns ?? DEFAULT_MAX_TURNS), 80));
	const maxToolCalls = Math.max(1, Math.min(Math.round(opts.maxToolCalls ?? maxTurns * 6), 500));
	const maxTokens = Math.max(10_000, Math.min(Math.round(opts.maxTokens ?? DEFAULT_MAX_TOKENS), 1_000_000));
	const timeoutMs = Math.max(10_000, Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, 30 * 60_000));
	const idleTimeoutMs = Math.max(50, Math.min(opts.idleTimeoutMs ?? DEFAULT_IDLE_WATCHDOG_MS, timeoutMs));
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
	const systemNote = buildCrossWorkerSystemNote(mode, { source, cwd, prompt: text });
	const spawnProc = (resumeRef?: string): AgentProcess =>
		adapter.start({
			role: "lane",
			crossWorker: true,
			crossWorkerMode: mode,
			maxTurns,
			cwd,
			model: selector,
			...(resumeRef ? { resume: resumeRef } : {}),
			env,
			systemNote,
		});

	const launchNow = (remainingMs: number): Promise<CrossWorkerRun> =>
		driveCrossWorker({
			run,
			spawnProc,
			text,
			runtimeId,
			selector,
			cwd,
			sessionKey,
			resume,
			timeoutMs: Math.max(1_000, remainingMs),
			idleTimeoutMs: Math.min(idleTimeoutMs, Math.max(50, remainingMs)),
			maxTurns,
			maxToolCalls,
			maxTokens,
			notifyOnDone: opts.notifyOnDone !== false,
			signal: opts.signal,
		});

	if (busy) {
		const enqueuedAt = Date.now();
		const deferred = Promise.withResolvers<CrossWorkerRun>();
		let settledQueue = false;
		const cancel = (reason: string): void => {
			if (settledQueue) return;
			settledQueue = true;
			clearTimeout(queueTimer);
			opts.signal?.removeEventListener("abort", onQueueAbort);
			if (sessionKey) inFlightSessions.delete(sessionKey);
			run.status = "aborted";
			run.endedAt = Date.now();
			run.error = reason;
			const result = snapshot(run);
			if (opts.notifyOnDone !== false && notifier) {
				try {
					notifier(result);
				} catch (err) {
					log(`cross-worker ${run.id} notify failed: ${(err as Error).message}`);
				}
			}
			deferred.resolve(result);
		};
		const onQueueAbort = () => {
			const idx = waitQueue.indexOf(entry);
			if (idx >= 0) waitQueue.splice(idx, 1);
			cancel("aborted by caller while queued");
		};
		const queueTimer = setTimeout(() => {
			const idx = waitQueue.indexOf(entry);
			if (idx >= 0) waitQueue.splice(idx, 1);
			cancel(`timed out while queued after ${Math.round(timeoutMs / 1000)}s`);
		}, timeoutMs);
		queueTimer.unref?.();
		opts.signal?.addEventListener("abort", onQueueAbort, { once: true });
		const entry: QueuedLaunch = {
			run,
			sessionKey,
			launch: () => {
				settledQueue = true;
				clearTimeout(queueTimer);
				opts.signal?.removeEventListener("abort", onQueueAbort);
				const remaining = timeoutMs - (Date.now() - enqueuedAt);
				if (remaining <= 0 || opts.signal?.aborted) {
					run.status = "aborted";
					run.endedAt = Date.now();
					run.error = opts.signal?.aborted ? "aborted by caller" : `timed out while queued after ${Math.round(timeoutMs / 1000)}s`;
					if (sessionKey) inFlightSessions.delete(sessionKey);
					return Promise.resolve(snapshot(run));
				}
				return launchNow(remaining);
			},
			resolve: deferred.resolve,
			cancel,
		};
		if (opts.signal?.aborted) {
			cancel("aborted by caller");
		} else {
			waitQueue.push(entry);
			log(`cross-worker ${id} queued (position ${waitQueue.length}/${MAX_QUEUED})`);
		}
		return { run: snapshot(run), done: deferred.promise };
	}

	let initialProc: AgentProcess;
	try {
		initialProc = spawnProc(resume);
		run.proc = initialProc;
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

	let firstUsed = false;
	const done = driveCrossWorker({
		run,
		spawnProc: resumeRef => {
			if (!firstUsed) {
				firstUsed = true;
				return initialProc;
			}
			return spawnProc(resumeRef);
		},
		text,
		runtimeId,
		selector,
		cwd,
		sessionKey,
		resume,
		timeoutMs,
		idleTimeoutMs,
		maxTurns,
		maxToolCalls,
		maxTokens,
		notifyOnDone: opts.notifyOnDone !== false,
		signal: opts.signal,
	});
	return { run: snapshot(run), done };
}

export async function runCrossWorker(opts: CrossWorkerOpts): Promise<CrossWorkerRun> {
	return startCrossWorker({ ...opts, notifyOnDone: false }).done;
}
