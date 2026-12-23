import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDone, doneChecks, doneProblem, splitChecks } from "./donesignals.ts";

test("launch gate: a checkable Done-when passes; plain text only when the owner asked for the lane; a malformed check never", () => {
	expect(doneProblem("Build it.\nDone when: command `bun test`; file out/r.md; url https://x.dev status=204; merged me/app#12", false)).toBeUndefined();
	const plain = doneProblem("Build it.\nDone when: tests pass", false);
	expect(plain).toContain("not machine-checkable");
	expect(plain).toContain("command `<shell command>`");
	expect(plain).toContain("owner_asked_for_lane=true");
	expect(doneProblem("Build it.\nDone when: owner approves the theme", true)).toBeUndefined();
	expect(doneProblem("Build it.", false)).toContain("Done when");
	expect(doneProblem("Build it.\nDone when: command bun test", true)).toContain("backticks");
	expect(doneProblem("Build it.\nDone when: merged me/app", true)).toContain("<owner/repo>#<N>");
	expect(doneProblem("Build it.\nDone when: url ftp://x", true)).toContain("http(s)");
});

test("checks split on ; outside backticks and quotes; only an all-checkable line is auto-checked", () => {
	expect(splitChecks('command `a; b` stdout~"x;y"; file f')).toEqual(['command `a; b` stdout~"x;y"', "file f"]);
	expect(doneChecks("x\nDone when: file a; command `true`")).toEqual(["file a", "command `true`"]);
	expect(doneChecks("x\nDone when: file a; owner approves")).toBeUndefined();
	expect(doneChecks("x\nAcceptance: green")).toBeUndefined();
});

test("each check kind reads live state and says why it fails", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "dotz-done-"));
	writeFileSync(join(cwd, "here.txt"), "1\n");
	const receiptsDir = mkdtempSync(join(tmpdir(), "dotz-done-r-"));
	const pages: Record<string, number> = { "https://ok.dev/": 200, "https://gone.dev/": 404 };
	const io = {
		receiptsDir,
		fetch: async (u: string) => ({ status: pages[u] ?? 500, text: async () => "all good" }),
		gh: async (args: string[]) => ({ code: 0, out: JSON.stringify(args[2] === "1" ? { state: "MERGED", mergeCommit: { oid: "abc1234567890" } } : { state: "OPEN", mergeCommit: null }), err: "" }),
	};
	const checks = await checkDone(
		["file here.txt", "file missing.txt", "command `echo hi`", 'command `echo hi` stdout~"bye"', "command `exit 3`", "url https://ok.dev/ body~\"good\"", "url https://gone.dev/", "merged me/app#1", "merged me/app#2"],
		cwd,
		io,
	);
	expect(checks.map(c => c.ok)).toEqual([true, false, true, false, false, true, false, true, false]);
	expect(checks[1]!.detail).toContain("missing");
	expect(checks[3]!.detail).toContain("does not match");
	expect(checks[4]!.detail).toContain("exit 3");
	expect(checks[6]!.detail).toBe("status 404, want 200");
	expect(checks[8]!.detail).toContain("OPEN");
});

test("stdout~: $ ignores trailing newlines, and no pattern passes on one stream alone", async () => {
	const cases: [string, boolean][] = [
		['command `echo 1` stdout~"^1$"', true],
		['command `echo 2` stdout~"^1$"', false],
		['command `true` stdout~"^$"', true],
		['command `echo dirty` stdout~"^$"', false],
		['command `echo FAIL` stdout~"^(?!.*FAIL)"', false],
		['command `echo ok; echo FAIL >&2` stdout~"^(?![^]*FAIL)"', false],
		['command `echo 2; echo 1 >&2` stdout~"^1$"', false],
		['command `echo 2; echo 1 >&2` stdout~"1$"', false],
		['command `echo 1; echo warn >&2` stdout~"warn"', true],
		['command `echo 1` stdout~"1\\n"', true],
	];
	const checks = await checkDone(cases.map(c => c[0]), mkdtempSync(join(tmpdir(), "dotz-done-")), { receiptsDir: mkdtempSync(join(tmpdir(), "dotz-done-r-")) });
	expect(checks.map(c => [c.signal, c.ok])).toEqual(cases);
});

test("stdout~ keeps regex escapes as written: \\b and \\d match like grep -E (bun test's summary on stderr)", async () => {
	const cmd = "command `echo 'bun test v1' >&2; echo ' 602 pass' >&2; echo ' 0 fail' >&2`";
	const cases: [string, boolean][] = [
		[`${cmd} stdout~"\\b0 fail"`, true],
		[`${cmd} stdout~"\\d+ pass"`, true],
		[`${cmd} stdout~"\\b1 fail"`, false],
		['command `echo \'say "hi"\'` stdout~"\\"hi\\""', true],
	];
	expect(doneProblem(`x\nDone when: ${cases[1]![0]}`, false)).toBeUndefined();
	const checks = await checkDone(cases.map(c => c[0]), mkdtempSync(join(tmpdir(), "dotz-done-")), { receiptsDir: mkdtempSync(join(tmpdir(), "dotz-done-r-")) });
	expect(checks.map(c => [c.signal, c.ok])).toEqual(cases);
});

test("stdout~ sees the whole output: a match before the last 4 KB passes, and a reused receipt answers the same", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "dotz-done-"));
	Bun.spawnSync(["bash", "-c", "git init -q && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init"], { cwd });
	const io = { receiptsDir: mkdtempSync(join(tmpdir(), "dotz-done-r-")) };
	const cmd = "command `echo 'Fixes #37'; head -c 20000 /dev/zero | tr '\\0' x; echo`";
	// A plain run stores only a tail; the pattern check must not answer from it.
	const [plain] = await checkDone([cmd], cwd, io);
	const [first] = await checkDone([`${cmd} stdout~"Fixes #37"`], cwd, io);
	const [again] = await checkDone([`${cmd} stdout~"Fixes #37"`], cwd, io);
	expect([plain!.ok, first!.ok, again!.ok]).toEqual([true, true, true]);
	expect(first!.detail).toBe("exit 0");
	expect(again!.detail).toBe("exit 0 (receipt reused)");
});

test("stdout~ on output past the cap says the output was cut", async () => {
	const [c] = await checkDone(["command `head -c 6000000 /dev/zero | tr '\\0' x; echo` stdout~\"nope\""], mkdtempSync(join(tmpdir(), "dotz-done-")), {
		receiptsDir: mkdtempSync(join(tmpdir(), "dotz-done-r-")),
	});
	expect(c!.ok).toBe(false);
	expect(c!.detail).toMatch(/^exit 0 but output does not match/);
	expect(c!.detail).toContain("output was cut to");
});

test("extended signals: file sha256/json, closed issue, published npm, argv command, and malformed gh JSON isolation", async () => {
	const { createHash } = await import("node:crypto");
	const cwd = mkdtempSync(join(tmpdir(), "dotz-done-ext-"));
	const payload = JSON.stringify({ meta: { version: "1.2.3", count: 4 }, ok: true });
	writeFileSync(join(cwd, "out.json"), payload);
	const digest = createHash("sha256").update(payload).digest("hex");

	expect(doneProblem(`Ship.\nDone when: file out.json sha256=${digest} json:.meta.version="1.2.3"; closed me/app#9; published @acme/pkg@1.2.3; command ["echo","ok"] stdout~"^ok$"`, false)).toBeUndefined();
	expect(doneProblem(`Ship.\nDone when: file out.json sha256=short`, true)).toContain("64-hex");
	expect(doneProblem(`Ship.\nDone when: file out.json json:.__proto__.x=1`, true)).toContain("invalid path");

	const io = {
		fetch: async (u: string) => {
			if (u.includes("%40acme%2Fpkg/1.2.3")) return { status: 200, text: async () => JSON.stringify({ version: "1.2.3" }) };
			return { status: 404, text: async () => "not found" };
		},
		gh: async (args: string[]) => {
			if (args[0] === "issue" && args[2] === "9") return { code: 0, out: JSON.stringify({ state: "CLOSED", stateReason: "COMPLETED" }), err: "" };
			if (args[0] === "issue" && args[2] === "10") return { code: 0, out: "{not-json", err: "" };
			return { code: 0, out: JSON.stringify({ state: "OPEN" }), err: "" };
		},
	};
	const checks = await checkDone(
		[
			`file out.json sha256=${digest}`,
			`file out.json sha256=${"0".repeat(64)}`,
			'file out.json json:.meta.version="1.2.3"',
			"file out.json json:.meta.count=4",
			"file out.json json:.meta.count=99",
			"closed me/app#9",
			"closed me/app#10",
			"published @acme/pkg@1.2.3",
			"published @acme/pkg@9.9.9",
			'command ["echo","hello;world"] stdout~"hello;world"',
		],
		cwd,
		io,
	);
	expect(checks.map(c => c.ok)).toEqual([true, false, true, true, false, true, false, true, false, true]);
	expect(checks[1]!.detail).toContain("sha256");
	expect(checks[4]!.detail).toContain(".meta.count");
	expect(checks[6]!.detail).toContain("invalid gh JSON");
	expect(checks[8]!.detail).toContain("404");
});
