// Data cleanup (eval 2026-10-20 L3/C1). Pure pieces the hourly sweep in hygiene.ts runs:
// - rotateFile: an append-only log past its limit keeps its recent whole lines live (readers tail it: history, answered
//   ids, the nightly reflection) and moves the older part to <dir>/archive/<name>.<utc stamp>.gz; nothing is dropped.
// - pruneArchives / pruneUploads: archives and upload day folders past their retention.
// - pruneTempSessions: OmO/omp session folders of throwaway folders nothing touched for a while: a mkdtemp folder under
//   /var/folders (gateway checks, probes, tests; only programs make those), or a /tmp folder that no longer exists (owner
//   work can live in /tmp, so an existing one is kept). A real project's sessions are never looked at.
// - removeSessionsFor: the session folders of one throwaway cwd, for a probe that is done with it.
// - closeDeadLaneTasks: state.json open tasks waiting on an ended lane are moved to a history file with the reason.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzip, gzipSync } from "node:zlib";
import { writeAtomic } from "./config.ts";
import { isLimitWait, withoutLimitWait } from "./limitwait.ts";
import { TEMP_PATH } from "./live-guard.ts";
import { ompSessionsDir } from "./omp-dirs.ts";

const gzipAsync = promisify(gzip);

const DAY = 86_400_000;
const MKDTEMP_CWD = /^\/(private\/)?var\/folders\//;
// A mkdtemp folder's sessions are a script's or a probe's, never resumed: gone after an idle hour, not a day.
export const MKDTEMP_IDLE_MS = 3600_000;

export const sessionDirs = (): string[] => [
	join(process.env.OMO_CODING_AGENT_DIR ?? process.env.PI_AGENT_DIR ?? join(homedir(), ".omo", "agent"), "sessions"),
	ompSessionsDir(),
];

const stamp = (now: number) => new Date(now).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

export function rotateFile(file: string, maxBytes: number, keepBytes: number, now = Date.now()): { before: number; after: number; archive: string } | undefined {
	if (!existsSync(file) || statSync(file).size <= maxBytes) return undefined;
	const buf = readFileSync(file);
	const nl = buf.indexOf(10, Math.max(0, buf.length - keepBytes) - 1);
	const cut = nl < 0 ? buf.length : nl + 1;
	const dir = join(dirname(file), "archive");
	mkdirSync(dir, { recursive: true });
	let archive = join(dir, `${basename(file)}.${stamp(now)}.gz`);
	for (let n = 1; existsSync(archive); n++) archive = join(dir, `${basename(file)}.${stamp(now)}-${n}.gz`);
	writeAtomic(archive, gzipSync(buf.subarray(0, cut)));
	writeAtomic(file, buf.subarray(cut).toString("utf8"));
	return { before: buf.length, after: buf.length - cut, archive };
}

export async function rotateFileAsync(file: string, maxBytes: number, keepBytes: number, now = Date.now()): Promise<{ before: number; after: number; archive: string } | undefined> {
	if (!existsSync(file) || statSync(file).size <= maxBytes) return undefined;
	const buf = await readFile(file);
	const nl = buf.indexOf(10, Math.max(0, buf.length - keepBytes) - 1);
	const cut = nl < 0 ? buf.length : nl + 1;
	const dir = join(dirname(file), "archive");
	await mkdir(dir, { recursive: true });
	let archive = join(dir, `${basename(file)}.${stamp(now)}.gz`);
	for (let n = 1; existsSync(archive); n++) archive = join(dir, `${basename(file)}.${stamp(now)}-${n}.gz`);
	writeAtomic(archive, await gzipAsync(buf.subarray(0, cut)));
	writeAtomic(file, buf.subarray(cut).toString("utf8"));
	return { before: buf.length, after: buf.length - cut, archive };
}

export function pruneArchives(dir: string, prefix: string, keepDays: number, now = Date.now()): string[] {
	if (!existsSync(dir)) return [];
	const gone: string[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.startsWith(`${prefix}.`) || !name.endsWith(".gz")) continue;
		if (now - statSync(join(dir, name)).mtimeMs < keepDays * DAY) continue;
		rmSync(join(dir, name), { force: true });
		gone.push(name);
	}
	return gone;
}

export async function pruneArchivesAsync(dir: string, prefix: string, keepDays: number, now = Date.now()): Promise<string[]> {
	if (!existsSync(dir)) return [];
	const gone: string[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.startsWith(`${prefix}.`) || !name.endsWith(".gz")) continue;
		if (now - statSync(join(dir, name)).mtimeMs < keepDays * DAY) continue;
		await rm(join(dir, name), { force: true });
		gone.push(name);
	}
	return gone;
}

export function pruneUploads(dir: string, keepDays: number, now = Date.now()): string[] {
	if (!existsSync(dir)) return [];
	const gone: string[] = [];
	for (const name of readdirSync(dir).sort()) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) continue;
		if (Date.parse(`${name}T00:00:00+09:00`) + DAY > now - keepDays * DAY) continue;
		rmSync(join(dir, name), { recursive: true, force: true });
		gone.push(name);
	}
	return gone;
}

export async function pruneUploadsAsync(dir: string, keepDays: number, now = Date.now()): Promise<string[]> {
	if (!existsSync(dir)) return [];
	const gone: string[] = [];
	for (const name of readdirSync(dir).sort()) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) continue;
		if (Date.parse(`${name}T00:00:00+09:00`) + DAY > now - keepDays * DAY) continue;
		await rm(join(dir, name), { recursive: true, force: true });
		gone.push(name);
	}
	return gone;
}

function cwdInFirstThreeLines(head: string): string | undefined {
	for (const line of head.split("\n", 3)) {
		try {
			const cwd = JSON.parse(line).cwd;
			if (typeof cwd === "string") return cwd;
		} catch {
			continue;
		}
	}
	return undefined;
}

function sessionCwd(dir: string): string | undefined {
	const first = readdirSync(dir).find(n => n.endsWith(".jsonl"));
	if (!first) return undefined;
	const fd = openSync(join(dir, first), "r");
	try {
		const buf = Buffer.alloc(4096);
		return cwdInFirstThreeLines(buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8"));
	} finally {
		closeSync(fd);
	}
}

function newestMtime(dir: string): number {
	let t = statSync(dir).mtimeMs;
	for (const name of readdirSync(dir)) t = Math.max(t, statSync(join(dir, name)).mtimeMs);
	return t;
}

function dirBytesSync(path: string): number {
	let total = 0;
	try {
		const st = statSync(path);
		if (!st.isDirectory()) return st.size;
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			const child = join(path, entry.name);
			total += entry.isDirectory() ? dirBytesSync(child) : statSync(child).size;
		}
	} catch {
		return total;
	}
	return total;
}

async function sizeKbAsync(path: string): Promise<number> {
	try {
		const proc = Bun.spawn(["du", "-sk", path], { stdout: "pipe", stderr: "ignore", timeout: 60_000, killSignal: "SIGKILL" });
		const out = await new Response(proc.stdout).text();
		await proc.exited;
		return Number(out.split("\t")[0]) || 0;
	} catch {
		return Math.ceil(dirBytesSync(path) / 1024);
	}
}

export function pruneTempSessions(sessionsDir: string, minIdleMs: number, now = Date.now()): { removed: string[]; kb: number } {
	const removed: string[] = [];
	let kb = 0;
	if (!existsSync(sessionsDir)) return { removed, kb };
	for (const name of readdirSync(sessionsDir).sort()) {
		const dir = join(sessionsDir, name);
		if (!statSync(dir).isDirectory()) continue;
		const cwd = sessionCwd(dir);
		if (!cwd || !TEMP_PATH.test(cwd) || (!MKDTEMP_CWD.test(cwd) && existsSync(cwd))) continue;
		if (now - newestMtime(dir) < (MKDTEMP_CWD.test(cwd) ? Math.min(minIdleMs, MKDTEMP_IDLE_MS) : minIdleMs)) continue;
		const size = Math.ceil(dirBytesSync(dir) / 1024);
		rmSync(dir, { recursive: true, force: true });
		removed.push(name);
		kb += size;
	}
	return { removed, kb };
}

export async function pruneTempSessionsAsync(sessionsDir: string, minIdleMs: number, now = Date.now()): Promise<{ removed: string[]; kb: number }> {
	const removed: string[] = [];
	let kb = 0;
	if (!existsSync(sessionsDir)) return { removed, kb };
	for (const name of readdirSync(sessionsDir).sort()) {
		const dir = join(sessionsDir, name);
		if (!statSync(dir).isDirectory()) continue;
		const cwd = sessionCwd(dir);
		if (!cwd || !TEMP_PATH.test(cwd) || (!MKDTEMP_CWD.test(cwd) && existsSync(cwd))) continue;
		if (now - newestMtime(dir) < (MKDTEMP_CWD.test(cwd) ? Math.min(minIdleMs, MKDTEMP_IDLE_MS) : minIdleMs)) continue;
		const size = await sizeKbAsync(dir);
		await rm(dir, { recursive: true, force: true });
		removed.push(name);
		kb += size;
	}
	return { removed, kb };
}

/** The session folders of one working directory: those whose files' header names `cwd`. The folder records the resolved path (/private/var/...) where mkdtemp returns /var/..., so every spelling matches. */
export function sessionFolders(cwd: string, dirs: readonly string[] = sessionDirs()): string[] {
	const real = existsSync(cwd) ? realpathSync(cwd) : cwd;
	const want = new Set([cwd, real, cwd.replace(/^\/private\//, "/"), `/private${cwd}`]);
	return dirs.flatMap(sd => {
		if (!existsSync(sd)) return [];
		return readdirSync(sd).map(name => join(sd, name)).filter(dir => statSync(dir).isDirectory() && want.has(sessionCwd(dir) ?? ""));
	});
}

export function removeSessionsFor(cwd: string, dirs = sessionDirs()): string[] {
	const folders = sessionFolders(cwd, dirs);
	for (const dir of folders) rmSync(dir, { recursive: true, force: true });
	return folders.map(dir => basename(dir));
}

type OpenTask = { id?: string; lane?: unknown; [key: string]: unknown };

// A task that waits for the owner (an answer, a choice, an approval, a needs-you question) stays open when its lane ends:
// only the owner closes it (2026-10-20 18:57: the hourly cleanup closed gateway-ui-m3, whose next step was the owner's
// pick of 5 ideas). Read from its words; a false match only keeps a task open.
const OWNER_WAIT_RE = /needs[- ]?you|\[ask\]|\bquestion\b|\bapprov|owner'?s? (?:answer|reply|choice|pick|decision|ok)|(?:wait|waiting|waits) (?:for|on) (?:the )?owner|형\s*(?:의\s*)?(?:답|대답|선택|결정|승인|확인|오케이|ok)|형이\s*(?:고르|정하|답하|승인|선택|확인)|(?:승인|답|선택|결정)\s*(?:대기|기다)/i;
export function waitsForOwner(task: OpenTask): boolean {
	return [task.next, task.what].some(v => typeof v === "string" && OWNER_WAIT_RE.test(v));
}

// A task deferred to the usage-limit reset (hub/limitwait.ts) waits for a lane that has not started yet, so it stays while its
// resume_at is recent; once that is LIMIT_WAIT_STALE_MS past, the wait fields go and it is an ordinary task again.
export const LIMIT_WAIT_STALE_MS = 12 * 3600_000;

// isDead returns the reason a lane counts as ended, or undefined while it may still come back.
export function closeDeadLaneTasks(stateFile: string, historyFile: string, isDead: (lane: string) => string | undefined, now = Date.now()): OpenTask[] {
	if (!existsSync(stateFile)) return [];
	const state = JSON.parse(readFileSync(stateFile, "utf8"));
	if (!Array.isArray(state?.open_tasks)) return [];
	const keep: OpenTask[] = [];
	const closed: OpenTask[] = [];
	let stale = 0;
	for (const listed of state.open_tasks as OpenTask[]) {
		let task = listed;
		if (task && isLimitWait(task)) {
			if (Date.parse(String(task.resume_at)) > now - LIMIT_WAIT_STALE_MS) {
				keep.push(task);
				continue;
			}
			task = withoutLimitWait(task) as OpenTask;
			stale++;
		}
		const reason = typeof task?.lane === "string" ? isDead(task.lane) : undefined;
		if (!reason || waitsForOwner(task)) {
			keep.push(task);
			continue;
		}
		closed.push(task);
		appendFileSync(historyFile, `${JSON.stringify({ ...task, closed_at: new Date(now).toISOString(), closed_reason: reason })}\n`);
	}
	if (closed.length || stale) writeAtomic(stateFile, `${JSON.stringify({ ...state, open_tasks: keep }, null, 2)}\n`);
	return closed;
}
