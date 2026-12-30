import { execFileSync, spawnSync } from "node:child_process";

export const git = (cwd: string, ...args: string[]) => {
	const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 60_000 });
	return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};

export function gitText(cwd: string, args: string[], input?: string): string | undefined {
	const r = spawnSync("git", args, { cwd, input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 60_000 });
	return r.status === 0 ? r.stdout : undefined;
}

export const gitBuffer = (cwd: string, args: string[], input?: Buffer): Buffer =>
	execFileSync("git", args, { cwd, input, maxBuffer: 64 << 20, timeout: 30_000, stdio: ["pipe", "pipe", "ignore"] });

export const GIT_ASYNC_MAX_BYTES = 16 * 1024 * 1024;

type ByteBudget = { used: number; limit: number; truncated: boolean };

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
	void reader.cancel().catch(e => String(e));
}

async function readBounded(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	budget: ByteBudget,
	onOverflow: () => void,
): Promise<string> {
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			const remaining = budget.limit - budget.used;
			if (value.byteLength > remaining) {
				if (remaining > 0) {
					chunks.push(value.subarray(0, remaining));
					bytes += remaining;
					budget.used += remaining;
				}
				budget.truncated = true;
				onOverflow();
				cancelReader(reader);
				break;
			}
			chunks.push(value);
			bytes += value.byteLength;
			budget.used += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, bytes).toString("utf8");
}

export async function gitAsync(
	dir: string,
	args: string[],
	timeout = 60_000,
	maxBytes = GIT_ASYNC_MAX_BYTES,
): Promise<{ code: number; out: string }> {
	const p = Bun.spawn(["git", "-C", dir, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		timeout,
		killSignal: "SIGKILL",
	});
	const budget: ByteBudget = { used: 0, limit: Math.max(0, maxBytes), truncated: false };
	const outReader = p.stdout.getReader();
	const errReader = p.stderr.getReader();
	let killed = false;
	const killOnce = () => {
		if (killed) return;
		killed = true;
		p.kill("SIGKILL");
		cancelReader(outReader);
		cancelReader(errReader);
	};
	const exited = p.exited.then(code => {
		if (p.killed || killed) {
			cancelReader(outReader);
			cancelReader(errReader);
		}
		return code;
	});
	const [out, err, code] = await Promise.all([
		readBounded(outReader, budget, killOnce),
		readBounded(errReader, budget, killOnce),
		exited,
	]);
	return { code: budget.truncated && code === 0 ? 1 : code, out: out + err };
}
