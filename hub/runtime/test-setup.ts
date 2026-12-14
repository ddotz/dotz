// bun test preload (bunfig.toml): an isolated DOTZ_DIR with a throwaway config, a binary path that cannot exist (so no
// test can ever start a real omo or omp), and the fake clock. Runs before any hub module reads config.ts.
import { beforeEach } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installGitHooks } from "../git-hooks.ts";
import { setMachineProbe } from "../limits.ts";
import { liveDataDir } from "../live-guard.ts";
import { REAL_NETWORK } from "../reset-guard.ts";
import { installClock } from "./test-clock.ts";
import { takeSuiteSlot } from "./test-slot.ts";

// A fresh worktree has no node_modules (or an older one after a dependency was added or bumped): the files that import the missing
// package then fail as if they were flaky. Stop the run at once with what to do instead. The pre-push hook's limits run in an exported
// tree with no node_modules and needs none (DOTZ_TEST_NO_DEPS).
if (!process.env.DOTZ_TEST_NO_DEPS) {
	const root = join(import.meta.dir, "..", "..");
	const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
	const stale = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies }).filter(([name, want]) => {
		const at = join(root, "node_modules", name, "package.json");
		if (!existsSync(at)) return true;
		return /^\d+\.\d+\.\d+$/.test(want) && (JSON.parse(readFileSync(at, "utf8")) as { version?: string }).version !== want;
	}).map(([name, want]) => `${name}@${want}`);
	if (stale.length) {
		console.error(`dotz tests: node_modules does not match package.json (${stale.join(", ")}). Run \`bun install --frozen-lockfile\` in ${root} first.`);
		process.exit(1);
	}
}

installGitHooks(join(import.meta.dir, "..", "..")); // the push gate reaches a developer clone here (hub/git-hooks.ts)

// A whole-suite run waits here for the machine-wide heavy slot, before anything below starts (and before DOTZ_* is cleared).
await takeSuiteSlot(process.env);

// Tuning knobs and lane/hub markers of whatever shell runs the tests must not leak into the code under test (DOTZ_GOLDEN_WRITE is read by hub/web-golden-web.test.ts only).
for (const k of Object.keys(process.env)) if (k.startsWith("DOTZ_") && k !== "DOTZ_TEST_DIR" && k !== "DOTZ_GOLDEN_WRITE") delete process.env[k];
delete process.env.HARNESS_AGENT_HOME;
delete process.env.FORCE_COLOR;
process.env.NO_COLOR = "1";
// OmO marks the child of a task worker with OMO_SENPI_TASK_DEPTH (extension/index.ts takes the worker path on it): a suite run by an agent
// inside an OmO task must still load the full extension. A test that needs the worker path sets it itself.
delete process.env.OMO_SENPI_TASK_DEPTH;
// A stripped environment (env -i) has no TMPDIR, so tmpdir() falls back to /tmp, which the code treats as a scratch
// folder; on macOS use the per-user temp dir a login shell would have.
if (!process.env.TMPDIR && process.platform === "darwin") process.env.TMPDIR = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
// dotz_auth values are encrypted with a throwaway key here, never the machine's Keychain one (hub/secretbox.ts).
process.env.SECRETBOX_TEST_KEY = require("node:crypto").randomBytes(32).toString("hex");
process.env.DOTZ_WEB_LIVE = "1";   // tests read the working-tree web files; hub/web-committed.test.ts turns this off
if (!process.env.DOTZ_TEST_DIR) {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-"));
	process.env.DOTZ_TEST_DIR = dir;
	// bun test never fires the process "exit" event, so a handler here removed nothing and every test process left its folder behind.
	// Nothing waits for this process to end: a --parallel worker runs this preload again for every file (with a fresh process.env and
	// globalThis), and a shell per file that polled for the end was 805 shells each forking `sleep` every second in a full run; the machine
	// went down with it. Each process lists its folders in a file instead, and the first file of a later process removes the folders of
	// processes that are gone: one short `rm` per list, started by a shell that exits at once, nothing left running.
	const runs = join(tmpdir(), "dotz-test-runs"), mine = join(runs, `${process.pid}-${Math.round(performance.timeOrigin)}`);
	if (!existsSync(mine)) {
		mkdirSync(runs, { recursive: true });
		const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
		for (const name of readdirSync(runs)) {
			const pid = Number(name.split("-")[0]), base = name.split(".gone-", 1)[0]!;
			if (!pid || alive(pid)) continue;
			if (name !== base && Date.now() - (statSync(join(runs, name), { throwIfNoEntry: false })?.ctimeMs ?? 0) < 600_000) continue;
			const taken = join(runs, `${base}.gone-${process.pid}`);
			// Another process starting now may take the same list first: the rename is the claim.
			try { renameSync(join(runs, name), taken); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; throw e; }
			// Only a folder this preload made is removed (<tmp>/dotz-test-XXXXXX, no deeper path), whatever the list says.
			await Bun.spawn(["/bin/sh", "-c", '(while IFS= read -r d; do b=${d#"$2"/dotz-test-}; case "$b" in "$d"|*/*|"") ;; *) rm -rf "$d" ;; esac; done < "$1"; rm -f "$1") &', "sh", taken, tmpdir()], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true }).exited;
		}
	}
	appendFileSync(mine, `${dir}\n`);
}
const dir = process.env.DOTZ_TEST_DIR;
if (liveDataDir(dir)) throw new Error(`refused: DOTZ_TEST_DIR ${dir} is not a temp dir`);
// The owner's gateway answers here. No test talks to it, whatever URL a fixture builds.
const LIVE_HUB = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):7420(?:\/|$)/;
const realFetch = globalThis.fetch;
// Marked as the real network: a 리셋권 spend (hub/reset-guard.ts) refuses to run through it.
globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
	const url = input instanceof Request ? input.url : String(input);
	return LIVE_HUB.test(url) ? Promise.reject(new Error(`refused: a test called the live gateway at ${url}`)) : realFetch(input, init);
}, realFetch, { [REAL_NETWORK]: true });
const data = join(dir, "data");
mkdirSync(data, { recursive: true });
// An empty models.dev cache, so an API-key entry's model lookup (hub/fallback.ts modelsDevDef) never reaches the network.
writeFileSync(join(data, "models-dev.json"), "{}");
process.env.DOTZ_DIR = data;
process.env.DOTZ_OMP = join(dir, "no-such-omp");
process.env.DOTZ_OMO = join(dir, "no-such-omo");
process.env.DOTZ_AGY = join(dir, "no-such-agy");
process.env.DOTZ_AGY_PLUGIN_DIR = join(dir, "agy-plugin");
process.env.AGY_GEMINI_DIR = join(dir, "agy-home");
const blocked = join(dir, "bin");
mkdirSync(blocked, { recursive: true });
writeFileSync(join(blocked, "zele"), '#!/bin/sh\necho "zele: blocked in tests: a test that reaches the mail CLI puts a fake zele ahead of this one on PATH" >&2\nexit 127\n', { mode: 0o755 });
process.env.PATH = `${blocked}:${process.env.PATH ?? ""}`;
// OmO's agent dir (auth.json pin, rpc hosts) is a throwaway one too, so the machine's real login state cannot change a test.
process.env.OMO_CODING_AGENT_DIR = join(dir, "omo-agent");
delete process.env.PI_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(dir, "omp-agent");
process.env.CLAUDE_CONFIG_DIR = join(dir, "claude-home");
// The Codex CLI's login (hub/codex-usage.ts reads <CODEX_HOME>/auth.json): an empty dir, so no test reads the machine's token or reaches its account.
process.env.CODEX_HOME = join(dir, "codex-home");
// The user omo.json a lane's worker profile is written to (omo.ts writeWorkerProfile); not DOTZ_-prefixed, so spawns do not carry it.
process.env.OMO_USER_CONFIG = join(dir, "omo-home", "omo.json");
delete process.env.OMO_PROFILE;
mkdirSync(process.env.OMO_CODING_AGENT_DIR, { recursive: true });
writeFileSync(
	join(data, "config.json"),
	JSON.stringify({
		identity: { name: "tester", language: "en", timezone: "Asia/Seoul" },
		discord: { token_file: join(dir, "missing-token"), owner_id: "1", guild: "1" },
		web: { port: 47999, tailscale_https_port: 0, allow_logins: [], access: "tailscale" },
		lanes: { compact_at: 300000, keep_recent: 30000 },
		// API-key entries are under test in many files; the default (keys off) has its own test in hub/apikey-policy.test.ts.
		guard: { allow_api_key: true },
		models: { orchestrator: { model: "anthropic/test-orch", thinking: "low" }, lanes: { model: "anthropic/test-lane", thinking: "medium" }, workers: { model: "anthropic/test-worker", thinking: "high" } },
	}),
);
installClock();
setMachineProbe(() => ({ totalGb: 64, availableGb: 56, cpus: 16 }));
// Imported late: diskguard.ts reads config.ts, which must see the DOTZ_DIR set above.
const { setDiskReader } = await import("../diskguard.ts");
setDiskReader(() => ({ freeBytes: 500 * 2 ** 30, totalBytes: 1000 * 2 ** 30 }));
const { runnerDeps } = await import("../model-runner.ts");
runnerDeps.loginReadable = () => true;
// The page tests describe the Korean screen, but hub/routes.ts sets the web app's language from the config above (en) the moment any test
// file imports it, and that state is shared by every file of the run. Each test starts from Korean; a test about another language sets it itself.
const { setAppLang } = await import("../webapp.ts");
beforeEach(() => setAppLang("ko"));
