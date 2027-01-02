// A turn that emits a tool call and then goes silent is aborted, then restarted with its open requests redelivered; progress
// signals (events, session file, process-tree CPU) and the exemptions (workers, compaction, open owner question, idle) keep a long
// normal turn untouched; at most three recoveries per hour.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cfg, paths } from "./config.ts";
import { createPrompts } from "./prompts.ts";
import type * as Orchestrator from "./orchestrator.ts";
import { adapters } from "./runtime/index.ts";
import { omp } from "./runtime/omp.ts";
import { advance, clock, flush } from "./runtime/test-clock.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode, SpawnOpts } from "./runtime/types.ts";
import * as stuck from "./stuck.ts";

const DATA = process.env.DOTZ_DIR!;
const STUCK_MS = 10 * 60_000;
process.env.DOTZ_STUCK_MS = String(STUCK_MS);
const mod: typeof Orchestrator = await import("./orchestrator.ts?stuck");

// What happened in what order: the snapshot's commands and the kills.
const order: string[] = [];
let psOut = "";

class FakeAgent implements AgentProcess {
	static next = 9100;
	pid = FakeAgent.next++;
	sent: { text: string; mode: SendMode }[] = [];
	aborts = 0;
	abortArgs: (boolean | undefined)[] = [];
	kills: boolean[] = [];
	endOnAbort = true;
	ignoreTerm = false;
	private queue: AgentEvent[] = [];
	private wake = Promise.withResolvers<void>();
	private exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly events = this.stream();
	constructor(readonly opts: SpawnOpts) {}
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
	abort = (clearQueue?: boolean) => {
		this.aborts++;
		this.abortArgs.push(clearQueue);
		if (this.endOnAbort) void this.push({ type: "assistant", text: "", stop: "aborted" }, { type: "turn_end" });
	};
	compact = () => {};
	refreshUsage = () => {};
	refreshSession = () => {};
	watchSubagents = () => {};
	kill = (force?: boolean) => {
		this.kills.push(!!force);
		order.push(force ? "kill9" : "term");
		if (!this.ignoreTerm || force) this.exit.resolve(force ? 137 : 143);
	};
}

const started: FakeAgent[] = [];
const fake: RuntimeAdapter = {
	id: "omp",
	caps: { steer: "native", subagents: "none", contextNumbers: "none", compact: "none", sessionTranscript: false, promptCacheKeepalive: false },
	start(opts) {
		const agent = new FakeAgent(opts);
		started.push(agent);
		return agent;
	},
	classifyError: omp.classifyError,
	recentExchanges: () => "",
};

let cpu: number | undefined;
const savedCfg = { orchestrator: cfg.orchestrator };
let realSampler: stuck.CpuSampler, realSnapshot: stuck.SnapshotRunner;
beforeAll(() => {
	adapters.fake = fake;
	cfg.orchestrator = { ...cfg.orchestrator, runtime: "fake" };
	realSampler = stuck.setCpuSampler(async () => cpu);
	realSnapshot = stuck.setSnapshotRunner(async cmd => {
		order.push(`snap:${cmd[0]!.split("/").pop()}`);
		return cmd[0] === "/bin/ps" ? psOut : "sample line";
	});
});
afterAll(() => {
	delete process.env.DOTZ_STUCK_MS;
	delete adapters.fake;
	Object.assign(cfg, savedCfg);
	stuck.setCpuSampler(realSampler);
	stuck.setSnapshotRunner(realSnapshot);
});

let seq = 0;
// One orchestrator instance wired like hub/outbound.ts wires a session: its own prompt queue, reopen on restart, settle at idle.
function session(key: string) {
	const conv = key !== "main";
	const o = mod.createOrchestrator({ key, stateFile: join(DATA, `stuck-${++seq}.json`), source: `stuck:${key}:${seq}`, keepalive: false, env: conv ? { DOTZ_CONV: key } : undefined, scope: conv ? () => `scope of ${key}` : undefined, asks: conv ? false : undefined });
	const q = createPrompts({
		deliver: text => o.deliver(text, true),
		steer: o.steer,
		working: () => o.orch.status === "working",
		note: (_t, _r, text) => `[note] ${text}`,
		isNote: text => text.startsWith("[note]"),
		post: async () => ({ delivered: true }),
		clearProgress: () => {},
		persist: () => {},
		log: () => {},
		answered: [],
		recent: () => [],
	});
	const alerts: string[] = [];
	const notices: { minutes: number; target?: string }[] = [];
	o.setRestartedHandler(lead => q.reopen(stuck.leadWith(t => `[replay] ${t}`, lead)));
	o.setIdleHandler(() => {
		q.settleTurn(o.turnFailed());
		q.redeliverSteered();
	});
	o.setAlertHandler(t => void alerts.push(t));
	o.setStuckHandler(minutes => void notices.push({ minutes, target: q.current()?.target }));
	const mine = () => started.filter(a => (conv ? a.opts.env?.DOTZ_CONV === key : !a.opts.env?.DOTZ_CONV) && a.opts.env !== undefined && a.opts.cwd !== undefined).length;
	return { o, q, alerts, notices, mine, key };
}
const chat = (target: string, replyTo: string) => ({ target, replyTo });
// A turn on the newest process: the request goes in, the turn starts and ends in a tool call.
async function turn(s: ReturnType<typeof session>, text: string, reply: { target: string; replyTo: string }): Promise<FakeAgent> {
	s.q.deliver(text, reply);
	const agent = started.at(-1)!;
	await agent.push({ type: "session", ref: join(DATA, `stuck-${s.key.replace(/\W/g, "_")}-${seq}.jsonl`) }, { type: "turn_start" });
	s.q.onPrompt(text);
	await agent.push({ type: "assistant", text: "", stop: "other" });
	return agent;
}
const quiet = async (ms: number) => {
	await advance(ms);
	await flush();
};

test("the decision: silence past the limit aborts once, the grace then restarts, the fourth in an hour is capped", () => {
	const s = { lastAt: 0, recoveries: [] as number[], capped: false } as stuck.StuckState;
	expect(stuck.stuckDecision(s, STUCK_MS - 1, STUCK_MS)).toBe("none");
	expect(stuck.stuckDecision(s, STUCK_MS, STUCK_MS)).toBe("abort");
	s.abortedAt = STUCK_MS;
	expect(stuck.stuckDecision(s, STUCK_MS + stuck.ABORT_GRACE_MS - 1, STUCK_MS)).toBe("none");
	expect(stuck.stuckDecision(s, STUCK_MS + stuck.ABORT_GRACE_MS, STUCK_MS)).toBe("restart");
	s.abortedAt = undefined;
	s.recoveries = [1, 2, 3];
	expect(stuck.stuckDecision(s, STUCK_MS, STUCK_MS)).toBe("cap");
	s.capped = true;
	expect(stuck.stuckDecision(s, STUCK_MS, STUCK_MS)).toBe("none");
	s.recoveries = [1, 2, 3];
	expect(stuck.stuckDecision(s, 61 * 60_000 + 4, STUCK_MS)).toBe("abort"); // the window slid past all three
});

test("the process tree's CPU time is its pid and every descendant", () => {
	const ps = ["  10     1   0:01.50", "  11    10   1:00.00", "  12    11   0:00.50", "  13    10 1-00:00:01", "  99     1   5:00.00"].join("\n");
	expect(stuck.treeCpuSeconds(ps, 10)).toBeCloseTo(1.5 + 60 + 0.5 + 86401, 5);
	expect(stuck.treeCpuSeconds(ps, 77)).toBeUndefined();
});

test("a) main: a tool call then silence is aborted at the limit; with no turn_end it is killed and restarted, the open request sent again", async () => {
	const s = session("main");
	s.q.deliver("do the thing", chat("chat", "m1"));
	const first = started.at(-1)!;
	first.endOnAbort = false;
	await first.push({ type: "session", ref: join(DATA, "stuck-a.jsonl") }, { type: "turn_start" });
	s.q.onPrompt("do the thing");
	await first.push({ type: "assistant", text: "", stop: "other" });
	await quiet(STUCK_MS - 60_000);
	expect(first.aborts).toBe(0);
	await quiet(60_000);
	expect(first.aborts).toBe(1);
	expect(s.o.turnFailed()).toBe(true);
	const before = started.length;
	await quiet(stuck.ABORT_GRACE_MS);
	expect(first.kills[0]).toBe(false);
	expect(started.length).toBe(before + 1);
	const second = started.at(-1)!;
	expect(second.sent.some(m => m.text.includes("do the thing"))).toBe(true);
	expect(s.q.current()).toBeUndefined();
	s.o.stop();
	await quiet(1000);
});

test("a) the abort that does end the turn restarts right at turn_end and the request is redelivered", async () => {
	const s = session("main");
	const first = await turn(s, "answer me", chat("chat", "m7"));
	await quiet(STUCK_MS);
	expect(first.aborts).toBe(1);
	const second = started.at(-1)!;
	expect(second).not.toBe(first);
	expect(first.kills.length).toBe(1);
	expect(second.sent.some(m => m.text.includes("answer me"))).toBe(true);
	s.o.stop();
	await quiet(1000);
});

test("b) conversation: a message steered into the stuck turn is redelivered to that session only; the notice names only its conversation", async () => {
	const a = session("ch:stuck-a");
	const b = session("ch:stuck-b");
	const bAgent = await turn(b, "other conversation", chat("ch:b", "b1"));
	const first = await turn(a, "first question", chat("ch:a", "a1"));
	a.q.deliver("also this", chat("ch:a", "a2"));
	expect(first.sent.at(-1)).toMatchObject({ mode: "steer" });
	const bSent = bAgent.sent.length;
	const bStarted = b.mine();
	// B finishes normally; only A stays silent
	await bAgent.push({ type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });
	await quiet(STUCK_MS);
	expect(first.aborts).toBe(1);
	expect(bAgent.aborts).toBe(0);
	const second = started.at(-1)!;
	expect(second.opts.env?.DOTZ_CONV).toBe("ch:stuck-a");
	const texts = second.sent.map(m => m.text).join("\n");
	expect(texts).toContain("first question");
	expect(texts).toContain("also this");
	expect(bAgent.sent.length).toBe(bSent);
	expect(b.mine()).toBe(bStarted);
	expect(a.notices).toEqual([{ minutes: 10, target: "ch:a" }]);
	expect(b.notices).toEqual([]);
	a.o.stop();
	b.o.stop();
	await quiet(1000);
});

test("c) a process that ignores abort and TERM is killed, then the session resumes", async () => {
	const s = session("main");
	const first = await turn(s, "stubborn", chat("chat", "m3"));
	first.endOnAbort = false;
	first.ignoreTerm = true;
	await quiet(STUCK_MS);
	expect(first.aborts).toBe(1);
	await quiet(stuck.ABORT_GRACE_MS);
	expect(first.kills).toEqual([false]);
	const before = started.length;
	await quiet(10_000);
	expect(first.kills).toEqual([false, true]);
	expect(started.length).toBe(before + 1);
	expect(started.at(-1)!.sent.some(m => m.text.includes("stubborn"))).toBe(true);
	s.o.stop();
	await quiet(1000);
});

test("d) an owner abort the process ignores: restarted after the grace, the cancelled request is not replayed", async () => {
	for (const key of ["main", "ch:stuck-d"]) {
		const s = session(key);
		const first = await turn(s, "cancel me", chat(key === "main" ? "chat" : "ch:d", "c1"));
		first.endOnAbort = false;
		let cancels = 0;
		s.o.setOwnerCancel(() => (cancels++, s.q.cancel()));
		s.o.cancelByOwner();
		expect(cancels).toBe(1);
		expect(first.aborts).toBe(1);
		await quiet(stuck.ABORT_GRACE_MS - 1000);
		expect(first.kills).toEqual([]);
		const before = started.length;
		await quiet(1000);
		expect(first.kills[0]).toBe(false);
		expect(started.length).toBe(before + 1);
		expect(started.at(-1)!.sent.some(m => m.text.includes("cancel me"))).toBe(false);
		expect(s.q.queued().length).toBe(0);
		expect(s.notices).toEqual([]);
		s.o.stop();
		await quiet(1000);
	}
});

test("d) an owner stop reports what it found, clears the runtime's own queue with the abort and logs one line without the message", async () => {
	const stops = () => readFileSync(paths.log, "utf8").split("\n").filter(l => l.includes("owner stop in main"));
	const before = stops().length;
	const s = session("main");
	const first = await turn(s, "geheim-wort", chat("chat", "m11"));
	s.o.setOwnerCancel(() => s.q.cancel());
	const found = s.o.cancelByOwner();
	expect([found.running, found.request]).toEqual([true, true]);
	expect(first.abortArgs).toEqual([true]);
	await flush();
	expect(found.working()).toBe(false);
	expect(stops().length - before).toBe(1);
	expect(stops().slice(before).join("\n")).not.toContain("geheim-wort");
	const idle = s.o.cancelByOwner();
	expect([idle.running, idle.request]).toEqual([false, false]);
	expect(first.abortArgs).toEqual([true]);
	s.o.stop();
	await quiet(1000);
});

test("d) an owner abort that works cancels the grace restart", async () => {
	const s = session("main");
	const first = await turn(s, "stop soon", chat("chat", "m9"));
	s.o.setOwnerCancel(() => s.q.cancel());
	s.o.cancelByOwner();
	await flush();
	const before = started.length;
	await quiet(stuck.ABORT_GRACE_MS * 2);
	expect(first.kills).toEqual([]);
	expect(started.length).toBe(before);
	s.o.stop();
	await quiet(1000);
});

test("e) a long tool with no events but growing process-tree CPU, or a growing session file, is left alone past twice the limit", async () => {
	const s = session("main");
	const first = await turn(s, "run the tests", chat("chat", "m4"));
	cpu = 100;
	for (let i = 0; i < 24; i++) {
		cpu += 5;
		await quiet(60_000);
	}
	expect(first.aborts).toBe(0);
	cpu = undefined;
	const file = join(DATA, "stuck-grow.jsonl");
	writeFileSync(file, "x");
	await first.push({ type: "session", ref: file });
	for (let i = 0; i < 24; i++) {
		appendFileSync(file, "more\n");
		await quiet(60_000);
	}
	expect(first.aborts).toBe(0);
	expect(s.notices).toEqual([]);
	// the signals stop: the limit then runs from the last growth
	await quiet(STUCK_MS);
	expect(first.aborts).toBe(1);
	s.o.stop();
	await quiet(1000);
});

test("e) an agy turn waiting on its background task or subagent stays alive while their logs grow, and aborts once they go silent", async () => {
	const s = session("main");
	const first = await turn(s, "build and send", chat("chat", "m4b"));
	const brain = join(DATA, "agy-stuck-test", "brain");
	const parentId = "11111111-1111-1111-1111-111111111111";
	const childId = "22222222-2222-2222-2222-222222222222";
	const parentSys = join(brain, parentId, ".system_generated");
	const childSys = join(brain, childId, ".system_generated");
	mkdirSync(join(parentSys, "logs"), { recursive: true });
	mkdirSync(join(parentSys, "tasks"), { recursive: true });
	mkdirSync(join(parentSys, "subagents"), { recursive: true });
	mkdirSync(join(childSys, "logs"), { recursive: true });
	mkdirSync(join(childSys, "tasks"), { recursive: true });
	const parentFile = join(parentSys, "logs", "transcript.jsonl");
	const parentTask = join(parentSys, "tasks", "task-1.log");
	const childFile = join(childSys, "logs", "transcript.jsonl");
	const childTask = join(childSys, "tasks", "task-2.log");
	writeFileSync(parentFile, `{"type":"PLANNER_RESPONSE","created_at":"2026-12-03T01:33:25Z","content":"[later]"}\n`);
	writeFileSync(parentTask, "parent task\n");
	writeFileSync(join(parentSys, "subagents", `${childId}.json`), JSON.stringify({ conversationId: childId, state: "SUBAGENT_STATE_ALIVE" }));
	writeFileSync(childFile, `{"type":"SYSTEM_MESSAGE","created_at":"2026-12-03T01:32:45Z"}\n`);
	writeFileSync(childTask, "watching run\n");
	await first.push({ type: "session", ref: parentFile });
	for (let i = 0; i < 6; i++) {
		appendFileSync(parentTask, `parent ${i}\n`);
		await quiet(60_000);
	}
	for (let i = 0; i < 12; i++) {
		appendFileSync(childTask, `tick ${i}\n`);
		await quiet(60_000);
	}
	for (let i = 0; i < 6; i++) {
		appendFileSync(childFile, `{"type":"PLANNER_RESPONSE","created_at":"2026-12-03T01:49:0${i}Z"}\n`);
		await quiet(60_000);
	}
	expect(first.aborts).toBe(0);
	expect(s.notices).toEqual([]);
	await quiet(STUCK_MS);
	expect(first.aborts).toBe(1);
	const written = readdirSync(join(DATA, "stuck")).filter(f => f.endsWith("-main.txt"));
	const body = written.map(f => readFileSync(join(DATA, "stuck", f), "utf8")).find(b => b.includes(`pid: ${first.pid}\n`))!;
	expect(body).toContain("type=PLANNER_RESPONSE timestamp=2026-12-03T01:33:25Z");
	s.o.stop();
	await quiet(1000);
});

test("f) a [later] wait, running workers while the turn waits for them and an open owner question are left alone; workers beside a stalled turn and a compaction are not", async () => {
	const later = session("main");
	const l1 = await turn(later, "wait for the worker", chat("chat", "m5"));
	await l1.push({ type: "assistant", text: "[later] 워커를 기다려요", stop: "stop" }, { type: "turn_end" });
	await quiet(STUCK_MS * 3);
	expect(l1.aborts).toBe(0);
	later.o.stop();

	const workers = session("main");
	const w1 = await turn(workers, "spawn workers", chat("chat", "m6"));
	await w1.push({ type: "subagent", update: { id: "w-stuck", status: "running" } }, { type: "activity", row: { type: "tool_call", tool: "wait", call_id: "wait1", text: "wait" } });
	await quiet(STUCK_MS * 3);
	expect(w1.aborts).toBe(0);
	await w1.push({ type: "subagent", update: { id: "w-stuck", status: "done" } });
	workers.o.stop();

	const stalled = session("main");
	const s1 = await turn(stalled, "spawn then stall", chat("chat", "m6b"));
	await s1.push({ type: "subagent", update: { id: "w-stalled", status: "running" } });
	await quiet(STUCK_MS * 3);
	expect(s1.aborts).toBeGreaterThan(0);
	stalled.o.stop();

	const asked = session("main");
	const a1 = await turn(asked, "needs the owner", chat("chat", "m8"));
	let open = true;
	asked.o.setStuckGuard(() => open);
	await quiet(STUCK_MS * 3);
	expect(a1.aborts).toBe(0);
	open = false;
	await quiet(STUCK_MS);
	expect(a1.aborts).toBe(1);
	asked.o.stop();

	const compacting = session("main");
	const c1 = await turn(compacting, "compact meanwhile", chat("chat", "m10"));
	compacting.o.orch.ctx.compaction.state = "compacting";
	await quiet(STUCK_MS * 3);
	expect(c1.aborts).toBeGreaterThan(0);
	compacting.o.orch.ctx.compaction.state = "idle";
	compacting.o.stop();
	await quiet(1000);
});

test("f) a quiet call inside its own timeout is left alone; past the timeout the silence counts again", async () => {
	const s = session("main");
	const t = await turn(s, "poll the build", chat("chat", "m9"));
	const args = JSON.stringify({ language: "py", code: "poll()", timeout: 1900 });
	await t.push({ type: "activity", row: { type: "tool_call", tool: "eval", call_id: "poll1", text: "eval", args } });
	await quiet(STUCK_MS * 3);
	expect(t.aborts).toBe(0);
	await quiet(1900_000 - STUCK_MS * 3 + STUCK_MS + 60_000);
	expect(t.aborts).toBeGreaterThan(0);
	s.o.stop();
	await quiet(1000);
});

test("g) the fourth stuck turn in an hour is alerted once and not restarted a fourth time", async () => {
	const s = session("main");
	let agent = await turn(s, "again and again", chat("chat", "m11"));
	for (let n = 1; n <= 3; n++) {
		await quiet(STUCK_MS);
		expect(agent.aborts).toBe(1);
		agent = started.at(-1)!;
		await agent.push({ type: "session", ref: join(DATA, "stuck-g.jsonl") }, { type: "turn_start" });
	}
	expect(s.alerts).toEqual([]);
	const spawns = started.length;
	await quiet(STUCK_MS);
	expect(agent.aborts).toBe(0);
	expect(s.alerts).toHaveLength(1);
	await quiet(STUCK_MS);
	expect(s.alerts).toHaveLength(1);
	expect(started.length).toBe(spawns);
	expect(agent.kills).toEqual([]);
	await quiet(STUCK_MS * 2);
	expect(started.length).toBeGreaterThan(spawns);
	s.o.stop();
	await quiet(1000);
});

// A: the shape of the frozen call, never its arguments.
const SECRET_ARG = "distinctive-arg-5c1e7f";
const EVAL_ARGS = JSON.stringify({ language: "js", code: `await tool.bash({ command: "${SECRET_ARG}" }); await tool.bash({ command: "b" }); await tool.read({ path: "p" });` });
const evalCall = (id: string): AgentEvent => ({ type: "activity", row: { type: "tool_call", tool: "eval", call_id: id, text: "eval", args: EVAL_ARGS } });
const SHAPE_LINE = "앞 턴이 eval js 셀 안의 tool.bash x2, tool.read x1에서 10분 멈춰서 끊었어요. 같은 호출 모양을 되풀이하지 마세요.";

test("a) callShape: the tool name, and for eval the language and the tool.<name>( counts, with no argument text", () => {
	expect(stuck.callShape("bash", JSON.stringify({ command: SECRET_ARG }))).toBe("bash");
	expect(stuck.callShape("eval", JSON.stringify({ language: "py", code: "x = 1" }))).toBe("eval py 셀");
	const shape = stuck.callShape("eval", EVAL_ARGS);
	expect(shape).toBe("eval js 셀 안의 tool.bash x2, tool.read x1");
	expect(shape).not.toContain(SECRET_ARG);
});

for (const answersAbort of [true, false]) {
	test(`a) the request sent again after a stuck turn (${answersAbort ? "abort ended it" : "abort ignored, killed"}) opens with the open call's shape and no argument`, async () => {
		const s = session("main");
		s.q.deliver("run it", chat("chat", answersAbort ? "m20" : "m21"));
		const first = started.at(-1)!;
		first.endOnAbort = answersAbort;
		await first.push({ type: "session", ref: join(DATA, "stuck-shape.jsonl") }, { type: "turn_start" });
		s.q.onPrompt("run it");
		// a finished call is not the frozen one; the eval call without its end is
		await first.push({ type: "activity", row: { type: "tool_call", tool: "read", call_id: "c0", text: "read" } }, { type: "activity", row: { type: "tool_result", tool: "read", call_id: "c0", text: "ok" } }, evalCall("c1"));
		await quiet(STUCK_MS);
		if (!answersAbort) await quiet(stuck.ABORT_GRACE_MS);
		const second = started.at(-1)!;
		expect(second).not.toBe(first);
		const text = second.sent.map(m => m.text).join("\n");
		expect(text).toContain(SHAPE_LINE);
		expect(text).toContain("run it");
		expect(text).not.toContain(SECRET_ARG);
		s.o.stop();
		await quiet(1000);
	});
}

test("a) a restart that is not a stuck recovery redelivers the request without the line", async () => {
	const s = session("main");
	const first = await turn(s, "plain restart", chat("chat", "m22"));
	await first.push(evalCall("c9"));
	s.o.restart("model change");
	await quiet(1000);
	const second = started.at(-1)!;
	expect(second).not.toBe(first);
	const text = second.sent.map(m => m.text).join("\n");
	expect(text).toContain("plain restart");
	expect(text).not.toContain("멈춰서 끊었어요");
	s.o.stop();
	await quiet(1000);
});

// B: the diagnostic snapshot.
test("b) maskCommand keeps the binary and hides secret-looking arguments", () => {
	const masked = stuck.maskCommand(`/usr/bin/bun run gw.ts --token abc123 --api-key=zzz API_KEY=qq -H Authorization: Bearer tok999 --model fast ${"x".repeat(50)}`);
	expect(masked.startsWith("/usr/bin/bun run gw.ts")).toBe(true);
	for (const secret of ["abc123", "zzz", "qq", "tok999", "xxxxx"]) expect(masked).not.toContain(secret);
	expect(masked).toContain("--model fast");
	expect(masked).toContain("API_KEY=***");
});

test("b) the snapshot is written before the TERM kill, under DATA_DIR/stuck, with a masked tree and only the last line's type and time", async () => {
	order.length = 0;
	const s = session("main");
	const file = join(DATA, "stuck-snap.jsonl");
	writeFileSync(file, `{"type":"x"}\n{"type":"message","timestamp":"2026-11-10T00:00:00Z","content":"PRIVATE-LINE-TEXT"}\n`);
	s.q.deliver("snap me", chat("chat", "m30"));
	const first = started.at(-1)!;
	psOut = [`  ${first.pid}     1  05:00 0:01.00 /usr/bin/bun gw.ts --token SECRETVALUE`, `  ${first.pid + 5000} ${first.pid}  04:00 0:02.00 sleep 1`, "   99     1  01:00 0:00.00 unrelated"].join("\n");
	await first.push({ type: "session", ref: file }, { type: "turn_start" });
	s.q.onPrompt("snap me");
	await first.push({ type: "assistant", text: "", stop: "other" });
	await quiet(STUCK_MS);
	expect(order.indexOf("snap:ps")).toBeGreaterThanOrEqual(0);
	expect(order.indexOf("snap:ps")).toBeLessThan(order.indexOf("term"));
	const written = readdirSync(join(DATA, "stuck")).filter(f => f.endsWith("-main.txt"));
	expect(written.length).toBeGreaterThan(0);
	const body = written.map(f => readFileSync(join(DATA, "stuck", f), "utf8")).find(b => b.includes(`pid: ${first.pid}\n`))!;
	expect(body).toBeString();
	expect(body).toContain("/usr/bin/bun gw.ts --token ***");
	expect(body).toContain("sleep 1");
	expect(body).not.toContain("unrelated");
	expect(body).not.toContain("SECRETVALUE");
	expect(body).toContain("type=message timestamp=2026-11-10T00:00:00Z");
	expect(body).not.toContain("PRIVATE-LINE-TEXT");
	s.o.stop();
	await quiet(1000);
});

test("b) the owner abort the process ignores also takes the snapshot before TERM", async () => {
	order.length = 0;
	const s = session("main");
	const first = await turn(s, "owner stops", chat("chat", "m31"));
	first.endOnAbort = false;
	s.o.cancelByOwner();
	await quiet(stuck.ABORT_GRACE_MS);
	expect(order.indexOf("snap:ps")).toBeGreaterThanOrEqual(0);
	expect(order.indexOf("snap:ps")).toBeLessThan(order.indexOf("term"));
	s.o.stop();
	await quiet(1000);
});

// C: the machine sleeps between two samples; that gap is not silence.
test("c) sleep gap rule: a sample later than SLEEP_GAP_FACTOR periods moves both clocks by the gap, a merely late one does not", () => {
	const every = 60_000;
	const s: stuck.StuckState = { lastAt: 1000, abortedAt: 2000, sampledAt: 10_000, recoveries: [], capped: false };
	expect(stuck.skipSleepGap(s, 10_000 + stuck.SLEEP_GAP_FACTOR * every, every)).toBe(0);
	expect(s).toMatchObject({ lastAt: 1000, abortedAt: 2000 });
	const sleep = 2 * 60 * 60_000;
	expect(stuck.skipSleepGap(s, 10_000 + sleep, every)).toBe(sleep);
	expect(s).toMatchObject({ lastAt: 1000 + sleep, abortedAt: 2000 + sleep });
	// the first sample of a watch has nothing before it
	const fresh: stuck.StuckState = { lastAt: 0, recoveries: [], capped: false };
	expect(stuck.skipSleepGap(fresh, sleep, every)).toBe(0);
	expect(fresh.lastAt).toBe(0);
});

test("c) a sleep gap between two samples is not silence: the turn lives, is told once in hub.log, and a turn already silent is still caught after its awake limit", async () => {
	const s = session("main");
	const first = await turn(s, "sleep over", chat("chat", "m40"));
	await quiet(5 * 60_000);
	expect(first.aborts).toBe(0);
	const slept = 2 * 60 * 60_000;
	clock.now += slept; // the machine slept: no sample ran meanwhile
	const logBefore = readFileSync(paths.log, "utf8").length;
	await quiet(60_000);
	expect(first.aborts).toBe(0);
	const added = readFileSync(paths.log, "utf8").slice(logBefore);
	expect(added.match(/sleep gap of 120 min skipped/g)?.length).toBe(1);
	// 6 of 10 minutes of awake silence are behind it: 3 more is not enough, the 4th is
	await quiet(3 * 60_000);
	expect(first.aborts).toBe(0);
	await quiet(60_000);
	expect(first.aborts).toBe(1);
	s.o.stop();
	await quiet(1000);
});

test("b) at most 20 snapshot files are kept and a failing runner still ends in a file", async () => {
	for (let i = 0; i < 22; i++) await stuck.takeSnapshot(`keep-${i}`, 4242, undefined);
	expect(readdirSync(join(DATA, "stuck")).filter(f => f.endsWith(".txt")).length).toBe(stuck.SNAPSHOT_KEEP);
	stuck.setSnapshotRunner(async () => {
		throw new Error("boom");
	});
	expect(await stuck.takeSnapshot("fail-run", 4242, undefined)).toBeString();
	stuck.setSnapshotRunner(async cmd => {
		order.push(`snap:${cmd[0]!.split("/").pop()}`);
		return cmd[0] === "/bin/ps" ? psOut : "sample line";
	});
});

test("f) schedule DurationSeconds persists asyncUntil after tool_result closes open, and clears after deadline or next turn", async () => {
	const s = session("main");
	const t = await turn(s, "wait on schedule", chat("chat", "m-sched"));
	await t.push(
		{ type: "activity", row: { type: "tool_call", tool: "schedule", call_id: "sch-1", text: "schedule", args: JSON.stringify({ DurationSeconds: 1800, Prompt: "check" }) } },
		{ type: "activity", row: { type: "tool_result", tool: "schedule", call_id: "sch-1", text: "scheduled" } },
	);
	// tool_result closed open, yet the turn must stay exempt for the full 1800s DurationSeconds.
	await quiet(STUCK_MS * 2 + 5 * 60_000); // 25 min < 30 min
	expect(t.aborts).toBe(0);
	// Past 30 min + STUCK_MS (10 min): silence counts again and aborts.
	await quiet(5 * 60_000 + STUCK_MS + 60_000);
	expect(t.aborts).toBeGreaterThan(0);
	s.o.stop();
	await quiet(1000);
});

test("f) orchStuck with asyncWait exempts busy idle-of-tools turns (agy subagent wait) while still aborting hung open tools", async () => {
	let working = true;
	let busy = true;
	let aborts = 0;
	const os = stuck.orchStuck({
		key: "agy-async",
		pid: () => undefined,
		sessionFile: () => undefined,
		working: () => working,
		busy: () => busy,
		asyncWait: () => true,
		abort: () => aborts++,
		restart: () => {},
		alert: () => {},
	});
	os.event({ type: "turn_start" });
	os.begin();
	// invoke_subagent returned tool_result -> open is empty while busy is true -> exempt.
	os.event({ type: "activity", row: { type: "tool_call", tool: "invoke_subagent", call_id: "sub-1", text: "invoke_subagent" } });
	os.event({ type: "activity", row: { type: "tool_result", tool: "invoke_subagent", call_id: "sub-1", text: "created" } });
	await quiet(STUCK_MS * 2);
	expect(aborts).toBe(0);

	// A hung non-wait open tool (e.g. run_command) is NOT exempt even while busy is true.
	os.event({ type: "activity", row: { type: "tool_call", tool: "run_command", call_id: "cmd-1", text: "run_command" } });
	await quiet(STUCK_MS);
	expect(aborts).toBe(1);
	working = false;
	busy = false;
	os.reset();
});

test("g) waiting() and inOwnTimeout() inspect any open tool call and capped expires after rolling 1h window", async () => {
	let aborts = 0;
	let cappedCount = 0;
	const w = stuck.createStuckWatch({
		key: "multi-tool-cap",
		pid: () => undefined,
		sessionFile: () => undefined,
		exempt: () => false,
		abort: () => aborts++,
		restart: () => {},
		stuck: () => {},
		capped: () => cappedCount++,
		every: 60_000,
	});
	w.begin();
	w.progress("activity", { type: "activity", row: { type: "tool_call", tool: "wait", call_id: "w-1", text: "wait" } });
	w.progress("activity", { type: "activity", row: { type: "tool_call", tool: "bash", call_id: "b-1", text: "bash", args: JSON.stringify({ timeout: 300 }) } });
	w.progress("activity", { type: "activity", row: { type: "tool_call", tool: "read_file", call_id: "r-1", text: "read" } });
	expect(w.waiting()).toBe(true);
	expect(w.inOwnTimeout()).toBe(true);
	w.end();

	for (let i = 0; i < stuck.STUCK_CAP; i++) {
		w.begin();
		await quiet(STUCK_MS);
		w.end();
	}
	expect(aborts).toBe(stuck.STUCK_CAP);
	w.begin();
	await quiet(STUCK_MS);
	expect(cappedCount).toBe(1);
	await quiet(stuck.STUCK_WINDOW_MS + 60_000);
	expect(aborts).toBeGreaterThan(stuck.STUCK_CAP);
	w.reset();
});

test("h) stuck abort during slow snapshot with queued follow-up never fires noAnswerNote, clears runtime queue, and replays both prompts", async () => {
	let releaseSnap!: () => void;
	const snapWait = new Promise<void>(r => {
		releaseSnap = r;
	});
	stuck.setSnapshotRunner(async cmd => {
		if (cmd[0] === "/bin/ps") await snapWait;
		return "";
	});
	try {
		const posts: { target: string; text: string; replyTo?: string }[] = [];
		const o = mod.createOrchestrator({ key: "ch:stuck-snap-race", stateFile: join(DATA, `stuck-${++seq}.json`), source: `stuck:race:${seq}`, keepalive: false, env: { DOTZ_CONV: "ch:stuck-snap-race" }, scope: () => "scope", asks: false });
		const q = createPrompts({
			deliver: (text, owner) => o.deliver(text, owner),
			steer: o.steer,
			working: () => o.orch.status === "working",
			note: (_t, _r, text) => `[note] ${text}`,
			isNote: text => text.startsWith("[note]"),
			post: async (target, text, replyTo) => (posts.push({ target, text, replyTo }), { delivered: true }),
			noAnswerNote: () => "NO-ANSWER-NOTE",
			clearProgress: () => {},
			persist: () => {},
			log: () => {},
			answered: [],
			recent: () => [],
		});
		o.setAnswerHandlers(q.onPrompt, q.onAnswer, q.onText, failed => q.settleTurn(failed));
		o.setRestartedHandler(lead => q.reopen(stuck.leadWith(t => `[replay] ${t}`, lead)));
		o.setIdleHandler(() => q.redeliverSteered());

		q.deliver("first stuck request", { target: "ch:stuck-snap-race", replyTo: "m-stuck-1", owner: true });
		const first = started.at(-1)!;
		await first.push({ type: "session", ref: join(DATA, `stuck-race-${seq}.jsonl`) }, { type: "turn_start" }, { type: "user", text: "first stuck request" });
		q.deliver("3) 원칙 문서화 + 실행", { target: "ch:stuck-snap-race", replyTo: "aab3cd34", owner: true });

		await quiet(STUCK_MS);
		expect(first.aborts).toBe(1);
		expect(first.abortArgs).toEqual([true]);

		await first.push(
			{ type: "turn_start" },
			{ type: "user", text: "3) 원칙 문서화 + 실행" },
			{ type: "assistant", text: "", stop: "aborted" },
			{ type: "turn_end" },
		);
		releaseSnap();
		await flush();

		const second = started.at(-1)!;
		expect(second).not.toBe(first);
		expect(posts).toEqual([]);
		expect(q.isAnswered("aab3cd34")).toBe(false);
		expect(q.isAnswered("m-stuck-1")).toBe(false);
		const replayed = second.sent.map(m => m.text).join("\n");
		expect(replayed).toContain("first stuck request");
		expect(replayed).toContain("3) 원칙 문서화 + 실행");
		o.stop();
		await quiet(1000);
	} finally {
		stuck.setSnapshotRunner(async cmd => {
			order.push(`snap:${cmd[0]!.split("/").pop()}`);
			return cmd[0] === "/bin/ps" ? psOut : "sample line";
		});
	}
});

test("i) run_workflow is recognized as WAIT_TOOL and ASYNC_WAIT_TOOL so orchStuck exempts active workflow turns while still aborting hung open tools", async () => {
	let working = true;
	let busy = true;
	let aborts = 0;
	const os = stuck.orchStuck({
		key: "workflow-wait",
		pid: () => undefined,
		sessionFile: () => undefined,
		working: () => working,
		busy: () => busy,
		asyncWait: () => false,
		abort: () => aborts++,
		restart: () => {},
		alert: () => {},
	});
	os.event({ type: "turn_start" });
	os.begin();
	os.event({ type: "activity", row: { type: "tool_call", tool: "run_workflow", call_id: "wf-1", text: "run_workflow" } });
	await quiet(STUCK_MS * 2);
	expect(aborts).toBe(0);

	os.event({ type: "activity", row: { type: "tool_result", tool: "run_workflow", call_id: "wf-1", text: "Tool is running as a background task with task id: s/task-82" } });
	await quiet(STUCK_MS * 2);
	expect(aborts).toBe(0);

	os.event({ type: "activity", row: { type: "tool_call", tool: "run_command", call_id: "cmd-hung", text: "run_command" } });
	await quiet(STUCK_MS);
	expect(aborts).toBe(1);

	working = false;
	busy = false;
	os.reset();
});
