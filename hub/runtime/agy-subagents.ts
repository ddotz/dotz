import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isNote } from "../i18n.ts";
import { headTail, touchedPath, withTouchedFiles } from "./handover-files.ts";

export const EDIT_TOOLS = ["write_to_file", "replace_file_content", "multi_replace_file_content", "edit_file", "write_file", "create_file", "edit_notebook"];

type Json = Record<string, unknown>;
type ToolCall = { name?: unknown; args?: Record<string, unknown> };

export const AGY_SUBAGENT_CTX_WARN_TOKENS = 260_000;
export const AGY_SUBAGENT_CTX_HARD_TOKENS = 380_000;
const CTX_UPDATE_STEP_TOKENS = 10_000;

export function subagentCtxWarnLimit(): number {
	const raw = Number(process.env.DOTZ_AGY_SUBAGENT_CTX_WARN);
	return Number.isFinite(raw) && raw > 0 ? raw : AGY_SUBAGENT_CTX_WARN_TOKENS;
}

export function subagentCtxHardLimit(): number {
	const raw = Number(process.env.DOTZ_AGY_SUBAGENT_CTX_HARD);
	return Math.max(subagentCtxWarnLimit(), Number.isFinite(raw) && raw > 0 ? raw : AGY_SUBAGENT_CTX_HARD_TOKENS);
}

export type SubagentCtxAlert = {
	id: string;
	convId?: string;
	description?: string;
	ctxTokens: number;
	threshold: number;
};

export type TrackedSubagent = {
	id: string;
	agent?: string;
	description?: string;
	model?: string;
	transcript?: string;
	convId?: string;
	status: "running" | "done" | "failed" | "aborted";
	mtime?: number;
	lastSize?: number;
	tool?: string;
	intent?: string;
	ctxTokens?: number;
	ctxWarn?: boolean;
	ctxWarned?: boolean;
	afterBytes?: number;
	revivedAtBytes?: number;
	subAfterBytes?: number;
};

const SUB_TERMINAL: Record<string, "failed" | "aborted"> = { ERROR: "failed", FAILED: "failed", CANCELLED: "aborted", CANCELED: "aborted" };
const SUBAGENT_CALL_PREFIX_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/i;
const CREATED_SUBAGENT_RE = /^(?:(?:Created|Completed) At:[^\n]*\n)*Created the following subagent:/;
const SUBAGENTS_STOPPED_RE = /All your subagents and background tasks have been stopped\b/i;
const INCOMING_WAKE_RE = /\[Message\][^\n]*\bsender=(?!system\b)/;

export function subagentToolConvId(toolCallId: unknown, sessionId?: string, known?: ReadonlyMap<string, string>): string | undefined {
	if (typeof toolCallId !== "string") return undefined;
	const colon = toolCallId.indexOf(":");
	if (colon <= 0) return undefined;
	const prefix = toolCallId.slice(0, colon);
	if (known?.has(prefix)) return prefix;
	const m = SUBAGENT_CALL_PREFIX_RE.exec(toolCallId);
	return m && m[1] !== sessionId ? m[1] : undefined;
}

export const decodedArg = (v: unknown): unknown => {
	if (typeof v !== "string") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		if (e instanceof SyntaxError) return v;
		throw e;
	}
};

export function readTailText(file: string, maxBytes = 131_072): { mtime: number; size: number; text: string } | undefined {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	}
	const start = Math.max(0, st.size - maxBytes);
	const len = st.size - start;
	if (len <= 0) return { mtime: st.mtimeMs, size: st.size, text: "" };
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const buf = Buffer.allocUnsafe(len);
		const got = readSync(fd, buf, 0, len, start);
		let text = buf.toString("utf8", 0, got);
		if (start > 0) {
			const nl = text.indexOf("\n");
			if (nl >= 0) text = text.slice(nl + 1);
		}
		return { mtime: st.mtimeMs, size: st.size, text };
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export function readTailLines(file: string, maxBytes = 131_072, afterBytes = 0): { mtime: number; size: number; lines: { raw: string; endBytes: number }[] } | undefined {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	}
	if (st.size <= afterBytes) return { mtime: st.mtimeMs, size: st.size, lines: [] };
	const start = Math.max(afterBytes, st.size - maxBytes);
	const len = st.size - start;
	if (len <= 0) return { mtime: st.mtimeMs, size: st.size, lines: [] };
	let buf: Buffer;
	let got = 0;
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		buf = Buffer.allocUnsafe(len);
		got = readSync(fd, buf, 0, len, start);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
	let pos = 0;
	if (start > afterBytes) {
		const nl = buf.indexOf(10, 0);
		if (nl < 0 || nl >= got) return { mtime: st.mtimeMs, size: st.size, lines: [] };
		pos = nl + 1;
	}
	const lines: { raw: string; endBytes: number }[] = [];
	while (pos < got) {
		const nl = buf.indexOf(10, pos);
		const end = nl >= 0 && nl < got ? nl : got;
		const endBytes = start + (nl >= 0 && nl < got ? nl + 1 : end);
		const raw = buf.subarray(pos, end).toString("utf8");
		pos = nl >= 0 && nl < got ? nl + 1 : got;
		if (raw) lines.push({ raw, endBytes });
	}
	return { mtime: st.mtimeMs, size: st.size, lines };
}

function contextTokensFromSteps(steps: readonly Json[]): number | undefined {
	for (let i = steps.length - 1; i >= 0; i--) {
		const step = steps[i]!;
		if (step.type === "CHECKPOINT") return undefined;
		if (step.type !== "PLANNER_RESPONSE") continue;
		const input = typeof step.input_tokens === "number" && Number.isFinite(step.input_tokens) ? step.input_tokens : 0;
		const cr = typeof step.cache_read_tokens === "number" && Number.isFinite(step.cache_read_tokens) ? step.cache_read_tokens : 0;
		const ctx = input + cr;
		if (ctx > 0) return ctx;
	}
	return undefined;
}

export function latestSubagentContextTokens(lines: readonly { raw: string }[]): number | undefined {
	const steps: Json[] = [];
	for (const { raw } of lines) {
		try {
			steps.push(JSON.parse(raw));
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
	}
	return contextTokensFromSteps(steps);
}

export function pollSubagentTranscript(s: TrackedSubagent, parentHeard: boolean, ctxWarnLimit = subagentCtxWarnLimit()): Partial<TrackedSubagent> | undefined {
	if (s.status !== "running") return undefined;
	if (!s.transcript) return parentHeard ? { status: "done" } : undefined;
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(s.transcript);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return parentHeard ? { status: "done" } : undefined;
		throw e;
	}
	if (s.subAfterBytes !== undefined && st.size <= s.subAfterBytes) return parentHeard ? { status: "done" } : undefined;
	if (s.mtime === st.mtimeMs && s.lastSize === st.size && !parentHeard) return undefined;
	s.mtime = st.mtimeMs;
	s.lastSize = st.size;
	const tail = readTailLines(s.transcript);
	if (!tail) return parentHeard ? { status: "done" } : undefined;
	const parsed: { step: Json; endBytes: number }[] = [];
	for (const entry of tail.lines) {
		try {
			parsed.push({ step: JSON.parse(entry.raw), endBytes: entry.endBytes });
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
	}
	const ctxTokens = contextTokensFromSteps(parsed.map(p => p.step));
	const ctxWarn = ctxTokens !== undefined && ctxTokens >= ctxWarnLimit;
	const ctxPatch: Partial<TrackedSubagent> = {
		...(ctxTokens !== undefined ? { ctxTokens } : {}),
		...(ctxWarn ? { ctxWarn: true } : {}),
	};
	const ctxChanged = ctxTokens !== undefined && (s.ctxTokens === undefined || (ctxWarn && !s.ctxWarn) || Math.abs(ctxTokens - s.ctxTokens) >= CTX_UPDATE_STEP_TOKENS);
	const openTasks = new Set<string>();
	let pendingSubagent = 0;
	let pendingSchedule = 0;
	let lastCallNames = new Set<string>();
	for (const { step } of parsed) {
		const content = String(step.content ?? "");
		if (step.type === "USER_INPUT") {
			pendingSubagent = 0;
			pendingSchedule = 0;
			lastCallNames = new Set();
		} else if (step.type === "PLANNER_RESPONSE") {
			const calls = Array.isArray(step.tool_calls) ? (step.tool_calls as ToolCall[]) : [];
			lastCallNames = new Set(calls.map(c => String(c.name ?? "")));
			for (const c of calls) {
				if (c.name === "invoke_subagent") pendingSubagent++;
				else if (c.name === "schedule") pendingSchedule++;
			}
		} else if (step.type === "GENERIC" && String(step.status ?? "").toUpperCase() === "RUNNING") {
			const tid = /task id:\s*([^\s\n]+)/.exec(content)?.[1];
			if (tid) {
				openTasks.add(tid);
				if (pendingSchedule > 0 && lastCallNames.has("schedule") && !lastCallNames.has("run_command")) pendingSchedule--;
			}
		} else if (step.type === "GENERIC" && CREATED_SUBAGENT_RE.test(content)) {
			const convId = /"conversationId"\s*:\s*"([^"]+)"/.exec(content)?.[1];
			if (convId) {
				openTasks.add(convId);
				if (pendingSubagent > 0) pendingSubagent--;
			}
		} else if (step.type === "SYSTEM_MESSAGE") {
			if (/\bsender=system\b/.test(content) && SUBAGENTS_STOPPED_RE.test(content)) {
				openTasks.clear();
				pendingSubagent = 0;
				pendingSchedule = 0;
				continue;
			}
			const sender = /\bsender=([^\s\n]+)/.exec(content)?.[1];
			if (sender && openTasks.delete(sender)) continue;
			if (sender && /^[0-9a-f-]{36}$/i.test(sender)) {
				if (pendingSubagent > 0) pendingSubagent--;
			} else if (pendingSchedule > 0) {
				pendingSchedule--;
			} else if (pendingSubagent > 0) {
				pendingSubagent--;
			}
		}
	}
	const hasPendingAsync = openTasks.size > 0 || pendingSubagent > 0 || pendingSchedule > 0;
	const minBytes = s.subAfterBytes ?? 0;
	const lastIdx = parsed.length - 1;
	for (let i = lastIdx; i >= Math.max(0, parsed.length - 15); i--) {
		const { step, endBytes } = parsed[i]!;
		if (minBytes > 0 && endBytes <= minBytes) break;
		if (step.type === "USER_INPUT") break;
		if (step.type === "SYSTEM_MESSAGE") {
			if (INCOMING_WAKE_RE.test(String(step.content ?? ""))) break;
			continue;
		}
		if (step.type !== "PLANNER_RESPONSE") continue;
		const terminal = SUB_TERMINAL[String(step.status ?? "").toUpperCase()];
		if (terminal) return { status: terminal, ...ctxPatch };
		const calls = Array.isArray(step.tool_calls) ? (step.tool_calls as ToolCall[]) : [];
		if (calls.length) {
			const last = calls.at(-1)!;
			const tool = typeof last.name === "string" ? last.name : undefined;
			const rawIntent = decodedArg(last.args?.toolSummary);
			const intent = typeof rawIntent === "string" && rawIntent.trim() ? rawIntent.trim() : undefined;
			if (parentHeard && tool === "send_message") return { status: "done", ...ctxPatch };
			if (tool !== s.tool || intent !== s.intent || ctxChanged) return { status: "running", tool, intent, ...ctxPatch };
			return undefined;
		}
		if (parentHeard) return { status: "done", ...ctxPatch };
		if (step.status === "DONE" && !hasPendingAsync) return { status: "done", ...ctxPatch };
		return ctxChanged ? { status: "running", ...ctxPatch } : undefined;
	}
	return parentHeard ? { status: "done", ...ctxPatch } : ctxChanged ? { status: "running", ...ctxPatch } : undefined;
}

export type ParentScanResult = {
	stamp: string;
	size: number;
	created: { convId: string; transcript?: string }[];
	createdAt: Map<string, number>;
	replied: Set<string>;
	repliedAt: Map<string, number>;
	aborted: Set<string>;
	stoppedAt?: number;
	bgTasks: Map<string, number>;
	bgTasksDone: Map<string, number>;
};

export function scanParentTranscript(file: string, prevStamp?: string): ParentScanResult | undefined {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") {
			return { stamp: "", size: 0, created: [], createdAt: new Map(), replied: new Set(), repliedAt: new Map(), aborted: new Set(), bgTasks: new Map(), bgTasksDone: new Map() };
		}
		throw e;
	}
	const stamp = `${st.mtimeMs}:${st.size}`;
	if (prevStamp !== undefined && prevStamp === stamp) return undefined;
	const tail = readTailLines(file, 262_144);
	const created: { convId: string; transcript?: string }[] = [];
	const createdAt = new Map<string, number>();
	const replied = new Set<string>();
	const repliedAt = new Map<string, number>();
	const aborted = new Set<string>();
	const bgTasks = new Map<string, number>();
	const bgTasksDone = new Map<string, number>();
	let stoppedAt: number | undefined;
	if (!tail) return { stamp, size: st.size, created, createdAt, replied, repliedAt, aborted, stoppedAt, bgTasks, bgTasksDone };
	const seen = new Set<string>();
	const live = new Set<string>();
	for (const { raw, endBytes } of tail.lines) {
		let step: Json;
		try {
			step = JSON.parse(raw);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		const content = String(step.content ?? "");
		if (step.type === "GENERIC" && CREATED_SUBAGENT_RE.test(content)) {
			const convId = /"conversationId"\s*:\s*"([^"]+)"/.exec(content)?.[1];
			const uri = /"logAbsoluteUri"\s*:\s*"file:\/\/([^"]+)"/.exec(content)?.[1];
			if (convId) {
				createdAt.set(convId, endBytes);
				if (!seen.has(convId)) {
					seen.add(convId);
					created.push({ convId, ...(uri ? { transcript: decodeURIComponent(uri) } : {}) });
					live.add(convId);
				}
			}
		} else if (step.type === "GENERIC" && String(step.status ?? "").toUpperCase() === "RUNNING") {
			const tid = /task id:\s*([^\s\n]+)/.exec(content)?.[1];
			if (tid) bgTasks.set(tid, endBytes);
		} else if (step.type === "SYSTEM_MESSAGE") {
			const sender = /\bsender=([0-9a-f-]{36})\b/.exec(content)?.[1];
			if (sender) {
				replied.add(sender);
				repliedAt.set(sender, endBytes);
				live.delete(sender);
				aborted.delete(sender);
			} else if (/\bsender=system\b/.test(content) && SUBAGENTS_STOPPED_RE.test(content)) {
				stoppedAt = endBytes;
				for (const cid of live) aborted.add(cid);
				live.clear();
				bgTasks.clear();
			} else {
				const taskSender = /\bsender=([^\s\n]+)/.exec(content)?.[1];
				if (taskSender && taskSender !== "system") {
					bgTasks.delete(taskSender);
					bgTasksDone.set(taskSender, endBytes);
				}
			}
		}
	}
	return { stamp, size: tail.size, created, createdAt, replied, repliedAt, aborted, stoppedAt, bgTasks, bgTasksDone };
}

export type ParentSubState = {
	stamp?: string;
	replied: Set<string>;
	repliedAt?: Map<string, number>;
	createdAt?: Map<string, number>;
	aborted: Set<string>;
	stoppedAt?: number;
	bgTasksDone?: Map<string, number>;
};

export function seedParentSubagents(file: string, claimedConvs: Set<string>, state: ParentSubState): void {
	const scanned = scanParentTranscript(file);
	if (!scanned || !scanned.stamp) return;
	state.stamp = scanned.stamp;
	state.repliedAt ??= new Map();
	state.createdAt ??= new Map();
	state.bgTasksDone ??= new Map();
	for (const item of scanned.created) claimedConvs.add(item.convId);
	for (const [id, at] of scanned.createdAt) state.createdAt.set(id, at);
	for (const [id, at] of scanned.repliedAt) state.repliedAt.set(id, at);
	for (const [id, at] of scanned.bgTasksDone) state.bgTasksDone.set(id, at);
	for (const id of scanned.replied) state.replied.add(id);
	for (const id of scanned.aborted) state.aborted.add(id);
	if (scanned.stoppedAt !== undefined) state.stoppedAt = scanned.stoppedAt;
}

export function syncAndPollSubagents(
	file: string,
	subagents: Map<string, TrackedSubagent>,
	subByConv: Map<string, string>,
	claimedConvs: Set<string>,
	isToolOpen: (id: string) => boolean,
	state: ParentSubState,
	ctxWarnLimit = subagentCtxWarnLimit(),
): { updates: { id: string; status: TrackedSubagent["status"]; name?: string; transcript?: string; tool?: string; intent?: string; ctxTokens?: number; ctxWarn?: boolean }[]; ended: string[]; active: number; scanned?: ParentScanResult; ctxAlerts: SubagentCtxAlert[] } {
	const updates: { id: string; status: TrackedSubagent["status"]; name?: string; transcript?: string; tool?: string; intent?: string; ctxTokens?: number; ctxWarn?: boolean }[] = [];
	const ctxAlerts: SubagentCtxAlert[] = [];
	state.repliedAt ??= new Map();
	state.createdAt ??= new Map();
	state.bgTasksDone ??= new Map();
	const scanned = scanParentTranscript(file, state.stamp);
	if (scanned) {
		state.stamp = scanned.stamp;
		for (const [id, at] of scanned.createdAt) state.createdAt.set(id, Math.max(state.createdAt.get(id) ?? 0, at));
		for (const [id, at] of scanned.repliedAt) {
			state.repliedAt.set(id, Math.max(state.repliedAt.get(id) ?? 0, at));
			state.replied.add(id);
			if (state.stoppedAt === undefined || at > state.stoppedAt) state.aborted.delete(id);
		}
		for (const [id, at] of scanned.bgTasksDone) state.bgTasksDone.set(id, Math.max(state.bgTasksDone.get(id) ?? 0, at));
		if (scanned.stoppedAt !== undefined) state.stoppedAt = Math.max(state.stoppedAt ?? 0, scanned.stoppedAt);
		for (const id of scanned.aborted) {
			const repAt = state.repliedAt.get(id);
			if (repAt === undefined || (state.stoppedAt !== undefined && repAt <= state.stoppedAt)) state.aborted.add(id);
		}
		const unresolved = [...subagents.values()].filter(s => s.status === "running" && !s.convId && !isToolOpen(s.id));
		for (const item of scanned.created) {
			if (claimedConvs.has(item.convId)) continue;
			const target = unresolved.shift();
			if (!target) break;
			claimedConvs.add(item.convId);
			target.convId = item.convId;
			subByConv.set(item.convId, target.id);
			if (item.transcript) target.transcript = item.transcript;
			updates.push({ id: target.id, status: "running", name: item.convId, ...(target.transcript ? { transcript: target.transcript } : {}) });
		}
	}
	let active = 0;
	const ended: string[] = [];
	for (const s of subagents.values()) {
		if (s.status !== "running") continue;
		const minReplyBytes = s.revivedAtBytes ?? 0;
		const replyAt = s.convId ? state.repliedAt.get(s.convId) : undefined;
		const heard = Boolean(s.convId && (replyAt !== undefined ? replyAt > minReplyBytes : minReplyBytes === 0 && state.replied.has(s.convId)));
		const createdAt = s.convId ? state.createdAt.get(s.convId) : undefined;
		const spawnOrReviveAt = Math.max(s.afterBytes ?? 0, s.revivedAtBytes ?? 0, createdAt ?? 0);
		const bulkStopped = state.stoppedAt !== undefined && state.stoppedAt > spawnOrReviveAt;
		const abortedInTail = Boolean(s.convId && state.aborted.has(s.convId) && (s.revivedAtBytes === undefined || (state.stoppedAt ?? 0) > s.revivedAtBytes));
		if (!heard && (bulkStopped || abortedInTail)) {
			s.status = "aborted";
			updates.push({ id: s.id, status: "aborted", ...(s.convId ? { name: s.convId } : {}) });
			ended.push(s.id);
			continue;
		}
		const next = pollSubagentTranscript(s, heard, ctxWarnLimit);
		if (next) {
			if (next.status) s.status = next.status;
			if (next.tool !== undefined) s.tool = next.tool;
			if (next.intent !== undefined) s.intent = next.intent;
			if (next.ctxTokens !== undefined) s.ctxTokens = next.ctxTokens;
			if (next.ctxWarn) s.ctxWarn = true;
			updates.push({
				id: s.id,
				status: s.status,
				...(s.tool ? { tool: s.tool } : {}),
				...(s.intent ? { intent: s.intent } : {}),
				...(s.ctxTokens !== undefined ? { ctxTokens: s.ctxTokens } : {}),
				...(s.ctxWarn ? { ctxWarn: true } : {}),
			});
			if (s.status === "running" && s.ctxTokens !== undefined && s.ctxTokens >= ctxWarnLimit && !s.ctxWarned) {
				s.ctxWarned = true;
				ctxAlerts.push({ id: s.id, ...(s.convId ? { convId: s.convId } : {}), ...(s.description ? { description: s.description } : {}), ctxTokens: s.ctxTokens, threshold: ctxWarnLimit });
			}
			if (s.status !== "running") ended.push(s.id);
		}
		if (s.status === "running") active++;
	}
	return { updates, ended, active, scanned, ctxAlerts };
}

export function readLastCompactionSummary(file: string): string | undefined {
	const tailRead = readTailText(file, 512 * 1024);
	if (!tailRead) return undefined;
	const lines = tailRead.text.trimEnd().split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		let step: Json;
		try {
			step = JSON.parse(lines[i]!);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		if (step.type === "CHECKPOINT" && typeof step.content === "string" && step.content.trim()) return step.content.trim();
	}
	return undefined;
}

/** True when a real user/assistant turn came after the last CHECKPOINT (or none exists yet): pre-compact is worthwhile. */
export function readSummaryStale(file: string): boolean {
	const tailRead = readTailText(file, 512 * 1024);
	if (!tailRead) return false;
	const lines = tailRead.text.trimEnd().split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		let step: Json;
		try {
			step = JSON.parse(lines[i]!);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		if (step.type === "CHECKPOINT" && typeof step.content === "string" && step.content.trim()) return false;
		if (step.type === "USER_INPUT" || step.type === "PLANNER_RESPONSE") return true;
	}
	return false;
}

export function readRecentExchanges(file: string): string | undefined {
	const tailRead = readTailText(file, 512 * 1024);
	if (!tailRead) return undefined;
	const turns: string[] = [];
	const files: string[] = [];
	for (const line of tailRead.text.split("\n")) {
		let step: Json;
		try {
			step = JSON.parse(line);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		const calls = Array.isArray(step.tool_calls) ? (step.tool_calls as ToolCall[]) : [];
		for (const c of calls) {
			const p = EDIT_TOOLS.includes(String(c.name)) ? touchedPath(decodedArg(c.args?.Path ?? c.args?.TargetFile)) : undefined;
			if (p) files.push(p);
		}
		if (step.type === "SYSTEM_MESSAGE") {
			const m = /\[Message\][^\n]*\bsender=([^\s\n]+)[^\n]*\bcontent=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>|$)/.exec(String(step.content ?? ""));
			const body = m?.[2]?.trim();
			if (body) turns.push(`SUBAGENT(${m![1]}): ${headTail(body, 1200)}`);
			continue;
		}
		const user = step.type === "USER_INPUT" && step.source === "USER_EXPLICIT";
		if (!user && (step.type !== "PLANNER_RESPONSE" || calls.length)) continue;
		const content = String(step.content ?? "");
		const t = (user ? (content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/)?.[1] ?? "") : content).trim();
		if (!t || t === "/compact" || isNote(t, "youAre") || t.includes("\n[dotz lane ")) continue;
		turns.push(`${user ? "IN" : "YOU"}: ${headTail(t, 700)}`);
	}
	const tail: string[] = [];
	for (let i = turns.length - 1, size = 0; i >= 0 && size + turns[i]!.length < 9000; size += turns[i]!.length, i--) tail.unshift(turns[i]!);
	return withTouchedFiles(tail.join("\n\n"), files);
}
