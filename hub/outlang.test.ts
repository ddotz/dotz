import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cfg, DATA_DIR, IDENTITY_FILE, OMP } from "./config.ts";
import { draftApprovalBlock } from "./draft-approval.ts";
import { isTextEvent, LIMIT_ERROR, OMO_FLAGS, ompFlags, ompOverlay, runnerDeps } from "./model-runner.ts";
import { AGY_WARM_IDLE_MS, AGY_WARM_MAX, AGY_WARM_MAX_USES, AGY_WARM_PRIMARY_IDLE_MS, callModel, languageMismatch, lookupModel, modelArgv, modelDeps, needsRewrite, stopAgyWarmPool, tone } from "./outlang.ts";
import { ONESHOT_AGENT } from "./runtime/agy-launch.ts";
import { OMO } from "./runtime/omo-hosts.ts";
import { clock, flush } from "./runtime/test-clock.ts";

test("a list of names is not English prose to rewrite; an English sentence is, a Korean one is not", () => {
	expect(languageMismatch("contact_manager, credit_suite, daily_news, dotz, findr, docgen, insane-search, journal, kami, omo, pstack, senpi", "ko")).toBe(false);
	expect(languageMismatch("dotz\nfindr\ndocgen\npstack", "ko")).toBe(false);
	expect(languageMismatch("Now a throwaway smoke script against a temp DOTZ_DIR.", "ko")).toBe(true);
	expect(languageMismatch("저장소 12개를 확인했어요: dotz, findr, docgen.", "ko")).toBe(false);
});

test("a send card in another language is never rewritten: the owner approves the mail's own words, not a translation", () => {
	const saved = { identity: cfg.identity, outlang: Reflect.get(cfg, "output_language") };
	cfg.identity = { ...cfg.identity, language: "ko" };
	Reflect.set(cfg, "output_language", "rewrite");
	try {
		const words = "Thanks for the note. Tuesday works for me, and I will bring the slides from last week. ".repeat(12).trim();
		expect(needsRewrite(words)).toBe(true);
		const card = `[ask] 답장 초안을 만들었어요\n${draftApprovalBlock({ to: "Sam <sam@example.com>", subject: "Re: plans", body: `Hi Sam,\n\n${words}\n\nBest regards`, ref: "R1AB2CD", question: "이 답장 보낼까요?" })}`;
		expect(languageMismatch(card, "ko")).toBe(true);
		expect(needsRewrite(card)).toBe(false);
	} finally {
		cfg.identity = saved.identity;
		Reflect.set(cfg, "output_language", saved.outlang);
	}
});

const saved = { spawn: modelDeps.spawn, which: runnerDeps.which, runtime: Reflect.get(cfg, "runtime") };
afterEach(() => {
	modelDeps.spawn = saved.spawn;
	runnerDeps.which = saved.which;
	Reflect.set(cfg, "runtime", saved.runtime);
});

const flag = (argv: string[], name: string): string | undefined => argv[argv.indexOf(name) + 1];
const enc = (s: string) => new TextEncoder().encode(s);
const end = (text: string) => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage: { input: 1, output: 1 } } });
type Stub = { stdout: string; stderr?: string; code?: number; signalCode?: string };
const stubs = (make: (stdin: string) => Stub): { stdins: string[] } => {
	const stdins: string[] = [];
	modelDeps.spawn = ((_argv: string[], options: { stdin: Uint8Array }) => {
		const stdin = new TextDecoder().decode(options.stdin);
		stdins.push(stdin);
		const r = make(stdin);
		return { stdout: new Response(r.stdout).body, ...(r.stderr === undefined ? {} : { stderr: new Response(r.stderr).body }), exited: Promise.resolve(r.code ?? 0), signalCode: r.signalCode ?? null };
	}) as unknown as typeof modelDeps.spawn;
	return { stdins };
};

test("an omp call takes its text on stdin: the argv ends with the system prompt, the model is the subscription's omp name, and the context files stay off", () => {
	Reflect.set(cfg, "runtime", "omp");
	const argv = modelArgv("sys", "anthropic-subscription/claude-sonnet-5-5:high");
	expect([argv[0], argv[1], flag(argv, "--thinking"), flag(argv, "--model"), argv.at(-2), argv.at(-1)]).toEqual([OMP, "-p", "high", "anthropic/claude-sonnet-5-5", "--system-prompt", "sys"]);
	expect(argv).toEqual(expect.arrayContaining(ompFlags()));
	expect(argv).toContain("--no-context-files");
	expect(flag(modelArgv("sys", undefined), "--model")).toBe("anthropic/claude-sonnet-5-5");
	expect(flag(modelArgv("sys", "@tiny"), "--model")).toBe("@tiny");
});

test("an OmO call keeps its own provider name and ends with the stdin marker", () => {
	Reflect.set(cfg, "runtime", "omo");
	const argv = modelArgv("sys", "anthropic/claude-sonnet-5-5");
	expect([argv[0], flag(argv, "--model"), argv.at(-1)]).toEqual([OMO, "anthropic-subscription/claude-sonnet-5-5", "-"]);
	expect(argv).toEqual(expect.arrayContaining(OMO_FLAGS));
});

test("the claude runtime has no print mode: its one-shot calls take omp when installed, else OmO, else fail", () => {
	Reflect.set(cfg, "runtime", "claude");
	runnerDeps.which = bin => (bin === OMP ? "/bin/omp" : bin === OMO ? "/bin/omo" : null);
	expect(modelArgv("sys", undefined)[0]).toBe(OMP);
	runnerDeps.which = bin => (bin === OMO ? "/bin/omo" : null);
	expect(modelArgv("sys", undefined)[0]).toBe(OMO);
	runnerDeps.which = () => null;
	expect(() => modelArgv("sys", undefined)).toThrow("no one-shot model runtime");
});

test("the overlay is rewritten when an older install lacks the pins, and pins memory, advisor, keywords, usage waiting, fallback and the update check", () => {
	const file = ompOverlay();
	writeFileSync(file, 'memory:\n  backend: "off"\n');
	expect(ompOverlay()).toBe(file);
	const text = readFileSync(file, "utf8");
	for (const pin of ['memory:\n  backend: "off"', "advisor:\n  enabled: false", "magicKeywords:\n  enabled: false", "waitForUsageReset: false", "modelFallback: false", "checkUpdate: false"]) expect(text).toContain(pin);
	expect(file).toBe(`${DATA_DIR}/outlang-overlay.yml`);
	expect(ompFlags()[0]).toBe(`--config=${file}`);
});

test("omp text is shielded against @path inlining and a leading slash command, and the reply is restored; OmO text goes in as written", async () => {
	Reflect.set(cfg, "runtime", "omp");
	const seen = stubs(() => ({ stdout: `${end("보세요 @\u200B/etc/hosts and a@b")}\n` }));
	const text = 'Check @/etc/hosts please.\nsee (@a) `@b` @"c d" x@y';
	const r = await callModel("sys", text);
	expect(seen.stdins[0]).toBe('Check @\u200B/etc/hosts please.\nsee (@\u200Ba) `@\u200Bb` @\u200B"c d" x@y');
	expect(r.text).toBe("보세요 @/etc/hosts and a@b");
	await callModel("sys", "  /session now");
	expect(seen.stdins[1]).toBe("  \u200B/session now");
	Reflect.set(cfg, "runtime", "omo");
	Reflect.set(cfg, "model_warm", false);
	try {
		await callModel("sys", text, { model: "openai/gpt-5" });
	} finally {
		Reflect.deleteProperty(cfg, "model_warm");
	}
	expect(seen.stdins[2]).toBe(text);
});

test("a one-shot call reads the model's own error, a timeout, a crash line and an empty reply apart", async () => {
	Reflect.set(cfg, "runtime", "omp");
	const failing = (stub: Stub, timeoutMs = 3000) => {
		stubs(() => stub);
		return callModel("sys", "hi", { timeoutMs }).then(
			() => "no error",
			(e: Error) => e.message,
		);
	};
	const errored = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429 rate_limit_error: usage limit reached" } });
	expect(await failing({ stdout: `${errored}\n` })).toBe("429 rate_limit_error: usage limit reached");
	expect(await failing({ stdout: "starting\nTypeError: boom\n", stderr: "warn one\nfatal: no login\n", code: 2 })).toBe("model call exited 2: fatal: no login");
	expect(await failing({ stdout: "TypeError: boom\n", code: 1 })).toBe("model call exited 1: TypeError: boom");
	expect(await failing({ stdout: "", code: 143, signalCode: "SIGTERM" })).toBe("model call timed out after 3s");
	expect(await failing({ stdout: "", code: 143 })).toBe("model call exited 143");
	expect(await failing({ stdout: `${end("   ")}\n` })).toBe("empty reply");
	expect(await failing({ stdout: "" })).toBe("empty reply");
});

test("a real process killed by the call's timeout reports the timeout, not an empty reply", async () => {
	Reflect.set(cfg, "runtime", "omp");
	modelDeps.spawn = ((_argv, options) => Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], options as never)) as typeof modelDeps.spawn;
	await expect(callModel("sys", "hi", { timeoutMs: 300 })).rejects.toThrow("model call timed out after 0s");
});

test("the first token time is the first text event, not the first byte of output", async () => {
	Reflect.set(cfg, "runtime", "omp");
	let release!: () => void;
	const gate = new Promise<void>(r => (release = r));
	const stdout = new ReadableStream<Uint8Array>({
		async start(c) {
			c.enqueue(enc(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n`));
			await gate;
			c.enqueue(enc(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta" } })}\n${end("ok")}\n`));
			c.close();
		},
	});
	modelDeps.spawn = (() => ({ stdout, exited: gate.then(() => 0) })) as unknown as typeof modelDeps.spawn;
	const call = callModel("sys", "u", { timeoutMs: 5000 });
	await flush();
	clock.now += 40;
	release();
	expect((await call).firstTokenMs).toBe(40);
	expect([isTextEvent({ assistantMessageEvent: { type: "thinking_start" } }), isTextEvent({ assistantMessageEvent: { type: "toolcall_delta" } }), isTextEvent({})]).toEqual([true, false, false]);
});

test("one limit pattern covers the provider's limit wordings and nothing else", () => {
	for (const why of ["429 rate_limit_error: usage limit reached", "Rate limit exceeded", "You exceeded your current quota", "Usage-limit hit", "Your account has been temporarily blocked", "provider not_ready", "구독 한도에 걸렸어요"]) expect(LIMIT_ERROR.test(why)).toBe(true);
	for (const why of ["empty reply", "model call exited 1: unauthorized", "request blocked by the firewall", "model call timed out after 45s", "tokens: 4290 in"]) expect(LIMIT_ERROR.test(why)).toBe(false);
});

test("agy one-shot call omits acp-only flags, uses --agent dotz-oneshot, isolates cwd in tmpdir and strips DOTZ_DIR from child env", async () => {
	Reflect.set(cfg, "runtime", "agy");
	let capturedArgv: string[] = [];
	let capturedEnv: Record<string, string | undefined> | undefined;
	let capturedCwd: string | undefined;
	modelDeps.spawn = ((argv: string[], options: { cwd?: string; env?: Record<string, string | undefined> }) => {
		capturedArgv = argv;
		capturedEnv = options?.env;
		capturedCwd = options?.cwd;
		const payload = JSON.stringify({ status: "SUCCESS", response: "다듬은 답", usage: { input_tokens: 50, output_tokens: 5 } });
		return { stdout: new Response(`${payload}\n`).body, stderr: new Response("").body, exited: Promise.resolve(0), signalCode: null };
	}) as unknown as typeof modelDeps.spawn;
	const r = await callModel("Translate to Korean", "Hello world");
	expect(r.text).toBe("다듬은 답");
	expect(capturedArgv).not.toContain("--gemini-dir");
	expect(capturedArgv).not.toContain("--gemini_dir");
	expect(capturedArgv).not.toContain("--include-default-customizations=false");
	expect(capturedArgv).toContain("--output-format");
	expect(capturedArgv).toContain("--disable-slash-commands");
	expect(flag(capturedArgv, "--agent")).toBe(ONESHOT_AGENT);
	expect(capturedArgv).toContain("-p");
	expect(modelArgv("Translate", undefined, "agy")).not.toContain("--include-default-customizations=false");
	expect(flag(modelArgv("Translate", undefined, "agy"), "--agent")).toBe(ONESHOT_AGENT);
	expect(capturedCwd).toBe(join(tmpdir(), "dotz-oneshot"));
	expect(capturedCwd).not.toBe(DATA_DIR);
	expect(existsSync(capturedCwd!)).toBe(true);
	expect(capturedEnv?.DOTZ_DIR).toBeUndefined();
	expect(capturedEnv?.DOTZ_AGY_DATA_DIR).toBe(DATA_DIR);
});

test("agy warm ACP worker launches with --agent dotz-oneshot and --disable-telemetry and pre-stages the next session while idle", async () => {
	Reflect.set(cfg, "runtime", "agy");
	const dir = mkdtempSync(join(tmpdir(), "dotz-fake-agy-warm-"));
	const script = join(dir, "fake-agy.ts");
	const logFile = join(dir, "rpc.jsonl");
	writeFileSync(
		script,
		`#!${process.execPath}
import { appendFileSync } from "node:fs";
const log = (o: unknown) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(o) + "\\n");
log({ argv: process.argv.slice(2) });
let seq = 0;
const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true });
	for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
		const line = buf.slice(0, i).trim();
		buf = buf.slice(i + 1);
		if (!line) continue;
		const m = JSON.parse(line);
		log({ method: m.method, id: m.id, sessionId: m.params?.sessionId, modelId: m.params?.modelId });
		if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");
		else if (m.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-" + (++seq), models: { currentModelId: "default-model" } } }) + "\\n");
		else if (m.method === "session/set_model") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");
		else if (m.method === "session/prompt") {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "reply-" + m.params.sessionId } } } }) + "\\n");
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 17 } } }) + "\\n");
		}
	}
}
`,
	);
	chmodSync(script, 0o755);
	const prevAgy = process.env.DOTZ_AGY;
	process.env.DOTZ_AGY = script;
	stopAgyWarmPool();
	try {
		const r1 = await callModel("sys", "first", { timeoutMs: 5000 });
		expect(r1.text).toBe("reply-s-1");
		expect(r1.inputTokens).toBe(120);
		expect(r1.outputTokens).toBe(17);
		const r2 = await callModel("sys", "second", { timeoutMs: 5000 });
		expect(r2.text).toBe("reply-s-2");
		const entries = readFileSync(logFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
		expect(entries[0].argv).toEqual(expect.arrayContaining(["acp", "--include-default-customizations=false", "--disable-telemetry", "--agent", ONESHOT_AGENT]));
		const methods = entries.slice(1).map((e: { method: string }) => e.method);
		// Call 1: initialize -> session/new (s-1) -> session/set_model -> session/prompt (s-1)
		// Idle pre-stage starts session/new (s-2) -> session/set_model; Call 2 sends session/prompt (s-2) without a second session/new before it.
		expect(methods.slice(0, 7)).toEqual(["initialize", "session/new", "session/set_model", "session/prompt", "session/new", "session/set_model", "session/prompt"]);
	} finally {
		stopAgyWarmPool();
		if (prevAgy === undefined) delete process.env.DOTZ_AGY;
		else process.env.DOTZ_AGY = prevAgy;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("lookupModel resolves to the lookup role (hydrogen:low on agy, sonnet on anthropic, never haiku)", () => {
	Reflect.set(cfg, "runtime", "agy");
	expect(lookupModel()).toBe("agy/gemini-4-hydrogen:low");
	Reflect.set(cfg, "runtime", "omp");
	expect(lookupModel()).toBe("anthropic/claude-sonnet-5-5:medium");
	expect(lookupModel().toLowerCase()).not.toContain("haiku");
});

test("tone() caches IDENTITY.md by mtime/size and updates when the file changes", () => {
	const had = existsSync(IDENTITY_FILE);
	const prev = had ? readFileSync(IDENTITY_FILE, "utf8") : undefined;
	mkdirSync(dirname(IDENTITY_FILE), { recursive: true });
	try {
		writeFileSync(IDENTITY_FILE, "- Tone: calm and concise\n");
		expect(tone()).toBe("calm and concise");
		expect(tone()).toBe("calm and concise");
		writeFileSync(IDENTITY_FILE, "- Tone: direct, warm, and crisp\n");
		expect(tone()).toBe("direct, warm, and crisp");
	} finally {
		if (prev === undefined) rmSync(IDENTITY_FILE, { force: true });
		else writeFileSync(IDENTITY_FILE, prev);
	}
});

test("agy warm pool caps at 4 workers with 3-minute idle TTL and cleans up child process group on stop", async () => {
	expect(AGY_WARM_MAX).toBe(4);
	expect(AGY_WARM_IDLE_MS).toBe(180_000);
	expect(AGY_WARM_PRIMARY_IDLE_MS).toBe(20 * 60_000);
	expect(AGY_WARM_MAX_USES).toBe(50);
	Reflect.set(cfg, "runtime", "agy");
	const dir = mkdtempSync(join(tmpdir(), "dotz-fake-agy-pg-"));
	const script = join(dir, "fake-agy-pg.ts");
	const childPidFile = join(dir, "child.pid");
	writeFileSync(
		script,
		`#!${process.execPath}
import { writeFileSync } from "node:fs";
const child = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true });
	for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
		const line = buf.slice(0, i).trim();
		buf = buf.slice(i + 1);
		if (!line) continue;
		const m = JSON.parse(line);
		if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");
		else if (m.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-1", models: { currentModelId: "default-model" } } }) + "\\n");
		else if (m.method === "session/set_model") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");
		else if (m.method === "session/prompt") {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } } }) + "\\n");
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }) + "\\n");
		}
	}
}
`,
	);
	chmodSync(script, 0o755);
	const prevAgy = process.env.DOTZ_AGY;
	process.env.DOTZ_AGY = script;
	stopAgyWarmPool();
	try {
		const r = await callModel("sys", "ping", { timeoutMs: 5000 });
		expect(r.text).toBe("ok");
		const childPid = Number(readFileSync(childPidFile, "utf8").trim());
		expect(childPid).toBeGreaterThan(0);
		stopAgyWarmPool();
		const deadline = performance.now() + 2000;
		let gone = false;
		while (performance.now() < deadline) {
			try {
				process.kill(childPid, 0);
			} catch {
				gone = true;
				break;
			}
			await Bun.sleep(0);
		}
		if (!gone) {
			try {
				process.kill(childPid, "SIGKILL");
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
			}
		}
		expect(gone).toBe(true);
	} finally {
		stopAgyWarmPool();
		if (prevAgy === undefined) delete process.env.DOTZ_AGY;
		else process.env.DOTZ_AGY = prevAgy;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("agy one-shot shields a leading-dash prompt after -p and treats Individual quota reached banners as limit errors", async () => {
	Reflect.set(cfg, "runtime", "agy");
	stopAgyWarmPool();
	let capturedArgv: string[] = [];
	modelDeps.spawn = ((argv: string[]) => {
		capturedArgv = argv;
		const payload = JSON.stringify({ status: "SUCCESS", response: "정리 완료", usage: { input_tokens: 10, output_tokens: 4 } });
		return { stdout: new Response(`${payload}\n`).body, stderr: new Response("").body, exited: Promise.resolve(0), signalCode: null };
	}) as unknown as typeof modelDeps.spawn;
	const ok = await callModel("", "- 2030-01-01: 첫 줄이 하이픈으로 시작하는 프롬프트");
	expect(ok.text).toBe("정리 완료");
	const pIdx = capturedArgv.indexOf("-p");
	expect(pIdx).toBeGreaterThanOrEqual(0);
	expect(capturedArgv[pIdx + 1]?.startsWith("-")).toBe(false);
	expect(capturedArgv[pIdx + 1]).toBe("\n- 2030-01-01: 첫 줄이 하이픈으로 시작하는 프롬프트");
	expect(flag(modelArgv("- dash-text", undefined, "agy"), "-p")).toBe("\n- dash-text");

	let spawns = 0;
	modelDeps.spawn = (() => {
		spawns++;
		const payload = JSON.stringify({ status: "SUCCESS", response: "⚠ Individual quota reached for gemini-3-flash-preview" });
		return { stdout: new Response(`${payload}\n`).body, stderr: new Response("").body, exited: Promise.resolve(0), signalCode: null };
	}) as unknown as typeof modelDeps.spawn;
	await expect(callModel("sys", "hello")).rejects.toThrow(/Individual quota reached/);
	expect(spawns).toBe(1);
	expect(LIMIT_ERROR.test("⚠ Individual quota reached for gemini-3-flash-preview")).toBe(true);
});

test("agy warm ACP reports outputTokensReported=false and logs ? out when ACP omits output tokens", async () => {
	Reflect.set(cfg, "runtime", "agy");
	const dir = mkdtempSync(join(tmpdir(), "dotz-fake-agy-noout-"));
	const script = join(dir, "fake-agy.ts");
	writeFileSync(
		script,
		`#!${process.execPath}
const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true });
	for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
		const line = buf.slice(0, i).trim();
		buf = buf.slice(i + 1);
		if (!line) continue;
		const m = JSON.parse(line);
		if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");
		else if (m.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-1", models: { currentModelId: "gemini-4-neon-low" } } }) + "\\n");
		else if (m.method === "session/set_model") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");
		else if (m.method === "session/prompt") {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "답변" } } } }) + "\\n");
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", used: 38105 } } }) + "\\n");
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }) + "\\n");
		}
	}
}
`,
	);
	chmodSync(script, 0o755);
	const prevAgy = process.env.DOTZ_AGY;
	process.env.DOTZ_AGY = script;
	stopAgyWarmPool();
	try {
		const r = await callModel("sys", "hello", { timeoutMs: 5000 });
		expect(r.text).toBe("답변");
		expect(r.inputTokens).toBe(38105);
		expect(r.outputTokensReported).toBe(false);
		const hubLog = readFileSync(join(DATA_DIR, "hub.log"), "utf8");
		expect(hubLog).toContain("38105 in/? out");
	} finally {
		stopAgyWarmPool();
		if (prevAgy === undefined) delete process.env.DOTZ_AGY;
		else process.env.DOTZ_AGY = prevAgy;
		rmSync(dir, { recursive: true, force: true });
	}
});
