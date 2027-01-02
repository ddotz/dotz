#!/usr/bin/env bun
// A stand-in for `agy acp` (agy.test.ts): the initialize answer agy 1.5.20 gave without a login, then a scripted session per
// prompt text. Its argv (method "argv") and every message it receives are appended to FAKE_AGY_LOG as one JSON line each. FAKE_AGY_AUTH=0 answers session/new as
// a signed-out agy does. Prompt scripts: "work" (thought, text, a tool call behind a permission ask, plan, usage, final text),
// "hang" (runs until session/cancel), "tools" (starts the MCP server session/new named and answers with its tools/list).
import { appendFileSync } from "node:fs";

if (process.argv.includes("--version")) {
	console.log("1.5.20");
	process.exit(0);
}

type Msg = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: any; result?: any; error?: any };
const send = (m: Omit<Msg, "jsonrpc">) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const update = (u: Record<string, unknown>) => send({ method: "session/update", params: { sessionId: "s-1", update: u } });
const chunk = (sessionUpdate: string, text: string) => update({ sessionUpdate, content: { type: "text", text } });
const log = (m: Msg) => process.env.FAKE_AGY_LOG && appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(m)}\n`);

log({ jsonrpc: "2.0", method: "argv", params: { argv: process.argv.slice(2) } });

let mcp: { command: string; args: string[]; env: { name: string; value: string }[] } | undefined;
let seq = 1000;
const answers = new Map<number, (m: Msg) => void>();
const ask = (method: string, params: unknown) =>
	new Promise<Msg>(resolve => {
		const id = ++seq;
		answers.set(id, resolve);
		send({ id, method, params });
	});
let hanging: number | string | undefined;
let stubborn = false;
let asyncOpen: number | string | undefined;
let preSteerOpen: { id: number | string; mode: "rpc" | "transcript" } | undefined;
let asyncTimer: Timer | undefined;
let asyncSubCount = 0;
const appendTranscript = (step: Record<string, unknown>) => process.env.FAKE_AGY_TRANSCRIPT && appendFileSync(process.env.FAKE_AGY_TRANSCRIPT, `${JSON.stringify(step)}\n`);

async function mcpTools(): Promise<string> {
	if (!mcp) return "no mcp server";
	const env = { ...process.env, ...Object.fromEntries(mcp.env.map(e => [e.name, e.value])) };
	const p = Bun.spawn([mcp.command, ...mcp.args], { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
	p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agy", version: "0" } } })}\n`);
	p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
	await p.stdin.flush();
	let buf = "";
	const reader = p.stdout.getReader();
	while (buf.split("\n").length < 3) {
		const { value, done } = await reader.read();
		if (done) break;
		buf += new TextDecoder().decode(value);
	}
	p.kill();
	const list = JSON.parse(buf.trim().split("\n")[1]);
	return list.result.tools.map((t: { name: string }) => t.name).join(",");
}

async function prompt(m: Msg): Promise<void> {
	const text: string = m.params.prompt[0].text;
	if (text === "hang") return void (hanging = m.id);
	if (text === "final-hang" || text === "final-hang-stubborn") {
		appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "최종 답변 완료" });
		chunk("agent_message_chunk", "최종 답변 완료");
		update({ sessionUpdate: "usage_update", used: 1000, size: 1048576 });
		hanging = m.id;
		stubborn = text === "final-hang-stubborn";
		return;
	}
	if (text === "stop-retry") {
		chunk("agent_thought_chunk", "first plan");
		chunk("agent_message_chunk", "초안 답변");
		update({ sessionUpdate: "usage_update", used: 9600, size: 1048576 });
		chunk("agent_message_chunk", "\n\n수정된 최종 답변");
		update({ sessionUpdate: "usage_update", used: 10100, size: 1048576 });
		return send({ id: m.id, result: { stopReason: "end_turn" } });
	}
	if (text === "pre-steer-answer-rpc" || text === "pre-steer-answer-transcript") {
		const mode = text === "pre-steer-answer-rpc" ? "rpc" : "transcript";
		const answer = "영상 파이프라인 개편안\n\n결정: 어느 방향으로 잡을까요?\n1) 2.5D 합성\n2) 하이브리드";
		chunk("agent_message_chunk", answer);
		appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: answer });
		update({ sessionUpdate: "usage_update", used: 1800, size: 1048576 });
		preSteerOpen = { id: m.id!, mode };
		return;
	}
	if (preSteerOpen !== undefined && text !== "/compact") {
		const prev = preSteerOpen;
		preSteerOpen = undefined;
		appendTranscript({ source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
		if (prev.mode === "rpc") send({ id: prev.id, result: { stopReason: "end_turn" } });
		chunk("agent_thought_chunk", "steered honeymoon ratings request");
		update({ sessionUpdate: "tool_call", toolCallId: "sub-s1", name: "invoke_subagent", rawInput: { TypeName: "self", Role: "Maldives Ratings A" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sub-s1", status: "completed", rawOutput: JSON.stringify({ conversationId: "55555555-5555-5555-5555-555555555551" }) });
		update({ sessionUpdate: "tool_call", toolCallId: "sub-s2", name: "invoke_subagent", rawInput: { TypeName: "self", Role: "Maldives Ratings B" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sub-s2", status: "completed", rawOutput: JSON.stringify({ conversationId: "55555555-5555-5555-5555-555555555552" }) });
		const interim = "14곳 리조트 평점을 병렬로 수집해 반영한 뒤 정리해 드릴게요.\n[later]";
		appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: interim });
		chunk("agent_message_chunk", interim);
		update({ sessionUpdate: "usage_update", used: 2400, size: 1048576 });
		asyncOpen = m.id;
		const delay = Number(process.env.FAKE_AGY_SUB_DONE_MS ?? "120");
		clearTimeout(asyncTimer);
		asyncTimer = setTimeout(() => {
			appendTranscript({ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=55555555-5555-5555-5555-555555555551 content=batch A done" });
			appendTranscript({ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=55555555-5555-5555-5555-555555555552 content=batch B done" });
			const finalReply = "몰디브 14곳 평점순 반영 완료 [space:space-3]";
			appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: finalReply });
			chunk("agent_message_chunk", finalReply);
			update({ sessionUpdate: "usage_update", used: 3000, size: 1048576 });
			const id = asyncOpen;
			asyncOpen = undefined;
			if (prev.mode === "transcript") send({ id: prev.id, result: { stopReason: "end_turn" } });
			if (id !== undefined) send({ id, result: { stopReason: "end_turn" } });
		}, delay);
		return;
	}
	if (text === "async-sub" || text === "async-sub-two") {
		const two = text === "async-sub-two";
		asyncSubCount = two ? 2 : 1;
		update({ sessionUpdate: "tool_call", toolCallId: "sub-a1", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "비동기 조사" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sub-a1", status: "completed", rawOutput: JSON.stringify({ conversationId: "44444444-4444-4444-4444-444444444441" }) });
		if (two) {
			update({ sessionUpdate: "tool_call", toolCallId: "sub-a2", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "보조 점검" } });
			update({ sessionUpdate: "tool_call_update", toolCallId: "sub-a2", status: "completed", rawOutput: JSON.stringify({ conversationId: "44444444-4444-4444-4444-444444444442" }) });
		}
		appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "[later]" });
		chunk("agent_message_chunk", "[later]");
		update({ sessionUpdate: "usage_update", used: 2000, size: 1048576 });
		asyncOpen = m.id;
		const delay = Number(process.env.FAKE_AGY_SUB_DONE_MS ?? "0");
		if (delay > 0) {
			clearTimeout(asyncTimer);
			if (process.env.FAKE_AGY_SUB_IDLE_TOOL === "1") {
				setTimeout(() => {
					update({ sessionUpdate: "tool_call", toolCallId: "44444444-4444-4444-4444-444444444441:call_idle_1", name: "run_command", rawInput: { CommandLine: "git push", toolSummary: "원격 푸시" } });
					update({ sessionUpdate: "tool_call_update", toolCallId: "44444444-4444-4444-4444-444444444441:call_idle_1", status: "completed", rawOutput: "pushed" });
				}, Math.max(10, Math.floor(delay / 3)));
			}
			asyncTimer = setTimeout(() => {
				if (two) {
					appendTranscript({ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=44444444-4444-4444-4444-444444444441 content=sub1 done" });
					appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "1번 서브에이전트 결과 완료" });
					chunk("agent_message_chunk", "1번 서브에이전트 결과 완료");
					update({ sessionUpdate: "usage_update", used: 2400, size: 1048576 });
					setTimeout(() => {
						appendTranscript({ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=44444444-4444-4444-4444-444444444442 content=sub2 done" });
						appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "2번 서브에이전트 결과 완료" });
						chunk("agent_message_chunk", "2번 서브에이전트 결과 완료");
						update({ sessionUpdate: "usage_update", used: 2800, size: 1048576 });
						const id = asyncOpen;
						asyncOpen = undefined;
						asyncSubCount = 0;
						if (id !== undefined) send({ id, result: { stopReason: "end_turn" } });
					}, delay);
					return;
				}
				appendTranscript({ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=44444444-4444-4444-4444-444444444441 content=sub1 done" });
				appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "서브에이전트 결과 완료" });
				chunk("agent_message_chunk", "서브에이전트 결과 완료");
				update({ sessionUpdate: "usage_update", used: 2500, size: 1048576 });
				const id = asyncOpen;
				asyncOpen = undefined;
				asyncSubCount = 0;
				if (id !== undefined) send({ id, result: { stopReason: "end_turn" } });
			}, delay);
		}
		return;
	}
	if (asyncOpen !== undefined && text !== "/compact") {
		const prev = asyncOpen;
		asyncOpen = m.id;
		send({ id: prev, result: { stopReason: "end_turn" } });
		if (text === "interleaved-sub-tool") {
			const reply = "리뷰 프롬프트 본문 전체";
			chunk("agent_message_chunk", "리뷰 프롬프트 ");
			update({ sessionUpdate: "tool_call", toolCallId: "44444444-4444-4444-4444-444444444441:call_999", name: "run_command", rawInput: { CommandLine: "git push", toolSummary: "수정 커밋 푸시" } });
			update({ sessionUpdate: "tool_call_update", toolCallId: "44444444-4444-4444-4444-444444444441:call_999", status: "completed", rawOutput: "pushed" });
			chunk("agent_message_chunk", "본문 전체");
			appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: reply });
			update({ sessionUpdate: "usage_update", used: 2200, size: 1048576 });
			return;
		}
		if (text === "interleaved-wake-race" || text === "interleaved-wake-race-msg") {
			clearTimeout(asyncTimer);
			const reply = "리뷰 프롬프트 완료";
			appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: reply });
			chunk("agent_message_chunk", reply);
			update({ sessionUpdate: "usage_update", used: 2200, size: 1048576 });
			setTimeout(() => {
				appendTranscript({ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=44444444-4444-4444-4444-444444444441 content=sub1 done" });
				if (text === "interleaved-wake-race") chunk("agent_thought_chunk", "서브에이전트 결과 정리");
				appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "카드 버그 수정 완료" });
				chunk("agent_message_chunk", "카드 버그 수정 완료");
				update({ sessionUpdate: "usage_update", used: 2600, size: 1048576 });
				const id = asyncOpen;
				asyncOpen = undefined;
				asyncSubCount = 0;
				if (id !== undefined) send({ id, result: { stopReason: "end_turn" } });
			}, 30);
			return;
		}
		if (text === "interleaved-stop-retry") {
			appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "차단된 초안" });
			chunk("agent_message_chunk", "차단된 초안");
			update({ sessionUpdate: "usage_update", used: 2200, size: 1048576 });
			appendTranscript({ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\nStop hook blocked termination: 형식 확인 필요" });
			chunk("agent_thought_chunk", "재작성");
			appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "통과된 최종 답" });
			chunk("agent_message_chunk", "통과된 최종 답");
			update({ sessionUpdate: "usage_update", used: 2400, size: 1048576 });
			return;
		}
		const reply = `interleaved: ${text}`;
		appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: reply });
		chunk("agent_message_chunk", reply);
		update({ sessionUpdate: "usage_update", used: 2200, size: 1048576 });
		if (asyncSubCount === 0) {
			asyncOpen = undefined;
			send({ id: m.id, result: { stopReason: "end_turn" } });
		}
		return;
	}
	if (text === "bg-wake-race") {
		update({ sessionUpdate: "tool_call", toolCallId: "cmd-bg-1", name: "run_command", rawInput: { CommandLine: "sleep 30" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "cmd-bg-1", status: "completed", rawOutput: "Tool is running as a background task with task id: bg/task-99" });
		appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "배포와 검증 완료했어요." });
		chunk("agent_message_chunk", "배포와 검증 완료했어요.");
		update({ sessionUpdate: "usage_update", used: 1800, size: 1048576 });
		setTimeout(() => {
			appendTranscript({ source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=bg/task-99 content=done" });
			chunk("agent_thought_chunk", "후속 백그라운드 작업 대기");
			appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "[later]" });
			chunk("agent_message_chunk", "[later]");
			update({ sessionUpdate: "usage_update", used: 2000, size: 1048576 });
			send({ id: m.id, result: { stopReason: "end_turn" } });
		}, 20);
		return;
	}
	if (text === "final-hang-subagent") {
		update({ sessionUpdate: "tool_call", toolCallId: "sub-h1", name: "invoke_subagent", rawInput: { TypeName: "research", Role: "대기 조사" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sub-h1", status: "completed", rawOutput: JSON.stringify({ conversationId: "33333333-3333-3333-3333-333333333333" }) });
		appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "서브에이전트 대기 중" });
		chunk("agent_message_chunk", "서브에이전트 대기 중");
		hanging = m.id;
		stubborn = false;
		return;
	}
	if (text === "final-hang-schedule") {
		update({ sessionUpdate: "tool_call", toolCallId: "sch-h1", name: "schedule", rawInput: { DurationSeconds: 60, Prompt: "check" } });
		update({ sessionUpdate: "tool_call_update", toolCallId: "sch-h1", status: "completed", rawOutput: "scheduled" });
		appendTranscript({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "타이머 대기 중" });
		chunk("agent_message_chunk", "타이머 대기 중");
		hanging = m.id;
		stubborn = false;
		return;
	}
	if (text === "work") {
		chunk("agent_thought_chunk", "thinking it over");
		chunk("agent_message_chunk", "looking");
		update({ sessionUpdate: "tool_call", toolCallId: "t1", name: "run_command", title: "ls", kind: "execute", status: "in_progress", rawInput: { CommandLine: "ls", toolSummary: "파일 목록 보기" } });
		const permission = await ask("session/request_permission", { sessionId: "s-1", toolCall: { toolCallId: "t1" }, options: [{ optionId: "no", kind: "reject_once", name: "Reject" }, { optionId: "yes", kind: "allow_once", name: "Allow" }] });
		log({ jsonrpc: "2.0", method: "permission-answer", params: permission.result });
		update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "a\nb" } }] });
		update({ sessionUpdate: "plan", entries: [{ content: "look", status: "completed" }, { content: "report", status: "pending" }] });
		update({ sessionUpdate: "usage_update", used: 12000, size: 1000000 });
		chunk("agent_message_chunk", "done");
	} else if (text === "tools") chunk("agent_message_chunk", await mcpTools());
	else if (text !== "/compact") chunk("agent_message_chunk", `echo: ${text}`);
	send({ id: m.id, result: { stopReason: "end_turn" } });
}

function handle(m: Msg): void {
	log(m);
	if (m.id !== undefined && !m.method) return answers.get(Number(m.id))?.(m);
	switch (m.method) {
		case "initialize":
			return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: true }, sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} }, _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } }, agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" }, authMethods: [{ id: "oauth-personal", name: "Log in with Google" }] } });
		case "session/new":
		case "session/resume":
			if (process.env.FAKE_AGY_AUTH === "0") return send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
			mcp = m.params.mcpServers?.[0];
			return send({ id: m.id, result: { ...(m.method === "session/new" ? { sessionId: "s-1" } : {}), models: { currentModelId: "gemini-4-neon-low", availableModels: [{ modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" }, { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }] } } });
		case "session/set_model":
			return send({ id: m.id, result: {} });
		case "session/prompt":
			return void prompt(m);
		case "session/cancel":
			if (hanging !== undefined && !stubborn) {
				send({ id: hanging, result: { stopReason: "cancelled" } });
				hanging = undefined;
			}
			if (asyncOpen !== undefined) {
				clearTimeout(asyncTimer);
				send({ id: asyncOpen, result: { stopReason: "cancelled" } });
				asyncOpen = undefined;
				asyncSubCount = 0;
			}
			return;
	}
	if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: "Method not found" } });
}

let buffer = "";
for await (const c of Bun.stdin.stream()) {
	buffer += new TextDecoder().decode(c);
	for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
		const line = buffer.slice(0, nl);
		buffer = buffer.slice(nl + 1);
		if (line.trim()) handle(JSON.parse(line));
	}
}
