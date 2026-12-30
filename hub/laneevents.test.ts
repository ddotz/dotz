import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as Lanes from "./lanes.ts";
import { cfg } from "./config.ts";
import { adapters } from "./runtime/index.ts";
import { omp } from "./runtime/omp.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import { portOf } from "./lanestate.ts";
import { COMPACT_TIMEOUT_MS } from "./lanerun.ts";
import { FakeAgent } from "./test-helpers.ts";
import type { AgentEvent, RuntimeAdapter, SpawnOpts } from "./runtime/types.ts";

const DATA = process.env.DOTZ_DIR!;
const l: typeof Lanes = await import("./lanes.ts");
(await import("./lanestate.ts")).resetLaneStateForTest();

const spawns: FakeAgent[] = [];
const agyAdapter: RuntimeAdapter = {
	id: "agy",
	caps: { steer: "native", subagents: "live", contextNumbers: "exact", compact: "slash", sessionTranscript: true, promptCacheKeepalive: false, contextLimit: "rotate" },
	start(opts) {
		const agent = new FakeAgent(opts);
		spawns.push(agent);
		return agent;
	},
	classifyError: omp.classifyError,
	recentExchanges: () => "owner: keep going",
	detect: async () => ({ installed: true }),
};

const compactAdapter: RuntimeAdapter = {
	id: "omp",
	caps: { steer: "native", subagents: "live", contextNumbers: "exact", compact: "rpc", sessionTranscript: true, promptCacheKeepalive: false, contextLimit: "compact" },
	start(opts) {
		const agent = new FakeAgent(opts);
		spawns.push(agent);
		return agent;
	},
	classifyError: omp.classifyError,
	recentExchanges: () => "owner: finish up",
	detect: async () => ({ installed: true }),
};

const savedCfg = { lanes: cfg.lanes };
const reports: string[] = [];
const CWD = join(DATA, "laneevents-work");

beforeAll(() => {
	mkdirSync(CWD, { recursive: true });
	adapters.fakeagy = agyAdapter;
	adapters.fakecompact = compactAdapter;
	l.setReportHandler((_lane, text) => void reports.push(text));
	l.setIdleHandler(() => {});
	l.setNoticeHandler(() => {});
});
afterAll(() => {
	delete adapters.fakeagy;
	delete adapters.fakecompact;
	Object.assign(cfg, savedCfg);
});

async function idleLane(name: string, runtime: "fakeagy" | "fakecompact"): Promise<{ lane: Lanes.Lane; agent: FakeAgent }> {
	cfg.lanes = { ...cfg.lanes, runtime, compact_at: 400_000 };
	const lane = l.launch(name, CWD, "Build it.\nDone when: tests pass");
	const agent = spawns.at(-1)!;
	const session = join(DATA, `${name}.jsonl`);
	writeFileSync(session, "{}\n");
	await agent.push({ type: "session", ref: session }, { type: "turn_start" }, { type: "assistant", text: "ready", stop: "stop" }, { type: "turn_end" });
	expect(lane.status).toBe("idle");
	return { lane, agent };
}

test("agy (contextLimit: rotate) rotates with handover instead of sending /compact when compactDue is true", async () => {
	const { lane, agent } = await idleLane("ev-agy-rotate", "fakeagy");
	const before = spawns.length;
	await agent.push({ type: "turn_start" }, { type: "usage", tokens: 450_000, window: 1_000_000 }, { type: "assistant", text: "[run] step 1", stop: "stop" }, { type: "turn_end" });
	await flush();
	expect(agent.compacts).toBe(0);
	expect(spawns.length).toBe(before + 1);
	const next = spawns.at(-1)!;
	expect(next.opts.resume).toBeUndefined();
	expect(next.sent.at(-1)?.text).toContain("[handover]");
	expect(lane.proc).toBe(next);
	l.stopLane("ev-agy-rotate");
	await flush();
});

test("portOf(lane).idle() is false while subagents or awaitingAsync are active, blocking compaction and rotation", async () => {
	const { lane, agent } = await idleLane("ev-sub-gate", "fakeagy");
	expect(portOf(lane).idle()).toBe(true);
	await agent.push({ type: "subagent", update: { id: "sub-1", description: "worker", status: "running" } });
	expect(portOf(lane).idle()).toBe(false);
	const before = spawns.length;
	await agent.push({ type: "turn_start" }, { type: "usage", tokens: 500_000, window: 1_000_000 }, { type: "assistant", text: "[run] waiting", stop: "stop" }, { type: "turn_end" });
	await flush();
	expect(agent.compacts).toBe(0);
	expect(spawns.length).toBe(before);

	await agent.push({ type: "subagent", update: { id: "sub-1", description: "worker", status: "done" } });
	agent.awaiting = true;
	expect(portOf(lane).idle()).toBe(false);
	agent.awaiting = false;
	expect(portOf(lane).idle()).toBe(true);

	await agent.push({ type: "turn_start" }, { type: "assistant", text: "[run] done waiting", stop: "stop" }, { type: "turn_end" });
	await flush();
	expect(spawns.length).toBe(before + 1);
	l.stopLane("ev-sub-gate");
	await flush();
});

test("compaction deadline watchdog abandons a hung compaction after COMPACT_TIMEOUT_MS and recovers", async () => {
	const { lane, agent } = await idleLane("ev-compact-deadline", "fakecompact");
	const before = spawns.length;
	await agent.push({ type: "turn_start" }, { type: "usage", tokens: 450_000, window: 1_000_000 }, { type: "assistant", text: "[run] working", stop: "stop" }, { type: "turn_end" });
	expect(agent.compacts).toBe(1);
	expect(lane.ctx.compaction.state).toBe("compacting");
	await advance(COMPACT_TIMEOUT_MS + 1000);
	await flush();
	expect(lane.ctx.compaction.state).not.toBe("compacting");
	expect(spawns.length).toBe(before + 1);
	l.stopLane("ev-compact-deadline");
	await flush();
});

test("repeated compaction failure past compactAt rotates to a fresh session with handover instead of looping recoveries", async () => {
	const { lane, agent } = await idleLane("ev-compact-repeat", "fakecompact");
	const before = spawns.length;
	await agent.push({ type: "turn_start" }, { type: "usage", tokens: 450_000, window: 1_000_000 }, { type: "assistant", text: "[run] heavy", stop: "stop" }, { type: "turn_end" });
	expect(agent.compacts).toBe(1);
	const failEv: AgentEvent = { type: "compaction", state: "error", error: "Compaction failed: context too large", requested: true };
	await agent.push(failEv);
	expect(spawns.length).toBe(before);
	await agent.push(failEv);
	await flush();
	expect(spawns.length).toBe(before + 1);
	const next = spawns.at(-1)!;
	expect(next.opts.resume).toBeUndefined();
	expect(next.sent.at(-1)?.text).toContain("[handover]");
	expect(lane.recoveries ?? []).toHaveLength(0);
	l.stopLane("ev-compact-repeat");
	await flush();
});

test("turn_start flushes a pending debounced report before clearing lane.timer so fast follow-up turns never drop reports", async () => {
	reports.length = 0;
	const { lane, agent } = await idleLane("ev-flush-pending", "fakecompact");
	reports.length = 0;
	// Simulate a pending debounced report waiting on lane.timer when a quick follow-up turn_start arrives.
	lane.lastText = "[run] prior turn result";
	lane.unreported = true;
	lane.timer = setTimeout(() => {
		throw new Error("stale timer should have been cleared");
	}, 60_000);
	await agent.push({ type: "turn_start" });
	expect(reports).toEqual(["[run] prior turn result"]);
	expect(lane.timer).toBeUndefined();
	expect(lane.unreported).toBe(false);
	l.stopLane("ev-flush-pending");
	await flush();
});

test("readEvents breaks immediately and drops late events from a replaced process", async () => {
	reports.length = 0;
	const { lane, agent: oldAgent } = await idleLane("ev-proc-fence", "fakeagy");
	await oldAgent.push({ type: "turn_start" }, { type: "usage", tokens: 450_000, window: 1_000_000 }, { type: "assistant", text: "[run] rotating", stop: "stop" }, { type: "turn_end" });
	await flush();
	const newAgent = spawns.at(-1)!;
	expect(newAgent).not.toBe(oldAgent);
	expect(lane.proc).toBe(newAgent);

	const newSession = join(DATA, "ev-proc-fence-new.jsonl");
	writeFileSync(newSession, "{}\n");
	await newAgent.push({ type: "session", ref: newSession }, { type: "turn_start" }, { type: "assistant", text: "handover ack", stop: "stop" }, { type: "turn_end" });
	await newAgent.push({ type: "turn_start" }, { type: "assistant", text: "[run] fresh reply", stop: "stop" }, { type: "turn_end" });
	expect(lane.status).toBe("idle");
	expect(lane.sessionFile).toBe(newSession);
	expect(lane.lastText).toBe("[run] fresh reply");
	const reportsBefore = reports.length;

	await oldAgent.push(
		{ type: "turn_start" },
		{ type: "usage", tokens: 888_888, window: 1_000_000 },
		{ type: "session", ref: join(DATA, "stale-session.jsonl") },
		{ type: "assistant", text: "[run] stale pipe leak", stop: "stop" },
		{ type: "turn_end" },
	);
	await flush();

	expect(lane.proc).toBe(newAgent);
	expect(lane.status).toBe("idle");
	expect(lane.sessionFile).toBe(newSession);
	expect(lane.lastText).toBe("[run] fresh reply");
	expect(lane.ctx.tokens).not.toBe(888_888);
	expect(reports.length).toBe(reportsBefore);

	l.stopLane("ev-proc-fence");
	await flush();
});
