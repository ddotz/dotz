import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGY_IDLE_ROTATE_TOKENS, cfg, paths } from "./config.ts";
import { abortAhead, compactDue, newCtx, noteEvent, REST_FRACTION, REST_QUIET_MS, requestAhead, requestCompact, restAhead, restDue, restGuard, restRotateDue } from "./context.ts";
import type * as Orchestrator from "./orchestrator.ts";
import { agy } from "./runtime/agy.ts";
import { adapters } from "./runtime/index.ts";
import { omo } from "./runtime/omo.ts";
import { omp } from "./runtime/omp.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode } from "./runtime/types.ts";

const AT = 300_000;
const calm = { busy: false, quietMs: REST_QUIET_MS };

test("at rest past the lower point a compaction is due; below it, too soon, or at the normal point it is not", () => {
	const c = newCtx();
	c.tokens = AT * REST_FRACTION;
	expect(restDue(c, AT, calm)).toBe(true);
	c.tokens -= 1;
	expect(restDue(c, AT, calm)).toBe(false);
	c.tokens = AT * REST_FRACTION;
	expect(restDue(c, AT, { busy: false, quietMs: REST_QUIET_MS - 1 })).toBe(false);
	expect(restDue(c, AT, { busy: true, quietMs: REST_QUIET_MS })).toBe(false);
	c.tokens = AT;
	expect(restDue(c, AT, calm)).toBe(false);
	expect(compactDue(c, AT)).toBe(true);
});

test("a compaction already queued, running or failed is not started again at rest", () => {
	for (const state of ["queued", "compacting", "error"] as const) {
		const c = newCtx();
		c.tokens = AT * REST_FRACTION;
		c.compaction = { state };
		expect(restDue(c, AT, calm)).toBe(false);
	}
});

test("an ahead-of-time compaction needs a process that is idle and can abort", () => {
	const calls: string[] = [];
	const port = { idle: () => true, compact: () => calls.push("compact"), refreshUsage: () => {}, abort: () => calls.push("abort") };
	const c = newCtx();
	expect(requestAhead(c, { ...port, abort: undefined }, "orch", "at rest")).toBe(false);
	expect(requestAhead(c, { ...port, idle: () => false }, "orch", "at rest")).toBe(false);
	expect(calls).toEqual([]);
	expect(requestAhead(c, port, "orch", "at rest")).toBe(true);
	expect(c.compaction.state).toBe("compacting");
	expect(calls).toEqual(["compact"]);
});

test("an owner message aborts an ahead-of-time compaction once; the abort ends without a failure", () => {
	const calls: string[] = [];
	const port = { idle: () => true, compact: () => {}, refreshUsage: () => {}, abort: () => calls.push("abort") };
	const c = newCtx();
	requestAhead(c, port, "orch", "at rest");
	expect(abortAhead(c, port)).toBe(true);
	expect(abortAhead(c, port)).toBe(false);
	expect(calls).toEqual(["abort"]);
	noteEvent(c, { type: "compaction", state: "error", error: "Compaction cancelled", requested: true }, port);
	expect(c.compaction).toEqual({});
	expect(c.ahead).toBeUndefined();
});

test("the normal compaction is never aborted, and it still runs from the normal point", () => {
	const calls: string[] = [];
	const port = { idle: () => true, compact: () => calls.push("compact"), refreshUsage: () => {}, abort: () => calls.push("abort") };
	const c = newCtx();
	c.tokens = AT;
	requestCompact(c, port);
	expect(abortAhead(c, port)).toBe(false);
	expect(calls).toEqual(["compact"]);
});

test("only OmO is asked to compact ahead of time by aborting; omp is asked to by waiting, and the abort path of OmO is not open to it", () => {
	expect(omo.caps.abortCompact).toBe(true);
	expect(omo.caps.restCompact).toBeUndefined();
	expect(omp.caps.abortCompact).toBeUndefined();
	expect(omp.caps.restCompact).toBe(true);
});

// A runtime that cannot abort a compaction but may start one at rest (omp): an owner message waits for the compaction to end.
const ompPort = (calls: string[]) => ({ idle: () => true, compact: () => calls.push("compact"), refreshUsage: () => {}, waitOnly: true });
const OMP_REST = { alive: true, canAbort: false, restCompact: true, idle: true, switching: false, failing: false, held: 0, workers: 0, limitHold: false, quietMs: REST_QUIET_MS };

test("a no-abort runtime with the rest capability compacts ahead of time at rest past the lower point", () => {
	const calls: string[] = [];
	const c = newCtx();
	c.tokens = AT * REST_FRACTION;
	restAhead(c, ompPort(calls), "omp", OMP_REST, AT);
	expect(calls).toEqual(["compact"]);
	expect(c.compaction.state).toBe("compacting");
	expect(c.ahead?.reason).toMatch(/at rest/);
});

test("a no-abort runtime without the rest capability, or one that is not at rest, does not compact ahead of time", () => {
	const cases: Partial<typeof OMP_REST>[] = [{ restCompact: false }, { held: 1 }, { workers: 1 }, { quietMs: REST_QUIET_MS - 1 }, { idle: false }];
	for (const over of cases) {
		const calls: string[] = [];
		const c = newCtx();
		c.tokens = AT * REST_FRACTION;
		restAhead(c, ompPort(calls), "omp", { ...OMP_REST, ...over }, AT);
		expect(calls).toEqual([]);
	}
});

test("abortAhead does nothing on a runtime that waits: the compaction is not marked aborted, so a failure stays a failure", () => {
	const calls: string[] = [];
	// The orchestrator's port always carries an abort function (a no-op without abortCompaction); waitOnly is what stops abortAhead.
	const port = { ...ompPort(calls), abort: () => calls.push("abort") };
	const c = newCtx();
	requestAhead(c, port, "omp", "at rest");
	expect(abortAhead(c, port)).toBe(false);
	expect(c.aborting).toBeFalsy();
	expect(calls).toEqual(["compact"]);
	noteEvent(c, { type: "compaction", state: "error", error: "boom", requested: true }, port);
	expect(c.compaction.state).toBe("error");
});

test("OmO keeps its abort path: a port without waitOnly aborts, and one with no abort is still refused", () => {
	const calls: string[] = [];
	const c = newCtx();
	c.tokens = AT * REST_FRACTION;
	const port = { idle: () => true, compact: () => calls.push("compact"), refreshUsage: () => {}, abort: () => calls.push("abort") };
	restAhead(c, port, "omo", { ...OMP_REST, canAbort: true, restCompact: undefined }, AT);
	expect(abortAhead(c, port)).toBe(true);
	expect(calls).toEqual(["compact", "abort"]);
	const c2 = newCtx();
	c2.tokens = AT * REST_FRACTION;
	restAhead(c2, { ...port, abort: undefined }, "omo", { ...OMP_REST, canAbort: true, restCompact: undefined }, AT);
	expect(c2.compaction.state).toBeUndefined();
	restAhead(c2, port, "omp", { ...OMP_REST, canAbort: false, restCompact: undefined }, AT);
	expect(c2.compaction.state).toBeUndefined();
});

const DATA = process.env.DOTZ_DIR!;
const o: typeof Orchestrator = await import("./orchestrator.ts?rest-compact");

class FakeAgent implements AgentProcess {
	pid = 7400;
	sent: { text: string; mode: SendMode }[] = [];
	compacts = 0;
	aborts = 0;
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
	setModel = () => {};
	abort = () => {};
	abortCompaction = () => void this.aborts++;
	compact = () => void this.compacts++;
	refreshUsage = () => {};
	refreshSession = () => {};
	watchSubagents = () => {};
	kill = () => this.exit.resolve(0);
}

const started: FakeAgent[] = [];
const fake: RuntimeAdapter = {
	id: "omp",
	caps: { steer: "native", subagents: "none", contextNumbers: "exact", compact: "rpc", sessionTranscript: false, promptCacheKeepalive: false, contextLimit: "compact", abortCompact: true },
	start() {
		const agent = new FakeAgent();
		started.push(agent);
		return agent;
	},
	classifyError: omp.classifyError,
	recentExchanges: () => "",
};

// omp: the same agent without abortCompaction, and the capability that lets it compact at rest by making the owner wait.
const fakeOmp: RuntimeAdapter = {
	...fake,
	caps: { ...fake.caps, abortCompact: undefined, restCompact: true },
	start() {
		const agent = new FakeAgent();
		Reflect.deleteProperty(agent, "abortCompaction");
		started.push(agent);
		return agent;
	},
};

const savedCfg = { orchestrator: cfg.orchestrator };
beforeAll(() => {
	adapters.fake = fake;
	adapters.fakeOmp = fakeOmp;
	cfg.orchestrator = { ...cfg.orchestrator, runtime: "fake", rotate_tokens: AT };
});
afterAll(() => {
	delete adapters.fake;
	delete adapters.fakeOmp;
	Object.assign(cfg, savedCfg);
});

// A started orchestrator whose context holds `tokens`, `quietMin` minutes after its last turn.
async function atRest(tokens: number, quietMin: number, runtime = "fake"): Promise<FakeAgent> {
	cfg.orchestrator = { ...cfg.orchestrator, runtime };
	const session = join(DATA, "rest-compact-session.jsonl");
	writeFileSync(session, "{}\n");
	writeFileSync(join(DATA, "orchestrator.json"), JSON.stringify({ sessionFile: session, runtime: "omp" }));
	started.length = 0;
	restGuard.blocked = () => false;
	o.start();
	const agent = started.at(-1)!;
	await advance(4000);
	await agent.push({ type: "session", ref: session }, { type: "turn_start" }, { type: "usage", tokens, window: 1_000_000 }, { type: "turn_end" });
	expect(o.orch.status).toBe("idle");
	await advance(quietMin * 60_000);
	return agent;
}
async function finish(): Promise<void> {
	o.stop();
	await advance(1000);
	rmSync(join(DATA, "orchestrator.json"), { force: true });
}

test("the orchestrator starts a compaction only after the quiet period, once, and logs it", async () => {
	const agent = await atRest(AT * REST_FRACTION + 1000, 9);
	expect(agent.compacts).toBe(0);
	await advance(2 * 60_000);
	expect(agent.compacts).toBe(1);
	await advance(2 * 60_000);
	expect(agent.compacts).toBe(1);
	await agent.push({ type: "compaction", state: "done", tokensBefore: AT * REST_FRACTION + 1000 }, { type: "usage", tokens: 95_000, window: 1_000_000 });
	expect(readFileSync(paths.log, "utf8")).toMatch(/ahead-of-time compaction done: 181000 tokens before, at rest for \d+ min, \d+ s/);
	await finish();
});

test("the orchestrator leaves a context under the lower point alone", async () => {
	const low = await atRest(AT * REST_FRACTION - 1000, 30);
	expect(low.compacts).toBe(0);
	await finish();
});

test("the orchestrator waits while a prompt is queued or deferred", async () => {
	const agent = await atRest(AT * REST_FRACTION + 1000, 0);
	restGuard.blocked = () => true;
	await advance(20 * 60_000);
	expect(agent.compacts).toBe(0);
	restGuard.blocked = () => false;
	await advance(60_000);
	expect(agent.compacts).toBe(1);
	await finish();
});

test("an owner message during an ahead-of-time compaction aborts it and is delivered at once, without a fresh session", async () => {
	const agent = await atRest(AT * REST_FRACTION + 1000, 11);
	expect(agent.compacts).toBe(1);
	o.deliver("hello", true);
	expect(agent.aborts).toBe(1);
	expect(agent.sent).toEqual([]);
	await agent.push({ type: "compaction", state: "error", error: "Compaction cancelled", requested: true });
	expect(agent.sent.map(s => s.text.includes("hello"))).toEqual([true]);
	expect(o.orch.ctx.compaction).toEqual({});
	expect(started.length).toBe(1);
	expect(readFileSync(paths.log, "utf8")).toMatch(/ahead-of-time compaction aborted: 181000 tokens before/);
	await agent.push({ type: "turn_start" }, { type: "turn_end" });
	await finish();
});

test("omp: the orchestrator compacts at rest without an abort, and an owner message waits for the done event", async () => {
	const agent = await atRest(AT * REST_FRACTION + 1000, 11, "fakeOmp");
	expect(agent.compacts).toBe(1);
	o.deliver("hello", true);
	expect(agent.sent).toEqual([]);
	expect(o.orch.ctx.compaction.state).toBe("compacting");
	await agent.push({ type: "compaction", state: "done", tokensBefore: AT * REST_FRACTION + 1000 }, { type: "usage", tokens: 95_000, window: 1_000_000 });
	expect(agent.sent.map(s => s.text.includes("hello"))).toEqual([true]);
	expect(started.length).toBe(1);
	expect(readFileSync(paths.log, "utf8")).toMatch(/ahead-of-time compaction done: 181000 tokens before/);
	await agent.push({ type: "turn_start" }, { type: "turn_end" });
	await finish();
});

test("omp: an owner message that waited for a failed rest compaction is still delivered", async () => {
	const agent = await atRest(AT * REST_FRACTION + 1000, 11, "fakeOmp");
	expect(agent.compacts).toBe(1);
	o.deliver("hello", true);
	expect(agent.sent).toEqual([]);
	await agent.push({ type: "compaction", state: "error", error: "compaction failed", requested: true });
	expect(agent.sent.map(s => s.text.includes("hello"))).toEqual([true]);
	expect(o.orch.ctx.compaction.state).toBe("error");
	expect(started.length).toBe(1);
	expect(readFileSync(paths.log, "utf8")).toMatch(/ahead-of-time compaction failed: 181000 tokens before/);
	await agent.push({ type: "turn_start" }, { type: "turn_end" });
	await finish();
});

test("omp: owner prompt during stuck ahead-of-time compaction recycles cleanly after 45s", async () => {
	const agent = await atRest(AT * REST_FRACTION + 1000, 11, "fakeOmp");
	expect(agent.compacts).toBe(1);
	o.deliver("urgent owner prompt", true);
	expect(agent.sent).toEqual([]);
	expect(started.length).toBe(1);
	await advance(44_000);
	expect(started.length).toBe(1);
	await advance(2_000);
	expect(started.length).toBe(2);
	const next = started.at(-1)!;
	expect(next.sent.some(m => m.text.includes("urgent owner prompt"))).toBe(true);
	await finish();
});

test("omp: a rest compaction is not started while a prompt is held or the quiet period is short", async () => {
	const agent = await atRest(AT * REST_FRACTION + 1000, 9, "fakeOmp");
	await advance(30_000);
	expect(agent.compacts).toBe(0);
	restGuard.blocked = () => true;
	await advance(20 * 60_000);
	expect(agent.compacts).toBe(0);
	restGuard.blocked = () => false;
	await finish();
});

test("a compaction at rest or at night is skipped within 2 h of the last one or when it would remove under 40K tokens; the owner's compaction still runs", async () => {
	const calls: string[] = [];
	const port = ompPort(calls);
	const c = newCtx();
	c.tokens = 169_345;
	expect(requestAhead(c, port, "orch", "nightly fresh start")).toBe(true);
	noteEvent(c, { type: "compaction", state: "done", tokensBefore: 169_345 }, port);
	noteEvent(c, { type: "usage", tokens: 46_694 }, port);
	c.tokens = 55_259;
	await advance(61 * 60_000);
	expect(requestAhead(c, port, "orch", "nightly fresh start")).toBe(false);
	c.tokens = AT * REST_FRACTION;
	restAhead(c, port, "orch", OMP_REST, AT);
	expect(calls).toEqual(["compact"]);

	await advance(60 * 60_000);
	c.tokens = 46_694 + 39_999;
	expect(requestAhead(c, port, "orch", "nightly fresh start")).toBe(false);
	expect(calls).toEqual(["compact"]);
	c.tokens = 46_694 + 40_000;
	expect(requestAhead(c, port, "orch", "nightly fresh start")).toBe(true);
	expect(calls).toEqual(["compact", "compact"]);
	noteEvent(c, { type: "compaction", state: "done", tokensBefore: c.tokens }, port);

	requestCompact(c, port);
	expect(calls).toEqual(["compact", "compact", "compact"]);
});

test("agy 0-token idle rotation: fires at >=10m idle & >=80K ctx on rotate runtime with 0 LLM calls, skips below 80K, while busy, or on compact runtimes", async () => {
	expect(agy.caps.contextLimit).toBe("rotate");
	expect(agy.caps.restCompact).toBeUndefined();
	expect(AGY_IDLE_ROTATE_TOKENS).toBe(80_000);

	// Pure restRotateDue checks
	const baseFacts = { alive: true, canAbort: false, restCompact: false, idle: true, switching: false, failing: false, held: 0, workers: 0, limitHold: false, quietMs: REST_QUIET_MS, blocked: false };
	const ctx80 = { ...newCtx(), tokens: AGY_IDLE_ROTATE_TOKENS };
	expect(restRotateDue(ctx80, baseFacts, AGY_IDLE_ROTATE_TOKENS, "rotate")).toBe(true);
	expect(restRotateDue({ ...newCtx(), tokens: AGY_IDLE_ROTATE_TOKENS - 1 }, baseFacts, AGY_IDLE_ROTATE_TOKENS, "rotate")).toBe(false);
	expect(restRotateDue(ctx80, { ...baseFacts, quietMs: REST_QUIET_MS - 1 }, AGY_IDLE_ROTATE_TOKENS, "rotate")).toBe(false);
	expect(restRotateDue(ctx80, { ...baseFacts, idle: false }, AGY_IDLE_ROTATE_TOKENS, "rotate")).toBe(false);
	expect(restRotateDue(ctx80, { ...baseFacts, workers: 1 }, AGY_IDLE_ROTATE_TOKENS, "rotate")).toBe(false);
	expect(restRotateDue(ctx80, { ...baseFacts, blocked: true }, AGY_IDLE_ROTATE_TOKENS, "rotate")).toBe(false);
	expect(restRotateDue(ctx80, baseFacts, AGY_IDLE_ROTATE_TOKENS, "compact")).toBe(false);

	// End-to-end keepalive orchestrator with a fake agy rotate runtime
	const fakeAgy: RuntimeAdapter = {
		id: "agy",
		caps: { ...agy.caps },
		start() {
			const agent = new FakeAgent();
			started.push(agent);
			return agent;
		},
		classifyError: agy.classifyError,
		recentExchanges: () => "IN: previous question\nOUT: previous answer",
	};
	adapters.fakeAgy = fakeAgy;
	const agyAtRest = async (tokens: number, quietMin: number): Promise<FakeAgent> => {
		cfg.orchestrator = { ...cfg.orchestrator, runtime: "fakeAgy" };
		const session = join(DATA, "rest-rotate-session.jsonl");
		writeFileSync(session, "{}\n");
		rmSync(join(DATA, "orchestrator.json"), { force: true });
		started.length = 0;
		restGuard.blocked = () => false;
		o.start();
		const agent = started.at(-1)!;
		await advance(4000);
		await agent.push({ type: "session", ref: session }, { type: "turn_start" }, { type: "usage", tokens, window: 1_000_000 }, { type: "turn_end" });
		expect(o.orch.status).toBe("idle");
		await advance(quietMin * 60_000);
		return agent;
	};
	try {
		// Below 80K: stays put after 15m idle
		const low = await agyAtRest(AGY_IDLE_ROTATE_TOKENS - 1, 15);
		expect(started.at(-1)).toBe(low);
		expect(low.compacts).toBe(0);
		await finish();

		// At 85K before 10m idle: stays put; while blocked past 10m: stays put until unblocked
		const a1 = await agyAtRest(85_000, 9);
		expect(started.at(-1)).toBe(a1);
		restGuard.blocked = () => true;
		await advance(5 * 60_000);
		expect(started.at(-1)).toBe(a1);

		// Unblocked & >=10m idle & >=80K ctx: rotates cleanly to a fresh session with 0 LLM calls!
		restGuard.blocked = () => false;
		await advance(60_000);
		const a2 = started.at(-1)!;
		expect(a2).not.toBe(a1);
		expect(a1.compacts).toBe(0);
		expect(a2.compacts).toBe(0);
		expect(a2.sent).toEqual([]);
		await a2.push({ type: "session", ref: join(DATA, "rest-rotate-fresh.jsonl") });
		expect(o.orch.status).toBe("idle");
		expect(o.orch.ctx.tokens).toBe(0);

		// Staying idle at 0 tokens does not rotate again
		const afterRotate = started.length;
		await advance(15 * 60_000);
		expect(started.length).toBe(afterRotate);

		// Next owner message receives the disk handover + message in a single turn
		o.deliver("[dotz inbox] hello after idle", true);
		expect(a2.sent).toHaveLength(1);
		expect(a2.sent[0]!.text).toContain("[handover]");
		expect(a2.sent[0]!.text).toContain("IN: previous question");
		expect(a2.sent[0]!.text).toContain("[dotz inbox] hello after idle");
		await finish();
	} finally {
		delete adapters.fakeAgy;
	}
});
