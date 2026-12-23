// The orchestrator's background task workers: what a turn that ended with `[later]` is waiting for. OmO keeps one record per
// task in its task store (<agent dir>/projects/*/senpi-task/tasks/<id>.json: status, spawn time, the Korean one-line
// description the orchestrator wrote at the spawn, end time) and the store outlives the gateway, so this list is read from
// there and a restart rebuilds it by itself. The store's root_session_id ties a worker to the orchestrator's session file
// (the uuid ending its name), as for a session's workers in activity.ts omoTasks.
//
// A worker belongs to the owner message of the turn that spawned it (prompts.ts turnAt); one spawned by no turn of ours (a
// run a worker's result woke, a restart) belongs to the latest still-open deferred message delivered before its spawn.
// Finished workers keep no such message, nothing waits for them. The prompt queue keeps that tie on disk (prompts.ts WorkLink), so
// it survives a restart.
//
// A worker's report is its last substantive message, not always OmO's final_response: OmO's todo-owed reminder fires after the report
// when the worker's todo list is still open, the worker closes the list, and that one line becomes the final_response (reportOf).
import { statSync } from "node:fs";
import { join } from "node:path";
import { scrub, subagentsOf, type SubagentFile } from "./activity.ts";
import { cancelOmp, ompRecs, type OmpRec, type StoppedWork } from "./bgwork-omp.ts";
import {
	findRecordById,
	folderOf,
	invalidateBgWorkScans,
	MARK_LINE,
	type Rec,
	type RecModel,
	readLogTail,
	recordsForSession,
	resetBgWorkCacheForTest,
	sessionProjects,
	stallOfStore,
	startFailed,
	TRAILING_MAX_CHARS,
	trailingReport,
} from "./bgwork-records.ts";
import { boundedMap, boundedSet } from "./bounded.ts";
import { abortCrossWorker, getCrossWorker } from "./cross-worker.ts";
import { ompDeadWork, ompFailedWork, type OmpWorker } from "./omp-deadwork.ts";
import { type ResultFile, type ResultLink, resultFiles, resultLinks } from "./result-refs.ts";
import { failureText } from "./runstate.ts";
import { previewSource } from "./tone.ts";

export { resetBgWorkCacheForTest, sessionProjects, trailingReport };

export type BgWork = {
	id: string;
	/** The short description written at the spawn (Korean, as the orchestrator wrote it). */
	description: string;
	/** stalled: OmO still says running, but the worker no longer works (its last event an error, or no activity for a while). */
	status: "running" | "stalled" | "done" | "failed";
	/** Received but not started: OmO holds it behind a limit. Its status stays running, so the restart gate still waits for it. */
	queued?: boolean;
	started_at: number;
	ended_at?: number;
	/** The channel of the open owner message this work serves, when known. */
	target?: string;
	reply_to?: string;
	/** The project folder the worker was briefed for ("Repo: <path>" in its brief, else its working folder), when known. */
	folder?: string;
	/** Why a failed worker failed, as its task record wrote it (a worker that dies at spawn still names the cause there). */
	error?: string;
	/** The model and effort the worker runs on, as the owner reads it ("Opus 5.5 medium"), when its record names one. */
	model?: string;
	/** A failed worker's reason as the owner reads it (runstate.ts failureText), so every screen says the same words. */
	reason?: string;
	/** A stalled worker's own working folder (its worktree), for the session to finish or relaunch it there. */
	workdir?: string;
	/** The owner stopped it (중단), so it is no failure of its own. */
	cancelled?: boolean;
	/** A finished worker's result files: the `[file]` lines of its report that name an existing file (the web shows them as file chips). */
	files?: ResultFile[];
	/** A finished worker's commits (its `근거:` line) and web links, each with the page it opens. */
	links?: ResultLink[];
	/** The message holding a finished worker's result, as the web jumps to it: its event ts and conversation. */
	result_at?: string;
	result_conv?: string;
	/** A failure the session already took up: one of its turns ended after the worker failed (it read OmO's failure notice, or the
	 * gateway's handover below). Nothing is asked of the owner about it. */
	handled?: boolean;
	source?: string;
	ctx_tokens?: number;
	ctx_warn?: boolean;
};

/** What 중단 answered: done, or why not (an HTTP status for the route). */
export type CancelResult = { ok: true } | { ok: false; status: number; error: string };

/**
 * The conversation a worker's request came from, as the web names it: the main chat for "web"/"terminal"/none, a mail
 * conversation for its Discord thread, else the target itself (a project ch:<id>, a mail:<key>, a settings:<app>).
 */
export function workConversation(target: string | undefined, keyOfThread: (thread: string) => string | undefined): string {
	if (!target || target === "web" || target === "terminal") return "main";
	const thread = /^th:(\d{15,22})$/.exec(target)?.[1];
	if (thread) {
		const key = keyOfThread(thread);
		return key ? `mail:${key}` : "main";
	}
	return target;
}

/** 다시 맡기기: the request handed to the orchestrator again, in the owner's own words when the inbox still has them. */
export function retryText(w: { description: string; reason?: string; cancelled?: boolean }, original?: string): string {
	const why = w.cancelled ? "중단했던" : `실패한(${w.reason || "이유가 기록되지 않았어요"})`;
	const asked = (original ?? "").trim();
	return [`${why} 백그라운드 작업 "${w.description}"을 다시 맡아 주세요.`, asked ? `처음 요청:\n${asked}` : ""].filter(Boolean).join("\n\n");
}

const modelName = (m: RecModel): string => {
	const shown = m.display && !m.display.includes("/") ? m.display : (m.model_id ?? m.display ?? "").split("/").at(-1)!;
	const words = shown.replace(/^claude[- ]/i, "").replace(/(\d+)-(\d+)/g, "$1.$2").split(/[-\s]+/).filter(Boolean);
	return words.map(w => w[0]!.toUpperCase() + w.slice(1)).join(" ");
};
/** The model a worker record ran on, as one short label: what OmO really used, else what it resolved or was asked. */
export function workModel(r: { effective_model?: RecModel; resolved_model?: RecModel; requested_model?: RecModel; model?: string }): string | undefined {
	const m = r.effective_model ?? r.resolved_model ?? r.requested_model ?? (r.model ? { model_id: r.model } : undefined);
	const name = m ? modelName(m) : "";
	if (!name) return undefined;
	const effort = m?.reasoning_effort ?? m?.reasoning ?? m?.variant ?? r.resolved_model?.reasoning_effort ?? r.resolved_model?.variant;
	return effort ? `${name} ${effort}` : name;
}

/** An owner message whose turn ended with `[later]` and is still waiting for its answer. */
export type OpenDeferred = { target: string; replyTo?: string; at: number };

const CODE_ROOT = join(import.meta.dir, "..");

export const FINISHED_KEEP_MS = 3600_000;
const SPAWN_SLACK_MS = 5_000;
const conversationOf = (d: OpenDeferred | undefined) => d && { target: d.target };
const NO_PID_STALE_MS = 3 * 3600_000;
export const DEAD_WORK_MS = 48 * 3600_000;
export const OMP_SOURCE = "omp-session";
const QUEUED = new Set(["queued", "pending"]);
const RUNNING = new Set(["running", ...QUEUED]);
export const STALL_IDLE_MS = Number(process.env.DOTZ_WORKER_STALL_MIN ?? 15) * 60_000;
export const STALL_ERROR_MS = 2 * 60_000;
const DONE = new Set(["completed", "done", "succeeded"]);

const stamp = (s?: string) => (s ? Date.parse(s) || 0 : 0);
function failLine(text: string | undefined): string | undefined {
	const line = previewSource(String(text ?? "")).split("\n").find(l => MARK_LINE.test(l));
	const m = line ? MARK_LINE.exec(line) : null;
	return m && m[1]!.toLowerCase() === "fail" ? line!.slice(m[0].length).replace(/\*\*/g, "").trim() || "실패" : undefined;
}
const pidAlive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
};

type BgWorkDeps = {
	/** The orchestrator's session file (empty before its first run). */
	sessionFile: () => string | undefined;
	deferred: () => OpenDeferred[];
	/** The request a worker was linked to at its spawn, kept across restarts (prompts.ts WorkLink), and where a tie found here is recorded. */
	linkOf?: (id: string) => { target: string; replyTo?: string } | undefined;
	link?: (id: string, to: { target: string; replyTo?: string; handedId?: string }, description?: string) => void;
	/** The owner message the turn running at that time (ms) was answering (prompts.ts turnAt), when a turn of ours was running; `handedId`: the hand-over, when that turn did handed work. */
	turn?: (at: number) => { target: string; replyTo?: string; handedId?: string } | undefined;
	/** The message that carries a finished worker's result (events.ts workAnswer). */
	answer?: (w: BgWork) => { at: string; conv: string; exact: boolean } | undefined;
	now?: () => number;
	/** Is this process still alive? A record that says running while its process is gone is a worker the restart killed. */
	alive?: (pid: number) => boolean;
	/** The hub log: one line per failed worker, so the reason is kept even after the record leaves the list. */
	log?: (message: string) => void;
	/** When the session's last turn ended (ms): a failure before it was taken up by that turn. */
	turnEndedAt?: () => number;
	/** Is the session in a turn now? A failure is handed over only to an idle session (a running one reads OmO's notice itself). */
	busy?: () => boolean;
	/** The safety net for a failure the session never took up: hand it to the session to fix and finish (owner 2026-10-29: "왜
	 * 재요청을 나에게 물어보지? 알아서 수정해서 목표 달성해야지"). Called once per worker. */
	handover?: (w: BgWork) => void;
	/** Is the session paused on a usage limit? A stalled worker is then named in its resume note instead of a wake of its own. */
	paused?: () => boolean;
	/** Wakes the session once per stalled worker, so it finishes or relaunches the work; the worker itself is never killed. */
	stalled?: (w: BgWork) => void;
	/** No activity for this long makes a running worker stalled (default STALL_IDLE_MS). */
	stallMs?: number;
	/** Sends a signal to a worker process (default process.kill); 중단 ends the worker with it. */
	kill?: (pid: number, signal: NodeJS.Signals) => void;
	ompWorkers?: () => SubagentFile[];
	cancelOmpWorker?: (id: string) => Promise<{ cancelled: boolean }> | undefined;
	source?: string;
	ownerStopped?: (w: StoppedWork) => void;
};
export const HANDOVER_AFTER_MS = 45_000;
const STOP_GRACE_MS = 3_000;

const fromOmp = (w: OmpWorker, status: BgWork["status"]): BgWork => {
	const error = w.error ? scrub(w.error).replace(/\s+/g, " ").trim().slice(0, 200) : "";
	return { id: w.id, description: scrub(w.description).replace(/\s+/g, " ").trim().slice(0, 120), status, started_at: w.started_at, ended_at: w.ended_at, ...(error ? { error } : {}), reason: failureText(error), source: OMP_SOURCE };
};
const ompRecOf = (deps: BgWorkDeps, id: string): OmpRec | undefined => ompRecs(deps.ompWorkers?.().filter(s => s.id === id) ?? [], deps.source)[0];

function cancelCrossWorker(id: string, ownerStopped?: (w: StoppedWork) => void, onCancelled?: () => void): CancelResult | undefined {
	const cw = getCrossWorker(id);
	if (!cw) return id.startsWith("cw_") ? { ok: false, status: 404, error: "작업을 찾지 못했어요" } : undefined;
	if (cw.status !== "running") return { ok: false, status: 409, error: "이미 끝난 작업이에요" };
	if (!abortCrossWorker(id)) return { ok: false, status: 409, error: "이미 끝난 작업이에요" };
	onCancelled?.();
	ownerStopped?.({ id: cw.id, name: cw.label, description: cw.label });
	return { ok: true };
}

export function createBgWork(deps: BgWorkDeps) {
	const now = deps.now ?? Date.now;
	const alive = deps.alive ?? pidAlive;
	const served = boundedMap<string, { target: string; reply_to?: string }>(500, { lru: true });
	const results = boundedMap<string, { result_at: string; result_conv: string }>(500, { lru: true });
	const reports = boundedMap<string, string>(200, { lru: true });
	const told = boundedSet<string>(500);
	const handed = boundedSet<string>(500);
	const cancelled = boundedMap<string, number>(500, { lru: true });
	const storeOf = boundedMap<string, string>(500, { lru: true });
	const stallTold = boundedSet<string>(500);
	const woken = boundedSet<string>(500);
	const stallMs = deps.stallMs ?? STALL_IDLE_MS;
	const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));

	const invalidate = () => { invalidateBgWorkScans(); };
	const records = (sessionFile: string): Rec[] => recordsForSession(sessionFile, now(), storeOf);
	const recordsOf = (file: string | undefined): Rec[] => [...(file ? records(file) : []), ...ompRecs(deps.ompWorkers?.() ?? [], deps.source)];
	function byId(id: string, projects: string[]): { work: BgWork; raw: string; created: number } | undefined {
		const omp = ompRecOf(deps, id);
		if (omp) return { work: toWork(omp), raw: omp.status, created: stamp(omp.created_at) };
		const rec = findRecordById(id, projects, storeOf);
		return rec ? { work: toWork(rec), raw: (rec.status ?? "").toLowerCase(), created: stamp(rec.created_at) || stamp(rec.started_at) } : undefined;
	}

	const stallOf = (id: string) => stallOfStore(storeOf.get(id), id, now(), stallMs, STALL_ERROR_MS);
	const ompStallOf = (r: Rec): { reason: string; error?: string; since: number } | undefined => {
		let seen = Math.max(stamp(r.updated_at), stamp(r.started_at));
		if (!seen) return undefined;
		const t = now();
		if (t - seen < stallMs) return undefined;
		if (r.transcript) {
			try {
				seen = Math.max(seen, statSync(r.transcript).mtimeMs);
			} catch (e) {
				const code = (e as NodeJS.ErrnoException)?.code;
				if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES") throw e;
			}
		}
		const idle = t - seen;
		return idle >= stallMs ? { reason: `${Math.round(idle / 60_000)}분째 활동이 없어요`, since: seen } : undefined;
	};

	function reportText(r: Rec): string | undefined {
		const last = r.final_response;
		if (!last || !r.task_id || !storeOf.has(r.task_id) || last.trim().length >= TRAILING_MAX_CHARS) return last;
		const known = reports.get(r.task_id);
		if (known !== undefined) return known;
		const report = trailingReport(last, readLogTail(storeOf.get(r.task_id), r.task_id)) ?? last;
		reports.set(r.task_id, report);
		return report;
	}

	const terminalCache = new Map<string, { sig: string; work: BgWork }>();

	function toWork(r: Rec): BgWork {
		const started = stamp(r.started_at) || stamp(r.created_at) || stamp(r.updated_at);
		const raw = (r.status ?? "").toLowerCase();
		let status: BgWork["status"] = RUNNING.has(raw) ? "running" : DONE.has(raw) ? "done" : "failed";
		let ended = stamp(r.terminal_at) || stamp(r.updated_at);
		const report = status === "done" ? reportText(r) : undefined;
		const reported = failLine(report);
		if (reported) status = "failed";
		const stoppedAt = cancelled.get(r.task_id!);
		if (stoppedAt !== undefined && status !== "done") {
			status = "failed";
			ended = stoppedAt;
		} else if (!r.omp && status === "running" && typeof r.pid === "number" && !alive(r.pid) && stamp(r.recovery_deadline_at) <= now()) {
			status = "failed";
			ended = stamp(r.updated_at) || started;
		} else if (!r.omp && status === "running" && typeof r.pid !== "number" && (now() - (stamp(r.updated_at) || started) > NO_PID_STALE_MS || (r.host_pid !== undefined && !alive(Number(r.host_pid)) && stamp(r.recovery_deadline_at) <= now()))) {
			status = "failed";
			ended = stamp(r.updated_at) || started;
		}
		if (status === "done" || status === "failed") {
			const sig = `${status}|${r.updated_at ?? ""}|${r.terminal_at ?? ""}|${stoppedAt ?? ""}|${report?.length ?? 0}`;
			const hit = terminalCache.get(r.task_id!);
			if (hit && hit.sig === sig) return { ...hit.work };
		}
		const queued = status === "running" && QUEUED.has(raw);
		const stall = status === "running" && !queued ? (r.omp ? ompStallOf(r) : stallOf(r.task_id!)) : undefined;
		if (stall) {
			status = "stalled";
			ended = stall.since;
		}
		const description = scrub(String(r.description || r.task_summary || r.category || r.task_id)).replace(/\s+/g, " ").trim().slice(0, 120);
		const folder = folderOf(r);
		if (stall) {
			const model = workModel(r);
			const workdir = r.spawn_spec?.cwd;
			return { id: r.task_id!, description, status, started_at: started, ended_at: stall.since, ...(folder ? { folder } : {}), ...(workdir ? { workdir } : {}), ...(stall.error ? { error: stall.error } : {}), ...(model ? { model } : {}), reason: stall.reason };
		}
		const stopped = stoppedAt !== undefined && status === "failed";
		const why = status === "failed" && !stopped ? [r.error_message, r.terminal_reason, r.error, reported].find(v => typeof v === "string" && v.trim()) : undefined;
		const error = why ? scrub(why).replace(/\s+/g, " ").trim().slice(0, 200) : "";
		const model = workModel(r);
		const reason = stopped ? "직접 중단했어요" : status === "failed" ? failureText(error) : "";
		const files = status === "done" ? resultFiles(report) : [];
		const links = status === "done" ? resultLinks(report, [folder ?? "", CODE_ROOT]) : [];
		const out: BgWork = { id: r.task_id!, description, status, ...(queued ? { queued } : {}), started_at: started, ...(status === "running" ? {} : { ended_at: ended || started }), ...(folder ? { folder } : {}), ...(error ? { error } : {}), ...(model ? { model } : {}), ...(reason ? { reason } : {}), ...(stopped ? { cancelled: true } : {}), ...(files.length ? { files } : {}), ...(links.length ? { links } : {}), ...(r.source ? { source: r.source } : {}), ...(r.ctx_tokens ? { ctx_tokens: r.ctx_tokens } : {}), ...(r.ctx_warn ? { ctx_warn: true } : {}) };
		if (status === "done" || status === "failed") {
			if (terminalCache.size >= 256) terminalCache.delete(terminalCache.keys().next().value!);
			terminalCache.set(r.task_id!, { sig: `${status}|${r.updated_at ?? ""}|${r.terminal_at ?? ""}|${stoppedAt ?? ""}|${report?.length ?? 0}`, work: out });
			return { ...out };
		}
		return out;
	}

	/** Running work (oldest first), then what finished within the last hour (newest first). */
	function list(): BgWork[] {
		const t = now();
		const open = deps.deferred().sort((a, b) => a.at - b.at);
		const works = recordsOf(deps.sessionFile()).map(toWork).filter(w => w.status === "running" || w.status === "stalled" || t - (w.ended_at ?? 0) <= FINISHED_KEEP_MS);
		for (const w of works) {
			// The turn that spawned the worker is its message (an answered or newer message is no reason to move it: owner 2026-10-23);
			// a worker no turn of ours spawned only stays in the conversation of the latest deferred message before it, tied to no
			// message, since nothing says it is that message's work (st_01a1a761, 2026-11-05). A worker that failed at spawn was never seen running, so a finished one still asks the turn at its spawn time (st_01a17c03, 2026-10-27).
			const linked = deps.linkOf?.(w.id);
			const p: { target: string; replyTo?: string; reply_to?: string; handedId?: string } | undefined = linked ?? (w.status === "running"
				? (deps.turn?.(w.started_at) ?? served.get(w.id) ?? conversationOf(open.filter(d => d.at <= w.started_at + SPAWN_SLACK_MS).at(-1)))
				: (served.get(w.id) ?? deps.turn?.(w.started_at)));
			if (p) {
				if (!linked && deps.link) deps.link(w.id, { target: p.target, ...(p.replyTo ?? p.reply_to ? { replyTo: p.replyTo ?? p.reply_to } : {}), ...(p.handedId ? { handedId: p.handedId } : {}) }, w.description);
				w.target = p.target;
				const ref = "reply_to" in p ? p.reply_to : p.replyTo;
				if (ref) w.reply_to = ref;
				served.set(w.id, { target: p.target, ...(ref ? { reply_to: ref } : {}) });
			} else {
				const k = served.get(w.id);
				if (k) Object.assign(w, k);
			}
		}
		for (const w of works) {
			if (w.cancelled || (w.status !== "done" && w.status !== "failed")) continue;
			const known = results.get(w.id), found = known ? undefined : deps.answer?.(w);
			const link = known ?? (found && { result_at: found.at, result_conv: found.conv });
			if (link) Object.assign(w, link);
			if (link && found?.exact) results.set(w.id, link);
		}
		// A failed worker's reason goes to the hub log once, while it is still in the list (the record itself stays in OmO's store).
		for (const w of works) {
			if (w.status !== "failed" || w.cancelled || told.has(w.id)) continue;
			told.add(w.id);
			deps.log?.(`background work ${w.id} failed${w.target ? ` in ${w.target}` : ""}: ${w.error || "no reason recorded"}`);
		}
		const ended = deps.turnEndedAt?.() ?? 0;
		for (const w of works) {
			if (w.status !== "failed" || w.cancelled) continue;
			// A worker that failed at start hands its still open request back at once, even past a turn that read OmO's notice without
			// answering it (2026-11-11: chain_not_held, the request waited for the next run); once, like any handover.
			const early = !handed.has(w.id) && open.some(d => d.target === w.target && d.replyTo === w.reply_to) && startFailed(storeOf.get(w.id), w.id);
			if (ended > (w.ended_at ?? 0) && !early) {
				w.handled = true;
				continue;
			}
			if (!deps.handover || handed.has(w.id) || (!early && t - (w.ended_at ?? 0) < HANDOVER_AFTER_MS) || deps.busy?.()) continue;
			handed.add(w.id);
			invalidate();
			deps.log?.(`background work ${w.id} failed and no turn took it up: handed to the session to fix and finish`);
			deps.handover(w);
		}
		wake(works);
		const running = works.filter(w => w.status === "running").sort((a, b) => a.started_at - b.started_at);
		const finished = works.filter(w => w.status !== "running").sort((a, b) => (b.ended_at ?? 0) - (a.ended_at ?? 0));
		return [...running, ...finished];
	}

	// A stalled worker is logged once and its session woken once, while it is idle and not paused on a usage limit (the resume
	// note names it then, takeStalled). It is never stopped from here: the session decides.
	function wake(works: BgWork[]): void {
		for (const w of works) {
			if (w.status !== "stalled") continue;
			if (!stallTold.has(w.id)) {
				stallTold.add(w.id);
				deps.log?.(`background work ${w.id} stalled (still running in OmO's store): ${w.error || w.reason}`);
			}
			if (!deps.stalled || woken.has(w.id) || deps.busy?.() || deps.paused?.()) continue;
			woken.add(w.id);
			invalidate();
			deps.stalled(w);
		}
	}

	/** A finished worker's real report when OmO's final_response is only the line that closed its todo list; undefined otherwise. */
	function reportOf(id: string, file = deps.sessionFile()): string | undefined {
		const rec = file ? records(file).find(r => r.task_id === id) : undefined;
		const report = rec ? reportText(rec) : undefined;
		return report !== rec?.final_response ? report : undefined;
	}

	/** The stalled workers no wake named yet, marked as named: what the usage-limit resume note lists. */
	function takeStalled(file = deps.sessionFile()): BgWork[] {
		const out = recordsOf(file).map(toWork).filter(w => w.status === "stalled" && !woken.has(w.id));
		for (const w of out) woken.add(w.id);
		return out;
	}

	/**
	 * How many workers still run under one OmO session (default: the orchestrator's). The gateway restart gate reads this: the
	 * same task store as list(), so a worker counts whether or not a deferred message waits for it. OmO sends no worker
	 * frames, so the live subagent map (activity.ts runningSubagents) is always 0 for it.
	 */
	function running(file = deps.sessionFile()): number {
		return runningWork(file).length;
	}

	/** The running workers of one OmO session (default: the orchestrator's), oldest first: what a lane's run line names. */
	/** The workers of one session still waiting to start. The stream's sweep calls this, so only their records are built. */
	function queuedWork(file = deps.sessionFile()): BgWork[] {
		if (!file) return [];
		return records(file).filter(r => QUEUED.has((r.status ?? "").toLowerCase())).map(toWork).filter(w => w.queued);
	}

	function runningWork(file = deps.sessionFile()): BgWork[] {
		const works = recordsOf(file).map(toWork);
		// The restart gate polls this while it waits: a stalled worker it no longer waits for is handed to its session from here too.
		wake(works);
		return works.filter(w => w.status === "running").sort((a, b) => a.started_at - b.started_at);
	}

	/**
	 * Workers OmO lists as running that went silent past the stall window or last hit a provider error: a worker blocking on a long
	 * wait writes nothing and looks the same as a hung one, and one on a dead network is still there when it comes back, so an idle stop
	 * must not take them for finished (laneidle.ts).
	 */
	function quietWork(file: string): BgWork[] {
		return records(file).map(toWork).filter(w => w.status === "stalled");
	}

	/** Workers OmO still lists as running whose process is gone (st_01a1abe7: its host killed, "running" for 15 hours until a resume closed it). */
	function deadWork(file: string, live?: number): BgWork[] {
		const omo = records(file)
			.filter(r => RUNNING.has((r.status ?? "").toLowerCase()) && !cancelled.has(r.task_id!))
			.map(toWork)
			.filter(w => w.status === "failed" && now() - (w.ended_at ?? 0) < DEAD_WORK_MS);
		return [...omo, ...ompDeadWork(file, live, { now: now(), maxAgeMs: DEAD_WORK_MS }).map(w => fromOmp(w, "failed"))];
	}

	const markStopped = (id: string, note = "") => {
		cancelled.set(id, now());
		invalidate();
		deps.log?.(`background work ${id} stopped by the owner${note}`);
	};

	/**
	 * 중단: ends a running worker's process (SIGTERM, then SIGKILL when it is still there after a grace period) and lists it as
	 * stopped from then on. A worker with no process id cannot be ended from here, and that is said instead of claimed done.
	 */
	async function cancel(id: string, file = deps.sessionFile()): Promise<CancelResult> {
		const cw = cancelCrossWorker(id, deps.ownerStopped, () => markStopped(id));
		if (cw) return cw;
		invalidate();
		const omp = ompRecOf(deps, id);
		if (omp) {
			const stopped = await cancelOmp(omp, deps.cancelOmpWorker, deps.ownerStopped);
			if (stopped.ok) markStopped(id);
			return stopped;
		}
		const rec = file ? records(file).find(r => r.task_id === id) : undefined;
		if (!rec) return { ok: false, status: 404, error: "이 작업을 찾을 수 없어요" };
		const st = toWork(rec).status;
		if (st !== "running" && st !== "stalled") return { ok: false, status: 409, error: "이미 끝난 작업이에요" };
		const pid = rec.pid;
		if (typeof pid !== "number") return { ok: false, status: 409, error: "이 작업은 프로세스를 알 수 없어 여기서 멈출 수 없어요" };
		const gone = async (ms: number) => {
			for (let waited = 0; waited < ms; waited += 100) {
				if (!alive(pid)) return true;
				await Bun.sleep(100);
			}
			return !alive(pid);
		};
		try {
			kill(pid, "SIGTERM");
			if (!(await gone(STOP_GRACE_MS))) {
				kill(pid, "SIGKILL");
				if (!(await gone(1_000))) return { ok: false, status: 500, error: "작업 프로세스가 끝나지 않았어요" };
			}
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ESRCH") return { ok: false, status: 500, error: `작업을 멈추지 못했어요: ${(e as Error).message}` };
		}
		markStopped(id, ` (pid ${pid})`);
		return { ok: true };
	}

	return { list, running, runningWork, quietWork, deadWork, handed, queuedWork, takeStalled, cancel, reportOf, byId, invalidate };
}

const anySession = createBgWork({ sessionFile: () => undefined, deferred: () => [] });
/** Running OmO workers under one session file (a lane's, say); 0 for no session. */
/** One job by id in the given `projects` folders of OmO's agent dir (a task-store lookup that no session owns). */
export const omoWorkById = (id: string, projects: string[]) => anySession.byId(id, projects);
export const runningOmoWorkers = (sessionFile: string | undefined): number => anySession.running(sessionFile);
/** The running OmO workers under one session file (a lane's), as records with description, start and model; none for no session. */
export const runningOmoWork = (sessionFile: string | undefined): BgWork[] => (sessionFile ? anySession.runningWork(sessionFile) : []);
/** The workers under one session file OmO still lists as running that stopped working (the error says why, when one did). */
export const quietOmoWork = (sessionFile: string | undefined): BgWork[] => (sessionFile ? anySession.quietWork(sessionFile) : []);
/** The workers under one session file whose process died: OmO's still listed as running, omp's with no result after them. `live`: when the process now running the session started (ms), undefined with none. */
export const deadOmoWork = (sessionFile: string | undefined, live?: number): BgWork[] => (sessionFile ? anySession.deadWork(sessionFile, live) : []);
/** The omp workers under one session file whose transcript ends on a failed model request and stayed quiet since (the provider's text in `error`). */
export const quietOmpWork = (sessionFile: string | undefined): BgWork[] =>
	sessionFile ? ompFailedWork(sessionFile, { now: Date.now(), maxAgeMs: DEAD_WORK_MS, quietMs: STALL_ERROR_MS }).map(w => fromOmp(w, "stalled")) : [];
/** 중단 for a worker of a lane: OmO's from the lane's task store, else omp's, which only the lane's own process can cancel. */
export async function cancelLaneWorker(id: string, lane: { name: string; runtime?: string; sessionFile?: string; proc?: { cancelWorker?(id: string): Promise<{ cancelled: boolean }> } }, ownerStopped?: (w: StoppedWork) => void): Promise<CancelResult> {
	const cw = cancelCrossWorker(id, ownerStopped);
	if (cw) return cw;
	const stopped = await anySession.cancel(id, lane.sessionFile);
	if (stopped.ok || stopped.status !== 404 || (lane.runtime !== "omp" && lane.runtime !== "agy")) return stopped;
	const omp = ompRecs(subagentsOf(`lane:${lane.name}`).filter(s => s.id === id))[0];
	return cancelOmp(omp, workerId => lane.proc?.cancelWorker?.(workerId), ownerStopped);
}
