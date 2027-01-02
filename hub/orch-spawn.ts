import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { endSubagents, statusActivity } from "./activity.ts";
import { pendingAsksBlock } from "./asks.ts";
import { chainAfter, DATA_DIR, DOTZ_ROOT, fallbackChain, HUB_TOKEN, log, now, selectorOf, TZ } from "./config.ts";
import { abandonCompact, newCtx } from "./context.ts";
import { Chain, hubChain, keyedSelector, runtimeChained } from "./fallback.ts";
import { msg } from "./i18n.ts";
import { authStamp } from "./limit-alert.ts";
import { limitWatchNow } from "./limit-watch.ts";
import { mediaPromptNote } from "./media-models.ts";
import type { createNightly } from "./nightly-fresh.ts";
import type { OrchRecovery } from "./orch-recovery.ts";
import { MAX_RESTARTS, type OrchOpts, type OrchState, PROBE_TEXT, RESTART_WINDOW_MS, ROTATE_BYTES, type Saved } from "./orch-state.ts";
import { type createPromptSync, handover, lastAnswerAt, modeContract, multiRuntimeNote, recallText } from "./orchestrator-parts.ts";
import { ledgerIn, loadLedger, openRequestsBlock } from "./recall-parts.ts";
import { adapters, runningModel, runtimeFor, runtimeSupportsModel } from "./runtime/index.ts";
import type { AgentProcess } from "./runtime/types.ts";
import { markSteers, steerContract, steerToken } from "./steer-mark.ts";
import type { orchStuck } from "./stuck.ts";
import { staleRotatePrior } from "./worker-hold.ts";

export type OrchSpawnDeps = {
	opts: OrchOpts;
	who: string;
	carriesAsks: boolean;
	tickMs: number;
	s: OrchState;
	chosen: () => { model: string; thinking: string };
	workersFor: (model: string) => string;
	saved: () => Saved;
	promptSync: ReturnType<typeof createPromptSync>;
	stuck: ReturnType<typeof orchStuck>;
	nightly: ReturnType<typeof createNightly>;
	recovery: OrchRecovery;
	readEvents: (p: AgentProcess) => Promise<void>;
	tick: () => void;
	armWatchdog: () => void;
	releaseHeld: () => void;
	markError: (text: string) => void;
};

const CRASH_BACKOFF_MS = [1_000, 3_000, 10_000] as const;

export function createOrchSpawn(deps: OrchSpawnDeps): () => void {
	const { opts, who, carriesAsks, tickMs, s, chosen, workersFor, saved, promptSync, stuck, nightly, recovery, readEvents, tick, armWatchdog, releaseHeld, markError } = deps;
	const { orch } = s;

	return function start(): void {
		if (s.proc) return;
		s.stopping = false;
		const { sessionFile: prior, runtime: priorRuntime, activeModel: priorActive, model: priorModel, promptSync: priorPromptSync } = saved();
		const model = selectorOf(chosen());
		const runtime = runtimeFor("orchestrator");
		const entries = chainAfter(model, fallbackChain("orchestrator")).filter(e => runtimeSupportsModel(runtime.id, e.model));
		const driven = hubChain(runtime.id, entries);
		const nextChain = driven ? new Chain(model, driven, chosen().thinking) : undefined;
		let spawnModel = model;
		if (nextChain) {
			const until = nextChain.exhaustedUntil();
			if (until !== undefined) {
				s.adapter = runtime;
				s.currentModel = model;
				s.chain = nextChain;
				return recovery.pauseExhausted(nextChain, until);
			}
			nextChain.active = nextChain.initial();
			spawnModel = nextChain.selector(nextChain.active);
		}
		const keyMove = Boolean(priorActive) && priorActive !== spawnModel && (keyedSelector(priorActive) || keyedSelector(spawnModel));
		const modelMove = opts.key !== "main" && Boolean(priorModel) && priorModel !== model;
		const rotate = prior && existsSync(prior) && (s.rotating || Boolean(s.freshSwitch) || keyMove || modelMove || (opts.key !== "main" && runtime.caps.contextLimit === "rotate" && staleRotatePrior(prior, lastAnswerAt(prior))) || statSync(prior).size > ROTATE_BYTES || (priorRuntime ?? "omp") !== runtime.id);
		const switched = s.freshSwitch ?? (keyMove ? { again: false } : undefined);
		s.freshSwitch = undefined;
		s.rotating = s.restarting = false;
		s.pendingModel = false;
		s.pendingRestart = "";
		orch.ctx = newCtx();
		const resume = prior && existsSync(prior) && !rotate;
		s.turnsSinceStart = resume ? 0 : 1;
		s.spawnedAt = opts.key === "main" ? undefined : { at: Date.now(), how: resume ? "resumed" : "fresh" };
		if (resume) s.lastTurnEnd = lastAnswerAt(prior) ?? s.lastTurnEnd;
		s.currentModel = model;
		clearTimeout(s.errorHold);
		s.adapter = runtime;
		s.chain = nextChain;
		s.capped = undefined;
		s.usable = undefined;
		const env: Record<string, string> = { DOTZ_ORCHESTRATOR: "1", DOTZ_ROOT, ...(runtime.caps.modeInSystem ? { DOTZ_MODE_IN_SYSTEM: "1" } : {}), ...(opts.light ? { DOTZ_LIGHT: "1" } : {}), ...opts.env };
		if (s.chain) Object.assign(env, s.chain.env(s.chain.active, s.chain.list[s.chain.active].model));
		const switchNote = switched && s.chain ? msg().fallbackFresh(s.chain.label(s.chain.active), Boolean(s.chain.list[s.chain.active].key_file), switched.again, Boolean(s.chain.list[s.chain.active].workers)) : "";
		s.startedModel = spawnModel;
		s.spawnWorkers = workersFor(spawnModel);
		s.reverter.reset();
		orch.activeModel = spawnModel;
		s.chained = !s.chain && runtimeChained(runtime.id, entries);
		const steer = steerToken(HUB_TOKEN, `orchestrator:${opts.key}`);
		const contract = modeContract(Boolean(opts.light));
		const imageNote = `\n\n${mediaPromptNote(runtime.caps.imageGen?.model)}`;
		promptSync.plan({ runtime, contract, imageNote, resume: Boolean(resume), prior: priorPromptSync, light: Boolean(opts.light), env });
		s.proc = markSteers(runtime.start({ role: "orchestrator", cwd: DATA_DIR, model: spawnModel, ...(opts.model?.() ? { workers: s.spawnWorkers } : {}), fallback: s.chain ? [] : entries.filter(e => !e.key_file).map(e => e.model), hubSwitches: Boolean(s.chain), resume: resume ? prior : undefined, env, systemNote: steerContract(steer) + (runtime.caps.modeInSystem ? `\n\n${contract}` : "") + imageNote + multiRuntimeNote(Boolean(opts.light)) }), steer);
		orch.status = "starting";
		orch.pauseCause = undefined;
		orch.pauseProvider = undefined;
		s.pausedAuth = undefined;
		orch.stoppedBy = "";
		orch.stoppedAt = "";
		orch.startedAt = now();
		const state = saved();
		const pausedUntil = Date.parse(state.pausedUntil ?? "");
		const ownerPause = state.pausedKind === "owner";
		if (pausedUntil > Date.now() && !(ownerPause && authStamp() !== state.pausedAuth)) {
			const restoredCause = ownerPause && (state.pausedCause === "auth" || state.pausedCause === "billing") ? state.pausedCause : undefined;
			const restoredProvider = ownerPause && typeof state.pausedProvider === "string" && state.pausedProvider && state.pausedProvider !== "unknown" ? state.pausedProvider : undefined;
			orch.status = "rate-limited";
			orch.pauseKind = ownerPause ? "owner" : "rate";
			orch.pauseCause = restoredCause;
			orch.pauseProvider = restoredProvider;
			s.pausedAuth = ownerPause ? state.pausedAuth : undefined;
			orch.rateLimitedUntil = new Date(pausedUntil).toISOString();
			recovery.setPauseAlerted(true);
			recovery.clearResume();
			recovery.armResume(pausedUntil - Date.now(), ownerPause, state.pausedAuth ?? 0);
			log(`${who} still paused on ${ownerPause ? (restoredCause === "auth" ? "an auth block" : restoredCause === "billing" ? "a billing block" : "a billing/auth block") : "a usage limit"} until ${orch.rateLimitedUntil}; messages are held`);
			if (!ownerPause) limitWatchNow();
		}
		clearInterval(s.ticker);
		s.ticker = setInterval(tick, tickMs);
		void readEvents(s.proc);
		const self = s.proc;
		void s.proc.exited.then(code => {
			if (s.proc !== self) return;
			s.proc = undefined;
			clearInterval(s.ticker);
			orch.status = "stopped";
			s.inBootstrap = false;
			s.bootstrapPrefix = s.bootstrapLater = "";
			stuck.reset();
			promptSync.reset();
			if (s.adapter?.caps.subagents === "live") endSubagents(opts.source);
			clearTimeout(s.errorHold);
			clearTimeout(s.watchdog);
			s.watchdog = undefined;
			abandonCompact(orch.ctx, "the orchestrator process exited");
			if (s.unstarted.length) log(`${who} exited with ${s.unstarted.length} prompt(s) it never started; holding them for the next process`);
			s.held.unshift(...s.unstarted.splice(0));
			log(`${who} exited (${code})`);
			if (code === 143 && !s.restarting && !s.rotating && !s.stopping) log(`${who} got SIGTERM with no restart asked: a kill from outside the gateway, or the hung-turn check above`);
			statusActivity(opts.source, `orchestrator exited (code ${code})`);
			if (s.stopping) return void (s.restarting = s.rotating = s.deferBootstrap = false);
			if (s.restarting || !s.rotating) s.replayAfterStart = true;
			if (s.restarting || s.rotating) return start();
			orch.restarts = orch.restarts.filter(t => Date.now() - t < RESTART_WINDOW_MS);
			if (orch.restarts.length >= MAX_RESTARTS) return markError(`the assistant process exited repeatedly (${MAX_RESTARTS} times in 10 minutes)`);
			orch.restarts.push(Date.now());
			const delay = CRASH_BACKOFF_MS[Math.min(orch.restarts.length - 1, CRASH_BACKOFF_MS.length - 1)]!;
			setTimeout(() => s.stopping || start(), delay);
		});
		s.inBootstrap = false;
		s.bootstrapPrefix = s.bootstrapLater = "";
		const defer = s.deferBootstrap || Boolean(runtime.caps.modeInSystem && runtime.caps.contextLimit === "rotate");
		s.deferBootstrap = false;
		const sendBootstrap = (recall: string, later: string): void => {
			s.proc?.send(recall, "prompt");
			if (later) s.proc?.send(later, "steer");
			if (!s.joinNext && !switched?.again) {
				s.bootstrapPrefix = recall.trimStart().slice(0, 200);
				s.bootstrapLater = later.trimStart().slice(0, 120);
			}
		};
		let deferredOpenBootstrap: { recall: string; later: string } | undefined;
		if (!resume) {
			s.retainNext = s.asksNext = false;
			s.pendingBootstrap = "";
			const asks = carriesAsks ? pendingAsksBlock() : "";
			const recall = recallText(opts.scope?.() ?? "", openRequestsBlock(ledgerIn(dirname(opts.stateFile)), TZ, Date.now(), opts.skipOpen?.()), Boolean(opts.light), Boolean(runtime.caps.modeInSystem)) + switchNote;
			const seed = rotate ? "" : (opts.seed?.(s.joinNext) ?? "");
			const lead = rotate ? handover(priorRuntime && priorRuntime !== runtime.id ? (adapters[priorRuntime] ?? runtime) : runtime, prior!) : seed;
			const later = lead + (asks ? `${rotate || seed ? "\n\n" : ""}${asks}` : "");
			const openCount = rotate ? loadLedger(ledgerIn(dirname(opts.stateFile))).length : 0;
			const hasWaiting = s.held.length > 0 || s.replayAfterStart;
			if (defer && (hasWaiting || !(rotate && openCount > 0))) {
				s.pendingBootstrap = [recall, later].filter(Boolean).join("\n\n");
				if (rotate && openCount > 0) deferredOpenBootstrap = { recall, later };
			} else sendBootstrap(recall, later);
			if (rotate) nightly.started(lead.length);
		} else {
			s.asksNext = true;
			s.joinNext = false;
		}
		s.proc.watchSubagents();
		if (s.continueAfterSwitch && resume) {
			s.proc.send(msg().orchTransient, "followUp");
			armWatchdog();
		}
		s.continueAfterSwitch = false;
		let replayed = 0;
		if (s.replayAfterStart) {
			s.replayAfterStart = false;
			const r = s.onRestarted(stuck.takeLead());
			replayed = r.replayed;
			for (let i = s.held.length - 1; i >= 0; i--) if (r.texts.includes(s.held[i]!.text)) s.held.splice(i, 1);
		}
		if (s.probeAfterStart) {
			s.probeAfterStart = false;
			if (!replayed && !s.held.length) s.proc.send(PROBE_TEXT, "followUp");
		}
		if (orch.status !== "rate-limited") releaseHeld();
		if (deferredOpenBootstrap && s.pendingBootstrap && orch.status !== "rate-limited") {
			s.pendingBootstrap = "";
			sendBootstrap(deferredOpenBootstrap.recall, deferredOpenBootstrap.later);
		}
		const priorRef = orch.sessionFile;
		const spawned = s.proc;
		spawned.refreshSession();
		setTimeout(() => {
			if (s.proc === spawned && (!orch.sessionFile || (!resume && orch.sessionFile === priorRef))) spawned.refreshSession();
		}, 4000);
		const runs = runningModel("orchestrator", model);
		log(`${who} ${resume ? `resumed ${prior}` : rotate ? "rotated to a fresh session" : "started"} (${runs})`);
		statusActivity(opts.source, `orchestrator ${resume ? "resumed its session" : rotate ? "started a fresh session with a handover" : "started"} (${runs})`);
	};
}
