import { statSync } from "node:fs";
import { isNote } from "../i18n.ts";
import type { BgTaskKind } from "./agy-bg-tasks.ts";
import { AGY_SUBAGENT_CTX_HARD_TOKENS, AGY_SUBAGENT_CTX_WARN_TOKENS, decodedArg, EDIT_TOOLS, latestSubagentContextTokens, readDeltaLines, readTailLines, readTailText, subagentCtxHardLimit, subagentCtxWarnLimit } from "./agy-subagent-tail.ts";
import { headTail, touchedPath, withTouchedFiles } from "./handover-files.ts";

export { AGY_SUBAGENT_CTX_HARD_TOKENS, AGY_SUBAGENT_CTX_WARN_TOKENS, decodedArg, EDIT_TOOLS, latestSubagentContextTokens, readDeltaLines, readTailLines, readTailText, subagentCtxHardLimit, subagentCtxWarnLimit };

type Json = Record<string, unknown>;
type ToolCall = { name?: unknown; args?: Record<string, unknown> };

const CTX_UPDATE_STEP_TOKENS = 10_000;

export type SubagentCtxAlert = {
	id: string;
	convId?: string;
	description?: string;
	ctxTokens: number;
	threshold: number;
};

type SubagentPollState = {
	file: string;
	offset: number;
	ctxTokens?: number;
	openTasks: Set<string>;
	pendingSubagent: number;
	pendingSchedule: number;
	lastCallNames: Set<string>;
	recentSteps: { step: Json; endBytes: number }[];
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
	pollState?: SubagentPollState;
};

const SUB_TERMINAL: Record<string, "failed" | "aborted"> = { ERROR: "failed", FAILED: "failed", CANCELLED: "aborted", CANCELED: "aborted" };
const SUBAGENT_CALL_PREFIX_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/i;
const CREATED_SUBAGENT_RE = /^(?:(?:Created|Completed) At:[^\n]*\n)*Created the following subagent:/;
const SUBAGENTS_STOPPED_RE = /All your subagents and background tasks have been stopped\b/i;
const INCOMING_WAKE_RE = /\[Message\][^\n]*\bsender=(?!system\b)/;
export const TASK_ID_RE = /task id:\s*([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)/;

export function subagentToolConvId(toolCallId: unknown, sessionId?: string, known?: ReadonlyMap<string, string>): string | undefined {
	if (typeof toolCallId !== "string") return undefined;
	const colon = toolCallId.indexOf(":");
	if (colon <= 0) return undefined;
	const prefix = toolCallId.slice(0, colon);
	if (known?.has(prefix)) return prefix;
	const m = SUBAGENT_CALL_PREFIX_RE.exec(toolCallId);
	return m && m[1] !== sessionId ? m[1] : undefined;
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
	const fromOffset = s.pollState && s.pollState.file === s.transcript ? s.pollState.offset : 0;
	const delta = readDeltaLines(s.transcript, fromOffset);
	if (!delta) return parentHeard ? { status: "done" } : undefined;
	if (delta.hasMore) s.lastSize = delta.nextOffset;
	if (delta.reset || !s.pollState || s.pollState.file !== s.transcript) {
		s.pollState = {
			file: s.transcript,
			offset: delta.nextOffset,
			ctxTokens: undefined,
			openTasks: new Set(),
			pendingSubagent: 0,
			pendingSchedule: 0,
			lastCallNames: new Set(),
			recentSteps: [],
		};
	} else {
		s.pollState.offset = delta.nextOffset;
	}
	const ps = s.pollState;
	for (const entry of delta.lines) {
		let step: Json;
		try {
			step = JSON.parse(entry.raw);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		ps.recentSteps.push({ step, endBytes: entry.endBytes });
		const content = String(step.content ?? "");
		if (step.type === "CHECKPOINT") {
			ps.ctxTokens = undefined;
		} else if (step.type === "USER_INPUT") {
			ps.pendingSubagent = 0;
			ps.pendingSchedule = 0;
			ps.lastCallNames = new Set();
		} else if (step.type === "PLANNER_RESPONSE") {
			const input = typeof step.input_tokens === "number" && Number.isFinite(step.input_tokens) ? step.input_tokens : 0;
			const cr = typeof step.cache_read_tokens === "number" && Number.isFinite(step.cache_read_tokens) ? step.cache_read_tokens : 0;
			const ctx = input + cr;
			if (ctx > 0) ps.ctxTokens = ctx;
			const calls = Array.isArray(step.tool_calls) ? (step.tool_calls as ToolCall[]) : [];
			ps.lastCallNames = new Set(calls.map(c => String(c.name ?? "")));
			for (const c of calls) {
				if (c.name === "invoke_subagent") ps.pendingSubagent++;
				else if (c.name === "schedule") ps.pendingSchedule++;
			}
		} else if (step.type === "GENERIC" && String(step.status ?? "").toUpperCase() === "RUNNING") {
			const tid = TASK_ID_RE.exec(content)?.[1];
			if (tid) {
				ps.openTasks.add(tid);
				if (ps.pendingSchedule > 0 && ps.lastCallNames.has("schedule") && !ps.lastCallNames.has("run_command")) ps.pendingSchedule--;
			}
		} else if (step.type === "GENERIC" && CREATED_SUBAGENT_RE.test(content)) {
			const convId = /"conversationId"\s*:\s*"([^"]+)"/.exec(content)?.[1];
			if (convId) {
				ps.openTasks.add(convId);
				if (ps.pendingSubagent > 0) ps.pendingSubagent--;
			}
		} else if (step.type === "SYSTEM_MESSAGE") {
			if (/\bsender=system\b/.test(content) && SUBAGENTS_STOPPED_RE.test(content)) {
				ps.openTasks.clear();
				ps.pendingSubagent = 0;
				ps.pendingSchedule = 0;
				continue;
			}
			const sender = /\bsender=([^\s\n]+)/.exec(content)?.[1];
			if (sender && ps.openTasks.delete(sender)) continue;
			if (sender && /^[0-9a-f-]{36}$/i.test(sender)) {
				if (ps.pendingSubagent > 0) ps.pendingSubagent--;
			} else if (ps.pendingSchedule > 0) {
				ps.pendingSchedule--;
			} else if (ps.pendingSubagent > 0) {
				ps.pendingSubagent--;
			}
		}
	}
	if (ps.recentSteps.length > 15) ps.recentSteps.splice(0, ps.recentSteps.length - 15);
	const ctxTokens = ps.ctxTokens;
	const ctxWarn = ctxTokens !== undefined && ctxTokens >= ctxWarnLimit;
	const ctxPatch: Partial<TrackedSubagent> = {
		...(ctxTokens !== undefined ? { ctxTokens } : {}),
		...(ctxWarn ? { ctxWarn: true } : {}),
	};
	const ctxChanged = ctxTokens !== undefined && (s.ctxTokens === undefined || (ctxWarn && !s.ctxWarn) || Math.abs(ctxTokens - s.ctxTokens) >= CTX_UPDATE_STEP_TOKENS);
	const hasPendingAsync = ps.openTasks.size > 0 || ps.pendingSubagent > 0 || ps.pendingSchedule > 0;
	const minBytes = s.subAfterBytes ?? 0;
	for (let i = ps.recentSteps.length - 1; i >= 0; i--) {
		const { step, endBytes } = ps.recentSteps[i]!;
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
	bgTaskKinds: Map<string, BgTaskKind>;
	bgTasksDone: Map<string, number>;
};

export function scanParentTranscript(file: string, prevStamp?: string, state?: ParentSubState): ParentScanResult | undefined {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") {
			return { stamp: "", size: 0, created: [], createdAt: new Map(), replied: new Set(), repliedAt: new Map(), aborted: new Set(), bgTasks: new Map(), bgTaskKinds: new Map(), bgTasksDone: new Map() };
		}
		throw e;
	}
	const stamp = `${st.mtimeMs}:${st.size}`;
	if (prevStamp !== undefined && prevStamp === stamp) return undefined;
	const fromOffset = state && state.file === file && typeof state.offset === "number" && state.offset > 0 ? state.offset : 0;
	const delta = readDeltaLines(file, fromOffset, 262_144);
	const created: { convId: string; transcript?: string }[] = [];
	const createdAt = new Map<string, number>();
	const replied = new Set<string>();
	const repliedAt = new Map<string, number>();
	const aborted = new Set<string>();
	const bgTasks = new Map<string, number>();
	const bgTaskKinds = new Map<string, BgTaskKind>();
	const bgTasksDone = new Map<string, number>();
	let stoppedAt: number | undefined;
	if (!delta) return { stamp, size: st.size, created, createdAt, replied, repliedAt, aborted, stoppedAt, bgTasks, bgTaskKinds, bgTasksDone };
	if (state) {
		state.file = file;
		state.offset = delta.nextOffset;
		if (delta.reset) {
			state.seen = new Set();
			state.live = new Set();
			state.pendingBgTools = [];
			state.lastCallNames = new Set();
		} else {
			state.seen ??= new Set();
			state.live ??= new Set();
			state.pendingBgTools ??= [];
			state.lastCallNames ??= new Set();
		}
	}
	const seen = state?.seen ?? new Set<string>();
	const live = state?.live ?? new Set<string>();
	const pendingBgTools = state?.pendingBgTools ?? [];
	const lastCallNames = state?.lastCallNames ?? new Set<string>();
	for (const { raw, endBytes } of delta.lines) {
		let step: Json;
		try {
			step = JSON.parse(raw);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		const content = String(step.content ?? "");
		if (step.type === "USER_INPUT") {
			pendingBgTools.length = 0;
			lastCallNames.clear();
		} else if (step.type === "PLANNER_RESPONSE") {
			const calls = Array.isArray(step.tool_calls) ? (step.tool_calls as ToolCall[]) : [];
			pendingBgTools.length = 0;
			lastCallNames.clear();
			for (const c of calls) {
				const name = String(c.name ?? "");
				if (name) {
					pendingBgTools.push(name);
					lastCallNames.add(name);
				}
			}
		} else if (step.type === "GENERIC") {
			const callName = pendingBgTools.shift();
			if (CREATED_SUBAGENT_RE.test(content)) {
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
			} else if (String(step.status ?? "").toUpperCase() === "RUNNING") {
				const tid = TASK_ID_RE.exec(content)?.[1];
				if (tid) {
					bgTasks.set(tid, endBytes);
					const kind: BgTaskKind =
						callName === "run_workflow"
							? "workflow"
							: callName === "schedule" || /^Task Description:\s*Timer:/m.test(content)
								? "schedule"
								: callName === "run_command"
									? "command"
									: lastCallNames.has("run_workflow") && !lastCallNames.has("run_command")
										? "workflow"
										: lastCallNames.has("schedule") && !lastCallNames.has("run_command")
											? "schedule"
											: "command";
					bgTaskKinds.set(tid, kind);
				}
			}
		} else if (step.type === "SYSTEM_MESSAGE") {
			const sender = /\bsender=([^\s\n]+)/.exec(content)?.[1];
			if (sender === "system" && SUBAGENTS_STOPPED_RE.test(content)) {
				stoppedAt = endBytes;
				for (const cid of live) aborted.add(cid);
				live.clear();
				bgTasks.clear();
			} else if (sender && /^[0-9a-f-]{36}$/i.test(sender)) {
				replied.add(sender);
				repliedAt.set(sender, endBytes);
				live.delete(sender);
				aborted.delete(sender);
			} else if (sender && sender !== "system") {
				bgTasks.delete(sender);
				bgTasksDone.set(sender, endBytes);
			}
		}
	}
	const nextStamp = delta.hasMore ? `${st.mtimeMs}:${delta.nextOffset}` : stamp;
	return { stamp: nextStamp, size: delta.size, created, createdAt, replied, repliedAt, aborted, stoppedAt, bgTasks, bgTaskKinds, bgTasksDone };
}

export type ParentSubState = {
	stamp?: string;
	offset?: number;
	file?: string;
	seen?: Set<string>;
	live?: Set<string>;
	pendingBgTools?: string[];
	lastCallNames?: Set<string>;
	unclaimedCreated?: Map<string, { convId: string; transcript?: string }>;
	replied: Set<string>;
	repliedAt?: Map<string, number>;
	createdAt?: Map<string, number>;
	aborted: Set<string>;
	stoppedAt?: number;
	bgTasksDone?: Map<string, number>;
};

export function seedParentSubagents(file: string, claimedConvs: Set<string>, state: ParentSubState): void {
	const scanned = scanParentTranscript(file, undefined, state);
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
	state.unclaimedCreated ??= new Map();
	const scanned = scanParentTranscript(file, state.stamp, state);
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
		for (const item of scanned.created) {
			if (!claimedConvs.has(item.convId)) state.unclaimedCreated.set(item.convId, item);
		}
	}
	if (state.unclaimedCreated.size) {
		const unresolved = [...subagents.values()].filter(s => s.status === "running" && !s.convId && !isToolOpen(s.id));
		for (const [convId, item] of [...state.unclaimedCreated]) {
			if (claimedConvs.has(convId)) {
				state.unclaimedCreated.delete(convId);
				continue;
			}
			const target = unresolved.shift();
			if (!target) break;
			state.unclaimedCreated.delete(convId);
			claimedConvs.add(convId);
			target.convId = convId;
			subByConv.set(convId, target.id);
			if (item.transcript) target.transcript = item.transcript;
			updates.push({ id: target.id, status: "running", name: convId, ...(target.transcript ? { transcript: target.transcript } : {}) });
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
