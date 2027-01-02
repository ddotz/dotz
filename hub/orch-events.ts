import { emitEventActivity } from "./activity.ts";
import { log } from "./config.ts";
import { flushCompact, noteEvent } from "./context.ts";
import { ERROR_STREAK_STOP, revertWhy } from "./fallback.ts";
import { ownerView } from "./gateway-added.ts";
import { msg } from "./i18n.ts";
import { noteRecovered, providerOf, recoveryText } from "./limit-alert.ts";
import { noteModelChange } from "./model-guard.ts";
import { orchestratorTurnStarted } from "./notices.ts";
import type { createCompaction } from "./orch-compaction.ts";
import type { OrchRecovery } from "./orch-recovery.ts";
import { FALLBACK_GRACE_MS, keepaliveErrorDropped, type OrchOpts, type OrchState, PROBE_TEXT, type Saved } from "./orch-state.ts";
import { type createPromptSync, startedIndex } from "./orchestrator-parts.ts";
import { stalePauseEnded } from "./pause-ended.ts";
import { runningModel } from "./runtime/index.ts";
import type { AgentProcess } from "./runtime/types.ts";
import { streamDelta } from "./stream-delta.ts";
import type { orchStuck } from "./stuck.ts";
import { LATER_LINE, stripLater } from "./tone.ts";

const WORKER_TOOLS = new Set(["task", "agent", "invoke_subagent", "run_workflow", "dotz_worker", "mcp__dotz__dotz_worker"]);
const INTERNAL_USER_FRAME_RE = /^<(?:system-reminder|dotz-worker-report|omo-)/i;
const QUIET_INBOX_RE = /^\[dotz inbox\]\s+(?:watch\b|1회\s*감시|one-shot\s+watch|조용한\s*점검|quiet\s+check)/i;
const INBOX_TARGET_RE = /^\[dotz inbox\]\s+(\S+)/;
const MAIL_CONV_RE = /\((mail:[^\s)]+)\)/;
const DIRECT_TARGET_RE = /^(?:ch:\d+|mail:\S+|settings:\S+|alert|worklog|quick)$/;
const PROACTIVE_BLOCK_RE = /<proactive-context>[\s\S]*?<\/proactive-context>/gi;
const CHANNEL_SETUP_LINE_RE = /^\s*channel\s+#\S+\s+setup:.*$/gm;
const WRAPPER_LINE_RE = /^\s*\((?:아직\s*답하지\s*않은\s*선택\s*질문|open\s+choice\s+questions|작업\s*채널\s*목록|work\s+channel\s+list)[^\n]*\)\s*$/gim;

function defaultStreamTarget(key: string): string {
	return key === "main" ? "main" : key.replace(/^web:/, "");
}

function streamTargetFromPrompt(text: string, fallback: string): { target: string; silent: boolean } {
	const t = text.trimStart();
	if (INTERNAL_USER_FRAME_RE.test(t) || QUIET_INBOX_RE.test(t)) return { target: fallback, silent: true };
	const mail = MAIL_CONV_RE.exec(t);
	if (mail?.[1]) return { target: mail[1], silent: false };
	const m = INBOX_TARGET_RE.exec(t);
	if (!m?.[1]) return { target: fallback, silent: false };
	const tok = m[1];
	if (tok === "web" || tok === "chat" || tok === "dm" || tok === "terminal") return { target: "main", silent: false };
	if (tok.startsWith("web:")) return { target: tok.slice(4), silent: false };
	if (DIRECT_TARGET_RE.test(tok)) return { target: tok, silent: false };
	return { target: fallback, silent: false };
}

function barePromptText(raw: string): string {
	return ownerView(raw)
		.replace(PROACTIVE_BLOCK_RE, " ")
		.replace(CHANNEL_SETUP_LINE_RE, " ")
		.replace(WRAPPER_LINE_RE, " ")
		.trim();
}

export type OrchEventsDeps = {
	opts: OrchOpts;
	who: string;
	s: OrchState;
	saved: () => Saved;
	save: (patch: Saved) => void;
	compactAt: () => number;
	compaction: ReturnType<typeof createCompaction>;
	stuck: ReturnType<typeof orchStuck>;
	promptSync: ReturnType<typeof createPromptSync>;
	recovery: OrchRecovery;
	settleRevert: (idle: boolean) => void;
	switchInPlace: () => boolean;
	releaseHeld: () => void;
	armWatchdog: () => void;
	restartWhenFree: (why: string) => boolean;
	markError: (text: string) => void;
	clearError: () => void;
};

export function createOrchEvents(deps: OrchEventsDeps): (p: AgentProcess) => Promise<void> {
	const { opts, who, s, saved, save, compactAt, compaction, stuck, promptSync, recovery, settleRevert, switchInPlace, releaseHeld, armWatchdog, restartWhenFree, markError, clearError } = deps;
	const { orch } = s;
	const compacting = compaction.active;

	return async function readEvents(p: AgentProcess): Promise<void> {
		let streamTarget = defaultStreamTarget(opts.key);
		let streamSilent = false;
		try {
		for await (const ev of p.events) {
			if (p !== s.proc || s.restarting || s.rotating || s.stopping) break;
			stuck.event(ev);
			emitEventActivity(opts.source, ev);
			noteEvent(orch.ctx, ev, compaction.port);
			if (ev.type === "usage") compaction.onUsage(ev.tokens);
			switch (ev.type) {
				case "text_delta":
					if (!s.inBootstrap && !s.inKeepalive && !streamSilent && ev.delta) streamDelta.push(opts.source, streamTarget, ev.delta);
					break;
				case "activity":
					if (ev.row.type === "tool_call") {
						streamDelta.end(opts.source, "tool_call");
						s.turn.toolCalls++;
						const tool = String(ev.row.tool ?? "").trim().toLowerCase();
						if (tool && !s.turn.tools.includes(tool) && s.turn.tools.length < 24) s.turn.tools.push(tool);
						if (WORKER_TOOLS.has(tool)) s.turn.workerSpawned = true;
					} else if (ev.row.type === "error") {
						streamDelta.end(opts.source, "error");
					} else if (ev.row.type === "tool_result" && ev.row.is_error === true) {
						s.turn.toolErrors++;
					}
					break;
				case "turn_start":
					streamDelta.end(opts.source, "turn_start");
					streamSilent = false;
					orch.resuming = false;
					s.turnFailed = false;
					s.turn = {
						tools: [],
						toolCalls: 0,
						toolErrors: 0,
						workerSpawned: s.pendingWorkerWake,
						...(s.pendingUserText ? { promptText: s.pendingUserText } : {}),
					};
					s.pendingUserText = undefined;
					s.pendingWorkerWake = false;
					promptSync.onTurnStart(s.inKeepalive);
					if (opts.key === "main") orchestratorTurnStarted();
					if (s.spawnedAt) {
						log(`${who} first turn started ${Date.now() - s.spawnedAt.at} ms after its ${s.spawnedAt.how} spawn`);
						s.spawnedAt = undefined;
					}
					clearTimeout(s.errorHold);
					if (orch.status !== "rate-limited") orch.status = "working";
					stuck.begin();
					s.unstarted.length = 0;
					clearTimeout(s.watchdog);
					s.unstartedRestarts = 0;
					recovery.clearTransientTimer();
					break;
				case "turn_end": {
					streamDelta.end(opts.source, "turn_end");
					streamTarget = defaultStreamTarget(opts.key);
					streamSilent = false;
					const wasBootstrap = s.inBootstrap;
					if (s.bootstrapPrefix) s.bootstrapPrefix = s.bootstrapLater = "";
					s.inBootstrap = false;
					s.pendingUserText = undefined;
					orch.status = orch.status === "rate-limited" ? "rate-limited" : "idle";
					orch.resuming = false;
					if (stuck.ended()) {
						s.replayAfterStart = true;
						break;
					}
					promptSync.onTurnEnd(!s.turnFailed && orch.status !== "rate-limited", s.inKeepalive);
					settleRevert(true);
					if (orch.status === "idle" && recovery.settleChain()) break;
					s.lastTurnEnd = Date.now();
					if (s.inKeepalive) s.inKeepalive = false;
					else if (orch.status === "idle") s.keepalives = 0;
					if (orch.status === "idle" && recovery.getPauseAlerted()) {
						recovery.setPauseAlerted(false);
						releaseHeld();
					} else if (orch.status === "idle") {
						if (s.rotateWhenIdle || (++s.turnsSinceStart > 1 && orch.ctx.tokens > compactAt() && !compacting())) compaction.limit(s.rotateWhenIdle);
						else if (s.pendingRestart) {
							const why = s.pendingRestart;
							s.pendingRestart = "";
							restartWhenFree(`${why}, after the turn`);
						} else if (s.pendingModel) {
							s.pendingModel = false;
							if (!switchInPlace()) restartWhenFree("model or effort change");
						} else {
							s.proc?.refreshUsage();
							flushCompact(orch.ctx, compaction.port);
						}
					}
					if (orch.status === "idle") {
						if (!wasBootstrap) s.onTurnEnd(s.turnFailed);
						if (s.rotating) s.onIdle();
						else setTimeout(() => orch.status === "idle" && s.onIdle(), 0);
					}
					break;
				}
				case "workers_spawned":
					s.turn.workerSpawned = true;
					s.onWorkersSpawned(ev.workers);
					break;
				case "workers_done":
					s.inBootstrap = false;
					if (orch.status !== "working") s.pendingWorkerWake = true;
					s.turn.workerSpawned = true;
					s.onWorkersDone(ev.ids);
					if (orch.status === "idle" && orch.ctx.compaction.state === "queued") setTimeout(() => orch.status === "idle" && flushCompact(orch.ctx, compaction.port), 0);
					break;
				case "workers_steered":
					s.onWorkersSteered(ev.ids);
					break;
				case "user": {
					const owed = startedIndex(s.unstarted, ev.text);
					if (owed >= 0) s.unstarted.splice(owed, 1);
					const t = ev.text.trimStart();
					if (s.bootstrapPrefix && t.startsWith(s.bootstrapPrefix)) {
						s.inBootstrap = true;
						s.bootstrapPrefix = "";
						if (s.bootstrapLater && t.includes(s.bootstrapLater)) s.bootstrapLater = "";
					} else if ((s.bootstrapLater && t.startsWith(s.bootstrapLater)) || t.startsWith(PROBE_TEXT)) {
						s.inBootstrap = true;
						s.bootstrapPrefix = s.bootstrapLater = "";
					} else {
						s.inBootstrap = false;
						s.bootstrapPrefix = s.bootstrapLater = "";
					}
					if (!s.inBootstrap && !recovery.isResumeNote(ev.text)) {
						const resolved = streamTargetFromPrompt(ev.text, defaultStreamTarget(opts.key));
						streamTarget = resolved.target;
						streamSilent = resolved.silent;
						if (!INTERNAL_USER_FRAME_RE.test(t)) {
							const bare = barePromptText(ev.text) || undefined;
							if (orch.status === "working") {
								if (bare) s.turn.promptText = bare;
							} else {
								s.pendingUserText = bare;
								s.turn.promptText = bare;
							}
						}
						if (s.onPrompt(ev.text) === true) s.proc?.abort();
					}
					break;
				}
				case "assistant":
					streamDelta.end(opts.source, ev.stop === "error" ? "error" : ev.stop === "aborted" ? "abort" : "assistant");
					if (ev.text && !s.inBootstrap) {
						orch.lastText = stripLater(ev.text) || LATER_LINE;
						s.onText(ev.text);
					}
					if (ev.text && (ev.stop === "stop" || ev.stop === "length")) {
						if (s.inBootstrap) log(`${who} dropped bootstrap reply (${ev.text.length} chars): ${ev.text.slice(0, 80)}`);
						else s.onAnswer(ev.text);
					}
					if (ev.stop !== "error" && ev.text && recovery.getReturning() && s.chain && p === s.proc) {
						const returning = recovery.getReturning()!;
						const line = msg().fallbackMove(s.chain.label(returning.from), s.chain.label(returning.to), "revert");
						recovery.clearReturning();
						log(`${who} ${line}`);
						s.onNotice(line);
					}
					if (ev.stop !== "error" && ev.text && s.chain && !s.chain.list[s.chain.active].key_file && saved().apiSince) {
						save({ apiSince: undefined });
						s.onAlert(msg().apiEnd(s.chain.label(s.chain.active)));
					}
					if ((ev.stop === "error" || ev.stop === "aborted") && !s.inKeepalive) s.turnFailed = true;
					if (ev.stop !== "error") {
						if (recovery.hasResumeTimer() || orch.status === "rate-limited") {
							recovery.clearResume();
							s.pausedAuth = undefined;
							stalePauseEnded({ who, orch, lp: recovery.lp, save });
						}
						recovery.resetErrorState();
						clearError();
						const back = noteRecovered("orchestrator", providerOf(runningModel("orchestrator", recovery.limitModel())));
						if (back) s.onAlert(recoveryText(back.since));
					} else if (s.inKeepalive && keepaliveErrorDropped(ev.error.kind)) {
						log(`keepalive failed (${ev.error.text.replace(/\s+/g, " ").slice(0, 120)}); not retried, the next message is the next try`);
					} else if (ev.error.kind !== "rate" && ev.error.kind !== "owner" && recovery.errorStreak.fail() !== "go") {
						if (recovery.errorStreak.stopped && !recovery.getStreakAlerted()) {
							recovery.setStreakAlerted(true);
							log(`${who} ${ERROR_STREAK_STOP} failed turns in a row; automatic retries stop until a turn succeeds`);
							markError(ev.error.text);
						}
					} else if (s.chained) {
						const failed = ev.error;
						clearTimeout(s.errorHold);
						s.errorHold = setTimeout(() => recovery.handleError(failed), FALLBACK_GRACE_MS);
					} else recovery.handleError(ev.error);
					break;
				case "session":
					orch.sessionFile = ev.ref;
					save({ sessionFile: orch.sessionFile, model: s.currentModel, runtime: s.adapter?.id, activeModel: orch.activeModel, ...promptSync.sessionFields() });
					if (orch.status === "starting") {
						orch.status = "idle";
						flushCompact(orch.ctx, compaction.port);
					}
					break;
				case "spend": {
					const reached = s.chain?.spend(ev.tokens, ev.usd);
					if (reached?.capped) s.capped = reached;
					break;
				}
				case "compaction":
					compaction.onEnd(ev);
					if (s.pendingModel && !compacting() && !s.rotating && orch.status === "idle") {
						s.pendingModel = false;
						if (!switchInPlace()) restartWhenFree("model or effort change");
					}
					if (!compacting() && !s.rotating && !s.restarting && orch.status === "idle" && s.held.length) {
						log(`${who} compaction over; delivering ${s.held.length} prompt(s) that arrived during it`);
						releaseHeld();
						armWatchdog();
					}
					break;
				case "fallback": {
					log(`${who} model fallback${ev.worker ? " (task worker)" : ""}: ${ev.from} -> ${ev.to}${ev.reason ? ` (${ev.reason.replace(/\s+/g, " ").slice(0, 200)})` : ""}`);
					const line = msg().modelFallback(ev.from, ev.to, ev.reason ? (/refusal/i.test(ev.reason) ? "refusal" : s.adapter?.classifyError(ev.reason)) : undefined, ev.worker);
					if (!ev.worker) {
						clearTimeout(s.errorHold);
						orch.activeModel = noteModelChange(opts.key === "main" ? "orchestrator" : opts.key, ev.from, ev.to, "fallback");
					}
					if (ev.worker || s.chain) s.onNotice(line);
					else {
						if (p.setModel) s.reverter.note(s.startedModel, revertWhy(ev.reason ?? "", s.adapter?.classifyError(ev.reason ?? "")), ev.from, ev.reason ?? "");
						s.onAlert(`${line}${p.setModel ? "" : ` ${msg().modelNoRevert}`}`);
					}
					break;
				}
			}
		}
		} finally {
			streamDelta.end(opts.source, "exit");
		}
	};
}
