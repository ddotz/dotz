// A lane's fresh session in a worktree without a gate file waits for the harness's bootstrap before its first prompt; a failing or hanging bootstrap never keeps the lane waiting.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { holdWorkOnApiKey } from "../extension/apikey-hold.ts";
import { BOOTSTRAP_LIMIT_MS } from "../extension/harness-gate.ts";
import dotz from "../extension/index.ts";
import { cfg, paths } from "./config.ts";
import { saveProject } from "./projects.ts";
import { codingHarnessEnv, gateBootstrap, gateRulesEnv, harnessGate, harnessInstructions } from "./done-gate.ts";
import * as l from "./lanes.ts";
import { laneMode, resetLaneStateForTest, type LaneMode } from "./lanestate.ts";
import { git } from "./lanetree.ts";
import { routeLanes } from "./routes-lanes.ts";
import { adapters } from "./runtime/index.ts";
import { omo, omoArgs } from "./runtime/omo.ts";
import { EXTENSION as DOTZ_EXTENSION, omp, ompArgv } from "./runtime/omp.ts";
import { advance, realClearTimeout, realSetTimeout } from "./runtime/test-clock.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode, SpawnOpts } from "./runtime/types.ts";

resetLaneStateForTest();
const DATA = process.env.DOTZ_DIR!;
const TMP = mkdtempSync(join(tmpdir(), "dotz-done-gate-"));
const AGENT = join(TMP, "agent");
const PAYLOAD = join(DATA, "dotz-core");
const EXTENSION = join(PAYLOAD, "extensions", "done-gate.ts");
const BOOTSTRAP = join(PAYLOAD, "harness", "gate", "bootstrap.ts");
const STUB_LOG = join(TMP, "stub.log");

// What the real script does for a repo: it takes the worktree path, writes the gate file and the lint kit, and tells what it did.
const STUB = `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const repo = process.argv[2];
appendFileSync(process.env.GATE_STUB_LOG, repo + "\\n");
appendFileSync(process.env.GATE_STUB_LOG + ".home", (process.env.HARNESS_AGENT_HOME ?? "unset") + "\\n");
if (process.env.GATE_STUB_MODE === "hang") setInterval(() => {}, 1000);
else if (process.env.GATE_STUB_MODE === "fail") {
	console.error("no check could run");
	process.exit(3);
} else {
	mkdirSync(join(repo, ".omp", "lint"), { recursive: true });
	writeFileSync(join(repo, ".omp", "gate.json"), "{}\\n");
	writeFileSync(join(repo, ".omp", "lint", "sgconfig.yml"), "ruleDirs: []\\n");
	console.log("bootstrap " + repo + ": created");
}
`;

const PAYLOAD_FILES = ["SHIPPED_FROM", "extensions/done-gate.ts", "extensions/orchestrator-guard.ts", "extensions/harness-tools.ts", "harness/gate/bootstrap.ts"];

function install(dir: string, files = PAYLOAD_FILES): void {
	for (const f of files) {
		mkdirSync(dirname(join(dir, f)), { recursive: true });
		writeFileSync(join(dir, f), f.endsWith("bootstrap.ts") ? STUB : "");
	}
}

class FakeAgent implements AgentProcess {
	pid = 7500;
	// Whether the gate file was already in the worktree when each message arrived.
	sent: { text: string; mode: SendMode; gateFile: boolean }[] = [];
	readonly first = Promise.withResolvers<void>();
	private exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	private queue: AgentEvent[] = [];
	private wake = Promise.withResolvers<void>();
	private ended = false;
	readonly events = (async function* (a: FakeAgent): AsyncGenerator<AgentEvent> {
		for (;;) {
			while (a.queue.length) yield a.queue.shift()!;
			if (a.ended) return;
			await a.wake.promise;
			a.wake = Promise.withResolvers();
		}
	})(this);
	constructor(readonly cwd: string) {}
	emit(ev: AgentEvent): void {
		this.queue.push(ev);
		this.wake.resolve();
	}
	send = (text: string, mode: SendMode) => {
		this.sent.push({ text, mode, gateFile: existsSync(join(this.cwd, ".omp", "gate.json")) });
		this.first.resolve();
	};
	abort = () => {};
	compact = () => {};
	refreshUsage = () => {};
	refreshSession = () => {};
	watchSubagents = () => {};
	kill = () => {
		this.ended = true;
		this.wake.resolve();
		this.exit.resolve(0);
	};
}

const spawns: { opts: SpawnOpts; agent: FakeAgent }[] = [];
function record(opts: SpawnOpts): AgentProcess {
	const agent = new FakeAgent(opts.cwd);
	spawns.push({ opts, agent });
	return agent;
}
const caps: RuntimeAdapter["caps"] = { steer: "native", subagents: "none", contextNumbers: "none", compact: "none", sessionTranscript: true, promptCacheKeepalive: false };
// A runtime that loads the gate (as omp does), and OmO's own adapter with only its start swapped for the recorder: its caps and argv stay the real ones.
const fakes: Record<string, RuntimeAdapter> = {
	fakegate: { id: "omo", caps: { ...caps, doneGate: "extensions" }, start: record, classifyError: omp.classifyError, recentExchanges: () => undefined, detect: async () => ({ installed: true }) },
	fakeplugin: { id: "claude", caps: { ...caps, doneGate: "plugin" }, start: record, classifyError: omp.classifyError, recentExchanges: () => undefined, detect: async () => ({ installed: true }) },
	fakeagy: { id: "agy", caps: { ...caps, doneGate: "agy-plugin" }, start: record, classifyError: omp.classifyError, recentExchanges: () => undefined, detect: async () => ({ installed: true }) },
	fakeomo: { ...omo, start: record },
};

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "GATE_STUB_LOG", "GATE_STUB_MODE", "DOTZ_ALLOW_LIVE", "DOTZ_PORT"];
const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
const savedLanes = cfg.lanes;
const running = new Set<string>();

beforeAll(() => {
	Object.assign(adapters, fakes);
	install(AGENT);
	l.setReportHandler(() => {});
	l.setIdleHandler(() => {});
});
beforeEach(() => {
	// max_active and min_free_disk_gb keep this machine's memory and disk from queueing the lanes of a test.
	cfg.lanes = { ...savedLanes, runtime: "fakegate", max_active: 8, min_free_disk_gb: 0 };
	process.env.PI_CODING_AGENT_DIR = AGENT;
	process.env.OMP_PROFILE = ""; // no named profile, whatever the developer's shell has
	process.env.GATE_STUB_LOG = STUB_LOG;
	process.env.GATE_STUB_MODE = "ok";
	install(PAYLOAD);
	writeFileSync(STUB_LOG, "");
	writeFileSync(`${STUB_LOG}.home`, "");
});
afterEach(async () => {
	for (const n of running) l.stopLane(n);
	running.clear();
	await advance(300);
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});
afterAll(() => {
	for (const id of Object.keys(fakes)) delete adapters[id];
	cfg.lanes = savedLanes;
	resetLaneStateForTest();
	rmSync(PAYLOAD, { recursive: true, force: true });
});

function repoWith(files: Record<string, string> = { "a.txt": "1\n" }): string {
	const repo = mkdtempSync(join(TMP, "repo-"));
	git(repo, "init", "-q", "-b", "main");
	for (const [f, text] of Object.entries(files)) {
		mkdirSync(dirname(join(repo, f)), { recursive: true });
		writeFileSync(join(repo, f), text);
	}
	git(repo, "add", "-A");
	expect(git(repo, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-qm", "one").ok).toBe(true);
	return repo;
}
const exclude = (repo: string) => readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
// The worktree paths the stub was started with, oldest first.
const calls = () => readFileSync(STUB_LOG, "utf8").split("\n").filter(Boolean);
// What the hub log gets from now on.
function hubLog(): () => string {
	const from = existsSync(paths.log) ? statSync(paths.log).size : 0;
	return () => readFileSync(paths.log).subarray(from).toString("utf8");
}
// A wait on a real child process, with a deadline that names the step.
function within<T>(p: Promise<T>, what: string): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	const timer = realSetTimeout(() => reject(new Error(`${what} never came`)), 10_000);
	p.then(resolve, reject).finally(() => realClearTimeout(timer));
	return promise;
}

function launch(name: string, cwd: string, mode?: LaneMode) {
	running.add(name);
	const lane = l.launch(name, cwd, "Fix the thing.\nDone when: the tests pass", undefined, undefined, undefined, undefined, undefined, undefined, mode);
	return { lane, ...spawns.findLast(s => s.opts.lane?.name === name)! };
}
const loadsGate = (opts: SpawnOpts): boolean => ompArgv(opts).join(" ").includes(`--extension ${DOTZ_EXTENSION} --extension ${EXTENSION}`);
const recorded = (name: string): unknown => JSON.parse(readFileSync(join(paths.lanes, name, "lane.json"), "utf8")).mode;

type Tool = { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[] }> };
async function dotzLaneTool(): Promise<{ tool: Tool; url: string; stop: () => void }> {
	const hub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: req => { const url = new URL(req.url); return routeLanes(req, url, url.pathname.split("/").filter(Boolean)).then(r => r ?? new Response("{}", { status: 404 })); } });
	const tools: Tool[] = [];
	const host = new Proxy({ registerTool: (t: Tool) => tools.push(t) } as Record<string, unknown>, { get: (target, key) => (key in target ? target[key as string] : key === "then" || key === "zod" ? undefined : () => undefined) });
	Object.assign(process.env, { DOTZ_ORCHESTRATOR: "1", DOTZ_RUNTIME: "omo" });
	holdWorkOnApiKey({}, true);
	await dotz(host);
	delete process.env.DOTZ_ORCHESTRATOR;
	delete process.env.DOTZ_RUNTIME;
	Object.assign(process.env, { DOTZ_ALLOW_LIVE: "1", DOTZ_PORT: String(hub.port) });
	return { tool: tools.find(t => t.name === "dotz_lane")!, url: `http://127.0.0.1:${hub.port}`, stop: () => void hub.stop(true) };
}
function withSession(lane: { name: string; sessionFile?: string }, file = `${lane.name}.jsonl`): string {
	const session = join(DATA, "omo-agent", "sessions", file);
	mkdirSync(dirname(session), { recursive: true });
	writeFileSync(session, "");
	lane.sessionFile = session;
	return session;
}
async function names(agent: FakeAgent, lane: { name: string }, file: string): Promise<string> {
	const session = join(DATA, "omo-agent", "sessions", file);
	writeFileSync(session, "");
	agent.emit({ type: "session", ref: session });
	await new Promise(r => realSetTimeout(r, 5));
	return session;
}
const saved = (name: string) => JSON.parse(readFileSync(join(paths.lanes, name, "lane.json"), "utf8")) as { sessionFile?: string; harnessSession?: boolean; harnessFingerprint?: string; handoverNext?: string };

test("lanes.harness_gate false: a coding lane is handed no payload, no bootstrap, and its first prompt goes at once", () => {
	cfg.lanes.harness_gate = false;
	expect(harnessGate()).toBeUndefined();
	const { lane, opts, agent } = launch("gate-off", repoWith());
	expect(lane.mode).toBe("coding");
	expect("codingHarness" in opts).toBe(false);
	expect(loadsGate(opts)).toBe(false);
	expect(agent.sent).toHaveLength(1);
	expect(calls()).toEqual([]);
});

test("on with the payload installed: the process is handed its folder, the bootstrap runs with it as the harness home, and the first prompt waits until the bootstrap has written the gate file", async () => {
	expect(harnessGate()).toMatchObject({ dir: PAYLOAD, extension: EXTENSION, bootstrap: BOOTSTRAP });
	const { lane, opts, agent } = launch("gate-on", repoWith());
	expect(opts.codingHarness).toBe(PAYLOAD);
	expect(agent.sent).toHaveLength(0);
	await within(agent.first.promise, "the first prompt");
	expect(agent.sent).toHaveLength(1);
	expect(agent.sent[0]!.text).toContain("Fix the thing.");
	expect(agent.sent[0]!.gateFile).toBe(true);
	expect(calls()).toEqual([lane.worktree!.path]);
	expect(readFileSync(`${STUB_LOG}.home`, "utf8")).toBe(`${PAYLOAD}\n`);
});

test("with lanes.harness_gate unset the mode decides: a lane in a git worktree is a coding lane and has the payload in its omp argv, a lane without a worktree is an assistant lane and has none, a mode asked at launch wins over the folder", async () => {
	expect(cfg.lanes.harness_gate).toBeUndefined();
	const coding = launch("mode-coding", repoWith());
	expect(coding.lane.worktree).toBeDefined();
	expect(coding.lane.mode).toBe("coding");
	expect(loadsGate(coding.opts)).toBe(true);
	await within(coding.agent.first.promise, "the first prompt");
	const assistant = launch("mode-assistant", TMP);
	expect(assistant.lane.worktree).toBeUndefined();
	expect(assistant.lane.mode).toBe("assistant");
	expect("codingHarness" in assistant.opts).toBe(false);
	expect(loadsGate(assistant.opts)).toBe(false);
	expect(assistant.agent.sent).toHaveLength(1);
	const askedCoding = launch("mode-asked-coding", TMP, "coding");
	expect([askedCoding.lane.worktree, askedCoding.lane.mode, loadsGate(askedCoding.opts)]).toEqual([undefined, "coding", true]);
	const askedAssistant = launch("mode-asked-assistant", repoWith(), "assistant");
	expect(askedAssistant.lane.worktree).toBeDefined();
	expect([askedAssistant.lane.mode, "codingHarness" in askedAssistant.opts, loadsGate(askedAssistant.opts)]).toEqual(["assistant", false, false]);
	const listed = l.laneList();
	for (const { lane } of [coding, assistant, askedCoding, askedAssistant]) {
		expect(recorded(lane.name)).toBe(lane.mode);
		expect(listed.find(row => row.name === lane.name)?.mode).toBe(lane.mode);
	}
	expect(calls()).toEqual([coding.lane.worktree!.path]);
});

test("a lane record from before modes has no mode: it reads as coding with a worktree and as assistant without, and the restored lane keeps it when its worktree goes", () => {
	const worktree = { path: join(TMP, "gone-worktree"), repo: TMP, branch: "lane/old-coding", base: "main" };
	expect([laneMode({ worktree }), laneMode({}), laneMode({ mode: "assistant", worktree })]).toEqual(["coding", "assistant", "assistant"]);
	const record = (name: string, extra: object) => {
		mkdirSync(join(paths.lanes, name), { recursive: true });
		writeFileSync(join(paths.lanes, name, "lane.json"), JSON.stringify({ name, cwd: TMP, model: "m", status: "exited", startedAt: "2026-11-01T00:00:00.000Z", reports: 0, ...extra }));
	};
	record("old-coding", { worktree });
	record("old-plain", {});
	l.restoreLanes();
	expect([l.lanes.get("old-coding")?.mode, l.lanes.get("old-plain")?.mode]).toEqual(["coding", "assistant"]);
	l.lanes.get("old-coding")!.worktree = undefined;
	expect(laneMode(l.lanes.get("old-coding")!)).toBe("coding");
	for (const name of ["old-coding", "old-plain"]) l.lanes.delete(name);
});

test("dotz_lane action=mode records the new mode on the lane and restarts its process on the same session: the gate is loaded for coding and left out for assistant, and the same mode again restarts nothing", async () => {
	const { tool, stop } = await dotzLaneTool();
	try {
		const { lane, agent } = launch("mode-switch", repoWith(), "assistant");
		const session = withSession(lane);
		const before = spawns.length;
		expect(loadsGate(spawns.at(-1)!.opts)).toBe(false);
		const to = async (mode: string) => JSON.parse((await tool.execute("c1", { action: "mode", name: "mode-switch", mode })).content[0]!.text);
		expect(await to("coding")).toEqual({ ok: true, mode: "coding", applied: "restarting" });
		expect([lane.mode, recorded("mode-switch")]).toEqual(["coding", "coding"]);
		await within(agent.exited, "the old process to end");
		expect(spawns).toHaveLength(before + 1);
		expect(spawns.at(-1)!.opts.resume).toBe(session);
		expect(loadsGate(spawns.at(-1)!.opts)).toBe(true);
		await within(spawns.at(-1)!.agent.first.promise, "the restarted lane's first message, held for the bootstrap");
		expect(calls()).toEqual([lane.worktree!.path]);
		expect(await to("assistant")).toEqual({ ok: true, mode: "assistant", applied: "restarting" });
		expect([lane.mode, recorded("mode-switch")]).toEqual(["assistant", "assistant"]);
		expect(spawns).toHaveLength(before + 2);
		expect(spawns.at(-1)!.opts.resume).toBe(session);
		expect(loadsGate(spawns.at(-1)!.opts)).toBe(false);
		expect(await to("assistant")).toEqual({ ok: true, mode: "assistant", applied: "unchanged" });
		expect(spawns).toHaveLength(before + 2);
	} finally {
		stop();
	}
});

test("on Claude Code and agy, which fix the harness when a conversation starts, a mode switch and the first coding start of a conversation from before the harness move the lane to a fresh conversation with a handover; omp resumes its own", async () => {
	install(PAYLOAD, [".claude-plugin/plugin.json", "adapters/claude/hooks.json", "adapters/agy/plugin.json", "adapters/agy/hooks.json"]);
	for (const runtime of ["fakeplugin", "fakeagy"]) {
		cfg.lanes = { ...cfg.lanes, runtime };
		const name = `fresh-${runtime}`;
		const { lane, agent } = launch(name, repoWith(), "assistant");
		const session = withSession(lane);
		expect(await l.setLaneMode(name, "coding")).toBe("restarting");
		await within(agent.exited, "the old process to end");
		const coding = spawns.at(-1)!;
		expect([coding.opts.resume, coding.opts.codingHarness]).toEqual([undefined, PAYLOAD]);
		await within(coding.agent.first.promise, "the fresh conversation's first message");
		const first = coding.agent.sent[0]!.text;
		expect(first).toStartWith("[dotz gateway] The coding harness of this session was turned on");
		expect(first).toContain(`[handover] The previous conversation (${session}) was rotated.`);
		expect(lane.handoverNext).toBeUndefined();
		coding.agent.emit({ type: "turn_start" });
		const fresh = await names(coding.agent, lane, `${name}-coding.jsonl`);
		expect(saved(name)).toMatchObject({ sessionFile: fresh, harnessSession: true });
		expect(saved(name).handoverNext).toBeUndefined();
		// The same harness again: a restart resumes the conversation it started.
		await l.restartLane(name);
		expect(spawns.at(-1)!.opts.resume).toBe(fresh);
		expect(await l.setLaneMode(name, "assistant")).toBe("restarting");
		expect([spawns.at(-1)!.opts.resume, "codingHarness" in spawns.at(-1)!.opts]).toEqual([undefined, false]);
	}
	// A coding lane saved before the harness (no harnessSession) gets it in a fresh conversation at its first start; on omp it resumes.
	for (const [runtime, id] of [["fakeplugin", "claude"], ["fakeagy", "agy"], ["fakegate", "omo"]] as const) {
		cfg.lanes = { ...cfg.lanes, runtime };
		const name = `pre-${runtime}`;
		const session = join(DATA, "omo-agent", "sessions", `${name}.jsonl`);
		writeFileSync(session, "");
		mkdirSync(join(paths.lanes, name), { recursive: true });
		writeFileSync(join(paths.lanes, name, "lane.json"), JSON.stringify({ name, cwd: TMP, model: "m", status: "exited", startedAt: "2026-11-01T00:00:00.000Z", reports: 0, mode: "coding", runtime: id, sessionFile: session }));
		l.restoreLanes();
		running.add(name);
		l.sendToLane(name, "[owner via Discord] go on");
		const { opts, agent } = spawns.at(-1)!;
		expect(opts.lane?.name).toBe(name);
		expect(opts.codingHarness).toBe(PAYLOAD);
		expect(opts.resume).toBe(runtime === "fakegate" ? session : undefined);
		await within(agent.first.promise, "the first message");
		expect(agent.sent.at(-1)!.text.includes("The coding harness of this session was turned on")).toBe(runtime !== "fakegate");
	}
});

test("a harness switch reaches the lane record only when the fresh conversation names itself: a park, a gateway restart or a failed start before that resumes nothing in the wrong mode, and the handover reaches the fresh conversation once", async () => {
	install(PAYLOAD, [".claude-plugin/plugin.json", "adapters/claude/hooks.json", "adapters/agy/plugin.json", "adapters/agy/hooks.json"]);
	const switched = async (name: string) => {
		const { lane, agent } = launch(name, repoWith(), "assistant");
		const before = withSession(lane);
		lane.status = "idle";
		expect(await l.setLaneMode(name, "coding")).toBe("restarting");
		await within(agent.exited, "the old process to end");
		return { lane, before, coding: spawns.at(-1)! };
	};
	const freshWithHandover = async (name: string, before: string) => {
		l.sendToLane(name, "[owner via Discord] go on");
		const { opts, agent } = spawns.at(-1)!;
		expect([opts.resume, opts.codingHarness]).toEqual([undefined, PAYLOAD]);
		await within(agent.first.promise, "the first message");
		expect(agent.sent[0]!.text).toContain(`[handover] The previous conversation (${before}) was rotated.`);
		return agent;
	};
	const gatewayRestart = async (name: string) => {
		const lane = l.lanes.get(name)!;
		lane.quiet = true;
		lane.proc?.kill();
		await advance(10);
		l.lanes.delete(name);
		l.restoreLanes();
	};
	for (const runtime of ["fakeplugin", "fakeagy"]) {
		cfg.lanes = { ...cfg.lanes, runtime };
		// Idle switch, then a park: the record still names the assistant conversation as an assistant one.
		const park = await switched(`park-${runtime}`);
		expect(saved(park.lane.name)).toMatchObject({ sessionFile: park.before });
		expect(saved(park.lane.name).harnessSession).toBeUndefined();
		expect(saved(park.lane.name).handoverNext).toBeUndefined();
		expect(l.parkLane(park.lane)).toBe(true);
		await within(park.coding.agent.exited, "the parked process to end");
		await freshWithHandover(park.lane.name, park.before);
		// Idle switch, then a gateway restart before the first prompt.
		const restart = await switched(`restart-${runtime}`);
		await gatewayRestart(restart.lane.name);
		running.add(restart.lane.name);
		await freshWithHandover(restart.lane.name, restart.before);
		// Switched back before the fresh conversation named itself: the old one resumes, with no handover.
		const back = await switched(`back-${runtime}`);
		expect(await l.setLaneMode(back.lane.name, "assistant")).toBe("restarting");
		await within(back.coding.agent.exited, "the coding process to end");
		const resumed = spawns.at(-1)!;
		expect([resumed.opts.resume, "codingHarness" in resumed.opts]).toEqual([back.before, false]);
		l.sendToLane(back.lane.name, "[owner via Discord] go on");
		await within(resumed.agent.first.promise, "the first message");
		expect(resumed.agent.sent[0]!.text).not.toContain("[handover]");
		// A start that fails (agy not logged in) leaves the record as it was.
		const failing = `fail-${runtime}`;
		const { lane, agent } = launch(failing, repoWith(), "assistant");
		const before = withSession(lane);
		lane.status = "idle";
		const start = fakes[runtime]!.start;
		fakes[runtime]!.start = () => {
			throw new Error("not logged in");
		};
		try {
			await l.setLaneMode(failing, "coding");
			await within(agent.exited, "the old process to end");
			expect(lane.proc).toBeUndefined();
		} finally {
			fakes[runtime]!.start = start;
		}
		expect(saved(failing)).toMatchObject({ sessionFile: before });
		expect(saved(failing).harnessSession).toBeUndefined();
		expect(saved(failing).handoverNext).toBeUndefined();
		await freshWithHandover(failing, before);
	}
	// agy names the fresh conversation when it opens: from then on a restart resumes it, and the handover not yet sent goes out once.
	cfg.lanes = { ...cfg.lanes, runtime: "fakeagy" };
	const opened = await switched("opened-fakeagy");
	const fresh = await names(opened.coding.agent, opened.lane, "opened-fakeagy-coding.jsonl");
	expect(saved("opened-fakeagy")).toMatchObject({ sessionFile: fresh, harnessSession: true });
	expect(saved("opened-fakeagy").handoverNext).toContain(`(${opened.before})`);
	await gatewayRestart("opened-fakeagy");
	running.add("opened-fakeagy");
	l.sendToLane("opened-fakeagy", "[owner via Discord] go on");
	const after = spawns.at(-1)!;
	expect(after.opts.resume).toBe(fresh);
	await within(after.agent.first.promise, "the first message");
	expect(after.agent.sent[0]!.text).toContain(`(${opened.before}) was rotated.`);
	// A process that dies before its turn starts has not read it: the next one gets it, and it is gone once a turn started.
	await gatewayRestart("opened-fakeagy");
	running.add("opened-fakeagy");
	l.sendToLane("opened-fakeagy", "[owner via Discord] go on");
	const again = spawns.at(-1)!;
	await within(again.agent.first.promise, "the first message");
	expect(again.agent.sent[0]!.text).toContain(`(${opened.before}) was rotated.`);
	again.agent.emit({ type: "turn_start" });
	await new Promise(r => realSetTimeout(r, 5));
	expect(saved("opened-fakeagy").handoverNext).toBeUndefined();
	// Switched back after the coding conversation named itself and before any prompt: the assistant conversation gets this switch's handover, not the unsent one of the first.
	const twice = await switched("twice-fakeagy");
	const coding = await names(twice.coding.agent, twice.lane, "twice-fakeagy-coding.jsonl");
	expect(await l.setLaneMode("twice-fakeagy", "assistant")).toBe("restarting");
	await within(twice.coding.agent.exited, "the coding process to end");
	l.sendToLane("twice-fakeagy", "[owner via Discord] go on");
	const off = spawns.at(-1)!;
	await within(off.agent.first.promise, "the first message");
	expect(off.agent.sent[0]!.text).toContain(`(${coding}) was rotated.`);
	expect(off.agent.sent[0]!.text).not.toContain(`(${twice.before})`);
});

test("a refused agy start keeps a persisted handover until a real turn of that process starts", async () => {
	install(PAYLOAD, ["adapters/agy/plugin.json", "adapters/agy/hooks.json"]);
	const fakeAgy = join(import.meta.dir, "runtime", "fixtures", "fake-agy.ts");
	chmodSync(fakeAgy, 0o755);
	cfg.lanes = { ...cfg.lanes, runtime: "fakeagy" };
	const name = "refused-agy";
	const { lane, agent } = launch(name, repoWith(), "assistant");
	const before = withSession(lane);
	lane.status = "idle";
	expect(await l.setLaneMode(name, "coding")).toBe("restarting");
	await within(agent.exited, "the old process to end");
	const coding = spawns.at(-1)!;
	const fresh = await names(coding.agent, lane, `${name}-coding.jsonl`);
	expect(saved(name)).toMatchObject({ sessionFile: fresh, harnessSession: true });
	expect(saved(name).handoverNext).toContain(`(${before})`);
	expect(l.parkLane(lane)).toBe(true);
	await within(coding.agent.exited, "the parked process to end");

	const logFile = join(TMP, `${name}-agy.log`);
	const savedAgy = { DOTZ_AGY: process.env.DOTZ_AGY, FAKE_AGY_AUTH: process.env.FAKE_AGY_AUTH, FAKE_AGY_LOG: process.env.FAKE_AGY_LOG };
	cfg.lanes = { ...cfg.lanes, runtime: "agy" };
	const waitUntil = (pred: () => boolean, what: string) =>
		within(
			new Promise<void>(resolve => {
				const poll = () => (pred() ? resolve() : realSetTimeout(poll, 10));
				poll();
			}),
			what,
		);
	try {
		Object.assign(process.env, { DOTZ_AGY: fakeAgy, FAKE_AGY_AUTH: "0", FAKE_AGY_LOG: logFile });
		l.sendToLane(name, "[owner via Discord] go on");
		await waitUntil(() => l.lanes.get(name)?.status === "rate-limited", "the refused start to pause the lane");
		expect(l.lanes.get(name)?.handoverNext).toContain(`(${before})`);
		expect(saved(name).handoverNext).toContain(`(${before})`);

		const cur = l.lanes.get(name)!;
		cur.quiet = true;
		clearTimeout(cur.resumeTimer);
		cur.resumeTimer = undefined;
		const refused = cur.proc;
		refused?.kill(true);
		if (refused) await within(refused.exited, "the refused process to exit");
		await advance(10);
		writeFileSync(logFile, "");
		process.env.FAKE_AGY_AUTH = "1";
		l.lanes.delete(name);
		l.restoreLanes();
		running.add(name);
		await waitUntil(() => l.lanes.get(name)?.status === "idle", "the resumed real turn to finish");
		expect(l.lanes.get(name)?.handoverNext).toBeUndefined();
		expect(saved(name).handoverNext).toBeUndefined();
		const prompts = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(m => m.method === "session/prompt");
		expect(prompts[0]?.params?.prompt?.[0]?.text).toContain(`[handover] The previous conversation (${before}) was rotated.`);
	} finally {
		for (const [k, v] of Object.entries(savedAgy)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
});

test("a runtime that says its user setup needs the old start gets no payload in a coding lane, and the hub says why once per start", () => {
	install(PAYLOAD, [".claude-plugin/plugin.json", "adapters/claude/hooks.json"]);
	cfg.lanes = { ...cfg.lanes, runtime: "fakeplugin" };
	const said = hubLog();
	fakes.fakeplugin!.harnessBlocked = () => "settings.json: apiKeyHelper";
	try {
		const { lane, opts, agent } = launch("blocked", repoWith());
		expect(lane.mode).toBe("coding");
		expect("codingHarness" in opts).toBe(false);
		expect(agent.sent).toHaveLength(1);
		expect(calls()).toEqual([]);
		expect(said().split("lane blocked starts without the coding harness, as before it: settings.json: apiKeyHelper")).toHaveLength(2);
	} finally {
		delete fakes.fakeplugin!.harnessBlocked;
	}
	expect(launch("unblocked", repoWith()).opts.codingHarness).toBe(PAYLOAD);
});

test("dotz_lane action=mode on a stopped lane takes effect at its next start; a mode that is not one of the two, and a runtime that cannot load the gate, are refused with the lane unchanged", async () => {
	const { tool, url, stop } = await dotzLaneTool();
	try {
		const { lane } = launch("mode-stopped", repoWith(), "assistant");
		withSession(lane);
		l.stopLane("mode-stopped");
		await advance(300);
		const before = spawns.length;
		const out = JSON.parse((await tool.execute("c2", { action: "mode", name: "mode-stopped", mode: "coding" })).content[0]!.text);
		expect(out).toEqual({ ok: true, mode: "coding", applied: "next-start" });
		expect([lane.mode, recorded("mode-stopped"), spawns.length]).toEqual(["coding", "coding", before]);
		l.sendToLane("mode-stopped", "[owner via Discord] one more tweak");
		expect(spawns).toHaveLength(before + 1);
		expect(loadsGate(spawns.at(-1)!.opts)).toBe(true);
		const bad = await fetch(`${url}/api/lanes/mode-stopped/mode`, { method: "POST", body: JSON.stringify({ mode: "fast" }) });
		expect([bad.status, await bad.json()]).toEqual([400, { error: "mode must be coding or assistant" }]);
		const badLaunch = await fetch(`${url}/api/lanes`, { method: "POST", body: JSON.stringify({ name: "mode-bad", mode: "fast" }) });
		expect(badLaunch.status).toBe(400);
		cfg.lanes = { ...cfg.lanes, runtime: "fakeomo" };
		await expect(tool.execute("c3", { action: "mode", name: "mode-stopped", mode: "assistant" })).rejects.toThrow(/cannot load the coding harness/);
		expect([lane.mode, recorded("mode-stopped")]).toEqual(["coding", "coding"]);
	} finally {
		stop();
	}
});

test("the files the bootstrap writes stay out of git status; info/exclude gets its two lines once, however many lanes the repo has", async () => {
	const repo = repoWith();
	const first = launch("gate-ex-1", repo);
	await within(first.agent.first.promise, "the first lane's prompt");
	const second = launch("gate-ex-2", repo);
	await within(second.agent.first.promise, "the second lane's prompt");
	expect(exclude(repo).split("\n").filter(x => x.startsWith("/.omp/"))).toEqual(["/.omp/gate.json", "/.omp/lint/"]);
	for (const lane of [first.lane, second.lane]) {
		expect(existsSync(join(lane.worktree!.path, ".omp", "lint", "sgconfig.yml"))).toBe(true);
		expect(git(lane.worktree!.path, "status", "--porcelain").out).toBe("");
	}
});

test("an exclude file without a final newline keeps its line, and a path the repo tracks at HEAD is not excluded", async () => {
	const repo = repoWith({ "a.txt": "1\n", ".omp/lint/rules/r.yml": "id: r\n" });
	writeFileSync(join(repo, ".git", "info", "exclude"), "# mine");
	const { lane, agent } = launch("gate-ex-tracked", repo);
	await within(agent.first.promise, "the first prompt");
	expect(exclude(repo)).toBe("# mine\n/.omp/gate.json\n");
	expect(git(lane.worktree!.path, "status", "--porcelain").out).toBe("?? .omp/lint/sgconfig.yml");
});

test("a worktree that already has the gate file is left alone: no bootstrap, no hold, no exclude line", () => {
	const repo = repoWith({ "a.txt": "1\n", ".omp/gate.json": "{}\n" });
	const before = exclude(repo);
	const { opts, agent } = launch("gate-has", repo);
	expect(opts.codingHarness).toBe(PAYLOAD);
	expect(agent.sent).toHaveLength(1);
	expect(calls()).toEqual([]);
	expect(exclude(repo)).toBe(before);
});

test("gateBootstrap reuses a valid untracked base-repo .omp/gate.json without spawning bootstrap.ts and falls back when invalid", async () => {
	const repo = repoWith();
	mkdirSync(join(repo, ".omp", "lint"), { recursive: true });
	const gateJson = JSON.stringify({ checks: ["bun test"] }, null, 2) + "\n";
	writeFileSync(join(repo, ".omp", "gate.json"), gateJson);
	writeFileSync(join(repo, ".omp", "lint", "sgconfig.yml"), "ruleDirs: []\n");

	const { lane, opts, agent } = launch("gate-reuse", repo);
	expect(opts.codingHarness).toBe(PAYLOAD);
	// Prompt went immediately with no bootstrap hold or stub invocation.
	expect(agent.sent).toHaveLength(1);
	expect(agent.sent[0]!.gateFile).toBe(true);
	expect(calls()).toEqual([]);
	expect(readFileSync(join(lane.worktree!.path, ".omp", "gate.json"), "utf8")).toBe(gateJson);
	expect(existsSync(join(lane.worktree!.path, ".omp", "lint", "sgconfig.yml"))).toBe(true);
	expect(exclude(repo).split("\n").filter(x => x.startsWith("/.omp/"))).toEqual(["/.omp/gate.json", "/.omp/lint/"]);
	expect(git(lane.worktree!.path, "status", "--porcelain").out).toBe("");

	// Corrupt base gate.json must not be reused: falls back to running bootstrap.ts.
	const badRepo = repoWith();
	mkdirSync(join(badRepo, ".omp"), { recursive: true });
	writeFileSync(join(badRepo, ".omp", "gate.json"), "{broken");
	const bad = launch("gate-reuse-bad", badRepo);
	expect(bad.agent.sent).toHaveLength(0);
	await within(bad.agent.first.promise, "fallback bootstrap after corrupt base gate.json");
	expect(calls()).toEqual([bad.lane.worktree!.path]);
});

test("a payload that is not installed, or only half of it, does nothing, and the omp agent folder is never a fallback", () => {
	for (const gone of [BOOTSTRAP, EXTENSION]) {
		rmSync(gone);
		expect(harnessGate()).toBeUndefined();
		install(PAYLOAD);
	}
	rmSync(PAYLOAD, { recursive: true });
	expect(existsSync(join(AGENT, "extensions", "done-gate.ts"))).toBe(true);
	expect(harnessGate()).toBeUndefined();
	const { opts, agent } = launch("gate-none", repoWith());
	expect("codingHarness" in opts).toBe(false);
	expect(ompArgv(opts).some(a => a.startsWith(AGENT))).toBe(false);
	expect(agent.sent).toHaveLength(1);
	expect(calls()).toEqual([]);
});

test("a runtime that loads the payload as a Claude Code plugin gets it only when the payload is one, and then the same bootstrap runs before its first prompt", async () => {
	cfg.lanes = { ...cfg.lanes, runtime: "fakeplugin" };
	expect(harnessGate("plugin")).toBeUndefined();
	const without = launch("plugin-none", repoWith());
	expect("codingHarness" in without.opts).toBe(false);
	expect(without.agent.sent).toHaveLength(1);
	expect(calls()).toEqual([]);
	install(PAYLOAD, [".claude-plugin/plugin.json", "adapters/claude/hooks.json"]);
	expect(harnessGate("plugin")).toMatchObject({ dir: PAYLOAD, plugin: PAYLOAD });
	const { lane, opts, agent } = launch("plugin-on", repoWith());
	expect(opts.codingHarness).toBe(PAYLOAD);
	await within(agent.first.promise, "the first prompt");
	expect(agent.sent[0]!.gateFile).toBe(true);
	expect(calls()).toEqual([lane.worktree!.path]);
	withSession(lane);
	expect(await l.setLaneMode("plugin-on", "assistant")).toBe("restarting");
	expect("codingHarness" in spawns.at(-1)!.opts).toBe(false);
});

test("a runtime that loads the payload as an agy plugin gets it only when the payload holds the agy adapter's manifest and hook list", async () => {
	cfg.lanes = { ...cfg.lanes, runtime: "fakeagy" };
	install(PAYLOAD, [".claude-plugin/plugin.json", "adapters/claude/hooks.json"]);
	expect(harnessGate("agy-plugin")).toBeUndefined();
	expect("codingHarness" in launch("agy-none", repoWith()).opts).toBe(false);
	install(PAYLOAD, ["adapters/agy/plugin.json", "adapters/agy/hooks.json"]);
	expect(harnessGate("agy-plugin")).toMatchObject({ dir: PAYLOAD, agyPlugin: join(PAYLOAD, "adapters", "agy") });
	const { lane, opts, agent } = launch("agy-on", repoWith());
	expect(opts.codingHarness).toBe(PAYLOAD);
	await within(agent.first.promise, "the first prompt");
	expect(calls()).toEqual([lane.worktree!.path]);
	withSession(lane);
	expect(await l.setLaneMode("agy-on", "assistant")).toBe("restarting");
	expect("codingHarness" in spawns.at(-1)!.opts).toBe(false);
});

test("the note that the payload is missing is for an owner who set the key to true: the default on says nothing, true says it once", () => {
	rmSync(PAYLOAD, { recursive: true });
	const said = hubLog();
	expect(harnessGate()).toBeUndefined();
	expect(said()).not.toContain("is not there");
	cfg.lanes.harness_gate = true;
	expect(harnessGate()).toBeUndefined();
	expect(harnessGate()).toBeUndefined();
	expect(said().split(`lanes.harness_gate is true, but the coding harness dotz installs under ${DATA} at gateway start is not there`)).toHaveLength(2);
});

test("the omp profile and agent folder variables play no part: the payload is found in the data dir and nowhere else", () => {
	const home = mkdtempSync(join(TMP, "home-"));
	install(join(home, ".omp", "profiles", "work", "agent"));
	process.env.HOME = home;
	process.env.OMP_PROFILE = "work";
	delete process.env.PI_CODING_AGENT_DIR;
	expect(harnessGate()?.dir).toBe(PAYLOAD);
	rmSync(PAYLOAD, { recursive: true });
	expect(harnessGate()).toBeUndefined();
});

test("a bootstrap that fails still lets the lane start; the exit code and the script's words go to the hub log", async () => {
	process.env.GATE_STUB_MODE = "fail";
	const said = hubLog();
	const { lane, agent } = launch("gate-fail", repoWith());
	await within(agent.first.promise, "the first prompt");
	expect(agent.sent[0]!.gateFile).toBe(false);
	expect(calls()).toEqual([lane.worktree!.path]);
	expect(said()).toContain("lane gate-fail: harness bootstrap exited 3");
	expect(said()).toContain("no check could run");
});

test("a bootstrap that hangs is killed at the limit, and the lane starts then, not before", async () => {
	process.env.GATE_STUB_MODE = "hang";
	const said = hubLog();
	const { agent } = launch("gate-hang", repoWith());
	await advance(BOOTSTRAP_LIMIT_MS - 1000);
	expect(agent.sent).toHaveLength(0);
	await advance(1000);
	await within(agent.first.promise, "the first prompt after the limit");
	expect(agent.sent).toHaveLength(1);
	expect(said()).toContain("lane gate-hang: harness bootstrap timed out");
});

test("a lane that resumes its session is not bootstrapped again, and still loads the gate", async () => {
	process.env.GATE_STUB_MODE = "fail";
	const { lane, agent } = launch("gate-resume", repoWith());
	await within(agent.first.promise, "the first prompt");
	const session = join(DATA, "omo-agent", "sessions", "gate-resume.jsonl");
	mkdirSync(dirname(session), { recursive: true });
	writeFileSync(session, "");
	lane.sessionFile = session;
	l.stopLane("gate-resume");
	await advance(300);
	const before = spawns.length;
	l.sendToLane("gate-resume", "[owner via Discord] one more tweak");
	expect(spawns).toHaveLength(before + 1);
	const resumed = spawns.at(-1)!;
	expect(resumed.opts.resume).toBe(session);
	expect(resumed.opts.codingHarness).toBe(PAYLOAD);
	expect(resumed.agent.sent).toHaveLength(1);
	expect(calls()).toHaveLength(1);
});

test("messages to a held process go in the order they were sent once the bootstrap is done, later ones go straight through, and a worktree gets one bootstrap", async () => {
	const worktree = repoWith();
	const gate = harnessGate()!;
	const sent: string[] = [];
	const done = Promise.withResolvers<void>();
	const proc = () => ({
		send: (text: string, mode: SendMode) => {
			sent.push(`${mode}:${text}`);
			if (sent.length === 3) done.resolve();
		},
	});
	const a = gateBootstrap(proc(), gate, { name: "gate-a", worktree: { path: worktree } });
	const b = gateBootstrap(proc(), gate, { name: "gate-b", worktree: { path: worktree } });
	a.send("one", "prompt");
	a.send("two", "steer");
	b.send("other", "prompt");
	expect(sent).toEqual([]);
	await within(done.promise, "the held messages");
	expect(sent).toEqual(["prompt:one", "steer:two", "prompt:other"]);
	a.send("three", "followUp");
	expect(sent.at(-1)).toBe("followUp:three");
	expect(calls()).toEqual([worktree]);
});

test("OmO lanes are untouched: with the setting on and the payload installed, a lane's spawn options, argv and prompt equal those with it off", async () => {
	cfg.lanes = { ...cfg.lanes, runtime: "fakeomo" };
	const repo = repoWith();
	const run = async (on: boolean) => {
		cfg.lanes = { ...cfg.lanes, harness_gate: on };
		const { opts, agent } = launch("omo-same", repo);
		const out = { opts: JSON.stringify(opts), argv: omoArgs(opts), sent: agent.sent.map(s => `${s.mode}:${s.text}`), field: "codingHarness" in opts };
		l.stopLane("omo-same");
		await advance(300);
		return out;
	};
	const off = await run(false);
	const on = await run(true);
	expect(on).toEqual(off);
	expect(on.field).toBe(false);
	expect(on.sent).toHaveLength(1); // the prompt went at once
	expect(calls()).toEqual([]); // and no bootstrap ran
	expect(omoArgs({ ...JSON.parse(on.opts), codingHarness: PAYLOAD })).toEqual(on.argv); // the OmO argv builder ignores the field even if it were handed one
	expect(omo.caps.doneGate).toBeUndefined();
});

test("lanes.gate_rules maps enabled toggles to DONE_GATE_* env vars and omits them by default", () => {
	delete cfg.lanes.gate_rules;
	expect(gateRulesEnv()).toEqual({});
	expect(codingHarnessEnv(PAYLOAD)).toEqual({ HARNESS_AGENT_HOME: PAYLOAD, DOTZ_CODING_HARNESS: PAYLOAD });

	cfg.lanes.gate_rules = { no_comments: false, strict_forms: false, mistakes: false };
	expect(gateRulesEnv()).toEqual({});
	expect(codingHarnessEnv(PAYLOAD)).toEqual({ HARNESS_AGENT_HOME: PAYLOAD, DOTZ_CODING_HARNESS: PAYLOAD });

	cfg.lanes.gate_rules = { no_comments: true, strict_forms: false, mistakes: true };
	expect(gateRulesEnv()).toEqual({ DONE_GATE_NO_COMMENTS: "1", DONE_GATE_MISTAKES: "1" });
	expect(codingHarnessEnv(PAYLOAD)).toEqual({
		HARNESS_AGENT_HOME: PAYLOAD,
		DOTZ_CODING_HARNESS: PAYLOAD,
		DONE_GATE_NO_COMMENTS: "1",
		DONE_GATE_MISTAKES: "1",
	});

	cfg.lanes.gate_rules = { no_comments: true, strict_forms: true, mistakes: true };
	expect(codingHarnessEnv(PAYLOAD)).toEqual({
		HARNESS_AGENT_HOME: PAYLOAD,
		DOTZ_CODING_HARNESS: PAYLOAD,
		DONE_GATE_NO_COMMENTS: "1",
		DONE_GATE_STRICT_FORMS: "1",
		DONE_GATE_MISTAKES: "1",
	});
});

test("harnessInstructions includes extra alwaysApply rules in sorted order and omits skill:// note for an empty skills dir", () => {
	const dir = mkdtempSync(join(TMP, "inst-"));
	mkdirSync(join(dir, "rules"), { recursive: true });
	mkdirSync(join(dir, "skills"), { recursive: true });
	writeFileSync(join(dir, "AGENTS.md"), "# Top\n");
	writeFileSync(join(dir, "rules", "harness-rules.md"), "---\nalwaysApply: true\n---\n# Harness\n");
	writeFileSync(join(dir, "rules", "b-rule.md"), "---\nalwaysApply: true\n---\nRule B\n");
	writeFileSync(join(dir, "rules", "a-rule.md"), "---\nalwaysApply: true\n---\nRule A\n");
	writeFileSync(join(dir, "rules", "scoped.md"), "---\nscope: ts\n---\nScoped only\n");

	const emptySkills = harnessInstructions(dir);
	expect(emptySkills).toBe("# Top\n\n# Harness\n\nRule A\n\nRule B\n");
	expect(emptySkills).not.toContain("skill://<name>");

	mkdirSync(join(dir, "skills", "demo"), { recursive: true });
	writeFileSync(join(dir, "skills", "demo", "SKILL.md"), "demo\n");
	const withSkills = harnessInstructions(dir);
	expect(withSkills).toContain(`\`${join(dir, "skills")}/<name>/SKILL.md\``);
});

test("harnessFingerprint rotates Claude/agy sessions when skill_packs or gate_rules change, keeps HARNESS_AGENT_HOME on coreDir, handles legacy lanes gracefully, and lets omp resume without rotating", async () => {
	install(PAYLOAD, [".claude-plugin/plugin.json", "adapters/claude/hooks.json", "adapters/agy/plugin.json", "adapters/agy/hooks.json"]);
	const packDir = join(DATA, "skill-packs", "test-pack");
	mkdirSync(join(packDir, "skills", "demo"), { recursive: true });
	writeFileSync(join(packDir, "skills", "demo", "SKILL.md"), "v1\n");

	try {
		for (const runtime of ["fakeplugin", "fakeagy"]) {
			cfg.lanes = { ...cfg.lanes, runtime, skill_packs: [] };
			delete cfg.lanes.gate_rules;
			const name = `fp-${runtime}`;
			const repo = repoWith();
			const { lane, opts, agent } = launch(name, repo, "coding");
			expect(opts.codingHarness).toBe(PAYLOAD);
			expect(opts.codingHarnessHome).toBeUndefined();
			const baseFp = saved(name).harnessFingerprint;
			expect(baseFp).toMatch(/^[0-9a-f]{16}$/);
			expect(saved(name).harnessSession).toBe(true);
			await within(agent.first.promise, "base first prompt");
			const s1 = await names(agent, lane, `${name}-s1.jsonl`);

			// Unchanged harness: resumes without rotation.
			await l.restartLane(name);
			expect(spawns.at(-1)!.opts.resume).toBe(s1);

			// Add skill_packs -> fingerprint changes -> rotates with handover, codingHarness = compiled, codingHarnessHome = PAYLOAD.
			cfg.lanes = { ...cfg.lanes, skill_packs: ["test-pack"] };
			await l.restartLane(name);
			const packed = spawns.at(-1)!;
			expect(packed.opts.resume).toBeUndefined();
			expect(packed.opts.codingHarness).toStartWith(join(DATA, "compiled-packs"));
			expect(packed.opts.codingHarnessHome).toBe(PAYLOAD);
			// Before the new conversation names itself, lane.json keeps the old fingerprint.
			expect(saved(name).harnessFingerprint).toBe(baseFp);
			const s2 = await names(packed.agent, lane, `${name}-s2.jsonl`);
			const packFp = saved(name).harnessFingerprint;
			expect(packFp).toMatch(/^[0-9a-f]{16}$/);
			expect(packFp).not.toBe(baseFp);

			// Same pack again -> resumes s2 without rotation.
			await l.restartLane(name);
			expect(spawns.at(-1)!.opts.resume).toBe(s2);

			// Toggle gate_rules -> fingerprint changes -> rotates again.
			cfg.lanes = { ...cfg.lanes, gate_rules: { no_comments: true } };
			await l.restartLane(name);
			const ruled = spawns.at(-1)!;
			expect(ruled.opts.resume).toBeUndefined();
			await names(ruled.agent, lane, `${name}-s3.jsonl`);
			expect(saved(name).harnessFingerprint).not.toBe(packFp);
		}

		// Legacy lane (harnessSession: true, no harnessFingerprint): adopts without rotating when skill_packs is empty; rotates when packs are active.
		for (const [label, packs, expectRotate] of [
			["legacy-adopt", [], false],
			["legacy-rotate", ["test-pack"], true],
		] as const) {
			cfg.lanes = { ...cfg.lanes, runtime: "fakeplugin", skill_packs: [...packs] };
			delete cfg.lanes.gate_rules;
			const session = join(DATA, "omo-agent", "sessions", `${label}.jsonl`);
			writeFileSync(session, "");
			mkdirSync(join(paths.lanes, label), { recursive: true });
			writeFileSync(join(paths.lanes, label, "lane.json"), JSON.stringify({ name: label, cwd: TMP, model: "m", status: "exited", startedAt: "2026-11-01T00:00:00.000Z", reports: 0, mode: "coding", runtime: "claude", sessionFile: session, harnessSession: true }));
			l.restoreLanes();
			running.add(label);
			l.sendToLane(label, "[owner via Discord] continue");
			const spawned = spawns.at(-1)!;
			expect(spawned.opts.resume).toBe(expectRotate ? undefined : session);
			if (!expectRotate) expect(saved(label).harnessFingerprint).toMatch(/^[0-9a-f]{16}$/);
		}

		// omp (extensions): resumes without rotating even when skill_packs changes, and updates harnessFingerprint.
		cfg.lanes = { ...cfg.lanes, runtime: "fakegate", skill_packs: [] };
		delete cfg.lanes.gate_rules;
		const ompLane = launch("fp-omp", repoWith(), "coding");
		await within(ompLane.agent.first.promise, "omp first prompt");
		const ompSession = withSession(ompLane.lane, "fp-omp.jsonl");
		const ompFp1 = saved("fp-omp").harnessFingerprint;
		cfg.lanes = { ...cfg.lanes, skill_packs: ["test-pack"] };
		await l.restartLane("fp-omp");
		const ompResumed = spawns.at(-1)!;
		expect(ompResumed.opts.resume).toBe(ompSession);
		expect(ompResumed.opts.codingHarness).toStartWith(join(DATA, "compiled-packs"));
		expect(ompResumed.opts.codingHarnessHome).toBe(PAYLOAD);
		expect(saved("fp-omp").harnessFingerprint).not.toBe(ompFp1);
	} finally {
		rmSync(packDir, { recursive: true, force: true });
		rmSync(join(DATA, "compiled-packs"), { recursive: true, force: true });
		delete cfg.lanes.skill_packs;
		delete cfg.lanes.gate_rules;
	}
});

test("per-project skill_packs override rotates Claude/agy sessions when changed and resets cleanly on null", async () => {
	install(PAYLOAD, [".claude-plugin/plugin.json", "adapters/claude/hooks.json"]);
	const packDir = join(DATA, "skill-packs", "proj-pack");
	mkdirSync(join(packDir, "skills", "s1"), { recursive: true });
	mkdirSync(join(packDir, "skills", "s2"), { recursive: true });
	writeFileSync(join(packDir, "skills", "s1", "SKILL.md"), "s1\n");
	writeFileSync(join(packDir, "skills", "s2", "SKILL.md"), "s2\n");
	const projectsFile = join(DATA, "projects.json");
	try {
		cfg.lanes = { ...cfg.lanes, runtime: "fakeplugin", skill_packs: [] };
		delete cfg.lanes.gate_rules;
		const repo = repoWith();
		const name = "fp-proj-override";
		const { lane, agent } = launch(name, repo, "coding");
		lane.home = "ch:9001";
		await within(agent.first.promise, "first prompt");
		const s1 = await names(agent, lane, `${name}-s1.jsonl`);
		const fpBase = saved(name).harnessFingerprint;

		// Setting project skill_packs rotates the session and mounts the compiled pack.
		saveProject({ key: "ch:9001", skill_packs: ["proj-pack"] });
		await l.restartLane(name);
		const withPack = spawns.at(-1)!;
		expect(withPack.opts.resume).toBeUndefined();
		expect(withPack.opts.codingHarness).toStartWith(join(DATA, "compiled-packs"));
		const s2 = await names(withPack.agent, lane, `${name}-s2.jsonl`);
		const fpPack = saved(name).harnessFingerprint;
		expect(fpPack).not.toBe(fpBase);

		// Disabling one skill inside the project's pack rotates again.
		saveProject({ key: "ch:9001", skill_packs: [{ pack: "proj-pack", disabled: ["s2"] }] });
		await l.restartLane(name);
		const filtered = spawns.at(-1)!;
		expect(filtered.opts.resume).toBeUndefined();
		await names(filtered.agent, lane, `${name}-s3.jsonl`);
		const fpFiltered = saved(name).harnessFingerprint;
		expect(fpFiltered).not.toBe(fpPack);
		expect(s2).not.toBe(s1);

		// Clearing project override back to null inherits empty global skill_packs and rotates back to base fingerprint.
		saveProject({ key: "ch:9001", skill_packs: null });
		await l.restartLane(name);
		const back = spawns.at(-1)!;
		expect(back.opts.resume).toBeUndefined();
		expect(back.opts.codingHarness).toBe(PAYLOAD);
		await names(back.agent, lane, `${name}-s4.jsonl`);
		expect(saved(name).harnessFingerprint).toBe(fpBase);
	} finally {
		rmSync(packDir, { recursive: true, force: true });
		rmSync(join(DATA, "compiled-packs"), { recursive: true, force: true });
		rmSync(projectsFile, { force: true });
		delete cfg.lanes.skill_packs;
		delete cfg.lanes.gate_rules;
	}
});
