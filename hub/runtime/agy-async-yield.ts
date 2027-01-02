import { transcriptCompletedBeforeSteer, transcriptCompletedBeforeWake, transcriptFinalAnswer, transcriptSize, transcriptStamp, transcriptSteerInput } from "./agy-final-guard.ts";
import type { AgyUpdates } from "./agy-updates.ts";
import type { AgentEvent } from "./types.ts";

export const AGY_YIELD_DEBOUNCE_MS = 300;
const AGY_YIELD_POLL_MS = 250;
const AGY_YIELD_MAX_POLL_MS = 2_000;

const envMs = (key: string, fallback: number): number => {
	const n = Number(process.env[key]);
	return Number.isFinite(n) && n > 0 ? n : fallback;
};

export type AsyncYieldDeps = {
	transcriptFile: () => string | undefined;
	canYield: () => boolean;
	syncSubagents: () => void;
	onYield: () => void;
	debounceMs?: () => number;
	pollMs?: () => number;
};

/**
 * Watches an orchestrator `agy acp` turn while background `invoke_subagent` workers run.
 * `agy acp` keeps `session/prompt` open until every subagent finishes, even after the model
 * finishes writing `[later]` or answering an interleaved question. Once `transcript.jsonl`
 * records a completed `PLANNER_RESPONSE` with no tool calls after turn start, this guard
 * yields the turn to the hub without `session/cancel` so new prompts run immediately and
 * subagent completions still wake the open session.
 */
export function createAsyncYield(deps: AsyncYieldDeps) {
	let turnStartBytes = 0;
	let timer: Timer | undefined;
	let polls = 0;
	let lastCheckedStamp: string | undefined;

	const configuredDebounceMs = envMs("DOTZ_AGY_YIELD_MS", AGY_YIELD_DEBOUNCE_MS);
	const debounceMs = () => deps.debounceMs?.() ?? configuredDebounceMs;
	const pollMs = () => deps.pollMs?.() ?? Math.min(AGY_YIELD_POLL_MS, debounceMs());
	const nextPollMs = (attempt: number): number => {
		const base = pollMs();
		const cap = Math.max(base, Math.min(AGY_YIELD_MAX_POLL_MS, base * 8));
		return Math.min(cap, base * (1 << Math.min(3, Math.floor(attempt / 4))));
	};

	const clear = (): void => {
		clearTimeout(timer);
		timer = undefined;
		polls = 0;
	};

	const advanceCursor = (): void => {
		const file = deps.transcriptFile();
		turnStartBytes = file ? transcriptSize(file) : 0;
		lastCheckedStamp = undefined;
	};

	const arm = (delayMs: number): void => {
		clearTimeout(timer);
		timer = setTimeout(() => check(), Math.max(1, delayMs));
		timer.unref?.();
	};

	function check(): void {
		timer = undefined;
		if (!deps.canYield()) return;
		deps.syncSubagents();
		const stillWaiting = deps.canYield();
		const file = deps.transcriptFile();
		const st = file ? transcriptStamp(file) : undefined;
		const stamp = st ? `${st.mtimeMs}:${st.size}` : undefined;
		let finalText: string | undefined;
		let nextCursor: number | undefined;
		if (file && st && st.size > turnStartBytes && stamp !== lastCheckedStamp) {
			lastCheckedStamp = stamp;
			if (stillWaiting) finalText = transcriptFinalAnswer(file, turnStartBytes);
			if (!finalText) {
				const wake = transcriptCompletedBeforeWake(file, turnStartBytes);
				if (wake) {
					finalText = wake.text;
					nextCursor = wake.wakeEndBytes;
				}
			}
		}
		if (!finalText) {
			if (stillWaiting) arm(nextPollMs(polls++));
			return;
		}
		clear();
		if (nextCursor !== undefined) {
			turnStartBytes = nextCursor;
			lastCheckedStamp = undefined;
		} else {
			advanceCursor();
		}
		deps.onYield();
	}

	return {
		beginTurn(): void {
			clear();
			advanceCursor();
		},
		noteActivity(isFinalChunk: boolean): void {
			clear();
			if (!isFinalChunk || !deps.canYield()) return;
			arm(debounceMs());
		},
		checkBeforeWake(): number | undefined {
			const file = deps.transcriptFile();
			return file ? transcriptCompletedBeforeWake(file, turnStartBytes)?.wakeEndBytes : undefined;
		},
		advanceTo(bytes: number): void {
			clear();
			turnStartBytes = bytes;
			lastCheckedStamp = undefined;
		},
		disarm: clear,
	};
}

export type SteerFlushDeps = {
	updates: AgyUpdates;
	active: () => boolean;
	transcriptFile: () => string | undefined;
	transcriptSize: () => number;
	earliestActivePrompt: () => number | undefined;
	advanceCursors: (bytes: number) => void;
	push: (...events: AgentEvent[]) => void;
};

export function createSteerFlush(deps: SteerFlushDeps) {
	const pending: string[] = [];
	const flushedIds = new Set<number>();
	let cursorBytes = 0;
	let checkedBoundaryStamp: string | undefined;
	let checkedInputStamp: string | undefined;
	const u = deps.updates;
	const quiet = () => u.silent || u.compacting || u.replaying || u.aborting;
	const clearStamps = (): void => {
		checkedBoundaryStamp = undefined;
		checkedInputStamp = undefined;
	};
	const flushPending = (limit?: number): void => {
		if (!pending.length) return;
		const batch = limit === undefined ? pending.splice(0) : pending.splice(0, limit);
		deps.push(...batch.map(text => ({ type: "user" as const, text })));
	};
	return {
		hasPending: (): boolean => pending.length > 0,
		reset(bytes?: number): void {
			pending.length = 0;
			flushedIds.clear();
			clearStamps();
			if (bytes !== undefined) cursorBytes = bytes;
		},
		clearFlushed: (): void => void flushedIds.clear(),
		setCursor(bytes: number): void {
			cursorBytes = bytes;
			clearStamps();
		},
		enqueue(text: string): void {
			pending.push(text);
			clearStamps();
		},
		onUpdate(startsNewStep: boolean, kind: string): void {
			if (!pending.length || quiet()) return;
			const checkBoundary = startsNewStep && deps.active() && u.busy && !u.hasOpenTools() && u.hasPendingText();
			const checkInput = !u.hasPendingText() && (startsNewStep || kind === "agent_message_chunk");
			if (!checkBoundary && !checkInput) return;
			const file = deps.transcriptFile();
			const st = file ? transcriptStamp(file) : undefined;
			const stamp = st ? `${st.mtimeMs}:${st.size}` : undefined;
			if (checkBoundary) {
				if (st && file) {
					if (st.size > cursorBytes && stamp !== checkedBoundaryStamp) {
						checkedBoundaryStamp = stamp;
						const boundary = transcriptCompletedBeforeSteer(file, cursorBytes);
						if (boundary) {
							cursorBytes = boundary.steerEndBytes;
							clearStamps();
							deps.advanceCursors(boundary.steerEndBytes);
							const earliest = deps.earliestActivePrompt();
							if (earliest !== undefined) flushedIds.add(earliest);
							deps.push(...u.flushAnswer("end_turn"));
							flushPending(1);
							return;
						}
					}
				} else if (u.isTextSealed()) {
					const earliest = deps.earliestActivePrompt();
					if (earliest !== undefined) flushedIds.add(earliest);
					deps.push(...u.flushAnswer("end_turn"));
					flushPending(1);
					return;
				}
			}
			if (checkInput) {
				if (st && file) {
					if (st.size > cursorBytes && stamp !== checkedInputStamp) {
						checkedInputStamp = stamp;
						while (pending.length > 0) {
							const endBytes = transcriptSteerInput(file, cursorBytes, pending[0]!);
							if (endBytes === undefined) break;
							cursorBytes = endBytes;
							clearStamps();
							flushPending(1);
						}
					}
				} else if (kind === "tool_call") {
					flushPending();
				}
			}
		},
		onEarlierPromptDone(id: number, stopReason?: string): void {
			if (flushedIds.delete(id)) return;
			if (u.hasPendingText()) {
				const file = deps.transcriptFile();
				const boundary = file ? transcriptCompletedBeforeSteer(file, cursorBytes) : undefined;
				const nextBytes = boundary ? boundary.steerEndBytes : deps.transcriptSize();
				cursorBytes = nextBytes;
				deps.advanceCursors(nextBytes);
				deps.push(...u.flushAnswer(stopReason));
			}
			flushPending(1);
		},
		consumeFlushedId: (id: number): boolean => flushedIds.delete(id),
		onFinishTurn(clearOnly: boolean): void {
			flushedIds.clear();
			if (clearOnly) pending.length = 0;
			else flushPending();
		},
	};
}
