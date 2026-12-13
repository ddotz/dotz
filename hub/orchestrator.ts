// The gateway-hosted dotz orchestrator: one headless agent session (cwd = data dir) that receives every
// owner message and lane report. Also does the omonyang session-doctor duties for it: resume after a rate limit at
// retry-after, restart after a crash (max 3 per 10 min), and rotate to a fresh session with a handover past 50MB.
// The agent itself runs behind a runtime adapter (hub/runtime): this module is policy and talks to it only through
// an AgentProcess and its events.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { ledgerIn, loadLedger, openRequestsBlock } from "./recall-parts.ts";
import { createNightly } from "./nightly-fresh.ts";
import { emitEventActivity, endSubagents, statusActivity } from "./activity.ts";
import { pendingAsksBlock } from "./asks.ts";
import { workersOf } from "./lanegates.ts";
import { AGY_IDLE_ROTATE_TOKENS, cfg, chainAfter, compactAtFor, DATA_DIR, DOTZ_ROOT, fallbackChain, HUB_TOKEN, log, now, orchestratorModel, parseSelector, rotateTokensFor, selectorOf, TZ, tzLabel, writeAtomic } from "./config.ts";
import { readState } from "./statefile.ts";
import { isNote, msg } from "./i18n.ts";
import { markSteers, steerContract, steerToken } from "./steer-mark.ts";
import { compactInstructions } from "./compact-instructions.ts";
import { abandonCompact, abortAhead, type Compaction, flushCompact, newCtx, noteEvent, requestAhead, requestCompact, restAhead, restBlockers, restRotateDue, type RestFacts } from "./context.ts";
import { limitPauseState, limitWatchNow } from "./limit-watch.ts";
import { stalePauseEnded } from "./pause-ended.ts";
import { anthropicUsage, type ProviderErrorKind, rateLimitDelay, TRANSIENT_RETRIES, transientBackoff } from "./providers.ts";
import { setActiveModelReader } from "./usage-primary.ts";
import { pinnedLimitNotice } from "./accounts-api.ts";
import { authStamp, blockText, limitAccount, limitKind, markTold, noteBlock, noteRecovered, ownerRetryMs, providerOf, recoveryText, watchAuth } from "./limit-alert.ts";
import { markDeep } from "./deepmark.ts";
import { adapters, runningModel, runtimeFor, runtimeSupportsModel } from "./runtime/index.ts";
import { createOmpFeed, createWorkerHold, hasYieldedPrompts, staleRotatePrior } from "./worker-hold.ts";
import { writeOrchestratorProfile } from "./runtime/omo.ts";
import { atTime, Chain, ERROR_STREAK_STOP, ErrorStreak, failsOver, failureReason, hubChain, keyedSelector, type Move, quotaResetAt, Reverter, revertWhy, runtimeChained } from "./fallback.ts";
import type { AgentError, AgentProcess, RuntimeAdapter } from "./runtime/types.ts";
import { orchestratorTurnStarted } from "./notices.ts";
import type { OrchError } from "./orch-error.ts";
import { createCompaction } from "./orch-compaction.ts";
import { createErrorEpisode } from "./orch-episode.ts";
import { LATER_LINE, stripLater } from "./tone.ts";
import { checkSoon as checkAccountSoon } from "./account-rules.ts";
import { createPromptSync, handover, lastAnswerAt, modeContract, multiRuntimeNote, newOrchState, type PromptSync, recallText, startedIndex } from "./orchestrator-parts.ts";
import { noteModelChange } from "./model-guard.ts";
import { mediaPromptNote } from "./media-models.ts";
import { orchStuck, takeSnapshot } from "./stuck.ts";
import { createOwnerCancel, stopFound, type StopFound } from "./ownerstop.ts";

const ROTATE_BYTES = 50e6;
// The compaction point of a session: the running model's own (config context.models, the 컨텍스트 screen) or
// orchestrator.rotate_tokens; the factory re-reads it at every idle point, so a saved value applies from the next turn.
export const orchestratorCompactAt = (model = "", runtimeId = runtimeFor("orchestrator").id): number => compactAtFor(model || main.orch.activeModel || selectorOf(orchestratorModel()), rotateTokensFor(runtimeId));
export const MAX_RESTARTS = 3;
export const RESTART_WINDOW_MS = 10 * 60_000;
// pausedUntil: a usage-limit pause, so a gateway restart inside it holds messages instead of replaying them into the limit.
// activeModel: the selector the session's process ran (a fallback entry's too); apiSince: an API-key episode is on (its
// start was announced, its end is announced once a turn succeeds on a non-key entry).
type Saved = { sessionFile?: string; model?: string; runtime?: string; pausedUntil?: string; pausedKind?: "owner"; pausedAuth?: number; activeModel?: string; apiSince?: string; promptSync?: PromptSync };

// Only the 5-hour and weekly windows: a scoped one (one model's slice, `scope`) is no reason to call the subscription unusable.
export const limitsUsable = (limits: { scope?: string; amount: { remaining: number } }[]): boolean => limits.filter(l => !l.scope).every(l => l.amount.remaining >= 1);

export const subscriptionCheck = {
	usable: async (): Promise<boolean | undefined> => {
		const r = await anthropicUsage("orchestrator").catch(() => undefined);
		if (!r || r.problem || !r.limits.length) return undefined;
		return limitsUsable(r.limits);
	},
};

// The tiny turn that tests a resumed orchestrator when no owner request was open to replay; it answers "-" (never posted).
export const PROBE_TEXT = "[dotz gateway] 연결 확인입니다. 아무 작업도 하지 말고 '-' 한 글자로만 답하세요.";

// A failed keepalive ping is not retried, failed over or alerted (2026-10-20 12:14 KST: one ping on a dead network ran four
// 5-minute retries, twice, and told the owner the model had stopped): it only kept a cache warm, so the next real message is
// the next try. Usage limits and owner-fixable errors still go through the normal path (they pause and hold messages).
export const keepaliveErrorDropped = (kind: ProviderErrorKind): boolean => kind !== "rate" && kind !== "owner";

// Keepalive (as on the earlier secretary): the 1h prompt cache would expire after an idle hour and the next message would
// re-write the whole prefix at 2x. A ping at 50-58 min idle costs a 0.1x read, so pinging wins for any gap shorter than
// ~18 pings; after KEEPALIVE_MAX consecutive pings (a night or longer away) the cache is allowed to expire.
export const KEEPALIVE_FROM_MS = Number(process.env.DOTZ_KEEPALIVE_FROM_MS ?? 50 * 60_000);
export const KEEPALIVE_TO_MS = Number(process.env.DOTZ_KEEPALIVE_TO_MS ?? 58 * 60_000);
export const KEEPALIVE_MAX = 12;

// What keeps a requested gateway restart waiting: a turn, or a compaction queued or running (2026-10-20 19:47 KST: a restart
// 1 s after "compacting in place" lost the compaction, and the session came back at 244K tokens).
export function orchBusy(o: Pick<typeof orch, "status" | "ctx"> = orch): string | undefined {
	if (o.status === "working" || o.status === "starting") return "orchestrator";
	if (o.ctx.compaction.state === "queued" || o.ctx.compaction.state === "compacting") return "orchestrator compaction";
	return undefined;
}

// One orchestrator instance: `main` (the gateway's session, every module's default) or a conversation's own session
// (hub/convsessions.ts). key: "main" or the conversation key; stateFile: where its Saved state lives; source: its activity
// source ("orchestrator" for main, "conv:<key>"); keepalive: whether it pings to keep the 1h prompt cache; env: extra
// environment for its process (DOTZ_CONV); scope: a paragraph its start prompt ends with; seed: what a brand-new session is
// handed with its first prompt (the conversation's recent history), in the steer slot a handover uses; asks: whether the
// lane questions still waiting for the owner ride along (main only: a conversation answers here and nothing else); model: the
// conversation's own selector, when the owner picked one (else it inherits main's).
export type OrchOpts = { key: string; stateFile: string; source: string; keepalive: boolean; env?: Record<string, string>; scope?: () => string; seed?: (joined?: boolean) => string; light?: boolean; joinFirst?: boolean; skipOpen?: () => Set<string>; asks?: boolean; model?: () => string | undefined; restBlocked?: () => boolean };
export function createOrchestrator(opts: OrchOpts) {
	const who = opts.key === "main" ? "orchestrator" : `conversation session ${opts.key}`;
	// A conversation's session is handed its own prompts only: another conversation's pending question in it is what made a
	// window answer out of someone else's context (owner 2026-11-03: "대화창 간에 서로 답변 꼬임").
	const carriesAsks = opts.asks !== false;
	const chosen = () => (opts.model?.() ? parseSelector(opts.model()!) : orchestratorModel());
	const workersFor = (model: string): string => workersOf(opts.model?.() ? selectorOf(orchestratorModel()) : model);
	// This session's compaction point, from the model it is running now (config context.models or orchestrator.rotate_tokens).
	const compactAt = () => compactAtFor(orch.activeModel || selectorOf(chosen()), rotateTokensFor(adapter?.id ?? runtimeFor("orchestrator").id));
	const orch = newOrchState();
	let proc: AgentProcess | undefined;
	// The running turn stopped on a provider error (a usage limit, a dead login, a failure past its retries): its request was not
	// answered and must stay open for the retry, not be closed as a turn that wrote nothing (prompts.ts settleTurn).
	let turnFailed = false;
	// The runtime of the running process, chosen at each start().
	let adapter: RuntimeAdapter | undefined;
	const orchestratorPid = (): number | undefined => proc?.pid;
	const feed = createOmpFeed({ source: opts.source, process: () => proc, omp: () => adapter?.id === "omp" || adapter?.id === "agy", free: () => !rotating && !restarting && !compacting() });
	const { count: workerCount, tasks: taskCount, live: liveWorkers, list: ompWorkers, tell } = feed;
	const hold = createWorkerHold({ process: () => proc, live: liveWorkers, log: line => log(`${who} ${line}`), wakeGraceMs: () => (adapter?.caps.contextLimit === "rotate" || adapter?.id === "agy" ? 15_000 : 0), ready: () => !hasYieldedPrompts(proc) });
	const restartSafe = (why: string): void => hold.run(why, () => restart(why));
	function restartWhenFree(why: string): boolean {
		let went = false; hold.run(why, () => (orch.status === "working" ? (pendingRestart = why) : (restart(why), (went = true))));
		return went;
	}
	// A turn with no progress for stuckTurnMs() is aborted (its request stays open), then restarted when the abort does not end it (hub/stuck.ts).
	const stuck = orchStuck({ key: opts.key, pid: orchestratorPid, sessionFile: () => orch.sessionFile, working: () => orch.status === "working", busy: () => workerCount() > 0, asyncWait: () => adapter?.id === "agy", abort: () => ((turnFailed = true), proc?.abort()), restart: why => restart(why, true), alert: text => onAlert(text) });
	let stopping = false;
	let rotating = false;
	let restarting = false;
	let pendingRestart = "";
	// A model/effort change made while a turn or a compaction ran: switched in place at turn_end / when the compaction ends (applyModelChange).
	let pendingModel = false;
	let turnsSinceStart = 0, joinNext = false, inBootstrap = false, bootstrapPrefix = "", bootstrapLater = "", deferBootstrap = false, pendingBootstrap = "";
	let lastTurnEnd = Date.now();
	let keepalives = 0;
	let inKeepalive = false;
	const held: { text: string; header: boolean }[] = [];
	// Held prompts go out with the owner's messages first (`header` marks them), each group in arrival order (Array.sort is stable).
	const releaseHeld = (): void => void held.splice(0).sort((a, b) => Number(b.header) - Number(a.header)).forEach(h => sendOwner(h.text, h.header));
	// Owner prompts sent to the process while no turn has started since (cleared at turn_start). A process that exits or is
	// killed by the watchdog first would lose them (2026-10-21 01:02 KST: a web message sent during a compaction was never
	// answered), so they are held again and go to the next process.
	const unstarted: { text: string; header: boolean }[] = [];
	// A process started with a fallback chain: after a failed request the runtime may move to the next model by itself and
	// redo the turn, so the failure is acted on (pause, retry, alert) only when no such switch follows within a short grace.
	const FALLBACK_GRACE_MS = 3000;
	let chained = false;
	let errorHold: Timer | undefined;
	// The chain the hub drives itself (conditional entries, spend caps; hub/fallback.ts), with what is waiting for an idle moment.
	let chain: Chain | undefined;
	let capped: { move?: Move } | undefined;
	let continueAfterSwitch = false;
	// A chain switch in progress: the next start() begins a fresh session with a handover and a note on the new entry.
	let freshSwitch: { again: boolean } | undefined;
	// Whether the subscription's usage report says it can take requests (undefined: unknown), read once a minute while on an API key.
	let usable: boolean | undefined;
	// Going back to the configured model after the runtime moved the process to a fallback by itself (not when the hub drives a chain).
	const reverter = new Reverter();
	let startedModel = "", spawnWorkers = "";
	// Set when a compaction finished: the next owner message sent to the process carries the retain nudge once (no extra turn).
	let retainNext = false;
	// Set when a session was resumed (gateway or crash restart): the next owner message carries the lane questions still
	// waiting for the owner's answer once, as the session may not have heard them in full.
	let asksNext = false;
	const promptSync = createPromptSync(ps => save({ promptSync: ps }));
	// An owner prompt leads with one line of what runs now (lanes, workers), so the orchestrator need not poll for it; the
	// provider is registered by main.ts (lanes.ts would be an import cycle) and the line is empty when nothing runs.
	let turnHeader: () => string = () => "";
	const setTurnHeader = (fn: () => string): void => void (turnHeader = fn);
	// What the usage-limit resume note adds: the background workers that stalled meanwhile (outbound.ts, bgwork.ts takeStalled).
	let resumeExtra: () => string = () => "";
	const setResumeExtra = (fn: () => string): void => void (resumeExtra = fn);
	function sendOwner(text: string, header = false, mode: "followUp" | "steer" = "followUp"): void {
		settleRevert(false);
		const nudge = retainNext ? `\n\n${msg().retainNudge}` : "";
		const asks = asksNext && carriesAsks ? pendingAsksBlock() : "";
		const sync = promptSync.take(Boolean(proc));
		retainNext = false;
		asksNext = false;
		const line = header ? turnHeader() : "";
		const boot = pendingBootstrap ? `${pendingBootstrap}\n\n` : ""; pendingBootstrap = "";
		if (proc) unstarted.push({ text, header });
		proc?.send(boot + (line ? `${line}\n` : "") + text + nudge + (asks ? `\n\n${asks}` : "") + sync, mode);
	}
	// Switches the process back to its configured model once that is due: before a prompt starts a turn (a refusal, a provider
	// error, or a usage limit that has reset), or at an idle moment for a usage limit that has reset. Never in the middle of a turn.
	function settleRevert(idle: boolean): void {
		if (!proc?.setModel || chain || orch.status === "working" || orch.status === "rate-limited" || (idle && orch.status !== "idle")) return;
		const to = reverter.take(idle);
		if (!to) return;
		proc.setModel(to);
		workersFollow(to);
		orch.activeModel = to;
		const line = msg().modelReverted(parseSelector(to).model);
		log(`${who} ${line}`);
		onAlert(line);
	}
	// One line for the worklog when the runtime moves the orchestrator (or one of its task workers) to the next model of a fallback chain.
	let onNotice: (text: string) => void = () => {};
	const setNoticeHandler = (fn: (text: string) => void): void => void (onNotice = fn);
	let onAlert: (text: string) => void = () => {};
	const setAlertHandler = (fn: (text: string) => void): void => void (onAlert = fn);
	// An error episode begins: the owner is asked once (main.ts posts the [ask]).
	let onError: (e: OrchError) => void = () => {};
	const setErrorHandler = (fn: (e: OrchError) => void): void => void (onError = fn);
	// After any orchestrator restart: the owner's open prompts go in again (outbound.ts replayOpen); returns how many, and the
	// texts it took over (a held copy of those must not be sent a second time).
	// `stuckLead` (after a stuck turn) goes in front of the first text sent again.
	let onRestarted: (stuckLead?: string) => { replayed: number; texts: string[] } = () => ({ replayed: 0, texts: [] });
	const setRestartedHandler = (fn: typeof onRestarted): void => void (onRestarted = fn);
	let replayAfterStart = false;
	let spawnedAt: { at: number; how: "fresh" | "resumed" } | undefined;
	let probeAfterStart = false;
	const episode = createErrorEpisode({ who, agent: "orchestrator", orch, ask: e => onError(e), notice: text => onNotice(text) });
	const { markError, clearError } = episode;
	// One automatic resume: restart, and with no open request to replay, one tiny probe turn.
	function resumeAfterError(): void {
		clearTimeout(transientTimer); // a retry still pending would be a second resume
		transientTimer = undefined;
		probeAfterStart = true;
		replayAfterStart = true; // a parked session exited without asking for it
		restartWhenFree("automatic resume after an error");
	}
	// Nothing runs that the resume would cut, and the owner did not stop this session.
	const canResume = (): boolean => (orch.status === "idle" || orch.status === "stopped") && orch.stoppedBy !== "owner";
	// The owner's 재개 (the stopped banner, the paused line, the error ask's 다시 시작): the pause ends now instead of at its timer, the
	// process starts again, and the held or open requests go in; with none, one tiny probe turn tests the model. A success clears the
	// error and sends the one recovery line; a failure pauses again quietly (the stoppage was already announced).
	function resumeNow(why = "owner resume"): "resumed" {
		clearResume();
		if (orch.status === "rate-limited") {
			save({ pausedUntil: undefined, pausedKind: undefined, pausedAuth: undefined });
			orch.status = "idle";
			orch.rateLimitedUntil = "";
		}
		if (orch.error) orch.error.waiting = false;
		probeAfterStart = true;
		restart(why);
		return "resumed";
	}

	// Called when a turn ended and the orchestrator is idle again; main.ts sends the web messages queued for it.
	let onIdle: () => void = () => {};
	function setIdleHandler(fn: () => void): void {
		onIdle = fn;
	}

	// Messages that arrive while a turn runs are queued into the same agent run, so one run can answer several prompts.
	// Each user prompt and each final answer is reported as it happens, letting the gateway route every answer to the
	// channel that asked it instead of posting only the run's last text.
	let onPrompt: (text: string) => boolean | void = () => {};
	let onAnswer: (text: string) => void = () => {};
	let onText: (text: string) => void = () => {};
	let onTurnEnd: (failed: boolean) => void = () => {};
	function setAnswerHandlers(prompt: (text: string) => boolean | void, answer: (text: string) => void, text: (text: string) => void = () => {}, end: (failed: boolean) => void = () => {}): void {
		onText = text;
		onPrompt = prompt;
		onAnswer = answer;
		onTurnEnd = end;
	}

	// Background workers as the runtime reports them: spawned in this session, or finished (their result is what the next run reads).
	let onWorkersSpawned: (workers: { id: string; description?: string }[]) => void = () => {};
	let onWorkersDone: (ids: string[]) => void = () => {};
	let onWorkersSteered: (ids: string[]) => void = () => {};
	function setWorkerHandlers(spawned: typeof onWorkersSpawned, done: typeof onWorkersDone, steered: typeof onWorkersSteered): void {
		onWorkersSpawned = spawned;
		onWorkersDone = done;
		onWorkersSteered = steered;
	}

	const saved = (): Saved => { const r = readState(opts.stateFile, line => log(`${who} ${line}`)); return r.state === "ok" && r.value && typeof r.value === "object" && !Array.isArray(r.value) ? (r.value as Saved) : {}; };
	let currentModel = "";
	const save = (s: Saved) => writeAtomic(opts.stateFile, `${JSON.stringify({ ...saved(), ...s }, null, 2)}\n`);
	// Compaction needs an idle process: a runtime may abort a running turn to compact, so a busy orchestrator queues it until turn_end.
	const compaction = createCompaction({ who, orch, proc: () => proc, adapter: () => adapter, compactAt, instructions: compactInstructions, rotate, rotateWhenFree: () => (orch.status === "idle" ? rotate() : void (rotateWhenIdle = true)), restart: restartWhenFree, compacted: () => (retainNext = asksNext = true, promptSync.onCompacted()), liveWorkers });
	const compacting = compaction.active;

	// A failed request: a usage limit or a billing/auth problem pauses the orchestrator, a temporary provider error is retried with backoff.
	// With a hub-driven chain the next entry takes over first (a temporary error is retried a few times before that).
	function handleError(e: AgentError): void {
		if (chain && failsOver(e.kind) && !(e.kind === "transient" && transientTries < TRANSIENT_RETRIES)) void failOver(e).then(moved => !moved && legacyError(e));
		else legacyError(e);
	}
	function legacyError(e: AgentError): void {
		if (e.kind === "rate" || e.kind === "owner") void scheduleResume(e.text, e.kind);
		else if (e.kind === "transient") retryTransient(e.text);
	}
	async function failOver(e: AgentError): Promise<boolean> {
		const active = chain;
		if (!active) return false;
		const reason = failureReason({ kind: e.kind, text: e.text });
		const until = reason === "quota" ? await quotaResetAt(e.text, active.selector(active.active), "orchestrator") : undefined;
		if (chain !== active) return false;
		const move = active.fail(reason, until);
		if (!move) return false;
		return switchTo(move, true);
	}
	// Restarts with another entry of the chain (start() picks it from the persisted limit and spend state) in a fresh session
	// with a handover, never on the same session (owner 2026-10-21: "쿐시 깨지는거 곤란하다"; a model switch on a session
	// writes its whole prompt cache again, a handover is small). `again` tells it to answer the request that just failed. One
	// switch at a time: a revert racing a failover is dropped. The alert channel hears an API-key episode once at its start
	// and once at its end (the first turn that succeeds off the key), not at every hop or probe. The same holds for the notice
	// and the log line: a fall-back says when the limit ends (KST), a return waits for the first turn that works on the entry
	// it returned to, and a return that falls back again right away (a failed probe) says nothing at all.
	let returning: Move | undefined;
	function switchTo(move: Move, again: boolean): boolean {
		if (!chain || restarting) return false;
		const quiet = move.why === "revert" || (returning !== undefined && move.why === "quota");
		returning = move.why === "revert" ? move : undefined;
		if (!quiet) {
			const reset = move.why === "quota" ? chain.down(move.from)?.until : undefined;
			const back = reset ? `${new Date(reset).toLocaleString("ko-KR", { timeZone: TZ, month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" })} (${tzLabel()})` : undefined;
			const line = msg().fallbackMove(chain.label(move.from), chain.label(move.to), move.why, back);
			log(`${who} ${line}`);
			onNotice(line);
			if (!chain.list[move.to].key_file && !saved().apiSince && (move.why === "quota" || move.why === "error")) onAlert(line);
		}
		const keyed = Boolean(chain.list[move.to].key_file);
		if (keyed && !saved().apiSince) {
			save({ apiSince: now() });
			onAlert(msg().apiStart(chain.label(move.to)));
		}
		freshSwitch = { again };
		continueAfterSwitch = again;
		restartSafe(`model chain moved to ${chain.label(move.to)}`);
		return true;
	}
	// At an idle moment: act on a spend cap reached during the turn, or go back to an earlier entry whose limit has reset.
	function settleChain(): boolean {
		if (!chain || orch.status !== "idle" || taskCount() > 0) return false;
		if (capped) {
			const reached = capped;
			capped = undefined;
			if (reached.move) switchTo(reached.move, false);
			else pauseExhausted(chain, chain.exhaustedUntil() ?? chain.down(chain.active)?.until ?? Date.now() + 3_600_000);
			return true;
		}
		const onKey = Boolean(chain.list[chain.active].key_file);
		if (onKey && usable === false) return false;
		const back = chain.revertTarget(undefined, onKey && usable === true);
		if (!back) return false;
		switchTo(back, false);
		return true;
	}
	// Every entry is spent: hold messages until the earliest cap period ends, then start again.
	function pauseExhausted(c: Chain, until: number): void {
		orch.status = "rate-limited";
		orch.pauseKind = "rate";
		orch.rateLimitedUntil = new Date(until).toISOString();
		const at = new Date(until).toLocaleString("ko-KR", { timeZone: TZ, month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
		const line = msg().fallbackExhausted(c.label(c.active), at);
		log(`${who} ${line}`);
		onNotice(line);
		if (noteBlock("orchestrator", c.label(c.active), "limit").alert) onAlert(line);
		pauseAlerted = true;
		lp.clear();
		clearTimeout(resumeTimer);
		atTime(until, t => (resumeTimer = t), () => {
			resumeTimer = undefined;
			pauseAlerted = false;
			noteResuming();
			restartWhenFree("pause timer ended");
		});
	}

	async function readEvents(p: AgentProcess): Promise<void> {
		for await (const ev of p.events) {
			stuck.event(ev);
			emitEventActivity(opts.source, ev);
			noteEvent(orch.ctx, ev, compaction.port);
			// What a compaction left (summary, kept messages, contract): past half the compaction point the session compacts again within hours.
			if (ev.type === "usage") compaction.onUsage(ev.tokens);
			switch (ev.type) {
				case "turn_start":
					orch.resuming = false;
					turnFailed = false;
					promptSync.onTurnStart(inKeepalive);
					// The turn watermark of the notices (a [done] never settles an ask of its own turn) is one per gateway: the main session's.
					if (opts.key === "main") orchestratorTurnStarted();
				// How long a conversation session takes from its spawn to its first turn (fresh, resumed): the warm-up decision reads it.
				if (spawnedAt) {
					log(`${who} first turn started ${Date.now() - spawnedAt.at} ms after its ${spawnedAt.how} spawn`);
					spawnedAt = undefined;
				}
					clearTimeout(errorHold);
					if (orch.status !== "rate-limited") orch.status = "working"; // a runtime retry into the limit keeps the pause (an answer ends it: stalePauseEnded)
					stuck.begin();
					unstarted.length = 0;
					clearTimeout(watchdog);
					clearTimeout(transientTimer);
					transientTimer = undefined;
					break;
				case "turn_end":
					if (bootstrapPrefix) bootstrapPrefix = bootstrapLater = "";
					inBootstrap = false;
					orch.status = orch.status === "rate-limited" ? "rate-limited" : "idle";
					orch.resuming = false;
					if (stuck.ended()) { replayAfterStart = true; break; }
					promptSync.onTurnEnd(!turnFailed && orch.status !== "rate-limited", inKeepalive);
					settleRevert(true);
					if (orch.status === "idle" && settleChain()) break;
					lastTurnEnd = Date.now();
					if (inKeepalive) inKeepalive = false;
					else if (orch.status === "idle") keepalives = 0;
					if (orch.status === "idle" && pauseAlerted) {
						pauseAlerted = false;
						releaseHeld();
					} else if (orch.status === "idle") {
						if (rotateWhenIdle || (++turnsSinceStart > 1 && orch.ctx.tokens > compactAt() && !compacting())) compaction.limit(rotateWhenIdle);
						else if (pendingRestart) {
							const why = pendingRestart;
							pendingRestart = "";
							restartWhenFree(`${why}, after the turn`);
						} else if (pendingModel) {
							pendingModel = false;
							if (!switchInPlace()) restartWhenFree("model or effort change");
						} else {
							proc?.refreshUsage();
							flushCompact(orch.ctx, compaction.port);
						}
					}
					if (orch.status === "idle") {
						onTurnEnd(turnFailed);
						setTimeout(() => orch.status === "idle" && onIdle(), 0);
					}
					break;
				case "workers_spawned":
					onWorkersSpawned(ev.workers);
					break;
				case "workers_done":
					inBootstrap = false;
					onWorkersDone(ev.ids);
					if (orch.status === "idle" && orch.ctx.compaction.state === "queued") setTimeout(() => orch.status === "idle" && flushCompact(orch.ctx, compaction.port), 0);
					break;
				case "workers_steered":
					onWorkersSteered(ev.ids);
					break;
				case "user": {
					const owed = startedIndex(unstarted, ev.text);
					if (owed >= 0) unstarted.splice(owed, 1);
					const t = ev.text.trimStart();
					if (bootstrapPrefix && t.startsWith(bootstrapPrefix)) {
						inBootstrap = true;
						bootstrapPrefix = "";
						if (bootstrapLater && t.includes(bootstrapLater)) bootstrapLater = "";
					} else if ((bootstrapLater && t.startsWith(bootstrapLater)) || t.startsWith(PROBE_TEXT)) {
						inBootstrap = true;
						bootstrapPrefix = bootstrapLater = "";
					} else (inBootstrap = false, bootstrapPrefix = bootstrapLater = "");
					if (!inBootstrap && !isResumeNote(ev.text) && onPrompt(ev.text) === true) proc?.abort();
					break;
				}
				case "assistant":
					if (ev.text && !inBootstrap) {
						orch.lastText = stripLater(ev.text) || LATER_LINE;
						onText(ev.text);
					}
					if (ev.text && (ev.stop === "stop" || ev.stop === "length")) {
						if (inBootstrap) log(`${who} dropped bootstrap reply (${ev.text.length} chars): ${ev.text.slice(0, 80)}`);
						else onAnswer(ev.text);
					}
					if (ev.stop !== "error" && ev.text && returning && chain && p === proc) {
						const line = msg().fallbackMove(chain.label(returning.from), chain.label(returning.to), "revert");
						returning = undefined;
						log(`${who} ${line}`);
						onNotice(line);
					}
					if (ev.stop !== "error" && ev.text && chain && !chain.list[chain.active].key_file && saved().apiSince) {
						save({ apiSince: undefined });
						onAlert(msg().apiEnd(chain.label(chain.active)));
					}
					if (ev.stop === "error" && !inKeepalive) turnFailed = true;
					if (ev.stop !== "error") {
						if (resumeTimer || orch.status === "rate-limited") (clearResume(), stalePauseEnded({ who, orch, lp, save }));
						transientTries = 0;
						errorStreak.ok();
						streakAlerted = false;
						clearError();
						const back = noteRecovered("orchestrator", providerOf(runningModel("orchestrator", limitModel())));
						if (back) onAlert(recoveryText(back.since));
					} else if (inKeepalive && keepaliveErrorDropped(ev.error.kind)) {
						log(`keepalive failed (${ev.error.text.replace(/\s+/g, " ").slice(0, 120)}); not retried, the next message is the next try`);
					} else if (ev.error.kind !== "rate" && ev.error.kind !== "owner" && errorStreak.fail() !== "go") {
						// A run of failed turns: no more automatic retries, failovers or keepalives until a turn succeeds (the owner's
						// next message is the next try); the owner hears it once.
						if (errorStreak.stopped && !streakAlerted) {
							streakAlerted = true;
							log(`${who} ${ERROR_STREAK_STOP} failed turns in a row; automatic retries stop until a turn succeeds`);
							markError(ev.error.text);
						}
					} else if (chained) {
						const failed = ev.error;
						clearTimeout(errorHold);
						errorHold = setTimeout(() => handleError(failed), FALLBACK_GRACE_MS);
					} else handleError(ev.error);
					break;
				case "session":
					orch.sessionFile = ev.ref;
					save({ sessionFile: orch.sessionFile, model: currentModel, runtime: adapter?.id, activeModel: orch.activeModel, ...promptSync.sessionFields() });
					if (orch.status === "starting") {
						orch.status = "idle";
						flushCompact(orch.ctx, compaction.port);
					}
					break;
				case "spend": {
					const reached = chain?.spend(ev.tokens, ev.usd);
					if (reached?.capped) capped = reached;
					break;
				}
				case "compaction":
					compaction.onEnd(ev);
					// A model/effort change that arrived during the compaction: a set_model mid-compaction cancels it.
					if (pendingModel && !compacting() && !rotating && orch.status === "idle") {
						pendingModel = false;
						if (!switchInPlace()) restartWhenFree("model or effort change");
					}
					// Owner prompts that arrived during the compaction go in now (OmO refuses a prompt while a requested
					// compaction runs).
					if (!compacting() && !rotating && !restarting && orch.status === "idle" && held.length) {
						log(`${who} compaction over; delivering ${held.length} prompt(s) that arrived during it`);
						releaseHeld();
						armWatchdog();
					}
					break;
				case "fallback": {
					log(`${who} model fallback${ev.worker ? " (task worker)" : ""}: ${ev.from} -> ${ev.to}${ev.reason ? ` (${ev.reason.replace(/\s+/g, " ").slice(0, 200)})` : ""}`);
					const line = msg().modelFallback(ev.from, ev.to, ev.reason ? (/refusal/i.test(ev.reason) ? "refusal" : adapter?.classifyError(ev.reason)) : undefined, ev.worker);
					if (!ev.worker) {
						clearTimeout(errorHold);
						orch.activeModel = noteModelChange(opts.key === "main" ? "orchestrator" : opts.key, ev.from, ev.to, "fallback");
					}
					if (ev.worker || chain) onNotice(line);
					else {
						// A silent switch to a weaker model went unnoticed for 50 minutes: the owner hears about it where alerts go.
						if (p.setModel) reverter.note(startedModel, revertWhy(ev.reason ?? "", adapter?.classifyError(ev.reason ?? "")), ev.from, ev.reason ?? "");
						onAlert(`${line}${p.setModel ? "" : ` ${msg().modelNoRevert}`}`);
					}
					break;
				}
			}
		}
	}

	// The runtime can stop reading prompts after a failed turn; if no turn starts soon after a delivery, restart it (the session is resumed).
	const WATCHDOG_MS = 120_000;
	let watchdog: ReturnType<typeof setTimeout> | undefined;
	function armWatchdog(): void {
		clearTimeout(watchdog);
		if (orch.status === "working" || orch.status === "rate-limited") return;
		const target = proc;
		watchdog = setTimeout(() => {
			watchdog = undefined; if (!target || proc !== target) return;
			log(`${who} did not start a turn after a delivery; restarting it`), restartWhenFree("did not start a turn after a delivery");
		}, WATCHDOG_MS);
	}

	function killHard(old: AgentProcess): void {
		if (proc !== old) return;
		old.kill();
		setTimeout(() => proc === old && old.kill(true), 10_000);
	}

	// While paused by a rate limit (5h or a spent week), prompts are held instead of each starting a turn that fails at once;
	// right after the spent window resets (from the provider's usage report; retry-after otherwise) they all go in, oldest
	// first, after the resume note. A retry that hits the limit again re-arms quietly. A billing/auth error ("owner") pauses
	// the same way, but nothing says when the owner fixes it, so it is probed on a slow backoff (ownerRetryMs) or when the login changes; the owner is told once per episode (limit-alert.ts). A lift that comes while a hold is being entered (usage read, alert text) ends it there: holdId moves on, so nothing is saved, told or armed after it.
	const isResumeNote = (t: string) => isNote(t, "rateLead") || isNote(t, "providerLead") || isNote(t, "transientLead");
	let resumeTimer: Timer | undefined;
	const clearResume = (): void => void (clearTimeout(resumeTimer), (resumeTimer = undefined));
	let pausing = false, holdId = 0;
	let pauseAlerted = false;
	const lp = limitPauseState();
	// The pause is over: every window hears it now (statusActivity makes them read /api/state again), not when the first turn starts.
	function noteResuming(): void {
		orch.status = "idle";
		orch.resuming = true;
		statusActivity(opts.source, "한도가 풀려서 작업을 이어가요");
	}
	async function scheduleResume(err: string, kind: ProviderErrorKind): Promise<void> {
		if (resumeTimer || (pausing && orch.status === "rate-limited")) return;
		const id = ++holdId;
		pausing = true;
		try {
			orch.resuming = false;
			orch.status = "rate-limited";
			orch.rateLimitedUntil = "";
			const owner = kind === "owner";
			const lk = limitKind(err, kind);
			const effective = runningModel("orchestrator", limitModel());
			const account = limitAccount(err, effective);
			const provider = providerOf(effective);
			log(`${who} blocked (${lk}, ${account}): ${err.replace(/\s+/g, " ").slice(0, 300)}`);
			let note = owner ? noteBlock("orchestrator", account, lk, Date.now(), false, provider) : undefined;
			const { ms: retry, reset } = owner ? { ms: ownerRetryMs(note!.failures), reset: false } : await rateLimitDelay(err, effective, "orchestrator");
			if (holdId !== id || orch.status !== "rate-limited") return;
			note ??= noteBlock("orchestrator", account, lk, Date.now(), true, provider);
			const until = new Date(Date.now() + retry);
			orch.rateLimitedUntil = until.toISOString();
			const at = until.toLocaleString("ko-KR", { timeZone: TZ, month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
			orch.pauseKind = owner ? "owner" : "rate";
			const authSince = authStamp();
			save({ pausedUntil: orch.rateLimitedUntil, pausedKind: owner ? "owner" : undefined, pausedAuth: owner ? authSince : undefined });
			if (note.alert) {
				if (owner) onAlert(blockText(lk as "auth" | "billing", account, provider, retry));
				else {
					const pinned = await pinnedLimitNotice(until.getTime());
					if (holdId !== id || orch.status !== "rate-limited") return;
					onAlert(pinned ?? `사용량 한도에 걸려서 멈췄어요. ${reset ? `한도 리셋 직후인 ${at}` : `${at}쯤`}부터 다시 시도하고, 그동안 온 메시지는 모아뒀다가 순서대로 처리해요.`);
				}
			}
			markTold("orchestrator");
			pauseAlerted = true;
			armResume(retry, owner, authSince);
		} finally { if (holdId === id) pausing = false; }
	}
	const limitPaused = (): boolean => orch.status === "rate-limited" && (pausing || (lp.armed() && Boolean(resumeTimer)));
	const limitModel = (): string => orch.activeModel || currentModel;
	const over = (): void => log(`${who} usage limit is over; resuming now`);
	const liftLimit = (): boolean => limitPaused() && (pausing ? (holdId++, (pausing = false), over(), resumeHold(false), true) : lp.lift(over));
	function resumeHold(owner: boolean, restartWhy?: string): void {
		clearResume();
		save({ pausedUntil: undefined, pausedKind: undefined, pausedAuth: undefined });
		noteResuming();
		if (restartWhy && proc) return restart(restartWhy);
		settleRevert(false); // the held prompts go in one by one (each keeps its own answer channel) only after this turn succeeds
		const m = msg(), stalled = owner ? "" : resumeExtra();
		proc?.send(owner ? m.orchProvider(held.length) : `${m.orchRate(held.length)}${stalled ? `\n\n${stalled}` : ""}`, "followUp");
		armWatchdog();
	}
	// A billing/auth pause also ends the moment the login store changes (the owner logged in again), still without a word.
	function armResume(retry: number, owner: boolean, authSince: number): void {
		const fire = () => resumeHold(owner);
		const mine = (resumeTimer = setTimeout(fire, retry));
		lp.set(!owner, fire);
		if (owner) {
			watchAuth(authSince, () => resumeTimer === mine, () => {
				// The running process keeps the login and account pin it read at start (Mac mini 2026-10-26: after a new /login and a pin
				// on the new account, the retry still went out on the dead one). A fresh process reads the store again; the held prompts
				// are replayed into it, and a login that is still broken pauses again without a new alert.
				log(`${who} login store changed; restarting it on the new login and retrying the held prompts`);
				resumeHold(true, "login store changed");
			});
		}
	}

	// Overloaded/5xx/network errors: after a failed turn, retry with backoff (bounded). Messages arriving meanwhile are not
	// held: a new turn cancels the pending retry and itself serves as the retry. Past the limit the owner is told once.
	let transientTries = 0;
	const errorStreak = new ErrorStreak();
	let streakAlerted = false;
	let transientTimer: Timer | undefined;
	function retryTransient(err: string): void {
		if (transientTimer) return;
		if (transientTries >= TRANSIENT_RETRIES) {
			transientTries = 0;
			markError(err);
			return;
		}
		const wait = transientBackoff(transientTries++);
		log(`${who} provider error (${err.slice(0, 120)}); retry ${transientTries}/${TRANSIENT_RETRIES} in ${Math.round(wait / 1000)}s`);
		transientTimer = setTimeout(() => {
			transientTimer = undefined;
			if (orch.status !== "idle") return;
			settleRevert(false);
			proc?.send(msg().orchTransient, "followUp");
			armWatchdog();
		}, wait);
	}

	let rotateWhenIdle = false;

	// What the session is doing as far as being at rest goes: the compaction ahead of time and the nightly fresh start read the same facts.
	const restFacts = (): RestFacts => ({ alive: Boolean(proc), canAbort: Boolean(adapter?.caps.abortCompact), restCompact: Boolean(adapter?.caps.restCompact), idle: orch.status === "idle", switching: rotating || restarting || rotateWhenIdle || pendingRestart || pendingModel, failing: Boolean(orch.error) || errorStreak.stopped, held: held.length + unstarted.length, workers: taskCount(), limitHold: Boolean(resumeTimer), quietMs: Date.now() - lastTurnEnd, ...(opts.restBlocked ? { blocked: opts.restBlocked() } : {}) });
	// The nightly handover (hygiene.ts, hub/nightly-fresh.ts): the main session every night (orchestrator.nightly_fresh), any session past `limitBytes`.
	const nightly = createNightly({ who, every: () => opts.key === "main" && cfg.orchestrator?.nightly_fresh !== false, bytes: () => (proc && orch.sessionFile && existsSync(orch.sessionFile) ? statSync(orch.sessionFile).size : undefined), facts: restFacts, stale: () => Boolean(orch.sessionFile && adapter?.summaryStale?.(orch.sessionFile)), compact: () => requestAhead(orch.ctx, compaction.port, who, "nightly fresh start"), ctx: () => orch.ctx, rotate: () => rotate(), open: () => loadLedger(ledgerIn(dirname(opts.stateFile))).length });
	const nightlyHandover = nightly.ask;

	function rotate(why?: string): void {
		if (proc && !rotating) hold.run("rotating to a fresh session", () => rotateNow(why));
	}
	function rotateNow(why?: string): void {
		if (!proc || rotating) return;
		if (orch.status === "working") return void (rotateWhenIdle = true);
		log(`${who} ${why ?? `context ${orch.ctx.tokens} tokens`}; rotating to a fresh session`);
		rotateWhenIdle = false;
		compaction.reset();
		rotating = true; if (adapter?.caps.contextLimit === "rotate") deferBootstrap = true;
		killHard(proc);
	}

	function start(): void {
		if (proc) return;
		stopping = false;
		const { sessionFile: prior, runtime: priorRuntime, activeModel: priorActive, model: priorModel, promptSync: priorPromptSync } = saved();
		const model = selectorOf(chosen());
		const runtime = runtimeFor("orchestrator");
		const entries = chainAfter(model, fallbackChain("orchestrator")).filter(e => runtimeSupportsModel(runtime.id, e.model));
		// The hub switches the chain itself on OmO, and on omp when an entry is conditional (fallback.ts hubChain); otherwise the
		// runtime gets the models as its own plain fallback list.
		const driven = hubChain(runtime.id, entries);
		const nextChain = driven ? new Chain(model, driven, chosen().thinking) : undefined;
		let spawnModel = model;
		if (nextChain) {
			const until = nextChain.exhaustedUntil();
			if (until !== undefined) {
				adapter = runtime;
				currentModel = model;
				chain = nextChain;
				return pauseExhausted(nextChain, until);
			}
			nextChain.active = nextChain.initial();
			spawnModel = nextChain.selector(nextChain.active);
		}
		// A change of runtime starts a fresh session with a handover (a session written by omp is not resumed by OmO; a state
		// saved before the runtime was recorded is omp's). So does a chain switch (switchTo), and a start whose entry moves onto
		// or off an API key since the session last ran (a gateway restart after the limit lifted). A model or effort change in
		// config does not: the session is resumed on the new model, as OmO does on /model (owner 2026-10-21: a fresh session on
		// every switch reloaded the whole context). A conversation session that starts on another selector than it last ran (parked or
		// restarted across the change) does take a fresh session with a handover: it has no cache worth keeping by then.
		const keyMove = Boolean(priorActive) && priorActive !== spawnModel && (keyedSelector(priorActive) || keyedSelector(spawnModel));
		const modelMove = opts.key !== "main" && Boolean(priorModel) && priorModel !== model;
		const rotate = prior && existsSync(prior) && (rotating || Boolean(freshSwitch) || keyMove || modelMove || (opts.key !== "main" && runtime.caps.contextLimit === "rotate" && staleRotatePrior(prior, lastAnswerAt(prior))) || statSync(prior).size > ROTATE_BYTES || (priorRuntime ?? "omp") !== runtime.id);
		const switched = freshSwitch ?? (keyMove ? { again: false } : undefined);
		freshSwitch = undefined;
		rotating = restarting = false;
		pendingModel = false;
		pendingRestart = "";
		orch.ctx = newCtx();
		turnsSinceStart = 0;
		const resume = prior && existsSync(prior) && !rotate;
	spawnedAt = opts.key === "main" ? undefined : { at: Date.now(), how: resume ? "resumed" : "fresh" };
		// The keepalive's idle clock continues from the session's last answer, not from this process start: the cache of a
		// resumed session aged while the gateway was down (2026-10-20: a ping 2 h after the last turn re-wrote 98.7K).
		if (resume) lastTurnEnd = lastAnswerAt(prior) ?? lastTurnEnd;
		currentModel = model;
		clearTimeout(errorHold);
		adapter = runtime;
		chain = nextChain;
		capped = undefined;
		usable = undefined;
		const env: Record<string, string> = { DOTZ_ORCHESTRATOR: "1", DOTZ_ROOT, ...(runtime.caps.modeInSystem ? { DOTZ_MODE_IN_SYSTEM: "1" } : {}), ...(opts.light ? { DOTZ_LIGHT: "1" } : {}), ...opts.env };
		// The orchestrator's task workers run on its own model (runtime/omo.ts writeOrchestratorProfile): on an API-key entry with
		// `workers` on, the key's copy of that entry's model; the task-worker settings and chain are the lanes' workers'.
		if (chain) Object.assign(env, chain.env(chain.active, chain.list[chain.active].model));
		const switchNote = switched && chain ? msg().fallbackFresh(chain.label(chain.active), Boolean(chain.list[chain.active].key_file), switched.again, Boolean(chain.list[chain.active].workers)) : "";
		startedModel = spawnModel;
		spawnWorkers = workersFor(spawnModel);
		reverter.reset();
		orch.activeModel = spawnModel;
		chained = !chain && runtimeChained(runtime.id, entries);
		const steer = steerToken(HUB_TOKEN, `orchestrator:${opts.key}`);
		const contract = modeContract(Boolean(opts.light));
		const imageNote = `\n\n${mediaPromptNote(runtime.caps.imageGen?.model)}`;
		promptSync.plan({ runtime, contract, imageNote, resume: Boolean(resume), prior: priorPromptSync, light: Boolean(opts.light), env });
		proc = markSteers(runtime.start({ role: "orchestrator", cwd: DATA_DIR, model: spawnModel, ...(opts.model?.() ? { workers: spawnWorkers } : {}), fallback: chain ? [] : entries.filter(e => !e.key_file).map(e => e.model), hubSwitches: Boolean(chain), resume: resume ? prior : undefined, env, systemNote: steerContract(steer) + (runtime.caps.modeInSystem ? `\n\n${contract}` : "") + imageNote + multiRuntimeNote(Boolean(opts.light)) }), steer);
		orch.status = "starting";
		orch.stoppedBy = "";
		orch.stoppedAt = "";
		orch.startedAt = now();
		const state = saved();
		const pausedUntil = Date.parse(state.pausedUntil ?? "");
		const ownerPause = state.pausedKind === "owner";
		if (pausedUntil > Date.now() && !(ownerPause && authStamp() !== state.pausedAuth)) {
			orch.status = "rate-limited";
			orch.pauseKind = ownerPause ? "owner" : "rate";
			orch.rateLimitedUntil = new Date(pausedUntil).toISOString();
			pauseAlerted = true;
			clearTimeout(resumeTimer);
			armResume(pausedUntil - Date.now(), ownerPause, state.pausedAuth ?? 0);
			log(`${who} still paused on ${ownerPause ? "a billing/auth block" : "a usage limit"} until ${orch.rateLimitedUntil}; messages are held`);
			if (!ownerPause) limitWatchNow(); // the limit may be over since the gateway last ran: one check now, not after LIMIT_WATCH_MS
		}
		clearInterval(ticker);
		ticker = setInterval(tick, TICK_MS);
		void readEvents(proc);
		const self = proc;
		void proc.exited.then(code => {
			if (proc !== self) return;
			proc = undefined;
			clearInterval(ticker);
			orch.status = "stopped";
			inBootstrap = false;
			bootstrapPrefix = bootstrapLater = "";
			stuck.reset();
			promptSync.reset();
			if (adapter?.caps.subagents === "live") endSubagents(opts.source);
			clearTimeout(errorHold); clearTimeout(watchdog); watchdog = undefined;
			abandonCompact(orch.ctx, "the orchestrator process exited");
			if (unstarted.length) log(`${who} exited with ${unstarted.length} prompt(s) it never started; holding them for the next process`);
			held.unshift(...unstarted.splice(0));
			log(`${who} exited (${code})`);
			if (code === 143 && !restarting && !rotating && !stopping) log(`${who} got SIGTERM with no restart asked: a kill from outside the gateway, or the hung-turn check above`);
			statusActivity(opts.source, `orchestrator exited (code ${code})`);
			if (stopping) return void (restarting = rotating = deferBootstrap = false);
			if (!rotating) replayAfterStart = true;
			if (restarting || rotating) return start();
			orch.restarts = orch.restarts.filter(t => Date.now() - t < RESTART_WINDOW_MS);
			if (orch.restarts.length >= MAX_RESTARTS) return markError(`the assistant process exited repeatedly (${MAX_RESTARTS} times in 10 minutes)`);
			orch.restarts.push(Date.now());
			setTimeout(() => stopping || start(), 10_000);
		});
		inBootstrap = false; bootstrapPrefix = bootstrapLater = "";
		const defer = deferBootstrap || Boolean(runtime.caps.modeInSystem && runtime.caps.contextLimit === "rotate"); deferBootstrap = false;
		if (!resume) {
			retainNext = asksNext = false; pendingBootstrap = ""; // a fresh session's start prompt (and handover) already carries it
			const asks = carriesAsks ? pendingAsksBlock() : "";
			// The runtime keeps this first message through every compaction, so it carries only what must stay: the handover tail
			// and the pending asks would be re-sent on every request after each compaction. They go in a second message, as "steer":
			// a steer queued before the turn starts is drained at the start of the agent loop, so it joins the first model call
			// (a "followUp" would wait until the first answer is done and start an extra paid turn; a "prompt" would start one too),
			// and a queued steer is not dropped when it arrives before the turn has begun.
			const recall = recallText(opts.scope?.() ?? "", openRequestsBlock(ledgerIn(dirname(opts.stateFile)), TZ, Date.now(), opts.skipOpen?.()), Boolean(opts.light), Boolean(runtime.caps.modeInSystem)) + switchNote;
			const seed = rotate ? "" : (opts.seed?.(joinNext) ?? "");
			const lead = rotate ? handover(priorRuntime && priorRuntime !== runtime.id ? (adapters[priorRuntime] ?? runtime) : runtime, prior!) : seed;
			const later = lead + (asks ? `${rotate || seed ? "\n\n" : ""}${asks}` : "");
			const openCount = rotate ? loadLedger(ledgerIn(dirname(opts.stateFile))).length : 0;
			if (defer && !(rotate && openCount > 0)) pendingBootstrap = [recall, later].filter(Boolean).join("\n\n");
			else {
				proc.send(recall, "prompt");
				if (later) proc.send(later, "steer");
				if (!joinNext && !switched?.again) (bootstrapPrefix = recall.trimStart().slice(0, 200)), (bootstrapLater = later.trimStart().slice(0, 120));
			}
			if (rotate) nightly.started(lead.length);
		} else (asksNext = true, joinNext = false);
		proc.watchSubagents();
		if (continueAfterSwitch && resume) {
			proc.send(msg().orchTransient, "followUp");
			armWatchdog();
		}
		continueAfterSwitch = false;
		// A restart lost the turn in flight and what the process had not started: every open prompt goes in again once; the held
		// copies of those are dropped rather than sent twice (a held text the queue does not know still goes out below).
		let replayed = 0;
		if (replayAfterStart) {
			replayAfterStart = false;
			const r = onRestarted(stuck.takeLead());
			replayed = r.replayed;
			for (let i = held.length - 1; i >= 0; i--) if (r.texts.includes(held[i]!.text)) held.splice(i, 1);
		}
		if (probeAfterStart) {
			probeAfterStart = false;
			if (!replayed && !held.length) proc.send(PROBE_TEXT, "followUp");
		}
		if (orch.status !== "rate-limited") releaseHeld();
		setTimeout(() => proc?.refreshSession(), 4000);
		const runs = runningModel("orchestrator", model);
		log(`${who} ${resume ? `resumed ${prior}` : rotate ? "rotated to a fresh session" : "started"} (${runs})`);
		statusActivity(opts.source, `orchestrator ${resume ? "resumed its session" : rotate ? "started a fresh session with a handover" : "started"} (${runs})`);
	}

	// Whether this runtime's prompt cache pays for an idle ping (the 구성 view shows the keep-alive only then).
	const keepaliveSupported = (): boolean => Boolean(adapter?.caps.promptCacheKeepalive);
	function keepalive(): void {
		const idle = Date.now() - lastTurnEnd;
		if (!proc || !adapter?.caps.promptCacheKeepalive || rotating || orch.status !== "idle" || keepalives >= KEEPALIVE_MAX || errorStreak.stopped) return;
		if (idle < KEEPALIVE_FROM_MS || idle > KEEPALIVE_TO_MS) return;
		keepalives++;
		inKeepalive = true;
		log(`keepalive ${keepalives}/${KEEPALIVE_MAX} after ${Math.round(idle / 60_000)} min idle`);
		proc.send(msg().keepalive, "prompt");
		armWatchdog();
	}

	// `owner` marks a prompt that carries an owner message (it gets the what-runs-now line); lane reports and gateway notes do not.
	function deliver(text: string, owner = false, deep = false): void {
		// The owner asked for a deeper turn: the prompt carries the line from here on, so a held, replayed or queued one keeps it (hub/deepmark.ts).
		if (deep) text = markDeep(text, { name: who, runtime: (proc && adapter ? adapter : runtimeFor("orchestrator")).id, model: chosen().model, onFallback: chained || (chain?.active ?? 0) > 0 }, log);
		// DOTZ_NO_ORCHESTRATOR=1 (the update smoke check, hub/update-smoke.ts): the gateway runs without an agent, so a prompt (the first-start
		// greeting) is held instead of spawning one.
		if (process.env.DOTZ_NO_ORCHESTRATOR === "1") {
			held.push({ text, header: owner });
			return;
		}
		checkAccountSoon();
		// A prompt sent while a requested compaction runs is refused by OmO and was lost; it waits for the compaction's end.
		if (rotating || restarting || orch.status === "rate-limited" || orch.ctx.compaction.state === "compacting") {
			held.push({ text, header: owner });
			return void (owner && abortAhead(orch.ctx, compaction.port));
		}
		if (!proc) { joinNext = Boolean(opts.joinFirst) || (Boolean(opts.light) && owner) || (Boolean(opts.light || opts.seed) && runtimeFor("orchestrator").id === "agy"); start(); }
		sendOwner(text, owner, joinNext ? "steer" : "followUp"), (joinNext = false);
		armWatchdog();
	}

	// Injects a note into the running turn (no effect when idle: the next prompt starts a turn anyway).
	// True when the text went into the running turn.
	function steer(text: string): boolean {
		if (orch.status !== "working" || !proc || orch.ctx.compaction.state === "compacting" || rotating || restarting) return false;
		proc.send(text, "steer");
		return true;
	}

	function stop(): void {
		stopping = true;
		if (orch.status !== "stopped") {
			orch.stoppedBy = "owner";
			orch.stoppedAt = now();
		}
		// A pause timer (usage limit, spent chain) must not start a stopped orchestrator again.
		clearResume(); clearTimeout(watchdog); watchdog = undefined;
		episode.cancelAsk();
		if (proc) killHard(proc);
	}

	// Restart the agent process; the session is resumed unless the configured model or thinking level changed since it was
	// saved (start() then begins a fresh session with a handover, the model-change rule above). Prompts arriving
	// meanwhile are held and delivered by the new process.
	function restart(why: string, snapshot = false): void {
		log(`${who} restart: ${why}`);
		errorStreak.ok();
		streakAlerted = false;
		transientTries = 0;
		orch.restarts.length = 0;
		if (!proc) return start();
		restarting = true;
		clearTimeout(watchdog);
		const old = proc;
		if (snapshot) void takeSnapshot(opts.key, old.pid, orch.sessionFile).then(() => killHard(old));
		else killHard(old);
	}

	// The model/thinking in config just changed. The running process switches in place on its session (set_model /
	// set_thinking_level, no restart): now when idle, at the end of the running turn otherwise. On OmO an effort change on a
	// model with per-message effort (Opus 5.5, Sonnet 5.5, ...) keeps the prompt cache; a model change re-writes it once.
	// A process that cannot switch in place (on a fallback entry, or a runtime-owned fallback list) restarts and resumes.
	function applyModelChange(): "live" | "restarted" | "next-start" {
		if (!proc) return "next-start";
		if (orch.status === "working" || compacting()) {
			pendingModel = true;
			return "next-start";
		}
		if (switchInPlace()) return "live";
		return restartWhenFree("model or effort change") ? "restarted" : "next-start";
	}
	// A model switched in place moves the orchestrator's task workers with it (the profile OmO reads); the guard pins subagent_type
	// workers to the live model on each call (extension/guard.ts pinOmoTaskModel).
	function workersFollow(model: string): void {
		if (adapter?.id === "omo" && !opts.model?.()) writeOrchestratorProfile(undefined, model);
	}
	function switchInPlace(): boolean {
		if (!proc?.setModel || !adapter || chained || orch.status !== "idle" || (chain && chain.active !== 0)) return false;
		if (adapter.id !== runtimeFor("orchestrator").id) return false;
		const model = selectorOf(chosen());
		if (adapter.id === "omp" && parseSelector(workersFor(model)).model !== parseSelector(spawnWorkers).model) return false;
		const driven = hubChain(adapter.id, chainAfter(model, fallbackChain("orchestrator")).filter(e => runtimeSupportsModel(adapter!.id, e.model)));
		const next = driven ? new Chain(model, driven, chosen().thinking) : undefined;
		if (next && next.initial() !== 0) return false;
		proc.setModel(model);
		workersFollow(model);
		chain = next;
		capped = undefined;
		currentModel = startedModel = orch.activeModel = model;
		reverter.reset();
		if (orch.sessionFile) save({ sessionFile: orch.sessionFile, model, runtime: adapter.id });
		log(`${who} switched in place to ${model}`);
		statusActivity(opts.source, `orchestrator switched to ${model} on its session`);
		return true;
	}

	// dotz's Claude account changed (hub/account-sticky.ts: a rule, the owner's script or pick, a limit): the running process
	// is not restarted, it pins the new account itself at the start of its next turn (extension/index.ts followAccount). No
	// keepalive pings until the next real turn: a ping right after a switch would pay the whole prefix on the new account for
	// nothing (2 of the 4 switches of 2026-10-20 did).
	// The orchestrator's fallback chain in config changed (hub/control.ts setFallback). A hub-driven chain is built at start,
	// so: on OmO, while the process runs its primary, the new chain replaces the old one in place (no restart; the next failure
	// walks it). A process paused on a limit restarts at once so held messages go to the new chain; the primary's usage limit
	// is recorded first, so it starts on the first usable entry and comes back by the revert rule once the limit resets. A
	// process on a fallback entry (or on omp, whose chain is its spawn list) restarts on its session when idle.
	function applyChainChange(): "updated" | "restarted" | "after-turn" | "next-start" {
		const paused = orch.status === "rate-limited";
		if (!proc && !paused) return "next-start";
		const model = currentModel || selectorOf(chosen());
		const driven = adapter ? hubChain(adapter.id, chainAfter(model, fallbackChain("orchestrator")).filter(e => runtimeSupportsModel(adapter!.id, e.model))) : undefined;
		const fresh = () => (driven ? new Chain(model, driven, chosen().thinking) : undefined);
		if (paused) {
			const until = Date.parse(orch.rateLimitedUntil ?? "");
			const next = fresh();
			if (next && orch.pauseKind === "rate" && until > Date.now() && !next.down(0)) next.fail("quota", until);
			clearResume();
			pauseAlerted = false;
			save({ pausedUntil: undefined });
			continueAfterSwitch = Boolean(proc);
			return restartWhenFree("model chain changed") ? "restarted" : "after-turn";
		}
		if (adapter?.id === "omo" && (!chain || chain.active === 0)) {
			chain = fresh();
			capped = undefined;
			return "updated";
		}
		if (orch.status === "working") {
			pendingRestart = "model chain changed";
			return "after-turn";
		}
		return restartWhenFree("model chain changed") ? "restarted" : "after-turn";
	}

	function applyAccountChange(): void {
		keepalives = KEEPALIVE_MAX;
	}

	// The account requests run on changed (the owner's pick, a rule, a limit): OmO keeps the account pin it read at start, so the process
	// restarts on the new one, now when idle, after the running turn otherwise. A pause on the old account (its limit, a dead login) ends
	// with it: the held prompts are replayed on the new account at once.
	function applyAccountPin(): "restarted" | "after-turn" | "not-running" {
		if (!proc) return "not-running";
		if (orch.status === "working" || compacting()) {
			pendingRestart = "account pin changed";
			return "after-turn";
		}
		if (orch.status === "rate-limited") {
			clearResume();
			save({ pausedUntil: undefined, pausedKind: undefined, pausedAuth: undefined });
			orch.status = "idle";
		}
		return restartWhenFree("account pin changed") ? "restarted" : "after-turn";
	}

	function abort(): void {
		if (!proc) throw new Error("the orchestrator is not running");
		proc.abort();
	}

	// The owner's 중단 (web stop button, /abort): besides the turn, what it set going ends too (outbound.ts registers the hook: request and
	// steered messages closed, background workers cancelled). An interrupt that sends a new message right after uses abort() alone.
	const ownerCancel = createOwnerCancel();
	const { setClose: setOwnerCancel, onCancel: onOwnerCancel } = ownerCancel;
	function cancelByOwner(): StopFound {
		const target = ownerCancel.fire();
		const found = stopFound(opts.key, !!proc && orch.status === "working", !!target, () => orch.status === "working");
		if (proc && (found.running || target)) found.running ? stuck.ownerAbort(() => proc?.abort(true)) : proc.abort(true); // grace only for a running turn: on an idle one no turn_end disarms it
		return found;
	}

	// Compacts the orchestrator's context: now when idle, after the running turn otherwise. Rewrites the prompt cache once.
	function compact(): Compaction {
		if (!proc) throw new Error("the orchestrator is not running");
		return requestCompact(orch.ctx, compaction.port);
	}

	// A hub-driven chain may owe a return to an earlier entry (its limit reset) or a spend-cap decision; checked once a minute while idle.
	const TICK_MS = opts.keepalive ? Math.min(60_000, Math.max(5_000, (KEEPALIVE_TO_MS - KEEPALIVE_FROM_MS) / 2)) : 60_000;
	let ticker: Timer | undefined;
	function tick(): void {
		const facts = restFacts();
		if (promptSync.needsSystemUpgrade() && !restBlockers(facts, orch.ctx).length) return rotate("stale system prompt");
		if (restRotateDue(orch.ctx, facts, AGY_IDLE_ROTATE_TOKENS, adapter?.caps.contextLimit)) return rotate(`idle ${Math.round(facts.quietMs / 60_000)}m at ${orch.ctx.tokens} tokens`);
		restAhead(orch.ctx, compaction.port, who, facts, compactAt());
		if (opts.keepalive) keepalive();
		compaction.tick();
		if (orch.status === "idle") flushCompact(orch.ctx, compaction.port);
		settleRevert(true);
		// On an API key the subscription's usage report decides the return: back as soon as it is usable, never while it is still
		// out (unknown: the probe rule of Chain.revertTarget).
		if (chain && chain.list[chain.active].key_file && chain.list[0].model.startsWith("anthropic/") && orch.status === "idle")
			void subscriptionCheck.usable().then(v => {
				usable = v;
				settleChain();
			});
		else void settleChain();
	}

	// A conversation session that sat idle is parked (hub/convsessions.ts): its process ends like a stop, but nobody stopped it, so
	// the run state does not say the owner did, and the next message resumes the session (as a lane is parked, laneops.ts parkLane).
	function park(): boolean {
		if (!proc || restarting || rotating) return false;
		stopping = true;
		clearTimeout(watchdog);
		killHard(proc);
		return true;
	}

	return { key: opts.key, source: opts.source, orch, orchestratorPid, setTurnHeader, setResumeExtra, setWorkerHandlers, setNoticeHandler, setAlertHandler, setErrorHandler, setRestartedHandler, setStuckHandler: stuck.setHandler, setStuckGuard: stuck.setGuard, resumeAfterError, canResume, resumeNow, liftLimit, limitPaused, limitModel, setIdleHandler, setAnswerHandlers, nightlyHandover, start, keepaliveSupported, deliver, steer, stop, park, restart, restartSafe, applyModelChange, applyChainChange, applyAccountChange, applyAccountPin, abort, setOwnerCancel, onOwnerCancel, cancelByOwner, compact, lastTurnEndAt: () => lastTurnEnd, inKeepalive: () => inKeepalive, heldCount: () => held.length + unstarted.length, turnFailed: () => turnFailed, liveWorkers, cancelWorker: (id: string) => proc?.cancelWorker?.(id), tell, ompWorkers };
}
export type Orchestrator = ReturnType<typeof createOrchestrator>;

export const main = createOrchestrator({ key: "main", stateFile: join(DATA_DIR, "orchestrator.json"), source: "orchestrator", keepalive: true });
export const { orch, orchestratorPid, setTurnHeader, setNoticeHandler, setAlertHandler, setErrorHandler, setRestartedHandler, resumeAfterError, resumeNow, setIdleHandler, setAnswerHandlers, nightlyHandover, start, keepaliveSupported, deliver, steer, stop, restart, applyModelChange, applyChainChange, applyAccountChange, applyAccountPin, abort, setOwnerCancel, onOwnerCancel, cancelByOwner, compact, liveWorkers } = main;
setActiveModelReader(() => runningModel("orchestrator", orch.activeModel || selectorOf(orchestratorModel())));
