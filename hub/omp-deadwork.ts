import { closeSync, openSync, readSync, statSync, type Stats } from "node:fs";

/** One background task worker of an omp session, as the session file and its transcript show it. */
export type OmpWorker = {
	/** One run of the worker, `<name>~<start>`: omp hands a name out again for a revived or later worker, and the hub keeps state per id. */
	id: string;
	/** The name omp knows it by: `write agent://<name>` messages or revives it. */
	name: string;
	description: string;
	started_at: number;
	/** Its last sign of life: the last write of its transcript, else its start. */
	ended_at: number;
	/** The provider error its transcript ends on (ompFailedWork only). */
	error?: string;
};

type Run = { name: string; at: number; what: string; transcript?: string };
type FileKind = "omp" | "agy" | "other";
type Seen = { kind: FileKind; size: number; mtimeMs: number; offset: number; anchor: string; open: Map<string, Run>; known: Map<string, Run>; pending: string[] };
type Job = { id?: string; jobId?: string; agentId?: string; agentUrlId?: string; type?: string; status?: string };
type AgyCall = { name?: string; args?: Record<string, unknown> };
type Entry = {
	type?: string;
	customType?: string;
	timestamp?: string;
	created_at?: string;
	status?: string;
	content?: string;
	error?: string;
	error_message?: string;
	tool_calls?: AgyCall[];
	details?: { jobs?: Job[] };
	message?: {
		role?: string;
		toolName?: string;
		stopReason?: string;
		errorMessage?: string;
		details?: {
			async?: { type?: string };
			progress?: { id?: string; assignment?: string; task?: string }[];
			op?: string;
			jobs?: Job[];
			message?: { op?: string; receipts?: { to?: string; outcome?: string }[] };
		};
	};
};

const CHUNK = 1 << 20;
const ANCHOR_BYTES = 64;
const CACHE_MAX = 64;
const TAIL_START = 64 * 1024;
const TAIL_MAX = 4 * 1024 * 1024;
const SUMMARY_CHARS = 100;
const ERROR_CHARS = 300;
const SETTLED = new Set(["completed", "failed", "cancelled"]);
const NEWLINE = 10;

// why(vendor): omp@18.22.0 starts every session file it writes with a `title` entry padded for rewriting in place; OmO's and Claude's start with `session` or another entry (hub/runtime/fixtures/omp-sessions/killed)
const OMP_HEADER = '{"type":"title"';
const AGY_HEADER_RE = /"type"\s*:\s*"(?:USER_INPUT|PLANNER_RESPONSE|SYSTEM_MESSAGE|GENERIC|CHECKPOINT)"/;
const AGY_TRANSCRIPT_RE = /^(.*[/\\]brain)[/\\][^/\\]+[/\\]\.system_generated[/\\]logs[/\\]transcript\.jsonl$/;
const CREATED_SUBAGENT_RE = /^(?:(?:Created|Completed) At:[^\n]*\n)*Created the following subagent:/;
const SUBAGENTS_STOPPED_RE = /All your subagents and background tasks have been stopped\b/i;
// why(vendor): omp@18.22.0 appends this assistant entry to a worker's transcript when its process ended mid-turn; it is no answer of the model (hub/runtime/fixtures/omp-sessions/torn)
const EXIT_MARK = /^Previous OMP process exited/;

const seen = new Map<string, Seen>();
const tails = new Map<string, { stamp: string; error?: string }>();

const safeName = (name: unknown): name is string => typeof name === "string" && name !== "" && name !== "." && name !== ".." && !/[\\/]/.test(name);
const transcriptOf = (file: string, name: string): string => (file.endsWith(".jsonl") ? `${file.slice(0, -".jsonl".length)}/${name}.jsonl` : "");
const agyTranscriptOf = (file: string, convId: string): string | undefined => {
	const m = AGY_TRANSCRIPT_RE.exec(file);
	return m ? `${m[1]}/${convId}/.system_generated/logs/transcript.jsonl` : undefined;
};
const parseAgyArg = (v: unknown): unknown => {
	if (typeof v !== "string") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		if (e instanceof SyntaxError) return v;
		throw e;
	}
};

function mtimeOf(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
}

function summary(text: string | undefined): string {
	const lines = (text ?? "").split("\n").map(l => l.trim()).filter(Boolean);
	const heading = lines.findIndex(l => /^#+\s*(?:change|goal|task)\b/i.test(l));
	const line = lines.slice(heading + 1).find(l => !l.startsWith("#")) ?? lines.find(l => !l.startsWith("#")) ?? "";
	const plain = line.replace(/^(?:[-*]|\d+[.)])\s+/, "");
	return plain.length > SUMMARY_CHARS ? `${plain.slice(0, SUMMARY_CHARS)}…` : plain;
}

const nameOf = (j: Job): string | undefined => j.agentUrlId ?? j.agentId ?? j.jobId ?? j.id;

// why(vendor): omp@18.22.0 persists a background task as a `task` tool result whose details.async.type is "task" and details.progress lists the agents it spawned; its result comes back as a `custom_message` of type `async-result` (details.jobs[].agentId), or is consumed by the `wait` tool (details.jobs[].agentUrlId, status settled) and then has no async-result; `write agent://<name>` wakes a finished agent again (receipt outcome "woken") and its next result is another async-result for the same agent (hub/runtime/fixtures/omp-sessions/{killed,finished,waited,revived})
function apply(s: Seen, line: string): void {
	const delivered = line.includes('"customType":"async-result"');
	if (!delivered && !(line.includes('"role":"toolResult"') && (line.includes('"toolName":"task"') || line.includes('"toolName":"wait"') || line.includes('"outcome":"woken"')))) return;
	let e: Entry;
	try {
		e = JSON.parse(line) as Entry;
	} catch {
		return;
	}
	const at = Date.parse(e.timestamp ?? "");
	if (!(at > 0)) return;
	const settle = (jobs: Job[] | undefined): void => {
		for (const j of jobs ?? []) {
			const name = nameOf(j);
			if ((j.type ?? "task") === "task" && (j.status === undefined || SETTLED.has(j.status)) && name) s.open.delete(name);
		}
	};
	const start = (run: Run): void => {
		s.open.set(run.name, run);
		s.known.set(run.name, run);
	};
	if (e.type === "custom_message" && e.customType === "async-result") return settle(e.details?.jobs);
	const m = e.message;
	const d = m?.details;
	if (m?.role !== "toolResult" || !d) return;
	if (m.toolName === "task" && d.async?.type === "task") {
		for (const p of d.progress ?? []) if (safeName(p.id)) start({ name: p.id, at, what: summary(p.assignment ?? p.task) });
	} else if (m.toolName === "wait" && d.op === "wait") settle(d.jobs);
	else if (m.toolName === "write" && d.message?.op === "send") {
		for (const r of d.message.receipts ?? []) {
			const was = r.outcome === "woken" && safeName(r.to) ? s.known.get(r.to) : undefined;
			if (was) start({ ...was, at });
		}
	}
}

function applyAgy(s: Seen, line: string, file: string): void {
	if (!line.includes("invoke_subagent") && !line.includes("Created the following subagent:") && !line.includes('"SYSTEM_MESSAGE"') && !line.includes("manage_subagents") && !line.includes("send_message")) return;
	let e: Entry;
	try {
		e = JSON.parse(line) as Entry;
	} catch (err) {
		if (err instanceof SyntaxError) return;
		throw err;
	}
	const parsed = Date.parse(e.created_at ?? e.timestamp ?? "");
	const at = parsed > 0 ? parsed : (s.mtimeMs || mtimeOf(file));
	if (!(at > 0)) return;
	const start = (run: Run): void => {
		s.open.set(run.name, run);
		s.known.set(run.name, run);
	};
	if (e.type === "PLANNER_RESPONSE" && Array.isArray(e.tool_calls)) {
		for (const tc of e.tool_calls) {
			if (tc.name === "invoke_subagent") {
				const role = parseAgyArg(tc.args?.Role);
				const prompt = parseAgyArg(tc.args?.Prompt);
				const what = typeof role === "string" && role.trim() ? role.trim().slice(0, SUMMARY_CHARS) : summary(typeof prompt === "string" ? prompt : undefined);
				s.pending.push(what);
			} else if (tc.name === "manage_subagents") {
				const action = parseAgyArg(tc.args?.Action);
				if (action === "kill_all") s.open.clear();
				else if (action === "kill") {
					const ids = parseAgyArg(tc.args?.ConversationIds);
					if (Array.isArray(ids)) for (const cid of ids) s.open.delete(String(cid));
				}
			} else if (tc.name === "send_message") {
				const to = parseAgyArg(tc.args?.Recipient);
				const was = safeName(to) ? s.known.get(to) : undefined;
				if (was) start({ ...was, at });
			}
		}
		return;
	}
	const content = typeof e.content === "string" ? e.content : "";
	if (e.type === "GENERIC" && CREATED_SUBAGENT_RE.test(content)) {
		const convId = /"conversationId"\s*:\s*"([^"]+)"/.exec(content)?.[1];
		const uri = /"logAbsoluteUri"\s*:\s*"file:\/\/([^"]+)"/.exec(content)?.[1];
		const what = s.pending.shift() ?? "";
		if (!safeName(convId)) return;
		const transcript = uri ? decodeURIComponent(uri) : agyTranscriptOf(file, convId);
		start({ name: convId, at, what, ...(transcript ? { transcript } : {}) });
	} else if (e.type === "SYSTEM_MESSAGE") {
		const sender = /\bsender=([0-9a-f-]{36})\b/i.exec(content)?.[1] ?? /\bsender=([^\s\n]+)/.exec(content)?.[1];
		if (sender && s.open.has(sender)) s.open.delete(sender);
		else if (/\bsender=system\b/.test(content) && SUBAGENTS_STOPPED_RE.test(content)) s.open.clear();
	}
}

function anchorAt(fd: number, offset: number): string {
	const len = Math.min(ANCHOR_BYTES, offset);
	const buf = Buffer.alloc(len);
	readSync(fd, buf, 0, len, offset - len);
	return buf.toString("latin1");
}

function fileKind(fd: number): FileKind {
	const buf = Buffer.alloc(512);
	const n = readSync(fd, buf, 0, buf.length, 0);
	if (n <= 0) return "other";
	const head = buf.toString("utf8", 0, n);
	if (head.startsWith(OMP_HEADER)) return "omp";
	const first = head.split("\n", 1)[0] ?? "";
	return first.startsWith("{") && AGY_HEADER_RE.test(first) ? "agy" : "other";
}

function readNew(fd: number, s: Seen, size: number, file: string): void {
	let carry = Buffer.alloc(0);
	for (let at = s.offset; at < size; ) {
		const chunk = Buffer.alloc(Math.min(CHUNK, size - at));
		const n = readSync(fd, chunk, 0, chunk.length, at);
		if (n <= 0) break;
		at += n;
		const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
		let from = 0;
		for (let nl = data.indexOf(NEWLINE, from); nl >= 0; nl = data.indexOf(NEWLINE, from)) {
			const line = data.toString("utf8", from, nl);
			if (s.kind === "omp") apply(s, line);
			else if (s.kind === "agy") applyAgy(s, line, file);
			from = nl + 1;
		}
		carry = data.subarray(from);
		s.offset = at - carry.length;
	}
	s.anchor = anchorAt(fd, s.offset);
}

function scan(file: string): Seen | undefined {
	let st: Stats;
	try {
		st = statSync(file);
	} catch {
		return undefined;
	}
	let s = seen.get(file);
	if (!s || s.size !== st.size || s.mtimeMs !== st.mtimeMs) {
		try {
			const fd = openSync(file, "r");
			try {
				if (s && (st.size < s.offset || anchorAt(fd, s.offset) !== s.anchor)) s = undefined;
				s ??= { kind: fileKind(fd), size: 0, mtimeMs: st.mtimeMs, offset: 0, anchor: "", open: new Map(), known: new Map(), pending: [] };
				s.mtimeMs = st.mtimeMs;
				if (s.kind !== "other") readNew(fd, s, st.size, file);
				s.size = st.size;
			} finally {
				closeSync(fd);
			}
		} catch {
			return undefined;
		}
	}
	seen.delete(file);
	seen.set(file, s);
	if (seen.size > CACHE_MAX) seen.delete(seen.keys().next().value!);
	return s;
}

function lastError(path: string): string | undefined {
	let st: Stats;
	try {
		st = statSync(path);
	} catch {
		return undefined;
	}
	const stamp = `${st.mtimeMs}:${st.size}`;
	const hit = tails.get(path);
	if (hit?.stamp === stamp) return hit.error;
	let error: string | undefined;
	try {
		const fd = openSync(path, "r");
		try {
			error = failedAnswer(fd, st.size);
		} finally {
			closeSync(fd);
		}
	} catch {
		error = undefined;
	}
	tails.delete(path);
	tails.set(path, { stamp, error });
	if (tails.size > CACHE_MAX * 4) tails.delete(tails.keys().next().value!);
	return error;
}

function failedAnswer(fd: number, size: number): string | undefined {
	for (let window = TAIL_START; ; window *= 4) {
		const len = Math.min(size, window);
		const buf = Buffer.alloc(len);
		readSync(fd, buf, 0, len, size - len);
		const lines = buf.toString("utf8").split("\n");
		if (len < size) lines.shift();
		for (const line of lines.reverse()) {
			const hasOmp = line.includes('"role":"assistant"');
			const hasAgy = line.includes('"PLANNER_RESPONSE"');
			if (!hasOmp && !hasAgy) continue;
			let e: Entry;
			try {
				e = JSON.parse(line) as Entry;
			} catch (err) {
				if (err instanceof SyntaxError) continue;
				throw err;
			}
			if (e.type === "PLANNER_RESPONSE") {
				const st = String(e.status ?? "").toUpperCase();
				if (st !== "ERROR" && st !== "FAILED") return undefined;
				const text = e.error || e.error_message || e.content || "agy subagent failed";
				return text.replace(/\s+/g, " ").trim().slice(0, ERROR_CHARS);
			}
			const m = e.message;
			if (m?.role !== "assistant" || EXIT_MARK.test(m.errorMessage ?? "")) continue;
			return m.stopReason === "error" && m.errorMessage ? m.errorMessage.replace(/\s+/g, " ").trim().slice(0, ERROR_CHARS) : undefined;
		}
		if (len >= size || window >= TAIL_MAX) return undefined;
	}
}

const workerOf = (run: Run, ended: number): OmpWorker => ({
	id: `${run.name}~${run.at.toString(36)}`,
	name: run.name,
	description: run.what ? `${run.name}: ${run.what}` : run.name,
	started_at: run.at,
	ended_at: ended,
});

/**
 * The workers an omp session file shows spawned (or woken again) with no result after them, whose process is gone: omp keeps its job table in
 * memory, so a kill, a crash or a restart leaves them out of every later turn. `live` is when the process now running the session started
 * (ms), undefined with none: a worker spawned since then is that process's own and still runs. Only workers younger than `maxAgeMs` count.
 * A file that is not omp's has none.
 */
export function ompDeadWork(file: string, live: number | undefined, w: { now: number; maxAgeMs: number }): OmpWorker[] {
	const out: OmpWorker[] = [];
	for (const run of scan(file)?.open.values() ?? []) {
		if (live !== undefined && run.at >= live) continue;
		const ended = Math.max(run.at, mtimeOf(run.transcript ?? transcriptOf(file, run.name)));
		if (w.now - ended < w.maxAgeMs) out.push(workerOf(run, ended));
	}
	return out;
}

/**
 * The workers of an omp session whose transcript ends on a failed model request, silent for `quietMs` since (a retry or a fallback that followed
 * it would have written), whatever became of their result: what a lane waits on after a provider outage (hub/lanereconnect.ts), the way OmO's
 * task log ends on its error event. `error` is the provider's own text.
 */
export function ompFailedWork(file: string, w: { now: number; maxAgeMs: number; quietMs: number }): OmpWorker[] {
	const out: OmpWorker[] = [];
	for (const run of scan(file)?.known.values() ?? []) {
		if (w.now - run.at >= w.maxAgeMs) continue;
		const path = run.transcript ?? transcriptOf(file, run.name);
		const wrote = mtimeOf(path);
		const quiet = w.now - wrote;
		if (!wrote || quiet < w.quietMs || quiet >= w.maxAgeMs) continue;
		const error = lastError(path);
		if (error) out.push({ ...workerOf(run, wrote), error });
	}
	return out;
}
