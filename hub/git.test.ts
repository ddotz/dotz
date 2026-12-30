import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_ASYNC_MAX_BYTES, gitAsync } from "./git.ts";

const root = mkdtempSync(join(tmpdir(), "dotz-git-async-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function initRepo(name: string): string {
	const dir = join(root, name);
	const env = {
		...process.env,
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@t",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@t",
	};
	Bun.spawnSync(["git", "init", "-q", "-b", "main", dir], { env });
	writeFileSync(join(dir, "small.txt"), "hello\n");
	writeFileSync(join(dir, "big.txt"), "A".repeat(128 * 1024));
	Bun.spawnSync(["git", "-C", dir, "add", "-A"], { env });
	Bun.spawnSync(["git", "-C", dir, "commit", "-qm", "init"], { env });
	return dir;
}

test("gitAsync enforces 16MB default cap and truncates/terminates when output exceeds maxBytes", async () => {
	expect(GIT_ASYNC_MAX_BYTES).toBe(16 * 1024 * 1024);
	const dir = initRepo("cap");
	const ok = await gitAsync(dir, ["show", "HEAD:small.txt"]);
	expect(ok.code).toBe(0);
	expect(ok.out).toBe("hello\n");

	const cap = 4096;
	const over = await gitAsync(dir, ["show", "HEAD:big.txt"], 10_000, cap);
	expect(over.code).not.toBe(0);
	expect(Buffer.byteLength(over.out, "utf8")).toBeLessThanOrEqual(cap);
});

test("gitAsync kills stalled git subprocesses with SIGKILL on timeout", async () => {
	const dir = initRepo("hang");
	const res = await gitAsync(dir, ["-c", "alias.hang=!exec sleep 30", "hang"], 150);
	expect(res.code).not.toBe(0);
});
