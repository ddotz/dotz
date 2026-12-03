import { transcriptFinalAnswer, transcriptSize } from "./agy-final-guard.ts";

export const AGY_YIELD_DEBOUNCE_MS = 300;
const AGY_YIELD_POLL_MS = 250;
const AGY_YIELD_MAX_POLLS = 8;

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

	const configuredDebounceMs = envMs("DOTZ_AGY_YIELD_MS", AGY_YIELD_DEBOUNCE_MS);
	const debounceMs = () => deps.debounceMs?.() ?? configuredDebounceMs;
	const pollMs = () => deps.pollMs?.() ?? Math.min(AGY_YIELD_POLL_MS, debounceMs());

	const clear = (): void => {
		clearTimeout(timer);
		timer = undefined;
		polls = 0;
	};

	const advanceCursor = (): void => {
		const file = deps.transcriptFile();
		turnStartBytes = file ? transcriptSize(file) : 0;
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
		if (!deps.canYield()) return;
		const file = deps.transcriptFile();
		const finalText = file ? transcriptFinalAnswer(file, turnStartBytes) : undefined;
		if (!finalText) {
			if (++polls < AGY_YIELD_MAX_POLLS) arm(pollMs());
			return;
		}
		clear();
		advanceCursor();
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
		disarm: clear,
	};
}
