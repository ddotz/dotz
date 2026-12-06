import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { newCtx, noteEvent } from "../context.ts";
import { agy, AGY_ORCHESTRATOR_ASYNC, AGY_TOOL_HYGIENE, AgyUpdates, installPlugin, isQuotaBanner } from "./agy.ts";
import { agyDenyReason } from "./agy-deny-hook.ts";
import { AGY_FINAL_CANCEL_GRACE_MS, AGY_FINAL_SILENT_MS, createFinalGuard, hasStopHookDescendant, parseProcessArgs } from "./agy-final-guard.ts";
import { agySystemAppend } from "./agy-launch.ts";
import { pollSubagentTranscript, seedParentSubagents, syncAndPollSubagents, type ParentSubState, type TrackedSubagent } from "./agy-subagents.ts";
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
const update = (u) => send({ method: "session/update", params: { sessionId: process.env.FAKE_SID || "s-parity", update: u } });
const chunk = (k, text) => update({ sessionUpdate: k, content: { type: "text", text } });
const log = (m) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify(m) + "\\n");
const appendTx = (step) => process.env.FAKE_TX && appendFileSync(process.env.FAKE_TX, JSON.stringify(step) + "\\n");

let hanging;
let openPrompt;
let wakeSteerPending;
let bgTaskId;
let failResumeOnce = process.env.FAKE_FAIL_RESUME === "1";
let failNew = process.env.FAKE_FAIL_NEW === "1";

function handle(m) {
	log(m);
	if (m.method === "initialize") {
		return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, load: {} } } } });
	}
	if (m.method === "session/resume") {
		if (failResumeOnce) {
			failResumeOnce = false;
			return send({ id: m.id, error: { code: -32603, message: "session not found" } });
		}
		return send({ id: m.id, result: { models: { currentModelId: "gemini-4-neon-low", availableModels: [{ modelId: "gemini-4-neon-low" }, { modelId: "gemini-4-neon-high" }] } } });
	}
	if (m.method === "session/new") {
		if (failNew) return send({ id: m.id, error: { code: -32603, message: "backend unavailable" } });
		return send({ id: m.id, result: { sessionId: process.env.FAKE_SID || "s-fresh", models: { currentModelId: "gemini-4-neon-low", availableModels: [{ modelId: "gemini-4-neon-low" }, { modelId: "gemini-4-neon-high" }] } } });
	}
	if (m.method === "session/set_model") {
		send({ id: m.id, result: {} });
		if (openPrompt !== undefined && m.params?.modelId === "gemini-4-neon-high") {
			chunk("agent_thought_chunk", "handling wake");
			chunk("agent_message_chunk", "wake part 1 ");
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
	if (text === "sub-error") {
		update({ sessionUpdate: "tool_call", toolCallId: "sub-res", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "resolved" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sub-res", status: "completed", rawOutput: JSON.stringify({ conversationId: "55555555-5555-5555-5555-555555555551" }) });
		update({ sessionUpdate: "tool_call", toolCallId: "sub-unres", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "unresolved" } });
		return send({ id: m.id, error: { code: -32001, message: "upstream crash" } });
	}
	if (text === "sub-abort") {
		update({ sessionUpdate: "tool_call", toolCallId: "sub-a", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "waiting" } });
		hanging = m.id;
		return;
	}
	if (text === "yield-hold") {
		update({ sessionUpdate: "tool_call", toolCallId: "sub-y", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "bg" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sub-y", status: "completed", rawOutput: JSON.stringify({ conversationId: "66666666-6666-6666-6666-666666666661" }) });
		appendTx({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "[later]" });
		chunk("agent_message_chunk", "[later]");
		update({ sessionUpdate: "usage_update", used: 1000, size: 1048576 });
		openPrompt = m.id;
		return;
	}
	if (text === "yield-unresolved") {
		update({ sessionUpdate: "tool_call", toolCallId: "sub-u", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "pending-id" } });
		hanging = m.id;
		return;
	}
	if (text.includes("Stop subagent 66666666-6666-6666-6666-666666666661")) {
		const prev = openPrompt;
		openPrompt = undefined;
		if (prev !== undefined) send({ id: prev, result: { stopReason: "end_turn" } });
		update({ sessionUpdate: "tool_call", toolCallId: "k1", name: "manage_subagents", rawInput: { Action: "kill", ConversationIds: ["66666666-6666-6666-6666-666666666661"] } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "k1", status: "completed", rawOutput: "killed" });
		chunk("agent_message_chunk", "서브에이전트를 중단했어요.");
		return send({ id: m.id, result: { stopReason: "end_turn" } });
	}
	if (text === "revive-cycle") {
		const subId = "77777777-7777-7777-7777-777777777771";
		const subFile = process.env.FAKE_SUB_TX;
		update({ sessionUpdate: "tool_call", toolCallId: "sub-r1", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "revivable" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sub-r1", status: "completed", rawOutput: JSON.stringify({ conversationId: subId, logAbsoluteUri: "file://" + subFile }) });
		appendTx({ type: "GENERIC", status: "DONE", content: "Created the following subagent:\\n" + JSON.stringify({ conversationId: subId, logAbsoluteUri: "file://" + subFile }) });
		appendTx({ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=" + subId + " content=first done" });
		appendFileSync(subFile, JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "first done" }) + "\\n");
		chunk("agent_message_chunk", "first pass");
		return send({ id: m.id, result: { stopReason: "end_turn" } });
	}
	if (text === "revive-send") {
		const subId = "77777777-7777-7777-7777-777777777771";
		update({ sessionUpdate: "tool_call", toolCallId: "sm-1", name: "send_message", rawInput: { Recipient: subId, Message: "second job" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sm-1", status: "completed", rawOutput: "sent" });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", content: "waiting for second job" });
		chunk("agent_message_chunk", "waiting for second job");
		update({ sessionUpdate: "usage_update", used: 1500, size: 1048576 });
		hanging = m.id;
		return;
	}
	if (text === "bg-shell-hang") {
		bgTaskId = "bg/task-1";
		update({ sessionUpdate: "tool_call", toolCallId: "rc-1", name: "run_command", rawInput: { CommandLine: "long-cmd" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "rc-1", status: "completed", rawOutput: "Tool is running as a background task with task id: " + bgTaskId });
		appendTx({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: " + bgTaskId });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", content: "running in background" });
		chunk("agent_message_chunk", "running in background");
		update({ sessionUpdate: "usage_update", used: 900, size: 1048576 });
		hanging = m.id;
		return;
	}
	if (text === "bg-daemon-hang") {
		update({ sessionUpdate: "tool_call", toolCallId: "rc-d", name: "run_command", rawInput: { CommandLine: "dev-server", IsDaemon: true } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "rc-d", status: "completed", rawOutput: "Tool is running as a background task with task id: bg/daemon-1" });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", content: "daemon started" });
		chunk("agent_message_chunk", "daemon started");
		update({ sessionUpdate: "usage_update", used: 900, size: 1048576 });
		hanging = m.id;
		return;
	}
	if (text === "wake-steer-start") {
		update({ sessionUpdate: "tool_call", toolCallId: "sub-ws", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "ws" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sub-ws", status: "completed", rawOutput: JSON.stringify({ conversationId: "88888888-8888-8888-8888-888888888881" }) });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", content: "[later]" });
		chunk("agent_message_chunk", "[later]");
		update({ sessionUpdate: "usage_update", used: 1000, size: 1048576 });
		openPrompt = m.id;
		return;
	}
	if (text === "yield-error") {
		const subId = "88888888-8888-8888-8888-888888888889";
		update({ sessionUpdate: "tool_call", toolCallId: "sub-ye", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "오류 조사" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sub-ye", status: "completed", rawOutput: JSON.stringify({ conversationId: subId, logAbsoluteUri: "file://" + process.env.FAKE_TX + ".sub" }) });
		appendTx({ type: "PLANNER_RESPONSE", status: "DONE", content: "[later]" });
		chunk("agent_message_chunk", "[later]");
		update({ sessionUpdate: "usage_update", used: 1000, size: 1048576 });
		setTimeout(() => send({ id: m.id, error: { code: -32001, message: "rate limit exceeded" } }), 60);
		return;
	}
	if (text === "steer-during-wake") {
		send({ id: m.id, result: { stopReason: "end_turn" } });
		chunk("agent_message_chunk", "and wake part 2");
		const orig = openPrompt;
		openPrompt = undefined;
		if (orig !== undefined) send({ id: orig, result: { stopReason: "end_turn" } });
		return;
	}
	if (text === "/compact") {
		if (process.env.FAKE_COMPACT_HANG === "1") {
			hanging = m.id;
			return;
		}
		return send({ id: m.id, result: { stopReason: "end_turn" } });
	}
	if (text === "usage-turn") {
		update({ sessionUpdate: "usage_update", used: 42000, size: 1000000 });
		chunk("agent_message_chunk", "used");
		return send({ id: m.id, result: { stopReason: "end_turn" } });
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
	const dir = mkdtempSync(join(tmpdir(), "agy-parity-"));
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

test("P0-2: turn error or abort settles all running subagents (resolved and unresolved) to aborted so awaitingAsync clears", async () => {
	const runErr = startScripted();
	runErr.proc.send("sub-error", "prompt");
	const endErr = await runErr.until(e => e.type === "turn_end");
	expect(runErr.proc.awaitingAsync?.()).toBe(false);
	const abortedIds = runErr.events
		.slice(0, endErr)
		.filter((e): e is Extract<AgentEvent, { type: "subagent" }> => e.type === "subagent" && e.update.status === "aborted")
		.map(e => e.update.id)
		.sort();
	expect(abortedIds).toEqual(["sub-res", "sub-unres"]);

	const runAbort = startScripted();
	runAbort.proc.send("sub-abort", "prompt");
	await runAbort.until(e => e.type === "subagent" && e.update.id === "sub-a" && e.update.status === "running");
	expect(runAbort.proc.awaitingAsync?.()).toBe(true);
	runAbort.proc.abort(true);
	const endAbort = await runAbort.until(e => e.type === "turn_end");
	expect(runAbort.proc.awaitingAsync?.()).toBe(false);
	expect(runAbort.events.slice(0, endAbort).some(e => e.type === "subagent" && e.update.id === "sub-a" && e.update.status === "aborted")).toBe(true);
});

test("P0-2: pollSubagentTranscript detects terminal status past trailing lines, handles missing transcript when parentHeard, and respects new wakes", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-p02-sub-"));
	const errTrailing = join(dir, "err.jsonl");
	writeFileSync(
		errTrailing,
		[
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "ERROR", content: "boom" }),
			JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=system content=stopped" }),
			JSON.stringify({ type: "GENERIC", status: "DONE", content: "metadata" }),
		].join("\n") + "\n",
	);
	expect(pollSubagentTranscript({ id: "s1", transcript: errTrailing, status: "running" }, false)).toEqual({ status: "failed" });

	const cancelTrailing = join(dir, "cancel.jsonl");
	writeFileSync(
		cancelTrailing,
		[
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "CANCELLED", content: "" }),
			JSON.stringify({ type: "CHECKPOINT", status: "DONE", content: "saved" }),
		].join("\n") + "\n",
	);
	expect(pollSubagentTranscript({ id: "s2", transcript: cancelTrailing, status: "running" }, false)).toEqual({ status: "aborted" });

	const wokenAfterDone = join(dir, "woken.jsonl");
	writeFileSync(
		wokenAfterDone,
		[
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "old answer" }),
			JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=parent-uuid content=do follow-up" }),
		].join("\n") + "\n",
	);
	expect(pollSubagentTranscript({ id: "s3", transcript: wokenAfterDone, status: "running" }, false)).toBeUndefined();

	const missing = join(dir, "missing.jsonl");
	expect(pollSubagentTranscript({ id: "s4", transcript: missing, status: "running" }, true)).toEqual({ status: "done" });
	expect(pollSubagentTranscript({ id: "s4", transcript: missing, status: "running" }, false)).toBeUndefined();
});

test("P0-2: bulk-stop in parent transcript aborts in-memory running subagents even outside the 256KB tail window and keeps post-stop subagents running", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-p02-tail-"));
	const parentFile = join(dir, "parent.jsonl");
	const oldConv = "11111111-1111-1111-1111-111111111119";
	const freshConv = "22222222-2222-2222-2222-222222222229";
	const padLine = JSON.stringify({ type: "GENERIC", status: "DONE", content: "x".repeat(4000) });
	const lines = [
		JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created the following subagent:\n{"conversationId":"${oldConv}"}` }),
		...Array.from({ length: 80 }, () => padLine),
		JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=system content=[Notice] All your subagents and background tasks have been stopped due to user cancellation." }),
		JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created the following subagent:\n{"conversationId":"${freshConv}"}` }),
	];
	writeFileSync(parentFile, `${lines.join("\n")}\n`);

	const subagents = new Map<string, TrackedSubagent>([
		["call-old", { id: "call-old", convId: oldConv, status: "running", afterBytes: 0 }],
		["call-unres", { id: "call-unres", status: "running", afterBytes: 0 }],
		["call-fresh", { id: "call-fresh", convId: freshConv, status: "running", afterBytes: 0 }],
	]);
	const subByConv = new Map<string, string>([
		[oldConv, "call-old"],
		[freshConv, "call-fresh"],
	]);
	const claimed = new Set<string>([oldConv, freshConv]);
	const state: ParentSubState = { replied: new Set(), aborted: new Set() };

	const res = syncAndPollSubagents(parentFile, subagents, subByConv, claimed, () => false, state);
	expect(subagents.get("call-old")!.status).toBe("aborted");
	expect(subagents.get("call-unres")!.status).toBe("aborted");
	expect(subagents.get("call-fresh")!.status).toBe("running");
	expect(res.ended.sort()).toEqual(["call-old", "call-unres"]);
	expect(res.active).toBe(1);
});

test("P0-3: send_message revival ignores prior parent reply and subagent DONE until a new reply arrives after revival", async () => {
	const id = "cccccccc-cccc-cccc-cccc-ccccccccccc1";
	const tx = mkTranscript(id);
	const subTx = join(dirname(tx), "sub-revive.jsonl");
	writeFileSync(subTx, "");
	const run = startScripted(
		{ resume: tx, role: "lane", lane: { name: "l", dir: dirname(tx), workerModel: "m", compactAt: 300_000, keepRecent: 30_000 } },
		{ FAKE_TX: tx, FAKE_SUB_TX: subTx, FAKE_SID: id, DOTZ_AGY_FINAL_IDLE_MS: "50", DOTZ_AGY_FINAL_CANCEL_MS: "50" },
	);
	run.proc.send("revive-cycle", "prompt");
	const end1 = await run.until(e => e.type === "turn_end");
	expect(run.proc.awaitingAsync?.()).toBe(false);

	run.proc.send("revive-send", "prompt");
	const revivedIdx = await run.until(e => e.type === "subagent" && e.update.id === "sub-r1" && e.update.status === "running", end1 + 1);
	expect(revivedIdx).toBeGreaterThan(end1);
	await run.until(e => e.type === "usage", revivedIdx + 1);

	await advance(200);
	expect(run.proc.awaitingAsync?.()).toBe(true);
	expect(received(run.log).some(m => m.method === "session/cancel")).toBe(false);

	writeFileSync(tx, `${readFileSync(tx, "utf8")}${JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=77777777-7777-7777-7777-777777777771 content=second done" })}\n`);
	await advance(3100);
	const doneIdx = await run.until(e => e.type === "subagent" && e.update.id === "sub-r1" && e.update.status === "done", revivedIdx + 1);
	expect(doneIdx).toBeGreaterThan(revivedIdx);
	expect(run.proc.awaitingAsync?.()).toBe(false);
});

test("P0-4: abort(true) cancelling deferred pendingCompact and aborting running /compact both emit compaction error", async () => {
	const id1 = "cccccccc-cccc-cccc-cccc-ccccccccccc2";
	const tx1 = mkTranscript(id1);
	const run1 = startScripted({ resume: tx1 }, { FAKE_TX: tx1, FAKE_SID: id1, DOTZ_AGY_YIELD_MS: "20" });
	run1.proc.send("yield-hold", "prompt");
	const u1 = await run1.until(e => e.type === "usage");
	await advance(25);
	await run1.until(e => e.type === "turn_end", u1);
	expect(run1.proc.awaitingAsync?.()).toBe(true);

	run1.proc.compact();
	run1.proc.abort(true);
	const compactErr = await run1.until(e => e.type === "compaction");
	expect(run1.events[compactErr]).toEqual({ type: "compaction", state: "error", error: "aborted", requested: true });

	const run2 = startScripted({}, { FAKE_COMPACT_HANG: "1" });
	await run2.until(e => e.type === "session");
	run2.proc.compact();
	await advance(10);
	run2.proc.abort(true);
	const c2 = await run2.until(e => e.type === "compaction");
	expect(run2.events[c2]).toEqual({ type: "compaction", state: "error", error: "aborted", requested: true });
});

test("P1-1: finalGuard skips active background run_command tasks, does not block on IsDaemon, and suppresses cancel while a Stop-hook runs", async () => {
	const id1 = "cccccccc-cccc-cccc-cccc-ccccccccccc3";
	const tx1 = mkTranscript(id1);
	const run1 = startScripted(
		{ resume: tx1, role: "lane", lane: { name: "l", dir: dirname(tx1), workerModel: "m", compactAt: 300_000, keepRecent: 30_000 } },
		{ FAKE_TX: tx1, FAKE_SID: id1, DOTZ_AGY_FINAL_IDLE_MS: "50", DOTZ_AGY_FINAL_CANCEL_MS: "50" },
	);
	run1.proc.send("bg-shell-hang", "prompt");
	const u1 = await run1.until(e => e.type === "usage");
	expect(run1.proc.awaitingAsync?.()).toBe(true);
	await advance(200);
	expect(run1.events.slice(u1).some(e => e.type === "turn_end")).toBe(false);
	expect(received(run1.log).some(m => m.method === "session/cancel")).toBe(false);

	writeFileSync(tx1, `${readFileSync(tx1, "utf8")}${JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=bg/task-1 content=finished" })}\n`);
	await advance(3100);
	expect(run1.proc.awaitingAsync?.()).toBe(false);

	const id2 = "cccccccc-cccc-cccc-cccc-ccccccccccc4";
	const tx2 = mkTranscript(id2);
	const run2 = startScripted(
		{ resume: tx2, role: "lane", lane: { name: "l", dir: dirname(tx2), workerModel: "m", compactAt: 300_000, keepRecent: 30_000 } },
		{ FAKE_TX: tx2, FAKE_SID: id2, DOTZ_AGY_FINAL_IDLE_MS: "50", DOTZ_AGY_FINAL_CANCEL_MS: "50" },
	);
	run2.proc.send("bg-daemon-hang", "prompt");
	await run2.until(e => e.type === "usage");
	expect(run2.proc.awaitingAsync?.()).toBe(false);
	await advance(60);
	await run2.until(e => e.type === "turn_end");
	expect(received(run2.log).some(m => m.method === "session/cancel")).toBe(true);

	const uBg = new AgyUpdates();
	uBg.update({ sessionUpdate: "tool_call", toolCallId: "r1", name: "run_command", rawInput: { CommandLine: "sleep 10" } });
	uBg.update({ sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed", rawOutput: "Tool is running as a background task with task id: t/9" });
	expect(uBg.hasBgTasks()).toBe(true);
	uBg.update({ sessionUpdate: "tool_call", toolCallId: "k1", name: "manage_task", rawInput: { Action: "kill", TaskId: "t/9" } });
	uBg.update({ sessionUpdate: "tool_call_update", toolCallId: "k1", status: "completed", rawOutput: "killed" });
	expect(uBg.hasBgTasks()).toBe(false);

	const psText = [
		"  100     1   0:01.00 /usr/local/bin/agy acp",
		"  200   100   0:00.50 /opt/bun/bin/bun /tmp/harness/adapters/agy/hooks/stop.ts",
		"  201   200   0:02.10 bun test",
	].join("\n");
	expect(hasStopHookDescendant(parseProcessArgs(psText), 100)).toBe(true);
	expect(hasStopHookDescendant(parseProcessArgs("  100     1   0:01.00 /usr/local/bin/agy acp\n  202   100   0:00.10 sleep 60"), 100)).toBe(false);

	const guardDir = mkdtempSync(join(tmpdir(), "agy-stop-hook-"));
	const guardFile = join(guardDir, "transcript.jsonl");
	writeFileSync(guardFile, `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "go" })}\n`);
	let hookRunning = true;
	let cancels = 0;
	const guard = createFinalGuard({
		transcriptFile: () => guardFile,
		pid: () => 100,
		canCheck: () => true,
		syncSubagents: () => {},
		onCancel: () => { cancels++; },
		onForceEnd: () => {},
		isStopHookRunning: async () => hookRunning,
		silentMs: () => 100,
		cancelGraceMs: () => 50,
	});
	guard.beginTurn();
	writeFileSync(guardFile, `${readFileSync(guardFile, "utf8")}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "[done] unverified" })}\n`);
	guard.noteActivity(true);
	await advance(500);
	expect(cancels).toBe(0);
	expect(guard.isRecovering()).toBe(false);
	hookRunning = false;
	await advance(50);
	expect(cancels).toBe(1);
	expect(guard.isRecovering()).toBe(true);
	guard.disarm();
});

test("P1-2: abort(true) cancels yielded prompts, cancelWorker avoids false positives and orphan leaks, and steer during wake does not finish early", async () => {
	const id1 = "cccccccc-cccc-cccc-cccc-ccccccccccc5";
	const tx1 = mkTranscript(id1);
	const run1 = startScripted({ resume: tx1 }, { FAKE_TX: tx1, FAKE_SID: id1, DOTZ_AGY_YIELD_MS: "20" });
	run1.proc.send("yield-hold", "prompt");
	const u1 = await run1.until(e => e.type === "usage");
	await advance(25);
	const end1 = await run1.until(e => e.type === "turn_end", u1);
	expect(run1.proc.awaitingAsync?.()).toBe(true);

	run1.proc.abort(true);
	await run1.until(e => e.type === "subagent" && e.update.status === "aborted", end1 + 1);
	expect(received(run1.log).some(m => m.method === "session/cancel")).toBe(true);
	expect(run1.proc.awaitingAsync?.()).toBe(false);
	expect(run1.events.slice(end1 + 1).some(e => e.type === "turn_end")).toBe(false);

	run1.proc.send("after-abort", "prompt");
	const afterEnd = await run1.until(e => e.type === "turn_end", end1 + 1);
	expect(run1.events.slice(end1 + 1, afterEnd).some(e => e.type === "assistant" && e.stop === "stop" && e.text === "echo: after-abort")).toBe(true);

	const runUnres = startScripted();
	runUnres.proc.send("yield-unresolved", "prompt");
	await runUnres.until(e => e.type === "subagent" && e.update.id === "sub-u" && e.update.status === "running");
	expect(await runUnres.proc.cancelWorker?.("sub-u")).toEqual({ cancelled: false });
	expect(runUnres.proc.awaitingAsync?.()).toBe(true);

	const id2 = "cccccccc-cccc-cccc-cccc-ccccccccccc6";
	const tx2 = mkTranscript(id2);
	const runCancel = startScripted({ resume: tx2 }, { FAKE_TX: tx2, FAKE_SID: id2, DOTZ_AGY_YIELD_MS: "20" });
	runCancel.proc.send("yield-hold", "prompt");
	const u2 = await runCancel.until(e => e.type === "usage");
	await advance(25);
	const end2 = await runCancel.until(e => e.type === "turn_end", u2);
	expect(await runCancel.proc.cancelWorker?.("sub-y")).toEqual({ cancelled: true });
	await runCancel.until(e => e.type === "alive", end2 + 2);
	await advance(50);
	expect(runCancel.events.slice(end2 + 1).some(e => e.type === "assistant" || e.type === "turn_end")).toBe(false);

	const id3 = "cccccccc-cccc-cccc-cccc-ccccccccccc7";
	const tx3 = mkTranscript(id3);
	const runWake = startScripted({ resume: tx3 }, { FAKE_TX: tx3, FAKE_SID: id3, DOTZ_AGY_YIELD_MS: "20" });
	runWake.proc.send("wake-steer-start", "prompt");
	const u3 = await runWake.until(e => e.type === "usage");
	await advance(25);
	const end3 = await runWake.until(e => e.type === "turn_end", u3);
	runWake.proc.setModel?.("google/gemini-4-neon:high");
	const wakeTurnStart = await runWake.until(e => e.type === "turn_start", end3 + 1);
	runWake.proc.send("steer-during-wake", "steer");
	const wakeTurnEnd = await runWake.until(e => e.type === "turn_end", wakeTurnStart + 1);
	const wakeAssistants = runWake.events.slice(wakeTurnStart, wakeTurnEnd).filter(e => e.type === "assistant");
	expect(wakeAssistants).toEqual([{ type: "assistant", text: "wake part 1 and wake part 2", stop: "stop" }]);
});

test("P1-3: non-auth session/resume failure falls back to session/new, and non-auth session/new failure exits instead of permanent refuse", async () => {
	const tx = mkTranscript("cccccccc-cccc-cccc-cccc-ccccccccccc8");
	const runFallback = startScripted({ resume: tx }, { FAKE_FAIL_RESUME: "1", FAKE_SID: "s-recovered" });
	runFallback.proc.send("hello after resume fail", "prompt");
	const end = await runFallback.until(e => e.type === "turn_end");
	expect(runFallback.events.slice(0, end).some(e => e.type === "assistant" && e.stop === "stop" && e.text === "echo: hello after resume fail")).toBe(true);
	const reqs = received(runFallback.log);
	expect(reqs.some(m => m.method === "session/resume")).toBe(true);
	const freshReq = reqs.find(m => m.method === "session/new")!;
	expect(freshReq.params._meta.antigravity.systemPrompt.append).toContain("steer rule");

	const runDead = startScripted({}, { FAKE_FAIL_NEW: "1" });
	runDead.proc.send("hello", "prompt");
	await runDead.until(e => e.type === "turn_end");
	await runDead.proc.exited;
});

test("P1-4: agy-deny-hook blocks invoke_subagent while restart-pending.json has a live pid and SubagentUpdate carries name=convId", async () => {
	const pluginDir = mkdtempSync(join(tmpdir(), "agy-p14-plugin-"));
	installPlugin(pluginDir);
	const matcher = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8"))["dotz-deny"].PreToolUse[0].matcher;
	expect(matcher.split("|")).toContain("invoke_subagent");

	const dataDir = mkdtempSync(join(tmpdir(), "agy-p14-data-"));
	mkdirSync(join(dataDir, "lanes", "demo"), { recursive: true });
	expect(await agyDenyReason({ name: "invoke_subagent", args: {} }, dataDir, dataDir, "")).toBeUndefined();

	writeFileSync(join(dataDir, "restart-pending.json"), JSON.stringify({ pid: process.pid, since: "2026-12-04T00:00:00Z" }));
	const mainDeny = await agyDenyReason({ name: "invoke_subagent", args: {} }, dataDir, dataDir, "");
	expect(mainDeny).toContain("게이트웨이 재시작 대기 중");
	expect(existsSync(join(dataDir, "restart-held"))).toBe(true);

	const laneDeny = await agyDenyReason({ name: "invoke_subagent", args: {} }, dataDir, dataDir, "demo");
	expect(laneDeny).toContain("report.md");
	expect(existsSync(join(dataDir, "lanes", "demo", "restart-held"))).toBe(true);

	writeFileSync(join(dataDir, "restart-pending.json"), JSON.stringify({ pid: 999_999_999 }));
	expect(await agyDenyReason({ name: "invoke_subagent", args: {} }, dataDir, dataDir, "")).toBeUndefined();

	const parentFile = join(dataDir, "parent.jsonl");
	const cid = "99999999-9999-9999-9999-999999999991";
	writeFileSync(parentFile, `${JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created the following subagent:\n{"conversationId":"${cid}"}` })}\n`);
	const subs = new Map<string, TrackedSubagent>([["call-1", { id: "call-1", status: "running" }]]);
	const res = syncAndPollSubagents(parentFile, subs, new Map(), new Set(), () => false, { replied: new Set(), aborted: new Set() });
	expect(res.updates).toContainEqual({ id: "call-1", status: "running", name: cid });
});

test("P2: quick/light sessions omit AGY_ORCHESTRATOR_ASYNC, 2-line quota banners become rate errors, compaction resets stale tokens, and setModel checks offered models", async () => {
	expect(agySystemAppend("orchestrator")).toBe(`${AGY_TOOL_HYGIENE}\n\n${AGY_ORCHESTRATOR_ASYNC}`);
	expect(agySystemAppend("orchestrator", { env: { DOTZ_CONV: "quick" } })).toBe(AGY_TOOL_HYGIENE);
	expect(agySystemAppend("orchestrator", { env: { DOTZ_CONV_SCOPE: "quick scope" } })).toBe(AGY_TOOL_HYGIENE);
	expect(agySystemAppend("orchestrator", { env: { DOTZ_LIGHT: "1" } })).toBe(AGY_TOOL_HYGIENE);

	const quickRun = startScripted({ role: "orchestrator", env: { DOTZ_DIR: process.env.DOTZ_DIR!, DOTZ_CONV: "quick" } });
	quickRun.proc.send("hi", "prompt");
	await quickRun.until(e => e.type === "turn_end");
	const quickAppend = received(quickRun.log).find(m => m.method === "session/new")!.params._meta.antigravity.systemPrompt.append;
	expect(quickAppend).toContain(AGY_TOOL_HYGIENE);
	expect(quickAppend).not.toContain(AGY_ORCHESTRATOR_ASYNC);

	expect(isQuotaBanner("⚠ Individual quota reached.\nResets in 29m7s.")).toBe(true);
	expect(isQuotaBanner("⚠ Individual quota reached. Please upgrade your subscription.\nResets in 12m.")).toBe(true);
	expect(isQuotaBanner("⚠ Individual quota reached 오류는\n한도 도달 안내예요.")).toBe(false);
	expect(isQuotaBanner("⚠ Individual quota reached.\nLine 2\nLine 3")).toBe(false);
	const u = new AgyUpdates();
	u.startTurn([], "go");
	u.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Individual quota reached.\nResets in 15m." } });
	expect(u.endTurn({ stopReason: "end_turn" }).find(e => e.type === "assistant")).toMatchObject({ stop: "error", error: { kind: "rate" } });

	const run = startScripted();
	run.proc.send("usage-turn", "prompt");
	const endUsage = await run.until(e => e.type === "turn_end");
	const ctx = newCtx();
	const port = { idle: () => true, compact: () => {}, refreshUsage: () => run.proc.refreshUsage() };
	for (const ev of run.events.slice(0, endUsage + 1)) noteEvent(ctx, ev, port);
	expect(ctx.tokens).toBe(42000);

	run.proc.compact();
	const compIdx = await run.until(e => e.type === "compaction", endUsage + 1);
	for (const ev of run.events.slice(endUsage + 1, compIdx + 1)) noteEvent(ctx, ev, port);
	expect(ctx.tokens).toBe(0);
	expect(ctx.compaction).toMatchObject({ state: "done", tokensBefore: 42000 });

	run.proc.setModel?.("google/nonexistent-model:high");
	const errModel = await run.until(e => e.type === "activity" && e.row.type === "error" && e.row.text.includes("does not offer nonexistent-model-high"), compIdx + 1);
	expect(errModel).toBeGreaterThan(compIdx);
	expect(received(run.log).some(m => m.method === "session/set_model" && m.params.modelId === "nonexistent-model-high")).toBe(false);

	run.proc.setModel?.("google/gemini-4-neon:high");
	await run.until(e => e.type === "alive", errModel + 1);
	expect(received(run.log).some(m => m.method === "session/set_model" && m.params.modelId === "gemini-4-neon-high")).toBe(true);
});

test("seedParentSubagents preserves stoppedAt baseline so newly spawned subagents after resume are not retroactively aborted", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-seed-stop-"));
	const parentFile = join(dir, "parent.jsonl");
	writeFileSync(
		parentFile,
		`${JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=system content=All your subagents and background tasks have been stopped." })}\n`,
	);
	const state: ParentSubState = { replied: new Set(), aborted: new Set() };
	const claimed = new Set<string>();
	seedParentSubagents(parentFile, claimed, state);
	const sizeAfterStop = readFileSync(parentFile).byteLength;
	const subs = new Map<string, TrackedSubagent>([["new-call", { id: "new-call", status: "running", afterBytes: sizeAfterStop }]]);
	const res = syncAndPollSubagents(parentFile, subs, new Map(), claimed, () => false, state);
	expect(subs.get("new-call")!.status).toBe("running");
	expect(res.active).toBe(1);
});

test("finalGuard uses faster defaults (15s/4s) and retries transient ps failures up to 2 times instead of immediately bypassing CPU probe", async () => {
	expect(AGY_FINAL_SILENT_MS).toBe(15_000);
	expect(AGY_FINAL_CANCEL_GRACE_MS).toBe(4_000);

	const dir = mkdtempSync(join(tmpdir(), "agy-fg-retry-"));
	const file = join(dir, "transcript.jsonl");
	writeFileSync(file, `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "go" })}\n`);

	let cancels = 0;
	const samples: (number | undefined)[] = [undefined, undefined, 10, 14, 14.1];
	const guard = createFinalGuard({
		transcriptFile: () => file,
		pid: () => 5555,
		canCheck: () => true,
		syncSubagents: () => {},
		onCancel: () => cancels++,
		onForceEnd: () => {},
		sampleCpu: async () => samples.shift(),
		silentMs: () => 15_000,
		cancelGraceMs: () => 4_000,
	});
	guard.beginTurn();
	writeFileSync(file, `${readFileSync(file, "utf8")}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "done" })}\n`);
	guard.noteActivity(true);

	await advance(7_500);
	expect(cancels).toBe(0);
	await advance(7_500);
	expect(cancels).toBe(0);
	await advance(7_500);
	expect(cancels).toBe(0);
	await advance(7_500);
	expect(cancels).toBe(0);
	await advance(7_500);
	expect(cancels).toBe(1);
	guard.disarm();
});

test("pollSubagentTranscript keeps subagent running while nested invoke_subagent or schedule has no completion SYSTEM_MESSAGE yet", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-sub-nested-"));
	const subFile = join(dir, "sub.jsonl");
	const childId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

	writeFileSync(
		subFile,
		[
			JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "run nested" }),
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "invoke_subagent", args: { Role: "child" } }] }),
			JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created the following subagent:\n{"conversationId":"${childId}","logAbsoluteUri":"file:///tmp/child.jsonl"}` }),
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Waiting for child subagent." }),
		].join("\n") + "\n",
	);
	const tracked: TrackedSubagent = { id: "s-nested", convId: "11111111-1111-1111-1111-111111111199", transcript: subFile, status: "running" };
	expect(pollSubagentTranscript(tracked, false)?.status).not.toBe("done");

	writeFileSync(
		subFile,
		`${readFileSync(subFile, "utf8")}${JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] sender=${childId} content=child done` })}\n${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "All finished." })}\n`,
	);
	expect(pollSubagentTranscript(tracked, false)).toMatchObject({ status: "done" });

	const schedFile = join(dir, "sched.jsonl");
	writeFileSync(
		schedFile,
		[
			JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "wait timer" }),
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "schedule", args: { DurationSeconds: 30, Prompt: "wake" } }] }),
			JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Waiting for timer." }),
		].join("\n") + "\n",
	);
	const trackedSched: TrackedSubagent = { id: "s-sched", convId: "11111111-1111-1111-1111-111111111198", transcript: schedFile, status: "running" };
	expect(pollSubagentTranscript(trackedSched, false)?.status).not.toBe("done");

	writeFileSync(
		schedFile,
		`${readFileSync(schedFile, "utf8")}${JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=timer content=wake" })}\n${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Timer fired and completed." })}\n`,
	);
	expect(pollSubagentTranscript(trackedSched, false)).toMatchObject({ status: "done" });
});

test("yielded prompt JSON-RPC error emits activity error and assistant error event instead of being silently swallowed", async () => {
	const id = "cccccccc-cccc-cccc-cccc-ccccccccccc9";
	const tx = mkTranscript(id);
	const run = startScripted({ resume: tx }, { FAKE_TX: tx, FAKE_SID: id, DOTZ_AGY_YIELD_MS: "20" });
	run.proc.send("yield-error", "prompt");
	const u1 = await run.until(e => e.type === "usage");
	await advance(25);
	const end1 = await run.until(e => e.type === "turn_end", u1);
	expect((run.proc as unknown as { hasYieldedPrompts?: () => boolean }).hasYieldedPrompts?.()).toBe(true);

	const errIdx = await run.until(e => e.type === "assistant" && e.stop === "error", end1 + 1);
	expect(run.events[errIdx]).toMatchObject({ type: "assistant", stop: "error" });
	expect(run.events.slice(end1 + 1).some(e => e.type === "activity" && e.row.type === "error" && e.row.text.includes("rate limit exceeded"))).toBe(true);
});
