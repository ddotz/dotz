// The Antigravity adapter against a fake `agy acp` (fixtures/fake-agy.ts, a real child process speaking ACP over stdio): the
// session it opens (cwd, the dotz MCP server with the role's environment and no key value, the system note, the model), a
// scripted turn through every update kind, follow-up, steer and cancel, a requested compaction, a signed-out agy, and the
// dotz MCP server answering the tools of a lane.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { agy, AGY_IMAGE_MODEL, AGY_TOOL_HYGIENE, agyModel, AgyUpdates, installPlugin, lastCompactionSummary, promptBlocks, recentExchanges } from "./agy.ts";
import { installOneshotAgent, ONESHOT_AGENT, ONESHOT_AGENT_MD } from "./agy-launch.ts";
import { createFinalGuard, transcriptFinalAnswer } from "./agy-final-guard.ts";
import { pollSubagentTranscript, scanParentTranscript, type TrackedSubagent } from "./agy-subagents.ts";
import { advance } from "./test-clock.ts";
import { agyDenyReason } from "./agy-deny-hook.ts";
import { transcriptItems } from "../activity.ts";
import { adapters } from "./index.ts";
import { en } from "../i18n-en.ts";
import { ko } from "../i18n-ko.ts";
import { markSteers } from "../steer-mark.ts";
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
	const dir = mkdtempSync(join(tmpdir(), "agy-test-"));
	const log = join(dir, "agy.log");
	const saved = { ...process.env };
	Object.assign(process.env, { DOTZ_AGY: FAKE, FAKE_AGY_LOG: log, ...env });
	try {
		const proc = agy.start({ role: "lane", cwd: dir, model: "google/gemini-4-neon:high", env: { DOTZ_LANE: "fk", DOTZ_DIR: process.env.DOTZ_DIR!, DOTZ_KEY_VALUE: "sk-secret" }, lane: { name: "fk", dir, workerModel: "google/gemini-4-neon:low", compactAt: 300000, keepRecent: 30000 }, systemNote: "steer mark rule", ...o });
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
				if (deadline.aborted) throw new Error(`no matching event within ${WAIT_MS} ms; got ${JSON.stringify(events.map(brief))}`);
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
const brief = (e: AgentEvent): string | undefined => {
	switch (e.type) {
		case "alive":
		case "text_delta":
			return undefined;
		case "activity":
			return `row ${e.row.type}${e.row.tool ? ` ${e.row.tool}` : ""}: ${(e.row.intent ?? e.row.text).slice(0, 60)}${e.row.said ? " (said)" : ""}${e.row.is_error ? " (error)" : ""}`;
		case "assistant":
			return `assistant(${e.stop}): ${e.text}`;
		case "user":
			return `user: ${e.text}`;
		case "usage":
			return `usage ${e.tokens}/${e.window}`;
		case "session":
			return `session ${/\/brain\/([^/]+)\//.exec(e.ref)?.[1] ?? e.ref}`;
		case "compaction":
			return `compaction ${e.state}`;
		default:
			return e.type;
	}
};
const turnEnds = (e: AgentEvent) => e.type === "turn_end";

test("a lane session opens with the dotz MCP server, the system note and the chosen model, and a scripted turn becomes events", async () => {
	const run = start();
	run.proc.send("work", "prompt");
	await run.until(turnEnds);
	expect(run.events.map(brief).filter(Boolean)).toEqual([
		"session s-1",
		"row turn_start: turn started",
		"turn_start",
		"row status: > work",
		"user: work",
		"row thinking: thinking it over",
		"row text: looking",
		"assistant(other): looking",
		"row tool_call run_command: 파일 목록 보기 (said)",
		"row tool_result run_command: a\nb",
		"row status: steps 1/2\n[x] look\n[ ] report",
		"usage 12000/1000000",
		"row text: done",
		"assistant(stop): done",
		"row turn_end: turn finished",
		"turn_end",
	]);
	const got = received(run.log);
	const opened = got.find(m => m.method === "session/new")!.params;
	expect(opened.cwd).toBe(run.dir);
	expect(opened._meta).toEqual({ antigravity: { systemPrompt: { append: `steer mark rule\n\n${AGY_TOOL_HYGIENE}` } } });
	const server = opened.mcpServers[0];
	expect(server.args[0]).toEndWith("extension/mcp-server.ts");
	const env = Object.fromEntries(server.env.map((e: { name: string; value: string }) => [e.name, e.value]));
	expect(env).toMatchObject({ DOTZ_LANE: "fk", DOTZ_AGENT_CWD: opened.cwd, DOTZ_RUNTIME: "agy" });
	expect(env.DOTZ_KEY_VALUE).toBeUndefined();
	expect(got.find(m => m.method === "session/set_model")!.params).toEqual({ sessionId: "s-1", modelId: "gemini-4-neon-high" });
	expect(got.find(m => m.method === "permission-answer")!.params).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
	run.proc.refreshUsage();
	await run.until(e => e.type === "usage", run.events.length);
});

test("a follow-up waits for the turn, a steer goes in at once, and abort cancels the turn", async () => {
	const run = start();
	run.proc.send("hang", "prompt");
	await run.until(e => e.type === "turn_start");
	run.proc.send("later", "followUp");
	run.proc.send("now", "steer");
	run.proc.abort();
	const end = await run.until(turnEnds);
	expect(run.events.slice(0, end).map(brief)).toContain("assistant(aborted): echo: now");
	await run.until(e => e.type === "assistant" && e.text === "echo: later", end);
	const got = received(run.log);
	expect(got.filter(m => m.method === "session/prompt").map(m => m.params.prompt[0].text)).toEqual(["hang", "now", "later"]);
	expect(got.findIndex(m => m.method === "session/cancel")).toBeLessThan(got.findLastIndex(m => m.method === "session/prompt"));
});

test("the session the hub keeps is agy's transcript file, the way it checks a session on disk, and a start with it resumes that id", async () => {
	const file = join(homedir(), ".gemini", "antigravity-cli", "brain", "s-1", ".system_generated", "logs", "transcript.jsonl");
	const first = start();
	const at = await first.until(e => e.type === "session");
	expect(first.events[at]).toEqual({ type: "session", ref: file });
	const again = start({ resume: file });
	await again.until(e => e.type === "session");
	expect(received(again.log).find(m => m.method === "session/resume")!.params.sessionId).toBe("s-1");
});

test("a requested compaction is agy's /compact and answers as a compaction, not a turn", async () => {
	const run = start();
	await run.until(e => e.type === "session");
	run.proc.compact();
	await run.until(e => e.type === "compaction");
	expect(run.events.map(brief).filter(Boolean)).toEqual(["session s-1", "compaction done"]);
});

test("a signed-out agy turns each prompt into a failed turn that says how to log in", async () => {
	const run = start({}, { FAKE_AGY_AUTH: "0" });
	run.proc.send("hello", "prompt");
	const end = await run.until(turnEnds);
	expect(run.events.slice(0, end).find(e => e.type === "turn_start")).toEqual({ type: "turn_start", refused: true });
	const failed = run.events.slice(0, end).find(e => e.type === "assistant");
	expect(failed).toMatchObject({ stop: "error", error: { kind: "owner", compaction: false } });
	expect(failed?.type === "assistant" && failed.stop === "error" ? failed.error.text : "").toContain("run `agy` once");
});

test("the dotz MCP server agy starts lists the lane's tools", async () => {
	const run = start();
	run.proc.send("tools", "prompt");
	const end = await run.until(turnEnds);
	const answer = run.events.slice(0, end).findLast(e => e.type === "assistant");
	const tools = answer?.type === "assistant" ? answer.text.split(",") : [];
	expect(tools).toEqual(expect.arrayContaining(["dotz_verify", "dotz_merge", "dotz_auth", "dotz_escalate", "dotz_main", "dotz_recall", "dotz_search", "dotz_find"]));
	expect(tools).not.toContain("dotz_send");
});

test("recentExchanges reads agy's saved transcript: the prompts and final answers, the files it edited, not agy's own steps", () => {
	const ref = "cc101ec3-402e-4185-86a9-98d61b526a31";
	const file = join(mkdtempSync(join(tmpdir(), "agy-transcript-")), "transcript.jsonl");
	const steps = [
		{ source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nAdd a comment to app.ts\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>" },
		{ source: "MODEL", type: "PLANNER_RESPONSE", content: "", tool_calls: [{ name: "edit_file", args: { Path: '"/tmp/w/app.ts"', Target: '"x"' } }] },
		{ source: "MODEL", type: "PLANNER_RESPONSE", content: "", tool_calls: [{ name: "run_command", args: { CommandLine: '"cat /tmp/w/secret"' } }] },
		{ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "The following is a <SYSTEM_MESSAGE>" },
		{ source: "MODEL", type: "PLANNER_RESPONSE", content: "Added it." },
		{ source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>" },
		{ source: "SYSTEM", type: "CHECKPOINT", content: "# Resuming from a compaction" },
	];
	writeFileSync(file, `${steps.map(s => JSON.stringify(s)).join("\n")}\n{"partial`);
	expect(recentExchanges(ref, file)).toBe("IN: Add a comment to app.ts\n\nYOU: Added it.\n\nFiles touched:\n- /tmp/w/app.ts");
	expect(recentExchanges("../../etc", file)).toBeUndefined();
	expect(recentExchanges(ref, join(file, "missing"))).toBeUndefined();
});

test("recentExchanges preserves subagent SYSTEM_MESSAGE reports so rotation never loses finished worker output", () => {
	const ref = "dd202ec3-402e-4185-86a9-98d61b526a32";
	const file = join(mkdtempSync(join(tmpdir(), "agy-sub-handover-")), "transcript.jsonl");
	const steps = [
		{ source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nEnable voxl\n</USER_REQUEST>" },
		{ source: "MODEL", type: "PLANNER_RESPONSE", content: "[later]" },
		{ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T05:52:42Z sender=sub-123 priority=HIGH content=voxl build complete; waiting on screen permission\n</SYSTEM_MESSAGE>" },
	];
	writeFileSync(file, `${steps.map(s => JSON.stringify(s)).join("\n")}\n`);
	expect(recentExchanges(ref, file)).toContain("SUBAGENT(sub-123): voxl build complete; waiting on screen permission");
});

test("recentExchanges preserves head and tail of long IN, YOU and SUBAGENT turns", () => {
	const ref = "ee303ec3-402e-4185-86a9-98d61b526a33";
	const file = join(mkdtempSync(join(tmpdir(), "agy-headtail-")), "transcript.jsonl");
	const longIn = `IN_HEAD ${"u".repeat(1200)} IN_TAIL`;
	const longYou = `YOU_HEAD ${"a".repeat(1200)} YOU_TAIL`;
	const longSub = `SUB_HEAD ${"s".repeat(2000)} SUB_TAIL`;
	const steps = [
		{ source: "USER_EXPLICIT", type: "USER_INPUT", content: `<USER_REQUEST>\n${longIn}\n</USER_REQUEST>` },
		{ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T05:52:42Z sender=sub-9 priority=HIGH content=${longSub}\n</SYSTEM_MESSAGE>` },
		{ source: "MODEL", type: "PLANNER_RESPONSE", content: longYou },
	];
	writeFileSync(file, `${steps.map(s => JSON.stringify(s)).join("\n")}\n`);
	const [inTurn, subTurn, youTurn] = recentExchanges(ref, file)!.split("\n\n");
	expect(inTurn!.startsWith("IN: IN_HEAD")).toBe(true);
	expect(inTurn!.endsWith("IN_TAIL")).toBe(true);
	expect(inTurn!.slice("IN: ".length).length).toBeLessThanOrEqual(700);
	expect(subTurn!.startsWith("SUBAGENT(sub-9): SUB_HEAD")).toBe(true);
	expect(subTurn!.endsWith("SUB_TAIL")).toBe(true);
	expect(subTurn!.slice("SUBAGENT(sub-9): ".length).length).toBeLessThanOrEqual(1200);
	expect(youTurn!.startsWith("YOU: YOU_HEAD")).toBe(true);
	expect(youTurn!.endsWith("YOU_TAIL")).toBe(true);
	expect(youTurn!.slice("YOU: ".length).length).toBeLessThanOrEqual(700);
});

test("the dotz agy plugin: hooks.json points run_command and file edits at the deny hook, which refuses only in dotz's own agy", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-plugin-"));
	installPlugin(dir);
	const hooks = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8"))["dotz-deny"].PreToolUse[0];
	expect(hooks.matcher.split("|")).toEqual(expect.arrayContaining(["run_command", "edit_file", "write_to_file"]));
	expect(JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8")).name).toBe("dotz");
	const data = mkdtempSync(join(tmpdir(), "agy-deny-"));
	writeFileSync(join(data, "RULES.md"), "## Blocked commands\n- deny: echo\\s+DOTZ-DENY-PROBE | probe rule, this command is refused\n");
	expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "echo DOTZ-DENY-PROBE-1" } }, data, data)).toContain("probe rule");
	expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "echo fine" } }, data, data)).toBeUndefined();
	const hook = async (env: Record<string, string | undefined>) => {
		const merged: Record<string, string | undefined> = { ...process.env, DOTZ_DIR: data, ...env };
		if (env.DOTZ_DIR === undefined && "DOTZ_DIR" in env) delete merged.DOTZ_DIR;
		const p = Bun.spawn(["/bin/sh", "-c", hooks.hooks[0].command], { stdin: new Response(JSON.stringify({ hookEventName: "PreToolUse", cwd: data, toolCall: { name: "run_command", args: { CommandLine: "echo DOTZ-DENY-PROBE-2" } } })), stdout: "pipe", env: merged });
		return JSON.parse(await new Response(p.stdout).text());
	};
	expect(await hook({ DOTZ_AGY_HOOK: "1" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("probe rule") });
	expect(await hook({ DOTZ_AGY_HOOK: "1", DOTZ_DIR: undefined, DOTZ_AGY_DATA_DIR: data })).toMatchObject({ decision: "deny", reason: expect.stringContaining("probe rule") });
	expect(await hook({ DOTZ_AGY_HOOK: "" })).toEqual({ decision: "allow" });
});

test("installPlugin and installOneshotAgent write agents/dotz-oneshot.md with inheritCustomizations: false and tools: []", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-oneshot-plugin-"));
	installPlugin(dir);
	const pluginMd = readFileSync(join(dir, "agents", `${ONESHOT_AGENT}.md`), "utf8");
	expect(pluginMd).toBe(ONESHOT_AGENT_MD);
	expect(pluginMd).toContain("mainAgent: true");
	expect(pluginMd).toContain("hidden: true");
	expect(pluginMd).toContain("inheritCustomizations: false");
	expect(pluginMd).toContain("tools: []");

	const gem = mkdtempSync(join(tmpdir(), "agy-oneshot-gem-"));
	installOneshotAgent(gem);
	const oneshotDir = join(gem, "config", "plugins", ONESHOT_AGENT);
	expect(JSON.parse(readFileSync(join(oneshotDir, "plugin.json"), "utf8")).name).toBe(ONESHOT_AGENT);
	expect(readFileSync(join(oneshotDir, "agents", `${ONESHOT_AGENT}.md`), "utf8")).toBe(ONESHOT_AGENT_MD);
});

test("model selectors and the installed binary", async () => {
	expect(agyModel("google/gemini-4-neon:high")).toBe("gemini-4-neon-high");
	expect(agyModel("agy/claude-sonnet-5-5-medium")).toBe("claude-sonnet-5-5-medium");
	expect(agyModel("gemini-4-carbon-low:high")).toBe("gemini-4-carbon-low");
	expect(agyModel("anthropic/claude-opus-5-5:medium")).toBe("gemini-4-neon-medium");
	expect(agyModel("openai-codex/gpt-5:low")).toBe("gemini-4-neon-low");
	expect(agyModel("anthropic/claude-sonnet:high")).toBe("gemini-4-neon-high");
	expect(agyModel("anthropic/claude-opus-5-5")).toBe("gemini-4-neon-medium");
	expect(agyModel("anthropic/claude-opus-5-5:off")).toBe("gemini-4-neon-medium");
	const before = process.env.DOTZ_AGY;
	process.env.DOTZ_AGY = FAKE;
	try {
		expect(await agy.detect()).toMatchObject({ installed: true, version: "1.5.20" });
	} finally {
		process.env.DOTZ_AGY = before;
	}
});

test("an agy quota banner sent as end_turn text becomes a rate error, while normal replies mentioning quota stay answers", () => {
	const u = new AgyUpdates();
	const out: ReturnType<AgyUpdates["update"]> = [];
	u.startTurn(out, "continue");
	const msg = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 29m7s.";
	u.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: msg } });
	const ended = u.endTurn({ stopReason: "end_turn" });
	expect(ended.find(e => e.type === "assistant")).toMatchObject({ stop: "error", error: { text: msg, kind: "rate", compaction: false } });

	const u2 = new AgyUpdates();
	u2.startTurn([], "explain");
	u2.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Individual quota reached 오류는\n한도 도달 안내예요." } });
	expect(u2.endTurn({ stopReason: "end_turn" }).find(e => e.type === "assistant")).toMatchObject({ stop: "stop" });
});

test("agy tool_call separates synthetic u.title from model toolSummary and tracks invoke_subagent lifecycle", () => {
	const u = new AgyUpdates();
	const readEvs = u.update({ sessionUpdate: "tool_call", toolCallId: "tc-read", name: "read_file", title: "File ..미래_곡정보_r1.md", rawInput: { Path: "/tmp/미래_곡정보_r1.md" } });
	const readRow = readEvs.find(e => e.type === "activity");
	expect(readRow && readRow.type === "activity" && readRow.row.said).toBeUndefined();

	const runEvs = u.update({ sessionUpdate: "tool_call", toolCallId: "tc-run", name: "run_command", rawInput: { CommandLine: "bun test", toolSummary: "테스트 실행" } });
	const runRow = runEvs.find(e => e.type === "activity");
	expect(runRow && runRow.type === "activity" && runRow.row.said).toBe(true);

	const spawnEvs = u.update({ sessionUpdate: "tool_call", toolCallId: "tc-sub", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "Code Auditor", Prompt: "audit", Model: "flash" } });
	expect(spawnEvs.find(e => e.type === "subagent")).toEqual({
		type: "subagent",
		update: { id: "tc-sub", agent: "research", description: "Code Auditor", model: "flash", status: "running" },
	});

	const doneSpawn = u.update({
		sessionUpdate: "tool_call_update",
		toolCallId: "tc-sub",
		status: "completed",
		rawOutput: JSON.stringify({ conversationId: "sub-1", logAbsoluteUri: "file:///tmp/sub-1.jsonl" }),
	});
	expect(doneSpawn.find(e => e.type === "subagent")).toEqual({
		type: "subagent",
		update: { id: "tc-sub", status: "running", name: "sub-1", transcript: "/tmp/sub-1.jsonl" },
	});

	u.update({ sessionUpdate: "tool_call", toolCallId: "tc-list", name: "manage_subagents", rawInput: { Action: "list" } });
	const listed = u.update({
		sessionUpdate: "tool_call_update",
		toolCallId: "tc-list",
		status: "completed",
		rawOutput: JSON.stringify([{ conversationId: "sub-1", state: "idle" }]),
	});
	expect(listed.find(e => e.type === "subagent")).toEqual({ type: "subagent", update: { id: "tc-sub", status: "done" } });
});

test("agy advertises built-in imageGen while other runtimes stay unchanged, and only agy lane footers mention image-generator", () => {
	expect(agy.caps.imageGen).toEqual({ model: AGY_IMAGE_MODEL });
	for (const id of ["omo", "omp", "claude"] as const) expect(adapters[id].caps.imageGen).toBeUndefined();
	const args = { lane: "t", language: "Korean", mode: "/tmp/MODE.ko.md", workerModel: "m", slots: 2, worktree: "", identity: "", rules: "" };
	expect(ko.footer({ ...args, agy: true })).toContain("image-generator");
	expect(ko.footer({ ...args, agy: false })).not.toContain("image-generator");
	expect(en.footer({ ...args, agy: true })).toContain("image-generator");
	expect(en.footer({ ...args, agy: false })).not.toContain("image-generator");
	expect(ko.imageGenNote(AGY_IMAGE_MODEL)).toContain("image-generator");
	expect(en.imageGenNote(AGY_IMAGE_MODEL)).toContain("image-generator");
});

test("promptBlocks attaches readable local image attachments as ACP image blocks and skips unsafe, non-image, or oversized ones", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-img-"));
	const png = join(dir, "shot.png");
	const jpg = join(dir, "photo.jpg");
	const pdf = join(dir, "doc.pdf");
	const secret = join(dir, "api_key.png");
	const big = join(dir, "big.png");
	writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
	writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 4, 5]));
	writeFileSync(pdf, Buffer.from("%PDF-1.4"));
	writeFileSync(secret, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
	writeFileSync(big, Buffer.alloc(4 * 1024 * 1024 + 1));

	const text = [
		"이 사진 편집해줘",
		`[attachment] 이미지1: shot.png (image/png) ${png}`,
		`[attachment] photo.jpg ${jpg}`,
		`[attachment] doc.pdf (application/pdf) ${pdf}`,
		`[attachment] fake.png (application/pdf) ${png}`,
		`[attachment] api_key.png (image/png) ${secret}`,
		`[attachment] big.png (image/png) ${big}`,
		"[attachment] remote.png (image/png) https://example.com/remote.png",
		"[attachment] missing.png (image/png) /tmp/does-not-exist-agy-img.png",
	].join("\n");

	expect(promptBlocks(text, false)).toEqual([{ type: "text", text }]);
	expect(promptBlocks(text, true)).toEqual([
		{ type: "text", text },
		{ type: "image", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64"), mimeType: "image/png" },
		{ type: "image", data: Buffer.from([0xff, 0xd8, 0xff, 4, 5]).toString("base64"), mimeType: "image/jpeg" },
	]);

	const run = start();
	run.proc.send(`check\n[attachment] shot.png (image/png) ${png}`, "prompt");
	await run.until(turnEnds);
	const sent = received(run.log).find(m => m.method === "session/prompt")!.params.prompt;
	expect(sent).toHaveLength(2);
	expect(sent[1]).toEqual({ type: "image", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64"), mimeType: "image/png" });
});

test("AgyUpdates formats image-generator calls cleanly and keeps base64 image payloads out of activity rows", () => {
	const u = new AgyUpdates();
	const bigB64 = "A".repeat(10_000);
	const call = u.update({ sessionUpdate: "tool_call", toolCallId: "img1", name: "invoke_subagent", rawInput: { TypeName: "image-generator", Role: "UI 시안 생성", Prompt: "draw a clean card" } });
	expect(call.find(e => e.type === "activity")).toMatchObject({ row: { type: "tool_call", tool: "invoke_subagent", intent: "UI 시안 생성" } });

	const res1 = u.update({ sessionUpdate: "tool_call_update", toolCallId: "img1", status: "completed", content: [{ type: "image", mimeType: "image/png", data: bigB64 }, { type: "text", text: "saved /tmp/out.png" }] });
	const row1 = res1.find(e => e.type === "activity");
	expect(row1?.type === "activity" ? row1.row.text : "").toBe("[image: image/png]\nsaved /tmp/out.png");

	const res2 = u.update({ sessionUpdate: "tool_call_update", toolCallId: "img1", status: "completed", rawOutput: { path: "/tmp/out.png", data: bigB64 } });
	const row2 = res2.find(e => e.type === "activity");
	expect(row2?.type === "activity" ? row2.row.text : "").toContain("[omitted 10000 chars]");
	expect(row2?.type === "activity" ? row2.row.text : "").not.toContain("AAAA".repeat(100));
});

test("compact called during a turn or on turn_end runs before queued followUp without swallowing turn_end", async () => {
	const run = start();
	run.proc.send("hang", "prompt");
	await run.until(e => e.type === "turn_start");
	run.proc.send("later", "followUp");
	run.proc.compact();
	run.proc.abort();
	const end = await run.until(turnEnds);
	const compacted = await run.until(e => e.type === "compaction" && e.state === "done", end);
	const answered = await run.until(e => e.type === "assistant" && e.text === "echo: later", compacted);
	const nextEnd = await run.until(turnEnds, answered);
	expect(nextEnd).toBeGreaterThan(answered);
	const prompts = received(run.log).filter(m => m.method === "session/prompt").map(m => m.params.prompt[0].text);
	expect(prompts).toEqual(["hang", "/compact", "later"]);
});

test("AgyUpdates emits workers_spawned, workers_steered and workers_done, and falls back to rawOutput when content is empty", () => {
	const u = new AgyUpdates();
	const spawned = u.update({ sessionUpdate: "tool_call", toolCallId: "sub-1", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "코드 분석" } });
	expect(spawned).toContainEqual({ type: "workers_spawned", workers: [{ id: "sub-1", description: "코드 분석" }] });

	const updated = u.update({ sessionUpdate: "tool_call_update", toolCallId: "sub-1", status: "completed", content: [], rawOutput: 'Created the following subagent:\n{"conversationId":"11111111-1111-1111-1111-111111111111","logAbsoluteUri":"file:///tmp/sub1.jsonl"}' });
	expect(updated).toContainEqual({ type: "subagent", update: { id: "sub-1", status: "running", name: "11111111-1111-1111-1111-111111111111", transcript: "/tmp/sub1.jsonl" } });

	const steered = u.update({ sessionUpdate: "tool_call", toolCallId: "msg-1", name: "send_message", rawInput: { Recipient: "11111111-1111-1111-1111-111111111111", Message: "continue" } });
	expect(steered).toContainEqual({ type: "workers_steered", ids: ["sub-1"] });

	u.update({ sessionUpdate: "tool_call", toolCallId: "kill-1", name: "manage_subagents", rawInput: { Action: "kill", ConversationIds: ["11111111-1111-1111-1111-111111111111"] } });
	const killed = u.update({ sessionUpdate: "tool_call_update", toolCallId: "kill-1", status: "completed", rawOutput: "killed" });
	expect(killed).toContainEqual({ type: "subagent", update: { id: "sub-1", status: "aborted" } });
	expect(killed).toContainEqual({ type: "workers_done", ids: ["sub-1"] });

	const revivedKnown = u.update({ sessionUpdate: "tool_call", toolCallId: "msg-2", name: "send_message", rawInput: { Recipient: "11111111-1111-1111-1111-111111111111", Message: "retry" } });
	expect(revivedKnown).toContainEqual({ type: "workers_steered", ids: ["sub-1"] });
	expect(revivedKnown).toContainEqual({ type: "subagent", update: { id: "sub-1", status: "running", name: "11111111-1111-1111-1111-111111111111" } });

	const resumed = new AgyUpdates();
	resumed.sessionId = "99999999-9999-9999-9999-999999999999";
	const revivedUnknown = resumed.update({ sessionUpdate: "tool_call", toolCallId: "msg-3", name: "send_message", rawInput: { Recipient: "22222222-2222-2222-2222-222222222222", Message: "resume" } });
	expect(revivedUnknown).toContainEqual({ type: "workers_spawned", workers: [{ id: "msg-3" }] });
	expect(revivedUnknown).toContainEqual({ type: "subagent", update: { id: "msg-3", agent: "subagent", name: "22222222-2222-2222-2222-222222222222", status: "running" } });
	expect(resumed.subByConv.get("22222222-2222-2222-2222-222222222222")).toBe("msg-3");
});

test("parent transcript discovery, subagent terminal status polling and activity transcriptItems work on agy JSONL", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-sub-"));
	const convId = "22222222-2222-2222-2222-222222222222";
	const subFile = join(dir, "sub.jsonl");
	const parentFile = join(dir, "parent.jsonl");

	writeFileSync(parentFile, [
		JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created At: x\nCreated the following subagent:\n{"conversationId":"${convId}","logAbsoluteUri":"file://${subFile}"}` }),
		JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${convId} content=done` }),
	].join("\n") + "\n");

	const scanned = scanParentTranscript(parentFile);
	expect(scanned).toBeDefined();
	expect(scanned!.created).toEqual([{ convId, transcript: subFile }]);
	expect(scanned!.replied.has(convId)).toBe(true);
	expect(scanParentTranscript(parentFile, scanned!.stamp)).toBeUndefined();

	writeFileSync(subFile, [
		JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-03T12:00:00Z", content: "<USER_REQUEST>\n점검해\n</USER_REQUEST>" }),
		JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T12:00:01Z", tool_calls: [{ name: "run_command", args: { CommandLine: '"echo hi"', toolSummary: '"명령 실행"' } }] }),
		JSON.stringify({ type: "GENERIC", status: "DONE", created_at: "2026-12-03T12:00:02Z", content: "Created At: 2026-12-03T21:00:02+09:00\nCompleted At: 2026-12-03T21:00:02+09:00\nhi" }),
		JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T12:00:03Z", tool_calls: [{ name: "send_message", args: { Recipient: '"parent"', Message: '"done"' } }] }),
	].join("\n") + "\n");

	const tracked: TrackedSubagent = { id: "c1", convId, transcript: subFile, status: "running" };
	expect(pollSubagentTranscript(tracked, false)).toEqual({ status: "running", tool: "send_message", intent: undefined });
	expect(pollSubagentTranscript(tracked, true)).toEqual({ status: "done" });

	const errFile = join(dir, "err.jsonl");
	writeFileSync(errFile, `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "ERROR", content: "boom" })}\n`);
	expect(pollSubagentTranscript({ id: "c2", transcript: errFile, status: "running" }, false)).toEqual({ status: "failed" });

	const toolErrFile = join(dir, "tool-err.jsonl");
	writeFileSync(toolErrFile, [
		JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "read_file", args: { Path: '"/missing"' } }] }),
		JSON.stringify({ type: "GENERIC", status: "ERROR", error: "file does not exist", content: "file does not exist" }),
	].join("\n") + "\n");
	expect(pollSubagentTranscript({ id: "c3", transcript: toolErrFile, status: "running" }, false)).toEqual({ status: "running", tool: "read_file", intent: undefined });

	const items = await transcriptItems(subFile);
	expect(items.map(i => i.type)).toEqual(["status", "tool_call", "tool_result", "tool_call"]);
	expect(items[1]).toMatchObject({ tool: "run_command", intent: "명령 실행" });
	expect(items[2]).toMatchObject({ type: "tool_result", text: "hi", is_error: false });
});

test("agy resume omits systemPrompt.append, compact carries tokensBefore without stale refreshUsage, and lastCompactionSummary reads CHECKPOINT", async () => {
	expect(agy.caps.modeInSystem).toBe(true);
	const file = join(homedir(), ".gemini", "antigravity-cli", "brain", "s-1", ".system_generated", "logs", "transcript.jsonl");
	const resumed = start({ resume: file });
	await resumed.until(e => e.type === "session");
	const resumeReq = received(resumed.log).find(m => m.method === "session/resume")!;
	expect(resumeReq.params._meta).toBeUndefined();

	const run = start();
	run.proc.send("work", "prompt");
	await run.until(turnEnds);
	const from = run.events.length;
	run.proc.compact();
	const idx = await run.until(e => e.type === "compaction", from);
	expect(run.events[idx]).toEqual({ type: "compaction", state: "done", tokensBefore: 12000 });
	const afterCompact = run.events.length;
	run.proc.refreshUsage();
	run.proc.refreshSession();
	await run.until(e => e.type === "session", afterCompact);
	expect(run.events.slice(afterCompact).some(e => e.type === "usage")).toBe(false);

	const ref = "cc101ec3-402e-4185-86a9-98d61b526a31";
	const cpFile = join(mkdtempSync(join(tmpdir(), "agy-cp-")), "transcript.jsonl");
	writeFileSync(cpFile, [
		JSON.stringify({ source: "SYSTEM", type: "CHECKPOINT", content: "old summary" }),
		JSON.stringify({ source: "SYSTEM", type: "CHECKPOINT", content: "newest checkpoint summary" }),
	].join("\n") + "\n");
	expect(lastCompactionSummary(ref, cpFile)).toBe("newest checkpoint summary");
});

test("AGY_TOOL_HYGIENE instructs bounding network/stream commands and killing temporary background tasks", () => {
	expect(AGY_TOOL_HYGIENE).toContain("curl --max-time");
	expect(AGY_TOOL_HYGIENE).toContain("manage_task");
});

test("transcriptFinalAnswer detects completed final PLANNER_RESPONSE written after turn start only", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-final-"));
	const file = join(dir, "transcript.jsonl");
	expect(transcriptFinalAnswer(file, 0)).toBeUndefined();
	const prev = `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "old answer" })}\n`;
	writeFileSync(file, prev);
	expect(transcriptFinalAnswer(file, Buffer.byteLength(prev))).toBeUndefined();
	writeFileSync(file, `${prev}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command" }], content: "running" })}\n`);
	expect(transcriptFinalAnswer(file, Buffer.byteLength(prev))).toBeUndefined();
	writeFileSync(file, `${prev}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "RUNNING", content: "streaming" })}\n`);
	expect(transcriptFinalAnswer(file, Buffer.byteLength(prev))).toBeUndefined();
	writeFileSync(file, `${prev}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "done" })}\n{"partial`);
	expect(transcriptFinalAnswer(file, Buffer.byteLength(prev))).toBeUndefined();
	writeFileSync(file, `${prev}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "  final answer  " })}\n`);
	expect(transcriptFinalAnswer(file, Buffer.byteLength(prev))).toBe("final answer");
	const huge = "가".repeat(30_000);
	writeFileSync(file, `${prev}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: huge })}\n`);
	expect(transcriptFinalAnswer(file, Buffer.byteLength(prev))).toBe(huge);
});

test("createFinalGuard postpones while CPU grows, cancels when idle, and force-ends if cancel gets no response", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-guard-"));
	const file = join(dir, "transcript.jsonl");
	writeFileSync(file, `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "go" })}\n`);
	let cancels = 0;
	let forced: string | undefined;
	const cpuSamples = [10, 15, 15.2];
	const guard = createFinalGuard({
		transcriptFile: () => file,
		pid: () => 12345,
		canCheck: () => true,
		syncSubagents: () => {},
		onCancel: () => { cancels++; },
		onForceEnd: text => { forced = text; },
		sampleCpu: async () => cpuSamples.shift(),
		silentMs: () => 60_000,
		cancelGraceMs: () => 10_000,
	});
	guard.beginTurn();
	writeFileSync(file, `${readFileSync(file, "utf8")}${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "완료했어요" })}\n`);
	guard.noteActivity(true);
	await advance(30_000);
	expect(cancels).toBe(0);
	await advance(30_000);
	expect(cancels).toBe(0);
	await advance(30_000);
	expect(cancels).toBe(1);
	expect(guard.isRecovering()).toBe(true);
	expect(forced).toBeUndefined();
	await advance(10_000);
	expect(forced).toBe("완료했어요");
	expect(guard.isRecovering()).toBe(false);
});

test("agy early final-answer guard recovers lingering turn via session/cancel, force-recovers stubborn process, and skips subagent/schedule waits", async () => {
	const mkTranscript = (id: string) => {
		const file = join(process.env.DOTZ_DIR!, "runtime", "agy", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl");
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "prev" })}\n`);
		return file;
	};

	const t1 = mkTranscript("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1");
	const run1 = start({ resume: t1, model: "google/gemini-4-neon:low" }, { FAKE_AGY_TRANSCRIPT: t1, DOTZ_AGY_FINAL_IDLE_MS: "50", DOTZ_AGY_FINAL_CANCEL_MS: "50" });
	run1.proc.send("final-hang", "prompt");
	run1.proc.send("next", "followUp");
	const u1 = await run1.until(e => e.type === "user");
	await run1.until(e => e.type === "alive", u1 + 1);
	await advance(60);
	const end1 = await run1.until(turnEnds);
	expect(run1.events.slice(0, end1).some(e => e.type === "assistant" && e.stop === "stop" && e.text === "최종 답변 완료")).toBe(true);
	expect(run1.events.slice(0, end1).some(e => e.type === "assistant" && e.stop === "aborted")).toBe(false);
	await run1.until(e => e.type === "assistant" && e.stop === "stop" && e.text === "echo: next", end1);

	const t2 = mkTranscript("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2");
	const run2 = start({ resume: t2, model: "google/gemini-4-neon:low" }, { FAKE_AGY_TRANSCRIPT: t2, DOTZ_AGY_FINAL_IDLE_MS: "50", DOTZ_AGY_FINAL_CANCEL_MS: "50" });
	run2.proc.send("final-hang-stubborn", "prompt");
	const u2 = await run2.until(e => e.type === "user");
	await run2.until(e => e.type === "alive", u2 + 1);
	await advance(60);
	await advance(60);
	const end2 = await run2.until(turnEnds);
	expect(run2.events.slice(0, end2).some(e => e.type === "assistant" && e.stop === "stop" && e.text === "최종 답변 완료")).toBe(true);
	await run2.proc.exited;

	const t3 = mkTranscript("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3");
	const run3 = start({ resume: t3, model: "google/gemini-4-neon:low" }, { FAKE_AGY_TRANSCRIPT: t3, DOTZ_AGY_FINAL_IDLE_MS: "50", DOTZ_AGY_FINAL_CANCEL_MS: "50" });
	run3.proc.send("final-hang-subagent", "prompt");
	const s3 = await run3.until(e => e.type === "subagent" && e.update.status === "running");
	await run3.until(e => e.type === "alive", s3 + 1);
	await advance(200);
	expect(run3.events.some(turnEnds)).toBe(false);

	const t4 = mkTranscript("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa4");
	const run4 = start({ resume: t4, model: "google/gemini-4-neon:low" }, { FAKE_AGY_TRANSCRIPT: t4, DOTZ_AGY_FINAL_IDLE_MS: "50", DOTZ_AGY_FINAL_CANCEL_MS: "50" });
	run4.proc.send("final-hang-schedule", "prompt");
	const s4 = await run4.until(e => e.type === "activity" && e.row.type === "tool_result" && e.row.tool === "schedule");
	await run4.until(e => e.type === "alive", s4 + 1);
	await advance(200);
	expect(run4.events.some(turnEnds)).toBe(false);
});

test("AgyUpdates drops Stop-hook superseded drafts instead of concatenating them into the final answer, while preserving pre-tool text and multi-chunk replies", async () => {
	const u1 = new AgyUpdates();
	const evs1: AgentEvent[] = [];
	u1.startTurn(evs1, "q");
	evs1.push(...u1.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "1차 초안 앞부분" } }));
	evs1.push(...u1.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " 뒷부분" } }));
	evs1.push(...u1.update({ sessionUpdate: "usage_update", used: 1000, size: 1048576 }));
	evs1.push(...u1.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } }));
	evs1.push(...u1.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\n2차 수정본" } }));
	evs1.push(...u1.update({ sessionUpdate: "usage_update", used: 1200, size: 1048576 }));
	evs1.push(...u1.endTurn({ stopReason: "end_turn" }));
	expect(evs1.filter(e => e.type === "assistant")).toEqual([{ type: "assistant", text: "2차 수정본", stop: "stop" }]);
	expect(evs1.filter(e => e.type === "activity" && e.row.type === "text").map(e => (e.type === "activity" ? e.row.text : ""))).toEqual(["1차 초안 앞부분 뒷부분", "2차 수정본"]);

	const u2 = new AgyUpdates();
	const evs2: AgentEvent[] = [];
	u2.startTurn(evs2, "q");
	evs2.push(...u2.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t1" } }));
	evs2.push(...u2.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "차단된 초안" } }));
	evs2.push(...u2.update({ sessionUpdate: "usage_update", used: 1000, size: 1048576 }));
	evs2.push(...u2.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t2" } }));
	evs2.push(...u2.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\n재작성 답" } }));
	evs2.push(...u2.update({ sessionUpdate: "usage_update", used: 1300, size: 1048576 }));
	evs2.push(...u2.endTurn({ stopReason: "end_turn" }));
	expect(evs2.filter(e => e.type === "assistant")).toEqual([{ type: "assistant", text: "재작성 답", stop: "stop" }]);
	expect(evs2.filter(e => e.type === "activity" && (e.row.type === "thinking" || e.row.type === "text")).map(e => (e.type === "activity" ? `${e.row.type}:${e.row.text}` : ""))).toEqual(["thinking:t1", "text:차단된 초안", "thinking:t2", "text:재작성 답"]);

	const u3 = new AgyUpdates();
	const evs3: AgentEvent[] = [];
	u3.startTurn(evs3, "q");
	evs3.push(...u3.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "차단된 완료 보고" } }));
	evs3.push(...u3.update({ sessionUpdate: "usage_update", used: 1000, size: 1048576 }));
	evs3.push(...u3.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "파일 수정 필요" } }));
	evs3.push(...u3.update({ sessionUpdate: "tool_call", toolCallId: "e1", name: "edit_file", rawInput: { Path: "/tmp/a.ts" } }));
	evs3.push(...u3.update({ sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed", rawOutput: "ok" }));
	evs3.push(...u3.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "수정 후 최종 보고" } }));
	evs3.push(...u3.update({ sessionUpdate: "usage_update", used: 1400, size: 1048576 }));
	evs3.push(...u3.endTurn({ stopReason: "end_turn" }));
	expect(evs3.filter(e => e.type === "assistant")).toEqual([{ type: "assistant", text: "수정 후 최종 보고", stop: "stop" }]);

	const u4 = new AgyUpdates();
	const evs4: AgentEvent[] = [];
	u4.startTurn(evs4, "q");
	evs4.push(...u4.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "확인할게요." } }));
	evs4.push(...u4.update({ sessionUpdate: "usage_update", used: 900, size: 1048576 }));
	evs4.push(...u4.update({ sessionUpdate: "tool_call", toolCallId: "c1", name: "run_command", rawInput: { CommandLine: "echo hi" } }));
	evs4.push(...u4.update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: "hi" }));
	evs4.push(...u4.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\n끝났어요." } }));
	evs4.push(...u4.update({ sessionUpdate: "usage_update", used: 1000, size: 1048576 }));
	evs4.push(...u4.endTurn({ stopReason: "end_turn" }));
	expect(evs4.filter(e => e.type === "assistant")).toEqual([
		{ type: "assistant", text: "확인할게요.", stop: "other" },
		{ type: "assistant", text: "끝났어요.", stop: "stop" },
	]);

	const u5 = new AgyUpdates();
	u5.startTurn([], "q");
	u5.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "정상 응답" } });
	u5.update({ sessionUpdate: "usage_update", used: 800, size: 1048576 });
	u5.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } });
	expect(u5.endTurn({ stopReason: "end_turn" }).filter(e => e.type === "assistant")).toEqual([{ type: "assistant", text: "정상 응답", stop: "stop" }]);

	const run = start();
	run.proc.send("stop-retry", "prompt");
	const end = await run.until(turnEnds);
	expect(run.events.slice(0, end).filter(e => e.type === "assistant")).toEqual([{ type: "assistant", text: "수정된 최종 답변", stop: "stop" }]);

	const u6 = new AgyUpdates();
	const evs6: AgentEvent[] = [];
	u6.startTurn(evs6, "q");
	evs6.push(...u6.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "배포와 검증 완료했어요." } }));
	evs6.push(...u6.update({ sessionUpdate: "usage_update", used: 1000, size: 1048576 }));
	evs6.push(...u6.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "남은 백그라운드 작업 대기" } }));
	evs6.push(...u6.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[later]" } }));
	evs6.push(...u6.update({ sessionUpdate: "usage_update", used: 1100, size: 1048576 }));
	evs6.push(...u6.endTurn({ stopReason: "end_turn" }));
	expect(evs6.filter(e => e.type === "assistant")).toEqual([{ type: "assistant", text: "배포와 검증 완료했어요.\n\n[later]", stop: "stop" }]);

	const u7 = new AgyUpdates();
	const evs7: AgentEvent[] = [];
	u7.startTurn(evs7, "q");
	evs7.push(...u7.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "배포와 검증 완료했어요." } }));
	evs7.push(...u7.update({ sessionUpdate: "usage_update", used: 1000, size: 1048576 }));
	evs7.push(...u7.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "끝" } }));
	evs7.push(...u7.endTurn({ stopReason: "end_turn" }));
	expect(evs7.filter(e => e.type === "assistant")).toEqual([{ type: "assistant", text: "배포와 검증 완료했어요.", stop: "stop" }]);
});

test("scanParentTranscript marks pre-stop subagents aborted, ignores shell stdout echoes, and AgyUpdates never revives settled subagents on late tool_call_update", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-sub-stop-"));
	const parentFile = join(dir, "parent.jsonl");
	const oldDone = "11111111-1111-1111-1111-111111111111";
	const killed = "22222222-2222-2222-2222-222222222222";
	const echoFake = "33333333-3333-3333-3333-333333333333";
	const afterStop = "44444444-4444-4444-4444-444444444444";
	writeFileSync(parentFile, [
		JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created At: t1\nCompleted At: t2\nCreated the following subagent:\n{"conversationId":"${oldDone}","logAbsoluteUri":"file:///tmp/s1.jsonl"}` }),
		JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] sender=${oldDone} content=done` }),
		JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created the following subagent:\n{"conversationId":"${killed}","logAbsoluteUri":"file:///tmp/s2.jsonl"}` }),
		JSON.stringify({ type: "GENERIC", status: "DONE", content: `Command exited with code 0\n=== line 1 ===\nCreated the following subagent:\n{"conversationId":"${echoFake}"}` }),
		JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=system content=[Notice] All your subagents and background tasks have been stopped due to user force cancellation." }),
		JSON.stringify({ type: "GENERIC", status: "DONE", content: `Created At: t3\nCreated the following subagent:\n{"conversationId":"${afterStop}","logAbsoluteUri":"file:///tmp/s4.jsonl"}` }),
	].join("\n") + "\n");

	const scanned = scanParentTranscript(parentFile)!;
	expect(scanned.created.map(c => c.convId)).toEqual([oldDone, killed, afterStop]);
	expect(scanned.replied.has(oldDone)).toBe(true);
	expect(scanned.aborted.has(killed)).toBe(true);
	expect(scanned.aborted.has(oldDone)).toBe(false);
	expect(scanned.aborted.has(afterStop)).toBe(false);

	const u = new AgyUpdates();
	u.startTurn([], "work");
	u.update({ sessionUpdate: "tool_call", toolCallId: "sub-late", name: "invoke_subagent", rawInput: { TypeName: "self", Role: "Worker" } });
	expect(u.isToolOpen("sub-late")).toBe(true);
	u.subagents.get("sub-late")!.status = "done";
	const late = u.update({ sessionUpdate: "tool_call_update", toolCallId: "sub-late", status: "completed", content: [], rawOutput: `Created the following subagent:\n{"conversationId":"${afterStop}","logAbsoluteUri":"file:///tmp/s4.jsonl"}` });
	expect(u.isToolOpen("sub-late")).toBe(false);
	expect(late.some(e => e.type === "subagent" && e.update.status === "running")).toBe(false);
});

test("early queued steers on a fresh agy process receive [dotz-steer] exactly once when flushed", async () => {
	const run = start();
	markSteers(run.proc, "deadbeef12345678");
	run.proc.send("first prompt", "prompt");
	run.proc.send("early steer", "steer");
	await run.until(e => e.type === "turn_end");
	const entries = readFileSync(run.log, "utf8").trim().split("\n").map(l => JSON.parse(l) as { method?: string; params?: { prompt?: { text?: string }[] } });
	const sent = entries.filter(e => e.method === "session/prompt").map(e => e.params?.prompt?.[0]?.text ?? "").join("\n");
	const marks = sent.match(/\[dotz-steer:deadbeef12345678\]/g) ?? [];
	expect(marks).toHaveLength(1);
});

test("async image steer holds turn_end until compression finishes and never leaks after abort", async () => {
	const makeLargePng = (width: number, height: number): Buffer => {
		const crcTable = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			crcTable[n] = c >>> 0;
		}
		const chunk = (type: string, data: Buffer) => {
			const len = Buffer.alloc(4);
			len.writeUInt32BE(data.length, 0);
			const body = Buffer.concat([Buffer.from(type), data]);
			let c = 0xffffffff;
			for (let i = 0; i < body.length; i++) c = crcTable[(c ^ body[i]!) & 0xff]! ^ (c >>> 8);
			const crc = Buffer.alloc(4);
			crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
			return Buffer.concat([len, body, crc]);
		};
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(width, 0);
		ihdr.writeUInt32BE(height, 4);
		ihdr[8] = 8;
		ihdr[9] = 2;
		const stride = 1 + width * 3;
		const raw = Buffer.alloc(height * stride);
		for (let y = 0; y < height; y++) {
			const off = y * stride;
			for (let x = 0; x < width; x++) {
				raw[off + 1 + x * 3] = (x * 17 + y * 31) & 255;
				raw[off + 2 + x * 3] = (x * 13 ^ y * 29) & 255;
				raw[off + 3 + x * 3] = (x * 7 + y * 11) & 255;
			}
		}
		return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
	};

	const bigPng = join(mkdtempSync(join(tmpdir(), "agy-img-race-")), "big.png");
	writeFileSync(bigPng, makeLargePng(2400, 1400));

	// Case 1: active hang prompt + async image steer + immediate abort must never leak the aborted steer or emit double turn_end.
	const r1 = start();
	await r1.until(e => e.type === "session");
	r1.proc.send("hang", "prompt");
	await r1.until(e => e.type === "turn_start");
	r1.proc.send(`steer-abort\n[attachment] big.png (image/png) ${bigPng}`, "steer");
	r1.proc.abort();
	const end1 = await r1.until(e => e.type === "turn_end");
	r1.proc.send("after-abort", "prompt");
	await r1.until(e => e.type === "turn_end", end1 + 1);
	const sent1 = received(r1.log).filter(m => m.method === "session/prompt").map(m => m.params?.prompt?.[0]?.text ?? "");
	expect(sent1).toEqual(["hang", "after-abort"]);
	expect(r1.events.filter(e => e.type === "turn_start")).toHaveLength(2);
	expect(r1.events.filter(e => e.type === "turn_end")).toHaveLength(2);
	expect(r1.events.slice(0, end1 + 1).some(e => e.type === "assistant" && e.stop === "aborted")).toBe(true);

	// Case 2: fast prompt completes while async image steer is compressing -> single turn_start / single turn_end, FIFO preserved.
	const r2 = start();
	await r2.until(e => e.type === "session");
	r2.proc.send("quick", "prompt");
	r2.proc.send(`steer-late\n[attachment] big.png (image/png) ${bigPng}`, "steer");
	const end2 = await r2.until(e => e.type === "turn_end");
	r2.proc.send("after-late", "prompt");
	await r2.until(e => e.type === "turn_end", end2 + 1);
	const prompts2 = received(r2.log).filter(m => m.method === "session/prompt").map(m => m.params?.prompt);
	expect(prompts2.map(p => p[0]?.text)).toEqual(["quick", `steer-late\n[attachment] big.png (image/png) ${bigPng}`, "after-late"]);
	expect(prompts2[1]?.[1]?.mimeType).toBe("image/webp");
	expect(r2.events.filter(e => e.type === "turn_start")).toHaveLength(2);
	expect(r2.events.filter(e => e.type === "turn_end")).toHaveLength(2);

	const tooLongPath = join(tmpdir(), `${"x".repeat(300)}.png`);
	const nullBytePath = "/tmp/bad\0name.png";
	const r3 = start();
	await r3.until(e => e.type === "session");
	r3.proc.send(`bad-path\n[attachment] long.png (image/png) ${tooLongPath}`, "prompt");
	const end3a = await r3.until(e => e.type === "turn_end");
	r3.proc.send(`null-path\n[attachment] null.png (image/png) ${nullBytePath}`, "prompt");
	const end3b = await r3.until(e => e.type === "turn_end", end3a + 1);
	r3.proc.send("after-bad-path", "prompt");
	await r3.until(e => e.type === "turn_end", end3b + 1);
	const sent3 = received(r3.log).filter(m => m.method === "session/prompt").map(m => m.params?.prompt?.[0]?.text ?? "");
	expect(sent3).toEqual([
		`bad-path\n[attachment] long.png (image/png) ${tooLongPath}`,
		`null-path\n[attachment] null.png (image/png) ${nullBytePath}`,
		"after-bad-path",
	]);
	expect(r3.events.filter(e => e.type === "turn_end")).toHaveLength(3);

	const r4 = start();
	await r4.until(e => e.type === "session");
	r4.proc.send(`abort-prep\n[attachment] big.png (image/png) ${bigPng}`, "prompt");
	r4.proc.abort();
	r4.proc.send("after-abort-immediate", "prompt");
	const end4a = await r4.until(e => e.type === "turn_end");
	await r4.until(e => e.type === "turn_end", end4a + 1);
	const sent4 = received(r4.log).filter(m => m.method === "session/prompt").map(m => m.params?.prompt?.[0]?.text ?? "");
	expect(sent4).toEqual(["after-abort-immediate"]);
	expect(r4.events.slice(0, end4a + 1).some(e => e.type === "assistant" && e.stop === "aborted")).toBe(true);
	expect(r4.events.slice(end4a + 1).some(e => e.type === "assistant" && e.stop === "stop" && e.text === "echo: after-abort-immediate")).toBe(true);
});
