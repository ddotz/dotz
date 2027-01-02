import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastEventId, onBroadcast, onStateBroadcast, replayAfter, sseResponse } from "./events.ts";
import { createOrchEvents } from "./orch-events.ts";
import { createOrchState } from "./orch-state.ts";
import { createPromptSync } from "./orchestrator-parts.ts";
import { AgyUpdates } from "./runtime/agy-updates.ts";
import { ClaudeFrames, claude } from "./runtime/claude.ts";
import { omo } from "./runtime/omo.ts";
import { eventsFromFrame, type Frame } from "./runtime/omp.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import type { AgentEvent, AgentProcess } from "./runtime/types.ts";
import { createStateProjection, type StateSlice } from "./state-projection.ts";
import { createStreamDelta, streamDelta, type StreamFrame } from "./stream-delta.ts";

const patchable = Bun as unknown as { spawn: unknown };
const tmpDirs: string[] = [];

afterEach(() => {
	streamDelta.clearAll();
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("omp adapter emits text_delta from message_update before message_end and turn_end", () => {
	const workers = new Map<string, string>();
	const frames: Frame[] = [
		{ type: "agent_start" },
		{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "안녕" } },
		{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "하세요" } },
		{ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "skip" } },
		{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "안녕하세요" }], stopReason: "stop" } },
		{ type: "agent_end" },
	];
	const all = frames.flatMap(f => eventsFromFrame(f, workers));
	const deltas = all.filter((e): e is Extract<AgentEvent, { type: "text_delta" }> => e.type === "text_delta");
	expect(deltas.map(d => d.delta)).toEqual(["안녕", "하세요"]);
	const firstDeltaIdx = all.findIndex(e => e.type === "text_delta");
	const assistantIdx = all.findIndex(e => e.type === "assistant");
	const turnEndIdx = all.findIndex(e => e.type === "turn_end");
	expect(firstDeltaIdx).toBeGreaterThan(-1);
	expect(firstDeltaIdx).toBeLessThan(assistantIdx);
	expect(assistantIdx).toBeLessThan(turnEndIdx);
});

test("omo adapter inherits OmpProcess message_update text_delta streaming before turn_end", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-omo-stream-"));
	tmpDirs.push(dir);
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const realSpawn = Bun.spawn;
	patchable.spawn = () => ({
		pid: 9911,
		stdout: new ReadableStream<Uint8Array>({ start: c => void (ctrl = c) }),
		stderr: new ReadableStream<Uint8Array>({ start() {} }),
		stdin: { write: () => 0, flush: () => 0 },
		exited: Promise.withResolvers<number>().promise,
		kill() {},
	});
	let proc: AgentProcess;
	try {
		proc = omo.start({ role: "orchestrator", cwd: dir, model: "anthropic/claude-sonnet-4", env: { DOTZ_DIR: dir } });
	} finally {
		patchable.spawn = realSpawn;
	}
	const seen: AgentEvent[] = [];
	const done = (async () => {
		for await (const ev of proc.events) seen.push(ev);
	})();
	const enc = new TextEncoder();
	const send = (f: Record<string, unknown>) => ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`));
	send({ type: "agent_start" });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "실시간 " } });
	send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "토큰" } });
	send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "실시간 토큰" }], stopReason: "stop" } });
	send({ type: "agent_end" });
	ctrl.close();
	await done;
	const deltas = seen.filter((e): e is Extract<AgentEvent, { type: "text_delta" }> => e.type === "text_delta");
	expect(deltas.map(d => d.delta)).toEqual(["실시간 ", "토큰"]);
	expect(seen.findIndex(e => e.type === "text_delta")).toBeLessThan(seen.findIndex(e => e.type === "assistant"));
	expect(seen.findIndex(e => e.type === "assistant")).toBeLessThan(seen.findIndex(e => e.type === "turn_end"));
});

test("agy-updates emits text_delta on agent_message_chunk before endTurn and suppresses silent/compacting/replaying", () => {
	const u = new AgyUpdates();
	const seq: AgentEvent[] = [];
	u.startTurn(seq, "hi");
	seq.push(...u.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "첫 " } }));
	seq.push(...u.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "조각" } }));
	seq.push(...u.endTurn({ stopReason: "end_turn" }));
	const deltas = seq.filter((e): e is Extract<AgentEvent, { type: "text_delta" }> => e.type === "text_delta");
	expect(deltas.map(d => d.delta)).toEqual(["첫 ", "조각"]);
	expect(seq.findIndex(e => e.type === "text_delta")).toBeLessThan(seq.findIndex(e => e.type === "assistant"));
	expect(seq.findIndex(e => e.type === "assistant")).toBeLessThan(seq.findIndex(e => e.type === "turn_end"));

	const quiet = new AgyUpdates();
	quiet.startSilentTurn();
	expect(quiet.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hidden" } }).some(e => e.type === "text_delta")).toBe(false);
	quiet.endSilentTurn();
	quiet.compacting = true;
	expect(quiet.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "compact" } }).some(e => e.type === "text_delta")).toBe(false);
	quiet.compacting = false;
	quiet.replaying = true;
	expect(quiet.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replay" } }).some(e => e.type === "text_delta")).toBe(false);
});

test("claude adapter passes --include-partial-messages and emits text_delta from stream_event before assistant/result", () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-claude-stream-"));
	tmpDirs.push(dir);
	let cmd: string[] = [];
	const realSpawn = Bun.spawn;
	patchable.spawn = (argv: string[]) => {
		cmd = argv;
		return {
			pid: 9912,
			stdout: new ReadableStream<Uint8Array>({ start: c => c.close() }),
			stderr: new ReadableStream<Uint8Array>({ start: c => c.close() }),
			stdin: { write: () => 0, flush: () => 0 },
			exited: Promise.resolve(0),
			kill() {},
		};
	};
	try {
		claude.start({ role: "orchestrator", cwd: dir, model: "anthropic/claude-haiku-5-5", env: { DOTZ_DIR: dir } });
	} finally {
		patchable.spawn = realSpawn;
	}
	expect(cmd).toContain("--include-partial-messages");

	const cf = new ClaudeFrames();
	const all: AgentEvent[] = [
		...cf.push({ type: "system", subtype: "init", session_id: "6ef33b26-e94f-4b04-9d66-f280e6ab5f90", model: "claude-haiku-5-5" }),
		...cf.push({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "클로드 " } } }),
		...cf.push({ type: "stream_event", parent_tool_use_id: "tu_sub", event: { type: "content_block_delta", delta: { type: "text_delta", text: "subagent-ignored" } } }),
		...cf.push({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "스트리밍" } } }),
		...cf.push({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "클로드 스트리밍" }] } }),
		...cf.push({ type: "result", stop_reason: "end_turn" }),
	];
	const deltas = all.filter((e): e is Extract<AgentEvent, { type: "text_delta" }> => e.type === "text_delta");
	expect(deltas.map(d => d.delta)).toEqual(["클로드 ", "스트리밍"]);
	expect(all.findIndex(e => e.type === "text_delta")).toBeLessThan(all.findIndex(e => e.type === "assistant"));
	expect(all.findIndex(e => e.type === "assistant")).toBeLessThan(all.findIndex(e => e.type === "turn_end"));
});

test("split-secret boundary scrubbing never leaks sk-ant, ghp_, xoxb-, Bearer, or exact secret across chunk boundaries", () => {
	const emitted: StreamFrame[] = [];
	const exactSecret = "MyExactSuperRandomSecretValue987654";
	const sd = createStreamDelta({
		emit: f => emitted.push(f),
		flushMs: 16,
		flushChars: 12,
		secretValues: () => [exactSecret],
	});

	const anthSecret = ["sk", "ant", "api03", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("-");
	const parts = [
		"안녕하세요 키는 ",
		"sk-ant-api",
		"03-AbCdEfGhIjKlMnOpQrSt",
		"UvWxYz0123456789 ",
		"그리고 깃허브 gh",
		"p_abcdefghijklmnopqrstuvwxyz0123456789AB ",
		"슬랙 xoxb-123456",
		"-abcdef1234567890 ",
		"베어러 Bearer AbCdEfGh1234",
		"567890XyZaBcDeFg ",
		"파일 MyExactSuper",
		"RandomSecretValue987654 끝입니다.",
	];
	for (const p of parts) {
		sd.push("orchestrator", "main", p);
		advance(20);
	}
	sd.end("orchestrator", "assistant");

	const deltaFrames = emitted.filter((f): f is Extract<StreamFrame, { kind: "text_delta" }> => f.kind === "text_delta");
	const full = deltaFrames.map(f => f.delta).join("");
	for (const f of deltaFrames) {
		expect(f.delta).not.toContain("sk-ant-");
		expect(f.delta).not.toContain("AbCdEfGhIjKlMnOp");
		expect(f.delta).not.toContain("ghp_");
		expect(f.delta).not.toContain("xoxb-");
		expect(f.delta).not.toContain("AbCdEfGh1234567890");
		expect(f.delta).not.toContain(exactSecret);
	}
	expect(full).not.toContain(anthSecret);
	expect(full).toContain("[가림:anthropic]");
	expect(full).toContain("[가림:github]");
	expect(full).toContain("[가림:slack]");
	expect(full).toContain("[가림:auth-header]");
	expect(full).toContain("[가림:secret-file]");
	expect(full).toContain("끝입니다.");
});

test("split-secret exhaustive offsets: xox prefixes, delimiter boundaries, exact secrets, >300B JWT, and multi-line PEM never leak", () => {
	const runSplit = (prefix: string, secret: string, suffix: string, splitAt: number, exactSecrets: readonly string[] = []): string => {
		const emitted: StreamFrame[] = [];
		const sd = createStreamDelta({
			emit: f => emitted.push(f),
			flushMs: 16,
			flushChars: 1,
			secretValues: () => exactSecrets,
		});
		const lead = "출력 결과 준비 완료: ";
		sd.push("orchestrator", "main", lead + prefix + secret.slice(0, splitAt));
		advance(20);
		sd.push("orchestrator", "main", secret.slice(splitAt) + suffix);
		advance(20);
		sd.end("orchestrator", "assistant");
		return emitted.filter((f): f is Extract<StreamFrame, { kind: "text_delta" }> => f.kind === "text_delta").map(f => f.delta).join("");
	};

	const xoxToken = ["xoxb", "1234567890", "1234567890123", "abcdefghij"].join("-");
	for (let i = 1; i < xoxToken.length; i++) {
		const out = runSplit(" ", xoxToken, " 끝", i);
		expect(out).not.toContain("1234567890");
		expect(out).not.toContain("abcdefghij");
		expect(out).toContain("[가림:slack]");
	}
	for (const kind of ["xoxa", "xoxp", "xoxo", "xoxs", "xoxr"]) {
		const tok = [kind, "9876543210", "zyxwvut98765"].join("-");
		for (const off of [1, 2, 3, 4, 5, 8]) {
			const out = runSplit(" ", tok, " ok", off);
			expect(out).not.toContain("9876543210");
			expect(out).toContain("[가림:slack]");
		}
	}

	const ghpToken = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789AB"].join("_");
	const anthToken = ["sk", "ant", "api03", "ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210"].join("-");
	for (const delim of ["foo=", "(", "[", "{", "key:", "path/", "user@", "q?", "a&", "<", ">"]) {
		for (let i = 1; i <= 8; i++) {
			const outGhp = runSplit(delim, ghpToken, ") end", i);
			expect(outGhp).not.toContain("abcdefghijklmnopqrstuvwxyz");
			expect(outGhp).toContain("[가림:github]");
			const outAnth = runSplit(delim, anthToken, ") end", i);
			expect(outAnth).not.toContain("ZyXwVuTsRqPoNmLk");
			expect(outAnth).toContain("[가림:anthropic]");
		}
	}

	const exact = "MySuperSecretValue987654";
	for (const delim of ["foo=", "(", ":", "/", "@", "rawPrefix"]) {
		for (let i = 1; i < exact.length; i++) {
			const out = runSplit(delim, exact, " tail", i, [exact]);
			expect(out).not.toContain(exact);
			expect(out).not.toContain("SecretValue987654");
			expect(out).toContain("[가림:secret-file]");
		}
	}

	const longJwt = [
		`eyJ${"A".repeat(160)}`,
		`eyJ${"B".repeat(160)}`,
		"SigPart9876543210XYZ",
	].join(".");
	const jwtEmitted: StreamFrame[] = [];
	const sdJwt = createStreamDelta({ emit: f => jwtEmitted.push(f), flushMs: 16, flushChars: 1, secretValues: () => [] });
	sdJwt.push("orchestrator", "main", `토큰 결과: token=${longJwt.slice(0, 140)}`);
	advance(20);
	sdJwt.push("orchestrator", "main", longJwt.slice(140, 290));
	advance(20);
	sdJwt.push("orchestrator", "main", `${longJwt.slice(290)} 이후텍스트`);
	advance(20);
	sdJwt.end("orchestrator", "assistant");
	const jwtOut = jwtEmitted.filter((f): f is Extract<StreamFrame, { kind: "text_delta" }> => f.kind === "text_delta").map(f => f.delta).join("");
	expect(jwtOut).not.toContain("A".repeat(32));
	expect(jwtOut).not.toContain("B".repeat(32));
	expect(jwtOut).not.toContain("SigPart9876543210XYZ");
	expect(jwtOut).toContain("[가림:jwt]");
	expect(jwtOut).toContain("이후텍스트");

	const pemBegin = ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" ");
	const pemEnd = ["-----END RSA", "PRIVATE KEY-----"].join(" ");
	const pemLines = [
		pemBegin,
		"MIIEowIBAAKCAQEA111111111111111111111111111111111111111111111111",
		"LINE2SECRET22222222222222222222222222222222222222222222222222222",
		"LINE3SECRET33333333333333333333333333333333333333333333333333333",
		"LINE4SECRET44444444444444444444444444444444444444444444444444444",
		"LINE5SECRET55555555555555555555555555555555555555555555555555555",
		pemEnd,
	].join("\n");
	const pemEmitted: StreamFrame[] = [];
	const sdPem = createStreamDelta({ emit: f => pemEmitted.push(f), flushMs: 16, flushChars: 1, secretValues: () => [] });
	const fullPemPayload = `개인키 출력 시작:\n${pemLines}\n키종료후안전텍스트`;
	for (let i = 0; i < fullPemPayload.length; i += 45) {
		sdPem.push("orchestrator", "main", fullPemPayload.slice(i, i + 45));
		advance(20);
	}
	sdPem.end("orchestrator", "assistant");
	const pemOut = pemEmitted.filter((f): f is Extract<StreamFrame, { kind: "text_delta" }> => f.kind === "text_delta").map(f => f.delta).join("");
	expect(pemOut).not.toContain("LINE2SECRET");
	expect(pemOut).not.toContain("LINE3SECRET");
	expect(pemOut).not.toContain("LINE4SECRET");
	expect(pemOut).not.toContain("LINE5SECRET");
	expect(pemOut).not.toContain("MIIEowIBAA");
	expect(pemOut).toContain("[가림:private-key]");
	expect(pemOut).toContain("키종료후안전텍스트");

	const singlePemEmitted: StreamFrame[] = [];
	const sdSinglePem = createStreamDelta({ emit: f => singlePemEmitted.push(f), flushMs: 16, flushChars: 1, secretValues: () => [] });
	sdSinglePem.push("orchestrator", "main", `단일청크:\n${pemLines}\n후속안전문장`);
	advance(20);
	sdSinglePem.push("orchestrator", "main", " 추가문장");
	advance(20);
	sdSinglePem.end("orchestrator", "assistant");
	const singlePemOut = singlePemEmitted.filter((f): f is Extract<StreamFrame, { kind: "text_delta" }> => f.kind === "text_delta").map(f => f.delta).join("");
	expect(singlePemOut).not.toContain("LINE3SECRET");
	expect(singlePemOut).toContain("[가림:private-key]");
	expect(singlePemOut).toContain("후속안전문장 추가문장");

	const lateSecrets: string[] = [];
	const lateVal = "DynamicLateSecretValue55667788";
	const tailEmitted: StreamFrame[] = [];
	const sdTail = createStreamDelta({ emit: f => tailEmitted.push(f), flushMs: 16, flushChars: 1, secretValues: () => lateSecrets });
	sdTail.push("orchestrator", "main", `진행 결과 안내: ${lateVal.slice(0, 10)}`);
	advance(20);
	lateSecrets.push(lateVal);
	sdTail.push("orchestrator", "main", `${lateVal.slice(10)} 이후완료`);
	advance(20);
	sdTail.end("orchestrator", "assistant");
	const tailOut = tailEmitted.filter((f): f is Extract<StreamFrame, { kind: "text_delta" }> => f.kind === "text_delta").map(f => f.delta).join("");
	expect(tailOut).not.toContain(lateVal.slice(10));
	expect(tailOut).toContain("[가림:secret-file]");
	expect(tailOut).toContain("이후완료");
});

test("silent and control turns emit 0 SSE frames and leading status markers are stripped cleanly", async () => {
	const emitted: StreamFrame[] = [];
	const sd = createStreamDelta({ emit: f => emitted.push(f), flushMs: 16, flushChars: 24, secretValues: () => [] });

	for (const silent of ["[later]", "`[later]`", "**[later]**", "-", "ok", "OK", "<resolves>질문</resolves>", "<project-info>name: x</project-info>", "<!-- internal -->", "Ask: status\nFor you: hi"]) {
		for (const ch of silent) sd.push("orchestrator", "main", ch);
		advance(30);
		sd.end("orchestrator", "assistant");
	}
	expect(emitted).toHaveLength(0);

	// Leading status markers like [done] / [ask] / [fail] are stripped before visible streaming.
	for (const ch of ["[do", "ne] ", "작업이 깔끔하게 완료되었어요."]) sd.push("orchestrator", "main", ch);
	advance(20);
	sd.end("orchestrator", "assistant");
	const joined = emitted.filter((f): f is Extract<StreamFrame, { kind: "text_delta" }> => f.kind === "text_delta").map(f => f.delta).join("");
	expect(joined).toBe("작업이 깔끔하게 완료되었어요.");
	expect(emitted.at(-1)).toMatchObject({ kind: "text_delta_end", source: "orchestrator", target: "main", reason: "assistant" });

	// inBootstrap and inKeepalive in createOrchEvents emit 0 SSE frames.
	const sseChunks: string[] = [];
	const ac = new AbortController();
	const res = sseResponse(undefined, ac.signal);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	const pump = (async () => {
		for (;;) {
			const r = await reader.read();
			if (r.done) break;
			sseChunks.push(typeof r.value === "string" ? r.value : dec.decode(r.value));
		}
	})();

	const s = createOrchState();
	s.inBootstrap = true;
	const proc: AgentProcess = {
		pid: 1,
		exited: Promise.resolve(0),
		events: (async function* () {
			yield { type: "turn_start" as const };
			yield { type: "text_delta" as const, delta: "bootstrap text should never stream out to web" };
			yield { type: "assistant" as const, text: "bootstrap text should never stream out to web", stop: "stop" as const };
			yield { type: "turn_end" as const };
			s.inKeepalive = true;
			yield { type: "turn_start" as const };
			yield { type: "text_delta" as const, delta: "keepalive reply should never stream either" };
			yield { type: "assistant" as const, text: "keepalive reply should never stream either", stop: "stop" as const };
			yield { type: "turn_end" as const };
		})(),
		send() {},
		abort() {},
		compact() {},
		refreshUsage() {},
		refreshSession() {},
		watchSubagents() {},
		kill() {},
	};
	s.proc = proc;
	const readEvents = createOrchEvents({
		opts: { key: "main", stateFile: "/tmp/unused.json", source: "orchestrator", keepalive: true },
		who: "orchestrator",
		s,
		saved: () => ({}),
		save: () => {},
		compactAt: () => 200_000,
		compaction: { active: () => false, onUsage: () => {}, onEnd: () => {}, limit: () => {}, port: { idle: () => true, compact: () => {}, abort: () => {} } } as any,
		stuck: { event: () => {}, begin: () => {}, ended: () => false } as any,
		promptSync: createPromptSync(() => {}),
		recovery: { clearTransientTimer: () => {}, settleChain: () => false, getPauseAlerted: () => false, setPauseAlerted: () => {}, isResumeNote: () => false, getReturning: () => undefined, clearReturning: () => {}, hasResumeTimer: () => false, clearResume: () => {}, resetErrorState: () => {}, limitModel: () => "", lp: {}, errorStreak: { fail: () => "go", stopped: false }, getStreakAlerted: () => false, setStreakAlerted: () => {}, handleError: () => {} } as any,
		settleRevert: () => {},
		switchInPlace: () => false,
		releaseHeld: () => {},
		armWatchdog: () => {},
		restartWhenFree: () => false,
		markError: () => {},
		clearError: () => {},
	});
	await readEvents(proc);
	advance(30);
	await flush();
	await reader.cancel();
	ac.abort();
	await pump.catch(() => undefined);
	expect(sseChunks.join("")).not.toContain('"kind":"text_delta"');
});

test("text_delta uses broadcastEphemeral: 0 replay-ring frames and 0 stateVersion bumps", async () => {
	const ac = new AbortController();
	const res = sseResponse(undefined, ac.signal);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	const received: string[] = [];
	const pump = (async () => {
		for (;;) {
			const r = await reader.read();
			if (r.done) break;
			received.push(typeof r.value === "string" ? r.value : dec.decode(r.value));
		}
	})();

	const proj = createStateProjection({
		dataDir: tmpdir(),
		staticFields: () => ({ name: "dotz" }),
		sharedContext: () => ({}),
		slices: {
			discord: () => ({}),
			channels: () => ({}),
			orchestrator: () => ({ status: "working" }),
			lanes: () => [],
			runs: () => ({}),
			capacity: () => ({}),
			schedules: () => [],
			auth: () => [],
			notices_unread: () => 0,
			networkPending: () => 0,
			work: () => [],
			convs: () => [],
			waitlist: () => [],
			desk: () => null,
			terminals: () => ({}),
		},
		scalarSig: () => "ok",
		watchedPaths: () => [],
		recentEvents: () => [],
		broadcastDelta: () => {},
		hasSubscribers: () => true,
		now: () => 1000,
	});
	const idBefore = lastEventId();
	const verBefore = proj.version();
	let stateTaps = 0;
	let broadcastCount = 0;
	const untap = onStateBroadcast((_e, slices) => {
		stateTaps++;
		proj.markStateDirty(slices as readonly StateSlice[]);
	});
	onBroadcast(ev => {
		if (ev.kind === "text_delta" || ev.kind === "text_delta_end") broadcastCount++;
	});

	try {
		for (let i = 0; i < 40; i++) {
			streamDelta.push("orchestrator", "main", `토큰 조각 번호 ${i} 번입니다. `);
		}
		streamDelta.end("orchestrator", "assistant");
		await flush();
	} finally {
		untap();
		proj.dispose();
		await reader.cancel();
		ac.abort();
		await pump.catch(() => undefined);
	}

	const wire = received.join("");
	expect(wire).toContain('"kind":"text_delta"');
	expect(wire).toContain('"kind":"text_delta_end"');
	expect(lastEventId()).toBe(idBefore);
	expect(replayAfter(idBefore)).toEqual([]);
	expect(proj.version()).toBe(verBefore);
	expect(stateTaps).toBe(0);
	expect(broadcastCount).toBe(0);
});
