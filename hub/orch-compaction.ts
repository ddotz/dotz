import { log, now } from "./config.ts";
import { type CompactPort, type Ctx, flushCompact, requestCompact } from "./context.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter } from "./runtime/types.ts";

export const COMPACT_DEADLINE_MS = 5 * 60_000;
export const COMPACT_ABORT_GRACE_MS = 60_000;
export const WAIT_ONLY_OWNER_DEADLINE_MS = 45_000;
export const COMPACT_SLEEP_GAP_MS = 30_000;

export type CompactionHost = {
	who: string;
	orch: { status: string; ctx: Ctx };
	proc: () => AgentProcess | undefined;
	adapter: () => RuntimeAdapter | undefined;
	compactAt: () => number;
	instructions: () => string;
	rotate: () => void;
	rotateWhenFree: () => void;
	restart: (why: string) => void;
	compacted: () => void;
	liveWorkers?: () => number;
	tickMs?: number;
	sleepGapMs?: number;
};

type Stage = "running" | "asked" | "gaveUp";

/** The compaction policy of one orchestrator session: how a compaction is asked for, how its end is read, and what happens to one that never ends. */
export function createCompaction(h: CompactionHost) {
	const expectedTickMs = Math.max(0, h.tickMs ?? 60_000);
	const sleepGapMs = h.sleepGapMs ?? COMPACT_SLEEP_GAP_MS;
	let retried = false;
	let checkCompacted = false;
	let stage: Stage = "running";
	let startedAt = 0;
	let askedAt = 0;
	let lastTickAt = 0;
	let waitDueAt = 0;
	let waitOnlyTimer: ReturnType<typeof setTimeout> | undefined;
	const clearWaitTimer = (): void => {
		clearTimeout(waitOnlyTimer);
		waitOnlyTimer = undefined;
		waitDueAt = 0;
	};
	const ctx = (): Ctx => h.orch.ctx;
	const active = (): boolean => ctx().compaction.state === "queued" || ctx().compaction.state === "compacting";
	const shiftTimestamps = (nowMs: number, shiftMs: number): void => {
		startedAt = Math.min(nowMs, startedAt + shiftMs);
		if (askedAt > 0) askedAt = Math.min(nowMs, askedAt + shiftMs);
		const ahead = ctx().ahead;
		if (ahead?.ownerWaitingAt) ahead.ownerWaitingAt = Math.min(nowMs, ahead.ownerWaitingAt + shiftMs);
	};
	const recycleWaitOnly = (): void => {
		clearWaitTimer();
		if (!h.proc() || ctx().compaction.state !== "compacting" || !ctx().ahead || stage === "gaveUp") return;
		stage = "gaveUp";
		const secs = Math.round(WAIT_ONLY_OWNER_DEADLINE_MS / 1000);
		log(`${h.who} ahead-of-time compaction blocked owner prompt for ${secs}s; recycling process to resume`);
		h.restart(`ahead-of-time compaction did not finish within ${secs}s after owner prompt`);
	};
	const armWaitTimer = (delayMs: number): void => {
		clearWaitTimer();
		const ms = Math.max(1, delayMs);
		waitDueAt = Date.now() + ms;
		waitOnlyTimer = setTimeout(() => {
			const nowMs = Date.now();
			const over = nowMs - waitDueAt;
			if (over > sleepGapMs) {
				lastTickAt = nowMs;
				shiftTimestamps(nowMs, over);
				const ahead = ctx().ahead;
				if (ahead?.ownerWaitingAt) {
					const rem = WAIT_ONLY_OWNER_DEADLINE_MS - (nowMs - ahead.ownerWaitingAt);
					if (rem > 0) return armWaitTimer(rem);
				}
			}
			recycleWaitOnly();
		}, ms);
	};
	const port: CompactPort = {
		idle: () => h.orch.status === "idle" && !(h.liveWorkers?.() ?? 0),
		compact: () => {
			clearWaitTimer();
			const nowMs = Date.now();
			stage = "running";
			startedAt = nowMs;
			askedAt = 0;
			lastTickAt = nowMs;
			h.proc()?.compact(h.instructions());
		},
		refreshUsage: () => h.proc()?.refreshUsage(),
		abort: () => h.proc()?.abortCompaction?.(),
		get waitOnly() { return Boolean(h.adapter()?.caps.restCompact); },
		onOwnerWait: () => {
			if (!port.waitOnly || waitOnlyTimer || ctx().compaction.state !== "compacting" || !ctx().ahead) return;
			armWaitTimer(WAIT_ONLY_OWNER_DEADLINE_MS);
		},
	};
	const mustCompact = (): boolean => h.adapter()?.caps.contextLimit === "compact" && ctx().tokens > h.compactAt();

	return {
		port,
		active,
		reset: (): void => {
			retried = false;
			askedAt = 0;
			lastTickAt = 0;
			clearWaitTimer();
		},
		limit(rotateInstead: boolean): void {
			if (!rotateInstead && h.adapter()?.caps.contextLimit === "compact") {
				log(`${h.who} context ${ctx().tokens} tokens > ${h.compactAt()}; compacting in place`);
				requestCompact(ctx(), port);
			} else h.rotate();
		},
		onUsage(tokens: number | undefined): void {
			if (!checkCompacted || tokens === undefined || tokens >= (ctx().compaction.tokensBefore ?? Infinity)) return;
			checkCompacted = false;
			log(`${h.who} compaction left ${tokens} tokens (compaction point ${h.compactAt()})`);
			if (tokens * 2 > h.compactAt()) h.rotateWhenFree();
		},
		onEnd(ev: Extract<AgentEvent, { type: "compaction" }>): void {
			clearWaitTimer();
			askedAt = 0;
			lastTickAt = 0;
			if (ev.state === "done") {
				retried = false;
				checkCompacted = true;
				h.compacted();
			} else if (mustCompact() && /retry compaction/i.test(ev.error) && !retried) {
				retried = true;
				log(`${h.who} compaction raced a session write (${ev.error.slice(0, 120)}); retrying at the next idle point`);
				ctx().compaction = { state: "queued", at: now() };
				if (h.orch.status === "idle") flushCompact(ctx(), port);
			} else if (mustCompact()) {
				log(`${h.who} compaction failed (${ev.error.slice(0, 160)}); moving to a fresh session with a handover`);
				h.rotateWhenFree();
			}
		},
		tick(): void {
			const nowMs = Date.now();
			const p = h.proc();
			if (!p || ctx().compaction.state !== "compacting" || stage === "gaveUp") {
				lastTickAt = nowMs;
				return;
			}
			if (lastTickAt > 0) {
				const delta = nowMs - lastTickAt;
				if (delta > expectedTickMs + sleepGapMs) shiftTimestamps(nowMs, delta);
			}
			lastTickAt = nowMs;
			if (port.waitOnly && ctx().ahead?.ownerWaitingAt && nowMs - ctx().ahead!.ownerWaitingAt! >= WAIT_ONLY_OWNER_DEADLINE_MS) {
				return recycleWaitOnly();
			}
			const ran = nowMs - startedAt;
			if (ran < COMPACT_DEADLINE_MS) return;
			const minutes = Math.round(ran / 60_000);
			if (stage === "running" && p.abortCompaction) {
				stage = "asked";
				askedAt = nowMs;
				log(`${h.who} compaction has run ${minutes} min; asking the runtime to cancel it`);
				return p.abortCompaction();
			}
			if (stage === "asked" && nowMs - askedAt < COMPACT_ABORT_GRACE_MS) return;
			stage = "gaveUp";
			log(`${h.who} compaction has run ${minutes} min with no answer; starting over in a new process`);
			if (ctx().tokens > h.compactAt()) h.rotate();
			else h.restart(`compaction did not end in ${minutes} min`);
		},
	};
}
