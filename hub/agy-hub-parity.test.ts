import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cfg } from "./config.ts";
import { limitAlertsFile } from "./limit-alert.ts";
import type * as Lanes from "./lanes.ts";
import type * as Orchestrator from "./orchestrator.ts";
import { createPrompts, type WorkRow } from "./prompts.ts";
import { adapters } from "./runtime/index.ts";
import { omp } from "./runtime/omp.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode } from "./runtime/types.ts";
import { clearTrackedTimers } from "./shutdown.ts";
import { createStuckWatch, ownDeadline, setCpuSampler } from "./stuck.ts";

const realSampler = setCpuSampler(async () => undefined);
const orchMod: typeof Orchestrator = await import("./orchestrator.ts?agyparity");
const lanesMod: typeof Lanes = await import("./lanes.ts?agyparity");

class FakeAgyAgent implements AgentProcess {
	static next = 8800;
	pid = FakeAgyAgent.next++;
	sent: { text: string; mode: SendMode }[] = [];
	aborts: (boolean | undefined)[] = [];
	compacts = 0;
	asyncJobs = false;
	private queue: AgentEvent[] = [];
	private wake = Promise.withResolvers<void>();
	private exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly events = this.stream();
	private async *stream(): AsyncGenerator<AgentEvent> {
		for (;;) {
			while (this.queue.length) yield this.queue.shift()!;
			await this.wake.promise;
			this.wake = Promise.withResolvers<void>();
		}
	}
	async push(...events: AgentEvent[]): Promise<void> {
		this.queue.push(...events);
		this.wake.resolve();
		await flush();
	}
	send(text: string, mode: SendMode): void {
		this.sent.push({ text, mode });
	}
	abort(clearQueue?: boolean): void {
		this.aborts.push(clearQueue);
	}
	compact(): void {
		this.compacts++;
	}
	awaitingAsync = () => this.asyncJobs;
	refreshUsage = () => {};
	refreshSession = () => {};
	watchSubagents = () => {};
	kill = () => this.exit.resolve(0);
}

const started: FakeAgyAgent[] = [];
const fakeAgy: RuntimeAdapter = {
	id: "agy",
	caps: { steer: "native", subagents: "live", contextNumbers: "exact", compact: "slash", sessionTranscript: true, promptCacheKeepalive: false, contextLimit: "compact" },
	start: () => {
		const a = new FakeAgyAgent();
		started.push(a);
		return a;
	},
	classifyError: omp.classifyError,
	recentExchanges: () => "",
};

const savedCfg = { orchestrator: cfg.orchestrator, lanes: cfg.lanes, models: cfg.models };
const dirs: string[] = [];
const instances: Orchestrator.Orchestrator[] = [];
let seq = 0;

beforeAll(() => {
	adapters.fakeagy = fakeAgy;
	cfg.orchestrator = { ...cfg.orchestrator, runtime: "fakeagy" };
	cfg.lanes = { ...cfg.lanes, runtime: "fakeagy" };
	lanesMod.setReportHandler(() => {});
	lanesMod.setNoticeHandler(() => {});
	lanesMod.setIdleHandler(() => {});
});
afterEach(() => {
	for (const o of instances.splice(0)) o.stop();
	cfg.models = savedCfg.models;
	rmSync(limitAlertsFile(), { force: true });
	clearTrackedTimers();
});
afterAll(() => {
	delete adapters.fakeagy;
	Object.assign(cfg, savedCfg);
	setCpuSampler(realSampler);
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function wiredOrch(key: string, home: string) {
	const dir = mkdtempSync(join(tmpdir(), "agy-parity-"));
	dirs.push(dir);
	const sessionFile = join(dir, "transcript.jsonl");
	writeFileSync(sessionFile, "{}\n");
	const o = orchMod.createOrchestrator({ key, stateFile: join(dir, "state.json"), source: `parity:${key}:${++seq}`, keepalive: false });
	instances.push(o);
	const posts: { target: string; text: string; replyTo?: string }[] = [];
	const rows = new Map<string, WorkRow>();
	const q = createPrompts({
		deliver: (text, owner, deep) => o.deliver(text, owner, deep),
		steer: o.steer,
		working: () => o.orch.status === "working",
		note: (_t, _r, text) => `[note] ${text}`,
		isNote: text => text.startsWith("[note]"),
		post: async (target, text, replyTo) => (posts.push({ target, text, replyTo }), { delivered: true }),
		clearProgress: () => {},
		persist: () => {},
		log: () => {},
		home,
		answered: [],
		recent: () => [],
		work: () => [...rows.values()],
	});
	o.setAnswerHandlers(q.onPrompt, q.onAnswer, q.onText, failed => q.settleTurn(failed));
	o.setWorkerHandlers(
		ws => {
			q.workersSpawned(ws);
			for (const w of ws) rows.set(w.id, { id: w.id, status: "running", startedAt: Date.now(), description: w.description ?? w.id });
		},
		ids => {
			for (const id of ids) {
				const r = rows.get(id);
				if (r) r.status = "done";
			}
			q.workersDone(ids);
		},
		q.workersSteered,
	);
	o.setIdleHandler(() => q.redeliverSteered());
	return { o, q, posts, sessionFile, agent: () => started.at(-1)! };
}

test.each([
	["main", "web", "ch:A", "ch:B"],
	["conv:ch:A", "ch:A", "ch:A", "ch:A"],
])("P0-1 (%s): fast subagent wake (<200ms after turn_end) is never dropped in onContinued or misrouted", async (key, home, target1, target2) => {
	const s = wiredOrch(key, home);
	s.q.deliver("긴 작업 맡겨줘", { target: target1, replyTo: "m1", owner: true });
	const a = s.agent();
	await a.push(
		{ type: "session", ref: s.sessionFile },
		{ type: "turn_start" },
		{ type: "user", text: "긴 작업 맡겨줘" },
		{ type: "subagent", update: { id: "sub-1", status: "running", description: "조사" } },
		{ type: "workers_spawned", workers: [{ id: "sub-1", description: "조사" }] },
		{ type: "assistant", text: "[later]", stop: "stop" },
		{ type: "turn_end" },
	);
	expect(s.q.current()).toBeUndefined();

	s.q.deliver("간단 질문", { target: target2, replyTo: "m2", owner: true });
	await a.push(
		{ type: "turn_start" },
		{ type: "user", text: "간단 질문" },
		{ type: "assistant", text: "간단 답변", stop: "stop" },
		{ type: "turn_end" },
		{ type: "subagent", update: { id: "sub-1", status: "done" } },
		{ type: "workers_done", ids: ["sub-1"] },
		{ type: "turn_start" },
		{ type: "assistant", text: "서브에이전트 최종 결과", stop: "stop" },
		{ type: "turn_end" },
	);
	await advance(50);
	expect(s.posts).toEqual([
		{ target: target2, text: "간단 답변", replyTo: "m2" },
		{ target: target1, text: "서브에이전트 최종 결과", replyTo: "m1" },
	]);
});

test("P0-1: fast wake immediately after [later] (<200ms) routes to original channel instead of treating wake as in-turn", async () => {
	const s = wiredOrch("main", "web");
	s.q.deliver("A 작업", { target: "ch:A", replyTo: "a1", owner: true });
	const a = s.agent();
	await a.push(
		{ type: "session", ref: s.sessionFile },
		{ type: "turn_start" },
		{ type: "user", text: "A 작업" },
		{ type: "subagent", update: { id: "sub-a", status: "running", description: "분석" } },
		{ type: "workers_spawned", workers: [{ id: "sub-a", description: "분석" }] },
		{ type: "assistant", text: "[later]", stop: "stop" },
		{ type: "turn_end" },
	);
	await advance(50);
	await a.push(
		{ type: "subagent", update: { id: "sub-a", status: "done" } },
		{ type: "workers_done", ids: ["sub-a"] },
		{ type: "turn_start" },
		{ type: "assistant", text: "A 작업 결과", stop: "stop" },
		{ type: "turn_end" },
	);
	await flush();
	expect(s.posts).toEqual([{ target: "ch:A", text: "A 작업 결과", replyTo: "a1" }]);
});

test("P0-4: compact is deferred while liveWorkers > 0 so owner messages are not held during yield, and flushes once workers finish", async () => {
	const s = wiredOrch("main", "web");
	s.o.deliver("first", true);
	const a = s.agent();
	await a.push(
		{ type: "session", ref: s.sessionFile },
		{ type: "turn_start" },
		{ type: "subagent", update: { id: "w1", status: "running", description: "bg" } },
		{ type: "assistant", text: "[later]", stop: "stop" },
		{ type: "turn_end" },
	);
	expect(s.o.liveWorkers()).toBe(1);
	expect(s.o.compact().state).toBe("queued");
	expect(a.compacts).toBe(0);

	const before = a.sent.length;
	s.o.deliver("interleaved owner message", true);
	expect(a.sent.length).toBe(before + 1);
	expect(a.sent.at(-1)?.text).toContain("interleaved owner message");

	await a.push({ type: "turn_start" });
	expect(s.o.steer("[note] steer while queued")).toBe(true);
	await a.push({ type: "usage", tokens: 450_000 }, { type: "assistant", text: "answered", stop: "stop" }, { type: "turn_end" });
	expect(s.o.orch.ctx.compaction.state).toBe("queued");
	expect(a.compacts).toBe(0);

	await a.push({ type: "subagent", update: { id: "w1", status: "done" } }, { type: "workers_done", ids: ["w1"] });
	await advance(250);
	expect(s.o.orch.ctx.compaction.state).toBe("compacting");
	expect(a.compacts).toBe(1);
});

test("P1-4: agy lane abort passes clearQueue=true and preserves steered messages", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-lane-abort-"));
	dirs.push(dir);
	const cwd = join(dir, "repo");
	mkdirSync(cwd, { recursive: true });
	const lane = lanesMod.launch(`agy-abort-${++seq}`, cwd, "Fix it.\nDone when: tests pass");
	const agent = started.at(-1)!;
	await agent.push({ type: "session", ref: join(dir, "transcript.jsonl") }, { type: "turn_start" });
	lanesMod.sendToLane(lane.name, "추가 지시");
	lanesMod.abortLane(lane.name);
	expect(agent.aborts).toEqual([true]);
	expect(lane.restored).toEqual(["추가 지시"]);
	lanesMod.stopLane(lane.name);
	await flush();
});

test("P2-2: agy orchestrator has chained=false so provider errors do not wait 3s fallback grace", async () => {
	cfg.models = { ...savedCfg.models, orchestrator: { model: "google/gemini-4-neon-high", thinking: "high", fallback: ["openai/gpt-5"] } } as typeof cfg.models;
	const s = wiredOrch("main", "web");
	s.o.deliver("hello", true);
	const a = s.agent();
	await a.push(
		{ type: "session", ref: s.sessionFile },
		{ type: "turn_start" },
		{ type: "assistant", text: "", stop: "error", error: { text: "429 usage limit reached", kind: "rate", compaction: false } },
		{ type: "turn_end" },
	);
	expect(s.o.orch.status).toBe("rate-limited");
});

test("P2-1: stuck watch recognizes invoke_subagent, schedule, and DurationSeconds", () => {
	const start = 1_000_000;
	expect(ownDeadline(JSON.stringify({ DurationSeconds: 120 }), start)).toBe(start + 120_000);
	expect(ownDeadline(JSON.stringify({ DurationSeconds: "45" }), start)).toBe(start + 45_000);
	expect(ownDeadline(JSON.stringify({ timeout: 30 }), start)).toBe(start + 30_000);

	const w = createStuckWatch({
		key: "agy-wait",
		pid: () => undefined,
		sessionFile: () => undefined,
		exempt: () => false,
		abort: () => {},
		restart: () => {},
		stuck: () => {},
		capped: () => {},
	});
	w.progress("activity", { type: "activity", row: { type: "tool_call", tool: "invoke_subagent", call_id: "c1", text: "invoke_subagent" } });
	expect(w.waiting()).toBe(true);
	w.progress("activity", { type: "activity", row: { type: "tool_result", tool: "invoke_subagent", call_id: "c1", text: "ok" } });
	expect(w.waiting()).toBe(false);
	w.progress("activity", { type: "activity", row: { type: "tool_call", tool: "schedule", call_id: "c2", text: "schedule", args: JSON.stringify({ DurationSeconds: 600 }) } });
	expect(w.waiting()).toBe(true);
	expect(w.inOwnTimeout()).toBe(true);
	w.reset();
});
