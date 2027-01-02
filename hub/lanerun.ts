import { type Lane, persist, setStatus, dir, laneMode, laneWorkerModel, ownerNotes, hooks, pendingFile } from "./lanestate.ts";
import { adapters, HARNESS_NAMES, runningModelFor, runtimeFor, runtimeForLane, runtimeSupportsModel } from "./runtime/index.ts";
import { headTail } from "./runtime/handover-files.ts";
import type { RuntimeAdapter } from "./runtime/types.ts";
import { SUMMARY_MAX_CHARS } from "./compact-instructions.ts";
import { msg } from "./i18n.ts";
import { DATA_DIR, DOTZ_ROOT, HOME, HUB_TOKEN, log, chainAfter, compactAtFor, fallbackChain, parseSelector, lanesCompactAtFor, lanesHarnessGate, lanesKeepRecent, lanesSkillPacks } from "./config.ts";
import * as discord from "./discord.ts";
import { loadProjects } from "./projects.ts";
import { resolveLaneSkillPacks } from "./skill-packs.ts";
import { isExpensive } from "./lanegates.ts";
import { markSteers, steerContract, steerToken } from "./steer-mark.ts";
import { hubChain, Chain, keyedWorker, Reverter, runtimeChained, workerKeyEnv } from "./fallback.ts";
import { pauseExhausted } from "./lanefailover.ts";
import { statusActivity, endSubagents } from "./activity.ts";
import { laneLive } from "./lanehold.ts";
import { createStuckWatch, stuckLine, takeSnapshot } from "./stuck.ts";
import { readEvents } from "./laneevents.ts";
import { abandonCompact, newCtx } from "./context.ts";
import { report, withHeld } from "./lanereport.ts";
import { withWorktree } from "./lanetree.ts";
import { prompt } from "./laneprompt.ts";
import { footer, writeContract } from "./lanefooter.ts";
import { gateBootstrap, harnessGate } from "./done-gate.ts";
import { codingHarnessDir, ensureCodingHarness } from "./dotz-core-install.ts";
import { endedFor, exclusive, stopProcess } from "./laneclose.ts";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { laneLimits } from "./lanelimits.ts";
import { unfinishedWork } from "./laneunfinished.ts";

export const RECOVERY_MAX = 3;
export const RECOVERY_WINDOW_MS = 60 * 60_000;
export const COMPACT_TIMEOUT_MS = 5 * 60_000;
export const LANE_HANDOVER_MAX_CHARS = 10_000;

let onLaneFreed: (() => void) | undefined;
export function setOnLaneFreed(fn: (() => void) | undefined): void {
	onLaneFreed = fn;
}

export function laneHandoverBlock(laneName: string, previous: string | undefined, sourceRuntime?: string, targetRuntime?: string | RuntimeAdapter): string {
	if (!previous) return "";
	const targetRt = (typeof targetRuntime === "object" ? targetRuntime : targetRuntime ? adapters[targetRuntime] : undefined) ?? runtimeFor("lane");
	const srcRt: RuntimeAdapter = (sourceRuntime && sourceRuntime !== targetRt.id ? adapters[sourceRuntime] : undefined) ?? targetRt;
	const readable = existsSync(previous) || !previous.includes("/");
	const rawSummary = readable
		? (srcRt.lastCompactionSummary?.(previous) || (srcRt !== targetRt ? targetRt.lastCompactionSummary?.(previous) : undefined))?.trim()
		: undefined;
	const summary = rawSummary ? headTail(rawSummary, Math.min(SUMMARY_MAX_CHARS, 4_000), 0.5) : undefined;
	const reportFile = join(dir(laneName), "report.md");
	let rawReport: string | undefined;
	if (existsSync(reportFile)) {
		try {
			rawReport = readFileSync(reportFile, "utf8").trim() || undefined;
		} catch {
			rawReport = undefined;
		}
	}
	const lastReport = rawReport ? headTail(rawReport, 1_500, 0.45) : undefined;
	const rawTail = readable
		? (srcRt.recentExchanges(previous) || (srcRt !== targetRt ? targetRt.recentExchanges(previous) : undefined)) || undefined
		: undefined;
	const overhead = msg().laneHandover(previous, "x", summary, lastReport).length - 1;
	const room = Math.max(0, LANE_HANDOVER_MAX_CHARS - overhead);
	let tail: string | undefined;
	if (rawTail && room > 0) {
		if (rawTail.length <= room) {
			tail = rawTail;
		} else {
			const sliced = rawTail.slice(rawTail.length - room);
			const boundary = sliced.indexOf("\n\n");
			let trimmed: string;
			if (boundary >= 0) {
				trimmed = sliced.slice(boundary + 2);
			} else {
				const c0 = sliced.charCodeAt(0);
				trimmed = c0 >= 0xdc00 && c0 <= 0xdfff ? sliced.slice(1) : sliced;
			}
			tail = trimmed.trimStart() || undefined;
		}
	}
	return msg().laneHandover(previous, tail, summary, lastReport);
}

export function clearCompactDeadline(lane: Lane): void {
	clearTimeout(lane.compactTimer);
	lane.compactTimer = undefined;
}

export function armCompactDeadline(lane: Lane): void {
	clearCompactDeadline(lane);
	if (lane.ctx.compaction.state !== "compacting" || !lane.proc) return;
	const proc = lane.proc;
	lane.compactTimer = setTimeout(() => {
		lane.compactTimer = undefined;
		if (lane.proc !== proc || lane.ctx.compaction.state !== "compacting") return;
		log(`lane ${lane.name} compaction timed out after ${Math.round(COMPACT_TIMEOUT_MS / 60_000)}m; abandoning compaction`);
		abandonCompact(lane.ctx, "compaction timed out");
		if ((runtimeForLane(lane).caps.contextLimit === "rotate" || lane.runtime === "agy") && !lane.restarting && !lane.revive && laneLive(lane) === 0) {
			void rotateLaneSession(lane, "compaction timed out").catch(e => log(`lane ${lane.name} rotation after compaction timeout failed: ${(e as Error).message}`));
		} else if (lane.sessionFile) {
			recover(lane, COMPACTION_FAILED, false);
		}
	}, COMPACT_TIMEOUT_MS);
}

export async function rotateLaneSession(lane: Lane, why: string, continueAfter = false): Promise<void> {
	return exclusive(lane, () => rotateNow(lane, why, continueAfter));
}

async function rotateNow(lane: Lane, why: string, continueAfter: boolean): Promise<void> {
	const previous = lane.sessionFile;
	const prevRuntime = sessionRuntime(lane);
	const old = lane.proc;
	if (!old) return;
	if (lane.timer && lane.unreported && lane.lastText) {
		clearTimeout(lane.timer);
		lane.timer = undefined;
		report(lane, lane.lastText, lane.lastText.startsWith("[lane error]"));
	}
	clearCompactDeadline(lane);
	lane.quiet = true;
	stopProcess(lane);
	await old.exited;
	const ended = endedFor(lane, old);
	if (ended === "stop") {
		lane.quiet = false;
		setStatus(lane, "exited");
	}
	if (ended !== undefined) return;
	lane.ctx = newCtx();
	lane.retainNext = lane.contractDue = undefined; // the fresh session's handover already carries the nudge and the footer
	if (!spawn(lane, false) || !lane.proc) {
		const err = lane.startError ?? "unknown";
		report(lane, `[fail] 세션을 새 대화로 교체하지 못했어요: ${err}. 원인(작업 폴더, 하네스, 모델)을 고쳐 다시 띄우세요.`, true);
		throw new Error(`lane ${lane.name} could not start: ${err}`);
	}
	const prior = laneHandoverBlock(lane.name, previous, prevRuntime, runtimeForLane(lane));
	const brief = join(dir(lane.name), "brief.md");
	const lastReport = join(dir(lane.name), "report.md");
	// The fresh session has neither the launch prompt nor a compaction hook to carry the lane's identity and rules: the footer goes in with it.
	const body = `${msg().laneRotated(why, lane.cwd, brief, lastReport)}${prior ? `\n\n${prior}` : ""}${footer(lane)}`;
	const held = lane.held?.splice(0);
	if (held?.length) {
		lane.held = undefined;
		persist(lane);
	}
	const base = continueAfter ? `${body}\n\n${msg().laneCompactFailed}` : body;
	const text = held?.length ? msg().heldMessages(base, held) : base;
	prompt(lane, text);
	if (!continueAfter && !held?.length) lane.silent = { lastText: lane.lastText };
}

const watches = new WeakMap<Lane, ReturnType<typeof createStuckWatch>>();
/** One stuck-turn watch per lane (hub/stuck.ts), fed by the lane's events (laneevents.ts): it aborts a turn that shows no progress for stuckTurnMs() and recovers the lane on the same session when the abort does not end the turn. A running subagent excuses a silent turn only while it sits in wait or task; a compaction and an owner question excuse it too. The line goes to the lane's own channel only; past the hourly cap the orchestrator is told once. */
export function laneStuck(lane: Lane): ReturnType<typeof createStuckWatch> {
	let w = watches.get(lane);
	if (!w) {
		w = createStuckWatch({
			key: `lane:${lane.name}`,
			pid: () => lane.proc?.pid,
			sessionFile: () => lane.sessionFile,
			exempt: () => lane.status !== "working" || !lane.proc || (laneLive(lane) > 0 && (w!.waiting() || (!w!.hasOpenTool() && Boolean(lane.proc.awaitingAsync?.())))) || w!.inOwnTimeout() || lane.ctx.compaction.state === "queued" || lane.ctx.compaction.state === "compacting" || Boolean(lane.pendingAsk),
			abort: () => lane.proc?.abort(lane.runtime === "omp" || lane.runtime === "agy"),
			restart: why => recover(lane, `${why} (턴이 끝나지 않았어요)`, true, true),
			stuck: minutes => hooks.notice(lane, `작업이 ${minutes}분 동안 멈춰 있어서 끊고 다시 이어가요.`),
			capped: minutes => hooks.report(lane, `[lane stuck] 턴이 ${minutes}분 동안 멈춰 있어요. 한 시간 안에 ${RECOVERY_MAX}번 자동 복구했는데 또 멈춰서 더는 건드리지 않아요. 직접 확인해 주세요.`),
		});
		watches.set(lane, w);
	}
	return w;
}

// The runtime whose session file a lane holds: recorded at spawn, else (a lane saved before it was recorded) read from the
// session's place: omp keeps sessions under ~/.omp, OmO under ~/.omo (or its agent dir), Claude Code names a bare id.
export function sessionRuntime(l: Pick<Lane, "runtime" | "sessionFile">): string | undefined {
	if (l.runtime) return l.runtime;
	const f = l.sessionFile;
	if (!f) return undefined;
	if (/\/\.omp\//.test(f)) return "omp";
	const omoDir = process.env.OMO_CODING_AGENT_DIR;
	if (/\/\.omo\//.test(f) || (omoDir && f.startsWith(`${omoDir}/`))) return "omo";
	if (/\/antigravity-cli\/brain\//.test(f)) return "agy";
	return f.includes("/") ? undefined : "claude";
}
export const harnessName = (id: string) => HARNESS_NAMES[id] ?? id;

// A session is never resumed by another runtime than the one that wrote it: an omp session handed to OmO killed the lane
// at once (gateway-ui, 2026-10-20 17:16), and a resumed foreign session would also lose its prompt cache. The owner is
// offered a handover instead (handoverLane): the same lane in a fresh session on the current runtime.
export class LaneRuntimeMismatch extends Error {
	readonly code = "runtime_mismatch";
	constructor(readonly lane: string, readonly from: string, readonly to: string) {
		super(msg().laneRuntimeRefused(lane, harnessName(from), harnessName(to)));
	}
}
export function runtimeMismatch(lane: Pick<Lane, "name" | "runtime" | "targetRuntime" | "sessionFile">): LaneRuntimeMismatch | undefined {
	const from = sessionRuntime(lane);
	const to = runtimeForLane(lane).id;
	return from && from !== to ? new LaneRuntimeMismatch(lane.name, from, to) : undefined;
}

// Starts the lane's process; false when a resume is refused because the session belongs to another runtime (the lane is
// then left exited, untouched).
// A process that could not start leaves the lane ended, never "starting" with no process holding a slot (acme-allowance-review on the
// Mac mini, 2026-10-29, kept the next lane waiting for memory). A start nobody is waiting on (a resume) is reported to the
// orchestrator as a failure to fix; a launch returns the error to its caller (laneops begin).
function startFailed(lane: Lane, why: string, resume: boolean): void {
	lane.proc = undefined;
	lane.died = undefined;
	lane.startError = why;
	setStatus(lane, "exited");
	log(`lane ${lane.name} could not start: ${why}`);
	if (resume) report(lane, `[fail] 세션 프로세스를 다시 띄우지 못했어요: ${why}. 원인(작업 폴더, 하네스, 모델)을 고쳐 다시 띄우세요.`, true);
}

// The lane's guard counts Fable as owner-asked when the lane was launched with owner_asked_for_fable, or when the lane or its task
// workers run a Fable model the owner picked (a model picker, /model, or the lanes/workers defaults). A launch that names Fable is
// refused without the ask (hub/routes-lanes.ts), and a worker switch the lane recorded itself (workerByLane) is not the owner's pick.
export const ownerAsked = (lane: Pick<Lane, "fableOk" | "model" | "workerModel" | "workerByLane">): boolean =>
	Boolean(lane.fableOk) || isExpensive(lane.model) || (!lane.workerByLane && isExpensive(laneWorkerModel(lane)));

let harnessPreparing: Promise<void> | undefined;
function prepareCodingHarnessLazy(): void {
	if (harnessPreparing) return;
	harnessPreparing = ensureCodingHarness(DATA_DIR)
		.then(lines => {
			for (const line of lines) log(line);
		})
		.catch(e => log(`coding harness lazy install failed: ${(e as Error).message}`))
		.finally(() => {
			harnessPreparing = undefined;
		});
}

export function spawn(lane: Lane, resume: boolean): boolean {
	if (resume) {
		const wrong = runtimeMismatch(lane);
		if (wrong) {
			log(`lane ${lane.name} not resumed: its session was written by ${wrong.from}, lanes run on ${wrong.to}`);
			setStatus(lane, "exited");
			return false;
		}
	}
	const prevRuntime = sessionRuntime(lane);
	const rt = runtimeForLane(lane);
	const entries = chainAfter(lane.model, fallbackChain("lanes")).filter(e => runtimeSupportsModel(rt.id, e.model));
	// The hub switches the chain itself on OmO, and on omp when an entry is conditional (fallback.ts hubChain); otherwise the
	// runtime gets the models as its own plain fallback list.
	const driven = hubChain(rt.id, entries);
	lane.chain = driven ? new Chain(lane.model, driven, parseSelector(lane.model).thinking) : undefined;
	lane.capped = undefined;
	let spawnModel = lane.model;
	const env: Record<string, string> = { DOTZ_LANE: lane.name, ...(ownerAsked(lane) ? { DOTZ_OWNER_ASKED_FABLE: "1" } : {}), ...(rt.caps.ownerHooks && !(laneMode(lane) === "coding" && lanesHarnessGate()) ? { DONE_GATE_DISABLED: "1" } : {}) };
	if (lane.chain) {
		const until = lane.chain.exhaustedUntil();
		if (until !== undefined) {
			pauseExhausted(lane, lane.chain, until);
			return true;
		}
		lane.chain.active = lane.chain.initial();
		spawnModel = lane.chain.selector(lane.chain.active);
		Object.assign(env, lane.chain.env(lane.chain.active, laneWorkerModel(lane)));
	}
	// The workers' own chain may stand on an API-key entry; a process already on a key follows that entry's `workers` switch instead.
	if (!env.DOTZ_KEY_PROVIDER) Object.assign(env, workerKeyEnv(laneWorkerModel(lane), fallbackChain("workers")));
	// On a keyed entry that lets workers use the key, the lane's task workers run on the key provider's copy of the worker model.
	const keyedWorkers = keyedWorker(env);
	const workerModel = keyedWorkers ?? laneWorkerModel(lane);
	lane.workerSlots = laneLimits(lane).workers;
	const loads = rt.caps.doneGate;
	const coding = laneMode(lane) === "coding";
	const effectivePacks = loads && coding ? resolveLaneSkillPacks(lane, loadProjects(), discord.channels, lanesSkillPacks(), HOME) : undefined;
	const offered = loads && coding ? harnessGate(loads, lane.worktree?.path, effectivePacks) : undefined;
	if (loads && coding && !offered && lanesHarnessGate() && !runtimeFor("lane").caps.doneGate && !codingHarnessDir(DATA_DIR)) {
		prepareCodingHarnessLazy();
	}
	const blocked = offered && rt.harnessBlocked?.();
	if (blocked) log(`lane ${lane.name} starts without the coding harness, as before it: ${blocked}`);
	const gate = blocked ? undefined : offered;
	const desiredFingerprint = gate ? gate.fingerprint : undefined;
	const rotatesOnHarnessChange = Boolean(loads && (loads !== "extensions" || rt.caps.resumeKeepsSystem));
	const legacySession = Boolean(lane.harnessSession && !lane.harnessFingerprint);
	const packsActive = Boolean(gate && gate.dir !== gate.coreDir);
	const harnessChanged = gate
		? !lane.harnessSession || (lane.harnessFingerprint ? lane.harnessFingerprint !== desiredFingerprint : packsActive)
		: Boolean(lane.harnessSession || lane.harnessFingerprint);
	// Claude Code keeps the system prompt and agy the gemini folder a conversation started with, so a resume across a change of the harness
	// (a mode switch, the payload, skill packs, gate_rules or lanes.harness_gate changed, a conversation from before the harness) is a fresh conversation with a handover.
	let handover: string | undefined;
	if (resume && rotatesOnHarnessChange && harnessChanged) {
		const previous = lane.sessionFile;
		const prior = laneHandoverBlock(lane.name, previous, prevRuntime, rt);
		const lead = msg().laneHarnessHandover(Boolean(gate), lane.cwd, join(dir(lane.name), "brief.md"), join(dir(lane.name), "report.md"));
		handover = withWorktree(lane, `${lead}${prior ? `\n\n${prior}` : ""}`) + footer(lane);
		resume = false;
		log(`lane ${lane.name}: the coding harness changed (${lane.harnessFingerprint ?? (lane.harnessSession ? "legacy" : "off")} -> ${desiredFingerprint ?? "off"}), so it continues in a fresh conversation with a handover (previous ${previous ?? "none"})`);
	}
	lane.fresh = undefined;
	let proc: ReturnType<RuntimeAdapter["start"]>;
	try {
	// posix_spawn with a missing cwd reports ENOENT for the binary (`omo`), which hides the real cause.
	if (!existsSync(lane.cwd)) throw new Error(`working directory does not exist: ${lane.cwd}`);
	// Rewritten at every spawn, with the rest of the lane's settings: the extension re-reads it after a compaction.
	env.DOTZ_LANE_CONTRACT = writeContract(lane);
	env.DOTZ_ROOT = DOTZ_ROOT;
	const steer = steerToken(HUB_TOKEN, `lane:${lane.name}`);
	proc = markSteers(rt.start({
		role: "lane",
		systemNote: steerContract(steer),
		cwd: lane.cwd,
		model: spawnModel,
		// A plain list cannot bill through a key: those entries are left out (on Claude Code one would repeat the main model).
		fallback: lane.chain ? [] : entries.filter(e => !e.key_file).map(e => e.model),
		hubSwitches: Boolean(lane.chain),
		...(gate ? { codingHarness: gate.dir, ...(gate.coreDir !== gate.dir ? { codingHarnessHome: gate.coreDir } : {}) } : {}),
		resume: resume ? lane.sessionFile : undefined,
		// The omp-side orchestrator-guard blocks Fable / max-effort worker spawns unless the owner asked for them.
		env,
		// Rewritten at every spawn so changed lanes.* settings apply the next time the lane starts or resumes.
		lane: { name: lane.name, dir: dir(lane.name), workerModel, workerFallback: keyedWorkers ? [] : chainAfter(laneWorkerModel(lane), fallbackChain("workers")).filter(e => !e.key_file && runtimeSupportsModel(rt.id, e.model)).map(e => e.model), compactAt: compactAtFor(spawnModel, lanesCompactAtFor(rt.id)), keepRecent: lanesKeepRecent(), workerSlots: lane.workerSlots },
	}), steer);
	} catch (e) {
		startFailed(lane, (e as Error).message, resume);
		return false;
	}
	lane.runtime = rt.id;
	// A fresh session, or one resumed right after a switch to coding mode, in a worktree without a gate file waits for the harness's bootstrap there before its first prompt (hub/done-gate.ts).
	lane.bootstrapping = undefined;
	lane.onBootstrapFlush = undefined;
	clearCompactDeadline(lane);
	if (gate && (!resume || lane.bootstrapDue)) {
		const worktree = lane.worktree?.path;
		const willBootstrap = Boolean(worktree && existsSync(worktree) && !existsSync(join(worktree, ".omp", "gate.json")));
		if (willBootstrap) {
			const innerSend = proc.send.bind(proc);
			const target = proc;
			lane.bootstrapping = true;
			proc.send = (text, mode) => {
				lane.bootstrapping = undefined;
				innerSend(text, mode);
				if (lane.proc === target && mode === "prompt") {
					const flush = lane.onBootstrapFlush;
					lane.onBootstrapFlush = undefined;
					flush?.();
				}
			};
		}
		proc = gateBootstrap(proc, gate, lane);
	}
	lane.bootstrapDue = undefined;
	if (!resume && lane.sessionFile) lane.fresh = { ...(gate ? { harness: true as const, fingerprint: desiredFingerprint } : {}), ...(handover ? { handover } : {}) };
	else if (!resume) {
		lane.harnessSession = gate ? true : undefined;
		lane.harnessFingerprint = desiredFingerprint;
		lane.handoverNext = handover;
		persist(lane);
	} else if (!rotatesOnHarnessChange) {
		lane.harnessSession = gate ? true : undefined;
		lane.harnessFingerprint = desiredFingerprint;
		persist(lane);
	} else if (gate && legacySession && !packsActive) {
		lane.harnessFingerprint = desiredFingerprint;
		persist(lane);
	}
	lane.activeModel = spawnModel;
	lane.contractQueued = undefined; // a new process holds no queued re-read
	lane.startedModel = spawnModel;
	lane.reverter = new Reverter();
	lane.chained = !lane.chain && runtimeChained(lane.runtime, entries);
	lane.activeWorkerModel = workerModel;
	lane.proc = proc;
	lane.quiet = false;
	lane.spawnedAt = Date.now();
	lane.parked = undefined;
	lane.died = undefined;
	lane.resumeDue = undefined;
	lane.revive = undefined;
	lane.lastFrameAt = Date.now();
	setStatus(lane, "starting");
	statusActivity(`lane:${lane.name}`, `lane process ${resume ? "resumed" : "started"} (${runningModelFor(rt.id, spawnModel)})`);
	void readEvents(lane, proc);
	void proc.exited.then(code => {
		if (lane.proc !== proc) return;
		lane.proc = undefined;
		abandonCompact(lane.ctx, "the lane process exited");
		clearCompactDeadline(lane);
		clearTimeout(lane.watchdog);
		lane.watchdog = undefined;
		lane.startingOn = undefined;
		lane.bootstrapping = undefined;
		lane.onBootstrapFlush = undefined;
		clearTimeout(lane.abortTimer);
		lane.abortTimer = undefined;
		laneStuck(lane).reset();
		clearTimeout(lane.resumeTimer);
		lane.resumeTimer = undefined;
		clearTimeout(lane.transientTimer);
		clearTimeout(lane.errorHold);
		lane.transientTimer = undefined;
		endSubagents(`lane:${lane.name}`);
		statusActivity(`lane:${lane.name}`, `lane process exited (code ${code})`);
		if (lane.quiet) return log(`lane ${lane.name} stopped for a gateway restart`);
		// Read before the exit notice below replaces report.md. Nobody asked for this exit, and a turn it cut off is work whatever came before.
		if (!lane.revive && !lane.ownerStopped && (lane.status === "working" || lane.status === "starting" || unfinishedWork(lane))) {
			lane.died = { at: new Date().toISOString(), code };
			lane.resumeDue = { state: "due" };
		}
		setStatus(lane, "exited");
		log(`lane ${lane.name} exited (${code})`);
		if (!lane.revive) ownerNotes.lost(lane.name);
		if (lane.revive && (lane.sessionFile || lane.revive.fresh)) {
			const { text, fresh } = lane.revive;
			if (fresh || !lane.sessionFile) {
				if (spawn(lane, false) && lane.proc) {
					if (text) prompt(lane, withHeld(lane, text));
					else setStatus(lane, "idle");
				}
			} else if (text) resumeLane(lane, text);
			else if (spawn(lane, true)) setStatus(lane, "idle");
			return;
		}
		const explicitStop = Boolean(lane.ownerStopped || lane.parked || endedFor(lane, proc) === "stop" || endedFor(lane, proc) === "shutdown");
		if (code !== 0 && code !== 143) report(lane, `[lane exited] 프로세스가 종료됐어요 (code ${code}). 마지막 상태: ${lane.lastText.slice(0, 300) || "없음"}`, true);
		else if (!lane.sessionFile && !explicitStop) report(lane, `[lane exited] 세션이 시작되기 전에 프로세스가 종료됐어요 (code ${code}). 마지막 상태: ${lane.lastText.slice(0, 300) || "없음"}`, true);
		onLaneFreed?.();
	});
	proc.watchSubagents();
	const priorSession = lane.sessionFile;
	proc.refreshSession();
	setTimeout(() => {
		if (lane.proc === proc && (!lane.sessionFile || (!resume && lane.sessionFile === priorSession))) proc.refreshSession();
	}, 3000);
	return true;
}

// A lane stopped after its merge lost its worktree (dropWorktree moved cwd back to the owner's checkout); resuming it
// would edit that checkout directly, so it gets a fresh worktree from the current HEAD and is told the new path.
export function resumeLane(lane: Lane, text: string): void {
	clearTimeout(lane.resumeTimer);
	lane.resumeTimer = undefined;
	if (runtimeMismatch(lane)) {
		spawn(lane, true);
		return;
	}
	if (lane.interrupted) lane.interrupted.resumed = true;
	text = withWorktree(lane, text);
	if (!spawn(lane, true) || !lane.proc) {
		lane.held = [...(lane.held ?? []), text];
		persist(lane);
		return;
	}
	prompt(lane, withHeld(lane, text));
	log(`lane ${lane.name} resumed ${lane.sessionFile} (${runningModelFor(runtimeForLane(lane).id, lane.activeModel || lane.model)})`);
}

// The reason laneevents.ts recovers a failed compaction with: its revive text names the compaction, not a process that stopped responding.
export const COMPACTION_FAILED = "컨텍스트 압축이 실패했어요";

// Recovers a lane that cannot go on (a stuck turn that ignored its abort, a failed compaction, or a stalled first prompt) by killing its process,
// then resumes the same session (or starts a fresh one when no sessionFile exists yet): a turn that was running is told to continue, an idle lane just comes back idle.
export function recover(lane: Lane, why: string, wasWorking: boolean, stuck = false, reviveText?: string): void {
	if (!lane.proc || (!lane.sessionFile && !reviveText) || lane.revive) return;
	const t = Date.now();
	lane.recoveries = (lane.recoveries ?? []).filter(at => t - at < RECOVERY_WINDOW_MS);
	if (lane.recoveries.length >= RECOVERY_MAX) {
		lane.lastFrameAt = t;
		if (lane.recoveryCapped) return;
		lane.recoveryCapped = true;
		log(`lane ${lane.name} needs recovery (${why}) but already recovered ${RECOVERY_MAX} times in the last hour`);
		hooks.report(lane, `[lane stuck] ${why}. 한 시간 안에 ${RECOVERY_MAX}번 자동 복구했는데 또 멈춰서 더는 건드리지 않아요. 직접 확인해 주세요.`);
		return;
	}
	lane.recoveryCapped = false;
	lane.recoveries.push(t);
	clearTimeout(lane.timer);
	lane.timer = undefined;
	rmSync(pendingFile(lane), { force: true });
	if (lane.lastText.startsWith("[lane error]")) lane.lastText = "";
	log(`lane ${lane.name} recovering: ${why}`);
	// Bookkeeping: not a chat message and not an orchestrator turn. Only the final "[lane stuck]" above is reported.
	const fresh = !lane.sessionFile;
	log(`lane ${lane.name} recovery ${lane.recoveries.length}/${RECOVERY_MAX}: restarting ${fresh ? "in a fresh session" : "on the same session"}`);
	// Owner messages steered into the cut-off turn may not have been read: they go along with the continue text.
	const steered = wasWorking ? (lane.steered ?? []) : [];
	// A stuck recovery opens the revive text with the shape of the call the turn froze in, so it is not repeated.
	const info = stuck ? laneStuck(lane).info() : undefined;
	const lead = info ? `${stuckLine(info)}\n\n` : "";
	const stopped = reviveText ?? (!stuck && why === COMPACTION_FAILED ? msg().laneCompactFailed : msg().laneStopped);
	lane.revive = { text: wasWorking || reviveText ? lead + stopped + (steered.length ? `\n\n${msg().laneSteered(steered)}` : "") : undefined, ...(fresh ? { fresh: true } : {}) };
	const p = lane.proc;
	// A stuck process leaves a diagnostic file first (hub/stuck.ts, a few seconds at most); the kill follows whatever happens to it.
	if (stuck) void takeSnapshot(`lane:${lane.name}`, p.pid, lane.sessionFile).then(() => lane.proc === p && p.kill(true));
	else p.kill(true);
}
