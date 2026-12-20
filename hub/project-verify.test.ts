import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProjectVerify, runProjectVerify } from "./project-verify.ts";
import { advance } from "./runtime/test-clock.ts";

const root = mkdtempSync(join(tmpdir(), "dotz-project-verify-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let dir = "";
let n = 0;

beforeEach(() => {
	dir = join(root, `case-${n++}`);
	mkdirSync(dir, { recursive: true });
});

test("unregistered project returns undefined with zero overhead (no process spawn)", async () => {
	const projDir = join(dir, "plain-project");
	mkdirSync(projDir, { recursive: true });
	expect(resolveProjectVerify({ dataDir: dir, projectKey: "ch:900", cwd: projDir })).toBeUndefined();
	const result = await runProjectVerify({ dataDir: dir, projectKey: "ch:900", cwd: projDir, trigger: "done" });
	expect(result).toBeUndefined();
});

test("runs verify.ts contract in project folder and returns stdout/stderr summary on non-zero exit", async () => {
	const projDir = join(dir, "noncoding-proj");
	mkdirSync(projDir, { recursive: true });
	writeFileSync(
		join(projDir, "verify.ts"),
		`console.log("checking draft header...");
console.error("missing required approval signature");
process.exit(2);
`,
	);

	const res = await runProjectVerify({
		dataDir: dir,
		projectKey: "ch:901",
		cwd: projDir,
		trigger: "done",
		reportText: "[done] 초안 작성 완료",
	});
	expect(res).toBeDefined();
	expect(res!.ok).toBe(false);
	expect(res!.exitCode).toBe(2);
	expect(res!.source).toContain("verify.ts");
	expect(res!.summary).toContain("missing required approval signature");
});

test("runs verify.sh contract and passes on exit 0 with trigger env vars", async () => {
	const projDir = join(dir, "sh-proj");
	mkdirSync(projDir, { recursive: true });
	const script = join(projDir, "verify.sh");
	writeFileSync(script, `#!/bin/sh\necho "verified:$DOTZ_VERIFY_TRIGGER:$DOTZ_VERIFY_PROJECT"\nexit 0\n`);
	chmodSync(script, 0o755);

	const res = await runProjectVerify({
		dataDir: dir,
		projectKey: "ch:902",
		cwd: projDir,
		trigger: "outbound",
	});
	expect(res).toBeDefined();
	expect(res!.ok).toBe(true);
	expect(res!.exitCode).toBe(0);
	expect(res!.summary).toContain("verified:outbound:ch:902");
});

test("runs configured verify command from projects.json and enforces timeout", async () => {
	const projDir = join(dir, "cfg-proj");
	mkdirSync(projDir, { recursive: true });
	writeFileSync(
		join(dir, "projects.json"),
		JSON.stringify({
			projects: {
				"ch:903": {
					verify: "sleep 5",
					updated: "2026-12-20T00:00:00Z",
				},
			},
		}),
	);

	const pending = runProjectVerify({
		dataDir: dir,
		projectKey: "ch:903",
		cwd: projDir,
		trigger: "done",
		timeoutMs: 150,
	});
	await advance(150);
	const res = await pending;
	expect(res).toBeDefined();
	expect(res!.ok).toBe(false);
	expect(res!.timedOut).toBe(true);
	expect(res!.summary).toContain("timed out");
});
