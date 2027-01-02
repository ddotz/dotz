import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkSoon as checkAccountSoon } from "./account-rules.ts";
import { pendingAsksBlock } from "./asks.ts";
import { compactInstructions } from "./compact-instructions.ts";
import { AGY_IDLE_ROTATE_TOKENS, cfg, compactAtFor, DATA_DIR, log, now, orchestratorModel, parseSelector, rotateTokensFor, selectorOf, writeAtomic } from "./config.ts";
import { abortAhead, type Compaction, flushCompact, requestAhead, requestCompact, restAhead, restBlockers, restRotateDue, type RestFacts } from "./context.ts";
import { markDeep } from "./deepmark.ts";
import { msg } from "./i18n.ts";
import { workersOf } from "./lanegates.ts";
import { authStamp } from "./limit-alert.ts";
import { createNightly } from "./nightly-fresh.ts";
import { createCompaction } from "./orch-compaction.ts";
import { createOrchControl } from "./orch-control.ts";
import { createErrorEpisode } from "./orch-episode.ts";
import type { OrchError } from "./orch-error.ts";
import { createOrchEvents } from "./orch-events.ts";
import { createOrchRecovery, type OrchRecovery } from "./orch-recovery.ts";
import { createOrchSpawn } from "./orch-spawn.ts";
import { createOrchState, KEEPALIVE_FROM_MS, KEEPALIVE_MAX, KEEPALIVE_TO_MS, keepaliveErrorDropped, MAX_RESTARTS, type OrchOpts, PROBE_TEXT, RESTART_WINDOW_MS, type Saved, startWaitMs } from "./orch-state.ts";
import { createPromptSync } from "./orchestrator-parts.ts";
import { createOwnerCancel, stopFound, type StopFound } from "./ownerstop.ts";
import { anthropicUsage } from "./providers.ts";
import { ledgerIn, loadLedger } from "./recall-parts.ts";
import { runningModel, runtimeFor } from "./runtime/index.ts";
import type { AgentProcess } from "./runtime/types.ts";
import { readState } from "./statefile.ts";
import { orchStuck, takeSnapshot } from "./stuck.ts";
import { setActiveModelReader } from "./usage-primary.ts";
import { createOmpFeed, createWorkerHold, hasYieldedPrompts } from "./worker-hold.ts";

export { KEEPALIVE_FROM_MS, KEEPALIVE_MAX, KEEPALIVE_TO_MS, keepaliveErrorDropped, MAX_RESTARTS, type OrchOpts, PROBE_TEXT, RESTART_WINDOW_MS };

export const orchestratorCompactAt = (model = "", runtimeId = runtimeFor("orchestrator").id): number => compactAtFor(model || main.orch.activeModel || selectorOf(orchestratorModel()), rotateTokensFor(runtimeId));

export const limitsUsable = (limits: { scope?: string; amount: { remaining: number } }[]): boolean => limits.filter(l => !l.scope).every(l => l.amount.remaining >= 1);

export const subscriptionCheck = {
	usable: async (): Promise<boolean | undefined> => {
		const r = await anthropicUsage("orchestrator").catch(() => undefined);
		if (!r || r.problem || !r.limits.length) return undefined;
		return limitsUsable(r.limits);
	},
};

export function orchBusy(o: Pick<typeof orch, "status" | "ctx"> = orch): string | undefined {
	if (o.status === "working" || o.status === "starting") return "orchestrator";
	if (o.ctx.compaction.state === "queued" || o.ctx.compaction.state === "compacting") return "orchestrator compaction";
	return undefined;
}

export function createOrchestrator(opts: OrchOpts) {
	const who = opts.key === "main" ? "orchestrator" : `conversation session ${opts.key}`;
	const carriesAsks = opts.asks !== false;
	const chosen = () => (opts.model?.() ? parseSelector(opts.model()!) : orchestratorModel());
	const workersFor = (model: string): string => workersOf(opts.model?.() ? selectorOf(orchestratorModel()) : model);
	const s = createOrchState();
	const { orch } = s;
	const compactAt = () => compactAtFor(orch.activeModel || selectorOf(chosen()), rotateTokensFor(s.adapter?.id ?? runtimeFor("orchestrator").id));
	const orchestratorPid = (): number | undefined => s.proc?.pid;
	const feed = createOmpFeed({ source: opts.source, process: () => s.proc, omp: () => s.adapter?.id === "omp" || s.adapter?.id === "agy", free: () => !s.rotating && !s.restarting && !compacting() });
	const { tasks: taskCount, live: liveWorkers, list: ompWorkers, tell } = feed;
	const hold = createWorkerHold({ process: () => s.proc, live: liveWorkers, log: line => log(`${who} ${line}`), wakeGraceMs: () => (s.adapter?.caps.contextLimit === "rotate" || s.adapter?.id === "agy" ? 15_000 : 0), ready: () => !hasYieldedPrompts(s.proc) });
	const restartSafe = (why: string): void => hold.run(why, () => restart(why));
	function restartWhenFree(why: string): boolean {
		let went = false;
		hold.run(why, () => (orch.status === "working" ? (s.pendingRestart = why) : (restart(why), (went = true))));
		return went;
	}
	const stuck = orchStuck({ key: opts.key, pid: orchestratorPid, sessionFile: () => orch.sessionFile, working: () => orch.status === "working", busy: () => liveWorkers() > 0 || Boolean(s.proc?.awaitingAsync?.()), asyncWait: () => s.adapter?.id === "agy", abort: () => ((s.turnFailed = true), s.proc?.abort(true)), restart: why => restart(why, true), alert: text => s.onAlert(text) });
	let savedCache: { mtimeMs: number; size: number; value: Saved } | undefined;
	const saved = (): Saved => {
		if (!existsSync(opts.stateFile)) {
			savedCache = undefined;
			return {};
		}
		const st = statSync(opts.stateFile);
		if (savedCache && savedCache.mtimeMs === st.mtimeMs && savedCache.size === st.size) return { ...savedCache.value };
		const r = readState(opts.stateFile, line => log(`${who} ${line}`));
		const val = r.state === "ok" && r.value && typeof r.value === "object" && !Array.isArray(r.value) ? (r.value as Saved) : {};
		savedCache = r.state === "ok" ? { mtimeMs: st.mtimeMs, size: st.size, value: val } : undefined;
		return { ...val };
	};
	const save = (patch: Saved) => {
		const next = { ...saved(), ...patch };
		writeAtomic(opts.stateFile, `${JSON.stringify(next, null, 2)}\n`);
		if (existsSync(opts.stateFile)) {
			const st = statSync(opts.stateFile);
			savedCache = { mtimeMs: st.mtimeMs, size: st.size, value: next };
		} else {
			savedCache = undefined;
		}
	};
	const promptSync = createPromptSync(ps => save({ promptSync: ps }));
	const episode = createErrorEpisode({ who, agent: "orchestrator", orch, ask: e => s.onError(e), notice: text => s.onNotice(text) });
	const { markError, clearError } = episode;
	const tickMs = opts.keepalive ? Math.min(60_000, Math.max(5_000, (KEEPALIVE_TO_MS - KEEPALIVE_FROM_MS) / 2)) : 60_000;
	const compaction = createCompaction({ who, orch, proc: () => s.proc, adapter: () => s.adapter, compactAt, instructions: compactInstructions, rotate, rotateWhenFree: () => (orch.status === "idle" ? rotate() : void (s.rotateWhenIdle = true)), restart: restartWhenFree, compacted: () => ((s.retainNext = s.asksNext = true), promptSync.onCompacted()), liveWorkers, tickMs });
	const compacting = compaction.active;

	let recoveryRef!: OrchRecovery;
	const control = createOrchControl({ opts, who, s, chosen, workersFor, compacting, save, restartWhenFree, recovery: () => recoveryRef });
	const { settleRevert, switchInPlace, applyModelChange, applyChainChange, applyAccountChange, applyAccountPin } = control;

	function armWatchdog(): void {
		clearTimeout(s.watchdog);
		if (orch.status === "working" || orch.status === "rate-limited") return;
		const target = s.proc;
		s.watchdog = setTimeout(() => {
			s.watchdog = undefined;
			if (!target || s.proc !== target) return;
			s.unstartedRestarts++;
			log(`${who} did not start a turn after a delivery; restarting it`);
			restartWhenFree("did not start a turn after a delivery");
		}, startWaitMs(s.unstartedRestarts));
	}

	function killHard(old: AgentProcess): void {
		if (s.proc !== old) return;
		old.kill();
		setTimeout(() => s.proc === old && old.kill(true), 10_000);
	}

	const recovery = createOrchRecovery({ who, source: opts.source, s, saved, save, taskCount, settleRevert, armWatchdog, restart, restartSafe, restartWhenFree, markError });
	recoveryRef = recovery;
	const { liftLimit, limitPaused, limitModel } = recovery;

	const releaseHeld = (): void => void s.held.splice(0).sort((a, b) => Number(b.header) - Number(a.header)).forEach(h => sendOwner(h.text, h.header));

	function sendOwner(text: string, header = false, mode: "followUp" | "steer" = "followUp"): void {
		settleRevert(false);
		const nudge = s.retainNext ? `\n\n${msg().retainNudge}` : "";
		const asks = s.asksNext && carriesAsks ? pendingAsksBlock() : "";
		const sync = promptSync.take(Boolean(s.proc));
		s.retainNext = false;
		s.asksNext = false;
		const line = header ? s.turnHeader() : "";
		const boot = s.pendingBootstrap ? `${s.pendingBootstrap}\n\n` : "";
		s.pendingBootstrap = "";
		if (s.proc) s.unstarted.push({ text, header });
		s.proc?.send(boot + (line ? `${line}\n` : "") + text + nudge + (asks ? `\n\n${asks}` : "") + sync, mode);
	}

	const readEvents = createOrchEvents({ opts, who, s, saved, save, compactAt, compaction, stuck, promptSync, recovery, settleRevert, switchInPlace, releaseHeld, armWatchdog, restartWhenFree, markError, clearError });

	const restFacts = (): RestFacts => ({ alive: Boolean(s.proc), canAbort: Boolean(s.adapter?.caps.abortCompact), restCompact: Boolean(s.adapter?.caps.restCompact), idle: orch.status === "idle", switching: Boolean(s.rotating || s.restarting || s.rotateWhenIdle || s.pendingRestart || s.pendingModel), failing: Boolean(orch.error) || recovery.errorStreak.stopped, held: s.held.length + s.unstarted.length, workers: taskCount(), limitHold: recovery.hasResumeTimer(), quietMs: Date.now() - s.lastTurnEnd, ...(opts.restBlocked ? { blocked: opts.restBlocked() } : {}) });
	const nightly = createNightly({ who, every: () => opts.key === "main" && cfg.orchestrator?.nightly_fresh !== false, bytes: () => (s.proc && orch.sessionFile && existsSync(orch.sessionFile) ? statSync(orch.sessionFile).size : undefined), facts: restFacts, stale: () => Boolean(orch.sessionFile && s.adapter?.summaryStale?.(orch.sessionFile)), compact: () => requestAhead(orch.ctx, compaction.port, who, "nightly fresh start"), ctx: () => orch.ctx, rotate: () => rotate(), open: () => loadLedger(ledgerIn(dirname(opts.stateFile))).length });
	const nightlyHandover = nightly.ask;

	function rotate(why?: string): void {
		if (s.proc && !s.rotating) hold.run("rotating to a fresh session", () => rotateNow(why));
	}
	function rotateNow(why?: string): void {
		if (!s.proc || s.rotating || s.restarting || s.stopping) return;
		if (orch.status === "working") return void (s.rotateWhenIdle = true);
		log(`${who} ${why ?? `context ${orch.ctx.tokens} tokens`}; rotating to a fresh session`);
		s.rotateWhenIdle = false;
		compaction.reset();
		s.rotating = true;
		if (s.adapter?.caps.contextLimit === "rotate") s.deferBootstrap = true;
		killHard(s.proc);
	}

	const start = createOrchSpawn({ opts, who, carriesAsks, tickMs, s, chosen, workersFor, saved, promptSync, stuck, nightly, recovery, readEvents, tick, armWatchdog, releaseHeld, markError });

	const keepaliveSupported = (): boolean => Boolean(s.adapter?.caps.promptCacheKeepalive);
	function keepalive(): void {
		const idle = Date.now() - s.lastTurnEnd;
		if (!s.proc || !s.adapter?.caps.promptCacheKeepalive || s.rotating || orch.status !== "idle" || s.keepalives >= KEEPALIVE_MAX || recovery.errorStreak.stopped) return;
		if (idle < KEEPALIVE_FROM_MS || idle > KEEPALIVE_TO_MS) return;
		s.keepalives++;
		s.inKeepalive = true;
		log(`keepalive ${s.keepalives}/${KEEPALIVE_MAX} after ${Math.round(idle / 60_000)} min idle`);
		s.proc.send(msg().keepalive, "prompt");
		armWatchdog();
	}

	function deliver(text: string, owner = false, deep = false): void {
		if (deep) text = markDeep(text, { name: who, runtime: (s.proc && s.adapter ? s.adapter : runtimeFor("orchestrator")).id, model: chosen().model, onFallback: s.chained || (s.chain?.active ?? 0) > 0 }, log);
		if (process.env.DOTZ_NO_ORCHESTRATOR === "1") {
			s.held.push({ text, header: owner });
			return;
		}
		checkAccountSoon();
		if (s.rotating || s.restarting || (s.stopping && s.proc) || orch.status === "rate-limited" || orch.ctx.compaction.state === "compacting") {
			s.held.push({ text, header: owner });
			if (s.stopping && s.proc) {
				s.stopping = false;
				s.restarting = true;
			}
			return void (owner && abortAhead(orch.ctx, compaction.port));
		}
		if (!s.proc) {
			s.joinNext = Boolean(opts.joinFirst) || (Boolean(opts.light) && owner) || (Boolean(opts.light || opts.seed) && runtimeFor("orchestrator").id === "agy");
			start();
		}
		sendOwner(text, owner, s.joinNext ? "steer" : "followUp");
		s.joinNext = false;
		armWatchdog();
	}

	function steer(text: string): boolean {
		if (orch.status !== "working" || !s.proc || orch.ctx.compaction.state === "compacting" || s.rotating || s.restarting || s.stopping) return false;
		s.proc.send(text, "steer");
		return true;
	}

	function stop(): void {
		s.stopping = true;
		if (orch.status !== "stopped") {
			orch.stoppedBy = "owner";
			orch.stoppedAt = now();
		}
		hold.cancel();
		recovery.clearResume();
		recovery.clearTransientTimer();
		clearTimeout(s.errorHold);
		s.errorHold = undefined;
		clearTimeout(s.watchdog);
		s.watchdog = undefined;
		episode.cancelAsk();
		if (s.proc) killHard(s.proc);
	}

	function restart(why: string, snapshot = false): void {
		log(`${who} restart: ${why}`);
		recovery.resetErrorState();
		orch.restarts.length = 0;
		if (!s.proc) return start();
		s.restarting = true;
		clearTimeout(s.watchdog);
		const old = s.proc;
		if (snapshot) void takeSnapshot(opts.key, old.pid, orch.sessionFile).then(() => killHard(old));
		else killHard(old);
	}

	function resumeAfterError(): void {
		recovery.clearTransientTimer();
		s.probeAfterStart = true;
		s.replayAfterStart = true;
		restartWhenFree("automatic resume after an error");
	}
	const canResume = (): boolean => (orch.status === "idle" || orch.status === "stopped") && orch.stoppedBy !== "owner";
	const authUnchanged = (): boolean => s.pausedAuth === undefined || authStamp() === s.pausedAuth;
	function resumeNow(why = "owner resume"): "resumed" {
		recovery.clearResume();
		if (orch.status === "rate-limited") {
			save({ pausedUntil: undefined, pausedKind: undefined, pausedCause: undefined, pausedProvider: undefined, pausedAuth: undefined });
			orch.status = "idle";
			orch.pauseCause = undefined;
			orch.pauseProvider = undefined;
			s.pausedAuth = undefined;
			orch.rateLimitedUntil = "";
		}
		if (orch.error) orch.error.waiting = false;
		s.probeAfterStart = true;
		restart(why);
		return "resumed";
	}

	function abort(): void {
		if (!s.proc) throw new Error("the orchestrator is not running");
		s.proc.abort();
	}

	const ownerCancel = createOwnerCancel();
	const { setClose: setOwnerCancel, onCancel: onOwnerCancel } = ownerCancel;
	function cancelByOwner(): StopFound {
		const target = ownerCancel.fire();
		const found = stopFound(opts.key, !!s.proc && orch.status === "working", !!target, () => orch.status === "working");
		if (s.proc && (found.running || target)) found.running ? stuck.ownerAbort(() => s.proc?.abort(true)) : s.proc.abort(true);
		return found;
	}

	function compact(): Compaction {
		if (!s.proc) throw new Error("the orchestrator is not running");
		return requestCompact(orch.ctx, compaction.port);
	}

	function tick(): void {
		const facts = restFacts();
		if (promptSync.needsSystemUpgrade() && !restBlockers(facts, orch.ctx).length) return rotate("stale system prompt");
		if (restRotateDue(orch.ctx, facts, AGY_IDLE_ROTATE_TOKENS, s.adapter?.caps.contextLimit)) return rotate(`idle ${Math.round(facts.quietMs / 60_000)}m at ${orch.ctx.tokens} tokens`);
		restAhead(orch.ctx, compaction.port, who, facts, compactAt());
		if (opts.keepalive) keepalive();
		compaction.tick();
		if (orch.status === "idle") flushCompact(orch.ctx, compaction.port);
		settleRevert(true);
		if (s.chain && s.chain.list[s.chain.active].key_file && s.chain.list[0].model.startsWith("anthropic/") && orch.status === "idle") {
			void subscriptionCheck.usable().then(v => {
				s.usable = v;
				recovery.settleChain();
			});
		} else void recovery.settleChain();
	}

	function park(): boolean {
		if (!s.proc || s.restarting || s.rotating) return false;
		s.stopping = true;
		hold.cancel();
		recovery.clearTransientTimer();
		clearTimeout(s.errorHold);
		s.errorHold = undefined;
		clearTimeout(s.watchdog);
		s.watchdog = undefined;
		killHard(s.proc);
		return true;
	}

	const setTurnHeader = (fn: () => string): void => void (s.turnHeader = fn);
	const setResumeExtra = (fn: () => string): void => void (s.resumeExtra = fn);
	const setNoticeHandler = (fn: (text: string) => void): void => void (s.onNotice = fn);
	const setAlertHandler = (fn: (text: string) => void): void => void (s.onAlert = fn);
	const setErrorHandler = (fn: (e: OrchError) => void): void => void (s.onError = fn);
	const setRestartedHandler = (fn: typeof s.onRestarted): void => void (s.onRestarted = fn);
	const setIdleHandler = (fn: () => void): void => void (s.onIdle = fn);
	const setAnswerHandlers = (prompt: (text: string) => boolean | void, answer: (text: string) => void, text: (text: string) => void = () => {}, end: (failed: boolean) => void = () => {}): void => {
		s.onText = text;
		s.onPrompt = prompt;
		s.onAnswer = answer;
		s.onTurnEnd = end;
	};
	const setWorkerHandlers = (spawned: typeof s.onWorkersSpawned, done: typeof s.onWorkersDone, steered: typeof s.onWorkersSteered): void => {
		s.onWorkersSpawned = spawned;
		s.onWorkersDone = done;
		s.onWorkersSteered = steered;
	};

	return { key: opts.key, source: opts.source, orch, orchestratorPid, setTurnHeader, setResumeExtra, setWorkerHandlers, setNoticeHandler, setAlertHandler, setErrorHandler, setRestartedHandler, setStuckHandler: stuck.setHandler, setStuckGuard: stuck.setGuard, resumeAfterError, canResume, authUnchanged, resumeNow, liftLimit, limitPaused, limitModel, setIdleHandler, setAnswerHandlers, nightlyHandover, start, keepaliveSupported, deliver, steer, stop, park, restart, restartSafe, applyModelChange, applyChainChange, applyAccountChange, applyAccountPin, abort, setOwnerCancel, onOwnerCancel, cancelByOwner, compact, lastTurnEndAt: () => s.lastTurnEnd, inKeepalive: () => s.inKeepalive, heldCount: () => s.held.length + s.unstarted.length, turnFailed: () => s.turnFailed, turnFacts: () => ({ ...s.turn, tools: [...s.turn.tools] }), liveWorkers, cancelWorker: (id: string) => s.proc?.cancelWorker?.(id), tell, ompWorkers };
}
export type Orchestrator = ReturnType<typeof createOrchestrator>;

export const main = createOrchestrator({ key: "main", stateFile: join(DATA_DIR, "orchestrator.json"), source: "orchestrator", keepalive: true });
export const { orch, orchestratorPid, setTurnHeader, setNoticeHandler, setAlertHandler, setErrorHandler, setRestartedHandler, resumeAfterError, resumeNow, setIdleHandler, setAnswerHandlers, nightlyHandover, start, keepaliveSupported, deliver, steer, stop, restart, applyModelChange, applyChainChange, applyAccountChange, applyAccountPin, abort, setOwnerCancel, onOwnerCancel, cancelByOwner, compact, liveWorkers } = main;
setActiveModelReader(() => runningModel("orchestrator", orch.activeModel || selectorOf(orchestratorModel())));
