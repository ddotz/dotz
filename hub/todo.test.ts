// The todo strip source (hub/todo.ts): the last `todo` tool result of a session jsonl, read from the file's end.
import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backgroundWork, laneTodo, lastAnswerText, openMonitor, ownerAsked, readTodo } from "./todo.ts";

const DIR = join(process.env.DOTZ_TEST_DIR!, "todo-sessions");
mkdirSync(DIR, { recursive: true });

const todoLine = (at: string, phases: unknown, tool = "todo") => JSON.stringify({ type: "message", id: at, timestamp: at, message: { role: "toolResult", toolName: tool, content: [{ type: "text", text: "Remaining items" }], details: { phases } } });
const other = (text: string) => JSON.stringify({ type: "message", timestamp: "2026-10-21T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text }] } });
const session = (name: string, lines: string[]) => {
	const file = join(DIR, `${name}.jsonl`);
	writeFileSync(file, `${lines.join("\n")}\n`);
	return file;
};
const phases = (done: boolean) => [{ name: "구현", tasks: [{ content: "API 만들기", status: done ? "completed" : "in_progress" }, { content: "테스트", status: "pending" }] }];

test("the last todo result wins, with its phases and time", () => {
	const file = session("last", [todoLine("2026-10-21T01:00:00.000Z", phases(false)), other("working"), todoLine("2026-10-21T02:00:00.000Z", phases(true)), other("the word \"todo\" in prose")]);
	expect(readTodo(file)).toEqual({ phases: phases(true), at: "2026-10-21T02:00:00.000Z" });
});

test("a session with no todo result, another tool's result or a missing file gives no phases", () => {
	expect(readTodo(session("none", [other("hello"), todoLine("2026-10-21T01:00:00.000Z", phases(false), "bash")]))).toEqual({ phases: [] });
	expect(readTodo(join(DIR, "missing.jsonl"))).toEqual({ phases: [] });
	expect(readTodo(undefined)).toEqual({ phases: [] });
	expect(readTodo(session("empty", []))).toEqual({ phases: [] });
});

test("a todo result far from the end of a large file is found by reading growing chunks, and a cut line is skipped", () => {
	const filler = Array.from({ length: 5000 }, (_, i) => other(`line ${i} ${"x".repeat(i % 200)}`));
	const file = session("big", [todoLine("2026-10-21T01:00:00.000Z", phases(false)), ...filler, "{\"broken json"]);
	expect(readTodo(file)).toEqual({ phases: phases(false), at: "2026-10-21T01:00:00.000Z" });
	const newer = session("big-newer", [todoLine("2026-10-21T01:00:00.000Z", phases(false)), ...filler.slice(0, 2500), todoLine("2026-10-21T03:00:00.000Z", phases(true)), ...filler.slice(2500)]);
	expect(readTodo(newer).at).toBe("2026-10-21T03:00:00.000Z");
});

// GET /api/state reads every session's list per call: an unchanged file must not be scanned again (same object back), a file that grew must.
test("a session file that did not change is not read again; a file that grew is", () => {
	const filler = Array.from({ length: 3000 }, (_, i) => other(`line ${i} ${"x".repeat(i % 200)}`));
	const file = session("cached", [todoLine("2026-10-21T01:00:00.000Z", phases(false)), ...filler]);
	const first = readTodo(file);
	expect(first.phases).toEqual(phases(false));
	for (let i = 0; i < 20; i++) expect(readTodo(file)).toBe(first);
	appendFileSync(file, `${todoLine("2026-10-21T04:00:00.000Z", phases(true))}\n`);
	const next = readTodo(file);
	expect(next).not.toBe(first);
	expect(next).toEqual({ phases: phases(true), at: "2026-10-21T04:00:00.000Z" });
	expect(readTodo(file)).toBe(next);
});

// acme-loss-review on the Mac mini (2026-10-29): its turn ended to wait on its own "HTML 워커 종료" monitor (armed two turns before) and a
// background shell; the harness's own lifecycle record says so, and that is what the session waits on.
test("a session waits on what its harness's latest lifecycle record says: a monitor first, else its background shells or subagents", () => {
	const d = join(process.env.DOTZ_DIR!, "todo-monitor");
	mkdirSync(d, { recursive: true });
	const f = join(d, "s.jsonl");
	const life = (state: string, background: unknown[] = [], children = 0) => ({ type: "custom", customType: "session-lifecycle", data: { state, waitingOn: { children, background } } });
	const mons = (...desc: string[]) => ({ source: "terminal-monitors", activeCount: desc.length, items: desc.map(label => ({ label })) });
	const shells = (n: number) => ({ source: "terminal-background-sessions", activeCount: n, items: Array.from({ length: n }, () => ({ label: "cd x && omo -p" })) });
	const write = (rows: unknown[]) => writeFileSync(f, `${rows.map(r => JSON.stringify(r)).join("\n")}\n`);
	write([life("running", [shells(1), mons("HTML 워커 종료")]), life("waiting_background", [shells(1), mons("HTML 워커 종료")])]);
	expect(openMonitor(f)).toBe("HTML 워커 종료");
	write([life("waiting_background", [shells(1), mons("HTML 워커 종료")]), life("running", [shells(1), mons("HTML 워커 종료")])]);
	expect(openMonitor(f)).toBeUndefined();
	write([life("waiting_background", [shells(2)])]);
	expect(openMonitor(f)).toBe("백그라운드 작업 2개");
	write([life("idle", [])]);
	expect(openMonitor(f)).toBeUndefined();
});

// A lane that reported [done] owes nothing: what its plan still shows open from before the report reads as dropped, never as work left.
test("a lane's plan from before its [done] report shows nothing open; a later plan, an owner message or no report leaves it as written", () => {
	const sessionFile = session("lane-done", [todoLine("2026-10-21T01:00:00.000Z", phases(false))]);
	const status = (lane: Parameters<typeof laneTodo>[0]) => laneTodo(lane).phases[0]!.tasks.map(x => x.status);
	expect(status({ sessionFile, claim: { at: "2026-10-21T02:00:00.000Z" } })).toEqual(["abandoned", "abandoned"]);
	expect(status({ sessionFile, claim: { at: "2026-10-21T02:00:00.000Z", reopened: true } })).toEqual(["in_progress", "pending"]);
	expect(status({ sessionFile, claim: { at: "2026-10-21T00:30:00.000Z" } })).toEqual(["in_progress", "pending"]);
	expect(status({ sessionFile })).toEqual(["in_progress", "pending"]);
	const mixed = session("lane-done-mixed", [todoLine("2026-10-21T01:00:00.000Z", [{ name: "구현", tasks: [{ content: "API 만들기", status: "completed" }, { content: "테스트", status: "pending" }] }])]);
	expect(status({ sessionFile: mixed, claim: { at: "2026-10-21T02:00:00.000Z" } })).toEqual(["completed", "abandoned"]);
	expect(readTodo(sessionFile).phases[0]!.tasks[0]!.status).toBe("in_progress");
});

test("agy update_steps, plan, background tasks, ask_question and lastAnswerText are read from transcript.jsonl", () => {
	const steps = [
		{ title: "코드 읽기", status: "done" },
		{ title: "버그 수정", status: "in_progress" },
		{ title: "건너뜀", status: "skipped" },
		{ title: "테스트", status: "pending" },
	];
	const f1 = session("agy-steps", [
		JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-04T01:00:00Z", content: "<USER_REQUEST>\n작업해\n</USER_REQUEST>" }),
		JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-04T01:01:00Z", tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify(steps) } }] }),
		JSON.stringify({ type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: conv/task-1\n" }),
		JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-04T01:02:00Z", content: "진행 중이에요" }),
	]);
	expect(readTodo(f1)).toEqual({
		at: "2026-12-04T01:01:00Z",
		phases: [{
			name: "",
			tasks: [
				{ content: "코드 읽기", status: "completed" },
				{ content: "버그 수정", status: "in_progress" },
				{ content: "건너뜀", status: "abandoned" },
				{ content: "테스트", status: "pending" },
			],
		}],
	});
	expect(backgroundWork(f1)).toBe(1);
	expect(openMonitor(f1)).toBe("백그라운드 작업 1개");
	expect(lastAnswerText(f1)).toBe("진행 중이에요");
	expect(ownerAsked(f1)).toBe(false);

	appendFileSync(f1, `${JSON.stringify({ type: "SYSTEM_MESSAGE", content: "[Message] sender=conv/task-1 content=done" })}\n`);
	appendFileSync(f1, `${JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-04T01:03:00Z", tool_calls: [{ name: "ask_question", args: { questions: "[]" } }] })}\n`);
	expect(backgroundWork(f1)).toBe(0);
	expect(openMonitor(f1)).toBeUndefined();
	expect(ownerAsked(f1)).toBe(true);
	expect(lastAnswerText(f1)).toBe("");

	const f2 = session("agy-plan", [
		JSON.stringify({ type: "plan", created_at: "2026-12-04T02:00:00Z", entries: [{ content: "확인", status: "completed" }, { content: "정리", status: "pending" }] }),
	]);
	expect(readTodo(f2)).toEqual({ at: "2026-12-04T02:00:00Z", phases: [{ name: "", tasks: [{ content: "확인", status: "completed" }, { content: "정리", status: "pending" }] }] });
});
