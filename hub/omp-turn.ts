import { closeSync, openSync, readSync, statSync } from "node:fs";

/** What an omp session file shows about its last turn once the process is gone: a turn cut off mid-run, a request nobody answered, or nothing owed. */
export type OmpTurn = "run" | "request";

const TAIL_START = 64 * 1024;
const TAIL_MAX = 4 * 1024 * 1024;
const OMP_HEADER = '{"type":"title"';
const AGY_HEADER_RE = /"type"\s*:\s*"(?:USER_INPUT|PLANNER_RESPONSE|SYSTEM_MESSAGE|GENERIC|CHECKPOINT)"/;
const AGY_COMPACT_RE = /<USER_REQUEST>\s*\/compact\s*<\/USER_REQUEST>/;
const AGY_STOPPED_RE = /All your subagents and background tasks have been stopped\b/i;
// why(vendor): omp@18.22.0 ends a finished or owner-stopped turn on an assistant message whose stopReason is not "toolUse"; a turn the process did not finish ends on a user message, a toolResult, an assistant message that called a tool, or a custom_message of type async-result no assistant has answered (hub/runtime/fixtures/omp-sessions/{killed,finished,torn})
const OPEN_ASSISTANT = "toolUse";
const RESULT = "async-result";

function tail(file: string, bytes: number): { kind: "omp" | "agy"; text: string; whole: boolean } | undefined {
	const fd = openSync(file, "r");
	try {
		const size = statSync(file).size;
		const head = Buffer.alloc(Math.min(512, size));
		readSync(fd, head, 0, head.length, 0);
		const headText = head.toString("utf8");
		const first = headText.split("\n", 1)[0] ?? "";
		const kind = headText.startsWith(OMP_HEADER) ? "omp" : first.startsWith("{") && AGY_HEADER_RE.test(first) ? "agy" : undefined;
		if (!kind) return undefined;
		const start = Math.max(0, size - bytes);
		const buf = Buffer.alloc(size - start);
		readSync(fd, buf, 0, buf.length, start);
		return { kind, text: buf.toString("utf8"), whole: start === 0 };
	} finally {
		closeSync(fd);
	}
}

function lastTurn(text: string, whole: boolean): OmpTurn | undefined | "more" {
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= (whole ? 0 : 1); i--) {
		const line = lines[i]!;
		if (!line.includes('"message"') && !line.includes(RESULT)) continue;
		let e: { type?: string; customType?: string; message?: { role?: string; stopReason?: string } };
		try {
			e = JSON.parse(line);
		} catch (err) {
			if (err instanceof SyntaxError) continue;
			throw err;
		}
		if (e.type === "custom_message" && e.customType === RESULT) return "run";
		if (e.type !== "message") continue;
		const m = e.message;
		if (m?.role === "user") return "request";
		if (m?.role === "toolResult") return "run";
		return m?.role === "assistant" && m.stopReason === OPEN_ASSISTANT ? "run" : undefined;
	}
	return whole ? undefined : "more";
}

function lastAgyTurn(text: string, whole: boolean): OmpTurn | undefined | "more" {
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= (whole ? 0 : 1); i--) {
		const line = lines[i]!.trim();
		if (!line) continue;
		let e: { type?: string; status?: string; content?: string; tool_calls?: unknown[] };
		try {
			e = JSON.parse(line);
		} catch (err) {
			if (err instanceof SyntaxError) continue;
			throw err;
		}
		if (e.type === "CHECKPOINT") return undefined;
		if (e.type === "USER_INPUT") return AGY_COMPACT_RE.test(String(e.content ?? "")) ? undefined : "request";
		if (e.type === "GENERIC") return "run";
		if (e.type === "SYSTEM_MESSAGE") {
			const content = String(e.content ?? "");
			if (/\bsender=system\b/.test(content) && AGY_STOPPED_RE.test(content)) return undefined;
			if (/\bsender=([^\s\n]+)/.test(content) || /Stop hook blocked/i.test(content)) return "run";
			continue;
		}
		if (e.type === "PLANNER_RESPONSE") {
			const st = String(e.status ?? "").toUpperCase();
			if (st === "CANCELLED" || st === "CANCELED") return undefined;
			if (st === "RUNNING" || st === "PENDING") return "run";
			return Array.isArray(e.tool_calls) && e.tool_calls.length > 0 ? "run" : undefined;
		}
	}
	return whole ? undefined : "more";
}

/**
 * Whether the turn in an omp or agy session file was cut off: read for a session whose process is gone (a live one is only working).
 * Another runtime's lifecycle records are read elsewhere (hub/todo.ts).
 */
export function ompTurnCut(file: string): OmpTurn | undefined {
	for (let bytes = TAIL_START; ; bytes *= 4) {
		const t = tail(file, Math.min(bytes, TAIL_MAX));
		if (!t) return undefined;
		const full = t.whole || bytes >= TAIL_MAX;
		const found = t.kind === "omp" ? lastTurn(t.text, full) : lastAgyTurn(t.text, full);
		if (found !== "more") return found;
	}
}
