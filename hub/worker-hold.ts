import { statSync } from "node:fs";
import { runningSubagents, subagentsOf, type SubagentFile } from "./activity.ts";
import type { AgentProcess } from "./runtime/types.ts";

/** How long a restart that can wait holds for the background workers of an omp process: past it the restart goes ahead and cuts them. */
export const WORKER_HOLD_MS = 30 * 60_000;
const WORKER_HOLD_STEP_MS = 5_000;
export const WORKER_HOLD_SLEEP_GAP_MS = 30_000;

export const STALE_PARKED_MS = 30 * 60_000;
export const STALE_PARKED_BYTES = 150_000;
export const STALE_OLD_MS = 2 * 60 * 60_000;
export const STALE_OLD_BYTES = 80_000;

/** True when a parked rotate-only session file is stale and large enough that resuming it would pay a cold KV cache bust instead of a compact handover. */
export function staleRotatePrior(file: string, lastAt?: number, now = Date.now()): boolean {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch {
		// Missing or unreadable session file cannot be stale-rotated.
		return false;
	}
	const idleMs = now - (lastAt ?? st.mtimeMs);
	return (idleMs > STALE_PARKED_MS && st.size > STALE_PARKED_BYTES) || (idleMs > STALE_OLD_MS && st.size > STALE_OLD_BYTES);
}

/** Whether an agy-like process still holds yielded prompts awaiting an async subagent wake turn. */
export const hasYieldedPrompts = (proc: unknown): boolean => Boolean((proc as { hasYieldedPrompts?: () => boolean } | undefined)?.hasYieldedPrompts?.());

type Hold = { why: string; act: () => void; priority: number; since: number; lastTickAt: number; process: unknown; quietSince?: number };

function holdPriority(why: string, explicit?: number): number {
	if (explicit !== undefined) return explicit;
	if (/model chain|failover|account|pin/i.test(why)) return 3;
	if (/rotate|fresh session/i.test(why)) return 2;
	return 1;
}

/**
 * Holds a restart or a rotation of one session's process while its background workers run: omp/agy kill them with the process.
 * One hold at a time (the first request is the one carried out, later ones while it waits add nothing), re-checked every few
 * seconds, ended by the workers' end (plus optional wakeGraceMs / ready check for async wakeups), by the bound, or by the
 * process changing under it (a stop, an exit, a restart of its own).
 */
export function createWorkerHold(deps: {
	process: () => unknown;
	live: () => number;
	log: (line: string) => void;
	boundMs?: number;
	sleepGapMs?: number;
	wakeGraceMs?: number | (() => number);
	ready?: () => boolean;
}) {
	const bound = deps.boundMs ?? WORKER_HOLD_MS;
	const sleepGapMs = deps.sleepGapMs ?? WORKER_HOLD_SLEEP_GAP_MS;
	const grace = (): number => Math.max(0, typeof deps.wakeGraceMs === "function" ? deps.wakeGraceMs() : (deps.wakeGraceMs ?? 0));
	const isReady = (): boolean => (deps.ready ? deps.ready() : true);
	let hold: Hold | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	function check(): void {
		timer = undefined;
		const h = hold;
		if (!h) return;
		if (deps.process() !== h.process) {
			hold = undefined;
			return;
		}
		const now = Date.now();
		const gap = now - h.lastTickAt;
		h.lastTickAt = now;
		if (gap > sleepGapMs) {
			h.since = Math.min(now, h.since + gap);
			if (h.quietSince !== undefined) h.quietSince = Math.min(now, h.quietSince + gap);
		}
		const waited = now - h.since;
		if (deps.live() > 0) {
			h.quietSince = undefined;
			if (waited < bound) {
				timer = setTimeout(check, WORKER_HOLD_STEP_MS);
				return;
			}
			hold = undefined;
			deps.log(`background workers still run after ${Math.round(waited / 60_000)} min; going ahead and cutting them`);
			h.act();
			return;
		}
		const g = grace();
		if (waited < bound && (g > 0 || !isReady())) {
			h.quietSince ??= now;
			const quiet = now - h.quietSince;
			if (quiet < g || !isReady()) {
				const step = !isReady() ? WORKER_HOLD_STEP_MS : Math.max(250, Math.min(WORKER_HOLD_STEP_MS, g - quiet));
				timer = setTimeout(check, step);
				return;
			}
		}
		hold = undefined;
		if (!isReady()) deps.log(`async wake still pending after ${Math.round(waited / 60_000)} min; going ahead`);
		h.act();
	}

	function run(why: string, act: () => void, priority?: number): void {
		const prio = holdPriority(why, priority);
		if (hold) {
			if (deps.process() === hold.process) {
				if (prio >= hold.priority) {
					deps.log(`${why}: coalesced onto pending hold (replacing "${hold.why}")`);
					hold.why = why;
					hold.act = act;
					hold.priority = prio;
				}
				return;
			}
			cancel();
		}
		const live = deps.live();
		if (live === 0 && isReady()) return act();
		const t = Date.now();
		if (live > 0) {
			deps.log(`${why}: waiting for ${live} background worker(s), at most ${Math.round(bound / 60_000)} min`);
			hold = { why, act, priority: prio, since: t, lastTickAt: t, process: deps.process() };
		} else {
			deps.log(`${why}: waiting for async wake, at most ${Math.round(bound / 60_000)} min`);
			hold = { why, act, priority: prio, since: t, lastTickAt: t, process: deps.process(), quietSince: t };
		}
		timer = setTimeout(check, WORKER_HOLD_STEP_MS);
	}

	function cancel(): void {
		clearTimeout(timer);
		timer = undefined;
		hold = undefined;
	}

	return { run, cancel, waiting: (): boolean => hold !== undefined };
}

/** What the gateway knows of one session's omp workers: the subagents its frames report and the process's own word that async work can still wake it (`awaitingAsync`). Only omp's process is asked; OmO and claude count nothing here. */
export function createOmpFeed(deps: { source: string; process: () => AgentProcess | undefined; omp: () => boolean; free: () => boolean }) {
	const count = (): number => Math.max(runningSubagents(deps.source), deps.process()?.awaitingAsync?.() ? 1 : 0);
	return {
		count,
		tasks: (): number => runningSubagents(deps.source),
		live: (): number => (deps.omp() ? count() : 0),
		list: (): SubagentFile[] => (deps.omp() ? subagentsOf(deps.source) : []),
		/** A note into the running process, steering the turn it is in; false when no process takes it now (none, or it is rotating, restarting or compacting). */
		tell(text: string): boolean {
			const proc = deps.process();
			if (!proc || !deps.free()) return false;
			proc.send(text, "steer");
			return true;
		},
	};
}
