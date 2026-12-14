import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alive, killGroup, stop, sweepOrphans, waitFor } from "./harness.ts";

const dirs: string[] = [];
const pids: number[] = [];

afterEach(() => {
	for (const pid of pids.splice(0)) killGroup(pid, "SIGKILL");
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("stop terminates the detached process group including spawned children", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-load-qa-stop-"));
	dirs.push(dir);
	const childPidFile = join(dir, "child.pid");
	const parent = Bun.spawn(["/bin/sh", "-c", `sleep 60 & echo $! > "$1"; wait`, "sh", childPidFile], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
		detached: true,
	});
	parent.unref();
	pids.push(parent.pid);
	writeFileSync(join(dir, "gateway.pid"), `${parent.pid}\n`);

	const childPid = await waitFor("child pid", () => {
		if (!existsSync(childPidFile)) return 0;
		const n = Number(readFileSync(childPidFile, "utf8").trim());
		return n > 0 && alive(n) ? n : 0;
	}, 5_000);

	expect(alive(parent.pid)).toBe(true);
	expect(alive(childPid)).toBe(true);

	await stop(dir);

	await waitFor("parent and child to exit", () => !alive(parent.pid) && !alive(childPid), 5_000);
	expect(alive(parent.pid)).toBe(false);
	expect(alive(childPid)).toBe(false);
});

test("sweepOrphans removes dead test-<pid> dirs and keeps live and non-test dirs", async () => {
	const root = mkdtempSync(join(tmpdir(), "dotz-load-qa-sweep-"));
	dirs.push(root);
	const deadDir = join(root, "test-99999999");
	const liveDir = join(root, `test-${process.pid}`);
	const runDir = join(root, "run-small");
	mkdirSync(deadDir);
	mkdirSync(liveDir);
	mkdirSync(runDir);
	const orphan = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
	orphan.unref();
	pids.push(orphan.pid);
	writeFileSync(join(deadDir, "gateway.pid"), `${orphan.pid}\n`);

	const swept = await sweepOrphans(root);
	expect(swept).toEqual([deadDir]);
	expect(existsSync(deadDir)).toBe(false);
	expect(alive(orphan.pid)).toBe(false);
	expect(existsSync(liveDir)).toBe(true);
	expect(existsSync(runDir)).toBe(true);
});
