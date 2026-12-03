import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createPrompts, type WorkRow } from "../prompts.ts";
import { createAsyncYield } from "./agy-async-yield.ts";
import { pollSubagentTranscript, type TrackedSubagent } from "./agy-subagents.ts";
import { agy, AGY_ORCHESTRATOR_ASYNC, AGY_TOOL_HYGIENE } from "./agy.ts";
import { advance } from "./test-clock.ts";
import type { AgentEvent, AgentProcess, SpawnOpts } from "./types.ts";

const FAKE = join(import.meta.dir, "fixtures", "fake-agy.ts");
chmodSync(FAKE, 0o755);
const WAIT_MS = 10_000;

type Run = { proc: AgentProcess; dir: string; events: AgentEvent[]; log: string; until(pred: (e: AgentEvent) => boolean, after?: number): Promise<number> };
const runs: AgentProcess[] = [];
afterEach(() => {
	for (const p of runs.splice(0)) p.kill(true);
});

function start(o: Partial<SpawnOpts> = {}, env: Record<string, string> = {}): Run {
	const dir = mkdtempSync(join(tmpdir(), "agy-async-test-"));
	const log = join(dir, "agy.log");
	const saved = { ...process.env };
	Object.assign(process.env, { DOTZ_AGY: FAKE, FAKE_AGY_LOG: log, ...env });
	try {
		const proc = agy.start({ role: "orchestrator", cwd: dir, model: "google/gemini-4-neon:low", env: { DOTZ_DIR: process.env.DOTZ_DIR! }, systemNote: "steer mark rule", ...o });
		runs.push(proc);
		const events: AgentEvent[] = [];
		const waiters: (() => void)[] = [];
		void (async () => {
			for await (const ev of proc.events) {
				events.push(ev);
				for (const w of waiters.splice(0)) w();
			}
		})();
		const until = async (pred: (e: AgentEvent) => boolean, after = 0): Promise<number> => {
			const deadline = AbortSignal.timeout(WAIT_MS);
			for (;;) {
				const i = events.findIndex((e, k) => k >= after && pred(e));
				if (i >= 0) return i;
				if (deadline.aborted) throw new Error(`no matching event within ${WAIT_MS} ms; got ${events.map(e => e.type).join(",")}`);
				await new Promise<void>(resolve => {
					waiters.push(resolve);
					deadline.addEventListener("abort", () => resolve(), { once: true });
				});
			}
		};
		return { proc, dir, events, log, until };
	} finally {
		for (const k of ["DOTZ_AGY", "FAKE_AGY_LOG", ...Object.keys(env)]) if (saved[k] === undefined) delete process.env[k];
		Object.assign(process.env, saved);
	}
}

const received = (log: string): Record<string, any>[] => readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l));
const mkTranscript = (id: string) => {
	const file = join(process.env.DOTZ_DIR!, "runtime", "agy", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "prev" })}\n`);
	return file;
};

test("createAsyncYield polls until transcript writes completed PLANNER_RESPONSE and yields without firing when subagents already ended", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-yield-unit-"));
	const file = join(dir, "transcript.jsonl");
	writeFileSync(file, `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "go" })}\n`);
	let yielded = 0;
	let waiting = true;
	const y = createAsyncYield({
		transcriptFile: () => file,
		canYield: () => waiting,
		syncSubagents: () => {},
		onYield: () => { yielded++; },
		debounceMs: () => 20,
		pollMs: () => 20,
	});
	y.beginTurn();
	y.noteActivity(true);
	await advance(25);
	expect(yielded).toBe(0);
	writeFileSync(file, `${readFileSync(file, "utf8")}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "[later]" })}\n`);
	await advance(25);
	expect(yielded).toBe(1);

	y.beginTurn();
	writeFileSync(file, `${readFileSync(file, "utf8")}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "next" })}\n`);
	waiting = false;
	y.noteActivity(true);
	await advance(50);
	expect(yielded).toBe(1);
});

test("AGY_ORCHESTRATOR_ASYNC is appended only for orchestrator sessions and never for lanes", async () => {
	const orch = start({ role: "orchestrator" });
	orch.proc.send("hi", "prompt");
	await orch.until(e => e.type === "turn_end");
	const orchAppend = received(orch.log).find(m => m.method === "session/new")!.params._meta.antigravity.systemPrompt.append;
	expect(orchAppend).toBe(`steer mark rule\n\n${AGY_TOOL_HYGIENE}\n\n${AGY_ORCHESTRATOR_ASYNC}`);

	const laneDir = mkdtempSync(join(tmpdir(), "agy-lane-"));
	const lane = start({ role: "lane", lane: { name: "l1", dir: laneDir, workerModel: "google/gemini-4-neon:low", compactAt: 300000, keepRecent: 30000 } });
	lane.proc.send("hi", "prompt");
	await lane.until(e => e.type === "turn_end");
	const laneAppend = received(lane.log).find(m => m.method === "session/new")!.params._meta.antigravity.systemPrompt.append;
	expect(laneAppend).toBe(`steer mark rule\n\n${AGY_TOOL_HYGIENE}`);
	expect(laneAppend).not.toContain("Antigravity async delegation");
});

test("orchestrator soft-yields [later] on invoke_subagent, runs interleaved followUp immediately, and routes orphan wake to original request", async () => {
	const t = mkTranscript("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1");
	const run = start({ role: "orchestrator", resume: t }, { FAKE_AGY_TRANSCRIPT: t, FAKE_AGY_SUB_DONE_MS: "220", DOTZ_AGY_YIELD_MS: "25" });

	const posted: { target: string; text: string; replyTo?: string }[] = [];
	const cards: { target: string; text: string; worker?: string }[] = [];
	const rows = new Map<string, WorkRow>();
	let working = false;

	const q = createPrompts({
		deliver: text => run.proc.send(text, "followUp"),
		steer: text => (run.proc.send(text, "steer"), true),
		working: () => working,
		note: (_t, _r, text) => text,
		isNote: () => false,
		post: async (target, text, replyTo) => (posted.push({ target, text, replyTo }), { delivered: true }),
		announce: (target, text, worker) => cards.push({ target, text, worker }),
		clearProgress: () => {},
		persist: () => {},
		log: () => {},
		work: () => [...rows.values()],
	});

	let seen = 0;
	const pumpToPrompts = () => {
		while (seen < run.events.length) {
			const ev = run.events[seen++]!;
			if (ev.type === "turn_start") working = true;
			else if (ev.type === "user") q.onPrompt(ev.text);
			else if (ev.type === "workers_spawned") {
				q.workersSpawned(ev.workers);
				for (const w of ev.workers) rows.set(w.id, { id: w.id, status: "running", startedAt: Date.now(), description: w.description ?? w.id });
			} else if (ev.type === "workers_done") {
				for (const id of ev.ids) {
					const r = rows.get(id);
					if (r) r.status = "done";
				}
				q.workersDone(ev.ids);
			} else if (ev.type === "assistant" && (ev.stop === "stop" || ev.stop === "length")) {
				q.onAnswer(ev.text);
			} else if (ev.type === "turn_end") {
				working = false;
				q.settleTurn();
			}
		}
	};

	// 1. Owner asks for background work (m1) -> subagent spawns -> [later] soft-yields WITHOUT session/cancel
	q.deliver("async-sub", { target: "web", replyTo: "m1", owner: true });
	const u1 = await run.until(e => e.type === "usage");
	await advance(30);
	const end1 = await run.until(e => e.type === "turn_end", u1);
	pumpToPrompts();

	expect(run.proc.awaitingAsync?.()).toBe(true);
	expect(received(run.log).some(m => m.method === "session/cancel")).toBe(false);
	expect(cards).toEqual([{ target: "web", text: "백그라운드 작업으로 맡겼어요: 비동기 조사", worker: "sub-a1" }]);

	// 2. While subagent 1 still runs, a different conversation (ch:1, m2) arrives as followUp -> runs & answers IMMEDIATELY
	q.deliver("quick-check", { target: "ch:1", replyTo: "m2", owner: true });
	const u2 = await run.until(e => e.type === "usage", end1 + 1);
	await advance(30);
	const end2 = await run.until(e => e.type === "turn_end", u2);
	pumpToPrompts();
	expect(posted).toEqual([{ target: "ch:1", text: "interleaved: quick-check", replyTo: "m2" }]);
	expect(run.proc.awaitingAsync?.()).toBe(true);

	// 3. Subagent 1 finishes -> orphan wakeup routes result back to original web m1!
	const end3 = await run.until(e => e.type === "turn_end", end2 + 1);
	pumpToPrompts();
	expect(end3).toBeGreaterThan(end2);
	expect(run.proc.awaitingAsync?.()).toBe(false);
	expect(posted).toEqual([
		{ target: "ch:1", text: "interleaved: quick-check", replyTo: "m2" },
		{ target: "web", text: "서브에이전트 결과 완료", replyTo: "m1" },
	]);
});

test("staggered two subagents yield first completion immediately and compact waits until all subagents settle", async () => {
	const t = mkTranscript("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2");
	const run = start({ role: "orchestrator", resume: t }, { FAKE_AGY_TRANSCRIPT: t, FAKE_AGY_SUB_DONE_MS: "150", DOTZ_AGY_YIELD_MS: "25" });

	run.proc.send("async-sub-two", "prompt");
	const u1 = await run.until(e => e.type === "usage");
	await advance(30);
	const end1 = await run.until(e => e.type === "turn_end", u1);
	expect(run.events.slice(0, end1).some(e => e.type === "assistant" && e.text === "[later]" && e.stop === "stop")).toBe(true);
	expect(run.proc.awaitingAsync?.()).toBe(true);

	// Request compact while subagents are running: must wait until both finish!
	run.proc.compact();

	// Subagent 1 finishes while subagent 2 is still running -> soft-yields 1st result immediately
	const u2 = await run.until(e => e.type === "usage", end1 + 1);
	await advance(30);
	const end2 = await run.until(e => e.type === "turn_end", u2);
	expect(run.events.slice(end1 + 1, end2).some(e => e.type === "assistant" && e.text === "1번 서브에이전트 결과 완료" && e.stop === "stop")).toBe(true);
	expect(run.events.slice(0, end2).some(e => e.type === "compaction")).toBe(false);

	// Subagent 2 finishes -> natural end_turn, then queued compact runs!
	const end3 = await run.until(e => e.type === "turn_end", end2 + 1);
	expect(run.events.slice(end2 + 1, end3).some(e => e.type === "assistant" && e.text === "2번 서브에이전트 결과 완료" && e.stop === "stop")).toBe(true);
	const compacted = await run.until(e => e.type === "compaction" && e.state === "done", end3 + 1);
	expect(compacted).toBeGreaterThan(end3);
	expect(run.proc.awaitingAsync?.()).toBe(false);
});

test("pollSubagentTranscript keeps a subagent running while its own background task has not reported back", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-sub-bg-"));
	const file = join(dir, "sub.jsonl");
	const base = [
		JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep 25"' } }] }),
		JSON.stringify({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: sub-1/task-2\n" }),
		JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Started the command." }),
	];
	writeFileSync(file, `${base.join("\n")}\n`);
	const tracked: TrackedSubagent = { id: "c1", convId: "sub-1", transcript: file, status: "running" };
	expect(pollSubagentTranscript(tracked, false)).toBeUndefined();

	writeFileSync(file, `${[...base, JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=sub-1/task-2 content=done" }), JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "All done." })].join("\n")}\n`);
	tracked.mtime = undefined;
	expect(pollSubagentTranscript(tracked, false)).toEqual({ status: "done" });
});
