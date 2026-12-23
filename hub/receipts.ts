// Verification receipts: a command that already passed on exactly this checkout is not run again. The key binds the
// command to the working directory, HEAD, the uncommitted state and the env vars that matter, so any edit or commit is
// a new key. Only node builtins: extension/index.ts imports this and must not load hub/config.ts. CLI:
//   bun hub/receipts.ts --cwd <dir> [--env A,B] -- <command>
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { gitText as git } from "./git.ts";
import { acquireHeavySlot } from "./heavyslot.ts";

const TAIL_BYTES = 4096;
// whole: a Done-when stdout~"regex" reads all the output (`git log` puts its match near the start). Past this many bytes per
// stream, the first and the last half are kept, so a runaway log cannot grow memory without bound.
const WHOLE_BYTES = 4 * 1024 * 1024;
// A pass is reused only this long: long enough for a lane's check and the orchestrator's re-run of it, short enough that
// state outside the checkout (a service, a remote) cannot hide behind an old receipt for days.
const REUSE_MS = 6 * 3600_000;
const KEEP_MS = 24 * 3600_000;
const RUN_TIMEOUT_MS = 15 * 60_000;

// cut: bytes kept and bytes the command printed, both streams together, when some output was left out.
type Cut = { keptBytes: number; totalBytes: number };
// whole: the output was kept whole (up to WHOLE_BYTES per stream) rather than as a tail.
type Receipt = { key: string; command: string; cwd: string; head: string; exitCode: number; stdout: string; stderr: string; ranAt: number; durationMs: number; whole?: boolean; cut?: Cut };
type ReceiptResult = Receipt & { reused: boolean; slotNote?: string };
// signal: the owner's stop reaches the tool call as an abort; the run and the wait for a slot end with it.
// whole: the caller matches a pattern against the output, so a stored tail cannot answer it.
type ReceiptRequest = { command: string; argv?: string[]; cwd: string; env?: string[]; dir?: string; signal?: AbortSignal; whole?: boolean; slotTimeoutMs?: number };

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

// Untracked files show up in `git status` by name only, so their content is hashed too: editing one must change the key.
// Outside git, or when any git call fails, the content is unknown and nothing is reused (cacheable false).
function worktreeState(cwd: string): { head: string; tree: string; cacheable: boolean } {
	const head = git(cwd, ["rev-parse", "HEAD"])?.trim();
	if (!head) return { head: "no-git", tree: "", cacheable: false };
	const untracked = git(cwd, ["ls-files", "-o", "--exclude-standard", "-z"])?.split("\0").filter(Boolean);
	const hashes = untracked?.length ? git(cwd, ["hash-object", "--stdin-paths"], untracked.join("\n") + "\n") : "";
	const status = git(cwd, ["status", "--porcelain"]);
	const diff = git(cwd, ["diff", "HEAD"]);
	const parts = [status, diff, hashes];
	return { head, tree: sha256(parts.join("\0")), cacheable: untracked !== undefined && parts.every(p => p !== undefined) };
}

function receiptKey(command: string, cwd: string, env: string[] = [], argv?: string[]): { key: string; cwd: string; head: string; cacheable: boolean } {
	const real = realpathSync(resolve(cwd));
	const { head, tree, cacheable } = worktreeState(real);
	const vars = Object.fromEntries([...env].sort().map(name => [name, process.env[name] ?? null]));
	return { key: sha256(JSON.stringify({ command, ...(argv ? { argv } : {}), cwd: real, head, tree, env: vars })), cwd: real, head, cacheable };
}

function load(file: string, key: string): Receipt | undefined {
	try {
		const r = JSON.parse(readFileSync(file, "utf8")) as Receipt;
		return r.key === key && Number.isInteger(r.exitCode) && Date.now() - r.ranAt < REUSE_MS ? r : undefined;
	} catch {
		return undefined;
	}
}

// ranAt, not file mtime: it is what the receipt itself claims, and it follows the same clock the caller sees.
function prune(dir: string): void {
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const file = join(dir, name);
		let ranAt = 0;
		try {
			ranAt = JSON.parse(readFileSync(file, "utf8")).ranAt;
		} catch {}
		if (!(Date.now() - ranAt < KEEP_MS)) rmSync(file, { force: true });
	}
}

// Keeps the first headCap bytes and a rolling last tailCap bytes of a stream. Chunks are dropped from the front of the tail
// list instead of re-concatenating the window on every chunk, so a chatty run costs no more than one copy of each chunk.
function capture(headCap: number, tailCap: number) {
	const head: Buffer[] = [];
	const tail: Buffer[] = [];
	let headLen = 0;
	let tailLen = 0;
	let total = 0;
	return {
		add(chunk: Buffer): void {
			total += chunk.length;
			if (headLen < headCap) {
				const take = chunk.subarray(0, headCap - headLen);
				head.push(take);
				headLen += take.length;
				chunk = chunk.subarray(take.length);
			}
			if (!chunk.length) return;
			tail.push(chunk);
			tailLen += chunk.length;
			while (tail.length > 1 && tailLen - tail[0]!.length >= tailCap) tailLen -= tail.shift()!.length;
		},
		done(): { text: string; kept: number; total: number } {
			const end = Buffer.concat(tail).subarray(-tailCap);
			const kept = headLen + end.length;
			// A line break marks the gap, so a pattern cannot match across the left-out middle.
			const gap = kept < total && headLen ? "\n" : "";
			return { text: Buffer.concat(head).toString() + gap + end.toString(), kept, total };
		},
	};
}

type RunResult = { exitCode: number; stdout: string; stderr: string; cut?: Cut; aborted?: boolean };

function run(command: string, cwd: string, whole: boolean, signal?: AbortSignal, argv?: string[]): Promise<RunResult> {
	const { promise, resolve: done } = Promise.withResolvers<RunResult>();
	// Own process group, so a hung check is killed with everything it started.
	const child = argv?.length
		? spawn(argv[0]!, argv.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true, timeout: RUN_TIMEOUT_MS + 5_000 })
		: spawn("bash", ["-lc", command], { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true, timeout: RUN_TIMEOUT_MS + 5_000 });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			process.kill(-child.pid!, "SIGKILL");
		} catch {}
	}, RUN_TIMEOUT_MS);
	// Without a pattern to match, only the tail is kept while streaming: a chatty test run must not grow memory.
	const streams = [0, 1].map(() => (whole ? capture(WHOLE_BYTES / 2, WHOLE_BYTES / 2) : capture(0, TAIL_BYTES)));
	child.stdout.on("data", (chunk: Buffer) => streams[0]!.add(chunk));
	child.stderr.on("data", (chunk: Buffer) => streams[1]!.add(chunk));
	let aborted = false;
	const onAbort = () => {
		aborted = true;
		try {
			process.kill(-child.pid!, "SIGKILL");
		} catch {}
	};
	if (signal?.aborted) onAbort();
	else signal?.addEventListener("abort", onAbort, { once: true });
	const finish = (exitCode: number, extra = "") => {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		const [out, err] = [streams[0]!.done(), streams[1]!.done()];
		const kept = out.kept + err.kept;
		const total = out.total + err.total;
		done({ exitCode, stdout: out.text, stderr: err.text + extra, ...(kept < total ? { cut: { keptBytes: kept, totalBytes: total } } : {}), ...(aborted ? { aborted } : {}) });
	};
	child.on("error", e => finish(127, String(e)));
	child.on("close", (code, sig) => finish(code ?? (sig ? 128 : 1), timedOut ? `timed out after ${RUN_TIMEOUT_MS / 60_000} min` : aborted ? "stopped by the owner" : sig ? `killed by ${sig}` : ""));
	return promise;
}

export async function runWithReceipt(req: ReceiptRequest): Promise<ReceiptResult> {
	const { key, cwd, head, cacheable } = receiptKey(req.command, req.cwd, req.env, req.argv);
	const base = req.dir ?? process.env.DOTZ_DIR ?? join(homedir(), ".dotz");
	const dir = join(base, "receipts");
	const file = join(dir, `${key}.json`);
	// A failure is never cached as truth: only a recent stored pass on a known checkout state is reused.
	const stored = cacheable ? load(file, key) : undefined;
	// A pattern is never answered from a stored tail: such a receipt is run again, whole this time.
	if (stored?.exitCode === 0 && (!req.whole || stored.whole)) return { ...stored, ...(req.whole ? {} : { stdout: tailOf(stored.stdout), stderr: tailOf(stored.stderr) }), reused: true };
	// Only a real run takes the machine-wide slot (hub/heavyslot.ts); a reused receipt costs nothing.
	const stopped = (): ReceiptResult => ({ key, command: req.command, cwd, head, exitCode: 130, stdout: "", stderr: "stopped by the owner", ranAt: Date.now(), durationMs: 0, reused: false });
	if (req.signal?.aborted) return stopped();
	// A stop while waiting for the slot ends the wait now.
	const slot = await acquireHeavySlot({ dir: join(base, "heavy"), label: `${cwd}: ${req.command}`, signal: req.signal, ...(req.slotTimeoutMs !== undefined ? { timeoutMs: req.slotTimeoutMs } : {}) });
	if (slot.aborted || req.signal?.aborted) {
		slot.release();
		return stopped();
	}
	if (slot.timedOut) {
		slot.release();
		return { key, command: req.command, cwd, head, exitCode: 124, stdout: "", stderr: slot.note ?? "heavy slot wait timed out", ranAt: Date.now(), durationMs: 0, reused: false, slotNote: slot.note };
	}
	const started = performance.now();
	const { aborted, ...out } = await run(req.command, cwd, req.whole === true, req.signal, req.argv).finally(slot.release);
	const receipt: Receipt = { key, command: req.command, cwd, head, ...out, ...(req.whole ? { whole: true } : {}), ranAt: Date.now(), durationMs: Math.round(performance.now() - started) };
	if (aborted) return { ...receipt, reused: false };
	if (!cacheable) return { ...receipt, reused: false, slotNote: slot.note };
	mkdirSync(dir, { recursive: true });
	const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
	writeFileSync(tmp, JSON.stringify(receipt));
	renameSync(tmp, file);
	prune(dir);
	return { ...receipt, reused: false, slotNote: slot.note };
}

// A receipt stored whole, reused by a caller that shows the output: the same tail a fresh run would give it.
const tailOf = (s: string) => Buffer.from(s).subarray(-TAIL_BYTES).toString();

export function summarize(r: ReceiptResult): string {
	const out = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
	return `receipt ${r.key.slice(0, 12)} ${r.reused ? "reused" : "ran"} exit=${r.exitCode} head=${r.head.slice(0, 7)}${r.slotNote ? `\n${r.slotNote}` : ""}${out ? `\n${out}` : ""}`;
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	const sep = argv.indexOf("--");
	const flags = sep < 0 ? argv : argv.slice(0, sep);
	const command = sep < 0 ? "" : argv.slice(sep + 1).join(" ");
	const at = (name: string) => (flags.includes(name) ? flags[flags.indexOf(name) + 1] : undefined);
	const cwd = at("--cwd");
	if (!command || !cwd) {
		console.error("usage: bun hub/receipts.ts --cwd <dir> [--env A,B] -- <command>");
		process.exit(2);
	}
	const r = await runWithReceipt({ command, cwd, env: at("--env")?.split(",").filter(Boolean) });
	console.log(summarize(r));
	process.exit(r.exitCode);
}
