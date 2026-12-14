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

export async function gitAsync(dir: string, args: string[], timeout = 60_000): Promise<{ code: number; out: string }> {
	const p = Bun.spawn(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout });
	const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	return { code, out: out + err };
}
