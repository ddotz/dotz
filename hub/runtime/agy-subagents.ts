import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isNote } from "../i18n.ts";
import { EDIT_TOOLS } from "./agy-deny-hook.ts";
import { touchedPath, withTouchedFiles } from "./handover-files.ts";

type Json = Record<string, unknown>;
type ToolCall = { name?: unknown; args?: Record<string, unknown> };

export type TrackedSubagent = {
	id: string;
	agent?: string;
	description?: string;
	model?: string;
	transcript?: string;
	convId?: string;
	status: "running" | "done" | "failed" | "aborted";
	mtime?: number;
	tool?: string;
	intent?: string;
};

const SUB_TERMINAL: Record<string, "failed" | "aborted"> = { ERROR: "failed", FAILED: "failed", CANCELLED: "aborted", CANCELED: "aborted" };
const SUBAGENT_CALL_PREFIX_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/i;
const CREATED_SUBAGENT_RE = /^(?:(?:Created|Completed) At:[^\n]*\n)*Created the following subagent:/;
const SUBAGENTS_STOPPED_RE = /All your subagents and background tasks have been stopped\b/i;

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

export function pollSubagentTranscript(s: TrackedSubagent, parentHeard: boolean): Partial<TrackedSubagent> | undefined {
	if (s.status !== "running") return undefined;
	if (!s.transcript) return parentHeard ? { status: "done" } : undefined;
	let mtime: number;
	try {
		mtime = statSync(s.transcript).mtimeMs;
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	}
	if (s.mtime === mtime && !parentHeard) return undefined;
	s.mtime = mtime;
	const tail = readTailText(s.transcript);
	if (!tail) return undefined;
	const lines = tail.text.trimEnd().split("\n");
	const openTasks = new Set<string>();
	for (const line of lines) {
		let step: Json;
		try {
			step = JSON.parse(line);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		const content = String(step.content ?? "");
		if (step.type === "GENERIC" && String(step.status ?? "").toUpperCase() === "RUNNING") {
			const tid = /task id:\s*([^\s\n]+)/.exec(content)?.[1];
			if (tid) openTasks.add(tid);
		} else if (step.type === "SYSTEM_MESSAGE") {
			const sender = /\bsender=([^\s\n]+)/.exec(content)?.[1];
			if (sender) openTasks.delete(sender);
		}
	}
	const lastIdx = lines.length - 1;
	for (let i = lastIdx; i >= Math.max(0, lines.length - 15); i--) {
		let step: Json;
		try {
			step = JSON.parse(lines[i]!);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		if (step.type !== "PLANNER_RESPONSE") continue;
		const terminal = SUB_TERMINAL[String(step.status ?? "").toUpperCase()];
		if (terminal && i === lastIdx) return { status: terminal };
		const calls = Array.isArray(step.tool_calls) ? (step.tool_calls as ToolCall[]) : [];
		if (calls.length) {
			const last = calls.at(-1)!;
			const tool = typeof last.name === "string" ? last.name : undefined;
			const rawIntent = decodedArg(last.args?.toolSummary);
			const intent = typeof rawIntent === "string" && rawIntent.trim() ? rawIntent.trim() : undefined;
			if (parentHeard && tool === "send_message") return { status: "done" };
			if (tool !== s.tool || intent !== s.intent) return { status: "running", tool, intent };
			return undefined;
		}
		if (parentHeard) return { status: "done" };
		if (step.status === "DONE" && openTasks.size === 0) return { status: "done" };
		return undefined;
	}
	return parentHeard ? { status: "done" } : undefined;
}

export function scanParentTranscript(file: string, prevStamp?: string): { stamp: string; created: { convId: string; transcript?: string }[]; replied: Set<string>; aborted: Set<string> } | undefined {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return { stamp: "", created: [], replied: new Set(), aborted: new Set() };
		throw e;
	}
	const stamp = `${st.mtimeMs}:${st.size}`;
	if (prevStamp !== undefined && prevStamp === stamp) return undefined;
	const tail = readTailText(file, 262_144);
	const created: { convId: string; transcript?: string }[] = [];
	const replied = new Set<string>();
	const aborted = new Set<string>();
	if (!tail) return { stamp, created, replied, aborted };
	const seen = new Set<string>();
	const live = new Set<string>();
	for (const line of tail.text.trimEnd().split("\n")) {
		let step: Json;
		try {
			step = JSON.parse(line);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		const content = String(step.content ?? "");
		if (step.type === "GENERIC" && CREATED_SUBAGENT_RE.test(content)) {
			const convId = /"conversationId"\s*:\s*"([^"]+)"/.exec(content)?.[1];
			const uri = /"logAbsoluteUri"\s*:\s*"file:\/\/([^"]+)"/.exec(content)?.[1];
			if (convId && !seen.has(convId)) {
				seen.add(convId);
				created.push({ convId, ...(uri ? { transcript: decodeURIComponent(uri) } : {}) });
				live.add(convId);
			}
		} else if (step.type === "SYSTEM_MESSAGE") {
			const sender = /\bsender=([0-9a-f-]{36})\b/.exec(content)?.[1];
			if (sender) {
				replied.add(sender);
				live.delete(sender);
				aborted.delete(sender);
			} else if (/\bsender=system\b/.test(content) && SUBAGENTS_STOPPED_RE.test(content)) {
				for (const cid of live) aborted.add(cid);
				live.clear();
			}
		}
	}
	return { stamp, created, replied, aborted };
}

export type ParentSubState = { stamp?: string; replied: Set<string>; aborted: Set<string> };

export function seedParentSubagents(file: string, claimedConvs: Set<string>, state: ParentSubState): void {
	const scanned = scanParentTranscript(file);
	if (!scanned || !scanned.stamp) return;
	state.stamp = scanned.stamp;
	for (const item of scanned.created) claimedConvs.add(item.convId);
	for (const id of scanned.replied) state.replied.add(id);
	for (const id of scanned.aborted) state.aborted.add(id);
}

export function syncAndPollSubagents(
	file: string,
	subagents: Map<string, TrackedSubagent>,
	subByConv: Map<string, string>,
	claimedConvs: Set<string>,
	isToolOpen: (id: string) => boolean,
	state: ParentSubState,
): { updates: { id: string; status: TrackedSubagent["status"]; transcript?: string; tool?: string; intent?: string }[]; ended: string[]; active: number } {
	const updates: { id: string; status: TrackedSubagent["status"]; transcript?: string; tool?: string; intent?: string }[] = [];
	const scanned = scanParentTranscript(file, state.stamp);
	if (scanned) {
		state.stamp = scanned.stamp;
		for (const id of scanned.replied) {
			state.replied.add(id);
			state.aborted.delete(id);
		}
		for (const id of scanned.aborted) if (!state.replied.has(id)) state.aborted.add(id);
		const unresolved = [...subagents.values()].filter(s => s.status === "running" && !s.convId && !isToolOpen(s.id));
		for (const item of scanned.created) {
			if (claimedConvs.has(item.convId)) continue;
			const target = unresolved.shift();
			if (!target) break;
			claimedConvs.add(item.convId);
			target.convId = item.convId;
			subByConv.set(item.convId, target.id);
			if (item.transcript) {
				target.transcript = item.transcript;
				updates.push({ id: target.id, status: "running", transcript: target.transcript });
			}
		}
	}
	let active = 0;
	const ended: string[] = [];
	for (const s of subagents.values()) {
		if (s.status !== "running") continue;
		const heard = Boolean(s.convId && state.replied.has(s.convId));
		if (s.convId && !heard && state.aborted.has(s.convId)) {
			s.status = "aborted";
			updates.push({ id: s.id, status: "aborted" });
			ended.push(s.id);
			continue;
		}
		const next = pollSubagentTranscript(s, heard);
		if (next) {
			if (next.status) s.status = next.status;
			if (next.tool !== undefined) s.tool = next.tool;
			if (next.intent !== undefined) s.intent = next.intent;
			updates.push({ id: s.id, status: s.status, ...(s.tool ? { tool: s.tool } : {}), ...(s.intent ? { intent: s.intent } : {}) });
			if (s.status !== "running") ended.push(s.id);
		}
		if (s.status === "running") active++;
	}
	return { updates, ended, active };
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
		const user = step.type === "USER_INPUT" && step.source === "USER_EXPLICIT";
		if (!user && (step.type !== "PLANNER_RESPONSE" || calls.length)) continue;
		const content = String(step.content ?? "");
		const t = (user ? (content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/)?.[1] ?? "") : content).trim();
		if (!t || t === "/compact" || isNote(t, "youAre") || t.includes("\n[dotz lane ")) continue;
		turns.push(`${user ? "IN" : "YOU"}: ${t.length > 700 ? `${t.slice(0, 700)}...` : t}`);
	}
	const tail: string[] = [];
	for (let i = turns.length - 1, size = 0; i >= 0 && size + turns[i]!.length < 9000; size += turns[i]!.length, i--) tail.unshift(turns[i]!);
	return withTouchedFiles(tail.join("\n\n"), files);
}
