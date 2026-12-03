import { readFileSync, statSync } from "node:fs";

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

function readTailText(file: string, maxBytes = 131_072): { mtime: number; text: string } | undefined {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	}
	try {
		const raw = readFileSync(file, "utf8");
		return { mtime: st.mtimeMs, text: raw.length > maxBytes ? raw.slice(-maxBytes) : raw };
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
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
	for (let i = lines.length - 1; i >= Math.max(0, lines.length - 15); i--) {
		let step: Json;
		try {
			step = JSON.parse(lines[i]!);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		const terminal = SUB_TERMINAL[String(step.status ?? "").toUpperCase()];
		if (terminal) return { status: terminal };
		if (step.type !== "PLANNER_RESPONSE") continue;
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

export function scanParentTranscript(file: string): { created: { convId: string; transcript?: string }[]; replied: Set<string> } {
	const tail = readTailText(file);
	const created: { convId: string; transcript?: string }[] = [];
	const replied = new Set<string>();
	if (!tail) return { created, replied };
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
	return { created, replied };
}
