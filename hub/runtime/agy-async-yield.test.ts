import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createPrompts, type WorkRow } from "../prompts.ts";
import { createAsyncYield, createSteerFlush } from "./agy-async-yield.ts";
import { transcriptCompletedBeforeSteer, transcriptCompletedBeforeWake, transcriptSteerInput } from "./agy-final-guard.ts";
import { pollSubagentTranscript, type TrackedSubagent } from "./agy-subagents.ts";
import { agy, AGY_ORCHESTRATOR_ASYNC, AGY_TOOL_HYGIENE, AgyUpdates } from "./agy.ts";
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
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("without `[later]`");
	expect(AGY_ORCHESTRATOR_ASYNC).not.toContain("2+ independent requests");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("multi-file");
	expect(AGY_ORCHESTRATOR_ASYNC).not.toContain('Model: "flash"');
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("never `flash_lite`/`flash`/`pro`");
	expect(AGY_ORCHESTRATOR_ASYNC).toContain("dotz_lane");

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

	q.deliver("async-sub", { target: "web", replyTo: "m1", owner: true });
	const u1 = await run.until(e => e.type === "usage");
	await advance(30);
	const end1 = await run.until(e => e.type === "turn_end", u1);
	pumpToPrompts();

	expect(run.proc.awaitingAsync?.()).toBe(true);
	expect(received(run.log).some(m => m.method === "session/cancel")).toBe(false);
	expect(cards).toEqual([{ target: "web", text: "백그라운드 작업으로 맡겼어요: 비동기 조사", worker: "sub-a1" }]);

	q.deliver("quick-check", { target: "ch:1", replyTo: "m2", owner: true });
	const u2 = await run.until(e => e.type === "usage", end1 + 1);
	await advance(30);
	const end2 = await run.until(e => e.type === "turn_end", u2);
	pumpToPrompts();
	expect(posted).toEqual([{ target: "ch:1", text: "interleaved: quick-check", replyTo: "m2" }]);
	expect(run.proc.awaitingAsync?.()).toBe(true);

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

	run.proc.compact();

	const u2 = await run.until(e => e.type === "usage", end1 + 1);
	await advance(30);
	const end2 = await run.until(e => e.type === "turn_end", u2);
	expect(run.events.slice(end1 + 1, end2).some(e => e.type === "assistant" && e.text === "1번 서브에이전트 결과 완료" && e.stop === "stop")).toBe(true);
	expect(run.events.slice(0, end2).some(e => e.type === "compaction")).toBe(false);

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

test("createAsyncYield keeps backing off past 2s until delayed transcript flush lands", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-yield-delay-"));
	const file = join(dir, "transcript.jsonl");
	writeFileSync(file, `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "go" })}\n`);
	let yielded = 0;
	let checks = 0;
	const y = createAsyncYield({
		transcriptFile: () => file,
		canYield: () => true,
		syncSubagents: () => { checks++; },
		onYield: () => { yielded++; },
		debounceMs: () => 300,
		pollMs: () => 250,
	});
	y.beginTurn();
	y.noteActivity(true);
	await advance(10_000);
	expect(yielded).toBe(0);
	expect(checks).toBeGreaterThan(8);
	expect(checks).toBeLessThan(25);
	writeFileSync(file, `${readFileSync(file, "utf8")}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "늦게 플러시된 답변" })}\n`);
	await advance(2_100);
	expect(yielded).toBe(1);
	y.disarm();
});

test("subagent namespaced tool_call does not wipe parent text, block open tools, or wake an idle parent", async () => {
	const u = new AgyUpdates();
	u.startTurn([], "req");
	u.update({ sessionUpdate: "tool_call", toolCallId: "sub-1", name: "invoke_subagent", rawInput: { TypeName: "self", Role: "Fixer" } });
	u.update({ sessionUpdate: "tool_call_update", toolCallId: "sub-1", status: "completed", rawOutput: JSON.stringify({ conversationId: "c2f9e73e-53f4-4e18-9f5d-8eed243ca431" }) });
	u.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "부모 답변 앞 " } });
	const subCallEvs = u.update({ sessionUpdate: "tool_call", toolCallId: "c2f9e73e-53f4-4e18-9f5d-8eed243ca431:call_1535", name: "run_command", rawInput: { CommandLine: "git push", toolSummary: "커밋 푸시" } });
	expect(subCallEvs.some(e => e.type === "assistant")).toBe(false);
	expect(subCallEvs.some(e => e.type === "activity")).toBe(false);
	expect(subCallEvs).toContainEqual({ type: "subagent", update: { id: "sub-1", status: "running", tool: "run_command", intent: "커밋 푸시" } });
	expect(u.hasOpenTools()).toBe(false);
	const subDoneEvs = u.update({ sessionUpdate: "tool_call_update", toolCallId: "c2f9e73e-53f4-4e18-9f5d-8eed243ca431:call_1535", status: "completed", rawOutput: "ok" });
	expect(subDoneEvs.some(e => e.type === "activity")).toBe(false);
	u.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "뒤" } });
	const ended = u.endTurn({ stopReason: "end_turn" });
	expect(ended.find(e => e.type === "assistant")).toEqual({ type: "assistant", text: "부모 답변 앞 뒤", stop: "stop" });

	const t = mkTranscript("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb3");
	const run = start({ role: "orchestrator", resume: t }, { FAKE_AGY_TRANSCRIPT: t, FAKE_AGY_SUB_DONE_MS: "250", FAKE_AGY_SUB_IDLE_TOOL: "1", DOTZ_AGY_YIELD_MS: "25" });
	run.proc.send("async-sub", "prompt");
	const u1 = await run.until(e => e.type === "usage");
	await advance(30);
	const end1 = await run.until(e => e.type === "turn_end", u1);

	const idleSubUpdate = await run.until(e => e.type === "subagent" && e.update.tool === "run_command" && e.update.intent === "원격 푸시", end1 + 1);
	expect(run.events.slice(end1 + 1, idleSubUpdate + 1).some(e => e.type === "turn_start")).toBe(false);

	run.proc.send("interleaved-sub-tool", "followUp");
	const u2 = await run.until(e => e.type === "usage", idleSubUpdate + 1);
	await advance(30);
	const end2 = await run.until(e => e.type === "turn_end", u2);
	const ans2 = run.events.slice(idleSubUpdate + 1, end2).filter(e => e.type === "assistant");
	expect(ans2).toEqual([{ type: "assistant", text: "리뷰 프롬프트 본문 전체", stop: "stop" }]);
	expect(run.events.slice(end1 + 1, end2).some(e => e.type === "activity" && e.row.type === "tool_call" && e.row.call_id?.includes(":"))).toBe(false);
});

test("transcriptCompletedBeforeWake distinguishes subagent wake from Stop-hook block and tracks exact UTF-8 byte boundary", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-wake-boundary-"));
	const file = join(dir, "transcript.jsonl");
	const prev = `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "질문" })}\n`;
	const after0 = Buffer.byteLength(prev);
	const draft = `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "차단된 한글 초안" })}\n`;
	const stopBlock = `${JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "<SYSTEM_MESSAGE>\nStop hook blocked termination: 보완 필요" })}\n`;
	writeFileSync(file, prev + draft + stopBlock);
	expect(transcriptCompletedBeforeWake(file, after0)).toBeUndefined();

	const finalA = `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "완료된 한글 답변 A" })}\n`;
	const wake1 = `${JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-03T23:47:38Z sender=c2f9e73e-53f4-4e18-9f5d-8eed243ca431 content=done" })}\n`;
	const finalB = `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "후속 한글 답변 B" })}\n`;
	writeFileSync(file, prev + draft + stopBlock + finalA + wake1 + finalB);
	const got = transcriptCompletedBeforeWake(file, after0);
	expect(got).toEqual({ text: "완료된 한글 답변 A", wakeEndBytes: Buffer.byteLength(prev + draft + stopBlock + finalA + wake1) });
	expect(transcriptCompletedBeforeWake(file, got!.wakeEndBytes)).toBeUndefined();
});

test("transcriptCompletedBeforeSteer and transcriptSteerInput distinguish mid-turn steer USER_INPUT from Stop-hook block and initial prompt", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-steer-boundary-"));
	const file = join(dir, "transcript.jsonl");
	const initial = `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\n영상 파이프라인\n</USER_REQUEST>" })}\n`;
	const toolStep = `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "확인할게요", tool_calls: [{ name: "read_file" }] })}\n`;
	const draft = `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "차단된 초안" })}\n`;
	const stopBlock = `${JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "<SYSTEM_MESSAGE>\nStop hook blocked termination: 보완 필요" })}\n`;
	writeFileSync(file, initial + toolStep + draft + stopBlock);
	expect(transcriptCompletedBeforeSteer(file, 0)).toBeUndefined();
	expect(transcriptSteerInput(file, 0, "[dotz gateway] #신혼여행")).toBeUndefined();

	const finalA = `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "영상 파이프라인 개편안 완료" })}\n`;
	const steer = `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\n[dotz gateway] #신혼여행 준비 평점순\n</USER_REQUEST>" })}\n`;
	writeFileSync(file, initial + toolStep + draft + stopBlock + finalA + steer);
	const expectedEnd = Buffer.byteLength(initial + toolStep + draft + stopBlock + finalA + steer);
	expect(transcriptCompletedBeforeSteer(file, 0)).toEqual({ text: "영상 파이프라인 개편안 완료", steerEndBytes: expectedEnd });
	expect(transcriptCompletedBeforeSteer(file, expectedEnd)).toBeUndefined();
	expect(transcriptSteerInput(file, 0, "[dotz gateway] #신혼여행")).toBe(expectedEnd);
	expect(transcriptSteerInput(file, expectedEnd, "[dotz gateway] #신혼여행")).toBeUndefined();
});

test("subagent wake arriving before asyncYield yields sealed answer separately without breaking Stop-hook retry", async () => {
	for (const promptText of ["interleaved-wake-race", "interleaved-wake-race-msg"] as const) {
		const id = promptText === "interleaved-wake-race" ? "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb4" : "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb5";
		const t = mkTranscript(id);
		const run = start({ role: "orchestrator", resume: t }, { FAKE_AGY_TRANSCRIPT: t, FAKE_AGY_SUB_DONE_MS: "5000", DOTZ_AGY_YIELD_MS: "25" });

		const posted: { target: string; text: string; replyTo?: string }[] = [];
		const rows = new Map<string, WorkRow>();
		let working = false;
		const q = createPrompts({
			deliver: text => run.proc.send(text, "followUp"),
			steer: text => (run.proc.send(text, "steer"), true),
			working: () => working,
			note: (_t, _r, text) => text,
			isNote: () => false,
			post: async (target, text, replyTo) => (posted.push({ target, text, replyTo }), { delivered: true }),
			announce: () => {},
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
					for (const wid of ev.ids) {
						const r = rows.get(wid);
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

		q.deliver("async-sub", { target: "web", replyTo: "m1", owner: true });
		const u1 = await run.until(e => e.type === "usage");
		await advance(30);
		const end1 = await run.until(e => e.type === "turn_end", u1);
		pumpToPrompts();

		q.deliver(promptText, { target: "web", replyTo: "m2", owner: true });
		const end2 = await run.until(e => e.type === "turn_end", end1 + 1);
		const end3 = await run.until(e => e.type === "turn_end", end2 + 1);
		pumpToPrompts();

		expect(end3).toBeGreaterThan(end2);
		expect(posted).toEqual([
			{ target: "web", text: "리뷰 프롬프트 완료", replyTo: "m2" },
			{ target: "web", text: "카드 버그 수정 완료", replyTo: "m1" },
		]);
	}

	const t6 = mkTranscript("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb6");
	const run6 = start({ role: "orchestrator", resume: t6 }, { FAKE_AGY_TRANSCRIPT: t6, FAKE_AGY_SUB_DONE_MS: "5000", DOTZ_AGY_YIELD_MS: "25" });
	run6.proc.send("async-sub", "prompt");
	const u1 = await run6.until(e => e.type === "usage");
	await advance(30);
	const end1 = await run6.until(e => e.type === "turn_end", u1);

	run6.proc.send("interleaved-stop-retry", "followUp");
	const u2 = await run6.until(e => e.type === "usage" && e.tokens === 2400, end1 + 1);
	await advance(30);
	const end2 = await run6.until(e => e.type === "turn_end", u2);
	expect(run6.events.slice(end1 + 1, end2).filter(e => e.type === "assistant")).toEqual([{ type: "assistant", text: "통과된 최종 답", stop: "stop" }]);
});

test("resumed agy session seeds prior completed subagents so new invoke_subagent never steals old convIds or triggers finalGuard cancel", async () => {
	const oldId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1";
	const t = mkTranscript("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb9");
	writeFileSync(t, [
		JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created At: t0\nCreated the following subagent:\n{"conversationId":"${oldId}","logAbsoluteUri":"file:///tmp/old.jsonl"}` }),
		JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] sender=${oldId} content=old reply` }),
	].join("\n") + "\n");

	const run = start({ role: "orchestrator", resume: t }, { FAKE_AGY_TRANSCRIPT: t, FAKE_AGY_SUB_DONE_MS: "220", DOTZ_AGY_YIELD_MS: "25", DOTZ_AGY_FINAL_IDLE_MS: "60" });
	run.proc.send("async-sub", "prompt");
	const u1 = await run.until(e => e.type === "usage");
	await advance(30);
	const end1 = await run.until(e => e.type === "turn_end", u1);
	expect(run.proc.awaitingAsync?.()).toBe(true);
	expect(received(run.log).some(m => m.method === "session/cancel")).toBe(false);
	const end2 = await run.until(e => e.type === "turn_end", end1 + 1);
	expect(end2).toBeGreaterThan(end1);
	expect(run.proc.awaitingAsync?.()).toBe(false);
});

test("pre-wake yield still flushes a completed report before a wake thought even while a background shell task is tracked", async () => {
	const t = mkTranscript("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbb10");
	const run = start({ role: "orchestrator", resume: t }, { FAKE_AGY_TRANSCRIPT: t, DOTZ_AGY_YIELD_MS: "25" });
	run.proc.send("bg-wake-race", "prompt");
	const end1 = await run.until(e => e.type === "turn_end");
	const end2 = await run.until(e => e.type === "turn_end", end1 + 1);
	expect(run.events.slice(0, end1).filter(e => e.type === "assistant")).toEqual([{ type: "assistant", text: "배포와 검증 완료했어요.", stop: "stop" }]);
	expect(run.events.slice(end1 + 1, end2).filter(e => e.type === "assistant")).toEqual([{ type: "assistant", text: "[later]", stop: "stop" }]);
});

test("mid-turn steer around a completed text-only PLANNER_RESPONSE emits pre-steer answer for original request and routes steered workers to steered reply_to", async () => {
	for (const promptText of ["pre-steer-answer-transcript", "pre-steer-answer-rpc"] as const) {
		const id = promptText === "pre-steer-answer-transcript" ? "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbb11" : "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbb12";
		const t = mkTranscript(id);
		const run = start({ role: "orchestrator", resume: t }, { FAKE_AGY_TRANSCRIPT: t, FAKE_AGY_SUB_DONE_MS: "220", DOTZ_AGY_YIELD_MS: "25" });

		const posted: { target: string; text: string; replyTo?: string }[] = [];
		const interims: { target: string; text: string }[] = [];
		const cards: { target: string; text: string; worker?: string }[] = [];
		const rows = new Map<string, WorkRow>();
		let working = false;

		const q = createPrompts({
			deliver: text => run.proc.send(text, "followUp"),
			steer: text => (run.proc.send(text, "steer"), true),
			working: () => working,
			note: (_t, replyTo, text) => `[dotz gateway] reply_to "${replyTo}"\n${text}`,
			isNote: text => text.startsWith("[dotz gateway]"),
			post: async (target, text, replyTo) => (posted.push({ target, text, replyTo }), { delivered: true }),
			interim: (target, text) => { interims.push({ target, text }); },
			announce: (target, text, worker) => { cards.push({ target, text, worker }); },
			clearProgress: () => {},
			persist: () => {},
			log: () => {},
			work: () => [...rows.values()],
		});

		let seen = 0;
		const pumpToPrompts = (limit = run.events.length) => {
			while (seen < limit) {
				const ev = run.events[seen++]!;
				if (ev.type === "turn_start") working = true;
				else if (ev.type === "user") q.onPrompt(ev.text);
				else if (ev.type === "workers_spawned") {
					q.workersSpawned(ev.workers);
					for (const w of ev.workers) rows.set(w.id, { id: w.id, status: "running", startedAt: Date.now(), description: w.description ?? w.id });
				} else if (ev.type === "workers_done") {
					for (const wid of ev.ids) {
						const r = rows.get(wid);
						if (r) r.status = "done";
					}
					q.workersDone(ev.ids);
				} else if (ev.type === "assistant" && (ev.stop === "stop" || ev.stop === "length")) {
					q.onAnswer(ev.text);
				} else if (ev.type === "turn_end") {
					working = false;
					q.settleTurn();
					q.redeliverSteered();
				}
			}
		};

		q.deliver(promptText, { target: "web", replyTo: "fbf0cde2", owner: true });
		const u1 = await run.until(e => e.type === "usage" && e.tokens === 1800);
		pumpToPrompts(u1 + 1);

		expect(q.deliver("#신혼여행 준비 평점순으로 보여줘", { target: "web", replyTo: "b2496c3e", owner: true })).toBe(true);
		const u2 = await run.until(e => e.type === "usage" && e.tokens === 2400, u1 + 1);
		await advance(30);
		const end1 = await run.until(e => e.type === "turn_end", u2);
		pumpToPrompts(end1 + 1);
		await Promise.resolve();

		expect(posted).toEqual([
			{
				target: "web",
				text: "영상 파이프라인 개편안\n\n결정: 어느 방향으로 잡을까요?\n1) 2.5D 합성\n2) 하이브리드",
				replyTo: "fbf0cde2",
			},
		]);
		expect(interims).toEqual([{ target: "web", text: "14곳 리조트 평점을 병렬로 수집해 반영한 뒤 정리해 드릴게요." }]);
		expect(q.linkOf("sub-s1")?.replyTo).toBe("b2496c3e");
		expect(q.linkOf("sub-s2")?.replyTo).toBe("b2496c3e");
		expect(q.deferredOpen().map(d => d.replyTo)).toEqual(["b2496c3e"]);
		expect(cards.map(c => c.worker)).toEqual(["sub-s1", "sub-s2"]);

		const end2 = await run.until(e => e.type === "turn_end", end1 + 1);
		expect(end2).toBeGreaterThan(end1);
		pumpToPrompts(end2 + 1);
		await Promise.resolve();

		expect(posted).toEqual([
			{
				target: "web",
				text: "영상 파이프라인 개편안\n\n결정: 어느 방향으로 잡을까요?\n1) 2.5D 합성\n2) 하이브리드",
				replyTo: "fbf0cde2",
			},
			{
				target: "web",
				text: "몰디브 14곳 평점순 반영 완료 [space:space-3]",
				replyTo: "b2496c3e",
			},
		]);
		expect(q.deferredOpen()).toEqual([]);
	}
});

test("createSteerFlush performs zero transcript lookups when pending is empty and caches unchanged stamp when pending", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-steer-cache-"));
	const file = join(dir, "transcript.jsonl");
	const initial = `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "start" })}\n`;
	writeFileSync(file, initial);
	const u = new AgyUpdates();
	u.startTurn([], "start");
	u.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } });
	let lookups = 0;
	const pushed: AgentEvent[] = [];
	const sf = createSteerFlush({
		updates: u,
		active: () => true,
		transcriptFile: () => {
			lookups++;
			return file;
		},
		transcriptSize: () => Buffer.byteLength(readFileSync(file)),
		earliestActivePrompt: () => 1,
		advanceCursors: () => {},
		push: (...evs) => { pushed.push(...evs); },
	});
	sf.reset(Buffer.byteLength(initial));
	for (let i = 0; i < 50; i++) {
		sf.onUpdate(false, "agent_message_chunk");
		sf.onUpdate(true, "agent_thought_chunk");
	}
	expect(lookups).toBe(0);
	sf.enqueue("[dotz gateway] follow up");
	sf.onUpdate(false, "agent_message_chunk");
	expect(lookups).toBe(0);
	sf.onUpdate(true, "agent_thought_chunk");
	expect(lookups).toBe(1);
	const afterFinal = `${initial}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "done A" })}\n${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "[dotz gateway] follow up" })}\n`;
	writeFileSync(file, afterFinal);
	sf.onUpdate(true, "agent_thought_chunk");
	expect(pushed.some(e => e.type === "assistant" && e.text === "working...")).toBe(true);
	expect(pushed.some(e => e.type === "user" && e.text === "[dotz gateway] follow up")).toBe(true);
});
