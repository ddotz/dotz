// Nightly lane hygiene (what the earlier secretary's session doctor did for its tabs): once a day at lanes.nightly_at (gateway-local time)
// every idle lane is looked at. A session file past lanes.rotate_mb starts a fresh session with a handover; otherwise a
// context of lanes.nightly_compact_at tokens or more (default 300K, the same as the daytime lanes.compact_at) is compacted.
// Working, rate-limited and stopped lanes are left alone.
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import { statusActivity } from "./activity.ts";
import { descendantsOf, endProcesses, parseRows, processTable } from "./agent-tree.ts";
import { closeDeadLaneTasks, pruneArchives, pruneArchivesAsync, pruneTempSessions, pruneTempSessionsAsync, pruneUploads, pruneUploadsAsync, rotateFile, rotateFileAsync, sessionDirs } from "./cleanup.ts";
import { DATA_DIR, lanesNightlyAt, lanesNightlyCompactAt, lanesRotateMb, log, OMP, paths, sessionsKeepDays, writeAtomic } from "./config.ts";
import { describeCtx } from "./context.ts";
import { UPLOADS } from "./files.ts";
import { sweepSnapshots } from "./filesnap.ts";
import { compactLane, laneBusy, laneJobs, lanes, refreshLaneStats, rotateLane } from "./lanes.ts";
import { purgeTrash } from "./lanetrash.ts";
import { nightlyHandover, orch, orchestratorPid } from "./orchestrator.ts";
import { convs } from "./convsessions.ts";
import { activeHarness } from "./runtime/index.ts";
import { sweepTempRepeating } from "./temp-sweep.ts";
import { trackTimer } from "./shutdown.ts";
import { DRAFT_FILES } from "./draft-files.ts";
import { DRAFT_ID, draftStoreIntact, listDrafts, unlessUnreadable } from "./reply-mail.ts";

const STATS_WAIT_MS = 3000;
// A run missed while the gateway was down is made up this long after the start, once restored lanes know their numbers.
const CATCHUP_DELAY_MS = 60_000;

const pad = (n: number) => String(n).padStart(2, "0");
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function lastRunDate(): string | undefined {
	try {
		const saved: { date?: string } = JSON.parse(readFileSync(paths.laneHygiene, "utf8"));
		return saved.date;
	} catch {
		return undefined;
	}
}

// Looks at every idle lane once; returns one line per action taken.
async function runLaneHygiene(): Promise<string[]> {
	const idle = [...lanes.values()].filter(l => l.proc && l.status === "idle" && !laneBusy(l) && !laneJobs(l).length);
	const skipped = [...lanes.values()].filter(l => l.status === "working" || l.status === "starting" || l.status === "rate-limited").map(l => `${l.name} (${l.status})`);
	for (const lane of idle) refreshLaneStats(lane.name);
	if (idle.length) await Bun.sleep(STATS_WAIT_MS);
	const actions: string[] = [];
	const limitBytes = lanesRotateMb() * 1e6;
	for (const lane of idle) {
		// The lane may have picked up a message while the numbers were refreshed.
		if (!lane.proc || lane.status !== "idle") {
			skipped.push(`${lane.name} (${lane.status})`);
			continue;
		}
		const bytes = lane.sessionFile && existsSync(lane.sessionFile) ? statSync(lane.sessionFile).size : 0;
		let action: string | undefined;
		try {
			if (bytes > limitBytes) {
				const why = `session file ${+(bytes / 1e6).toFixed(2)} MB > ${lanesRotateMb()} MB`;
				await rotateLane(lane.name, why);
				action = `rotated to a fresh session with a handover (${why})`;
			} else if (lane.ctx.tokens >= lanesNightlyCompactAt()) {
				compactLane(lane.name);
				action = `compacting its context (${describeCtx(lane.ctx)}, at least ${lanesNightlyCompactAt().toLocaleString("en-US")} tokens)`;
			}
		} catch (e) {
			action = `hygiene failed: ${e instanceof Error ? e.message : e}`;
		}
		if (!action) continue;
		log(`lane hygiene: ${lane.name} ${action}`);
		statusActivity(`lane:${lane.name}`, `nightly hygiene: ${action}`);
		actions.push(`${lane.name}: ${action}`);
	}
	const handover = nightlyHandover(limitBytes);
	if (handover) {
		log(`nightly hygiene: ${handover}`);
		actions.push(handover);
	}
	for (const c of convs.conversations()) {
		const done = c.o.nightlyHandover(limitBytes);
		if (!done) continue;
		log(`nightly hygiene: conversation session ${c.key}: ${done}`);
		actions.push(`${c.key}: ${done}`);
	}
	log(`lane hygiene: ${idle.length} idle lane(s) checked, ${actions.length} action(s)${skipped.length ? `, skipped ${skipped.join(", ")}` : ""}`);
	return actions;
}

// Masks secrets in idle OmO session files and deletes those past sessions.keep_days (hub/session-hygiene.ts), in a child process so
// reading large session files never grows the gateway. The sessions a live process holds open are passed as active and left alone.
const SESSION_HYGIENE_TIMEOUT_MS = 30 * 60_000;
// The session files a process has open right now: the orchestrator's, and those of the lanes and conversations whose process runs.
// A stopped lane or a parked conversation keeps its entry and file name but no process, so its file is cleaned like any idle one
// (2026-11-10: stopped lanes stayed in the registry and their files were skipped every night, secrets and 644 mode included).
export function liveSessionFiles(): string[] {
	return [
		...(orchestratorPid() !== undefined ? [orch.sessionFile] : []),
		...[...lanes.values()].filter(l => l.proc).map(l => l.sessionFile),
		...convs.conversations().filter(c => c.o.orchestratorPid() !== undefined).map(c => c.o.orch.sessionFile),
	].filter((f): f is string => !!f);
}
async function runSessionFileHygiene(): Promise<void> {
	const active = liveSessionFiles();
	const proc = Bun.spawn([process.execPath, join(import.meta.dir, "session-hygiene.ts"), "--keep-days", String(sessionsKeepDays()), ...active.flatMap(f => ["--active", f])], {
		env: { ...process.env, DOTZ_DIR: DATA_DIR }, stdout: "pipe", stderr: "pipe", timeout: SESSION_HYGIENE_TIMEOUT_MS,
	});
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) return log(`session hygiene failed (exit ${code}): ${err.trim().split("\n").at(-1) ?? ""}`);
	const r = JSON.parse(out.trim().split("\n").at(-1) ?? "{}");
	const line = `session hygiene: ${r.files} file(s), masked ${r.masked?.lines ?? 0} line(s) in ${r.masked?.files ?? 0} file(s) ${JSON.stringify(r.masked?.hits ?? {})}, deleted ${r.retention?.deleted ?? 0} past ${sessionsKeepDays()} days (pairs kept in recall), ${r.ms} ms`;
	log(line);
	if (r.masked?.files || r.retention?.deleted) statusActivity("hub", line);
}

export function startLaneHygiene(): void {
	const at = lanesNightlyAt();
	if (at === "off") return;
	const [, h, m] = /^(\d{1,2}):(\d{2})$/.exec(at) ?? [];
	if (h === undefined || Number(h) > 23 || Number(m) > 59) return log(`lane hygiene disabled: lanes.nightly_at "${at}" is neither HH:MM nor "off"`);
	const todayAt = () => {
		const d = new Date();
		d.setHours(Number(h), Number(m), 0, 0);
		return d;
	};
	const untilNext = () => {
		const d = todayAt();
		if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
		return d.getTime() - Date.now();
	};
	const arm = (delay: number) =>
		trackTimer("lane hygiene", setTimeout(async () => {
			// The date is recorded before the run, so a crash in the middle never repeats it on the next start.
			writeAtomic(paths.laneHygiene, `${JSON.stringify({ date: localDate(new Date()) })}\n`);
			await runLaneHygiene().catch(e => log(`lane hygiene failed: ${e}`));
			await runSessionFileHygiene().catch(e => log(`session hygiene failed: ${e}`));
			arm(untilNext());
		}, delay));
	const last = lastRunDate();
	const missed = last !== undefined && last !== localDate(new Date()) && Date.now() >= todayAt().getTime();
	if (missed) log(`lane hygiene: last run ${last}, making up the missed ${at} run in ${CATCHUP_DELAY_MS / 1000}s`);
	arm(missed ? CATCHUP_DELAY_MS : untilNext());
}

// Finished task workers leave their isolation worktrees behind (a worker that copies a whole folder tree can leave
// gigabytes). Hourly, and WORKTREE_FIRST_MS after the start, every worktree omp reports with an `orphanReason` (no live
// job uses it) and untouched for WORKTREE_MIN_AGE_MS is deleted. Retained worktrees hold read-only files that make
// `omp worktree clear` fail with EACCES, so they are made writable first; only paths under the omp worktree root go.
const WORKTREE_ROOT = join(homedir(), ".omp", "wt");
export const WORKTREE_EVERY_MS = 3600_000;
const WORKTREE_FIRST_MS = 2 * 60_000;
const WORKTREE_MIN_AGE_MS = 3600_000;

type WorktreeEntry = { path: string; orphanReason?: string };

async function listWorktrees(): Promise<WorktreeEntry[]> {
	const proc = Bun.spawn([OMP, "worktree", "list", "--json"], { stdout: "pipe", stderr: "ignore", timeout: 30_000 /* a local listing: seconds */, killSignal: "SIGKILL" });
	const out = await new Response(proc.stdout).text();
	if ((await proc.exited) !== 0) throw new Error(`omp worktree list exited ${proc.exitCode}`);
	const parsed: unknown = JSON.parse(out);
	if (!Array.isArray(parsed)) throw new Error("omp worktree list did not return an array");
	return parsed.filter((e): e is WorktreeEntry => typeof e?.path === "string");
}

function underRoot(path: string, root: string): boolean {
	try {
		return realpathSync(path).startsWith(realpathSync(root) + sep);
	} catch {
		return false;
	}
}

async function sizeKb(path: string): Promise<number> {
	const proc = Bun.spawn(["du", "-sk", path], { stdout: "pipe", stderr: "ignore", timeout: 60_000, killSignal: "SIGKILL" });
	const out = await new Response(proc.stdout).text();
	await proc.exited;
	return Number(out.split("\t")[0]) || 0;
}

async function cleanWorktrees(entries?: WorktreeEntry[], root = WORKTREE_ROOT): Promise<{ removed: number; kb: number }> {
	let removed = 0;
	let kb = 0;
	for (const entry of entries ?? (await listWorktrees())) {
		if (!entry.orphanReason || !existsSync(entry.path) || !underRoot(entry.path, root)) continue;
		if (Date.now() - statSync(entry.path).mtimeMs < WORKTREE_MIN_AGE_MS) continue;
		const size = await sizeKb(entry.path);
		const chmodProc = Bun.spawn(["chmod", "-R", "u+w", entry.path], { stdout: "ignore", stderr: "ignore", timeout: 60_000, killSignal: "SIGKILL" });
		await chmodProc.exited;
		try {
			await rm(entry.path, { recursive: true, force: true });
			removed++;
			kb += size;
		} catch (e) {
			log(`worktree cleanup: could not remove ${entry.path}: ${e}`);
		}
	}
	log(`worktree cleanup: removed ${removed} orphaned worktree(s), ${(kb / 1024).toFixed(1)} MB freed`);
	return { removed, kb };
}

// Only omp keeps these worktrees (`omp worktree`); an install whose agents run on OmO or Claude Code has no omp to ask, and
// spawning it failed every hour. Read per run: config.json can switch the runtime without a restart.
export const worktreeCleanupApplies = (ids: readonly string[] = activeHarness().ids): boolean => ids.includes("omp") && !sharedCleanupOff();

/** `DOTZ_SHARED_CLEANUP=off`: a second gateway (a sandbox beside the owner's install) leaves alone what every gateway of this user shares: omp worktrees, the harness session folders and orphaned omp hosts. */
export const sharedCleanupOff = (): boolean => process.env.DOTZ_SHARED_CLEANUP === "off";

/** One cleanup pass; "skipped" when no role runs on omp. */
export async function runWorktreeCleanup(): Promise<"skipped" | "done" | "failed"> {
	if (!worktreeCleanupApplies()) return "skipped";
	try {
		await cleanWorktrees();
		return "done";
	} catch (e) {
		log(`worktree cleanup failed: ${e}`);
		return "failed";
	}
}

export function startWorktreeCleanup(): void {
	const run = () => void runWorktreeCleanup();
	trackTimer("worktree cleanup", setTimeout(() => {
		run();
		trackTimer("worktree cleanup", setInterval(run, WORKTREE_EVERY_MS));
	}, WORKTREE_FIRST_MS));
}

// An omp rpc host whose gateway died (or that a crash detached) keeps running with nobody reading its stdout, holding a
// session and memory. Every ORPHAN_EVERY_MS the process table is searched for `omp ... --mode rpc` processes of this user
// that were reparented to launchd/init (ppid 1), have run at least ORPHAN_MIN_AGE_MIN minutes, and are neither a pid the
// gateway tracks nor in its own process tree; those are ended together with everything below them (their shell tools' processes
// too, hub/agent-tree.ts). A host with a live parent (a lane, the orchestrator, or an omp the owner runs in a terminal) is never touched.
const ORPHAN_EVERY_MS = 10 * 60_000;
const ORPHAN_FIRST_MS = 90_000;
const ORPHAN_MIN_AGE_MIN = 10;

type PsRow = { pid: number; ppid: number; minutes: number; command: string };

// ps etime is [[dd-]hh:]mm:ss.
function etimeMinutes(etime: string): number {
	const [days, clock] = etime.includes("-") ? etime.split("-") : ["0", etime];
	const p = clock!.split(":").map(Number);
	while (p.length < 3) p.unshift(0);
	return Number(days) * 1440 + p[0]! * 60 + p[1]!;
}

async function psRows(): Promise<PsRow[]> {
	const proc = Bun.spawn(["ps", "-U", String(process.getuid?.() ?? ""), "-o", "pid=,ppid=,etime=,command="], { stdout: "pipe", stderr: "ignore", timeout: 10_000, killSignal: "SIGKILL" });
	const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	if (code !== 0) throw new Error(`ps exited ${code}`);
	const rows: PsRow[] = [];
	for (const line of out.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
		if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), minutes: etimeMinutes(m[3]!), command: m[4]! });
	}
	return rows;
}

const isOmpRpcHost = (command: string): boolean =>
	/(^|\s)--mode[ =]rpc(\s|$)/.test(command) && command.split(/\s+/).slice(0, 3).some(t => t === OMP || basename(t) === basename(OMP));

async function reapOrphanHosts(only?: RegExp, minAgeMin = ORPHAN_MIN_AGE_MIN): Promise<number[]> {
	if (sharedCleanupOff()) return [];
	const rows = await psRows();
	const parentOf = new Map(rows.map(r => [r.pid, r.ppid]));
	const tracked = new Set<number>([process.pid, orchestratorPid() ?? 0, ...convs.conversations().map(c => c.o.orchestratorPid() ?? 0), ...[...lanes.values()].map(l => l.proc?.pid ?? 0)]);
	const inOwnTree = (pid: number): boolean => {
		for (let p: number | undefined = pid, n = 0; p && p > 1 && n < 64; p = parentOf.get(p), n++) if (p === process.pid) return true;
		return false;
	};
	const orphans = rows.filter(r => r.ppid === 1 && r.minutes >= minAgeMin && isOmpRpcHost(r.command) && (!only || only.test(r.command)) && !tracked.has(r.pid) && !inOwnTree(r.pid));
	if (orphans.length) {
		const victims = new Set([...orphans.map(o => o.pid), ...descendantsOf(rows, orphans.map(o => o.pid)).map(r => r.pid)]);
		await endProcesses(parseRows(await processTable(0)).filter(r => victims.has(r.pid)));
		log(`orphan reaper: killed ${orphans.length} orphaned omp rpc host(s): ${orphans.map(o => o.pid).join(", ")}`);
	}
	return orphans.map(o => o.pid);
}

export function startOrphanReaper(): void {
	const run = () => void reapOrphanHosts().catch(e => log(`orphan reaper failed: ${e}`));
	trackTimer("orphan reaper", setTimeout(() => {
		run();
		trackTimer("orphan reaper", setInterval(run, ORPHAN_EVERY_MS));
	}, ORPHAN_FIRST_MS));
}

// Hourly data cleanup (eval 2026-10-20 L3/C1), DATA_CLEANUP_FIRST_MS after the start and then every hour. Sizes stay small
// and nothing the owner needs is dropped: rotated log/inbox/outbox heads are archived (inbox/outbox archives kept for
// good, hub.log ones for HUB_LOG_ARCHIVE_DAYS), uploads go after UPLOAD_KEEP_DAYS, only sessions of deleted temp folders
// idle for a day go, and an open task waiting on a lane that ended at least LANE_DEAD_MS ago is closed into
// tasks-closed.jsonl with the reason (the orchestrator can reopen it from there).
const DATA_CLEANUP_FIRST_MS = 3 * 60_000;
const DATA_CLEANUP_EVERY_MS = 3600_000;
const LOG_MAX_BYTES = 5e6;
const LOG_KEEP_BYTES = 1e6;
const EVENTS_MAX_BYTES = 5e6;
const EVENTS_KEEP_BYTES = 2e6;
// A week of corrections is about 200 KB: what stays live always covers the 7 days the repeat alerts count.
const CORRECTIONS_MAX_BYTES = 2e6;
const CORRECTIONS_KEEP_BYTES = 1e6;
const HUB_LOG_ARCHIVE_DAYS = 90;
const UPLOAD_KEEP_DAYS = 60;
const TEMP_SESSION_IDLE_MS = 86_400_000;
const LANE_DEAD_MS = 3600_000;
const DRAFT_FILES_KEEP_DAYS = 7;
const DRAFT_FILES_NEW_MS = 3600_000;

type DraftFacts = { id: string; status: string; sentAt?: string; closedAt?: string };

/** Deletes the `draft-files/<id>` folders of drafts closed (sent, dropped, stale, answered) more than `keepDays` ago and of ids the store does not know (a folder under an hour old may belong to a draft not stored yet); returns the ids. A pending or held draft's folder stays. A closed draft is dated by its closedAt, else its sentAt, else its folder's mtime. */
export function pruneDraftFiles(root: string, drafts: readonly DraftFacts[], keepDays = DRAFT_FILES_KEEP_DAYS, now = Date.now()): string[] {
	if (!existsSync(root)) return [];
	const byId = new Map(drafts.map(d => [d.id, d]));
	const gone: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.isDirectory() || !DRAFT_ID.test(entry.name)) continue;
		const dir = join(root, entry.name);
		const draft = byId.get(entry.name);
		if (draft?.status === "pending" || draft?.status === "held") continue;
		const touched = statSync(dir).mtimeMs;
		const stamp = draft?.closedAt ?? (draft?.status === "sent" ? draft.sentAt : undefined);
		const at = stamp ? Date.parse(stamp) : Number.NaN;
		const closedAt = Number.isNaN(at) ? touched : at;
		if (draft ? now - closedAt <= keepDays * 86_400_000 : now - touched < DRAFT_FILES_NEW_MS) continue;
		rmSync(dir, { recursive: true, force: true });
		gone.push(entry.name);
	}
	return gone;
}

// Why a lane counts as ended for its open tasks, or undefined while it is live or restarting. A lane must be seen ended
// by two sweeps at least LANE_DEAD_MS apart (lane.json's mtime moves on every persist, so it cannot date the exit).
const endedSeen = new Map<string, number>();
function laneEndedReason(name: string, now = Date.now()): string | undefined {
	const lane = lanes.get(name);
	const ended = lane ? lane.status === "exited" && !lane.proc && !lane.quiet : !existsSync(join(paths.lanes, name, "lane.json"));
	if (!ended) {
		endedSeen.delete(name);
		return undefined;
	}
	const since = endedSeen.get(name) ?? now;
	endedSeen.set(name, since);
	if (now - since < LANE_DEAD_MS) return undefined;
	return lane ? `lane ${name} ended (status exited, seen ended since ${new Date(since).toISOString()})` : `lane ${name} no longer exists`;
}

export function runDataCleanup(now = Date.now()): string[] {
	const actions: string[] = [];
	const step = (what: string, fn: () => string | undefined) => {
		try {
			const r = fn();
			if (r) actions.push(r);
		} catch (e) {
			actions.push(`${what} failed: ${e instanceof Error ? e.message : e}`);
		}
	};
	const mb = (n: number) => `${(n / 1e6).toFixed(2)} MB`;
	for (const [file, max, keep] of [[paths.log, LOG_MAX_BYTES, LOG_KEEP_BYTES], [paths.inbox, EVENTS_MAX_BYTES, EVENTS_KEEP_BYTES], [paths.outbox, EVENTS_MAX_BYTES, EVENTS_KEEP_BYTES], [paths.corrections, CORRECTIONS_MAX_BYTES, CORRECTIONS_KEEP_BYTES]] as const)
		step(`rotate ${basename(file)}`, () => {
			const r = rotateFile(file, max, keep, now);
			return r && `rotated ${basename(file)} ${mb(r.before)} -> ${mb(r.after)} (head in ${basename(r.archive)})`;
		});
	step("hub.log archives", () => {
		const gone = pruneArchives(join(DATA_DIR, "archive"), basename(paths.log), HUB_LOG_ARCHIVE_DAYS, now);
		return gone.length ? `removed ${gone.length} hub.log archive(s) older than ${HUB_LOG_ARCHIVE_DAYS} days` : undefined;
	});
	step("corrections archives", () => {
		const gone = pruneArchives(join(DATA_DIR, "archive"), basename(paths.corrections), HUB_LOG_ARCHIVE_DAYS, now);
		return gone.length ? `removed ${gone.length} corrections archive(s) older than ${HUB_LOG_ARCHIVE_DAYS} days` : undefined;
	});
	step("uploads", () => {
		const gone = pruneUploads(UPLOADS, UPLOAD_KEEP_DAYS, now);
		return gone.length ? `removed upload folder(s) older than ${UPLOAD_KEEP_DAYS} days: ${gone.join(", ")}` : undefined;
	});
	for (const dir of sharedCleanupOff() ? [] : sessionDirs())
		step(`temp sessions in ${dir}`, () => {
			const r = pruneTempSessions(dir, TEMP_SESSION_IDLE_MS, now);
			return r.removed.length ? `removed ${r.removed.length} session folder(s) of deleted temp folders in ${dir} (${(r.kb / 1024).toFixed(1)} MB)` : undefined;
		});
	step("draft files", () => {
		if (!draftStoreIntact()) return undefined;
		const drafts = unlessUnreadable(() => listDrafts(), undefined, line => log(`data cleanup: draft files kept: ${line}`));
		const gone = drafts?.length ? pruneDraftFiles(DRAFT_FILES, drafts, DRAFT_FILES_KEEP_DAYS, now) : undefined;
		return gone?.length ? `removed ${gone.length} draft file folder(s) of drafts closed over ${DRAFT_FILES_KEEP_DAYS} days ago or not in the store: ${gone.join(", ")}` : undefined;
	});
	step("open tasks", () => {
		const closed = closeDeadLaneTasks(join(DATA_DIR, "state.json"), join(DATA_DIR, "tasks-closed.jsonl"), name => laneEndedReason(name, now), now);
		return closed.length ? `closed ${closed.length} open task(s) of ended lanes: ${closed.map(t => `${t.id} (${t.lane})`).join(", ")}` : undefined;
	});
	step("lane trash", () => purgeTrash(now));
	for (const a of actions) log(`data cleanup: ${a}`);
	if (actions.length) statusActivity("hub", `data cleanup: ${actions.join("; ")}`);
	return actions;
}

async function pruneDraftFilesAsync(root: string, drafts: readonly DraftFacts[], keepDays = DRAFT_FILES_KEEP_DAYS, now = Date.now()): Promise<string[]> {
	if (!existsSync(root)) return [];
	const byId = new Map(drafts.map(d => [d.id, d]));
	const gone: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.isDirectory() || !DRAFT_ID.test(entry.name)) continue;
		const dir = join(root, entry.name);
		const draft = byId.get(entry.name);
		if (draft?.status === "pending" || draft?.status === "held") continue;
		const touched = statSync(dir).mtimeMs;
		const stamp = draft?.closedAt ?? (draft?.status === "sent" ? draft.sentAt : undefined);
		const at = stamp ? Date.parse(stamp) : Number.NaN;
		const closedAt = Number.isNaN(at) ? touched : at;
		if (draft ? now - closedAt <= keepDays * 86_400_000 : now - touched < DRAFT_FILES_NEW_MS) continue;
		await rm(dir, { recursive: true, force: true });
		gone.push(entry.name);
	}
	return gone;
}

export async function runDataCleanupAsync(now = Date.now()): Promise<string[]> {
	const actions: string[] = [];
	const step = async (what: string, fn: () => Promise<string | undefined> | string | undefined) => {
		try {
			const r = await fn();
			if (r) actions.push(r);
		} catch (e) {
			actions.push(`${what} failed: ${e instanceof Error ? e.message : e}`);
		}
	};
	const mb = (n: number) => `${(n / 1e6).toFixed(2)} MB`;
	for (const [file, max, keep] of [[paths.log, LOG_MAX_BYTES, LOG_KEEP_BYTES], [paths.inbox, EVENTS_MAX_BYTES, EVENTS_KEEP_BYTES], [paths.outbox, EVENTS_MAX_BYTES, EVENTS_KEEP_BYTES], [paths.corrections, CORRECTIONS_MAX_BYTES, CORRECTIONS_KEEP_BYTES]] as const)
		await step(`rotate ${basename(file)}`, async () => {
			const r = await rotateFileAsync(file, max, keep, now);
			return r && `rotated ${basename(file)} ${mb(r.before)} -> ${mb(r.after)} (head in ${basename(r.archive)})`;
		});
	await step("hub.log archives", async () => {
		const gone = await pruneArchivesAsync(join(DATA_DIR, "archive"), basename(paths.log), HUB_LOG_ARCHIVE_DAYS, now);
		return gone.length ? `removed ${gone.length} hub.log archive(s) older than ${HUB_LOG_ARCHIVE_DAYS} days` : undefined;
	});
	await step("corrections archives", async () => {
		const gone = await pruneArchivesAsync(join(DATA_DIR, "archive"), basename(paths.corrections), HUB_LOG_ARCHIVE_DAYS, now);
		return gone.length ? `removed ${gone.length} corrections archive(s) older than ${HUB_LOG_ARCHIVE_DAYS} days` : undefined;
	});
	await step("uploads", async () => {
		const gone = await pruneUploadsAsync(UPLOADS, UPLOAD_KEEP_DAYS, now);
		return gone.length ? `removed upload folder(s) older than ${UPLOAD_KEEP_DAYS} days: ${gone.join(", ")}` : undefined;
	});
	for (const dir of sharedCleanupOff() ? [] : sessionDirs())
		await step(`temp sessions in ${dir}`, async () => {
			const r = await pruneTempSessionsAsync(dir, TEMP_SESSION_IDLE_MS, now);
			return r.removed.length ? `removed ${r.removed.length} session folder(s) of deleted temp folders in ${dir} (${(r.kb / 1024).toFixed(1)} MB)` : undefined;
		});
	await step("draft files", async () => {
		if (!draftStoreIntact()) return undefined;
		const drafts = unlessUnreadable(() => listDrafts(), undefined, line => log(`data cleanup: draft files kept: ${line}`));
		const gone = drafts?.length ? await pruneDraftFilesAsync(DRAFT_FILES, drafts, DRAFT_FILES_KEEP_DAYS, now) : undefined;
		return gone?.length ? `removed ${gone.length} draft file folder(s) of drafts closed over ${DRAFT_FILES_KEEP_DAYS} days ago or not in the store: ${gone.join(", ")}` : undefined;
	});
	await step("open tasks", () => {
		const closed = closeDeadLaneTasks(join(DATA_DIR, "state.json"), join(DATA_DIR, "tasks-closed.jsonl"), name => laneEndedReason(name, now), now);
		return closed.length ? `closed ${closed.length} open task(s) of ended lanes: ${closed.map(t => `${t.id} (${t.lane})`).join(", ")}` : undefined;
	});
	await step("lane trash", () => purgeTrash(now));
	for (const a of actions) log(`data cleanup: ${a}`);
	if (actions.length) statusActivity("hub", `data cleanup: ${actions.join("; ")}`);
	return actions;
}

export function startDataCleanup(): void {
	const run = () => {
		void runDataCleanupAsync().catch(e => log(`data cleanup failed: ${e}`));
		void sweepSnapshots();
		void sweepTempRepeating();
	};
	trackTimer("data cleanup", setTimeout(() => {
		run();
		trackTimer("data cleanup", setInterval(run, DATA_CLEANUP_EVERY_MS));
	}, DATA_CLEANUP_FIRST_MS));
}
