// The developer's full gate, run by hand before every push on the MacBook and on the Mac mini (docs/development.md): `bun test ./hub/update-gate-run.ts`,
// the whole suite, run the fastest way this bun can. Owner machines no longer run it on update (it hit time limits and machine-specific
// failures there, 2026-10-26); their gate is the smoke start, hub/update-gate.json -> hub/update-smoke-run.ts.
// bun 1.4.2+ runs test files in parallel workers. bun 1.4.0 cannot start WebView hosts from parallel workers ("Failed to spawn WebView host
// process", 25-31 web test files on a Mac mini, 2026-10-26), so an older bun runs the files one by one in a fresh global. Even then bun 1.4.0
// fails a WebView start now and then (ERR_DLOPEN_FAILED, 4 of 51 web files in one run, each passing alone), so each file that failed runs again
// in a process of its own (twice at most): a broken change fails again, a host that did not start does not stop the update.
// Not named *.test.ts, so a plain `bun test` never runs it (it would run the suite inside itself).
import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { holderInfo } from "./heavyslot.ts";
import { failedFiles, guardRun } from "./update-gate-files.ts";

const root = join(import.meta.dir, "..");
const [maj, min, patch] = Bun.version.split(".").map(n => Number.parseInt(n, 10) || 0);
export const parallelOk = (v: [number, number, number]) => v[0] > 1 || (v[0] === 1 && (v[1] > 4 || (v[1] === 4 && v[2] >= 2)));
// More failed files than this is a broken change, not a host that did not start: no second run.
const RERUN_MAX = 40;
const GATE_MS = 19 * 60_000;
const KILL_GRACE_MS = 60_000; // the run stops itself at GATE_MS; the hard kill only catches one that did not
// GATE_MS counts from the moment the run holds the heavy test slot (guardRun in hub/update-gate-files.ts), not from the spawn: a lane's suite may hold
// the slot 20 min and waiting is not a failure. Without the slot for this long, the run is killed (the gate never hangs for good).
const WAIT_MS = 45 * 60_000;

async function run(args: string[]): Promise<{ code: number; out: string }> {
	// The suite's own preload makes its throwaway data dir; this file's one must not leak into it.
	const env = { ...process.env };
	delete env.DOTZ_TEST_DIR;
	env.DOTZ_TEST_MAX_MS = String(GATE_MS); // the run stops itself no sooner than this gate's own limit
	const p = Bun.spawn([process.execPath, "test", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: WAIT_MS + GATE_MS + KILL_GRACE_MS });
	const slotDir = join(env.DOTZ_DIR ?? join(homedir(), ".dotz"), "heavy-suite"); // where the run's own preload takes the slot
	const limit = guardRun({ exited: p.exited, held: () => holderInfo(slotDir)?.pid === p.pid, kill: () => p.kill("SIGKILL"), runMs: GATE_MS + KILL_GRACE_MS, waitMs: WAIT_MS });
	const stop = () => p.kill("SIGKILL"); // this process ends first (its own test limit, an error): the run it started goes with it
	process.once("exit", stop);
	let out = "";
	const pump = async (s: ReadableStream<Uint8Array>, to: NodeJS.WriteStream) => {
		const dec = new TextDecoder();
		for await (const chunk of s) {
			const t = dec.decode(chunk, { stream: true });
			out += t;
			to.write(t);
		}
	};
	await Promise.all([pump(p.stdout, process.stdout), pump(p.stderr, process.stderr)]);
	const code = await p.exited;
	await limit;
	process.off("exit", stop);
	return { code, out };
}

test(`the whole suite passes (bun ${Bun.version})`, async () => {
	const mode = parallelOk([maj, min, patch]) ? ["--parallel=4"] : ["--isolate"];
	const first = await run([...mode, "--timeout=20000"]);
	if (first.code === 0) return;
	const files = failedFiles(first.out);
	expect(files.length).toBeGreaterThan(0);   // a failure the output does not tie to a file is not retried
	expect(files.length).toBeLessThanOrEqual(RERUN_MAX);
	console.log(`\nupdate gate: ${files.length} file(s) failed, running them once more on their own: ${files.join(" ")}`);
	// Each file in a process of its own, as it passes alone; a second try only for a file that fails again.
	const still: string[] = [];
	for (const f of files) {
		let ok = false;
		for (let i = 0; i < 2 && !ok; i++) ok = (await run(["--timeout=20000", `./${f}`])).code === 0;
		if (!ok) still.push(f);
	}
	expect(still).toEqual([]);
}, WAIT_MS + GATE_MS + KILL_GRACE_MS);
