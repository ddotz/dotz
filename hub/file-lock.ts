// OmO's file lock, as proper-lockfile writes it: the lock is the directory `<file>.lock`; one older than 30 s (mtime) is stale and
// taken over, and a caller waits at most 1 s (synchronously) before giving up. Used where dotz edits OmO's auth.json
// (omo-pin.ts, accounts-providers.ts). Only node:fs, so any layer can load it.
import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const LOCK_STALE_MS = 30_000;
const LOCK_BUDGET_MS = 1_000;
const heldInProcess = new Set<string>();
const errno = (e: unknown) => (e as NodeJS.ErrnoException).code;

function ageOf(path: string): number | undefined {
	try {
		return Date.now() - statSync(path).mtimeMs;
	} catch (e) {
		if (errno(e) === "ENOENT") return undefined;
		throw e;
	}
}

function unlinkIfPresent(path: string): void {
	try {
		unlinkSync(path);
	} catch (e) {
		if (errno(e) !== "ENOENT") throw e;
	}
}

function removeDir(path: string): void {
	try {
		rmdirSync(path);
	} catch (e) {
		if (errno(e) !== "ENOENT") throw e;
	}
}

function clearLockDir(dir: string): void {
	unlinkIfPresent(join(dir, "pid"));
	unlinkIfPresent(join(dir, "pid.tmp"));
	removeDir(dir);
}

function writeHolderPid(dir: string): void {
	try {
		const tmp = join(dir, "pid.tmp");
		writeFileSync(tmp, `${process.pid}\n`);
		renameSync(tmp, join(dir, "pid"));
	} catch {
		// Lock dir vanished or read-only fs; mtime fallback still applies.
	}
}

function readHolderPid(dir: string): number | undefined {
	try {
		const n = Number.parseInt(readFileSync(join(dir, "pid"), "utf8").trim(), 10);
		return Number.isInteger(n) && n > 0 ? n : undefined;
	} catch {
		// Missing pid file (e.g. external proper-lockfile or mid-create) falls back to mtime age.
		return undefined;
	}
}

function holderDead(dir: string): boolean {
	const pid = readHolderPid(dir);
	if (pid === undefined) return false;
	if (pid === process.pid) return !heldInProcess.has(dir);
	try {
		process.kill(pid, 0);
		return false;
	} catch (e) {
		return errno(e) === "ESRCH";
	}
}

function removeStaleUnderGuard(dir: string): boolean {
	const guard = `${dir}.takeover`;
	try {
		mkdirSync(guard);
	} catch (e) {
		if (errno(e) !== "EEXIST") throw e;
		if ((ageOf(guard) ?? 0) > LOCK_STALE_MS || holderDead(guard)) clearLockDir(guard);
		return false;
	}
	writeHolderPid(guard);
	try {
		const age = ageOf(dir);
		if (age === undefined) return true;
		if (age <= LOCK_STALE_MS && !holderDead(dir)) return false;
		clearLockDir(dir);
		return true;
	} finally {
		clearLockDir(guard);
	}
}

/** How long a caller waits for the lock and what the error names when it gives up (`<what> 파일이 ...ms 동안 잠겨 있어요`). */
export type LockOpts = { budgetMs?: number; what?: string };

/**
 * Takes the lock on `file` and returns the function that releases it. A stale or dead-holder lock is removed only while holding
 * `<file>.lock.takeover` and after its age / holder PID is checked again inside that guard, so two waiters never both remove it.
 */
export function lock(file: string, { budgetMs = LOCK_BUDGET_MS, what = "OmO의 계정" }: LockOpts = {}): () => void {
	const dir = `${file}.lock`;
	const started = Date.now();
	for (let attempt = 0; ; attempt++) {
		try {
			mkdirSync(dir);
			heldInProcess.add(dir);
			writeHolderPid(dir);
			let released = false;
			return () => {
				if (released) return;
				released = true;
				heldInProcess.delete(dir);
				try {
					const pid = readHolderPid(dir);
					if (pid !== undefined && pid !== process.pid) return;
					clearLockDir(dir);
				} catch {
					// Lock dir was already cleaned up externally.
				}
			};
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
		}
		const age = ageOf(dir);
		if (age === undefined || ((age > LOCK_STALE_MS || holderDead(dir)) && removeStaleUnderGuard(dir))) continue;
		const waited = Date.now() - started;
		if (waited >= budgetMs) throw new Error(`${what} 파일이 ${waited}ms 동안 잠겨 있어요 (${dir})`);
		Bun.sleepSync(Math.min(10 * 2 ** attempt, 250, budgetMs - waited));
	}
}

/** Runs `fn` holding the cross-process lock on `file` (its directory is made first), and releases it however `fn` ends. */
export function withLock<T>(file: string, what: string, fn: () => T): T {
	mkdirSync(dirname(file), { recursive: true });
	const release = lock(file, { budgetMs: 10_000, what });
	try {
		return fn();
	} finally {
		release();
	}
}
