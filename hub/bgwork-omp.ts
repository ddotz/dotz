import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import type { SubagentFile } from "./activity.ts";
import { getCrossWorker } from "./cross-worker.ts";

/** The fields of a worker record bgwork.ts reads, in OmO's words: omp's subagents are mapped onto them, so one mapping (toWork) serves both runtimes. */
export type OmpRec = {
	task_id: string;
	omp: true;
	transcript?: string;
	name: string;
	source?: string;
	status: "running" | "completed" | "failed" | "cancelled";
	created_at: string;
	started_at: string;
	updated_at: string;
	terminal_at?: string;
	description?: string;
	resolved_model?: { model_id: string; reasoning_effort?: string };
	final_response?: string;
	error?: string;
	ctx_tokens?: number;
	ctx_warn?: boolean;
};

/** The worker the owner stopped, as the session that runs it is told. */
export type StoppedWork = { id: string; name: string; description: string };

const STATUS = { running: "running", done: "completed", failed: "failed", aborted: "cancelled" } as const;
const OUTPUT_CHARS = 100_000;
const OUTPUT_KEPT = 64;
const AGY_TAIL_BYTES = 256 * 1024;
const outputs = new Map<string, { stamp: string; text: string }>();

const iso = (ms: number) => new Date(ms).toISOString();

function parseJsonString(v: unknown): string {
	if (typeof v !== "string") return "";
	try {
		const parsed = JSON.parse(v);
		return typeof parsed === "string" ? parsed : v;
	} catch (e) {
		if (e instanceof SyntaxError) return v;
		throw e;
	}
}

function readTail(file: string, size: number): string {
	const len = Math.min(size, AGY_TAIL_BYTES);
	if (len <= 0) return "";
	const buf = Buffer.allocUnsafe(len);
	const fd = openSync(file, "r");
	try {
		const got = readSync(fd, buf, 0, len, size - len);
		let text = buf.toString("utf8", 0, got);
		if (len < size) {
			const nl = text.indexOf("\n");
			if (nl >= 0) text = text.slice(nl + 1);
		}
		return text;
	} finally {
		closeSync(fd);
	}
}

function extractAgyReport(raw: string): string {
	const lines = raw.trimEnd().split("\n");
	let sent = "";
	let finalContent = "";
	let errorLine = "";
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!;
		if (!line.includes('"PLANNER_RESPONSE"')) continue;
		let e: { type?: string; status?: string; content?: string; error?: string; error_message?: string; tool_calls?: { name?: string; args?: Record<string, unknown> }[] };
		try {
			e = JSON.parse(line);
		} catch (err) {
			if (err instanceof SyntaxError) continue;
			throw err;
		}
		if (e.type !== "PLANNER_RESPONSE") continue;
		const st = String(e.status ?? "").toUpperCase();
		if (!errorLine && (st === "ERROR" || st === "FAILED")) {
			const errText = (e.error || e.error_message || e.content || "").trim();
			if (errText) errorLine = `[fail] ${errText}`;
		}
		const calls = Array.isArray(e.tool_calls) ? e.tool_calls : [];
		if (!sent) {
			for (let j = calls.length - 1; j >= 0; j--) {
				if (calls[j]?.name === "send_message") {
					const msgText = parseJsonString(calls[j]!.args?.Message).trim();
					if (msgText) {
						sent = msgText;
						break;
					}
				}
			}
		}
		if (!finalContent && calls.length === 0 && typeof e.content === "string" && e.content.trim()) {
			finalContent = e.content.trim();
		}
		if (sent && finalContent) break;
	}
	const parts = [sent, finalContent && finalContent !== sent ? finalContent : "", !sent && !finalContent ? errorLine : ""].filter(Boolean);
	return parts.join("\n\n").slice(0, OUTPUT_CHARS);
}

function outputOf(transcript: string | undefined): string | undefined {
	if (!transcript?.endsWith(".jsonl")) return undefined;
	const file = `${transcript.slice(0, -".jsonl".length)}.md`;
	try {
		const { mtimeMs, size } = statSync(file);
		const stamp = `${mtimeMs}:${size}`;
		let hit = outputs.get(file);
		if (hit?.stamp !== stamp) {
			if (outputs.size >= OUTPUT_KEPT) outputs.delete(outputs.keys().next().value!);
			hit = { stamp, text: readFileSync(file, "utf8").slice(0, OUTPUT_CHARS) };
			outputs.set(file, hit);
		}
		return hit.text;
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code && code !== "ENOENT" && code !== "ENOTDIR") throw e;
	}
	try {
		const { mtimeMs, size } = statSync(transcript);
		const stamp = `${mtimeMs}:${size}`;
		let hit = outputs.get(transcript);
		if (hit?.stamp !== stamp) {
			if (outputs.size >= OUTPUT_KEPT) outputs.delete(outputs.keys().next().value!);
			hit = { stamp, text: extractAgyReport(readTail(transcript, size)) };
			outputs.set(transcript, hit);
		}
		return hit.text || undefined;
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return undefined;
		throw e;
	}
}

function modelOf(s: SubagentFile): OmpRec["resolved_model"] {
	if (!s.model) return undefined;
	const [id = "", level] = s.model.replace(/@[^:]*/, "").split(":");
	const effort = s.thinking ?? level;
	return { model_id: id, ...(effort ? { reasoning_effort: effort } : {}) };
}

function errorOf(s: SubagentFile, report: string | undefined): string | undefined {
	if (s.status !== "failed" && s.status !== "aborted") return undefined;
	const cwErr = getCrossWorker(s.id)?.error;
	if (cwErr) return cwErr;
	const direct = (s as { error?: unknown }).error;
	if (typeof direct === "string" && direct.trim()) return direct.trim();
	if (s.intent?.startsWith("error: ")) {
		const fromIntent = s.intent.slice(7).trim();
		if (fromIntent) return fromIntent;
	}
	if (report && /^\[fail\]/i.test(report.trim())) {
		return report.trim().replace(/^\[fail\]\s*/i, "").split("\n")[0]?.trim() || undefined;
	}
	return undefined;
}

/** omp keeps no task store: a worker's record is built from the subagent its process reports in frames and from the output file it left (`<id>.md` beside its `<id>.jsonl`). The list is in memory, so a gateway restart starts it empty. */
export const ompRecs = (subagents: readonly SubagentFile[], source?: string): OmpRec[] =>
	subagents.map(s => {
		const model = modelOf(s);
		const report = s.status === "done" || s.status === "failed" ? outputOf(s.transcript) : undefined;
		const error = errorOf(s, report);
		const name = s.name ?? s.id;
		return {
			task_id: s.id,
			omp: true,
			...(s.transcript ? { transcript: s.transcript } : {}),
			name,
			...(source ? { source } : {}),
			status: STATUS[s.status],
			created_at: iso(s.started_at),
			started_at: iso(s.started_at),
			updated_at: iso(s.updated_at),
			...(s.status === "running" ? {} : { terminal_at: iso(s.updated_at) }),
			description: s.description || name,
			...(model ? { resolved_model: model } : {}),
			...(report ? { final_response: report } : {}),
			...(error ? { error } : {}),
			...(s.ctxTokens ? { ctx_tokens: s.ctxTokens } : {}),
			...(s.ctxWarn ? { ctx_warn: true } : {}),
		};
	});

/** 중단 of an omp worker: only the process that runs it can end it, so that process is asked and its answer is the result. The session is told first, so the note is queued ahead of the wake the stop brings. */
export async function cancelOmp(
	rec: OmpRec | undefined,
	cancel: ((id: string) => Promise<{ cancelled: boolean }> | undefined) | undefined,
	ownerStopped?: (w: StoppedWork) => void,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
	if (!rec) return { ok: false, status: 404, error: "이 작업을 찾을 수 없어요" };
	if (rec.status !== "running") return { ok: false, status: 409, error: "이미 끝난 작업이에요" };
	try {
		ownerStopped?.({ id: rec.task_id, name: rec.name, description: rec.description ?? rec.name });
		const answer = await cancel?.(rec.task_id);
		if (!answer) return { ok: false, status: 409, error: "이 작업을 맡은 프로세스가 지금 없어서 멈출 수 없어요" };
		return answer.cancelled ? { ok: true } : { ok: false, status: 409, error: "이미 끝났거나 멈추라는 요청에 답이 없는 작업이에요" };
	} catch (e) {
		return { ok: false, status: 500, error: `작업을 멈추지 못했어요: ${(e as Error).message}` };
	}
}
