// Runs an outside command with a time limit, so a hung binary cannot hold its caller and its pipes for good. The child leads its own process
// group: on the limit the whole group is killed (a helper it started cannot keep the pipes open), and the pipes are read for at most a moment
// after it exited. It never throws: a command that cannot start is code 127, one that outlived the limit is code 124 with timedOut set, so a
// timeout is told apart from a normal failure. A timeout is logged once, with the command name.
import { basename } from "node:path";
import { log } from "./config.ts";

const realTimers = (globalThis as Record<symbol, { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } | undefined>)[Symbol.for("dotz.realTimers")];
const realSetTimeout = realTimers?.setTimeout ?? setTimeout;
const realClearTimeout = realTimers?.clearTimeout ?? clearTimeout;

export type Ran = { code: number; stdout: string; stderr: string; timedOut: boolean };
/** `stdinAfterMs`: stdin is written that long after the start, for a command that reads its input before it has finished starting. */
export type RunOptions = { stdin?: string; stdinAfterMs?: number; cwd?: string; env?: Record<string, string | undefined> };

const PIPE_GRACE_MS = 2000;
export const TIMED_OUT_CODE = 124;

function stdinOf({ stdin, stdinAfterMs }: RunOptions): { stdin: "ignore" | Buffer | ReadableStream<Uint8Array>; cancel: () => void } {
	if (stdin === undefined) return { stdin: "ignore", cancel: () => {} };
	if (!stdinAfterMs) return { stdin: Buffer.from(stdin), cancel: () => {} };
	let timer: ReturnType<typeof realSetTimeout> | undefined;
	const cancel = () => {
		if (!timer) return;
		realClearTimeout(timer);
		timer = undefined;
	};
	const stream = new ReadableStream<Uint8Array>({
		start(c) {
			timer = realSetTimeout(() => {
				timer = undefined;
				c.enqueue(Buffer.from(stdin));
				c.close();
			}, stdinAfterMs);
		},
		cancel,
	});
	return { stdin: stream, cancel };
}

function killGroup(proc: Bun.Subprocess): void {
	try {
		process.kill(-proc.pid, "SIGKILL");
	} catch {
		proc.kill("SIGKILL"); // no group of its own (already gone): the child itself
	}
}

/** The JSON a command printed; undefined when it failed, timed out or printed something else. */
export async function runJson(argv: readonly string[], limitMs: number): Promise<unknown> {
	const r = await runLimited(argv, limitMs);
	if (r.code !== 0) return undefined;
	try {
		return JSON.parse(r.stdout);
	} catch {
		return undefined; // not JSON: the same as no answer
	}
}

export async function runLimited(argv: readonly string[], limitMs: number, opts: RunOptions = {}): Promise<Ran> {
	const { stdin, cancel } = stdinOf(opts);
	let proc: Bun.Subprocess<ReturnType<typeof stdinOf>["stdin"], "pipe", "pipe">;
	try {
		// why(vendor): bun@1.4.4 with no `env` looks the command up on the PATH the process started with and hands the child that first environment (hub/run-limited.test.ts).
		proc = Bun.spawn([...argv], { cwd: opts.cwd, env: opts.env ?? process.env, stdin, stdout: "pipe", stderr: "pipe", detached: true, timeout: limitMs + 5_000 });
	} catch (error) {
		cancel();
		return { code: 127, stdout: "", stderr: (error as Error).message, timedOut: false };
	}
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		killGroup(proc);
	}, limitMs);
	const reading = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exit = await proc.exited;
	clearTimeout(timer);
	cancel();
	const within = () => {
		let grace: ReturnType<typeof realSetTimeout> | undefined;
		return Promise.race([
			reading,
			new Promise<undefined>(r => {
				grace = realSetTimeout(() => r(undefined), PIPE_GRACE_MS);
			}),
		]).finally(() => realClearTimeout(grace));
	};
	let read = await within();
	if (!read) {
		killGroup(proc);
		read = await within();
	}
	if (timedOut) log(`${basename(argv[0] ?? "")}: no answer in ${Math.round(limitMs / 1000)} s, killed with its children`);
	return { code: timedOut ? TIMED_OUT_CODE : exit, stdout: read?.[0] ?? "", stderr: read?.[1] ?? "", timedOut };
}
