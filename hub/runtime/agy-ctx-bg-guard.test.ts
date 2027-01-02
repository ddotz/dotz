import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createPrompts, type WorkRow } from "../prompts.ts";
import { emitEventActivity, endSubagents, subagentsOf } from "../activity.ts";
import { DEFAULTS } from "../config.ts";
import { workerHeaderLabel, workersOf } from "../lanevis.ts";
import { agy } from "./agy.ts";
import { AGY_BG_TASK_STALL_MS, bgTaskLogFile, createBgTaskGuard, type BgTaskMeta } from "./agy-bg-tasks.ts";
import { AGY_SUBAGENT_CTX_HARD_TOKENS, AGY_SUBAGENT_CTX_WARN_TOKENS, latestSubagentContextTokens, pollSubagentTranscript, scanParentTranscript, syncAndPollSubagents, TASK_ID_RE, type ParentSubState, type TrackedSubagent } from "./agy-subagents.ts";
import { advance } from "./test-clock.ts";
import type { AgentEvent, AgentProcess, SpawnOpts } from "./types.ts";

const WAIT_MS = 10_000;
const runs: AgentProcess[] = [];
afterEach(() => {
	for (const p of runs.splice(0)) p.kill(true);
});

const SCRIPTED_AGY = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const update = (u) => send({ method: "session/update", params: { sessionId: process.env.FAKE_SID || "s-guard", update: u } });
const chunk = (k, text) => update({ sessionUpdate: k, content: { type: "text", text } });
const log = (m) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify(m) + "\\n");
const appendTx = (step) => process.env.FAKE_TX && appendFileSync(process.env.FAKE_TX, JSON.stringify(step) + "\\n");

let hanging;
let openPrompt;

function handle(m) {
	log(m);
	if (m.method === "initialize") {
		return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, load: {} } } } });
	}
	if (m.method === "session/resume" || m.method === "session/new") {
		return send({ id: m.id, result: { ...(m.method === "session/new" ? { sessionId: process.env.FAKE_SID || "s-guard" } : {}), models: { currentModelId: "gemini-4-neon-low", availableModels: [{ modelId: "gemini-4-neon-low" }, { modelId: "gemini-4-neon-high" }] } } });
	}
	if (m.method === "session/set_model") {
		send({ id: m.id, result: {} });
		if (openPrompt !== undefined && m.params?.modelId === "gemini-4-neon-high") {
			const sid = process.env.FAKE_SID || "s-guard";
			const tid = sid + "/task-82";
			appendTx({ type: "SYSTEM_MESSAGE", status: "DONE", content: "<SYSTEM_MESSAGE>\\n[Message] timestamp=2027-01-02T16:00:00Z sender=" + tid + " priority=MESSAGE_PRIORITY_LOW content=workflow done\\n</SYSTEM_MESSAGE>" });
			chunk("agent_message_chunk", "Phase 1 워크플로우 결과를 정리했어요.");
			const prev = openPrompt;
			openPrompt = undefined;
			send({ id: prev, result: { stopReason: "end_turn" } });
		}
		return;
	}
	if (m.method === "session/cancel") {
		if (hanging !== undefined) {
			const id = hanging;
			hanging = undefined;
			send({ id, result: { stopReason: "cancelled" } });
		}
		if (openPrompt !== undefined) {
			const id = openPrompt;
			openPrompt = undefined;
			send({ id, result: { stopReason: "cancelled" } });
		}
		return;
	}
	if (m.method !== "session/prompt") return;
	const text = m.params.prompt[0].text;
	if (text === "bg-final-hung") {
		const tid = (process.env.FAKE_SID || "s-guard") + "/task-66";
		update({ sessionUpdate: "tool_call", toolCallId: "rc-66", name: "run_command", rawInput: { CommandLine: "python3 diag.py" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "rc-66", status: "completed", rawOutput: "Tool is running as a background task with task id: " + tid });
		appendTx({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: " + tid });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", content: "진단 완료했어요." });
		chunk("agent_message_chunk", "진단 완료했어요.");
		update({ sessionUpdate: "usage_update", used: 1200, size: 1048576 });
		hanging = m.id;
		return;
	}
	if (text === "bg-silent-wait") {
		const tid = (process.env.FAKE_SID || "s-guard") + "/task-77";
		update({ sessionUpdate: "tool_call", toolCallId: "rc-77", name: "run_command", rawInput: { CommandLine: "python3 hung.py" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "rc-77", status: "completed", rawOutput: "Tool is running as a background task with task id: " + tid });
		appendTx({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: " + tid });
		hanging = m.id;
		return;
	}
	if (text.includes("manage_task") && text.includes("task-77")) {
		const tid = (process.env.FAKE_SID || "s-guard") + "/task-77";
		update({ sessionUpdate: "tool_call", toolCallId: "mk-77", name: "manage_task", rawInput: { Action: "kill", TaskId: tid } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "mk-77", status: "completed", rawOutput: "Task cancelled." });
		chunk("agent_message_chunk", "멈춘 작업을 정리했어요.");
		const prev = hanging;
		hanging = undefined;
		send({ id: m.id, result: { stopReason: "end_turn" } });
		if (prev !== undefined) send({ id: prev, result: { stopReason: "end_turn" } });
		return;
	}
	if (text === "bg-with-subagent") {
		const tid = (process.env.FAKE_SID || "s-guard") + "/task-88";
		const subId = "99999999-9999-9999-9999-999999999988";
		update({ sessionUpdate: "tool_call", toolCallId: "sub-88", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "건강한 워커" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sub-88", status: "completed", rawOutput: JSON.stringify({ conversationId: subId, logAbsoluteUri: "file://" + process.env.FAKE_SUB_TX }) });
		update({ sessionUpdate: "tool_call", toolCallId: "rc-88", name: "run_command", rawInput: { CommandLine: "python3 hung2.py" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "rc-88", status: "completed", rawOutput: "Tool is running as a background task with task id: " + tid });
		appendTx({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: " + tid });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", content: "[later]" });
		chunk("agent_message_chunk", "[later]");
		update({ sessionUpdate: "usage_update", used: 1500, size: 1048576 });
		openPrompt = m.id;
		return;
	}
	if (text === "sub-ctx-warn") {
		const subId = "99999999-9999-9999-9999-999999999999";
		update({ sessionUpdate: "tool_call", toolCallId: "sub-ctx", name: "invoke_subagent", rawInput: { TypeName: "self", Role: "큰 구현 워커" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sub-ctx", status: "completed", rawOutput: JSON.stringify({ conversationId: subId, logAbsoluteUri: "file://" + process.env.FAKE_SUB_TX }) });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", content: "[later]" });
		chunk("agent_message_chunk", "[later]");
		update({ sessionUpdate: "usage_update", used: 1500, size: 1048576 });
		openPrompt = m.id;
		return;
	}
	if (text === "run-workflow-later") {
		const sid = process.env.FAKE_SID || "s-guard";
		const tid = sid + "/task-82";
		update({ sessionUpdate: "tool_call", toolCallId: "wf-82", name: "run_workflow", rawInput: { Description: "Phase 1 parallel audit", ScriptPath: "/tmp/wf.py", Cwd: "/tmp" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "wf-82", status: "completed", rawOutput: "Tool is running as a background task with task id: " + tid });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_workflow", args: { Description: '"Phase 1 parallel audit"' } }] });
		appendTx({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: " + tid + "\\nTask Description: Phase 1 parallel audit" });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", content: "[later]" });
		chunk("agent_message_chunk", "[later]");
		update({ sessionUpdate: "usage_update", used: 1600, size: 1048576 });
		openPrompt = m.id;
		return;
	}
	if (text === "bg-cmd-done-clean") {
		const sid = process.env.FAKE_SID || "s-guard";
		const tid = sid + "/task-70";
		update({ sessionUpdate: "tool_call", toolCallId: "rc-70", name: "run_command", rawInput: { CommandLine: "cargo test" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "rc-70", status: "completed", rawOutput: "Tool is running as a background task with task id: " + tid });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: '"cargo test"' } }] });
		appendTx({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: " + tid });
		appendTx({ type: "SYSTEM_MESSAGE", status: "DONE", content: "<SYSTEM_MESSAGE>\\n[Message] timestamp=2027-01-02T15:31:36Z sender=" + tid + " priority=MESSAGE_PRIORITY_LOW content=ok\\n</SYSTEM_MESSAGE>" });
		hanging = m.id;
		return;
	}
	if (text === "schedule-bg-wait") {
		const sid = process.env.FAKE_SID || "s-guard";
		const tid = sid + "/task-199";
		update({ sessionUpdate: "tool_call", toolCallId: "sch-199", name: "schedule", rawInput: { DurationSeconds: 600, Prompt: "Check status" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sch-199", status: "completed", rawOutput: "Tool is running as a background task with task id: " + tid });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "schedule", args: { DurationSeconds: 600, Prompt: '"Check status"' } }] });
		appendTx({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: " + tid + "\\nTask Description: Timer: 600s, Prompt: Check status" });
		hanging = m.id;
		return;
	}
	chunk("agent_message_chunk", "echo: " + text);
	return send({ id: m.id, result: { stopReason: "end_turn" } });
}

let buf = "";
for await (const c of Bun.stdin.stream()) {
	buf += new TextDecoder().decode(c);
	for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
		const line = buf.slice(0, nl);
		buf = buf.slice(nl + 1);
		if (line.trim()) handle(JSON.parse(line));
	}
}
`;

function startScripted(o: Partial<SpawnOpts> = {}, env: Record<string, string> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "agy-ctx-bg-"));
	const script = join(dir, "fake-agy.ts");
	writeFileSync(script, SCRIPTED_AGY);
	chmodSync(script, 0o755);
	const log = join(dir, "agy.log");
	const saved = { ...process.env };
	Object.assign(process.env, { DOTZ_AGY: script, FAKE_LOG: log, ...env });
	try {
		const proc = agy.start({ role: "orchestrator", cwd: dir, model: "google/gemini-4-neon:low", env: { DOTZ_DIR: process.env.DOTZ_DIR! }, systemNote: "steer rule", ...o });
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
		for (const k of ["DOTZ_AGY", "FAKE_LOG", ...Object.keys(env)]) if (saved[k] === undefined) delete process.env[k];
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

test("main rotate_tokens stays 400K while agy subagent context tracking flags soft cap without killing workers", () => {
	expect(DEFAULTS.rotate_tokens).toBe(400_000);
	expect(AGY_SUBAGENT_CTX_WARN_TOKENS).toBe(260_000);
	expect(AGY_SUBAGENT_CTX_HARD_TOKENS).toBe(320_000);

	const dir = mkdtempSync(join(tmpdir(), "agy-sub-ctx-"));
	const parentFile = join(dir, "parent.jsonl");
	const subFile = join(dir, "sub.jsonl");
	const convId = "11111111-1111-1111-1111-111111111260";
	writeFileSync(parentFile, `${JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created the following subagent:\n{"conversationId":"${convId}","logAbsoluteUri":"file://${subFile}"}` })}\n`);
	writeFileSync(
		subFile,
		[
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 40_000, cache_read_tokens: 180_000, tool_calls: [{ name: "read_file", args: {} }] }),
			JSON.stringify({ type: "CHECKPOINT", status: "DONE", content: "compacted" }),
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 10_000, cache_read_tokens: 80_000, tool_calls: [{ name: "read_file", args: {} }] }),
		].join("\n") + "\n",
	);
	expect(latestSubagentContextTokens(readFileSync(subFile, "utf8").trim().split("\n").map(raw => ({ raw })))).toBe(90_000);

	const tracked: TrackedSubagent = { id: "s-1", convId, transcript: subFile, description: "코드 구현", status: "running" };
	const first = pollSubagentTranscript(tracked, false, 260_000);
	expect(first).toMatchObject({ status: "running", tool: "read_file", ctxTokens: 90_000 });
	expect(first?.ctxWarn).toBeUndefined();

	writeFileSync(
		subFile,
		`${readFileSync(subFile, "utf8")}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 15_000, cache_read_tokens: 265_000, tool_calls: [{ name: "edit_file", args: { toolSummary: '"코드 수정"' } }] })}\n`,
	);
	const subs = new Map<string, TrackedSubagent>([["s-1", { ...tracked, mtime: undefined }]]);
	const state: ParentSubState = { replied: new Set(), aborted: new Set() };
	const r1 = syncAndPollSubagents(parentFile, subs, new Map([[convId, "s-1"]]), new Set([convId]), () => false, state, 260_000);
	expect(subs.get("s-1")!.status).toBe("running");
	expect(subs.get("s-1")!.ctxTokens).toBe(280_000);
	expect(subs.get("s-1")!.ctxWarn).toBe(true);
	expect(r1.updates).toContainEqual(expect.objectContaining({ id: "s-1", status: "running", ctxTokens: 280_000, ctxWarn: true }));
	expect(r1.ctxAlerts).toEqual([{ id: "s-1", convId, description: "코드 구현", ctxTokens: 280_000, threshold: 260_000 }]);

	writeFileSync(
		subFile,
		`${readFileSync(subFile, "utf8")}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 10_000, cache_read_tokens: 285_000, tool_calls: [{ name: "run_command", args: { toolSummary: '"테스트 실행"' } }] })}\n`,
	);
	const r2 = syncAndPollSubagents(parentFile, subs, new Map([[convId, "s-1"]]), new Set([convId]), () => false, state, 260_000);
	expect(r2.ctxAlerts).toEqual([]);

	const src = "test:sub-ctx-view";
	emitEventActivity(src, { type: "subagent", update: { id: "s-1", agent: "self", description: "코드 구현", status: "running", ctxTokens: 280_000, ctxWarn: true } });
	expect(subagentsOf(src)[0]).toMatchObject({ id: "s-1", ctxTokens: 280_000, ctxWarn: true });
	const view = workersOf(src);
	expect(view[0]).toMatchObject({ name: "self", ctx_tokens: 280_000, ctx_warn: true });
	expect(workerHeaderLabel(view[0]!)).toBe("self(280K!)");
	endSubagents(src);
});

test("agy process surfaces subagent context warning via activity and subagent update without cancelling the worker", async () => {
	const sid = "dddddddd-dddd-dddd-dddd-dddddddddd01";
	const tx = mkTranscript(sid);
	const subTx = join(dirname(tx), "sub-ctx.jsonl");
	writeFileSync(subTx, `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 20_000, cache_read_tokens: 255_000, tool_calls: [{ name: "read_file", args: {} }] })}\n`);
	const run = startScripted({ resume: tx }, { FAKE_TX: tx, FAKE_SUB_TX: subTx, FAKE_SID: sid, DOTZ_AGY_YIELD_MS: "20", DOTZ_AGY_SUBAGENT_CTX_WARN: "260000" });
	run.proc.send("sub-ctx-warn", "prompt");
	const u1 = await run.until(e => e.type === "usage");
	await advance(25);
	await run.until(e => e.type === "turn_end", u1);
	await advance(3100);
	const warnSub = await run.until(e => e.type === "subagent" && e.update.id === "sub-ctx" && e.update.ctxWarn === true);
	expect(run.events[warnSub]).toMatchObject({ type: "subagent", update: { id: "sub-ctx", status: "running", ctxTokens: 275_000, ctxWarn: true } });
	expect(run.events.some(e => e.type === "activity" && e.row.type === "status" && e.row.text.includes("275K"))).toBe(true);
	expect(run.proc.awaitingAsync?.()).toBe(true);
	expect(received(run.log).some(m => m.method === "session/cancel")).toBe(false);
});

test("createBgTaskGuard protects growing logs, active CPU, and declared NotificationTimeoutSeconds, and flags truly silent tasks", async () => {
	expect(AGY_BG_TASK_STALL_MS).toBe(5 * 60_000);
	const dir = mkdtempSync(join(tmpdir(), "agy-bg-unit-"));
	const tx = join(dir, ".system_generated", "logs", "transcript.jsonl");
	const tasksDir = join(dir, ".system_generated", "tasks");
	mkdirSync(dirname(tx), { recursive: true });
	mkdirSync(tasksDir, { recursive: true });
	writeFileSync(tx, "");

	expect(bgTaskLogFile(tx, "sess-1/task-66")).toBe(join(tasksDir, "task-66.log"));
	expect(bgTaskLogFile(tx, "../escape")).toBeUndefined();

	const logActive = join(tasksDir, "task-1.log");
	const logSilent = join(tasksDir, "task-2.log");
	writeFileSync(logActive, "step 1\n");
	writeFileSync(logSilent, "frozen\n");

	let t = 1_000_000;
	const cpuSamples = [10, 14, 14.1];
	const stalled: string[][] = [];
	const guard = createBgTaskGuard({
		transcriptFile: () => tx,
		pid: () => 9999,
		now: () => t,
		stallMs: () => 60_000,
		sampleCpu: async () => cpuSamples.shift(),
		onStalled: list => stalled.push(list.map(x => x.id)),
	});

	const meta = new Map([
		["s/task-1", { command: "bun run build" }],
		["s/task-2", { command: "python3 diag.py" }],
		["s/task-3", { command: "gh run watch", timeoutMs: 180_000 }],
	]);
	guard.sync(new Set(["s/task-1", "s/task-2", "s/task-3"]), meta);

	t += 30_000;
	writeFileSync(logActive, "step 1\nstep 2\n");
	await guard.check();
	expect(stalled).toEqual([]);

	t += 35_000;
	writeFileSync(logActive, "step 1\nstep 2\nstep 3\n");
	await guard.check();
	expect(stalled).toEqual([]);

	t += 65_000;
	writeFileSync(logActive, "step 1\nstep 2\nstep 3\nstep 4\n");
	await guard.check();
	expect(stalled).toEqual([["s/task-2"]]);

	t += 120_000;
	writeFileSync(logActive, "step 1\nstep 2\nstep 3\nstep 4\nstep 5\n");
	await guard.check();
	expect(stalled).toEqual([["s/task-2"], ["s/task-3"]]);
});

test("stalled bg task after completed final answer unblocks finalGuard without losing the answer (12/3 task-66 path)", async () => {
	const sid = "dddddddd-dddd-dddd-dddd-dddddddddd02";
	const tx = mkTranscript(sid);
	const tasksDir = join(dirname(dirname(tx)), "tasks");
	mkdirSync(tasksDir, { recursive: true });
	writeFileSync(join(tasksDir, "task-66.log"), "initial output\n");

	const run = startScripted(
		{ resume: tx, role: "lane", lane: { name: "l", dir: dirname(tx), workerModel: "m", compactAt: 300_000, keepRecent: 30_000 } },
		{ FAKE_TX: tx, FAKE_SID: sid, DOTZ_AGY_FINAL_IDLE_MS: "50", DOTZ_AGY_FINAL_CANCEL_MS: "5000", DOTZ_AGY_BG_TASK_STALL_MS: "100" },
	);
	run.proc.send("bg-final-hung", "prompt");
	await run.until(e => e.type === "usage");
	expect(run.proc.awaitingAsync?.()).toBe(true);

	await advance(3100);
	const end = await run.until(e => e.type === "turn_end");
	expect(run.events.slice(0, end).some(e => e.type === "assistant" && e.stop === "stop" && e.text === "진단 완료했어요.")).toBe(true);
	expect(run.events.slice(0, end).some(e => e.type === "activity" && e.row.type === "status" && e.row.text.includes("task-66"))).toBe(true);
	expect(run.proc.awaitingAsync?.()).toBe(false);
	expect(received(run.log).some(m => m.method === "session/cancel")).toBe(true);
});

test("stalled bg task with no pending final text steers session to kill it, and alongside a running subagent clears wait gate without cancelling the subagent", async () => {
	const sid1 = "dddddddd-dddd-dddd-dddd-dddddddddd03";
	const tx1 = mkTranscript(sid1);
	const run1 = startScripted({ resume: tx1 }, { FAKE_TX: tx1, FAKE_SID: sid1, DOTZ_AGY_BG_TASK_STALL_MS: "100" });
	run1.proc.send("bg-silent-wait", "prompt");
	await run1.until(e => e.type === "activity" && e.row.type === "tool_result" && e.row.tool === "run_command");
	expect(run1.proc.awaitingAsync?.()).toBe(true);

	await advance(3100);
	const end1 = await run1.until(e => e.type === "turn_end");
	expect(run1.events.slice(0, end1).some(e => e.type === "assistant" && e.stop === "stop" && e.text === "멈춘 작업을 정리했어요.")).toBe(true);
	expect(received(run1.log).some(m => m.method === "session/prompt" && String(m.params?.prompt?.[0]?.text ?? "").includes("manage_task"))).toBe(true);
	expect(received(run1.log).some(m => m.method === "session/cancel")).toBe(false);

	const sid2 = "dddddddd-dddd-dddd-dddd-dddddddddd04";
	const tx2 = mkTranscript(sid2);
	const subTx2 = join(dirname(tx2), "sub-88.jsonl");
	writeFileSync(subTx2, `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 1000, cache_read_tokens: 5000, tool_calls: [{ name: "read_file", args: {} }] })}\n`);
	const run2 = startScripted({ resume: tx2 }, { FAKE_TX: tx2, FAKE_SUB_TX: subTx2, FAKE_SID: sid2, DOTZ_AGY_YIELD_MS: "25", DOTZ_AGY_BG_TASK_STALL_MS: "100" });
	run2.proc.send("bg-with-subagent", "prompt");
	await run2.until(e => e.type === "usage");
	await advance(3100);
	const end2 = await run2.until(e => e.type === "turn_end");
	expect(run2.events.slice(0, end2).some(e => e.type === "assistant" && e.stop === "stop" && e.text === "[later]")).toBe(true);
	expect(run2.proc.awaitingAsync?.()).toBe(true);
	expect(received(run2.log).some(m => m.method === "session/cancel")).toBe(false);
});

test("createBgTaskGuard measures CPU growth over actual elapsed seconds since cpuSampledAt, never over a 1-3s tick after deadlineAt", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-bg-cpu-elapsed-"));
	const tx = join(dir, ".system_generated", "logs", "transcript.jsonl");
	const tasksDir = join(dir, ".system_generated", "tasks");
	mkdirSync(dirname(tx), { recursive: true });
	mkdirSync(tasksDir, { recursive: true });
	writeFileSync(tx, "");
	writeFileSync(join(tasksDir, "task-cpu.log"), "running\n");

	let t = 1_000_000;
	const cpuSamples = [10, 12.5, 12.6];
	const stalled: string[][] = [];
	const guard = createBgTaskGuard({
		transcriptFile: () => tx,
		pid: () => 4242,
		now: () => t,
		stallMs: () => 60_000,
		sampleCpu: async () => cpuSamples.shift(),
		onStalled: list => stalled.push(list.map(x => x.id)),
	});
	guard.sync(new Set(["s/task-cpu"]), new Map([["s/task-cpu", { command: "long-job", timeoutMs: 120_000 }]]));

	// First check right past deadlineAt + stallMs: takes baseline sample (10) and must NOT stall yet.
	t += 180_000;
	await guard.check();
	expect(stalled).toEqual([]);
	expect(cpuSamples).toHaveLength(2);

	// 3s later: elapsed since cpuSampledAt is < CPU_SAMPLE_MIN_MS (10s) -> must NOT sample or false-stall.
	t += 3_000;
	await guard.check();
	expect(stalled).toEqual([]);
	expect(cpuSamples).toHaveLength(2);

	// 10s after baseline sample: reads 12.5 (delta 2.5s >= 2s) -> stays alive and resets lastActivityAt.
	t += 7_000;
	await guard.check();
	expect(stalled).toEqual([]);
	expect(cpuSamples).toHaveLength(1);

	// Another 60s of silence with no CPU growth (12.6 - 12.5 < 2s) -> stalls.
	t += 60_000;
	await guard.check();
	expect(stalled).toEqual([["s/task-cpu"]]);
});

test("TASK_ID_RE and scanParentTranscript never capture trailing backslash from escaped tool output", () => {
	expect(TASK_ID_RE.exec("Tool is running as a background task with task id: sess-1/task_99\\")?.slice(1)).toEqual(["sess-1/task_99"]);
	expect(TASK_ID_RE.exec("task id: plain.task-1\\n")?.slice(1)).toEqual(["plain.task-1"]);
	const dir = mkdtempSync(join(tmpdir(), "agy-task-re-"));
	const parentFile = join(dir, "parent.jsonl");
	writeFileSync(parentFile, `${JSON.stringify({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: sess-1/task-99\\" })}\n`);
	const scanned = scanParentTranscript(parentFile);
	expect([...(scanned?.bgTasks.keys() ?? [])]).toEqual(["sess-1/task-99"]);
});

test("createBgTaskGuard compensates for a 61-minute laptop sleep gap without falsely stall-killing background tasks on wake", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-bg-sleep-"));
	const tx = join(dir, ".system_generated", "logs", "transcript.jsonl");
	const tasksDir = join(dir, ".system_generated", "tasks");
	mkdirSync(dirname(tx), { recursive: true });
	mkdirSync(tasksDir, { recursive: true });
	writeFileSync(tx, "");
	writeFileSync(join(tasksDir, "task-sleep.log"), "working\n");

	let t = 1_000_000;
	const stalled: string[][] = [];
	const guard = createBgTaskGuard({
		transcriptFile: () => tx,
		pid: () => undefined,
		now: () => t,
		stallMs: () => 5 * 60_000,
		onStalled: list => stalled.push(list.map(x => x.id)),
	});
	guard.sync(new Set(["s/task-sleep"]), new Map([["s/task-sleep", { command: "long-job" }]]));

	t += 60_000;
	await guard.check();
	expect(stalled).toEqual([]);

	t += 61 * 60_000;
	await guard.check();
	expect(stalled).toEqual([]);

	t += 3 * 60_000;
	await guard.check();
	expect(stalled).toEqual([]);

	t += 2 * 60_000;
	await guard.check();
	expect(stalled).toEqual([["s/task-sleep"]]);
});

test("scanParentTranscript parses sender=<uuid>/task-N into bgTasksDone instead of subagent replied and tracks bgTaskKinds", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-task-sender-"));
	const parentFile = join(dir, "parent.jsonl");
	const parentUuid = "d5f8f4d8-434f-46d0-9c76-e91b9f46d6af";
	const subUuid = "11111111-2222-3333-4444-555555555555";
	const cmdTask = `${parentUuid}/task-70`;
	const wfTask = `${parentUuid}/task-82`;
	const schedTask = `${parentUuid}/task-199`;
	writeFileSync(
		parentFile,
		[
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: '"cargo test"' } }] }),
			JSON.stringify({ type: "GENERIC", status: "RUNNING", content: `Tool is running as a background task with task id: ${cmdTask}` }),
			JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-02T15:31:36Z sender=${cmdTask} priority=MESSAGE_PRIORITY_LOW content=done\n</SYSTEM_MESSAGE>` }),
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_workflow", args: { Description: '"Phase 1"' } }] }),
			JSON.stringify({ type: "GENERIC", status: "RUNNING", content: `Tool is running as a background task with task id: ${wfTask}\nTask Description: Phase 1` }),
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "schedule", args: { DurationSeconds: 600, Prompt: '"recheck"' } }] }),
			JSON.stringify({ type: "GENERIC", status: "RUNNING", content: `Tool is running as a background task with task id: ${schedTask}\nTask Description: Timer: 600s, Prompt: recheck` }),
			JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-02T15:32:00Z sender=${subUuid} priority=MESSAGE_PRIORITY_HIGH content=sub done\n</SYSTEM_MESSAGE>` }),
		].join("\n") + "\n",
	);
	const state: ParentSubState = { replied: new Set(), aborted: new Set() };
	const scanned = scanParentTranscript(parentFile, undefined, state)!;
	expect(scanned.replied.has(parentUuid)).toBe(false);
	expect(scanned.replied.has(subUuid)).toBe(true);
	expect(scanned.bgTasks.has(cmdTask)).toBe(false);
	expect(scanned.bgTasksDone.has(cmdTask)).toBe(true);
	expect(scanned.bgTasks.has(wfTask)).toBe(true);
	expect(scanned.bgTasks.has(schedTask)).toBe(true);
	expect(scanned.bgTaskKinds.get(cmdTask)).toBe("command");
	expect(scanned.bgTaskKinds.get(wfTask)).toBe("workflow");
	expect(scanned.bgTaskKinds.get(schedTask)).toBe("schedule");

	const incFile = join(dir, "incremental.jsonl");
	const incState: ParentSubState = { replied: new Set(), aborted: new Set() };
	const incWfTask = `${parentUuid}/task-83`;
	writeFileSync(incFile, `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_workflow", args: { Description: '"Phase 2"' } }] })}\n`);
	const s1 = scanParentTranscript(incFile, undefined, incState)!;
	expect(s1.bgTasks.size).toBe(0);
	writeFileSync(
		incFile,
		`${readFileSync(incFile, "utf8")}${JSON.stringify({ type: "GENERIC", status: "RUNNING", content: `Tool is running as a background task with task id: ${incWfTask}\nTask Description: Phase 2` })}\n`,
	);
	const s2 = scanParentTranscript(incFile, s1.stamp, incState)!;
	expect(s2.bgTasks.has(incWfTask)).toBe(true);
	expect(s2.bgTaskKinds.get(incWfTask)).toBe("workflow");
});

test("createBgTaskGuard exempts workflow and schedule tasks while still flagging stalled command tasks", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-bg-kind-"));
	const tx = join(dir, ".system_generated", "logs", "transcript.jsonl");
	const tasksDir = join(dir, ".system_generated", "tasks");
	mkdirSync(dirname(tx), { recursive: true });
	mkdirSync(tasksDir, { recursive: true });
	writeFileSync(tx, "");
	writeFileSync(join(tasksDir, "task-cmd.log"), "frozen\n");
	writeFileSync(join(tasksDir, "task-wf.log"), "running workflow\n");
	writeFileSync(join(tasksDir, "task-sch.log"), "timer\n");

	let t = 1_000_000;
	const stalled: string[][] = [];
	const guard = createBgTaskGuard({
		transcriptFile: () => tx,
		pid: () => undefined,
		now: () => t,
		stallMs: () => 5 * 60_000,
		onStalled: list => stalled.push(list.map(x => x.id)),
	});
	guard.sync(
		new Set(["s/task-cmd", "s/task-wf", "s/task-sch"]),
		new Map<string, BgTaskMeta>([
			["s/task-cmd", { command: "python3 hang.py", kind: "command" }],
			["s/task-wf", { description: "Phase 1", kind: "workflow" }],
			["s/task-sch", { description: "Timer", kind: "schedule" }],
		]),
	);
	for (let i = 0; i < 20; i++) {
		t += 60_000;
		await guard.check();
	}
	expect(stalled).toEqual([["s/task-cmd"]]);
});

test("run_workflow bg task emits workers_spawned, survives 5m bgTaskGuard, accepts bare [later], and settles on completion", async () => {
	const sid = "d5f8f4d8-434f-46d0-9c76-e91b9f46d601";
	const tx = mkTranscript(sid);
	const run = startScripted({ resume: tx }, { FAKE_TX: tx, FAKE_SID: sid, DOTZ_AGY_YIELD_MS: "20", DOTZ_AGY_BG_TASK_STALL_MS: "100" });

	const posted: { target: string; text: string; replyTo?: string }[] = [];
	const delivered: string[] = [];
	const logs: string[] = [];
	const rows: WorkRow[] = [];
	let working = false;
	const q = createPrompts({
		deliver: text => {
			delivered.push(text);
			run.proc.send(text, "followUp");
		},
		steer: text => (run.proc.send(text, "steer"), true),
		working: () => working,
		note: (_t, _r, text) => text,
		isNote: () => false,
		post: async (target, text, replyTo) => (posted.push({ target, text, replyTo }), { delivered: true }),
		clearProgress: () => {},
		persist: () => {},
		log: line => logs.push(line),
		work: () => rows,
	});
	let seen = 0;
	const pump = () => {
		while (seen < run.events.length) {
			const ev = run.events[seen++]!;
			if (ev.type === "turn_start") working = true;
			else if (ev.type === "user") q.onPrompt(ev.text);
			else if (ev.type === "workers_spawned") q.workersSpawned(ev.workers);
			else if (ev.type === "workers_done") q.workersDone(ev.ids);
			else if (ev.type === "assistant" && (ev.stop === "stop" || ev.stop === "length") && ev.text) q.onAnswer(ev.text);
			else if (ev.type === "turn_end") {
				working = false;
				q.settleTurn();
			}
		}
	};

	q.deliver("run-workflow-later", { target: "ch:wf", replyTo: "m-wf", owner: true });
	const u1 = await run.until(e => e.type === "usage");
	await advance(25);
	await run.until(e => e.type === "turn_end", u1);
	pump();

	expect(run.events.some(e => e.type === "workers_spawned" && e.workers.some(w => w.id === `${sid}/task-82`))).toBe(true);
	expect(logs.some(l => l.includes("waits on no worker"))).toBe(false);
	expect(delivered).toHaveLength(1);
	expect(q.deferredOpen().map(d => d.replyTo)).toEqual(["m-wf"]);
	expect(run.proc.awaitingAsync?.()).toBe(true);

	await advance(5_000);
	expect(run.proc.awaitingAsync?.()).toBe(true);
	expect(run.events.some(e => e.type === "activity" && e.row.type === "status" && e.row.text.includes("task-82"))).toBe(false);
	expect(received(run.log).some(m => m.method === "session/cancel")).toBe(false);

	run.proc.setModel?.("google/gemini-4-neon:high");
	await run.until(e => e.type === "assistant" && e.text.includes("Phase 1 워크플로우 결과를 정리했어요."), seen);
	await run.until(e => e.type === "turn_end", seen);
	pump();
	await Promise.resolve();

	expect(run.events.some(e => e.type === "workers_done" && e.ids.includes(`${sid}/task-82`))).toBe(true);
	expect(run.proc.awaitingAsync?.()).toBe(false);
	expect(posted).toEqual([{ target: "ch:wf", text: "Phase 1 워크플로우 결과를 정리했어요.", replyTo: "m-wf" }]);
});

test("completed run_command bg task and running schedule bg task are never falsely flagged stalled by bgTaskGuard", async () => {
	const sid1 = "d5f8f4d8-434f-46d0-9c76-e91b9f46d602";
	const tx1 = mkTranscript(sid1);
	const run1 = startScripted({ resume: tx1 }, { FAKE_TX: tx1, FAKE_SID: sid1, DOTZ_AGY_BG_TASK_STALL_MS: "100" });
	run1.proc.send("bg-cmd-done-clean", "prompt");
	await run1.until(e => e.type === "activity" && e.row.type === "tool_result" && e.row.tool === "run_command");
	await advance(3_100);
	expect(run1.proc.awaitingAsync?.()).toBe(false);
	expect(run1.events.some(e => e.type === "activity" && e.row.type === "status" && e.row.text.includes("task-70"))).toBe(false);

	const sid2 = "d5f8f4d8-434f-46d0-9c76-e91b9f46d603";
	const tx2 = mkTranscript(sid2);
	const run2 = startScripted({ resume: tx2 }, { FAKE_TX: tx2, FAKE_SID: sid2, DOTZ_AGY_BG_TASK_STALL_MS: "100" });
	run2.proc.send("schedule-bg-wait", "prompt");
	await run2.until(e => e.type === "activity" && e.row.type === "tool_result" && e.row.tool === "schedule");
	expect(run2.proc.awaitingAsync?.()).toBe(true);
	await advance(3_100);
	expect(run2.proc.awaitingAsync?.()).toBe(true);
	expect(run2.events.some(e => e.type === "activity" && e.row.type === "status" && e.row.text.includes("task-199"))).toBe(false);
});

test("daemon schedule cron is treated as daemonTasks and never leaves awaitingAsync stuck open", async () => {
	const { AgyUpdates } = await import("./agy-updates.ts");
	const u = new AgyUpdates();
	u.update({ sessionUpdate: "tool_call", toolCallId: "sch-d", name: "schedule", rawInput: { CronExpression: "*/5 * * * *", Prompt: "tick", IsDaemon: true } });
	expect(u.hasAsyncWaitTool()).toBe(false);
	u.update({
		sessionUpdate: "tool_call_update",
		toolCallId: "sch-d",
		status: "completed",
		content: [{ type: "content", content: { type: "text", text: "Tool is running as a background task with task id: conv/task-daemon" } }],
	});
	expect(u.daemonTasks.has("conv/task-daemon")).toBe(true);
	expect(u.hasBgTasks()).toBe(false);
});
