// The 2026-11-04 15:19 UTC leak: a worker's plain `bun probe.ts` (no test preload, no DOTZ_DIR) called emit("outbox", ...) and a fake draft landed in the
// owner's real web chat. Each process here is a real one with a throwaway HOME, so its default data dir is not the live one even if a guard is gone.
import { afterAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isGitWorktree, liveAgyPluginRefusal, liveEmitRefusal, scenarioDataRefusal, testDataRefusal } from "./live-guard.ts";

const root = mkdtempSync(join(tmpdir(), "dotz-leak-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const hub = import.meta.dir;
const base = { PATH: process.env.PATH ?? "", HOME: root, TMPDIR: tmpdir() };
const run = async (args: string[], env: Record<string, string>, cwd = root) => {
	const p = Bun.spawn([process.execPath, ...args], { cwd, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
	return { code: await p.exited, text: out + err };
};
const probe = join(root, "probe.ts");
writeFileSync(probe, `import { emit } from "${hub}/events.ts";\nemit("outbox", { ts: new Date().toISOString(), kind: "out", source: "orchestrator", target: "web", text: "fixture" });\nprocess.exit(0);\n`);
const outbox = join(root, ".dotz", "outbox.jsonl");
mkdirSync(join(root, ".dotz"));
copyFileSync(join(process.env.DOTZ_DIR!, "config.json"), join(root, ".dotz", "config.json"));

test("a plain script cannot write the default data dir's outbox", async () => {
	const r = await run([probe], base);
	expect(r.text).toContain("refused");
	expect(r.code).not.toBe(0);
	expect(existsSync(outbox)).toBe(false);
});

test("a deliberate run with DOTZ_ALLOW_LIVE=1 still can", async () => {
	expect((await run([probe], { ...base, DOTZ_ALLOW_LIVE: "1" })).code).toBe(0);
	expect(readFileSync(outbox, "utf8")).toContain("fixture");
	rmSync(outbox);
});

test("bun test from a folder without bunfig.toml stops before it reaches a real data dir", async () => {
	const dir = join(root, "elsewhere");
	mkdirSync(dir);
	writeFileSync(join(dir, "x.test.ts"), `import "${hub}/config.ts";\nimport { test } from "bun:test";\ntest("x", () => {});\n`);
	const r = await run(["test", "./x.test.ts"], { ...base, DOTZ_DIR: "/dotz-not-a-temp-dir" }, dir);
	expect(r.text).toContain("refused");
	expect(r.code).not.toBe(0);
});

test("the gateway entry and a temp DOTZ_DIR may write; a test run on a real dir may not", () => {
	expect(liveEmitRefusal("/Users/x/.dotz", {}, "/Users/x/Code/dotz/hub/main.ts")).toBeUndefined();
	expect(liveEmitRefusal("/tmp/d", { DOTZ_DIR: "/tmp/d" }, "/tmp/probe.ts")).toBeUndefined();
	expect(liveEmitRefusal("/Users/x/.dotz", {}, "/tmp/probe.ts")).toContain("refused");
	expect(liveEmitRefusal("/Users/x/.dotz", { DOTZ_DIR: "/Users/x/.dotz" }, "/tmp/probe.ts")).toContain("refused");
	expect(testDataRefusal("/Users/x/.dotz", { NODE_ENV: "test" })).toContain("refused");
	expect(testDataRefusal("/Users/x/.dotz", {})).toBeUndefined();
	expect(testDataRefusal("/tmp/d", { NODE_ENV: "test" })).toBeUndefined();
	const livePlugin = "/opt/dotz-home/.gemini/config/plugins/dotz";
	const gwEntry = "/opt/dotz/hub/main.ts";
	expect(liveAgyPluginRefusal(livePlugin, {}, gwEntry)).toBeUndefined();
	expect(liveAgyPluginRefusal("/tmp/agy-plugin", { NODE_ENV: "test" }, "/tmp/probe.ts")).toBeUndefined();
	expect(liveAgyPluginRefusal(livePlugin, { NODE_ENV: "test" }, gwEntry)).toContain("refused");
	expect(liveAgyPluginRefusal(livePlugin, { NODE_ENV: "test", DOTZ_ALLOW_LIVE: "1" }, gwEntry)).toContain("refused");
	expect(liveAgyPluginRefusal(livePlugin, { DOTZ_TEST_DIR: "/tmp/t" }, gwEntry)).toContain("refused");
	expect(liveAgyPluginRefusal(livePlugin, { DOTZ_DRY_RUN: "1" }, gwEntry)).toContain("refused");
	expect(liveAgyPluginRefusal(livePlugin, { DOTZ_DIR: "/tmp/d" }, gwEntry)).toContain("refused");
	expect(liveAgyPluginRefusal(livePlugin, {}, "/tmp/probe.ts")).toContain("refused");
	expect(liveAgyPluginRefusal(livePlugin, {}, "/tmp/dotz-copy/hub/main.ts")).toContain("temp folder");
	expect(liveAgyPluginRefusal(livePlugin, {}, gwEntry, "/tmp/dotz-copy/hub/runtime/agy-deny-hook.ts")).toContain("temp folder");
	expect(liveAgyPluginRefusal(livePlugin, { DOTZ_ALLOW_LIVE: "1" }, "/tmp/probe.ts")).toBeUndefined();
});

test("liveAgyPluginRefusal refuses a git worktree checkout even from hub/main.ts and refuses a temp symlink to a live plugin dir", async () => {
	const wt = join(root, "wt");
	const mainRepo = join(root, "main-repo");
	mkdirSync(join(wt, "hub", "runtime"), { recursive: true });
	writeFileSync(join(wt, ".git"), "gitdir: /opt/dotz/.git/worktrees/wt\n");
	mkdirSync(join(mainRepo, ".git"), { recursive: true });
	mkdirSync(join(mainRepo, "hub", "runtime"), { recursive: true });

	expect(isGitWorktree(join(wt, "hub", "runtime", "agy-deny-hook.ts"))).toBe(true);
	expect(isGitWorktree(wt)).toBe(true);
	expect(isGitWorktree(join(mainRepo, "hub", "runtime", "agy-deny-hook.ts"))).toBe(false);
	expect(isGitWorktree(mainRepo)).toBe(false);

	const livePlugin = "/opt/dotz-home/.gemini/config/plugins/dotz";
	expect(liveAgyPluginRefusal(livePlugin, {}, join(wt, "hub", "main.ts"), join(wt, "hub", "runtime", "agy-deny-hook.ts"))).toContain("git worktree");
	expect(liveAgyPluginRefusal(livePlugin, {}, "/opt/dotz/hub/main.ts", join(wt, "hub", "runtime", "agy-deny-hook.ts"))).toContain("git worktree");
	expect(liveAgyPluginRefusal(livePlugin, {}, join(mainRepo, "hub", "main.ts"), join(mainRepo, "hub", "runtime", "agy-deny-hook.ts"))).toContain("temp folder");

	const linkToLive = join(root, "live-link");
	symlinkSync(livePlugin, linkToLive);
	expect(liveAgyPluginRefusal(linkToLive, {}, "/tmp/probe.ts")).toContain("refused");

	const wtMain = join(wt, "hub", "main.ts");
	writeFileSync(wtMain, `import { installPlugin } from "${hub}/runtime/agy-launch.ts";\ninstallPlugin("/dotz-not-a-temp-dir/.gemini/config/plugins/dotz");\n`);
	const r = await run([wtMain], base, wt);
	expect(r.text).toContain("git worktree");
	expect(r.code).not.toBe(0);
});

test("bun test without bunfig.toml refuses installPlugin against a non-temp plugin dir even with temp DOTZ_DIR", async () => {
	const dir = join(root, "elsewhere-agy");
	mkdirSync(dir);
	writeFileSync(
		join(dir, "agy-guard.test.ts"),
		`import { installPlugin } from "${hub}/runtime/agy-launch.ts";\nimport { test } from "bun:test";\ntest("x", () => { installPlugin("/dotz-not-a-temp-dir/.gemini/config/plugins/dotz"); });\n`,
	);
	const r = await run(["test", "./agy-guard.test.ts"], { ...base, DOTZ_DIR: join(root, "tmp-data") }, dir);
	expect(r.text).toContain("refused");
	expect(r.code).not.toBe(0);
});

test("the preload refuses the live gateway port", async () => {
	await expect(fetch("http://127.0.0.1:7420/api/state")).rejects.toThrow("refused");
	await expect(fetch("http://localhost:7420")).rejects.toThrow("refused");
});

test("scenario.ts refuses non-temp or unset DOTZ_DIR even under plain bun -e without test preload", async () => {
	const fakeLive = join(root, "fake-live-link");
	symlinkSync("/dotz-not-a-temp-dir", fakeLive);
	expect(scenarioDataRefusal(undefined)).toContain("refused");
	expect(scenarioDataRefusal("")).toContain("refused");
	expect(scenarioDataRefusal("/opt/dotz-home/.dotz")).toContain("refused");
	expect(scenarioDataRefusal(fakeLive)).toContain("refused");
	expect(scenarioDataRefusal(join(root, "temp-data"))).toBeUndefined();
	for (const fn of ["orchestratorScenario", "laneScenario"]) {
		const expr = `import { ${fn} } from ${JSON.stringify(join(hub, "runtime", "scenario.ts"))}; await ${fn}();`;
		for (const env of [base, { ...base, DOTZ_DIR: "/dotz-not-a-temp-dir" }, { ...base, DOTZ_DIR: fakeLive }, { ...base, DOTZ_DIR: "/dotz-not-a-temp-dir", DOTZ_ALLOW_LIVE: "1" }]) {
			const r = await run(["-e", expr], env, root);
			expect(r.code).not.toBe(0);
			expect(r.text).toContain("refused");
		}
	}
	expect(existsSync(join(root, ".dotz", "hub.log"))).toBe(false);
	expect(existsSync(join(root, ".dotz", "orch-session.jsonl"))).toBe(false);
});
