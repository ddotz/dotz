// A whole-suite `bun test`, or a run with a WebView test file, takes the machine-wide heavy test slot (hub/heavyslot.ts) before it starts,
// from the test preload, so a plain `bun test`, `bun test --parallel=4` or `bun run test` from any session waits its turn instead of
// fighting the other sessions' runs for CPU and the macOS daemons every WebView wakes. It waits, it does not refuse, and it waits for as
// long as a live run holds the slot: the only ways past a holder are the reclaim rules of heavyslot.ts (the holder died, or it is older
// than the max hold). While it waits it prints what holds the slot and the latest time it frees, once a minute. The slot is its own
// directory (heavy-suite, one slot): dotz_verify (hub/receipts.ts) takes up to cpus/4 slots of `heavy`, and one of those could not keep a
// suite under dotz_verify and a direct suite apart. A run that holds the slot longer than the max hold stops itself (see
// armDeadline), so a stuck or orphaned run does not sit on top of the next one. A run of a few plain files stays free. Only node builtins and heavyslot.ts, and it
// must run before the preload installs the fake clock.
// The preload does not run in the process that got the command line: a plain run loads it in that one process, a --parallel run loads
// it in each worker (BUN_TEST_WORKER_ID) and not in the coordinator, whose command line is read from the process table.
// A lane's repeat full runs are refused here too: the third in 6 hours in one worktree does not start and prints the files that failed and
// the one last pre-merge run (DOTZ_TEST_FINAL=1). Only a lane (DOTZ_LANE) is limited, so the gates (self-update, release, CI) never are, and
// a limit that breaks runs the tests.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { acquireHeavySlot, holderInfo, MAX_HOLD_MS, pidAlive } from "../heavyslot.ts";

// Flags whose value is the next argument (the others take --flag=value or none).
const VALUE_FLAGS = new Set(["-t", "--test-name-pattern", "--timeout", "--rerun-each", "--retry", "--seed", "--reporter", "--reporter-outfile", "--max-concurrency", "--path-ignore-patterns", "--shard", "--timings", "--changed", "--coverage-reporter", "--coverage-dir", "--bail", "--parallel-delay", "--preload", "-r", "--config", "-c"]);
export const FEW_FILES = 20;
const WINDOW_MS = 6 * 3_600_000;
const FREE_RUNS = 2;
const LAST_RESULT = ".dotz-last-test.xml"; // written by every run: bunfig.toml, [test.reporter]
// Time for the coordinator of a --parallel run to print the worker that crashed with the refusal, before a later worker stops the run.
const PRINT_MS = 300;

// One worktree's log of full runs: <DOTZ_DIR>/test-runs/<hash of its path>.log. Append-only lines, so parallel workers need no lock:
// "<ms> run <pid> [final]", "<ms> failed <file>", "<ms> refused <pid>".
export const runLogPath = (dotzDir: string, cwd: string): string => join(dotzDir, "test-runs", `${createHash("sha256").update(cwd).digest("hex").slice(0, 16)}.log`);
// A wait has no end of its own (the longest timer there is, 24 days): the holder's death or its max hold ends it. A caller whose own
// timeout is shorter kills the waiting run, which holds nothing; the progress line is what it saw.
const FOREVER_MS = 2 ** 31 - 1;
const NOTE_MS = 60_000;
// A WebView test file: its name, or (the ones outside the name) the Bun.WebView or fakeHub (hub/test-web.ts) call in its text.
const WEB_NAME = /-web\.test\.[cm]?[jt]sx?$/;
const WEB_USE = /Bun\.WebView|\bfakeHub\(/;
const usesWebView = (file: string): boolean => WEB_NAME.test(file) || (existsSync(file) && WEB_USE.test(readFileSync(file, "utf8")));

const PATTERN_FLAGS = new Set(["-t", "--test-name-pattern"]);
const TEST_FILE = /\.[cm]?[jt]sx?$/;

function namedFiles(words: string[]): string[] | undefined {
	const args = words.slice(1);
	if (args[0] !== "test" || args.includes("--test-worker")) return undefined;
	const named: string[] = [];
	for (let i = 1; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--") continue;
		if (a.startsWith("-")) {
			const isPattern = PATTERN_FLAGS.has(a) || a.startsWith("--test-name-pattern=") || a.startsWith("-t=");
			if (VALUE_FLAGS.has(a)) i++;
			if (isPattern) {
				while (i + 1 < args.length && !args[i + 1]!.startsWith("-") && !TEST_FILE.test(args[i + 1]!)) i++;
			}
			continue;
		}
		named.push(a);
	}
	return named;
}

export function isFullSuite(words: string[]): boolean {
	const named = namedFiles(words);
	return !!named && (named.length === 0 || named.length > FEW_FILES || named.some(n => !TEST_FILE.test(n)));
}

// "full" (the whole suite), "web" (a few files, one a WebView test: the WebView tests starve each other) or "free".
export const runKind = (words: string[]): "full" | "web" | "free" => (isFullSuite(words) ? "full" : namedFiles(words)?.some(usesWebView) ? "web" : "free");

// Every run that holds the slot stops itself after the max hold, so a stuck or orphaned run (its starter died) does not sit on top of the
// next one. A gate with a limit of its own states it in DOTZ_TEST_MAX_MS (the run then stops when the gate would kill it, never sooner:
// hub/selfupdate.ts defaultExec, hub/release-gate.ts, hub/update-gate-run.ts); CI (CI=true) has no slot to share and no deadline. The limit is
// decided once, when the run takes the slot, and kept in TEST_SLOT_HELD (the preload clears DOTZ_*, and a --isolate worker loads it again).
// A worker also stops the coordinator, whose death leaves a slot the next waiter reclaims at once. The deadline counts from when the run
// took the slot (the slot file), not from this load of the preload, and the timer is a real one: this runs before the fake clock.
const limitOf = (env: Record<string, string | undefined>): number => (env.CI === "true" ? 0 : Number(env.DOTZ_TEST_MAX_MS) || MAX_HOLD_MS);
function armDeadline(env: Record<string, string | undefined>, dir: string, run: number, worker: boolean, limit: number): void {
	if (!limit || env.TEST_SLOT_ARMED === String(process.pid)) return;
	env.TEST_SLOT_ARMED = String(process.pid);
	const at = holderInfo(dir)?.at ?? Date.now();
	setTimeout(() => {
		console.error(`[dotz] test run stopped: it held the heavy test slot for ${+(limit / 60_000).toFixed(1)} min, the limit. Run only the files that failed: bun test <files>`);
		if (worker && pidAlive(run)) process.kill(run, "SIGTERM");
		process.exit(1);
	}, Math.max(0, at + limit - Date.now())).unref();
}

// What the waiting run prints: the holder, how long it has held the slot, and the latest time the slot frees without a release.
function waitLine(dir: string, heldBy: string): string {
	const info = holderInfo(dir);
	const held = info ? `, ${Math.floor((Date.now() - info.at) / 60_000)} min so far; the slot frees by itself in ${Math.max(0, Math.ceil((info.at + MAX_HOLD_MS - Date.now()) / 60_000))} min at most` : "";
	return `[dotz] this test run has not started: a heavy test run holds the slot (${(info?.label ?? heldBy).slice(0, 80)}${held}); waiting for it`;
}

function runPs(args: string[]): string | undefined {
	try {
		return Bun.spawnSync(["/bin/ps", ...args], { timeout: 10_000 }).stdout.toString().trim();
	} catch (e) {
		// Sandboxed macOS environments block setuid /bin/ps with EPERM; fall back gracefully.
		if ((e as NodeJS.ErrnoException).code === "EPERM") return undefined;
		throw e;
	}
}

function commandLine(pid: number): string[] {
	const proc = `/proc/${pid}/cmdline`;
	if (existsSync(proc)) {
		try {
			const parts = readFileSync(proc, "utf8").split("\0").filter(Boolean);
			if (parts.length) return parts;
		} catch {
			// /proc entry unreadable or vanished: fall through to /bin/ps
		}
	}
	const out = runPs(["-o", "command=", "-p", String(pid)]);
	if (out === undefined) return pid === process.pid ? process.argv : [];
	return out ? out.split(/\s+/) : [];
}

// The pid and everything above it, read from one process table.
function ancestors(pid: number): number[] {
	const outText = runPs(["-axo", "pid=,ppid="]);
	if (!outText) return [pid];
	const parent = new Map(outText.split("\n").map(l => l.trim().split(/\s+/).map(Number) as [number, number]));
	const out: number[] = [];
	for (let p = pid; p > 1 && out.length < 32; p = parent.get(p) ?? 0) out.push(p);
	return out;
}

const readLog = (log: string): string[][] => {
	try {
		return readFileSync(log, "utf8").split("\n").filter(Boolean).map(l => l.split(" "));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw e;
	}
};

function append(log: string, lines: string[]): void {
	mkdirSync(dirname(log), { recursive: true });
	appendFileSync(log, lines.map(l => `${Date.now()} ${l}\n`).join(""));
}

// The last result is overwritten by every run, a passing rerun of one file included, so what it failed goes into the log first.
function noteFailures(log: string): void {
	let xml: string;
	try {
		xml = readFileSync(LAST_RESULT, "utf8");
	} catch {
		return; // no run here yet
	}
	const failed = [...xml.matchAll(/<testsuite name="[^"]*" file="([^"]*)"[^>]* failures="[1-9]/g)].map(m => `failed ${m[1]}`);
	if (failed.length) append(log, failed);
}

function refusal(runs: number, failed: string[], finalUsed: boolean): string {
	const shown = failed.slice(0, FEW_FILES);
	return [
		`[dotz] full test run refused: this worktree already ran the whole suite ${runs} times in the last ${WINDOW_MS / 3_600_000} hours.`,
		shown.length ? `Run only what failed since the last full run: bun test ${shown.join(" ")}${failed.length > shown.length ? ` (first ${shown.length} of ${failed.length})` : ""}` : "No failed file is recorded since the last full run.",
		"A failure unrelated to this branch that passes alone is reported, not chased.",
		finalUsed ? "The one last pre-merge run of this window is already used: report what still fails." : "The one last run right before merge: DOTZ_TEST_FINAL=1 bun run test",
	].join("\n");
}

function refuse(message: string, log: string, run: number, worker: boolean): never {
	if (worker) {
		// A worker that exits only crashes its file and the coordinator starts the next, so every file of the suite would cost a worker and
		// print this. The first crash prints it (a coordinator that is stopped drops what its running workers said); the next worker stops the run.
		if (readLog(log).some(l => l[1] === "refused" && l[2] === String(run) && Date.now() - Number(l[0]) < 60_000)) {
			Bun.sleepSync(PRINT_MS);
			process.kill(run, "SIGTERM");
			process.exit(2);
		}
		console.error(message);
		append(log, [`refused ${run}`]);
		process.exit(2);
	}
	console.error(message);
	process.exit(2);
}

// Refuses the run, or returns what to log for it once it holds the slot.
function checkRepeatRun(env: Record<string, string | undefined>, log: string, run: number, worker: boolean): string {
	const lines = readLog(log);
	const earlier = lines.filter(l => l[1] === "run" && l[2] !== String(run) && Date.now() - Number(l[0]) < WINDOW_MS);
	const runs = new Set(earlier.map(l => l[2])).size;
	if (runs < FREE_RUNS) return `run ${run}`;
	const finalUsed = earlier.some(l => l[3] === "final");
	if (env.DOTZ_TEST_FINAL && !finalUsed) return `run ${run} final`;
	const since = lines.slice(lines.findLastIndex(l => l[1] === "run") + 1);
	refuse(refusal(runs, [...new Set(since.filter(l => l[1] === "failed").map(l => l.slice(2).join(" ")))], finalUsed), log, run, worker);
}

function failOpen<T>(fallback: T, step: () => T): T {
	try {
		return step();
	} catch (e) {
		console.error(`[dotz] repeat-run limit skipped: ${e}`);
		return fallback;
	}
}

// Takes the slot for a whole-suite run or a run with a WebView test file. The run is one holder, named by the pid of the process that was
// started (the coordinator for the workers of a --parallel run), so every worker of that run counts as the holder and a killed run leaves a
// slot the next waiter reclaims. A test run that a holder's test starts goes on at once: waiting for it would wait for itself.
export async function takeSuiteSlot(env: Record<string, string | undefined>): Promise<void> {
	const worker = env.BUN_TEST_WORKER_ID !== undefined;
	const run = worker ? process.ppid : process.pid;
	const decided = env.TEST_SLOT_DECISION?.split(":");
	const dotzDir = env.DOTZ_DIR ?? join(homedir(), ".dotz");
	const dir = join(dotzDir, "heavy-suite");
	const slotKey = createHash("sha256").update(`${dotzDir}\0${env.DOTZ_LANE ?? ""}\0${env.DOTZ_TEST_FINAL ?? ""}\0${env.DOTZ_TEST_TIER_CONTINUE ?? ""}`).digest("hex").slice(0, 12);
	const cacheFile = join(tmpdir(), "dotz-test-runs", `${run}-slot-${slotKey}.json`);
	if (decided?.[0] !== String(run) && existsSync(cacheFile)) {
		const cached = failOpen<{ kind?: string; heldLimit?: number } | undefined>(undefined, () => JSON.parse(readFileSync(cacheFile, "utf8")));
		if (cached?.kind === "free") {
			env.TEST_SLOT_DECISION = `${run}:free`;
			return;
		}
		if (cached?.kind === "held" && typeof cached.heldLimit === "number") {
			env.TEST_SLOT_DECISION = `${run}:free`;
			env.TEST_SLOT_HELD = `${run}:${cached.heldLimit}`;
			return armDeadline(env, dir, run, worker, cached.heldLimit);
		}
	}
	const saveCache = (value: { kind: "free" } | { kind: "held"; heldLimit: number }) =>
		failOpen(undefined, () => {
			mkdirSync(dirname(cacheFile), { recursive: true });
			writeFileSync(cacheFile, JSON.stringify(value));
		});
	const log = env.DOTZ_LANE ? runLogPath(dotzDir, process.cwd()) : undefined;
	let cmd: string[] | undefined;
	const getCmd = () => (cmd ??= commandLine(run));
	if (decided?.[0] !== String(run)) {
		env.TEST_SLOT_DECISION = `${run}:${runKind(getCmd())}`;
		if (log) failOpen(undefined, () => noteFailures(log));
	}
	const kind = env.TEST_SLOT_DECISION!.split(":")[1];
	const [heldRun, heldLimit] = (env.TEST_SLOT_HELD ?? "").split(":");
	if (heldRun === String(run)) return armDeadline(env, dir, run, worker, Number(heldLimit));
	if (kind === "free") {
		saveCache({ kind: "free" });
		return;
	}
	const entry = log && kind === "full" && !env.DOTZ_TEST_TIER_CONTINUE ? failOpen(undefined, () => checkRepeatRun(env, log, run, worker)) : undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	const slot = await acquireHeavySlot({
		dir,
		label: `${process.cwd()}: ${getCmd().join(" ")}`.slice(0, 120),
		slots: 1,
		timeoutMs: FOREVER_MS,
		pid: run,
		family: ancestors(run),
		onWait: heldBy => {
			console.error(waitLine(dir, heldBy));
			ticker = setInterval(() => console.error(waitLine(dir, heldBy)), NOTE_MS);
		},
	}).finally(() => clearInterval(ticker));
	if (slot.aborted || slot.timedOut) {
		slot.release();
		console.error(`[dotz] ${slot.note ?? "heavy test slot unavailable"}`);
		process.exit(124);
	}
	env.TEST_SLOT_DECISION = `${run}:free`;
	const limit = limitOf(env);
	env.TEST_SLOT_HELD = `${run}:${limit}`;
	saveCache({ kind: "held", heldLimit: limit });
	armDeadline(env, dir, run, worker, limit);
	if (log && entry) failOpen(undefined, () => append(log, [entry]));
	if (slot.note) console.error(`[dotz] ${slot.note}`);
	if (!worker) process.on("exit", slot.release);
}
