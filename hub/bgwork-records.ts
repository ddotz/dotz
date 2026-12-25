import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { scrub } from "./activity.ts";
import { boundedMap } from "./bounded.ts";
import { failureText } from "./runstate.ts";
import { previewSource } from "./tone.ts";

export type RecModel = {
	provider?: string;
	model_id?: string;
	display?: string;
	variant?: string;
	reasoning_effort?: string;
	reasoning?: string;
};

export type Rec = {
	task_id?: string;
	status?: string;
	root_session_id?: string;
	created_at?: string;
	started_at?: string;
	updated_at?: string;
	terminal_at?: string;
	description?: string;
	task_summary?: string;
	category?: string;
	pid?: number;
	host_pid?: string | number;
	recovery_deadline_at?: string;
	spawn_spec?: { cwd?: string; prompt?: string; repo?: string; isolation?: unknown };
	error_message?: string;
	terminal_reason?: string;
	error?: string;
	final_response?: string;
	model?: string;
	requested_model?: RecModel;
	resolved_model?: RecModel;
	effective_model?: RecModel;
	omp?: true;
	transcript?: string;
	source?: string;
	ctx_tokens?: number;
	ctx_warn?: boolean;
};

type Scan = Map<string, { file: string; store: string }[]>;
type ScanEntry = { at: number; scan: Scan };
type TaskDirEntry = { mtimeMs: number; items: { file: string; store: string; root: string }[] };
type IndexEntry = { stamp: string; root?: string; id?: string };

const LOG_TAIL_BYTES = 8 * 1024;
export const TRAILING_MAX_CHARS = 200;
const REPORT_RATIO = 3;
const REPORT_LOG_TAIL_BYTES = 64 * 1024;
const HOUSEKEEPING_TOOLS = new Set(["todo", "todo_write"]);
const SCAN_TTL_MS = 1_500;
const FINAL_RESPONSE_MAX = 32_768;
const FINAL_RESPONSE_EDGE = 4_096;
const REF_LINE_RE = /\[file\]|`[~/]|근거\s*:|https?:\/\//;
export const MARK_LINE = /^\s*(?:[-*]\s*)?\**\s*\[(done|run|ask|fail|later|완료)\]\**\s*/i;
const ERROR_EVENTS = new Set(["child_error", "retry_fallback_exhausted"]);

const recCache = boundedMap<string, { stamp: string; rec?: Rec }>(500, { lru: true });
const indexCache = boundedMap<string, IndexEntry>(5_000, { lru: true });
const taskDirCache = boundedMap<string, TaskDirEntry>(256, { lru: true });
const sharedScans = boundedMap<string, ScanEntry>(64, { lru: true });
const sharedLastEvent = boundedMap<string, { stamp: string; type?: string; message?: string }>(256, { lru: true });

export function resetBgWorkCacheForTest(): void {
	recCache.clear();
	indexCache.clear();
	taskDirCache.clear();
	sharedScans.clear();
	sharedLastEvent.clear();
}

export function invalidateBgWorkScans(): void {
	taskDirCache.clear();
	sharedScans.clear();
}

export const sessionProjects = (sessionFile: string) => join(dirname(dirname(dirname(sessionFile))), "projects");

function projectModel(m: unknown): RecModel | undefined {
	if (!m || typeof m !== "object") return undefined;
	const r = m as Record<string, unknown>;
	const out: RecModel = {};
	if (typeof r.provider === "string") out.provider = r.provider;
	if (typeof r.model_id === "string") out.model_id = r.model_id;
	if (typeof r.display === "string") out.display = r.display;
	if (typeof r.variant === "string") out.variant = r.variant;
	if (typeof r.reasoning_effort === "string") out.reasoning_effort = r.reasoning_effort;
	if (typeof r.reasoning === "string") out.reasoning = r.reasoning;
	return Object.keys(out).length ? out : undefined;
}

function projectFinalResponse(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	if (raw.length <= FINAL_RESPONSE_MAX) return raw;
	const head = raw.slice(0, FINAL_RESPONSE_EDGE);
	const tail = raw.slice(-FINAL_RESPONSE_EDGE);
	const middle = raw.slice(FINAL_RESPONSE_EDGE, -FINAL_RESPONSE_EDGE);
	const refs: string[] = [];
	let refChars = 0;
	for (const line of middle.split("\n")) {
		if (!REF_LINE_RE.test(line)) continue;
		if (refChars + line.length + 1 > FINAL_RESPONSE_MAX - FINAL_RESPONSE_EDGE * 2) break;
		refs.push(line);
		refChars += line.length + 1;
	}
	return refs.length ? `${head}\n${refs.join("\n")}\n${tail}` : `${head}\n${tail}`;
}

export function projectRec(raw: unknown): Rec | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	const sp = r.spawn_spec && typeof r.spawn_spec === "object" ? (r.spawn_spec as Record<string, unknown>) : undefined;
	const promptHead = typeof sp?.prompt === "string" ? sp.prompt.slice(0, 600) : "";
	const repo = /^\s*Repo:\s*(\/[^\s;,()]+)/m.exec(promptHead)?.[1];
	const spawn_spec = sp
		? {
				...(typeof sp.cwd === "string" ? { cwd: sp.cwd } : {}),
				...(repo ? { repo } : {}),
				...(sp.isolation !== undefined ? { isolation: Boolean(sp.isolation) } : {}),
			}
		: undefined;
	const rec: Rec = {};
	if (typeof r.task_id === "string") rec.task_id = r.task_id;
	if (typeof r.status === "string") rec.status = r.status;
	if (typeof r.root_session_id === "string") rec.root_session_id = r.root_session_id;
	if (typeof r.created_at === "string") rec.created_at = r.created_at;
	if (typeof r.started_at === "string") rec.started_at = r.started_at;
	if (typeof r.updated_at === "string") rec.updated_at = r.updated_at;
	if (typeof r.terminal_at === "string") rec.terminal_at = r.terminal_at;
	if (typeof r.description === "string") rec.description = r.description.slice(0, 300);
	if (typeof r.task_summary === "string") rec.task_summary = r.task_summary.slice(0, 300);
	if (typeof r.category === "string") rec.category = r.category.slice(0, 120);
	if (typeof r.pid === "number") rec.pid = r.pid;
	if (typeof r.host_pid === "string" || typeof r.host_pid === "number") rec.host_pid = r.host_pid;
	if (typeof r.recovery_deadline_at === "string") rec.recovery_deadline_at = r.recovery_deadline_at;
	if (spawn_spec && Object.keys(spawn_spec).length) rec.spawn_spec = spawn_spec;
	if (typeof r.error_message === "string") rec.error_message = r.error_message.slice(0, 512);
	if (typeof r.terminal_reason === "string") rec.terminal_reason = r.terminal_reason.slice(0, 512);
	if (typeof r.error === "string") rec.error = r.error.slice(0, 512);
	const fr = projectFinalResponse(r.final_response);
	if (fr !== undefined) rec.final_response = fr;
	if (typeof r.model === "string") rec.model = r.model;
	const reqM = projectModel(r.requested_model);
	if (reqM) rec.requested_model = reqM;
	const resM = projectModel(r.resolved_model);
	if (resM) rec.resolved_model = resM;
	const effM = projectModel(r.effective_model);
	if (effM) rec.effective_model = effM;
	if (r.omp === true) rec.omp = true;
	if (typeof r.source === "string") rec.source = r.source;
	if (typeof r.ctx_tokens === "number") rec.ctx_tokens = r.ctx_tokens;
	if (r.ctx_warn === true) rec.ctx_warn = true;
	return rec;
}

export function folderOf(r: Rec): string | undefined {
	const s = r.spawn_spec;
	if (!s) return undefined;
	if (s.repo) return s.repo;
	const repo = s.prompt ? /^\s*Repo:\s*(\/[^\s;,()]+)/m.exec(s.prompt.slice(0, 600))?.[1] : undefined;
	return repo ?? (s.cwd && !s.isolation ? s.cwd : undefined);
}

function recordAt(file: string): Rec | undefined {
	let changed: string;
	try {
		const s = statSync(file);
		changed = `${s.mtimeMs}:${s.size}`;
	} catch {
		return undefined;
	}
	let hit = recCache.get(file);
	if (!hit || hit.stamp !== changed) {
		let rec: Rec | undefined;
		try {
			rec = projectRec(JSON.parse(readFileSync(file, "utf8")));
		} catch {
			rec = undefined;
		}
		hit = { stamp: changed, rec };
		recCache.set(file, hit);
		indexCache.set(file, { stamp: changed, root: rec?.root_session_id, id: rec?.task_id });
	}
	return hit.rec;
}

function indexAt(file: string): IndexEntry | undefined {
	let changed: string;
	try {
		const s = statSync(file);
		changed = `${s.mtimeMs}:${s.size}`;
	} catch {
		return undefined;
	}
	const hit = indexCache.get(file);
	if (hit && hit.stamp === changed) return hit;
	const rec = recordAt(file);
	const entry: IndexEntry = { stamp: changed, root: rec?.root_session_id, id: rec?.task_id };
	indexCache.set(file, entry);
	return entry;
}

function scanTaskDir(tasks: string, store: string): { file: string; store: string; root: string }[] {
	let mtimeMs: number;
	try {
		mtimeMs = statSync(tasks).mtimeMs;
	} catch {
		taskDirCache.delete(tasks);
		return [];
	}
	const hit = taskDirCache.get(tasks);
	if (hit && hit.mtimeMs === mtimeMs) return hit.items;
	const items: { file: string; store: string; root: string }[] = [];
	let names: string[];
	try {
		names = readdirSync(tasks);
	} catch {
		taskDirCache.delete(tasks);
		return [];
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const file = join(tasks, name);
		const idx = indexAt(file);
		if (!idx?.root || !idx.id) continue;
		items.push({ file, store, root: idx.root });
	}
	taskDirCache.set(tasks, { mtimeMs, items });
	return items;
}

function scanOf(projects: string, at: number): Scan {
	const hit = sharedScans.get(projects);
	if (hit && at >= hit.at && at - hit.at < SCAN_TTL_MS) return hit.scan;
	const scan: Scan = new Map();
	let projectNames: string[];
	try {
		projectNames = readdirSync(projects);
	} catch {
		return scan;
	}
	for (const project of projectNames) {
		const store = join(projects, project, "senpi-task");
		const tasks = join(store, "tasks");
		for (const item of scanTaskDir(tasks, store)) {
			const list = scan.get(item.root);
			if (list) list.push({ file: item.file, store: item.store });
			else scan.set(item.root, [{ file: item.file, store: item.store }]);
		}
	}
	sharedScans.set(projects, { at, scan });
	return scan;
}

export function recordsForSession(sessionFile: string, at: number, storeOf: Map<string, string>): Rec[] {
	const root = /_([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/.exec(sessionFile)?.[1];
	const projects = sessionProjects(sessionFile);
	if (!root || !existsSync(projects)) return [];
	const out: Rec[] = [];
	for (const { file, store } of scanOf(projects, at).get(root) ?? []) {
		const rec = recordAt(file);
		if (rec?.root_session_id !== root || !rec.task_id) continue;
		out.push(rec);
		storeOf.set(rec.task_id, store);
	}
	return out;
}

export function findRecordById(id: string, projects: string[], storeOf: Map<string, string>): Rec | undefined {
	const known = storeOf.get(id);
	const stores = known ? [known] : projects.flatMap(p => readdirSync(p).map(n => join(p, n, "senpi-task")));
	for (const store of stores) {
		const rec = recordAt(join(store, "tasks", `${id}.json`));
		if (rec?.task_id !== id) continue;
		storeOf.set(id, store);
		return rec;
	}
	storeOf.delete(id);
	return undefined;
}

export function startFailed(store: string | undefined, id: string): boolean {
	if (!store) return false;
	const file = join(store, "logs", `${id}.jsonl`);
	try {
		if (statSync(file).size > LOG_TAIL_BYTES) return false;
		const text = readFileSync(file, "utf8");
		return text.includes('"task_start_failed"') || !text.includes('"tool_execution"');
	} catch {
		return false;
	}
}

export function readLogTail(store: string | undefined, id: string): string {
	if (!store) return "";
	const file = join(store, "logs", `${id}.jsonl`);
	try {
		const size = statSync(file).size, len = Math.min(size, REPORT_LOG_TAIL_BYTES), buf = Buffer.alloc(len), fd = openSync(file, "r");
		try {
			readSync(fd, buf, 0, len, size - len);
		} finally {
			closeSync(fd);
		}
		return buf.toString("utf8");
	} catch {
		return "";
	}
}

export function trailingReport(lastMessage: string, logTail: string): string | undefined {
	const last = lastMessage.trim();
	if (!last || last.length >= TRAILING_MAX_CHARS || previewSource(last).split("\n").some(l => MARK_LINE.test(l))) return undefined;
	let seenLast = false;
	for (const line of logTail.split("\n").reverse()) {
		let e: { type?: string; payload?: { tool?: string; text?: string } };
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		if (e.type === "tool_execution" && !HOUSEKEEPING_TOOLS.has(e.payload?.tool ?? "")) return undefined;
		if (e.type !== "assistant_message") continue;
		const text = (e.payload?.text ?? "").trim();
		if (!seenLast) {
			seenLast = true;
			if (text !== last) return undefined;
			continue;
		}
		return text.length >= TRAILING_MAX_CHARS && text.length >= REPORT_RATIO * last.length ? text : undefined;
	}
	return undefined;
}

function lastLogEvent(file: string): { type?: string; message?: string } | undefined {
	let size: number, changed: string;
	try {
		const s = statSync(file);
		size = s.size;
		changed = `${s.mtimeMs}:${s.size}`;
	} catch {
		return undefined;
	}
	const hit = sharedLastEvent.get(file);
	if (hit?.stamp === changed) return hit;
	const len = Math.min(size, LOG_TAIL_BYTES);
	const buf = Buffer.alloc(len);
	const fd = openSync(file, "r");
	try {
		readSync(fd, buf, 0, len, size - len);
	} finally {
		closeSync(fd);
	}
	let found: { stamp: string; type?: string; message?: string } = { stamp: changed };
	for (const line of buf.toString("utf8").split("\n").reverse()) {
		try {
			const e = JSON.parse(line) as { type?: string; payload?: { message?: unknown } };
			found = { stamp: changed, type: e.type, ...(typeof e.payload?.message === "string" ? { message: e.payload.message } : {}) };
			break;
		} catch {
			continue;
		}
	}
	sharedLastEvent.set(file, found);
	return found;
}

export function stallOfStore(store: string | undefined, id: string, t: number, stallMs: number, stallErrorMs: number): { reason: string; error?: string; since: number } | undefined {
	if (!store) return undefined;
	const mtime = (file: string) => {
		try {
			return statSync(file).mtimeMs;
		} catch {
			return 0;
		}
	};
	const log = join(store, "logs", `${id}.jsonl`);
	const logAt = mtime(log);
	const dir = join(store, "children", id, "sessions", id);
	let seen = logAt;
	try {
		for (const n of readdirSync(dir)) if (n.endsWith(".jsonl")) seen = Math.max(seen, mtime(join(dir, n)));
	} catch {
		seen = logAt;
	}
	if (!seen) return undefined;
	const last = logAt ? lastLogEvent(log) : undefined;
	if (last?.type && ERROR_EVENTS.has(last.type) && t - logAt >= stallErrorMs) {
		const error = scrub(last.message || last.type).replace(/\s+/g, " ").trim().slice(0, 200);
		return { reason: failureText(error), error, since: logAt };
	}
	if (t - seen >= stallMs) return { reason: `${Math.round((t - seen) / 60_000)}분째 활동이 없어요`, since: seen };
	return undefined;
}
