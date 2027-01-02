// The seam between the hub's policy (state machines, pause/retry, watchdog, rotation, handover) and one agent runtime.
// The hub only sends commands through an AgentProcess and only reads AgentEvents; frame formats, spawn arguments,
// per-run config files and session-file layout belong to the adapter of that runtime (omp.ts, claude.ts).
import type { Activity } from "../events.ts";
import type { ProviderErrorKind } from "../providers.ts";

export type RuntimeId = "omp" | "claude" | "codex" | "omo" | "agy";
export type Role = "orchestrator" | "lane";

// What the hub may rely on without asking the runtime; hub code reads these instead of testing for a runtime id.
export interface RuntimeCaps {
	steer: "native" | "interrupt-only" | "queue-only"; // inserting a message into a running turn
	subagents: "live" | "transcript-only" | "none"; // task workers reported while they run
	contextNumbers: "exact" | "estimate" | "none"; // token count and window of the session
	compact: "rpc" | "slash" | "none"; // how a compaction is requested
	sessionTranscript: boolean; // recentExchanges() can read a saved session
	promptCacheKeepalive: boolean; // an idle ping inside the provider's cache TTL pays off
	// How the orchestrator's context is kept small past rotate_tokens: "compact" = in place, so the session keeps its own
	// memory of the work (a fresh session only when compaction fails, the model changes or at the nightly handover);
	// "rotate" = a fresh session with a handover of recent exchanges.
	contextLimit?: "compact" | "rotate";
	extension?: boolean; // dotz's extension runs in the agent process, so its session hooks (the lane's contract re-read after a compaction) fire
	abortCompact?: boolean; // a running compaction can be cancelled at once without harming the session (OmO abort_compaction)
	restCompact?: boolean; // cannot abort a compaction, but may start one at rest (an owner message then waits for it to end): omp
	// The orchestrator's static contract (identity and MODE) goes in the process's system prompt, not its first message: a compaction leaves the system
	// prompt alone and a resume builds it from the same text, so its prompt cache holds (omp). Without it both stay in the first message (OmO, claude).
	modeInSystem?: boolean;
	resumeKeepsSystem?: boolean;
	/**
	 * The process can load the coding harness payload when SpawnOpts.codingHarness names it (hub/done-gate.ts), and how: "extensions" (omp: the payload's
	 * extensions, and the dotz extension bootstraps the gate for the orchestrator's task workers), "plugin" (Claude Code: the payload folder as a plugin,
	 * whose hooks guard and gate the lane), "agy-plugin" (agy: an agy plugin built from the payload's agy adapter in a gemini folder dotz owns).
	 * A lane's mode switch needs it.
	 */
	doneGate?: "extensions" | "plugin" | "agy-plugin";
	ownerHooks?: boolean;
	/** The runtime includes a built-in image generation/editing model (Antigravity's Nano Banana 2 via image-generator). */
	imageGen?: { model: string };
}

// One row of the terminal view, before the hub stamps time and source on it and scrubs secrets.
export type ActivityRow = Omit<Activity, "ts" | "kind" | "source">;

// A task worker's state as the runtime reported it, normalised; the hub keeps the list (activity.ts).
export type SubagentUpdate = { id: string; agent?: string; description?: string; status: "running" | "done" | "failed" | "aborted"; tool?: string; intent?: string; transcript?: string; model?: string; thinking?: string; name?: string; ctxTokens?: number; ctxWarn?: boolean };

export type AgentError = {
	text: string;
	kind: ProviderErrorKind | undefined;
	// The turn died inside a compaction: recovered by restarting on the same session, not by the retry policy.
	compaction: boolean;
};

export type AgentEvent =
	// Any output at all arrived from the process (first event of every frame): the stall detector's life sign.
	| { type: "alive" }
	| { type: "turn_start"; refused?: boolean }
	| { type: "turn_end" }
	// A user message entered the session (the owner's prompt, a note, a gateway prompt).
	| { type: "user"; text: string }
	// An assistant message ended; `text` is its text blocks, `stop` how it ended.
	| { type: "assistant"; text: string; stop: "stop" | "length" | "aborted" | "other" }
	| { type: "assistant"; text: string; stop: "error"; error: AgentError }
	| { type: "text_delta"; delta: string }
	| { type: "activity"; row: ActivityRow }
	| { type: "subagent"; update: SubagentUpdate }
	// The session spawned background workers (OmO's task tool), and OmO told it these workers finished.
	| { type: "workers_spawned"; workers: { id: string; description?: string }[] }
	| { type: "workers_done"; ids: string[] }
	// The session passed a message to running or finished workers (OmO's task_send).
	| { type: "workers_steered"; ids: string[] }
	// The runtime switched to the next model of a fallback chain after a request failed; `worker` when it was a task worker's model.
	| { type: "fallback"; from: string; to: string; reason?: string; worker?: boolean }
	// What one finished model request consumed (`usd` only when the runtime could price it); the hub counts it against per-entry spend caps.
	| { type: "spend"; tokens: number; usd?: number }
	// New context numbers; either field may be missing.
	| { type: "usage"; tokens?: number; window?: number }
	// `done`/`error` with requested=true answer a compact(); an error with requested=false is a compaction the runtime ran by itself.
	| { type: "compaction"; state: "done"; tokensBefore?: number }
	| { type: "compaction"; state: "error"; error: string; requested: boolean }
	// The session this process runs in, as answered by refreshSession(): its file (omp's and OmO's session file, agy's transcript), which
	// the hub resumes only while it exists.
	| { type: "session"; ref: string };

export type SendMode = "prompt" | "steer" | "followUp";

export interface AgentProcess {
	readonly pid: number | undefined;
	// Settles when the process is gone, independent of the event stream, so a stalled stream never delays exit handling.
	readonly exited: Promise<number>;
	// Read once, from the start; ends when the process closes its output.
	readonly events: AsyncIterable<AgentEvent>;
	// prompt: a new turn; followUp: queued behind a running turn; steer: injected into the running turn.
	send(text: string, mode: SendMode): void;
	// clearQueue: the owner's stop; a runtime that holds queued messages of its own (OmO) drops them too, so no turn starts from them.
	abort(clearQueue?: boolean): void;
	// Cancels a requested compaction that is running (the compact answer then reports it as cancelled); only where caps.abortCompact.
	abortCompaction?(): void;
	// The hub calls this only when the process is idle (a runtime may cut a running turn short to compact). `instructions`: how the
	// summary is to be written (OmO: RPC customInstructions); a runtime without such a channel ignores it.
	compact(instructions?: string): void;
	// Ask for fresh context numbers / the session reference; answered by a usage / session event.
	refreshUsage(): void;
	refreshSession(): void;
	// Switch the running process to another model (`provider/id[:thinking]`) without restarting it; absent = the runtime cannot,
	// and the hub then leaves a fallback in place until the process restarts.
	setModel?(selector: string): void;
	// Start receiving task-worker updates (subagent events).
	watchSubagents(): void;
	awaitingAsync?(): boolean;
	cancelWorker?(id: string): Promise<{ cancelled: boolean }>;
	// `force` is the unignorable kill; the hub decides when to escalate.
	kill(force?: boolean): void;
}

export interface SpawnOpts {
	role: Role;
	cwd: string;
	// The model selector as the hub stores it (omp: `provider/id:thinking`).
	model: string;
	// The orchestrator's task workers' model when it differs from `model` (a conversation on its own model keeps main's workers).
	workers?: string;
	// Session reference to resume (a file path for omp); fresh session when absent.
	resume?: string;
	// Added to the hub's own environment (role markers read by the dotz extension).
	env: Record<string, string>;
	// Appended to the system prompt of this process (the steer-mark rule, hub/steer-mark.ts; with caps.modeInSystem also the orchestrator's identity and MODE); survives compaction, unlike a prompt.
	systemNote?: string;
	// Model selectors tried in order after `model` fails at request time; empty/absent = no fallback.
	fallback?: string[];
	// The hub switches models itself (conditional entries, spend caps): the runtime must not walk a fallback chain of its own for this process.
	hubSwitches?: boolean;
	// Lane-only: where the runtime may keep per-run files, and the lane's worker/compaction settings.
	lane?: { name: string; dir: string; workerModel: string; workerFallback?: string[]; compactAt: number; keepRecent: number; workerSlots?: number };
	crossWorker?: boolean;
	crossWorkerMode?: "readonly" | "edit";
	maxTurns?: number;
	/** The coding harness payload folder this process loads (`CodingHarness` in hub/done-gate.ts), any role. The hub hands it to a coding-mode lane and to nothing else. */
	codingHarness?: string;
	/** Persistent `<coreDir>` (`<DATA_DIR>/dotz-core`) for `HARNESS_AGENT_HOME` when `codingHarness` is an ephemeral compiled pack dir. */
	codingHarnessHome?: string;
}

// What a runtime's `detect()` finds on this machine; `reason` says why it is not installed.
export type DetectResult = { installed: boolean; version?: string; path?: string; reason?: string };

export interface RuntimeAdapter {
	id: RuntimeId;
	caps: RuntimeCaps;
	start(o: SpawnOpts): AgentProcess;
	classifyError(text: string): ProviderErrorKind | undefined;
	systemAppend?(role: Role, opts?: Pick<SpawnOpts, "env">): string | undefined;
	// The selector this runtime really runs for a hub selector when it picks its own model (agy: `agy/gemini-4-neon-high` for an OmO
	// model); absent = it runs the selector as given. What the web, the cards and hub.log show as the model a process runs.
	runsOn?(selector: string): string;
	// The most recent user messages and final answers of a saved session, the body of a handover into a fresh one; undefined when unreadable.
	recentExchanges(sessionRef: string): string | undefined;
	// The summary the runtime wrote at its latest compaction of a saved session (carried into the handover); a runtime without one leaves it out.
	lastCompactionSummary?(sessionRef: string): string | undefined;
	// Whether that summary is out of date: a real exchange after it, or exchanges and no summary at all; false when unreadable. A runtime without it is never stale.
	summaryStale?(sessionRef: string): boolean;
	// Is the runtime's CLI installed here, and which version (a short `--version` run); never throws.
	detect(): Promise<DetectResult>;
	// Why a coding lane on this runtime must start the way it did before the coding harness (no payload, no isolation), or undefined to load it.
	harnessBlocked?(): string | undefined;
}
