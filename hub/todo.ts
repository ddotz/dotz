// The todo strip of the web chat (docs/layers.md §4): the phased list of the LAST `todo` tool result in a target's OmO
// session file. Session files grow to tens of MB, so the file is read from its end in growing chunks and only the lines
// not seen yet are decoded; a file without a todo result is read once, never twice.
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";

type TodoTask = { content: string; status: string };
type TodoPhase = { name: string; tasks: TodoTask[] };
type Todo = { phases: TodoPhase[]; at?: string };

const FIRST_CHUNK = 256 * 1024;
const MAX_CHUNK = 8 * 1024 * 1024;

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const asObj = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const objList = (v: unknown): Json[] => (Array.isArray(v) ? v.map(asObj).filter((x): x is Json => Boolean(x)) : []);

const AGY_STEP_STATUS: Record<string, string> = {
	done: "completed",
	completed: "completed",
	in_progress: "in_progress",
	pending: "pending",
	skipped: "abandoned",
	cancelled: "abandoned",
	canceled: "abandoned",
	abandoned: "abandoned",
};

function parseStepList(raw: unknown): unknown[] | undefined {
	if (Array.isArray(raw)) return raw;
	if (typeof raw !== "string") return undefined;
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed : undefined;
	} catch (e) {
		if (e instanceof SyntaxError) return undefined;
		throw e;
	}
}

function tasksFromAgy(list: unknown[]): TodoTask[] {
	return list
		.filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
		.map(t => {
			const rawStatus = str(t.status);
			return { content: str(t.title ?? t.content), status: AGY_STEP_STATUS[rawStatus.toLowerCase()] ?? rawStatus };
		})
		.filter(t => t.content !== "");
}

// One jsonl line -> the todo result it holds, or undefined for any other line.
function todoOf(line: string): Todo | undefined {
	if (!line.includes('"todo"') && !line.includes('"update_steps"') && !line.includes('"plan"') && !line.includes('"PLAN"')) return undefined;
	let entry: Json | undefined;
	try {
		entry = asObj(JSON.parse(line));
	} catch (e) {
		if (e instanceof SyntaxError) return undefined;
		throw e;
	}
	if (!entry) return undefined;
	const m = asObj(entry.message);
	const details = asObj(m?.details);
	if (m?.role === "toolResult" && m?.toolName === "todo" && Array.isArray(details?.phases)) {
		const phases: TodoPhase[] = objList(details.phases).map(p => ({
			name: str(p.name),
			tasks: objList(p.tasks).map(t => ({ content: str(t.content), status: str(t.status) })),
		}));
		const at = str(entry.timestamp) || (typeof m.timestamp === "number" ? new Date(m.timestamp).toISOString() : "");
		return { phases, ...(at ? { at } : {}) };
	}
	if (entry.type === "PLANNER_RESPONSE" && Array.isArray(entry.tool_calls)) {
		for (let i = entry.tool_calls.length - 1; i >= 0; i--) {
			const tc = asObj(entry.tool_calls[i]);
			if (!tc || (tc.name !== "update_steps" && tc.name !== "plan")) continue;
			const args = asObj(tc.args);
			const rawList = parseStepList(args?.steps ?? args?.entries);
			if (!rawList) continue;
			const tasks = tasksFromAgy(rawList);
			const at = str(entry.created_at) || str(entry.timestamp);
			return { phases: tasks.length ? [{ name: "", tasks }] : [], ...(at ? { at } : {}) };
		}
	}
	const planList = entry.entries ?? entry.steps;
	if ((entry.type === "plan" || entry.type === "PLAN" || entry.sessionUpdate === "plan") && Array.isArray(planList)) {
		const tasks = tasksFromAgy(planList);
		const at = str(entry.created_at) || str(entry.timestamp);
		return { phases: tasks.length ? [{ name: "", tasks }] : [], ...(at ? { at } : {}) };
	}
	return undefined;
}

// GET /api/state asks for every session's list on each call and the page calls it often, while most session files did not change between two calls:
// the result is kept per file, valid while the size, the time and the last bytes are the same (as `lifecycle` below). Callers only read it.
const todoCache = new Map<string, { stamp: string; size: number; todo: Todo }>();
const TODO_CACHE_MAX = 512;

export function readTodo(file: string | undefined): Todo {
	if (!file || !existsSync(file)) return { phases: [] };
	const fd = openSync(file, "r");
	try {
		const st = fstatSync(fd);
		const tail = Buffer.alloc(Math.min(64, st.size));
		readSync(fd, tail, 0, tail.length, st.size - tail.length);
		const stamp = `${st.size}:${st.mtimeMs}:${tail.toString("hex")}`;
		const hit = todoCache.get(file);
		if (hit?.stamp === stamp) return hit.todo;
		const todo = hit && st.size > hit.size ? (scanTodoRange(fd, Math.max(0, hit.size - 1), st.size) ?? hit.todo) : scanTodo(fd, st.size);
		todoCache.delete(file);
		if (todoCache.size >= TODO_CACHE_MAX) todoCache.delete(todoCache.keys().next().value!);
		todoCache.set(file, { stamp, size: st.size, todo });
		return todo;
	} finally {
		closeSync(fd);
	}
}

// A lane that reported [done] and has not heard from the owner since owes nothing (hub/laneunfinished.ts laneClosed). Tasks its plan still shows
// open from before that report are finished work nobody ticked off (2026-11-11, two lanes in one evening): they were closed only in the extra turn
// OmO's turn-end reminder started after the report, and the web showed "할 일 N개 남음" for a lane that had landed its work. A plan the session
// wrote after the report is its own word and stands. The open tasks read as dropped; nothing is written to the session file.
type Closing = { sessionFile?: string; claim?: { at: string; reopened?: boolean } };
export function laneTodo(lane: Closing): Todo {
	const todo = readTodo(lane.sessionFile);
	const closedAt = lane.claim && !lane.claim.reopened ? Date.parse(lane.claim.at) : NaN;
	if (!(Date.parse(todo.at ?? "") < closedAt)) return todo;
	const open = (x: TodoTask) => x.status !== "completed" && x.status !== "abandoned";
	if (!todo.phases.some(p => p.tasks.some(open))) return todo;
	return { ...todo, phases: todo.phases.map(p => ({ ...p, tasks: p.tasks.map(x => (open(x) ? { ...x, status: "abandoned" } : x)) })) };
}

function scanTodoRange(fd: number, minStart: number, size: number): Todo | undefined {
	let end = size;
	let chunk = FIRST_CHUNK;
	let carry = Buffer.alloc(0);
	while (end > minStart) {
		const start = Math.max(minStart, end - chunk);
		const buf = Buffer.alloc(end - start);
		readSync(fd, buf, 0, buf.length, start);
		const data = Buffer.concat([buf, carry]);
		const cut = start === 0 ? -1 : data.indexOf(0x0a);
		carry = cut < 0 ? Buffer.alloc(0) : data.subarray(0, cut);
		const lines = data.subarray(cut + 1).toString("utf8").split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			const found = todoOf(lines[i]!);
			if (found) return found;
		}
		end = start;
		chunk = Math.min(chunk * 2, MAX_CHUNK);
	}
	return undefined;
}

function scanTodo(fd: number, size: number): Todo {
	return scanTodoRange(fd, 0, size) ?? { phases: [] };
}

// What a session's harness says it waits on (owner 2026-10-29: acme-loss-review showed 쉬는 중 · 할 일 13개 남음 while it waited on its own
// "HTML 워커 종료" monitor, and the stall rule then told it to go on). OmO writes a `session-lifecycle` record at every change: its state
// ("waiting_background" when a turn ended on purpose to wait) and `waitingOn` (subagents, background shells, monitors). The latest record
// is the truth; only the file's tail is read, cached by size, time and last bytes.
const TAIL = 1024 * 1024;
// What ends with the process and comes back to nobody: background shells and detached eval cells. OmO restores a monitor by itself
// (terminal/durable-command.js) and leaves delivery:* receipts listed for hours, so neither is work a restart cuts off.
const DIES_WITH_PROCESS = new Set(["terminal-background-sessions", "senpi-codemode"]);
type Lifecycle = { desc?: string; dying: number; cut: boolean; turnCut: boolean; interrupted: boolean; asked: boolean };
const waitCache = new Map<string, { stamp: string; size: number; life: Lifecycle }>();
function lifecycle(file: string | undefined): Lifecycle | undefined {
	if (!file || !existsSync(file)) return undefined;
	const st = statSync(file), size = st.size;
	const fd = openSync(file, "r");
	let text = "", stamp = "";
	const hit = waitCache.get(file);
	try {
		const end = Buffer.alloc(Math.min(64, size));
		readSync(fd, end, 0, end.length, size - end.length);
		stamp = `${size}:${st.mtimeMs}:${end.toString("hex")}`;
		if (hit && hit.stamp === stamp) return hit.life;
		const start = hit && size > hit.size ? Math.max(0, hit.size - 1) : Math.max(0, size - TAIL);
		const buf = Buffer.alloc(size - start);
		readSync(fd, buf, 0, buf.length, start);
		text = buf.toString("utf8");
	} finally {
		closeSync(fd);
	}
	const hasAgy = text.includes('"PLANNER_RESPONSE"') || text.includes('"GENERIC"') || text.includes('"SYSTEM_MESSAGE"');
	if (hit && size > hit.size && !text.includes('"session-lifecycle"') && !hasAgy) {
		waitCache.delete(file);
		waitCache.set(file, { stamp, size, life: hit.life });
		return hit.life;
	}
	const life: Lifecycle = { dying: 0, cut: false, turnCut: false, interrupted: false, asked: false };
	const lines = text.split("\n");
	let found = false;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (!lines[i]!.includes('"session-lifecycle"')) continue;
		let e: Json | undefined;
		try {
			e = asObj(JSON.parse(lines[i]!));
		} catch (err) {
			if (err instanceof SyntaxError) continue;
			throw err;
		}
		const d = asObj(e?.data);
		if (e?.customType !== "session-lifecycle" || !d) continue;
		found = true;
		const waitingOn = asObj(d.waitingOn);
		const lastStop = asObj(d.lastStop);
		const bg = objList(waitingOn?.background);
		const kids = Number(waitingOn?.children) || 0;
		life.dying = bg.filter(b => DIES_WITH_PROCESS.has(str(b.source))).reduce((n, b) => n + (Number(b.activeCount) || 0), 0);
		const human = objList(waitingOn?.human);
		life.interrupted = human.some(h => h.kind === "interrupted_run");
		life.asked = human.some(h => h.kind === "question");
		const killed = d.state === "running" && lastStop?.cause !== "aborted";
		life.turnCut = life.dying > 0 || kids > 0 || life.interrupted || killed;
		life.cut = life.turnCut || lastStop?.cause === "no_wake" || human.some(h => h.kind === "stalled");
		if (String(d.state ?? "").startsWith("waiting")) {
			const items = (src: string) => bg.filter(b => b.source === src && Number(b.activeCount) > 0).flatMap(b => objList(b.items));
			const mon = items("terminal-monitors").map(x => str(x.label ?? x.description)).find(Boolean);
			const shells = items("terminal-background-sessions").length;
			life.desc = mon || (shells ? `백그라운드 작업 ${shells}개` : kids ? `서브에이전트 ${kids}개` : undefined);
		}
		break;
	}
	if (!found && hasAgy) {
		const openTasks = new Set<string>();
		let asked = false;
		for (const line of lines) {
			if (!line.trim()) continue;
			let e: Json | undefined;
			try {
				e = asObj(JSON.parse(line));
			} catch (err) {
				if (err instanceof SyntaxError) continue;
				throw err;
			}
			if (!e) continue;
			const content = str(e.content);
			if (e.type === "GENERIC" && str(e.status).toUpperCase() === "RUNNING") {
				const tid = /task id:\s*([^\s\n]+)/.exec(content)?.[1];
				if (tid) openTasks.add(tid);
				asked = false;
			} else if (e.type === "GENERIC") {
				asked = false;
			} else if (e.type === "SYSTEM_MESSAGE") {
				const sender = /\bsender=([^\s\n]+)/.exec(content)?.[1];
				if (sender) openTasks.delete(sender);
			} else if (e.type === "PLANNER_RESPONSE") {
				const calls = objList(e.tool_calls);
				asked = calls.some(c => c.name === "ask_question");
			}
		}
		life.dying = openTasks.size;
		life.asked = asked;
		life.turnCut = life.dying > 0;
		life.cut = life.turnCut;
		if (life.dying > 0) life.desc = `백그라운드 작업 ${life.dying}개`;
		found = true;
	}
	const next = !found && hit && size > hit.size ? hit.life : life;
	waitCache.delete(file);
	if (waitCache.size >= TODO_CACHE_MAX) waitCache.delete(waitCache.keys().next().value!);
	waitCache.set(file, { stamp, size, life: next });
	return next;
}
export const openMonitor = (file: string | undefined): string | undefined => lifecycle(file)?.desc;
/** Shells and eval cells the session's live process still runs: a restart now would kill them, and no result would ever come back. */
export const backgroundWork = (file: string | undefined): number => lifecycle(file)?.dying ?? 0;
/** Read after the process ended: it stopped with work it was waiting on cut off. */
export const workCutOff = (file: string | undefined): boolean => lifecycle(file)?.cut ?? false;
/** workCutOff without the clean turn that merely left todos open. */
export const turnCutOff = (file: string | undefined): boolean => lifecycle(file)?.turnCut ?? false;
/** OmO's own word that a run was interrupted: true with a live process too, where waiting on children or shells is only waiting. */
export const runCutOff = (file: string | undefined): boolean => lifecycle(file)?.interrupted ?? false;
/** OmO holds an open question to the owner (its `question` wait, from the ask tool). */
export const ownerAsked = (file: string | undefined): boolean => lifecycle(file)?.asked ?? false;
/** The text of the session's last assistant message; "" when that message was only tool calls. Reads the tail: a once-a-minute sweep with work in sight, never /api/state. */
export function lastAnswerText(file: string): string {
	const size = statSync(file).size, start = Math.max(0, size - TAIL), buf = Buffer.alloc(size - start), fd = openSync(file, "r");
	try {
		readSync(fd, buf, 0, buf.length, start);
	} finally {
		closeSync(fd);
	}
	const lines = buf.toString("utf8").split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!;
		if (!line.includes('"assistant"') && !line.includes('"PLANNER_RESPONSE"')) continue;
		let e: Json | undefined;
		try {
			e = asObj(JSON.parse(line));
		} catch (err) {
			if (err instanceof SyntaxError) continue;
			throw err;
		}
		if (!e) continue;
		if (e.type === "PLANNER_RESPONSE") {
			return Array.isArray(e.tool_calls) && e.tool_calls.length ? "" : str(e.content);
		}
		const msg = asObj(e.message);
		if (e.type !== "message" || msg?.role !== "assistant") continue;
		const parts = objList(msg.content);
		return parts.some(p => p.type === "toolCall") ? "" : parts.filter(p => p.type === "text").map(p => str(p.text)).join("\n");
	}
	return "";
}
