import { closeSync, openSync, readSync, statSync } from "node:fs";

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
	if (!s.transcript || s.status !== "running") return undefined;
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
		if (step.status === "DONE" || parentHeard) return { status: "done" };
		return undefined;
	}
	return parentHeard ? { status: "done" } : undefined;
}

export function scanParentTranscript(file: string, prevStamp?: string): { stamp: string; created: { convId: string; transcript?: string }[]; replied: Set<string> } | undefined {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return { stamp: "", created: [], replied: new Set() };
		throw e;
	}
	const stamp = `${st.mtimeMs}:${st.size}`;
	if (prevStamp !== undefined && prevStamp === stamp) return undefined;
	const tail = readTailText(file, 262_144);
	const created: { convId: string; transcript?: string }[] = [];
	const replied = new Set<string>();
	if (!tail) return { stamp, created, replied };
	const seen = new Set<string>();
	for (const line of tail.text.trimEnd().split("\n")) {
		let step: Json;
		try {
			step = JSON.parse(line);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		const content = String(step.content ?? "");
		if (step.type === "GENERIC" && content.includes("Created the following subagent:")) {
			const convId = /"conversationId"\s*:\s*"([^"]+)"/.exec(content)?.[1];
			const uri = /"logAbsoluteUri"\s*:\s*"file:\/\/([^"]+)"/.exec(content)?.[1];
			if (convId && !seen.has(convId)) {
				seen.add(convId);
				created.push({ convId, ...(uri ? { transcript: decodeURIComponent(uri) } : {}) });
			}
		} else if (step.type === "SYSTEM_MESSAGE") {
			const sender = /\bsender=([0-9a-f-]{36})\b/.exec(content)?.[1];
			if (sender) replied.add(sender);
		}
	}
	return { stamp, created, replied };
}
