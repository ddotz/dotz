import { DATA_DIR, log, paths, selectorOf, lanesModel, now, chainAfter, fallbackChain, parseSelector, writeAtomic } from "./config.ts";
import { markDeep } from "./deepmark.ts";
import { type Lane, type LaneMode, hooks, laneLive, laneMode, laneWorkerModel, lanes, dir, persist, ownerNotes, setStatus, portOf, type Record_, pendingFile } from "./lanestate.ts";
import { broadcast } from "./events.ts";
import { existsSync, readFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { RESTART_HELD_FILE } from "./restart.ts";
import { msg, lang } from "./i18n.ts";
import { laneWorktree, dropWorktree, withWorktree, unlanded } from "./lanetree.ts";
import { checkBrief } from "./lanegates.ts";
import { newCtx, type Compaction, requestCompact } from "./context.ts";
import { join } from "node:path";
import { spawn, runtimeMismatch, resumeLane, harnessName, sessionRuntime, armCompactDeadline, rotateLaneSession, laneHandoverBlock, setOnLaneFreed } from "./lanerun.ts";
import { isCommand, prompt } from "./laneprompt.ts";
import { footer } from "./lanefooter.ts";
import { checkSoon as checkAccountSoon } from "./account-rules.ts";
import { clearAsk, withHeld, report } from "./lanereport.ts";
import { baseLanguage } from "./language.ts";
import { hubChain, Chain, Reverter } from "./fallback.ts";
import { runtimeForLane, runtimeSupportsModel } from "./runtime/index.ts";
import { codingHarnessDir, ensureCodingHarness } from "./dotz-core-install.ts";
import { statusActivity, runningSubagents, quietSubagents } from "./activity.ts";
import { laneLive as laneWorkersLive, restartWhenFree, runningNames } from "./lanehold.ts";
import { quietOmoWork, runningOmoWorkers, STALL_IDLE_MS } from "./bgwork.ts";
import { laneClosed, unfinishedWork, withWorkers } from "./laneunfinished.ts";
import { backgroundWork, openMonitor } from "./todo.ts";
import { parseTone } from "./tone.ts";
import { activeCount, laneLimits, launchWait, waitingLanes } from "./lanelimits.ts";
import { startMachineSampler } from "./limits.ts";
import { trackTimer } from "./shutdown.ts";
import { diskGuardTick } from "./diskguard.ts";
import { ABORT_GRACE_MS, takeSnapshot } from "./stuck.ts";
import { markPark } from "./agent-tree.ts";
import { endedFor, exclusive, laneClosing, stopProcess, whenClosed } from "./laneclose.ts";
import type { AgentProcess } from "./runtime/types.ts";

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

// The owner's yes to a handover offer (a bare "인계" / "handover", as typed in the lane channel or the web lane view).
const HANDOVER_RE = /^\s*(인계|인계해(줘|요)?|인계\s*ㄱ+|handover|hand\s*over|새\s*(세션|대화\s*기록)(으로)?(\s*이어가(기|줘)?)?)\s*[.!]*\s*$/i;
const ownerWords = (text: string) => text.replace(/^\[owner via [^\]]+\]\s*/, "");

// A queued lane waiting longer than this is reported to the orchestrator once (it never waits unseen).
export const QUEUE_TELL_MS = 30 * 60_000;
// Queued launches start, oldest first, as soon as the limits allow; checked every few seconds.
export function startQueuedLanes(): string[] {
	const started: string[] = [];
	for (const lane of waitingLanes()) {
		const why = launchWait(lane.cwd, Boolean(lane.priority));
		if (why) {
			if (lane.waiting !== why) {
				lane.waiting = why;
				persist(lane);
			}
			// A wait never goes on unseen: past QUEUE_TELL_MS the orchestrator is told once, to make room, split the work or move it.
			const waited = Date.now() - Date.parse(lane.startedAt);
			if (!lane.queueTold && waited > QUEUE_TELL_MS) {
				lane.queueTold = true;
				report(lane, `[blocked] 세션이 ${Math.round(waited / 60_000)}분째 시작하지 못하고 기다리고 있어요: ${why}. 끝난 세션을 정리하거나, 일을 더 작게 나누거나, 서브에이전트로 돌려서 진행하세요.`, true);
			}
			break;
		}
		lane.waiting = undefined;
		lane.startError = undefined;
		try {
			const brief = readFileSync(join(dir(lane.name), "brief.md"), "utf8").trim();
			begin(lane, brief);
			started.push(lane.name);
		} catch (e) {
			// nobody waits on a queued start: the orchestrator gets the failure to fix
			lane.startError ??= (e as Error).message;
			setStatus(lane, "exited");
			report(lane, `[fail] 기다리던 세션을 시작하지 못했어요: ${lane.startError}. 원인(작업 폴더, 하네스, 모델)을 고쳐 다시 띄우세요.`, true);
		}
	}
	return started;
}
export function startLaneQueue(): void {
	setOnLaneFreed(() => void startQueuedLanes());
	const timer = setInterval(() => {
		diskGuardTick([DATA_DIR, ...[...lanes.values()].map(l => l.cwd)]);
		startQueuedLanes();
	}, 5000);
	timer.unref();
	trackTimer("lane queue", timer);
	trackTimer("machine sampler", startMachineSampler());
}

export function launch(name: string, cwd: string, brief: string, model?: string, worker?: string, fableOk?: boolean, title?: string, from?: string, peer?: Lane["peer"], mode?: LaneMode, targetRuntime?: string, workerRuntime?: string, priority?: boolean): Lane {
	if (!NAME_RE.test(name)) throw new Error("lane name must match [a-z0-9][a-z0-9-]{0,31}");
	if (!cwd.startsWith("/") || !existsSync(cwd)) throw new Error(`cwd must be an existing absolute path: ${cwd}`);
	const prior = lanes.get(name);
	if (prior?.proc) throw new Error(`lane ${name} is already running; use send`);
	const problem = checkBrief(brief);
	if (problem) throw new Error(problem);
	const why = launchWait(cwd, Boolean(priority)) ?? (priority ? waitingLanes().find(l => l.priority)?.waiting : waitingLanes()[0]?.waiting);
	const selector = model ?? selectorOf(lanesModel());
	mkdirSync(dir(name), { recursive: true });
	const place = laneWorktree(name, cwd);
	if (!existsSync(place.cwd)) throw new Error(`lane ${name}: working directory does not exist: ${place.cwd}`);
	const lane: Lane = { name, ...(title ? { title } : {}), cwd: place.cwd, worktree: place.worktree, mode: laneMode({ mode, worktree: place.worktree }), model: selector, workerModel: worker || undefined, ...(targetRuntime ? { targetRuntime } : {}), ...(workerRuntime ? { workerRuntime } : {}), fableOk: fableOk || undefined, status: "starting", startedAt: now(), lastText: "", reports: 0, ctx: newCtx(), orchAsked: true, ...(from ? { from } : {}), ...(peer ? { peer } : {}), ...(priority ? { priority: true } : {}), ...(why ? { waiting: why } : {}) };
	lanes.set(name, lane);
	try {
		persist(lane);
		writeAtomic(join(dir(name), "brief.md"), `${brief}\n`);
	} catch (e) {
		lane.startError = (e as Error).message;
		if (prior) lanes.set(name, prior);
		else lanes.delete(name);
		throw e;
	}
	if (why) log(`lane ${name} queued, ${why} (starts when the limits allow)`);
	else begin(lane, brief);
	return lane;
}

function begin(lane: Lane, brief: string): void {
	// A start that failed has already ended the lane (lanerun.ts startFailed); the launch reports why to its caller.
	if (!spawn(lane, false)) throw new Error(`lane ${lane.name} could not start: ${lane.startError ?? "unknown"}`);
	prompt(lane, brief + footer(lane));
	log(`lane ${lane.name} launched in ${lane.cwd} (${lane.model}, workers ${laneWorkerModel(lane)}, up to ${lane.workerSlots})`);
}

/** How an owner message reached a lane: "steered" into its running step, "received" by an idle process, "held" (paused on a limit, goes in with the resume), "resumed" (stopped session started again; so is a message that reached a process on its way out, which goes to the one that takes over from it). */
export type LaneDelivery = "steered" | "received" | "held" | "resumed";

/** `gateway`: the gateway's own prompt (a stall nudge), not the orchestrator asking: the lane's answer to it stays an untagged
 * report the orchestrator did not ask for. */
export function sendToLane(name: string, text: string, ref?: string, gateway = false, deep = false): LaneDelivery {
	checkAccountSoon();
	const lane = lanes.get(name);
	if (!lane) throw new Error(`lane ${name} does not exist`);
	if (!lane.proc && lane.sessionFile) {
		const wrong = runtimeMismatch(lane);
		if (wrong && (HANDOVER_RE.test(ownerWords(text)) || (lane.targetRuntime && lane.targetRuntime === wrong.to))) {
			handoverLane(name, HANDOVER_RE.test(ownerWords(text)) ? undefined : text);
			return "resumed";
		}
		if (wrong) {
			if (!HANDOVER_RE.test(ownerWords(text)) && text !== "/budget-ok") lane.pendingHandover = text;
			throw wrong;
		}
	}
	if (lane.waiting) throw new Error(`lane ${name} is queued (${lane.waiting}); it starts by itself when the limits allow`);
	if (!lane.proc && (!lane.sessionFile || !existsSync(lane.sessionFile))) throw new Error(`lane ${name} is not running and has no session to resume`);
	// New work makes an unchecked [done] claim stale; a verified one stays until the lane's next report replaces it.
	// Any message to the lane is the owner's answer to a pending [ask], and starts a new episode of automatic resumes. The gateway's own
	// prompts are not: a stall nudge that cleared the ask left the lane reading as unfinished (ddotz/dotz#44).
	if (!gateway) {
		lane.askRefused = false;
		lane.bareAsk = undefined;
		lane.handedBack = undefined;
		if (lane.claim?.state === "reported") lane.claim = undefined;
		else if (lane.claim) lane.claim.reopened = true;
		clearAsk(lane);
		lane.restartWakes = undefined;
		lane.ownerStopped = undefined;
		persist(lane);
	}
	// 2026-11-01: a stall nudge every few minutes to a lane waiting hours on a video made each "still waiting" reply a relayed
	// report, so every one woke the orchestrator.
	if (!gateway && !/^\[owner via /.test(text) && text !== "/budget-ok") lane.orchAsked = true;
	// A message reached the lane: its wait on main is answered or moved on, so the reminders (laneidle.ts) start over from now. Main's
	// answers come in as gateway prompts too (a handback, dotz_send lane:x), so any message that is not the owner's also makes the lane's
	// next report news, even in the same words as its last relayed one (review-a G7).
	if (lane.waitingMain) {
		lane.waitingMain = { text: lane.waitingMain.text, since: Date.now(), tells: 0 };
		persist(lane);
	}
	if (!/^\[owner via /.test(text) && text !== "/budget-ok") hooks.mainWrote(name);
	const closing = lane.proc && laneClosing(lane) ? lane.proc : undefined;
	if (!gateway && !isCommand(text) && lane.restored?.length) {
		text = msg().heldMessages(text, lane.restored);
		lane.restored = undefined;
	}
	const how: LaneDelivery = !lane.proc || closing ? "resumed" : lane.status === "working" || lane.startingOn === lane.proc ? "steered" : lane.status === "rate-limited" ? "held" : "received";
	// The owner's "ultrathink": the prompt carries a line whatever its delivery, so a held one or the one that resumes a stopped lane keeps it
	// (hub/deepmark.ts). A steered message starts no new turn, so there the line reads as a hint.
	if (deep && !gateway) text = markDeep(text, { name: `lane ${lane.name}`, runtime: runtimeForLane(lane).id, model: parseSelector(lane.model).model, onFallback: Boolean(lane.chained) || (lane.chain?.active ?? 0) > 0 }, log);
	if (closing) whenClosed(lane, closing, () => deliverLate(lane, closing, text, ref, gateway));
	else deliver(lane, text, ref, gateway);
	return how;
}

function deliver(lane: Lane, text: string, ref: string | undefined, gateway: boolean): void {
	if (!gateway && lane.proc && lane.status === "working" && !isCommand(text)) (lane.steered ??= []).push(text);
	if (lane.proc) prompt(lane, text);
	else resumeLane(lane, text);
	ownerNotes.asked(lane.name, ref);
}

function mustResume(lane: Lane, text: string): void {
	if (!lane.sessionFile || !existsSync(lane.sessionFile)) throw new Error(`lane ${lane.name} is not running and has no session to resume`);
	const wrong = runtimeMismatch(lane);
	if (!wrong) return;
	lane.pendingHandover = text;
	throw wrong;
}

function deliverLate(lane: Lane, proc: AgentProcess, text: string, ref: string | undefined, gateway: boolean): void {
	if (lanes.get(lane.name) !== lane) return;
	if (endedFor(lane, proc) === "shutdown") {
		(lane.held ??= []).push(text);
		persist(lane);
		return;
	}
	const closing = lane.proc && laneClosing(lane) ? lane.proc : undefined;
	if (closing) return whenClosed(lane, closing, () => deliverLate(lane, closing, text, ref, gateway));
	try {
		if (!lane.proc) mustResume(lane, text);
		deliver(lane, text, ref, gateway);
	} catch (e) {
		const why = (e as Error).message;
		log(`lane ${lane.name}: a message sent while its process was stopping was not delivered: ${why}`);
		ownerNotes.asked(lane.name, ref);
		ownerNotes.lost(lane.name);
		report(lane, `[fail] 멈추는 중인 세션에 보낸 메시지를 전하지 못했어요 (${why}). 전하지 못한 메시지를 다시 보내세요:\n${text.slice(0, 1000)}`, true);
	}
}

function endedMeanwhile(lane: Lane, old: AgentProcess): boolean {
	const why = endedFor(lane, old);
	if (why === "stop") {
		lane.quiet = false;
		setStatus(lane, "exited");
	}
	return why !== undefined;
}

function known(name: string): Lane {
	const lane = lanes.get(name);
	if (!lane) throw new Error(`no lane ${name}`);
	return lane;
}

// A lane's "done" report is only its own claim (OMH evidence labels: reported vs verified); "verified" is set here, by the
// orchestrator, after it checked the Done-when itself, and any later report that is not [done] withdraws the claim.
// A lane whose lane/<name> branch is not in its base yet is refused (dori done-flow.ts:54): "done" must mean landed. `force`
// is for work that stays unmerged on purpose (a PR awaiting review); the evidence then says why.
export function verifyLane(name: string, evidence: string, force = false): void {
	const lane = known(name);
	if (lane.claim?.state !== "reported") throw new Error(`lane ${name} has no reported-done claim to verify${lane.claim ? " (already verified)" : ""}`);
	const text = evidence.trim();
	if (!text) throw new Error("verify needs evidence: what was run and its result");
	if (lane.claim.problems?.length) throw new Error(`task metadata contradicts lane ${name}'s [done] (${lane.claim.problems.join("; ")}); have the lane redo or explain it, then verify its next [done]`);
	const open = lane.worktree && !force ? unlanded(lane.worktree) : undefined;
	if (open) throw new Error(`lane ${name} is not landed: ${open}. Have it land first (rebase + ff-merge into ${lane.worktree!.base}), or verify with force=true and say in text why it stays unmerged`);
	lane.claim = { state: "verified", at: now(), evidence: text.slice(0, 1000) };
	persist(lane);
}

// "보고됨 · " / "확인됨 · " for a lane's worklog entry; empty while the lane has no claim.
export function claimPrefix(name: string): string {
	const state = lanes.get(name)?.claim?.state;
	if (!state) return "";
	const ko = baseLanguage(lang()) === "ko";
	return `${state === "verified" ? (ko ? "확인됨" : "verified") : ko ? "보고됨" : "reported"} · `;
}

// Stops the lane's process; a closed lane whose branch is merged and clean also loses its worktree and branch.
export function stopLane(name: string): void {
	const lane = known(name);
	const proc = lane.proc;
	lane.ownerStopped = true;
	lane.died = undefined;
	persist(lane);
	// Queued, or no process at all (a spawn that failed): nothing to kill, the lane just ends and frees its slot.
	if (lane.waiting || !proc) {
		lane.waiting = undefined;
		setStatus(lane, "exited");
		startQueuedLanes();
	}
	stopProcess(lane, "stop");
	void (proc?.exited ?? Promise.resolve()).then(() => {
		const note = dropWorktree(lane);
		if (note) log(`lane ${name}: ${note}`);
		startQueuedLanes();
	});
}

export function abortLane(name: string): void {
	const lane = known(name);
	if (!lane.proc) throw new Error(`lane ${name} is not running`);
	lane.ownerStopped = true;
	persist(lane);
	const p = lane.proc;
	// why(protocol): omp's plain abort requeues stranded steers into a fresh turn, abort_and_restore_queue takes them back instead (omp@18.22.0 docs/rpc.md "abort_and_restore_queue payload"); agy clears queued followUps on abort(true)
	const clearQueue = lane.runtime === "omp" || lane.runtime === "agy";
	if (clearQueue && lane.steered?.length) {
		lane.restored = [...(lane.restored ?? []), ...lane.steered];
		lane.steered = undefined;
	}
	p.abort(clearQueue);
	// A process that ignores the abort stays "working": killed after the grace and resumed on the same session idle, with no continue text
	// and not counted as a recovery (the owner stopped it; laneevents.ts turn_end disarms this).
	clearTimeout(lane.abortTimer);
	lane.abortTimer = setTimeout(() => {
		lane.abortTimer = undefined;
		if (lane.proc !== p || lane.status !== "working") return;
		log(`lane ${name} ignored the owner abort; restarting it on the same session`);
		lane.revive = { text: undefined };
		// A diagnostic file first (hub/stuck.ts, a few seconds at most); the kill follows whatever happens to it.
		void takeSnapshot(`lane:${name}`, p.pid, lane.sessionFile).then(() => lane.proc === p && p.kill(true));
	}, ABORT_GRACE_MS);
}

// Resumes a stopped lane (or, with text, steers a running one) from its saved session.
export function resumeByName(name: string, text?: string): void {
	const lane = known(name);
	lane.ownerStopped = undefined;
	if (lane.proc) {
		if (!text) throw new Error(`lane ${name} is already running`);
		if (lane.pendingAsk) {
			clearAsk(lane);
			persist(lane);
		}
		const closing = laneClosing(lane) ? lane.proc : undefined;
		if (closing) return whenClosed(lane, closing, () => deliverLate(lane, closing, text, undefined, true));
		return prompt(lane, text);
	}
	const wrong = runtimeMismatch(lane);
	if (wrong) {
		if (text) lane.pendingHandover = text;
		throw wrong;
	}
	if (!lane.sessionFile || !existsSync(lane.sessionFile)) throw new Error(`lane ${name} has no session to resume`);
	resumeLane(lane, text || msg().laneOwnerResumed);
}

/** Restarts the omp process of a lane, resuming its session; a turn that was running is told to continue, with `note` when the caller knows why. The lane's omp subagents die with the process: the owner's own restart is refused while they run, any other waits for them (at most WORKER_HOLD_MS, hub/lanehold.ts) and returns at once. */
export async function restartLane(name: string, note = msg().laneOwnerRestarted, byOwner = false): Promise<void> {
	const lane = known(name);
	const live = (lane.runtime === "omp" || lane.runtime === "agy") && lane.proc ? laneWorkersLive(lane) : 0;
	if (live > 0 && byOwner) throw new Error(`lane ${name} has ${live} omp subagent(s) running (${runningNames(lane).join(", ") || "background work"}); a restart would cut them. Wait for them to finish, or stop the lane.`);
	if (byOwner) lane.ownerStopped = undefined;
	if (live > 0 && !lane.restarting) {
		restartWhenFree(lane, "restart", () => void exclusive(lane, () => restartNow(lane, note)).catch(e => log(`lane ${name} held restart failed: ${(e as Error).message}`)));
		return;
	}
	return exclusive(lane, () => restartNow(lane, note));
}

async function restartNow(lane: Lane, note: string): Promise<void> {
	if (!lane.proc) return resumeByName(lane.name);
	if (!lane.sessionFile || !existsSync(lane.sessionFile)) throw new Error(`lane ${lane.name} has no session yet; try again in a few seconds`);
	if (lane.targetRuntime && lane.runtime && lane.targetRuntime !== lane.runtime) {
		const old = lane.proc;
		lane.quiet = true;
		stopProcess(lane);
		await old.exited;
		if (endedMeanwhile(lane, old)) return;
		handoverLane(lane.name);
		return;
	}
	const wrong = runtimeMismatch(lane);
	if (wrong) throw wrong;
	// A worker or shell under an idle lane dies with the process (the memory guard asks for this too), so it is brought back with word of them.
	const wasWorking = lane.status === "working" || lane.status === "starting";
	const running = runningNames(lane);
	const jobs = [...new Set([...laneJobs(lane).map(j => j.what), ...running])];
	const cut = wasWorking || ((laneBusy(lane) || jobs.length > 0) && !laneClosed(lane));
	const old = lane.proc;
	lane.quiet = true;
	stopProcess(lane);
	await old.exited;
	if (endedMeanwhile(lane, old)) return;
	if (cut) resumeLane(lane, withWorkers(note, jobs));
	else if (spawn(lane, true)) setStatus(lane, "idle");
}

// Persists a new model selector on the lane record. A running idle lane switches in place on its session (set_model /
// set_thinking_level, no restart); a working one, or one on a fallback entry or a runtime-owned fallback list, restarts
// and resumes its session.
export async function setLaneModel(name: string, selector: string, targetRuntime?: string): Promise<"live" | "restarted" | "next-start"> {
	const lane = known(name);
	lane.model = selector;
	if (targetRuntime !== undefined) lane.targetRuntime = targetRuntime || undefined;
	persist(lane);
	if (!lane.proc) return "next-start";
	const desiredRt = runtimeForLane(lane);
	const desiredRuntime = desiredRt.id;
	if (lane.runtime && lane.runtime !== desiredRuntime) {
		if ((lane.runtime === "omp" || lane.runtime === "agy") && laneWorkersLive(lane) > 0) {
			lane.accountStale = true;
			return "next-start";
		}
		if (laneMode(lane) === "coding" && desiredRt.caps.doneGate && !codingHarnessDir(DATA_DIR)) {
			for (const line of await ensureCodingHarness(DATA_DIR).catch(e => [`coding harness install failed: ${(e as Error).message}`])) log(line);
		}
		await exclusive(lane, async () => {
			const old = lane.proc;
			if (!old) return;
			lane.quiet = true;
			stopProcess(lane);
			await old.exited;
			if (endedMeanwhile(lane, old)) return;
			handoverLane(name);
		});
		return "restarted";
	}
	if (switchLaneInPlace(lane)) return "live";
	if ((lane.runtime === "omp" || lane.runtime === "agy") && laneWorkersLive(lane) > 0) {
		lane.accountStale = true;
		return "next-start";
	}
	await restartLane(name);
	return "restarted";
}

export async function setLaneMode(name: string, mode: LaneMode): Promise<"unchanged" | "next-start" | "restarting"> {
	const lane = known(name);
	const runtime = runtimeForLane(lane);
	if (!runtime.caps.doneGate) throw new Error(`lane ${name} runs on ${harnessName(runtime.id)}, which cannot load the coding harness: a mode only decides whether it loads, and only omp, Claude Code and agy can load it`);
	const was = lane.mode;
	if (laneMode(lane) === mode) return "unchanged";
	lane.mode = mode;
	lane.bootstrapDue = mode === "coding" ? true : undefined;
	persist(lane);
	if (!lane.proc) return "next-start";
	if (mode === "coding" && runtime.caps.doneGate && !codingHarnessDir(DATA_DIR)) {
		for (const line of await ensureCodingHarness(DATA_DIR).catch(e => [`coding harness install failed: ${(e as Error).message}`])) log(line);
	}
	try {
		await restartLane(name);
	} catch (e) {
		lane.mode = was;
		persist(lane);
		throw e;
	}
	return "restarting";
}

// Sets the model a lane's task workers run on; `selector` undefined drops the lane's own value so it follows models.workers.
// A running process keeps the worker profile it was spawned with (OMO_PROFILE is fixed at spawn), so the lane is told once:
// steered in now when it is working, otherwise on its next prompt (no extra turn). `byLane`: the lane records a switch it
// already made on the owner's word, so it is not told. Every view reads the new value at once (the lanes frame).
export function setLaneWorkerModel(name: string, selector: string | undefined, byLane = false): "live" | "next-start" {
	const lane = known(name);
	lane.workerModel = selector;
	lane.workerByLane = byLane && selector ? true : undefined;
	persist(lane);
	const next = laneWorkerModel(lane), was = lane.activeWorkerModel;
	// why(protocol): an omp process keeps the worker model its overlay named at spawn, and a per-call model conflicts with the overlay's agentModelOverrides (omp@18.22.0 docs/task.md), so such a lane restarts at its next idle moment instead of being told
	const pinned = lane.proc !== undefined && lane.runtime === "omp";
	if (lane.proc && !pinned) {
		lane.activeWorkerModel = next;
		if (!byLane && was !== next) {
			const note = msg().workerSwitched(next);
			if (lane.status === "working") lane.proc.send(note, "steer");
			else lane.workerNext = note;
		}
	} else if (pinned && was !== next) {
		lane.accountStale = true;
		restartStaleLanes();
	}
	log(`lane ${name} workers -> ${next}${byLane ? " (recorded by the lane)" : ""}`);
	broadcast({ kind: "lanes", lane: name, status: lane.status, live: laneLive(lane), was_live: laneLive(lane) });
	return lane.proc && !pinned ? "live" : "next-start";
}
function switchLaneInPlace(lane: Lane): boolean {
	if (!lane.proc?.setModel || lane.chained || lane.status !== "idle" || (lane.chain && lane.chain.active !== 0)) return false;
	if (lane.runtime && lane.runtime !== runtimeForLane(lane).id) return false;
	const rtId = runtimeForLane(lane).id;
	const driven = hubChain(rtId, chainAfter(lane.model, fallbackChain("lanes")).filter(e => runtimeSupportsModel(rtId, e.model)));
	const next = driven ? new Chain(lane.model, driven, parseSelector(lane.model).thinking) : undefined;
	if (next && next.initial() !== 0) return false;
	lane.proc.setModel(lane.model);
	lane.chain = next;
	lane.capped = undefined;
	lane.activeModel = lane.startedModel = lane.model;
	lane.reverter = new Reverter();
	log(`lane ${lane.name} switched in place to ${lane.model}`);
	statusActivity(`lane:${lane.name}`, `lane switched to ${lane.model} on its session`);
	return true;
}

// Compacts a running lane's context: now when idle, after the running turn otherwise. Rewrites the prompt cache once.
export function compactLane(name: string): Compaction {
	const lane = known(name);
	if (!lane.proc) throw new Error(`lane ${name} is not running (resume it first)`);
	const res = requestCompact(lane.ctx, portOf(lane));
	armCompactDeadline(lane);
	return res;
}

// Asks a running lane's runtime for its current context numbers (they arrive as a usage event).
export function refreshLaneStats(name: string): void {
	const lane = known(name);
	lane.proc?.refreshUsage();
}

// Moves an idle lane to a fresh session with a handover (the same pattern as the orchestrator's rotation): the lane
// keeps its model, folder, brief and goal, and reads its brief and last report to continue. The reload turn is silent
// (no report); an owner message that arrives meanwhile makes the next turn a normal one.
export async function rotateLane(name: string, why: string): Promise<void> {
	const lane = known(name);
	if (!lane.proc || lane.status !== "idle") throw new Error(`lane ${name} is not idle`);
	if (lane.restarting) throw new Error(`lane ${name} is being restarted`);
	if ((lane.runtime === "omp" || lane.runtime === "agy") && laneWorkersLive(lane) > 0) throw new Error(`lane ${name} has ${lane.runtime} subagent(s) running (${runningNames(lane).join(", ") || "background work"}); a rotation would cut them`);
	return rotateLaneSession(lane, why);
}

// The same lane in a fresh session on the current runtime, for a session another runtime wrote (runtimeMismatch): the
// lane keeps its name, channel, folder, model, brief and goal and gets the previous session's recent exchanges (OmO and omp
// write the same session format), its brief and its last report. The owner message the refused resume carried, or `text`,
// goes in the same prompt; without one the reload turn is silent, as after a rotation.
export function handoverLane(name: string, text?: string): void {
	const lane = known(name);
	if (lane.proc) throw new Error(`lane ${name} is running; it needs no handover`);
	lane.ownerStopped = undefined;
	const previous = lane.sessionFile;
	const fromId = sessionRuntime(lane);
	const from = harnessName(fromId ?? "?");
	const toRt = runtimeForLane(lane);
	const toId = toRt.id;
	const to = harnessName(toId);
	const owner = text?.trim() || lane.pendingHandover;
	lane.pendingHandover = undefined;
	lane.ctx = newCtx();
	lane.retainNext = lane.contractDue = undefined;
	lane.sessionFile = undefined;
	const brief = join(dir(name), "brief.md");
	const lastReport = join(dir(name), "report.md");
	const block = laneHandoverBlock(name, previous, fromId, toRt);
	const prior = block ? `\n\n${block}` : "";
	const lead = owner ? msg().laneRuntimeHandover(from, to, lane.cwd, brief, lastReport) : msg().laneRotated(`${from} -> ${to}`, lane.cwd, brief, lastReport);
	if (!spawn(lane, false) || !lane.proc) {
		const err = lane.startError ?? "unknown";
		if (owner) lane.pendingHandover = owner;
		report(lane, `[fail] 세션을 새 런타임으로 인계하지 못했어요: ${err}. 원인(작업 폴더, 하네스, 모델)을 고쳐 다시 시도하세요.`, true);
		throw new Error(`lane ${name} could not start: ${err}`);
	}
	const body = withWorktree(lane, `${lead}${prior}`) + footer(lane);
	log(`lane ${name} handed over to a fresh ${to} session (previous ${from} session ${previous ?? "none"})`);
	if (owner) return prompt(lane, withHeld(lane, `${body}\n\n${owner}`));
	prompt(lane, body);
	lane.silent = { lastText: lane.lastText };
}

const closesTurn = (text = "") => ["done", "ask"].includes(parseTone(text).tone ?? "");

export { laneClosed };

// Brings back every lane that was alive when the gateway stopped: working ones resume their turn, and the rest (finished, waiting on the
// owner) are respawned idle so they keep answering in their channel. One that stopped idle with work left, or a parked or crashed one,
// costs no slot at boot: the resume sweep (laneresume.ts) brings those back through the one gate of capacity, budget and the wake bound.
// A wake costs no context: the note is one prompt on the same session, and the first turn after the 33-minute gap read the whole prefix
// from cache (site-demo-proto 01:43: 182,024 read, 738 written). Returns the lanes that were resumed mid-work.
// A lane can also stop on its own words, a last [wait] for the gateway restart with no held file: qa-golden sat 27 min after the restart
// on 2026-11-10 (projects/session-stalls #9). It goes on like a held one.
function waitsForRestart(name: string): boolean {
	const file = join(dir(name), "report.md");
	if (!existsSync(file)) return false;
	const { tone, text } = parseTone(readFileSync(file, "utf8"));
	// Only a gateway restart, named in the same sentence ("게이트웨이를 <버전>으로 재시작하라는 요청에 따라", a version holds dots): a [wait] on a worker's restart
	// got the gateway's resume note after every restart (review-a G11).
	return tone === "wait" && /게이트웨이(?:(?![.!?]\s)[^\n]){0,20}(?:재시작|다시\s*(?:시작|띄))|gateway(?:(?![.!?]\s)[^\n]){0,20}restart|restart(?:(?![.!?]\s)[^\n]){0,20}gateway/i.test(text);
}

export function restoreLanes(): string[] {
	const resumed: string[] = [];
	if (!existsSync(paths.lanes)) return resumed;
	for (const name of readdirSync(paths.lanes)) {
		const file = join(dir(name), "lane.json");
		if (!existsSync(file) || lanes.has(name)) continue;
		const rec = JSON.parse(readFileSync(file, "utf8")) as Record_;
		const lane: Lane = { ...rec, mode: laneMode(rec), lastText: "", ctx: newCtx() };
		lanes.set(name, lane);
		// It stopped because the waiting restart refused its task workers (extension/restart-hold.ts): one note to go on, sent by the
		// resume sweep like a message its busy session refused. A lane cut off mid-turn gets laneGatewayRestarted instead.
		const restartHeld = join(dir(name), RESTART_HELD_FILE);
		if (existsSync(restartHeld) || waitsForRestart(name)) {
			rmSync(restartHeld, { force: true });
			if (rec.status === "idle" && !lane.refused) {
				lane.refused = { text: msg().laneRestartResume, tries: 0 };
				persist(lane);
			}
		}
		if (existsSync(pendingFile(lane))) {
			lane.lastText = readFileSync(pendingFile(lane), "utf8");
			report(lane, lane.lastText, lane.lastText.startsWith("[lane error]"));
		}
		const wrong = runtimeMismatch(lane);
		if (wrong && rec.status !== "exited") log(`lane ${name} not restored: its session was written by ${wrong.from}, lanes run on ${wrong.to} (a message to it offers a handover)`);
		if (wrong && rec.status !== "exited" && (rec.status !== "idle" || unfinishedWork(lane))) hooks.notice(lane, wrong.message, true);
		const session = !wrong && Boolean(rec.sessionFile && existsSync(rec.sessionFile));
		if (session && (rec.status === "working" || rec.status === "starting" || rec.status === "rate-limited")) {
			resumeLane(lane, msg().laneGatewayRestarted);
			resumed.push(name);
		} else if (session && rec.status === "idle" && rec.parked) {
			lane.quiet = true;
			log(`lane ${name} parked (idle, no process): a message resumes it, and so does the sweep if it has work left`);
		} else if (session && rec.status === "idle") {
			// A message a busy session refused counts: its retry was cut off by the restart (laneevents.ts refusedTurn).
			if (unfinishedWork(lane)) {
				lane.quiet = true;
				lane.parked = true;
				log(`lane ${name} has work left: the resume sweep brings it back`);
				continue;
			}
			lane.restartWakes = undefined;
			if (spawn(lane, true)) setStatus(lane, "idle");
			log(`lane ${name} respawned idle ${rec.sessionFile}`);
		} else if (rec.waiting && rec.status === "starting") log(`lane ${name} still queued (${rec.waiting}), it starts when the limits allow`);
		else if (rec.status !== "exited") setStatus(lane, "exited");
	}
	return resumed;
}

// A lane is busy while its turn runs, any of its task workers still runs (a turn often ends while workers go on), or its ended turn
// waits on a background shell of its own: on OmO neither shows in the lane's status or frames, only in its task store and session file
// (a restart killed the shell of a turn that had ended 88 s earlier, site-demo-proto 2026-11-04 01:11; 0.6 s, prototype-to-product 00:44).
// A shell left running after a [done] or an [ask] (a dev server, say) is not what the lane waits on.
// Only a live process is busy: a queued lane or one whose spawn failed has nothing a gateway restart could cut off (the Mac mini's
// restart waited on the dead acme-allowance-review, 2026-10-29). `shells` false leaves the shell out: the idle stop bounds it itself.
const waitsOnShell = (lane: Lane): boolean => (backgroundWork(lane.sessionFile) > 0 || lane.proc?.awaitingAsync?.() === true) && !closesTurn(lane.lastText);
/** The watch an omp or OmO lane waits on in its own background job, for its run line: a lane waiting on it is not resting with a plan left. */
export const laneWatching = (lane: Lane): string | undefined => openMonitor(lane.sessionFile) ?? (lane.proc?.awaitingAsync?.() === true ? msg().laneShellJob : undefined);
/** Background workers a lane has running, whichever store its runtime keeps them in. */
export const laneWorkers = (lane: Lane): number => Math.max(runningOmoWorkers(lane.sessionFile), runningSubagents(`lane:${lane.name}`));
export const laneBusy = (lane: Lane, shells = true): boolean =>
	(Boolean(lane.proc) && (lane.status === "working" || lane.status === "starting" || runningOmoWorkers(lane.sessionFile) > 0 || (shells && waitsOnShell(lane)))) ||
	runningSubagents(`lane:${lane.name}`) > 0;

// What an idle stop would end with the lane, and since when nothing was heard of it: its silent workers and the shell it waits on.
export const laneJobs = (lane: Lane): { what: string; since: number }[] => [
	...quietOmoWork(lane.sessionFile).map(w => ({ what: w.description, since: w.ended_at ?? w.started_at })),
	...(lane.runtime === "omp" || lane.runtime === "agy" ? quietSubagents(`lane:${lane.name}`, STALL_IDLE_MS).map(s => ({ what: s.description ?? s.agent ?? s.name ?? s.id, since: s.updated_at })) : []),
	...(waitsOnShell(lane) ? [{ what: msg().laneShellJob, since: lane.lastFrameAt ?? Date.now() }] : []),
];

// Memory: stops an idle lane's process (~1 GB with its claude child) and keeps the lane idle on the same session file; the
// next message resumes it there (sendToLane), and if it has work left the resume sweep does (laneresume.ts). Never a lane that holds a
// worker or a shell it waits on, silent or not, whoever asks: the stop would end them with no word to anyone.
export function parkLane(lane: Lane): boolean {
	if (!lane.proc || lane.status !== "idle" || laneBusy(lane) || laneJobs(lane).length || lane.revive || !lane.sessionFile) return false;
	lane.quiet = true;
	lane.parked = true;
	lane.resumeDue = unfinishedWork(lane) ? { state: "due" } : undefined;
	persist(lane);
	const proc = lane.proc;
	markPark(proc.pid);
	stopProcess(lane);
	void proc.exited.then(() => void startQueuedLanes());
	return true;
}

export function shutdownLanes(): void {
	for (const lane of lanes.values()) {
		if (!lane.proc) continue;
		// An idle lane whose workers or shells are cut off here (only the owner's restart now does that) is saved as working, so restoreLanes resumes it with the note that
		// its workers stopped instead of respawning it idle.
		if (lane.status === "idle" && laneBusy(lane)) {
			lane.status = "working";
			persist(lane);
		}
		lane.quiet = true;
		stopProcess(lane, "shutdown");
	}
}

// The lanes' fallback chain in config changed (hub/control.ts setFallback), as the orchestrator's (orchestrator.ts
// applyChainChange): an OmO lane on its primary takes the new chain in place, a lane paused on a limit restarts now (held
// messages go in with the resume note), and a lane on a fallback entry restarts on its session at its next idle moment.
export function applyChainChange(): void {
	for (const lane of lanes.values()) {
		if (!lane.proc) continue;
		if (lane.status === "rate-limited") {
			if (!lane.pausing) void restartPaused(lane).catch(e => log(`lane ${lane.name} restart for the new fallback chain failed: ${(e as Error).message}`));
		} else if (lane.runtime === "omo" && (!lane.chain || lane.chain.active === 0)) {
			const driven = hubChain("omo", chainAfter(lane.model, fallbackChain("lanes")).filter(e => runtimeSupportsModel("omo", e.model)));
			lane.chain = driven ? new Chain(lane.model, driven, parseSelector(lane.model).thinking) : undefined;
			lane.capped = undefined;
		} else lane.accountStale = true;
	}
	restartStaleLanes();
}
// The lanes waiting out the subscription's usage limit, whose pause the usage check (hub/limit-lift.ts) may end early.
export const limitPausedLanes = (): Lane[] => [...lanes.values()].filter(l => l.proc && l.status === "rate-limited" && l.limitPause);
export const limitPausedModels = (): string[] => limitPausedLanes().map(l => l.activeModel || l.model);
export function liftLanePauses(rtScope?: string): number {
	const paused = limitPausedLanes().filter(l => !rtScope || (rtScope === "agy" ? runtimeForLane(l).id === "agy" : runtimeForLane(l).id !== "agy"));
	for (const lane of paused) {
		log(`lane ${lane.name} usage limit is over; resuming now`);
		void restartPaused(lane).catch(e => log(`lane ${lane.name} restart after the limit lifted failed: ${(e as Error).message}`));
	}
	return paused.length;
}
/** An account switch hands every lane paused on a limit or a billing/auth error a new account to try, so it goes on now instead of at its timer. Lanes still entering the hold, idle ones, working ones and ones whose fallback steps are all used up (a new account does not reopen those) are left alone. Returns how many went on. */
export function wakePausedLanes(rtScope?: string): number {
	const paused = [...lanes.values()].filter(l => {
		if (!l.proc || l.status !== "rate-limited" || l.pausing || (!l.limitPause && l.pauseKind !== "owner")) return false;
		const rtId = runtimeForLane(l).id;
		return rtScope ? rtId === rtScope : rtId !== "agy" && rtId !== "claude";
	});
	for (const lane of paused) {
		log(`lane ${lane.name} account switched; resuming the paused lane now`);
		void restartPaused(lane).catch(e => log(`lane ${lane.name} restart after the account switch failed: ${(e as Error).message}`));
	}
	return paused.length;
}
async function restartPaused(lane: Lane): Promise<void> {
	lane.limitPause = false;
	clearTimeout(lane.resumeTimer);
	lane.resumeTimer = undefined;
	return exclusive(lane, () => pausedNow(lane));
}

async function pausedNow(lane: Lane): Promise<void> {
	const old = lane.proc!;
	lane.quiet = true;
	stopProcess(lane);
	await old.exited;
	if (endedMeanwhile(lane, old)) return;
	setStatus(lane, "idle");
	resumeLane(lane, lane.pauseKind === "owner" ? msg().laneProvider : msg().laneRate);
}
export function restartStaleLanes(): void {
	for (const lane of lanes.values()) {
		if (!lane.accountStale || !lane.proc || lane.status !== "idle" || laneBusy(lane) || lane.revive) continue;
		lane.accountStale = false;
		if (lane.targetRuntime && lane.runtime && lane.targetRuntime !== lane.runtime) {
			void exclusive(lane, async () => {
				const old = lane.proc;
				if (!old) return;
				lane.quiet = true;
				stopProcess(lane);
				await old.exited;
				if (endedMeanwhile(lane, old)) return;
				handoverLane(lane.name);
			}).catch(e => log(`lane ${lane.name} runtime handover failed: ${(e as Error).message}`));
			continue;
		}
		void restartLane(lane.name).catch(e => log(`lane ${lane.name} account restart failed: ${(e as Error).message}`));
	}
}
