import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, classifyModelError, classifyToolError, failureReport, grownClasses, type Report, wakeOf } from "./failure-report.ts";

test("a grown class keyed by a wake's raw first words reads as a label in the digest line, its key unchanged", () => {
	const name = "빈 깨움 other:[dotz gateway] 작업 중에 세션 ";
	const r = { tokens: 10e6, turns: 100, lost: [{ name, count: 5, tokens: 4.3e6, share: 0.43 }] } as unknown as Report;
	const [g] = grownClasses(r, { version: 2, at: "", tokens: 10e6, turns: 100, classes: { [name]: { count: 1, tokens: 3.6e6 } } }, { pct: 10, minTokens: 1, minCount: 1 });
	expect(g!.name).toBe(name);
	expect(g!.line).not.toContain("other:");
	expect(g!.line).not.toContain("[dotz gateway]");
});

const root = mkdtempSync(join(tmpdir(), "failure-report-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NOW = new Date().getTime(); // the preload freezes Date.now, but file mtimes are real
const iso = (agoMin = 5) => new Date(NOW - agoMin * 60e3).toISOString();
const line = (message: object, type = "message") => `${JSON.stringify({ type, timestamp: iso(), message })}\n`;
const user = (text: string) => line({ role: "user", content: text });
const call = (id: string, name: string, args: object = {}) => ({ type: "toolCall", id, name, arguments: args });
const turn = (tokens: number, content: object[], stopReason = "toolUse", extra: object = {}) => line({ role: "assistant", content, usage: { totalTokens: tokens }, stopReason, ...extra });
const result = (id: string, name: string, text: string, isError = false) => line({ role: "toolResult", toolCallId: id, toolName: name, isError, content: [{ type: "text", text }] });
const say = (text: string) => ({ type: "text", text });

const write = (file: string, ...lines: string[]) => {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, lines.join(""));
};
const worker = (home: string, id: string, ...lines: string[]) =>
	write(join(home, ".omo/agent/projects/p-1/senpi-task/children", id, "sessions", id, `2026-11-05T00-00-00-000Z_${id.padStart(8, "0")}.jsonl`), ...lines);

// Home with: a main session (a repeated call, three tool errors, one empty keepalive wake), four workers (finished, token cap, cut mid-tool, cut by error)
// that sit only under projects/ (not in any task-stores.json), and a hub.log with a restart, a replay of 3 prompts and one old line.
// Copy `c` of the session set: same shape and numbers, own file and worker ids, so adding a copy doubles the volume and leaves every share alone.
function addCopy(home: string, c: number) {
	write(
		join(home, `.omo/agent/sessions/--tmp-proj--/2026-11-05T00-00-00-000Z_aaaaaaa${c}-0000-0000-0000-000000000000.jsonl`),
		user("[keepalive] tick"),
		turn(100, [say("ok")], "stop"),
		user("[dotz inbox] web: hello"),
		turn(400, [call("c1", "eval", { code: "1" })]),
		result("c1", "eval", "fine"),
		turn(400, [call("c2", "eval", { code: "1" })]),
		result("c2", "eval", "ENOENT: no such file or directory, access '/tmp/x'", true),
		turn(300, [call("c3", "edit", {})]),
		result("c3", "edit", "Could not find the exact text in a.ts", true),
		turn(300, [call("c4", "eval", { code: "2" })]),
		result("c4", "eval", "Blocked by dotz (custom plugin acme): no explicit OK", true),
		turn(0, [], "error", { errorMessage: "429 usage limit" }),
		turn(200, [say("done and dusted")], "stop"),
	);
	const w = (n: number) => `st_${n}_${c}`;
	worker(home, w(1), user("go"), turn(1000, [call("w1", "read")]), result("w1", "read", "data"), turn(500, [say("finished the job")], "stop"));
	worker(home, w(2), user("go"), turn(2000, [call("w2", "todo")]), result("w2", "todo", "[fail] dotz task token cap: this worker has used 9,000K tokens over 3 turns (cap 8,000K)", true), turn(10, [say("[fail] cap")], "stop"));
	worker(home, w(3), user("go"), turn(700, [call("w3", "eval")]));
	worker(home, w(4), user("go"), turn(300, [say("half")]), turn(0, [], "error", { errorMessage: "stream closed" }));
}
const hubLog = (home: string, ...extra: string[]) =>
	appendFileSync(join(home, ".dotz/hub.log"), [`${iso()} gateway restart (2 request(s) coalesced, waited 3s)\n`, `${iso()} replaying 3 unanswered prompt(s) from before the restart\n`, ...extra].join(""));
function fixture(name: string) {
	const home = join(root, name);
	addCopy(home, 0);
	write(join(home, ".dotz/hub.log"), `${new Date(NOW - 40 * 86400e3).toISOString()} gateway restart (1 request(s) coalesced, waited 1s)\n`);
	hubLog(home);
	return home;
}
const run = (home: string, now = NOW) => failureReport({ home, dataDir: join(home, ".dotz"), days: 7, now });
const cls = (rows: { name: string; count: number; tokens: number }[], name: string) => rows.find(r => r.name === name);

describe("classifiers", () => {
	test("tool errors fall into the six causes", () => {
		expect(classifyToolError("Worker brief rejected by the guard: no observable done-condition")).toBe("얇은 브리프");
		expect(classifyToolError("INTERRUPTED: the consuming run ended")).toBe("런타임 끊김");
		expect(classifyToolError("Blocked by dotz (custom plugin acme)")).toBe("정책 차단");
		expect(classifyToolError("tool call denied by pre-tool hook: 서브에이전트 컨텍스트가 268K로 상한(260K)을 넘었어요.")).toBe("컨텍스트 상한");
		expect(classifyToolError("tool call denied by pre-tool hook: 서브에이전트 컨텍스트가 305K로 강제 상한(300K)에 도달했어요.")).toBe("컨텍스트 상한");
		expect(classifyToolError("Command timed out after 30s")).toBe("기한 초과");
		expect(classifyToolError("Validation failed for tool eval")).toBe("입력 오류");
		expect(classifyToolError("target content not found in the file; the Target must exactly match existing file text, including whitespace")).toBe("입력 오류");
		expect(classifyToolError("ENOENT: no such file or directory")).toBe("낡은 경로·선택자");
		expect(classifyToolError("Command exited with code 1")).toBe("기타");
	});
	test("model errors and wake sources", () => {
		expect(classifyModelError("All Claude accounts are blocked (rate limit)")).toBe("429·한도");
		expect(classifyModelError("HTTP 529 overloaded")).toBe("과부하·5xx");
		expect(wakeOf("[dotz inbox] lane: report")).toBe("inbox:lane-report");
		expect(wakeOf("[keepalive] x")).toBe("keepalive");
	});
});

describe("failureReport", () => {
	const r = run(fixture("report"));

	test("workers outside task-stores.json are counted and sorted by outcome", () => {
		expect(r.files.workers).toBe(4);
		expect(cls(r.workers, "끝냄")).toMatchObject({ count: 1, tokens: 1500 });
		expect(cls(r.workers, "토큰 상한")).toMatchObject({ count: 1, tokens: 2010 });
		expect(cls(r.workers, "도구 도중 끊김")).toMatchObject({ count: 1, tokens: 700 });
		expect(cls(r.workers, "오류로 끊김")).toMatchObject({ count: 1, tokens: 300 });
		expect(r.workers.map(w => w.name)).toEqual(["토큰 상한", "끝냄", "도구 도중 끊김", "오류로 끊김"]);
	});

	test("tool errors are charged to the turn that made the call, repeats to the repeating call", () => {
		expect(cls(r.toolErrors, "낡은 경로·선택자")).toMatchObject({ count: 1, tokens: 400 });
		expect(cls(r.toolErrors, "입력 오류")).toMatchObject({ count: 1, tokens: 300 });
		expect(cls(r.toolErrors, "정책 차단")).toMatchObject({ count: 1, tokens: 300 });
		expect(cls(r.toolErrors, "런타임 끊김")).toMatchObject({ count: 1, tokens: 2000 });
		expect(cls(r.repeats, "eval")).toMatchObject({ count: 1, tokens: 400 });
	});

	test("error turns, wakes and hub.log counters", () => {
		expect(cls(r.errorTurns, "429·한도")?.count).toBe(1);
		expect(cls(r.errorTurns, "프로세스·스트림")?.count).toBe(1);
		expect(r.wakes.find(w => w.name === "keepalive")).toMatchObject({ count: 1, tokens: 100, noop: 1, lost: 100 });
		expect(cls(r.hubLog, "재시작: 게이트웨이")?.count).toBe(1);
		expect(cls(r.hubLog, "재생: 못 받은 프롬프트")?.count).toBe(3);
	});

	test("the loss table is sorted by tokens and tool output is counted per tool", () => {
		const tokens = r.lost.map(l => l.tokens);
		expect(tokens).toEqual([...tokens].sort((a, b) => b - a));
		expect(r.lost[0]?.name).toBe("워커 토큰 상한");
		expect(cls(r.toolOutput, "eval")?.count).toBe(3);
	});
});

describe("late wake failures", () => {
	// A worker that answered and stopped, then died on a follow-up wake, is finished; a worker whose last real turn died is cut.
	const home = join(root, "late");
	const lateError = { errorMessage: "native binary failed to launch" };
	worker(home, "st_a", user("go"), turn(1000, [call("a1", "read")]), result("a1", "read", "data"), turn(500, [say("answer")], "stop"), user("follow up"), turn(0, [], "error", lateError));
	worker(home, "st_b", user("go"), turn(800, [say("answer")], "stop"), user("follow up"), turn(400, [call("b1", "read")]), turn(0, [], "error", lateError));
	worker(home, "st_c", user("go"), turn(900, [call("c1", "read")]), result("c1", "read", "data"), turn(0, [], "error", lateError));
	const r = run(home);

	test("a normal stop followed by a failed wake is finished, and the error class holds only the turns after the stop", () => {
		expect(cls(r.workers, "끝냄")).toMatchObject({ count: 2, tokens: 1500 + 800 });
		expect(cls(r.workers, "오류로 끊김")).toMatchObject({ tokens: 400 + 900 });
	});

	test("a worker whose last real turn died is still cut", () => {
		expect(cls(r.workers, "오류로 끊김")?.count).toBe(2); // st_b's late turn and all of st_c
		expect(cls(r.lost, "워커 끝냄")).toBeUndefined();
		expect(cls(r.errorTurns, "기타")?.count).toBe(3); // the failed wakes stay visible as model errors
	});
});

describe("repeats", () => {
	test("identical consecutive calls count from the second one", () => {
		const home = join(root, "repeat");
		write(join(home, ".omo/agent/sessions/--tmp-proj--/2026-11-05T00-00-00-000Z_bbbbbbbb-0000-0000-0000-000000000000.jsonl"),
			turn(100, [call("a", "bash_output", { id: 1 })]), result("a", "bash_output", "x"),
			turn(150, [call("b", "bash_output", { id: 1 })]), result("b", "bash_output", "x"),
			turn(150, [call("c", "bash_output", { id: 1 })]), result("c", "bash_output", "x"));
		expect(cls(run(home).repeats, "bash_output")).toMatchObject({ count: 2, tokens: 300 });
	});
});

describe("--check", () => {
	const th = { pct: 25, minTokens: 1_000_000, minCount: 10 };

	test("quiet on the second run, one line when a class grows, quiet on a corrupt state", () => {
		const home = fixture("check");
		const state = join(root, "check-state.json");
		expect(check(run(home), state, th)).toEqual([]);
		expect(check(run(home), state, th)).toEqual([]);

		worker(home, "st_9", user("go"), turn(100, [call("g1", "todo")]), result("g1", "todo", "[fail] dotz task token cap: this worker has used 9,000K tokens", true), turn(2_400_000, [say("[fail] over cap")], "stop"));
		const grown = check(run(home), state, th);
		expect(grown).toHaveLength(1);
		expect(grown[0]).toContain("워커 토큰 상한");
		const [, before, after] = grown[0]!.match(/비중 ([\d.]+)% → ([\d.]+)%/)!.map(Number);
		expect(after!).toBeGreaterThan(before! * 1.25);
		expect(check(run(home), state, th)).toEqual([]);

		writeFileSync(state, "{not json");
		expect(check(run(home), state, th)).toEqual([]);
		expect(check(run(home), state, th)).toEqual([]);
	});

	test("a missing state file is a first run, and a count-only class needs minCount", () => {
		const home = fixture("check-count");
		const state = join(root, "nested", "count-state.json");
		expect(check(run(home), state, th)).toEqual([]);
		appendFileSync(join(home, ".dotz/hub.log"), Array.from({ length: 12 }, () => `${iso()} gateway restart (1 request(s) coalesced, waited 1s)\n`).join(""));
		const grown = check(run(home), state, th);
		expect(grown).toHaveLength(1);
		expect(grown[0]).toContain("게이트웨이 재시작");
	});

	test("a busy window with the same shares prints nothing, however much the volume grew", () => {
		const home = fixture("check-busy");
		const state = join(root, "busy-state.json");
		const low = { pct: 25, minTokens: 1, minCount: 1 }; // floors out of the way: only the share decides
		const quiet = run(home);
		expect(check(quiet, state, low)).toEqual([]);
		addCopy(home, 1);
		hubLog(home);
		const busy = run(home);
		expect(busy.tokens).toBe(quiet.tokens * 2);
		expect(busy.turns).toBe(quiet.turns * 2);
		expect(check(busy, state, low)).toEqual([]);
	});

	test("a count-only class is judged per turn: more of them in a longer window is quiet, a jump past the turn rate prints", () => {
		const home = fixture("check-rate");
		const state = join(root, "rate-state.json");
		const low = { pct: 25, minTokens: 1, minCount: 1 };
		expect(check(run(home), state, low)).toEqual([]);
		worker(home, "st_s", user("go"), ...Array.from({ length: 20 }, () => turn(10, [say("x")], "stop")), turn(0, [], "error", { errorMessage: "stream closed" }));
		expect(check(run(home), state, low).filter(l => l.startsWith("모델 오류 프로세스·스트림"))).toEqual([]); // 1 -> 2 errors while the turns grew about as much
		worker(home, "st_t", user("go"), ...Array.from({ length: 10 }, () => turn(0, [], "error", { errorMessage: "stream closed" })));
		const grown = check(run(home), state, low).filter(l => l.startsWith("모델 오류 프로세스·스트림"));
		expect(grown).toHaveLength(1);
		expect(grown[0]).toMatch(/건수 2 → 12, 1천 턴당 [\d.]+ → [\d.]+/);
	});

	test("a baseline from before the totals existed is replaced without output", () => {
		const home = fixture("check-old");
		const state = join(root, "old-state.json");
		writeFileSync(state, JSON.stringify({ version: 1, at: iso(), classes: { "워커 토큰 상한": { count: 0, tokens: 0 } } }));
		expect(check(run(home), state, th)).toEqual([]); // the old file would have called the cap class "new" and fired
		const next = JSON.parse(readFileSync(state, "utf8"));
		expect(next).toMatchObject({ version: 2, tokens: run(home).tokens, turns: run(home).turns });
		expect(check(run(home), state, th)).toEqual([]);
	});

	test("the command prints nothing on a first and a repeated run", () => {
		const home = fixture("cli");
		const state = join(root, "cli-state.json");
		const args = ["bun", join(import.meta.dir, "failure-report.ts"), "--check", "--state", state];
		for (let i = 0; i < 2; i++) {
			const p = Bun.spawnSync(args, { env: { ...process.env, HOME: home }, timeout: 120_000 });
			expect({ code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }).toEqual({ code: 0, out: "", err: "" });
		}
	});
});

describe("hub.log false-positive filtering", () => {
	test("normal parallel waits and result-matched id-less schedule answers are excluded, while real orphans and promptless [later] still count", () => {
		const home = join(root, "hublog-filter");
		const t1 = new Date(NOW - 10_000).toISOString();
		const t2 = new Date(NOW - 9_500).toISOString();
		const t3 = new Date(NOW - 5_000).toISOString();
		write(
			join(home, ".dotz/hub.log"),
			`${t1} woken run kept waiting on running worker(s); 1 deferred prompt(s) keep waiting\n`,
			`${t1} a run without a prompt said [later]; 0 deferred prompt(s) keep waiting\n`,
			`${t1} the result of call_1 goes to its request (no id) in ch:1\n`,
			`${t2} an answer had no prompt; sent to no message in ch:1 (120 chars): [done] scheduled report\n`,
			`${t2} worker call_2 answered its request in ch:1 (120 chars): [done] scheduled report 2\n`,
			`${t2} the result of call_3 goes to its request m2 in web\n`,
			`${t2} an answer had no prompt; sent to m2 in web (80 chars): [done] async worker reply\n`,
			`${t2} worker call_4 answered its request m3 in web (80 chars): [done] async worker reply 2\n`,
			`${t3} an answer had no prompt; sent to no message in ch:1 (46 chars): 준비됐어요\n`,
			`${t3} an answer had no prompt; sent to m1 in web (40 chars): linked reply\n`,
		);
		const r = run(home);
		expect(cls(r.hubLog, "[later]: 프롬프트 없는 턴")?.count).toBe(1);
		expect(cls(r.hubLog, "답: 메시지 없이 전달")?.count).toBe(1);
		expect(cls(r.hubLog, "답: 워커 결과로 연결")?.count).toBe(1);
	});

	test("explained restarts (self-update, harness update, owner request) are excluded while unexplained restarts still count", () => {
		const home = join(root, "hublog-restarts");
		const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
		write(
			join(home, ".dotz/hub.log"),
			`${at(60_000)} self-update #1: updated: 261203.1.7 → 261204.1 받았어요.\n`,
			`${at(58_000)} gateway restart (1 request(s) coalesced, waited 2s)\n`,
			`${at(57_000)} hub listening on 127.0.0.1:7420 as bot\n`,
			`${at(50_000)} harness update: gateway restarts when idle\n`,
			`${at(48_000)} gateway restart (1 request(s) coalesced, waited 2s)\n`,
			`${at(47_000)} hub listening on 127.0.0.1:7420 as bot\n`,
			`${at(40_000)} gateway restart requested by owner\n`,
			`${at(38_000)} gateway restart (1 request(s) coalesced, waited 2s)\n`,
			`${at(37_000)} hub listening on 127.0.0.1:7420 as bot\n`,
			`${at(20_000)} gateway restart (1 request(s) coalesced, waited 2s)\n`,
			`${at(10_000)} gateway restart (1 request(s) coalesced, waited 5s)\n`,
		);
		expect(cls(run(home).hubLog, "재시작: 게이트웨이")?.count).toBe(2);
	});
});

describe("shadow Claude sessions, merged wake labels and agy worker completion", () => {
	test("OmO Claude SDK shadow transcripts are excluded so host-handoff hooks and Tool result echoes never inflate errors or wakes, while real Claude CLI sessions stay", () => {
		const home = join(root, "claude-shadow");
		const proj = join(home, ".dotz").replace(/[/.]/g, "-");
		const shadow = join(home, ".claude", "projects", proj, "01a22a4e-75cf-7471-b68c-1ddb4acf8780.jsonl");
		const realCli = join(home, ".claude", "projects", proj, "a1e40f02-3707-460d-bb10-22bfa364be9f.jsonl");
		write(
			shadow,
			`${JSON.stringify({ type: "user", timestamp: iso(4), entrypoint: "sdk-ts", message: { role: "user", content: [{ type: "text", text: "<conversation_history>\n" }, { type: "text", text: "<omo-senpi-task>\nrun" }] } })}\n`,
			`${JSON.stringify({ type: "assistant", timestamp: iso(4), entrypoint: "sdk-ts", message: { id: "m1", model: "claude-opus-5-5", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu1", name: "mcp__custom-tools__eval", input: {} }], usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 9000, output_tokens: 100 } } })}\n`,
			`${JSON.stringify({ type: "user", timestamp: iso(4), entrypoint: "sdk-ts", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", is_error: true, content: "PreToolUse:mcp__custom-tools__eval hook error: Not an error: this is the normal host handoff, so ignore the 'hook error' label. Senpi runs this tool." }] } })}\n`,
			`${JSON.stringify({ type: "user", timestamp: iso(3), entrypoint: "sdk-ts", message: { role: "user", content: "Tool result (mcp__custom-tools__eval, id=tu1): ok" } })}\n`,
			`${JSON.stringify({ type: "assistant", timestamp: iso(3), entrypoint: "sdk-ts", message: { id: "m2", model: "claude-opus-5-5", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 9900, output_tokens: 20 } } })}\n`,
		);
		write(
			realCli,
			`${JSON.stringify({ type: "user", timestamp: iso(2), entrypoint: "sdk-cli", message: { role: "user", content: "hello" } })}\n`,
			`${JSON.stringify({ type: "assistant", timestamp: iso(2), entrypoint: "sdk-cli", message: { id: "c1", model: "claude-sonnet-5-5", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done here" }], usage: { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000, output_tokens: 50 } } })}\n`,
		);
		const r = run(home);
		expect(r.files.total).toBe(1);
		expect(r.tokens).toBe(1550);
		expect(r.toolErrors).toEqual([]);
		expect(r.wakes.some(w => w.name.includes("Tool result"))).toBe(false);
	});

	test("distinct wake keys that display as the same label merge in grownClasses without duplicate labels", () => {
		const r = {
			tokens: 10e6,
			turns: 100,
			lost: [
				{ name: "빈 깨움 other:Tool result (mcp__custom", count: 50, tokens: 3e6, share: 0.3 },
				{ name: "빈 깨움 other:Tool result (Read, id=to", count: 20, tokens: 1.5e6, share: 0.15 },
				{ name: "빈 깨움 other:[Image: source: /private", count: 10, tokens: 0.5e6, share: 0.05 },
			],
		} as unknown as Report;
		const base = { version: 2 as const, at: "", tokens: 10e6, turns: 100, classes: { "빈 깨움 other:older prefix": { count: 5, tokens: 0.5e6 } } };
		const grown = grownClasses(r, base, { pct: 25, minTokens: 1_000_000, minCount: 10 });
		expect(grown).toHaveLength(1);
		expect(grown[0]!.label).toBe("빈 깨움(기타)");
		expect(grown[0]!.was).toMatchObject({ count: 5, tokens: 0.5e6 });
		expect(grown[0]!.now).toMatchObject({ count: 80, tokens: 5e6 });
	});

	test("an agy subagent whose final DONE turn delivers its result via send_message counts as finished, while canceled or mid-read workers stay cut", () => {
		const home = join(root, "agy-workers");
		const parentId = "01a1a03d-89dd-74a5-a67c-02759cfe1bde";
		const mkAgy = (id: string, rows: object[]) =>
			write(join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl"), ...rows.map(r => `${JSON.stringify(r)}\n`));
		const sys = { type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(6), content: `[Message] sender=${parentId} run task` };
		mkAgy("11111111-0000-0000-0000-000000000001", [
			sys,
			{ type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(5), model: "gemini-4-neon-high", input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 300, tool_calls: [{ name: "send_message", args: { Recipient: parentId, Message: "done" } }] },
			{ type: "GENERIC", status: "DONE", created_at: iso(5), content: "Message sent" },
		]);
		mkAgy("22222222-0000-0000-0000-000000000002", [
			sys,
			{ type: "PLANNER_RESPONSE", status: "CANCELED", created_at: iso(4), model: "gemini-4-neon-high", input_tokens: 2000, cache_read_tokens: 8000, output_tokens: 200, tool_calls: [{ name: "send_message", args: { Recipient: parentId, Message: "half" } }] },
		]);
		mkAgy("33333333-0000-0000-0000-000000000003", [
			sys,
			{ type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(3), model: "gemini-4-neon-high", input_tokens: 500, cache_read_tokens: 4500, output_tokens: 100, tool_calls: [{ name: "read_file", args: { Path: "/tmp/a" } }] },
			{ type: "GENERIC", status: "DONE", created_at: iso(3), content: "file text" },
		]);
		mkAgy("33333333-0000-0000-0000-000000000004", [
			sys,
			{ type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(3), model: "gemini-4-neon-high", input_tokens: 1000, cache_read_tokens: 8000, output_tokens: 200, content: "finished and reported" },
			{ type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(2), content: "Stop hook blocked termination" },
			{ type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(2), model: "gemini-4-neon-high", input_tokens: 200, cache_read_tokens: 800, output_tokens: 50, tool_calls: [{ name: "run_command", args: { CommandLine: "bun test" } }] },
			{ type: "GENERIC", status: "CANCELED", created_at: iso(2), content: "Step was canceled" },
		]);
		const r = run(home);
		expect(cls(r.workers, "끝냄")).toMatchObject({ count: 2, tokens: 10300 + 9200 });
		expect(cls(r.workers, "도구 도중 끊김")).toMatchObject({ count: 3, tokens: 10200 + 5100 + 1050 });
		expect(r.errorTurns).toEqual([]);
	});

	test("agy parent subagent error and manage_subagents kill reclassify workers from 도구 도중 끊김 into 오류로 끊김 and 취소됨", () => {
		const home = join(root, "agy-parent-err-kill");
		const parentId = "01a1a03d-89dd-74a5-a67c-02759cfe1bdf";
		const errSub = "aaaa1111-0000-0000-0000-000000000001";
		const killSub = "bbbb2222-0000-0000-0000-000000000002";
		const mkAgy = (id: string, rows: object[]) =>
			write(join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl"), ...rows.map(r => `${JSON.stringify(r)}\n`));
		const sys = { type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(6), content: `[Message] sender=${parentId} run task` };
		mkAgy(errSub, [
			sys,
			{ type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(5), model: "gemini-4-neon-high", input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 100, tool_calls: [{ name: "read_file", args: { Path: "/tmp/a" } }] },
			{ type: "GENERIC", status: "DONE", created_at: iso(5), content: "file text" },
		]);
		mkAgy(killSub, [
			sys,
			{ type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(4), model: "gemini-4-neon-high", input_tokens: 500, cache_read_tokens: 4500, output_tokens: 100, tool_calls: [{ name: "run_command", args: { CommandLine: "bun test" } }] },
			{ type: "GENERIC", status: "DONE", created_at: iso(4), content: "ok" },
		]);
		mkAgy(parentId, [
			{ type: "USER_INPUT", status: "DONE", created_at: iso(7), content: "<USER_REQUEST>\n[dotz gateway] go\n</USER_REQUEST>" },
			{ type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(4), content: `[Message] timestamp=${iso(4)} sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent worker (dotz-worker) with id "${errSub}" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429)` },
			{ type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(3), model: "gemini-4-neon-high", input_tokens: 500, cache_read_tokens: 1500, output_tokens: 50, tool_calls: [{ name: "manage_subagents", args: { Action: '"kill"', ConversationIds: JSON.stringify([killSub]) } }] },
		]);
		const r = run(home);
		expect(cls(r.workers, "오류로 끊김")).toMatchObject({ count: 1, tokens: 10100 });
		expect(cls(r.workers, "취소됨")).toMatchObject({ count: 1, tokens: 5100 });
		expect(cls(r.workers, "도구 도중 끊김")).toBeUndefined();
	});

	test("single-turn wake that executes tool calls is not counted as an empty wake, and worktree/hook blocks classify as 정책 차단", () => {
		const home = join(root, "agy-subagent-calls");
		const subId = "44444444-0000-0000-0000-000000000004";
		write(
			join(home, ".gemini", "antigravity-cli", "brain", "55555555-0000-0000-0000-000000000005", ".system_generated", "logs", "transcript.jsonl"),
			`${JSON.stringify({ type: "USER_INPUT", status: "DONE", created_at: iso(8), content: "<USER_REQUEST>\n[dotz gateway] start\n</USER_REQUEST>" })}\n`,
			`${JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(7), content: `[Message] sender=${subId} part 1` })}\n`,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(7), model: "gemini-4-neon-high", input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 100, content: "", tool_calls: [{ name: "read_file", args: { Path: "/tmp/a" } }] })}\n`,
			`${JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(6), content: `[Message] sender=${subId} part 2` })}\n`,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(6), model: "gemini-4-neon-high", input_tokens: 500, cache_read_tokens: 4500, output_tokens: 20, content: "ok" })}\n`,
		);
		const r = run(home);
		const wake = r.wakes.find(w => w.name === "cm:agy:subagent-msg");
		expect(wake).toMatchObject({ count: 2, noop: 1, lost: 5020 });
		expect(classifyToolError("This agent is isolated in the worktree /tmp/wt")).toBe("정책 차단");
		expect(classifyToolError("<tool_use_error>Blocked: sleep 45")).toBe("정책 차단");
		expect(classifyToolError("PreToolUse:AskUserQuestion hook error: blocked")).toBe("정책 차단");
	});

	test("agy parallel GENERIC tool errors attribute to each matching tool call instead of the last call in the turn", () => {
		const home = join(root, "agy-parallel-tool-attr");
		write(
			join(home, ".gemini", "antigravity-cli", "brain", "66666666-0000-0000-0000-000000000006", ".system_generated", "logs", "transcript.jsonl"),
			`${JSON.stringify({ type: "USER_INPUT", status: "DONE", created_at: iso(8), content: "<USER_REQUEST>\nfix\n</USER_REQUEST>" })}\n`,
			`${JSON.stringify({
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: iso(7),
				model: "gemini-4-neon-medium",
				input_tokens: 1000,
				cache_read_tokens: 3000,
				output_tokens: 0,
				tool_calls: [
					{ name: "run_command", args: { CommandLine: "ls" } },
					{ name: "read_file", args: { Path: "/tmp/a", StartLine: 515, EndLine: 100 } },
					{ name: "edit_file", args: { Path: "/tmp/a", Target: "x", Replacement: "y" } },
					{ name: "run_command", args: { CommandLine: "pwd" } },
				],
			})}\n`,
			`${JSON.stringify({ type: "GENERIC", status: "DONE", created_at: iso(7), content: "ok" })}\n`,
			`${JSON.stringify({ type: "GENERIC", status: "ERROR", created_at: iso(7), error: "invalid line range: StartLine 515 is greater than EndLine 100" })}\n`,
			`${JSON.stringify({ type: "GENERIC", status: "ERROR", created_at: iso(7), error: "target content not found in the file; the Target must exactly match existing file text" })}\n`,
			`${JSON.stringify({ type: "GENERIC", status: "DONE", created_at: iso(7), content: "/tmp" })}\n`,
		);
		const r = run(home);
		const inputErr = cls(r.toolErrors, "입력 오류");
		expect(inputErr).toMatchObject({ count: 2, tokens: 2000 });
		expect(inputErr?.top).toContain("read_file 1");
		expect(inputErr?.top).toContain("edit_file 1");
		expect(inputErr?.top).not.toContain("run_command");
	});

	test("agy PLANNER_RESPONSE ERROR followed by matching ERROR_MESSAGE counts once while standalone ERROR_MESSAGE still counts", () => {
		const home = join(root, "agy-dedup-stream-err");
		const err = "stream reading error: read tcp 192.168.0.1:50000->172.217.1.1:443: read: connection reset by peer";
		write(
			join(home, ".gemini", "antigravity-cli", "brain", "77777777-0000-0000-0000-000000000007", ".system_generated", "logs", "transcript.jsonl"),
			`${JSON.stringify({ type: "USER_INPUT", status: "DONE", created_at: iso(8), content: "<USER_REQUEST>\nfix\n</USER_REQUEST>" })}\n`,
			`${JSON.stringify({ type: "PLANNER_RESPONSE", status: "ERROR", error: err, created_at: iso(7), model: "gemini-4-neon-medium", input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 50 })}\n`,
			`${JSON.stringify({ type: "ERROR_MESSAGE", status: "DONE", error: `API error (attempt 1): ${err}`, created_at: iso(6) })}\n`,
			`${JSON.stringify({ type: "ERROR_MESSAGE", status: "DONE", error: "API error (attempt 1): request failed: 503 overloaded", created_at: iso(5) })}\n`,
		);
		const r = run(home);
		expect(cls(r.errorTurns, "프로세스·스트림")).toMatchObject({ count: 1, tokens: 5050 });
		expect(cls(r.errorTurns, "과부하·5xx")).toMatchObject({ count: 1, tokens: 0 });
	});

	test("classifyModelError does not match v1internal URLs as 5xx while still matching real internal errors", () => {
		expect(classifyModelError('API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": read tcp 192.168.0.1:59962->172.217.116.4:443: read: connection reset by peer')).toBe("프로세스·스트림");
		expect(classifyModelError("Internal Server Error")).toBe("과부하·5xx");
		expect(classifyModelError("API error: INTERNAL error while generating response")).toBe("과부하·5xx");
	});
});
